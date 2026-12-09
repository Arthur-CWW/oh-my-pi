import { diagnosticEnabled, diagnosticEnter, diagnosticExit } from "@oh-my-pi/pi-utils/diagnostics";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_RULE_NAME, SUB_AGENT_RULE_NAME } from "../capability/rule";
import { validateAgentAccountPools } from "../config/account-pools";
import type { Model } from "@oh-my-pi/pi-ai";
import { assertModelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { isAuthenticated, kNoAuth, type ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveAgentAdvisorRolePattern,
	resolveExactModelIdentity,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { MCPManager } from "../mcp/manager";
import { initializeExtensions } from "../modes/runtime-init";
import type { AsyncJobManagerApi } from "../async";
import type { PreparedExtension, TaskDetachSource } from "../extensibility/extensions/types";
import type { PersistedSubagentReviverFactory } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { createAgentSession, type CreateAgentSessionOptions } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-entries";
import toolRosterNoticePrompt from "../prompts/system/tool-roster-notice.md" with { type: "text" };
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import type { ArtifactManagerApi } from "../session/artifacts";
import type { CostGateApi } from "../session/cost-gate";
import { reconcilePersistedRetryFallbackRole } from "../session/retry-fallback-chains";
import type { AuthStorage } from "../session/auth-storage";
import { revivePersistedPlaced } from "../thread/executor-routing";
import { existingSubagentWorkerPool, subagentWorkerPool } from "../thread/subagent-worker";
import {
	extractSessionInit,
	hasConversationalHistory,
	type PersistedSessionInit,
	SessionManager,
} from "../session/session-manager";
import type { EventBus } from "../utils/event-bus";
import {
	attachIrcWakeTurnMonitor,
	compactionThresholdSettings,
	createSubagentSettings,
	followMCPTools,
	replayRevivedAgentStart,
	softRequestBudgetFor,
	subagentLspWritethroughSettings,
	subagentRetryFallbackRole,
	usesYield,
} from "./executor";
import { isCompletionProbeEnabled } from "./completion-probe";
import { discoverAgents, getAgent } from "./discovery";
import {
	assertPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	PerCallModelUnavailableError,
	type PerCallModelGrants,
} from "./model-approval";
import { resolveReviveModel } from "./revive-model";
import { getExplicitReviveModel } from "./revive-model-provenance";
import { cfgTaskAgentAccountPools, cfgTaskMaxEffort } from "./settings";
import type { AgentDefinition } from "./types";
import { bindTaskFactoryAuthority, createTaskFactoryAuthority } from "./source-authority";

/**
 * A session moved between hosts (`omp-session move`, Mac `/Users/<u>` ↔ Linux
 * `/home/<u>`) keeps its subagents' recorded home-rooted cwds. Returns the path
 * when it exists, else the same home-relative path under this host's home when
 * that exists, else undefined (workspace genuinely gone).
 */
export async function relocateMovedHomePath(recorded: string): Promise<string | undefined> {
	const exists = async (p: string) => {
		try {
			await fs.stat(p);
			return true;
		} catch {
			return false;
		}
	};
	if (await exists(recorded)) return recorded;
	const match = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(recorded);
	if (!match) return undefined;
	const relocated = path.join(os.homedir(), match[1] ?? "");
	return relocated !== recorded && (await exists(relocated)) ? relocated : undefined;
}

/** Missing/invalid age evidence is possibly warm: only a known >1h legacy request can refresh normally. */
export function coldLegacySubagentCanRefresh(entries: readonly SessionEntry[], now: number): boolean {
	let latest: number | undefined;
	for (const entry of entries) {
		if (
			entry.type !== "message" &&
			entry.type !== "model_usage" &&
			entry.type !== "session_init" &&
			!(entry.type === "custom" && entry.customType === "system-prompt-digest")
		)
			continue;
		const timestamp = Date.parse(entry.timestamp);
		if (!Number.isFinite(timestamp)) return false;
		let observed = timestamp;
		if (entry.type === "message" && typeof entry.message.timestamp === "number") {
			if (!Number.isFinite(entry.message.timestamp)) return false;
			observed = Math.max(observed, entry.message.timestamp);
		}
		latest = latest === undefined ? observed : Math.max(latest, observed);
	}
	return latest !== undefined && Number.isFinite(now) && now - latest > 60 * 60 * 1000;
}

/**
 * Ambient context the reviver needs at revive time. The top-level session is
 * kept LIVE (cwd / artifact manager read on demand) so a later `/new` or cwd
 * move is followed rather than snapshotted; auth/models/settings are
 * process-stable and captured by reference.
 */
export interface PersistedSubagentReviveContext {
	session: AgentSession;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settings: Settings;
	/** LSP policy of the top-level session; revived subagents inherit it rather than defaulting on. */
	enableLsp: boolean;
	/**
	 * Shared event bus feeding RPC/collab subagent subscriptions. Passed through
	 * to the wake-turn monitor so an IRC send to a cold-revived subagent emits
	 * the same lifecycle/progress frames a live run does.
	 */
	eventBus?: EventBus;
	/** Root-scoped observability bus the revived run's frames also publish to. */
	subagentEventBus?: EventBus;
}

/**
 * Everything one cold revive of a persisted subagent needs, built on main per revive and
 * cloneable (live objects cross as their bridged proxies), so the session can be created
 * on main or inside a pooled worker alike.
 */
export interface PersistedReviveSpec {
	readonly id: string;
	readonly displayName: string;
	readonly parentId: string | undefined;
	readonly sessionFile: string;
	/** Depth derived from the persisted parent chain (drives capability gating). */
	readonly taskDepth: number;
	/** The live top-level session revived agents join (cwd, extension roots, parent grants). */
	readonly root: AgentSessionHandle;
	/** Registry id of {@link root}. */
	readonly rootAgentId: string;
	readonly costGate: CostGateApi;
	readonly asyncJobManager: AsyncJobManagerApi | undefined;
	/** The root's artifact manager at revive time; a revived agent adopts it. */
	readonly artifactManager: ArtifactManagerApi | undefined;
	readonly preparedExtensions: readonly PreparedExtension[] | undefined;
	readonly authStorage: AuthStorage;
	readonly modelRegistry: ModelRegistry;
	readonly settings: Settings;
	readonly enableLsp: boolean;
	readonly preservePrompt: boolean;
	readonly eventBus: EventBus | undefined;
	readonly subagentEventBus: EventBus | undefined;
	/** Main's live parent reads; worker mirrors cannot authenticate source-shaped snapshots. */
	readonly getParentTaskDetachSource?: () => TaskDetachSource | undefined;
	readonly getParentTaskWorkspaceLifetime?: AgentSession["getTaskWorkspaceLifetime"];
}

/**
 * Durable agent definition name (`scout`, `reviewer`, …) of a persisted subagent.
 * Cold-revived refs register with `displayName: id` (`registry/persisted-agents.ts`),
 * so a generated task id would silently drop agent-scoped rules and budgets.
 * `init.agent` carries the real name; only files predating that field fall back to
 * `displayName`. A parked transcript may also predate the `main`/`sub` definition-name
 * reservation (`discovery/helpers.ts`): a persisted `init.agent` of either sentinel
 * value from such a legacy custom agent must not masquerade as that sentinel, so it
 * falls back to `displayName` too, keeping it scoped as an ordinary subagent under its
 * generated id instead of `main` or the shared `sub` bucket.
 */
export function persistedAgentName(displayName: string, init: PersistedSessionInit): string {
	const normalized = init.agent?.trim().toLowerCase();
	return init.agent && normalized !== MAIN_AGENT_RULE_NAME && normalized !== SUB_AGENT_RULE_NAME
		? init.agent
		: displayName;
}

/**
 * The agent definition a cold-revived subagent's monitored turns report (IRC wakes,
 * `omp --restore`): persisted files predate an agent-source field, so frames carry
 * the runtime-neutral `user` source; the name is the registry ref's.
 */
export function persistedAgentDefinition(displayName: string, init: PersistedSessionInit): AgentDefinition {
	return {
		name: displayName,
		description: "",
		systemPrompt: init.systemPrompt.join("\n\n"),
		source: "user",
	};
}

/**
 * Build the factory the {@link AgentLifecycleManager} uses to cold-revive a
 * `parked` subagent ref restored from disk (Agent Hub scan, collab mirror, or a
 * resumed process). Such a ref carries a sessionFile but no in-memory adoption —
 * the executor's live reviver closure died with the process/turn that spawned
 * it — so `ensureLive` (IRC sends, hub focus) would otherwise refuse it.
 *
 * This rebuilds the subagent the same way `--resume` rebuilds a session: reopen
 * the JSONL and replay it through {@link createAgentSession}. The catch is that
 * resume restores only conversation/model from the file — the runtime contract
 * (tools / system prompt / output schema / kind) is built from options, so a
 * bare reopen would resurrect a wrong (top-level) session. We source that
 * contract from the persisted `session_init` entry instead, and mirror the
 * executor's subagent wiring (MCP proxy tools, depth-derived gating,
 * yield-required, active-tool clamp, registry status sync).
 */
export function createPersistedSubagentReviverFactory(
	ctx: PersistedSubagentReviveContext,
): PersistedSubagentReviverFactory {
	const registry = AgentRegistry.global();
	return async ref => {
		const sessionFile = ref.sessionFile && (await relocateMovedHomePath(ref.sessionFile));
		if (!sessionFile) return undefined;
		const peek = await SessionManager.peekSessionInit(sessionFile);
		// No persisted contract (pre-session_init file) or the recorded workspace
		// is gone (isolated/merged worktree, moved dir): leave it transcript-only
		// (history://) rather than resurrect a wrong or broken session.
		if (!peek?.init) return undefined;
		// Isolated runs are never resumable: their worktree is merged + cleaned,
		// and the parent was told messaging is impossible. A retained workspace
		// (capture/persist failure) still exists on disk and would pass the cwd
		// probe below, so gate on the stamped contract instead — otherwise a
		// restart + peer message revives the agent outside isolation, in the
		// parent cwd, contradicting the delivery notice.
		if (peek.init.isolated) return undefined;
		// Forked children carry a frozen source seed & transport scope guard that
		// cannot be reconstructed from a transcript alone; leave them transcript-only
		// (history://) for cold revive in Slice 1.
		if (peek.init.forkLineage) return undefined;
		if (!(await relocateMovedHomePath(peek.cwd))) return undefined;
		// taskDepth drives real capability gating (task-spawn allowance, memory
		// startup, …); derive it from the persisted parent chain rather than
		// assuming a fixed level.
		let taskDepth = 1;
		let parentId = ref.parentId;
		const seen = new Set<string>();
		while (parentId && parentId !== MAIN_AGENT_ID && !seen.has(parentId)) {
			seen.add(parentId);
			taskDepth++;
			parentId = registry.get(parentId)?.parentId;
		}
		return async expectedRef => {
			// Live root state is read per revive, so a later `/new` or cwd move is followed.
			const spec: PersistedReviveSpec = {
				id: ref.id,
				displayName: ref.displayName,
				parentId: ref.parentId,
				sessionFile,
				taskDepth,
				root: ctx.session,
				rootAgentId: ctx.session.getAgentId?.() ?? MAIN_AGENT_ID,
				costGate: ctx.session.costGate,
				asyncJobManager: ctx.session.asyncJobManager,
				artifactManager: ctx.session.sessionManager.getArtifactManager() ?? undefined,
				preparedExtensions: ctx.session.preparedExtensions,
				authStorage: ctx.authStorage,
				modelRegistry: ctx.modelRegistry,
				settings: ctx.settings,
				enableLsp: ctx.enableLsp,
				eventBus: ctx.eventBus,
				subagentEventBus: ctx.subagentEventBus,
				preservePrompt: ctx.session.preservePrompt,
				getParentTaskDetachSource: () => {
					const parent =
						ref.parentId === (ctx.session.getAgentId?.() ?? MAIN_AGENT_ID)
							? ctx.session
							: registry.get(ref.parentId ?? "")?.session;
					return parent && isLocalAgentSession(parent) ? parent.getTaskDetachSource?.() : undefined;
				},
				getParentTaskWorkspaceLifetime: () => {
					const parent =
						ref.parentId === (ctx.session.getAgentId?.() ?? MAIN_AGENT_ID)
							? ctx.session
							: registry.get(ref.parentId ?? "")?.session;
					return parent && isLocalAgentSession(parent) ? parent.getTaskWorkspaceLifetime?.() : undefined;
				},
			};
			// Worker mode: a revival is placed like a fresh spawn (main thread or a worker).
			const pool = subagentWorkerPool(ctx.settings) ?? existingSubagentWorkerPool();
			return pool
				? revivePersistedPlaced(pool, spec, expectedRef, revivePersistedSubagent)
				: revivePersistedSubagent(spec, expectedRef);
		};
	};
}

/**
 * Rebuild the persisted subagent of `spec` on the calling thread (main, or the pooled
 * worker that will home it) and claim `expectedRef` for it.
 */
export async function revivePersistedSubagent(spec: PersistedReviveSpec, expectedRef: AgentRef): Promise<AgentSession> {
	const data = diagnosticEnabled ? { agent: spec.displayName } : undefined;
	const started = diagnosticEnter("omp.task.revive", data);
	try {
		return await revivePersistedSubagentUntraced(spec, expectedRef);
	} finally {
		diagnosticExit("omp.task.revive", started, data);
	}
}

async function revivePersistedSubagentUntraced(
	spec: PersistedReviveSpec,
	expectedRef: AgentRef,
): Promise<AgentSession> {
	const ref = { id: spec.id, displayName: spec.displayName, parentId: spec.parentId };
	const { sessionFile, taskDepth } = spec;
	const registry = AgentRegistry.global();
	// Re-open fresh on every revive: park closes the writer, so this takes
	// the single-writer lock cleanly and restores the full message history.
	const reopened = await SessionManager.open(sessionFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	const entries = reopened.getEntries();
	const init = extractSessionInit(entries);
	if (!init) {
		await reopened.close();
		throw new Error(
			`Cannot revive subagent "${ref.id}": session file "${sessionFile}" has no persisted session contract. The agent was not revived.`,
		);
	}
	if (init.forkLineage || reopened.getForkLineage()) {
		await reopened.close();
		throw new Error(
			`Cannot revive forked subagent "${ref.id}": Slice 1 fork journals are transcript-only and cannot be cold-revived without a verified fork scope guard.`,
		);
	}
	if (!hasConversationalHistory(entries)) {
		await reopened.close();
		throw new Error(
			`Cannot revive subagent "${ref.id}": session file "${sessionFile}" has no message history (truncated to header/session_init). The agent was not revived.`,
		);
	}
	const missingSnapshot = spec.preservePrompt && !init.promptSnapshot?.providerPrefix;
	const coldLegacyRefresh = missingSnapshot && coldLegacySubagentCanRefresh(entries, Date.now());
	if (missingSnapshot && !coldLegacyRefresh) {
		await reopened.close();
		throw new Error(
			`Cannot preserve warm or age-unknown legacy subagent "${ref.id}": no effective request/schema snapshot. Capture a verified source baseline before moving; names-only history cannot reconstruct the prefix.`,
		);
	}
	const preservePrompt = spec.preservePrompt && !coldLegacyRefresh;
	const resolveParentSession = () =>
		ref.parentId === spec.rootAgentId ? spec.root : registry.get(ref.parentId ?? "")?.session;
	const parentSession = resolveParentSession();
	let perCallModel: Model | undefined;
	let assertApprovedModel: ((model: Model) => void) | undefined;
	if (init.perCallModel) {
		try {
			if (!init.perCallModelIdentity || init.perCallThinkingLevel === undefined) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model identity and thinking level were not recorded separately, so they cannot be restored exactly. The agent was not revived.`,
				);
			}
			await spec.modelRegistry.awaitBackgroundRefresh();
			perCallModel = resolveExactModelIdentity(init.perCallModelIdentity, spec.modelRegistry);
			if (!perCallModel) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model ${init.perCallModelIdentity} is no longer available. A per-call worker revives only on its exact saved model.`,
				);
			}
			const key = await spec.modelRegistry.getApiKey(perCallModel, reopened.getSessionId());
			if (key !== kNoAuth && !isAuthenticated(key)) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model ${init.perCallModelIdentity} has no working provider credentials; refusing to substitute another model.`,
				);
			}
			// File definitions follow the live parent's discovery scope; a missing parent
			// can use current root file discovery, never unrelated root-local pseudonyms.
			const discoverySession = parentSession ?? spec.root;
			const configuredAgent = init.agent
				? getAgent(
						[
							...(
								await discoverAgents(
									discoverySession.sessionManager.getCwd(),
									undefined,
									discoverySession.effectiveExtensionRoots,
								)
							).agents,
							...(parentSession?.getSessionAgents() ?? []),
						],
						init.agent,
					)
				: undefined;
			const matchPreferences = structuredClone(getModelMatchPreferences(spec.settings.grantAuthority()));
			// One grants object per live parent model keeps approval decisions cached across requests.
			const grantsByParentModel = new Map<string | undefined, PerCallModelGrants>();
			const grantsFor = (parentModelPattern: string | undefined): PerCallModelGrants => {
				let grants = grantsByParentModel.get(parentModelPattern);
				if (!grants) {
					grants = {
						settings: spec.settings,
						agentName: init.agent ?? ref.displayName,
						agentModel: configuredAgent?.model,
						agentSource: configuredAgent?.source,
						agentRemoved: configuredAgent === undefined,
						parentModelPattern,
						matchPreferences,
					};
					grantsByParentModel.set(parentModelPattern, grants);
				}
				return grants;
			};
			assertApprovedModel = model => {
				// Parent models grant only while the real parent is live, including
				// after this revival; transcript metadata never substitutes for it.
				const liveParentSession = resolveParentSession();
				const parentModel = liveParentSession?.model;
				try {
					assertPerCallModelApproved(
						model,
						grantsFor(parentModel ? parentModelGrantPattern(parentModel) : undefined),
						spec.modelRegistry,
					);
				} catch (error) {
					// Only an approval denial depends on the parent; an unavailable model is refused either way.
					if (
						liveParentSession ||
						!(error instanceof PerCallModelError) ||
						error instanceof PerCallModelUnavailableError
					)
						throw error;
					throw new PerCallModelError(
						`${error.message} Parent agent "${ref.parentId ?? "unknown"}" of revived subagent "${ref.id}" is not live; its model grants nothing and its parent-local agent grants are unavailable until the parent is revived.`,
					);
				}
			};
			assertApprovedModel(perCallModel);
			assertModelSupportsEffortCeiling(perCallModel, cfgTaskMaxEffort.get(spec.settings));
		} catch (error) {
			await reopened.close();
			throw error;
		}
	}
	// Rebuild the same advisor opt-in the original spawn resolved: `"on"` =
	// advisor-role model, anything else = the pattern stamped onto this
	// session's `modelRoles.advisor`. Spawn persists it already expanded
	// against the spawning owner's roles (a parent subagent may override
	// them); expanding again is a no-op for those and only resolves aliases
	// in files written before that. Absent = unadvised (the
	// createSubagentSettings default).
	const subagentSettings = createSubagentSettings(spec.settings, {
		...subagentLspWritethroughSettings(spec.settings),
		...(init.readSummarize === false ? { "read.summarize.enabled": false } : undefined),
		...(init.advisor
			? {
					"advisor.enabled": true,
					...(init.advisor !== "on"
						? {
								modelRoles: {
									...spec.settings.getModelRoles(),
									advisor: resolveAgentAdvisorRolePattern(init.advisor, spec.settings),
								},
							}
						: undefined),
				}
			: undefined),
		...compactionThresholdSettings(init.compactionThreshold),
	});
	// Keep the original primary, but retry policy belongs to the live owner.
	if (init.retryFallback) {
		reconcilePersistedRetryFallbackRole(
			subagentSettings,
			spec.settings,
			spec.modelRegistry,
			subagentRetryFallbackRole(ref.id),
			init.retryFallback,
			init.modelRole,
		);
	}
	// Account pools are owner policy, like the extension roots below: take the
	// live exact-name `task.agentAccountPools` entry, never a transcript copy.
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(spec.settings));
	const oauthAccountPools =
		init.agent && Object.hasOwn(agentAccountPools, init.agent) ? agentAccountPools[init.agent] : undefined;
	// Old JSONL recorded a resolved model for display, not proof of an explicit
	// pin. Resolve its role against live owner policy just like new role spawns.
	let revivedModel: Awaited<ReturnType<typeof resolveReviveModel>> | undefined;
	if (!init.perCallModel) {
		try {
			const discoverySession = parentSession ?? spec.root;
			const configuredAgent = init.agent
				? getAgent(
						[
							...(
								await discoverAgents(
									discoverySession.sessionManager.getCwd(),
									undefined,
									discoverySession.effectiveExtensionRoots,
								)
							).agents,
							...(parentSession?.getSessionAgents() ?? []),
						],
						init.agent,
					)
				: undefined;
			revivedModel = await resolveReviveModel({
				settings: spec.settings,
				agentName: init.agent ?? ref.displayName,
				agentModel: configuredAgent?.model ?? (init.modelRole ? `@${init.modelRole}` : undefined),
				spawnPattern: init.modelSelection?.kind === "spawn" ? init.modelSelection.pattern : undefined,
				sessionLocalModel: getExplicitReviveModel(reopened),
				modelRegistry: spec.modelRegistry,
				sessionId: reopened.getSessionId(),
				parentActiveModelPattern: parentSession?.model
					? formatModelStringWithRouting(parentSession.model)
					: undefined,
			});
		} catch (error) {
			await reopened.close();
			throw error;
		}
	}
	const artifactManager = spec.artifactManager;
	if (artifactManager) reopened.adoptArtifactManager(artifactManager);
	// A restricted persisted contract must not consult process-global MCP
	// state: same-name MCP tools are untrusted capability sources.
	const restrictToolNames = init.restrictToolNames === true;
	const mcpManager = restrictToolNames ? undefined : MCPManager.instance();
	// Subscribe before minting proxies so a manager change during startup is replayed on bind.
	// The revived session reopens its own view, keeping the tools its earlier requests rendered.
	const mcpFollower = mcpManager ? followMCPTools(mcpManager, { scope: reopened.getSessionId() }) : undefined;
	const mcpProxyTools = mcpFollower?.proxyTools() ?? [];

	let session: AgentSession;
	try {
		const sessionOptions: CreateAgentSessionOptions = {
			// A live authenticated parent can regrant an ordinary persisted lease;
			// exact journal metadata and canonical isolation ancestry still gate binding.
			cwd: spec.root.sessionManager.getCwd(),
			costGate: spec.costGate,
			authStorage: spec.authStorage,
			// Revived agents join the root session tree, so their observability
			// frames ride the same bus the RPC/collab surfaces subscribed to.
			subagentEventBus: spec.subagentEventBus,
			modelRegistry: spec.modelRegistry,
			...(perCallModel ? { model: perCallModel, thinkingLevel: init.perCallThinkingLevel ?? undefined } : {}),
			...(revivedModel
				? {
						model: revivedModel.model,
						thinkingLevel:
							!getExplicitReviveModel(reopened) &&
							reopened.getBranch().filter(entry => entry.type === "thinking_level_change").length <= 1 &&
							revivedModel.explicitThinkingLevel
								? revivedModel.thinkingLevel
								: undefined,
					}
				: {}),
			settings: subagentSettings,
			sessionManager: reopened,
			preservePrompt,
			agentId: ref.id,
			agentDisplayName: ref.displayName,
			// `agents` rule scoping keys on the durable definition name (see `persistedAgentName`).
			agentName: persistedAgentName(ref.displayName, init),
			parentTaskPrefix: ref.id,
			asyncJobManager: spec.asyncJobManager,
			parentAgentId: ref.parentId,
			oauthAccountPools,
			// A per-call model is held to the operator's current grants, not the transcript's,
			// never switches models, and keeps the live task.maxEffort ceiling the spawn ran under.
			...(assertApprovedModel
				? {
						thinkingLevelCeiling: cfgTaskMaxEffort.get(spec.settings),
						disableModelFallback: true,
						disableServerSideFallback: true,
						assertDispatchModel: (model: Model) => {
							assertApprovedModel(model);
							assertModelSupportsEffortCeiling(model, cfgTaskMaxEffort.get(spec.settings));
						},
					}
				: {}),
			expectedAgentRef: expectedRef,
			taskDepth,
			toolNames: init.tools,
			// The persisted enabled set includes tool commands: keep them as commands,
			// or they come back as top-level tools and change the replayed tool list.
			mountedToolNames: init.mountedTools,
			outputSchema: init.outputSchema,
			outputSchemaMode: init.outputSchemaMode,
			restrictToolNames: restrictToolNames || undefined,
			requireYieldTool: usesYield(init.outputSchema),
			systemPrompt: preservePrompt ? undefined : () => [...init.systemPrompt],
			// Inherit current owner policy, never extension authority from a transcript.
			extensionRoots: () => spec.root.effectiveExtensionRoots,
			preloadedPreparedExtensions: spec.preparedExtensions,
			// Old files predate persisted spawns: deny re-spawning rather than let
			// createAgentSession default to wildcard ("*").
			spawns: init.spawns ?? "",
			hasUI: false,
			enableLsp: restrictToolNames ? false : spec.enableLsp,
			...(restrictToolNames
				? {
						enableIrc: false,
						enableMCP: false,
						preloadedExtensionPaths: [],
						preloadedCustomToolPaths: [],
					}
				: {
						enableMCP: !mcpManager,
						mcpManager,
						mcpTools: mcpProxyTools.length > 0 ? mcpProxyTools : undefined,
						mcpToolScope: mcpFollower?.scope,
					}),
		};
		// A nested revival stays on its live parent's home, where its exact native
		// read is available. A remote root is authenticated by main's capability.
		const localParent = parentSession && isLocalAgentSession(parentSession) ? parentSession : undefined;
		const getParentTaskDetachSource = localParent
			? () => localParent.getTaskDetachSource?.()
			: spec.getParentTaskDetachSource;
		const authority = createTaskFactoryAuthority(
			{
				persistArtifacts: true,
				sessionFile: parentSession?.sessionManager.getSessionFile?.(),
				getParentTaskDetachSource,
				getParentTaskWorkspaceLifetime: localParent
					? () => localParent.getTaskWorkspaceLifetime?.()
					: spec.getParentTaskWorkspaceLifetime,
			},
			sessionFile,
		);
		await bindTaskFactoryAuthority(sessionOptions, authority, reopened);
		({ session } = await createAgentSession(sessionOptions));
		if (revivedModel?.model && !getExplicitReviveModel(reopened)) {
			const model = formatModelStringWithRouting(revivedModel.model);
			const previous = reopened.getBranch().findLast(entry => entry.type === "model_change");
			if (previous?.type !== "model_change" || previous.model !== model) {
				// This is a refreshed role selection, not a session-local pin.
				reopened.appendModelChange(model, revivedModel.role ?? "default", false, "role");
			}
		}
	} catch (error) {
		mcpFollower?.dispose();
		throw error;
	}
	// A per-call worker runs only on its exact saved model, never a similarly named survivor.
	if (init.perCallModel) {
		try {
			const saved = init.perCallModelIdentity!;
			const identity = session.model ? formatModelStringWithRouting(session.model) : undefined;
			if (identity !== saved) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model ${saved} is no longer available${identity ? ` (resolution found ${identity})` : ""}. A per-call worker revives only on its exact saved model.`,
				);
			}
			// An explicit unset selector must not inherit a new default while reviving.
			if (init.perCallThinkingLevel === null) session.setThinkingLevel(undefined);
		} catch (error) {
			mcpFollower?.dispose();
			await session.dispose();
			throw error;
		}
	}
	mcpFollower?.bind(session);
	// Clamp the active set to the persisted list: createAgentSession's
	// `alwaysInclude` can re-add non-defaultInactive extension/custom tools
	// the original run didn't carry. Unknown/missing names are ignored.
	await session.setActiveToolsByName([...init.tools, ...session.getMountedToolCommandNames()]);
	// The yield tool's schema carries the last batch's items; the replayed prefix must match it.
	if (init.workPoolYieldItems) await session.setWorkPoolYieldItems(init.workPoolYieldItems);
	// Wire the extension runtime exactly as the live executor does. Without
	// this the runner stays pre-init, every action method throws
	// `ExtensionRuntimeNotInitializedError`, and a `tool_call` handler that
	// touches a runtime action trips the fail-closed gate in `emitToolCall`,
	// blocking every tool — including the hidden `yield` — in the revived
	// agent. `session_start` also re-runs so extensions restore per-session
	// state (issue #8824).
	await initializeExtensions(session, {
		reportSendError: (action, err) => logger.error("Extension send failed", { action, error: err.message }),
		reportRuntimeError: err => logger.error("Extension error", { path: err.extensionPath, error: err.error }),
	});
	await replayRevivedAgentStart(session);
	// Cold revives must drive registry status themselves — createAgentSession
	// doesn't wire this generically (the live path does it in the executor).
	// The internal run-state signal precedes deferrable public `agent_end`,
	// keeping idle-TTL ownership synchronized even while prompts unwind.
	registry.syncSessionStatus(ref.id, session);
	attachIrcWakeTurnMonitor(session, {
		id: ref.id,
		agent: persistedAgentDefinition(ref.displayName, init),
		completionProbe: isCompletionProbeEnabled(spec.settings, taskDepth - 1),
		...softRequestBudgetFor(persistedAgentName(ref.displayName, init), spec.settings),
		eventBus: spec.eventBus,
		subagentEventBus: spec.subagentEventBus,
		sessionFile,
		outputSchema: init.outputSchema,
		outputSchemaMode: init.outputSchemaMode,
		// Anchor artifacts to the revived ref's own dir (its parent's children
		// dir), not the live root session's, matching the spawn callers (#11563).
		artifactsDir: path.dirname(sessionFile),
	});
	if (coldLegacyRefresh) {
		session.queueDeferredMessage({
			role: "custom",
			customType: "tool-roster-notice",
			content: prompt.render(toolRosterNoticePrompt, { coldLegacy: true }),
			details: { added: [], removed: [], coldLegacy: true },
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		session.emitNotice(
			"warning",
			`Subagent "${ref.id}" has no effective prompt snapshot and is older than one hour: revived normally, not cache-preserved. Its next actual request will capture a fresh snapshot.`,
			"preserve-prompt",
		);
	}
	return session;
}

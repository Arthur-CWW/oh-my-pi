/**
 * Fork-mode admission, §Privacy data-scope guard, read-only profile validation,
 * common child framing, and immutable batch seed preparation (`EGR-438`).
 */
import {
	type ApiKeyResolution,
	type ApiKeyResolver,
	isApiKeyResolver,
	type Model,
	resolveApiKeyOnce,
	resolvedApiKeyBearer,
	type ServiceTierByFamily,
	type Tool,
} from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-tui/chrome/local-date";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ForkFramingLabel, TaskItem, TaskParams } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type OAuthAccountPools, SessionAccountPoolScope, validateAgentAccountPools } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	resolveAgentModelSelection,
	resolveModelOverride,
} from "../config/model-resolver";
import forkSubagentSuffixTemplate from "../prompts/system/fork-subagent-suffix.md" with { type: "text" };
import type { AuthStorage } from "../session/auth-storage";
import { credentialPinHash } from "../session/credential-pin";
import type { DateCwdReminderSnapshot } from "../session/date-cwd-reminder";
import {
	applyDateCwdRemindersToMessages,
	canonicalJsonForWire,
	computeWireInputDigest,
	estimateForkPreflightBudget,
	type ForkDataScope,
	ForkSeedValidationError,
	type ProjectedForkSeed,
	selectAndProjectForkSeed,
} from "../session/fork-seed";
import { convertToLlm } from "../session/messages";
import type { PromptSnapshot } from "../session/preserve-prompt";
import type { ToolSession } from "../tools";
import { discoverAgents, getAgent } from "./discovery";
import {
	cfgTaskAgentAccountPools,
	cfgTaskAgentModelOverrides,
	cfgTaskDisabledAgents,
	cfgTaskMaxRecursionDepth,
	taskForkDisabledReason,
} from "./settings";
import { resolveSpawnPolicy } from "./spawn-policy";
import { type AgentDefinition, canSpawnAtDepth } from "./types";

const CONTEXT_SLOT = "\u0000fork-context\u0000";
const ASSIGNMENT_SLOT = "\u0000fork-assignment\u0000";

/**
 * Dedicated fork-safe immutable read-only tool allowlist for Slice 1.
 * Deliberately excludes state-mutating or session-control tools that sit at
 * approval tier "read" (`checkpoint`, `rewind`, `todo`, `recall`, `reflect`,
 * `retain`, `memory_edit`, `ask`, `wait`, `yield`).
 */
export const FORK_DEFAULT_READ_ONLY_TOOLS = ["read", "find", "grep", "glob", "ast_grep", "web_search"] as const;
export const FORK_SAFE_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(FORK_DEFAULT_READ_ONLY_TOOLS);

/** Single canonical full-history OpenAI Responses route supported in Slice 1. */
export const FORK_SLICE1_PROVIDER = "openai";
export const FORK_SLICE1_ENDPOINT = "https://api.openai.com/v1";

/** Compatible built-in read-only profile used when a fork call omits `agent`. */
export const FORK_READ_ONLY_PROFILE: AgentDefinition = {
	name: "fork",
	description: "Read-only forked child inheriting the caller's model context",
	systemPrompt: "",
	tools: [...FORK_DEFAULT_READ_ONLY_TOOLS],
	source: "bundled",
	readSummarize: false,
};

export class ForkAdmissionError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ForkAdmissionError";
	}
}

/**
 * Render the child's initial suffix prompt (placed AFTER the shared history,
 * never inside the inherited system prompt). Preserves interior whitespace.
 */
export function renderForkSuffixPrompt(context: string | undefined, assignment: string): string {
	const trimmedAssignment = assignment.trim().replace(/\r\n?/g, "\n");
	const trimmedContext = context?.trim().replace(/\r\n?/g, "\n") || undefined;
	return prompt
		.render(forkSubagentSuffixTemplate, {
			context: trimmedContext ? CONTEXT_SLOT : "",
			assignment: ASSIGNMENT_SLOT,
		})
		.replace(CONTEXT_SLOT, () => trimmedContext ?? "")
		.replace(ASSIGNMENT_SLOT, () => trimmedAssignment);
}

/**
 * Validate that `model` uses the single known full-history OpenAI Responses
 * route supported by Slice 1 (`provider: "openai"`, `api: "openai-responses"`,
 * canonical `https://api.openai.com/v1` endpoint, positive finite context window).
 */
export function assertSupportedForkRoute(model: Model | undefined): asserts model is Model {
	if (!model) {
		throw new ForkAdmissionError("Cannot fork: the caller has no resolved active model on a supported route.");
	}
	if (model.api !== "openai-responses") {
		throw new ForkAdmissionError(
			`Cannot fork: Slice 1 supports the full-history OpenAI Responses route only; active model ${model.provider}/${model.id} uses unsupported API "${model.api}".`,
		);
	}
	if (model.provider !== FORK_SLICE1_PROVIDER) {
		throw new ForkAdmissionError(
			`Cannot fork: Slice 1 supports the canonical "${FORK_SLICE1_PROVIDER}" Responses route only; provider "${model.provider}" is not supported in Slice 1.`,
		);
	}
	const endpoint = normalizeEndpointScope(model.baseUrl);
	if (endpoint !== FORK_SLICE1_ENDPOINT) {
		throw new ForkAdmissionError(
			`Cannot fork: Slice 1 supports the canonical OpenAI Responses endpoint (${FORK_SLICE1_ENDPOINT}) only; endpoint "${endpoint}" is not authorized for fork Slice 1.`,
		);
	}
	if (model.contextWindow === null || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
		throw new ForkAdmissionError(
			`Cannot fork: active model ${model.provider}/${model.id} has an unknown context window and cannot be preflighted safely.`,
		);
	}
}

function normalizeEndpointScope(baseUrl: string | undefined): string {
	if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) {
		throw new ForkAdmissionError(
			"Cannot fork: destination endpoint scope is unknown (missing model baseUrl). Failing closed.",
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		throw new ForkAdmissionError(
			"Cannot fork: destination endpoint scope is invalid or unparseable. Failing closed.",
		);
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
		throw new ForkAdmissionError(
			"Cannot fork: destination endpoint scope must be an explicit HTTP(S) URL. Failing closed.",
		);
	}
	const pathname = parsed.pathname.replace(/\/+$/, "");
	return `${parsed.origin}${pathname}`;
}

const UNKNOWN_SCOPE_PLACEHOLDERS = new Set(["", "unknown", "unset", "none", "null", "undefined"]);

function lookupHeaderCaseInsensitive(
	headers: Record<string, string> | undefined,
	names: readonly string[],
): { present: boolean; value?: string } {
	if (!headers) return { present: false };
	const wanted = new Set(names.map(name => name.toLowerCase()));
	for (const [key, value] of Object.entries(headers)) {
		if (!wanted.has(key.toLowerCase())) continue;
		return { present: true, value: typeof value === "string" ? value.trim() : "" };
	}
	return { present: false };
}

function resolveHeaderScopeValue(
	headers: Record<string, string> | undefined,
	names: readonly string[],
	label: "organization" | "project",
): string | undefined {
	const found = lookupHeaderCaseInsensitive(headers, names);
	if (!found.present) return undefined;
	const value = found.value ?? "";
	if (UNKNOWN_SCOPE_PLACEHOLDERS.has(value.toLowerCase())) {
		throw new ForkAdmissionError(`Cannot fork: destination ${label} scope is unknown or unset. Failing closed.`);
	}
	return value;
}

function sha256Hex(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function mergeHeadersCaseInsensitive(
	base: Record<string, string> | undefined,
	override: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!base && !override) return undefined;
	const merged = new Map<string, { key: string; value: string }>();
	for (const source of [base, override]) {
		if (!source) continue;
		for (const [key, value] of Object.entries(source)) {
			merged.set(key.toLowerCase(), { key, value });
		}
	}
	const out: Record<string, string> = {};
	for (const entry of merged.values()) out[entry.key] = entry.value;
	return out;
}

export interface ForkDispatchStreamOptions {
	readonly apiKey?: string | ApiKeyResolver;
	readonly headers?: Record<string, string>;
	readonly sessionId?: string;
}

/** Verified, pinned transport parameters returned by {@link ForkDispatchScopeGuard} for one request. */
export interface ForkPinnedTransport {
	readonly model: Model;
	readonly apiKey: string | ApiKeyResolver;
	readonly headers?: Record<string, string>;
}

export type ForkDispatchScopeGuard = (
	dispatchModel: Model,
	streamOptions?: ForkDispatchStreamOptions,
) => Promise<ForkPinnedTransport>;

export interface ResolveForkDataScopeOptions {
	model: Model;
	sessionId?: string;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	getApiKey?: ToolSession["getApiKey"];
	oauthAccountPools?: OAuthAccountPools;
	recordedCredentialPinHash?: string;
	credentialSourceSessionId?: string;
	/** Concrete per-request credential already selected by agent-loop/transport. */
	requestApiKey?: string | ApiKeyResolver;
	/** Pre-resolved ApiKeyResolution (avoids double-invoking a one-shot resolver). */
	resolvedRequestCredential?: ApiKeyResolution;
	/** Concrete per-request dynamic headers merged onto the outgoing transport request. */
	requestHeaders?: Record<string, string>;
}

interface MaterializedForkScope {
	readonly scope: ForkDataScope;
	readonly rawKey: string;
	readonly resolution?: ApiKeyResolution;
	readonly resolvedHeaders?: Record<string, string>;
}

async function resolveForkDataScopeMaterialized(options: ResolveForkDataScopeOptions): Promise<MaterializedForkScope> {
	const { model } = options;
	assertSupportedForkRoute(model);
	const endpoint = normalizeEndpointScope(model.baseUrl);
	const modelIdentity = formatModelStringWithRouting(model);

	let modelHeaders: Record<string, string> | undefined = model.headers;
	if (options.modelRegistry) {
		try {
			modelHeaders = await options.modelRegistry.resolveModelHeaders(model);
		} catch {
			throw new ForkAdmissionError(
				"Cannot fork: failed to resolve destination endpoint/project headers. Failing closed.",
			);
		}
	} else if (model.resolveHeaders) {
		try {
			modelHeaders = await model.resolveHeaders();
		} catch {
			throw new ForkAdmissionError(
				"Cannot fork: failed to resolve destination endpoint/project headers. Failing closed.",
			);
		}
	}
	const resolvedHeaders = mergeHeadersCaseInsensitive(modelHeaders, options.requestHeaders);

	let orgId = resolveHeaderScopeValue(
		resolvedHeaders,
		["openai-organization", "x-openai-organization", "x-org-id"],
		"organization",
	);
	let projectId = resolveHeaderScopeValue(
		resolvedHeaders,
		["openai-project", "x-openai-project", "x-project-id"],
		"project",
	);
	const explicitAuthHeader = lookupHeaderCaseInsensitive(resolvedHeaders, ["authorization"]);
	const authHeaderCredential =
		explicitAuthHeader.present && explicitAuthHeader.value
			? explicitAuthHeader.value.replace(/^bearer\s+/i, "").trim()
			: undefined;
	if (
		explicitAuthHeader.present &&
		(!authHeaderCredential || UNKNOWN_SCOPE_PLACEHOLDERS.has(authHeaderCredential.toLowerCase()))
	) {
		throw new ForkAdmissionError("Cannot fork: explicit Authorization header is empty or unknown. Failing closed.");
	}

	// Concrete request-level credential already materialized by agent-loop/transport.
	if (options.resolvedRequestCredential !== undefined || options.requestApiKey !== undefined) {
		let capturedResolution: ApiKeyResolution = options.resolvedRequestCredential;
		const rawKey =
			options.resolvedRequestCredential !== undefined
				? resolvedApiKeyBearer(options.resolvedRequestCredential)
				: await resolveApiKeyOnce(options.requestApiKey, undefined, resolved => {
						capturedResolution = resolved;
					});
		if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
			throw new ForkAdmissionError(
				`Cannot fork: materialized request credential for provider "${model.provider}" is empty or unknown. Failing closed.`,
			);
		}
		if (authHeaderCredential !== undefined && authHeaderCredential !== rawKey) {
			throw new ForkAdmissionError(
				`Cannot fork: explicit Authorization header conflicts with materialized request credential for provider "${model.provider}". Failing closed.`,
			);
		}
		const resolvedOAuthIdentity =
			capturedResolution !== undefined && typeof capturedResolution !== "string"
				? capturedResolution.oauthIdentity
				: undefined;
		const authStorage = options.authStorage ?? options.modelRegistry?.authStorage;
		const origin = authStorage?.keys.source(model.provider);
		const hasPoolForProvider =
			options.oauthAccountPools !== undefined && Object.hasOwn(options.oauthAccountPools, model.provider);
		if (resolvedOAuthIdentity || (authStorage && (hasPoolForProvider || origin?.kind === "oauth"))) {
			const accounts = authStorage?.oauth.accounts(model.provider, options.sessionId) ?? [];
			const activeAccount =
				resolvedOAuthIdentity ??
				authStorage?.oauth.identity(model.provider, options.sessionId) ??
				accounts.find(account => account.active) ??
				(accounts.length === 1 ? accounts[0] : undefined);
			if (!activeAccount) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account identity for provider "${model.provider}" is unknown on materialized request. Failing closed.`,
				);
			}
			const accountHash = credentialPinHash(model.provider, activeAccount);
			if (!accountHash) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account for provider "${model.provider}" has no verifiable account identity. Failing closed.`,
				);
			}
			if (activeAccount.orgId) {
				if (orgId !== undefined && orgId !== activeAccount.orgId) {
					throw new ForkAdmissionError(
						"Cannot fork: conflicting organization scope between request headers and resolved OAuth account. Failing closed.",
					);
				}
				orgId = activeAccount.orgId;
			}
			if (activeAccount.projectId) {
				if (projectId !== undefined && projectId !== activeAccount.projectId) {
					throw new ForkAdmissionError(
						"Cannot fork: conflicting project scope between request headers and resolved OAuth account. Failing closed.",
					);
				}
				projectId = activeAccount.projectId;
			}
			return {
				scope: Object.freeze({
					provider: model.provider,
					modelIdentity,
					api: model.api,
					endpoint,
					...(orgId !== undefined ? { orgId } : {}),
					...(projectId !== undefined ? { projectId } : {}),
					credentialKind: "oauth",
					accountHash,
					credentialFingerprint: sha256Hex(rawKey),
				}),
				rawKey,
				resolution: capturedResolution ?? rawKey,
				resolvedHeaders,
			};
		}
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: options.getApiKey ? "custom" : (origin?.kind ?? "custom"),
				credentialFingerprint: sha256Hex(rawKey),
			}),
			rawKey,
			resolution: capturedResolution ?? rawKey,
			resolvedHeaders,
		};
	}

	// Custom getApiKey resolver (explicit test/SDK hook)
	if (options.getApiKey) {
		const resolved = await options.getApiKey(model);
		let capturedResolution: ApiKeyResolution;
		const rawKey = await resolveApiKeyOnce(resolved, undefined, value => {
			capturedResolution = value;
		});
		if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
			throw new ForkAdmissionError(
				`Cannot fork: destination credential scope for provider "${model.provider}" is unknown (no credential resolved). Failing closed.`,
			);
		}
		if (authHeaderCredential !== undefined && authHeaderCredential !== rawKey) {
			throw new ForkAdmissionError(
				`Cannot fork: explicit Authorization header conflicts with resolved credential for provider "${model.provider}". Failing closed.`,
			);
		}
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: "custom",
				credentialFingerprint: sha256Hex(rawKey),
			}),
			rawKey,
			resolution: capturedResolution ?? rawKey,
			resolvedHeaders,
		};
	}

	const authStorage = options.authStorage ?? options.modelRegistry?.authStorage;
	if (!authStorage && !options.modelRegistry) {
		throw new ForkAdmissionError(
			`Cannot fork: credential storage is unavailable for provider "${model.provider}"; cannot verify destination data scope. Failing closed.`,
		);
	}

	const hasPoolForProvider =
		options.oauthAccountPools !== undefined && Object.hasOwn(options.oauthAccountPools, model.provider);
	const probeSessionId = hasPoolForProvider ? `fork-scope-probe:${Bun.randomUUIDv7()}` : options.sessionId;
	let poolScope: SessionAccountPoolScope | undefined;
	if (hasPoolForProvider && authStorage && probeSessionId) {
		if (options.credentialSourceSessionId) {
			authStorage.sessions.inherit(options.credentialSourceSessionId, probeSessionId, () => true);
		}
		poolScope = new SessionAccountPoolScope(authStorage, options.oauthAccountPools!, probeSessionId);
	}

	try {
		const effectiveRegistry =
			poolScope && options.modelRegistry ? poolScope.registry(options.modelRegistry) : options.modelRegistry;
		const origin = authStorage?.keys.source(model.provider);

		if (hasPoolForProvider || origin?.kind === "oauth") {
			if (!authStorage) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account scope for provider "${model.provider}" cannot be verified without AuthStorage. Failing closed.`,
				);
			}
			const resolvedKey = effectiveRegistry
				? await effectiveRegistry.getApiKey(model, probeSessionId)
				: await authStorage.keys.get(model.provider, probeSessionId, { modelId: model.id });
			if (typeof resolvedKey !== "string" || resolvedKey.trim().length === 0) {
				throw new ForkAdmissionError(
					`Cannot fork: no OAuth credential resolved for provider "${model.provider}" within the target account scope. Failing closed.`,
				);
			}
			const accounts = authStorage.oauth.accounts(model.provider, probeSessionId);
			const activeAccount =
				authStorage.oauth.identity(model.provider, probeSessionId) ??
				accounts.find(account => account.active) ??
				(accounts.length === 1 ? accounts[0] : undefined);
			if (!activeAccount) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account identity for provider "${model.provider}" is unknown. Failing closed.`,
				);
			}
			const accountHash = credentialPinHash(model.provider, activeAccount);
			if (!accountHash) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account for provider "${model.provider}" has no verifiable account identity. Failing closed.`,
				);
			}
			if (activeAccount.orgId) {
				if (orgId !== undefined && orgId !== activeAccount.orgId) {
					throw new ForkAdmissionError(
						"Cannot fork: conflicting organization scope between request headers and resolved OAuth account. Failing closed.",
					);
				}
				orgId = activeAccount.orgId;
			}
			if (activeAccount.projectId) {
				if (projectId !== undefined && projectId !== activeAccount.projectId) {
					throw new ForkAdmissionError(
						"Cannot fork: conflicting project scope between request headers and resolved OAuth account. Failing closed.",
					);
				}
				projectId = activeAccount.projectId;
			}
			if (
				!hasPoolForProvider &&
				options.recordedCredentialPinHash &&
				options.recordedCredentialPinHash !== accountHash
			) {
				throw new ForkAdmissionError(
					`Cannot fork: active OAuth account for provider "${model.provider}" differs from the source session's serving account. Failing closed.`,
				);
			}
			if (authHeaderCredential !== undefined && authHeaderCredential !== resolvedKey) {
				throw new ForkAdmissionError(
					`Cannot fork: explicit Authorization header conflicts with resolved OAuth credential for provider "${model.provider}". Failing closed.`,
				);
			}
			return {
				scope: Object.freeze({
					provider: model.provider,
					modelIdentity,
					api: model.api,
					endpoint,
					...(orgId !== undefined ? { orgId } : {}),
					...(projectId !== undefined ? { projectId } : {}),
					credentialKind: "oauth",
					accountHash,
					credentialFingerprint: sha256Hex(resolvedKey),
				}),
				rawKey: resolvedKey,
				resolvedHeaders,
			};
		}

		const resolvedKey = effectiveRegistry
			? await effectiveRegistry.getApiKey(model, probeSessionId)
			: await authStorage?.keys.get(model.provider, probeSessionId, { modelId: model.id });
		if (typeof resolvedKey !== "string" || resolvedKey.trim().length === 0) {
			throw new ForkAdmissionError(
				`Cannot fork: no credential resolved for provider "${model.provider}"; destination data scope is unknown. Failing closed.`,
			);
		}
		if (authHeaderCredential !== undefined && authHeaderCredential !== resolvedKey) {
			throw new ForkAdmissionError(
				`Cannot fork: explicit Authorization header conflicts with resolved credential for provider "${model.provider}". Failing closed.`,
			);
		}
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: origin?.kind ?? "api_key",
				credentialFingerprint: sha256Hex(resolvedKey),
			}),
			rawKey: resolvedKey,
			resolvedHeaders,
		};
	} finally {
		poolScope?.release();
	}
}

/**
 * Resolve the effective provider/account/endpoint/project privacy scope for a
 * materialized transport request or destination arm. Fails closed when any
 * required scope dimension is missing or unknown.
 */
export async function resolveForkDataScope(options: ResolveForkDataScopeOptions): Promise<ForkDataScope> {
	return (await resolveForkDataScopeMaterialized(options)).scope;
}

/** Fail closed if destination data scope differs from the source scope on any dimension. */
export function assertMatchingForkDataScope(
	source: ForkDataScope,
	destination: ForkDataScope,
	contextLabel: string,
): void {
	if (
		source.api !== destination.api ||
		source.provider !== destination.provider ||
		source.modelIdentity !== destination.modelIdentity
	) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination route (${destination.modelIdentity}, ${destination.api}) does not match source route (${source.modelIdentity}, ${source.api}). Failing closed.`,
		);
	}
	if (source.endpoint !== destination.endpoint) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination endpoint scope differs from source endpoint scope. Failing closed.`,
		);
	}
	if (source.orgId !== destination.orgId) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination organization scope differs from source organization scope. Failing closed.`,
		);
	}
	if (source.projectId !== destination.projectId) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination project scope differs from source project scope. Failing closed.`,
		);
	}
	if (source.credentialKind !== destination.credentialKind) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination credential source differs from source credential source. Failing closed.`,
		);
	}
	if (
		(source.accountHash !== undefined || destination.accountHash !== undefined) &&
		source.accountHash !== destination.accountHash
	) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination credential account differs from source credential account. Failing closed.`,
		);
	}
	if (
		(source.credentialFingerprint !== undefined || destination.credentialFingerprint !== undefined) &&
		source.credentialFingerprint !== destination.credentialFingerprint
	) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination resolved credential differs from source resolved credential. Failing closed.`,
		);
	}
}

function assertReadOnlyForkAgent(agent: AgentDefinition, label: string): void {
	if (!agent.tools?.length || !agent.tools.every(tool => FORK_SAFE_READ_ONLY_TOOL_SET.has(tool))) {
		const disallowed = (agent.tools ?? []).filter(tool => !FORK_SAFE_READ_ONLY_TOOL_SET.has(tool));
		const detail =
			disallowed.length > 0
				? `non-fork-safe tools: ${disallowed.join(", ")}`
				: "unrestricted default write-capable toolset";
		throw new ForkAdmissionError(
			`${label}: fork Slice 1 requires a strictly immutable read-only agent profile; "${agent.name}" is not allowed (${detail}). Omit \`agent\` to use the built-in read-only fork profile, or choose an immutable read-only agent.`,
		);
	}
	if (agent.spawns !== undefined) {
		throw new ForkAdmissionError(
			`${label}: fork Slice 1 does not allow recursive spawning profiles ("${agent.name}" declares \`spawns\`).`,
		);
	}
}

function assertNoFirmModelPinConflict(options: {
	agent: AgentDefinition;
	isSessionAgent: boolean;
	parentModel: Model;
	settings: ToolSession["settings"];
	modelRegistry: ModelRegistry | undefined;
	agentModelOverrides: Record<string, string | string[]>;
	label: string;
}): void {
	const { agent, isSessionAgent, parentModel, settings, modelRegistry, agentModelOverrides, label } = options;
	const parentIdentity = formatModelStringWithRouting(parentModel);
	const settingsOverride = agentModelOverrides[agent.name];

	const checkSelectorConflict = (patterns: string | string[] | undefined, sourceDescription: string): void => {
		if (patterns === undefined) return;
		const resolvedSelection = resolveAgentModelSelection({
			settingsOverride: sourceDescription.includes("task.agentModelOverrides") ? patterns : undefined,
			agentModel: sourceDescription.includes("task.agentModelOverrides") ? undefined : patterns,
			settings,
		});
		if (resolvedSelection.patterns.length === 0) return;
		if (!modelRegistry) {
			// Without a registry, compare literal selectors directly (fail closed if non-matching).
			const matchesLiteral = resolvedSelection.patterns.some(
				pattern => pattern.trim() === parentIdentity || pattern.trim().startsWith(`${parentIdentity}:`),
			);
			if (!matchesLiteral) {
				throw new ForkAdmissionError(
					`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} pins ${JSON.stringify(resolvedSelection.patterns)}, caller is on ${parentIdentity}). Fork Slice 1 requires fixed same-model execution and never silently substitutes a different model.`,
				);
			}
			return;
		}
		const resolved = resolveModelOverride(resolvedSelection.patterns, modelRegistry, settings);
		if (!resolved.model) {
			throw new ForkAdmissionError(
				`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} pins ${JSON.stringify(resolvedSelection.patterns)}, which does not resolve to caller model ${parentIdentity}).`,
			);
		}
		const resolvedIdentity = formatModelStringWithRouting(resolved.model);
		if (resolvedIdentity !== parentIdentity) {
			throw new ForkAdmissionError(
				`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} resolves to ${resolvedIdentity}, caller is on ${parentIdentity}). Fork Slice 1 requires fixed same-model execution; omit \`agent\` or use a read-only profile without a conflicting pin.`,
			);
		}
	};

	if (settingsOverride !== undefined) {
		checkSelectorConflict(settingsOverride, `task.agentModelOverrides.${agent.name}`);
	}
	if (isSessionAgent && agent.model?.length) {
		checkSelectorConflict(agent.model, "user-tagged session agent model pin");
	} else if (agent.model?.length) {
		checkSelectorConflict(agent.model, `agent "${agent.name}" frontmatter model`);
	}
}

export interface PreparedForkArm {
	readonly index: number;
	readonly item: TaskItem;
	readonly agent: AgentDefinition;
	readonly suffixPrompt: string;
	readonly assignment: string;
	readonly oauthAccountPools?: OAuthAccountPools;
	readonly assertDispatchScope: ForkDispatchScopeGuard;
}

export interface PreparedForkBatch {
	readonly seed: ProjectedForkSeed;
	readonly model: Model;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly serviceTier?: ServiceTierByFamily;
	readonly dataScope: ForkDataScope;
	readonly framing: ForkFramingLabel;
	readonly framingReason: string;
	readonly systemPrompt: readonly string[];
	readonly allowedToolNames: readonly string[];
	readonly preservedPromptSnapshot?: PromptSnapshot;
	readonly promptCacheKey?: string;
	readonly dateCwdReminders?: DateCwdReminderSnapshot;
	readonly reminderEnvironment?: { cwd: string; date: string };
	readonly arms: readonly PreparedForkArm[];
}

/** Per-child execution seed passed from `TaskTool` → `structured-subagent` → `executor` → `sdk`. */
export interface ForkExecutionSeed {
	readonly seed: ProjectedForkSeed;
	readonly model: Model;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly serviceTier?: ServiceTierByFamily;
	readonly dataScope: ForkDataScope;
	readonly framing: ForkFramingLabel;
	readonly framingReason: string;
	readonly systemPrompt: readonly string[];
	readonly allowedToolNames: readonly string[];
	readonly preservedPromptSnapshot?: PromptSnapshot;
	readonly promptCacheKey?: string;
	readonly dateCwdReminders?: DateCwdReminderSnapshot;
	readonly reminderEnvironment?: { cwd: string; date: string };
	readonly suffixPrompt: string;
	readonly assertDispatchScope: ForkDispatchScopeGuard;
}

function rejectOutOfScopeForkParams(params: TaskParams, items: readonly TaskItem[]): void {
	if (isRecord(params) && Object.hasOwn(params, "compare") && params.compare !== undefined) {
		throw new ForkAdmissionError(
			"`compare` / judge execution is out of scope for fork Slice 1. Omit `compare` and use batch `tasks[]` to compare suffixes against one frozen seed.",
		);
	}
	if (params.model !== undefined) {
		throw new ForkAdmissionError(
			"Model overrides (`model`) are not supported in fork Slice 1; forked children use the caller's exact resolved model and route.",
		);
	}
	if (params.effort !== undefined) {
		throw new ForkAdmissionError(
			"Effort overrides (`effort`) are not supported in fork Slice 1; forked children inherit the caller's resolved effort.",
		);
	}
	if (params.isolated === true) {
		throw new ForkAdmissionError(
			"Isolated write workspaces (`isolated: true`) are not supported in fork Slice 1; fork Slice 1 runs read-only child profiles only.",
		);
	}
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const label = `Task ${i + 1}${item.name ? ` (\`${item.name}\`)` : ""}`;
		if (item.model !== undefined) {
			throw new ForkAdmissionError(
				`${label}: model overrides (\`model\`) are not supported in fork Slice 1; forked children use the caller's exact resolved model and route.`,
			);
		}
		if (item.effort !== undefined) {
			throw new ForkAdmissionError(
				`${label}: effort overrides (\`effort\`) are not supported in fork Slice 1; forked children inherit the caller's resolved effort.`,
			);
		}
		if (item.isolated === true) {
			throw new ForkAdmissionError(
				`${label}: isolated write workspaces (\`isolated: true\`) are not supported in fork Slice 1; fork Slice 1 runs read-only child profiles only.`,
			);
		}
		if (item.tools?.length) {
			throw new ForkAdmissionError(`${label}: parent-kernel eval \`tools\` are not permitted in fork Slice 1.`);
		}
		if (item.steps !== undefined) {
			throw new ForkAdmissionError(
				`${label}: multi-step \`steps\` are not supported in fork Slice 1; provide a single \`task\` assignment.`,
			);
		}
	}
}

function buildToolSchemasForEstimate(session: ToolSession, toolNames: readonly string[]): Tool[] {
	const tools: Tool[] = [];
	for (const name of toolNames) {
		const registered = session.getToolByName?.(name) ?? session.toolRegistry?.get(name);
		if (registered) {
			tools.push({
				name: registered.name,
				description: registered.description,
				parameters: registered.parameters,
			});
		} else {
			tools.push({
				name,
				description: "",
				parameters: { type: "object", properties: {} } as unknown as Tool["parameters"],
			});
		}
	}
	return tools;
}

function canonicalReadOnlyTools(tools: readonly string[] | undefined, session: ToolSession): string[] {
	const safe = (tools ?? FORK_DEFAULT_READ_ONLY_TOOLS).filter(name => FORK_SAFE_READ_ONLY_TOOL_SET.has(name));
	const intersected = session.isToolActive
		? safe.filter(name => session.isToolActive!(name))
		: session.toolRegistry
			? safe.filter(name => session.toolRegistry!.has(name))
			: safe;
	return Array.from(new Set(intersected));
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

function inspectSnapshotTools(
	snapshot: PromptSnapshot,
	allowedToolSet: ReadonlySet<string>,
): { unavailableTools: string[]; disallowedWireTools: string[] } {
	const declaredNames = new Set<string>();
	if (snapshot.toolSchemas) {
		for (const tool of snapshot.toolSchemas) declaredNames.add(tool.name);
	} else if (snapshot.activeToolNames) {
		for (const name of snapshot.activeToolNames) declaredNames.add(name);
	} else {
		for (const tool of snapshot.executionToolSchemas) declaredNames.add(tool.name);
	}
	const unavailableTools = Array.from(declaredNames).filter(name => !allowedToolSet.has(name));

	// Strictly validate EVERY post-hook wire tool declaration in `providerPrefix.fields.tools`:
	// reject any unnamed, non-function, provider-executed (e.g. `code_interpreter`,
	// `web_search_preview`, `file_search`, `mcp`), or disallowed tool before replay!
	const disallowedWireTools: string[] = [];
	const wireTools = snapshot.providerPrefix?.fields?.tools;
	if (wireTools !== undefined && !Array.isArray(wireTools)) {
		disallowedWireTools.push("<invalid-wire-tools>");
	} else if (Array.isArray(wireTools)) {
		for (const tool of wireTools) {
			if (!isRecord(tool)) {
				disallowedWireTools.push("<non-object-wire-tool>");
				continue;
			}
			const toolType = typeof tool.type === "string" ? tool.type : "";
			if (toolType !== "function") {
				disallowedWireTools.push(toolType ? `provider-executed:${toolType}` : "<unnamed-wire-tool>");
				continue;
			}
			const wireName =
				typeof tool.name === "string"
					? tool.name.trim()
					: isRecord(tool.function) && typeof tool.function.name === "string"
						? tool.function.name.trim()
						: "";
			if (!wireName) {
				disallowedWireTools.push("<unnamed-function-tool>");
				continue;
			}
			if (!FORK_SAFE_READ_ONLY_TOOL_SET.has(wireName) || !allowedToolSet.has(wireName)) {
				disallowedWireTools.push(wireName);
			}
		}
	}
	return { unavailableTools, disallowedWireTools };
}

/**
 * Validate, authorize, privacy-check, pin, project, and preflight a fork batch
 * BEFORE any child ID is allocated, journaled, or dispatched.
 */
export async function prepareForkBatch(options: {
	session: ToolSession;
	toolCallId: string;
	params: TaskParams;
	items: readonly TaskItem[];
	blockedAgent?: string;
}): Promise<PreparedForkBatch> {
	const { session, toolCallId, params, items, blockedAgent } = options;

	// 1. Reload operator settings and enforce operator opt-in gate (project cannot grant it).
	await session.settings.reloadFromDisk({ includeParents: true });
	const disabledReason = taskForkDisabledReason(session.settings);
	if (disabledReason) {
		throw new ForkAdmissionError(disabledReason);
	}

	// 2. Reject out-of-scope Slice 1 controls upfront.
	rejectOutOfScopeForkParams(params, items);

	// 3. Enforce recursion depth and spawn policy.
	const taskDepth = session.taskDepth ?? 0;
	const maxDepth = cfgTaskMaxRecursionDepth.get(session.settings);
	if (!canSpawnAtDepth(maxDepth, taskDepth)) {
		throw new ForkAdmissionError(`Cannot fork at task depth ${taskDepth}; maximum recursion depth is ${maxDepth}.`);
	}
	const spawnPolicy = resolveSpawnPolicy(session.getSessionSpawns());
	if (!spawnPolicy.enabled) {
		throw new ForkAdmissionError(`Cannot fork: subagent spawning is disabled (${spawnPolicy.allowedErrorText}).`);
	}

	// 4. Verify source session journal exists and capture triggering request if available.
	const sourceManager = session.sessionManager;
	if (!sourceManager) {
		throw new ForkAdmissionError("Cannot fork: the caller has no session journal available to project from.");
	}
	const sourceSessionId = sourceManager.getSessionId?.() ?? session.getSessionId?.() ?? null;
	if (!sourceSessionId) {
		throw new ForkAdmissionError("Cannot fork: the caller has no identifiable source session ID.");
	}
	const triggerCapture = params.fork === "here" ? session.getForkSourceSnapshot?.(toolCallId) : undefined;
	const sourceModel = triggerCapture?.model ?? session.getActiveModel?.();
	assertSupportedForkRoute(sourceModel);

	// 5. Resolve and validate source §Privacy data scope BEFORE journaling or dispatching any child.
	// When a triggering model-request capture exists, require its captured materialized scope
	// rather than silently trusting current credentials.
	const parentCredentialSessionId = session.getCredentialSourceSessionId?.() ?? sourceSessionId;
	const recordedCredentialPinHash = sourceManager.getCredentialPins?.().get(sourceModel.provider)?.hash;
	if (triggerCapture && !triggerCapture.dataScope) {
		throw new ForkAdmissionError(
			"Cannot fork: triggering model request did not capture a verified data scope. Failing closed.",
		);
	}
	const liveParentScope = await resolveForkDataScope({
		model: sourceModel,
		sessionId: parentCredentialSessionId,
		authStorage: session.authStorage,
		modelRegistry: session.modelRegistry,
		getApiKey: session.getApiKey,
		recordedCredentialPinHash,
	});
	const sourceScope = triggerCapture?.dataScope ?? liveParentScope;
	if (triggerCapture?.dataScope) {
		assertMatchingForkDataScope(triggerCapture.dataScope, liveParentScope, "source session");
	}

	// 6. Discover and validate every arm's read-only agent profile, firm pins, and per-arm §Privacy scope.
	const discovery = await discoverAgents(session.cwd, undefined, session.effectiveExtensionRoots?.());
	const sessionAgents = session.getSessionAgents?.() ?? [];
	const allAgents = [...discovery.agents, ...sessionAgents];
	const disabledAgents = cfgTaskDisabledAgents.get(session.settings);
	const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
	const planMode = session.getPlanModeState?.()?.enabled === true;

	const resolvedArmProfiles: Array<{
		index: number;
		item: TaskItem;
		agent: AgentDefinition;
		allowedToolNames: string[];
		oauthAccountPools?: OAuthAccountPools;
		assignment: string;
		suffixPrompt: string;
	}> = [];

	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const label = `Task ${i + 1}${item.name ? ` (\`${item.name}\`)` : ""}`;
		const explicitAgentName = item.agent?.trim() || undefined;

		let agent: AgentDefinition;
		let isSessionAgent = false;
		if (explicitAgentName) {
			if (blockedAgent && blockedAgent === explicitAgentName) {
				throw new ForkAdmissionError(`${label}: cannot spawn "${blockedAgent}" from within itself.`);
			}
			if (spawnPolicy.allowedAgents !== null && !spawnPolicy.allowedAgents.includes(explicitAgentName)) {
				throw new ForkAdmissionError(
					`${label}: cannot spawn "${explicitAgentName}". Allowed: ${spawnPolicy.allowedErrorText}`,
				);
			}
			const found = getAgent(allAgents, explicitAgentName);
			if (!found) {
				if (explicitAgentName === FORK_READ_ONLY_PROFILE.name) {
					agent = FORK_READ_ONLY_PROFILE;
				} else {
					const available = allAgents.map(candidate => candidate.name).join(", ") || "none";
					throw new ForkAdmissionError(`${label}: unknown agent "${explicitAgentName}". Available: ${available}`);
				}
			} else {
				agent = found;
				isSessionAgent = sessionAgents.includes(found);
			}
		} else if (spawnPolicy.allowedAgents !== null) {
			const fallbackName = spawnPolicy.defaultAgent;
			const found = getAgent(allAgents, fallbackName);
			if (!found) {
				throw new ForkAdmissionError(`${label}: default allowed agent "${fallbackName}" was not found.`);
			}
			agent = found;
			isSessionAgent = sessionAgents.includes(found);
		} else {
			agent = FORK_READ_ONLY_PROFILE;
		}
		// Enforce disabled-agent policy uniformly for both explicit and implicit profiles.
		if (disabledAgents.includes(agent.name)) {
			throw new ForkAdmissionError(`${label}: agent "${agent.name}" is disabled in settings.`);
		}

		assertReadOnlyForkAgent(agent, label);
		assertNoFirmModelPinConflict({
			agent,
			isSessionAgent,
			parentModel: sourceModel,
			settings: session.settings,
			modelRegistry: session.modelRegistry,
			agentModelOverrides,
			label,
		});

		const oauthAccountPools = Object.hasOwn(agentAccountPools, agent.name)
			? agentAccountPools[agent.name]
			: undefined;
		const armScope = await resolveForkDataScope({
			model: sourceModel,
			sessionId: parentCredentialSessionId,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			getApiKey: session.getApiKey,
			oauthAccountPools,
			credentialSourceSessionId: parentCredentialSessionId,
			recordedCredentialPinHash,
		});
		assertMatchingForkDataScope(sourceScope, armScope, label);

		const baseTools = canonicalReadOnlyTools(agent.tools, session);
		const effectiveTools = planMode
			? baseTools.filter(
					name =>
						name === "read" || name === "grep" || name === "glob" || name === "web_search" || name === "ast_grep",
				)
			: baseTools;
		if (effectiveTools.length === 0) {
			throw new ForkAdmissionError(
				`${label}: no fork-safe read-only tools permitted by both caller grants and agent "${agent.name}".`,
			);
		}

		const assignment = (item.task ?? "").trim();
		const suffixPrompt = renderForkSuffixPrompt(params.context, assignment);

		resolvedArmProfiles.push({
			index: i,
			item,
			agent: {
				...agent,
				tools: effectiveTools,
				spawns: undefined,
				prewalk: undefined,
				advisor: undefined,
			},
			allowedToolNames: effectiveTools,
			oauthAccountPools,
			assignment,
			suffixPrompt,
		});
	}

	// Enforce one compatible read-only tool profile across the entire batch.
	const batchToolNames = resolvedArmProfiles[0]!.allowedToolNames;
	for (let i = 1; i < resolvedArmProfiles.length; i++) {
		if (!sameStringList(batchToolNames, resolvedArmProfiles[i]!.allowedToolNames)) {
			throw new ForkAdmissionError(
				"Fork Slice 1 requires all arms in a batch to share one compatible read-only tool profile; make separate calls for distinct profiles.",
			);
		}
	}

	// 7. Select, freeze, and project the single immutable seed for the whole batch.
	const sourceEntriesSnapshot = sourceManager.getEntries();
	const activeBranchSnapshot = sourceManager.getBranch();
	const artifactManager = session.getArtifactManager?.() ?? null;
	const readArtifact = artifactManager
		? async (id: string): Promise<string | null> => {
				const artifactPath = await artifactManager.getPath(id);
				if (!artifactPath) return null;
				try {
					return await Bun.file(artifactPath).text();
				} catch {
					return null;
				}
			}
		: undefined;

	let seed: ProjectedForkSeed;
	try {
		seed = await selectAndProjectForkSeed({
			requestedFork: params.fork,
			toolCallId,
			sourceSessionId,
			sourceEntries: sourceEntriesSnapshot,
			activeBranch: activeBranchSnapshot,
			model: sourceModel,
			triggerCapture,
			readArtifact,
		});
	} catch (error) {
		if (error instanceof ForkSeedValidationError) {
			throw new ForkAdmissionError(error.message, { cause: error });
		}
		throw error;
	}
	if (seed.pinnedArtifacts.length > 0 && !session.getSessionFile()) {
		throw new ForkAdmissionError(
			"Cannot fork: projected history references immutable spill artifact(s) that require persisted child storage for independent retention.",
		);
	}

	// Race check: invalidate admission if the source session switched, reset, or dropped the cut from the active branch.
	const currentSessionId = sourceManager.getSessionId?.() ?? session.getSessionId?.() ?? null;
	if (currentSessionId !== sourceSessionId) {
		throw new ForkAdmissionError(
			"Source session changed during fork admission; aborting with zero children created.",
		);
	}
	const currentActiveBranch = sourceManager.getBranch();
	let currentResetIdx = -1;
	for (let i = currentActiveBranch.length - 1; i >= 0; i--) {
		if (currentActiveBranch[i]?.type === "reset_boundary") {
			currentResetIdx = i;
			break;
		}
	}
	const currentCutIdx = currentActiveBranch.findIndex(entry => entry.id === seed.actualEntryId);
	if (currentCutIdx < 0 || currentCutIdx <= currentResetIdx) {
		throw new ForkAdmissionError(
			`Source entry "${seed.actualEntryId}" is no longer on the active branch after /clear during fork admission; aborting with zero children created.`,
		);
	}

	// 8. Resolve framing: preserve parent prefix only when `"here"` + snapshot + no unavailable tools advertised;
	// otherwise re-render ONE common child framing from approved read-only schemas and label accordingly.
	const parentSnapshot = triggerCapture?.promptSnapshot;
	const allowedToolSet = new Set(batchToolNames);
	const parentBaseSystemPrompt = parentSnapshot?.systemPrompt?.length
		? [...parentSnapshot.systemPrompt]
		: session.getBaseSystemPrompt?.().length
			? [...session.getBaseSystemPrompt()]
			: [];

	let framing: ForkFramingLabel;
	let framingReason: string;
	let childSystemPrompt: readonly string[];
	let preservedPromptSnapshot: PromptSnapshot | undefined;
	let promptCacheKey: string | undefined;
	let framingToolSchemas: Tool[];

	const inspectedTools = parentSnapshot
		? inspectSnapshotTools(parentSnapshot, allowedToolSet)
		: { unavailableTools: [], disallowedWireTools: [] };
	const unavailableParentTools = Array.from(
		new Set([...inspectedTools.unavailableTools, ...inspectedTools.disallowedWireTools]),
	);

	const hasVerifiedRenderedPrefix =
		parentSnapshot?.providerPrefix !== undefined &&
		parentSnapshot.providerPrefix.api === sourceModel.api &&
		triggerCapture?.providerHookMutatedInput !== true;

	// Compare actual adapter-rendered prefix (instructions + full rendered tool schemas +
	// FULL historical post-hook wire `input` including developer items and reminders) before
	// ever claiming `parent-prefix`; never rely on tool names alone, and never replay any
	// unnamed, unknown, or provider-executed wire tool declarations.
	let adapterPrefixMatches = false;
	if (
		seed.usedTriggerCapture &&
		parentSnapshot &&
		hasVerifiedRenderedPrefix &&
		triggerCapture?.deliveredWireInputDigest !== undefined &&
		parentSnapshot.systemPrompt.length > 0 &&
		Array.isArray(parentSnapshot.toolSchemas) &&
		inspectedTools.unavailableTools.length === 0 &&
		inspectedTools.disallowedWireTools.length === 0
	) {
		const approvedChildTools = buildToolSchemasForEstimate(session, batchToolNames);
		const remindedSeedMessages = applyDateCwdRemindersToMessages(convertToLlm([...seed.messages]), parentSnapshot);
		const childRendered = buildParams(
			sourceModel as Model<"openai-responses">,
			{
				systemPrompt: [...parentSnapshot.systemPrompt],
				messages: remindedSeedMessages,
				tools: approvedChildTools,
			},
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params;
		const parentFields = parentSnapshot.providerPrefix!.fields;
		const instructionsMatch = (parentFields.instructions ?? undefined) === (childRendered.instructions ?? undefined);
		const toolsMatch =
			canonicalJsonForWire(parentFields.tools ?? []) === canonicalJsonForWire(childRendered.tools ?? []);
		const systemMatch =
			parentFields.system === undefined ||
			canonicalJsonForWire(parentFields.system) ===
				canonicalJsonForWire((childRendered as unknown as Record<string, unknown>).system);
		const developerPrefixMatch =
			parentSnapshot.providerPrefix!.messagePrefix === undefined ||
			canonicalJsonForWire(parentSnapshot.providerPrefix!.messagePrefix) ===
				canonicalJsonForWire(
					Array.isArray(childRendered.input)
						? childRendered.input.filter(
								item => isRecord(item) && (item.role === "developer" || item.role === "system"),
							)
						: [],
				);
		const historicalInputMatch =
			Array.isArray(childRendered.input) &&
			computeWireInputDigest(childRendered.input) === triggerCapture.deliveredWireInputDigest;
		adapterPrefixMatches =
			instructionsMatch && toolsMatch && systemMatch && developerPrefixMatch && historicalInputMatch;
	}

	if (adapterPrefixMatches && parentSnapshot) {
		framing = "parent-prefix";
		framingReason = "matched post-hook adapter-rendered parent instructions, tool schemas, and history prefix";
		childSystemPrompt = Object.freeze([...parentSnapshot.systemPrompt]);
		preservedPromptSnapshot = structuredClone(parentSnapshot);
		promptCacheKey = triggerCapture?.promptCacheKey ?? parentSnapshot.promptCacheKey ?? session.getPromptCacheKey?.();
		framingToolSchemas = parentSnapshot.toolSchemas!;
	} else if (parentBaseSystemPrompt.length > 0) {
		framing = "sibling-prefix";
		if (!seed.usedTriggerCapture && seed.requestedFork !== "here") {
			framingReason = "historical entry cut re-rendered with common read-only child framing";
		} else if (unavailableParentTools.length > 0) {
			framingReason = `re-rendered common read-only child framing (omitted unavailable parent tools: ${unavailableParentTools.join(", ")})`;
		} else if (seed.usedTriggerCapture && parentSnapshot && !hasVerifiedRenderedPrefix) {
			framingReason =
				"re-rendered common read-only child framing (parent request lacked verified post-hook rendered prefix)";
		} else if (seed.usedTriggerCapture && parentSnapshot && !adapterPrefixMatches) {
			framingReason =
				"re-rendered common read-only child framing (parent post-hook rendered instructions or tool schemas differed from approved read-only child framing)";
		} else {
			framingReason = "re-rendered common read-only child framing for fork batch";
		}
		childSystemPrompt = Object.freeze([...parentBaseSystemPrompt]);
		promptCacheKey = `fork:${sha256Hex(`${sourceSessionId}\0${seed.actualEntryId}\0${batchToolNames.join(",")}`).slice(0, 24)}`;
		framingToolSchemas = buildToolSchemasForEstimate(session, batchToolNames);
	} else {
		framing = "context-only";
		framingReason =
			"no parent system prompt snapshot available; replayed visible context with read-only child framing";
		childSystemPrompt = Object.freeze([]);
		promptCacheKey = `fork:${sha256Hex(`${sourceSessionId}\0${seed.actualEntryId}\0${batchToolNames.join(",")}`).slice(0, 24)}`;
		framingToolSchemas = buildToolSchemasForEstimate(session, batchToolNames);
	}

	// Freeze date/cwd reminder state once per batch so all siblings share identical message prefixes.
	const nowDate = formatLocalCalendarDate();
	const reminderEnvironment = parentSnapshot?.reminderEnvironment ??
		parentSnapshot?.environment ?? {
			cwd: session.cwd,
			date: nowDate,
		};
	const dateCwdReminders = parentSnapshot?.dateCwdReminders
		? structuredClone(parentSnapshot.dateCwdReminders)
		: undefined;

	// 9. Preflight seed + suffix + output headroom for every arm (reject whole batch if any arm exceeds window).
	const contextWindow = sourceModel.contextWindow!;
	const maxOutputTokens = sourceModel.maxTokens ?? undefined;
	for (const arm of resolvedArmProfiles) {
		const budget = estimateForkPreflightBudget({
			model: sourceModel,
			systemPrompt: childSystemPrompt,
			tools: framingToolSchemas,
			seedMessages: seed.messages,
			suffixText: arm.suffixPrompt,
			contextWindow,
			maxOutputTokens,
		});
		if (!budget.fits) {
			const label = `Task ${arm.index + 1}${arm.item.name ? ` (\`${arm.item.name}\`)` : ""}`;
			throw new ForkAdmissionError(
				`${label}: fork seed + suffix + output headroom (~${budget.totalTokens} tokens: seed ~${budget.seedTokens}, framing ~${budget.framingTokens}, suffix ~${budget.suffixTokens}, output headroom ${budget.outputHeadroom}) exceeds ${sourceModel.provider}/${sourceModel.id} context window (${sourceModel.contextWindow} tokens). Shorten the suffix, fork from a later/compacted entry, or compact the parent session before forking.`,
			);
		}
	}

	// 10. Build per-arm, per-request concrete transport scope guards that:
	//     - validate the initial concrete request & headers once,
	//     - pin the verified headers on the outgoing model (preventing dynamic resolveHeaders drift), and
	//     - pin/wrap the ApiKeyResolver so EVERY retry or second credential resolution below this
	//       guard is checked against `sourceScope` before any provider request can be sent.
	const makeArmDispatchScopeGuard = (
		armPools: OAuthAccountPools | undefined,
		armLabel: string,
	): ForkDispatchScopeGuard => {
		return async (dispatchModel: Model, streamOptions?: ForkDispatchStreamOptions): Promise<ForkPinnedTransport> => {
			const effectiveSessionId = streamOptions?.sessionId ?? parentCredentialSessionId;
			const initial = await resolveForkDataScopeMaterialized({
				model: dispatchModel,
				sessionId: effectiveSessionId,
				authStorage: session.authStorage,
				modelRegistry: session.modelRegistry,
				getApiKey: session.getApiKey,
				oauthAccountPools: armPools,
				credentialSourceSessionId: parentCredentialSessionId,
				requestApiKey: streamOptions?.apiKey,
				requestHeaders: streamOptions?.headers,
			});
			assertMatchingForkDataScope(sourceScope, initial.scope, `${armLabel} dispatch`);

			const pinnedModel: Model = {
				...dispatchModel,
				headers: initial.resolvedHeaders,
				resolveHeaders: undefined,
			};

			let pinnedApiKey: string | ApiKeyResolver = initial.rawKey;
			if (isApiKeyResolver(streamOptions?.apiKey)) {
				const underlyingResolver = streamOptions.apiKey;
				const initialResolution = initial.resolution ?? initial.rawKey;
				let initialPending = true;
				pinnedApiKey = async ctx => {
					if (initialPending && ctx.error === undefined) {
						initialPending = false;
						return initialResolution;
					}
					initialPending = false;
					const nextResolution = await underlyingResolver(ctx);
					if (nextResolution === undefined) return undefined;
					const nextMaterialized = await resolveForkDataScopeMaterialized({
						model: pinnedModel,
						sessionId: effectiveSessionId,
						authStorage: session.authStorage,
						modelRegistry: session.modelRegistry,
						oauthAccountPools: armPools,
						credentialSourceSessionId: parentCredentialSessionId,
						resolvedRequestCredential: nextResolution,
						requestHeaders: initial.resolvedHeaders,
					});
					assertMatchingForkDataScope(sourceScope, nextMaterialized.scope, `${armLabel} retry`);
					return nextResolution;
				};
			}

			return {
				model: pinnedModel,
				apiKey: pinnedApiKey,
				headers: initial.resolvedHeaders,
			};
		};
	};

	const thinkingLevel = (triggerCapture?.thinkingLevel ?? session.getActiveThinkingLevel?.()) as
		| ConfiguredThinkingLevel
		| undefined;
	const serviceTier = triggerCapture?.serviceTier ?? session.getServiceTierByFamily?.();

	return Object.freeze({
		seed,
		model: sourceModel,
		thinkingLevel,
		serviceTier,
		dataScope: sourceScope,
		framing,
		framingReason,
		systemPrompt: childSystemPrompt,
		allowedToolNames: Object.freeze([...batchToolNames]),
		preservedPromptSnapshot,
		promptCacheKey,
		dateCwdReminders,
		reminderEnvironment,
		arms: Object.freeze(
			resolvedArmProfiles.map(arm =>
				Object.freeze({
					index: arm.index,
					item: arm.item,
					agent: arm.agent,
					suffixPrompt: arm.suffixPrompt,
					assignment: arm.assignment,
					oauthAccountPools: arm.oauthAccountPools,
					assertDispatchScope: makeArmDispatchScopeGuard(
						arm.oauthAccountPools,
						`child arm ${arm.index + 1}${arm.item.name ? ` (${arm.item.name})` : ""}`,
					),
				}),
			),
		),
	});
}

/** Build the per-arm {@link ForkExecutionSeed} sharing the immutable batch seed. */
export function buildForkExecutionSeed(batch: PreparedForkBatch, arm: PreparedForkArm): ForkExecutionSeed {
	return Object.freeze({
		seed: batch.seed,
		model: batch.model,
		thinkingLevel: batch.thinkingLevel,
		serviceTier: batch.serviceTier,
		dataScope: batch.dataScope,
		framing: batch.framing,
		framingReason: batch.framingReason,
		systemPrompt: batch.systemPrompt,
		allowedToolNames: batch.allowedToolNames,
		preservedPromptSnapshot: batch.preservedPromptSnapshot,
		promptCacheKey: batch.promptCacheKey,
		dateCwdReminders: batch.dateCwdReminders,
		reminderEnvironment: batch.reminderEnvironment,
		suffixPrompt: arm.suffixPrompt,
		assertDispatchScope: arm.assertDispatchScope,
	});
}

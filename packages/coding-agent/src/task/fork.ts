/**
 * Fork-mode admission, §Privacy data-scope guard, read-only profile validation,
 * common child framing, and immutable batch seed preparation (`EGR-438`).
 */
import {
	type ApiKeyResolution,
	type ApiKeyResolver,
	isApiKeyResolver,
	type Model,
	modelKind,
	type NativeServingScopeAttestation,
	resolveApiKeyOnce,
	resolvedApiKeyBearer,
	type ServiceTierByFamily,
	type Tool,
} from "@oh-my-pi/pi-ai";
import { getCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { resolveAnthropicCustomHeadersForBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import { resolveAnthropicBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-http-options";
import { resolveCodexResponsesUrl } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { isFoundryEnabled } from "@oh-my-pi/pi-ai/utils/foundry";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-tui/chrome/local-date";
import {
	assertModelSupportsEffortCeiling,
	clampThinkingLevelToCeiling,
	type ConfiguredThinkingLevel,
	resolveTaskEffortLevel,
	TASK_EFFORTS,
	type TaskEffort,
} from "@oh-my-pi/pi-tui/thinking";
import type { ForkFramingLabel, TaskItem, TaskParams } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type OAuthAccountPools, SessionAccountPoolScope, validateAgentAccountPools } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveAgentModelSelection,
	resolveModelOverride,
} from "../config/model-resolver";
import { IrcBus } from "../irc/bus";
import { isIrcEnabled } from "../irc/messaging";
import forkSubagentSuffixTemplate from "../prompts/system/fork-subagent-suffix.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import type { AuthStorage } from "../session/auth-storage";
import { credentialPinHash } from "../session/credential-pin";
import type { DateCwdReminderSnapshot } from "../session/date-cwd-reminder";
import {
	applyDateCwdRemindersToMessages,
	canonicalJsonForWire,
	computeWireInputDigest,
	estimateForkPreflightBudget,
	type ForkDataScope,
	type ForkSeedItem,
	forkSeedItemsToMessages,
	ForkSeedValidationError,
	type ProjectedForkSeed,
	sanitizeForkItemsForTargetModel,
	selectAndProjectForkSeed,
} from "../session/fork-seed";
import { convertToLlm } from "../session/messages";
import type { PromptSnapshot } from "../session/preserve-prompt";
import type { ToolSession } from "../tools";
import { discoverAgents, getAgent } from "./discovery";
import {
	assertPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	type PerCallModelGrants,
} from "./model-approval";
import {
	cfgTaskAgentAccountPools,
	cfgTaskAgentModelOverrides,
	cfgTaskDisabledAgents,
	cfgTaskEnableEffort,
	cfgTaskMaxEffort,
	cfgTaskMaxRecursionDepth,
	taskForkDisabledReason,
	taskForkProviderDeniedReason,
} from "./settings";
import { resolveSpawnPolicy } from "./spawn-policy";
import { invalidModelSelectorReason } from "./structured-subagent";
import { type AgentDefinition, canSpawnAtDepth } from "./types";

const CONTEXT_SLOT = "\u0000fork-context\u0000";
const ASSIGNMENT_SLOT = "\u0000fork-assignment\u0000";

/**
 * Dedicated fork-safe read-only tool allowlist for Slice 2.
 * Includes read-only sibling `irc` messaging (intersected with caller/operator
 * grants) while deliberately excluding filesystem/state-mutating and
 * session-control tools (`write`, `edit`, `bash`, `ast_edit`, `task`,
 * `checkpoint`, `rewind`, `todo`, `recall`, `reflect`, `retain`, `memory_edit`,
 * `ask`, `wait`, `yield`).
 */
export const FORK_DEFAULT_READ_ONLY_TOOLS = ["read", "find", "grep", "glob", "ast_grep", "web_search", "irc"] as const;
export const FORK_SAFE_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(FORK_DEFAULT_READ_ONLY_TOOLS);

/** Built-in host-rendered APIs whose concrete serving route/credential/org/project `fork.ts` can verify and pin. */
export const FORK_VERIFIABLE_DESTINATION_APIS: ReadonlySet<string> = new Set([
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
]);

/** Built-in APIs supported as fork sources (destinations must additionally pass verifiable route checks). */
export const FORK_SUPPORTED_APIS: ReadonlySet<string> = new Set([
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"antigravity-acp",
]);

/** Single canonical full-history OpenAI Responses route from Slice 1 (kept exported for compatibility). */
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
 * Render the `# IRC Peers` block appended to a forked sibling's suffix prompt
 * (placed AFTER the shared history so sibling KV prefixes stay identical).
 */
export function renderForkIrcPeersSection(
	selfId: string,
	peers: readonly { id: string; displayName: string; kind: string; status: string; activity?: string }[],
	options?: { parkedCount?: number; omittedCount?: number },
): string {
	const lines: string[] = [
		"# IRC Peers",
		`You are \`${selfId}\`. Message peers directly via the \`irc\` tool (\`{ to: "<id>", message: "..." }\`) to discuss, compare POVs, or critique assumptions. Address peers by exact roster id:`,
	];
	if (peers.length > 0) {
		for (const peer of peers) {
			const activity = peer.activity ? `: ${peer.activity}` : "";
			lines.push(`- \`${peer.id}\` — ${peer.displayName} (${peer.kind}, ${peer.status})${activity}`);
		}
		if (options?.omittedCount) {
			lines.push(`${options.omittedCount} more live peer(s) omitted.`);
		}
	} else {
		lines.push(`- (${options?.parkedCount ? "no live agents" : "no other agents"})`);
	}
	if (options?.parkedCount) {
		lines.push(`${options.parkedCount} parked peer(s) omitted.`);
	}
	return lines.join("\n");
}

function isPreparedOrNativeForkModel(
	model: Model,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): boolean {
	if (model.api === "antigravity-acp" || model.provider === "antigravity-cli") return true;
	const capabilities = modelRegistry?.getSessionCapabilities(model);
	return capabilities?.invocation === "prepared" || capabilities?.contextOwner === "native";
}

function isOpaqueCustomOrGatewayRoute(
	model: Model,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): boolean {
	if (model.transport === "pi-native") return true;
	if (isPreparedOrNativeForkModel(model, modelRegistry)) return true;
	if (getCustomApi(model.api) !== undefined) return true;
	if (getProviderHooks(model.provider)?.stream !== undefined) return true;
	const definition = getProviderDefinition(model.provider);
	if (definition?.prepareRequest !== undefined || definition?.prepareModel !== undefined) return true;
	return false;
}

function resolveEffectiveEndpointUrl(model: Model): string | undefined {
	if (model.api === "anthropic-messages") {
		const anthropicModel = model as Model<"anthropic-messages">;
		if (anthropicModel.compat) {
			return resolveAnthropicBaseUrl(anthropicModel);
		}
		return model.baseUrl;
	}
	if (model.api === "openai-codex-responses") {
		if (typeof model.baseUrl !== "string" || model.baseUrl.trim().length === 0) return undefined;
		return resolveCodexResponsesUrl(model.baseUrl);
	}
	return model.baseUrl;
}

function verifiableForkDestinationDeniedReason(
	model: Model | undefined,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): string | undefined {
	if (!model) {
		return "Cannot fork: no resolved active model on a verifiable destination route.";
	}
	if (model.transport === "pi-native") {
		return `Cannot fork into ${model.provider}/${model.id}: pi-native gateway transport selects upstream provider/account/org/project server-side and cannot be pinned by client scope verification. Failing closed.`;
	}
	const isNativeOrCustom = isPreparedOrNativeForkModel(model, modelRegistry) || getCustomApi(model.api) !== undefined;
	if (isNativeOrCustom) {
		const forkContract = modelRegistry?.getSessionCapabilities(model)?.forkContract;
		if (!forkContract || typeof forkContract.resolveServingScope !== "function") {
			return `Cannot fork into ${model.provider}/${model.id}: native/prepared/custom adapter does not implement sessionCapabilities.forkContract (cannot prove/pin serving scope or enforce read-only native tools). Failing closed.`;
		}
		if (forkContract.enforcesReadOnlyTools !== true) {
			return `Cannot fork into ${model.provider}/${model.id}: native/prepared/custom adapter does not enforce read-only native tool execution (forkContract.enforcesReadOnlyTools !== true). Failing closed.`;
		}
		if (model.contextWindow === null || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
			return `Cannot fork: model ${model.provider}/${model.id} has an unknown context window and cannot be preflighted safely.`;
		}
		return undefined;
	}
	if (getProviderHooks(model.provider)?.stream !== undefined) {
		return `Cannot fork into ${model.provider}/${model.id}: provider "${model.provider}" uses a custom stream hook whose serving route/account cannot be verified or pinned. Failing closed.`;
	}
	const definition = getProviderDefinition(model.provider);
	if (definition?.prepareRequest !== undefined || definition?.prepareModel !== undefined) {
		return `Cannot fork into ${model.provider}/${model.id}: provider "${model.provider}" rewrites endpoints/auth dynamically per request and cannot be pinned safely. Failing closed.`;
	}
	if (!FORK_VERIFIABLE_DESTINATION_APIS.has(model.api)) {
		return `Cannot fork into ${model.provider}/${model.id}: API "${model.api}" is not a verifiable fork destination route. Supported destinations: openai-responses, openai-codex-responses, verified anthropic-messages.`;
	}
	if (model.api === "anthropic-messages") {
		const anthropicModel = model as Model<"anthropic-messages">;
		if (anthropicModel.provider === "github-copilot" || anthropicModel.provider === "cloudflare-ai-gateway") {
			return `Cannot fork into ${anthropicModel.provider}/${anthropicModel.id}: dynamic proxy provider "${anthropicModel.provider}" rewrites endpoint/auth after admission. Failing closed.`;
		}
		if (anthropicModel.compat?.firstPartyProvider && isFoundryEnabled()) {
			return `Cannot fork into ${anthropicModel.provider}/${anthropicModel.id}: Anthropic Foundry mode (CLAUDE_CODE_USE_FOUNDRY) routes requests via dynamic Foundry credentials/baseUrl outside verifiable fork scope. Failing closed.`;
		}
	}
	try {
		normalizeEndpointScope(resolveEffectiveEndpointUrl(model));
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	if (model.contextWindow === null || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
		return `Cannot fork: model ${model.provider}/${model.id} has an unknown context window and cannot be preflighted safely.`;
	}
	return undefined;
}

/** Return true when `model` is on a verifiable host-rendered fork destination route. */
export function isVerifiableForkDestinationRoute(
	model: Model | undefined,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): model is Model {
	return verifiableForkDestinationDeniedReason(model, modelRegistry) === undefined;
}

/** Assert that `model` can serve as a verified, pinned fork destination arm. */
export function assertVerifiableForkDestinationRoute(
	model: Model | undefined,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): asserts model is Model {
	const denied = verifiableForkDestinationDeniedReason(model, modelRegistry);
	if (denied) {
		throw new ForkAdmissionError(denied);
	}
}

/** Return true when `model` is on a supported Slice 2 fork source route (verifiable destination OR portable-context source). */
export function isSupportedForkRoute(
	model: Model | undefined,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): model is Model {
	if (!model) return false;
	if (verifiableForkDestinationDeniedReason(model, modelRegistry) === undefined) return true;
	if (!FORK_SUPPORTED_APIS.has(model.api) && !isOpaqueCustomOrGatewayRoute(model, modelRegistry)) return false;
	if (typeof model.baseUrl !== "string" || model.baseUrl.trim().length === 0) return false;
	try {
		const parsed = new URL(model.baseUrl.trim());
		if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) return false;
	} catch {
		return false;
	}
	return model.contextWindow !== null && Number.isFinite(model.contextWindow) && model.contextWindow > 0;
}

/**
 * Validate that `model` uses a supported Slice 2 fork source route
 * (`openai-responses`, `openai-codex-responses`, `anthropic-messages`, or a
 * portable-context source such as `antigravity-cli` / prepared / `pi-native`)
 * with an explicit HTTP(S) endpoint and positive finite context window.
 */
export function assertSupportedForkRoute(
	model: Model | undefined,
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">,
): asserts model is Model {
	if (!model) {
		throw new ForkAdmissionError("Cannot fork: no resolved active model on a supported route.");
	}
	if (verifiableForkDestinationDeniedReason(model, modelRegistry) === undefined) return;
	if (!FORK_SUPPORTED_APIS.has(model.api) && !isOpaqueCustomOrGatewayRoute(model, modelRegistry)) {
		throw new ForkAdmissionError(
			`Cannot fork: model ${model.provider}/${model.id} uses unsupported API "${model.api}". Supported routes: openai-responses, openai-codex-responses, anthropic-messages, or portable-context sources.`,
		);
	}
	normalizeEndpointScope(model.baseUrl);
	if (model.contextWindow === null || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
		throw new ForkAdmissionError(
			`Cannot fork: model ${model.provider}/${model.id} has an unknown context window and cannot be preflighted safely.`,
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

const UNKNOWN_SCOPE_PLACEHOLDERS = new Set(["", "unknown", "unset", "none", "null", "undefined", "n/a", "na"]);

function isVerifiableCredentialValue(value: string | undefined): value is string {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (trimmed.length === 0) return false;
	if (trimmed === NO_AUTH_SENTINEL) return false;
	if (UNKNOWN_SCOPE_PLACEHOLDERS.has(trimmed.toLowerCase())) return false;
	if (/^<[^>]+>$/.test(trimmed)) return false;
	return true;
}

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
	readonly providerOptions?: Readonly<Record<string, unknown>>;
}

/** Verified, pinned transport parameters returned by {@link ForkDispatchScopeGuard} for one request. */
export interface ForkPinnedTransport {
	readonly model: Model;
	readonly apiKey?: string | ApiKeyResolver;
	readonly headers?: Record<string, string>;
	readonly providerOptions?: Readonly<Record<string, unknown>>;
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
	/** Exact read-only fork tool allowlist enforced for this arm. */
	allowedToolNames?: readonly string[];
}

interface MaterializedForkScope {
	readonly scope: ForkDataScope;
	readonly rawKey?: string;
	readonly resolution?: ApiKeyResolution;
	readonly resolvedHeaders?: Record<string, string>;
	readonly pinnedProviderOptions?: Readonly<Record<string, unknown>>;
}

async function resolveForkDataScopeMaterialized(options: ResolveForkDataScopeOptions): Promise<MaterializedForkScope> {
	const { model } = options;
	assertVerifiableForkDestinationRoute(model, options.modelRegistry);
	const modelIdentity = formatModelStringWithRouting(model);

	// Native/prepared/custom adapters that passed `assertVerifiableForkDestinationRoute`
	// implement `sessionCapabilities.forkContract` (proving serving scope and read-only
	// native tool enforcement). Resolve actual request headers and bearer BEFORE invoking
	// `forkContract.resolveServingScope`, bind any concrete bearer into the scope fingerprint,
	// carry pinned account/read-only options via `pinnedProviderOptions`, and NEVER pass a
	// fingerprint as an outgoing bearer.
	if (isPreparedOrNativeForkModel(model, options.modelRegistry) || getCustomApi(model.api) !== undefined) {
		const forkContract = options.modelRegistry?.getSessionCapabilities(model)?.forkContract;
		if (!forkContract || forkContract.enforcesReadOnlyTools !== true) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: native/prepared/custom adapter lacks verified forkContract. Failing closed.`,
			);
		}
		let modelHeaders: Record<string, string> | undefined = model.headers;
		if (options.modelRegistry) {
			try {
				modelHeaders = await options.modelRegistry.resolveModelHeaders(model);
			} catch {
				throw new ForkAdmissionError(
					`Cannot fork into ${model.provider}/${model.id}: failed to resolve destination headers. Failing closed.`,
				);
			}
		} else if (model.resolveHeaders) {
			try {
				modelHeaders = await model.resolveHeaders();
			} catch {
				throw new ForkAdmissionError(
					`Cannot fork into ${model.provider}/${model.id}: failed to resolve destination headers. Failing closed.`,
				);
			}
		}
		const resolvedHeaders = mergeHeadersCaseInsensitive(modelHeaders, options.requestHeaders);
		const headerOrgId = resolveHeaderScopeValue(
			resolvedHeaders,
			[
				"openai-organization",
				"x-openai-organization",
				"anthropic-organization-id",
				"x-anthropic-organization",
				"x-org-id",
			],
			"organization",
		);
		const headerProjectId = resolveHeaderScopeValue(
			resolvedHeaders,
			["openai-project", "x-openai-project", "x-goog-user-project", "x-project-id"],
			"project",
		);
		const explicitAuthHeader = lookupHeaderCaseInsensitive(resolvedHeaders, ["authorization", "x-api-key"]);
		const authHeaderCredential =
			explicitAuthHeader.present && explicitAuthHeader.value
				? explicitAuthHeader.value.replace(/^bearer\s+/i, "").trim()
				: undefined;
		if (explicitAuthHeader.present && !isVerifiableCredentialValue(authHeaderCredential)) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: explicit Authorization header is empty or unknown. Failing closed.`,
			);
		}

		let resolvedBearer: string | undefined;
		let capturedResolution: ApiKeyResolution | undefined;
		if (options.resolvedRequestCredential !== undefined || options.requestApiKey !== undefined) {
			capturedResolution = options.resolvedRequestCredential;
			const rawProvided =
				options.resolvedRequestCredential !== undefined
					? resolvedApiKeyBearer(options.resolvedRequestCredential)
					: await resolveApiKeyOnce(options.requestApiKey, undefined, resolved => {
							capturedResolution = resolved;
						});
			if (rawProvided !== undefined) {
				if (!isVerifiableCredentialValue(rawProvided)) {
					throw new ForkAdmissionError(
						`Cannot fork into ${model.provider}/${model.id}: materialized request credential is empty, keyless, or a placeholder. Failing closed.`,
					);
				}
				resolvedBearer = rawProvided.trim();
			}
		} else if (options.getApiKey) {
			const resolved = await options.getApiKey(model);
			const rawProvided = await resolveApiKeyOnce(resolved, undefined, value => {
				capturedResolution = value;
			});
			if (rawProvided !== undefined) {
				if (!isVerifiableCredentialValue(rawProvided)) {
					throw new ForkAdmissionError(
						`Cannot fork into ${model.provider}/${model.id}: resolved credential is empty, keyless, or a placeholder. Failing closed.`,
					);
				}
				resolvedBearer = rawProvided.trim();
			}
		} else if (options.modelRegistry) {
			const rawProvided = await options.modelRegistry.getApiKey(model, options.sessionId);
			if (rawProvided !== undefined && isVerifiableCredentialValue(rawProvided)) {
				resolvedBearer = rawProvided.trim();
			}
		}
		if (
			authHeaderCredential !== undefined &&
			resolvedBearer !== undefined &&
			authHeaderCredential !== resolvedBearer
		) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: explicit Authorization header conflicts with materialized request credential. Failing closed.`,
			);
		}
		const requestBearer = resolvedBearer ?? authHeaderCredential;

		let proven: Awaited<ReturnType<typeof forkContract.resolveServingScope>>;
		try {
			proven = await forkContract.resolveServingScope({
				model,
				sessionId: options.sessionId,
				...(requestBearer !== undefined ? { requestBearer } : {}),
				...(resolvedHeaders !== undefined ? { requestHeaders: resolvedHeaders } : {}),
				...(options.allowedToolNames !== undefined ? { allowedToolNames: options.allowedToolNames } : {}),
			});
		} catch (error) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter forkContract.resolveServingScope failed (${error instanceof Error ? error.message : String(error)}). Failing closed.`,
				{ cause: error },
			);
		}
		if (!proven) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter forkContract.resolveServingScope returned no concrete serving scope. Failing closed.`,
			);
		}
		const endpoint = normalizeEndpointScope(proven.endpoint);
		const validKinds: ReadonlySet<ForkDataScope["credentialKind"]> = new Set([
			"api_key",
			"config",
			"custom",
			"env",
			"oauth",
			"runtime",
		]);
		const normalizedKind = typeof proven.credentialKind === "string" ? proven.credentialKind.trim() : "";
		if (!validKinds.has(normalizedKind as ForkDataScope["credentialKind"])) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown or sentinel credentialKind. Failing closed.`,
			);
		}
		const credentialKind = normalizedKind as ForkDataScope["credentialKind"];
		if (!isVerifiableCredentialValue(proven.credentialFingerprint)) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown or keyless credentialFingerprint. Failing closed.`,
			);
		}
		if (proven.orgId !== undefined && !isVerifiableCredentialValue(proven.orgId)) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown organization scope. Failing closed.`,
			);
		}
		if (proven.projectId !== undefined && !isVerifiableCredentialValue(proven.projectId)) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown project scope. Failing closed.`,
			);
		}
		if (proven.accountHash !== undefined && !isVerifiableCredentialValue(proven.accountHash)) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown accountHash. Failing closed.`,
			);
		}
		if (proven.orgId !== undefined && headerOrgId !== undefined && proven.orgId.trim() !== headerOrgId) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: conflicting organization scope between request headers and adapter serving scope. Failing closed.`,
			);
		}
		if (
			proven.projectId !== undefined &&
			headerProjectId !== undefined &&
			proven.projectId.trim() !== headerProjectId
		) {
			throw new ForkAdmissionError(
				`Cannot fork into ${model.provider}/${model.id}: conflicting project scope between request headers and adapter serving scope. Failing closed.`,
			);
		}
		let pinnedBearer: string | undefined;
		if (proven.pinnedBearer !== undefined) {
			if (!isVerifiableCredentialValue(proven.pinnedBearer)) {
				throw new ForkAdmissionError(
					`Cannot fork into ${model.provider}/${model.id}: adapter reported unknown or sentinel pinnedBearer. Failing closed.`,
				);
			}
			pinnedBearer = proven.pinnedBearer.trim();
			if (requestBearer !== undefined && requestBearer !== pinnedBearer) {
				throw new ForkAdmissionError(
					`Cannot fork into ${model.provider}/${model.id}: materialized request bearer does not match adapter pinnedBearer. Failing closed.`,
				);
			}
		}
		let pinnedProviderOptions: Readonly<Record<string, unknown>> | undefined;
		if (proven.pinnedProviderOptions !== undefined) {
			if (!isRecord(proven.pinnedProviderOptions)) {
				throw new ForkAdmissionError(
					`Cannot fork into ${model.provider}/${model.id}: adapter reported invalid pinnedProviderOptions. Failing closed.`,
				);
			}
			pinnedProviderOptions = Object.freeze(structuredClone(proven.pinnedProviderOptions));
		}

		// Fold any materialized request bearer directly into credentialFingerprint so two
		// distinct bearers never satisfy a single adapter declaration, and never fabricate
		// an outgoing bearer from `credentialFingerprint`.
		const effectiveBearer = pinnedBearer ?? requestBearer;
		const baseFingerprint = proven.credentialFingerprint.trim();
		const effectiveCredentialFingerprint =
			effectiveBearer !== undefined
				? sha256Hex(`${baseFingerprint}\0bearer:${sha256Hex(effectiveBearer)}`)
				: baseFingerprint;
		const effectiveOrgId = proven.orgId?.trim() ?? headerOrgId;
		const effectiveProjectId = proven.projectId?.trim() ?? headerProjectId;
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(effectiveOrgId !== undefined ? { orgId: effectiveOrgId } : {}),
				...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
				credentialKind,
				...(proven.accountHash !== undefined ? { accountHash: proven.accountHash.trim() } : {}),
				credentialFingerprint: effectiveCredentialFingerprint,
			}),
			...(effectiveBearer !== undefined ? { rawKey: effectiveBearer } : {}),
			...(capturedResolution !== undefined ? { resolution: capturedResolution } : {}),
			resolvedHeaders,
			...(pinnedProviderOptions !== undefined ? { pinnedProviderOptions } : {}),
		};
	}

	const endpoint = normalizeEndpointScope(resolveEffectiveEndpointUrl(model));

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
	const anthropicEnvCustomHeaders =
		model.api === "anthropic-messages" && (model as Model<"anthropic-messages">).compat?.firstPartyProvider
			? resolveAnthropicCustomHeadersForBaseUrl(endpoint)
			: undefined;
	const resolvedHeaders = mergeHeadersCaseInsensitive(
		mergeHeadersCaseInsensitive(modelHeaders, anthropicEnvCustomHeaders),
		options.requestHeaders,
	);

	let orgId = resolveHeaderScopeValue(
		resolvedHeaders,
		[
			"openai-organization",
			"x-openai-organization",
			"anthropic-organization-id",
			"x-anthropic-organization",
			"x-org-id",
		],
		"organization",
	);
	let projectId = resolveHeaderScopeValue(
		resolvedHeaders,
		["openai-project", "x-openai-project", "x-goog-user-project", "x-project-id"],
		"project",
	);
	const chatgptAccountHeader =
		model.api === "openai-codex-responses"
			? lookupHeaderCaseInsensitive(resolvedHeaders, ["chatgpt-account-id"])
			: { present: false as const };
	if (chatgptAccountHeader.present && !isVerifiableCredentialValue(chatgptAccountHeader.value)) {
		throw new ForkAdmissionError(
			"Cannot fork: explicit chatgpt-account-id header is empty or unknown. Failing closed.",
		);
	}
	const explicitAuthHeader = lookupHeaderCaseInsensitive(resolvedHeaders, ["authorization", "x-api-key"]);
	const authHeaderCredential =
		explicitAuthHeader.present && explicitAuthHeader.value
			? explicitAuthHeader.value.replace(/^bearer\s+/i, "").trim()
			: undefined;
	if (explicitAuthHeader.present && !isVerifiableCredentialValue(authHeaderCredential)) {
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
		if (!isVerifiableCredentialValue(rawKey)) {
			throw new ForkAdmissionError(
				`Cannot fork: materialized request credential for provider "${model.provider}" is empty, keyless, or unknown. Failing closed.`,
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
			if (
				chatgptAccountHeader.present &&
				activeAccount.accountId &&
				activeAccount.accountId !== chatgptAccountHeader.value
			) {
				throw new ForkAdmissionError(
					"Cannot fork: conflicting chatgpt-account-id header and resolved OAuth account. Failing closed.",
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
		const nonOAuthAccountHash =
			chatgptAccountHeader.present && chatgptAccountHeader.value
				? sha256Hex(`${model.provider}:chatgpt-account:${chatgptAccountHeader.value}`)
				: undefined;
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: options.getApiKey ? "custom" : (origin?.kind ?? "custom"),
				...(nonOAuthAccountHash !== undefined ? { accountHash: nonOAuthAccountHash } : {}),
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
		if (!isVerifiableCredentialValue(rawKey)) {
			throw new ForkAdmissionError(
				`Cannot fork: destination credential scope for provider "${model.provider}" is empty, keyless, or unknown. Failing closed.`,
			);
		}
		if (authHeaderCredential !== undefined && authHeaderCredential !== rawKey) {
			throw new ForkAdmissionError(
				`Cannot fork: explicit Authorization header conflicts with resolved credential for provider "${model.provider}". Failing closed.`,
			);
		}
		const nonOAuthAccountHash =
			chatgptAccountHeader.present && chatgptAccountHeader.value
				? sha256Hex(`${model.provider}:chatgpt-account:${chatgptAccountHeader.value}`)
				: undefined;
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: "custom",
				...(nonOAuthAccountHash !== undefined ? { accountHash: nonOAuthAccountHash } : {}),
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
		if (authStorage?.keys.keyless(model.provider) && !origin && !hasPoolForProvider) {
			throw new ForkAdmissionError(
				`Cannot fork: provider "${model.provider}" is configured as keyless (N/A) and has no verifiable serving credential. Failing closed.`,
			);
		}

		if (hasPoolForProvider || origin?.kind === "oauth") {
			if (!authStorage) {
				throw new ForkAdmissionError(
					`Cannot fork: OAuth account scope for provider "${model.provider}" cannot be verified without AuthStorage. Failing closed.`,
				);
			}
			const resolvedKey = effectiveRegistry
				? await effectiveRegistry.getApiKey(model, probeSessionId)
				: await authStorage.keys.get(model.provider, probeSessionId, { modelId: model.id });
			if (!isVerifiableCredentialValue(resolvedKey)) {
				throw new ForkAdmissionError(
					`Cannot fork: no verifiable OAuth credential resolved for provider "${model.provider}" within the target account scope. Failing closed.`,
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
			if (
				chatgptAccountHeader.present &&
				activeAccount.accountId &&
				activeAccount.accountId !== chatgptAccountHeader.value
			) {
				throw new ForkAdmissionError(
					"Cannot fork: conflicting chatgpt-account-id header and resolved OAuth account. Failing closed.",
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
		if (!isVerifiableCredentialValue(resolvedKey)) {
			throw new ForkAdmissionError(
				`Cannot fork: no verifiable credential resolved for provider "${model.provider}" (empty or keyless N/A). Failing closed.`,
			);
		}
		if (authHeaderCredential !== undefined && authHeaderCredential !== resolvedKey) {
			throw new ForkAdmissionError(
				`Cannot fork: explicit Authorization header conflicts with resolved credential for provider "${model.provider}". Failing closed.`,
			);
		}
		const nonOAuthAccountHash =
			chatgptAccountHeader.present && chatgptAccountHeader.value
				? sha256Hex(`${model.provider}:chatgpt-account:${chatgptAccountHeader.value}`)
				: undefined;
		return {
			scope: Object.freeze({
				provider: model.provider,
				modelIdentity,
				api: model.api,
				endpoint,
				...(orgId !== undefined ? { orgId } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				credentialKind: origin?.kind ?? "api_key",
				...(nonOAuthAccountHash !== undefined ? { accountHash: nonOAuthAccountHash } : {}),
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
 * Validate a live serving-scope attestation emitted by a native/prepared adapter immediately
 * before sending a request, binding any materialized request bearer into `credentialFingerprint`.
 * Fails closed on any missing, unparseable, or sentinel field.
 */
export function validateNativeServingScopeAttestation(
	model: Model,
	attestation: NativeServingScopeAttestation,
	options?: {
		readonly requestBearer?: string;
		readonly requestHeaders?: Record<string, string>;
	},
): ForkDataScope {
	const modelIdentity = formatModelStringWithRouting(model);
	const endpoint = normalizeEndpointScope(attestation.endpoint);
	const validKinds: ReadonlySet<ForkDataScope["credentialKind"]> = new Set([
		"api_key",
		"config",
		"custom",
		"env",
		"oauth",
		"runtime",
	]);
	const normalizedKind = typeof attestation.credentialKind === "string" ? attestation.credentialKind.trim() : "";
	if (!validKinds.has(normalizedKind as ForkDataScope["credentialKind"])) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): native serving attestation reported unknown or sentinel credentialKind. Failing closed.`,
		);
	}
	if (!isVerifiableCredentialValue(attestation.credentialFingerprint)) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): native serving attestation reported unknown or keyless credentialFingerprint. Failing closed.`,
		);
	}
	if (attestation.orgId !== undefined && !isVerifiableCredentialValue(attestation.orgId)) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): native serving attestation reported unknown organization scope. Failing closed.`,
		);
	}
	if (attestation.projectId !== undefined && !isVerifiableCredentialValue(attestation.projectId)) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): native serving attestation reported unknown project scope. Failing closed.`,
		);
	}
	if (attestation.accountHash !== undefined && !isVerifiableCredentialValue(attestation.accountHash)) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): native serving attestation reported unknown accountHash. Failing closed.`,
		);
	}
	const headerOrgId = resolveHeaderScopeValue(
		options?.requestHeaders,
		[
			"openai-organization",
			"x-openai-organization",
			"anthropic-organization-id",
			"x-anthropic-organization",
			"x-org-id",
		],
		"organization",
	);
	const headerProjectId = resolveHeaderScopeValue(
		options?.requestHeaders,
		["openai-project", "x-openai-project", "x-goog-user-project", "x-project-id"],
		"project",
	);
	if (attestation.orgId !== undefined && headerOrgId !== undefined && attestation.orgId.trim() !== headerOrgId) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): conflicting organization scope between request headers and native serving attestation. Failing closed.`,
		);
	}
	if (
		attestation.projectId !== undefined &&
		headerProjectId !== undefined &&
		attestation.projectId.trim() !== headerProjectId
	) {
		throw new ForkAdmissionError(
			`Cannot fork (${model.provider}/${model.id}): conflicting project scope between request headers and native serving attestation. Failing closed.`,
		);
	}
	let effectiveBearer: string | undefined;
	if (options?.requestBearer !== undefined) {
		if (!isVerifiableCredentialValue(options.requestBearer)) {
			throw new ForkAdmissionError(
				`Cannot fork (${model.provider}/${model.id}): materialized request credential on native source is empty or a placeholder. Failing closed.`,
			);
		}
		effectiveBearer = options.requestBearer.trim();
	}
	const baseFingerprint = attestation.credentialFingerprint.trim();
	const effectiveCredentialFingerprint =
		effectiveBearer !== undefined
			? sha256Hex(`${baseFingerprint}\0bearer:${sha256Hex(effectiveBearer)}`)
			: baseFingerprint;
	const effectiveOrgId = attestation.orgId?.trim() ?? headerOrgId;
	const effectiveProjectId = attestation.projectId?.trim() ?? headerProjectId;
	return Object.freeze({
		provider: model.provider,
		modelIdentity,
		api: model.api,
		endpoint,
		...(effectiveOrgId !== undefined ? { orgId: effectiveOrgId } : {}),
		...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
		credentialKind: normalizedKind as ForkDataScope["credentialKind"],
		...(attestation.accountHash !== undefined ? { accountHash: attestation.accountHash.trim() } : {}),
		credentialFingerprint: effectiveCredentialFingerprint,
	});
}

/**
 * Resolve the effective provider/account/endpoint/project privacy scope for a
 * materialized transport request or destination arm. Fails closed when any
 * required scope dimension is missing or unknown.
 */
export async function resolveForkDataScope(options: ResolveForkDataScopeOptions): Promise<ForkDataScope> {
	return (await resolveForkDataScopeMaterialized(options)).scope;
}

/** Fail closed if destination data scope differs from the source scope on any required dimension. */
export function assertMatchingForkDataScope(
	source: ForkDataScope,
	destination: ForkDataScope,
	contextLabel: string,
	options?: { allowDifferentModel?: boolean },
): void {
	const allowDifferentModel = options?.allowDifferentModel === true;
	if (source.provider !== destination.provider) {
		throw new ForkAdmissionError(
			`Cannot fork (${contextLabel}): destination provider (${destination.provider}) does not match source provider (${source.provider}). Failing closed.`,
		);
	}
	if (!allowDifferentModel && (source.api !== destination.api || source.modelIdentity !== destination.modelIdentity)) {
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
			`${label}: fork mode requires a strictly read-only agent profile; "${agent.name}" is not allowed (${detail}). Omit \`agent\` to use the built-in read-only fork profile, or choose a read-only agent.`,
		);
	}
	if (agent.spawns !== undefined) {
		throw new ForkAdmissionError(
			`${label}: fork mode does not allow recursive spawning profiles ("${agent.name}" declares \`spawns\`).`,
		);
	}
}

function assertNoFirmModelPinConflict(options: {
	agent: AgentDefinition;
	isSessionAgent: boolean;
	targetModel: Model;
	settings: ToolSession["settings"];
	modelRegistry: ModelRegistry | undefined;
	agentModelOverrides: Record<string, string | string[]>;
	label: string;
}): void {
	const { agent, isSessionAgent, targetModel, settings, modelRegistry, agentModelOverrides, label } = options;
	const targetIdentity = formatModelStringWithRouting(targetModel);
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
				pattern => pattern.trim() === targetIdentity || pattern.trim().startsWith(`${targetIdentity}:`),
			);
			if (!matchesLiteral) {
				throw new ForkAdmissionError(
					`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} pins ${JSON.stringify(resolvedSelection.patterns)}, resolved arm model is ${targetIdentity}). Fork mode never silently substitutes a different model.`,
				);
			}
			return;
		}
		const resolved = resolveModelOverride(resolvedSelection.patterns, modelRegistry, settings);
		if (!resolved.model) {
			throw new ForkAdmissionError(
				`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} pins ${JSON.stringify(resolvedSelection.patterns)}, which does not resolve to ${targetIdentity}).`,
			);
		}
		const resolvedIdentity = formatModelStringWithRouting(resolved.model);
		if (resolvedIdentity !== targetIdentity) {
			throw new ForkAdmissionError(
				`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} resolves to ${resolvedIdentity}, target arm model is ${targetIdentity}). Omit \`agent\` or use a read-only profile without a conflicting pin.`,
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

export interface ForkSiblingPeer {
	readonly id: string;
	readonly displayName: string;
}

export type ForkSiblingStartupState = "pending" | "attached" | "settled";

/**
 * Per-batch startup lifecycle binding for forked siblings: ensures startup IRC
 * parking is only allowed while a specific sibling spawn is still pending, and
 * drains/discards undelivered startup mail if that spawn settles before attaching.
 */
export interface ForkSiblingLifecycle {
	getState(agentId: string): ForkSiblingStartupState | undefined;
	markAttached(agentId: string): void;
	markSettled(agentId: string): number;
}

export function createForkSiblingLifecycle(siblingIds: readonly string[]): ForkSiblingLifecycle {
	const states = new Map<string, ForkSiblingStartupState>(siblingIds.map(id => [id, "pending"]));
	return {
		getState(agentId: string): ForkSiblingStartupState | undefined {
			return states.get(agentId);
		},
		markAttached(agentId: string): void {
			if (states.get(agentId) === "pending") {
				states.set(agentId, "attached");
			}
		},
		markSettled(agentId: string): number {
			const previous = states.get(agentId);
			if (previous === undefined) return 0;
			states.set(agentId, "settled");
			// Discard any undelivered startup mail if this spawn never attached (or no
			// live session is currently bound for it), preventing stale mail from ever
			// reaching a later unrelated agent reusing the same id.
			if (previous === "pending" || !AgentRegistry.global().get(agentId)?.session) {
				const bus = IrcBus.existing();
				let discarded = 0;
				let held = bus?.take(agentId);
				while (held) {
					discarded++;
					held = bus?.take(agentId);
				}
				return discarded;
			}
			return 0;
		},
	};
}

export interface PreparedForkArm {
	readonly index: number;
	readonly item: TaskItem;
	readonly agent: AgentDefinition;
	readonly items: readonly ForkSeedItem[];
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
	readonly suffixPrompt: string;
	/** Exact suffix prompt preflighted and dispatched verbatim (includes `# IRC Peers` when multi-arm IRC is enabled). */
	readonly dispatchedSuffixPrompt: string;
	readonly assignment: string;
	readonly oauthAccountPools?: OAuthAccountPools;
	readonly perCallModelGrants?: PerCallModelGrants;
	readonly effort?: TaskEffort;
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
	readonly items: readonly ForkSeedItem[];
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
	/** Exact preflighted suffix prompt dispatched verbatim (includes `# IRC Peers` when multi-arm IRC is enabled). */
	readonly dispatchedSuffixPrompt: string;
	readonly siblingPeers?: readonly ForkSiblingPeer[];
	readonly siblingLifecycle?: ForkSiblingLifecycle;
	readonly perCallModelGrants?: PerCallModelGrants;
	readonly effort?: TaskEffort;
	readonly assertDispatchScope: ForkDispatchScopeGuard;
}

function rejectOutOfScopeForkParams(params: TaskParams, items: readonly TaskItem[]): void {
	if (isRecord(params) && Object.hasOwn(params, "compare") && params.compare !== undefined) {
		throw new ForkAdmissionError(
			"`compare` / judge execution is out of scope for fork mode. Omit `compare` and use batch `tasks[]` (with optional sibling `irc` discussion) against one frozen seed.",
		);
	}
	if (params.isolated === true) {
		throw new ForkAdmissionError(
			"Isolated write workspaces (`isolated: true`) are not supported in fork mode; read-only child profiles only.",
		);
	}
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const label = `Task ${i + 1}${item.name ? ` (\`${item.name}\`)` : ""}`;
		if (item.isolated === true) {
			throw new ForkAdmissionError(
				`${label}: isolated write workspaces (\`isolated: true\`) are not supported in fork mode; read-only child profiles only.`,
			);
		}
		if (item.tools?.length) {
			throw new ForkAdmissionError(`${label}: parent-kernel eval \`tools\` are not permitted in fork mode.`);
		}
		if (item.steps !== undefined) {
			throw new ForkAdmissionError(
				`${label}: multi-step \`steps\` are not supported in fork mode; provide a single \`task\` assignment.`,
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

function callerGrantsForkIrc(session: ToolSession): boolean {
	if (session.enableIrc === false) return false;
	const childDepth = (session.taskDepth ?? 0) + 1;
	if (!isIrcEnabled(session.settings, childDepth)) return false;
	// Respect caller tool restrictions: outbound peer messaging requires `irc` or `write`
	// on the caller (matching normal OMP subagent IRC gating).
	if (session.isToolActive) {
		return session.isToolActive("irc") || session.isToolActive("write");
	}
	if (session.toolRegistry) {
		return session.toolRegistry.has("irc") || session.toolRegistry.has("write");
	}
	return true;
}

function canonicalReadOnlyTools(tools: readonly string[] | undefined, session: ToolSession): string[] {
	const safe = (tools ?? FORK_DEFAULT_READ_ONLY_TOOLS).filter(name => FORK_SAFE_READ_ONLY_TOOL_SET.has(name));
	const intersected = safe.filter(name => {
		if (name === "irc") return callerGrantsForkIrc(session);
		if (session.isToolActive) return session.isToolActive(name);
		if (session.toolRegistry) return session.toolRegistry.has(name);
		return true;
	});
	return Array.from(new Set(intersected));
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
	/** Exact sibling agent IDs (pre-computed without mutating storage) so preflight and dispatch render identical `# IRC Peers` blocks. */
	siblingIds?: readonly string[];
}): Promise<PreparedForkBatch> {
	const { session, toolCallId, params, items, blockedAgent, siblingIds } = options;

	// 1. Reload operator settings and enforce operator opt-in gate (project cannot grant it).
	await session.settings.reloadFromDisk({ includeParents: true });
	const disabledReason = taskForkDisabledReason(session.settings);
	if (disabledReason) {
		throw new ForkAdmissionError(disabledReason);
	}

	// 2. Reject out-of-scope controls upfront (`compare`, `isolated: true`, eval `tools`, `steps`).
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
	assertSupportedForkRoute(sourceModel, session.modelRegistry);

	// 5. Resolve and validate source §Privacy data scope BEFORE journaling or dispatching any child.
	// When the source model is on a verifiable host-rendered route, require its concrete scope
	// (and matching triggering request capture if present). Opaque/native/prepared/pi-native
	// sources may still fork their portable history into explicitly allowlisted verifiable
	// host-rendered destinations, while any same-provider or opaque destination fails closed below.
	const parentCredentialSessionId = session.getCredentialSourceSessionId?.() ?? sourceSessionId;
	const recordedCredentialPinHash = sourceManager.getCredentialPins?.().get(sourceModel.provider)?.hash;
	const sourceIsNativeOrPrepared =
		isPreparedOrNativeForkModel(sourceModel, session.modelRegistry) || getCustomApi(sourceModel.api) !== undefined;
	const sourceIsVerifiableRoute = isVerifiableForkDestinationRoute(sourceModel, session.modelRegistry);
	let sourceScope: ForkDataScope | undefined;
	if (sourceIsVerifiableRoute && !sourceIsNativeOrPrepared) {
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
		sourceScope = triggerCapture?.dataScope ?? liveParentScope;
		if (triggerCapture?.dataScope) {
			assertMatchingForkDataScope(triggerCapture.dataScope, liveParentScope, "source session");
		}
	} else if (sourceIsNativeOrPrepared && sourceIsVerifiableRoute) {
		// Native/prepared sources may fork portable history cross-provider into allowlisted
		// verifiable destinations even when their daemon cannot attest upstream endpoint/org/project.
		// Same-provider arms still require a verified `sourceScope` (captured from the triggering
		// native request's `onNativeServingScope` attestation when `triggerCapture` is present).
		if (triggerCapture) {
			sourceScope = triggerCapture.dataScope;
			if (sourceScope) {
				const liveParentScope = await resolveForkDataScope({
					model: sourceModel,
					sessionId: parentCredentialSessionId,
					authStorage: session.authStorage,
					modelRegistry: session.modelRegistry,
					getApiKey: session.getApiKey,
					recordedCredentialPinHash,
				});
				assertMatchingForkDataScope(sourceScope, liveParentScope, "source session");
			}
		} else {
			try {
				sourceScope = await resolveForkDataScope({
					model: sourceModel,
					sessionId: parentCredentialSessionId,
					authStorage: session.authStorage,
					modelRegistry: session.modelRegistry,
					getApiKey: session.getApiKey,
					recordedCredentialPinHash,
				});
			} catch {
				sourceScope = undefined;
			}
		}
	}

	const sourceThinkingLevel = (triggerCapture?.thinkingLevel ?? session.getActiveThinkingLevel?.()) as
		| ConfiguredThinkingLevel
		| undefined;
	const sourceServiceTier = triggerCapture?.serviceTier ?? session.getServiceTierByFamily?.();
	const sourceModelIdentity = formatModelStringWithRouting(sourceModel);
	const parentGrantPattern = parentModelGrantPattern(sourceModel);

	// 6. Discover and validate every arm's read-only agent profile, per-arm model/effort overrides,
	//    firm pins, operator cross-provider privacy allowlist, and concrete destination §Privacy scope.
	const discovery = await discoverAgents(session.cwd, undefined, session.effectiveExtensionRoots?.());
	const sessionAgents = session.getSessionAgents?.() ?? [];
	const allAgents = [...discovery.agents, ...sessionAgents];
	const disabledAgents = cfgTaskDisabledAgents.get(session.settings);
	const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
	const planMode = session.getPlanModeState?.()?.enabled === true;
	const effortEnabled = cfgTaskEnableEffort.get(session.settings);
	const maxEffortCeiling = cfgTaskMaxEffort.get(session.settings);

	const resolvedArmProfiles: Array<{
		index: number;
		item: TaskItem;
		agent: AgentDefinition;
		model: Model;
		thinkingLevel?: ConfiguredThinkingLevel;
		serviceTier?: ServiceTierByFamily;
		dataScope: ForkDataScope;
		pinnedProviderOptions?: Readonly<Record<string, unknown>>;
		allowedToolNames: string[];
		oauthAccountPools?: OAuthAccountPools;
		perCallModelGrants?: PerCallModelGrants;
		effort?: TaskEffort;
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

		// Resolve per-arm model override (respecting operator perCallModel policy, grants, and firm agent pins).
		let armModel: Model = sourceModel;
		let armExplicitThinkingLevel: ConfiguredThinkingLevel | undefined;
		let armPerCallGrants: PerCallModelGrants | undefined;
		const explicitModelSelector = item.model;
		if (explicitModelSelector !== undefined) {
			const selectorProblem = invalidModelSelectorReason(explicitModelSelector, label, {
				settings: session.settings,
				invocationKind: "task",
			});
			if (selectorProblem) {
				throw new ForkAdmissionError(selectorProblem);
			}
			if (!session.modelRegistry) {
				throw new ForkAdmissionError(
					`${label}: cannot resolve per-arm \`model\` ${JSON.stringify(explicitModelSelector)} without a model registry.`,
				);
			}
			const available = session.modelRegistry.getAvailable("all");
			const resolved = resolveModelOverride(
				[explicitModelSelector],
				{ getAvailable: () => available },
				session.settings,
				{
					exactOnly: true,
				},
			);
			if (!resolved.model || modelKind(resolved.model) !== "chat") {
				throw new ForkAdmissionError(
					resolved.model
						? `${label}: \`model\` ${JSON.stringify(explicitModelSelector)} is a ${modelKind(resolved.model)} model; a forked subagent needs a chat model.`
						: `${label}: no available model matches \`model\` ${JSON.stringify(explicitModelSelector)}. Use an exact provider/model-id selector and a supported thinking level.`,
				);
			}
			const grants: PerCallModelGrants = {
				settings: session.settings,
				agentName: agent.name,
				agentModel: agent.model,
				agentSource: agent.source,
				parentModelPattern: parentGrantPattern,
				matchPreferences: structuredClone(getModelMatchPreferences(session.settings.grantAuthority())),
			};
			try {
				assertPerCallModelApproved(resolved.model, grants, session.modelRegistry);
			} catch (error) {
				if (error instanceof PerCallModelError) {
					throw new ForkAdmissionError(`${label}: ${error.message}`, { cause: error });
				}
				throw error;
			}
			armModel = resolved.model;
			armPerCallGrants = grants;
			if (resolved.explicitThinkingLevel && resolved.thinkingLevel) {
				armExplicitThinkingLevel = resolved.thinkingLevel as ConfiguredThinkingLevel;
			}
			assertVerifiableForkDestinationRoute(armModel, session.modelRegistry);
		} else {
			assertVerifiableForkDestinationRoute(armModel, session.modelRegistry);
		}

		assertNoFirmModelPinConflict({
			agent,
			isSessionAgent,
			targetModel: armModel,
			settings: session.settings,
			modelRegistry: session.modelRegistry,
			agentModelOverrides,
			label,
		});

		// Validate & resolve per-arm effort override (respecting task.enableEffort, task.maxEffort, and session pins).
		const explicitEffort = item.effort;
		let armThinkingLevel: ConfiguredThinkingLevel | undefined;
		if (explicitEffort !== undefined) {
			if (!effortEnabled) {
				throw new ForkAdmissionError(
					`${label}: effort overrides (\`effort\`) are disabled (task.enableEffort is false).`,
				);
			}
			if (!TASK_EFFORTS.includes(explicitEffort)) {
				throw new ForkAdmissionError(
					`${label} has an invalid \`effort\` value ${JSON.stringify(explicitEffort)}. Use "lo", "med", or "hi".`,
				);
			}
			if (isSessionAgent && agent.thinkingLevel !== undefined) {
				throw new ForkAdmissionError(
					`${label}: effort override conflicts with user-tagged session agent "${agent.name}" pinned thinking level (${agent.thinkingLevel}).`,
				);
			}
			try {
				assertModelSupportsEffortCeiling(armModel, maxEffortCeiling);
			} catch (error) {
				throw new ForkAdmissionError(`${label}: ${error instanceof Error ? error.message : String(error)}`, {
					cause: error,
				});
			}
			armThinkingLevel = resolveTaskEffortLevel(armModel, explicitEffort, maxEffortCeiling) as
				| ConfiguredThinkingLevel
				| undefined;
		} else if (armExplicitThinkingLevel !== undefined) {
			if (isSessionAgent && agent.thinkingLevel !== undefined) {
				throw new ForkAdmissionError(
					`${label}: per-call model thinking level (${armExplicitThinkingLevel}) conflicts with user-tagged session agent "${agent.name}" pinned thinking level (${agent.thinkingLevel}).`,
				);
			}
			try {
				assertModelSupportsEffortCeiling(armModel, maxEffortCeiling);
			} catch (error) {
				throw new ForkAdmissionError(`${label}: ${error instanceof Error ? error.message : String(error)}`, {
					cause: error,
				});
			}
			armThinkingLevel =
				armExplicitThinkingLevel === "auto"
					? "auto"
					: (clampThinkingLevelToCeiling(armModel, armExplicitThinkingLevel, maxEffortCeiling) as
							| ConfiguredThinkingLevel
							| undefined);
		} else if (isSessionAgent && agent.thinkingLevel !== undefined) {
			armThinkingLevel =
				agent.thinkingLevel === "auto"
					? "auto"
					: (clampThinkingLevelToCeiling(armModel, agent.thinkingLevel, maxEffortCeiling) as
							| ConfiguredThinkingLevel
							| undefined);
		} else if (formatModelStringWithRouting(armModel) === sourceModelIdentity && armModel.api === sourceModel.api) {
			armThinkingLevel = sourceThinkingLevel;
		} else {
			// Cross-model arm without explicit effort or `:level` uses the target model's own default effort.
			if (armPerCallGrants) {
				try {
					assertModelSupportsEffortCeiling(armModel, maxEffortCeiling);
				} catch (error) {
					throw new ForkAdmissionError(`${label}: ${error instanceof Error ? error.message : String(error)}`, {
						cause: error,
					});
				}
			}
			armThinkingLevel = undefined;
		}

		// Enforce operator-only cross-provider privacy allowlist BEFORE resolving/exposing destination credentials.
		const isCrossProvider = armModel.provider !== sourceModel.provider;
		const isCrossModel =
			formatModelStringWithRouting(armModel) !== sourceModelIdentity || armModel.api !== sourceModel.api;
		if (isCrossProvider) {
			const providerDenied = taskForkProviderDeniedReason(session.settings, sourceModel.provider, armModel.provider);
			if (providerDenied) {
				throw new ForkAdmissionError(`${label}: ${providerDenied}`);
			}
		}

		const baseTools = canonicalReadOnlyTools(agent.tools, session);
		const effectiveTools = planMode
			? baseTools.filter(
					name =>
						name === "read" ||
						name === "grep" ||
						name === "glob" ||
						name === "web_search" ||
						name === "ast_grep" ||
						name === "irc",
				)
			: baseTools;
		if (effectiveTools.length === 0) {
			throw new ForkAdmissionError(
				`${label}: no fork-safe read-only tools permitted by both caller grants and agent "${agent.name}".`,
			);
		}

		const oauthAccountPools = Object.hasOwn(agentAccountPools, agent.name)
			? agentAccountPools[agent.name]
			: undefined;
		const armMaterialized = await resolveForkDataScopeMaterialized({
			model: armModel,
			sessionId: parentCredentialSessionId,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			getApiKey: session.getApiKey,
			oauthAccountPools,
			credentialSourceSessionId: parentCredentialSessionId,
			recordedCredentialPinHash: isCrossProvider ? undefined : recordedCredentialPinHash,
			allowedToolNames: effectiveTools,
		});
		const armScope = armMaterialized.scope;
		if (!isCrossProvider) {
			if (!sourceScope) {
				throw new ForkAdmissionError(
					triggerCapture && sourceIsNativeOrPrepared
						? `${label}: triggering native model request (${sourceModel.provider}/${sourceModel.id}) did not attest a verified serving scope. Failing closed.`
						: `${label}: cannot verify same-provider data scope for source route (${sourceModel.provider}/${sourceModel.id}). Failing closed.`,
				);
			}
			assertMatchingForkDataScope(sourceScope, armScope, label, { allowDifferentModel: isCrossModel });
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
				readSummarize: false,
			},
			model: armModel,
			thinkingLevel: armThinkingLevel,
			serviceTier: isCrossProvider ? undefined : sourceServiceTier,
			dataScope: armScope,
			...(armMaterialized.pinnedProviderOptions !== undefined
				? { pinnedProviderOptions: armMaterialized.pinnedProviderOptions }
				: {}),
			allowedToolNames: effectiveTools,
			oauthAccountPools,
			perCallModelGrants: armPerCallGrants,
			effort: explicitEffort,
			assignment,
			suffixPrompt,
		});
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
			modelRegistry: session.modelRegistry,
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

	// 8. Resolve per-arm honest framing (`parent-prefix`, `sibling-prefix`, `context-only`, `unverified`).
	const parentSnapshot = triggerCapture?.promptSnapshot;
	const parentBaseSystemPrompt = parentSnapshot?.systemPrompt?.length
		? [...parentSnapshot.systemPrompt]
		: session.getBaseSystemPrompt?.().length
			? [...session.getBaseSystemPrompt()]
			: [];

	const hasVerifiedRenderedPrefix =
		parentSnapshot?.providerPrefix !== undefined &&
		parentSnapshot.providerPrefix.api === sourceModel.api &&
		triggerCapture?.providerHookMutatedInput !== true;

	// Group arms by compatible rendered-prefix key (including credential kind and
	// credential fingerprint so arms under different credentials never claim a shared
	// provider KV prefix) so compatible siblings (`groupCount >= 2`) can honestly
	// report `sibling-prefix` and share a scoped cache key.
	const prefixGroupKeyFor = (arm: (typeof resolvedArmProfiles)[number]): string =>
		[
			formatModelStringWithRouting(arm.model),
			arm.model.api,
			arm.dataScope.endpoint,
			arm.dataScope.orgId ?? "",
			arm.dataScope.projectId ?? "",
			arm.dataScope.accountHash ?? "",
			arm.dataScope.credentialKind,
			arm.dataScope.credentialFingerprint,
			arm.thinkingLevel ?? "",
			arm.allowedToolNames.join(","),
		].join("\0");

	const prefixGroupCounts = new Map<string, number>();
	for (const arm of resolvedArmProfiles) {
		const key = prefixGroupKeyFor(arm);
		prefixGroupCounts.set(key, (prefixGroupCounts.get(key) ?? 0) + 1);
	}

	// Freeze date/cwd reminder state once per batch so compatible siblings share identical message prefixes.
	const nowDate = formatLocalCalendarDate();
	const reminderEnvironment = parentSnapshot?.reminderEnvironment ??
		parentSnapshot?.environment ?? {
			cwd: session.cwd,
			date: nowDate,
		};
	const dateCwdReminders = parentSnapshot?.dateCwdReminders
		? structuredClone(parentSnapshot.dateCwdReminders)
		: undefined;

	// 9. Resolve per-arm framing, run per-arm tokenizer/window preflight, and build per-arm dispatch guards.
	const makeArmDispatchScopeGuard = (
		expectedScope: ForkDataScope,
		expectedPinnedProviderOptions: Readonly<Record<string, unknown>> | undefined,
		armPools: OAuthAccountPools | undefined,
		armAllowedToolNames: readonly string[],
		armLabel: string,
	): ForkDispatchScopeGuard => {
		const expectedPinnedOptionsJson =
			expectedPinnedProviderOptions !== undefined ? canonicalJsonForWire(expectedPinnedProviderOptions) : undefined;
		const assertMatchingPinnedOptions = (
			actual: Readonly<Record<string, unknown>> | undefined,
			phase: string,
		): void => {
			const actualJson = actual !== undefined ? canonicalJsonForWire(actual) : undefined;
			if (actualJson !== expectedPinnedOptionsJson) {
				throw new ForkAdmissionError(
					`Cannot fork (${armLabel} ${phase}): adapter pinnedProviderOptions drifted from admitted read-only/account policy. Failing closed.`,
				);
			}
		};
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
				allowedToolNames: armAllowedToolNames,
			});
			assertMatchingForkDataScope(expectedScope, initial.scope, `${armLabel} dispatch`);
			assertMatchingPinnedOptions(initial.pinnedProviderOptions, "dispatch");

			const pinnedModel: Model = {
				...dispatchModel,
				baseUrl: initial.scope.endpoint,
				headers: initial.resolvedHeaders,
				resolveHeaders: undefined,
			};

			let pinnedApiKey: string | ApiKeyResolver | undefined = initial.rawKey;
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
						allowedToolNames: armAllowedToolNames,
					});
					assertMatchingForkDataScope(expectedScope, nextMaterialized.scope, `${armLabel} retry`);
					assertMatchingPinnedOptions(nextMaterialized.pinnedProviderOptions, "retry");
					return nextResolution;
				};
			}

			return {
				model: pinnedModel,
				...(pinnedApiKey !== undefined ? { apiKey: pinnedApiKey } : {}),
				headers: initial.resolvedHeaders,
				...(initial.pinnedProviderOptions !== undefined ? { providerOptions: initial.pinnedProviderOptions } : {}),
			};
		};
	};

	const preparedArms: PreparedForkArm[] = [];
	for (const arm of resolvedArmProfiles) {
		const armModelIdentity = formatModelStringWithRouting(arm.model);
		const isSameModelAsParent = armModelIdentity === sourceModelIdentity && arm.model.api === sourceModel.api;
		const isSameThinkingAsParent = arm.thinkingLevel === sourceThinkingLevel;
		// Historical assistant entries in the journal do not carry verified per-turn
		// serving-scope provenance (earlier turns may have been served by a different
		// account, org, project, or endpoint), so strip historical assistant signatures
		// and opaque reasoning blocks unconditionally rather than inferring provenance
		// from the current source scope.
		const sanitizedArmItems = Object.freeze(sanitizeForkItemsForTargetModel(seed.items, arm.model));
		const sanitizedArmMessages = forkSeedItemsToMessages(sanitizedArmItems);
		const isNativeOrPrepared = isPreparedOrNativeForkModel(arm.model, session.modelRegistry);
		const groupKey = prefixGroupKeyFor(arm);
		const groupCount = prefixGroupCounts.get(groupKey) ?? 1;
		const allowedToolSet = new Set(arm.allowedToolNames);

		const inspectedTools = parentSnapshot
			? inspectSnapshotTools(parentSnapshot, allowedToolSet)
			: { unavailableTools: [], disallowedWireTools: [] };
		const unavailableParentTools = Array.from(
			new Set([...inspectedTools.unavailableTools, ...inspectedTools.disallowedWireTools]),
		);

		let armFraming: ForkFramingLabel;
		let armFramingReason: string;
		let armSystemPrompt: readonly string[];
		let armPreservedSnapshot: PromptSnapshot | undefined;
		let armPromptCacheKey: string | undefined;
		let armToolSchemas: Tool[];

		// Full post-hook wire equivalence check (`parent-prefix`) is only verified on `openai-responses`
		// when same model, same thinking level, no portable compaction rerender, and no omitted tools.
		let adapterPrefixMatches = false;
		if (
			isSameModelAsParent &&
			isSameThinkingAsParent &&
			!isNativeOrPrepared &&
			!seed.usedPortableProjection &&
			arm.model.api === "openai-responses" &&
			seed.usedTriggerCapture &&
			parentSnapshot &&
			hasVerifiedRenderedPrefix &&
			triggerCapture?.deliveredWireInputDigest !== undefined &&
			parentSnapshot.systemPrompt.length > 0 &&
			Array.isArray(parentSnapshot.toolSchemas) &&
			inspectedTools.unavailableTools.length === 0 &&
			inspectedTools.disallowedWireTools.length === 0
		) {
			const approvedChildTools = buildToolSchemasForEstimate(session, arm.allowedToolNames);
			const remindedSeedMessages = applyDateCwdRemindersToMessages(
				convertToLlm([...sanitizedArmMessages]),
				parentSnapshot,
			);
			const childRendered = buildParams(
				arm.model as Model<"openai-responses">,
				{
					systemPrompt: [...parentSnapshot.systemPrompt],
					messages: remindedSeedMessages,
					tools: approvedChildTools,
				},
				{ statefulResponses: false, preferWebsockets: false },
				undefined,
			).params;
			const parentFields = parentSnapshot.providerPrefix!.fields;
			const instructionsMatch =
				(parentFields.instructions ?? undefined) === (childRendered.instructions ?? undefined);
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

		const scopedGroupCacheKey = (salt?: string): string =>
			`fork:${sha256Hex(`${sourceSessionId}\0${seed.actualEntryId}\0${groupKey}${salt ? `\0${salt}` : ""}`).slice(0, 24)}`;

		if (adapterPrefixMatches && parentSnapshot) {
			armFraming = "parent-prefix";
			armFramingReason = "matched post-hook adapter-rendered parent instructions, tool schemas, and history prefix";
			armSystemPrompt = Object.freeze([...parentSnapshot.systemPrompt]);
			armPreservedSnapshot = structuredClone(parentSnapshot);
			armPromptCacheKey =
				triggerCapture?.promptCacheKey ?? parentSnapshot.promptCacheKey ?? session.getPromptCacheKey?.();
			armToolSchemas = parentSnapshot.toolSchemas!;
		} else if (isNativeOrPrepared) {
			armSystemPrompt = Object.freeze([...parentBaseSystemPrompt]);
			armToolSchemas = buildToolSchemasForEstimate(session, arm.allowedToolNames);
			armFraming = "unverified";
			armFramingReason = `native/prepared route (${armModelIdentity}) does not expose verifiable wire prefix equivalence; replayed portable context`;
			armPromptCacheKey = undefined;
		} else if (!isSameModelAsParent) {
			armSystemPrompt = Object.freeze([...parentBaseSystemPrompt]);
			armToolSchemas = buildToolSchemasForEstimate(session, arm.allowedToolNames);
			if (groupCount >= 2 && parentBaseSystemPrompt.length > 0) {
				armFraming = "sibling-prefix";
				armFramingReason = `cross-model siblings on ${armModelIdentity} share a common rendered read-only prefix`;
				armPromptCacheKey = scopedGroupCacheKey();
			} else {
				armFraming = "context-only";
				armFramingReason = `cross-model fork onto ${armModelIdentity}; replayed portable context with read-only child framing`;
				armPromptCacheKey = scopedGroupCacheKey(`arm:${arm.index}`);
			}
		} else if (parentBaseSystemPrompt.length > 0) {
			// Same model as parent on a host-rendered API where `parent-prefix` did not match.
			// Claim `sibling-prefix` ONLY when a verified compatible group of >= 2 arms shares
			// the rendered prefix; a unique arm whose wire equivalence is not established is
			// honestly labeled `unverified`.
			armSystemPrompt = Object.freeze([...parentBaseSystemPrompt]);
			armToolSchemas = buildToolSchemasForEstimate(session, arm.allowedToolNames);
			const canVerifyParentWire = arm.model.api === "openai-responses";
			let detailReason: string;
			if (!canVerifyParentWire && unavailableParentTools.length === 0 && seed.usedTriggerCapture) {
				detailReason = `wire prefix equivalence is not established for ${arm.model.api}; re-rendered read-only child framing`;
			} else if (seed.usedPortableProjection) {
				detailReason = "re-rendered common read-only child framing from portable compaction/context projection";
			} else if (!isSameThinkingAsParent) {
				detailReason = "re-rendered common read-only child framing (arm effort differed from parent)";
			} else if (!seed.usedTriggerCapture && seed.requestedFork !== "here") {
				detailReason = "historical entry cut re-rendered with common read-only child framing";
			} else if (unavailableParentTools.length > 0) {
				detailReason = `re-rendered common read-only child framing (omitted unavailable parent tools: ${unavailableParentTools.join(", ")})`;
			} else if (seed.usedTriggerCapture && parentSnapshot && !hasVerifiedRenderedPrefix) {
				detailReason =
					"re-rendered common read-only child framing (parent request lacked verified post-hook rendered prefix)";
			} else if (seed.usedTriggerCapture && parentSnapshot && !adapterPrefixMatches) {
				detailReason =
					"re-rendered common read-only child framing (parent post-hook rendered instructions or tool schemas differed from approved read-only child framing)";
			} else {
				detailReason = "re-rendered common read-only child framing for fork batch";
			}
			armFraming = groupCount >= 2 ? "sibling-prefix" : "unverified";
			armFramingReason = detailReason;
			// Keep deterministic cache key across identical same-model runs (preserving AC4 compatibility)
			// while still binding the key to the verified scope group.
			armPromptCacheKey =
				groupCount >= 2 || isSameThinkingAsParent ? scopedGroupCacheKey() : scopedGroupCacheKey(`arm:${arm.index}`);
		} else {
			armFraming = "context-only";
			armFramingReason =
				"no parent system prompt snapshot available; replayed visible context with read-only child framing";
			armSystemPrompt = Object.freeze([]);
			armPromptCacheKey = scopedGroupCacheKey();
			armToolSchemas = buildToolSchemasForEstimate(session, arm.allowedToolNames);
		}

		// Per-arm tokenizer/window preflight against THIS arm's resolved model (reject whole batch on overflow).
		// Always tokenize the actual final sanitized projection + the EXACT dispatched suffix (including
		// the real `# IRC Peers` block when multi-arm sibling IRC is enabled) with the destination
		// tokenizer — never substituting a native provider's token count or a mismatching preview roster.
		const armContextWindow = arm.model.contextWindow!;
		const armMaxOutputTokens = arm.model.maxTokens ?? undefined;
		const childIrcEnabled =
			resolvedArmProfiles.length > 1 &&
			arm.allowedToolNames.includes("irc") &&
			session.enableIrc !== false &&
			isIrcEnabled(session.settings, taskDepth + 1);
		let dispatchedSuffixPrompt = arm.suffixPrompt;
		if (childIrcEnabled) {
			const selfId = siblingIds?.[arm.index] ?? arm.item.name?.trim() ?? `fork-sibling-${arm.index + 1}`;
			const exactPeers: Array<{
				id: string;
				displayName: string;
				kind: string;
				status: string;
				activity?: string;
			}> = [];
			const parentAgentId = session.getAgentId?.();
			if (parentAgentId) {
				const parentRef = session.agentRegistry?.get(parentAgentId);
				exactPeers.push({
					id: parentRef?.id ?? parentAgentId,
					displayName: parentRef?.displayName ?? parentAgentId,
					kind: parentRef?.kind ?? "main",
					status: parentRef?.status ?? "running",
					...(parentRef?.activity ? { activity: parentRef.activity } : {}),
				});
			}
			for (const sibling of resolvedArmProfiles) {
				if (sibling.index === arm.index) continue;
				const siblingId =
					siblingIds?.[sibling.index] ?? sibling.item.name?.trim() ?? `fork-sibling-${sibling.index + 1}`;
				exactPeers.push({
					id: siblingId,
					displayName: sibling.agent.name,
					kind: "sub",
					status: "running",
				});
			}
			const peersBlock = renderForkIrcPeersSection(selfId, exactPeers);
			dispatchedSuffixPrompt = `${arm.suffixPrompt}\n\n${peersBlock}`;
		}
		const budget = estimateForkPreflightBudget({
			model: arm.model,
			systemPrompt: armSystemPrompt,
			tools: armToolSchemas,
			seedMessages: sanitizedArmMessages,
			suffixText: dispatchedSuffixPrompt,
			contextWindow: armContextWindow,
			maxOutputTokens: armMaxOutputTokens,
		});
		if (!budget.fits) {
			const label = `Task ${arm.index + 1}${arm.item.name ? ` (\`${arm.item.name}\`)` : ""}`;
			throw new ForkAdmissionError(
				`${label}: fork seed + suffix + output headroom (~${budget.totalTokens} tokens: seed ~${budget.seedTokens}, framing ~${budget.framingTokens}, suffix ~${budget.suffixTokens}, output headroom ${budget.outputHeadroom}) exceeds ${arm.model.provider}/${arm.model.id} context window (${armContextWindow} tokens). Shorten the suffix, choose a larger-window model, fork from a later/compacted entry, or compact the parent session before forking.`,
			);
		}

		const armLabel = `child arm ${arm.index + 1}${arm.item.name ? ` (${arm.item.name})` : ""}`;
		preparedArms.push(
			Object.freeze({
				index: arm.index,
				item: arm.item,
				agent: arm.agent,
				items: sanitizedArmItems,
				model: arm.model,
				thinkingLevel: arm.thinkingLevel,
				serviceTier: arm.serviceTier,
				dataScope: arm.dataScope,
				framing: armFraming,
				framingReason: armFramingReason,
				systemPrompt: armSystemPrompt,
				allowedToolNames: Object.freeze([...arm.allowedToolNames]),
				preservedPromptSnapshot: armPreservedSnapshot,
				promptCacheKey: armPromptCacheKey,
				suffixPrompt: arm.suffixPrompt,
				dispatchedSuffixPrompt,
				assignment: arm.assignment,
				oauthAccountPools: arm.oauthAccountPools,
				perCallModelGrants: arm.perCallModelGrants,
				effort: arm.effort,
				assertDispatchScope: makeArmDispatchScopeGuard(
					arm.dataScope,
					arm.pinnedProviderOptions,
					arm.oauthAccountPools,
					arm.allowedToolNames,
					armLabel,
				),
			}),
		);
	}

	const firstArm = preparedArms[0]!;
	return Object.freeze({
		seed,
		model: sourceModel,
		thinkingLevel: sourceThinkingLevel,
		serviceTier: sourceServiceTier,
		dataScope: sourceScope ?? firstArm.dataScope,
		framing: firstArm.framing,
		framingReason: firstArm.framingReason,
		systemPrompt: firstArm.systemPrompt,
		allowedToolNames: firstArm.allowedToolNames,
		preservedPromptSnapshot: firstArm.preservedPromptSnapshot,
		promptCacheKey: firstArm.promptCacheKey,
		dateCwdReminders,
		reminderEnvironment,
		arms: Object.freeze(preparedArms),
	});
}

/** Build the per-arm {@link ForkExecutionSeed} sharing the immutable batch seed. */
export function buildForkExecutionSeed(
	batch: PreparedForkBatch,
	arm: PreparedForkArm,
	siblingPeers?: readonly ForkSiblingPeer[],
	siblingLifecycle?: ForkSiblingLifecycle,
): ForkExecutionSeed {
	return Object.freeze({
		seed: batch.seed,
		items: arm.items,
		model: arm.model,
		thinkingLevel: arm.thinkingLevel,
		serviceTier: arm.serviceTier,
		dataScope: arm.dataScope,
		framing: arm.framing,
		framingReason: arm.framingReason,
		systemPrompt: arm.systemPrompt,
		allowedToolNames: arm.allowedToolNames,
		preservedPromptSnapshot: arm.preservedPromptSnapshot,
		promptCacheKey: arm.promptCacheKey,
		dateCwdReminders: batch.dateCwdReminders,
		reminderEnvironment: batch.reminderEnvironment,
		suffixPrompt: arm.suffixPrompt,
		dispatchedSuffixPrompt: arm.dispatchedSuffixPrompt,
		...(siblingPeers && siblingPeers.length > 0 ? { siblingPeers: Object.freeze([...siblingPeers]) } : {}),
		...(siblingLifecycle ? { siblingLifecycle } : {}),
		...(arm.perCallModelGrants ? { perCallModelGrants: arm.perCallModelGrants } : {}),
		...(arm.effort !== undefined ? { effort: arm.effort } : {}),
		assertDispatchScope: arm.assertDispatchScope,
	});
}

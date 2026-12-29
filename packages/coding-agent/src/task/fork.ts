/**
 * Fork-mode admission for `task`: which point a child starts from, which model, account and prompt
 * prefix it runs on, and the per-request check that keeps it there.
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
import { type OAuthAccountIdentity, resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { resolveAnthropicCustomHeadersForBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import { resolveAnthropicBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-http-options";
import { resolveCodexResponsesUrl } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { isFoundryEnabled } from "@oh-my-pi/pi-ai/utils/foundry";
import {
	assertModelSupportsEffortCeiling,
	clampThinkingLevelToCeiling,
	type ConfiguredThinkingLevel,
	resolveTaskEffortLevel,
	TASK_EFFORTS,
	type TaskEffort,
} from "@oh-my-pi/pi-tui/thinking";
import type { ForkFramingLabel, TaskItem, TaskParams } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type OAuthAccountPools, SessionAccountPoolScope, validateAgentAccountPools } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveAgentModelSelection,
	resolveModelOverride,
} from "../config/model-resolver";
import type { AuthStorage } from "../session/auth-storage";
import { credentialPinHash } from "../session/credential-pin";
import {
	canModelReadSeed,
	canonicalJsonForWire,
	estimateForkPreflightBudget,
	type ForkDataScope,
	type ForkPromptPrefix,
	ForkSeedValidationError,
	type ProjectedForkSeed,
	selectAndProjectForkSeed,
} from "../session/fork-seed";
import { newestCompactionEntryId } from "../session/prompt-prefix-replay";
import type { SessionEntry } from "../session/session-entries";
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

/** Agent a caller names to fork a child that can look but not change anything. */
export const FORK_READ_ONLY_AGENT: AgentDefinition = {
	name: "fork-read-only",
	description: "Forked child limited to read-only tools",
	systemPrompt: "Investigate and report. Do not change files or other state.",
	tools: ["read", "find", "grep", "glob", "ast_grep", "web_search"],
	source: "bundled",
};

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

export class ForkAdmissionError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ForkAdmissionError";
	}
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
			return `Cannot fork into ${model.provider}/${model.id}: native/prepared/custom adapter does not implement sessionCapabilities.forkContract (cannot prove or pin its serving scope). Failing closed.`;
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

/** Return true when `model` is on a supported fork source route (verifiable destination OR portable-context source). */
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
 * Validate that `model` uses a supported fork source route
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
	/** Tools the arm's agent type is limited to; absent when it has no such limit. */
	allowedToolNames?: readonly string[];
}

interface MaterializedForkScope {
	readonly scope: ForkDataScope;
	readonly rawKey?: string;
	readonly resolution?: ApiKeyResolution;
	readonly resolvedHeaders?: Record<string, string>;
	readonly pinnedProviderOptions?: Readonly<Record<string, unknown>>;
}

/**
 * The stored account behind a request. A resolved bearer names its credential row but carries only
 * part of the account's identity (no email), and `credentialPinHash` covers all of it, so the row
 * is what makes a captured request and a later lookup of the same account compare equal.
 */
function servingOAuthAccount(
	authStorage: AuthStorage | undefined,
	provider: string,
	sessionId: string | undefined,
	resolution?: ApiKeyResolution,
): OAuthAccountIdentity | undefined {
	const accounts = authStorage?.oauth.accounts(provider, sessionId) ?? [];
	if (typeof resolution === "object") {
		const served = accounts.find(account => account.credentialId === resolution.credentialId);
		if (served) return served;
		if (resolution.oauthIdentity) return resolution.oauthIdentity;
	}
	return (
		authStorage?.oauth.identity(provider, sessionId) ??
		accounts.find(account => account.active) ??
		(accounts.length === 1 ? accounts[0] : undefined)
	);
}

async function resolveForkDataScopeMaterialized(options: ResolveForkDataScopeOptions): Promise<MaterializedForkScope> {
	const { model } = options;
	assertVerifiableForkDestinationRoute(model, options.modelRegistry);
	const modelIdentity = formatModelStringWithRouting(model);

	// Native/prepared/custom adapters that passed `assertVerifiableForkDestinationRoute`
	// implement `sessionCapabilities.forkContract` (proving serving scope). Resolve actual request headers and bearer BEFORE invoking
	// `forkContract.resolveServingScope`, bind any concrete bearer into the scope fingerprint,
	// carry pinned account options via `pinnedProviderOptions`, and NEVER pass a
	// fingerprint as an outgoing bearer.
	if (isPreparedOrNativeForkModel(model, options.modelRegistry) || getCustomApi(model.api) !== undefined) {
		const forkContract = options.modelRegistry?.getSessionCapabilities(model)?.forkContract;
		if (!forkContract) {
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
			const activeAccount = servingOAuthAccount(authStorage, model.provider, options.sessionId, capturedResolution);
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
			const activeAccount = servingOAuthAccount(authStorage, model.provider, probeSessionId);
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
				`${label}: firm model pin conflict on agent "${agent.name}" (${sourceDescription} resolves to ${resolvedIdentity}, target arm model is ${targetIdentity}). A fork runs on its caller's model so it can reuse the prompt cache: omit \`agent\`, or spawn "${agent.name}" without \`fork\`.`,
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

/**
 * Check every request a forked child sends, retries included: same model, endpoint, organization and
 * account as admitted. The transcript never moves to another provider or account on its own.
 */
function createForkDispatchScopeGuard(options: {
	session: ToolSession;
	credentialSessionId: string;
	scope: ForkDataScope;
	pinnedProviderOptions: Readonly<Record<string, unknown>> | undefined;
	accountPools: OAuthAccountPools | undefined;
	allowedToolNames: readonly string[] | undefined;
	label: string;
}): ForkDispatchScopeGuard {
	const {
		session,
		credentialSessionId: parentCredentialSessionId,
		scope: expectedScope,
		pinnedProviderOptions: expectedPinnedProviderOptions,
		accountPools: armPools,
		allowedToolNames: armAllowedToolNames,
		label: armLabel,
	} = options;
	const expectedPinnedOptionsJson =
		expectedPinnedProviderOptions !== undefined ? canonicalJsonForWire(expectedPinnedProviderOptions) : undefined;
	const assertMatchingPinnedOptions = (actual: Readonly<Record<string, unknown>> | undefined, phase: string): void => {
		const actualJson = actual !== undefined ? canonicalJsonForWire(actual) : undefined;
		if (actualJson !== expectedPinnedOptionsJson) {
			throw new ForkAdmissionError(
				`Cannot fork (${armLabel} ${phase}): adapter pinnedProviderOptions drifted from the admitted account policy. Failing closed.`,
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
				let nextResolution: ApiKeyResolution;
				try {
					nextResolution = await underlyingResolver(ctx);
				} catch (error) {
					throw pinnedAccountError(error, dispatchModel.provider);
				}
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
}

/** The stored account a fork must keep using, by row and by the key account pools match. */
interface ForkAccount {
	readonly credentialId: number;
	readonly identityKey: string;
}

function accountUnavailable(
	provider: string,
	problem: string,
	fix: string,
	options?: ErrorOptions,
): ForkAdmissionError {
	return new ForkAdmissionError(
		`Cannot fork: the ${provider} account that serves this conversation ${problem}. A fork stays on that account, because the prompt cache belongs to it and the conversation is never moved to another one. ${fix}, or spawn a normal subagent (no \`fork\`) with a written brief, which can use any account in the pool.`,
		options,
	);
}

/** A pinned account that can no longer produce a key reads as "no API key"; say what that means here. */
function pinnedAccountError(error: unknown, provider: string): unknown {
	if (error instanceof AIError.MissingApiKeyError) {
		return accountUnavailable(provider, "cannot authenticate right now", "Sign in to it again with /login", {
			cause: error,
		});
	}
	return error;
}

/** Find the account a captured request ran on, and refuse up front when it cannot take another one. */
async function requireSourceAccount(
	authStorage: AuthStorage,
	model: Model,
	accountHash: string,
	signal?: AbortSignal,
): Promise<ForkAccount> {
	const { provider } = model;
	let account: ForkAccount | undefined;
	for (const row of authStorage.credentials.list(provider)) {
		if (row.credential.type !== "oauth" || credentialPinHash(provider, row.credential) !== accountHash) continue;
		const identityKey = resolveCredentialIdentityKey(provider, row.credential);
		if (identityKey !== null) account = { credentialId: row.id, identityKey };
	}
	if (!account) throw accountUnavailable(provider, "is no longer signed in", "Sign in to it again with /login");

	// Only a recorded block refuses: an account can serve past a spent allowance (paid overage).
	const { credentialId } = account;
	const now = Date.now();
	if (!authStorage.blocks.list([credentialId]).some(block => block.blockedUntilMs > now)) return account;
	const health = await authStorage.health.model(provider, {
		modelId: model.id,
		baseUrl: model.baseUrl,
		reserveFraction: 0,
		signal,
	});
	const state = health.accounts.find(candidate => candidate.credentialId === credentialId);
	if (state?.state === "depleted") {
		const until = state.resetsAt === undefined ? "" : ` until ${new Date(state.resetsAt).toLocaleString()}`;
		throw accountUnavailable(provider, `is at its usage limit${until}`, "Fork again after the reset");
	}
	return account;
}

/** What one forked child needs beyond a normal spawn, passed from `TaskTool` down to its session. */
export interface ForkExecutionSeed {
	readonly seed: ProjectedForkSeed;
	readonly model: Model;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly serviceTier?: ServiceTierByFamily;
	readonly dataScope: ForkDataScope;
	readonly framing: ForkFramingLabel;
	readonly framingReason: string;
	readonly prefix: ForkPromptPrefix;
	/** The source request's messages as sent, to check the child's first request against. */
	readonly wireMessages?: readonly unknown[];
	/** Input tokens of the source request that ended at the fork point, when known. */
	readonly sourcePrefixTokens?: number;
	readonly promptCacheKey?: string;
	readonly oauthAccountPools?: OAuthAccountPools;
	readonly perCallModelGrants?: PerCallModelGrants;
	readonly effort?: TaskEffort;
	readonly assertDispatchScope: ForkDispatchScopeGuard;
}

export interface PreparedForkArm {
	readonly agent: AgentDefinition;
	readonly seed: ForkExecutionSeed;
}

function rejectOutOfScopeForkParams(params: TaskParams, items: readonly TaskItem[]): void {
	if (isRecord(params) && Object.hasOwn(params, "compare") && params.compare !== undefined) {
		throw new ForkAdmissionError(
			"`compare` / judge execution is out of scope for fork mode. Omit `compare` and use batch `tasks[]` against one fork point.",
		);
	}
	for (const [index, item] of items.entries()) {
		if (!item.tools?.length) continue;
		throw new ForkAdmissionError(
			`${taskLabel(index, item)}: eval-defined \`tools\` cannot be combined with \`fork\`; a fork sends its caller's tool list, which does not declare them.`,
		);
	}
}

function taskLabel(index: number, item: TaskItem): string {
	return `Task ${index + 1}${item.name ? ` (\`${item.name}\`)` : ""}`;
}

/** Input tokens of the request whose context ended at `entryId`: what the reply after it was billed for. */
function sourcePrefixTokens(branch: readonly SessionEntry[], entryId: string): number | undefined {
	const cut = branch.findIndex(entry => entry.id === entryId);
	if (cut < 0) return undefined;
	const end = branch[cut]!;
	if (end.type === "message" && end.message.role === "assistant") return end.message.usage.totalTokens || undefined;
	const reply = branch.slice(cut + 1).find(entry => entry.type === "message");
	if (reply?.type !== "message" || reply.message.role !== "assistant") return undefined;
	const { input, cacheRead, cacheWrite } = reply.message.usage;
	return input + cacheRead + cacheWrite || undefined;
}

function toolSchemasForEstimate(session: ToolSession, agent: AgentDefinition): Tool[] {
	const allowed = agent.tools === undefined ? undefined : new Set(agent.tools);
	return [...(session.toolRegistry?.values() ?? [])]
		.filter(tool => allowed === undefined || allowed.has(tool.name))
		.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

/**
 * Validate a fork call and prepare every child BEFORE any of them is journaled or dispatched.
 *
 * A child on its caller's own model sends the caller's request again (same account, system prompt,
 * tool list and message bytes) followed by one new user turn, so it reads the caller's prompt cache.
 * What the child may do is decided when it calls a tool, never by changing that request.
 */
export async function prepareForkBatch(options: {
	session: ToolSession;
	toolCallId: string;
	params: TaskParams;
	items: readonly TaskItem[];
	blockedAgent?: string;
	/** Whether a child of this agent returns through `yield` rather than its final message. */
	isStructured: (agent: AgentDefinition, item: TaskItem) => boolean;
	signal?: AbortSignal;
}): Promise<PreparedForkArm[]> {
	const { session, toolCallId, params, items, blockedAgent, isStructured, signal } = options;

	await session.settings.reloadFromDisk({ includeParents: true });
	const disabledReason = taskForkDisabledReason(session.settings);
	if (disabledReason) throw new ForkAdmissionError(disabledReason);
	rejectOutOfScopeForkParams(params, items);

	const taskDepth = session.taskDepth ?? 0;
	const maxDepth = cfgTaskMaxRecursionDepth.get(session.settings);
	if (!canSpawnAtDepth(maxDepth, taskDepth)) {
		throw new ForkAdmissionError(`Cannot fork at task depth ${taskDepth}; maximum recursion depth is ${maxDepth}.`);
	}
	const spawnPolicy = resolveSpawnPolicy(session.getSessionSpawns());
	if (!spawnPolicy.enabled) {
		throw new ForkAdmissionError(`Cannot fork: subagent spawning is disabled (${spawnPolicy.allowedErrorText}).`);
	}

	const sourceManager = session.sessionManager;
	if (!sourceManager) {
		throw new ForkAdmissionError("Cannot fork: the caller has no session journal available to project from.");
	}
	const sourceSessionId = sourceManager.getSessionId?.() ?? session.getSessionId?.() ?? null;
	if (!sourceSessionId) {
		throw new ForkAdmissionError("Cannot fork: the caller has no identifiable source session ID.");
	}
	const capture = session.getForkSourceSnapshot?.(toolCallId);
	const sourceModel = capture?.model ?? session.getActiveModel?.();
	assertSupportedForkRoute(sourceModel, session.modelRegistry);

	// The account that served the captured request is the source of truth. Asking the credential pool
	// again here could rank a different one.
	const authStorage = session.authStorage ?? session.modelRegistry?.authStorage;
	const parentCredentialSessionId = session.getCredentialSourceSessionId?.() ?? sourceSessionId;
	const recordedCredentialPinHash = sourceManager.getCredentialPins?.().get(sourceModel.provider)?.hash;
	const sourceIsNative =
		isPreparedOrNativeForkModel(sourceModel, session.modelRegistry) || getCustomApi(sourceModel.api) !== undefined;
	let sourceScope = capture?.dataScope;
	if (isVerifiableForkDestinationRoute(sourceModel, session.modelRegistry)) {
		if (capture && !sourceScope && !sourceIsNative) {
			throw new ForkAdmissionError(
				"Cannot fork: triggering model request did not capture a verified data scope. Failing closed.",
			);
		}
		if (!capture) {
			try {
				sourceScope = await resolveForkDataScope({
					model: sourceModel,
					sessionId: parentCredentialSessionId,
					authStorage: session.authStorage,
					modelRegistry: session.modelRegistry,
					getApiKey: session.getApiKey,
					recordedCredentialPinHash,
				});
			} catch (error) {
				// A native source whose daemon cannot attest its account may still fork to another provider.
				if (!sourceIsNative) throw error;
			}
		}
	}
	const sourceThinkingLevel = (capture?.thinkingLevel ?? session.getActiveThinkingLevel?.()) as
		| ConfiguredThinkingLevel
		| undefined;
	const sourceServiceTier = capture?.serviceTier ?? session.getServiceTierByFamily?.();
	const sourceModelIdentity = formatModelStringWithRouting(sourceModel);
	const parentGrantPattern = parentModelGrantPattern(sourceModel);
	let sourceAccount: ForkAccount | undefined;

	const discovery = await discoverAgents(session.cwd, undefined, session.effectiveExtensionRoots?.());
	const sessionAgents = session.getSessionAgents?.() ?? [];
	const allAgents = [...discovery.agents, ...sessionAgents];
	const disabledAgents = cfgTaskDisabledAgents.get(session.settings);
	const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
	const effortEnabled = cfgTaskEnableEffort.get(session.settings);
	const maxEffortCeiling = cfgTaskMaxEffort.get(session.settings);

	const arms: Array<{
		label: string;
		agent: AgentDefinition;
		model: Model;
		sameModel: boolean;
		thinkingLevel?: ConfiguredThinkingLevel;
		serviceTier?: ServiceTierByFamily;
		dataScope: ForkDataScope;
		pinnedProviderOptions?: Readonly<Record<string, unknown>>;
		oauthAccountPools?: OAuthAccountPools;
		perCallModelGrants?: PerCallModelGrants;
		effort?: TaskEffort;
		structured: boolean;
		suffixText: string;
	}> = [];

	for (const [index, item] of items.entries()) {
		const label = taskLabel(index, item);
		const agentName = item.agent?.trim() || spawnPolicy.defaultAgent;
		const isDefaultAgent = agentName === spawnPolicy.defaultAgent;
		if (blockedAgent && blockedAgent === agentName) {
			throw new ForkAdmissionError(`${label}: cannot spawn "${blockedAgent}" from within itself.`);
		}
		const isBuiltInReadOnly = agentName === FORK_READ_ONLY_AGENT.name;
		if (!isBuiltInReadOnly && spawnPolicy.allowedAgents !== null && !spawnPolicy.allowedAgents.includes(agentName)) {
			throw new ForkAdmissionError(
				`${label}: cannot spawn "${agentName}". Allowed: ${spawnPolicy.allowedErrorText}`,
			);
		}
		const agent = getAgent(allAgents, agentName) ?? (isBuiltInReadOnly ? FORK_READ_ONLY_AGENT : undefined);
		if (!agent) {
			const available = allAgents.map(candidate => candidate.name).join(", ") || "none";
			throw new ForkAdmissionError(`${label}: unknown agent "${agentName}". Available: ${available}`);
		}
		const isSessionAgent = sessionAgents.includes(agent);
		if (disabledAgents.includes(agent.name)) {
			throw new ForkAdmissionError(`${label}: agent "${agent.name}" is disabled in settings.`);
		}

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
		}
		assertVerifiableForkDestinationRoute(armModel, session.modelRegistry);

		// The default agent takes the caller's model like any fork; only a type the caller picked can conflict.
		if (!isDefaultAgent) {
			assertNoFirmModelPinConflict({
				agent,
				isSessionAgent,
				targetModel: armModel,
				settings: session.settings,
				modelRegistry: session.modelRegistry,
				agentModelOverrides,
				label,
			});
		}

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

		// Another provider sees the whole conversation, so the operator must have listed it.
		const isCrossProvider = armModel.provider !== sourceModel.provider;
		const isCrossModel =
			formatModelStringWithRouting(armModel) !== sourceModelIdentity || armModel.api !== sourceModel.api;
		if (isCrossProvider) {
			const providerDenied = taskForkProviderDeniedReason(session.settings, sourceModel.provider, armModel.provider);
			if (providerDenied) throw new ForkAdmissionError(`${label}: ${providerDenied}`);
		} else if (!sourceScope) {
			throw new ForkAdmissionError(
				capture && sourceIsNative
					? `${label}: triggering native model request (${sourceModel.provider}/${sourceModel.id}) did not attest a verified serving scope. Failing closed.`
					: `${label}: cannot verify same-provider data scope for source route (${sourceModel.provider}/${sourceModel.id}). Failing closed.`,
			);
		}

		let oauthAccountPools = Object.hasOwn(agentAccountPools, agent.name) ? agentAccountPools[agent.name] : undefined;
		const pinnedAccountHash =
			!isCrossProvider && !sourceIsNative && sourceScope?.credentialKind === "oauth"
				? sourceScope.accountHash
				: undefined;
		if (pinnedAccountHash !== undefined && authStorage) {
			sourceAccount ??= await requireSourceAccount(authStorage, armModel, pinnedAccountHash, signal);
			const allowed = oauthAccountPools?.[armModel.provider];
			if (allowed && !allowed.includes(sourceAccount.identityKey)) {
				throw new ForkAdmissionError(
					`${label}: \`task.agentAccountPools\` keeps agent "${agent.name}" off the ${armModel.provider} account that serves this conversation, and a fork stays on that account. Use another agent, or spawn "${agent.name}" without \`fork\`.`,
				);
			}
			oauthAccountPools = { ...oauthAccountPools, [armModel.provider]: [sourceAccount.identityKey] };
		}
		let armMaterialized: MaterializedForkScope;
		try {
			armMaterialized = await resolveForkDataScopeMaterialized({
				model: armModel,
				sessionId: parentCredentialSessionId,
				authStorage: session.authStorage,
				modelRegistry: session.modelRegistry,
				getApiKey: session.getApiKey,
				oauthAccountPools,
				credentialSourceSessionId: parentCredentialSessionId,
				allowedToolNames: agent.tools,
			});
		} catch (error) {
			throw pinnedAccountHash === undefined ? error : pinnedAccountError(error, armModel.provider);
		}
		if (sourceScope && !isCrossProvider) {
			assertMatchingForkDataScope(sourceScope, armMaterialized.scope, label, { allowDifferentModel: isCrossModel });
		}

		arms.push({
			label,
			agent,
			model: armModel,
			sameModel: !isCrossModel,
			thinkingLevel: armThinkingLevel,
			serviceTier: isCrossProvider ? undefined : sourceServiceTier,
			dataScope: armMaterialized.scope,
			pinnedProviderOptions: armMaterialized.pinnedProviderOptions,
			oauthAccountPools,
			perCallModelGrants: armPerCallGrants,
			effort: explicitEffort,
			structured: isStructured(agent, item),
			suffixText: [agent.systemPrompt, params.context ?? "", item.task ?? "", ...(item.steps ?? [])].join("\n\n"),
		});
	}

	const activeBranch = sourceManager.getBranch();
	let seed: ProjectedForkSeed;
	try {
		seed = await selectAndProjectForkSeed({
			requestedFork: params.fork,
			toolCallId,
			sourceSessionId,
			sourceEntries: sourceManager.getEntries(),
			activeBranch,
			model: sourceModel,
			triggerCapture: params.fork === "here" ? capture : undefined,
		});
	} catch (error) {
		if (error instanceof ForkSeedValidationError) throw new ForkAdmissionError(error.message, { cause: error });
		throw error;
	}

	const parentSnapshot = capture?.promptSnapshot;
	const parentSystemPrompt = parentSnapshot?.systemPrompt ?? session.getBaseSystemPrompt?.() ?? [];
	const compactionEntryId = newestCompactionEntryId(seed.entries);
	// Children that render the same prefix read each other's cache under one routing key.
	const groupKeys = arms.map(arm =>
		[
			formatModelStringWithRouting(arm.model),
			arm.model.api,
			arm.dataScope.endpoint,
			arm.dataScope.orgId,
			arm.dataScope.projectId,
			arm.dataScope.accountHash,
			arm.dataScope.credentialKind,
			arm.dataScope.credentialFingerprint,
			arm.thinkingLevel,
			arm.agent.name,
			arm.structured,
		].join("\0"),
	);

	return arms.map((arm, index) => {
		if (!canModelReadSeed(seed, arm.model)) {
			throw new ForkAdmissionError(
				`${arm.label}: ${arm.model.provider}/${arm.model.id} cannot read this conversation's provider-native compaction "${seed.nativeCompaction?.id}", and no portable text summary of it was saved.`,
			);
		}
		const isNative = isPreparedOrNativeForkModel(arm.model, session.modelRegistry);
		const groupKey = groupKeys[index]!;
		const hasSiblings = groupKeys.filter(key => key === groupKey).length > 1;
		const snapshot =
			arm.sameModel &&
			!isNative &&
			!arm.structured &&
			parentSnapshot?.providerPrefix?.api === arm.model.api &&
			Array.isArray(parentSnapshot.toolSchemas)
				? parentSnapshot
				: undefined;

		let framing: ForkFramingLabel;
		let framingReason: string;
		if (snapshot && arm.thinkingLevel === sourceThinkingLevel) {
			framing = "parent-prefix";
			framingReason =
				seed.requestedFork === "here"
					? "sends the caller's own request plus one new user turn"
					: "sends the caller's own request up to an earlier entry; the provider may already have dropped that shorter prefix";
		} else if (isNative) {
			framing = "unverified";
			framingReason = `${arm.model.provider} runs its own agent, so the request it sends cannot be compared with the caller's`;
		} else {
			framing = hasSiblings ? "sibling-prefix" : snapshot ? "unverified" : "context-only";
			if (!arm.sameModel) {
				framingReason = "a different model cannot read the caller's prompt cache";
			} else if (snapshot) {
				framingReason =
					"thinking effort differs from the caller's, which can end cache reuse after the system prompt";
			} else if (arm.structured) {
				framingReason = `agent "${arm.agent.name}" returns through \`yield\`, which the caller's tool list lacks, so it sends its own tools`;
			} else {
				framingReason = "the caller's request was not captured, so its exact prefix cannot be replayed";
			}
		}

		if (!snapshot) {
			const budget = estimateForkPreflightBudget({
				model: arm.model,
				systemPrompt: parentSystemPrompt,
				tools: toolSchemasForEstimate(session, arm.agent),
				seedMessages: seed.messages,
				suffixText: arm.suffixText,
				contextWindow: arm.model.contextWindow!,
				maxOutputTokens: arm.model.maxTokens ?? undefined,
			});
			if (!budget.fits) {
				throw new ForkAdmissionError(
					`${arm.label}: fork seed + suffix + output headroom (~${budget.totalTokens} tokens: seed ~${budget.seedTokens}, framing ~${budget.framingTokens}, suffix ~${budget.suffixTokens}, output headroom ${budget.outputHeadroom}) exceeds ${arm.model.provider}/${arm.model.id} context window (${arm.model.contextWindow} tokens). Choose a larger-window model, or compact this session before forking.`,
				);
			}
		}

		let promptCacheKey: string | undefined;
		if (snapshot) promptCacheKey = capture?.promptCacheKey ?? snapshot.promptCacheKey;
		else if (!isNative) {
			const group = sha256Hex(`${sourceSessionId}\0${seed.actualEntryId}\0${groupKey}`);
			promptCacheKey = `fork:${group.slice(0, 24)}`;
		}
		return Object.freeze({
			agent: arm.agent,
			seed: Object.freeze({
				seed,
				model: arm.model,
				thinkingLevel: arm.thinkingLevel,
				serviceTier: arm.serviceTier,
				dataScope: arm.dataScope,
				framing,
				framingReason,
				prefix: {
					snapshot,
					systemPrompt: parentSystemPrompt,
					compactionEntryId,
					affinitySessionId: snapshot ? capture?.affinitySessionId : promptCacheKey,
				},
				wireMessages: snapshot && seed.requestedFork === "here" ? capture?.wireMessages : undefined,
				sourcePrefixTokens: arm.sameModel ? sourcePrefixTokens(activeBranch, seed.actualEntryId) : undefined,
				promptCacheKey,
				oauthAccountPools: arm.oauthAccountPools,
				perCallModelGrants: arm.perCallModelGrants,
				effort: arm.effort,
				assertDispatchScope: createForkDispatchScopeGuard({
					session,
					credentialSessionId: parentCredentialSessionId,
					scope: arm.dataScope,
					pinnedProviderOptions: arm.pinnedProviderOptions,
					accountPools: arm.oauthAccountPools,
					allowedToolNames: arm.agent.tools,
					label: arm.label,
				}),
			}),
		});
	});
}

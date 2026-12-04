import * as fs from "node:fs/promises";
import * as os from "node:os";
import { resolveCredentialIdentityKey, type AuthStorage, type OAuthCredential, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { ApiKeyResolveContext, ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { getActiveProfile, isRecord } from "@oh-my-pi/pi-utils";
import type { OAuthAccountPools } from "./account-pools";
import type { ApiKeyResolverModel, ApiKeyResolverOptions } from "./api-key-resolver";
import type { ModelRegistry } from "./model-registry";
import { credentialPinHash } from "../session/credential-pin";
import type { SessionManager } from "../session/session-manager";

const PROVIDER = "antigravity-cli";
const JIMENG_DIRECTOR = "01a1ee54-1afa-7656-961f-6adc9ca09e68";
const JIMENG_FORK = "01a20c34-b6ab-7024-b7e5-a77db8208b82";
const PROOF_PROFILE = "eli-agy";
const SPARE_PROFILE = "usyd-agy";
const PROOF_EMAIL = "elihuberman67@gmail.com";
const DIRECT_EMAIL = "arthur.applestein@gmail.com";
const SPARE_EMAIL = "arthur.usyd@gmail.com";

function matchingAccounts(storage: AuthStorage, email: string) {
	return storage.credentials.list(PROVIDER).filter(
		(row): row is StoredAuthCredential & { credential: OAuthCredential } =>
			!row.disabledCause && row.credential.type === "oauth" && row.credential.email === email,
	);
}

const KNOWN_ACCOUNTS: readonly Account[] = [
	{ label: "applestein", email: DIRECT_EMAIL },
	{ label: "eli", email: PROOF_EMAIL },
	{ label: "usyd", email: SPARE_EMAIL },
];

const ACCOUNT_PROFILE: Record<Account["label"], string> = {
	applestein: "the default profile",
	eli: `--profile ${PROOF_PROFILE}`,
	usyd: `--profile ${SPARE_PROFILE}`,
};

/** Name a pin's account from this broker/profile's own metadata only; never selects or imports it. */
function pinnedAccount(storage: AuthStorage, hash: string): Account | undefined {
	return KNOWN_ACCOUNTS.find(account => matchingAccounts(storage, account.email).some(row =>
		credentialPinHash(PROVIDER, row.credential) === hash ||
		credentialPinHash(PROVIDER, { ...row.credential, accountId: undefined }) === hash));
}

export class AntigravityAccountRoutingError extends Error {
	constructor(message: string) {
		super(`Antigravity account routing: ${message}`);
		this.name = "AntigravityAccountRoutingError";
	}
}

interface Account {
	label: "applestein" | "eli" | "usyd";
	email: string;
}

/** Operator-owned file, not a project setting or a model-authored instruction. */
export interface AntigravityAccountRoutingConfig {
	host: "nixbox";
	/** null keeps production routing off until the Eli proof has been accepted. */
	agentAccount: Account | null;
}

export function parseAntigravityAccountRoutingConfig(value: unknown): AntigravityAccountRoutingConfig {
	if (!isRecord(value) || value.host !== "nixbox" || Object.keys(value).some(key => key !== "host" && key !== "agentAccount")) {
		throw new AntigravityAccountRoutingError("expected {host: nixbox, agentAccount: null | {label, email}} in operator config");
	}
	const account = value.agentAccount;
	if (account === null) return { host: "nixbox", agentAccount: null };
	if (!isRecord(account) || Object.keys(account).some(key => key !== "label" && key !== "email") ||
		!((account.label === "eli" && account.email === PROOF_EMAIL) ||
			(account.label === "usyd" && account.email === SPARE_EMAIL))) {
		throw new AntigravityAccountRoutingError("agentAccount must name the exact Eli or usyd account, or null before acceptance");
	}
	return { host: "nixbox", agentAccount: { label: account.label as Account["label"], email: account.email as string } };
}

/** OMP_SESSION_OWNER's existing process-boot seed: null/absent is a human root. */
export function hasAgentSessionOwner(raw: string | undefined): boolean {
	if (raw === undefined || raw === "" || raw === "null") return false;
	let owner: unknown;
	try { owner = JSON.parse(raw); } catch { throw new AntigravityAccountRoutingError("invalid OMP_SESSION_OWNER; refusing to guess session ownership"); }
	if (!isRecord(owner) || !["host", "session", "agent"].every(key => typeof owner[key] === "string" && owner[key].trim().length > 0)) {
		throw new AntigravityAccountRoutingError("invalid OMP_SESSION_OWNER; expected the native host/session/agent owner reference");
	}
	return true;
}

export function selectAntigravityAccount(
	config: AntigravityAccountRoutingConfig,
	context: { profile?: string; sessionId: string; subagent: boolean; owner?: string },
): Account {
	// The exact Director and its retiring fork stay on the original account.
	if (context.sessionId === JIMENG_DIRECTOR || context.sessionId === JIMENG_FORK) return { label: "applestein", email: DIRECT_EMAIL };
	// All other explicit proof-profile roots/workers override the production route.
	if (context.profile === PROOF_PROFILE) return { label: "eli", email: PROOF_EMAIL };
	if (context.profile === SPARE_PROFILE) return { label: "usyd", email: SPARE_EMAIL };
	const spawned = context.subagent || hasAgentSessionOwner(context.owner);
	return spawned && config.agentAccount ? config.agentAccount : { label: "applestein", email: DIRECT_EMAIL };
}

const routedRegistryTargets = new WeakMap<ModelRegistry, ModelRegistry>();

/** A child must install its own guard, not retain its parent's account context. */
export function unwrapAntigravityAccountRegistry(registry: ModelRegistry): ModelRegistry {
	return routedRegistryTargets.get(registry) ?? registry;
}

/**
 * An exact account constraint over the session's normal broker/profile storage.
 * Never switches the process profile or imports a grant from another profile.
 * Native SessionAccountPoolScope enforces the one identity across key overrides,
 * pins, refresh and secondary session ids; this guard supplies clear failures and
 * refuses to attach a retained conversation to a different account.
 */
export class AntigravityAccountRoute {
	readonly #storage: AuthStorage;
	readonly #manager: SessionManager;
	readonly #account: Account;
	readonly #identityKey: string;
	#currentIdentityKey: string;
	readonly #context: { profile?: string; subagent: boolean; owner?: string };
	readonly #config: AntigravityAccountRoutingConfig;

	constructor(storage: AuthStorage, manager: SessionManager, config: AntigravityAccountRoutingConfig,
		context: { profile?: string; subagent: boolean; owner?: string }) {
		this.#storage = storage;
		this.#manager = manager;
		this.#config = config;
		this.#context = context;
		this.#account = selectAntigravityAccount(config, { ...context, sessionId: manager.getSessionId() });
		// Store identity keys prefer accountId over email. Read metadata only and
		// require exactly one OAuth row; array positions and approximate aliases
		// are never account selectors. Missing rows stay denied until a Neon use.
		const rows = matchingAccounts(storage, this.#account.email);
		this.#identityKey = rows.length === 1 ? resolveCredentialIdentityKey(PROVIDER, rows[0].credential) ?? "" : "";
		this.#currentIdentityKey = this.#identityKey;
	}

	get label(): string { return this.#account.label; }

	pools(inherited: OAuthAccountPools | undefined): OAuthAccountPools {
		const prior = inherited?.[PROVIDER];
		if (prior && !prior.includes(this.#identityKey)) {
			throw new AntigravityAccountRoutingError(`task account pool conflicts with ${this.label}`);
		}
		return { ...inherited, [PROVIDER]: this.#identityKey ? [this.#identityKey] : [] };
	}

	assertConfigured(provider = PROVIDER): void {
		if (provider !== PROVIDER) return;
		const selected = selectAntigravityAccount(this.#config, { ...this.#context, sessionId: this.#manager.getSessionId() });
		if (selected.email !== this.#account.email) throw new AntigravityAccountRoutingError("session switch changes account ownership; reopen the session in its own process");
		const rows = matchingAccounts(this.#storage, this.#account.email);
		const identityKey = rows.length === 1 ? resolveCredentialIdentityKey(PROVIDER, rows[0].credential) : null;
		// Native ACP logins can start email-only; the first refresh learns Google's subject.
		// Permit that one-way enrichment, never a known subject changing or disappearing.
		const enrichesEmail = this.#currentIdentityKey === `email:${this.#account.email}`
			&& identityKey?.startsWith("account:");
		if (!identityKey || (identityKey !== this.#currentIdentityKey && !enrichesEmail)) {
			throw new AntigravityAccountRoutingError(`${this.label} requires exactly one matching OAuth credential in the current broker/profile; sign in or register that account there (no fallback)`);
		}
		const pin = this.#manager.getCredentialPins().get(PROVIDER);
		const pinHash = credentialPinHash(PROVIDER, rows[0].credential);
		if (pin && pinHash !== pin.hash) {
			const emailOnlyHash = credentialPinHash(PROVIDER, { ...rows[0].credential, accountId: undefined });
			if (emailOnlyHash !== pin.hash) {
				// Usually a stale route: the operator config changed after the conversation was pinned.
				const owner = pinnedAccount(this.#storage, pin.hash);
				const reopen = owner ? `reopen it with ${ACCOUNT_PROFILE[owner.label]}` : "reopen it under the profile of the account that served it";
				throw new AntigravityAccountRoutingError(
					`retained conversation belongs to another account${owner ? ` (${owner.label})` : ""}, not ${this.label}; refusing account migration ` +
					`for session ${this.#manager.getSessionId()}: ${reopen}, or continue in a new session`,
				);
			}
			// Persist the learned subject immediately so a resume cannot accept another one.
			this.#manager.appendCredentialPin(PROVIDER, pinHash!);
		}
		this.#currentIdentityKey = identityKey;
		if (!pin && this.#manager.getBranch().some(entry =>
			entry.type === "message" && entry.message.role === "assistant" &&
			entry.message.provider === PROVIDER && entry.message.providerPayload?.type === "antigravityCli")) {
			// Before this opt-in cutover the default ACP credential was Apple.
			// Only that explicitly known legacy authority may seed a missing pin;
			// a new agent route must never reinterpret its history as Eli/usyd.
			if (this.#account.label === "applestein" && this.#context.profile === undefined) {
				const hash = credentialPinHash(PROVIDER, rows[0].credential);
				if (!hash) throw new AntigravityAccountRoutingError("legacy Apple credential has no durable identity");
				this.#manager.appendCredentialPin(PROVIDER, hash);
			} else {
				throw new AntigravityAccountRoutingError("retained ACP conversation has no account pin; reopen under its verified original account or start a new session");
			}
		}
	}

	/** Run before startup availability can silently choose another provider. */
	assertRequested(provider: string | undefined, patterns: readonly string[]): void {
		if (provider === PROVIDER || patterns.some(pattern => pattern.startsWith(`${PROVIDER}/`))) this.assertConfigured();
	}

	assertCustomResolver(provider: string, resolver: unknown): void {
		if (provider === PROVIDER && resolver) throw new AntigravityAccountRoutingError("custom getApiKey cannot bypass the selected account's broker/profile authority");
	}

	registry(target: ModelRegistry): ModelRegistry {
		const route = this;
		const guarded: Record<string, true> = {
			getApiKey: true, getApiKeyForProvider: true, getApiKeyWithCredentialForProvider: true,
			getApiKeyAndHeaders: true, hasConfiguredAuth: true,
		};
		const methods = new Map<PropertyKey, unknown>();
		const registry = new Proxy(target, {
			get(object, property) {
				const value: unknown = Reflect.get(object, property, object);
				if (typeof value !== "function") return value;
				if (methods.has(property)) return methods.get(property);
				let method: unknown;
				if (property === "resolver") {
					method = (model: string | ApiKeyResolverModel, options?: ApiKeyResolverOptions | string) => {
						const provider = typeof model === "string" ? model : model.provider;
						route.assertConfigured(provider);
						const resolver: ApiKeyResolver = Reflect.apply(value, object, [model, options]);
						if (provider !== PROVIDER) return resolver;
						return async (input: ApiKeyResolveContext) => {
							route.assertConfigured();
							// No account rotation, 429 replay or custom refresh policy.
							if (input.error !== undefined) throw input.error;
							const resolved = await resolver(input);
							if (!resolved) throw new AntigravityAccountRoutingError(`${route.label} credential could not be resolved (no fallback)`);
							return resolved;
						};
					};
				} else if (Object.hasOwn(guarded, String(property))) {
					method = (...args: unknown[]) => {
						const first = args[0];
						route.assertConfigured(typeof first === "string" ? first : (first as ApiKeyResolverModel).provider);
						return Reflect.apply(value, object, args);
					};
				} else method = value.bind(object);
				methods.set(property, method);
				return method;
			},
		});
		routedRegistryTargets.set(registry, target);
		return registry;
	}
}

export async function discoverAntigravityAccountRoute(
	storage: AuthStorage, manager: SessionManager,
	context: { taskDepth?: number; parentTaskPrefix?: string },
): Promise<AntigravityAccountRoute | undefined> {
	const file = process.env.OMP_ANTIGRAVITY_ACCOUNT_ROUTING_FILE;
	if (!file || os.hostname() !== "nixbox") return undefined;
	let value: unknown;
	try { value = JSON.parse(await fs.readFile(file, "utf8")); }
	catch { throw new AntigravityAccountRoutingError("cannot read operator routing JSON"); }
	return new AntigravityAccountRoute(storage, manager, parseAntigravityAccountRoutingConfig(value), {
		profile: getActiveProfile(),
		subagent: (context.taskDepth ?? 0) > 0 || Boolean(context.parentTaskPrefix),
		owner: process.env.OMP_SESSION_OWNER,
	});
}

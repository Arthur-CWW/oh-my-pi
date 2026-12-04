import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { SessionAccountPoolScope } from "../src/config/account-pools";
import {
	AntigravityAccountRoute, AntigravityAccountRoutingError, hasAgentSessionOwner,
	parseAntigravityAccountRoutingConfig, selectAntigravityAccount, unwrapAntigravityAccountRegistry,
	type AntigravityAccountRoutingConfig,
} from "../src/config/antigravity-account-routing";
import { ModelRegistry } from "../src/config/model-registry";
import { credentialPinHash, recordCredentialPin } from "../src/session/credential-pin";
import { SessionManager } from "../src/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const provider = "antigravity-cli";
const owner = JSON.stringify({ host: "nixbox", session: "parent-uuid", agent: "Main" });
const jimeng = "01a20c34-b6ab-7024-b7e5-a77db8208b82";
const jimengDirector = "01a1ee54-1afa-7656-961f-6adc9ca09e68";
const apple = "arthur.applestein@gmail.com";
const eli = "elihuberman67@gmail.com";
const usyd = "arthur.usyd@gmail.com";
const production: AntigravityAccountRoutingConfig = { host: "nixbox", agentAccount: { label: "usyd", email: usyd } };
const proof: AntigravityAccountRoutingConfig = { host: "nixbox", agentAccount: { label: "eli", email: eli } };
const disabled: AntigravityAccountRoutingConfig = { host: "nixbox", agentAccount: null };

function grant(email: string, accountId = email): OAuthCredential {
	return { type: "oauth", email, accountId, access: `access-${accountId}`, refresh: `refresh-${accountId}`, expires: Date.now() + 3600_000 };
}

async function storageWith(...credentials: OAuthCredential[]) {
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
	});
	await storage.credentials.set(provider, credentials);
	return storage;
}

const matrix = [
	{ name: "direct root", config: production, context: {}, label: "applestein" },
	{ name: "explicit spare profile", config: disabled, context: { profile: "usyd-agy" }, label: "usyd" },
	{ name: "explicit unowned root", config: production, context: { owner: "null" }, label: "applestein" },
	{ name: "agent-owned root", config: production, context: { owner }, label: "usyd" },
	{ name: "in-process worker", config: production, context: { subagent: true }, label: "usyd" },
	{ name: "worker of owned root", config: production, context: { owner, subagent: true }, label: "usyd" },
	{ name: "exact existing Jimeng", config: production, context: { owner, sessionId: jimeng }, label: "applestein" },
	{ name: "unfrozen original Jimeng Director", config: production, context: { owner, sessionId: jimengDirector }, label: "applestein" },
	{ name: "Jimeng prefix is not exemption", config: production, context: { owner, sessionId: "01a20c34" }, label: "usyd" },
	{ name: "Jimeng descendant is not exemption", config: production, context: { owner, sessionId: `${jimeng}.child`, subagent: true }, label: "usyd" },
	{ name: "proof profile direct", config: production, context: { profile: "eli-agy" }, label: "eli" },
	{ name: "proof profile owned root", config: production, context: { profile: "eli-agy", owner }, label: "eli" },
	{ name: "proof profile worker", config: production, context: { profile: "eli-agy", owner, subagent: true }, label: "eli" },
	{ name: "exact Jimeng never migrates under proof profile", config: production, context: { profile: "eli-agy", owner, sessionId: jimeng }, label: "applestein" },
	{ name: "Eli agent proof without production flip", config: proof, context: { owner }, label: "eli" },
	{ name: "Eli proof preserves direct", config: proof, context: {}, label: "applestein" },
	{ name: "disabled agent routing", config: disabled, context: { owner, subagent: true }, label: "applestein" },
] as const;

describe("authoritative Antigravity account routing matrix", () => {
	for (const row of matrix) it(row.name, () => {
		expect(selectAntigravityAccount(row.config, { sessionId: "new-session", subagent: false, ...row.context }).label).toBe(row.label);
	});

	it("fails closed on malformed owner metadata instead of treating it as human", () => {
		for (const raw of ["Main", "{}", "[]", '{"session":"parent"}', '"null"']) {
			expect(() => hasAgentSessionOwner(raw)).toThrow(AntigravityAccountRoutingError);
		}
		expect(hasAgentSessionOwner(undefined)).toBe(false);
		expect(hasAgentSessionOwner("null")).toBe(false);
	});

	it("rejects ambiguous or unknown operator configuration", () => {
		for (const value of [{}, { host: "desktop", agentAccount: null }, { ...production, extra: true },
			{ host: "nixbox", agentAccount: { label: "eli", email: usyd } },
			{ host: "nixbox", agentAccount: { label: "usyd", email: "usyd" } }]) {
			expect(() => parseAntigravityAccountRoutingConfig(value)).toThrow(AntigravityAccountRoutingError);
		}
		expect(parseAntigravityAccountRoutingConfig(disabled)).toEqual(disabled);
	});
});

describe("normal AuthStorage pin, isolation and resolver authority", () => {
	it("selects exact accountId identity, excludes runtime overrides, and keeps other providers untouched", async () => {
		const storage = await storageWith(grant(apple), grant(eli));
		const temp = TempDir.createSync("@pi-antigravity-routing-");
		const manager = SessionManager.inMemory(temp.path());
		const route = new AntigravityAccountRoute(storage, manager, proof, { subagent: true });
		const scope = new SessionAccountPoolScope(storage, route.pools(undefined), manager.getSessionId());
		try {
			storage.keys.setRuntime(provider, "must-not-serve");
			storage.keys.setRuntime("openai", "unrelated-key");
			const registry = route.registry(scope.registry(new ModelRegistry(storage, temp.join("models.yml"))));
			const resolved = await resolveApiKeyOnce(registry.resolver(provider, { sessionId: manager.getSessionId() }));
			expect(resolved).toBeDefined();
			expect(JSON.parse(resolved!).email).toBe(eli);
			expect(storage.oauth.identity(provider, manager.getSessionId())?.email).toBe(eli);
			expect(await registry.getApiKeyForProvider("openai", manager.getSessionId())).toBe("unrelated-key");
			recordCredentialPin(storage, manager, manager.getSessionId(), provider);
			expect(manager.getCredentialPins().get(provider)?.hash).toBe(credentialPinHash(provider, grant(eli)));
		} finally { scope.release(); storage.close(); temp.removeSync(); }
	});

	it("missing destination is a clear error before availability fallback, never an Apple key", async () => {
		const storage = await storageWith(grant(apple));
		const manager = SessionManager.inMemory();
		try {
			const route = new AntigravityAccountRoute(storage, manager, production, { subagent: true });
			expect(route.pools(undefined)[provider]).toEqual([]);
			expect(() => route.assertRequested(undefined, ["antigravity-cli/gemini-4-neon"])).toThrow(/usyd requires exactly one/);
			expect(() => route.assertConfigured("openai")).not.toThrow();
		} finally { storage.close(); }
	});

	it("duplicate email rows are ambiguous even if their account ids differ", async () => {
		const storage = await storageWith(grant(eli, "subject-a"), grant(eli, "subject-b"));
		try {
			const route = new AntigravityAccountRoute(storage, SessionManager.inMemory(), proof, { subagent: true });
			expect(() => route.assertConfigured()).toThrow(/exactly one/);
		} finally { storage.close(); }
	});

	it("email-only refresh enrichment preserves pools and pins, but a known subject cannot change or disappear", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		const initial = { ...grant(usyd), accountId: undefined };
		await storage.credentials.set(provider, [grant(apple), initial]);
		const temp = TempDir.createSync("@pi-antigravity-routing-refresh-");
		const manager = SessionManager.inMemory(temp.path());
		manager.appendCredentialPin(provider, credentialPinHash(provider, initial)!);
		const route = new AntigravityAccountRoute(storage, manager, production, { subagent: true });
		const scope = new SessionAccountPoolScope(storage, route.pools(undefined), manager.getSessionId());
		try {
			const registry = route.registry(scope.registry(new ModelRegistry(storage, temp.join("models.yml"))));
			const resolver = registry.resolver(provider, { sessionId: manager.getSessionId() });
			expect(JSON.parse((await resolveApiKeyOnce(resolver))!).email).toBe(usyd);
			const row = storage.credentials.list(provider).find(row => row.credential.type === "oauth" && row.credential.email === usyd)!;
			const enriched = { ...initial, accountId: "110086157362620590128", access: "refreshed-access" };
			store.updateAuthCredential(row.id, enriched);
			await storage.credentials.reload();
			const refreshed = JSON.parse((await resolveApiKeyOnce(resolver))!);
			expect(refreshed.email).toBe(usyd);
			expect(refreshed.accountId).toBe(enriched.accountId);
			expect(refreshed.token).toBe(enriched.access);
			expect(manager.getCredentialPins().get(provider)?.hash).toBe(credentialPinHash(provider, enriched));
			const resumed = new AntigravityAccountRoute(storage, manager, production, { subagent: true });
			const resumedScope = new SessionAccountPoolScope(storage, resumed.pools(undefined), "resumed-session");
			try {
				const resumedRegistry = resumed.registry(resumedScope.registry(new ModelRegistry(storage, temp.join("models.yml"))));
				expect(JSON.parse((await resumedRegistry.getApiKeyForProvider(provider, "resumed-session"))!).accountId).toBe(enriched.accountId);
				for (const accountId of ["different-subject", undefined]) {
					store.updateAuthCredential(row.id, { ...enriched, accountId });
					await storage.credentials.reload();
					expect(() => route.assertConfigured()).toThrow(/requires exactly one/);
					expect(() => resumed.assertConfigured()).toThrow(/requires exactly one/);
					const reopened = new AntigravityAccountRoute(storage, manager, production, { subagent: true });
					expect(() => reopened.assertConfigured()).toThrow(/retained conversation belongs to another account/);
				}
			} finally { resumedScope.release(); }
		} finally { scope.release(); storage.close(); temp.removeSync(); }
	});

	it("seeds only explicitly known legacy Apple ACP history, not a new agent account", async () => {
		const storage = await storageWith(grant(apple), grant(usyd));
		const legacy = SessionManager.inMemory();
		const ambiguous = SessionManager.inMemory();
		const oldOpus = SessionManager.inMemory();
		const message = {
			...createAssistantMessage("old ACP turn"),
			api: "antigravity-acp" as const,
			provider,
			providerPayload: { type: "antigravityCli" as const, conversationId: "legacy", digest: "legacy-digest" },
		};
		legacy.appendMessage(message);
		ambiguous.appendMessage(message);
		oldOpus.appendMessage(createAssistantMessage("old non-ACP turn"));
		try {
			const direct = new AntigravityAccountRoute(storage, legacy, production, { subagent: false });
			expect(() => direct.assertConfigured()).not.toThrow();
			expect(legacy.getCredentialPins().get(provider)?.hash).toBe(credentialPinHash(provider, grant(apple)));
			const wrong = new AntigravityAccountRoute(storage, ambiguous, production, { subagent: true });
			expect(() => wrong.assertConfigured()).toThrow(/reopen under its verified original account/);
			expect(ambiguous.getCredentialPins().has(provider)).toBe(false);
			const freshRoute = new AntigravityAccountRoute(storage, oldOpus, production, { subagent: true });
			expect(() => freshRoute.assertConfigured()).not.toThrow();
		} finally { storage.close(); }
	});

	it("a persisted pin survives restart and cannot migrate a conversation to another account", async () => {
		const storage = await storageWith(grant(apple), grant(eli));
		const manager = SessionManager.inMemory();
		try {
			manager.appendCredentialPin(provider, credentialPinHash(provider, grant(eli))!);
			const first = new AntigravityAccountRoute(storage, manager, proof, { subagent: true });
			expect(first.label).toBe("eli");
			expect(() => first.assertConfigured()).not.toThrow();
			const resumed = new AntigravityAccountRoute(storage, manager, production, { profile: "eli-agy", subagent: false });
			expect(resumed.label).toBe("eli");
			expect(() => resumed.assertConfigured()).not.toThrow();
			const wrong = new AntigravityAccountRoute(storage, manager, production, { subagent: false });
			// A stale route names the pinned owner, the session and the profile that can reopen it.
			expect(() => wrong.assertConfigured()).toThrow(
				`retained conversation belongs to another account (eli), not applestein; refusing account migration for session ${manager.getSessionId()}: reopen it with --profile eli-agy, or continue in a new session`,
			);
			expect(manager.getCredentialPins().get(provider)?.hash).toBe(credentialPinHash(provider, grant(eli)));
		} finally { storage.close(); }
	});

	it("keeps an agent conversation pinned to usyd after agent routing is switched off", async () => {
		const storage = await storageWith(grant(apple), grant(usyd));
		const manager = SessionManager.inMemory();
		const owner = JSON.stringify({ host: "nixbox", session: "parent", agent: "Main" });
		try {
			const pinned = new AntigravityAccountRoute(storage, manager, production, { subagent: false, owner });
			expect(pinned.label).toBe("usyd");
			pinned.assertConfigured();
			manager.appendCredentialPin(provider, credentialPinHash(provider, grant(usyd))!);
			const stale = new AntigravityAccountRoute(storage, manager, { host: "nixbox", agentAccount: null }, { subagent: false, owner });
			expect(stale.label).toBe("applestein");
			expect(() => stale.assertConfigured()).toThrow(/belongs to another account \(usyd\), not applestein; .*reopen it with --profile usyd-agy/);
			const reopened = new AntigravityAccountRoute(storage, manager, { host: "nixbox", agentAccount: null }, { profile: "usyd-agy", subagent: false, owner });
			expect(() => reopened.assertConfigured()).not.toThrow();
		} finally { storage.close(); }
	});

	it("unwraps the parent's guard so a worker has independent account context and provider ids", async () => {
		const storage = await storageWith(grant(apple), grant(eli));
		const temp = TempDir.createSync("@pi-antigravity-routing-child-");
		const parentManager = SessionManager.inMemory(temp.path());
		const childManager = SessionManager.inMemory(temp.path());
		const parentRoute = new AntigravityAccountRoute(storage, parentManager, proof, { subagent: false });
		const childRoute = new AntigravityAccountRoute(storage, childManager, proof, { subagent: true });
		const parentScope = new SessionAccountPoolScope(storage, parentRoute.pools(undefined), parentManager.getSessionId());
		const childScope = new SessionAccountPoolScope(storage, childRoute.pools(undefined), childManager.getSessionId());
		try {
			const parent = parentRoute.registry(parentScope.registry(new ModelRegistry(storage, temp.join("models.yml"))));
			const child = childRoute.registry(childScope.registry(unwrapAntigravityAccountRegistry(parent)));
			const key = await resolveApiKeyOnce(child.resolver(provider, { sessionId: "child-side-channel" }));
			expect(JSON.parse(key!).email).toBe(eli);
			expect(storage.oauth.identity(provider, "child-side-channel")?.email).toBe(eli);
			const parentKey = await resolveApiKeyOnce(parent.resolver(provider, { sessionId: parentManager.getSessionId() }));
			expect(JSON.parse(parentKey!).email).toBe(apple);
		} finally { childScope.release(); parentScope.release(); storage.close(); temp.removeSync(); }
	});

	it("does not rotate/replay after a capacity response and rejects custom auth bypass", async () => {
		const storage = await storageWith(grant(eli));
		const temp = TempDir.createSync("@pi-antigravity-routing-no-replay-");
		const manager = SessionManager.inMemory(temp.path());
		const route = new AntigravityAccountRoute(storage, manager, proof, { subagent: true });
		const scope = new SessionAccountPoolScope(storage, route.pools(undefined), manager.getSessionId());
		try {
			const registry = route.registry(scope.registry(new ModelRegistry(storage, temp.join("models.yml"))));
			const resolver = registry.resolver(provider, { sessionId: manager.getSessionId() });
			const capacity = Object.assign(new Error("capacity"), { status: 429 });
			await expect(Promise.resolve().then(() => resolver({ error: capacity, lastChance: true }))).rejects.toBe(capacity);
			expect(storage.sessions.sticky?.(provider, manager.getSessionId())).toBeUndefined();
			expect(() => route.assertCustomResolver(provider, () => "override")).toThrow(/custom getApiKey/);
			expect(() => route.assertCustomResolver("openai", () => "override")).not.toThrow();
		} finally { scope.release(); storage.close(); temp.removeSync(); }
	});
});

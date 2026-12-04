import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { complete } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore, type OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderDisabledError } from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	getOAuthApiKey,
	getOAuthProviders,
	refreshProviderOAuthToken,
	registerOAuthProvider,
	setUnpausedProviders,
} from "../src/registry/oauth";
import { defaultRankingStrategy, defaultUsageProvider } from "../src/usage/registry";

const providers: ("antigravity-cli" | "agy-acp")[] = ["antigravity-cli", "agy-acp"];
const credential: OAuthCredential = { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 0 };

describe("retired Antigravity model providers", () => {
	let store: SqliteAuthCredentialStore;
	let auth: AuthStorage;
	const rejectSideEffect = () => {
		throw new Error("Unexpected provider side effect");
	};

	beforeEach(async () => {
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		for (const provider of providers) await store.upsertAuthCredential(provider, credential);
		auth = new AuthStorage(store);
		setUnpausedProviders(providers);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(rejectSideEffect, { preconnect: fetch.preconnect }),
		);
		vi.spyOn(Bun, "spawn").mockImplementation(rejectSideEffect);
	});

	afterEach(() => {
		setUnpausedProviders([]);
		vi.restoreAllMocks();
		store.close();
	});

	test.each(providers)(
		"%s preserves old rows without resolving, refreshing, probing, or logging in",
		async provider => {
			await auth.credentials.reload();
			const stored = store.listAuthCredentials(provider);
			expect(stored).toHaveLength(1);
			auth.keys.setRuntime(provider, "fixture-override");
			expect(await auth.keys.get(provider)).toBeUndefined();
			expect(await auth.keys.peek(provider)).toBeUndefined();
			expect(await auth.oauth.access(provider)).toBeUndefined();
			expect(auth.credentials.list(provider)).toEqual([]);
			await expect(auth.oauth.refresh(stored[0].id)).rejects.toThrow("No credential with id=");
			await expect(refreshProviderOAuthToken(provider, credential)).rejects.toBeInstanceOf(ProviderDisabledError);
			expect(
				await getOAuthApiKey(provider as Parameters<typeof getOAuthApiKey>[0], { [provider]: credential }),
			).toBeNull();
			const onAuth = vi.fn();
			const onPrompt = vi.fn(async () => "yes");
			await expect(auth.oauth.login(provider, { onAuth, onPrompt })).rejects.toBeInstanceOf(ProviderDisabledError);
			expect(onAuth).not.toHaveBeenCalled();
			expect(onPrompt).not.toHaveBeenCalled();
			expect(getOAuthProviders().some(candidate => candidate.id === provider)).toBe(false);
			expect(() => registerOAuthProvider({ id: provider, name: provider, login: async () => "fixture" })).toThrow(
				ProviderDisabledError,
			);
			expect(defaultUsageProvider(provider)).toBeUndefined();
			expect(defaultRankingStrategy(provider)).toBeUndefined();
			const fetchUsage = vi.fn(async () => null);
			auth.usage.setProvider(provider, { id: provider, fetchUsage }, "fixture-override");
			await auth.usage.reports({ provider });
			expect(fetchUsage).not.toHaveBeenCalled();
			expect(store.listAuthCredentials(provider)).toEqual(stored);
			expect(globalThis.fetch).not.toHaveBeenCalled();
			expect(Bun.spawn).not.toHaveBeenCalled();
		},
	);

	test("refuses legacy model requests and aliases before reaching any transport", async () => {
		const neon = getBundledModel("antigravity-cli", "gemini-4-neon");
		for (const model of [neon, { ...neon, provider: "test-alias" }]) {
			const attempt = async () => complete(model, { messages: [] }, { apiKey: "fixture-override" });
			await expect(attempt()).rejects.toThrow("Use /agy");
		}
		expect(Bun.spawn).not.toHaveBeenCalled();
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});
});

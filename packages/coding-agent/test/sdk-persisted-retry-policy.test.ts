import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { createAgentSession, type CreateAgentSessionOptions } from "../src/sdk";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	getRetryFallbackRole,
	resolveRetryFallbackChainKey,
} from "../src/session/retry-fallback-chains";
import { createPersistedSubagentReviverFactory } from "../src/task/persisted-revive";
import { AgentRegistry, type AgentRef } from "../src/registry/agent-registry";

// Core invariants: history retains its exact primary, live semantic policy owns
// retries, and policy restoration never changes the SDK's model-selection rules.
// No request is made: real SDK startup, on-disk transcripts and catalog resolution
// are sufficient to expose stale routing without a provider transport or mocks.
const primary = "openai/gpt-4o:high";
const current = "openai/gpt-4o:low";
const role = "subagent:retry-policy-child";
const liveFallback = "openai/gpt-4o-mini";
const staleFallback = "anthropic/claude-sonnet-4-5";
const defaults = "openai/gpt-4.1-mini";
const cases: {
	name: string;
	semantic: string | undefined;
	chains: Record<string, string[]>;
	expected: string[];
	disabled?: string[];
	savedModel?: string;
}[] = [
	{
		name: "uses the semantic role rather than a shared primary or historical chain",
		semantic: "task",
		chains: { other: [staleFallback], task: [liveFallback], default: [defaults] },
		expected: [liveFallback],
	},
	{
		name: "honors explicit empty role policy instead of inheriting default",
		semantic: "task",
		chains: { task: [], default: [defaults] },
		expected: [],
	},
	{
		name: "inherits live default for legacy contracts without semantic metadata",
		semantic: undefined,
		chains: { default: [defaults] },
		expected: [defaults],
	},
	{
		name: "inherits live default when the semantic role has no chain",
		semantic: "task",
		chains: { default: [defaults] },
		expected: [defaults],
	},
	{ name: "does not resurrect history when no live policy exists", semantic: "task", chains: {}, expected: [] },
	{
		name: "filters disabled providers exactly as spawn does",
		semantic: "task",
		chains: { task: [staleFallback, liveFallback] },
		expected: [liveFallback],
		disabled: ["anthropic"],
	},
	{
		name: "restores the saved serving fallback without retargeting it to the original primary",
		semantic: "task",
		chains: { task: [liveFallback] },
		expected: [liveFallback],
		savedModel: liveFallback,
	},
];

async function scenario(
	policy: (typeof cases)[number],
	mode: "resume" | "revive" | "explicit-model" | "explicit-pattern",
) {
	const dir = TempDir.createSync(path.join(tmpdir(), "omp-persisted-retry-policy-"));
	const cwd = dir.path();
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(cwd);
	let authStorage: AuthStorage | undefined;
	const sessions: AgentSession[] = [];
	const pendingManagers = new Set<SessionManager>();
	let parkedRef: AgentRef | undefined;
	try {
		authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		// Configured-auth presence only; startup must not resolve/request these keys.
		authStorage.keys.setRuntime("openai", "unused-startup-only-key");
		authStorage.keys.setRuntime("anthropic", "unused-startup-only-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		const settings = Settings.isolated({
			modelRoles: { default: defaults, other: primary, task: primary },
			"retry.fallbackChains": policy.chains,
			disabledProviders: policy.disabled ?? [],
			"compaction.enabled": false,
		});
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		pendingManagers.add(manager);
		manager.appendSessionInit({
			systemPrompt: ["Retained retry policy regression"],
			task: "Inspect retry routing",
			tools: [],
			restrictToolNames: true,
			modelRole: policy.semantic,
			resolvedModel: "openai/gpt-4o",
			retryFallback: { primary, chain: [staleFallback] },
			spawns: "",
		});
		manager.appendModelChange(policy.savedModel ?? current, role);
		manager.appendMessage({ role: "user", content: "Inspect retry routing", timestamp: Date.now() });
		// SessionManager intentionally creates no file for a user-only draft.
		// Seed a completed historical turn through its real append API, as a
		// retained child has already served at least one response before parking.
		const servedModel = policy.savedModel
			? getBundledModel("openai", "gpt-4o-mini")
			: getBundledModel("openai", "gpt-4o");
		manager.appendMessage({
			role: "assistant",
			provider: servedModel.provider,
			model: servedModel.id,
			api: servedModel.api,
			content: [{ type: "text", text: "Retry routing inspected." }],
			stopReason: "stop",
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a durable transcript");
		await manager.close();
		pendingManagers.delete(manager);
		const common: CreateAgentSessionOptions = {
			cwd,
			agentDir: cwd,
			authStorage,
			modelRegistry,
			settings,
			disableExtensionDiscovery: true,
			extensions: [],
			customTools: [],
			skills: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			toolNames: [],
			restrictToolNames: true,
			preservePrompt: false,
		};
		let session: AgentSession;
		if (mode === "revive") {
			const parentManager = SessionManager.inMemory(cwd);
			pendingManagers.add(parentManager);
			const parent = (
				await createAgentSession({
					...common,
					sessionManager: parentManager,
					model: getBundledModel("openai", "gpt-4o"),
				})
			).session;
			pendingManagers.delete(parentManager);
			sessions.push(parent);
			const ref = AgentRegistry.global().register({
				id: "retry-policy-child",
				displayName: "Retry policy child",
				kind: "sub",
				parentId: "Main",
				status: "parked",
				session: null,
				sessionFile,
				createdAt: 0,
				lastActivity: 0,
			});
			parkedRef = ref;
			const reviver = await createPersistedSubagentReviverFactory({
				session: parent,
				settings,
				authStorage,
				modelRegistry,
				enableLsp: false,
			})(ref);
			if (!reviver) throw new Error("Expected a cold persisted reviver");
			const revived = await reviver(ref);
			if (!(revived instanceof AgentSession))
				throw new Error("Expected local cold revival for retry-policy inspection");
			session = revived;
		} else {
			const reopened = await SessionManager.open(sessionFile);
			pendingManagers.add(reopened);
			session = (
				await createAgentSession({
					...common,
					sessionManager: reopened,
					...(mode === "explicit-model" ? { model: getBundledModel("openai", "gpt-4o-mini") } : {}),
					...(mode === "explicit-pattern" ? { modelPattern: liveFallback } : {}),
				})
			).session;
			pendingManagers.delete(reopened);
		}
		sessions.push(session);
		if (mode.startsWith("explicit")) {
			expect(session.agent.state.model?.id).toBe("gpt-4o-mini");
			expect(getRetryFallbackRole(session.settings, role)).toBeUndefined();
			return;
		}
		const restored = getRetryFallbackRole(session.settings, role);
		expect(restored?.primary).toBe(primary);
		const model = getBundledModel("openai", "gpt-4o");
		const context = {
			chains: getRetryFallbackChains(session.settings),
			getModelRole: (name: string) => session.settings.getModelRole(name),
			modelLookup: modelRegistry,
		};
		const chainKey = resolveRetryFallbackChainKey(context, current, model);
		expect(chainKey).toBe(role);
		if (!chainKey) throw new Error("Expected dynamic retry ownership at changed effort");
		expect(findRetryFallbackCandidates(context, chainKey, current, model).map(candidate => candidate.raw)).toEqual(
			policy.expected,
		);
		// Ordinary SDK resume still restores the saved concrete model, not today's role primary.
		if (mode === "resume") expect(session.agent.state.model?.id).toBe(policy.savedModel?.split("/")[1] ?? "gpt-4o");
	} finally {
		// Startup may fail before a session takes ownership of its manager.
		const cleanup: PromiseSettledResult<void>[] = [];
		for (const session of sessions.reverse()) {
			cleanup.push(...(await Promise.allSettled([session.dispose()])));
		}
		for (const manager of pendingManagers) {
			cleanup.push(...(await Promise.allSettled([manager.close()])));
		}
		try {
			if (parkedRef) AgentRegistry.global().unregister(parkedRef.id, parkedRef);
			authStorage?.close();
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			__resetDirsFromEnvForTests();
			await dir.remove();
		}
		expect(cleanup.filter(result => result.status === "rejected")).toEqual([]);
	}
}

describe("persisted retry policy through the production SDK", () => {
	for (const mode of ["resume", "revive"] as const) {
		for (const policy of cases) it(`${mode}: ${policy.name}`, () => scenario(policy, mode), 60_000);
	}
	for (const mode of ["explicit-model", "explicit-pattern"] as const) {
		it(
			`${mode}: explicit override does not restore the historical role or change selected model`,
			() => scenario(cases[0], mode),
			60_000,
		);
	}
});

/**
 * End-to-end regression coverage for prepared native provider subagents (like omp-agy)
 * running concurrently across main and pooled worker threads, including out-of-order
 * initial prompts, persisted `before_subagent_spawn` journalEntries, parked/cold-revived
 * `irc:incoming` wakes, and fail-closed refusal of absent/foreign tokens.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, removeWithRetries } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { importExtensionModule } from "../../src/extensibility/extensions/loader";
import type { BeforeSubagentSpawnEvent, PreparedExtension } from "../../src/extensibility/extensions/types";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { createAgentSession } from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import type { ToolSession } from "../../src/tools";
import { EventBus } from "../../src/utils/event-bus";
import { PREPARED_MODEL, PREPARED_PROVIDER } from "../fixtures/prepared-worker-extension";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const EXTENSION_PATH = path.join(import.meta.dir, "..", "fixtures", "prepared-worker-extension.ts");
const MODEL = `${PREPARED_PROVIDER}/${PREPARED_MODEL}`;
const TEST_TIMEOUT_MS = 120_000;

const WORKER_AGENT: AgentDefinition = {
	name: "prepared-worker-agent",
	description: "Prepared worker test agent",
	systemPrompt: "Handle prepared turns.",
	source: "bundled",
	tools: ["read"],
};

interface TurnPayload {
	agentId: string;
	sessionId: string;
	thread: string;
	reason: string;
	account: string | null;
	prompt: string;
}

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

async function waitFor(check: () => boolean, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function parseAssistantPayloads(session: AgentSessionHandle): TurnPayload[] {
	const payloads: TurnPayload[] = [];
	for (const message of session.messages) {
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		if (!text.startsWith("{")) continue;
		payloads.push(JSON.parse(text) as TurnPayload);
	}
	return payloads;
}

describe("prepared provider subagents across main and worker threads", () => {
	let root: string;
	let cwd: string;
	let artifactsDir: string;
	let savedEnv: Record<string, string | undefined> = {};
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let settings: Settings;
	let jobs: AsyncJobManager;
	let eventBus: EventBus;
	let pool: SubagentWorkerPool | undefined;
	const cleanups: Array<() => unknown> = [];

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prepared-worker-"));
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".omp", "agent");
		cwd = path.join(root, "work");
		artifactsDir = path.join(root, "artifacts");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(agentDir, "models.yml"), "providers: {}\n");
		setEnv("HOME", home);
		setEnv("PI_CODING_AGENT_DIR", agentDir);
		setEnv("OMP_PROFILE", undefined);
		setEnv("PI_PROFILE", undefined);
		__resetDirsFromEnvForTests();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();

		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), {
			cacheDbPath: path.join(root, "models.db"),
		});
		await modelRegistry.refresh("offline");
		settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.completionProbe": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"async.enabled": false,
			modelRoles: { default: MODEL },
		});
		jobs = new AsyncJobManager({ maxRunningJobs: 4 });
		eventBus = new EventBus();
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		await AgentLifecycleManager.global().dispose();
		setSubagentWorkerPoolForTests(undefined);
		pool?.dispose();
		pool = undefined;
		await jobs.dispose({ timeoutMs: 1_000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		modelRegistry.clearSourceRegistrations([EXTENSION_PATH]);
		authStorage.close();
		AgentStorage.close();
		closeModelCache();
		for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		await removeWithRetries(root);
	});

	async function createParent(): Promise<{
		parent: AgentSession;
		prepared: PreparedExtension;
		toolSession: ToolSession;
	}> {
		const prepared = await importExtensionModule(EXTENSION_PATH, cwd);
		expect(prepared.error).toBeNull();
		const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
		sessionManager.appendMessage({ role: "user", content: "parent root", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const { session: parent } = await createAgentSession({
			cwd,
			sessionManager,
			settings,
			authStorage,
			modelRegistry,
			agentId: MAIN_AGENT_ID,
			bindProcessState: false,
			modelPattern: MODEL,
			agentRegistry: AgentRegistry.global(),
			enableMCP: false,
			enableLsp: false,
			enableIrc: true,
			disableExtensionDiscovery: true,
			preloadedPreparedExtensions: [prepared],
			skipPythonPreflight: true,
			cacheWarming: "off",
			toolNames: [],
			contextFiles: [],
			rules: [],
			skills: [],
		});
		cleanups.push(() => parent.dispose());
		const toolSession = {
			cwd,
			hasUI: false,
			settings,
			authStorage,
			modelRegistry,
			asyncJobManager: jobs,
			eventBus,
			sessionManager,
			enableMCP: false,
			extensionPaths: [EXTENSION_PATH],
			preparedExtensions: [prepared],
			emitBeforeSubagentSpawn: (event: BeforeSubagentSpawnEvent, signal?: AbortSignal) =>
				parent.extensionRunner!.emitBeforeSubagentSpawn(event, signal),
			getSessionFile: () => sessionManager.getSessionFile(),
			getSessionSpawns: () => "*",
			getSessionAgents: () => [WORKER_AGENT],
			getAgentId: () => MAIN_AGENT_ID,
			getActiveModel: () => parent.model,
			getArtifactsDir: () => artifactsDir,
		} as unknown as ToolSession;
		return { parent, prepared, toolSession };
	}

	it(
		"runs 4 concurrent prepared children across main and worker threads on initial prompts and out-of-order IRC wakes, preserving per-child spawn receipts",
		async () => {
			// Threshold 3 with 1 worker mirrors the production split: 2 children stay on main and 2 share w1.
			pool = new SubagentWorkerPool({
				maxWorkers: () => 1,
				threshold: 3,
				hostsOnMain: true,
				idleMs: 600_000,
				worker: { initTimeoutMs: 60_000 },
			});
			setSubagentWorkerPoolForTests(pool);

			const { parent, toolSession } = await createParent();
			const children = [
				{ id: "TuneL1Practical", initialDelayMs: 180, wakeDelayMs: 20 },
				{ id: "TuneL2Bold", initialDelayMs: 20, wakeDelayMs: 160 },
				{ id: "TuneL3Ideonaut", initialDelayMs: 130, wakeDelayMs: 40 },
				{ id: "TuneL4Unbounded", initialDelayMs: 10, wakeDelayMs: 120 },
			] as const;

			// Initial turn: 4 concurrent spawns settling out of order across main + w1.
			const settled = await Promise.all(
				children.map((child, index) =>
					runStructuredSubagent({
						session: toolSession,
						agent: WORKER_AGENT.name,
						invocationKind: "task",
						index,
						assignment: `INITIAL:${child.id} DELAY_MS=${child.initialDelayMs}`,
						identity: { id: child.id },
						model: MODEL,
						keepAlive: true,
						structured: false,
					}),
				),
			);

			const initialByChild = new Map<string, TurnPayload>();
			for (let i = 0; i < children.length; i++) {
				const child = children[i]!;
				const res = settled[i]!.result;
				expect(res.error).toBeUndefined();
				expect(res.exitCode).toBe(0);
				const payload = JSON.parse(res.output) as TurnPayload;
				expect(payload.agentId).toBe(child.id);
				expect(payload.reason).toBe("prompt");
				expect(payload.account).toBe(`acct-${child.id}`);
				expect(payload.prompt).toContain(`INITIAL:${child.id}`);
				initialByChild.set(child.id, payload);
			}

			// Verify distinct sessions and true mixed main + worker placement (both extension thread and session home).
			expect(new Set([...initialByChild.values()].map(p => p.sessionId)).size).toBe(4);
			const threads = [...initialByChild.values()].map(p => p.thread);
			const mainCount = threads.filter(thread => thread === "main").length;
			const workerThreads = threads.filter(thread => thread.startsWith("worker:"));
			expect(mainCount).toBe(2);
			expect(workerThreads).toHaveLength(2);
			// Both worker-placed children shared the same single pooled worker thread.
			expect(new Set(workerThreads).size).toBe(1);
			const homes = children.map(child => {
				const session = AgentRegistry.global().get(child.id)?.session;
				return session instanceof RemoteAgentSession ? session.home : "main";
			});
			expect(homes.filter(home => home === "main")).toHaveLength(2);
			expect(homes.filter(home => /^w\d+$/.test(home))).toHaveLength(2);

			// Park all 4 children, then send 4 concurrent IRC wakes settling out of order.
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: parent,
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			await Promise.all(children.map(child => lifecycle.park(child.id)));
			for (const child of children) {
				expect(AgentRegistry.global().get(child.id)?.status).toBe("parked");
			}

			const receipts = await Promise.all(
				children.map(child =>
					IrcBus.global().send({
						from: MAIN_AGENT_ID,
						to: child.id,
						body: `WAKE:${child.id} DELAY_MS=${child.wakeDelayMs}`,
					}),
				),
			);
			for (const receipt of receipts) {
				expect(receipt.outcome).toBe("revived");
			}

			for (const child of children) {
				const ref = AgentRegistry.global().get(child.id);
				if (!ref?.session) throw new Error(`expected revived session for ${child.id}`);
				await waitFor(() => !ref.session!.isStreaming && !ref.session!.ircWakesPending);
				const payloads = parseAssistantPayloads(ref.session);
				const wake = payloads.find(payload => payload.reason === "wake");
				expect(wake).toBeDefined();
				expect(wake).toMatchObject({
					agentId: child.id,
					sessionId: initialByChild.get(child.id)!.sessionId,
					reason: "wake",
					account: `acct-${child.id}`,
				});
				expect(wake!.prompt).toContain(`WAKE:${child.id}`);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives a worker-homed prepared child on a fresh worker after worker exit and still refuses unmarked/foreign tokens",
		async () => {
			pool = new SubagentWorkerPool({
				maxWorkers: () => 1,
				hostsOnMain: false,
				idleMs: 600_000,
				worker: { initTimeoutMs: 60_000 },
			});
			setSubagentWorkerPoolForTests(pool);

			const { parent, toolSession } = await createParent();
			const first = await runStructuredSubagent({
				session: toolSession,
				agent: WORKER_AGENT.name,
				invocationKind: "task",
				index: 0,
				assignment: "INITIAL:ColdChild",
				identity: { id: "ColdChild" },
				model: MODEL,
				keepAlive: true,
				structured: false,
			});
			expect(first.result.error).toBeUndefined();
			expect(first.result.exitCode).toBe(0);
			const initial = JSON.parse(first.result.output) as TurnPayload;
			expect(initial).toMatchObject({
				agentId: "ColdChild",
				reason: "prompt",
				account: "acct-ColdChild",
			});
			expect(initial.thread).toMatch(/^worker:\d+$/);
			const firstSession = AgentRegistry.global().get("ColdChild")?.session;
			if (!(firstSession instanceof RemoteAgentSession)) throw new Error("expected worker-homed initial session");
			const firstHome = firstSession.home;

			// Park the child and terminate its worker so the IRC wake must cold-revive on a fresh worker.
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				createPersistedSubagentReviverFactory({
					session: parent,
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					eventBus,
				}),
				() => 0,
			);
			await lifecycle.park("ColdChild");
			const firstWorker = pool.forThread(firstHome);
			firstWorker?.terminate("test cold revival");

			const receipt = await IrcBus.global().send({
				from: MAIN_AGENT_ID,
				to: "ColdChild",
				body: "WAKE:ColdChild",
			});
			expect(receipt.outcome).toBe("revived");
			const revived = AgentRegistry.global().get("ColdChild")?.session;
			if (!(revived instanceof RemoteAgentSession)) throw new Error("expected cold-revived worker session");
			expect(revived.home).not.toBe(firstHome);
			await waitFor(() => !revived.isStreaming && !revived.ircWakesPending);
			const wake = parseAssistantPayloads(revived).find(payload => payload.reason === "wake");
			expect(wake).toMatchObject({
				agentId: "ColdChild",
				sessionId: initial.sessionId,
				reason: "wake",
				account: "acct-ColdChild",
			});
			expect(wake!.thread).toMatch(/^worker:\d+$/);
			expect(wake!.thread).not.toBe(initial.thread);
			expect(wake!.prompt).toContain("WAKE:ColdChild");

			// Fail closed: direct stream calls with absent or foreign tokens are still refused.
			const model = modelRegistry.find(PREPARED_PROVIDER, PREPARED_MODEL);
			if (!model) throw new Error("missing prepared model");
			const withoutToken = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "unmarked", timestamp: 0 }] },
				{ apiKey: "prepared-worker-key" },
			).result();
			expect(withoutToken.stopReason).toBe("error");
			expect(withoutToken.errorMessage).toContain("no OMP session marked this request");

			const foreignToken = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "foreign", timestamp: 0 }] },
				{ apiKey: "prepared-worker-key", extensionTurnTokens: ["[prepared-turn:foreign]"] },
			).result();
			expect(foreignToken.stopReason).toBe("error");
			expect(foreignToken.errorMessage).toContain("no OMP session marked this request");
		},
		TEST_TIMEOUT_MS,
	);
});

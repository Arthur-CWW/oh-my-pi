import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession, SessionBusyError } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { preparedShutdown } from "../../src/session/prepared-shutdown";
import { closeSessionIndex } from "../../src/session/session-index";
import { SessionManager } from "../../src/session/session-manager";
import { collectIrcPeerRoster } from "../../src/task/executor";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { AgentsProbe, AgentsProbeGlobals } from "../fixtures/agents-bridge-worker";

const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

async function startWorker(jobs?: AsyncJobManager): Promise<{ worker: SubagentWorker; probe: AgentsProbe }> {
	const probe = Promise.withResolvers<AgentsProbe>();
	const probeService: ThreadService = {
		name: "agents-probe",
		globals: (): AgentsProbeGlobals => ({ ready: received => probe.resolve(received), jobs }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/agents-bridge-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return { worker, probe: await probe.promise };
}

/**
 * Poll a condition fed by another thread (mirror patches, worker-side state).
 * There is no in-process clock to fake across a real worker; this waits on the
 * condition itself, never a guessed duration.
 */
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function liveRef(id: string): AgentRef {
	const ref = AgentRegistry.global().get(id);
	if (!ref) throw new Error(`no ref ${id}`);
	return ref;
}

function mirrorOf(session: AgentSessionHandle | null | undefined): RemoteAgentSession {
	if (!(session instanceof RemoteAgentSession)) throw new Error("expected a worker session mirror");
	return session;
}

async function mainSession(id: string): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
}

async function nativeTestRoot(): Promise<TempDir> {
	const root = await TempDir.create("@agents-bridge-native-");
	const previousAgentDir = getAgentDir();
	const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(root.join("agent"));
	cleanups.push(async () => {
		closeSessionIndex();
		setAgentDir(previousAgentDir);
		if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
		await root.remove();
	});
	return root;
}

/** Native admission/persistence only: deliberately no provider model, stream, or API key. */
async function nativeMainSession(id: string, sessionManager: SessionManager): Promise<AgentSession> {
	const authStorage = await AuthStorage.create(":memory:");
	const session = new AgentSession({
		agent: new Agent({ initialState: { systemPrompt: ["Native lifecycle admission"], tools: [] }, convertToLlm }),
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
		memoryEnabled: false,
	});
	cleanups.push(async () => {
		try {
			await session.dispose();
		} finally {
			authStorage.close();
		}
	});
	return session;
}

async function persistedJournal(id: string): Promise<string> {
	const sessionFile = liveRef(id).sessionFile;
	if (!sessionFile) throw new Error(`no persisted journal for ${id}`);
	return Bun.file(sessionFile).text();
}

/** Await real delivery before applying synchronous assertions to the actual rejection. */
async function awaitRejection(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation;
	} catch (error) {
		if (!(error instanceof Error)) throw new Error("Expected an Error rejection", { cause: error });
		return error;
	}
	throw new Error("Expected the operation to reject");
}

describe("agent bridging across subagent workers", () => {
	it("mirrors a real worker-homed AgentSession on main: streaming, run state, events, messages", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { gated: true });
		const ref = liveRef("W1");
		const remote = mirrorOf(ref.session);
		expect(remote.instanceKey).toBe(key);
		expect(remote.home).toBe(worker.threadId);
		expect(key.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(worker.load).toBe(1);

		const runStates: string[] = [];
		remote.subscribeRunState(state => runStates.push(state));
		const events: string[] = [];
		remote.subscribe(event => events.push(event.type));

		const prompting = remote.prompt("hello from main");
		await waitFor(() => remote.isStreaming && ref.status === "running");
		expect(remote.runStartedAt).toBeNumber();

		await probe.openGate();
		expect(await prompting).toBe(true);
		await waitFor(() => !remote.isStreaming && ref.status === "idle");
		const roles = remote.messages.map(message => message.role);
		expect(roles).toContain("user");
		expect(roles).toContain("assistant");
		expect(remote.agent.state.messages).toBe(remote.messages);
		expect(remote.getSessionStats().assistantMessages).toBeGreaterThan(0);
		expect(runStates).toEqual(["running", "idle"]);
		expect(events).toContain("agent_end");
	});

	it("reserves lifecycle admission at the worker home, restores ingress on rollback, and closes it on commit", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		const key = await probe.openNative("Lifecycle", root.join("worker"));
		const remote = mirrorOf(liveRef("Lifecycle").session);
		const options = { requireIdle: true, requireEmptyQueue: true };
		const reservation = await remote.reserveLifecycleAdmission(options);
		try {
			await remote.assertLifecycleAdmission(options, reservation);
			expect((await awaitRejection(remote.assertLifecycleAdmission(options))).name).toBe("SessionBusyError");
			expect((await awaitRejection(remote.beginDispose())).name).toBe("SessionBusyError");
			expect((await awaitRejection(remote.prompt("refused through remote"))).name).toBe("SessionBusyError");
			expect((await awaitRejection(probe.prompt("Lifecycle", "refused at home"))).name).toBe("SessionBusyError");
			expect(await probe.disposed(key)).toBe(false);
		} finally {
			await remote.finishLifecycleAdmission(reservation, false);
		}
		expect(
			(await awaitRejection(remote.assertLifecycleAdmission({ requireIdle: true }, reservation))).message,
		).toContain("reservation changed");
		await probe.appendJournal("Lifecycle", "accepted-after-lifecycle-rollback");
		expect(await probe.flushJournal("Lifecycle")).toBeString();
		expect(await persistedJournal("Lifecycle")).toContain("accepted-after-lifecycle-rollback");
		expect(
			remote.messages.some(
				message =>
					message.role === "user" && typeof message.content === "string" && message.content.startsWith("refused"),
			),
		).toBe(false);

		const committed = await remote.reserveLifecycleAdmission(options);
		await remote.finishLifecycleAdmission(committed, true);
		expect(await probe.disposed(key)).toBe(true);
		expect((await awaitRejection(remote.prompt("refused after commit"))).message).toMatch(
			/Session is closing|is gone: disposed/,
		);
		expect((await awaitRejection(probe.prompt("Lifecycle", "refused at committed home"))).message).toContain(
			"Session is closing",
		);
	});

	it.skipIf(process.platform === "win32")(
		"leaves a worker running genuine POSIX FIFO-backed bash live when idle admission fails",
		async () => {
			const root = await nativeTestRoot();
			const fifo = root.join("release-bash");
			const ready = root.join("bash-ready");
			const made = Bun.spawnSync(["mkfifo", fifo]);
			expect(made.exitCode, made.stderr.toString()).toBe(0);
			// Keep one real reader open so cleanup's small release write cannot
			// block forever if the child fails before reaching its own FIFO read.
			const release = fs.openSync(fifo, fs.constants.O_RDWR);
			cleanups.push(() => fs.closeSync(release));
			const { probe } = await startWorker();
			const key = await probe.openNative("BusyLifecycle", root.join("worker"));
			const remote = mirrorOf(liveRef("BusyLifecycle").session);
			const script = `printf ready > ${JSON.stringify(ready)}; IFS= read -r release < ${JSON.stringify(fifo)}; printf native-bash-completed`;
			const execution: { outcome?: { output: string } | { error: unknown } } = {};
			const bash = probe.executeNativeBash("BusyLifecycle", `/bin/sh -c ${JSON.stringify(script)}`).then(
				output => {
					execution.outcome = { output };
				},
				error => {
					execution.outcome = { error };
				},
			);
			try {
				await waitFor(() => {
					if (execution.outcome && "error" in execution.outcome) throw execution.outcome.error;
					return fs.existsSync(ready);
				});
				expect((await awaitRejection(remote.assertLifecycleAdmission({ requireIdle: true }))).name).toBe(
					"SessionBusyError",
				);
				expect((await awaitRejection(remote.reserveLifecycleAdmission({ requireIdle: true }))).name).toBe(
					"SessionBusyError",
				);
				expect(await probe.disposed(key)).toBe(false);
			} finally {
				fs.writeSync(release, "continue\n");
				await bash;
				if (!execution.outcome) throw new Error("Native bash did not settle");
				if ("error" in execution.outcome) throw execution.outcome.error;
				expect(execution.outcome.output).toContain("native-bash-completed");
			}
			await probe.appendJournal("BusyLifecycle", "accepted-after-native-bash");
			expect(await probe.flushJournal("BusyLifecycle")).toBeString();
			expect(await persistedJournal("BusyLifecycle")).toContain("accepted-after-native-bash");
		},
	);

	it("awaits worker admission while the worker synchronously checks root jobs, without blocking their owner", async () => {
		const root = await nativeTestRoot();
		const jobs = new AsyncJobManager({});
		const child = Bun.spawn(["sh", "-c", "read release; printf lifecycle-job-completed"], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		cleanups.push(async () => {
			child.kill();
			await child.exited;
			await jobs.dispose({ timeoutMs: 100 });
		});
		const { probe } = await startWorker(jobs);
		const key = await probe.openNative("SharedJobs", root.join("worker"));
		const remote = mirrorOf(liveRef("SharedJobs").session);
		const main = await nativeMainSession("Main", SessionManager.create(root.path(), root.join("main")));
		const id = jobs.register("bash", "Lifecycle shared-job admission", async () => {
			const exitCode = await child.exited;
			if (exitCode !== 0) throw new Error(`Lifecycle job exited ${exitCode}`);
			return new Response(child.stdout).text();
		});
		const job = jobs.getJob(id);
		if (!job) throw new Error("registered lifecycle job missing");
		expect(jobs.getRunningJobs().map(running => running.id)).toContain(id);
		// The worker's native idle assertion synchronously queries this real
		// manager on main. A main-thread callSync would deadlock that callback.
		expect((await awaitRejection(remote.reserveLifecycleAdmission({ requireIdle: true }))).name).toBe(
			"SessionBusyError",
		);
		expect((await awaitRejection(Promise.resolve().then(() => main.acceptRestart()))).name).toBe("SessionBusyError");
		expect(main.isDisposed).toBe(false);
		expect(await probe.disposed(key)).toBe(false);
		child.stdin.write("continue\n");
		child.stdin.end();
		await job.promise;
		expect(jobs.getJob(id)?.resultText).toBe("lifecycle-job-completed");
		await main.acceptRestart();
		expect(main.isDisposed).toBe(true);
		expect(await probe.disposed(key)).toBe(true);
		expect((await awaitRejection(remote.prompt("must not outlive accepted restart"))).message).toMatch(
			/Session is closing|is gone: disposed/,
		);
	});

	it("honors a real worker's shutdown veto for nonforce restart but bypasses it for force", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		const extensionPath = root.join("veto.ts");
		const callsPath = root.join("veto-calls");
		await Bun.write(extensionPath, `
import { appendFileSync } from "node:fs";
export default pi => pi.on("session_before_shutdown", () => {
  appendFileSync(${JSON.stringify(callsPath)}, "veto\\n");
  return { cancel: true };
});
`);
		const key = await probe.openNative("VetoWorker", root.join("worker"), extensionPath);
		const main = await nativeMainSession("Main", SessionManager.create(root.path(), root.join("main")));
		await expect(Promise.resolve().then(() => main.acceptRestart())).rejects.toThrow(
			"Session close cancelled by an extension",
		);
		expect(main.isDisposed).toBe(false);
		expect(await probe.disposed(key)).toBe(false);
		expect(await probe.executeNativeBash("VetoWorker", "printf admitted")).toBe("admitted");
		await main.acceptRestart({ force: true });
		expect(main.isDisposed).toBe(true);
		expect(await probe.disposed(key)).toBe(true);
		expect(await Bun.file(callsPath).text()).toBe("veto\n");
	});

	it.skipIf(!preparedShutdown)(
		"freezes real worker journals through synchronous prepared acceptance and releases abandoned or graceful leases",
		async () => {
			const root = await nativeTestRoot();
			const { probe } = await startWorker();
			const extensionPath = root.join("veto-first-close.ts");
			await Bun.write(extensionPath, `
export default pi => {
  let first = true;
  pi.on("session_before_shutdown", () => {
    const cancel = first;
    first = false;
    return { cancel };
  });
};
`);
			const key = await probe.openNative("PreparedWorker", root.join("worker"), extensionPath);
			const remote = mirrorOf(liveRef("PreparedWorker").session);
			await probe.appendJournal("PreparedWorker", "initial-worker-journal");
			expect(await probe.flushJournal("PreparedWorker")).toBeString();
			const manager = SessionManager.create(root.path(), root.join("main"));
			manager.appendMessage({
				role: "user",
				content: "Preserve these real persisted sessions",
				timestamp: Date.now(),
			});
			const main = await nativeMainSession("Main", manager);
			main.setPreparedShutdownHandler(preparedShutdown);
			await manager.ensureOnDisk();
			await manager.flush();
			expect(manager.getPersistenceStatus().journalStamp).toBeString();
			const prepare = main.distress.prepareShutdown;
			if (!prepare) throw new Error("preloaded native prepared shutdown unavailable");

			await expect(Promise.resolve().then(() => prepare({ graceful: true }))).rejects.toThrow(
				"Session close cancelled by an extension",
			);
			expect(main.isDisposed).toBe(false);
			expect(await probe.disposed(key)).toBe(false);
			await probe.appendJournal("PreparedWorker", "accepted-after-veto-rollback");
			expect(await probe.flushJournal("PreparedWorker")).toBeString();

			const abandoned = await prepare({ graceful: true });
			try {
				expect(
					(await awaitRejection(remote.prompt("refused while reversible preparation holds ingress"))).name,
				).toBe("SessionBusyError");
				expect(
					(await awaitRejection(probe.appendJournal("PreparedWorker", "refused-abandoned-mutation"))).message,
				).toContain("lifecycle reservation");
				// Main must remain writable for the close audit while worker proofs
				// are already protected against independent home-thread appends.
				manager.appendCustomEntry("abandoned-main-close-audit", { worker: key });
				await manager.flush();
			} finally {
				await abandoned.rollback();
			}
			await probe.appendJournal("PreparedWorker", "accepted-after-prepared-rollback");
			expect(await probe.flushJournal("PreparedWorker")).toBeString();
			expect(await persistedJournal("PreparedWorker")).toContain("accepted-after-prepared-rollback");
			expect(main.isDisposed).toBe(false);

			const close = await prepare({ graceful: true });
			let committed = false;
			try {
				manager.appendCustomEntry("accepted-main-close-audit", { worker: key });
				await manager.flush();
				await close.prepareCommit();
				expect(close.assertCurrent!()).toBeUndefined();
				// Deliberately cross another real worker round trip after the async
				// validation; its immutable proof must still protect the sync fence.
				expect(
					(await awaitRejection(probe.appendJournal("PreparedWorker", "refused-final-mutation"))).message,
				).toContain("lifecycle reservation");
				expect(close.assertCurrent!()).toBeUndefined();
				expect(close()).toBeUndefined();
				committed = true;
				expect(main.isDisposed).toBe(true);
				await main.waitForLifecycleAdmissionCommit();
				expect(await probe.disposed(key)).toBe(true);
				expect(
					(await awaitRejection(remote.prompt("refused after synchronous prepared acceptance"))).message,
				).toMatch(/Session is closing|is gone: disposed/);
				// Graceful close releases only journal immutability after the remote
				// commit barrier; ordinary native cleanup still owns its final tail.
				await probe.appendJournal("PreparedWorker", "ordinary-graceful-cleanup-tail");
				expect(await probe.flushJournal("PreparedWorker")).toBeString();
				const types = await probe.journalCustomTypes("PreparedWorker");
				expect(types).toContain("ordinary-graceful-cleanup-tail");
				expect(types).not.toContain("refused-abandoned-mutation");
				expect(types).not.toContain("refused-final-mutation");
				await remote.dispose();
			} finally {
				if (!committed) await close.rollback();
				else await main.waitForLifecycleAdmissionCommit();
			}
		},
	);

	it("retains a worker's exact adoption while a home-only control response refuses retirement", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		const key = await probe.openNative("RetainedLifecycle", root.join("worker"));
		await probe.adoptNative("RetainedLifecycle");
		const lifecycle = AgentLifecycleManager.global();
		const ref = liveRef("RetainedLifecycle");
		const remote = mirrorOf(ref.session);
		await probe.holdControlResponse("RetainedLifecycle");
		try {
			await lifecycle.park("RetainedLifecycle");
			expect(await awaitRejection(lifecycle.release("RetainedLifecycle", ref))).toMatchObject({
				code: "pending-durability",
			});
			expect(liveRef("RetainedLifecycle")).toBe(ref);
			expect(ref.session).toBe(remote);
			expect(lifecycle.has("RetainedLifecycle", ref)).toBe(true);
			expect(await probe.disposed(key)).toBe(false);
		} finally {
			await probe.releaseControlResponse("RetainedLifecycle");
		}
		await lifecycle.park("RetainedLifecycle");
		expect(ref.status).toBe("parked");
		expect(ref.session).toBeNull();
		expect(await probe.disposed(key)).toBe(true);
		expect(lifecycle.has("RetainedLifecycle", ref)).toBe(true);
	});

	it("reads unmirrored control-response holds at the worker home and waits for their explicit release", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		await probe.openNative("HeldLifecycle", root.join("worker"));
		const remote = mirrorOf(liveRef("HeldLifecycle").session);
		expect(await remote.getPendingTaskDetach()).toBe(false);
		await probe.holdControlResponse("HeldLifecycle");
		let settled = false;
		const waiting = remote.waitForTaskDetach().then(() => {
			settled = true;
		});
		try {
			// No run-state or message event publishes this hold to the mirror.
			expect(remote.isStreaming).toBe(false);
			expect(await remote.getPendingTaskDetach()).toBe(true);
			expect(await awaitRejection(remote.assertLifecycleAdmission({ requireIdle: true }))).toMatchObject({
				code: "pending-durability",
			});
			expect(await awaitRejection(remote.reserveLifecycleAdmission({ requireIdle: true }))).toMatchObject({
				code: "pending-durability",
			});
			expect((await awaitRejection(remote.beginDispose())).message).toBe(
				"Admitted control responses are still pending.",
			);
			const reservation = await remote.reserveLifecycleAdmission({
				requireIdle: true,
				allowControlResponseHold: true,
			});
			await remote.finishLifecycleAdmission(reservation, false);
			// A later round trip to the same worker lets any prematurely resolved
			// wait reply arrive without relying on a wall-clock delay.
			await probe.localCustomTypes("HeldLifecycle");
			expect(settled).toBe(false);
		} finally {
			await probe.releaseControlResponse("HeldLifecycle");
			await waiting;
		}
		expect(settled).toBe(true);
		expect(await remote.getPendingTaskDetach()).toBe(false);
		await probe.appendJournal("HeldLifecycle", "accepted-after-control-response");
		expect(await probe.flushJournal("HeldLifecycle")).toBeString();
		expect(await persistedJournal("HeldLifecycle")).toContain("accepted-after-control-response");
		await remote.beginDispose();
		expect((await awaitRejection(remote.prompt("refused after ordinary beginDispose"))).message).toMatch(
			/Session is closing|is gone: disposed/,
		);
	});

	it("republishes the message mirror after a history rewrite that keeps both endpoints", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);
		await probe.prompt("W1", "first");
		await probe.prompt("W1", "second");
		await waitFor(() => remote.messages.length >= 4);

		// Pruning rebuilds the runtime history with new interior content but the same first/last objects.
		await probe.rewriteInterior("W1", "pruned");
		await probe.prompt("W1", "third");

		await waitFor(() => remote.messages.length >= 6);
		const interior = remote.messages[1];
		expect(interior?.role === "assistant" ? interior.content : undefined).toEqual([{ type: "text", text: "pruned" }]);
	});

	it("fails a worker's registry CAS against a stale main ref generation", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const before = await probe.grab("W1");
		const registry = AgentRegistry.global();
		const replaced = registry.register({
			id: "W1",
			displayName: "W1",
			kind: "sub",
			session: liveRef("W1").session,
			status: "idle",
		});
		expect(replaced.generation).not.toBe(before);

		expect(await probe.cas("W1", "running")).toEqual({ grabbed: false, fresh: true, canonical: true });
		expect(registry.get("W1")?.status).toBe("running");
		expect(await probe.manages()).toBe(true);
	});

	it("keeps late worker activity out of a same-id replacement's peer roster entry", async () => {
		const { probe } = await startWorker();
		const registry = AgentRegistry.global();
		const runs: Promise<boolean>[] = [];
		const openRun = async () => {
			const key = await probe.open("W1", { gated: true, monitored: true });
			const ref = liveRef("W1");
			const remote = mirrorOf(ref.session);
			runs.push(remote.prompt("Inspect the task"));
			await waitFor(() => ref.status === "running" && remote.isStreaming);
			return key;
		};
		const activity = () => collectIrcPeerRoster(registry, "Main").peers.find(peer => peer.id === "W1")?.activity;
		try {
			const old = await openRun();
			await probe.toolCall(old, "grep");
			expect(activity()).toBe("running grep");
			const current = await openRun();
			await probe.toolCall(current, "read");
			expect(activity()).toBe("running read");
			const lastActivity = liveRef("W1").lastActivity;

			// Tool start flushes progress at once (no 150ms coalescing), so the worker sends
			// the tool's heartbeat and then the probe reply on the same port.
			await probe.toolCall(old, "bash");
			expect(activity()).toBe("running read");
			expect(liveRef("W1").lastActivity).toBe(lastActivity);
		} finally {
			await probe.openGate();
			await Promise.all(runs);
		}
	});

	it("lets a worker read a main-homed session through one canonical peer handle", async () => {
		const { probe } = await startWorker();
		const main = await mainSession("Main");
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			status: "running",
		});

		const report = await probe.peer("Main");
		expect(report).toEqual({
			isPeer: true,
			key: main.instanceKey,
			isStreaming: false,
			messageCount: 0,
			sessionFile: undefined,
			canonical: true,
			casBySession: true,
		});
		expect(liveRef("Main").status).toBe("idle");

		await probe.peerSubscribe("Main");
		expect(await probe.peerPrompt("Main", "hello from a worker")).toEqual({ accepted: true });
		expect(main.messages.map(message => message.role)).toContain("assistant");
		await waitFor(async () => {
			const seen = await probe.peerSeen();
			return seen.events.includes("agent_end") && seen.runStates.includes("idle");
		});
		expect((await probe.peerSeen()).runStates).toEqual(["running", "idle"]);
	});

	it("keeps concrete local admission synchronous so ingress is closed before the next microtask", async () => {
		const root = await nativeTestRoot();
		const session = await nativeMainSession("LocalLifecycle", SessionManager.create(root.path(), root.join("main")));
		expect(session.getPendingTaskDetach()).toBe(false);
		const admission = { requireIdle: true };
		const token = session.reserveLifecycleAdmission(admission);
		expect(typeof token).toBe("number");
		expect(session.assertLifecycleAdmission(admission, token)).toBeUndefined();
		expect(() => session.assertLifecycleAdmission(admission)).toThrow(SessionBusyError);
		const refused = session.prompt("refused before any lifecycle await");
		expect(session.finishLifecycleAdmission(token, false)).toBeUndefined();
		expect((await awaitRejection(refused)).name).toBe("SessionBusyError");
		session.sessionManager.appendCustomEntry("accepted-after-local-rollback", {});
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Local native journal missing");
		expect(await Bun.file(sessionFile).text()).toContain("accepted-after-local-rollback");
		const committed = session.reserveLifecycleAdmission(admission);
		expect(session.finishLifecycleAdmission(committed, true)).toBeUndefined();
		expect(session.isDisposed).toBe(true);
		expect(session.beginDispose()).toBeUndefined();
		expect((await awaitRejection(session.prompt("refused immediately after local commit"))).message).toContain(
			"Session is closing",
		);
	});

	it("routes peer lifecycle holds and reservations back to the main home rather than the peer snapshot", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		const main = await nativeMainSession("Main", SessionManager.create(root.path(), root.join("main")));
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			sessionFile: main.sessionFile ?? null,
			status: "idle",
		});
		expect(await probe.peerPendingTaskDetach("Main")).toBe(false);
		const release = main.acquireControlResponseHold();
		let settled = false;
		const waiting = probe.peerWaitForTaskDetach("Main").then(() => {
			settled = true;
		});
		try {
			expect(await probe.peerPendingTaskDetach("Main")).toBe(true);
			expect(await awaitRejection(probe.peerReserveLifecycleAdmission("Main"))).toMatchObject({
				code: "pending-durability",
			});
			await probe.peer("Main");
			expect(settled).toBe(false);
		} finally {
			release();
			await waiting;
		}
		expect(settled).toBe(true);
		expect(await probe.peerPendingTaskDetach("Main")).toBe(false);
		const reservation = await probe.peerReserveLifecycleAdmission("Main");
		try {
			expect((await awaitRejection(probe.peerPrompt("Main", "refused through peer"))).name).toBe("SessionBusyError");
			expect((await awaitRejection(main.prompt("refused at main home"))).name).toBe("SessionBusyError");
			expect(main.isDisposed).toBe(false);
		} finally {
			await probe.peerFinishLifecycleAdmission("Main", reservation, false);
		}
		main.sessionManager.appendCustomEntry("accepted-after-peer-rollback", {});
		await main.sessionManager.ensureOnDisk();
		await main.sessionManager.flush();
		expect(await persistedJournal("Main")).toContain("accepted-after-peer-rollback");
		const committed = await probe.peerReserveLifecycleAdmission("Main");
		await probe.peerFinishLifecycleAdmission("Main", committed, true);
		expect(main.isDisposed).toBe(true);
		expect((await awaitRejection(probe.peerPrompt("Main", "refused after peer commit"))).message).toContain(
			"Session is closing",
		);
	});

	it("routes worker-to-worker lifecycle checks asynchronously through main without trusting peer mirrors", async () => {
		const root = await nativeTestRoot();
		const { probe: home } = await startWorker();
		const { probe: peer } = await startWorker();
		const key = await home.openNative("WorkerPeerLifecycle", root.join("worker"));
		await home.holdControlResponse("WorkerPeerLifecycle");
		try {
			expect(await peer.peerPendingTaskDetach("WorkerPeerLifecycle")).toBe(true);
			expect(await awaitRejection(peer.peerReserveLifecycleAdmission("WorkerPeerLifecycle"))).toMatchObject({
				code: "pending-durability",
			});
		} finally {
			await home.releaseControlResponse("WorkerPeerLifecycle");
		}
		const token = await peer.peerReserveLifecycleAdmission("WorkerPeerLifecycle");
		try {
			expect((await awaitRejection(home.prompt("WorkerPeerLifecycle", "refused at remote peer home"))).name).toBe(
				"SessionBusyError",
			);
			expect((await awaitRejection(peer.peerPrompt("WorkerPeerLifecycle", "refused through two links"))).name).toBe(
				"SessionBusyError",
			);
			expect(await home.disposed(key)).toBe(false);
		} finally {
			await peer.peerFinishLifecycleAdmission("WorkerPeerLifecycle", token, false);
		}
		expect(await peer.peerPendingTaskDetach("WorkerPeerLifecycle")).toBe(false);
		await home.appendJournal("WorkerPeerLifecycle", "accepted-after-cross-worker-rollback");
		expect(await home.flushJournal("WorkerPeerLifecycle")).toBeString();
		expect(await persistedJournal("WorkerPeerLifecycle")).toContain("accepted-after-cross-worker-rollback");
	});

	it("delivers an IRC message from main into a worker-homed session", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);

		const receipt = await IrcBus.global().send({ from: "Main", to: "W1", body: "ping from main" });
		expect(["injected", "woken"]).toContain(receipt.outcome);
		await waitFor(async () => (await probe.localCustomTypes("W1")).includes("irc:incoming"));
		await waitFor(() =>
			remote.messages.some(message => message.role === "custom" && message.customType === "irc:incoming"),
		);
	});

	it("detaches refs and rejects in-flight commands when the worker dies", async () => {
		const { worker, probe } = await startWorker();
		await probe.open("Parked", { sessionFile: "/tmp/agents-bridge-parked.jsonl", gated: true });
		await probe.open("Lost", {});
		await probe.adopt("Parked");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("Parked"));
		const parked = liveRef("Parked");
		const lost = liveRef("Lost");
		const remote = mirrorOf(parked.session);

		const pending = remote.prompt("never answered");
		await waitFor(() => remote.isStreaming);
		worker.terminate("killed by test");

		await expect(pending).rejects.toThrow(worker.threadId);
		expect(remote.closed).toBe(true);
		expect(parked.session).toBeNull();
		expect(parked.status).toBe("parked");
		expect(lost.session).toBeNull();
		expect(lost.status).toBe("aborted");
		// The adoption (and its release hook) survives; only the dead worker's warm reviver is gone.
		expect(lifecycle.has("Parked")).toBe(true);
		await expect(lifecycle.ensureLive("Parked")).rejects.toThrow("no reviver registered");
		await expect(remote.prompt("again")).rejects.toThrow(worker.threadId);
		await remote.dispose();
	});

	it("cancels a worker park before home admission commits so ensureLive keeps the original incarnation", async () => {
		const root = await nativeTestRoot();
		const { probe } = await startWorker();
		const key = await probe.openNative("CancelledPark", root.join("worker"));
		await probe.adoptNative("CancelledPark");
		const lifecycle = AgentLifecycleManager.global();
		const ref = liveRef("CancelledPark");
		const original = mirrorOf(ref.session);
		const parking = lifecycle.park("CancelledPark");
		expect(await lifecycle.ensureLive("CancelledPark")).toBe(original);
		await parking;
		expect(liveRef("CancelledPark")).toBe(ref);
		expect(ref.session).toBe(original);
		expect(await probe.disposed(key)).toBe(false);
		await probe.appendJournal("CancelledPark", "accepted-after-cancelled-retirement");
		expect(await probe.flushJournal("CancelledPark")).toBeString();
		expect(await persistedJournal("CancelledPark")).toContain("accepted-after-cancelled-retirement");
	});

	it("parks a worker-homed session and warm-revives it through the worker's reviver", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { sessionFile: "/tmp/agents-bridge-revive.jsonl" });
		await probe.adopt("W1");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("W1"));
		const ref = liveRef("W1");
		const first = mirrorOf(ref.session);

		await lifecycle.park("W1");
		expect(ref.status).toBe("parked");
		expect(ref.session).toBeNull();
		expect(first.closed).toBe(true);
		expect(await probe.disposed(key)).toBe(true);

		const revived = mirrorOf(await lifecycle.ensureLive("W1"));
		expect(revived).not.toBe(first);
		expect(revived.instanceKey.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(liveRef("W1").session).toBe(revived);
		expect(liveRef("W1").status).toBe("idle");
		expect(worker.load).toBe(1);
	});
});

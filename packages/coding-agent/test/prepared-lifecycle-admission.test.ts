import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession, SessionBusyError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

// Invariants: refused RAM controls leave conversation/persistence/admission intact;
// local restart acceptance cannot manufacture cross-process recovery evidence;
// prepared close cannot interrupt real work or exit before native durable flush acceptance.
describe.skipIf(!hasTmpfs)("prepared lifecycle admission (requires verified /dev/shm tmpfs)", () => {
	let root: string;
	let spoolRoot: string;
	let previousAgentDir: string;
	let previousAgentDirEnv: string | undefined;
	let auth: AuthStorage;
	let manager: SessionManager;
	let session: AgentSession;
	let jobs: AsyncJobManager;

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lifecycle-admission-"));
		spoolRoot = fs.mkdtempSync("/dev/shm/omp-lifecycle-admission-");
		previousAgentDir = getAgentDir();
		previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(path.join(root, "agent"));
		auth = await AuthStorage.create(path.join(root, "auth.db"));
		const registry = new ModelRegistry(auth);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const sessionDir = path.join(root, "sessions");
		manager = SessionManager.create(root, sessionDir);
		const message = {
			role: "user" as const,
			content: "Work that must survive refused admission",
			timestamp: Date.now(),
		};
		manager.appendMessage(message);
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Keep the active conversation."], tools: [], messages: [message] },
		});
		jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: registry,
			memoryEnabled: false,
			ownedAsyncJobManager: jobs,
		});
		await manager.ensureOnDisk();
		await manager.flush();
	});

	afterEach(async () => {
		await session.dispose();
		auth.close();
		closeSessionIndex();
		setAgentDir(previousAgentDir);
		if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
		fs.rmSync(spoolRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("graceful recovered close rechecks a genuine background job admitted across the audit wait and closes new admissions only after acceptance", async () => {
		let hostExits = 0;
		session.setPreparedShutdownHandler(() => {
			hostExits++;
		});
		await session.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
		manager.appendCustomEntry("close-intent-audit", { intent: randomUUID() });
		await session.distress.setPersistenceMode({ mode: "durable" });
		await manager.prepareDurableOperation();
		expect(session.distress.preparedGracefulShutdownControl).toBe(true);
		const close = await session.distress.prepareShutdown!({ graceful: true });
		expect(close.assertCurrent).toBeFunction();
		const fifo = path.join(root, "release-background");
		const ready = path.join(root, "background-ready");
		const made = Bun.spawnSync(["mkfifo", fifo]);
		expect(made.exitCode, made.stderr.toString()).toBe(0);
		const finished = Promise.withResolvers<void>();
		let aborted = false;
		// This is the same genuine manager/OS-job admission used by the runtime,
		// after close preparation but before its asynchronous audit can settle.
		await Promise.resolve();
		jobs.register(
			"bash",
			"close-audit-race",
			async ({ signal }) => {
				const child = Bun.spawn(
					[
						"/bin/sh",
						"-c",
						`touch ${JSON.stringify(ready)}; IFS= read -r release < ${JSON.stringify(fifo)}; printf background-completed`,
					],
					{ stdout: "pipe", stderr: "pipe" },
				);
				const onAbort = () => {
					aborted = true;
					child.kill("SIGTERM");
				};
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					const [code, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					if (code !== 0) throw new Error(`Background child failed: ${stderr}`);
					return stdout;
				} finally {
					signal.removeEventListener("abort", onAbort);
					finished.resolve();
				}
			},
			{ ownerId: "Main" },
		);
		const deadline = performance.now() + 5_000;
		while (!fs.existsSync(ready)) {
			if (performance.now() >= deadline) throw new Error("Background process did not reach its FIFO");
			await Bun.sleep(1);
		}
		expect(session.isStreaming).toBe(false);
		expect(session.isBusyForSnapshot).toBe(false);
		expect(jobs.getRunningJobs()).toHaveLength(1);
		expect(() => close.assertCurrent!()).toThrow(SessionBusyError);
		expect(close).toThrow(SessionBusyError);
		expect(aborted).toBe(false);
		expect(session.isDisposed).toBe(false);
		await fs.promises.writeFile(fifo, "continue\n");
		await finished.promise;
		while (jobs.getRunningJobs().length) {
			if (performance.now() >= deadline) throw new Error("Background completion did not settle");
			await Bun.sleep(1);
		}
		await manager.flush();
		const accepted = await session.distress.prepareShutdown!({ graceful: true });
		await accepted.assertCurrent!();
		await accepted();
		expect(hostExits).toBe(0);
		expect(aborted).toBe(false);
		expect(session.isDisposed).toBe(true);
		await expect(session.executeBash("printf forbidden-new-admission")).rejects.toThrow("Session is closing");
		expect(() => jobs.register("bash", "forbidden-new-job", async () => "must not run")).toThrow();
	}, 15_000);

	it.skipIf(process.platform !== "linux")(
		"graceful recovered close refuses a retained interactive follow-up arriving after preparation without closing live admission",
		async () => {
			if (process.env.OMP_TEST_RETAINED_FOLLOW_UP_HOST !== "1") {
				// Isolate initialized interactive globals and all late UI callbacks
				// from adjacent lifecycle cases, and make an accidental exit fail
				// through the missing completion marker rather than end the runner.
				const home = path.join(root, "interactive-host-home");
				fs.mkdirSync(home, { recursive: true });
				const env: NodeJS.ProcessEnv = {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: path.join(home, "config"),
					XDG_STATE_HOME: path.join(home, "state"),
					XDG_CACHE_HOME: path.join(home, "cache"),
					XDG_DATA_HOME: path.join(home, "data"),
					XDG_RUNTIME_DIR: path.join(home, "run"),
					PI_CODING_AGENT_DIR: path.join(home, "agent"),
					OMP_TEST_RETAINED_FOLLOW_UP_HOST: "1",
				};
				delete env.OMP_NATIVE_RESTART_RECEIPT;
				const child = Bun.spawn(
					[
						process.execPath,
						"test",
						import.meta.path,
						"--test-name-pattern",
						"graceful recovered close refuses a retained interactive follow-up arriving after preparation without closing live admission",
					],
					{
						cwd: path.resolve(import.meta.dir, ".."),
						env,
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				// Watchdog only: child exit is the completion signal; deterministic
				// clocks cannot terminate a separate host stuck in native teardown.
				const watchdog = setTimeout(() => child.kill("SIGKILL"), 25_000);
				try {
					const [code, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					expect(code, stderr).toBe(0);
					expect(stdout).toContain("retained-follow-up-refused-with-live-admission");
				} finally {
					clearTimeout(watchdog);
					if (child.exitCode === null) {
						child.kill("SIGKILL");
						await child.exited;
					}
				}
				return;
			}
			resetSettingsForTest();
			await Settings.init({ inMemory: true, cwd: root });
			initTheme();
			const term = new VirtualTerminal(120, 32);
			const mode = new InteractiveMode(
				session,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				new Composer({ terminal: term }),
			);
			let turnsStarted = 0;
			const unsubscribe = session.subscribe(event => {
				if (event.type === "agent_start") turnsStarted++;
			});
			try {
				await mode.init({ suppressWelcomeIntro: true });
				void mode.getUserInput();
				await term.waitForRender();
				await session.waitForIdle();
				expect(mode.canShutdown()).toBe(true);
				await session.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
				manager.appendCustomEntry("interactive-close-audit", { intent: randomUUID() });
				await session.distress.setPersistenceMode({ mode: "durable" });
				await manager.prepareDurableOperation();
				expect(session.distress.preparedGracefulShutdownControl).toBe(true);
				const close = await session.distress.prepareShutdown!({ graceful: true });
				await close.assertCurrent!();

				// Cross the close audit's async boundary, then admit real user input.
				// Interrupt synchronously before followUp's normalization await settles:
				// this is a retained user-interruption queue, not a running provider turn.
				await Promise.resolve();
				const followUpText = "Retain this follow-up until I explicitly resume";
				const queued = session.followUp(followUpText);
				const interrupted = session.abort({ reason: USER_INTERRUPT_LABEL });
				await Promise.all([queued, interrupted]);
				await session.waitForIdle();
				await manager.flush();
				const retained = session.getQueuedMessages();
				expect(retained).toEqual({ steering: [], followUp: [followUpText], liveSteered: 0 });
				expect(session.queuedMessageCount).toBe(1);
				expect(session.isStreaming).toBe(false);
				expect(session.hasAdmittedSubmission).toBe(false);
				expect(session.wakeSources).toBeUndefined();
				expect(mode.hasPendingSubmission()).toBe(false);
				expect(mode.canShutdown()).toBe(false);

				mode.shutdownRequested = true;
				await mode.checkShutdownRequested();
				expect(mode.isShuttingDown).toBe(false);
				expect(mode.isInitialized).toBe(true);
				expect(session.isDisposed).toBe(false);
				expect(() => close.assertCurrent!()).toThrow(SessionBusyError);
				expect(close).toThrow(SessionBusyError);
				expect(() => session.distress.prepareShutdown!({ graceful: true })).toThrow(SessionBusyError);

				// Refusing the close must not leave the live host with irreversibly
				// closed native job, command, or message admission.
				const jobId = jobs.register("bash", "interactive-admission-still-open", async () => {
					const child = Bun.spawn(["/bin/sh", "-c", "printf interactive-job-open"], {
						cwd: root,
						stdout: "pipe",
						stderr: "pipe",
					});
					const [exitCode, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					if (exitCode !== 0) throw new Error(`Admission job failed: ${stderr}`);
					return stdout;
				});
				const job = jobs.getJob(jobId)!;
				await job.promise;
				expect(job.status).toBe("completed");
				expect(job.resultText).toBe("interactive-job-open");
				const command = await session.executeBash("printf interactive-command-open");
				expect(command.exitCode).toBe(0);
				expect(command.output).toBe("interactive-command-open");
				await session.sendCustomMessage({
					customType: "interactive-admission-proof",
					content: "Message admission remains open after refused graceful close",
					display: true,
				});
				await manager.flush();
				expect(manager.getEntries()).toContainEqual(
					expect.objectContaining({
						type: "custom_message",
						customType: "interactive-admission-proof",
						content: "Message admission remains open after refused graceful close",
					}),
				);
				await term.waitForRender(() =>
					term
						.getViewport()
						.some(row =>
							Bun.stripANSI(row).includes("Message admission remains open after refused graceful close"),
						),
				);
				await mode.checkShutdownRequested();
				expect(session.getQueuedMessages()).toEqual(retained);
				expect(session.queuedMessageCount).toBe(1);
				expect(session.isDisposed).toBe(false);
				expect(mode.isShuttingDown).toBe(false);
				expect(mode.isInitialized).toBe(true);
				expect(turnsStarted).toBe(0);

				// Withdraw via the real queue API before cleanup, without turning the
				// pending ordinary shutdown into an exit of the test runner.
				mode.shutdownRequested = false;
				const restored = session.clearQueue();
				expect(restored.steering).toEqual([]);
				expect(restored.followUp.map(message => message.text)).toEqual([followUpText]);
				expect(session.queuedMessageCount).toBe(0);
				expect(mode.canShutdown()).toBe(true);
			} finally {
				mode.shutdownRequested = false;
				session.clearQueue({ forInterrupt: true });
				unsubscribe();
				try {
					await session.dispose();
				} finally {
					mode.stop();
				}
			}
			console.log("retained-follow-up-refused-with-live-admission");
		},
		30_000,
	);

	it("omits prepared close without a native host and leaves ordinary command admission open", async () => {
		expect(session.distress.prepareShutdown).toBeUndefined();
		expect(session.distress.preparedShutdownControl).toBeUndefined();
		expect(session.distress.preparedShutdownDurability).toBeUndefined();
		const result = await session.executeBash("printf admission-open");
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("admission-open");
		expect(session.isDisposed).toBe(false);
	});

	it("rejects invalid or competing restart intents and never reports local binding as recovered restart evidence", () => {
		const before = manager.getEntries();
		const initialEnvelope = process.env.OMP_NATIVE_RESTART_RECEIPT;
		expect(session.distress.getRestartRecovery()).toBeUndefined();
		for (const invalid of ["", "not-a-uuid", "00000000-0000-1000-8000-000000000000"]) {
			expect(() => session.distress.bindRestartIntent(invalid)).toThrow("UUID");
		}
		const first = randomUUID();
		session.distress.bindRestartIntent(first);
		session.distress.bindRestartIntent(first);
		expect(() => session.distress.bindRestartIntent(randomUUID())).toThrow("already bound");
		expect(process.env.OMP_NATIVE_RESTART_RECEIPT).toBe(initialEnvelope);
		session.completeRestartRecovery();
		expect(session.distress.getRestartRecovery()).toBeUndefined();
		// Inspect the real handoff boundary, not an internal intent flag: refusing
		// the second ID must leave the first ID bound to the process envelope.
		const rollback = session.prepareRestartHandoff();
		try {
			const envelope = JSON.parse(process.env.OMP_NATIVE_RESTART_RECEIPT ?? "null");
			expect(envelope.intentId).toBe(first);
			expect(envelope.sessionId).toBe(session.sessionId);
			session.completeRestartRecovery();
			expect(session.distress.getRestartRecovery()).toBeUndefined();
		} finally {
			rollback();
		}
		expect(process.env.OMP_NATIVE_RESTART_RECEIPT).toBe(initialEnvelope);
		expect(manager.getEntries()).toEqual(before);
		expect(session.isDisposed).toBe(false);
	});

	it("records a restart intent only after real acceptance closes admission, never as completed recovery", async () => {
		const intentId = randomUUID();
		const unrelated = randomUUID();
		session.distress.bindRestartIntent(intentId);
		expect(session.distress.isRestartIntentAccepted(intentId)).toBe(false);
		const entries = manager.getEntries();
		session.acceptRestart();
		expect(session.distress.isRestartIntentAccepted(intentId)).toBe(true);
		expect(session.distress.isRestartIntentAccepted(unrelated)).toBe(false);
		expect(session.distress.getRestartRecovery()).toBeUndefined();
		session.completeRestartRecovery();
		expect(session.distress.getRestartRecovery()).toBeUndefined();
		await expect(session.executeBash("printf should-not-run")).rejects.toThrow("Session is closing");
		expect(manager.getEntries()).toEqual(entries);
	});

	it.skipIf(process.platform !== "linux")(
		"prepared close rechecks idle admission and requires genuine native flush acceptance before exit",
		async () => {
			const childRoot = path.join(root, "close-host");
			fs.mkdirSync(childRoot);
			const cleanupMarker = path.join(childRoot, "exit-cleanup");
			const script = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, SessionBusyError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { preparedShutdown } from "@oh-my-pi/pi-coding-agent/session/prepared-shutdown";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
const root = process.argv[1];
const spoolRoot = process.argv[2];
assert.ok(preparedShutdown, "Linux native exit must be preloaded");
const auth = await AuthStorage.create(path.join(root, "auth.db"));
const registry = new ModelRegistry(auth);
const model = registry.find("anthropic", "claude-sonnet-4-5");
assert.ok(model, "Expected bundled model");
const manager = SessionManager.create(root, path.join(root, "sessions"));
manager.appendMessage({ role: "user", content: "Durable pre-close checkpoint", timestamp: Date.now() });
const agent = new Agent({ initialState: { model, systemPrompt: ["No provider calls"], tools: [] } });
const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry: registry,
  memoryEnabled: false, requestPreparedShutdown: preparedShutdown });
await manager.ensureOnDisk();
await manager.flush();
const sessionFile = manager.getSessionFile();
assert.ok(sessionFile);
const durable = fs.readFileSync(sessionFile, "utf8");
assert.throws(() => session.distress.prepareShutdown(), /requires buffered persistence/);
assert.equal(session.isDisposed, false);
assert.equal(session.distress.getRestartRecovery(), undefined);
session.completeRestartRecovery();
assert.equal(session.distress.getRestartRecovery(), undefined);
await session.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
manager.appendCustomEntry("buffered-close-tail", { text: "Do not publish this tail during native close" });
const revokedClose = await session.distress.prepareShutdown();
session.setPreparedShutdownHandler(undefined);
assert.throws(revokedClose, /host is unavailable/);
assert.equal(session.isDisposed, false);
session.setPreparedShutdownHandler(preparedShutdown);
const close = await session.distress.prepareShutdown();
const restartIntent = randomUUID();
session.distress.bindRestartIntent(restartIntent);
assert.equal(session.distress.isRestartIntentAccepted(restartIntent), false);
const fifo = path.join(root, "release-bash");
const made = Bun.spawnSync(["mkfifo", fifo]);
assert.equal(made.exitCode, 0, made.stderr.toString());
const ready = Promise.withResolvers();
let output = "";
const bash = session.executeBash('printf "BASH_READY\\n"; IFS= read -r release < ' + JSON.stringify(fifo) + '; printf "BASH_FINISHED\\n"', chunk => {
  output += chunk;
  if (output.includes("BASH_READY")) ready.resolve();
});
await Promise.race([ready.promise, bash.then(() => { throw new Error("Bash exited before the real work barrier"); })]);
assert.throws(close, SessionBusyError);
assert.throws(() => session.acceptRestart(), SessionBusyError);
assert.equal(session.distress.isRestartIntentAccepted(restartIntent), false);
assert.equal(session.distress.getRestartRecovery(), undefined);
assert.equal(session.isDisposed, false);
assert.equal(fs.readFileSync(sessionFile, "utf8"), durable);
await fs.promises.writeFile(fifo, "continue\\n");
const result = await bash;
assert.equal(result.exitCode, 0);
assert.match(result.output, /BASH_FINISHED/);
assert.equal(session.isBusyForSnapshot, false);
assert.equal(fs.readFileSync(sessionFile, "utf8"), durable);
assert.equal(manager.getPersistenceStatus().pending, true);
assert.throws(close, error => error.code === "pending-durability");
assert.equal(session.isDisposed, false, "a pending native tail must leave admission open");
assert.equal(fs.readFileSync(sessionFile, "utf8"), durable);
manager.appendCustomEntry("final-close-audit", { text: "This audit must be durable before native exit" });
session.distress.flushBufferedPersistence();
const flushDeadline = performance.now() + 20000;
while (manager.getPersistenceStatus().pending || manager.getPersistenceStatus().flushing || manager.getPersistenceStatus().error) {
  if (performance.now() >= flushDeadline) throw new Error("Actual native close flush did not acknowledge its tail");
  await Bun.sleep(10);
}
const durableAfterFlush = fs.readFileSync(sessionFile, "utf8");
assert(durableAfterFlush.includes('"customType":"final-close-audit"'));
assert(durableAfterFlush.includes('"customType":"buffered-close-tail"'));
process.on("exit", () => fs.writeFileSync(${JSON.stringify(cleanupMarker)}, "ordinary cleanup ran"));
// Keep a real live handle: native exit, not event-loop exhaustion, must end this host.
setInterval(() => {}, 1000);
await close();
assert.equal(session.isDisposed, true);
await assert.rejects(session.executeBash("printf should-not-run"), /Session is closing/);
console.log(JSON.stringify({ sessionFile, durable: durableAfterFlush, refusedBusyWork: true, refusedNonDurableTail: true, admittedIdleClose: true }));
`;
			const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: path.join(childRoot, "agent") };
			delete env.OMP_NATIVE_RESTART_RECEIPT;
			const child = Bun.spawn([process.execPath, "--eval", script, childRoot, spoolRoot], {
				cwd: path.resolve(import.meta.dir, ".."),
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			// Watchdog only: the FIFO and child exit are the completion signals. Fake
			// timers cannot drive a separate process's native _exit or live bash child.
			const watchdog = setTimeout(() => child.kill("SIGKILL"), 30_000);
			try {
				const [code, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(code, stderr).toBe(0);
				const report = JSON.parse(stdout.trim().split("\n").at(-1)!);
				expect(report.refusedBusyWork).toBe(true);
				expect(report.refusedNonDurableTail).toBe(true);
				expect(report.admittedIdleClose).toBe(true);
				expect(fs.readFileSync(report.sessionFile, "utf8")).toBe(report.durable);
				expect(fs.existsSync(cleanupMarker)).toBe(false);
			} finally {
				clearTimeout(watchdog);
				if (child.exitCode === null) {
					child.kill("SIGKILL");
					await child.exited;
				}
			}
		},
		40_000,
	);
});

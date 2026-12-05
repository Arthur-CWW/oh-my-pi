import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	createAgentSession,
	type CreateAgentSessionOptions,
	createTaskWorkspaceLifetimeGetter,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { closeSessionIndex, recordSessionRecap } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	authorizeCliTaskWorkspace,
	bindTaskFactoryAuthority,
	createTaskFactoryAuthority,
	getTaskSourceAuthority,
	publishTaskSourceBinding,
} from "@oh-my-pi/pi-coding-agent/task/source-authority";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, getHistoryDbPath, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();
const pythonInterpreter = Bun.which("python3") ?? Bun.which("python");

const lockProgram = `
import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
db.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
console.log("locked");
try { await Bun.stdin.text(); }
finally { db.exec("ROLLBACK"); db.close(); }
`;

async function within<T>(promise: Promise<T>, description: string): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	// Watchdog only: native workers, real SQLite locks, and FIFO I/O own completion.
	const timer = setTimeout(() => timeout.reject(new Error(`Timed out: ${description}`)), 20_000);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

// Invariants: preflight failure never stops the child; no failed attempt loses
// it. Only a current operation may stop it; an ACK makes its final tail disk-forkable.
// Every scenario uses the native runner/context, actual flush workers and files,
// and cancellable Bash/Python work. No provider is invoked and no backend is replaced.
describe.skipIf(!hasTmpfs || process.platform !== "linux")(
	"native task detach (requires Linux /dev/shm tmpfs and mkfifo)",
	() => {
		let root: string;
		let spoolRoot: string;
		let previousAgentDir: string;
		let previousAgentDirEnv: string | undefined;
		let auth: AuthStorage;
		let manager: SessionManager;
		let session: AgentSession;
		let parentManager: SessionManager;
		let parentSession: AgentSession;
		let childRef: AgentRef;
		let context: ExtensionContext;
		let sessionFile: string;
		let restoreSessions: (() => void) | undefined;
		const forks: SessionManager[] = [];
		const locks: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];
		const bashTasks: Promise<unknown>[] = [];
		const registered: AgentRef[] = [];
		const pythonTasks: Promise<unknown>[] = [];
		const pythonReleases: (() => Promise<void>)[] = [];

		beforeEach(async () => {
			root = fs.mkdtempSync("/dev/shm/omp-task-detach-root-");
			spoolRoot = fs.mkdtempSync("/dev/shm/omp-task-detach-");
			previousAgentDir = getAgentDir();
			previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
			setAgentDir(path.join(root, "agent"));
			auth = await AuthStorage.create(path.join(root, "auth.db"));
			const registry = new ModelRegistry(auth);
			const model = registry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model");
			// This fixture owns both real nonisolated journals until cleanup; only the
			// internal host/factory handoff may confer that controlled lifetime.
			parentManager = SessionManager.create(root, path.join(root, "parent-sessions"));
			parentManager.appendMessage({
				role: "user",
				content: "Retain the native child workspace until fixture cleanup",
				timestamp: Date.now(),
			});
			await parentManager.ensureOnDisk();
			await parentManager.flush();
			const parentModel = registry
				.getAvailable("all")
				.find(candidate => candidate.provider === "local" && candidate.id === "falcon-h1-90m");
			if (!parentModel) throw new Error("Expected bundled keyless local tiny model");
			const parentConfig: CreateAgentSessionOptions = {
				cwd: root,
				agentDir: getAgentDir(),
				authStorage: auth,
				modelRegistry: registry,
				sessionManager: parentManager,
				settings: Settings.isolated({
					"memory.backend": "off",
					"autolearn.enabled": false,
					"compaction.enabled": false,
					includeWorkspaceTree: false,
				}),
				model: parentModel,
				cacheWarming: "off",
				bindProcessState: false,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				systemPrompt: "No provider calls",
				contextFiles: [],
				rules: [],
				skills: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: [],
				restrictToolNames: true,
			};
			await authorizeCliTaskWorkspace(parentConfig, parentManager);
			({ session: parentSession } = await createAgentSession(parentConfig));
			const parentLifetime = createTaskWorkspaceLifetimeGetter(parentManager, () => parentSession, parentConfig);
			const parentFile = parentManager.getSessionFile();
			if (!parentFile) throw new Error("Expected real retained parent session file");
			manager = await SessionManager.open(path.join(parentFile.slice(0, -6), "child.jsonl"), undefined, undefined, {
				initialCwd: root,
				parentSession: parentFile,
				suppressBreadcrumb: true,
			});
			const agentId = manager.getSessionId();
			const message = { role: "user" as const, content: "Child checkpoint before detach", timestamp: Date.now() };
			manager.appendMessage(message);
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected real child session file");
			sessionFile = file;
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				root,
				manager,
				registry,
				undefined,
				undefined,
				undefined,
				undefined,
				{ kind: "sub", id: agentId, name: "task", depth: 1, parentId: "Main" },
			);
			const childConfig: ConstructorParameters<typeof AgentSession>[0] = {
				agent: new Agent({
					initialState: { model, systemPrompt: ["No provider calls"], tools: [], messages: [message] },
				}),
				sessionManager: manager,
				settings: Settings.isolated(
					pythonInterpreter
						? {
								"python.interpreter": pythonInterpreter,
								"python.kernelMode": "session",
							}
						: {},
				),
				modelRegistry: registry,
				extensionRunner: runner,
				memoryEnabled: false,
				agentId,
				agentKind: "sub",
			};
			const taskAgent = getBundledAgent("task");
			if (!taskAgent) throw new Error("Expected bundled task agent");
			const authority = createTaskFactoryAuthority(
				{
					cwd: root,
					agent: taskAgent,
					task: "Retain the native child journal",
					index: 0,
					id: agentId,
					sessionFile: parentFile,
					persistArtifacts: true,
					keepAlive: true,
					getParentTaskDetachSource: () => parentSession.getTaskDetachSource(),
					getParentTaskWorkspaceLifetime: parentLifetime,
				},
				sessionFile,
			);
			await bindTaskFactoryAuthority(childConfig, authority, manager);
			session = new AgentSession({
				...childConfig,
				taskSourceAuthority: getTaskSourceAuthority(childConfig, manager),
			});
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			context = runner.createContext();
			// Keep this core runner fixture bare: its disposal scenarios exercise the
			// native drainTimeoutMs option, rather than the SDK's disposal wrapper.
			// Authenticate the same post-register attachment used by createAgentSession.
			const agentRegistry = AgentRegistry.global();
			childRef = agentRegistry.register({
				id: agentId,
				displayName: "Native detach child",
				kind: "sub",
				parentId: "Main",
				session: null,
				sessionFile,
			});
			registered.push(childRef);
			if (
				!agentRegistry.attachSession(agentId, session, sessionFile, childRef) ||
				!agentRegistry.setStatus(agentId, "running", childRef)
			) {
				throw new Error("Native detach child was replaced during fixture attachment");
			}
			const sourceOwner = childRef;
			const sourceSession = session;
			const sourceManager = manager;
			publishTaskSourceBinding(
				childConfig,
				sourceManager,
				sourceSession.getTaskDetachSource(),
				sourceOwner,
				() =>
					!sourceSession.isDisposed &&
					agentRegistry.get(agentId) === sourceOwner &&
					sourceOwner.session === sourceSession &&
					sourceOwner.sessionFile === sourceManager.getSessionFile(),
			);
			expect(session.getTaskDetachSource().kind).toBe("stable-persisted");
		});

		afterEach(async () => {
			restoreSessions?.();
			restoreSessions = undefined;
			for (const lock of locks.splice(0)) {
				lock.kill();
				await lock.exited;
			}
			session.abortBash();
			session.abortEval();
			await within(Promise.all(pythonReleases.splice(0).map(release => release())), "Python FIFO release");
			await within(Promise.allSettled(pythonTasks.splice(0)), "Python execution cleanup");
			await within(Promise.allSettled(bashTasks.splice(0)), "bash cleanup");
			await within(
				(async () => {
					while (manager.getPersistenceStatus().flushing) await nextTurn();
				})(),
				"native flush worker cleanup",
			);
			if (session.hasPendingTaskDetach) {
				if (!manager.getPersistenceStatus().spoolRoot) await manager.recoverPersistenceFromCurrentState();
				await within(
					detach(() => {}),
					"retained detach cleanup retry",
				);
			}
			await session.dispose();
			await parentSession.dispose();
			await parentManager.close();
			for (const ref of registered.splice(0)) AgentRegistry.global().unregister(ref.id, ref);
			for (const fork of forks.splice(0)) await fork.close();
			auth.close();
			closeSessionIndex();
			setAgentDir(previousAgentDir);
			if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
			fs.rmSync(spoolRoot, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		});

		function detach(assertCurrent: () => void): Promise<void> {
			const prepare = context.prepareTaskDetach;
			if (!prepare) throw new Error("Native runtime must expose prepareTaskDetach");
			return prepare(assertCurrent);
		}

		async function blockedBash() {
			const fifo = path.join(root, "release-bash");
			const made = Bun.spawnSync(["mkfifo", fifo]);
			expect(made.exitCode, made.stderr.toString()).toBe(0);
			const ready = Promise.withResolvers<void>();
			let output = "";
			const command =
				'printf "DETACH_BASH_READY\\n"; IFS= read -r release < ' +
				JSON.stringify(fifo) +
				'; printf "DETACH_BASH_FINISHED\\n"';
			const result = session.executeBash(command, chunk => {
				output += chunk;
				if (output.includes("DETACH_BASH_READY")) ready.resolve();
			});
			bashTasks.push(result);
			await within(
				Promise.race([
					ready.promise,
					result.then(() => {
						throw new Error("Bash exited before the FIFO barrier");
					}),
				]),
				"real bash FIFO readiness",
			);
			return { command, result, release: () => fs.promises.writeFile(fifo, "continue\n") };
		}

		async function blockedPython() {
			const fifo = path.join(root, `release-python-${crypto.randomUUID()}`);
			const made = Bun.spawnSync(["mkfifo", fifo]);
			expect(made.exitCode, made.stderr.toString()).toBe(0);
			const ready = Promise.withResolvers<void>();
			let output = "";
			const code = [
				"import signal",
				"_previous = signal.signal(signal.SIGINT, signal.SIG_IGN)",
				"try:",
				"    print('DETACH_PYTHON_READY', flush=True)",
				`    with open(${JSON.stringify(fifo)}, 'r') as gate:`,
				"        gate.read(1)",
				"    print('DETACH_PYTHON_FINISHED', flush=True)",
				"finally:",
				"    signal.signal(signal.SIGINT, _previous)",
			].join("\n");
			const result = session.executePython(code, chunk => {
				output += chunk;
				if (output.includes("DETACH_PYTHON_READY")) ready.resolve();
			});
			pythonTasks.push(result);
			let released: Promise<void> | undefined;
			const release = () => (released ??= fs.promises.writeFile(fifo, "x"));
			pythonReleases.push(release);
			await within(
				Promise.race([
					ready.promise,
					result.then(() => {
						throw new Error("Python exited before the FIFO barrier");
					}),
				]),
				"real Python FIFO readiness",
			);
			return { code, result, release };
		}

		async function forkActualSource() {
			// This is the --fork source path, not the manager's RAM entries or tmpfs spool.
			const fork = await SessionManager.forkFrom(sessionFile, root, path.join(root, "forks"));
			forks.push(fork);
			const file = fork.getSessionFile();
			if (!file) throw new Error("Expected a real fork file");
			return (await loadSessionFile(file)).entries;
		}

		async function expectRefusedQuickly(operation: Promise<void>, started: number) {
			const error = await within(
				operation.then(
					() => {
						throw new Error("Detach incorrectly acknowledged a refused operation");
					},
					error => error,
				),
				"bounded detach refusal",
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ code: "pending-durability" });
			expect(performance.now() - started).toBeLessThanOrEqual(1500);
		}

		it("refuses obstructed disk before abort, retains the child, and retries its latest tail into the actual fork source", async () => {
			const id = session.sessionId;
			const checkpoint = fs.readFileSync(sessionFile, "utf8");
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.appendCustomEntry("detach-tail", { text: "RAM tail before refused detach" });
			const bash = await blockedBash();
			const entries = manager.getEntries();
			const messages = [...session.agent.state.messages];
			const sessionsDir = path.dirname(sessionFile);
			const held = `${sessionsDir}.held`;
			fs.renameSync(sessionsDir, held);
			fs.writeFileSync(sessionsDir, "real ENOTDIR obstruction");
			restoreSessions = () => {
				fs.unlinkSync(sessionsDir);
				fs.renameSync(held, sessionsDir);
			};
			const started = performance.now();
			await expectRefusedQuickly(
				detach(() => {}),
				started,
			);
			expect(AgentRegistry.global().get(childRef.id)).toBe(childRef);
			expect(childRef.session).toBe(session);
			expect(childRef.parentId).toBe("Main");
			expect(session.sessionManager).toBe(manager);
			expect(session.sessionId).toBe(id);
			expect(session.sessionFile).toBe(sessionFile);
			expect(session.isDisposed).toBe(false);
			expect(session.isBashRunning).toBe(true);
			expect(manager.getEntries()).toEqual(entries);
			expect(session.agent.state.messages).toEqual(messages);
			expect(manager.getPersistenceStatus().pending).toBe(true);
			expect(manager.getPersistenceStatus().spoolRoot).toBeTruthy();
			expect(fs.readFileSync(path.join(held, path.basename(sessionFile)), "utf8")).toBe(checkpoint);
			restoreSessions();
			restoreSessions = undefined;
			manager.appendCustomEntry("detach-tail", { text: "Latest tail written after refused detach — 多语言" });
			await within(
				detach(() => {}),
				"explicit recovered detach retry",
			);
			// Fork before awaiting executeBash: an ACK must already include its abort tail.
			const forked = await forkActualSource();
			expect(
				forked.flatMap(entry =>
					entry.type === "custom" && entry.customType === "detach-tail" ? [entry.data] : [],
				),
			).toEqual([
				{ text: "RAM tail before refused detach" },
				{ text: "Latest tail written after refused detach — 多语言" },
			]);
			expect(
				forked.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "bashExecution" &&
						entry.message.command === bash.command &&
						entry.message.cancelled &&
						entry.message.output.includes("DETACH_BASH_READY"),
				),
			).toBe(true);
			expect((await within(bash.result, "cancelled bash result")).cancelled).toBe(true);
			expect(session.isBashRunning).toBe(false);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
		}, 30_000);

		it("rechecks revoked operation authority after native preparation so a stale detach never aborts live work", async () => {
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.appendCustomEntry("revoked-detach-tail", {
				text: "Real worker must finish without authorizing a stop",
			});
			const bash = await blockedBash();
			const id = session.sessionId;
			let current = true;
			const operation = detach(() => {
				if (!current) throw new Error("Detach operation was revoked");
			});
			// The real preparation schedules its native worker asynchronously. Revoke
			// this operation, not the session, while that actual acknowledgement is pending.
			current = false;
			const error = await within(
				operation.catch(error => error),
				"revoked detach rejection",
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ code: "pending-durability" });
			expect(manager.getPersistenceStatus().spoolRoot).toBeTruthy();
			expect(session.hasPendingTaskDetach).toBe(true);
			expect(session.sessionId).toBe(id);
			expect(session.isBashRunning).toBe(true);
			expect(session.isDisposed).toBe(false);
			await bash.release();
			const result = await within(bash.result, "uninterrupted child command");
			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("DETACH_BASH_FINISHED");
			await within(
				detach(() => {}),
				"explicit current retry clears revoked detach retention",
			);
		}, 30_000);

		it("does not let a late native worker acknowledgement stop the child after the detach deadline expires", async () => {
			recordSessionRecap(manager.getSessionId(), root, "Initialize real recap journal");
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.recordRecap("Recap held by another process's real SQLite write transaction");
			manager.appendCustomEntry("late-detach-tail", { text: "Worker snapshot before timeout" });
			const bash = await blockedBash();
			const lock = Bun.spawn([process.execPath, "-e", lockProgram, getHistoryDbPath()], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			locks.push(lock);
			const reader = lock.stdout.getReader();
			const ready = await within(reader.read(), "real recap lock acquisition");
			expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
			reader.releaseLock();
			const started = performance.now();
			await expectRefusedQuickly(
				detach(() => {}),
				started,
			);
			expect(fs.readFileSync(sessionFile, "utf8")).toContain("Worker snapshot before timeout");
			expect(session.isBashRunning).toBe(true);
			expect(manager.getPersistenceStatus().pending).toBe(true);
			manager.appendCustomEntry("late-detach-tail", { text: "Latest RAM tail after expired operation" });
			lock.stdin.end();
			expect(await within(lock.exited, "recap lock release")).toBe(0);
			expect(await new Response(lock.stderr).text()).toBe("");
			locks.splice(locks.indexOf(lock), 1);
			await within(
				(async () => {
					while (manager.getPersistenceStatus().flushing) await nextTurn();
				})(),
				"late native worker settlement",
			);
			// Its successful disk write may finish now, but cannot revive the expired
			// operation, clear the newer tail, or stop work. Only an explicit retry can.
			expect(session.isBashRunning).toBe(true);
			expect(session.isDisposed).toBe(false);
			expect(manager.getPersistenceStatus().pending).toBe(true);
			await within(
				detach(() => {}),
				"fresh detach after late worker settlement",
			);
			const forked = await forkActualSource();
			expect(
				forked.flatMap(entry =>
					entry.type === "custom" && entry.customType === "late-detach-tail" ? [entry.data] : [],
				),
			).toEqual([{ text: "Worker snapshot before timeout" }, { text: "Latest RAM tail after expired operation" }]);
			expect(
				forked.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "bashExecution" &&
						entry.message.command === bash.command &&
						entry.message.cancelled,
				),
			).toBe(true);
			expect((await within(bash.result, "retried detach bash cancellation")).cancelled).toBe(true);
		}, 30_000);

		it.skipIf(!pythonInterpreter)(
			"waits for actual Python cancellation output before ACK so the immediate disk fork includes its tail (requires Python)",
			async () => {
				await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
				const python = await blockedPython();
				let acknowledged = false;
				const operation = detach(() => {}).then(() => {
					acknowledged = true;
				});
				await within(
					(async () => {
						while (!session.isTaskDetachStopped) await nextTurn();
					})(),
					"authorized native Python stop",
				);
				expect(session.isEvalRunning).toBe(true);
				expect(acknowledged).toBe(false);
				await python.release();
				await within(operation, "Python quiescence and final journal receipt");
				const forked = await forkActualSource();
				expect(
					forked.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "pythonExecution" &&
							entry.message.code === python.code &&
							entry.message.cancelled &&
							entry.message.output.includes("DETACH_PYTHON_READY") &&
							entry.message.output.includes("DETACH_PYTHON_FINISHED"),
					),
				).toBe(true);
				expect((await python.result).cancelled).toBe(true);
				expect(session.isEvalRunning).toBe(false);
				expect(session.hasPendingPythonMessages).toBe(false);
			},
			30_000,
		);

		it.skipIf(!pythonInterpreter)(
			"refuses a genuinely stalled Python execution within the detach deadline and retains its late tail for explicit retry (requires Python)",
			async () => {
				await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
				manager.appendCustomEntry("stalled-python-tail", { text: "Retained before cancellation" });
				const python = await blockedPython();
				const started = performance.now();
				const error = await within(
					detach(() => {}).catch(error => error),
					"bounded actual Python refusal",
				);
				expect(error).toMatchObject({ code: "pending-durability" });
				expect(performance.now() - started).toBeLessThanOrEqual(3500);
				expect(session.isEvalRunning).toBe(true);
				expect(session.hasPendingTaskDetach).toBe(true);
				expect(session.isTaskDetachStopped).toBe(true);
				expect(AgentRegistry.global().get(childRef.id)).toBe(childRef);
				expect(childRef.session).toBe(session);
				expect(session.isDisposed).toBe(false);
				expect(manager.getPersistenceStatus().mode).toBe("buffered");
				expect(manager.getPersistenceStatus().spoolRoot).toBeTruthy();
				await python.release();
				expect((await within(python.result, "late actual Python completion")).cancelled).toBe(true);
				expect(session.hasPendingTaskDetach).toBe(true);
				expect(manager.getPersistenceStatus().pending).toBe(true);
				await within(
					detach(() => {}),
					"explicit retry publishes late Python output",
				);
				const forked = await forkActualSource();
				expect(
					forked.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "pythonExecution" &&
							entry.message.code === python.code &&
							entry.message.output.includes("DETACH_PYTHON_FINISHED"),
					),
				).toBe(true);
				expect(
					forked.flatMap(entry =>
						entry.type === "custom" && entry.customType === "stalled-python-tail" ? [entry.data] : [],
					),
				).toEqual([{ text: "Retained before cancellation" }]);
			},
			30_000,
		);

		it("defers keep-alive adoption and idle-TTL retirement until retry, then releases actual owned resources once", async () => {
			const lifecycle = AgentLifecycleManager.global();
			const isolationRoot = path.join(root, "keepalive-isolation");
			fs.mkdirSync(isolationRoot);
			fs.writeFileSync(path.join(isolationRoot, "owned-resource"), "retained across park");
			let releases = 0;
			const onRelease = async () => {
				await fs.promises.rm(isolationRoot, { recursive: true });
				releases++;
			};
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.appendCustomEntry("keepalive-detach-tail", { text: "Revoked native preparation" });
			let current = true;
			const failed = detach(() => {
				if (!current) throw new Error("Operation authority revoked");
			}).catch(error => error);
			current = false;
			expect(await within(failed, "revoked keep-alive detach")).toMatchObject({ code: "pending-durability" });
			const deferred: Promise<void>[] = [];
			await finalizeSubagentLifecycle({
				id: childRef.id,
				session,
				aborted: false,
				keepAlive: true,
				isolated: true,
				agentIdleTtlMs: 25,
				reviveSession: null,
				onRelease,
				onCleanupDeferred: completion => {
					deferred.push(completion);
				},
			});
			expect(deferred).toHaveLength(1);
			expect(lifecycle.has(childRef.id, childRef)).toBe(false);
			// An existing owner may also try to park while the hold is pending.
			// It must preserve its callback, wait for retry, and never retire early.
			lifecycle.adopt(childRef.id, { idleTtlMs: 25, onRelease }, childRef);
			await lifecycle.park(childRef.id);
			expect(childRef.session).toBe(session);
			expect(session.isDisposed).toBe(false);
			expect(fs.existsSync(isolationRoot)).toBe(true);
			expect(releases).toBe(0);
			const parked = Promise.withResolvers<void>();
			const unsubscribe = AgentRegistry.global().onChange(event => {
				if (event.ref === childRef && event.type === "status_changed" && childRef.status === "parked") {
					parked.resolve();
				}
			});
			try {
				await within(
					detach(() => {}),
					"keep-alive detach retry",
				);
				await within(Promise.all(deferred), "deferred keep-alive adoption");
				expect(lifecycle.has(childRef.id, childRef)).toBe(true);
				await within(parked.promise, "real idle TTL after safe adoption");
				// Wait for actual park disposal, not just its synchronous status event.
				await lifecycle.park(childRef.id);
				expect(childRef.session).toBeNull();
				expect(childRef.status).toBe("parked");
				expect(session.isDisposed).toBe(true);
				expect(fs.existsSync(isolationRoot)).toBe(true);
				expect(releases).toBe(0);
				await lifecycle.release(childRef.id, childRef);
				expect(fs.existsSync(isolationRoot)).toBe(false);
				expect(releases).toBe(1);
				expect(lifecycle.has(childRef.id, childRef)).toBe(false);
			} finally {
				unsubscribe();
				if (!session.hasPendingTaskDetach) await lifecycle.release(childRef.id, childRef);
			}
		}, 30_000);

		it("does not dispose native resources until every admitted response hold is released, and duplicate release cannot retire another reply", async () => {
			if (!context.acquireControlResponseHold)
				throw new Error("Expected native control response lifetime capability");
			const releaseFirst = context.acquireControlResponseHold();
			const releaseSecond = context.acquireControlResponseHold();
			const messages = [...session.agent.state.messages];
			let disposed = false;
			const disposal = session.dispose().then(() => {
				disposed = true;
			});
			try {
				await nextTurn();
				expect(disposed).toBe(false);
				expect(session.agent.state.messages).toEqual(messages);
				releaseFirst();
				releaseFirst();
				await nextTurn();
				expect(disposed).toBe(false);
				expect(session.agent.state.messages).toEqual(messages);
				releaseSecond();
				await within(disposal, "native resource disposal after final admitted response");
				expect(session.isDisposed).toBe(true);
				expect(session.agent.state.messages).toEqual([]);
			} finally {
				releaseFirst();
				releaseSecond();
				await within(disposal, "response hold disposal cleanup");
			}
		}, 30_000);

		it("refuses disposal at its existing drain deadline without discarding a stalled admitted response or its session resources", async () => {
			if (!context.acquireControlResponseHold)
				throw new Error("Expected native control response lifetime capability");
			const releaseResponse = context.acquireControlResponseHold();
			const messages = [...session.agent.state.messages];
			try {
				const started = performance.now();
				const outcome = session.dispose({ drainTimeoutMs: 25 }).then(
					() => ({ completed: true as const }),
					error => ({ completed: false as const, error }),
				);
				const result = await within(outcome, "bounded refusal for stalled admitted control response");
				expect(result.completed).toBe(false);
				if (result.completed) throw new Error("Disposal incorrectly completed before the admitted reply");
				expect(result.error).toMatchObject({ code: "pending-response" });
				expect(performance.now() - started).toBeLessThanOrEqual(1000);
				expect(session.isDisposed).toBe(false);
				expect(session.agent.state.messages).toEqual(messages);
			} finally {
				releaseResponse();
			}
			await within(session.dispose(), "explicit disposal retry after real response lifetime release");
			expect(session.isDisposed).toBe(true);
		}, 30_000);

		it("keeps the exact registered child and RAM when executor cleanup races a failed final native journal drain", async () => {
			const registry = AgentRegistry.global();
			const ref = childRef;
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.appendCustomEntry("retained-detach-tail", { text: "Buffered tail before native preparation" });
			const bash = await blockedBash();
			const finalized = Promise.withResolvers<void>();
			const isolationRoot = path.join(root, "retained-isolation");
			fs.mkdirSync(isolationRoot);
			fs.writeFileSync(path.join(isolationRoot, "owned-resource"), "isolation survives the hold");
			let releases = 0;
			const deferred: Promise<void>[] = [];
			const finalizeOptions = {
				id: ref.id,
				session,
				aborted: true,
				keepAlive: false,
				isolated: true,
				agentIdleTtlMs: 0,
				reviveSession: null,
				onRelease: async () => {
					await fs.promises.rm(isolationRoot, { recursive: true });
					releases++;
				},
				onCleanupDeferred: (completion: Promise<void>) => {
					deferred.push(completion);
				},
			};
			let restartController: AgentSession | undefined;
			let releaseResponse: (() => void) | undefined;
			const unsubscribe = manager.onJournalCommitted(() => {
				unsubscribe();
				try {
					// A genuine preflight commit triggers real executor finalization.
					// Obstruct the next actual native write, not the preparation API.
					const sessionsDir = path.dirname(sessionFile);
					const held = `${sessionsDir}.held`;
					fs.renameSync(sessionsDir, held);
					fs.writeFileSync(sessionsDir, "real post-preparation ENOTDIR obstruction");
					restoreSessions = () => {
						fs.unlinkSync(sessionsDir);
						fs.renameSync(held, sessionsDir);
					};
					manager.appendCustomEntry("retained-detach-tail", { text: "Native tail appended after preparation" });
					expect(session.hasPendingTaskDetach).toBe(true);
					void finalizeSubagentLifecycle(finalizeOptions).then(finalized.resolve, finalized.reject);
				} catch (error) {
					finalized.reject(error);
				}
			});
			try {
				const operation = detach(() => {}).catch(error => error);
				await within(finalized.promise, "real finalizer during pending detach");
				expect(registry.get(ref.id)).toBe(ref);
				expect(ref.session).toBe(session);
				expect(ref.parentId).toBe("Main");
				expect(ref.sessionFile).toBe(sessionFile);
				expect(session.isDisposed).toBe(false);
				const error = await within(operation, "failed final native journal drain");
				expect(error).toBeInstanceOf(Error);
				expect(error).toMatchObject({ code: "pending-durability" });
				expect(session.hasPendingTaskDetach).toBe(true);
				expect(session.isTaskDetachStopped).toBe(true);
				expect((await within(bash.result, "authorized stop before failed final drain")).cancelled).toBe(true);
				const restartManager = SessionManager.create(root, path.join(root, "restart-main"));
				const restartRegistry = new ModelRegistry(auth);
				const restartModel = restartRegistry.find("anthropic", "claude-sonnet-4-5");
				if (!restartModel) throw new Error("Expected bundled model");
				restartController = new AgentSession({
					agent: new Agent({
						initialState: { model: restartModel, systemPrompt: ["No provider calls"], tools: [] },
					}),
					sessionManager: restartManager,
					settings: Settings.isolated(),
					modelRegistry: restartRegistry,
					memoryEnabled: false,
				});
				const restartIntent = crypto.randomUUID();
				restartController.distress.bindRestartIntent(restartIntent);
				let restartError: unknown;
				try {
					await restartController.acceptRestart({ force: true });
				} catch (error) {
					restartError = error;
				}
				expect(restartError).toMatchObject({ code: "pending-durability" });
				expect(restartController.distress.isRestartIntentAccepted(restartIntent)).toBe(false);
				expect(restartController.isDisposed).toBe(false);
				expect(session.isDisposed).toBe(false);
				expect(registry.get(ref.id)).toBe(ref);
				expect((await restartController.executeBash("printf restart-admission-open")).output).toBe(
					"restart-admission-open",
				);
				const queuedMail = {
					role: "user" as const,
					content: "Queued mail must remain unconsumed — 保留",
					timestamp: Date.now(),
				};
				// The native Agent queue is passive: enqueueing does not start a
				// provider turn. Inspect that same queue after real admission attempts.
				session.agent.followUp(queuedMail);
				const contextBefore = [...session.agent.state.messages];
				const entriesBefore = [...manager.getEntries()];
				await expect(
					session.sendCustomMessage({
						customType: "stopped-detach-message",
						content: "Must not enter stopped context",
						display: false,
					}),
				).rejects.toMatchObject({ code: "pending-durability" });
				const commandMarker = path.join(root, "forbidden-post-stop-command");
				await expect(
					session.executeBash(`printf forbidden > ${JSON.stringify(commandMarker)}`),
				).rejects.toMatchObject({ code: "pending-durability" });
				expect(fs.existsSync(commandMarker)).toBe(false);
				expect(session.agent.peekFollowUpQueue()).toEqual([queuedMail]);
				expect(session.agent.state.messages).toEqual(contextBefore);
				expect(manager.getEntries()).toEqual(entriesBefore);
				await expect(session.dispose()).rejects.toMatchObject({ code: "pending-durability" });
				await finalizeSubagentLifecycle(finalizeOptions);
				expect(registry.get(ref.id)).toBe(ref);
				expect(ref.session).toBe(session);
				expect(ref.parentId).toBe("Main");
				expect(ref.sessionFile).toBe(sessionFile);
				expect(session.isDisposed).toBe(false);
				expect(fs.readFileSync(path.join(isolationRoot, "owned-resource"), "utf8")).toBe(
					"isolation survives the hold",
				);
				expect(releases).toBe(0);
				expect(deferred).toHaveLength(1);
				expect(
					manager
						.getEntries()
						.flatMap(entry =>
							entry.type === "custom" && entry.customType === "retained-detach-tail" ? [entry.data] : [],
						),
				).toEqual([
					{ text: "Buffered tail before native preparation" },
					{ text: "Native tail appended after preparation" },
				]);
				restoreSessions!();
				restoreSessions = undefined;
				if (!manager.getPersistenceStatus().spoolRoot) await manager.recoverPersistenceFromCurrentState();
				if (!context.acquireControlResponseHold)
					throw new Error("Expected native control response lifetime capability");
				releaseResponse = context.acquireControlResponseHold();
				await within(
					detach(() => {}),
					"explicit retry after final-drain recovery",
				);
				expect(session.hasPendingTaskDetach).toBe(true);
				expect(session.isTaskDetachStopped).toBe(true);
				expect(session.isDisposed).toBe(false);
				expect(session.agent.peekFollowUpQueue()).toEqual([queuedMail]);
				expect(fs.existsSync(isolationRoot)).toBe(true);
				expect(releases).toBe(0);
				const forked = await forkActualSource();
				expect(
					forked.flatMap(entry =>
						entry.type === "custom" && entry.customType === "retained-detach-tail" ? [entry.data] : [],
					),
				).toEqual([
					{ text: "Buffered tail before native preparation" },
					{ text: "Native tail appended after preparation" },
				]);
				releaseResponse();
				releaseResponse();
				releaseResponse = undefined;
				await within(Promise.all(deferred), "automatically resumed lifecycle cleanup after successful retry");
				// Explicit aborted teardown deliberately retains a historical tombstone;
				// its live session, isolation ownership and lifecycle timers must not survive.
				expect(registry.get(ref.id)).toBe(ref);
				expect(ref.status).toBe("aborted");
				expect(ref.session).toBeNull();
				expect(ref.sessionFile).toBe(sessionFile);
				expect(AgentLifecycleManager.global().has(ref.id, ref)).toBe(false);
				expect(fs.existsSync(isolationRoot)).toBe(false);
				expect(releases).toBe(1);
				expect(session.isDisposed).toBe(true);
				await restartController.acceptRestart({ force: true });
				expect(restartController.distress.isRestartIntentAccepted(restartIntent)).toBe(true);
			} finally {
				unsubscribe();
				releaseResponse?.();
				await restartController?.dispose();
			}
		}, 30_000);
		it.skipIf(!pythonInterpreter)(
			"keeps the first held cleanup pending when resumed disposal outlives its deadline, until the real owned process stops",
			async () => {
				if (!context.acquireControlResponseHold)
					throw new Error("Expected native control response lifetime capability");
				const runner = session.extensionRunner;
				if (!runner) throw new Error("Expected actual extension runner");
				const fifo = path.join(root, "release-disposal-resource");
				const made = Bun.spawnSync(["mkfifo", fifo]);
				expect(made.exitCode, made.stderr.toString()).toBe(0);
				const controller = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
				const completed = path.join(root, "disposal-python-released");
				const ready = Promise.withResolvers<number>();
				let output = "";
				let python: Promise<unknown> | undefined;
				const shutdownStarted = Promise.withResolvers<void>();
				const deadlineReleased = Promise.withResolvers<void>();
				const deferred: Promise<void>[] = [];
				const isolationRoot = path.join(root, "slow-disposal-isolation");
				fs.mkdirSync(isolationRoot);
				fs.writeFileSync(path.join(isolationRoot, "owned-resource"), "cleanup belongs to the original hold");
				let shutdowns = 0;
				let releases = 0;
				let releaseResponse: (() => void) | undefined;
				try {
					python = session.executePython(
						[
							"import os, signal",
							"signal.signal(signal.SIGINT, signal.SIG_IGN)",
							"signal.signal(signal.SIGTERM, signal.SIG_IGN)",
							`with open(${JSON.stringify(fifo)}, 'rb', buffering=0) as gate:`,
							"    print('DISPOSAL_PYTHON_READY:' + str(os.getpid()), flush=True)",
							"    gate.read(1)",
							`with open(${JSON.stringify(completed)}, 'w') as marker:`,
							"    marker.write('released')",
						].join("\n"),
						chunk => {
							output += chunk;
							const match = /DISPOSAL_PYTHON_READY:(\d+)\r?\n/.exec(output);
							if (match) ready.resolve(Number(match[1]));
						},
					);
					pythonTasks.push(python);
					const pid = await within(
						Promise.race([
							ready.promise,
							python.then(() => {
								throw new Error("Python exited before the FIFO barrier");
							}),
						]),
						"actual session-owned Python readiness",
					);
					// Observe shutdown without holding the capped extension hook. The
					// native kernel's real process exit owns the pending disposal.
					const extension = await loadExtensionFromFactory(
						api => {
							api.on("session_shutdown", () => {
								shutdowns++;
								shutdownStarted.resolve();
							});
						},
						root,
						new EventBus(),
						new ExtensionRuntime(),
						"owned-disposal-process",
					);
					await runner.addExtensions([extension]);
					releaseResponse = context.acquireControlResponseHold();
					await within(
						finalizeSubagentLifecycle({
							id: childRef.id,
							session,
							aborted: false,
							keepAlive: false,
							isolated: true,
							agentIdleTtlMs: 0,
							reviveSession: null,
							onCleanupDeferred: completion => {
								deferred.push(completion);
							},
							onRelease: async () => {
								await fs.promises.rm(isolationRoot, { recursive: true });
								releases++;
								deadlineReleased.resolve();
							},
						}),
						"bounded finalizer while actual response hold is pending",
					);
					expect(deferred).toHaveLength(1);
					expect(shutdowns).toBe(0);
					expect(releases).toBe(0);
					// Match the consumer's original snapshot, not an array that can grow
					// after disposal exceeds the resumed finalizer's real cleanup deadline.
					let cleanupSettled = false;
					const exposedCleanup = Promise.allSettled(deferred).then(() => {
						cleanupSettled = true;
					});
					releaseResponse();
					releaseResponse();
					await within(shutdownStarted.promise, "resumed actual session shutdown");
					await within(deadlineReleased.promise, "real resumed disposal deadline");
					// Actual filesystem I/O gives the returned finalizer and its promise
					// reactions a turn to settle; no timer is used as successful completion.
					await fs.promises.stat(root);
					process.kill(pid, 0);
					expect(cleanupSettled).toBe(false);
					expect(deferred).toHaveLength(1);
					expect(shutdowns).toBe(1);
					fs.writeSync(controller, "x");
					await within(exposedCleanup, "original hold continuation joins actual disposal");
					let stopped = false;
					try {
						process.kill(pid, 0);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
						stopped = true;
					}
					expect(stopped).toBe(true);
					expect(fs.readFileSync(completed, "utf8")).toBe("released");
					expect(session.agent.state.messages).toEqual([]);
					expect(session.isDisposed).toBe(true);
					expect(shutdowns).toBe(1);
					expect(releases).toBe(1);
					expect(fs.existsSync(isolationRoot)).toBe(false);
					expect(AgentRegistry.global().get(childRef.id)).toBeUndefined();
				} finally {
					// O_RDWR keeps this release nonblocking even if native shutdown has
					// already reaped Python; failures before normal release cannot leak it.
					try {
						fs.writeSync(controller, "x");
					} finally {
						fs.closeSync(controller);
					}
					releaseResponse?.();
					await within(
						Promise.allSettled([...deferred, ...(python ? [python] : [])]),
						"held cleanup and Python execution after FIFO release",
					);
				}
			},
			30_000,
		);
	},
);

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

// A real FIFO reader receives the complete artifact, but cannot finish until the
// writer closes. Its "opened" acknowledgement proves the isolated flush worker
// reached the blocked filesystem read; no clock or persistence API is replaced.
const fifoWriterProgram = `
import * as fs from "node:fs";
const fd = fs.openSync(process.argv[1], "w");
try {
	fs.writeSync(fd, process.argv[2]);
	console.log("opened");
	await Bun.stdin.text();
} finally { fs.closeSync(fd); }
`;

async function within<T>(promise: Promise<T>, description: string, milliseconds = 20_000): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	// Watchdog only: this scenario measures the production deadline while a
	// native worker is blocked in a real FIFO; fake clocks cannot advance it.
	const timer = setTimeout(() => timeout.reject(new Error(`Timed out: ${description}`)), milliseconds);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

// Invariants: structural transitions preserve the old live conversation until
// all captured RAM is durable; failure is bounded, and a late acknowledgement
// cannot authorize an abandoned operation or withdraw its recoverable spool.
describe.skipIf(!hasTmpfs)("SDK durable structural transitions (requires verified /dev/shm tmpfs)", () => {
	let root: string;
	let spoolRoot: string;
	let previousAgentDir: string;
	let previousAgentDirEnv: string | undefined;
	let previousDistressRootEnv: string | undefined;
	let auth: AuthStorage | undefined;
	let settings: Settings | undefined;
	let session: AgentSession | undefined;
	let manager: SessionManager;
	let setup: Promise<void>;
	const writers: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];

	async function setupFixture(): Promise<void> {
		// The healthy retry has a fixed 1s native deadline; keep its journal,
		// artifacts, and SQLite files off uncontrolled host-disk contention.
		// Failure injection below still uses real FileSessionStorage and FIFOs.
		root = fs.mkdtempSync("/dev/shm/omp-durable-transition-sdk-root-");
		spoolRoot = fs.mkdtempSync("/dev/shm/omp-durable-transition-sdk-");
		previousAgentDir = getAgentDir();
		previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		previousDistressRootEnv = process.env.OMP_SESSION_DISTRESS_ROOT;
		process.env.OMP_SESSION_DISTRESS_ROOT = path.join(spoolRoot, "host-distress");
		const agentDir = path.join(root, "agent");
		setAgentDir(agentDir);
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd);
		manager = SessionManager.create(cwd, path.join(root, "sessions"));
		// Keep one fixture's dependencies together across every asynchronous SDK
		// startup step; a failed hook must not consume the next fixture's auth.
		const fixtureAuth = await AuthStorage.create(path.join(agentDir, "auth.db"));
		auth = fixtureAuth;
		// Settings persistence/migration is not part of this journal fixture.
		// Use the real in-memory settings owner, as the minimal SDK fixtures do.
		const fixtureSettings = Settings.isolated({
			"memory.backend": "off",
			"autolearn.enabled": false,
			"compaction.enabled": false,
			includeWorkspaceTree: false,
		});
		settings = fixtureSettings;
		const modelRegistry = new ModelRegistry(fixtureAuth, path.join(agentDir, "models.yml"), {
			settings: fixtureSettings,
		});
		const available = modelRegistry.getAvailable("all");
		const model = available.find(candidate => candidate.provider === "local" && candidate.id === "falcon-h1-90m");
		const nextModel = available.find(candidate => candidate.provider === "local" && candidate.id === "lfm2.5-230m");
		if (!model || !nextModel) throw new Error("Expected bundled keyless local tiny models");
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			authStorage: fixtureAuth,
			modelRegistry,
			sessionManager: manager,
			settings: fixtureSettings,
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
			model,
			scopedModels: [{ model }, { model: nextModel }],
			cacheWarming: "off",
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			// This fixture exercises persistence transitions, not ambient prompt
			// discovery. Use the SDK's explicit prompt inputs in cold startup and
			// every /new rebuild, while keeping real registry/auth preparation.
			systemPrompt: "Preserve the real conversation across durable structural transitions.",
			contextFiles: [],
			rules: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: [],
			restrictToolNames: true,
		}));
		append("Durable conversation before the structural boundary");
		await manager.ensureOnDisk();
		await manager.flush();
	}

	beforeEach(() => {
		setup = setupFixture();
		return setup;
	});

	afterEach(async () => {
		try {
			// A failed setup hook may still own asynchronous SDK construction.
			// Join it before closing resources or restoring process-wide paths.
			try {
				await setup;
			} finally {
				for (const writer of writers.splice(0)) {
					writer.kill();
					await writer.exited;
				}
				await waitForWorker();
				if (session) await session.dispose();
				else await manager.close();
				await settings?.flush();
			}
		} finally {
			settings?.cancelPendingSaves();
			auth?.close();
			session = undefined;
			settings = undefined;
			auth = undefined;
			closeSessionIndex();
			closeModelCache();
			setAgentDir(previousAgentDir);
			if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
			if (previousDistressRootEnv === undefined) delete process.env.OMP_SESSION_DISTRESS_ROOT;
			else process.env.OMP_SESSION_DISTRESS_ROOT = previousDistressRootEnv;
			fs.rmSync(spoolRoot, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	function append(content: string): void {
		manager.appendMessage({ role: "user", content, timestamp: Date.now() });
		session!.agent.replaceMessages(manager.buildSessionContext().messages);
	}

	function file(): string {
		const current = manager.getSessionFile();
		if (!current) throw new Error("Expected persisted SDK session");
		return current;
	}

	async function waitForWorker(): Promise<void> {
		await within(
			(async () => {
				while (manager.getPersistenceStatus().flushing) {
					const turn = Promise.withResolvers<void>();
					setImmediate(turn.resolve);
					await turn.promise;
				}
			})(),
			"isolated filesystem worker completion",
		);
	}

	async function blockArtifactRead(): Promise<{ opened: Promise<void>; release: () => Promise<void> }> {
		const durableArtifacts = manager.getArtifactsDir();
		if (!durableArtifacts) throw new Error("Expected durable artifacts directory");
		await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
		const content = "Buffered tool output retained across a blocked structural transition — 多语言";
		const id = await manager.saveArtifact(content);
		if (id === undefined) throw new Error("Expected buffered artifact");
		const source = await manager.getArtifactPath(id);
		if (!source) throw new Error("Expected readable buffered artifact");
		const destination = path.join(durableArtifacts, "local", path.basename(source));
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		const fifo = Bun.spawnSync(["mkfifo", destination]);
		expect(fifo.exitCode).toBe(0);
		const writer = Bun.spawn([process.execPath, "-e", fifoWriterProgram, destination, content], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		writers.push(writer);
		let writerOpened = false;
		const opened = (async () => {
			const reader = writer.stdout.getReader();
			try {
				const ready = await within(reader.read(), "flush worker opening real artifact FIFO");
				expect(new TextDecoder().decode(ready.value)).toBe("opened\n");
				writerOpened = true;
			} finally {
				reader.releaseLock();
			}
		})();
		return {
			opened,
			release: async () => {
				if (writerOpened) writer.stdin.end();
				else writer.kill();
				const exit = await within(writer.exited, "artifact FIFO writer release");
				if (writerOpened) {
					expect(exit).toBe(0);
					expect(await new Response(writer.stderr).text()).toBe("");
				}
				writers.splice(writers.indexOf(writer), 1);
				// The worker already owns the FIFO descriptor. Replace its pathname
				// with a real recovered artifact before an explicit retry can begin.
				fs.unlinkSync(destination);
				fs.writeFileSync(destination, content);
			},
		};
	}

	async function assertCommittedTransition(
		transition: "new" | "fork",
		source: string,
		oldId: string,
		messages: AgentSession["messages"],
	): Promise<void> {
		expect(manager.getSessionId()).not.toBe(oldId);
		expect(session!.sessionId).toBe(manager.getSessionId());
		expect(file()).not.toBe(source);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
		const original = await loadSessionFile(source);
		expect(original.entries.filter(entry => entry.type === "message").map(entry => entry.message)).toEqual(messages);
		const reopenedOriginal = await SessionManager.open(source, undefined, undefined, { throwIfMissing: true });
		try {
			expect(reopenedOriginal.getSessionId()).toBe(oldId);
			expect(reopenedOriginal.buildSessionContext().messages).toEqual(messages);
		} finally {
			await reopenedOriginal.close();
		}
		await manager.flush();
		const current = await loadSessionFile(file());
		const expected = transition === "new" ? [] : messages;
		expect(current.entries.filter(entry => entry.type === "message").map(entry => entry.message)).toEqual(expected);
		expect(session!.messages).toEqual(expected);
		const reopenedCurrent = await SessionManager.open(file(), undefined, undefined, { throwIfMissing: true });
		try {
			expect(reopenedCurrent.getSessionId()).toBe(manager.getSessionId());
			expect(reopenedCurrent.buildSessionContext().messages).toEqual(expected);
		} finally {
			await reopenedCurrent.close();
		}
	}

	for (const transition of ["new", "fork"] as const) {
		it(`commits buffered RAM before SDK ${transition} changes identity so the old journal remains complete`, async () => {
			const source = file();
			const oldId = manager.getSessionId();
			await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
			append("RAM-only tail that must reach the source journal before healthy transition");
			const messages = structuredClone(session!.messages);
			expect(await (transition === "new" ? session!.newSession() : session!.fork())).toBe(true);
			await assertCommittedTransition(transition, source, oldId, messages);
		}, 30_000);

		it(`refuses SDK ${transition} on a real unwritable journal path and retries without losing its RAM tail`, async () => {
			const source = file();
			const oldId = manager.getSessionId();
			const controls = session!.distress;
			const sessionDir = path.dirname(source);
			const parkedDir = `${sessionDir}.parked`;
			const diskBefore = fs.readFileSync(source, "utf8");
			await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
			append("RAM-only tail while the journal directory is a regular file");
			const messages = structuredClone(session!.messages);
			const entries = structuredClone(manager.getEntries());
			fs.renameSync(sessionDir, parkedDir);
			fs.writeFileSync(sessionDir, "Real ENOTDIR obstruction, not a storage mock");
			try {
				const started = performance.now();
				const result = await within(
					(transition === "new" ? session!.newSession() : session!.fork()).then(
						() => undefined,
						error => error as unknown,
					),
					"write-failure structural durability refusal",
					1_500,
				);
				expect(result).toBeInstanceOf(Error);
				expect(result).toMatchObject({ code: "pending-durability" });
				expect(performance.now() - started).toBeLessThan(1_500);
				expect(session!.sessionId).toBe(oldId);
				expect(manager.getSessionId()).toBe(oldId);
				expect(file()).toBe(source);
				expect(session!.messages).toEqual(messages);
				expect(manager.getEntries()).toEqual(entries);
				expect(session!.isSessionTransitioning).toBe(false);
				expect(controls.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true });
				expect(await controls.setPreparedModel("local/lfm2.5-230m")).toBe(true);
				expect(session!.model?.id).toBe("lfm2.5-230m");
				expect(fs.readFileSync(path.join(parkedDir, path.basename(source)), "utf8")).toBe(diskBefore);
				expect(fs.readdirSync(parkedDir).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(source)]);
			} finally {
				fs.unlinkSync(sessionDir);
				fs.renameSync(parkedDir, sessionDir);
			}
			await waitForWorker();
			expect(manager.getPersistenceStatus().spoolRoot).toBeDefined();
			expect(await (transition === "new" ? session!.newSession() : session!.fork())).toBe(true);
			await assertCommittedTransition(transition, source, oldId, messages);
		}, 30_000);

		for (const interruption of ["deadline", "rebuffer"] as const) {
			it(`refuses SDK ${transition} on ${interruption} without resetting RAM, and ignores the late filesystem worker until explicit retry`, async () => {
				const source = file();
				const oldId = manager.getSessionId();
				const controls = session!.distress;
				const diskBefore = fs.readFileSync(source, "utf8");
				const blocked = await blockArtifactRead();
				append("RAM-only conversation tail must survive failed structural transition");
				const oldEntries = structuredClone(manager.getEntries());
				const messages = structuredClone(session!.messages);
				const pendingSpool = manager.getPersistenceStatus().spoolRoot!;
				const started = performance.now();
				const operation = transition === "new" ? session!.newSession() : session!.fork();
				const result = operation.then(
					value => ({ value, error: undefined as unknown, elapsed: performance.now() - started }),
					error => ({ value: undefined, error: error as unknown, elapsed: performance.now() - started }),
				);
				try {
					await blocked.opened;
					if (interruption === "rebuffer") {
						await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
					}
					const refused = await within(result, "bounded structural durability refusal", 1_500);
					expect(refused.error).toBeInstanceOf(Error);
					expect(refused.error).toMatchObject({ code: "pending-durability" });
					expect(refused.elapsed).toBeLessThan(1_500);
					expect(session!.sessionId).toBe(oldId);
					expect(manager.getSessionId()).toBe(oldId);
					expect(file()).toBe(source);
					expect(manager.getEntries()).toEqual(oldEntries);
					expect(session!.messages).toEqual(messages);
					expect(session!.isSessionTransitioning).toBe(false);
					expect(controls.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true });
					expect(fs.readFileSync(source, "utf8")).toBe(diskBefore);
					expect(fs.readdirSync(path.dirname(source)).filter(name => name.endsWith(".jsonl"))).toEqual([
						path.basename(source),
					]);
				} finally {
					await blocked.release();
					await result;
				}
				await waitForWorker();
				expect(controls.getPersistenceStatus()).toMatchObject({
					mode: "buffered",
					pending: true,
					flushing: false,
					spoolRoot: pendingSpool,
				});
				expect(fs.existsSync(pendingSpool)).toBe(true);
				expect(manager.getSessionId()).toBe(oldId);
				expect(file()).toBe(source);
				expect(manager.getEntries()).toEqual(oldEntries);
				expect(session!.messages).toEqual(messages);
				// No RAM mutation preceded the late acknowledgement: an unchanged
				// stamp must not let the abandoned operation restore durable I/O.
				expect(await controls.setPreparedModel("local/lfm2.5-230m")).toBe(true);
				expect(session!.model?.id).toBe("lfm2.5-230m");
				append("More RAM work after late acknowledgement remains recoverable on explicit retry");
				const recoveredMessages = structuredClone(session!.messages);
				const retryState = () => ({
					persistence: controls.getPersistenceStatus(),
					sessionId: session!.sessionId,
					managerSessionId: manager.getSessionId(),
					sessionFile: manager.getSessionFile(),
				});
				const beforeRetry = retryState();
				try {
					expect(await (transition === "new" ? session!.newSession() : session!.fork())).toBe(true);
				} catch (error) {
					throw new Error(
						`Explicit SDK ${transition} retry after ${interruption} failed: ${JSON.stringify({
							before: beforeRetry,
							after: retryState(),
						})}`,
						{ cause: error },
					);
				}
				await assertCommittedTransition(transition, source, oldId, recoveredMessages);
			}, 30_000);
		}
	}
});

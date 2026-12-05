import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	type BufferedSessionRecap,
	closeSessionIndex,
	recordSessionRecap,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, getHistoryDbPath, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

// Invariants: acknowledgement never loses the exact loaded journal or recap/draft
// intent; replay inserts each source recap once, even when two sources have equal
// text. A superseded worker may advance durable CAS, never restore stale state.
// A reversible lifecycle hold keeps the logical journal/spool intent immutable,
// while an already-started native snapshot may still become durably acknowledged.
// All publication uses real native workers, file backends, FIFOs, and SQLite.
const tmpfsMount = "/dev/shm";
const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync(tmpfsMount).type) === 0x01021994;
	} catch {
		return false;
	}
})();

const lockProgram = `
import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
db.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
console.log("locked");
try { await Bun.stdin.text(); }
finally { db.exec("ROLLBACK"); db.close(); }
`;

// Holding the writer open makes the native payload read wait for EOF. "opened"
// proves the worker reached the actual durable artifact before we mutate RAM.
const fifoWriterProgram = `
import * as fs from "node:fs";
const fd = fs.openSync(process.argv[1], "w");
try {
	fs.writeSync(fd, process.argv[2]);
	console.log("opened");
	await Bun.stdin.text();
} finally { fs.closeSync(fd); }
`;

async function within<T>(promise: Promise<T>, description: string): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	// A watchdog only: the real worker/SQLite lock owns completion. Fake
	// timers would not advance either external process or native worker.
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

describe.skipIf(!hasTmpfs)("buffered persistence (requires a verified /dev/shm tmpfs)", () => {
	let root: TempDir;
	let spoolRoot: string;
	let cwd: string;
	let originalAgentDir: string;
	let originalAgentDirEnv: string | undefined;
	const managers: SessionManager[] = [];
	const locks: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];
	const payloadBlockers: (() => Promise<void>)[] = [];

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		// Healthy explicit preparation has a real 1000ms deadline. Keep every
		// fixture file and database on tmpfs rather than depend on host disk load.
		root = TempDir.createSync(path.join(tmpfsMount, "omp-buffered-persistence-root-"));
		cwd = path.join(root.path(), "project");
		fs.mkdirSync(cwd);
		spoolRoot = fs.mkdtempSync(path.join(tmpfsMount, "omp-buffered-regression-"));
		expect(Number(fs.statfsSync(spoolRoot).type)).toBe(0x01021994);
		setAgentDir(path.join(root.path(), "agent"));
	});

	afterEach(async () => {
		try {
			for (const release of payloadBlockers.splice(0)) await release();
			for (const lock of locks.splice(0)) {
				lock.kill();
				await lock.exited;
			}
			for (const manager of managers.splice(0)) {
				await waitForWorker(manager);
				await manager.close();
			}
		} finally {
			AgentStorage.close();
			closeSessionIndex();
			setAgentDir(originalAgentDir);
			if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
			fs.rmSync(spoolRoot, { recursive: true, force: true });
			await root.remove();
		}
	});

	async function createManager(storage = new FileSessionStorage()): Promise<SessionManager> {
		const manager = SessionManager.create(cwd, path.join(root.path(), "sessions"), storage);
		managers.push(manager);
		manager.appendMessage({ role: "user", content: "Durable checkpoint before distress", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		// Initialize the real schema before taking a competing process's lock.
		recordSessionRecap(manager.getSessionId(), cwd, "Durable pre-distress recap");
		return manager;
	}

	function sessionFile(manager: SessionManager): string {
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a real session file");
		return file;
	}

	function recaps(manager: SessionManager): { cwd: string; recap: string }[] {
		using db = new Database(getHistoryDbPath(), { readonly: true });
		return db
			.query<{ cwd: string; recap: string }, [string]>(
				"SELECT cwd, recap FROM session_recaps WHERE session_id = ? ORDER BY id",
			)
			.all(manager.getSessionId());
	}

	function committedRecapIds(manager: SessionManager): string[] {
		using db = new Database(getHistoryDbPath(), { readonly: true });
		return db
			.query<{ record_id: string }, [string]>(
				"SELECT record_id FROM session_recaps WHERE session_id = ? AND record_id IS NOT NULL ORDER BY id",
			)
			.all(manager.getSessionId())
			.map(row => row.record_id);
	}

	function pendingRecaps(manager: SessionManager): BufferedSessionRecap[] {
		const spool = manager.getPersistenceStatus().spoolRoot;
		if (!spool) throw new Error("Expected a retained tmpfs spool");
		return JSON.parse(fs.readFileSync(path.join(spool, "recaps.json"), "utf8"));
	}

	function bufferedJournal(manager: SessionManager): string {
		const spool = manager.getPersistenceStatus().spoolRoot;
		if (!spool) throw new Error("Expected a retained tmpfs journal");
		const directory = path.join(spool, "files");
		const journals = fs
			.readdirSync(directory, { recursive: true })
			.filter(name => path.basename(String(name)) === path.basename(sessionFile(manager)));
		expect(journals).toHaveLength(1);
		return path.join(directory, String(journals[0]));
	}

	async function waitForWorker(manager: SessionManager): Promise<void> {
		await within(
			(async () => {
				while (manager.getPersistenceStatus().flushing) await nextTurn();
			})(),
			"native buffered snapshot acknowledgement",
		);
	}

	async function blockArtifactRead(manager: SessionManager): Promise<{
		opened: Promise<void>;
		release: () => Promise<void>;
		durableArtifacts: string;
	}> {
		const durableArtifacts = manager.getArtifactsDir();
		if (!durableArtifacts) throw new Error("Expected durable artifacts directory");
		await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
		const content = "Real blocked payload retained across a superseded native flush — 多语言";
		const id = await manager.saveArtifact(content);
		if (id === undefined) throw new Error("Expected a buffered artifact");
		const source = await manager.getArtifactPath(id);
		if (!source) throw new Error("Expected a readable buffered artifact");
		const destination = path.join(durableArtifacts, "local", path.basename(source));
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		expect(Bun.spawnSync(["mkfifo", destination]).exitCode).toBe(0);
		const writer = Bun.spawn([process.execPath, "-e", fifoWriterProgram, destination, content], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		let writerOpened = false;
		let released = false;
		const opened = (async () => {
			const reader = writer.stdout.getReader();
			try {
				const ready = await within(reader.read(), "native payload worker opening real FIFO");
				expect(new TextDecoder().decode(ready.value)).toBe("opened\n");
				writerOpened = true;
			} finally {
				reader.releaseLock();
			}
		})();
		// Attach immediately: cleanup also owns a fixture that fails before its
		// caller starts a worker or awaits the FIFO acknowledgement.
		void opened.catch(() => undefined);
		const release = async () => {
			if (released) return;
			released = true;
			// r+ can open a FIFO without a peer. It lets even an unopened writer
			// finish during failed setup, instead of leaving a worker blocked on
			// an orphaned FIFO. The live reader retains its old descriptor.
			const rescue = writerOpened ? undefined : fs.openSync(destination, "r+");
			try {
				fs.unlinkSync(destination);
				fs.writeFileSync(destination, content);
				writer.stdin.end();
				const exit = await within(writer.exited, "artifact FIFO writer release");
				expect(exit).toBe(0);
				expect(await new Response(writer.stderr).text()).toBe("");
			} finally {
				if (rescue !== undefined) fs.closeSync(rescue);
				const index = payloadBlockers.indexOf(release);
				if (index !== -1) payloadBlockers.splice(index, 1);
			}
		};
		payloadBlockers.push(release);
		return { opened, release, durableArtifacts };
	}

	async function takeWriteLock(): Promise<() => Promise<void>> {
		const child = Bun.spawn([process.execPath, "-e", lockProgram, getHistoryDbPath()], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		locks.push(child);
		const reader = child.stdout.getReader();
		const ready = await within(reader.read(), "SQLite subprocess lock acquisition");
		expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
		reader.releaseLock();
		return async () => {
			child.stdin.end();
			const exit = await within(child.exited, "SQLite subprocess lock release");
			expect(await new Response(child.stderr).text()).toBe("");
			expect(exit).toBe(0);
			locks.splice(locks.indexOf(child), 1);
		};
	}

	async function flushSnapshot(manager: SessionManager): Promise<void> {
		manager.flushBufferedPersistence();
		expect(manager.getPersistenceStatus().flushing).toBe(true);
		await waitForWorker(manager);
	}

	it("holds journal and spool mutations before RAM changes, then resumes after exact-lease release", async () => {
		const manager = await createManager();
		const rename = manager.setSessionName("Title before lifecycle hold", "user");
		expect(() => manager.acquireLifecycleMutationHold()).toThrow(/active mutation/);
		await rename;
		await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
		manager.setTaskSiblingCandidate("existing-sibling");
		manager.recordRecap("Existing pending recap before the hold");
		await manager.saveDraft("Existing buffered draft before the hold");
		const storage = await AgentStorage.open(path.join(root.path(), "model-history.db"));
		const before = structuredClone(manager.captureState());
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("Expected the existing journal leaf");
		const originalFile = sessionFile(manager);
		const journal = bufferedJournal(manager);
		const journalBefore = fs.readFileSync(journal, "utf8");
		const recapBefore = pendingRecaps(manager);
		const statusBefore = manager.getPersistenceStatus();
		const titleRevision = manager.titleRevision;
		const bodyRevision = manager.bodyRevision;
		const artifacts = manager.getArtifactsDir();
		if (!artifacts) throw new Error("Expected buffered artifacts");
		const draftFile = path.join(artifacts, "draft.txt");
		const release = manager.acquireLifecycleMutationHold();
		try {
			expect(() => manager.acquireLifecycleMutationHold()).toThrow(/already active/);
			const syncMutations: (() => unknown)[] = [
				() => manager.appendMessage({ role: "user", content: "Refused held append", timestamp: Date.now() }),
				() =>
					manager.appendMessageToBranch(
						{ role: "user", content: "Refused branch append", timestamp: Date.now() },
						leaf,
					),
				() => manager.appendCustomEntry("held_custom"),
				() => manager.appendModelChange("held/model"),
				() => manager.branch(leaf),
				() => manager.resetLeaf(),
				() => manager.branchWithSummary(leaf, "Refused branch summary"),
				() => manager.restoreState(before),
				() => manager.createBranchedSession(leaf),
				() => manager.cloneCurrentSession(),
				() => manager.setCwdWithoutRelocation(path.join(cwd, "held-cwd")),
				() => manager.adoptRecordedCwd(),
				() => manager.reserveTitleRevision(),
				() => manager.setTaskSiblingCandidate("refused-sibling"),
				() => manager.clearTaskSiblingCandidate(),
				() => manager.beginTurnBudget(100, true),
				() => manager.recordEvalSubagentOutput(1),
				() => manager.recordRecap("Refused held recap"),
				() => manager.recordModelUsage("held/model", storage),
				() => manager.putBlobSync(Buffer.from("Refused held blob")),
				() => manager.getArtifactManager(),
				() => manager.sanitizeLoadedOpenAIResponsesReplayMetadata(),
				() => manager.appendEntriesAtomically(() => manager.appendCustomEntry("held_atomic")),
				() => manager.flushSync(),
				() => manager.flushBufferedPersistence(),
				() => manager.seal(),
				() => manager.releaseRetainedEntries(),
			];
			for (const mutate of syncMutations) expect(mutate).toThrow(/lifecycle reservation/);
			const asyncMutations: (() => Promise<unknown>)[] = [
				() => manager.setPersistenceMode({ mode: "durable" }),
				() => manager.prepareDurableOperation(),
				() => manager.newSession(),
				() => manager.setSessionFile(originalFile),
				() => manager.dropSession(originalFile),
				() => manager.fork(),
				() => manager.moveTo(path.join(cwd, "held-move")),
				() => manager.ensureOnDisk(),
				() => manager.persistCopy(),
				() => manager.setSessionName("Refused held title", "user"),
				() => manager.rewriteEntries(),
				() => manager.discardEntryDurably(leaf),
				() => manager.addWorkspaceDirectory(path.join(cwd, "held-workspace")),
				() => manager.removeWorkspaceDirectory(path.join(cwd, "held-workspace")),
				() => manager.setAdditionalDirectories([]),
				() => manager.setTaskPromptCacheKey("refused-cache-key"),
				() => manager.putBlob(Buffer.from("Refused held blob")),
				() => manager.allocateArtifactPath(),
				() => manager.saveArtifact("Refused held artifact"),
				() => manager.saveDraft("Refused held draft"),
				() => manager.consumeDraft(),
				() => manager.flush(),
				() => manager.close(),
			];
			for (const mutate of asyncMutations) await expect(mutate()).rejects.toThrow(/lifecycle reservation/);
			expect(manager.captureState()).toEqual(before);
			expect(manager.getLeafId()).toBe(leaf);
			expect(manager.getPersistenceStatus()).toEqual(statusBefore);
			expect(manager.titleRevision).toBe(titleRevision);
			expect(manager.bodyRevision).toBe(bodyRevision);
			expect(pendingRecaps(manager)).toEqual(recapBefore);
			expect(storage.getModelUsageOrder()).toEqual([]);
			expect(fs.readFileSync(journal, "utf8")).toBe(journalBefore);
			expect(fs.readFileSync(draftFile, "utf8")).toBe("Existing buffered draft before the hold");
		} finally {
			release();
		}
		release();
		const releaseNext = manager.acquireLifecycleMutationHold();
		try {
			release(); // An old release must never clear a successor's exact lease.
			expect(() => manager.appendCustomEntry("stale_release")).toThrow(/lifecycle reservation/);
		} finally {
			releaseNext();
		}
		manager.appendCustomEntry("after_lifecycle_hold", { resumed: true });
		await manager.saveDraft("Draft after lifecycle hold");
		await flushSnapshot(manager);
		expect((await loadSessionFile(originalFile)).entries).toEqual([manager.getHeader()!, ...manager.getEntries()]);
		expect(fs.readFileSync(path.join(originalFile.slice(0, -".jsonl".length), "draft.txt"), "utf8")).toBe(
			"Draft after lifecycle hold",
		);
	}, 30_000);

	it("allows an already-started native snapshot to acknowledge the unchanged journal under a lifecycle hold", async () => {
		const manager = await createManager();
		const originalFile = sessionFile(manager);
		const blocked = await blockArtifactRead(manager);
		manager.appendCustomEntry("tail_before_lifecycle_hold", { retained: true });
		const entries = structuredClone(manager.getEntries());
		await manager.setPersistenceMode({ mode: "durable" });
		await blocked.opened;
		const release = manager.acquireLifecycleMutationHold();
		try {
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: true, flushing: true });
			expect(() => manager.appendCustomEntry("refused_during_ack")).toThrow(/lifecycle reservation/);
			await blocked.release();
			await waitForWorker(manager);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
			expect(await manager.awaitJournalPersistence()).toBeDefined();
			expect(() => manager.flushSync()).toThrow(/lifecycle reservation/);
			expect(() => manager.flushBufferedPersistence()).toThrow(/lifecycle reservation/);
			await expect(manager.flush()).rejects.toThrow(/lifecycle reservation/);
			expect(manager.getEntries()).toEqual(entries);
			expect(sessionFile(manager)).toBe(originalFile);
			expect((await loadSessionFile(originalFile)).entries).toEqual([manager.getHeader()!, ...entries]);
		} finally {
			release();
		}
	}, 30_000);

	it("retains a locked recap batch after transcript publication and retries it exactly once", async () => {
		const manager = await createManager();
		await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const batch = ["First unacknowledged recap", "Second unacknowledged recap — 多语言"];
		for (const recap of batch) manager.recordRecap(recap);
		const pendingBatch = pendingRecaps(manager);
		expect(pendingBatch.map(record => record.recap)).toEqual(batch);
		expect(new Set(pendingBatch.map(record => record.id)).size).toBe(batch.length);
		const text = "Transcript published before the locked recap transaction fails";
		manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		const release = await takeWriteLock();
		await flushSnapshot(manager);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true, flushing: false });
		expect(manager.getPersistenceStatus().error).toBeTruthy();
		expect(errors).toHaveLength(1);
		expect(recaps(manager)).toEqual([{ cwd, recap: "Durable pre-distress recap" }]);
		expect(pendingRecaps(manager)).toEqual(pendingBatch);
		const published = await loadSessionFile(sessionFile(manager));
		expect(
			published.entries.some(
				entry => entry.type === "message" && entry.message.role === "user" && entry.message.content === text,
			),
		).toBe(true);
		await release();
		await flushSnapshot(manager);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: false, flushing: false });
		expect(manager.getPersistenceStatus().error).toBeUndefined();
		const expected = ["Durable pre-distress recap", ...batch].map(recap => ({ cwd, recap }));
		expect(recaps(manager)).toEqual(expected);
		await flushSnapshot(manager);
		expect(recaps(manager)).toEqual(expected);
		await manager.setPersistenceMode({ mode: "durable" });
		await within(
			(async () => {
				while (manager.getPersistenceStatus().flushing) await nextTurn();
			})(),
			"return to durable persistence",
		);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false });
		expect(await manager.awaitJournalPersistence()).toBeDefined();
		expect(recaps(manager)).toEqual(expected);
	}, 30_000);

	it("advances durable CAS after a blocked worker outlives a buffered rewrite epoch without losing the loaded journal tail", async () => {
		const storage = new FileSessionStorage();
		const manager = await createManager(storage);
		const originalFile = sessionFile(manager);
		const blocked = await blockArtifactRead(manager);
		manager.appendMessage({
			role: "user",
			content: "Longer buffered snapshot captured by the blocked durable worker",
			timestamp: Date.now(),
		});
		manager.recordRecap("Recap from the captured epoch");
		const capturedEntries = structuredClone(manager.getEntries());
		manager.flushBufferedPersistence();
		await blocked.opened;
		const spool = manager.getPersistenceStatus().spoolRoot!;
		const journal = bufferedJournal(manager);
		const inodeBefore = fs.statSync(journal).ino;
		const first = manager.getEntries()[0];
		if (first?.type !== "message" || first.message.role !== "user") throw new Error("Expected loaded user entry");
		first.message.content = "Edited loaded entry retained by the buffered rewrite";
		let rewriteSettled = false;
		const rewrite = manager.rewriteEntries().finally(() => {
			rewriteSettled = true;
		});
		// Advance the public disk queue's promise reactions, but not filesystem
		// callbacks: the real tmpfs writer is closing under the rewrite fence.
		await Promise.resolve();
		await Promise.resolve();
		manager.appendMessage({
			role: "user",
			content: "Fenced append supersedes the tmpfs rewrite epoch",
			timestamp: Date.now(),
		});
		expect(rewriteSettled).toBe(false);
		// A synchronous inode replacement proves this append took the fenced
		// full-rewrite path, rather than merely appending before the race began.
		expect(fs.statSync(journal).ino).not.toBe(inodeBefore);
		manager.appendCustomEntry("buffered_epoch_tail", { retained: "tail after the superseding rewrite" });
		manager.recordRecap("Recap appended while the old worker was blocked");
		const pending = pendingRecaps(manager);
		const expectedEntries = structuredClone(manager.getEntries());
		await rewrite;
		await blocked.release();
		await waitForWorker(manager);
		expect(manager.getPersistenceStatus()).toMatchObject({
			mode: "buffered",
			pending: true,
			flushing: false,
			spoolRoot: spool,
		});
		expect(manager.getArtifactsDir()).toBe(path.join(spool, "artifacts"));
		expect(manager.getEntries()).toEqual(expectedEntries);
		expect(pendingRecaps(manager)).toEqual(pending);
		expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
			manager.getHeader()!,
			...capturedEntries,
		]);
		// The old worker really committed, but its stale epoch must not restore
		// the body/backend. Retry must use that commit's new CAS byte baseline.
		await flushSnapshot(manager);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: false, flushing: false });
		expect(manager.getPersistenceStatus().error).toBeUndefined();
		await within(manager.prepareDurableOperation(), "exact journal recovery after stale tmpfs epoch");
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
		expect(sessionFile(manager)).toBe(originalFile);
		expect(manager.getArtifactsDir()).toBe(blocked.durableArtifacts);
		expect(manager.getEntries()).toEqual(expectedEntries);
		expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
			manager.getHeader()!,
			...expectedEntries,
		]);
		expect(await manager.awaitJournalPersistence()).toBeDefined();
		expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
		// Exercise the restored original durable path, not just a status flag:
		// a subsequent append must be visible through its original file backend.
		manager.appendMessage({
			role: "user",
			content: "Incremental append after original backend recovery",
			timestamp: Date.now(),
		});
		await manager.flush();
		expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
			manager.getHeader()!,
			...manager.getEntries(),
		]);
		expect(fs.readdirSync(path.dirname(originalFile)).filter(name => name.endsWith(".jsonl"))).toEqual([
			path.basename(originalFile),
		]);
	}, 30_000);

	it("replays each source recap once when model-usage storage fails after recap insertion, including distinct equal text", async () => {
		const manager = await createManager();
		await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
		const modelDirectory = path.join(root.path(), "model-usage");
		const parkedDirectory = `${modelDirectory}.parked`;
		const modelDatabase = path.join(modelDirectory, "agent.db");
		const storage = await AgentStorage.open(modelDatabase);
		const modelKey = "local/falcon-h1-90m";
		expect(storage.getModelUsageOrder()).toEqual([]);
		manager.recordModelUsage(modelKey, storage);
		const same = "Two actual recap sources may have exactly the same text — 同文";
		for (const recap of [same, same, "Distinct recap before the partial acknowledgement"]) manager.recordRecap(recap);
		const initial = pendingRecaps(manager);
		expect(new Set(initial.map(record => record.id)).size).toBe(initial.length);
		manager.appendMessage({
			role: "user",
			content: "Journal committed before the model-usage path fails",
			timestamp: Date.now(),
		});
		// Close real SQLite descriptors before parking the database directory.
		// The worker will fail on a genuine ENOTDIR/EEXIST only after committing
		// its journal and the separate history.db recap transaction.
		AgentStorage.close();
		fs.renameSync(modelDirectory, parkedDirectory);
		fs.writeFileSync(modelDirectory, "A regular file obstructs the real model-usage database directory");
		let pending = initial;
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		try {
			await flushSnapshot(manager);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true, flushing: false });
			expect(manager.getPersistenceStatus().error).toBeTruthy();
			expect(errors).toHaveLength(1);
			expect(pendingRecaps(manager)).toEqual(initial);
			expect(committedRecapIds(manager)).toEqual(initial.map(record => record.id));
			expect(recaps(manager)).toEqual(
				["Durable pre-distress recap", ...initial.map(record => record.recap)].map(recap => ({ cwd, recap })),
			);
			// Add another independent source with identical text after uncertain
			// ACK, then retry against the still-broken real AgentStorage target.
			manager.recordRecap(same);
			manager.appendCustomEntry("partial_ack_tail", { retained: "journal tail during recap replay" });
			pending = pendingRecaps(manager);
			expect(pending.slice(0, initial.length)).toEqual(initial);
			expect(new Set(pending.map(record => record.id)).size).toBe(pending.length);
			await flushSnapshot(manager);
			expect(errors).toHaveLength(2);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true, flushing: false });
			expect(manager.getPersistenceStatus().error).toBeTruthy();
			expect(pendingRecaps(manager)).toEqual(pending);
			expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
			expect(recaps(manager)).toEqual(
				["Durable pre-distress recap", ...pending.map(record => record.recap)].map(recap => ({ cwd, recap })),
			);
		} finally {
			fs.unlinkSync(modelDirectory);
			fs.renameSync(parkedDirectory, modelDirectory);
		}
		const expectedEntries = structuredClone(manager.getEntries());
		const expectedRecaps = ["Durable pre-distress recap", ...pending.map(record => record.recap)].map(recap => ({
			cwd,
			recap,
		}));
		await flushSnapshot(manager);
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: false, flushing: false });
		expect(manager.getPersistenceStatus().error).toBeUndefined();
		expect(recaps(manager)).toEqual(expectedRecaps);
		expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
		using db = new Database(modelDatabase, { readonly: true });
		expect(db.query<{ model_key: string }, []>("SELECT model_key FROM model_usage ORDER BY model_key").all()).toEqual(
			[{ model_key: modelKey }],
		);
		await flushSnapshot(manager);
		expect(recaps(manager)).toEqual(expectedRecaps);
		await within(manager.prepareDurableOperation(), "durable restoration after model-usage database repair");
		expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
		expect((await loadSessionFile(sessionFile(manager))).entries).toEqual([manager.getHeader()!, ...expectedEntries]);
		expect(await manager.awaitJournalPersistence()).toBeDefined();
		expect(recaps(manager)).toEqual(expectedRecaps);
		expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
	}, 30_000);

	for (const interruption of ["rebuffer", "deadline"] as const) {
		it(`keeps successful late worker recaps idempotent after ${interruption} without restoring its stale backend or losing blocked-time sources`, async () => {
			const storage = new FileSessionStorage();
			const manager = await createManager(storage);
			const originalFile = sessionFile(manager);
			const blocked = await blockArtifactRead(manager);
			const same = "Independent recap sources with identical content must both survive";
			manager.recordRecap(same);
			manager.recordRecap(same);
			manager.appendMessage({
				role: "user",
				content: "Snapshot captured before preparation is superseded",
				timestamp: Date.now(),
			});
			const captured = pendingRecaps(manager);
			const capturedEntries = structuredClone(manager.getEntries());
			const spool = manager.getPersistenceStatus().spoolRoot!;
			const started = performance.now();
			const preparation = manager.prepareDurableOperation().then(
				() => ({ error: undefined as unknown, elapsed: performance.now() - started }),
				error => ({ error: error as unknown, elapsed: performance.now() - started }),
			);
			await blocked.opened;
			manager.recordRecap(same);
			manager.recordRecap("Recap recorded while the superseded native worker still owns its FIFO");
			manager.appendMessage({
				role: "user",
				content: "Loaded journal tail appended while native payload read is blocked",
				timestamp: Date.now(),
			});
			if (interruption === "rebuffer") await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			const refused = await within(preparation, "real interrupted durable preparation");
			expect(refused.error).toBeInstanceOf(Error);
			expect(refused.error).toMatchObject({ code: "pending-durability" });
			if (interruption === "deadline") expect(refused.elapsed).toBeGreaterThanOrEqual(950);
			const beforeAck = pendingRecaps(manager);
			expect(beforeAck.slice(0, captured.length)).toEqual(captured);
			expect(new Set(beforeAck.map(record => record.id)).size).toBe(beforeAck.length);
			await blocked.release();
			await waitForWorker(manager);
			expect(manager.getPersistenceStatus()).toMatchObject({
				mode: "buffered",
				pending: true,
				flushing: false,
				spoolRoot: spool,
			});
			expect(manager.getPersistenceStatus().error).toBeUndefined();
			expect(manager.getArtifactsDir()).toBe(path.join(spool, "artifacts"));
			expect(pendingRecaps(manager)).toEqual(beforeAck);
			// These real SQLite rows and the captured journal prove success, not
			// merely failure/cancellation of the worker whose ACK was superseded.
			expect(committedRecapIds(manager)).toEqual(captured.map(record => record.id));
			expect(recaps(manager)).toEqual(
				["Durable pre-distress recap", ...captured.map(record => record.recap)].map(recap => ({ cwd, recap })),
			);
			expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
				manager.getHeader()!,
				...capturedEntries,
			]);
			const durableBeforeAppend = fs.readFileSync(originalFile, "utf8");
			manager.recordRecap(same);
			manager.appendCustomEntry("after_superseded_ack", {
				interruption,
				retained: "must still use the tmpfs backend",
			});
			expect(fs.readFileSync(originalFile, "utf8")).toBe(durableBeforeAppend);
			const pending = pendingRecaps(manager);
			expect(pending.slice(0, beforeAck.length)).toEqual(beforeAck);
			const expectedEntries = structuredClone(manager.getEntries());
			const expectedRecaps = ["Durable pre-distress recap", ...pending.map(record => record.recap)].map(recap => ({
				cwd,
				recap,
			}));
			await flushSnapshot(manager);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: false, flushing: false });
			expect(manager.getPersistenceStatus().error).toBeUndefined();
			expect(recaps(manager)).toEqual(expectedRecaps);
			expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
			await flushSnapshot(manager);
			expect(recaps(manager)).toEqual(expectedRecaps);
			await within(manager.prepareDurableOperation(), `real durable retry after ${interruption}`);
			expect(manager.getPersistenceStatus()).toMatchObject({ mode: "durable", pending: false, flushing: false });
			expect(sessionFile(manager)).toBe(originalFile);
			expect(manager.getArtifactsDir()).toBe(blocked.durableArtifacts);
			expect(manager.getEntries()).toEqual(expectedEntries);
			expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
				manager.getHeader()!,
				...expectedEntries,
			]);
			expect(await manager.awaitJournalPersistence()).toBeDefined();
			manager.appendMessage({
				role: "user",
				content: "Durable append after superseded-worker retry",
				timestamp: Date.now(),
			});
			await manager.flush();
			expect((await loadSessionFile(originalFile, storage)).entries).toEqual([
				manager.getHeader()!,
				...manager.getEntries(),
			]);
			expect(recaps(manager)).toEqual(expectedRecaps);
			expect(committedRecapIds(manager)).toEqual(pending.map(record => record.id));
		}, 30_000);
	}

	for (const action of ["clearDraft", "consumeDraft"] as const) {
		for (const retry of [false, true]) {
			it(`${action} deletes the durable draft through the worker${retry ? " even when recap failure requires an ENOENT-safe retry" : " without resurrecting it on repeated flush"}`, async () => {
				const manager = await createManager();
				const draft = "Unsent durable draft — preserve deletion intent";
				await manager.saveDraft(draft);
				const artifacts = manager.getArtifactsDir();
				if (!artifacts) throw new Error("Expected durable artifacts directory");
				const durableDraft = path.join(artifacts, "draft.txt");
				expect(fs.readFileSync(durableDraft, "utf8")).toBe(draft);
				await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
				if (action === "consumeDraft") {
					// The editor's current draft is now held in tmpfs, while the old
					// durable copy must remain untouched until the worker publishes.
					await manager.saveDraft(draft);
					expect(await manager.consumeDraft()).toBe(draft);
					expect(await manager.consumeDraft()).toBeNull();
				} else {
					// Native clearDraft is represented by saveDraft("").
					await manager.saveDraft("");
				}
				expect(fs.readFileSync(durableDraft, "utf8")).toBe(draft);
				expect(manager.getPersistenceStatus().pending).toBe(true);
				let release: (() => Promise<void>) | undefined;
				if (retry) {
					manager.recordRecap("Recap held behind the same deletion snapshot");
					release = await takeWriteLock();
				}
				await flushSnapshot(manager);
				expect(fs.existsSync(durableDraft)).toBe(false);
				if (release) {
					expect(manager.getPersistenceStatus().pending).toBe(true);
					expect(manager.getPersistenceStatus().error).toBeTruthy();
					expect(recaps(manager).map(row => row.recap)).toEqual(["Durable pre-distress recap"]);
					await release();
					await flushSnapshot(manager);
				}
				expect(manager.getPersistenceStatus().pending).toBe(false);
				expect(manager.getPersistenceStatus().error).toBeUndefined();
				expect(fs.existsSync(durableDraft)).toBe(false);
				await manager.saveDraft("");
				await flushSnapshot(manager);
				expect(manager.getPersistenceStatus().pending).toBe(false);
				expect(fs.existsSync(durableDraft)).toBe(false);
				expect(recaps(manager).map(row => row.recap)).toEqual(
					retry
						? ["Durable pre-distress recap", "Recap held behind the same deletion snapshot"]
						: ["Durable pre-distress recap"],
				);
			}, 30_000);
		}
	}
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	conversationStorePath,
	deleteConversation,
	forkConversation,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	forkConversationOffThread,
	readConversationCheckpointOffThread,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store-client";

const digest = "a".repeat(64);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function store(empty = false) {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-store-test-"));
	const id = crypto.randomUUID();
	const file = conversationStorePath(dir, id);
	await mkdir(path.dirname(file), { recursive: true });
	const db = new Database(file);
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA wal_autocheckpoint = 0");
	for (const table of ["steps", "gen_metadata", "executor_metadata", "parent_references"])
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	if (!empty) {
		db.run("INSERT INTO steps VALUES (0, 'user'), (1, 'answer 41')");
		db.run("INSERT INTO gen_metadata VALUES (0, 'generation')");
		db.run("INSERT INTO executor_metadata VALUES (0, 'execution')");
		db.run("INSERT INTO parent_references VALUES (1, 'parent')");
	}
	cleanup.push(async () => {
		db.close();
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, id, db, file };
}

describe("agy conversation checkpoints", () => {
	it("copies committed WAL rows and truncates only a new fork at recorded high-water marks", async () => {
		const state = await store();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		expect(checkpoint).toEqual({ steps: 2, generations: 1, executions: 1 });
		state.db.run("INSERT INTO steps VALUES (2, 'user'), (3, 'answer 77')");
		state.db.run("INSERT INTO gen_metadata VALUES (1, 'later generation')");
		state.db.run("INSERT INTO executor_metadata VALUES (1, 'later execution')");
		state.db.run("INSERT INTO parent_references VALUES (3, 'later parent')");
		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);
		expect(forkId).not.toBe(state.id);
		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT data FROM steps ORDER BY idx").all()).toEqual([
				{ data: "user" },
				{ data: "answer 41" },
			]);
			expect(fork.query("SELECT count(*) AS count FROM gen_metadata").get()).toEqual({ count: 1 });
			expect(fork.query("SELECT count(*) AS count FROM executor_metadata").get()).toEqual({ count: 1 });
			expect(fork.query("SELECT idx FROM parent_references").all()).toEqual([{ idx: 1 }]);
			expect(fork.query("SELECT cascade_id FROM trajectory_meta").get()).toEqual({ cascade_id: forkId });
			expect(state.db.query("SELECT data FROM steps ORDER BY idx").all()).toHaveLength(4);
			expect(state.db.query("SELECT cascade_id FROM trajectory_meta").get()).toEqual({ cascade_id: state.id });
		} finally {
			fork.close();
		}
		await deleteConversation(state.dir, forkId);
		expect(existsSync(state.file)).toBe(true);
	});

	it("records index high-water marks rather than row counts", async () => {
		const state = await store();
		state.db.run("INSERT INTO steps VALUES (7, 'sparse step')");
		expect(readConversationCheckpoint(state.dir, state.id, digest).steps).toBe(8);
	});

	it("does not create missing stores or count blank databases as successful checkpoints", async () => {
		const state = await store(true);
		expect(() => readConversationCheckpoint(state.dir, state.id, digest)).toThrow("completed conversation rows");
		expect(existsSync(`${state.file}.checkpoints`)).toBe(false);
		const absent = crypto.randomUUID();
		expect(() => readConversationCheckpoint(state.dir, absent, digest)).toThrow();
		expect(existsSync(conversationStorePath(state.dir, absent))).toBe(false);
	});

	it("rejects traversal ids, unsafe counts, wrong transcripts and unrecorded marks", async () => {
		const state = await store();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		for (const id of ["../escape", "x/y", "not-a-uuid", "00000000-0000-0000-0000-000000000000"]) {
			expect(() => conversationStorePath(state.dir, id)).toThrow("Invalid");
		}
		for (const steps of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
			expect(() => forkConversation(state.dir, state.id, { ...checkpoint, steps }, digest)).toThrow();
		}
		expect(() => forkConversation(state.dir, state.id, checkpoint, "b".repeat(64))).toThrow("not recorded");
		expect(() => forkConversation(state.dir, state.id, { ...checkpoint, steps: 3 }, digest)).toThrow("not recorded");
	});

	it("rejects changed or shortened recorded history and cleans the unsuccessful fork", async () => {
		const state = await store();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		state.db.run("UPDATE steps SET data = 'edited answer' WHERE idx = 1");
		expect(() => forkConversation(state.dir, state.id, checkpoint, digest)).toThrow("tables: steps");
		expect((await readdir(path.dirname(state.file))).filter(name => name.endsWith(".db"))).toEqual([
			`${state.id}.db`,
		]);
		state.db.run("DELETE FROM steps WHERE idx = 1");
		expect(() => forkConversation(state.dir, state.id, checkpoint, digest)).toThrow("exceeds");
	});

	it("tolerates agy compacting gen_metadata payloads on later turns while still rejecting deleted gen_metadata rows", async () => {
		const state = await store();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		state.db.run("UPDATE gen_metadata SET data = 'compacted' WHERE idx = 0");
		state.db.run("INSERT INTO steps VALUES (2, 'next user'), (3, 'next answer')");
		state.db.run("INSERT INTO gen_metadata VALUES (1, 'next generation')");
		state.db.run("INSERT INTO executor_metadata VALUES (1, 'next execution')");
		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);
		expect(forkId).not.toBe(state.id);
		await deleteConversation(state.dir, forkId);

		state.db.run("DELETE FROM gen_metadata WHERE idx = 0");
		expect(() => forkConversation(state.dir, state.id, checkpoint, digest)).toThrow("tables: gen_metadata");
	});

	it("accepts legacy pre-upgrade sidecars that hashed gen_metadata.data without per-table fingerprints", async () => {
		const { createHash } = await import("node:crypto");
		const state = await store();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		const legacyHash = createHash("sha256");
		for (const [table, end] of [
			["steps", checkpoint.steps],
			["parent_references", checkpoint.steps],
			["gen_metadata", checkpoint.generations],
			["executor_metadata", checkpoint.executions],
		] as const) {
			legacyHash.update(table);
			for (const row of state.db
				.query<Record<string, unknown>, [number]>(`SELECT * FROM ${table} WHERE idx < ? ORDER BY idx`)
				.iterate(end)) {
				for (const key of Object.keys(row).sort()) {
					legacyHash.update(JSON.stringify(key));
					const value = row[key];
					const text = value === null ? "null" : String(value);
					legacyHash.update(`${typeof value}:${text.length}:${text}`);
				}
				legacyHash.update("\n");
			}
		}
		const sidecar = `${state.file}.checkpoints`;
		writeFileSync(sidecar, `${JSON.stringify({ digest, checkpoint, fingerprint: legacyHash.digest("hex") })}\n`);
		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);
		expect(forkId).not.toBe(state.id);
		await deleteConversation(state.dir, forkId);

		state.db.run("UPDATE steps SET data = 'tampered' WHERE idx = 1");
		expect(() => forkConversation(state.dir, state.id, checkpoint, digest)).toThrow("no longer matches");
	});

	it("rejects a mismatched source identity", async () => {
		const state = await store();
		state.db.run("UPDATE trajectory_meta SET cascade_id = ?", [crypto.randomUUID()]);
		expect(() => readConversationCheckpoint(state.dir, state.id, digest)).toThrow("identity mismatch");
	});
});

describe("agy conversation store worker", () => {
	it("records and forks the same checkpoints as the in-thread store, with errors intact", async () => {
		const state = await store();
		const checkpoint = await readConversationCheckpointOffThread(state.dir, state.id, digest);
		expect(checkpoint).toEqual({ steps: 2, generations: 1, executions: 1 });
		state.db.run("INSERT INTO steps VALUES (2, 'user'), (3, 'answer 77')");
		const forkId = await forkConversationOffThread(state.dir, state.id, checkpoint, digest);
		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT data FROM steps ORDER BY idx").all()).toEqual([
				{ data: "user" },
				{ data: "answer 41" },
			]);
		} finally {
			fork.close();
		}
		await deleteConversation(state.dir, forkId);
		await expect(forkConversationOffThread(state.dir, state.id, checkpoint, "b".repeat(64))).rejects.toThrow(
			"not recorded",
		);
		state.db.run("UPDATE steps SET data = 'tampered' WHERE idx = 1");
		await expect(forkConversationOffThread(state.dir, state.id, checkpoint, digest)).rejects.toThrow("tables: steps");
	});

	it("keeps the host event loop running while a large history is fingerprinted", async () => {
		const state = await store();
		// Long agy sessions retain tens of MB of protobuf step blobs; hashing them took ~250 ms per turn on the UI thread.
		const blob = new Uint8Array(1024 * 1024).fill(7);
		const insert = state.db.prepare("INSERT INTO steps VALUES (?, ?)");
		state.db.transaction(() => {
			for (let index = 2; index < 66; index++) insert.run(index, blob);
		})();
		// Count event-loop turns (no wall-clock timers): an in-thread fingerprint allows none until it returns.
		let turns = 0;
		let settled = false;
		const spin = () => {
			if (settled) return;
			turns++;
			setImmediate(spin);
		};
		const pending = readConversationCheckpointOffThread(state.dir, state.id, digest);
		setImmediate(spin);
		const checkpoint = await pending.finally(() => {
			settled = true;
		});
		expect(checkpoint.steps).toBe(66);
		expect(turns).toBeGreaterThan(1);
		// The in-thread store records an identical fingerprint for the same transcript state.
		readConversationCheckpoint(state.dir, state.id, digest);
		const records = readFileSync(`${state.file}.checkpoints`, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(records).toHaveLength(2);
		expect(records[0]).toEqual(records[1]);
	});
});

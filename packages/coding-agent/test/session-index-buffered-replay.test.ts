import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type BufferedSessionRecap,
	closeSessionIndex,
	recordSessionRecap,
	recordSessionRecapsStrict,
	salvageSessionIndex,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, getHistoryDbPath, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

// Invariants: source identities survive reopening and salvage; repeated delivery
// never duplicates a record, but equal content from distinct records is retained.
// Migration preserves old rows, and a failed SQL batch never commits a prefix.
const legacySchema = `
CREATE TABLE session_titles (
	session_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE TABLE session_recaps (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	recap TEXT NOT NULL,
	created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
`;

interface StoredRecap {
	recordId: string | null;
	recap: string;
	createdAt: number;
}

function storedRecaps(): StoredRecap[] {
	using db = new Database(getHistoryDbPath(), { readonly: true });
	return db
		.query<StoredRecap, []>(
			"SELECT record_id AS recordId, recap, created_at AS createdAt FROM session_recaps ORDER BY id",
		)
		.all();
}

function buffered(recap: string): BufferedSessionRecap {
	return { id: randomUUID(), recap };
}

describe("buffered recap source identity", () => {
	let root: TempDir;
	let cwd: string;
	let originalAgentDir: string;
	let originalAgentDirEnv: string | undefined;

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		closeSessionIndex();
		root = TempDir.createSync("@pi-session-index-replay-");
		cwd = path.join(root.path(), "project");
		setAgentDir(path.join(root.path(), "agent"));
		fs.mkdirSync(path.dirname(getHistoryDbPath()), { recursive: true });
	});

	afterEach(async () => {
		closeSessionIndex();
		setAgentDir(originalAgentDir);
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
		await root.remove();
	});

	it("retains distinct equal-text records while replaying overlapping batches across reopen only once", () => {
		const first = buffered("Reviewed the pending changes; ready to continue. 已保存。");
		const second = buffered(first.recap);
		recordSessionRecapsStrict("session-replay", cwd, [first]);
		closeSessionIndex();
		recordSessionRecapsStrict("session-replay", cwd, [first, second]);
		closeSessionIndex();
		recordSessionRecapsStrict("session-replay", cwd, [first, second]);

		expect(storedRecaps().map(row => ({ recordId: row.recordId, recap: row.recap }))).toEqual([
			{ recordId: first.id, recap: first.recap },
			{ recordId: second.id, recap: second.recap },
		]);
	});

	it("opens the legacy schema additively without merging equal-text rows or changing unrelated tables", () => {
		const recap = "The session is waiting for the next instruction.";
		{
			using db = new Database(getHistoryDbPath());
			db.run(legacySchema);
			db.run("PRAGMA user_version = 47");
			db.run("CREATE TABLE unrelated_state (value TEXT NOT NULL)");
			db.run("INSERT INTO unrelated_state VALUES ('keep this state')");
			db.run("INSERT INTO session_titles (session_id, title, updated_at) VALUES ('legacy', 'Keep this title', 123)");
			using insert = db.prepare(
				"INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?, ?, ?, ?)",
			);
			insert.run("legacy", cwd, recap, 100);
			insert.run("legacy", cwd, recap, 101);
		}
		const current = buffered(recap);
		recordSessionRecapsStrict("legacy", cwd, [current]);
		recordSessionRecapsStrict("legacy", cwd, [current]);
		recordSessionRecap("legacy", cwd, recap);
		recordSessionRecap("legacy", cwd, recap);

		const rows = storedRecaps();
		expect(rows.map(row => row.recordId)).toEqual([null, null, current.id, null, null]);
		expect(rows.map(row => row.recap)).toEqual(Array(5).fill(recap));
		expect(rows.slice(0, 2).map(row => row.createdAt)).toEqual([100, 101]);
		using db = new Database(getHistoryDbPath(), { readonly: true });
		expect(db.query("SELECT title, updated_at FROM session_titles WHERE session_id = 'legacy'").get()).toEqual({
			title: "Keep this title",
			updated_at: 123,
		});
		expect(db.query("SELECT value FROM unrelated_state").all()).toEqual([{ value: "keep this state" }]);
		expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 47 });
	});

	it("rolls back every new record in a batch on a real SQLite write failure and permits a complete retry", () => {
		const committed = buffered("The previous batch was committed.");
		const pending = buffered("This record must not survive a failed batch prefix.");
		const rejected = buffered("This record encounters a real SQLite constraint failure.");
		recordSessionRecapsStrict("session-atomic", cwd, [committed]);
		{
			using db = new Database(getHistoryDbPath());
			db.run(`
CREATE TRIGGER reject_recap BEFORE INSERT ON session_recaps
WHEN NEW.recap = 'This record encounters a real SQLite constraint failure.'
BEGIN SELECT RAISE(ABORT, 'recap write rejected'); END;
			`);
		}

		expect(() => recordSessionRecapsStrict("session-atomic", cwd, [committed, pending, rejected])).toThrow(
			"recap write rejected",
		);
		expect(storedRecaps().map(row => row.recordId)).toEqual([committed.id]);
		{
			using db = new Database(getHistoryDbPath());
			db.run("DROP TRIGGER reject_recap");
		}
		recordSessionRecapsStrict("session-atomic", cwd, [committed, pending, rejected]);
		expect(storedRecaps().map(row => row.recordId)).toEqual([committed.id, pending.id, rejected.id]);
	});

	it("preserves salvaged source IDs so retries and an already-published record cannot duplicate equal-text recaps", () => {
		const first = buffered("Recovered the pending session work.");
		const second = buffered(first.recap);
		recordSessionRecapsStrict("session-recovery", cwd, [first, second]);
		recordSessionRecap("session-recovery", cwd, first.recap);
		recordSessionRecap("session-recovery", cwd, first.recap);
		const sourcePath = getHistoryDbPath();
		const sourceRows = storedRecaps();
		closeSessionIndex();

		using source = new Database(sourcePath, { readonly: true });
		setAgentDir(path.join(root.path(), "replacement"));
		fs.mkdirSync(path.dirname(getHistoryDbPath()), { recursive: true });
		recordSessionRecapsStrict("session-recovery", cwd, [first]);
		closeSessionIndex();
		{
			using target = new Database(getHistoryDbPath());
			expect(salvageSessionIndex(source, target)).toEqual({ titles: 0, recaps: 3 });
		}
		recordSessionRecapsStrict("session-recovery", cwd, [first, second]);
		expect(storedRecaps().map(row => ({ recordId: row.recordId, recap: row.recap }))).toEqual(
			sourceRows.map(row => ({ recordId: row.recordId, recap: row.recap })),
		);
		expect(
			storedRecaps()
				.slice(1)
				.map(row => row.createdAt),
		).toEqual(sourceRows.slice(1).map(row => row.createdAt));
	});

	it("salvages old stores without a source-ID column and preserves both equal-text legacy records", () => {
		using source = new Database(path.join(root.path(), "legacy-history.db"));
		source.run(legacySchema);
		source.run(
			"INSERT INTO session_titles (session_id, title, updated_at) VALUES ('legacy', 'Recovered title', 200)",
		);
		{
			using insert = source.prepare(
				"INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?, ?, ?, ?)",
			);
			insert.run("legacy", cwd, "Previously journaled work.", 201);
			insert.run("legacy", cwd, "Previously journaled work.", 202);
		}
		{
			using target = new Database(getHistoryDbPath());
			// Recovery also supports a replacement whose index still has the old schema.
			target.run(legacySchema);
			expect(salvageSessionIndex(source, target)).toEqual({ titles: 1, recaps: 2 });
		}
		const current = buffered("Previously journaled work.");
		recordSessionRecapsStrict("legacy", cwd, [current]);
		recordSessionRecapsStrict("legacy", cwd, [current]);
		expect(storedRecaps().slice(0, 2)).toEqual([
			{ recordId: null, recap: current.recap, createdAt: 201 },
			{ recordId: null, recap: current.recap, createdAt: 202 },
		]);
		expect(storedRecaps().map(row => row.recordId)).toEqual([null, null, current.id]);
		using target = new Database(getHistoryDbPath(), { readonly: true });
		expect(target.query("SELECT title, updated_at FROM session_titles WHERE session_id = 'legacy'").get()).toEqual({
			title: "Recovered title",
			updated_at: 200,
		});
	});
});

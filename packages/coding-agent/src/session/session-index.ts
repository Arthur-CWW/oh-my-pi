/**
 * Per-session index tables in history.db, keyed by session id:
 *
 * - `session_titles`: session id → display title, written whenever a title is
 *   created or renamed ({@link SessionManager.setSessionName}) and backfilled by
 *   the recent-session fallback scan and the resume picker's full scan. Lets the
 *   welcome "Recent sessions" list resolve names from a stat + lookup, and the
 *   resume picker show its rows before reading any session file, instead of
 *   content-scanning every session file in the project directory (seconds on
 *   dirs with thousands of sessions). A title has no life beyond its session;
 *   `omp gc` drops rows of archived sessions.
 * - `session_recaps`: append-only journal of idle recaps
 *   ({@link SessionManager.recordRecap}). Recaps are side-channel output that
 *   never enters the session JSONL or LLM context; this table is their only
 *   durable record. `omp gc` drops rows of archived sessions.
 *
 * Holds its own lazily-opened connection instead of {@link HistoryStorage}'s
 * path-pinned singleton: the db path is re-resolved on every call so
 * `setAgentDir`/profile switches (and test isolation) transparently reopen
 * against the right file. Never versions the db — `PRAGMA user_version` is
 * owned by HistoryStorage's rebuild pass, which drops only its own tables.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	isSqliteBusyError,
	readSalvageableRows,
	sqliteFileIdentity,
	type SqliteFileIdentity,
} from "@oh-my-pi/pi-utils";
import { getHistoryDbPath } from "@oh-my-pi/pi-utils/dirs";
import { getDbBusyTimeoutMs, isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";

const SESSION_INDEX_DDL = `
CREATE TABLE IF NOT EXISTS session_titles (
	session_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE TABLE IF NOT EXISTS session_recaps (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	recap TEXT NOT NULL,
	record_id TEXT,
	created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE INDEX IF NOT EXISTS idx_session_recaps_session ON session_recaps(session_id, created_at);
`;

function sessionRecapsHaveRecordIds(db: Database): boolean {
	using statement = db.prepare("PRAGMA table_info(session_recaps)");
	return (statement.all() as Array<{ name: string }>).some(column => column.name === "record_id");
}

function ensureSessionIndexSchema(db: Database): void {
	db.run(SESSION_INDEX_DDL);
	using recordIndex = db.prepare(
		"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_recaps_record' AND tbl_name = 'session_recaps'",
	);
	// Reopened workers need no migration write transaction once the additive schema is installed.
	if (sessionRecapsHaveRecordIds(db) && recordIndex.get()) return;
	// Serialize schema inspection and migration across independently opening workers.
	db.transaction(() => {
		// Recheck after taking the write lock: another opener may have just migrated.
		if (!sessionRecapsHaveRecordIds(db)) db.run("ALTER TABLE session_recaps ADD COLUMN record_id TEXT");
		// Legacy/unbuffered rows keep NULL identities and remain separate, even with identical content.
		db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_session_recaps_record ON session_recaps(session_id, record_id)");
	}).immediate();
}

interface SessionIndexHandle {
	dbPath: string;
	/** Identity of the file this handle is attached to; the path alone does not identify it after a quarantine. */
	identity: SqliteFileIdentity;
	db: Database;
	upsertTitle: Statement;
	selectTitle: Statement;
	insertRecap: Statement;
}

let handle: SessionIndexHandle | undefined;
/** Db path whose open failed; skip retries (and log spam) until the path changes. */
let failedPath: string | undefined;

function closeHandle(): void {
	if (!handle) return;
	try {
		handle.upsertTitle.finalize();
		handle.selectTitle.finalize();
		handle.insertRecap.finalize();
		handle.db.close();
	} catch {}
	handle = undefined;
}

function openSessionIndex(): SessionIndexHandle | undefined {
	// A test run never writes the user's history.db: under the test runner the
	// index opens only an agent dir the test chose (`setAgentDir` exports
	// PI_CODING_AGENT_DIR). Otherwise every test naming a file-backed session
	// leaves a title row behind in the real index.
	if (isBunTestRuntime() && !process.env.PI_CODING_AGENT_DIR) return undefined;
	const dbPath = getHistoryDbPath();
	// A quarantined history.db is unlinked and recreated at the same path, so
	// the path alone still matches a handle pinned to the dead inode. Reopen
	// unless the file behind the path is still the one this handle was opened
	// on. An `undefined` identity means the stat itself failed: no conclusion
	// is safe there, so treat the handle as stale.
	if (handle?.dbPath === dbPath) {
		const identity = sqliteFileIdentity(dbPath);
		if (identity !== undefined && identity === handle.identity) return handle;
	}

	if (failedPath === dbPath) return undefined;
	closeHandle();
	try {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		// Install the busy handler BEFORE any lock-taking statement (see #2421).
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		db.run("PRAGMA journal_mode=WAL;\nPRAGMA synchronous=NORMAL;");
		ensureSessionIndexSchema(db);
		handle = {
			dbPath,
			identity: sqliteFileIdentity(dbPath),
			db,
			upsertTitle: db.prepare(`
INSERT INTO session_titles (session_id, title, updated_at)
VALUES (?, ?, CAST(strftime('%s','now') AS INTEGER))
ON CONFLICT(session_id) DO UPDATE SET
	title = excluded.title,
	updated_at = excluded.updated_at
			`),
			selectTitle: db.prepare("SELECT title FROM session_titles WHERE session_id = ? AND typeof(title) = 'text'"),
			insertRecap: db.prepare(`
INSERT INTO session_recaps (session_id, cwd, recap, record_id) VALUES (?, ?, ?, ?)
ON CONFLICT(session_id, record_id) DO NOTHING
			`),
		};
		failedPath = undefined;
		return handle;
	} catch (error) {
		// A busy store is transient (a peer process holds the lock), so it must
		// not latch the path as unusable for the rest of the session.
		if (isSqliteBusyError(error)) return undefined;
		failedPath = dbPath;
		logger.warn("Session index unavailable", { dbPath, error: String(error) });
		return undefined;
	}
}

/**
 * Record (or replace) the indexed title for a session id. Best-effort: index
 * failures must never break a rename, so errors are logged and swallowed.
 */
export function recordSessionTitle(sessionId: string, title: string): void {
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.upsertTitle.run(sessionId, title);
	} catch (error) {
		logger.debug("Session title index write failed", { sessionId, error: String(error) });
	}
}

/**
 * Record (or replace) many indexed titles in one transaction, so a picker
 * scan backfilling thousands of sessions pays one commit instead of one per
 * row. Best-effort like {@link recordSessionTitle}.
 */
export function recordSessionTitles(titles: ReadonlyMap<string, string>): void {
	if (titles.size === 0) return;
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.db.transaction(() => {
			for (const [sessionId, title] of titles) index.upsertTitle.run(sessionId, title);
		})();
	} catch (error) {
		logger.debug("Session title index write failed", { count: titles.size, error: String(error) });
	}
}

/**
 * Every indexed title by session id, in one query: the resume picker
 * pre-populates its rows from it before any session file is read. Empty when
 * the index is unavailable or unreadable.
 */
export function listSessionTitles(): Map<string, string> {
	const titles = new Map<string, string>();
	const index = openSessionIndex();
	if (!index) return titles;
	try {
		// A damaged page can decode foreign bytes into these columns; never hand them to callers.
		using statement = index.db.prepare<{ session_id: string; title: string }, []>(
			"SELECT session_id, title FROM session_titles WHERE typeof(session_id) = 'text' AND typeof(title) = 'text'",
		);
		for (const row of statement.iterate()) titles.set(row.session_id, row.title);
	} catch (error) {
		logger.debug("Session title index read failed", { error: String(error) });
	}
	return titles;
}

/** Indexed title for a session id, or undefined when unindexed/unavailable. */
export function lookupSessionTitle(sessionId: string): string | undefined {
	const index = openSessionIndex();
	if (!index) return undefined;
	try {
		const row = index.selectTitle.get(sessionId) as { title: string } | null;
		return row?.title ?? undefined;
	} catch (error) {
		logger.debug("Session title index read failed", { sessionId, error: String(error) });
		return undefined;
	}
}

/**
 * Append an idle recap to the session's recap journal. Best-effort: a journal
 * failure must never disturb the recap display, so errors are logged and swallowed.
 */
export function recordSessionRecap(sessionId: string, cwd: string, recap: string): void {
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.insertRecap.run(sessionId, cwd, recap, null);
	} catch (error) {
		logger.debug("Session recap journal write failed", { sessionId, error: String(error) });
	}
}

/** Source identity is assigned once when buffering and retained until the worker's flush is acknowledged. */
export type BufferedSessionRecap = { id: string; recap: string };

/** Flush atomically; replayed identities are no-ops, but an unavailable journal or other write error still fails. */
export function recordSessionRecapsStrict(
	sessionId: string,
	cwd: string,
	recaps: readonly BufferedSessionRecap[],
): void {
	if (recaps.length === 0) return;
	const index = openSessionIndex();
	if (!index) throw new Error("Session recap journal unavailable");
	index.db.transaction(() => {
		for (const recap of recaps) index.insertRecap.run(sessionId, cwd, recap.recap, recap.id);
	})();
}

/** One journaled idle recap. */
export interface SessionRecap {
	sessionId: string;
	/** Working directory of the session that produced the recap. */
	cwd: string;
	recap: string;
	/** Unix seconds. */
	createdAt: number;
}

/** Narrows {@link listSessionRecaps}; omitted fields match everything. */
export interface SessionRecapQuery {
	/** Recaps of these sessions only; empty matches nothing. */
	sessionIds?: readonly string[];
	/** Recaps produced in this exact working directory. */
	cwd?: string;
	/** Maximum rows returned. */
	limit?: number;
}

interface SessionRecapRow {
	session_id: string;
	cwd: string;
	recap: string;
	created_at: number;
}

/**
 * Journaled recaps matching `query`, newest first. Best-effort like the
 * writers: an unavailable index or failed read yields an empty list.
 */
export function listSessionRecaps(query: SessionRecapQuery = {}): SessionRecap[] {
	if (query.sessionIds?.length === 0) return [];
	const index = openSessionIndex();
	if (!index) return [];
	// A damaged page can decode foreign bytes into these columns; never hand them to callers.
	const where = ["typeof(recap) = 'text'", "typeof(cwd) = 'text'", "typeof(created_at) = 'integer'"];
	const params: SQLQueryBindings[] = [];
	if (query.sessionIds) {
		where.push(`session_id IN (${query.sessionIds.map(() => "?").join(", ")})`);
		params.push(...query.sessionIds);
	}
	if (query.cwd !== undefined) {
		where.push("cwd = ?");
		params.push(query.cwd);
	}
	let sql = "SELECT session_id, cwd, recap, created_at FROM session_recaps";
	if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
	sql += " ORDER BY created_at DESC, id DESC";
	if (query.limit !== undefined) {
		sql += " LIMIT ?";
		params.push(query.limit);
	}
	try {
		// Ad-hoc SQL (the IN list varies), so prepare and finalize per call
		// instead of growing the connection's statement cache.
		using statement = index.db.prepare(sql);
		return (statement.all(...params) as SessionRecapRow[]).map(row => ({
			sessionId: row.session_id,
			cwd: row.cwd,
			recap: row.recap,
			createdAt: row.created_at,
		}));
	} catch (error) {
		logger.debug("Session recap journal read failed", { error: String(error) });
		return [];
	}
}

/** Closes the cached connection; the next call reopens it. History recovery closes it so Windows can replace history.db. */
export function closeSessionIndex(): void {
	closeHandle();
	failedPath = undefined;
}

interface SalvagedTitle {
	session_id: unknown;
	title: unknown;
	updated_at: unknown;
}

interface SalvagedRecap {
	session_id: unknown;
	cwd: unknown;
	recap: unknown;
	created_at: unknown;
	record_id?: unknown;
}

function readSalvageable<T extends object>(source: Database, table: string, columns: string): T[] {
	try {
		return readSalvageableRows<T>(source, table, columns);
	} catch (error) {
		logger.warn("Session index salvage could not read table", { table, error: String(error) });
		return [];
	}
}

/**
 * Copies the readable titles and recaps of a quarantined history.db into the
 * replacement `target`. Buffered recap identities survive recovery so a worker
 * retry cannot append them again; older rows without identities append as-is.
 * A title already rewritten in the replacement keeps the newer value.
 */
export function salvageSessionIndex(source: Database, target: Database): { titles: number; recaps: number } {
	ensureSessionIndexSchema(target);
	const titles = readSalvageable<SalvagedTitle>(source, "session_titles", "session_id, title, updated_at").filter(
		row =>
			typeof row.session_id === "string" && typeof row.title === "string" && Number.isSafeInteger(row.updated_at),
	);
	// Selecting all columns retains optional source identities without requiring them in older stores.
	const recaps = readSalvageable<SalvagedRecap>(source, "session_recaps", "*").filter(
		row =>
			typeof row.session_id === "string" &&
			typeof row.cwd === "string" &&
			typeof row.recap === "string" &&
			Number.isSafeInteger(row.created_at),
	);
	using upsertTitle = target.prepare(`
INSERT INTO session_titles (session_id, title, updated_at) VALUES (?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
WHERE excluded.updated_at > session_titles.updated_at
	`);
	for (const row of titles) upsertTitle.run(row.session_id as string, row.title as string, row.updated_at as number);
	using insertRecap = target.prepare(
		`INSERT INTO session_recaps (session_id, cwd, recap, created_at, record_id) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(session_id, record_id) DO NOTHING`,
	);
	let insertedRecaps = 0;
	for (const row of recaps) {
		const result = insertRecap.run(
			row.session_id as string,
			row.cwd as string,
			row.recap as string,
			row.created_at as number,
			typeof row.record_id === "string" ? row.record_id : null,
		);
		insertedRecaps += result.changes;
	}
	return { titles: titles.length, recaps: insertedRecaps };
}

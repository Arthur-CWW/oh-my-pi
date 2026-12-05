import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { wordQuery } from "@oh-my-pi/pi-coding-agent/session/search-query";
import {
	closeTranscriptIndex,
	indexedMessageCounts,
	isTranscriptIndexFresh,
	syncTranscriptIndex,
	transcriptSessionIds,
} from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import {
	getConfigRootDir,
	getSessionsDir,
	getTranscriptIndexDbPath,
	removeSyncWithRetries,
	setAgentDir,
} from "@oh-my-pi/pi-utils";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let root: string;
let bucket: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcripts-"));
	setAgentDir(path.join(root, "agent"));
	closeTranscriptIndex();
	bucket = path.join(getSessionsDir(), "--proj--");
	fs.mkdirSync(bucket, { recursive: true });
});

afterEach(() => {
	closeTranscriptIndex();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
	removeSyncWithRetries(root);
});

function line(entry: unknown): string {
	return `${JSON.stringify(entry)}\n`;
}

function header(id: string): string {
	return line({ type: "session", version: 3, id, timestamp: "2024-01-01T00:00:00.000Z", cwd: "/proj" });
}

function message(role: string, content: unknown, provider?: string): Record<string, unknown> {
	return {
		type: "message",
		id: crypto.randomUUID().slice(0, 8),
		parentId: null,
		timestamp: "2024-01-01T00:00:01.000Z",
		message: { role, provider, content, timestamp: 1 },
	};
}

function sessionsMatching(query: string): string[] {
	const words = wordQuery(query);
	if (!words) throw new Error(`no words in ${query}`);
	return [...transcriptSessionIds(words, undefined)].sort();
}

it("indexes user and assistant text as session files grow, shrink, and vanish", async () => {
	const file = path.join(bucket, "2024-01-01T00-00-00-000Z_s1.jsonl");
	fs.writeFileSync(
		file,
		header("s1") +
			line(message("user", "deploy the widget")) +
			line(
				message("assistant", [
					{ type: "thinking", thinking: "hidden musing" },
					{ type: "text", text: "widget deployed" },
				]),
			) +
			line(message("toolResult", [{ type: "text", text: "tool noise" }])),
	);
	// Python-style spaced JSON is still a session.
	fs.writeFileSync(
		path.join(bucket, "2024-01-02T00-00-00-000Z_s2.jsonl"),
		'{"type": "session", "id": "s2", "cwd": "/proj"}\n{"type": "message", "message": {"role": "user", "content": "spaced widget"}}\n',
	);
	expect(isTranscriptIndexFresh(60_000)).toBe(false);
	expect((await syncTranscriptIndex()).outcome).toBe("synced");
	expect(isTranscriptIndexFresh(60_000)).toBe(true);
	expect(sessionsMatching("widget")).toEqual(["s1", "s2"]);
	expect(sessionsMatching("musing")).toEqual([]);
	expect(sessionsMatching("noise")).toEqual([]);
	// Message records count every role, tool results included, while the index is current for the file.
	const records = () => indexedMessageCounts([{ path: file, size: fs.statSync(file).size }]).get(file);
	expect(records()).toBe(3);

	// Appended lines index on the next sync; an unterminated last line waits for its newline.
	fs.appendFileSync(
		file,
		line(message("user", "rotate the keys")) +
			JSON.stringify(message("assistant", [{ type: "text", text: "gizmo" }])),
	);
	await syncTranscriptIndex();
	expect(sessionsMatching("rotate keys")).toEqual(["s1"]);
	expect(sessionsMatching("gizmo")).toEqual([]);
	expect(records()).toBeUndefined();
	fs.appendFileSync(file, "\n");
	await syncTranscriptIndex();
	expect(sessionsMatching("gizmo")).toEqual(["s1"]);
	expect(records()).toBe(5);

	// A shorter rewrite replaces everything indexed from the old content.
	fs.writeFileSync(file, header("s1") + line(message("user", "fresh start")));
	await syncTranscriptIndex();
	expect(sessionsMatching("deploy")).toEqual([]);
	expect(sessionsMatching("fresh")).toEqual(["s1"]);

	fs.rmSync(file);
	await syncTranscriptIndex();
	expect(sessionsMatching("fresh")).toEqual([]);
	expect(sessionsMatching("widget")).toEqual(["s2"]);
});

it("uses a separate database from old workers and rejects fresh timestamps on stale projections", async () => {
	const file = path.join(bucket, "2024-01-01T00-00-00-000Z_fresh.jsonl");
	fs.writeFileSync(file, header("fresh") + line(message("user", "version marker")));
	const dbPath = getTranscriptIndexDbPath();
	const legacyPath = path.join(path.dirname(dbPath), "transcripts.db");
	const legacy = await syncTranscriptIndex({ dbPath: legacyPath });
	expect(legacy.messages).toBe(1);
	expect(isTranscriptIndexFresh(60_000)).toBe(false);
	await syncTranscriptIndex();
	expect(isTranscriptIndexFresh(60_000)).toBe(true);
	using db = new Database(dbPath);
	db.run("UPDATE meta SET value = 1 WHERE key = 'projection_version'");
	expect(isTranscriptIndexFresh(60_000)).toBe(false);
	expect((await syncTranscriptIndex()).messages).toBe(1);
	expect(sessionsMatching("version marker")).toEqual(["fresh"]);
});

it("indexes Antigravity thinking, display cards, and raw ACP activity without counting it as turns", async () => {
	const file = path.join(bucket, "2024-01-01T00-00-00-000Z_agy.jsonl");
	fs.writeFileSync(
		file,
		header("agy") +
			line(
				message(
					"assistant",
					[
						{ type: "thinking", thinking: "reasoningmarker" },
						{
							type: "displayTool",
							name: "read",
							arguments: { path: "argumentmarker" },
							result: { content: [{ type: "text", text: "cardmarker" }] },
						},
					],
					"antigravity-cli",
				),
			) +
			line({ type: "custom_message", customType: "omp-agy-action", details: { result: "legacycardmarker" } }) +
			line({
				type: "custom",
				customType: "omp-agy-acp-update",
				data: { sessionUpdate: "plan", entries: ["planmarker"] },
			}) +
			line({ type: "custom", customType: "private", data: { text: "privatemarker" } }),
	);
	await syncTranscriptIndex();
	for (const term of ["reasoningmarker", "argumentmarker", "cardmarker", "legacycardmarker", "planmarker"]) {
		expect(sessionsMatching(term)).toEqual(["agy"]);
	}
	expect(sessionsMatching("privatemarker")).toEqual([]);
	expect(indexedMessageCounts([{ path: file, size: fs.statSync(file).size }]).get(file)).toBe(1);
});

import * as fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type BufferedSessionRecap, recordSessionRecapsStrict, recordSessionTitle } from "./session-index";
import { FileSessionStorage, sessionStagingPath, type SessionStorageIdentity } from "./session-storage";
import { AgentStorage, type ModelUsageRecord } from "./agent-storage";

interface FlushRequest {
	file: string;
	lines: string[];
	expectedSize: number | null;
	payloads: [string, string][];
	auxiliary: [string, string][];
	deletions: string[];
	draftFile?: string;
	sessionId: string;
	cwd: string;
	title?: string;
	recaps: BufferedSessionRecap[];
	modelUsage: [dbPath: string, records: ModelUsageRecord[]][];
}

/** Never silently replace an unrelated artifact; identical retries are harmless. */
async function copyPayloads(source: string, destination: string, draftFile?: string): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(source, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	await fs.mkdir(destination, { recursive: true });
	for (const entry of entries) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		if (entry.isDirectory()) await copyPayloads(from, to, draftFile);
		else if (entry.isFile()) {
			// Drafts are mutable: publish only the request's captured value/tombstone.
			if (to === draftFile) continue;
			const body = await fs.readFile(from);
			try {
				const old = await fs.readFile(to);
				if (!body.equals(old)) {
					throw new Error(`Buffered payload conflicts with durable file: ${to}`);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				// Publish only a complete payload, without replacing a racing writer.
				const staged = sessionStagingPath(to);
				try {
					await fs.copyFile(from, staged, fs.constants.COPYFILE_EXCL);
					await fs.link(staged, to);
				} finally {
					await fs.unlink(staged).catch(() => undefined);
				}
			}
		}
	}
}

if (!parentPort) throw new Error("persistence-flush-worker: missing parentPort");
const port = parentPort;
const inbox = consumeWorkerInbox();
const handle = async (message: unknown): Promise<void> => {
	let identity: SessionStorageIdentity | undefined;
	try {
		const request = message as FlushRequest;
		for (const [source, destination] of request.payloads) await copyPayloads(source, destination, request.draftFile);
		const storage = new FileSessionStorage();
		for (const [destination, content] of request.auxiliary) await storage.writeTextAtomic(destination, content);
		for (const destination of request.deletions) {
			try {
				await fs.unlink(destination);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		await storage.writeLinesAtomic(request.file, request.lines, {
			expectedSize: request.expectedSize,
			onCommit: committed => {
				identity = committed;
			},
		});
		if (request.title !== undefined) recordSessionTitle(request.sessionId, request.title);
		recordSessionRecapsStrict(request.sessionId, request.cwd, request.recaps);
		try {
			for (const [dbPath, records] of request.modelUsage) {
				const agentStorage = await AgentStorage.open(dbPath);
				agentStorage.recordModelUsageBatch(records);
			}
		} finally {
			AgentStorage.close();
		}
		port.postMessage({ identity });
	} catch (error) {
		port.postMessage({ error: error instanceof Error ? error.message : String(error), identity });
	} finally {
		port.close();
	}
};
if (inbox) inbox.bind(message => void handle(message));
else port.on("message", message => void handle(message));

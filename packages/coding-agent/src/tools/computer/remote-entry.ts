import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ComputerWorkerInbound, ComputerWorkerOutbound } from "./protocol";
import { spawnComputerWorker } from "./supervisor";
import { computerWireMessages, MAX_COMPUTER_CAPTURE_BYTES, MAX_COMPUTER_WIRE_BYTES } from "./remote-wire";

// Fixed native AppleScript dialog; the reason is argv data, never executable source.
// No activate, synthetic foreground event, or clipboard operation is performed.
const APPROVAL_SCRIPT = `on run argv
try
set answer to display dialog ("OMP requests foreground computer control on this Mac. Only approve the current task.\\n\\n" & item 1 of argv) with title "OMP Computer Control" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" giving up after 60
if gave up of answer then return "deny"
if button returned of answer is "Allow" then return "allow"
on error
return "deny"
end try
return "deny"
end run`;

/** Hidden Mac user-session entrypoint: SSH stdio only, never a daemon/listener. */
export async function runRemoteComputerHelper(): Promise<void> {
	if (process.platform !== "darwin") throw new Error("The remote computer helper requires macOS");
	const captureDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-computer-helper-"));
	// Give this helper's native worker private screenshot storage, including failed runs.
	const previousTmpdir = process.env.TMPDIR;
	process.env.TMPDIR = captureDirectory;
	const worker = spawnComputerWorker();
	const prompts = new Map<string, { runId: string; cancel(): void }>();
	let closed = false;
	let stopping = false;
	let shutdown: Promise<void> | undefined;
	const workerClosed = Promise.withResolvers<void>();
	let outgoing = Promise.resolve();
	const cancelPrompts = (runId?: string): void => {
		for (const [id, prompt] of prompts) {
			if (runId !== undefined && prompt.runId !== runId) continue;
			prompts.delete(id);
			prompt.cancel();
			worker.send({ type: "tool-reply", id, reply: { ok: true, value: false } });
		}
	};
	const close = (): Promise<void> => {
		if (shutdown) return shutdown;
		stopping = true;
		shutdown = (async () => {
			cancelPrompts();
			worker.send({ type: "revoke-control", id: "remote-helper-shutdown" });
			worker.send({ type: "close" });
			const timeout = setTimeout(() => workerClosed.resolve(), 1200);
			try {
				await workerClosed.promise;
			} finally {
				clearTimeout(timeout);
				closed = true;
				await worker.terminate();
			}
		})();
		return shutdown;
	};
	const writeMessage = async (message: ComputerWorkerOutbound): Promise<void> => {
		const captures: Array<{ path: string; data: string }> = [];
		let wireBytes = Buffer.byteLength(JSON.stringify(message));
		if (wireBytes > MAX_COMPUTER_WIRE_BYTES) throw new Error("Computer output exceeds wire limit");
		if (message.type === "result") cancelPrompts(message.id);
		if (message.type === "result" && message.ok) {
			for (const screenshot of message.payload.screenshots) {
				const filePath = path.resolve(screenshot.path);
				if (
					path.dirname(filePath) !== path.resolve(captureDirectory) ||
					!/^omp-computer-[\w-]+\.png$/.test(path.basename(filePath))
				)
					throw new Error("Invalid screenshot path from worker");
				const file = await fs.open(filePath, "r");
				try {
					const stat = await file.stat();
					if (!stat.isFile() || stat.size > MAX_COMPUTER_CAPTURE_BYTES)
						throw new Error("Computer capture exceeds wire limit");
					wireBytes += Math.ceil(stat.size / 3) * 4 + Buffer.byteLength(screenshot.path) + 64;
					if (wireBytes > MAX_COMPUTER_WIRE_BYTES) throw new Error("Computer output exceeds wire limit");
					const bytes = Buffer.alloc(stat.size);
					let offset = 0;
					while (offset < bytes.length) {
						const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
						if (!bytesRead) throw new Error("Computer capture ended early");
						offset += bytesRead;
					}
					captures.push({ path: screenshot.path, data: bytes.toString("base64") });
				} finally {
					await file.close();
					await fs.unlink(filePath).catch(() => {});
				}
			}
		}
		const encoded = JSON.stringify({ message, ...(captures.length ? { captures } : {}) });
		if (Buffer.byteLength(encoded) > MAX_COMPUTER_WIRE_BYTES) throw new Error("Computer output exceeds wire limit");
		await new Promise<void>((resolveWrite, reject) =>
			process.stdout.write(`${encoded}\n`, error => (error ? reject(error) : resolveWrite())),
		);
	};
	worker.onMessage(message => {
		if (closed) return;
		if (message.type === "closed") workerClosed.resolve();
		if (message.type === "control-request") {
			if (stopping) {
				worker.send({ type: "tool-reply", id: message.id, reply: { ok: true, value: false } });
				return;
			}
			const child = Bun.spawn(["/usr/bin/osascript", "-e", APPROVAL_SCRIPT, "--", message.reason.slice(0, 4000)], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
			const request = { runId: message.runId, cancel: () => child.kill("SIGKILL") };
			prompts.set(message.id, request);
			const timeout = setTimeout(request.cancel, 65_000);
			void (async () => {
				let approved = false;
				try {
					let answer = "";
					for await (const chunk of child.stdout) {
						answer += Buffer.from(chunk).toString();
						if (answer.length > 128) {
							child.kill("SIGKILL");
							break;
						}
					}
					approved = (await child.exited) === 0 && answer.trim() === "allow";
				} finally {
					clearTimeout(timeout);
					if (!closed && prompts.get(message.id) === request) {
						prompts.delete(message.id);
						worker.send({ type: "tool-reply", id: message.id, reply: { ok: true, value: approved } });
					}
				}
			})().catch(() => {});
			return;
		}
		outgoing = outgoing.then(() => writeMessage(message));
		void outgoing.catch(async error => {
			console.error(String(error));
			await close();
			process.stdin.destroy();
		});
	});
	worker.onError(error => {
		console.error(error.message);
		void close();
		process.stdin.destroy();
	});
	const stop = (): void => {
		void close();
		process.stdin.destroy();
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	try {
		for await (const raw of computerWireMessages(process.stdin)) {
			const message = raw as ComputerWorkerInbound;
			if (!message || typeof message.type !== "string") throw new Error("Invalid computer helper request");
			if (message.type === "tool-reply" && message.id.startsWith("computer-control-")) continue;
			if (message.type === "close") {
				await close();
				break;
			}
			if (message.type === "abort") cancelPrompts(message.id);
			if (message.type === "revoke-control") cancelPrompts();
			if (message.type === "run" || message.type === "capabilities") message.session.cwd = os.homedir();
			worker.send(message);
			if (stopping) break;
		}
		await outgoing;
	} finally {
		await close();
		await outgoing.catch(() => {});
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
		if (previousTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmpdir;
		await fs.rm(captureDirectory, { recursive: true, force: true });
	}
}

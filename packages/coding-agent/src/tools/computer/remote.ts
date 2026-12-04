import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { COMPUTER_REMOTE_ARG } from "../../cli/worker-selectors";
import type { ComputerWorkerInbound, ComputerWorkerOutbound } from "./protocol";
import type { ComputerWorkerHandle } from "./supervisor";
import { computerWireMessages, MAX_COMPUTER_CAPTURE_BYTES, MAX_COMPUTER_WIRE_BYTES } from "./remote-wire";

function quote(value: string): string {
	if (value.includes("\0") || value.includes("\n") || value.includes("\r"))
		throw new Error("Invalid computer remote command argument");
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** SSH owns the helper's lifetime; no network listener or remote tool executor is exposed. */
export function spawnRemoteComputerWorker(host: string, command: string[], socket = ""): ComputerWorkerHandle {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(host)) throw new Error("computer.remoteHost must be an SSH host alias");
	if (!socket && (!command.length || command.some(value => typeof value !== "string" || !value)))
		throw new Error("computer.remoteCommand must contain an executable");
	if (
		socket &&
		(!path.posix.isAbsolute(socket) || socket.includes("\0") || socket.includes("\n") || socket.includes("\r"))
	)
		throw new Error("computer.remoteSocket must be an absolute Mac Unix socket path");
	const remote = (socket ? ["/usr/bin/nc", "-U", socket] : [...command, COMPUTER_REMOTE_ARG]).map(quote).join(" ");
	const child = Bun.spawn(
		[
			"ssh",
			"-T",
			"-oBatchMode=yes",
			"-oConnectTimeout=10",
			"-oServerAliveInterval=15",
			"-oServerAliveCountMax=2",
			"--",
			host,
			remote,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const listeners = new Set<(message: ComputerWorkerOutbound) => void>();
	const errors = new Set<(error: Error) => void>();
	const replacements = new Map<string, string>();
	let stopped = false;
	let closing = false;
	let stderr = "";
	let directory: Promise<string> | undefined;
	let failure: Error | undefined;
	const fail = (error: unknown): void => {
		if (stopped || failure || closing) return;
		failure = new Error(
			`Computer SSH backend ${host}: ${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ""}. Check batch SSH access and computer.remoteCommand on the Mac.`,
		);
		child.kill();
		for (const listener of errors) listener(failure);
	};
	const drainErrors = (async () => {
		for await (const bytes of child.stderr) stderr = (stderr + Buffer.from(bytes).toString("utf8")).slice(-8192);
	})();
	void child.exited.then(async code => {
		await drainErrors;
		fail(new Error(`helper exited (${code})`));
	});
	void (async () => {
		try {
			for await (const raw of computerWireMessages(child.stdout)) {
				if (stopped) break;
				const envelope = raw as {
					message: ComputerWorkerOutbound;
					captures?: Array<{ path: string; data: string }>;
				};
				const message = envelope.message;
				if (!message || typeof message.type !== "string" || message.type === "control-request")
					throw new Error("Invalid remote computer message (foreground approval must remain on Mac)");
				if (message.type === "result" && message.ok) {
					for (const capture of envelope.captures ?? []) {
						if (
							!message.payload.screenshots.some(item => item.path === capture.path) ||
							replacements.has(capture.path)
						)
							throw new Error("Unexpected remote capture");
						if (
							typeof capture.data !== "string" ||
							capture.data.length > Math.ceil(MAX_COMPUTER_CAPTURE_BYTES / 3) * 4
						)
							throw new Error("Remote capture exceeds limit");
						const bytes = Buffer.from(capture.data, "base64");
						if (bytes.length > MAX_COMPUTER_CAPTURE_BYTES) throw new Error("Remote capture exceeds limit");
						directory ??= fs.mkdtemp(path.join(os.tmpdir(), "omp-computer-ssh-"));
						const destination = path.join(await directory, `${crypto.randomUUID()}.png`);
						await Bun.write(destination, bytes);
						replacements.set(capture.path, destination);
					}
					if (message.payload.screenshots.some(item => !replacements.has(item.path)))
						throw new Error("Remote screenshot bytes missing");
				}
				// Rewrite paths in return values and emitted text too, including later runs.
				let encoded = JSON.stringify(message);
				for (const [from, to] of replacements)
					encoded = encoded.replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1));
				for (const listener of listeners) listener(JSON.parse(encoded) as ComputerWorkerOutbound);
			}
			await drainErrors;
			if (!stopped) fail(new Error("helper closed its output"));
		} catch (error) {
			fail(error);
		}
	})();
	return {
		send(message: ComputerWorkerInbound) {
			if (stopped || failure) throw failure ?? new Error(`Computer SSH backend ${host} is closed`);
			const encoded = JSON.stringify(message);
			if (Buffer.byteLength(encoded) > MAX_COMPUTER_WIRE_BYTES)
				throw new Error("Computer SSH request exceeds limit");
			if (message.type === "close") closing = true;
			child.stdin.write(`${encoded}\n`);
			void child.stdin.flush();
		},
		onMessage(handler) {
			listeners.add(handler);
			return () => {
				listeners.delete(handler);
			};
		},
		onError(handler) {
			errors.add(handler);
			if (failure) queueMicrotask(() => handler(failure!));
			return () => {
				errors.delete(handler);
			};
		},
		async terminate() {
			stopped = true;
			child.stdin.end();
			child.kill();
			await child.exited;
			// Delivered paths follow the local screenshot lifetime: they survive close().
		},
	};
}

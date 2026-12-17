import * as fs from "node:fs/promises";
import * as net from "node:net";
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

/** Byte stream to a computer helper's JSONL wire: SSH stdio, or a satellite socket on this host. */
interface ComputerWireTransport {
	readonly output: AsyncIterable<string | Uint8Array>;
	write(line: string): void;
	end(): void;
	kill(): void;
	/** Settles with a reason once the helper side is gone. */
	readonly exited: Promise<string>;
	/** Settles once diagnostics are complete (SSH stderr drained). */
	readonly drained: Promise<void>;
	diagnostics(): string;
}

function sshTransport(host: string, remote: string): ComputerWireTransport {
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
	let stderr = "";
	const drained = (async () => {
		for await (const bytes of child.stderr) stderr = (stderr + Buffer.from(bytes).toString("utf8")).slice(-8192);
	})();
	return {
		output: child.stdout,
		write(line) {
			child.stdin.write(line);
			void child.stdin.flush();
		},
		end: () => void child.stdin.end(),
		kill: () => child.kill(),
		exited: child.exited.then(code => `helper exited (${code})`),
		drained,
		diagnostics: () => stderr,
	};
}

/**
 * Same-host satellite: the helper runs under the satellite's GUI launcher, so macOS privacy grants
 * belong to that stable app rather than to this (possibly rebuilt) OMP binary.
 */
function socketTransport(socketPath: string): ComputerWireTransport {
	const socket = net.createConnection(socketPath);
	let lastError = "";
	socket.on("error", error => {
		lastError = error.message;
	});
	const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
	socket.once("close", () => onClose());
	return {
		output: socket,
		write: line => void socket.write(line),
		end: () => void socket.end(),
		kill: () => void socket.destroy(),
		exited: closed.then(() => "satellite socket closed"),
		drained: closed,
		diagnostics: () => lastError,
	};
}

/**
 * Remote: SSH owns the helper's lifetime. Without `host`, `socket` is a satellite on this host.
 * No network listener or remote tool executor is exposed either way.
 */
export function spawnRemoteComputerWorker(host: string, command: string[], socket = ""): ComputerWorkerHandle {
	if (host && !/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(host))
		throw new Error("computer.remoteHost must be an SSH host alias");
	if (!host && !socket) throw new Error("computer.remoteSocket is required without computer.remoteHost");
	if (!socket && (!command.length || command.some(value => typeof value !== "string" || !value)))
		throw new Error("computer.remoteCommand must contain an executable");
	if (
		socket &&
		(!path.posix.isAbsolute(socket) || socket.includes("\0") || socket.includes("\n") || socket.includes("\r"))
	)
		throw new Error("computer.remoteSocket must be an absolute Mac Unix socket path");
	const label = host ? `SSH backend ${host}` : `socket backend ${socket}`;
	const hint = host
		? "Check batch SSH access and computer.remoteCommand on the Mac."
		: "Check that the GUI-launched computer satellite (OMP Mac Bridge) is serving computer.remoteSocket.";
	const transport = host
		? sshTransport(
				host,
				(socket ? ["/usr/bin/nc", "-U", socket] : [...command, COMPUTER_REMOTE_ARG]).map(quote).join(" "),
			)
		: socketTransport(socket);
	const listeners = new Set<(message: ComputerWorkerOutbound) => void>();
	const errors = new Set<(error: Error) => void>();
	const replacements = new Map<string, string>();
	let stopped = false;
	let closing = false;
	let directory: Promise<string> | undefined;
	let failure: Error | undefined;
	const fail = (error: unknown): void => {
		if (stopped || failure || closing) return;
		const diagnostics = transport.diagnostics();
		failure = new Error(
			`Computer ${label}: ${error instanceof Error ? error.message : String(error)}${diagnostics ? `\n${diagnostics}` : ""}. ${hint}`,
		);
		transport.kill();
		for (const listener of errors) listener(failure);
	};
	void transport.exited.then(async reason => {
		await transport.drained;
		fail(new Error(reason));
	});
	void (async () => {
		try {
			for await (const raw of computerWireMessages(transport.output)) {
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
			await transport.drained;
			if (!stopped) fail(new Error("helper closed its output"));
		} catch (error) {
			fail(error);
		}
	})();
	return {
		send(message: ComputerWorkerInbound) {
			if (stopped || failure) throw failure ?? new Error(`Computer ${label} is closed`);
			const encoded = JSON.stringify(message);
			if (Buffer.byteLength(encoded) > MAX_COMPUTER_WIRE_BYTES)
				throw new Error(`Computer ${label} request exceeds limit`);
			if (message.type === "close") closing = true;
			transport.write(`${encoded}\n`);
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
			transport.end();
			transport.kill();
			await transport.exited;
			// Delivered paths follow the local screenshot lifetime: they survive close().
		},
	};
}

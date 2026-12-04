import type { Subprocess } from "bun";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { findFreeCdpPort, probeCdpResponse } from "./attach";

/** Remote endpoint identity; the actual connection is always a local SSH forward. */
export interface RemoteBrowserEndpoint {
	host: string;
	port: number;
}

export interface BrowserTunnel {
	url: string;
	close(): void;
	retain(): void;
	failure(): string | undefined;
}

export function remoteBrowserEndpoint(host: string, port: number): RemoteBrowserEndpoint {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(host)) {
		throw new ToolError(
			"browser.remoteHost must be an SSH config host alias (letters, digits, dot, underscore or hyphen), not a URL or SSH command.",
		);
	}
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new ToolError("browser.remotePort must be an integer from 1 to 65535.");
	}
	return { host, port };
}

/** Only forward a plain HTTP loopback relay origin; never turn this into arbitrary network access. */
export function remoteRelayPort(raw: string): number {
	const url = new URL(raw);
	if (
		url.protocol !== "http:" ||
		!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	) {
		throw new ToolError(
			"With browser.remoteHost, browser.relayUrl must be a plain HTTP loopback origin, for example http://127.0.0.1:9224.",
		);
	}
	return Number(url.port || 80);
}

/** No remote command, browser launch, agent forwarding, authentication prompt, or public listener. */
export async function openBrowserTunnel(remote: RemoteBrowserEndpoint, signal?: AbortSignal): Promise<BrowserTunnel> {
	if (signal?.aborted) throw signal.reason;
	const port = await findFreeCdpPort();
	if (signal?.aborted) throw signal.reason;
	let child: Subprocess;
	try {
		child = Bun.spawn(
			[
				"ssh",
				"-N",
				"-T",
				"-S",
				"none",
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=yes",
				"-o",
				"ExitOnForwardFailure=yes",
				"-o",
				"ConnectTimeout=10",
				"-o",
				"ServerAliveInterval=15",
				"-o",
				"ServerAliveCountMax=2",
				"-o",
				"ForwardAgent=no",
				"-o",
				"ForwardX11=no",
				"-o",
				"PermitLocalCommand=no",
				"-L",
				`127.0.0.1:${port}:127.0.0.1:${remote.port}`,
				remote.host,
			],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
	} catch (error) {
		throw new ToolError(
			`Cannot start browser SSH tunnel to ${remote.host}: ${String(error)}. Configure batch SSH access first.`,
		);
	}
	let stderr = "";
	void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
			stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
		}
	})().catch(() => undefined);
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		process.removeListener("exit", close);
		signal?.removeEventListener("abort", close);
		if (child.exitCode === null) child.kill("SIGKILL");
	};
	process.once("exit", close);
	signal?.addEventListener("abort", close, { once: true });
	void child.exited.then(() => {
		process.removeListener("exit", close);
		signal?.removeEventListener("abort", close);
	});
	return {
		url: `http://127.0.0.1:${port}`,
		close,
		retain: () => signal?.removeEventListener("abort", close),
		failure: () =>
			child.exitCode === null ? undefined : `SSH exited (${child.exitCode}): ${stderr.trim() || "no diagnostic"}`,
	};
}

/** Chrome/relay may advertise their Mac-side port. Never connect to that port on this host. */
export async function tunnelWebSocketEndpoint(url: string, signal?: AbortSignal): Promise<string> {
	const response = await probeCdpResponse(`${url}/json/version`, { timeoutMs: 5000, signal });
	if (response?.status !== 200)
		throw new ToolError("Remote browser did not return CDP discovery metadata through its SSH tunnel.");
	const version = JSON.parse(response.body);
	if (typeof version.webSocketDebuggerUrl !== "string")
		throw new ToolError("Remote browser discovery has no websocket endpoint.");
	const websocket = new URL(version.webSocketDebuggerUrl);
	if (websocket.protocol !== "ws:")
		throw new ToolError("Remote browser must advertise a plain CDP websocket endpoint.");
	websocket.host = new URL(url).host;
	return websocket.toString();
}

import { execFile } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { DesktopWindow } from "@oh-my-pi/pi-natives";

export interface ComputerContextOptions {
	/** Include a bounded `tern inspect --json` result (default true). */
	tern?: boolean;
}

export interface ComputerContextWindow {
	id: string;
	app: string;
	title: string;
	pid?: number;
	bounds: { x: number; y: number; width: number; height: number };
	focused: boolean;
	state: DesktopWindow["state"];
}

export type ComputerContextJson =
	| null
	| boolean
	| number
	| string
	| ComputerContextJson[]
	| { [key: string]: ComputerContextJson };
export type ComputerContextTern =
	| { status: "omitted" }
	| { status: "unavailable"; reason: "command-not-found" }
	| { status: "failed"; reason: "command-failed" | "invalid-json"; message: string }
	| { status: "available"; layout: ComputerContextJson; truncated: boolean };

export interface ComputerContextSnapshot {
	/** ISO 8601 timestamp of the window sample on the computer worker host. */
	timestamp: string;
	host: { platform: NodeJS.Platform; hostname: string };
	focusedWindow: ComputerContextWindow | null;
	windows: ComputerContextWindow[];
	windowsTruncated: boolean;
	recentFocus: {
		source: "sampled-on-context-call";
		/** Oldest first; observations, not a complete activity history. */
		changes: Array<{ timestamp: string; window: ComputerContextWindow | null }>;
	};
	tern: ComputerContextTern;
}

const MAX_WINDOWS = 48;
const MAX_FOCUS_CHANGES = 32;
const MAX_TEXT = 512;

function windowMetadata(window: DesktopWindow): ComputerContextWindow {
	return {
		id: window.id.slice(0, MAX_TEXT),
		app: window.app.slice(0, MAX_TEXT),
		title: window.title.slice(0, MAX_TEXT),
		pid: window.pid,
		bounds: { x: window.x, y: window.y, width: window.width, height: window.height },
		focused: window.focused,
		state: window.state,
	};
}

/** Bound the CLI's metadata tree independently of its input byte limit. No pane capture is requested. */
function boundedLayout(value: unknown): { layout: ComputerContextJson; truncated: boolean } {
	let nodes = 512;
	let characters = 16_384;
	let truncated = false;
	const visit = (item: unknown, depth: number): ComputerContextJson => {
		if (--nodes < 0 || depth > 10 || characters <= 0) {
			truncated = true;
			return null;
		}
		if (item === null || typeof item === "boolean" || typeof item === "number") return item;
		if (typeof item === "string") {
			const text = item.slice(0, Math.min(MAX_TEXT, characters));
			characters -= text.length;
			if (text.length < item.length) truncated = true;
			return text;
		}
		if (Array.isArray(item)) {
			const result: ComputerContextJson[] = [];
			for (const child of item) {
				if (result.length >= 48 || nodes <= 0 || characters <= 0) {
					truncated = true;
					break;
				}
				result.push(visit(child, depth + 1));
			}
			return result;
		}
		if (typeof item === "object") {
			const result: { [key: string]: ComputerContextJson } = Object.create(null);
			let count = 0;
			for (const [key, child] of Object.entries(item)) {
				if (++count > 32 || nodes <= 0 || characters <= 0) {
					truncated = true;
					break;
				}
				const boundedKey = key.slice(0, Math.min(MAX_TEXT, characters));
				characters -= boundedKey.length;
				if (boundedKey.length < key.length) truncated = true;
				result[boundedKey] = visit(child, depth + 1);
			}
			return result;
		}
		return null;
	};
	const layout = visit(value, 0);
	return { layout, truncated };
}

async function inspectTern(signal: AbortSignal): Promise<ComputerContextTern> {
	const executable = Bun.which("tern") ?? Bun.which(path.join(os.homedir(), ".local", "bin", "tern"));
	if (!executable) return { status: "unavailable", reason: "command-not-found" };
	// SSH launch environments can inherit an XDG socket while the Mac app uses its native support directory.
	const env =
		process.platform === "darwin" && process.env.TERN_DAEMON_SOCKET === undefined
			? {
					...process.env,
					TERN_DAEMON_SOCKET: path.join(os.homedir(), "Library", "Application Support", "Tern", "daemon.sock"),
				}
			: process.env;
	let stdout: string;
	try {
		stdout = await new Promise<string>((resolve, reject) => {
			execFile(
				executable,
				["inspect", "--json"],
				{ timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024, encoding: "utf8", signal, env },
				(error, output) => (error ? reject(error) : resolve(output)),
			);
		});
	} catch (error) {
		signal.throwIfAborted();
		return {
			status: "failed",
			reason: "command-failed",
			message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_TEXT),
		};
	}
	try {
		const parsed: unknown = JSON.parse(stdout);
		if (parsed === null || typeof parsed !== "object") throw new Error("expected an inspect JSON object or array");
		return { status: "available", ...boundedLayout(parsed) };
	} catch (error) {
		return {
			status: "failed",
			reason: "invalid-json",
			message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_TEXT),
		};
	}
}

/** Worker-lifetime, in-memory observations only: no polling, persistence, AX, capture, or input. */
export class ComputerContextSampler {
	readonly #changes: ComputerContextSnapshot["recentFocus"]["changes"] = [];
	#lastFocus: string | undefined;

	async snapshot(
		windows: DesktopWindow[],
		signal: AbortSignal,
		options: ComputerContextOptions = {},
	): Promise<ComputerContextSnapshot> {
		signal.throwIfAborted();
		const timestamp = new Date().toISOString();
		const focused = windows.find(window => window.focused);
		const focusedWindow = focused ? windowMetadata(focused) : null;
		const identity = JSON.stringify(
			focusedWindow ? [focusedWindow.id, focusedWindow.pid, focusedWindow.app, focusedWindow.title] : null,
		);
		if (identity !== this.#lastFocus) {
			this.#lastFocus = identity;
			this.#changes.push({ timestamp, window: focusedWindow });
			if (this.#changes.length > MAX_FOCUS_CHANGES) this.#changes.shift();
		}
		const tern = options.tern === false ? { status: "omitted" as const } : await inspectTern(signal);
		signal.throwIfAborted();
		return {
			timestamp,
			host: { platform: process.platform, hostname: os.hostname().slice(0, MAX_TEXT) },
			focusedWindow,
			windows: windows.slice(0, MAX_WINDOWS).map(windowMetadata),
			windowsTruncated: windows.length > MAX_WINDOWS,
			recentFocus: { source: "sampled-on-context-call", changes: structuredClone(this.#changes) },
			tern,
		};
	}
}

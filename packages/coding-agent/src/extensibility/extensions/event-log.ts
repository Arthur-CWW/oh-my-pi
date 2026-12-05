import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { Flag, is } from "@oh-my-pi/pi-ai/error";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import type { ExtensionAPI, ExtensionContext } from "./types";

type TurnOutcome = { _tag: "Ok" | NonNullable<AssistantMessage["providerFailure"]> };
type SessionIdentity = {
	sessionId: string;
	provider: string | null;
	model: string | null;
	account: string | null;
};
type Payload =
	| { type: "SessionStarted" | "SessionClosed" }
	| { type: "TurnFinished"; outcome: TurnOutcome }
	| { type: "ModelSwapped"; fromProvider: string | null; fromModel: string | null }
	| { type: "ToolFinished"; toolName: string; toolCallId: string; isError: boolean };

function outcome(message: AssistantMessage): TurnOutcome {
	if (message.providerFailure) return { _tag: message.providerFailure };
	const { stopReason, errorId, errorStatus } = message;
	if (stopReason !== "error" && stopReason !== "aborted") return { _tag: "Ok" };
	const status = errorStatus ?? errorId;
	if (is(errorId, Flag.Timeout) || status === 408 || status === 504) return { _tag: "TimedOut" };
	if (stopReason === "aborted" || is(errorId, Flag.Abort)) return { _tag: "Cancelled" };
	if (is(errorId, Flag.UsageLimit) || status === 429) return { _tag: "QuotaExceeded" };
	if (status === 403) return { _tag: "PermissionDenied" };
	if (is(errorId, Flag.AuthFailed) || status === 401) return { _tag: "AuthFailed" };
	return { _tag: "ProviderError" };
}

const pid = process.pid;
const host = os.hostname();
const fileName = `${host.replaceAll(/[^\w.-]/g, "_")}-${pid}.jsonl`;
const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
const release = isCompiledBinary()
	? process.env.OMP_EVENT_RELEASE || /^\/nix\/store\/[^/]+/.exec(process.execPath)?.[0] || process.execPath
	: process.env.OMP_DEV_REV || /^\/nix\/store\/[^/]+/.exec(import.meta.dir)?.[0] || import.meta.dir;
const root = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "omp", "events");
let startToken: Promise<string | null> | undefined;
let dayDir: { day: string; ready: Promise<unknown> } | undefined;

async function readStartToken(): Promise<string | null> {
	if (process.platform !== "linux") return null;
	try {
		const [boot, stat] = await Promise.all([
			Bun.file("/proc/sys/kernel/random/boot_id").text(),
			Bun.file("/proc/self/stat").text(),
		]);
		const ticks = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
		return ticks ? `${boot.trim()}:${ticks}` : null;
	} catch {
		return null;
	}
}

async function append(identity: SessionIdentity, payload: Payload): Promise<void> {
	try {
		const ts = new Date().toISOString();
		const day = ts.slice(0, 10);
		const dir = path.join(root, day);
		if (dayDir?.day !== day) {
			const ready = fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(error => {
				if (dayDir?.ready === ready) dayDir = undefined;
				throw error;
			});
			dayDir = { day, ready };
		}
		const [, processStartToken] = await Promise.all([dayDir.ready, (startToken ??= readStartToken())]);
		const line = JSON.stringify({
			ts,
			host,
			pid,
			processStartedAt,
			processStartToken,
			release,
			...identity,
			...payload,
		});
		await fs.appendFile(path.join(dir, fileName), `${line}\n`, { mode: 0o600 });
	} catch {
		// This is best-effort telemetry, never a prerequisite for running a turn.
	}
}

function identity(ctx: ExtensionContext, model: Model | undefined = ctx.model): SessionIdentity {
	const sessionId = ctx.sessionManager.getSessionId();
	const credential = model && ctx.modelRegistry.authStorage.sessions.sticky?.(model.provider, sessionId)?.credentialId;
	return {
		sessionId,
		provider: model?.provider ?? null,
		model: model?.id ?? null,
		account: credential === undefined ? null : String(credential),
	};
}

/** Built in so RPC, headless and restricted sessions do not depend on extension discovery. */
export function createEventLogExtension(pi: ExtensionAPI): void {
	let current: SessionIdentity | undefined;
	const start = async (next: SessionIdentity) => {
		if (current?.sessionId === next.sessionId) return;
		const previous = current;
		current = next;
		if (previous) await append(previous, { type: "SessionClosed" });
		await append(next, { type: "SessionStarted" });
	};
	pi.on("session_start", (_event, ctx) => start(identity(ctx)));
	pi.on("session_switch", (_event, ctx) => start(identity(ctx)));
	pi.on("model_change", async ({ model, previousModel }, ctx) => {
		const next = identity(ctx, model);
		await start(next);
		if (current?.provider === next.provider) next.account ??= current.account;
		current = next;
		await append(next, {
			type: "ModelSwapped",
			fromProvider: previousModel?.provider ?? null,
			fromModel: previousModel?.id ?? null,
		});
	});
	pi.on("turn_end", async ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const turn = identity(ctx);
		await start(turn);
		const account =
			message.providerAccount ?? (message.credentialId === undefined ? null : String(message.credentialId));
		const { provider, model } = message;
		if (current?.sessionId === turn.sessionId && current.provider === provider && account !== null) {
			current = { ...current, account };
		}
		await append(
			{ sessionId: turn.sessionId, provider, model, account },
			{ type: "TurnFinished", outcome: outcome(message) },
		);
	});
	pi.on("tool_execution_end", async ({ toolName, toolCallId, isError }, ctx) => {
		const toolIdentity = identity(ctx);
		await start(toolIdentity);
		if (current?.provider === toolIdentity.provider) toolIdentity.account ??= current.account;
		await append(toolIdentity, { type: "ToolFinished", toolName, toolCallId, isError });
	});
	pi.on("session_shutdown", async () => {
		if (!current) return;
		const last = current;
		current = undefined;
		await append(last, { type: "SessionClosed" });
	});
}

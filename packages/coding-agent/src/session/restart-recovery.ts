import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { SessionEntry } from "./session-entries";

export const RESTART_INTERRUPTION_ENTRY = "restart-interruption";
export const RESTART_INTERRUPTION_REVIEWED_ENTRY = "restart-interruption-reviewed";

const restartInterruption = type({
	turn: "boolean",
	children: type({ id: "string", sessionId: "string" }).array(),
});

export type RestartInterruption = typeof restartInterruption.infer;

export interface RestartInterruptions {
	pending?: RestartInterruption;
	children: Map<string, { sessionId: string; at: string }>;
}

export function readRestartInterruptions(branch: readonly SessionEntry[]): RestartInterruptions | undefined {
	let result: RestartInterruptions | undefined;
	let reviewed = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === RESTART_INTERRUPTION_REVIEWED_ENTRY) reviewed = true;
		if (entry.customType !== RESTART_INTERRUPTION_ENTRY || !restartInterruption.allows(entry.data)) continue;
		result ??= { pending: reviewed ? undefined : entry.data, children: new Map() };
		for (const child of entry.data.children) {
			if (!result.children.has(child.id))
				result.children.set(child.id, { sessionId: child.sessionId, at: entry.timestamp });
		}
	}
	return result;
}

export function formatRestartInterruption({ turn, children }: RestartInterruption): string {
	const interrupted: string[] = [];
	if (turn) interrupted.push("the main turn");
	if (children.length > 0) {
		const agents = children.length === 1 ? "subagent" : "subagents";
		interrupted.push(`${agents} ${children.map(child => child.id).join(", ")}`);
	}
	return `Restart interrupted ${interrupted.join(" and ")}. Partial output remains in the session transcripts.`;
}

const RECEIPT_ENV = "OMP_NATIVE_RESTART_RECEIPT";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// SessionManager mints UUIDv7; persisted journals from before that use UUIDv4.
// Intent, handoff and boot nonces are separate randomUUID() identities.
const SESSION_UUID = type("string.uuid");

/** Shared by every session in this process, and replaced only across process images. */
export const restartBootId = randomUUID();

export interface RestartRecoveryReceipt {
	intentId: string;
	sessionId: string;
	sessionFile?: string;
	handoffId: string;
	sourceBootId: string;
	recoveredBootId: string;
}

type RestartHandoff = Omit<RestartRecoveryReceipt, "recoveredBootId">;

// Capture once and remove immediately so unrelated subprocesses/subagents cannot
// inherit or replay an incoming receipt while the main session is initializing.
let inheritedHandoff = process.env[RECEIPT_ENV];
delete process.env[RECEIPT_ENV];

function isUuidV4(value: unknown): value is string {
	return typeof value === "string" && UUID_V4.test(value);
}

function isSessionId(value: unknown): value is string {
	return SESSION_UUID.allows(value) && (value[14] === "4" || value[14] === "7");
}

function isSessionFile(value: unknown): value is string {
	// SessionManager also supports explicitly named files; identity comes from
	// the journal, not a filename suffix. Keep this lexical and preserve exact
	// path equality without resolving symlinks or reading durable state.
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 4096 &&
		!value.includes("\0") &&
		path.isAbsolute(value) &&
		path.normalize(value) === value &&
		path.basename(value).length > 0
	);
}

/**
 * Called only at the actual exec/spawn boundary, after successful teardown and
 * output drain. Binding a restart intent alone must never install this envelope.
 * sessionFile, when supplied, is the caller's already-canonical session path;
 * this helper never resolves paths or reads durable state.
 */
export function createRestartHandoff(intentId: string, sessionId: string, sessionFile?: string): () => void {
	if (!isUuidV4(intentId) || !isSessionId(sessionId) || (sessionFile !== undefined && !isSessionFile(sessionFile))) {
		throw new Error("Invalid native restart handoff identity");
	}
	if (process.env[RECEIPT_ENV] !== undefined) throw new Error("Native restart handoff is already pending");
	const handoff: RestartHandoff = {
		intentId,
		sessionId,
		...(sessionFile !== undefined ? { sessionFile } : {}),
		handoffId: randomUUID(),
		sourceBootId: restartBootId,
	};
	const serialized = JSON.stringify(handoff);
	process.env[RECEIPT_ENV] = serialized;
	return () => {
		// Never erase a newer handoff. The source also calls rollback after spawn
		// copied its environment, so later children cannot inherit this receipt.
		if (process.env[RECEIPT_ENV] === serialized) delete process.env[RECEIPT_ENV];
	};
}

/**
 * Main-session-only, one-shot consumption of an incoming cross-image receipt.
 * Invalid/mismatched envelopes are discarded too. Consumption proves identity,
 * not readiness: expose the receipt only after the interactive host has fully
 * initialized its extension ingress. No durable completion marker is implied.
 */
export function consumeRestartRecovery(sessionId: string, sessionFile?: string): RestartRecoveryReceipt | undefined {
	const serialized = inheritedHandoff;
	inheritedHandoff = undefined;
	if (
		serialized === undefined ||
		serialized.length > 8192 ||
		!isSessionId(sessionId) ||
		(sessionFile !== undefined && !isSessionFile(sessionFile))
	)
		return undefined;
	let handoff: unknown;
	try {
		handoff = JSON.parse(serialized);
	} catch {
		return undefined;
	}
	if (typeof handoff !== "object" || handoff === null || Array.isArray(handoff)) return undefined;
	const candidate = handoff as Record<string, unknown>;
	if (
		!isUuidV4(candidate.intentId) ||
		!isSessionId(candidate.sessionId) ||
		candidate.sessionId !== sessionId ||
		!isUuidV4(candidate.handoffId) ||
		!isUuidV4(candidate.sourceBootId) ||
		candidate.sourceBootId === restartBootId ||
		candidate.sessionFile !== sessionFile ||
		(candidate.sessionFile !== undefined && !isSessionFile(candidate.sessionFile))
	) {
		return undefined;
	}
	return {
		intentId: candidate.intentId,
		sessionId: candidate.sessionId,
		...(candidate.sessionFile !== undefined ? { sessionFile: candidate.sessionFile as string } : {}),
		handoffId: candidate.handoffId,
		sourceBootId: candidate.sourceBootId,
		recoveredBootId: restartBootId,
	};
}

import type { IdleCompactionDecisionEventResult } from "../extensibility/shared-events";

/** Absolute idle-compaction deadline for a confirmed provider cache entry.
 * Use the cache warmer's resolved entry TTL, not a global inactivity timeout.
 */
export function getIdleCompactionDeadline(
	provider: string,
	ttlMs: number | undefined,
	lastRequestAt: number,
	nativeTouchedAt = lastRequestAt,
): number | undefined {
	// These providers do not have an idle-expiry compaction policy, even when
	// catalog metadata happens to include a finite prompt-cache lifetime.
	if (provider === "openai" || provider === "openai-codex") return undefined;
	if (
		ttlMs === undefined ||
		!Number.isFinite(ttlMs) ||
		ttlMs <= 0 ||
		!Number.isFinite(lastRequestAt) ||
		!Number.isFinite(nativeTouchedAt)
	) {
		return undefined;
	}
	// 5m -> 4m30s; 1h -> 54m; 72h -> 71h54m. Never sacrifice
	// hours of a known long-lived cache by clamping its retention to one hour.
	const effectiveTouch = Math.max(lastRequestAt, nativeTouchedAt);
	const deadline = effectiveTouch + ttlMs - Math.min(ttlMs * 0.1, 6 * 60_000);
	return Number.isFinite(deadline) ? deadline : undefined;
}

/** Consult only after extensions: an external keeper can prove a newer touch than native state knows. */
export function shouldSkipIdleCompaction(
	now: number,
	lastRequestAt: number,
	nativeTouchedAt: number,
	ttlMs: number,
	decision: IdleCompactionDecisionEventResult | undefined,
): boolean {
	if (decision?.skip === true) return true;
	if (typeof decision?.deferUntil === "number" && Number.isFinite(decision.deferUntil)) return false;
	return now >= Math.max(lastRequestAt, nativeTouchedAt) + ttlMs;
}

/** Invalid answers cannot erase an earlier accepted action or poison a timer. */
export function selectIdleCompactionDecision(
	accepted: IdleCompactionDecisionEventResult | undefined,
	candidate: IdleCompactionDecisionEventResult | undefined,
): IdleCompactionDecisionEventResult | undefined {
	if (accepted !== undefined) return accepted;
	if (candidate?.skip === true) return { skip: true };
	if (typeof candidate?.deferUntil === "number" && Number.isFinite(candidate.deferUntil)) {
		return { deferUntil: candidate.deferUntil };
	}
	return undefined;
}

interface IdleRequestMessage {
	role: string;
	provider?: string;
	model?: string;
	stopReason?: string;
	requestSnapshotId?: string;
	requestSnapshotAt?: number;
}

/** Bind to the latest successful real request, never a failed attempt or nearby clock sample. */
export function getIdleCompactionRequest(
	messages: readonly IdleRequestMessage[],
	provider: string,
	model: string,
	acceptedAt: number,
): { lastRequestAt: number; lastRequestSnapshotId?: string } {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant" || message.provider !== provider || message.model !== model) continue;
		if (message.stopReason !== "stop" && message.stopReason !== "length" && message.stopReason !== "toolUse")
			continue;
		if (
			typeof message.requestSnapshotId === "string" &&
			message.requestSnapshotId.length > 0 &&
			typeof message.requestSnapshotAt === "number" &&
			Number.isFinite(message.requestSnapshotAt)
		) {
			return { lastRequestAt: message.requestSnapshotAt, lastRequestSnapshotId: message.requestSnapshotId };
		}
		// A newer successful legacy request must not inherit an older snapshot ID.
		break;
	}
	return { lastRequestAt: acceptedAt };
}

/**
 * Write-rate gate for the per-turn prune passes.
 *
 * A prune blanks tool results in place and must persist through a whole-file
 * atomic rewrite (the session file has to match live context for fork/resume).
 * On a large transcript that rewrite costs the full file size every turn — a
 * 150 MB subagent transcript pruned on every turn sustained ~9 MB/s of disk
 * writes. The gate bounds the average rewrite rate to
 * {@link PRUNE_REWRITE_BYTES_PER_SECOND}: once a transcript is past
 * {@link PRUNE_REWRITE_GATE_MIN_BYTES}, a prune pass that lands sooner than
 * `transcriptBytes / PRUNE_REWRITE_BYTES_PER_SECOND` after the previous prune
 * rewrite is undone and deferred, unless it frees at least
 * {@link PRUNE_REWRITE_FORCE_TOKENS}.
 *
 * Deferring is always safe: the pass is undone before anything is written, so
 * live context and the transcript stay identical and the candidates are simply
 * blanked by a later pass (or summarized away by compaction).
 *
 * Callers additionally never defer near a compaction trigger (see
 * `SessionMaintenance#pruneRewriteNearCompaction`): there a deferred reclaim
 * would make the next compaction check fire early.
 */

/** Average budget for prune-driven whole-transcript rewrites. */
export const PRUNE_REWRITE_BYTES_PER_SECOND = 256 * 1024;

/** Transcripts smaller than this are cheap to rewrite and are never gated. */
export const PRUNE_REWRITE_GATE_MIN_BYTES = 1024 * 1024;

/** A pass freeing at least this many tokens is real context relief and always persists. */
export const PRUNE_REWRITE_FORCE_TOKENS = 32_000;

export interface PruneRewriteGateInput {
	/** Current persisted transcript size; `undefined` when unknown. */
	transcriptBytes: number | undefined;
	/** Epoch ms of the last persisted prune rewrite; `undefined` when none yet. */
	lastRewriteAt: number | undefined;
	/** Epoch ms now. */
	now: number;
	/** Tokens the candidate pass would free. */
	tokensSaved: number;
}

/** Whether a prune pass should be undone and deferred instead of rewriting the transcript now. */
export function shouldDeferPruneRewrite(input: PruneRewriteGateInput): boolean {
	const { transcriptBytes, lastRewriteAt, now, tokensSaved } = input;
	if (transcriptBytes === undefined || transcriptBytes < PRUNE_REWRITE_GATE_MIN_BYTES) return false;
	if (lastRewriteAt === undefined) return false;
	if (tokensSaved >= PRUNE_REWRITE_FORCE_TOKENS) return false;
	const minIntervalMs = (transcriptBytes / PRUNE_REWRITE_BYTES_PER_SECOND) * 1000;
	const elapsedMs = now - lastRewriteAt;
	// A clock stepped backwards must not stall pruning for the size of the step.
	if (elapsedMs < 0) return false;
	return elapsedMs < minIntervalMs;
}

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	PRUNE_REWRITE_BYTES_PER_SECOND,
	PRUNE_REWRITE_FORCE_TOKENS,
	PRUNE_REWRITE_GATE_MIN_BYTES,
	shouldDeferPruneRewrite,
} from "@oh-my-pi/pi-coding-agent/session/prune-rewrite-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Regression: the per-turn prune passes persisted every blanking through a
 * whole-file atomic rewrite. A 148 MB subagent transcript pruned on every turn
 * sustained ~9 MB/s of disk writes. The gate caps prune rewrites of large
 * transcripts at an average of PRUNE_REWRITE_BYTES_PER_SECOND; a deferred pass
 * is undone before anything is written, so the transcript is never stale.
 */
describe("shouldDeferPruneRewrite", () => {
	const big = 148 * 1024 * 1024;
	const intervalMs = (big / PRUNE_REWRITE_BYTES_PER_SECOND) * 1000;

	it("never gates small or unknown-size transcripts", () => {
		for (const transcriptBytes of [undefined, 0, PRUNE_REWRITE_GATE_MIN_BYTES - 1]) {
			expect(shouldDeferPruneRewrite({ transcriptBytes, lastRewriteAt: 1000, now: 1001, tokensSaved: 1 })).toBe(
				false,
			);
		}
	});

	it("lets the first prune rewrite through", () => {
		expect(shouldDeferPruneRewrite({ transcriptBytes: big, lastRewriteAt: undefined, now: 0, tokensSaved: 1 })).toBe(
			false,
		);
	});

	it("defers a large-transcript rewrite inside its byte budget interval", () => {
		expect(
			shouldDeferPruneRewrite({ transcriptBytes: big, lastRewriteAt: 0, now: intervalMs - 1, tokensSaved: 1 }),
		).toBe(true);
	});

	it("admits the rewrite once the byte budget interval has elapsed", () => {
		expect(shouldDeferPruneRewrite({ transcriptBytes: big, lastRewriteAt: 0, now: intervalMs, tokensSaved: 1 })).toBe(
			false,
		);
	});

	it("does not stall when the clock steps backwards", () => {
		expect(shouldDeferPruneRewrite({ transcriptBytes: big, lastRewriteAt: 10_000, now: 5_000, tokensSaved: 1 })).toBe(
			false,
		);
	});

	it("always persists a pass that frees at least the force floor", () => {
		expect(
			shouldDeferPruneRewrite({
				transcriptBytes: big,
				lastRewriteAt: 0,
				now: 1,
				tokensSaved: PRUNE_REWRITE_FORCE_TOKENS,
			}),
		).toBe(false);
	});

	it("bounds the average prune rewrite rate to the budget", () => {
		// One prune candidate every second for an hour: count admitted rewrites.
		let lastRewriteAt: number | undefined;
		let written = 0;
		const hourMs = 3_600_000;
		for (let now = 0; now < hourMs; now += 1000) {
			if (shouldDeferPruneRewrite({ transcriptBytes: big, lastRewriteAt, now, tokensSaved: 100 })) continue;
			lastRewriteAt = now;
			written += big;
		}
		// At most one rewrite beyond the steady-state budget (the first is free).
		expect(written).toBeLessThanOrEqual(PRUNE_REWRITE_BYTES_PER_SECOND * (hourMs / 1000) + big);
	});
});

describe("SessionManager.persistedTranscriptBytes", () => {
	const tempDirs: TempDir[] = [];
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
	});

	it("reports the on-disk body size after a rewrite", async () => {
		const dir = TempDir.createSync("@pi-prune-rewrite-gate-");
		tempDirs.push(dir);
		const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.appendMessage({ role: "user", content: "size me", timestamp: Date.now() });
		await manager.rewriteEntries();

		expect(manager.persistedTranscriptBytes).toBe(fs.statSync(sessionFile).size);
	});
});

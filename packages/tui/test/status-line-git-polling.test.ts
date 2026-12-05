import { describe, expect, test } from "bun:test";
import { GitStatusPolicy } from "../src/status-line/git-status-policy";

// Invariants: cooldown starts at completion and tracks cost within bounds;
// invalidation bypasses only settled work, never an active native call; stale
// completions cannot publish freshness; adoption preserves measured freshness.
// Timestamp arguments are policy data, not replacement clocks. The 24,000ms
// duration is the observed slow git-status run motivating this regression.
const observedDurationMs = 24_000;
const startedAt = 1_000_000;
const completedAt = startedAt + observedDurationMs;

describe("adaptive git-status polling", () => {
	test("a measured 24s run rests 240s after completion, not after launch", () => {
		const policy = new GitStatusPolicy();
		expect(policy.start("repo", startedAt)).toBe(true);
		expect(policy.complete(completedAt, observedDurationMs)).toBe(true);
		expect(policy.nextRefreshAt).toBe(completedAt + 240_000);
		expect(policy.start("repo", startedAt + 240_000)).toBe(false);
		expect(policy.start("repo", completedAt + 239_999)).toBe(false);
		expect(policy.start("repo", completedAt + 240_000)).toBe(true);
	});

	test("cheap work retains a 10s floor and expensive work cannot exceed 5min", () => {
		for (const [duration, cooldown] of [
			[0, 10_000],
			[500, 10_000],
			[30_000, 300_000],
			[90_000, 300_000],
		]) {
			const policy = new GitStatusPolicy();
			expect(policy.start("repo", startedAt)).toBe(true);
			const end = startedAt + duration;
			expect(policy.complete(end, duration)).toBe(true);
			expect(policy.start("repo", end + cooldown - 1)).toBe(false);
			expect(policy.start("repo", end + cooldown)).toBe(true);
		}
	});

	test("HEAD invalidation bypasses settled cooldown immediately", () => {
		const policy = new GitStatusPolicy();
		expect(policy.start("repo", startedAt)).toBe(true);
		expect(policy.complete(completedAt, observedDurationMs)).toBe(true);
		policy.invalidate();
		expect(policy.start("repo", completedAt + 1)).toBe(true);
	});

	test("repeated HEAD invalidation cannot overlap work and stale completion demands refresh", () => {
		const policy = new GitStatusPolicy();
		expect(policy.start("repo", startedAt)).toBe(true);
		for (let offset = 1; offset <= 3; offset++) {
			policy.invalidate();
			expect(policy.start("repo", startedAt + offset)).toBe(false);
		}
		// False is production's discard-and-wake signal, independent of counts.
		expect(policy.complete(completedAt, observedDurationMs)).toBe(false);
		expect(policy.nextRefreshAt).toBeLessThanOrEqual(completedAt);
		expect(policy.start("repo", completedAt)).toBe(true);
		expect(policy.complete(completedAt + 100, 100)).toBe(true);
		expect(policy.start("repo", completedAt + 101)).toBe(false);
	});

	test("cwd switches cannot overlap or publish the previous cwd's freshness", () => {
		const policy = new GitStatusPolicy();
		expect(policy.start("old-repo", startedAt)).toBe(true);
		policy.invalidate();
		expect(policy.start("new-repo", startedAt + 1)).toBe(false);
		expect(policy.complete(completedAt, observedDurationMs)).toBe(false);
		expect(policy.start("new-repo", completedAt)).toBe(true);
		expect(policy.complete(completedAt + 100, 100)).toBe(true);
		// A different cwd must never be served the settled cwd's cooldown.
		expect(policy.start("third-repo", completedAt + 101)).toBe(true);
	});

	test("completion also releases failed work so the finally path can recover after cooldown", () => {
		const policy = new GitStatusPolicy();
		expect(policy.start("repo", startedAt)).toBe(true);
		// The component completes in finally for both null/error and success.
		expect(policy.complete(completedAt, observedDurationMs)).toBe(true);
		expect(policy.inFlight).toBe(false);
		expect(policy.start("repo", completedAt + 240_000)).toBe(true);
	});

	test("startup adoption retains measured cooldown without sharing invalidation state", () => {
		const source = new GitStatusPolicy();
		expect(source.start("repo", startedAt)).toBe(true);
		expect(source.complete(completedAt, observedDurationMs)).toBe(true);
		const target = new GitStatusPolicy();
		target.adopt(source);
		source.invalidate();
		expect(target.start("repo", completedAt + 10_000)).toBe(false);
		expect(target.start("repo", completedAt + 240_000)).toBe(true);
	});

	test("adoption cannot transfer active ownership or restore invalidated freshness", () => {
		const source = new GitStatusPolicy();
		expect(source.start("repo", startedAt)).toBe(true);
		expect(source.complete(completedAt, observedDurationMs)).toBe(true);
		source.invalidate();
		expect(source.start("repo", completedAt + 1)).toBe(true);
		const target = new GitStatusPolicy();
		target.adopt(source);
		expect(target.start("repo", completedAt + 2)).toBe(true);
		// Adoption while the receiver runs must not clobber its ownership.
		target.adopt(source);
		expect(target.start("other-repo", completedAt + 3)).toBe(false);
		expect(target.complete(completedAt + 102, 100)).toBe(true);
		expect(target.start("repo", completedAt + 103)).toBe(false);
	});
});

import { describe, expect, it } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { getPromptCacheTtlMs } from "../src/session/cache-warmer";
import {
	getIdleCompactionDeadline,
	getIdleCompactionRequest,
	selectIdleCompactionDecision,
	shouldSkipIdleCompaction,
} from "../src/session/idle-compaction-policy";

// Invariants: spend the cached prefix before its own expiry, never retire a
// long-lived cache hours early, and never invent expiry for an unknown provider.
// These exercise the production resolver and policy without timers or mocks.
const lastRequestAt = Date.parse("2026-10-23T12:00:00Z");

describe("provider idle compaction deadlines", () => {
	it("respects the actual Anthropic retention tier so short entries do not go cold", () => {
		const model = getBundledModels("anthropic").find(model => model.promptCache?.long === 3600);
		if (!model) throw new Error("Bundled Anthropic long-retention model required");
		const short = getPromptCacheTtlMs(model, { cacheRetention: "short" });
		const long = getPromptCacheTtlMs(model, { cacheRetention: "long" });
		expect(getIdleCompactionDeadline(model.provider, short, lastRequestAt)).toBe(lastRequestAt + 270_000);
		expect(getIdleCompactionDeadline(model.provider, long, lastRequestAt)).toBe(lastRequestAt + 54 * 60_000);
		expect(getPromptCacheTtlMs(model, { cacheRetention: "none" })).toBeUndefined();
	});

	it("retains DeepSeek for almost 72 hours instead of clamping it to an hour", () => {
		const model = getBundledModels("deepseek")[0];
		if (!model) throw new Error("Bundled DeepSeek model required");
		const ttl = getPromptCacheTtlMs(model, { cacheRetention: "short" });
		expect(getIdleCompactionDeadline(model.provider, ttl, lastRequestAt)).toBe(
			lastRequestAt + 72 * 60 * 60_000 - 6 * 60_000,
		);
	});

	it("never idle-compacts OpenAI or Codex even when a finite cache lifetime is advertised", () => {
		for (const provider of ["openai", "openai-codex"]) {
			for (const ttl of [300_000, 3_600_000, 259_200_000, Infinity, undefined]) {
				expect(getIdleCompactionDeadline(provider, ttl, lastRequestAt)).toBeUndefined();
			}
		}
	});

	it("skips unknown or invalid lifetimes rather than introducing a global idle timeout", () => {
		for (const ttl of [undefined, NaN, Infinity, -Infinity, 0, -1]) {
			expect(getIdleCompactionDeadline("custom", ttl, lastRequestAt)).toBeUndefined();
		}
		expect(getIdleCompactionDeadline("anthropic", 3_600_000, NaN)).toBeUndefined();
	});

	it("preserves provider TTL overrides and never leads expiry by more than six minutes", () => {
		const model = getBundledModels("deepseek")[0];
		if (!model) throw new Error("Bundled DeepSeek model required");
		// Include production tiers, timer-overflow-sized lifetimes and custom overrides.
		for (const ttl of [300_000, 3_600_000, 259_200_000, 2_147_483_648, 7 * 24 * 60 * 60_000]) {
			const resolved = getPromptCacheTtlMs(
				{ ...model, promptCache: { short: ttl / 1000 } },
				{ cacheRetention: "short" },
			);
			expect(resolved).toBe(ttl);
			const deadline = getIdleCompactionDeadline(model.provider, resolved, lastRequestAt);
			if (deadline === undefined) throw new Error("Known finite TTL must have a deadline");
			expect(deadline).toBeGreaterThan(lastRequestAt);
			expect(deadline).toBeLessThan(lastRequestAt + ttl);
			expect(lastRequestAt + ttl - deadline).toBeLessThanOrEqual(6 * 60_000);
		}
	});
});

describe("idle compaction extension decisions", () => {
	it("ignores nonfinite answers so invalid extensions cannot poison scheduling", () => {
		for (const deferUntil of [NaN, Infinity, -Infinity]) {
			expect(selectIdleCompactionDecision(undefined, { deferUntil })).toBeUndefined();
		}
	});

	it("preserves the first funded deferral rather than letting a later handler erase it", () => {
		const accepted = selectIdleCompactionDecision(undefined, { deferUntil: lastRequestAt + 60_000 });
		expect(selectIdleCompactionDecision(accepted, { deferUntil: lastRequestAt + 120_000 })).toEqual(accepted);
		expect(selectIdleCompactionDecision(accepted, { skip: true })).toEqual(accepted);
		expect(selectIdleCompactionDecision(accepted, undefined)).toEqual(accepted);
	});

	it("preserves an explicit let-expire action rather than resurrecting paid compaction", () => {
		const skipped = selectIdleCompactionDecision(undefined, { skip: true });
		expect(skipped).toEqual({ skip: true });
		expect(selectIdleCompactionDecision(skipped, { deferUntil: lastRequestAt + 60_000 })).toEqual({ skip: true });
	});
});

describe("successful request snapshot binding", () => {
	const successful = {
		role: "assistant",
		provider: "anthropic",
		model: "claude-opus-4-7",
		stopReason: "toolUse",
		requestSnapshotId: "request-accepted",
		requestSnapshotAt: lastRequestAt,
	};

	it("uses the exact final-wire epoch and ID rather than a nearby cache tracker clock", () => {
		expect(getIdleCompactionRequest([successful], successful.provider, successful.model, lastRequestAt + 1)).toEqual({
			lastRequestAt,
			lastRequestSnapshotId: successful.requestSnapshotId,
		});
	});

	it("does not let rejected or aborted attempts pretend the accepted cache was touched", () => {
		for (const stopReason of ["error", "aborted"]) {
			const rejected = {
				...successful,
				stopReason,
				requestSnapshotId: "rejected",
				requestSnapshotAt: lastRequestAt + 600_000,
			};
			expect(
				getIdleCompactionRequest([successful, rejected], successful.provider, successful.model, lastRequestAt + 1),
			).toEqual({
				lastRequestAt,
				lastRequestSnapshotId: successful.requestSnapshotId,
			});
		}
	});

	it("never binds a snapshot from a different model or provider", () => {
		for (const other of [
			{ ...successful, model: "claude-sonnet-4-5" },
			{ ...successful, provider: "bedrock" },
		]) {
			expect(getIdleCompactionRequest([other], successful.provider, successful.model, lastRequestAt + 1)).toEqual({
				lastRequestAt: lastRequestAt + 1,
			});
		}
	});

	it("does not reuse an older identity after a newer successful legacy request", () => {
		const legacy = { ...successful, requestSnapshotId: undefined, requestSnapshotAt: undefined };
		expect(
			getIdleCompactionRequest([successful, legacy], successful.provider, successful.model, lastRequestAt + 600_000),
		).toEqual({
			lastRequestAt: lastRequestAt + 600_000,
		});
	});
});

describe("warm native touches and expired idle entries", () => {
	const ttlMs = 3_600_000;

	it("keeps exact real-request identity while a newer successful warm touch advances deadline and expiry", () => {
		const nativeTouchedAt = lastRequestAt + 30 * 60_000;
		const request = getIdleCompactionRequest(
			[
				{
					role: "assistant",
					provider: "anthropic",
					model: "claude-opus-4-7",
					stopReason: "stop",
					requestSnapshotId: "real-request",
					requestSnapshotAt: lastRequestAt,
				},
			],
			"anthropic",
			"claude-opus-4-7",
			nativeTouchedAt,
		);
		expect(request).toEqual({ lastRequestAt, lastRequestSnapshotId: "real-request" });
		expect(getIdleCompactionDeadline("anthropic", ttlMs, request.lastRequestAt, nativeTouchedAt)).toBe(
			nativeTouchedAt + 54 * 60_000,
		);
		expect(
			shouldSkipIdleCompaction(lastRequestAt + ttlMs, request.lastRequestAt, nativeTouchedAt, ttlMs, undefined),
		).toBe(false);
		expect(
			shouldSkipIdleCompaction(nativeTouchedAt + ttlMs, request.lastRequestAt, nativeTouchedAt, ttlMs, undefined),
		).toBe(true);
	});

	it("still permits immediate maintenance between its deadline and expiry, but skips at the exact expiry boundary", () => {
		const deadline = getIdleCompactionDeadline("anthropic", ttlMs, lastRequestAt, lastRequestAt);
		expect(deadline).toBe(lastRequestAt + 54 * 60_000);
		for (const now of [lastRequestAt + 54 * 60_000, lastRequestAt + ttlMs - 1]) {
			expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, undefined)).toBe(false);
		}
		for (const now of [lastRequestAt + ttlMs, lastRequestAt + 24 * ttlMs]) {
			expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, undefined)).toBe(true);
			expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, {})).toBe(true);
		}
	});

	it("honors a finite keeper deferral after native expiry instead of discarding externally refreshed cache evidence", () => {
		const now = lastRequestAt + 2 * ttlMs;
		expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, { deferUntil: now + 60_000 })).toBe(
			false,
		);
		for (const deferUntil of [NaN, Infinity, -Infinity]) {
			expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, { deferUntil })).toBe(true);
		}
		expect(shouldSkipIdleCompaction(now, lastRequestAt, lastRequestAt, ttlMs, { skip: true })).toBe(true);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { IdleCompactionDecisionEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { IdleMaintenance, type IdleMaintenanceSession } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";

// The deadline is max(touchedAt, lastRequestAt) + ttl - min(10% of ttl, 6 min): 54 min for 1h.
const TTL_MS = 60 * 60_000;
let now = 0;

/** Let the scheduler's awaited settle checks and extension decision run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
	now += ms;
	vi.advanceTimersByTime(ms);
	await flush();
}

function harness(options: {
	touchedAt: number;
	provider?: string;
	recap?: boolean;
	decide?: () => IdleCompactionDecisionEventResult | undefined;
}) {
	const base = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!base) throw new Error("bundled anthropic model missing");
	const model = options.provider ? { ...base, provider: options.provider } : base;
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const runIdleCompaction = vi.fn(async () => {});
	const emitIdleCompactionDecision = vi.fn(async () => options.decide?.());
	const runEphemeralTurn = vi.fn(async () => ({ replyText: "" }));
	const messages = options.recap ? [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] : [];
	const session = {
		settings: Settings.isolated({
			"compaction.idleEnabled": true,
			"compaction.idleThresholdTokens": 1,
			"recap.enabled": options.recap ?? false,
			"recap.idleSeconds": 1,
		}),
		sessionManager: { getSessionName: () => undefined },
		isCompacting: false,
		isSessionTransitioning: false,
		isRunActive: false,
		isStreaming: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		model,
		messages,
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		waitForRunEnd: async () => {},
		waitForAdmittedSubmissions: async () => {},
		getContextUsage: () => ({ tokens: 10, contextWindow: 100, percent: 10 }),
		getGoalModeState: () => undefined,
		getTodoPhases: () => [],
		runIdleCompaction,
		promptCacheEntry: { touchedAt: options.touchedAt, tier: "short", ttlMs: TTL_MS },
		runEphemeralTurn,
		extensionRunner: { emitIdleCompactionDecision },
	} as unknown as IdleMaintenanceSession;
	const maintenance = new IdleMaintenance(session, {});
	const end = () => {
		for (const listener of listeners) listener({ type: "agent_end", messages } as unknown as AgentSessionEvent);
	};
	return { maintenance, end, runIdleCompaction, emitIdleCompactionDecision, runEphemeralTurn };
}

const live: IdleMaintenance[] = [];
beforeEach(() => {
	vi.useFakeTimers();
	now = Date.parse("2026-11-01T00:00:00Z");
	vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
	for (const maintenance of live.splice(0)) maintenance.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("idle maintenance provider-TTL compaction", () => {
	it("keeps normal recaps but does not start detached native Antigravity recaps", async () => {
		const regular = harness({ touchedAt: now, recap: true });
		const agy = harness({ touchedAt: now, recap: true, provider: "antigravity-cli" });
		live.push(regular.maintenance, agy.maintenance);
		regular.end();
		agy.end();
		await flush();
		await advance(1000);
		expect(regular.runEphemeralTurn).toHaveBeenCalledTimes(1);
		expect(agy.runEphemeralTurn).not.toHaveBeenCalled();
	});

	it("compacts at the provider deadline, not before", async () => {
		const h = harness({ touchedAt: now });
		live.push(h.maintenance);
		h.end();
		await flush();
		expect(h.emitIdleCompactionDecision).toHaveBeenCalledTimes(1);
		await advance(54 * 60_000 - 1);
		expect(h.runIdleCompaction).not.toHaveBeenCalled();
		await advance(1);
		// The wake re-decides with the extensions before compacting.
		expect(h.emitIdleCompactionDecision).toHaveBeenCalledTimes(2);
		expect(h.runIdleCompaction).toHaveBeenCalledTimes(1);
	});

	it("skips an already-expired entry for the idle stretch, across refreshes", async () => {
		const h = harness({ touchedAt: now - TTL_MS - 1 });
		live.push(h.maintenance);
		h.end();
		await flush();
		h.maintenance.refresh();
		await advance(TTL_MS);
		expect(h.emitIdleCompactionDecision).toHaveBeenCalledTimes(1);
		expect(h.runIdleCompaction).not.toHaveBeenCalled();
	});

	it("lets an extension defer past the deadline or skip the stretch", async () => {
		const deferUntil = now + TTL_MS + 60_000;
		const deferred = harness({ touchedAt: now, decide: () => ({ deferUntil }) });
		const skipped = harness({ touchedAt: now, decide: () => ({ skip: true }) });
		live.push(deferred.maintenance, skipped.maintenance);
		deferred.end();
		skipped.end();
		await flush();
		await advance(TTL_MS + 59_999);
		expect(deferred.runIdleCompaction).not.toHaveBeenCalled();
		await advance(1);
		expect(deferred.runIdleCompaction).toHaveBeenCalledTimes(1);
		expect(skipped.emitIdleCompactionDecision).toHaveBeenCalledTimes(1);
		expect(skipped.runIdleCompaction).not.toHaveBeenCalled();
	});

	it("never idle-compacts OpenAI prompt caches", async () => {
		const h = harness({ touchedAt: now, provider: "openai" });
		live.push(h.maintenance);
		h.end();
		await advance(TTL_MS);
		expect(h.emitIdleCompactionDecision).not.toHaveBeenCalled();
		expect(h.runIdleCompaction).not.toHaveBeenCalled();
	});
});

/**
 * Idle maintenance owned by one session: the idle recap and idle compaction that run once the
 * session has been quiet for a while and its owner does not hold them back.
 *
 * A stretch of activity ends at the run's `agent_end` (published once per run, after every wake
 * source is gone). Recap and idle compaction are armed once that run has unwound and nothing is
 * admitted, queued or scheduled. New activity, compaction, a session transition or disposal
 * invalidates everything captured before it: timers, the settling check and an in-flight recap, so
 * a late reply can never be announced.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { combine } from "../config/registry";
import { cfgRecap } from "../modes/settings";
import idleRecapPrompt from "../prompts/system/recap-user.md" with { type: "text" };
import { nextActionableTask } from "../tools/todo";
import type { AgentSession } from "./agent-session";
import type { AgentSessionEvent } from "./agent-session-events";
import { cfgCompactionIdleEnabled, cfgCompactionIdleThresholdTokens } from "./context-settings";
import {
	getIdleCompactionDeadline,
	getIdleCompactionRequest,
	shouldSkipIdleCompaction,
} from "./idle-compaction-policy";
import { isSessionSettled, type SessionSettleState } from "./session-settle";

/** Probes the owner of the session supplies. Both are re-read whenever work could start. */
export interface IdleMaintenanceOptions {
	/** True while the owner does not want autonomous work (a draft being composed, the view left, startup unfinished). */
	isBlocked?: () => boolean;
	/** Content-free explanation of the owner blocker; omitted owners are reported as busy. */
	blockedReason?: () => "draft" | "busy";
	/** True while the owner has decided to start a turn it has not yet admitted (for example a scheduled goal continuation). */
	scheduledTurn?: () => boolean;
	/** Receives each nonblank recap reply, after it has been journaled to the history database. */
	onRecap?: (recap: string) => void;
}

/** The session surface idle maintenance reads and drives. */
export type IdleMaintenanceSession = SessionSettleState &
	Pick<
		AgentSession,
		| "settings"
		| "sessionManager"
		| "isCompacting"
		| "isSessionTransitioning"
		| "model"
		| "messages"
		| "subscribe"
		| "waitForRunEnd"
		| "waitForAdmittedSubmissions"
		| "getContextUsage"
		| "getGoalModeState"
		| "getTodoPhases"
		| "runIdleCompaction"
		| "promptCacheEntry"
		| "runEphemeralTurn"
		| "extensionRunner"
	>;

const RECAP_MIN_SECONDS = 1;
const RECAP_MAX_SECONDS = 3600;
/** Longest single timer; later deadlines are reached by re-deciding at each wake, never clamped. */
const MAX_TIMER_MS = 2_147_483_647;
/** Conservative missed-owner-signal backstop; native expiry or a future keeper deadline bounds it. */
const BLOCKED_RETRY_MS = 30_000;

/** Only the idle-compaction inputs: unrelated `compaction.*` changes must not restart a deadline. */
const cfgIdleCompaction = combine({
	enabled: cfgCompactionIdleEnabled,
	thresholdTokens: cfgCompactionIdleThresholdTokens,
});

/** Work the current stretch of activity still owes; each flag drops once its work has been done. */
interface PendingStretch {
	recap: boolean;
	compaction: boolean;
}

export class IdleMaintenance {
	readonly #session: IdleMaintenanceSession;
	readonly #options: IdleMaintenanceOptions;
	readonly #stops: Array<() => void>;
	#pending: PendingStretch | undefined;
	/** Bumped to supersede the settling check that will arm this stretch. */
	#check = 0;
	/** The recap request in flight; aborted when it is no longer wanted. */
	#recapRun: AbortController | undefined;
	#recapTimer: NodeJS.Timeout | undefined;
	#compactionTimer: NodeJS.Timeout | undefined;
	#disposed = false;
	#lastCompactionDecision: string | undefined;
	#lastCompactionReason: string | undefined;

	constructor(session: IdleMaintenanceSession, options: IdleMaintenanceOptions) {
		this.#session = session;
		this.#options = options;
		this.#stops = [
			session.subscribe(event => this.#observe(event)),
			cfgRecap.listen(session.settings, () => this.refresh()),
			cfgIdleCompaction.listen(session.settings, () => this.refresh()),
		];
	}

	/**
	 * The owner's inputs may have changed (a setting, the blocker, a scheduled turn that went away): drop
	 * work that is no longer wanted and re-arm whatever the current stretch still owes, with a fresh delay.
	 */
	refresh(): void {
		if (this.#disposed || !this.#pending) return;
		if (this.#recapRun && !this.#recapWanted()) this.#cancelRecap();
		this.#schedule();
	}

	/**
	 * Supersede the current stretch: nothing captured before this call may arm, record or announce
	 * afterwards. Called on new activity, maintenance, at the start of every session transition and on disposal.
	 */
	invalidate(): void {
		this.#pending = undefined;
		this.#clearTimers();
		this.#check++;
		this.#cancelRecap();
		this.#lastCompactionDecision = undefined;
		this.#lastCompactionReason = undefined;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.invalidate();
		for (const stop of this.#stops.splice(0)) stop();
	}

	#observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
			case "auto_compaction_start":
			case "auto_compaction_end":
				this.invalidate();
				break;
			case "agent_end":
				this.invalidate();
				// Nothing was generated to recap: the stretch owes no recap, however its blockers change later.
				this.#pending = { recap: priorMessageWasGenerated(event.messages), compaction: true };
				this.#schedule();
				break;
		}
	}

	#clearTimers(): void {
		if (this.#compactionTimer) this.#logCompaction("cancelled", this.#pending ? "refresh" : "invalidated");
		clearTimeout(this.#recapTimer);
		clearTimeout(this.#compactionTimer);
		this.#recapTimer = undefined;
		this.#compactionTimer = undefined;
	}

	#cancelRecap(): void {
		this.#recapRun?.abort();
		this.#recapRun = undefined;
	}

	/** Compaction or a session transition is under way, or the owner does not want autonomous work. */
	#isBlocked(): boolean {
		const session = this.#session;
		return this.#options.isBlocked?.() === true || session.isCompacting || session.isSessionTransitioning;
	}

	#blockedReason(): "draft" | "busy" {
		return this.#options.isBlocked?.() === true ? (this.#options.blockedReason?.() ?? "busy") : "busy";
	}

	/** Suppress identical blocker retries; never log editor contents, prompts or request payloads. */
	#logCompaction(decision: "armed" | "cancelled" | "skipped" | "fired", reason: string, deadline?: number): void {
		if (
			this.#lastCompactionDecision === decision &&
			this.#lastCompactionReason === reason &&
			(reason === "draft" || reason === "busy")
		)
			return;
		this.#lastCompactionDecision = decision;
		this.#lastCompactionReason = reason;
		logger.info("Idle compaction decision", {
			decision,
			reason,
			provider: this.#session.model?.provider,
			model: this.#session.model?.id,
			...(deadline === undefined ? {} : { deadline }),
		});
	}

	#retryBlockedCompaction(isCurrent: () => boolean, retryBy: number): void {
		if (!isCurrent() || !this.#pending?.compaction || this.#compactionTimer) return;
		const now = Date.now();
		const delay = Math.min(BLOCKED_RETRY_MS, retryBy > now ? retryBy - now : BLOCKED_RETRY_MS);
		this.#logCompaction("armed", this.#blockedReason(), now + delay);
		this.#compactionTimer = setTimeout(() => {
			this.#compactionTimer = undefined;
			void this.#armCompaction(isCurrent).catch(error =>
				logger.warn("Idle compaction decision failed", { error: String(error) }),
			);
		}, delay);
		this.#compactionTimer.unref?.();
	}

	/** No run is open, live, admitted, queued or scheduled. */
	#isSettled(): boolean {
		return isSessionSettled(this.#session, this.#options.scheduledTurn);
	}

	#recapWanted(): boolean {
		return cfgRecap.get(this.#session.settings).enabled && !this.#isBlocked() && this.#isSettled();
	}

	#contextTokens(): number {
		return this.#session.getContextUsage()?.tokens ?? 0;
	}

	/**
	 * Restart the settling check for the current stretch, replacing any earlier one and the armed timers.
	 * The check is launched off the caller's stack: the run's `agent_end` is published while its own
	 * prompt is still admitted, so it must wait for the authoritative barriers before judging the session.
	 */
	#schedule(): void {
		this.#clearTimers();
		const check = ++this.#check;
		if (this.#disposed || !this.#pending) return;
		void this.#armWhenQuiet(() => this.#check === check).catch(error =>
			logger.warn("Idle maintenance check failed", { error: String(error) }),
		);
	}

	async #armWhenQuiet(isCurrent: () => boolean): Promise<void> {
		const session = this.#session;
		for (;;) {
			await session.waitForRunEnd();
			if (!isCurrent()) return;
			if (!session.hasAdmittedSubmission) break;
			await session.waitForAdmittedSubmissions();
			if (!isCurrent()) return;
		}
		if (this.#isBlocked() || !this.#isSettled()) {
			if (this.#pending?.compaction)
				this.#logCompaction("skipped", this.#isBlocked() ? this.#blockedReason() : "busy");
			return;
		}
		if (!this.#isBlocked()) this.#armRecap();
		await this.#armCompaction(isCurrent);
	}

	/** Start the recap delay, if this quiet stretch still owes a recap. */
	#armRecap(): void {
		if (!this.#pending?.recap || this.#recapRun) return;
		const recap = cfgRecap.get(this.#session.settings);
		if (!recap.enabled) return;
		const seconds = Math.max(RECAP_MIN_SECONDS, Math.min(RECAP_MAX_SECONDS, recap.idleSeconds));
		this.#recapTimer = setTimeout(() => this.#onRecapDue(), seconds * 1000);
		this.#recapTimer.unref?.();
	}

	/** Idle compaction is enabled, the context is over its threshold, and the prompt cache can expire. */
	#compactionWanted(): boolean {
		const idle = cfgIdleCompaction.get(this.#session.settings);
		return (
			idle.enabled &&
			idle.thresholdTokens > 0 &&
			!this.#promptCachePersistent() &&
			this.#contextTokens() >= idle.thresholdTokens
		);
	}

	/**
	 * Arm idle compaction from the confirmed prompt cache entry's provider TTL, if this settled stretch still owes
	 * it. The deadline is `max(entry.touchedAt, lastRequestAt) + ttl - min(10% of ttl, 6 min)` (see
	 * {@link getIdleCompactionDeadline}); without a confirmed, finite entry nothing is armed. Extensions answer the
	 * ephemeral `idle_compaction_decision` query with a later `deferUntil` or `skip`. Every wake re-resolves cache
	 * timestamps and policy instead of treating the timer as permission to compact.
	 */
	async #armCompaction(isCurrent: () => boolean): Promise<void> {
		const pending = this.#pending;
		if (!pending?.compaction || !isCurrent()) return;
		if (!this.#compactionWanted()) {
			const idle = cfgIdleCompaction.get(this.#session.settings);
			this.#logCompaction(
				"skipped",
				!idle.enabled ? "disabled" : this.#promptCachePersistent() ? "persistent" : "threshold",
			);
			return;
		}
		if (!this.#isSettled()) {
			this.#logCompaction("skipped", "busy");
			this.#schedule();
			return;
		}
		const session = this.#session;
		const entry = session.promptCacheEntry;
		const model = session.model;
		if (!entry || !model) {
			this.#logCompaction("skipped", "no_cache");
			return;
		}
		const request = getIdleCompactionRequest(session.messages, model.provider, model.id, entry.touchedAt);
		const proposedAt = getIdleCompactionDeadline(model.provider, entry.ttlMs, request.lastRequestAt, entry.touchedAt);
		if (proposedAt === undefined) {
			this.#logCompaction("skipped", "provider_ttl");
			return;
		}
		const decision = await session.extensionRunner?.emitIdleCompactionDecision({
			type: "idle_compaction_decision",
			provider: model.provider,
			model: model.id,
			ttlMs: entry.ttlMs,
			...request,
			proposedAt,
		});
		// Invalidation also discards an in-flight extension decision: activity, transitions and
		// disposal must never resurrect an old timer.
		if (!isCurrent() || this.#pending !== pending || this.#compactionTimer) {
			this.#logCompaction("cancelled", "superseded");
			return;
		}
		const current = session.promptCacheEntry;
		const currentRequest = getIdleCompactionRequest(
			session.messages,
			model.provider,
			model.id,
			current?.touchedAt ?? Number.NaN,
		);
		if (
			currentRequest.lastRequestAt !== request.lastRequestAt ||
			currentRequest.lastRequestSnapshotId !== request.lastRequestSnapshotId ||
			session.model !== model ||
			current?.touchedAt !== entry.touchedAt ||
			current?.ttlMs !== entry.ttlMs
		) {
			this.#logCompaction("cancelled", "cache_changed");
			this.#schedule();
			return;
		}
		if (!this.#isSettled()) {
			this.#logCompaction("skipped", "busy");
			this.#schedule();
			return;
		}
		if (!this.#compactionWanted()) {
			this.#logCompaction("skipped", cfgIdleCompaction.get(session.settings).enabled ? "threshold" : "disabled");
			return;
		}
		const now = Date.now();
		if (shouldSkipIdleCompaction(now, request.lastRequestAt, entry.touchedAt, entry.ttlMs, decision)) {
			// Skipped for this idle stretch: refreshes and warm hits do not revive it, the next agent run does.
			this.#logCompaction("skipped", decision?.skip ? "handler_skip" : "expired");
			this.#complete(pending, "compaction");
			return;
		}
		if (this.#isBlocked()) {
			// Policy/expiry must be consulted even while blocked: a cold entry stops retries,
			// but a keeper's finite warm deferral remains authoritative beyond native expiry.
			const expiresAt = Math.max(request.lastRequestAt, entry.touchedAt) + entry.ttlMs;
			this.#retryBlockedCompaction(isCurrent, Math.max(expiresAt, decision?.deferUntil ?? 0));
			return;
		}
		const deadline = Math.max(proposedAt, decision?.deferUntil ?? proposedAt);
		const remaining = deadline - now;
		if (remaining <= 0) {
			this.#onCompactionDue();
			return;
		}
		this.#logCompaction("armed", deadline > proposedAt ? "handler_defer" : "deadline", deadline);
		this.#compactionTimer = setTimeout(
			() => {
				this.#compactionTimer = undefined;
				void this.#armCompaction(isCurrent).catch(error =>
					logger.warn("Idle compaction decision failed", { error: String(error) }),
				);
			},
			Math.min(MAX_TIMER_MS, remaining),
		);
		this.#compactionTimer.unref?.();
	}

	#onCompactionDue(): void {
		this.#compactionTimer = undefined;
		const pending = this.#pending;
		if (!pending?.compaction) return;
		// Blocked work stays owed: the owner's refresh re-arms it. Busy means the stretch is not over after all.
		if (this.#isBlocked()) {
			this.#logCompaction("skipped", this.#blockedReason());
			this.#schedule();
			return;
		}
		if (!this.#isSettled()) {
			this.#logCompaction("skipped", "busy");
			this.#schedule();
			return;
		}
		// Pruning may have run since arming and dropped usage back below the threshold.
		if (!this.#compactionWanted()) {
			this.#logCompaction("skipped", "threshold");
			return;
		}
		this.#complete(pending, "compaction");
		this.#logCompaction("fired", "deadline");
		this.#session.runIdleCompaction().catch(error => logger.warn("Idle compaction failed", { error: String(error) }));
	}

	/**
	 * A never-expiring prompt cache (logged-in Codex) stays warm across any idle
	 * gap, so idle compaction would only discard it and force a cold prefix on
	 * the next turn. Threshold compaction still runs.
	 */
	#promptCachePersistent(): boolean {
		const model = this.#session.model;
		return model !== undefined && isPromptCachePersistent(model);
	}

	#onRecapDue(): void {
		this.#recapTimer = undefined;
		if (!this.#pending?.recap || this.#recapRun) return;
		if (this.#isBlocked()) return;
		if (!this.#isSettled()) {
			this.#schedule();
			return;
		}
		void this.#runRecap();
	}

	/**
	 * Generate the recap with an ephemeral side-channel turn over the current conversation, journal it to
	 * history.db (`session_recaps`), then hand it to the owner's `onRecap`. Live goal/title and the active todo
	 * task anchor the request because the snapshot only carries conversation history. Quiet and unblocked state is
	 * re-read when the reply lands, so a reply for a stretch that has since ended is never announced.
	 */
	async #runRecap(): Promise<void> {
		const pending = this.#pending;
		const session = this.#session;
		if (!pending) return;
		const run = new AbortController();
		this.#recapRun = run;
		try {
			// The optional detached recap bypasses the prepared native ACP prompt.
			// Leave normal turns and idle compaction on their existing paths.
			if (
				!session.model ||
				session.model.provider === "antigravity-cli" ||
				!priorMessageWasGenerated(session.messages)
			) {
				this.#complete(pending, "recap");
				return;
			}
			const promptText = prompt.render(idleRecapPrompt, {
				goal: this.#goalText() ?? "",
				task: nextActionableTask(session.getTodoPhases())?.content ?? "",
			});
			const { replyText } = await session.runEphemeralTurn({ promptText, purpose: "recap", signal: run.signal });
			if (this.#recapRun !== run || run.signal.aborted) return;
			if (this.#isBlocked()) return;
			if (!this.#isSettled()) {
				this.#recapRun = undefined;
				this.#schedule();
				return;
			}
			this.#complete(pending, "recap");
			if (!replyText.trim()) return;
			session.sessionManager.recordRecap(replyText);
			this.#options.onRecap?.(replyText);
		} catch (error) {
			if (run.signal.aborted) return;
			this.#complete(pending, "recap");
			logger.debug("Idle recap turn failed", { error: String(error) });
		} finally {
			if (this.#recapRun === run) this.#recapRun = undefined;
		}
	}

	/** One kind of work is done. A stretch that owes nothing more is dropped, so later refreshes cost nothing. */
	#complete(pending: PendingStretch, work: keyof PendingStretch): void {
		pending[work] = false;
		if (pending.recap || pending.compaction || this.#pending !== pending) return;
		this.#pending = undefined;
		this.#check++;
	}

	#goalText(): string | undefined {
		const goal = this.#session.getGoalModeState()?.goal.objective.trim();
		if (goal) return goal;
		return this.#session.sessionManager.getSessionName()?.trim() || undefined;
	}
}

/**
 * Prior message is the last message of `messages`.
 * Generated means that message is an assistant message whose content has
 * non-empty text, non-empty thinking, or a tool call. stopReason is not a
 * veto: an aborted or errored turn that already produced that output still
 * recaps. An empty `messages` array is not generated, and this does not
 * fall back to an older session tail.
 */
function priorMessageWasGenerated(messages: readonly AgentMessage[]): boolean {
	const last = messages.at(-1);
	if (last?.role !== "assistant") return false;
	return last.content.some(block => {
		if (block.type === "text") return block.text.length > 0;
		if (block.type === "thinking") return block.thinking.length > 0;
		return block.type === "toolCall";
	});
}

/**
 * `omp --restore` goes on with work cut off by a crash. An intentional restart
 * records the active work so the replacement can show what it stopped and leave
 * those in-process subagents parked for explicit revival.
 *
 * Every persisted subagent transcript under the session ({@link collectSubSessions})
 * that its process left mid-turn ({@link hasRestorableTurn}), was not killed (no
 * tombstone) and can be revived (a `session_init` contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { AsyncJobError } from "../async";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import { AgentRegistry } from "../registry/agent-registry";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import type { AgentSession } from "../session/agent-session";
import { hasRestorableTurn } from "../session/exit-diagnostics";
import {
	formatRestartInterruption,
	readRestartInterruptions,
	RESTART_INTERRUPTION_REVIEWED_ENTRY,
	type RestartInterruptions,
} from "../session/restart-recovery";
import { extractSessionInit } from "../session/session-manager";
import { collectSubSessions } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** What `omp --restore` went on with. */
export interface RestoreOutcome {
	/** The session's own interrupted turn goes on. */
	turn: boolean;
	/** Ids of the subagents that go on with theirs, parents before their children. */
	subagents: string[];
	/** The work an intentional restart interrupted, shown once on startup. */
	interruption?: string;
}

/**
 * Has `session` go on with what its last process left unfinished: its subagents'
 * interrupted turns, each as a background job of its parent (registered first, so
 * a resumed turn waiting on such a job finds it), then its own interrupted turn.
 */
export async function restoreSession(session: AgentSession, options: RestoreOptions = {}): Promise<RestoreOutcome> {
	const interruptions = readRestartInterruptions(session.sessionManager.getBranch());
	const subagents = await restoreSubagents(session, options, interruptions);
	const pending = interruptions?.pending;
	const turn = !pending?.turn && (await session.restoreInterruptedTurn());
	if (!pending) return { turn, subagents };
	session.sessionManager.appendCustomEntry(RESTART_INTERRUPTION_REVIEWED_ENTRY);
	return { turn, subagents, interruption: formatRestartInterruption(pending) };
}

/**
 * Has every subagent of `session` that its last process left mid-turn go on with that
 * turn (see the module docs). Nothing is restored for a session without a file, or
 * without background jobs (the `async.enabled` setting off), which could not deliver
 * the results.
 */
async function restoreSubagents(
	session: AgentSession,
	options: RestoreOptions,
	interruptions: RestartInterruptions | undefined,
): Promise<string[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	const manager = session.asyncJobManager;
	if (!sessionFile || (!manager && !interruptions?.children.size)) return [];
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, sessionFile);
	const subSessions = await collectSubSessions(sessionFile, {
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const restored: string[] = [];
	for (const key of keys) {
		const sub = subSessions[key]!;
		if (sub.aborted) continue;
		const id = sub.agentId;
		const ref = registry.get(id);
		const interruption = interruptions?.children.get(id);
		if (
			interruption &&
			sub.header?.id === interruption.sessionId &&
			!sub.entries.some(
				entry =>
					entry.timestamp > interruption.at &&
					((entry.type === "custom_message" && entry.customType === "irc:incoming") ||
						(entry.type === "message" &&
							(entry.message.role === "user" ||
								(entry.message.role === "assistant" && entry.message.stopReason === "stop")))),
			)
		) {
			const childFile = path.join(sessionFile.slice(0, -".jsonl".length), `${key}.jsonl`);
			if (ref?.status === "parked") registry.setHistory(id, { interruptedByRestart: true }, childFile);
			continue;
		}
		if (!manager) continue;
		const init = extractSessionInit(sub.entries);
		if (!ref?.sessionFile || ref.kind !== "sub" || !init || init.isolated) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		const sessionFileOfRef = ref.sessionFile;
		// Extension admission precedes opening a child journal or registering its task. Keep
		// its reservation until revival has acquired the child's in-process driver lease.
		type Admission = { action: "restore" | "adopt" | "skip"; release?(): void };
		const admissionKey = Symbol.for("wirebabel.omp.subagent-restore-admission.v1");
		// SAFETY: this versioned, process-local capability is installed only by trusted extensions.
		const host = globalThis as typeof globalThis & {
			[admissionKey]?: (request: { parentFile: string; childFile: string; agentId: string }) => Promise<Admission>;
		};
		const restorable = hasRestorableTurn(sub.entries);
		let admission: Admission | undefined;
		try {
			admission = await host[admissionKey]?.({ parentFile: sessionFile, childFile: sessionFileOfRef, agentId: id });
			if (admission?.action === "skip") continue;
			// An idle standalone child reattaches without receiving a new prompt. Ordinary
			// idle persisted children remain parked; only a reclaimed incarnation is revived.
			if (admission && (restorable || admission.action === "adopt")) {
				await AgentLifecycleManager.global().ensureLive(id);
			}
		} catch (error) {
			logger.warn("Subagent restore admission or reattachment failed; not restored", { id, error });
			continue;
		} finally {
			admission?.release?.();
		}
		if (!restorable) continue;
		const agentName = persistedAgentName(ref.displayName, init);
		const steps = readStepProgress(sub.entries);
		manager.register(
			"task",
			id,
			async ({ signal }) => {
				const result = await runSubagentFollowUpTurn({
					id,
					agent: persistedAgentDefinition(ref.displayName, init),
					message: init.task,
					restore: true,
					steps,
					workPoolYieldItems: init.workPoolYieldItems,
					outputSchema: init.outputSchema,
					outputSchemaMode: init.outputSchemaMode,
					signal,
					eventBus: options.eventBus,
					subagentEventBus: options.subagentEventBus,
					artifactsDir: path.dirname(sessionFileOfRef),
					maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
					...softRequestBudgetFor(agentName, session.settings),
				});
				const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
				const structuredOutput = result.structuredOutput;
				if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
					throw new AsyncJobError(text, structuredOutput);
				}
				return structuredOutput ? { text, structured: structuredOutput } : text;
			},
			{ id, agentId: id, ownerId: ref.parentId },
		);
		restored.push(id);
	}
	if (restored.length > 0) logger.info("Restored interrupted subagents", { ids: restored });
	return restored;
}

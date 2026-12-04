import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentViewSessionManager } from "../../session/agent-session-handle";
import type { SessionEntry } from "../../session/session-entries";
import { sameMessageContent, sessionMessagePersistenceKey } from "../../session/turn-persistence";

export interface TranscriptCursor {
	readonly journal: readonly SessionEntry[];
	readonly sessionId: string;
	readonly cwd: string;
	readonly revision: number | undefined;
	readonly length: number;
	readonly leaf: string | null;
}

export function readTranscriptCursor(manager: AgentViewSessionManager): TranscriptCursor {
	const journal = manager.getEntriesView();
	return {
		journal,
		sessionId: manager.getSessionId(),
		cwd: manager.getCwd(),
		revision: manager.bodyRevision,
		length: journal.length,
		leaf: manager.getLeafId(),
	};
}

function sameJournal(before: TranscriptCursor, after: TranscriptCursor): boolean {
	return (
		before.journal === after.journal &&
		before.sessionId === after.sessionId &&
		before.cwd === after.cwd &&
		before.revision === after.revision
	);
}

export function sameTranscriptCursor(before: TranscriptCursor, after: TranscriptCursor): boolean {
	return sameJournal(before, after) && before.length === after.length && before.leaf === after.leaf;
}

const UNCHANGED: SessionEntry[] = [];

/** Undefined means a cold replay is required, not an empty delta. Never walks the retained prefix. */
export function transcriptSuffix(before: TranscriptCursor, after: TranscriptCursor): SessionEntry[] | undefined {
	if (!isTranscriptAppend(before, after)) return undefined;
	return before.length === after.length ? UNCHANGED : after.journal.slice(before.length, after.length);
}

/** Check the append-only journal and, for a live checkpoint, account for every newly painted message. */
export function isTranscriptAppend(
	before: TranscriptCursor,
	after: TranscriptCursor,
	rendered?: readonly AgentMessage[],
): boolean {
	if (!sameJournal(before, after) || before.length > after.length) return false;
	if (before.length === after.length) return before.leaf === after.leaf && !rendered?.length;

	let parent = before.leaf;
	let newTurn = false;
	let painted = 0;
	let calls: Set<string> | undefined;
	for (let i = before.length; i < after.length; i++) {
		const entry = after.journal[i]!;
		if (entry.parentId !== parent) return false;
		parent = entry.id;
		switch (entry.type) {
			case "custom_message":
				if (rendered && entry.display) return false;
				break;
			case "custom":
			case "label":
			case "thinking_level_change":
			case "service_tier_change":
			case "ttsr_injection":
				break;
			case "message": {
				const message = entry.message;
				if (message.role === "user" && message.attribution !== "agent") {
					if (calls?.size) return false;
					newTurn = true;
				} else if (message.role === "assistant") {
					// No mid-turn handoff: the previous turn may still own timing, usage or tool cards.
					if (!newTurn || calls?.size) return false;
					for (const part of message.content) if (part.type === "toolCall") (calls ??= new Set()).add(part.id);
				} else if (message.role === "toolResult") {
					if (!calls?.delete(message.toolCallId)) return false;
				} else {
					return false;
				}
				if (rendered) {
					const shown = rendered[painted++];
					if (
						!shown ||
						(shown !== message &&
							(sessionMessagePersistenceKey(shown) !== sessionMessagePersistenceKey(message) ||
								!sameMessageContent(shown, message)))
					)
						return false;
				}
				break;
			}
			default:
				// Compaction/reset/branch/model/mode changes can alter old presentation or its baseline.
				return false;
		}
	}
	return parent === after.leaf && !calls?.size && (!rendered || painted === rendered.length);
}

/** Owns only detached views. Taking one transfers disposal responsibility back to the composer. */
export class RetainedAgentViews<T extends { dispose(): void }> {
	readonly #views = new Map<string, T>();

	constructor(private readonly capacity: number) {}

	take(id: string): T | undefined {
		const view = this.#views.get(id);
		this.#views.delete(id);
		return view;
	}

	put(id: string, view: T): void {
		this.delete(id);
		this.#views.set(id, view);
		if (this.#views.size > this.capacity) this.delete(this.#views.keys().next().value!);
	}

	delete(id: string): void {
		this.take(id)?.dispose();
	}

	clear(): void {
		for (const view of this.#views.values()) view.dispose();
		this.#views.clear();
	}
}

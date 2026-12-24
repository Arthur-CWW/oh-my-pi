import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ReplyPosition } from "@oh-my-pi/pi-ai";
import type { TimelineBreak } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { isRecord } from "@oh-my-pi/pi-utils";

/** Custom type of an IRC message a session received; see `IrcBridge.deliver`. */
const IRC_INCOMING = "irc:incoming";

function replyPosition(value: unknown): ReplyPosition | undefined {
	if (!isRecord(value)) return undefined;
	const { timestamp, contentIndex } = value;
	if (
		typeof timestamp !== "number" ||
		!Number.isFinite(timestamp) ||
		typeof contentIndex !== "number" ||
		!Number.isSafeInteger(contentIndex) ||
		contentIndex < 0
	) {
		return undefined;
	}
	return { timestamp, contentIndex };
}

/**
 * A transcript row that belongs inside an assistant reply which was still streaming when it happened, and where
 * the journal keeps it instead: a live steer is journaled before the reply it entered (`before`), an IRC message
 * observed mid-reply after it, once it reached the model (`after`).
 */
export interface ReplyPlacement {
	position: ReplyPosition;
	journaled: "before" | "after";
}

/**
 * Where `message` belongs inside a reply: a live steer's `steeredReply` (`details.steeredReply` for a
 * user-attributed custom prompt), or an IRC card's `details.observedInReply`. Older journals carry neither;
 * their rows keep their journal position.
 */
export function replyPlacement(message: AgentMessage): ReplyPlacement | undefined {
	let position: ReplyPosition | undefined;
	let journaled: ReplyPlacement["journaled"] = "before";
	if (message.role === "user") {
		if (message.liveSteered === true) position = replyPosition(message.steeredReply);
	} else if (message.role === "custom" && isRecord(message.details)) {
		if (message.customType === IRC_INCOMING) {
			position = replyPosition(message.details.observedInReply);
			journaled = "after";
		} else if (message.attribution === "user" && message.details.liveSteered === true) {
			position = replyPosition(message.details.steeredReply);
		}
	}
	return position ? { position, journaled } : undefined;
}

/** A row drawn inside its reply, and the timeline break it opens there. */
export interface PlacedRow extends TimelineBreak {
	message: AgentMessage;
}

/**
 * Pair each placed row of a replayed transcript with its reply: the nearest assistant message on the side the
 * journal keeps it, when that message's `timestamp` matches. Unpaired rows keep their own position.
 */
export function pairPlacedRows(messages: readonly AgentMessage[]): Map<AssistantMessage, PlacedRow[]> {
	const paired = new Map<AssistantMessage, PlacedRow[]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const placement = replyPlacement(message);
		if (!placement) continue;
		const step = placement.journaled === "before" ? 1 : -1;
		let reply: AgentMessage | undefined;
		for (let next = index + step; next >= 0 && next < messages.length && !reply; next += step) {
			if (messages[next]!.role === "assistant") reply = messages[next];
		}
		if (reply?.role !== "assistant" || reply.timestamp !== placement.position.timestamp) continue;
		const rows = paired.get(reply) ?? [];
		rows.push({ message, contentIndex: placement.position.contentIndex, id: replyBreakId(reply, rows.length) });
		paired.set(reply, rows);
	}
	return paired;
}

/** Segment key of the `ordinal`-th row placed in a reply; never collides with a tool-call id. */
export function replyBreakId(reply: Pick<AssistantMessage, "timestamp">, ordinal: number): string {
	return `\u0000reply-row:${reply.timestamp}:${ordinal}`;
}

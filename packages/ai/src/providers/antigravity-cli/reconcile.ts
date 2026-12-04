/** Maps omp's per-step transcript onto one stateful agy turn. */
import { createHash } from "node:crypto";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import type {
	AntigravityCliCheckpoint,
	DeveloperMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "../../types";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import toolResultImagesTemplate from "./tool-result-images.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

/** The exact leading transcript represented by the live conversation. */
export interface Ledger {
	count: number;
	digest: string;
	pendingToolCallId?: string;
	/** {@link messageDigest} of each of the `count` messages; held in memory only. */
	messageDigests: readonly string[];
}

/**
 * Per-message fingerprints a persisted turn-end receipt carries, ending at its own
 * step. Bounded so long transcripts never write O(n) data onto every turn end; a
 * retained suffix longer than this cannot be proven and reseeds.
 */
export const RECEIPT_MESSAGE_DIGESTS = 64;

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

export type TurnPlan =
	| { kind: "resume"; toolResult?: ToolResultMessage; input: InputMessage[] }
	| {
			kind: "restore";
			conversationId: string;
			digest: string;
			checkpoint: AntigravityCliCheckpoint;
			replay: Message[];
			reason: string;
	  }
	| { kind: "fresh"; replay: Message[]; reason: string };

/**
 * Continue the live conversation, else fork a recorded turn end, else reseed.
 *
 * The native conversation is anchored by the receipt agy's step wrote onto its
 * own assistant message (`providerPayload`). An exact prefix digest always
 * proves it. omp also rewrites earlier history in place, but only to project it
 * more cheaply: a compaction or branch summary replaces the head, and pruning or
 * shaking blanks tool output (`prunedAt`). A divergent history is a new branch,
 * which drops every later assistant message and therefore its receipt. So a
 * prefix whose only divergence is explained by such a marker, ending on the
 * unedited receipt step, still names the native state, which holds strictly
 * more than omp's rewritten view. Reseeding there would trade agy's full context
 * for a 160 KB replay on every prune or compaction.
 */
export function planTurn(messages: readonly Message[], ledger: Ledger | undefined): TurnPlan {
	const digests = new DigestIndex(messages);
	const anchor = ledger ? liveAnchor(messages, ledger, digests) : "no-live-ledger";
	let reason: string;
	if (typeof anchor !== "number") reason = anchor;
	else {
		const input: InputMessage[] = [];
		let toolResult: ToolResultMessage | undefined;
		reason = "";
		for (let index = anchor + 1; index < messages.length; index++) {
			const message = messages[index]!;
			if (isInputMessage(message)) {
				if (message.role === "user" && message.historyRewriteAt !== undefined) {
					reason = "rewrite-after-live-anchor";
					break;
				}
				input.push(message);
			} else if (message.role === "toolResult") {
				if (toolResult || message.toolCallId !== ledger?.pendingToolCallId) {
					reason = toolResult ? "additional-tool-result" : "unexpected-tool-result";
					break;
				}
				toolResult = message;
			} else {
				reason = `unexpected-${message.role}-after-live-anchor`;
				break;
			}
		}
		if (!reason) {
			if (ledger?.pendingToolCallId === undefined || toolResult) return { kind: "resume", toolResult, input };
			reason = "missing-pending-tool-result";
		}
	}
	const checkpointIndices = new Set<number>();
	let maxCheckpointIndex = -1;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		checkpointIndices.add(index);
		maxCheckpointIndex = index;
	}
	if (checkpointIndices.size > 0) {
		digests.preparePrefixes(checkpointIndices, maxCheckpointIndex);
	}
	for (let index = maxCheckpointIndex; index >= 0; index--) {
		if (!checkpointIndices.has(index)) continue;
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint || !receiptHolds(messages, index, payload, digests)) {
			continue;
		}
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			replay: messages.slice(index + 1),
			reason,
		};
	}
	return { kind: "fresh", replay: [...messages], reason };
}

/** Lazily caches rolling prefix digests and per-message digests so planTurn stays O(N) even across many invalidated checkpoints. */
class DigestIndex {
	readonly #messages: readonly Message[];
	readonly #prefixDigests = new Map<number, string>();
	readonly #messageDigests: (string | undefined)[];
	#prefixPrepared = false;

	constructor(messages: readonly Message[]) {
		this.#messages = messages;
		this.#messageDigests = new Array(messages.length);
	}

	preparePrefixes(indices: ReadonlySet<number>, limit: number): void {
		if (this.#prefixPrepared || limit < 0) return;
		this.#prefixPrepared = true;
		const hash = createHash("sha256");
		for (let i = 0; i <= limit; i++) {
			const serialized = stableStringifyJson(messageContent(this.#messages[i]!));
			hash.update(serialized);
			hash.update("\n");
			if (this.#messageDigests[i] === undefined) {
				this.#messageDigests[i] = serializedDigest(serialized);
			}
			if (indices.has(i)) {
				this.#prefixDigests.set(i, hash.copy().digest("hex"));
			}
		}
	}

	prefixDigest(index: number): string {
		const cached = this.#prefixDigests.get(index);
		if (cached !== undefined) return cached;
		const digest = transcriptDigest(this.#messages.slice(0, index + 1));
		this.#prefixDigests.set(index, digest);
		return digest;
	}

	messageDigestAt(index: number): string {
		let digest = this.#messageDigests[index];
		if (digest === undefined) {
			digest = messageDigest(this.#messages[index]!);
			this.#messageDigests[index] = digest;
		}
		return digest;
	}
}

/** Index of the assistant step the live conversation ended on, when something new follows it. */
function liveAnchor(messages: readonly Message[], ledger: Ledger, digests: DigestIndex): number | string {
	if (messages.length >= ledger.count && digests.prefixDigest(ledger.count - 1) === ledger.digest) {
		return messages.length > ledger.count ? ledger.count - 1 : "nothing-after-live-anchor";
	}
	// The ledger's digest is the receipt its own step recorded on the assistant message.
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || payload.digest !== ledger.digest) continue;
		const proven = receiptHolds(
			messages,
			index,
			{
				digest: ledger.digest,
				messageDigests: ledger.messageDigests,
				messageCount: ledger.count,
			},
			digests,
		);
		if (!proven) return "live-receipt-mismatch";
		return index === messages.length - 1 ? "nothing-after-live-anchor" : index;
	}
	return "live-anchor-not-found";
}

/**
 * Whether `messages[index]`'s receipt still describes the native prefix (see {@link planTurn}).
 *
 * Without an exact prefix digest, the current prefix is aligned backwards from
 * the receipt step against the recorded per-message digests. Every retained
 * message must match its recorded digest, except a tool result blanked in place
 * (`prunedAt`) whose call is in a matched assistant step. The walk may stop only
 * at a compaction or branch summary that was not in the recorded transcript (the
 * rewritten head), or at the transcript start with every recorded message used.
 * Any other insertion, removal or edit, or a retained suffix longer than the
 * recorded digests, is unproven and reseeds.
 */
function receiptHolds(
	messages: readonly Message[],
	index: number,
	receipt: { digest: string; messageDigests?: readonly string[]; messageCount?: number },
	digests: DigestIndex,
): boolean {
	if (digests.prefixDigest(index) === receipt.digest) return true;
	const recorded = receipt.messageDigests;
	if (!recorded?.length || recorded.length > (receipt.messageCount ?? 0)) return false;
	const matchedCalls = new Set<string>();
	const prunedCalls: string[] = [];
	let position = recorded.length - 1;
	for (let current = index; current >= 0; current--, position--) {
		const message = messages[current]!;
		if (position >= 0 && digests.messageDigestAt(current) === recorded[position]) {
			if (message.role === "assistant")
				for (const part of message.content) if (part.type === "toolCall") matchedCalls.add(part.id);
			continue;
		}
		// The receipt's own step must be unedited.
		if (current === index) return false;
		if (message.role === "user" && message.historyRewriteAt !== undefined) {
			return prunedCalls.every(id => matchedCalls.has(id));
		}
		if (position >= 0 && message.role === "toolResult" && message.prunedAt !== undefined) {
			prunedCalls.push(message.toolCallId);
			continue;
		}
		return false;
	}
	return position === -1 && recorded.length === receipt.messageCount && prunedCalls.every(id => matchedCalls.has(id));
}

/** Fingerprint model-visible ordered content, excluding timestamps, usage and presentation metadata. */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = createHash("sha256");
	for (const message of messages) {
		hash.update(stableStringifyJson(messageContent(message)));
		hash.update("\n");
	}
	return hash.digest("hex");
}

/** {@link transcriptDigest} plus every message's {@link messageDigest}, from one serialization pass. */
export function transcriptFingerprint(messages: readonly Message[]): { digest: string; messageDigests: string[] } {
	const hash = createHash("sha256");
	const messageDigests: string[] = [];
	for (const message of messages) {
		const serialized = stableStringifyJson(messageContent(message));
		hash.update(serialized);
		hash.update("\n");
		messageDigests.push(serializedDigest(serialized));
	}
	return { digest: hash.digest("hex"), messageDigests };
}

/** 64-bit structural fingerprint of one message's model-visible content. */
export function messageDigest(message: Message): string {
	return serializedDigest(stableStringifyJson(messageContent(message)));
}

function serializedDigest(serialized: string): string {
	return createHash("sha256").update(serialized).digest("hex").slice(0, 16);
}

// Stay below agy's per-message cap, including UTF-8, JSON escaping and ACP's envelope.
const REPLAY_PROMPT_BYTES = 160_000 - 1_024;
const REPLAY_TASK_BYTES = 8_192;

/** Bound replay without losing the opening task, live input or newest rewrite summary. */
export function replayPrompt(
	replay: readonly Message[],
	sessionFile?: string,
	onShortened?: () => void,
	scope: "fresh" | "restore" = "fresh",
): ContentBlock[] {
	let split = replay.length;
	while (split > 0) {
		const message = replay[split - 1]!;
		if (!isInputMessage(message) || (message.role === "user" && message.historyRewriteAt !== undefined)) break;
		split--;
	}
	let live = replay.slice(split).flatMap(message => (isInputMessage(message) ? inputBlocks(message) : []));
	const liveBytes = blocksBytes(live) + 2;
	if (split === 0) {
		if (liveBytes <= REPLAY_PROMPT_BYTES) return live;
		onShortened?.();
		return spillReplayBlocks(live, REPLAY_PROMPT_BYTES - 2, "Live input");
	}
	const turns = replayTurns(replay);
	const active = turns.at(-1);
	const chunks = turns
		.filter(turn => turn.start < split)
		.map(turn => ({
			...turn,
			blocks: replayBlocks(replay.slice(turn.start, Math.min(turn.end, split))),
		}));
	const opening: ContentBlock = { type: "text", text: prompt.render(transcriptTemplate, {}) };
	const closing: ContentBlock = { type: "text", text: "</conversation-checkpoint>" };
	const fixedBytes = blocksBytes([opening, closing]) + liveBytes;
	const sizes = chunks.map(chunk => blocksBytes(chunk.blocks));
	if (fixedBytes + sizes.reduce((sum, size) => sum + size, 0) <= REPLAY_PROMPT_BYTES) {
		return [opening, ...chunks.flatMap(chunk => chunk.blocks), closing, ...live];
	}
	onShortened?.();
	const omission: ContentBlock = {
		type: "text",
		text:
			"[Checkpoint replay shortened to fit the ACP prompt budget. Earlier middle turns or tool details were omitted. " +
			"Full history remains in the session JSONL on disk" +
			(sessionFile && Buffer.byteLength(JSON.stringify(sessionFile)) <= 1_024
				? `: ${JSON.stringify(sessionFile)}.`
				: "; locate it with omp-session read or the session/history tools.") +
			" Read it if needed; do not repeat completed work. Re-read any skill or reference instructions loaded earlier" +
			" (for example operating rules) instead of relying on results this replay omitted.]",
	};
	const retained = new Set<number>();
	let remaining = REPLAY_PROMPT_BYTES - fixedBytes - blocksBytes([omission]);
	// Restoring a provider session mid-tool-loop carries the active turn first.
	const activeIndex = chunks.findIndex(chunk => chunk.start === active?.start && !chunk.summary);
	if (activeIndex !== -1) {
		retained.add(activeIndex);
		remaining -= sizes[activeIndex]!;
	}
	// The newest rewrite summary is irreplaceable session state, not optional history.
	const summaryIndex = chunks.findLastIndex(chunk => chunk.summary);
	if (summaryIndex !== -1) {
		retained.add(summaryIndex);
		remaining -= sizes[summaryIndex]!;
	}
	if (remaining < 0 && activeIndex !== -1) {
		const chunk = chunks[activeIndex]!;
		const messages = replay.slice(chunk.start, Math.min(chunk.end, split));
		const newestCall = messages.findLastIndex(message =>
			message.role === "assistant" && message.content.some(part => part.type === "toolCall"),
		);
		const replaceActive = (blocks: ContentBlock[]) => {
			const bytes = blocksBytes(blocks);
			remaining += sizes[activeIndex]! - bytes;
			chunk.blocks = blocks;
			sizes[activeIndex] = bytes;
		};
		const olderResult = (_message: ToolResultMessage, index: number) => index <= newestCall;
		replaceActive(replayBlocks(messages, olderResult));
		if (remaining < 0) {
			// Assistant drafts and tool arguments are also on disk. Prefer retaining
			// the full newest result over any of that already-acted-on content.
			replaceActive(replayBlocks(messages, olderResult, true));
			if (remaining < 0) replaceActive(replayBlocks(messages, () => true, true));
			if (remaining < 0) replaceActive(replayBlocks(messages, () => true, true, false));
			if (remaining < 0) {
				const pointer = replaySpillMarker("Older active inputs and the active tool transcript");
				let budget = remaining + sizes[activeIndex]! - blocksBytes([pointer]);
				const newestInputs: ContentBlock[][] = [];
				for (let index = messages.length - 1; index >= 0 && budget > 0; index--) {
					const message = messages[index]!;
					if (!isInputMessage(message)) continue;
					const blocks = replayBlocks([message]);
					const size = blocksBytes(blocks);
					if (size > budget) break;
					newestInputs.push(blocks);
					budget -= size;
				}
				replaceActive(budget < 0 ? [] : [pointer, ...newestInputs.reverse().flat()]);
			}
		}
	}
	if (remaining < 0) {
		if (summaryIndex !== -1) {
			const summary = chunks[summaryIndex]!;
			const summaryBytes = sizes[summaryIndex]!;
			// If live input alone crowds out the summary, reserve a useful excerpt
			// rather than spending the whole budget on either section.
			const budget = Math.max(8_192, remaining + summaryBytes);
			if (summaryBytes > budget) {
				summary.blocks = spillReplayBlocks(summary.blocks, budget, "Newest rewrite summary");
				remaining += summaryBytes - blocksBytes(summary.blocks);
			}
		}
		if (remaining < 0) {
			live = spillReplayBlocks(live, liveBytes + remaining - 2, "Live input");
			remaining += liveBytes - (blocksBytes(live) + 2);
		}
	}
	assertReplayBudget(REPLAY_PROMPT_BYTES - remaining, sessionFile);
	let head: ContentBlock[] = [];
	// A restored native prefix already contains the assignment. On a fresh replay,
	// an active opening task was already budgeted above; an older task uses spare bytes only.
	const first = replay[0];
	if (scope === "fresh" && activeIndex !== 0 && first?.role === "user" && first.historyRewriteAt === undefined) {
		head = replayTask(first, Math.min(REPLAY_TASK_BYTES, remaining));
		remaining -= blocksBytes(head);
		const chunk = chunks[0]!;
		chunk.blocks = replayBlocks(replay.slice(1, Math.min(chunk.end, split)));
		sizes[0] = blocksBytes(chunk.blocks);
	}
	// Older compaction/branch summaries may still be useful when they fit.
	for (let index = chunks.length - 1; index >= 0; index--) {
		if (!retained.has(index) && chunks[index]!.summary && sizes[index]! <= remaining) {
			retained.add(index);
			remaining -= sizes[index]!;
		}
	}
	for (let index = chunks.length - 1; index >= 0; index--) {
		if (retained.has(index) || chunks[index]!.summary) continue;
		if (sizes[index]! > remaining) break;
		retained.add(index);
		remaining -= sizes[index]!;
	}
	return [
		opening,
		...head,
		omission,
		...chunks.flatMap((chunk, index) => (retained.has(index) ? chunk.blocks : [])),
		closing,
		...live,
	];
}

export class AgyCheckpointBudgetError extends Error {}

function assertReplayBudget(bytes: number, sessionFile: string | undefined): void {
	if (bytes <= REPLAY_PROMPT_BYTES) return;
	throw new AgyCheckpointBudgetError(
		"Antigravity CLI checkpoint exceeds the safe ACP prompt limit (160 KB): " +
			"the newest summary, active turn and live input cannot be replayed intact. Compact the session before retrying. " +
			"Full history remains in the session JSONL on disk" +
			(sessionFile ? `: ${JSON.stringify(sessionFile)}.` : "; locate it with the session/history tools."),
	);
}

/** Only cut at user-turn boundaries outside a complete tool-call/result group. */
function replayTurns(messages: readonly Message[]): { start: number; end: number; summary: boolean }[] {
	const turns: { start: number; end: number; summary: boolean }[] = [];
	const resultPositions = new Map<string, number>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "toolResult") resultPositions.set(message.toolCallId, index);
	}
	const pending = new Set<string>();
	let start = 0;
	let sawOutput = false;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "user" && message.historyRewriteAt !== undefined && pending.size === 0) {
			if (start < index) turns.push({ start, end: index, summary: false });
			turns.push({ start: index, end: index + 1, summary: true });
			start = index + 1;
			sawOutput = false;
			continue;
		}
		if (isInputMessage(message) && sawOutput && pending.size === 0) {
			turns.push({ start, end: index, summary: false });
			start = index;
			sawOutput = false;
		}
		if (message.role === "assistant") {
			sawOutput = true;
			for (const part of message.content) {
				// An interrupted call without any result must not pin all later turns.
				if (part.type === "toolCall" && (resultPositions.get(part.id) ?? -1) > index) pending.add(part.id);
			}
		} else if (message.role === "toolResult") {
			sawOutput = true;
			pending.delete(message.toolCallId);
		}
	}
	if (start < messages.length) turns.push({ start, end: messages.length, summary: false });
	return turns;
}

/** Add one comma per block; together with two brackets this conservatively sizes the array. */
function blocksBytes(blocks: readonly ContentBlock[]): number {
	return blocks.reduce((size, block) => size + Buffer.byteLength(JSON.stringify(block), "utf8") + 1, 0);
}

function replaySpillMarker(section: string): ContentBlock {
	return {
		type: "text",
		text: `[${section} shortened for checkpoint replay. If needed, look up omitted content with omp-session read or the session/history tools; do not repeat completed work.]`,
	};
}

/** Keep two excerpts, clipping at code-point boundaries and never splitting an image. */
function spillReplayBlocks(blocks: readonly ContentBlock[], budget: number, section: string): ContentBlock[] {
	const marker = replaySpillMarker(section);
	const available = budget - blocksBytes([marker]);
	const head: ContentBlock[] = [];
	const tail: ContentBlock[] = [];
	let left = Math.floor(available / 2);
	let index = 0;
	let headText = 0;
	for (; index < blocks.length; index++) {
		const block = blocks[index]!;
		const size = blocksBytes([block]);
		if (size > left) {
			if (block.type === "text") {
				const excerpt = clipReplayText(block.text, left, false);
				headText = excerpt.length;
				if (excerpt) head.push({ type: "text", text: excerpt });
			}
			break;
		}
		head.push(block);
		left -= size;
	}
	let right = available - blocksBytes(head);
	for (let end = blocks.length - 1; end >= index; end--) {
		const block = blocks[end]!;
		const size = blocksBytes([block]);
		if (size > right || (end === index && headText > 0)) {
			if (block.type === "text") {
				const excerpt = clipReplayText(end === index ? block.text.slice(headText) : block.text, right, true);
				if (excerpt) tail.push({ type: "text", text: excerpt });
			}
			break;
		}
		tail.push(block);
		right -= size;
	}
	return [...head, marker, ...tail.reverse()];
}

function clipReplayText(text: string, budget: number, fromEnd: boolean): string {
	const excerpt = (length: number) => fromEnd ? text.slice(text.length - length) : text.slice(0, length);
	let lo = 0;
	let hi = Math.max(0, Math.min(text.length, budget));
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (blocksBytes([{ type: "text", text: excerpt(mid) }]) <= budget) lo = mid;
		else hi = mid - 1;
	}
	const edge = fromEnd ? text.charCodeAt(text.length - lo) : text.charCodeAt(lo - 1);
	if (lo > 0 && (fromEnd ? edge >= 0xdc00 && edge <= 0xdfff : edge >= 0xd800 && edge <= 0xdbff)) lo--;
	return excerpt(lo);
}

/** Preserve the start of a large assignment without spending the recent-history budget on it. */
function replayTask(task: UserMessage, budget: number): ContentBlock[] {
	const start: ContentBlock = { type: "text", text: "<user>" };
	const end: ContentBlock = { type: "text", text: "</user>" };
	const envelopeBytes = blocksBytes([start, end]);
	if (budget <= envelopeBytes) return [];
	const input = inputBlocks(task);
	if (blocksBytes(input) <= budget - envelopeBytes) return [start, ...input, end];
	const shortened: ContentBlock = { type: "text", text: "[Opening task shortened; see the full session history.]" };
	let remaining = budget - envelopeBytes - blocksBytes([shortened]);
	if (remaining <= 0) return [];
	const head: ContentBlock[] = [start];
	for (const block of input) {
		// Images are indivisible. Keep looking for task text if an attachment does not fit.
		if (block.type === "image" && block.data.length > remaining) continue;
		const size = blocksBytes([block]);
		if (size <= remaining) {
			head.push(block);
			remaining -= size;
			continue;
		}
		if (block.type !== "text") continue;
		const excerpt = clipReplayText(block.text, remaining, false);
		if (excerpt) head.push({ type: "text", text: excerpt });
		break;
	}
	if (head.length === 1) return [];
	head.push(shortened, end);
	return head;
}

function replayBlocks(
	messages: readonly Message[],
	omitResult?: (message: ToolResultMessage, index: number) => boolean,
	compactAssistant = false,
	includePreview = true,
): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const tag = message.role === "toolResult" ? "tool_result" : message.role;
		const attrs =
			message.role === "toolResult"
				? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
				: "";
		blocks.push({ type: "text", text: `<${tag}${attrs}>` });
		if (message.role === "toolResult" && omitResult?.(message, index)) {
			const firstText = includePreview ? message.content.find(part => part.type === "text") : undefined;
			blocks.push({
				type: "text",
				text: "[Result shortened for checkpoint replay. Full result for this call is in the session JSONL named above; do not rerun the call.]" +
					(firstText ? `\nPreview: ${firstText.text.slice(0, 256)}` : ""),
			});
			blocks.push({ type: "text", text: `</${tag}>` });
			continue;
		}
		if (message.role === "assistant" && compactAssistant) {
			for (const part of message.content) {
				if (part.type !== "toolCall") continue;
				blocks.push({ type: "text", text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>[Arguments in session JSONL]</tool_call>` });
			}
			blocks.push({ type: "text", text: `</${tag}>` });
			continue;
		}
		if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
		else
			for (const part of message.content) {
				switch (part.type) {
					case "text":
						blocks.push({ type: "text", text: part.text });
						break;
					case "image":
						blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
						break;
					case "thinking":
						blocks.push({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
						break;
					case "toolCall":
						blocks.push({
							type: "text",
							text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</tool_call>`,
						});
						break;
				}
			}
		blocks.push({ type: "text", text: `</${tag}>` });
	}
	return blocks;
}

/** Supply the actual delayed result only after agy's old prompt has confirmed cancellation. */
export function lateToolResultPrompt(result: ToolResultMessage): ContentBlock[] {
	return [
		{
			type: "text",
			text: prompt.render(lateToolResultTemplate, {
				toolName: result.toolName,
				toolCallId: result.toolCallId,
				isError: result.isError,
			}),
		},
		...contentBlocks(result.content),
		{ type: "text", text: "</tool_result>" },
	];
}

/** Deliver MCP tool-result images as ACP prompt blocks because agy offloads MCP media to unexposed files. */
export function toolResultImagesPrompt(result: ToolResultMessage): ContentBlock[] {
	const images = result.content.filter((part): part is ImageContent => part.type === "image");
	if (images.length === 0) return [];
	return [
		{
			type: "text",
			text: prompt.render(toolResultImagesTemplate, {
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				isError: result.isError,
			}),
		},
		...contentBlocks(images),
		{ type: "text", text: "</tool_result>" },
	];
}

/** ACP input preserves text/image ordering and the complete image bytes. */
export function inputBlocks(message: InputMessage): ContentBlock[] {
	return contentBlocks(message.content);
}

/** Whether a transcript message can be sent directly as ACP user input. */
export function isInputMessage(message: Message): message is InputMessage {
	return message.role === "user" || message.role === "developer";
}

function contentBlocks(content: string | readonly (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

function messageContent(message: Message): unknown {
	const content =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.flatMap((part): unknown[] => {
					switch (part.type) {
						case "text":
							return [{ type: part.type, text: part.text }];
						case "image":
							return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
						case "thinking":
							return [{ type: part.type, thinking: part.thinking }];
						case "toolCall":
							return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
						// Opaque blocks from other providers are not sent to agy.
						default:
							return [];
					}
				});
	return message.role === "toolResult"
		? {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				content,
			}
		: { role: message.role, content };
}

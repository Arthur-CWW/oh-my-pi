import type {
	Api,
	AssistantMessage,
	Context,
	DisplayToolContent,
	Message,
	Model,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { cloneJsonTree, isRecord } from "@oh-my-pi/pi-utils";
import { createPrunedNotice, DEFAULT_PRUNE_CONFIG } from "./compaction/pruning";
import type { AgentMessage } from "./types";

type Replay = NonNullable<DisplayToolContent["replay"]>;

function acceptsToolHistoryPairs(api: Api): boolean {
	// These transports serialize foreign tool calls and results as paired history.
	// For transports with opaque/server-owned replay (and unknown extension APIs),
	// prefer text over assuming their protocol accepts generic function-call pairs.
	switch (api) {
		case "anthropic-messages":
		case "apple-foundation-models":
		case "azure-openai-responses":
		case "bedrock-converse-stream":
		case "cursor-agent":
		case "devin-agent":
		case "factory-droid-agent":
		case "google-gemini-cli":
		case "google-generative-ai":
		case "google-vertex":
		case "kiro-api":
		case "ollama-chat":
		case "openai-codex-responses":
		case "openai-completions":
		case "openai-responses":
		case "openrouter":
			return true;
		default:
			return false;
	}
}

function describeReplay(block: DisplayToolContent, replay: Replay, output: string): string {
	const { command } = replay.arguments;
	const details = block.result?.details;
	const exitCode = isRecord(details) && typeof details.exitCode === "number" ? details.exitCode : undefined;
	const action = block.status === "completed" ? "ran" : "started";
	const subject = typeof command === "string" ? `${block.name}: ${command}` : block.name;
	const outcome =
		block.status !== "completed"
			? " → result unconfirmed"
			: exitCode !== undefined
				? ` → exit ${exitCode}`
				: block.result?.isError
					? " → error"
					: "";
	return `[${replay.source} ${action} ${subject}${outcome}]${output ? `\n${output}` : ""}`;
}

/** Size estimate that picks elided replays; every counter must pick the same set, so it is not encoding-specific. */
function replayOutputTokens(replay: Replay): number {
	return Math.ceil(replay.output.length / 4);
}

/** The text a reader receives in place of an elided replay output. */
function elidedReplayNotice(replay: Replay): string {
	return createPrunedNotice(replayOutputTokens(replay));
}

/**
 * Durable, branch-bound reference to one tool call's full journaled output,
 * served by the coding agent's `history://current/tool/<callId>` route.
 */
export function toolOutputReference(toolCallId: string): string {
	return `history://current/tool/${encodeURIComponent(toolCallId)}`;
}

/**
 * The output another model receives for a replayed tool card: the replay, or
 * the pruned notice when `elided`. Whenever that is shorter than the journaled
 * result, it names the reference the model can read for the rest.
 */
export function replayOutputText(block: DisplayToolContent, replay: Replay, elided: boolean): string {
	const body = elided ? elidedReplayNotice(replay) : replay.output;
	let full = 0;
	for (const part of block.result?.content ?? []) full += part.type === "text" ? part.text.length : 1;
	if (full === 0 || (!elided && full <= replay.output.length)) return body;
	return `${body}\n[Full output: read ${toolOutputReference(block.id)}]`;
}

/**
 * Ids of provider-executed tool outputs that `reader` receives as an elision
 * notice rather than in full while the session prunes tool output. OMP never
 * ran these tools, so its own tool-output pruning (which rewrites journaled
 * tool results) never saw them; this applies the same policy
 * ({@link DEFAULT_PRUNE_CONFIG}: keep the newest `protectTokens` of output,
 * elide older output only when that saves `minimumSavings`) to the outbound
 * view instead. The journal keeps every output.
 *
 * Only another API's replays count: the provider that ran them holds them
 * natively and is sent none. The set depends only on that provider's turns, so
 * it stays fixed while the reader adds turns of its own (prompt-cache stable).
 */
export function elidedDisplayToolReplays(messages: readonly AgentMessage[], reader: Api | undefined): Set<string> {
	const elided = new Set<string>();
	let protectedTokens = 0;
	let savings = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant" || message.api === reader) continue;
		for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
			const block = message.content[blockIndex];
			if (block.type !== "displayTool" || !block.replay) continue;
			const tokens = replayOutputTokens(block.replay);
			if (protectedTokens < DEFAULT_PRUNE_CONFIG.protectTokens) {
				protectedTokens += tokens;
				continue;
			}
			const saved = tokens - Math.ceil(elidedReplayNotice(block.replay).length / 4);
			if (saved <= 0) continue;
			elided.add(block.id);
			savings += saved;
		}
	}
	return savings >= DEFAULT_PRUNE_CONFIG.minimumSavings ? elided : new Set();
}

export interface DisplayToolProjectionOptions {
	/** Replay as tool-call/result pairs where the transport accepts them (default true); otherwise labelled text. */
	allowPairs?: boolean;
	/** The session prunes tool output: elide old provider-run output ({@link elidedDisplayToolReplays}). */
	pruneOutput?: boolean;
	/**
	 * Replay the reader's own API's cards too. For rebuilding that provider's
	 * native conversation from the journal, which holds none of them; a live
	 * native conversation already has them.
	 */
	replayOwnApi?: boolean;
}

/**
 * Adapt display-only history to one outbound request. Call after any live replay
 * caches have captured context; the returned pairs are never transcript entries.
 */
export function projectDisplayToolHistory(
	context: Context,
	model: Model,
	{ allowPairs = true, pruneOutput = false, replayOwnApi = false }: DisplayToolProjectionOptions = {},
): Context {
	const usePairs =
		allowPairs && !!context.tools?.length && model.supportsTools !== false && acceptsToolHistoryPairs(model.api);
	const nativeApi = replayOwnApi ? undefined : model.api;
	let elided: Set<string> | undefined;
	const messages = projectMessages(context.messages, usePairs, nativeApi, id => {
		elided ??= pruneOutput ? elidedDisplayToolReplays(context.messages, nativeApi) : new Set();
		return elided.has(id);
	});
	return messages === context.messages ? context : { ...context, messages };
}

/**
 * Every tool card as a tool call and its result, whatever API ran it, for a
 * text transcript (a compaction or branch summary's input), which carries no
 * provider's native history.
 */
export function expandDisplayToolHistory(messages: Message[]): Message[] {
	return projectMessages(messages, true, undefined, () => false);
}

function projectMessages(
	source: Message[],
	usePairs: boolean,
	nativeApi: Api | undefined,
	isElided: (id: string) => boolean,
): Message[] {
	let messages: Message[] | undefined;
	for (let index = 0; index < source.length; index++) {
		const message = source[index];
		if (message.role !== "assistant" || !message.content.some(block => block.type === "displayTool")) {
			messages?.push(message);
			continue;
		}
		const projected = (messages ??= source.slice(0, index));
		const usesNativeHistory = message.api === nativeApi;
		// If this assistant turn also issued real calls, retain its tool batch:
		// their results already follow the turn as separate history messages.
		const split = usePairs && !usesNativeHistory && !message.content.some(block => block.type === "toolCall");
		let content: AssistantMessage["content"] = [];
		let results: ToolResultMessage[] | undefined;
		let first = true;
		const flush = () => {
			if (!content.length && !(first && (message.requestControls || message.providerPayload))) return;
			projected.push(
				first
					? { ...message, content }
					: { ...message, content, requestControls: undefined, providerPayload: undefined },
			);
			if (results) for (const result of results) projected.push(result);
			first = false;
		};

		for (const block of message.content) {
			if (block.type !== "displayTool") {
				if (split && results) {
					flush();
					content = [];
					results = undefined;
				}
				content.push(block);
				continue;
			}
			const { replay } = block;
			if (usesNativeHistory || !replay) continue;
			const output = replayOutputText(block, replay, isElided(block.id));
			if (!usePairs) {
				content.push({ type: "text", text: describeReplay(block, replay, output) });
				continue;
			}
			content.push({ type: "toolCall", id: block.id, name: block.name, arguments: cloneJsonTree(replay.arguments) });
			const text =
				block.status === "completed"
					? output
					: output
						? `[Tool result unconfirmed]\n${output}`
						: "[Tool result unconfirmed]";
			(results ??= []).push({
				role: "toolResult",
				toolCallId: block.id,
				toolName: block.name,
				content: [{ type: "text", text }],
				isError: block.result?.isError ?? false,
				timestamp: message.timestamp,
			});
		}
		flush();
	}
	return messages ?? source;
}

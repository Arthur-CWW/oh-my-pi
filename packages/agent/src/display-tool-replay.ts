import type { Api, AssistantMessage, Context, DisplayToolContent, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { cloneJsonTree, isRecord } from "@oh-my-pi/pi-utils";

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

function describeReplay(block: DisplayToolContent, replay: Replay): string {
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
	return `[${replay.source} ${action} ${subject}${outcome}]${replay.output ? `\n${replay.output}` : ""}`;
}

/**
 * Adapt display-only history to one outbound request. Call after any live replay
 * caches have captured context; the returned pairs are never transcript entries.
 */
export function projectDisplayToolHistory(context: Context, model: Model, allowPairs = true): Context {
	const usePairs =
		allowPairs && !!context.tools?.length && model.supportsTools !== false && acceptsToolHistoryPairs(model.api);
	let messages: Context["messages"] | undefined;
	for (let index = 0; index < context.messages.length; index++) {
		const message = context.messages[index];
		if (message.role !== "assistant" || !message.content.some(block => block.type === "displayTool")) {
			messages?.push(message);
			continue;
		}
		const projected = (messages ??= context.messages.slice(0, index));
		const usesNativeHistory = message.api === model.api;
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
			if (!usePairs) {
				content.push({ type: "text", text: describeReplay(block, replay) });
				continue;
			}
			content.push({ type: "toolCall", id: block.id, name: block.name, arguments: cloneJsonTree(replay.arguments) });
			const text =
				block.status === "completed"
					? replay.output
					: replay.output
						? `[Tool result unconfirmed]\n${replay.output}`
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
	return messages ? { ...context, messages } : context;
}

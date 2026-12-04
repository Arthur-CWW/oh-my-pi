import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { parseSpillUrl } from "@oh-my-pi/pi-utils";
import type { AgentMessage, AgentToolCall } from "../types";
import type { SessionEntry } from "./entries";

export interface ProtectedToolContext {
	readonly toolResult: ToolResultMessage;
	readonly toolCall: AgentToolCall | undefined;
}

export type ProtectedToolMatcher = string | ((context: ProtectedToolContext) => boolean);

const SKILL_INTERNAL_URL_PREFIX = "skill://";

/** Map tool-call ids to their calls across `entries[start, end)` (later calls win). */
export function collectToolCallsById(
	entries: readonly SessionEntry[],
	start = 0,
	end = entries.length,
): Map<string, AgentToolCall> {
	const toolCalls = new Map<string, AgentToolCall>();
	for (let i = start; i < end; i++) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") toolCalls.set(block.id, block);
		}
	}
	return toolCalls;
}

/** Return the tool-result message carried by a session entry, if any. */
export function getToolResultMessage(entry: SessionEntry): ToolResultMessage | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as AgentMessage;
	if (message.role !== "toolResult") return undefined;
	return message as ToolResultMessage;
}

/**
 * Extract the `path` argument from a paired `read` tool call, when the result
 * is a `read` result carrying a string path. Returns `undefined` otherwise.
 * Shared primitive for read-targeted protection matchers (skills, plans, …).
 */
export function getReadToolPath({ toolResult, toolCall }: ProtectedToolContext): string | undefined {
	if (toolResult.toolName !== "read" || toolCall?.name !== "read") return undefined;
	const path = (toolCall.arguments as Record<string, unknown>).path;
	return typeof path === "string" ? path : undefined;
}

/**
 * Antigravity CLI sessions relocate the system prompt's operating rules and tool references into
 * session-local native skills that the model reads by filesystem path (`skill://` is not offered).
 * Those reads stand in for the system prompt, so pruning must keep them exactly like skill reads.
 */
const AGY_NATIVE_SKILL_READ =
	/(?:^|\/)\.omp\/agy-guidance\/[0-9a-f-]{36}\/native-skills\/[0-9a-f]{64}\/\.agents\/skills\/[^/]+\/SKILL\.md(?::[^/]*)?$/i;

export function isSkillReadToolResult(context: ProtectedToolContext): boolean {
	const path = getReadToolPath(context);
	return path !== undefined && (path.startsWith(SKILL_INTERNAL_URL_PREFIX) || AGY_NATIVE_SKILL_READ.test(path));
}

/** Whether `path` reads a session spill (`local://N.log`, with or without a selector). */
function isSpillPath(path: string | undefined): boolean {
	return path !== undefined && parseSpillUrl(path) !== undefined;
}

/** Recovery reads of session spills — eliding one only mints another spill and can repeat indefinitely. */
export function isArtifactRecoveryToolResult(context: ProtectedToolContext): boolean {
	if (isSpillPath(getReadToolPath(context))) return true;
	const meta = (context.toolResult.details as { meta?: { source?: { type?: string; value?: string } } } | undefined)
		?.meta;
	return meta?.source?.type === "internal" && isSpillPath(meta.source.value);
}

export function isProtectedToolResult(
	toolResult: ToolResultMessage,
	toolCall: AgentToolCall | undefined,
	matchers: readonly ProtectedToolMatcher[],
): boolean {
	for (const matcher of matchers) {
		if (typeof matcher === "string") {
			if (toolResult.toolName === matcher) return true;
			continue;
		}
		if (matcher({ toolResult, toolCall })) return true;
	}
	return false;
}

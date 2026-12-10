/**
 * Point-in-time fork selection, validation, projection, and immutable seed creation.
 *
 * All operations here are strictly read-only against the source session: they
 * never move the source leaf, never copy unrelated artifacts, and never mutate
 * source messages or entries.
 */
import {
	type AgentMessage,
	canonicalJson,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { findPortableCompactionSummary, getAnthropicCompactionPayload } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	MessageAttribution,
	Model,
	ServiceTierByFamily,
	TextContent,
	Tool,
	ToolResultMessage,
	Usage,
} from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { ModelRegistry } from "../config/model-registry";
import type { CompactionMethod } from "./compaction-methods";
import { DateCwdReminderInjector } from "./date-cwd-reminder";
import { convertToLlm, isEmptyErrorTurn, sanitizeRehydratedOpenAIResponsesAssistantMessage } from "./messages";
import type { PromptSnapshot } from "./preserve-prompt";
import { buildSessionContext, getOpenAiRemoteCompactionPayload } from "./session-context";
import type { CompactionEntry, ForkLineageMetadata, SessionEntry } from "./session-entries";
import { sessionMessagePersistenceKey } from "./turn-persistence";

/** Zeroed usage attached to inherited assistant turns so historical work is never billed or counted on reopen. */
function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Resolved provider/account/endpoint/project privacy scope for a fork source or destination arm. */
export interface ForkDataScope {
	readonly provider: string;
	readonly modelIdentity: string;
	readonly api: Api;
	readonly endpoint: string;
	readonly orgId?: string;
	readonly projectId?: string;
	readonly credentialKind: "oauth" | "api_key" | "runtime" | "config" | "env" | "custom";
	/** Pseudonymous OAuth account+scope hash (from `credentialPinHash`). */
	readonly accountHash?: string;
	/** In-memory-only SHA-256 of resolved key bytes; never logged, serialized, or surfaced in errors. */
	readonly credentialFingerprint?: string;
}

/**
 * Triggering model-request snapshot captured by the parent session right before
 * an assistant response emits a `task({ fork: "here" })` call.
 */
export interface ForkSourceCapture {
	readonly sourceSessionId: string;
	/** Monotonic request token tying this capture to one concrete provider dispatch. */
	readonly requestToken?: string;
	readonly cutLeafId: string | null;
	readonly branchEntryIds: readonly string[];
	/** Latest `reset_boundary` entry ID on the active branch when captured (`undefined` if none). */
	readonly resetBoundaryId?: string;
	/** Persistence key of the final delivered message frozen at `streamFn` dispatch time. */
	readonly deliveredLastMessageKey?: string;
	/** SHA-256 digest of model-visible delivered messages frozen at `streamFn` dispatch (after `context` hooks). */
	readonly deliveredMessagesDigest?: string;
	/** SHA-256 digest of the final post-hook provider wire `input` array (all items, including developer prefix). */
	readonly deliveredWireInputDigest?: string;
	/** SHA-256 digest of the final post-hook provider wire `input` conversation items (excluding leading developer/system items). */
	readonly deliveredWireInputHistoryDigest?: string;
	/** True when a `before_provider_request` hook mutated/filtered the outgoing wire `input`. */
	readonly providerHookMutatedInput?: boolean;
	readonly model: Model;
	readonly thinkingLevel?: string;
	readonly serviceTier?: ServiceTierByFamily;
	readonly promptCacheKey?: string;
	readonly promptSnapshot?: PromptSnapshot;
	readonly dataScope?: ForkDataScope;
	readonly compactionEntryId?: string;
}

/** One replayable item persisted into a forked child's independent journal with `inheritedFromFork: true`. */
export type ForkSeedItem =
	| { readonly kind: "message"; readonly message: AgentMessage }
	| {
			readonly kind: "custom_message";
			readonly customType: string;
			readonly content: string | (TextContent | ImageContent)[];
			readonly display: boolean;
			readonly attribution?: MessageAttribution;
			readonly timestamp: string;
	  }
	| {
			readonly kind: "compaction";
			readonly summary: string;
			readonly shortSummary?: string;
			readonly tokensBefore: number;
			readonly tokensAfter?: number;
			readonly method?: CompactionMethod;
			readonly timestamp: string;
	  }
	| {
			readonly kind: "branch_summary";
			readonly fromId: string;
			readonly summary: string;
			readonly timestamp: string;
	  };

/** One immutable spill artifact materialized for independent child retention. */
export interface PinnedForkArtifact {
	readonly id: string;
	readonly content: string;
}

/** Immutable projected seed ready to materialize into one or more forked child journals. */
export interface ProjectedForkSeed {
	readonly sourceSessionId: string;
	readonly requestedFork: string;
	readonly actualEntryId: string;
	readonly usedTriggerCapture: boolean;
	/** True when projected through a portable text compaction summary or native provider projection. */
	readonly usedPortableProjection: boolean;
	/** Source native provider's cross-model token projection (`contextForOtherModels`), when provided. */
	readonly portableContextProjection?: {
		readonly tokens: number;
		readonly throughEntryId: string;
		readonly trailingMessages: readonly AgentMessage[];
	};
	readonly items: readonly ForkSeedItem[];
	readonly messages: readonly AgentMessage[];
	readonly pinnedArtifactIds: readonly string[];
	readonly pinnedArtifacts: readonly PinnedForkArtifact[];
	readonly pinnedBlobRefs: readonly string[];
}

export class ForkSeedValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ForkSeedValidationError";
	}
}

const NUMERIC_OFFSET_PATTERN = /^[+-]?\d+$/;
const SPILL_URL_PATTERN = /\blocal:\/\/(\d+)\.log\b/g;
const BLOB_REF_PATTERN = /\bblob:sha256:[0-9a-f]{64}\b/gi;
const DATE_CWD_REMINDER_PREFIX_RE = /^<system-reminder>\nToday: [^\n]+; current working directory:/;

function isDateCwdReminderControlMessage(message: Message): boolean {
	if (message.role !== "user") return false;
	if (typeof message.content === "string") {
		return DATE_CWD_REMINDER_PREFIX_RE.test(message.content);
	}
	return (
		message.content.length === 1 &&
		message.content[0]?.type === "text" &&
		DATE_CWD_REMINDER_PREFIX_RE.test(message.content[0].text)
	);
}

function normalizeDeliveredMessageForDigest(message: Message): unknown {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			return { role: "user", content: [{ type: "text", text: message.content }] };
		}
		const blocks = message.content
			.filter(block => !(block.type === "text" && DATE_CWD_REMINDER_PREFIX_RE.test(block.text)))
			.map(block => (block.type === "text" ? { type: "text", text: block.text } : block));
		return { role: "user", content: blocks };
	}
	if (message.role === "assistant") {
		const blocks = message.content.map(block => {
			if (block.type === "text") return { type: "text", text: block.text };
			if (block.type === "toolCall") {
				return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
			}
			if (block.type === "thinking") return { type: "thinking", thinking: block.thinking };
			return block;
		});
		return { role: "assistant", content: blocks };
	}
	if (message.role === "toolResult") {
		const blocks = message.content.map(block => (block.type === "text" ? { type: "text", text: block.text } : block));
		return {
			role: "toolResult",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError === true,
			content: blocks,
		};
	}
	return message;
}

/** Canonicalize any JSON-serializable value (omitting `undefined` object keys just like HTTP wire JSON). */
export function canonicalJsonForWire(value: unknown): string {
	return canonicalJson(JSON.parse(JSON.stringify(value)));
}

/** Deterministic SHA-256 digest of model-visible delivered messages (stripping date/cwd reminder headers and controls). */
export function computeDeliveredMessagesDigest(messages: readonly Message[]): string {
	const normalized = messages
		.filter(message => !isDateCwdReminderControlMessage(message))
		.map(normalizeDeliveredMessageForDigest);
	return new Bun.CryptoHasher("sha256").update(canonicalJsonForWire(normalized)).digest("hex");
}

/** Strip leading top-level `developer`/`system` prompt items from a Responses wire `input` array. */
export function stripLeadingDeveloperItems(input: readonly unknown[]): unknown[] {
	let index = 0;
	while (index < input.length) {
		const item = input[index];
		if (isRecord(item) && (item.role === "developer" || item.role === "system")) {
			index++;
			continue;
		}
		break;
	}
	return input.slice(index);
}

/** Deterministic SHA-256 digest of a final post-hook provider wire `input` array. */
export function computeWireInputDigest(input: readonly unknown[]): string {
	return new Bun.CryptoHasher("sha256").update(canonicalJsonForWire(input)).digest("hex");
}

/**
 * Re-apply captured date/cwd reminder state onto LLM-converted seed messages so
 * adapter-level equivalence checks render the exact historical wire `input`.
 */
export function applyDateCwdRemindersToMessages(
	messages: readonly Message[],
	promptSnapshot: PromptSnapshot | undefined,
): Message[] {
	const cloned = messages.map(message => structuredClone(message));
	if (!promptSnapshot) return cloned;
	const reminderEnv = promptSnapshot.reminderEnvironment ?? promptSnapshot.environment;
	if (!reminderEnv) return cloned;
	const injector = new DateCwdReminderInjector();
	if (promptSnapshot.dateCwdReminders) {
		injector.restore(cloned, promptSnapshot.dateCwdReminders);
	} else if (promptSnapshot.initialReminder) {
		injector.restoreFirstUserReminder(cloned, promptSnapshot.initialReminder);
	}
	return injector.transform(
		{ systemPrompt: [...promptSnapshot.systemPrompt], messages: cloned },
		reminderEnv.date,
		reminderEnv.cwd,
	).messages;
}

/**
 * Reject non-strings, history URLs, filesystem paths, and blank/padded selectors.
 * Note: all-digit strings are NOT rejected here because generated 8-hex session
 * entry IDs can consist solely of digits; exact on-branch ID lookup wins first
 * and numeric-offset strings are diagnosed only after exact lookup misses.
 */
export function validateForkSelectorSyntax(requestedFork: unknown): string {
	if (typeof requestedFork !== "string") {
		throw new ForkSeedValidationError(
			`Invalid \`fork\` value: expected "here" or an exact session entry ID, got ${typeof requestedFork}.`,
		);
	}
	const trimmed = requestedFork.trim();
	if (trimmed.length === 0) {
		throw new ForkSeedValidationError('Invalid `fork` value: expected "here" or a non-empty session entry ID.');
	}
	if (trimmed !== requestedFork) {
		throw new ForkSeedValidationError(
			`Invalid \`fork\` value ${JSON.stringify(requestedFork)}: entry IDs must not have leading or trailing whitespace.`,
		);
	}
	if (trimmed === "here") return "here";
	if (trimmed.includes("://")) {
		throw new ForkSeedValidationError(
			`Invalid \`fork\` value ${JSON.stringify(trimmed)}: URLs (such as history://) are not valid fork sources. Pass "here" or an exact session entry ID.`,
		);
	}
	if (
		trimmed.startsWith("/") ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		trimmed.startsWith("~") ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.endsWith(".jsonl")
	) {
		throw new ForkSeedValidationError(
			`Invalid \`fork\` value ${JSON.stringify(trimmed)}: filesystem paths are not valid fork sources. Pass "here" or an exact session entry ID.`,
		);
	}
	return trimmed;
}

function isSelectableMessageEntry(entry: SessionEntry): boolean {
	if (entry.type === "message") {
		const role = entry.message.role;
		if (role === "user" || role === "toolResult") return true;
		if (role === "assistant") {
			if (
				entry.message.stopReason === "error" ||
				entry.message.stopReason === "aborted" ||
				entry.message.retryRecovery ||
				isEmptyErrorTurn(entry.message)
			) {
				return false;
			}
			return true;
		}
		return false;
	}
	if (entry.type === "custom_message" && !entry.excludeFromContext) {
		return true;
	}
	return false;
}

function isCompactionOpaque(compaction: CompactionEntry): boolean {
	if (compaction.method === "remote") return true;
	if (getOpenAiRemoteCompactionPayload(compaction) !== undefined) return true;
	if (getAnthropicCompactionPayload(compaction.preserveData) !== undefined) return true;
	const preserveData = compaction.preserveData;
	if (
		isRecord(preserveData) &&
		(preserveData.openaiRemoteCompaction !== undefined || preserveData.anthropicCompaction !== undefined)
	) {
		return true;
	}
	return false;
}

function compactionRetainedStartIdx(
	path: readonly SessionEntry[],
	compactionIdx: number,
	compaction: CompactionEntry,
): number {
	const firstKeptIdx = path.findIndex(
		(entry, index) => index < compactionIdx && entry.id === compaction.firstKeptEntryId,
	);
	if (firstKeptIdx >= 0) return firstKeptIdx;
	if (compaction.firstKeptEntryId === "" && compaction.providerReplayThroughEntryId) {
		const replayIdx = path.findIndex(entry => entry.id === compaction.providerReplayThroughEntryId);
		if (replayIdx >= 0 && replayIdx < compactionIdx) return replayIdx + 1;
	}
	return compactionIdx;
}

function findLatestIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
	for (let i = items.length - 1; i >= 0; i--) {
		if (predicate(items[i]!)) return i;
	}
	return -1;
}

interface CutCompletenessCheck {
	complete: boolean;
	unresolvedCount: number;
	reasonKind?: "dangling-tool-call" | "split-result-group" | "orphaned-tool-result";
}

/**
 * Verify that every assistant tool call visible in `path[0..cutIdx]` has its
 * matching `toolResult` inside `path[0..cutIdx]`, and no `toolResult` is
 * orphaned.
 */
function checkCutCompleteness(path: readonly SessionEntry[], cutIdx: number): CutCompletenessCheck {
	const prefix = path.slice(0, cutIdx + 1);
	const resetIdx = findLatestIndex(prefix, entry => entry.type === "reset_boundary");
	const compactionIdx = findLatestIndex(prefix, entry => entry.type === "compaction");
	let startIdx = resetIdx + 1;
	if (compactionIdx > resetIdx) {
		const compaction = prefix[compactionIdx] as CompactionEntry;
		const retained = compactionRetainedStartIdx(prefix, compactionIdx, compaction);
		startIdx = Math.max(resetIdx + 1, retained);
	}

	const visibleToolCallIds = new Set<string>();
	const unresolved = new Map<string, string>();
	let orphanedToolResult = false;

	for (let i = startIdx; i <= cutIdx; i++) {
		const entry = prefix[i]!;
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "assistant") {
			if (msg.stopReason === "error" || msg.stopReason === "aborted" || msg.retryRecovery || isEmptyErrorTurn(msg)) {
				continue;
			}
			for (const block of msg.content) {
				if (block.type === "toolCall") {
					visibleToolCallIds.add(block.id);
					unresolved.set(block.id, entry.id);
				}
			}
		} else if (msg.role === "toolResult") {
			if (!visibleToolCallIds.has(msg.toolCallId)) {
				orphanedToolResult = true;
			}
			unresolved.delete(msg.toolCallId);
		}
	}

	if (unresolved.size > 0) {
		const cutEntry = prefix[cutIdx];
		const isSplitResult = cutEntry?.type === "message" && cutEntry.message.role === "toolResult";
		return {
			complete: false,
			unresolvedCount: unresolved.size,
			reasonKind: isSplitResult ? "split-result-group" : "dangling-tool-call",
		};
	}
	if (orphanedToolResult) {
		return {
			complete: false,
			unresolvedCount: 0,
			reasonKind: "orphaned-tool-result",
		};
	}
	return { complete: true, unresolvedCount: 0 };
}

/** Find the nearest complete selectable message cut on `activeBranch` around `fromIdx` (respecting clear & compaction). */
export function findNearestCompleteCut(
	activeBranch: readonly SessionEntry[],
	fromIdx: number,
	minAllowedIdx: number,
): string | undefined {
	// Favor the earlier (backward) complete cut on ties; never advance automatically.
	for (let delta = 1; delta < activeBranch.length; delta++) {
		const backward = fromIdx - delta;
		if (backward >= minAllowedIdx && backward >= 0) {
			const candidate = activeBranch[backward]!;
			if (isSelectableMessageEntry(candidate) && checkCutCompleteness(activeBranch, backward).complete) {
				return candidate.id;
			}
		}
		const forward = fromIdx + delta;
		if (forward >= minAllowedIdx && forward < activeBranch.length) {
			const candidate = activeBranch[forward]!;
			if (isSelectableMessageEntry(candidate) && checkCutCompleteness(activeBranch, forward).complete) {
				return candidate.id;
			}
		}
	}
	return undefined;
}

function scanTextForRefs(text: string, artifacts: Set<string>, blobs: Set<string>): void {
	for (const match of text.matchAll(SPILL_URL_PATTERN)) {
		const id = match[1];
		if (id) artifacts.add(id);
	}
	for (const match of text.matchAll(BLOB_REF_PATTERN)) {
		const ref = match[0];
		if (ref) blobs.add(ref);
	}
}

function validateAndCollectContentRefs(content: unknown, artifacts: Set<string>, blobs: Set<string>): void {
	if (typeof content === "string") {
		scanTextForRefs(content, artifacts, blobs);
		return;
	}
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (!isRecord(block)) continue;
		const blockType = block.type;
		if (blockType === "text" && typeof block.text === "string") {
			scanTextForRefs(block.text, artifacts, blobs);
			continue;
		}
		if (blockType === "thinking") {
			if (typeof block.thinking === "string") scanTextForRefs(block.thinking, artifacts, blobs);
			continue;
		}
		if (blockType === "redactedThinking") {
			// Opaque provider-bound thinking; never replayed across models and stripped on cross-model forks.
			continue;
		}
		if (blockType === "displayTool") {
			if (isRecord(block.replay)) {
				if (typeof block.replay.output === "string") scanTextForRefs(block.replay.output, artifacts, blobs);
				if (block.replay.arguments !== undefined) {
					try {
						scanTextForRefs(JSON.stringify(block.replay.arguments), artifacts, blobs);
					} catch {
						// Ignore non-serializable displayTool arguments during ref scan.
					}
				}
			}
			if (isRecord(block.result) && block.result.content !== undefined) {
				validateAndCollectContentRefs(block.result.content, artifacts, blobs);
			}
			continue;
		}
		if (blockType === "toolCall") {
			if (block.arguments !== undefined) {
				try {
					scanTextForRefs(JSON.stringify(block.arguments), artifacts, blobs);
				} catch {
					// Ignore non-serializable tool arguments during ref scan.
				}
			}
			continue;
		}
		if (
			blockType === "image" ||
			blockType === "file" ||
			blockType === "document" ||
			blockType === "audio" ||
			blockType === "video" ||
			blockType === "media"
		) {
			throw new ForkSeedValidationError(
				`Fork Slice 1 supports text and historical tool-result text only; the selected cut contains unsupported "${String(blockType)}" media content.`,
			);
		}
		throw new ForkSeedValidationError(
			`Fork Slice 1 supports text and historical tool-result text only; the selected cut contains unsupported content block type "${String(blockType)}".`,
		);
	}
}

function sanitizeMessageForChild(message: AgentMessage): ForkSeedItem {
	const cloned = structuredClone(message);
	if (cloned.role === "assistant") {
		const sanitized = sanitizeRehydratedOpenAIResponsesAssistantMessage(cloned as AssistantMessage);
		const cleaned: AssistantMessage = {
			...sanitized,
			usage: zeroUsage(),
			responseId: undefined,
			providerPayload: undefined,
		};
		return { kind: "message", message: cleaned };
	}
	if (cloned.role === "toolResult") {
		const toolResult = cloned as ToolResultMessage;
		const cleaned: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolResult.toolCallId,
			toolName: toolResult.toolName,
			content: toolResult.content,
			isError: toolResult.isError,
			timestamp: toolResult.timestamp,
		};
		return { kind: "message", message: cleaned };
	}
	if (cloned.role === "compactionSummary") {
		const method =
			cloned.method === "handoff" ||
			cloned.method === "remote" ||
			cloned.method === "shake" ||
			cloned.method === "snapcompact" ||
			cloned.method === "soft"
				? cloned.method
				: undefined;
		return {
			kind: "compaction",
			summary: cloned.summary,
			shortSummary: cloned.shortSummary,
			tokensBefore: cloned.tokensBefore,
			tokensAfter: cloned.tokensAfter,
			method,
			timestamp: new Date(cloned.timestamp).toISOString(),
		};
	}
	if (cloned.role === "branchSummary") {
		return {
			kind: "branch_summary",
			fromId: cloned.fromId,
			summary: cloned.summary,
			timestamp: new Date(cloned.timestamp).toISOString(),
		};
	}
	if (cloned.role === "custom") {
		return {
			kind: "custom_message",
			customType: cloned.customType,
			content: cloned.content,
			display: cloned.display,
			attribution: cloned.attribution,
			timestamp: new Date(cloned.timestamp).toISOString(),
		};
	}
	if (cloned.role === "user" || cloned.role === "developer") {
		if ("providerPayload" in cloned) {
			delete (cloned as { providerPayload?: unknown }).providerPayload;
		}
		if (Array.isArray(cloned.content)) {
			cloned.content = cloned.content.map(block => {
				if (block.type === "text" && "textSignature" in block && block.textSignature !== undefined) {
					const { textSignature: _sig, ...rest } = block;
					return rest;
				}
				return block;
			});
		}
		return { kind: "message", message: cloned };
	}
	return { kind: "message", message: cloned };
}

/**
 * Materialize {@link ForkSeedItem}s back into {@link AgentMessage}s so per-arm
 * preflight tokenizes the exact final sanitized projection.
 */
export function forkSeedItemsToMessages(items: readonly ForkSeedItem[]): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const item of items) {
		if (item.kind === "message") {
			messages.push(item.message);
			continue;
		}
		if (item.kind === "compaction") {
			messages.push({
				role: "compactionSummary",
				summary: item.summary,
				shortSummary: item.shortSummary,
				tokensBefore: item.tokensBefore,
				tokensAfter: item.tokensAfter,
				method: item.method,
				timestamp: Date.parse(item.timestamp) || 0,
			});
			continue;
		}
		if (item.kind === "branch_summary") {
			messages.push({
				role: "branchSummary",
				fromId: item.fromId,
				summary: item.summary,
				timestamp: Date.parse(item.timestamp) || 0,
			});
			continue;
		}
		messages.push({
			role: "custom",
			customType: item.customType,
			content: item.content,
			display: item.display,
			attribution: item.attribution,
			timestamp: Date.parse(item.timestamp) || 0,
		});
	}
	return messages;
}

/**
 * Strip provider-bound payloads, signatures, and opaque reasoning blocks from
 * seed items unless per-turn serving-scope provenance is explicitly proven for
 * that specific assistant turn (`isTurnServingScopeProven(assistant) === true`)
 * AND the turn's provider/api/model matches `targetModel`. Never copies opaque
 * provider-native handles or mutates the shared seed.
 */
export function sanitizeForkItemsForTargetModel(
	items: readonly ForkSeedItem[],
	targetModel: Model,
	options?: { isTurnServingScopeProven?: (assistant: AssistantMessage) => boolean },
): readonly ForkSeedItem[] {
	return items.map(item => {
		if (item.kind !== "message") return item;
		if (item.message.role === "user" || item.message.role === "developer") {
			const hasPayload = "providerPayload" in item.message && item.message.providerPayload !== undefined;
			const hasTextSig =
				Array.isArray(item.message.content) &&
				item.message.content.some(
					block => block.type === "text" && "textSignature" in block && block.textSignature !== undefined,
				);
			if (!hasPayload && !hasTextSig) return item;
			const cloned = structuredClone(item.message);
			delete (cloned as { providerPayload?: unknown }).providerPayload;
			if (Array.isArray(cloned.content)) {
				cloned.content = cloned.content.map(block => {
					if (block.type === "text" && "textSignature" in block && block.textSignature !== undefined) {
						const { textSignature: _sig, ...rest } = block;
						return rest;
					}
					return block;
				});
			}
			return { kind: "message", message: cloned };
		}
		if (item.message.role !== "assistant") return item;
		const assistant = item.message;
		const sameModel =
			assistant.provider === targetModel.provider &&
			assistant.api === targetModel.api &&
			assistant.model === targetModel.id;
		const turnScopeProven = sameModel && options?.isTurnServingScopeProven?.(assistant) === true;
		if (turnScopeProven) return item;
		const cleanedContent: AssistantMessage["content"] = [];
		for (const block of assistant.content) {
			if (block.type === "redactedThinking") continue;
			if (block.type === "thinking") {
				const { thinkingSignature: _sig, ...rest } = block;
				if (!rest.thinking || rest.thinking.trim().length === 0) continue;
				cleanedContent.push(rest);
				continue;
			}
			if (block.type === "text" && "textSignature" in block && block.textSignature !== undefined) {
				const { textSignature: _sig, ...rest } = block;
				cleanedContent.push(rest);
				continue;
			}
			if (block.type === "toolCall" && "thoughtSignature" in block && block.thoughtSignature !== undefined) {
				const { thoughtSignature: _sig, ...rest } = block;
				cleanedContent.push(rest);
				continue;
			}
			cleanedContent.push(structuredClone(block));
		}
		const cleanedMessage: AssistantMessage = {
			...assistant,
			content: cleanedContent,
			usage: zeroUsage(),
			responseId: undefined,
			providerPayload: undefined,
		};
		return { kind: "message", message: cleanedMessage };
	});
}

export interface SelectAndProjectForkSeedInput {
	requestedFork: unknown;
	toolCallId: string;
	sourceSessionId: string;
	sourceEntries: readonly SessionEntry[];
	activeBranch: readonly SessionEntry[];
	model: Model;
	modelRegistry?: Pick<ModelRegistry, "getSessionCapabilities">;
	triggerCapture?: ForkSourceCapture;
	/** Read spill payload for `local://<id>.log` so it can be pinned into independent child storage. */
	readArtifact?: (id: string) => Promise<string | null>;
}

/**
 * Select, validate, and project a single immutable fork seed without mutating
 * the source session.
 */
export async function selectAndProjectForkSeed(input: SelectAndProjectForkSeedInput): Promise<ProjectedForkSeed> {
	const selector = validateForkSelectorSyntax(input.requestedFork);
	const entriesSnapshot = input.sourceEntries.slice();
	const activeBranch = input.activeBranch.slice();
	const byId = new Map<string, SessionEntry>();
	for (const entry of entriesSnapshot) byId.set(entry.id, entry);

	const latestResetIdx = findLatestIndex(activeBranch, entry => entry.type === "reset_boundary");
	const latestResetBoundaryId = latestResetIdx >= 0 ? activeBranch[latestResetIdx]!.id : undefined;
	const currentCompactionIdx = findLatestIndex(activeBranch, entry => entry.type === "compaction");
	const activeCompaction =
		currentCompactionIdx > latestResetIdx ? (activeBranch[currentCompactionIdx] as CompactionEntry) : undefined;
	const currentMinAllowedIdx = activeCompaction ? currentCompactionIdx + 1 : latestResetIdx + 1;

	let actualEntryId: string;
	let cutPath: SessionEntry[];
	let cutIdxInPath: number;
	let usedTriggerCapture = false;

	if (selector === "here") {
		if (input.triggerCapture) {
			if (input.triggerCapture.sourceSessionId !== input.sourceSessionId) {
				throw new ForkSeedValidationError(
					"Source session changed while capturing fork point; retry the fork call against the active session.",
				);
			}
			// Verify the captured cut is still on the caller's CURRENT active branch AND
			// strictly after the latest /clear reset boundary (same reset epoch).
			if (latestResetBoundaryId !== input.triggerCapture.resetBoundaryId) {
				throw new ForkSeedValidationError(
					'Cannot fork from "here": triggering snapshot predates the latest /clear reset boundary and cannot be revived.',
				);
			}
			const emittingIdx = findLatestIndex(
				activeBranch,
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some(block => block.type === "toolCall" && block.id === input.toolCallId),
			);
			const searchUpperBound = emittingIdx >= 0 ? emittingIdx - 1 : activeBranch.length - 1;
			let cutIdxInActive = -1;
			if (input.triggerCapture.deliveredLastMessageKey !== undefined) {
				// Match the exact final delivered message frozen from `context.messages` at `streamFn`
				// dispatch time so triggering user/toolResult messages persisted asynchronously right
				// after dispatch are pinned cleanly while any mid-stream steering/queued messages are
				// strictly excluded.
				for (let i = searchUpperBound; i > latestResetIdx; i--) {
					const candidate = activeBranch[i]!;
					if (candidate.type !== "message") continue;
					if (sessionMessagePersistenceKey(candidate.message) !== input.triggerCapture.deliveredLastMessageKey) {
						continue;
					}
					cutIdxInActive = i;
					break;
				}
				if (cutIdxInActive < 0) {
					throw new ForkSeedValidationError(
						'Cannot fork from "here": delivered input message frozen at triggering dispatch is no longer on the active branch.',
					);
				}
				const expectedPrefix = input.triggerCapture.branchEntryIds;
				if (
					expectedPrefix.length > cutIdxInActive + 1 ||
					expectedPrefix.some((id, idx) => activeBranch[idx]?.id !== id)
				) {
					throw new ForkSeedValidationError(
						'Cannot fork from "here": source branch changed or was rewritten after the triggering request was captured.',
					);
				}
				actualEntryId = activeBranch[cutIdxInActive]!.id;
			} else {
				if (input.triggerCapture.cutLeafId === null) {
					throw new ForkSeedValidationError(
						'Cannot fork from "here": no stable model-visible history preceded the triggering request.',
					);
				}
				actualEntryId = input.triggerCapture.cutLeafId;
				cutIdxInActive = activeBranch.findIndex(entry => entry.id === actualEntryId);
				if (cutIdxInActive < 0) {
					throw new ForkSeedValidationError(
						`Cannot fork from "here": triggering entry "${actualEntryId}" is no longer on the active branch (session was reset, branched, or rewritten).`,
					);
				}
				if (cutIdxInActive <= latestResetIdx) {
					throw new ForkSeedValidationError(
						`Cannot fork from "here": triggering entry "${actualEntryId}" is at or before the latest /clear reset boundary and cannot be revived.`,
					);
				}
				const expectedIds = input.triggerCapture.branchEntryIds;
				if (
					cutIdxInActive + 1 !== expectedIds.length ||
					expectedIds.some((id, idx) => activeBranch[idx]?.id !== id)
				) {
					throw new ForkSeedValidationError(
						'Cannot fork from "here": source branch changed or was rewritten after the triggering request was captured.',
					);
				}
			}
			cutPath = activeBranch.slice(0, cutIdxInActive + 1);
			if (activeCompaction && cutIdxInActive < currentCompactionIdx) {
				const retainedStartIdx = compactionRetainedStartIdx(activeBranch, currentCompactionIdx, activeCompaction);
				const hidesAnyEntry = activeBranch
					.slice(latestResetIdx + 1, retainedStartIdx)
					.some(
						entry =>
							entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary",
					);
				if (cutIdxInActive < retainedStartIdx || hidesAnyEntry) {
					throw new ForkSeedValidationError(
						`Cannot fork from "here": source compacted ("${activeCompaction.id}") after the triggering capture and would re-expose compacted history.`,
					);
				}
			}
			cutIdxInPath = cutPath.length - 1;
			usedTriggerCapture = true;
		} else {
			// Check whether `toolCallId` was emitted by a live model assistant turn on the active branch.
			// Model-emitted calls MUST have a captured triggering request snapshot; fail closed if missing.
			const emittingIdx = findLatestIndex(
				activeBranch,
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some(block => block.type === "toolCall" && block.id === input.toolCallId),
			);
			if (emittingIdx >= 0) {
				throw new ForkSeedValidationError(
					`Cannot fork from "here": triggering model request snapshot was not captured for tool call "${input.toolCallId}". Failing closed.`,
				);
			}
			// Direct host call without a triggering model request: use the canonical current leaf
			// (never walk backward past a latest compaction entry, which would leak pre-compaction history).
			const leafIdx = activeBranch.length - 1;
			if (leafIdx < 0 || leafIdx <= latestResetIdx) {
				throw new ForkSeedValidationError(
					'Cannot fork from "here": no stable message snapshot is available on the active branch.',
				);
			}
			actualEntryId = activeBranch[leafIdx]!.id;
			cutPath = activeBranch.slice(0, leafIdx + 1);
			cutIdxInPath = leafIdx;
		}
	} else {
		const target = byId.get(selector);
		if (!target) {
			if (NUMERIC_OFFSET_PATTERN.test(selector)) {
				throw new ForkSeedValidationError(
					`Invalid \`fork\` value ${JSON.stringify(selector)}: numeric offsets are not valid fork sources. Pass "here" or an exact session entry ID.`,
				);
			}
			throw new ForkSeedValidationError(
				`Cannot fork at "${selector}": entry ID was not found in the active session.`,
			);
		}
		const cutIdx = activeBranch.findIndex(entry => entry.id === selector);
		if (cutIdx < 0) {
			throw new ForkSeedValidationError(`Cannot fork at "${selector}": entry is off the caller's active branch.`);
		}
		if (cutIdx <= latestResetIdx) {
			const nearest = findNearestCompleteCut(activeBranch, latestResetIdx, currentMinAllowedIdx);
			const hint = nearest ? ` Nearest complete cut after /clear: "${nearest}".` : "";
			throw new ForkSeedValidationError(
				`Cannot fork at "${selector}": entry is at or before the latest /clear boundary and cannot be revived.${hint}`,
			);
		}
		if (!isSelectableMessageEntry(target)) {
			const nearest = findNearestCompleteCut(activeBranch, cutIdx, currentMinAllowedIdx);
			const hint = nearest ? ` Nearest complete message cut: "${nearest}".` : "";
			throw new ForkSeedValidationError(
				`Cannot fork at "${selector}": entry type "${target.type}" is not a complete user, assistant, or tool-result message.${hint}`,
			);
		}
		if (activeCompaction && cutIdx < currentCompactionIdx) {
			const retainedStartIdx = compactionRetainedStartIdx(activeBranch, currentCompactionIdx, activeCompaction);
			const hidesAnyEntry = activeBranch
				.slice(latestResetIdx + 1, retainedStartIdx)
				.some(
					entry => entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary",
				);
			if (cutIdx < retainedStartIdx || hidesAnyEntry) {
				const nearest = findNearestCompleteCut(activeBranch, currentCompactionIdx, currentCompactionIdx + 1);
				const hint = nearest ? ` Nearest complete cut after compaction: "${nearest}".` : "";
				throw new ForkSeedValidationError(
					`Cannot fork at "${selector}": this cut precedes active compaction "${activeCompaction.id}" and would re-expose compacted history (raw-history fork is rejected in Slice 1).${hint}`,
				);
			}
		}
		actualEntryId = selector;
		cutPath = activeBranch.slice(0, cutIdx + 1);
		cutIdxInPath = cutIdx;
	}

	// Verify tool-call/result completeness (never silently advance through later results).
	const completeness = checkCutCompleteness(cutPath, cutIdxInPath);
	if (!completeness.complete) {
		const branchIdx = activeBranch.findIndex(entry => entry.id === actualEntryId);
		const nearest =
			branchIdx >= 0 ? findNearestCompleteCut(activeBranch, branchIdx, currentMinAllowedIdx) : undefined;
		const hint = nearest ? ` Nearest complete cut: "${nearest}".` : "";
		if (completeness.reasonKind === "split-result-group") {
			throw new ForkSeedValidationError(
				`Cannot fork at "${actualEntryId}": cut splits a tool-result group (${completeness.unresolvedCount} sibling tool result(s) still pending).${hint}`,
			);
		}
		if (completeness.reasonKind === "orphaned-tool-result") {
			throw new ForkSeedValidationError(
				`Cannot fork at "${actualEntryId}": cut includes a tool result without its matching tool call.${hint}`,
			);
		}
		throw new ForkSeedValidationError(
			`Cannot fork at "${actualEntryId}": cut leaves ${completeness.unresolvedCount} dangling tool call(s) without results.${hint}`,
		);
	}

	// Reject opaque provider-native compaction unless a persisted portable text summary
	// exists on the cut path; always reject image-backed snapcompact archives.
	const cutResetIdx = findLatestIndex(cutPath, entry => entry.type === "reset_boundary");
	const cutCompactionIdx = findLatestIndex(cutPath, entry => entry.type === "compaction");
	let usedPortableCompaction = false;
	if (cutCompactionIdx > cutResetIdx) {
		const cutCompaction = cutPath[cutCompactionIdx] as CompactionEntry;
		if (isCompactionOpaque(cutCompaction)) {
			const portableSummary = findPortableCompactionSummary(cutPath, cutCompaction.id);
			if (portableSummary === undefined) {
				throw new ForkSeedValidationError(
					`Cannot fork across opaque provider-native compaction "${cutCompaction.id}"; no persisted portable text projection is available.`,
				);
			}
			usedPortableCompaction = true;
		}
		const archive = snapcompact.getPreservedArchive(cutCompaction.preserveData);
		if (archive && archive.frames.length > 0) {
			throw new ForkSeedValidationError(
				`Cannot fork across image-backed compaction "${cutCompaction.id}"; fork supports text projections only.`,
			);
		}
	}

	// Canonical projection through `buildSessionContext` (strictly non-mutating).
	// Verify delivered-projection equivalence for triggering `"here"` captures
	// against the ORIGINAL model projection FIRST (catching context-hook drift),
	// then apply the persisted portable summary rerender when an opaque
	// compaction is present so a valid portable summary is never false-rejected.
	const originalProjected = buildSessionContext(entriesSnapshot, actualEntryId, byId, { model: input.model });
	if (originalProjected.messages.length === 0) {
		throw new ForkSeedValidationError(`Cannot fork at "${actualEntryId}": projected model context is empty.`);
	}

	// Verify delivered-projection equivalence for triggering `"here"` captures: if a `context`
	// or `before_provider_request` hook mutated or filtered the delivered input, or if no
	// delivered input digest was captured, fail closed rather than rebuilding from unfiltered
	// journal history and reintroducing filtered text.
	if (usedTriggerCapture && input.triggerCapture) {
		if (input.triggerCapture.providerHookMutatedInput === true) {
			throw new ForkSeedValidationError(
				'Cannot fork from "here": a before_provider_request hook modified or filtered the delivered wire input; refusing to rebuild from unfiltered journal history.',
			);
		}
		if (
			input.triggerCapture.deliveredMessagesDigest === undefined &&
			input.triggerCapture.deliveredWireInputHistoryDigest === undefined &&
			input.triggerCapture.deliveredWireInputDigest === undefined
		) {
			throw new ForkSeedValidationError(
				'Cannot fork from "here": triggering model request did not capture a verified post-hook input digest; refusing to admit without proving equivalence.',
			);
		}
		if (input.triggerCapture.deliveredMessagesDigest !== undefined) {
			const projectedDigest = computeDeliveredMessagesDigest(convertToLlm([...originalProjected.messages]));
			if (projectedDigest !== input.triggerCapture.deliveredMessagesDigest) {
				throw new ForkSeedValidationError(
					'Cannot fork from "here": delivered model input diverged from the session journal projection (for example due to a context hook); refusing to reintroduce filtered or modified content.',
				);
			}
		}
	}

	const projected = usedPortableCompaction
		? buildSessionContext(entriesSnapshot, actualEntryId, byId, {
				model: { ...input.model, api: "__fork-portable__" as Api, provider: "__fork-portable__" },
			})
		: originalProjected;
	if (projected.messages.length === 0) {
		throw new ForkSeedValidationError(`Cannot fork at "${actualEntryId}": projected model context is empty.`);
	}

	// Validate media and collect immutable artifact/blob references.
	const artifactIds = new Set<string>();
	const blobRefs = new Set<string>();
	for (const message of projected.messages) {
		if (message.role === "compactionSummary") {
			if (message.providerPayload !== undefined && !usedPortableCompaction) {
				throw new ForkSeedValidationError(
					"Cannot fork across opaque provider-native compaction payload without a persisted portable text projection.",
				);
			}
			if (message.blocks && message.blocks.length > 0) {
				validateAndCollectContentRefs(message.blocks, artifactIds, blobRefs);
			}
			scanTextForRefs(message.summary, artifactIds, blobRefs);
			continue;
		}
		if (message.role === "branchSummary") {
			scanTextForRefs(message.summary, artifactIds, blobRefs);
			continue;
		}
		if (message.role === "bashExecution") {
			if (typeof message.command === "string") scanTextForRefs(message.command, artifactIds, blobRefs);
			if (typeof message.output === "string") scanTextForRefs(message.output, artifactIds, blobRefs);
			continue;
		}
		if (message.role === "pythonExecution") {
			if (typeof message.code === "string") scanTextForRefs(message.code, artifactIds, blobRefs);
			if (typeof message.output === "string") scanTextForRefs(message.output, artifactIds, blobRefs);
			continue;
		}
		if (message.role === "fileMention") {
			for (const file of message.files) {
				if (file.image) {
					throw new ForkSeedValidationError(
						'Fork Slice 1 supports text and historical tool-result text only; the selected cut contains an attached "image" file mention.',
					);
				}
				if (typeof file.content === "string") scanTextForRefs(file.content, artifactIds, blobRefs);
			}
			continue;
		}
		validateAndCollectContentRefs(message.content, artifactIds, blobRefs);
	}

	// Materialize every referenced immutable spill artifact so children retain their own
	// independent copy rather than adopting the parent's mutable artifact store.
	const pinnedArtifactIds = Array.from(artifactIds).sort();
	const pinnedArtifacts: PinnedForkArtifact[] = [];
	for (const id of pinnedArtifactIds) {
		const content = input.readArtifact ? await input.readArtifact(id) : null;
		if (content === null) {
			throw new ForkSeedValidationError(
				`Cannot fork: referenced immutable artifact "local://${id}.log" is unavailable or cannot be pinned into independent child storage.`,
			);
		}
		pinnedArtifacts.push(Object.freeze({ id, content }));
	}
	const pinnedBlobRefs = Array.from(blobRefs).sort();
	if (pinnedBlobRefs.length > 0) {
		throw new ForkSeedValidationError(
			`Cannot fork: projected history references immutable blob(s) (${pinnedBlobRefs.join(", ")}); standalone child blob retention is not supported in fork Slice 1.`,
		);
	}

	// Sanitize and deep-clone into immutable child seed items.
	const items: ForkSeedItem[] = projected.messages.map(sanitizeMessageForChild);
	const sanitizedMessages: AgentMessage[] = projected.messages.map(message => {
		const item = sanitizeMessageForChild(message);
		if (item.kind === "message") return item.message;
		if (message.role === "compactionSummary" && message.providerPayload !== undefined) {
			const { providerPayload: _payload, ...rest } = structuredClone(message);
			return rest;
		}
		return structuredClone(message);
	});

	// Inspect native-context provider's cross-model portable projection (`contextForOtherModels`), if any.
	const sourceCapabilities = input.modelRegistry?.getSessionCapabilities(input.model);
	let portableContextProjection: ProjectedForkSeed["portableContextProjection"];
	if (sourceCapabilities?.contextOwner === "native" && sourceCapabilities.contextForOtherModels) {
		const nativeProjection = sourceCapabilities.contextForOtherModels(cutPath);
		if (nativeProjection && Number.isFinite(nativeProjection.tokens) && nativeProjection.tokens >= 0) {
			const throughIdx = cutPath.findIndex(entry => entry.id === nativeProjection.throughEntryId);
			const throughEntry = throughIdx >= 0 ? cutPath[throughIdx] : undefined;
			if (throughIdx > cutCompactionIdx && throughEntry?.type === "message") {
				const msgPos = projected.messages.indexOf(throughEntry.message);
				if (msgPos >= 0) {
					portableContextProjection = Object.freeze({
						tokens: nativeProjection.tokens,
						throughEntryId: nativeProjection.throughEntryId,
						trailingMessages: Object.freeze(sanitizedMessages.slice(msgPos + 1)),
					});
				}
			}
		}
	}
	const usedPortableProjection = usedPortableCompaction || sourceCapabilities?.contextOwner === "native";

	// Verify full post-hook wire `input` equivalence on OpenAI Responses triggering `"here"` captures
	// before admitting the seed (catches any earlier-message omission or transform divergence).
	if (
		usedTriggerCapture &&
		input.triggerCapture &&
		input.model.api === "openai-responses" &&
		!usedPortableCompaction
	) {
		if (
			input.triggerCapture.deliveredWireInputHistoryDigest === undefined &&
			input.triggerCapture.deliveredWireInputDigest === undefined
		) {
			throw new ForkSeedValidationError(
				'Cannot fork from "here": triggering OpenAI Responses request did not capture a verified post-hook wire `input` digest; refusing to admit without proving equivalence.',
			);
		}
		const remindedSeedMessages = applyDateCwdRemindersToMessages(
			convertToLlm([...sanitizedMessages]),
			input.triggerCapture.promptSnapshot,
		);
		const renderedSeedParams = buildParams(
			input.model as Model<"openai-responses">,
			{
				systemPrompt: input.triggerCapture.promptSnapshot?.systemPrompt
					? [...input.triggerCapture.promptSnapshot.systemPrompt]
					: [],
				messages: remindedSeedMessages,
			},
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params;
		const renderedInput = Array.isArray(renderedSeedParams.input) ? renderedSeedParams.input : [];
		if (input.triggerCapture.deliveredWireInputHistoryDigest !== undefined) {
			const expectedHistoryDigest = computeWireInputDigest(stripLeadingDeveloperItems(renderedInput));
			if (expectedHistoryDigest !== input.triggerCapture.deliveredWireInputHistoryDigest) {
				throw new ForkSeedValidationError(
					'Cannot fork from "here": actual post-hook wire `input` diverged from the reconstructed fork seed; refusing to replay mismatched or previously omitted history.',
				);
			}
		} else if (input.triggerCapture.deliveredWireInputDigest !== undefined) {
			const expectedWireDigest = computeWireInputDigest(renderedInput);
			if (expectedWireDigest !== input.triggerCapture.deliveredWireInputDigest) {
				throw new ForkSeedValidationError(
					'Cannot fork from "here": actual post-hook wire `input` diverged from the reconstructed fork seed; refusing to replay mismatched or previously omitted history.',
				);
			}
		}
	}

	return Object.freeze({
		sourceSessionId: input.sourceSessionId,
		requestedFork: selector,
		actualEntryId,
		usedTriggerCapture,
		usedPortableProjection,
		...(portableContextProjection ? { portableContextProjection } : {}),
		items: Object.freeze(items),
		messages: Object.freeze(sanitizedMessages),
		pinnedArtifactIds: Object.freeze(pinnedArtifactIds),
		pinnedArtifacts: Object.freeze(pinnedArtifacts),
		pinnedBlobRefs: Object.freeze(pinnedBlobRefs),
	});
}

/** Count exact tokens of `text` using the real model tokenizer (`strict` mode, never bytes/4). */
export function estimateTextTokens(text: string, model?: Model): number {
	const tokenizer = new Tokenizer(model, { nativeHistoryReplay: false });
	return tokenizer.countTokens(text, "strict");
}

function effectiveOutputReserve(contextWindow: number, maxOutputTokens: number | undefined): number {
	if (maxOutputTokens !== undefined && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
		if (maxOutputTokens < contextWindow) return maxOutputTokens;
		return Math.min(contextWindow, MIN_FITTED_OUTPUT_TOKENS);
	}
	return Math.min(4096, Math.max(MIN_FITTED_OUTPUT_TOKENS, Math.floor(contextWindow * 0.25)));
}

/**
 * Preflight tokens occupied by rendered framing (system prompt + tool schemas),
 * rendered seed messages, rendered suffix turn, per-message framing, and the
 * model's effective output cap using the real model {@link Tokenizer} in strict
 * mode (accurate on high-token Unicode, never char-count division).
 */
export function estimateForkPreflightBudget(input: {
	model?: Model;
	systemPrompt: readonly string[];
	tools: readonly Tool[];
	seedMessages: readonly AgentMessage[];
	suffixText: string;
	contextWindow: number;
	maxOutputTokens?: number;
	/** Optional provider-supplied cross-model projection size (`contextForOtherModels`) + trailing messages. */
	portableContextProjection?: {
		readonly tokens: number;
		readonly trailingMessages: readonly AgentMessage[];
	};
}): {
	framingTokens: number;
	seedTokens: number;
	suffixTokens: number;
	outputHeadroom: number;
	totalTokens: number;
	fits: boolean;
} {
	const tokenizer = new Tokenizer(input.model, { nativeHistoryReplay: false });
	const strictCount = (value: string | string[]): number => tokenizer.countTokens(value, "strict");

	const suffixMessage: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: input.suffixText }],
		timestamp: 0,
	};
	const llmSeed = convertToLlm([...input.seedMessages]);
	const llmAll = convertToLlm([...input.seedMessages, suffixMessage]);

	let framingTokens = 0;
	let seedTokens = 0;
	let suffixTokens = 0;

	if (input.portableContextProjection) {
		const toolFragments: string[] = [];
		for (const tool of input.tools) {
			toolFragments.push(tool.name, tool.description ?? "", stringifyJson(tool.parameters) ?? "");
		}
		framingTokens = strictCount([...input.systemPrompt, ...toolFragments]);
		const trailingLlm = convertToLlm([...input.portableContextProjection.trailingMessages]);
		seedTokens =
			input.portableContextProjection.tokens +
			(trailingLlm.length > 0 ? strictCount(stringifyJson(trailingLlm) ?? "") : 0) +
			trailingLlm.length * MESSAGE_FRAMING_TOKENS;
		suffixTokens = strictCount(input.suffixText) + MESSAGE_FRAMING_TOKENS;
	} else if (input.model?.api === "openai-responses") {
		const rendered = buildParams(
			input.model as Model<"openai-responses">,
			{
				systemPrompt: [...input.systemPrompt],
				messages: llmAll,
				tools: [...input.tools],
			},
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params;
		const instructionText = typeof rendered.instructions === "string" ? rendered.instructions : "";
		const toolsJson = rendered.tools?.length ? (stringifyJson(rendered.tools) ?? "") : "";
		framingTokens = strictCount([instructionText, toolsJson]);

		const renderedInput = Array.isArray(rendered.input) ? rendered.input : [];
		const suffixItem = renderedInput.at(-1);
		const seedItems = renderedInput.slice(0, -1);
		seedTokens =
			(seedItems.length > 0 ? strictCount(stringifyJson(seedItems) ?? "") : 0) +
			llmSeed.length * MESSAGE_FRAMING_TOKENS;
		suffixTokens =
			(suffixItem !== undefined ? strictCount(stringifyJson(suffixItem) ?? "") : strictCount(input.suffixText)) +
			MESSAGE_FRAMING_TOKENS;
	} else {
		const toolFragments: string[] = [];
		for (const tool of input.tools) {
			toolFragments.push(tool.name, tool.description ?? "", stringifyJson(tool.parameters) ?? "");
		}
		framingTokens = strictCount([...input.systemPrompt, ...toolFragments]);
		seedTokens =
			(llmSeed.length > 0 ? strictCount(stringifyJson(llmSeed) ?? "") : 0) + llmSeed.length * MESSAGE_FRAMING_TOKENS;
		suffixTokens = strictCount(input.suffixText) + MESSAGE_FRAMING_TOKENS;
	}

	const outputHeadroom =
		effectiveOutputReserve(input.contextWindow, input.maxOutputTokens) + OUTPUT_FIT_HEADWAY_TOKENS;
	const totalTokens = framingTokens + seedTokens + suffixTokens + outputHeadroom;
	return {
		framingTokens,
		seedTokens,
		suffixTokens,
		outputHeadroom,
		totalTokens,
		fits: totalTokens <= input.contextWindow,
	};
}

/** Parse persisted fork lineage from a journal's entries (custom boundary or session_init). */
export function extractForkLineage(entries: readonly SessionEntry[]): ForkLineageMetadata | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type === "custom" && entry.customType === "fork_seed_boundary" && isRecord(entry.data)) {
			const data = entry.data;
			if (
				typeof data.sourceSessionId === "string" &&
				typeof data.requestedFork === "string" &&
				(typeof data.actualEntryId === "string" || data.actualEntryId === null) &&
				typeof data.seedBoundaryId === "string" &&
				typeof data.framing === "string" &&
				typeof data.seedMessageCount === "number"
			) {
				return data as unknown as ForkLineageMetadata;
			}
		}
		if (entry.type === "session_init" && entry.forkLineage) {
			return entry.forkLineage;
		}
	}
	return null;
}

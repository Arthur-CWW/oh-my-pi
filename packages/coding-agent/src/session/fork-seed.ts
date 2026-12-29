/**
 * Fork point selection: resolves where a fork starts and copies the entries the
 * source model could see there.
 *
 * All operations here are strictly read-only against the source session: they
 * never move the source leaf and never mutate source messages or entries.
 */
import {
	type AgentMessage,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import {
	canReplayRemoteCompaction,
	findPortableCompactionSummary,
	getAnthropicCompactionPayload,
	PORTABLE_COMPACTION_SUMMARY_TYPE,
} from "@oh-my-pi/pi-agent-core/compaction";
import { collectUnadmittedInputs } from "@oh-my-pi/pi-agent-core/compaction/entries";
import type { Api, Model, ServiceTierByFamily, Tool } from "@oh-my-pi/pi-ai";
import { oneLineLabel } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { CONTEXT_NOTES_ENTRY_TYPE } from "./context-notes";
import { convertToLlm, isEmptyErrorTurn } from "./messages";
import type { PromptSnapshot } from "./preserve-prompt";
import { canonicalJson } from "./prompt-prefix-replay";
import { buildSessionContext, getOpenAiRemoteCompactionPayload } from "./session-context";
import type { CompactionEntry, ForkLineageMetadata, SessionEntry } from "./session-entries";
import { sessionMessagePersistenceKey } from "./turn-persistence";

/** Resolved provider/account/endpoint/project scope of a fork source or destination arm. */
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
	/**
	 * In-memory-only SHA-256 of resolved key bytes; never logged, serialized, or surfaced in errors.
	 * Absent when `accountHash` identifies an OAuth account: its token rotates while the account stays.
	 */
	readonly credentialFingerprint?: string;
}

/** The model request that emitted a tool call, captured as it was sent. */
export interface ForkSourceCapture {
	readonly sourceSessionId: string;
	/** Token tying this capture to one concrete provider dispatch. */
	readonly requestToken?: string;
	readonly cutLeafId: string | null;
	readonly branchEntryIds: readonly string[];
	/** Latest `reset_boundary` entry ID on the active branch when captured (`undefined` if none). */
	readonly resetBoundaryId?: string;
	/** Persistence key of the final delivered message frozen at `streamFn` dispatch time. */
	readonly deliveredLastMessageKey?: string;
	/** Provider messages as sent, after every hook. Held only for the session's latest request. */
	readonly wireMessages?: readonly unknown[];
	readonly model: Model;
	readonly thinkingLevel?: string;
	readonly serviceTier?: ServiceTierByFamily;
	readonly promptCacheKey?: string;
	/** Provider session the request was routed by. */
	readonly affinitySessionId?: string;
	readonly promptSnapshot?: PromptSnapshot;
	readonly dataScope?: ForkDataScope;
}

/** Fork point and the entries a child journal starts from. */
export interface ProjectedForkSeed {
	readonly sourceSessionId: string;
	readonly requestedFork: string;
	readonly actualEntryId: string;
	/** Copied from the source branch with their IDs and timestamps, so the child renders the same bytes. */
	readonly entries: readonly SessionEntry[];
	/** The source model's view at the fork point. */
	readonly messages: readonly AgentMessage[];
	/** Compaction only its own provider can replay, with no portable text summary beside it. */
	readonly nativeCompaction?: CompactionEntry;
}

/** What a forked child sends in front of its history, until that history is compacted. */
export interface ForkPromptPrefix {
	/** The source's own request prefix, replayed byte for byte. Absent when the child sends its own tools. */
	readonly snapshot?: PromptSnapshot;
	readonly systemPrompt: readonly string[];
	/** Newest compaction in the copied history; a later one starts the child on its own prompt. */
	readonly compactionEntryId?: string;
	/** Provider session whose cache routing the child's requests share. */
	readonly affinitySessionId?: string;
}

export class ForkSeedValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ForkSeedValidationError";
	}
}

const NUMERIC_OFFSET_PATTERN = /^[+-]?\d+$/;

/** JSON for comparing wire values: sorted keys, `undefined` omitted, cache breakpoints ignored. */
export function canonicalJsonForWire(value: unknown): string {
	return canonicalJson(
		JSON.parse(JSON.stringify(value, (key, entry: unknown) => (key === "cache_control" ? undefined : entry))),
	);
}

function wireBlocks(message: unknown): { role: unknown; blocks: string[] } {
	if (!isRecord(message) || !("content" in message))
		return { role: undefined, blocks: [canonicalJsonForWire(message)] };
	const content = message.content;
	if (typeof content === "string") {
		return { role: message.role, blocks: [canonicalJsonForWire({ type: "text", text: content })] };
	}
	return { role: message.role, blocks: Array.isArray(content) ? content.map(canonicalJsonForWire) : [] };
}

/**
 * How many leading `parent` messages `child` repeats exactly. A provider caches by content block, so
 * a child message that continues the parent's last one with more blocks still repeats it.
 */
export function countSharedWireMessages(parent: readonly unknown[], child: readonly unknown[]): number {
	for (let index = 0; index < parent.length; index++) {
		if (index >= child.length) return index;
		const source = wireBlocks(parent[index]);
		const copy = wireBlocks(child[index]);
		const extended = index === parent.length - 1 && copy.blocks.length > source.blocks.length;
		if (
			source.role !== copy.role ||
			(!extended && source.blocks.length !== copy.blocks.length) ||
			source.blocks.some((block, position) => copy.blocks[position] !== block)
		) {
			return index;
		}
	}
	return parent.length;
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

const MAX_LISTED_FORK_POINTS = 40;

/** The latest entries a fork can start from, one per line, so a caller can name an earlier one. */
function describeForkPoints(activeBranch: readonly SessionEntry[], minAllowedIdx: number): string {
	const lines: string[] = [];
	for (let index = activeBranch.length - 1; index >= minAllowedIdx && lines.length < MAX_LISTED_FORK_POINTS; index--) {
		const entry = activeBranch[index]!;
		if (entry.type !== "message" || !isSelectableMessageEntry(entry)) continue;
		if (!checkCutCompleteness(activeBranch, index).complete) continue;
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map(block => (block.type === "text" ? block.text : "")).join(" ");
		const speaker = message.role === "toolResult" ? `${message.toolName} result` : message.role;
		lines.push(`- \`${entry.id}\` ${speaker}: ${oneLineLabel(text, 80)}`);
	}
	return lines.join("\n") || "- (none)";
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
export interface SelectAndProjectForkSeedInput {
	requestedFork: unknown;
	toolCallId: string;
	sourceSessionId: string;
	sourceEntries: readonly SessionEntry[];
	activeBranch: readonly SessionEntry[];
	model: Model;
	triggerCapture?: ForkSourceCapture;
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
			const points = describeForkPoints(activeBranch, currentMinAllowedIdx);
			throw new ForkSeedValidationError(
				selector === "list"
					? `Nothing was forked. Pass one of these entry IDs as \`fork\` (newest first):\n${points}`
					: `Cannot fork at "${selector}": entry ID was not found in the active session. Entry IDs (newest first):\n${points}`,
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
					`Cannot fork at "${selector}": this cut precedes active compaction "${activeCompaction.id}" and would re-expose compacted history.${hint}`,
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

	// A compaction only its own provider can replay needs a portable summary to reach another model.
	const cutResetIdx = findLatestIndex(cutPath, entry => entry.type === "reset_boundary");
	const cutCompactionIdx = findLatestIndex(cutPath, entry => entry.type === "compaction");
	const cutCompaction = cutCompactionIdx > cutResetIdx ? (cutPath[cutCompactionIdx] as CompactionEntry) : undefined;
	const nativeCompaction =
		cutCompaction &&
		isCompactionOpaque(cutCompaction) &&
		findPortableCompactionSummary(cutPath, cutCompaction.id) === undefined
			? cutCompaction
			: undefined;

	const projected = buildSessionContext(entriesSnapshot, actualEntryId, byId, { model: input.model });
	if (projected.messages.length === 0) {
		throw new ForkSeedValidationError(`Cannot fork at "${actualEntryId}": projected model context is empty.`);
	}

	return Object.freeze({
		sourceSessionId: input.sourceSessionId,
		requestedFork: selector,
		actualEntryId,
		entries: Object.freeze(copyContextEntries(cutPath, cutResetIdx, cutCompactionIdx, cutCompaction, byId)),
		messages: Object.freeze(projected.messages),
		...(nativeCompaction ? { nativeCompaction } : {}),
	});
}

/** Whether `seed` can be read by `model`: a native compaction without a portable summary is bound to its provider. */
export function canModelReadSeed(seed: ProjectedForkSeed, model: Model): boolean {
	return seed.nativeCompaction === undefined || canReplayRemoteCompaction(seed.nativeCompaction.preserveData, model);
}

/**
 * The entries of `path` that build its model context. Everything that describes the source agent
 * rather than its conversation stays behind: usage, model and mode changes, approvals, account
 * pins, extension state, unsent inputs, and history a compaction or `/clear` already hid.
 */
function copyContextEntries(
	path: readonly SessionEntry[],
	resetIdx: number,
	compactionIdx: number,
	compaction: CompactionEntry | undefined,
	byId: ReadonlyMap<string, SessionEntry>,
): SessionEntry[] {
	const start = resetIdx + 1;
	// A context-notes rollover re-reads a request from before its kept tail, and another model may read
	// an older compaction than a provider-native one; both need the hidden entries to stay resolvable.
	const keepHidden =
		compaction !== undefined &&
		(isCompactionOpaque(compaction) ||
			(isRecord(compaction.details) && compaction.details.kind === "experimental-context-rollover"));
	const retainedStart =
		compaction && !keepHidden ? Math.max(start, compactionRetainedStartIdx(path, compactionIdx, compaction)) : start;
	const unadmitted = collectUnadmittedInputs(path, byId);
	return path.filter((entry, index) => {
		if (index < start || unadmitted?.has(entry.id)) return false;
		if (entry.type === "custom") {
			return entry.customType === CONTEXT_NOTES_ENTRY_TYPE || entry.customType === PORTABLE_COMPACTION_SUMMARY_TYPE;
		}
		if (entry.type === "compaction") return keepHidden || entry === compaction;
		return (
			index >= retainedStart &&
			(entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary")
		);
	});
}

function effectiveOutputReserve(contextWindow: number, maxOutputTokens: number | undefined): number {
	if (maxOutputTokens !== undefined && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
		if (maxOutputTokens < contextWindow) return maxOutputTokens;
		return Math.min(contextWindow, MIN_FITTED_OUTPUT_TOKENS);
	}
	return Math.min(4096, Math.max(MIN_FITTED_OUTPUT_TOKENS, Math.floor(contextWindow * 0.25)));
}

/** Rough cost of one image; its base64 bytes say nothing about its tokens. */
const IMAGE_TOKENS = 1600;

/**
 * Whether a seed read by another model fits its window, counted with that model's own tokenizer.
 * A child on the source's own prefix needs no estimate: the source just sent that request.
 */
export function estimateForkPreflightBudget(input: {
	model: Model;
	systemPrompt: readonly string[];
	tools: readonly Tool[];
	seedMessages: readonly AgentMessage[];
	suffixText: string;
	contextWindow: number;
	maxOutputTokens?: number;
}): {
	framingTokens: number;
	seedTokens: number;
	suffixTokens: number;
	outputHeadroom: number;
	totalTokens: number;
	fits: boolean;
} {
	const tokenizer = new Tokenizer(input.model, { nativeHistoryReplay: false });
	const count = (value: string | string[]): number => tokenizer.countTokens(value, "strict");
	const toolFragments = input.tools.flatMap(tool => [
		tool.name,
		tool.description ?? "",
		stringifyJson(tool.parameters) ?? "",
	]);
	const framingTokens = count([...input.systemPrompt, ...toolFragments]);

	const llmSeed = convertToLlm([...input.seedMessages]);
	let images = 0;
	const seedJson = JSON.stringify(llmSeed, (key, value: unknown) => {
		if (key === "providerPayload" || key === "thinkingSignature" || key === "textSignature") return undefined;
		if (isRecord(value) && value.type === "image") {
			images++;
			return "";
		}
		return value;
	});
	const seedTokens = count(seedJson) + images * IMAGE_TOKENS + llmSeed.length * MESSAGE_FRAMING_TOKENS;
	const suffixTokens = count(input.suffixText) + MESSAGE_FRAMING_TOKENS;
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

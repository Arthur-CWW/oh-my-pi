/**
 * Resume-stable provider prompt prefix.
 *
 * A live session keeps its request prefix (system prompt, context files/rules
 * rendered into it, tool schemas) byte-stable and reports later changes as
 * appended notices. A resumed process used to rebuild that prefix from the
 * current disk state, so any edit made while the session ran (an AGENTS.md or
 * rule change, a tool/device set change) altered the first bytes of the
 * request: the provider's prefix cache missed from byte zero and the whole
 * conversation was rewritten. On a prefix-bound model the provider also
 * reports `prefix_binding_mismatch` for the signed thinking blocks the changed
 * prefix invalidated.
 *
 * The session already persists the rendered prefix with every request
 * (`session_init.promptSnapshot`, see {@link PromptSnapshot}). These helpers
 * decide when that persisted prefix may be replayed on resume, compare it with
 * the current render for the appended notice, and give every request a prefix
 * hash so a miss is attributable to a component change instead of guessed.
 */
import { createHash } from "node:crypto";
import type { Model, Tool } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { SystemPromptSources } from "@oh-my-pi/pi-tui/status-line/context-usage";
import type { PromptSnapshot, ProviderPromptPrefix } from "./preserve-prompt";
import type { SessionEntry } from "./session-entries";

/** Instruction file, rule or skill rendered into the prompt, identified by where it came from and its bytes. */
export interface PromptSnapshotSource {
	id: string;
	kind: "instruction-files" | "skills";
	label: string;
	path?: string;
	/** Hash of the rendered range this source contributed, not of the whole prompt block. */
	hash: string;
}

/** Component names a request prefix is attributed to, in request order. */
export type PromptPrefixComponent =
	| "tools"
	| "system"
	| "instructions"
	| "systemInstruction"
	| "toolConfig"
	| "messages";

/** Prefix-bearing keys the provider payload may carry (mirrors preserve-prompt's `PREFIX_FIELDS`). */
const PREFIX_COMPONENT_KEYS: readonly PromptPrefixComponent[] = [
	"tools",
	"system",
	"instructions",
	"systemInstruction",
	"toolConfig",
	"messages",
];

/** Stable short hash for logs and persisted prefix identity. */
export function promptPrefixHash(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
}

/** JSON with object keys sorted, so equal prefixes hash equally regardless of insertion order. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value === null || typeof value !== "object") return value;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>).sort()) {
		sorted[key] = sortValue((value as Record<string, unknown>)[key]);
	}
	return sorted;
}

/** Hash of the prompt bytes a request actually sends: the provider payload's prefix fields. */
export function providerPrefixHash(prefix: ProviderPromptPrefix | undefined): string | undefined {
	if (!prefix) return undefined;
	return promptPrefixHash({
		api: prefix.api,
		fields: prefix.fields,
		configFields: prefix.configFields,
		messagePrefix: prefix.messagePrefix,
	});
}

/**
 * Components whose bytes differ between two captured provider prefixes.
 * `messages` covers a changed leading system/developer message run.
 */
export function changedPrefixComponents(
	previous: ProviderPromptPrefix | undefined,
	next: ProviderPromptPrefix | undefined,
): PromptPrefixComponent[] {
	if (!previous || !next) return [];
	const changed: PromptPrefixComponent[] = [];
	const previousFields = { ...previous.fields, ...previous.configFields };
	const nextFields = { ...next.fields, ...next.configFields };
	for (const key of PREFIX_COMPONENT_KEYS) {
		if (key === "messages") continue;
		if (canonicalJson(previousFields[key]) !== canonicalJson(nextFields[key])) changed.push(key);
	}
	if (canonicalJson(previous.messagePrefix) !== canonicalJson(next.messagePrefix)) changed.push("messages");
	return changed;
}

/**
 * Log one request's actual prefix identity: the hash the provider keys its
 * cache entry on, which components differ from the replayed capture, and
 * whether this request replayed a persisted prefix at all. A later cache miss
 * is then attributable to a named component change or to eviction, instead of
 * being guessed from usage counters. Nothing is logged when the request sends
 * no prompt-bearing prefix.
 */
export function logPromptPrefixRequest(
	model: { provider: string; id: string },
	prefix: ProviderPromptPrefix | undefined,
	replayed: ProviderPromptPrefix | undefined,
): void {
	if (!prefix) return;
	const hash = providerPrefixHash(prefix);
	const replayedHash = providerPrefixHash(replayed);
	const changed = changedPrefixComponents(replayed, prefix);
	logger.debug("prompt prefix", {
		model: `${model.provider}/${model.id}`,
		hash,
		replay: replayed === undefined ? "live" : "persisted",
		...(replayedHash === undefined ? {} : { replayed: replayedHash }),
		...(changed.length === 0 ? {} : { changed }),
	});
	// The replayed bytes were what should go on the wire; a difference means a
	// later transform rewrote them, which is the cache miss the replay prevents.
	if (replayedHash !== undefined && hash !== replayedHash) {
		logger.warn("replayed prompt prefix changed before send", {
			model: `${model.provider}/${model.id}`,
			replayed: replayedHash,
			sent: hash,
			changed,
		});
	}
}

/** The branch's newest compaction entry id, or undefined when the branch was never compacted. */
export function newestCompactionEntryId(entries: readonly SessionEntry[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type === "compaction") return entry.id;
	}
	return undefined;
}

/**
 * Whether a persisted prefix may be replayed for a request to `model`.
 *
 * Only a model that binds signed thinking to the request prefix needs this;
 * its cache entry is the one a rebuilt prefix destroys twice over (cold
 * rewrite plus the provider's `prefix_binding_mismatch` reaction). A prefix
 * captured for another API cannot be replayed at all: the payload shape
 * differs.
 */
export function prefixReplayApplies(snapshot: PromptSnapshot | undefined, model: Model | undefined): boolean {
	return (
		snapshot !== undefined &&
		model !== undefined &&
		model.thinking?.prefixBinding === true &&
		snapshot.providerPrefix !== undefined &&
		snapshot.providerPrefix.api === model.api &&
		Array.isArray(snapshot.toolSchemas)
	);
}

/** Which rule decided that the recorded prefix is still current. */
export type PromptPrefixReplayRule = "compaction-anchor" | "snapshot-position";

/** Why a recorded prefix cannot be replayed; each is named so a log says which input failed. */
export type PromptPrefixReplayRefusal =
	| "no-snapshot"
	| "no-provider-prefix"
	| "snapshot-not-on-branch"
	| "compaction-after-capture"
	| "compaction-after-snapshot";

/** The eligibility decision for replaying one recorded prefix, with the rule or refusal that made it. */
export interface PromptPrefixReplayDecision {
	accepted: boolean;
	rule?: PromptPrefixReplayRule;
	reason?: PromptPrefixReplayRefusal;
	/** Entry id that decided the outcome: the compaction anchor, the compaction after it, or the snapshot's own entry. */
	entryId?: string;
}

/**
 * Whether the recorded prefix is still the one the branch describes.
 *
 * A fresh capture records the branch's newest compaction in
 * `compactionThroughEntryId` and that anchor is authoritative: replay only when
 * no later compaction exists. Snapshots written before that field existed carry
 * no anchor, so eligibility falls back to the snapshot's own position on the
 * branch: a session that compacted *before* the capture is fine (the capture
 * describes the compacted conversation), while any compaction after the capture
 * rewrites the conversation and ends replay. When neither the anchor nor the
 * position can be determined, replay is refused with a named reason instead of
 * being guessed.
 */
export function promptPrefixReplayDecision(
	snapshot: PromptSnapshot | undefined,
	entries: readonly SessionEntry[],
): PromptPrefixReplayDecision {
	if (!snapshot) return { accepted: false, reason: "no-snapshot" };
	const anchor = snapshot.compactionThroughEntryId;
	if (anchor !== undefined) {
		const newest = newestCompactionEntryId(entries);
		return newest === anchor
			? { accepted: true, rule: "compaction-anchor", entryId: anchor }
			: { accepted: false, reason: "compaction-after-capture", entryId: newest };
	}
	const hash = providerPrefixHash(snapshot.providerPrefix);
	if (hash === undefined) return { accepted: false, reason: "no-provider-prefix" };
	// The newest matching capture is the one the loader handed us; look for it
	// from the head of the branch so a re-recorded prefix wins over its elders.
	const position = findSnapshotEntryPosition(hash, entries);
	if (position === undefined) return { accepted: false, reason: "snapshot-not-on-branch" };
	for (let index = position + 1; index < entries.length; index++) {
		const entry = entries[index];
		if (entry?.type === "compaction") {
			return { accepted: false, reason: "compaction-after-snapshot", entryId: entry.id };
		}
	}
	const holder = entries[position];
	if (holder === undefined) return { accepted: false, reason: "snapshot-not-on-branch" };
	return { accepted: true, rule: "snapshot-position", entryId: holder.id };
}

/** Hash of each snapshot entry's provider prefix, memoized by entry: a branch only grows, entries never change. */
const prefixHashByEntry = new WeakMap<object, string | undefined>();

function findSnapshotEntryPosition(hash: string, entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "session_init" || entry.promptSnapshot === undefined) continue;
		let entryHash = prefixHashByEntry.get(entry);
		if (entryHash === undefined) {
			entryHash = providerPrefixHash(entry.promptSnapshot.providerPrefix);
			prefixHashByEntry.set(entry, entryHash);
		}
		if (entryHash === hash) return index;
	}
	return undefined;
}

/** Hashes of the instruction files, rules and skills rendered into the prompt, for attribution. */
export function promptSourceHashes(sources: SystemPromptSources | undefined): PromptSnapshotSource[] {
	if (!sources) return [];
	const hashes: PromptSnapshotSource[] = [];
	for (const source of sources.sources) {
		const block = sources.blocks[source.block];
		if (typeof block !== "string") continue;
		const text = block.slice(source.start, source.end);
		hashes.push({
			id: source.id,
			kind: source.kind,
			label: source.label,
			...(source.path === undefined ? {} : { path: source.path }),
			hash: promptPrefixHash(text),
		});
	}
	return hashes;
}

/** A tool name the persisted prefix and the live registry disagree about. */
export interface PromptPrefixToolChanges {
	added: string[];
	removed: string[];
	/** Same name, different description or parameter schema. */
	changed: string[];
}

/** Source labels that appeared, disappeared or changed since the prefix was captured. */
export interface PromptPrefixSourceChanges {
	added: string[];
	removed: string[];
	changed: string[];
}

/**
 * Which rendered instruction sources differ from the captured ones. A source
 * is identified by its path (the same AGENTS.md at another place is another
 * source), else by kind and label.
 */
export function changedPromptSources(
	previous: readonly PromptSnapshotSource[] | undefined,
	current: readonly PromptSnapshotSource[] | undefined,
): PromptPrefixSourceChanges {
	const identity = (source: PromptSnapshotSource) => source.path ?? `${source.kind}:${source.label}`;
	const before = new Map((previous ?? []).map(source => [identity(source), source]));
	const after = new Map((current ?? []).map(source => [identity(source), source]));
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const [key, source] of after) {
		const earlier = before.get(key);
		if (!earlier) added.push(source.label);
		else if (earlier.hash !== source.hash) changed.push(source.label);
	}
	for (const [key, source] of before) {
		if (!after.has(key)) removed.push(source.label);
	}
	return { added, removed, changed };
}

/**
 * Which tool definitions differ from the captured ones. `previous` carries the
 * schemas as captured from the same registry reads, so equal inputs compare
 * equal even when the session strips descriptions on the wire.
 */
export function changedPromptTools(
	previous: readonly Tool[] | undefined,
	current: readonly Tool[] | undefined,
	activeNames?: readonly string[],
): PromptPrefixToolChanges {
	const active = activeNames ? new Set(activeNames) : undefined;
	const before = new Map(
		(previous ?? []).filter(tool => !active || active.has(tool.name)).map(tool => [tool.name, tool]),
	);
	const after = new Map((current ?? []).map(tool => [tool.name, tool]));
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const [name, tool] of after) {
		const earlier = before.get(name);
		if (!earlier) {
			added.push(name);
			continue;
		}
		if (
			canonicalJson(earlier.parameters) !== canonicalJson(tool.parameters) ||
			(earlier.description ?? "") !== (tool.description ?? "")
		) {
			changed.push(name);
		}
	}
	for (const name of before.keys()) {
		if (!after.has(name)) removed.push(name);
	}
	return { added, removed, changed };
}

/** Line-level difference between two rendered prompts, bounded by each side's non-blank lines. */
export interface PromptPrefixLineChanges {
	removedLines: string[];
	addedLines: string[];
}

/**
 * Line-level comparison of the captured prompt with the current render. A
 * whole-block diff would re-send tens of thousands of tokens when one line
 * (cwd, date, a single new rule) differs, which defeats the notice's purpose:
 * telling the model what actually changed without rewriting the prefix.
 */
export function changedPromptLines(
	previous: readonly string[] | undefined,
	current: readonly string[] | undefined,
): PromptPrefixLineChanges {
	const lineSet = (blocks: readonly string[] | undefined) =>
		new Set((blocks ?? []).flatMap(block => block.split("\n")).filter(line => line.trim().length > 0));
	const before = lineSet(previous);
	const after = lineSet(current);
	return {
		removedLines: [...before].filter(line => !after.has(line)),
		addedLines: [...after].filter(line => !before.has(line)),
	};
}

/** Everything the resume notice reports about the current state versus the replayed prefix. */
export interface PromptPrefixReplayDiff {
	tools: PromptPrefixToolChanges;
	sources: PromptPrefixSourceChanges;
	lines: PromptPrefixLineChanges;
	/** Components of the request prefix that changed, for the request log. */
	components: Array<"tools" | "system-prompt" | "context-sources">;
}

/** Compare the replayed prefix snapshot with the current render. */
export function diffPromptPrefix(
	snapshot: PromptSnapshot,
	current: { systemPrompt: readonly string[]; tools: readonly Tool[]; sources?: readonly PromptSnapshotSource[] },
): PromptPrefixReplayDiff {
	const tools = changedPromptTools(snapshot.executionToolSchemas, current.tools, snapshot.activeToolNames);
	// An omitted source list means the caller did not resolve one: silence is not
	// a claim that every instruction file disappeared.
	const sources: PromptPrefixSourceChanges =
		current.sources === undefined
			? { added: [], removed: [], changed: [] }
			: changedPromptSources(snapshot.sourceHashes, current.sources);
	const lines = changedPromptLines(snapshot.environmentPrompt ?? snapshot.systemPrompt, current.systemPrompt);
	const components: PromptPrefixReplayDiff["components"] = [];
	if (tools.added.length + tools.removed.length + tools.changed.length > 0) components.push("tools");
	if (lines.addedLines.length + lines.removedLines.length > 0) components.push("system-prompt");
	if (sources.added.length + sources.removed.length + sources.changed.length > 0) components.push("context-sources");
	return { tools, sources, lines, components };
}

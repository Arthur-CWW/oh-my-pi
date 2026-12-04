import { describe, expect, it } from "bun:test";
import { statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Context, streamSimple, type Tool, type Usage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SystemPromptSources } from "@oh-my-pi/pi-tui/status-line/context-usage";
import {
	applyProviderPromptPrefix,
	captureProviderPromptPrefix,
	preservedRequestPrefix,
	promptEnvironment,
	type PromptSnapshot,
	type ProviderPromptPrefix,
	snapshotTools,
} from "@oh-my-pi/pi-coding-agent/session/preserve-prompt";
import {
	canonicalJson,
	changedPrefixComponents,
	changedPromptLines,
	changedPromptSources,
	changedPromptTools,
	diffPromptPrefix,
	newestCompactionEntryId,
	prefixReplayApplies,
	promptPrefixReplayDecision,
	promptPrefixHash,
	promptSourceHashes,
	providerPrefixHash,
} from "@oh-my-pi/pi-coding-agent/session/prompt-prefix-replay";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

// A prefix-bound model: it rejects replayed thinking blocks whose prefix moved,
// which is the failure this feature prevents.
const model = getBundledModel("anthropic", "claude-fable-5-1");
if (!model) throw new Error("Bundled prefix-binding Anthropic model required for request preparation");

function tool(name: string, description: string): Tool {
	return {
		name,
		description,
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	} as Tool;
}

/**
 * Build the request the real Anthropic provider would send, then veto it before
 * transport: no HTTP, no provider request, but the actual payload hook and all
 * of its normalization run. `messages` is the provider-wire message list of
 * that request, which is where thinking blocks and their signatures travel.
 */
async function prepareAnthropic(
	context: Context,
	source?: ProviderPromptPrefix,
): Promise<{ prefix: ProviderPromptPrefix; messages: unknown[]; failure: AssistantMessage }> {
	let prefix: ProviderPromptPrefix | undefined;
	let messages: unknown[] | undefined;
	const stream = streamSimple(model, context, {
		apiKey: "request-preparation-only-never-sent",
		// Thinking stays on so the wire carries the transcript's signed blocks.
		reasoning: Effort.Medium,
		onPayload(payload) {
			const effective = source ? applyProviderPromptPrefix(payload, source, model.api) : payload;
			prefix = captureProviderPromptPrefix(effective, model.api);
			if (
				effective &&
				typeof effective === "object" &&
				"messages" in effective &&
				Array.isArray(effective.messages)
			) {
				messages = effective.messages;
			}
			throw new Error("Request deliberately vetoed before transport");
		},
	});
	const failure = await stream.result();
	if (!prefix || !messages) {
		throw new Error(`Real provider request did not reach its payload hook: ${failure.errorMessage}`);
	}
	return { prefix, messages, failure };
}

/** A transcript with signed thinking blocks, as a resumed session restores it from disk. */
function transcriptWithThinking(): Context["messages"] {
	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return [
		{ role: "user", content: "Inspect the workspace.", timestamp: 1 },
		{
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: 2,
			stopReason: "toolUse",
			usage,
			content: [
				{ type: "thinking", thinking: "Read AGENTS.md before editing.", thinkingSignature: "sig-early" },
				{ type: "text", text: "Reading the instructions." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "AGENTS.md" } },
			],
		},
		{
			role: "toolResult",
			timestamp: 3,
			toolCallId: "call-1",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "Project instructions." }],
		},
		{
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: 4,
			stopReason: "stop",
			usage,
			content: [
				{ type: "thinking", thinking: "Answer concisely.", thinkingSignature: "sig-late" },
				{ type: "text", text: "Done." },
			],
		},
	];
}

function snapshotOf(
	prefix: ProviderPromptPrefix,
	options: { systemPrompt: string[]; tools: Tool[]; sources?: SystemPromptSources },
): PromptSnapshot {
	return {
		systemPrompt: options.systemPrompt,
		toolSchemas: snapshotTools(options.tools),
		executionToolSchemas: snapshotTools(options.tools),
		environment: promptEnvironment("/work/project", "2026-11-13"),
		environmentPrompt: options.systemPrompt,
		promptCacheKey: "session-key",
		providerPrefix: prefix,
		activeToolNames: options.tools.map(entry => entry.name),
		sourceHashes: promptSourceHashes(options.sources),
	};
}

describe("resume prompt prefix replay", () => {
	it("replays the persisted prefix byte-for-byte when nothing changed on disk", async () => {
		const tools = [tool("read", "Read a file"), tool("edit", "Edit a file")];
		const systemPrompt = ["System block", "AGENTS.md: run bun test", "Rules: prefer small diffs"];
		const messages = transcriptWithThinking();
		const original = await prepareAnthropic({ systemPrompt, messages, tools });

		// Persisted JSON is the only channel a resumed process reads.
		const persisted: PromptSnapshot = JSON.parse(
			JSON.stringify(snapshotOf(original.prefix, { systemPrompt, tools })),
		);
		// The resumed process renders the same state from disk; replaying the
		// persisted snapshot must send exactly the bytes the provider cached.
		const live: Context = { systemPrompt, messages, tools };
		const replay = await prepareAnthropic(preservedRequestPrefix(live, persisted), persisted.providerPrefix);

		expect(canonicalJson(replay.prefix)).toBe(canonicalJson(original.prefix));
		expect(providerPrefixHash(replay.prefix)).toBe(providerPrefixHash(original.prefix));
		expect(canonicalJson(replay.messages)).toBe(canonicalJson(original.messages));
	});

	it("replays the persisted prefix unchanged when disk state differs, and keeps the changed files as a notice", async () => {
		const tools = [tool("read", "Read a file")];
		const originalPrompt = ["System block", "AGENTS.md: run bun test"];
		const messages = transcriptWithThinking();
		const original = await prepareAnthropic({ systemPrompt: originalPrompt, messages, tools });
		const persisted: PromptSnapshot = JSON.parse(
			JSON.stringify(snapshotOf(original.prefix, { systemPrompt: originalPrompt, tools })),
		);

		// A restart after an AGENTS.md edit and a new rule: today's render differs
		// from the prefix the provider holds.
		const editedPrompt = ["System block", "AGENTS.md: run bun test with OMP_FORCE_RUST_TASKS=1", "Rule: no sed"];
		const changed: Context = { systemPrompt: editedPrompt, messages, tools };
		const withoutReplay = await prepareAnthropic(changed);
		expect(providerPrefixHash(withoutReplay.prefix)).not.toBe(providerPrefixHash(original.prefix));

		const replay = await prepareAnthropic(preservedRequestPrefix(changed, persisted), persisted.providerPrefix);
		expect(canonicalJson(replay.prefix)).toBe(canonicalJson(original.prefix));
		expect(canonicalJson(replay.messages)).toBe(canonicalJson(original.messages));
	});

	it("keeps signed thinking blocks, their signatures and their positions byte-identical", async () => {
		const tools = [tool("read", "Read a file")];
		const systemPrompt = ["System block"];
		const messages = transcriptWithThinking();
		const original = await prepareAnthropic({ systemPrompt, messages, tools });

		// Walk the actual wire messages: block order and signatures, not a
		// summary the client rebuilt.
		const signatures = (wire: readonly unknown[]): string[] => {
			const found: string[] = [];
			for (const message of wire) {
				if (!message || typeof message !== "object" || !("content" in message)) continue;
				const content = message.content;
				if (!Array.isArray(content)) continue;
				for (const block of content) {
					if (
						block &&
						typeof block === "object" &&
						"type" in block &&
						block.type === "thinking" &&
						"signature" in block
					) {
						found.push(String(block.signature));
					}
				}
			}
			return found;
		};
		expect(signatures(original.messages)).toEqual(["sig-early", "sig-late"]);

		const persisted: PromptSnapshot = JSON.parse(
			JSON.stringify(snapshotOf(original.prefix, { systemPrompt, tools })),
		);
		const live: Context = { systemPrompt, messages, tools };
		const replay = await prepareAnthropic(preservedRequestPrefix(live, persisted), persisted.providerPrefix);

		// No client-side transformation: the same messages in the same order,
		// with the same signed thinking blocks at the same positions.
		expect(canonicalJson(replay.messages)).toBe(canonicalJson(original.messages));
		expect(signatures(replay.messages)).toEqual(["sig-early", "sig-late"]);
	});

	it("hashes a prefix stably across a persisted round trip and differently after any prefix edit", async () => {
		const tools = [tool("read", "Read a file")];
		const systemPrompt = ["System block", "AGENTS.md: run bun test"];
		const { prefix } = await prepareAnthropic({ systemPrompt, messages: transcriptWithThinking(), tools });
		const hash = providerPrefixHash(prefix);
		expect(hash).toBeDefined();
		expect(providerPrefixHash(JSON.parse(JSON.stringify(prefix)) as ProviderPromptPrefix)).toBe(hash);

		const editedSystem = JSON.parse(JSON.stringify(prefix)) as ProviderPromptPrefix;
		editedSystem.fields.system = [{ type: "text", text: "System block\nAGENTS.md: run bun test twice" }];
		expect(providerPrefixHash(editedSystem)).not.toBe(hash);

		const editedTools = JSON.parse(JSON.stringify(prefix)) as ProviderPromptPrefix;
		(editedTools.fields.tools as Array<{ description: string }>)[0]!.description = "Read a file twice";
		expect(providerPrefixHash(editedTools)).not.toBe(hash);
	});

	it("reports which prefix components changed between two requests", async () => {
		const tools = [tool("read", "Read a file")];
		const messages = transcriptWithThinking();
		const before = await prepareAnthropic({ systemPrompt: ["System block"], messages, tools });
		const promptEdit = await prepareAnthropic({ systemPrompt: ["System block, edited"], messages, tools });
		const toolEdit = await prepareAnthropic({
			systemPrompt: ["System block, edited"],
			messages,
			tools: [tool("read", "Read a file, revised")],
		});
		expect(changedPrefixComponents(before.prefix, promptEdit.prefix)).toEqual(["system"]);
		expect(changedPrefixComponents(promptEdit.prefix, toolEdit.prefix)).toEqual(["tools"]);
		expect(changedPrefixComponents(toolEdit.prefix, toolEdit.prefix)).toEqual([]);
	});
});

describe("prompt prefix component diff", () => {
	const tools = [tool("read", "Read a file"), tool("bash", "Run a command")];
	// Rendered prompt text with exact source ranges: the instruction file first,
	// the rule text after it, as the tracked renderer reports them.
	const sources = (agentsMd: string, rules: string[]): SystemPromptSources => {
		const block = `${agentsMd}\n${rules.join("\n")}`;
		return {
			blocks: [block],
			sources: [
				{
					id: "agents",
					kind: "instruction-files",
					label: "AGENTS.md",
					path: "/work/AGENTS.md",
					block: 0,
					start: 0,
					end: agentsMd.length,
				},
				{
					id: "rules",
					kind: "instruction-files",
					label: "rules",
					path: "/work/rules.md",
					block: 0,
					start: agentsMd.length + 1,
					end: block.length,
				},
			],
		};
	};

	function fixture(): PromptSnapshot {
		const promptSources = sources("Run bun test", ["prefer small diffs"]);
		return {
			systemPrompt: promptSources.blocks.slice(),
			toolSchemas: snapshotTools(tools),
			executionToolSchemas: snapshotTools(tools),
			environment: promptEnvironment("/work", "2026-11-13"),
			environmentPrompt: promptSources.blocks.slice(),
			promptCacheKey: "key",
			providerPrefix: { api: "anthropic-messages", fields: { system: promptSources.blocks } },
			activeToolNames: tools.map(entry => entry.name),
			sourceHashes: promptSourceHashes(promptSources),
		};
	}

	it("reports an AGENTS.md edit as a changed instruction source and changed prompt lines", () => {
		const before = fixture();
		const afterSources = sources("Run bun test with OMP_FORCE_RUST_TASKS=1", ["prefer small diffs"]);
		const diff = diffPromptPrefix(before, {
			systemPrompt: afterSources.blocks.slice(),
			tools,
			sources: promptSourceHashes(afterSources),
		});
		expect(diff.sources.changed).toEqual(["AGENTS.md"]);
		expect(diff.sources.added).toEqual([]);
		expect(diff.lines).toEqual({
			removedLines: ["Run bun test"],
			addedLines: ["Run bun test with OMP_FORCE_RUST_TASKS=1"],
		});
		expect(diff.components).toContain("context-sources");
		expect(diff.components).toContain("system-prompt");
	});

	it("reports an added rule as a new instruction source", () => {
		const before = fixture();
		const afterSources = sources("Run bun test", ["prefer small diffs", "no sed for edits"]);
		const diff = diffPromptPrefix(before, {
			systemPrompt: afterSources.blocks.slice(),
			tools,
			sources: promptSourceHashes(afterSources),
		});
		expect(diff.sources.changed).toEqual(["rules"]);
		expect(diff.lines).toEqual({ removedLines: [], addedLines: ["no sed for edits"] });
		expect(diff.components).not.toContain("tools");
	});

	it("reports a changed tool schema by name without claiming the others changed", () => {
		const before = fixture();
		const revised = [tools[0]!, { ...tools[1]!, description: "Run a shell command" }];
		const diff = diffPromptPrefix(before, {
			systemPrompt: before.environmentPrompt ?? [],
			tools: revised,
			sources: before.sourceHashes,
		});
		expect(diff.tools).toEqual({ added: [], removed: [], changed: ["bash"] });
		expect(diff.tools.changed).not.toContain("read");
		expect(diff.components).toEqual(["tools"]);
	});

	it("returns an empty diff when the current state still matches the persisted prefix", () => {
		const before = fixture();
		const diff = diffPromptPrefix(before, {
			systemPrompt: before.environmentPrompt ?? [],
			tools,
			sources: before.sourceHashes,
		});
		expect(diff.tools).toEqual({ added: [], removed: [], changed: [] });
		expect(diff.sources).toEqual({ added: [], removed: [], changed: [] });
		expect(diff.lines).toEqual({ removedLines: [], addedLines: [] });
		expect(diff.components).toEqual([]);
	});
});

describe("resume replay gates", () => {
	const prefixBindingModel = buildModel({
		id: "claude-fable-5-1",
		name: "Claude Fable 5.1",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
	const snapshot = {
		systemPrompt: ["prompt"],
		toolSchemas: [],
		executionToolSchemas: [],
		environment: promptEnvironment("/work", "2026-11-13"),
		environmentPrompt: ["prompt"],
		providerPrefix: { api: "anthropic-messages", fields: { system: ["prompt"] } },
	} satisfies PromptSnapshot;

	it("replays only for a prefix-bound model on the API the prefix was captured for", () => {
		expect(prefixReplayApplies(snapshot, prefixBindingModel)).toBe(true);
		expect(prefixReplayApplies(snapshot, undefined)).toBe(false);
		expect(prefixReplayApplies(undefined, prefixBindingModel)).toBe(false);
		expect(
			prefixReplayApplies(
				{ ...snapshot, providerPrefix: { api: "openai-responses", fields: {} } },
				prefixBindingModel,
			),
		).toBe(false);
		expect(prefixReplayApplies({ ...snapshot, providerPrefix: undefined }, prefixBindingModel)).toBe(false);
	});

	it("replays on the anchor rule when the capture recorded the branch's compaction", () => {
		const compaction = { type: "compaction", id: "compact-1", parentId: null, timestamp: "2026-11-13T00:00:00Z" };
		const entries = [compaction] as unknown as SessionEntry[];
		expect(newestCompactionEntryId(entries)).toBe("compact-1");
		expect(promptPrefixReplayDecision({ ...snapshot, compactionThroughEntryId: "compact-1" }, entries)).toEqual({
			accepted: true,
			rule: "compaction-anchor",
			entryId: "compact-1",
		});
		expect(promptPrefixReplayDecision({ ...snapshot, compactionThroughEntryId: "compact-0" }, entries)).toEqual({
			accepted: false,
			reason: "compaction-after-capture",
			entryId: "compact-1",
		});
		expect(promptPrefixReplayDecision({ ...snapshot, compactionThroughEntryId: undefined }, [])).toEqual({
			accepted: false,
			reason: "snapshot-not-on-branch",
		});
	});

	it("falls back to the snapshot's position when the capture recorded no anchor", () => {
		const initEntry = (id: string, captures: PromptSnapshot): SessionEntry =>
			({
				type: "session_init",
				id,
				parentId: null,
				timestamp: "2026-11-13T00:00:00Z",
				systemPrompt: captures.systemPrompt,
				task: "Inspect",
				tools: ["read"],
				promptSnapshot: captures,
			}) as unknown as SessionEntry;
		const compaction = (id: string) =>
			({ type: "compaction", id, parentId: null, timestamp: "2026-11-13T00:00:00Z" }) as unknown as SessionEntry;
		const captured: PromptSnapshot = { ...snapshot, compactionThroughEntryId: undefined };
		// Six compactions before the capture: the snapshot describes the compacted
		// conversation, so replay is eligible (the old anchor-only rule refused it).
		const before = [compaction("c1"), compaction("c2"), initEntry("init-1", captured), initEntry("init-2", captured)];
		expect(promptPrefixReplayDecision(captured, before)).toEqual({
			accepted: true,
			rule: "snapshot-position",
			entryId: "init-2",
		});
		// A compaction after the capture rewrote the conversation: refuse, named.
		const after = [...before, compaction("c7")];
		expect(promptPrefixReplayDecision(captured, after)).toEqual({
			accepted: false,
			reason: "compaction-after-snapshot",
			entryId: "c7",
		});
		// A snapshot recorded on another branch cannot be positioned here.
		expect(promptPrefixReplayDecision(captured, [compaction("c1")])).toEqual({
			accepted: false,
			reason: "snapshot-not-on-branch",
		});
		// No provider prefix means no prefix to replay, named rather than guessed.
		expect(promptPrefixReplayDecision({ ...captured, providerPrefix: undefined }, before)).toEqual({
			accepted: false,
			reason: "no-provider-prefix",
		});
		expect(promptPrefixReplayDecision(undefined, before)).toEqual({ accepted: false, reason: "no-snapshot" });
	});

	it("attributes a changed rendered prompt to line-level differences", () => {
		const diff = changedPromptLines(["cwd=/work", "rule one"], ["cwd=/work", "rule two"]);
		expect(diff).toEqual({ removedLines: ["rule one"], addedLines: ["rule two"] });
	});

	it("hashes prompt sources by their rendered range, not by position", () => {
		const block = "AGENTS.md\nrun tests";
		const sources: SystemPromptSources = {
			blocks: [block],
			sources: [
				{
					id: "agents",
					kind: "instruction-files",
					label: "AGENTS.md",
					path: "/work/AGENTS.md",
					block: 0,
					start: 0,
					end: block.length,
				},
			],
		};
		const hashes = promptSourceHashes(sources);
		expect(hashes).toHaveLength(1);
		expect(hashes[0]).toMatchObject({ id: "agents", label: "AGENTS.md", path: "/work/AGENTS.md" });
		expect(hashes[0]!.hash).toBe(promptPrefixHash(block));
		// The same source in a moved block hashes the same: position is not identity.
		const moved = promptSourceHashes({
			blocks: ["prefix\n", block],
			sources: [{ ...sources.sources[0]!, block: 1, start: 0, end: block.length }],
		});
		expect(moved[0]!.hash).toBe(hashes[0]!.hash);
		expect(changedPromptSources(hashes, hashes)).toEqual({ added: [], removed: [], changed: [] });
	});

	it("compares tool definitions by name and reports set changes separately", () => {
		expect(changedPromptTools([tool("read", "Read")], [tool("read", "Read"), tool("glob", "Glob")])).toEqual({
			added: ["glob"],
			removed: [],
			changed: [],
		});
		expect(changedPromptTools([tool("read", "Read")], [])).toEqual({ added: [], removed: ["read"], changed: [] });
		// The baseline is scoped to the tool names the capture was active with.
		expect(
			changedPromptTools([tool("read", "Read"), tool("bash", "Bash")], [tool("read", "Read")], ["read"]),
		).toEqual({
			added: [],
			removed: [],
			changed: [],
		});
	});
});

describe("resumed session notice", () => {
	it("appends one hidden notice naming the changed instruction file, prompt lines and tool schema", async () => {
		const prefixBinding = buildModel({
			id: "claude-fable-5-1",
			name: "Claude Fable 5.1",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const agentTool = (name: string, description: string): AgentTool => ({
			name,
			label: name,
			description,
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
			async execute() {
				return { content: [{ type: "text", text: `${name} executed` }] };
			},
		});
		// What the previous process actually sent.
		const capturedSources: SystemPromptSources = {
			blocks: ["AGENTS.md\nRun bun test"],
			sources: [
				{
					id: "agents",
					kind: "instruction-files",
					label: "AGENTS.md",
					path: "/work/AGENTS.md",
					block: 0,
					start: 0,
					end: 8,
				},
			],
		};
		const capturedPrompt = capturedSources.blocks.slice();
		const capturedTools = snapshotTools([agentTool("read", "Read a file") as never]);
		const sessionManager = SessionManager.inMemory("/work");
		sessionManager.appendSessionInit({ systemPrompt: capturedPrompt, task: "Inspect", tools: ["read"] });
		sessionManager.appendPromptSnapshot(
			{
				systemPrompt: capturedPrompt,
				toolSchemas: capturedTools,
				executionToolSchemas: capturedTools,
				environment: promptEnvironment("/work", "2026-11-01"),
				environmentPrompt: capturedPrompt,
				promptCacheKey: "session-key",
				providerPrefix: { api: "anthropic-messages", fields: { system: capturedPrompt, tools: [] } },
				activeToolNames: ["read"],
				sourceHashes: promptSourceHashes(capturedSources),
			},
			"anthropic/claude-fable-5-1",
		);
		sessionManager.appendMessage({ role: "user", content: "first", timestamp: 1 } as never);
		sessionManager.appendMessage({
			role: "assistant",
			api: prefixBinding.api,
			provider: prefixBinding.provider,
			model: prefixBinding.id,
			timestamp: 2,
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		} as never);

		// Today's disk: AGENTS.md edited, `read` documented differently.
		const read = agentTool("read", "Read a file, now with line ranges");
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: prefixBinding,
				systemPrompt: ["AGENTS.md\nRun bun test with OMP_FORCE_RUST_TASKS=1"],
				tools: [read],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: async (requestModel, context, streamOptions) => mock.stream(requestModel, context, streamOptions),
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: { getApiKey: async () => "test-key" } as never,
			toolRegistry: new Map([[read.name, read]]),
			builtInToolNames: ["read"],
			// The session resumed and replays this prefix, so notices compare
			// current files and tools against it.
			prefixReplayOnResume: true,
		});
		try {
			await session.prompt("second");
			const notices = session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-roster-notice",
			);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({
				display: false,
				attribution: "agent",
				details: { changed: ["read"], changedSources: ["AGENTS.md"] },
			});
			const notice = notices[0]!;
			const content = "content" in notice && typeof notice.content === "string" ? notice.content : "";
			expect(content).toContain("Instruction sources changed since the last reconciliation: AGENTS.md.");
			expect(content).toContain("Tool schemas changed since the last reconciliation: read.");
			// Only the changed line travels; the unchanged AGENTS.md header does not
			// repeat in the notice.
			expect(content).toContain("Run bun test with OMP_FORCE_RUST_TASKS=1");
			expect(content).toContain("Source system-prompt lines no longer current:\nRun bun test\n");
		} finally {
			await session.dispose();
		}
	});
});

describe("resumed session request (sdk)", () => {
	const prefixBinding = getBundledModel("anthropic", "claude-fable-5-1");
	if (!prefixBinding) throw new Error("Prefix-binding model required");

	async function resume(options: { replay: boolean }): Promise<{
		prepared: Context;
		snapshot: PromptSnapshot;
		session: AgentSession;
	}> {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prefix-replay-"));
		const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
		auth.keys.setRuntime("anthropic", "request-preparation-only-never-sent");
		const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		const manager = SessionManager.inMemory(cwd);
		const capturedPrompt = ["Captured system block", "AGENTS.md: run bun test"];
		const capturedTool = {
			name: "read",
			description: "Read a file (captured)",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		} as Tool;
		const snapshot: PromptSnapshot = {
			systemPrompt: capturedPrompt,
			toolSchemas: [capturedTool],
			executionToolSchemas: [capturedTool],
			environment: promptEnvironment(cwd, "2026-11-01"),
			environmentPrompt: capturedPrompt,
			promptCacheKey: "captured-key",
			providerPrefix: { api: "anthropic-messages", fields: { system: capturedPrompt, tools: [] } },
			activeToolNames: ["read"],
		};
		manager.appendSessionInit({ systemPrompt: capturedPrompt, task: "Inspect", tools: ["read"] });
		manager.appendPromptSnapshot(snapshot, "anthropic/claude-fable-5-1");
		manager.appendMessage({ role: "user", content: "first", timestamp: 1 } as never);
		manager.appendMessage({
			role: "assistant",
			api: prefixBinding.api,
			provider: prefixBinding.provider,
			model: prefixBinding.id,
			timestamp: 2,
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		} as never);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: prefixBinding,
			modelRegistry: registry,
			settings: Settings.isolated({ "session.replayPromptPrefixOnResume": options.replay }),
			sessionManager: manager,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
		});
		let prepared: Context | undefined;
		session.agent.setBeforeModelCall(context => {
			prepared = context;
			return { stop: true };
		});
		await session.prompt("Continue.");
		if (!prepared) throw new Error("Resumed session never reached its request preparation boundary");
		return { prepared, snapshot, session };
	}

	it("sends the persisted system prompt and tool schemas instead of today's render", async () => {
		const { prepared, snapshot, session } = await resume({ replay: true });
		try {
			expect(prepared.systemPrompt).toEqual(snapshot.systemPrompt);
			expect(prepared.tools).toEqual(snapshot.toolSchemas);
		} finally {
			await session.dispose();
		}
	});

	it("renders current state when the replay setting is off", async () => {
		const { prepared, snapshot, session } = await resume({ replay: false });
		try {
			expect(prepared.systemPrompt).not.toEqual(snapshot.systemPrompt);
			expect(prepared.systemPrompt?.length ?? 0).toBeGreaterThan(0);
		} finally {
			await session.dispose();
		}
	});
});

describe("real compacted journal (offline copy)", () => {
	// Arthur's OUX journal continues to grow. Pin the original unanchored capture
	// after six compactions rather than assuming the latest snapshot is legacy.
	const LEGACY_CAPTURE_ID = "70c21bc7";
	const JOURNAL = path.join(
		os.homedir(),
		".local/share/omp/sessions/-agents/2026-10-22T10-44-31-278Z_01a16336-63ae-70de-b69a-8e522299c048.jsonl",
	);
	const journalExists = statSync(JOURNAL, { throwIfNoEntry: false })?.isFile() === true;

	async function openCopy(): Promise<{ manager: SessionManager; dir: string }> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prefix-replay-journal-"));
		const copy = path.join(dir, path.basename(JOURNAL));
		await fs.copyFile(JOURNAL, copy);
		return { manager: await SessionManager.open(copy), dir };
	}

	function legacyCapture(manager: SessionManager): PromptSnapshot {
		manager.branch(LEGACY_CAPTURE_ID);
		const entry = manager.getBranch().at(-1);
		if (entry?.type !== "session_init" || !entry.promptSnapshot) {
			throw new Error("Legacy journal capture is missing its prompt snapshot");
		}
		return entry.promptSnapshot;
	}

	it.skipIf(!journalExists)(
		"accepts the historical unanchored snapshot after six compactions",
		async () => {
			const { manager, dir } = await openCopy();
			try {
				const snapshot = legacyCapture(manager);
				const branch = manager.getBranch();
				expect(snapshot?.providerPrefix?.api).toBe("anthropic-messages");
				// The shape the defect was about: no anchor, compactions already recorded.
				expect(snapshot?.compactionThroughEntryId).toBeUndefined();
				expect(branch.filter(entry => entry.type === "compaction").length).toBeGreaterThanOrEqual(6);

				const decision = promptPrefixReplayDecision(snapshot, branch);
				const snapshotEntries = branch.filter(
					entry => entry.type === "session_init" && entry.promptSnapshot !== undefined,
				);
				expect(decision).toEqual({
					accepted: true,
					rule: "snapshot-position",
					entryId: snapshotEntries.at(-1)?.id,
				});
			} finally {
				await manager.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		180_000,
	);

	it.skipIf(!journalExists)(
		"refuses the same session once a compaction follows the snapshot",
		async () => {
			const { manager, dir } = await openCopy();
			try {
				const snapshot = legacyCapture(manager);
				const before = promptPrefixReplayDecision(snapshot, manager.getBranch());
				expect(before.accepted).toBe(true);
				const compactionId = manager.appendCompaction(
					"Compacted after the captured prefix.",
					undefined,
					manager.getLeafId() ?? "",
					1,
				);
				const after = promptPrefixReplayDecision(snapshot, manager.getBranch());
				expect(after).toEqual({ accepted: false, reason: "compaction-after-snapshot", entryId: compactionId });
			} finally {
				await manager.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		180_000,
	);
});

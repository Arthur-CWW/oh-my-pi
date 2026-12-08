import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { estimateToolSchemaTokens } from "@oh-my-pi/pi-tui/status-line/context-usage";
import { FooterComponent } from "@oh-my-pi/pi-tui/status-line/footer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

describe("AgentSession session stats", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	const model = (): Model => {
		const found = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!found) throw new Error("Expected a bundled model");
		return found;
	};
	const appendUsage = (manager: SessionManager, target: Model, input: number, overrides: Partial<Usage> = {}) =>
		manager.appendModelUsage(
			{
				purpose: "auto-thinking",
				role: "smol",
				api: target.api,
				provider: target.provider,
				model: target.id,
				stopReason: "stop",
				usage: {
					input,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
					...overrides,
				},
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		);
	const createStatsSession = (manager: SessionManager, target: Model): AgentSession =>
		new AgentSession({
			agent: new Agent({
				initialState: {
					model: target,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
	});

	it("includes non-transcript model usage without inflating message counts", () => {
		const target = model();
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, target, 11, {
			output: 2,
			cacheRead: 3,
			totalTokens: 16,
			reasoningTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 6 },
		});
		session = createStatsSession(sessionManager, target);

		const stats = session.getSessionStats();

		expect(stats.tokens).toEqual({
			input: 11,
			output: 2,
			reasoning: 1,
			cacheRead: 3,
			cacheWrite: 0,
			total: 16,
		});
		expect(stats.cost).toBe(6);
		expect(stats.totalMessages).toBe(0);
		expect(stats.assistantMessages).toBe(0);
	});

	it("keeps mixed peak and off-peak charges in session and footer totals after resume", async () => {
		const target = modelRegistry.find("deepseek", "deepseek-v4-flash");
		if (!target) throw new Error("Expected bundled DeepSeek Flash");
		using tempDir = TempDir.createSync("@omp-session-mixed-cost-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		for (const [timestamp, inputCost, outputCost] of [
			[Date.parse("2026-09-10T03:59:59Z"), 0.3, 1.2],
			[Date.parse("2026-09-10T04:00:00Z"), 0.15, 0.6],
		]) {
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Recorded response" }],
				api: target.api,
				provider: target.provider,
				model: target.id,
				timestamp,
				stopReason: "stop",
				usage: {
					input: 1_000_000,
					output: 1_000_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2_000_000,
					cost: {
						input: inputCost,
						output: outputCost,
						cacheRead: 0,
						cacheWrite: 0,
						total: inputCost + outputCost,
					},
				},
			});
		}
		session = createStatsSession(manager, target);
		expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		// This is the production status line's cumulative usage aggregator.
		expect(manager.getUsageStatistics().cost).toBeCloseTo(2.25, 8);
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await session.dispose();
		session = undefined;
		await manager.close();

		const resumed = await SessionManager.open(file, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		session = createStatsSession(resumed, target);
		try {
			expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
			expect(resumed.getUsageStatistics()).toMatchObject({
				input: 2_000_000,
				output: 2_000_000,
				cost: 2.25,
			});
		} finally {
			await session.dispose();
			session = undefined;
			await resumed.close();
		}
	});

	it.each([
		["reset", (manager: SessionManager) => manager.appendResetBoundary()],
		[
			"compaction",
			(manager: SessionManager) => {
				manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
				manager.appendCompaction("summary", undefined, kept, 100);
			},
		],
	] as const)("excludes model usage outside the latest %s window", (_name, boundary) => {
		const target = model();
		const manager = SessionManager.inMemory();
		appendUsage(manager, target, 100);
		boundary(manager);
		appendUsage(manager, target, 7);
		session = createStatsSession(manager, target);

		expect(session.getSessionStats()).toMatchObject({ tokens: { total: 7 }, cost: 7 });
	});

	it("preserves authoritative provider occupancy above the local transcript estimate", () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model?.contextWindow) {
			throw new Error("Expected bundled model with a context window");
		}

		const userMessage: UserMessage = {
			role: "user",
			content: "Hello",
			timestamp: Date.now(),
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 120_000,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120_002,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
				},
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [userMessage, assistantMessage],
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const directUsage = session.getContextUsage();
		const stats = session.getSessionStats();

		expect(directUsage).toEqual({
			tokens: 120_000,
			contextWindow: model.contextWindow,
			percent: (120_000 / model.contextWindow) * 100,
		});
		expect(stats.contextUsage).toEqual(directUsage);
	});

	it("keeps a restored Neon usage anchor available for estimation but off the live footer", async () => {
		await initTheme();
		const target = getBundledModel("antigravity-cli", "gemini-4-neon");
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendMessage({
			role: "assistant",
			api: target.api,
			provider: target.provider,
			model: target.id,
			content: [{ type: "text", text: "hi" }],
			usage: {
				input: 70_000,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 70_050,
				contextTokens: 80_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		session = createStatsSession(manager, target);
		expect(session.getContextUsage()).toMatchObject({ tokens: 80_000 });
		expect(session.getContextUsage()).not.toHaveProperty("nativeContextTokens");

		const footer = new FooterComponent(session, { gitEnabled: () => false });
		try {
			const ansi = Bun.stripANSI(footer.render(120).join("\n"));
			expect(ansi).toContain("1M");
			expect(ansi).not.toMatch(/80K|%/);
			const native = JSON.stringify(footer.describe());
			expect(native).toContain('"t":"1M"');
			expect(native).not.toMatch(/80K|%/);
		} finally {
			footer.dispose();
		}
	});

	const assistantWith = (source: Model, contextTokens: number, content: AssistantMessage["content"]) => ({
		role: "assistant" as const,
		api: source.api,
		provider: source.provider,
		model: source.id,
		content,
		usage: {
			input: contextTokens,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: contextTokens + 50,
			contextTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	});
	const opus = getBundledModel("anthropic", "claude-opus-5-5");
	const neon: Model = { ...opus, provider: "antigravity-cli", api: "antigravity-acp", id: "gemini-4-neon" };
	const toolCard = (output: string) =>
		({
			type: "displayTool",
			id: "agy-read-1",
			name: "read",
			status: "completed",
			replay: { source: "Antigravity", arguments: { path: "notes.md" }, output },
		}) as const;

	it("after a switch, measures the target's next request instead of the source model's usage", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		// Neon reported 340k for its own native conversation; the transcript holds 20k characters of tool output.
		manager.appendMessage(assistantWith(neon, 340_000, [toolCard("x".repeat(20_000)), { type: "text", text: "hi" }]));
		session = createStatsSession(manager, opus);
		const usage = session.getContextUsage();
		// Opus is sent the transcript, tool card included: thousands of tokens, never Neon's 340k.
		expect(usage?.tokens).toBeGreaterThan(5_000);
		expect(usage?.tokens).toBeLessThan(40_000);
		expect(usage).not.toHaveProperty("transcriptTokens");
	});

	it("on a provider that keeps its own conversation, shows its occupancy and what a switch would send", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendMessage(assistantWith(neon, 80_000, [toolCard("x".repeat(200_000)), { type: "text", text: "hi" }]));
		session = createStatsSession(manager, neon);
		const usage = session.getContextUsage();
		expect(usage?.tokens).toBe(80_000);
		// The 200k-character tool card Neon read reaches another model in full.
		expect(usage?.transcriptTokens).toBeGreaterThan(40_000);
	});

	it("before the other model's first answer, and as agy's 'on switch', shows the provider's projection, not OMP's transcript", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		// OMP journaled 400k characters of tool output Neon read; Neon itself held 207k tokens.
		const answer = manager.appendMessage(
			assistantWith(neon, 207_275, [toolCard("x".repeat(400_000)), { type: "text", text: "hi" }]),
		);
		manager.appendMessage({ role: "user", content: "after the switch", timestamp: 3 });
		const native = {
			contextOwner: "native",
			invocation: "prepared",
			contextForOtherModels: () => ({ tokens: 183_261, throughEntryId: answer }),
		} as const;
		vi.spyOn(modelRegistry, "getSessionCapabilities").mockImplementation(model =>
			model?.provider === neon.provider ? native : { contextOwner: "host", invocation: "direct" },
		);
		session = createStatsSession(manager, opus);
		const onOpus = session.getContextUsage()!.tokens;
		// Neon's view plus Opus's own system prompt and the one message after Neon's answer.
		expect(onOpus).toBeGreaterThan(183_261);
		expect(onOpus).toBeLessThan(183_261 + 1_000);
		void session.dispose();
		session = createStatsSession(manager, neon);
		const onNeon = session.getContextUsage()!;
		// Neon's own occupancy (plus the message after it), and beside it what a switch would send.
		expect(onNeon.tokens).toBeGreaterThanOrEqual(207_275);
		expect(onNeon.transcriptTokens).toBeGreaterThan(183_261);
		expect(onNeon.transcriptTokens).toBeLessThan(183_261 + 1_000);
	});

	it("treats persisted assistant messages without usage as zero-cost history", async () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model) {
			throw new Error("Expected bundled model with a context window");
		}

		using tempDir = TempDir.createSync("@omp-session-stats-");
		const sessionFile = `${tempDir.path()}/repro.jsonl`;
		await Bun.write(
			sessionFile,
			[
				{
					type: "session",
					version: 3,
					id: "00000000-0000-4000-8000-000000000001",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: tempDir.path(),
				},
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: "Initial question", timestamp: 1 },
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Prior answer" }],
						timestamp: 2,
					},
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n"),
		);
		const sessionManager = await SessionManager.open(sessionFile, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const stats = session.getSessionStats();

		expect(stats.assistantMessages).toBe(1);
		expect(stats.tokens).toEqual({
			input: 0,
			output: 0,
			reasoning: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
		expect(stats.cost).toBe(0);

		const lifecycleEvents: string[] = [];
		const agentEnd = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "turn_start" || event.type === "agent_end") lifecycleEvents.push(event.type);
			if (event.type === "agent_end") agentEnd.resolve();
		});
		agent.emitExternalEvent({ type: "turn_start" });
		agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await agentEnd.promise;

		expect(lifecycleEvents).toEqual(["turn_start", "agent_end"]);
	});

	it("reconstructs persisted and active tool-loop context when provider prompt usage is unavailable", async () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model?.contextWindow) {
			throw new Error("Expected bundled model with a context window");
		}

		const outputOnlyUsage = {
			input: 0,
			output: 29,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 29,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
			},
		};
		const messages: Message[] = [
			{
				role: "user",
				content: "Map the repository architecture before making changes.",
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I will inspect the relevant files." },
					{
						type: "toolCall",
						id: "read-architecture",
						name: "read",
						arguments: { path: "docs/architecture.md" },
					},
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: outputOnlyUsage,
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "read-architecture",
				toolName: "read",
				content: [{ type: "text", text: "architecture findings\n".repeat(2_000) }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: outputOnlyUsage,
				contextSnapshot: { promptTokens: 29, nonMessageTokens: 0 },
				stopReason: "stop",
				timestamp: 4,
			},
		];
		for (const persistMessages of [true, false]) {
			const sessionManager = SessionManager.inMemory();
			if (persistMessages) {
				for (const message of messages) {
					sessionManager.appendMessage(message);
				}
			}
			const agent = new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages,
				},
			});
			const candidateSession = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
			});

			expect(candidateSession.getContextUsage()?.tokens).toBeGreaterThan(1_000);
			await candidateSession.dispose();
		}
	});

	it("aggregates provider credits and concrete routed models", () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model) throw new Error("Expected a bundled model");

		const usage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "first" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "claude-opus-4-6",
				usage: { ...usage, credits: { cost: 2.5, committedCost: 2, acuCost: 0.25 } },
				stopReason: "stop",
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "second" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "claude-opus-4-6",
				usage: { ...usage, credits: { cost: 1.5, committedCost: 1, acuCost: 0.75 } },
				stopReason: "stop",
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "third" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "swe-1-7-medium",
				usage,
				stopReason: "stop",
				timestamp: 3,
			},
		];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages },
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const stats = session.getSessionStats();
		expect(stats.credits).toEqual({ cost: 4, committedCost: 3, acuCost: 1 });
		expect(stats.routedModels).toEqual({
			"claude-opus-4-6": 2,
			"swe-1-7-medium": 1,
		});
	});

	it("counts failed edits by the kind the engine recorded", () => {
		const result = (toolName: string, isError: boolean, details?: object, timestamp = 1): Message => ({
			role: "toolResult",
			toolCallId: `call-${timestamp}`,
			toolName,
			content: [{ type: "text", text: "result" }],
			details,
			isError,
			timestamp,
		});
		const messages: Message[] = [
			result("edit", true, { diff: "", errorKind: "unseen_lines" }, 1),
			result("edit", true, { diff: "", errorKind: "stale_tag" }, 2),
			result("edit", true, { diff: "", errorKind: "unseen_lines" }, 3),
			// Written before edits recorded a kind.
			result("edit", true, undefined, 4),
			result("edit", false, { diff: "+1|x" }, 5),
			result("bash", true, { errorKind: "parse" }, 6),
		];
		session = new AgentSession({
			agent: new Agent({ initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		expect(session.getSessionStats().editRejections).toEqual({ unseen_lines: 2, stale_tag: 1 });
	});

	it("drops anchored tool schemas after switching to a model that defers them", () => {
		const inlineModel = { ...model(), toolSchemasInContext: true };
		const deferredModel: Model = { ...inlineModel, toolSchemasInContext: false };
		const tool: AgentTool = {
			name: "mcp__catalog__search",
			label: "Search",
			description: "Search account records with detailed filters. ".repeat(2_000),
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const agent = new Agent({ initialState: { model: inlineModel, systemPrompt: ["Test"], tools: [tool] } });
		const schemaTokens = estimateToolSchemaTokens(agent.state.tools, agent.tokenizer);
		const promptTokens = schemaTokens + 1_000;
		const messages: Message[] = [
			{ role: "user", content: "Look up the account.", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Found it." }],
				api: inlineModel.api,
				provider: inlineModel.provider,
				model: inlineModel.id,
				usage: {
					input: promptTokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: promptTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				contextSnapshot: { promptTokens, nonMessageTokens: schemaTokens, toolSchemaTokens: schemaTokens },
				stopReason: "stop",
				timestamp: 2,
			},
		];
		const sessionManager = SessionManager.inMemory();
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		const inlineTokens = session.getContextUsage()?.tokens ?? 0;

		agent.setModel(deferredModel);

		expect(inlineTokens).toBeGreaterThanOrEqual(promptTokens);
		expect(session.getContextUsage()?.tokens).toBe(inlineTokens - schemaTokens);
	});
});

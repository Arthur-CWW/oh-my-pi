/**
 * A provider that keeps its own conversation (Antigravity) compacts it natively. Recorded as a
 * compaction entry, its summary is what every other model reads in place of the history it covers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Type } from "@sinclair/typebox";

const opus = getBundledModel("anthropic", "claude-opus-5-5");
const neon: Model = { ...opus, provider: "antigravity-cli", api: "omp-agy-acp", id: "gemini-4-neon" };

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: neon.api,
		provider: neon.provider,
		model: neon.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("recordProviderCompaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});
	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});
	afterAll(() => authStorage.close());

	function seed(): { sessionManager: SessionManager; inputs: string[] } {
		const sessionManager = SessionManager.inMemory();
		const inputs: string[] = [];
		for (let i = 0; i < 4; i++) {
			inputs.push(sessionManager.appendMessage({ role: "user", content: `NEON-TURN-${i}`, timestamp: Date.now() }));
			sessionManager.appendMessage(reply(`answer ${i}`));
		}
		return { sessionManager, inputs };
	}

	function start(sessionManager: SessionManager) {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const agent = new Agent({
			initialState: {
				model: opus,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		return { session, mock };
	}

	it("sends another model the checkpoint summary and the turns from its first kept input on", async () => {
		const { sessionManager, inputs } = seed();
		const { session, mock } = start(sessionManager);
		await session.recordProviderCompaction({
			summary: "NATIVE-CHECKPOINT: turns 0 and 1 decided X.",
			firstKeptEntryId: inputs[2]!,
			details: { kind: "native-checkpoint", nativeId: "native-1", step: 28 },
			tokensBefore: 207_275,
		});
		const entry = sessionManager.getBranch().findLast(item => item.type === "compaction");
		// The "before" figure is what the provider held, not OMP's estimate of the stored branch.
		expect(entry).toMatchObject({
			fromExtension: true,
			tokensBefore: 207_275,
			details: { kind: "native-checkpoint", step: 28 },
		});

		await session.prompt("Continue.");
		const sent = JSON.stringify(mock.calls[0]?.context.messages);
		expect(sent).toContain("NATIVE-CHECKPOINT: turns 0 and 1 decided X.");
		expect(sent).not.toContain("NEON-TURN-0");
		expect(sent).not.toContain("NEON-TURN-1");
		expect(sent).toContain("NEON-TURN-2");
		expect(sent).toContain("NEON-TURN-3");
	});

	it("keeps the request prefix stable across the other model's turns, and the meter reads the compacted size", async () => {
		const { sessionManager } = seed();
		// Make the history the checkpoint covers dominate the transcript.
		for (let i = 0; i < 40; i++) sessionManager.appendMessage(reply(`NEON-BULK ${"ledger line ".repeat(200)}`));
		sessionManager.appendMessage({ role: "user", content: "NEON-TURN-LAST", timestamp: Date.now() });
		const { session, mock } = start(sessionManager);
		const before = session.getContextUsage()!.tokens!;
		await session.recordProviderCompaction({
			summary: "NATIVE-CHECKPOINT",
			firstKeptEntryId: sessionManager.getLeafId()!,
		});
		const after = session.getContextUsage()!.tokens!;
		expect(after).toBeLessThan(before / 10);

		await session.prompt("First Opus turn.");
		await session.prompt("Second Opus turn.");
		const first = mock.calls[0]!.context.messages;
		const second = mock.calls[1]!.context.messages;
		// The second request extends the first: the provider's prompt cache holds across turns.
		expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
		expect(JSON.stringify(first)).toContain("NATIVE-CHECKPOINT");
		expect(JSON.stringify(first)).not.toContain("NEON-BULK");
	});

	it("refuses an entry that is not on the current branch, and a rewind above it drops it", async () => {
		const { sessionManager, inputs } = seed();
		const { session } = start(sessionManager);
		await expect(
			session.recordProviderCompaction({ summary: "x", firstKeptEntryId: "not-on-branch" }),
		).rejects.toThrow("is not on the current branch");

		const leafBefore = sessionManager.getLeafId()!;
		await session.recordProviderCompaction({ summary: "NATIVE-CHECKPOINT", firstKeptEntryId: inputs[1]! });
		sessionManager.branch(leafBefore);
		const context = sessionManager.buildSessionContext({ model: opus });
		expect(JSON.stringify(context.messages)).not.toContain("NATIVE-CHECKPOINT");
		expect(JSON.stringify(context.messages)).toContain("NEON-TURN-0");
	});

	async function startWithExtension(
		sessionManager: SessionManager,
		factory: ExtensionFactory,
		options?: {
			model?: Model;
			tools?: AgentTool<any>[];
			responses?: MockModelOptions["responses"];
			settings?: Record<string, unknown>;
		},
	) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(factory, process.cwd(), new EventBus(), runtime, "test-ext");
		const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
		const mock = createMockModel(
			options?.responses ? { responses: options.responses } : { handler: { content: ["ok"] } },
		);
		const targetModel = options?.model ?? opus;
		const agent = new Agent({
			initialState: {
				model: targetModel,
				systemPrompt: ["Test"],
				tools: options?.tools ?? [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, ...options?.settings }),
			modelRegistry,
			extensionRunner,
		});
		sessions.push(session);
		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(`Extension runtime error (${error.event}): ${error.error}`);
			},
		});
		return { session, mock, extensionRunner };
	}

	it("fires before_model_call before an async-result or custom_message turn after leaving a native provider without mutating on model_change", async () => {
		const { sessionManager, inputs } = seed();
		const nativeOutcomeId = sessionManager.appendCustomEntry("omp-agy-lineage-outcome", { step: 22 });
		const seenEvents: string[] = [];
		let entriesAtModelChange = 0;
		let mutatingBeforeFirstSend: string[] = [];
		let recordedCompaction = false;

		const { session, mock } = await startWithExtension(
			sessionManager,
			pi => {
				expect(pi.supportsBeforeModelCall).toBe(true);
				pi.on("model_change", (_event, ctx) => {
					seenEvents.push("model_change");
					entriesAtModelChange = ctx.sessionManager.getEntries().length;
				});
				pi.on("before_model_call", async (_event, ctx) => {
					seenEvents.push("before_model_call");
					if (recordedCompaction) return;
					const sinceSwitch = ctx.sessionManager.getEntries().slice(entriesAtModelChange);
					mutatingBeforeFirstSend = sinceSwitch
						.filter(entry =>
							["compaction", "branch_summary", "message", "custom_message", "reset_boundary"].includes(
								entry.type,
							),
						)
						.map(entry => entry.id);
					recordedCompaction = true;
					await ctx.recordProviderCompaction?.({
						summary: "NATIVE-VIEW-STEP-22",
						firstKeptEntryId: nativeOutcomeId,
						details: { kind: "native-context", step: 22 },
						tokensBefore: 29_712,
					});
				});
			},
			{ model: neon },
		);

		// Model selection itself must remain completely mutation-free.
		await session.setModel(opus);
		expect(seenEvents).toEqual(["model_change"]);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);

		// Immediately trigger an agent-attributed async-result turn (bypasses before_agent_start).
		const started = await session.sendCustomMessage(
			{
				customType: "async-result",
				content: "<system-notice>Background job completed.</system-notice>",
				display: true,
				attribution: "agent",
			},
			{ triggerTurn: true },
		);
		expect(started).toBe(true);
		expect(mutatingBeforeFirstSend).toEqual([]);
		expect(mock.calls).toHaveLength(1);

		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("NATIVE-VIEW-STEP-22");
		expect(sent).toContain("Background job completed.");
		expect(sent).not.toContain("NEON-TURN-0");
		expect(sent).not.toContain(`NEON-TURN-3`);

		// Journal order: model_change -> compaction -> async-result custom_message -> assistant.
		const branch = sessionManager.getBranch();
		const compactionIdx = branch.findIndex(entry => entry.type === "compaction");
		const asyncIdx = branch.findIndex(
			entry => entry.type === "custom_message" && entry.customType === "async-result",
		);
		expect(compactionIdx).toBeGreaterThan(-1);
		expect(asyncIdx).toBeGreaterThan(compactionIdx);
		// Ensure unused variable is referenced
		expect(inputs.length).toBe(4);
	});

	it("applies mid-run recordProviderCompaction from a queued steer to the very next request in the same agent loop", async () => {
		const { sessionManager } = seed();
		const nativeOutcomeId = sessionManager.appendCustomEntry("omp-agy-lineage-outcome", { step: 22 });
		const sessionRef: { current?: AgentSession } = {};
		let compactedDuringSteer = false;

		const tool: AgentTool<any> = {
			name: "ping",
			label: "Ping",
			description: "Ping tool",
			parameters: Type.Object({}),
			execute: async () => {
				// Queue a user steer while the first turn's tool call is running.
				await sessionRef.current!.steer("USER-STEER-MID-LOOP");
				return { content: [{ type: "text", text: "PONG-RESULT" }], details: {} };
			},
		};

		const { session, mock } = await startWithExtension(
			sessionManager,
			pi => {
				pi.on("before_agent_start", async (_event, ctx) => {
					if (compactedDuringSteer) return;
					compactedDuringSteer = true;
					await ctx.recordProviderCompaction?.({
						summary: "MID-LOOP-NATIVE-VIEW-STEP-22",
						firstKeptEntryId: nativeOutcomeId,
						details: { kind: "native-context", step: 22 },
						tokensBefore: 29_712,
					});
				});
			},
			{
				tools: [tool],
				responses: [
					{ content: [{ type: "toolCall", id: "call_ping", name: "ping", arguments: {} }] },
					{ content: ["steered-answer"] },
				],
			},
		);
		sessionRef.current = session;

		// Agent-attributed turn starts without firing before_agent_start; the tool queues a user steer,
		// which fires before_agent_start mid-loop and calls recordProviderCompaction.
		await session.sendCustomMessage(
			{
				customType: "async-result",
				content: "ASYNC-JOB-DONE",
				display: true,
				attribution: "agent",
			},
			{ triggerTurn: true },
		);

		expect(compactedDuringSteer).toBe(true);
		expect(mock.calls).toHaveLength(2);
		const secondCall = JSON.stringify(mock.calls[1]!.context.messages);
		expect(secondCall).toContain("MID-LOOP-NATIVE-VIEW-STEP-22");
		expect(secondCall).toContain("PONG-RESULT");
		expect(secondCall).toContain("USER-STEER-MID-LOOP");
		expect(secondCall).not.toContain("NEON-TURN-0");
	});

	it("fires before_model_call before yieldQueue idle async-result delivery", async () => {
		const { sessionManager } = seed();
		const nativeOutcomeId = sessionManager.appendCustomEntry("omp-agy-lineage-outcome", { step: 22 });
		let entriesAtModelChange = 0;
		let mutatingBeforeFirstSend: string[] = [];
		let projected = false;

		const { session, mock } = await startWithExtension(
			sessionManager,
			pi => {
				pi.on("model_change", (_event, ctx) => {
					entriesAtModelChange = ctx.sessionManager.getEntries().length;
				});
				pi.on("before_model_call", async (_event, ctx) => {
					if (projected) return;
					mutatingBeforeFirstSend = ctx.sessionManager
						.getEntries()
						.slice(entriesAtModelChange)
						.filter(entry =>
							["compaction", "branch_summary", "message", "custom_message", "reset_boundary"].includes(
								entry.type,
							),
						)
						.map(entry => entry.id);
					projected = true;
					await ctx.recordProviderCompaction?.({
						summary: "YIELD-QUEUE-NATIVE-VIEW-STEP-22",
						firstKeptEntryId: nativeOutcomeId,
						details: { kind: "native-context", step: 22 },
						tokensBefore: 29_712,
					});
				});
			},
			{ model: neon },
		);

		await session.setModel(opus);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);

		// Register and enqueue an async-result on the session's yieldQueue, matching AsyncJobManager delivery.
		session.yieldQueue.register<{ text: string }>("async-result", {
			isStale: () => false,
			build: entries => ({
				role: "custom",
				customType: "async-result",
				content: entries.map(entry => entry.text).join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		await session.yieldQueue.enqueueWithReceipt("async-result", { text: "YIELD-QUEUE-JOB-DONE" });
		await session.agent.waitForIdle();

		expect(projected).toBe(true);
		expect(mutatingBeforeFirstSend).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("YIELD-QUEUE-NATIVE-VIEW-STEP-22");
		expect(sent).toContain("YIELD-QUEUE-JOB-DONE");
		expect(sent).not.toContain("NEON-TURN-0");
	});

	it("fires before_model_call before the pre-turn window guard measures an oversized raw branch", async () => {
		const { sessionManager } = seed();
		for (let i = 0; i < 40; i++) sessionManager.appendMessage(reply(`RAW-NEON-BULK ${"ledger line ".repeat(200)}`));
		const nativeOutcomeId = sessionManager.appendCustomEntry("omp-agy-lineage-outcome", { step: 22 });
		const smallTarget: Model = { ...opus, contextWindow: 8_000, maxTokens: 1_000 };
		let projected = false;

		const { session, mock } = await startWithExtension(
			sessionManager,
			pi => {
				pi.on("before_model_call", async (_event, ctx) => {
					if (projected) return;
					projected = true;
					await ctx.recordProviderCompaction?.({
						summary: "COMPACT-NATIVE-VIEW",
						firstKeptEntryId: nativeOutcomeId,
						details: { kind: "native-context", step: 22 },
						tokensBefore: 1_200,
					});
				});
			},
			{ model: smallTarget },
		);

		// Raw branch is >> 8_000 tokens; if the window guard ran before before_model_call,
		// it would attempt a blocking auto-compaction (which fails without a live summarizer)
		// instead of letting the small native projection satisfy the window.
		await session.prompt("hello");
		expect(projected).toBe(true);
		expect(mock.calls).toHaveLength(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("COMPACT-NATIVE-VIEW");
		expect(sent).not.toContain("RAW-NEON-BULK");
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { activateTodoTool, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Contract: a turn that an idle `sendCustomMessage(..., { triggerTurn: true })` starts is prepared
// like a prompt, so the system prompt `before_agent_start` returns reaches the provider for that turn.

const OVERRIDE = "OVERRIDE-FROM-BEFORE-AGENT-START";

function createModel(provider: string): Model<"openai-responses"> {
	return buildModel({
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

describe("AgentSession turn started by a triggered custom message", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			authStorage?.close();
			authStorage = undefined;
		}
	});

	function createSession(
		beforeAgentStart: () => Promise<{ systemPrompt: string[]; requestTokens?: readonly string[] }>,
		prepared = false,
		todo = false,
	) {
		const model = createModel(prepared ? "arbitrary-agent" : "openai");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		if (prepared) {
			modelRegistry.registerProvider(model.provider, {
				api: model.api,
				sessionCapabilities: { contextOwner: "native", invocation: "prepared" },
			});
		}
		const mock = createMockModel({ responses: [{ content: ["Done"] }] });
		const systemPrompts: string[][] = [];
		const requestTokens: (readonly string[] | undefined)[] = [];
		const calls: { prompt: string; reason: string }[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["base"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				systemPrompts.push([...(context.systemPrompt ?? [])]);
				requestTokens.push(session?.takeRequestTurnTokens());
				return mock.stream(model, context, streamOptions);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": todo, "todo.reminders": todo }),
			modelRegistry,
			extensionRunner: {
				hasHandlers: (type: string) => type === "before_agent_start",
				getNativeTool: () => undefined,
				emitBeforeAgentStart: async (
					prompt: string,
					_images: unknown,
					_systemPrompt: unknown,
					reason = "prompt",
				) => {
					calls.push({ prompt, reason });
					return beforeAgentStart();
				},
				emit: async () => undefined,
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
		});
		return { session, systemPrompts, requestTokens, hookCalls: () => calls.length, calls };
	}

	it("applies the before_agent_start system prompt to a user-attributed message, then drops it", async () => {
		const { session, systemPrompts } = createSession(async () => ({ systemPrompt: [OVERRIDE] }));

		await session.sendCustomMessage(
			{ customType: "relayed-user", content: "hello", display: true, attribution: "user" },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(systemPrompts).toEqual([[OVERRIDE]]);
		await session.refreshBaseSystemPrompt();
		expect(session.systemPrompt).toEqual(["base"]);
	});

	it("leaves an agent-attributed wake unprepared", async () => {
		const { session, systemPrompts, hookCalls } = createSession(async () => ({ systemPrompt: [OVERRIDE] }));

		await session.sendCustomMessage(
			{ customType: "wake", content: "job done", display: true },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(hookCalls()).toBe(0);
		expect(systemPrompts).toEqual([["base"]]);
	});

	it.each([
		["an advisor note", "advisor"],
		["a background result", "async-result"],
	])("wakes an arbitrary-named prepared adapter for %s with reason wake", async (_label, customType) => {
		const { session, systemPrompts, calls } = createSession(async () => ({ systemPrompt: [OVERRIDE] }), true);
		const content = "Background Task finished";
		await session.sendCustomMessage({ customType, content, display: true }, { triggerTurn: true });
		await session.waitForIdle();

		expect(calls).toEqual([{ prompt: content, reason: "wake" }]);
		expect(systemPrompts).toEqual([[OVERRIDE]]);
		expect(
			session.sessionManager
				.getBranch()
				.some(entry => entry.type === "custom" && entry.customType === "agent-trigger:queued"),
		).toBe(false);
	});

	it("carries different local tokens for the direct turn and a later autonomous wake", async () => {
		let prepared = 0;
		const { session, requestTokens, systemPrompts, calls } = createSession(
			async () => ({
				systemPrompt: [OVERRIDE],
				requestTokens: [`opaque-${++prepared}`],
			}),
			true,
		);
		// A legitimate later prompt rewrite must not remove the request's admission.
		session.agent.addBeforeModelCallHook(() => session.agent.setSystemPrompt(["rewritten policy"]));
		await session.prompt("original request");
		await session.waitForIdle();
		await session.sendCustomMessage(
			{ customType: "advisor", content: "autonomous input", display: true },
			{ triggerTurn: true },
		);
		await session.waitForIdle();
		expect(calls).toEqual([
			{ prompt: "original request", reason: "prompt" },
			{ prompt: "autonomous input", reason: "wake" },
		]);
		expect(requestTokens).toEqual([["opaque-1"], ["opaque-2"]]);
		expect(systemPrompts).toEqual([["rewritten policy"], ["rewritten policy"]]);
		expect(session.takeRequestTurnTokens()).toBeUndefined();
	});

	it("prepares the actual stop-time todo reminder as an autonomous request", async () => {
		let preparation = 0;
		const { session, calls, requestTokens } = createSession(
			async () => ({
				systemPrompt: [OVERRIDE],
				requestTokens: [`todo-${++preparation}`],
			}),
			true,
			true,
		);
		activateTodoTool(session, session.sessionManager.getCwd());
		session.setTodoPhases([{ name: "Finish", tasks: [{ content: "remaining work", status: "in_progress" }] }]);
		await session.prompt("Complete the current goal");
		await session.waitForIdle();
		expect(calls).toEqual([
			{ prompt: "Complete the current goal", reason: "prompt" },
			{ prompt: expect.stringContaining("You stopped with 1 incomplete todo item(s)"), reason: "wake" },
		]);
		expect(requestTokens).toEqual([["todo-1"], ["todo-2"]]);
	});

	it("keeps the message without a turn when abort cancels its preparation", async () => {
		let entered!: () => void;
		const hookEntered = new Promise<void>(resolve => {
			entered = resolve;
		});
		const { session, systemPrompts } = createSession(async () => {
			entered();
			await Bun.sleep(50);
			return { systemPrompt: [OVERRIDE] };
		});

		const sent = session.sendCustomMessage(
			{ customType: "relayed-user", content: "kept", display: true, attribution: "user" },
			{ triggerTurn: true },
		);
		await hookEntered;
		await session.abort();
		await sent;
		await session.waitForIdle();

		expect(systemPrompts).toEqual([]);
		const kept = session.messages.filter(m => m.role === "custom" && m.customType === "relayed-user");
		expect(kept.map(m => (m as { content: unknown }).content)).toEqual(["kept"]);
	});
});

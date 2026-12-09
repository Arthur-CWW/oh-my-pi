import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/** Provider-independent regression for moving a long stored branch onto a smaller window. */
describe("window guard", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let claude: Model;
	let codex: Model;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-window-guard-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai-codex", "codex-test-key");
		const config = path.join(tempDir.path(), "models.json");
		await Bun.write(
			config,
			JSON.stringify({
				providers: {
					anthropic: { modelOverrides: { "claude-opus-5-5": { contextWindow: 100_000 } } },
					"openai-codex": { modelOverrides: { "gpt-6.1-sol": { contextWindow: 100_000 } } },
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, config);
		const foundClaude = modelRegistry.find("anthropic", "claude-opus-5-5");
		const foundCodex = modelRegistry.find("openai-codex", "gpt-6.1-sol");
		if (!foundClaude || !foundCodex) throw new Error("Expected override models to resolve");
		claude = foundClaude;
		codex = foundCodex;
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function start(
		model: Model,
		settings: Record<string, unknown>,
		respond: (model: Model, context: Context) => MockResponse = () => ({ content: ["ok"] }),
	) {
		const requests: { model: Model; context: Context }[] = [];
		// Overflow recovery checks that the response carries the live model's identity.
		const mock = createMockModel({ provider: model.provider, id: model.id });
		Object.defineProperty(mock, "api", { value: model.api });
		const agent = new Agent({
			getApiKey: candidate => `${candidate.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestModel, context, options) => {
				requests.push({ model: requestModel, context });
				mock.push(respond(requestModel, context));
				return mock.stream(requestModel, context, options);
			},
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.keepRecentTokens": 1, ...settings }),
			modelRegistry,
		});
		session = created;
		return { session: created, requests };
	}

	/** Twelve ~9k-token turns exceed the prompt budget of a 100k window. */
	function appendTranscript(target: AgentSession, turns = 12): void {
		const model = target.model!;
		for (let turn = 0; turn < turns; turn++) {
			const messages: Message[] = [
				{ role: "user", content: `step ${turn}`, timestamp: Date.now() },
				{
					...createAssistantMessage(`result ${turn}: ${"lorem ipsum ".repeat(3_000)}`),
					api: model.api,
					provider: model.provider,
					model: model.id,
				},
			];
			for (const message of messages) {
				target.agent.appendMessage(message);
				target.sessionManager.appendMessage(message);
			}
		}
	}

	function spyCompact(fail?: (remote: boolean) => Error | undefined) {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			const error = fail?.(preparation.settings.remoteEnabled === true);
			if (error) throw error;
			return {
				summary: `folded summary by ${model.provider}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
	}

	it("compacts an over-window branch before the first prompt on a smaller model, even with Auto-Compact off", async () => {
		const { session, requests } = start(
			{ ...codex, contextWindow: 250_000 },
			{
				"compaction.enabled": false,
				"compaction.methodOrder": ["remote"],
			},
		);
		appendTranscript(session);
		const compact = spyCompact();

		await session.setModel(claude);
		expect(session.messages.some(message => message.role === "compactionSummary")).toBe(false);
		await session.prompt("continue on Claude");
		await session.waitForIdle();

		expect(compact).toHaveBeenCalledTimes(1);
		const [preparation, summarizer] = compact.mock.calls[0]!;
		// Server compaction would resend the whole branch: only the folded summary runs.
		expect(preparation.settings.remoteEnabled).toBe(false);
		expect(summarizer.provider).toBe("anthropic");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.model.id).toBe(claude.id);
		// ~4 bytes per token: the request the provider receives fits the window it was refused at.
		expect(JSON.stringify(requests[0]!.context.messages).length / 4).toBeLessThan(claude.contextWindow!);
		expect(session.messages.some(message => message.role === "compactionSummary")).toBe(true);
	});

	it("refuses instead of sending a doomed request when the branch cannot be compacted", async () => {
		const { session, requests } = start(claude, {
			"compaction.enabled": false,
			"compaction.methodOrder": ["remote"],
		});
		appendTranscript(session);
		spyCompact(() => new Error("summarizer unavailable"));

		await expect(session.prompt("continue on Claude")).rejects.toThrow(/does not fit anthropic\/claude-opus-5-5/);
		await session.waitForIdle();
		expect(requests).toHaveLength(0);
	});

	it("recovers a provider-proven overflow with Auto-Compact off by falling back from failed server compaction to the folded summary", async () => {
		let calls = 0;
		const { session, requests } = start(
			claude,
			{ "compaction.enabled": false, "compaction.methodOrder": ["remote"] },
			() =>
				calls++ === 0
					? { throw: "400 invalid_request_error: prompt is too long: 3205170 tokens > 1000000 maximum" }
					: { content: ["recovered"] },
		);
		// Locally under the window: only the provider knows this request overflows.
		appendTranscript(session, 3);
		const compact = spyCompact(remote =>
			remote
				? new Error("400 invalid_request_error: prompt is too long: 3205170 tokens > 1000000 maximum")
				: undefined,
		);

		await session.prompt("continue on Claude");
		await session.waitForIdle();

		const methods = compact.mock.calls.map(([preparation]) =>
			preparation.settings.remoteEnabled ? "remote" : "soft",
		);
		// The configured server compaction is still tried first; its overflow falls through to the fold.
		expect(methods).toEqual(["remote", "soft"]);
		expect(requests.length).toBeGreaterThanOrEqual(2);
		const last = session.messages.findLast(message => message.role === "assistant") as AssistantMessage;
		expect(last.content).toEqual([{ type: "text", text: "recovered" }]);
	});

	it.each([
		["anthropic", () => claude],
		["openai-codex", () => codex],
	] as const)("with Auto-Compact on, a %s turn over the threshold but under the window compacts", async (_, model) => {
		const { session, requests } = start(model(), {
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.thresholdTokens": 30_000,
			"compaction.asyncEnabled": false,
		});
		// ~54k tokens: past the 30k threshold, under the 100k window's ~84k prompt budget.
		appendTranscript(session, 6);
		const compact = spyCompact();

		await session.prompt("continue");
		await session.waitForIdle();

		expect(requests.length).toBeGreaterThanOrEqual(1);
		expect(requests[0]!.model.id).toBe(model().id);
		expect(compact).toHaveBeenCalled();
		expect(session.messages.some(message => message.role === "compactionSummary")).toBe(true);
	});

	it("prefers finite positive usage.contextTokens over summed multi-step usage in the pre-turn window guard and does not refuse or compact", async () => {
		// Regression for session 01a238cd entry 170b742b: a multi-step turn sums cacheRead across
		// internal tool steps (totalTokens: 937,498 > 1,048,576 * 0.85 prompt budget) while actual
		// context occupancy is contextTokens: 236,380 (~22.5% of the 1,048,576 window).
		const millionWindowModel: Model = { ...codex, contextWindow: 1_048_576 };
		const { session, requests } = start(millionWindowModel, {
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.asyncEnabled": false,
		});
		const multiStepUsage = {
			input: 13_712,
			output: 2_390,
			cacheRead: 921_396,
			cacheWrite: 0,
			totalTokens: 937_498,
			contextTokens: 236_380,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const messages: Message[] = [
			{ role: "user", content: "investigate multi-step tool run", timestamp: Date.now() - 2_000 },
			{
				...createAssistantMessage("completed multi-step investigation"),
				api: millionWindowModel.api,
				provider: millionWindowModel.provider,
				model: millionWindowModel.id,
				usage: multiStepUsage,
				timestamp: Date.now() - 1_000,
			},
			// Trailing user text (~24k chars ≈ ~6k tokens) plus pending prompt: total ~242k,
			// well under the 1,048,576 window (891,290 prompt budget), whereas summing totalTokens
			// (937,498 + trailing) would falsely exceed the budget and trigger compaction/refusal.
			{ role: "user", content: "follow-up context ".repeat(1_200), timestamp: Date.now() - 500 },
		];
		for (const message of messages) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		const compact = spyCompact(() => new Error("compaction must not run"));

		expect(session.lastPromptTokens()).toBe(236_380);
		const usageBefore = session.getContextUsage();
		expect(usageBefore?.tokens).toBeGreaterThanOrEqual(236_380);
		expect(usageBefore?.tokens).toBeLessThan(300_000);

		await session.prompt("next prompt after multi-step turn");
		await session.waitForIdle();

		expect(compact).not.toHaveBeenCalled();
		expect(requests).toHaveLength(1);
		expect(session.messages.some(message => message.role === "compactionSummary")).toBe(false);
	});

	it("ignores a stale summed contextSnapshot.promptTokens when usage.contextTokens is finite and positive", async () => {
		const millionWindowModel: Model = { ...codex, contextWindow: 1_048_576 };
		const { session, requests } = start(millionWindowModel, {
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.asyncEnabled": false,
		});
		const messages: Message[] = [
			{ role: "user", content: "earlier turn", timestamp: Date.now() - 2_000 },
			{
				...createAssistantMessage("multi-step reply"),
				api: millionWindowModel.api,
				provider: millionWindowModel.provider,
				model: millionWindowModel.id,
				usage: {
					input: 13_712,
					output: 2_390,
					cacheRead: 921_396,
					cacheWrite: 0,
					totalTokens: 937_498,
					contextTokens: 236_380,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				contextSnapshot: {
					promptTokens: 935_108,
					nonMessageTokens: 1_000,
					compactionEpoch: 0,
				},
				timestamp: Date.now() - 1_000,
			},
		];
		for (const message of messages) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		const compact = spyCompact(() => new Error("compaction must not run"));

		expect(session.getContextUsage()?.tokens).toBeLessThan(300_000);
		await session.prompt("continue without false compaction");
		await session.waitForIdle();

		expect(compact).not.toHaveBeenCalled();
		expect(requests).toHaveLength(1);
	});
});

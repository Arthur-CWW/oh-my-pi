import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * KERNEL (01a1f658) regression: a long Antigravity stretch grew the omp branch
 * to ~3.2M tokens while agy compacted natively, then switching to a 1M Claude
 * window fired `prompt is too long: 3205170 tokens > 1000000` on every prompt,
 * continue and rewind, with `compaction.enabled: false` and `methodOrder:
 * [remote]`. Windows are scaled down here (100k) with the same ratios.
 */
describe("window guard", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let claude: Model;
	let neon: Model;
	let codex: Model;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-window-guard-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("antigravity-cli", "agy-test-key");
		authStorage.keys.setRuntime("openai-codex", "codex-test-key");
		const config = path.join(tempDir.path(), "models.json");
		await Bun.write(
			config,
			JSON.stringify({
				providers: {
					anthropic: { modelOverrides: { "claude-opus-5-5": { contextWindow: 100_000 } } },
					"antigravity-cli": { modelOverrides: { "gemini-4-neon": { contextWindow: 100_000 } } },
					"openai-codex": { modelOverrides: { "gpt-6.1-sol": { contextWindow: 100_000 } } },
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, config);
		const foundClaude = modelRegistry.find("anthropic", "claude-opus-5-5");
		const foundNeon = modelRegistry.find("antigravity-cli", "gemini-4-neon");
		const foundCodex = modelRegistry.find("openai-codex", "gpt-6.1-sol");
		if (!foundClaude || !foundNeon || !foundCodex) throw new Error("Expected override models to resolve");
		claude = foundClaude;
		neon = foundNeon;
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

	/** A finished agy step as the provider records it, receipt included. */
	function agyStep(text: string, usageInput = 1): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "antigravity-acp",
			provider: "antigravity-cli",
			model: "gemini-4-neon",
			usage: {
				input: usageInput,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: usageInput + 1,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			providerPayload: { type: "antigravityCli", conversationId: crypto.randomUUID(), digest: "0".repeat(64) },
		};
	}

	function start(
		model: Model,
		settings: Record<string, unknown>,
		respond: (model: Model, context: Context) => MockResponse = () => ({ content: ["ok"] }),
	) {
		const requests: { model: Model; context: Context }[] = [];
		// Responses carry the live model's identity, as the real provider stamps them:
		// overflow recovery and the agy usage rule both key on it.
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
		const notices: Extract<AgentSessionEvent, { type: "notice" }>[] = [];
		created.subscribe(event => {
			if (event.type === "notice") notices.push(event);
		});
		session = created;
		return { session: created, requests, notices };
	}

	/** Twelve ~9k-token agy turns: past a 100k window's ~84k prompt budget, as the KERNEL branch was past 1M. */
	function appendAgyStretch(target: AgentSession, turns = 12, usageInput = 1): void {
		for (let turn = 0; turn < turns; turn++) {
			const messages: Message[] = [
				{ role: "user", content: `step ${turn}`, timestamp: Date.now() },
				agyStep(`result ${turn}: ${"lorem ipsum ".repeat(3_000)}`, usageInput),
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

	it("compacts an over-window agy branch before the first request to a smaller-window model, even with Auto-Compact off and remote-only methods", async () => {
		const { session, requests } = start(claude, {
			"compaction.enabled": false,
			"compaction.methodOrder": ["remote"],
		});
		appendAgyStretch(session);
		const compact = spyCompact();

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
		appendAgyStretch(session);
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
		appendAgyStretch(session, 3);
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

	it("never compacts or hides turns from agy's native usage scalar", async () => {
		let turn = 0;
		const settings = {
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.thresholdTokens": 60_000,
			"compaction.asyncEnabled": false,
		};
		const { session, requests } = start(neon, settings, () => ({
			content: ["ok"],
			// agy reports its native context: near its window, then far lower after its own checkpoint.
			usage: { input: turn++ === 0 ? 95_000 : 5_000, output: 1 },
		}));
		appendAgyStretch(session, 2);
		const compact = spyCompact();
		const before = session.messages.length;

		await session.prompt("first");
		await session.waitForIdle();
		await session.prompt("second");
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		// The 95k report is agy's native size against a 100k window and a 60k
		// threshold; the omp branch is ~18k, so omp has nothing to compact.
		expect(compact).not.toHaveBeenCalled();
		expect(session.messages.length).toBe(before + 4);
		expect(session.messages.some(message => message.role === "compactionSummary")).toBe(false);
	});

	it.each([
		["antigravity-cli", false, () => neon],
		["anthropic", true, () => claude],
		["openai-codex", true, () => codex],
	] as const)(
		"with Auto-Compact on, a %s turn over the threshold but under the window compacts: %p",
		async (_, compacts, model) => {
			const { session, requests } = start(model(), {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 30_000,
				"compaction.asyncEnabled": false,
			});
			// ~54k tokens: past the 30k threshold, under the 100k window's ~84k prompt budget.
			appendAgyStretch(session, 6);
			const compact = spyCompact();

			await session.prompt("continue");
			await session.waitForIdle();

			expect(requests.length).toBeGreaterThanOrEqual(1);
			expect(requests[0]!.model.id).toBe(model().id);
			if (compacts) expect(compact).toHaveBeenCalled();
			// agy holds its conversation natively: only the over-window guard bounds the omp branch.
			else expect(compact).not.toHaveBeenCalled();
			expect(session.messages.some(message => message.role === "compactionSummary")).toBe(compacts);
		},
	);

	it("bounds an over-window agy branch with a non-agy summarizer and never blocks the agy request", async () => {
		const { session, requests } = start(neon, { "compaction.enabled": false, "compaction.methodOrder": ["remote"] });
		appendAgyStretch(session);
		const compact = spyCompact();

		await session.prompt("keep going on neon");
		await session.waitForIdle();

		expect(compact).toHaveBeenCalled();
		for (const [, summarizer] of compact.mock.calls) expect(summarizer.provider).not.toBe("antigravity-cli");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.model.id).toBe(neon.id);
	});

	it("keeps agy working when the branch cannot be compacted, with a visible warning", async () => {
		const { session, requests, notices } = start(neon, {
			"compaction.enabled": false,
			"compaction.methodOrder": ["remote"],
		});
		appendAgyStretch(session);
		spyCompact(() => new Error("summarizer unavailable"));

		await session.prompt("keep going on neon");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0]!.model.id).toBe(neon.id);
		expect(notices.some(notice => /exceeds antigravity-cli\/gemini-4-neon/.test(notice.message))).toBe(true);
	});
});

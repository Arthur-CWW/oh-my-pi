/**
 * A provider that keeps its own conversation (Antigravity) compacts it natively. Recorded as a
 * compaction entry, its summary is what every other model reads in place of the history it covers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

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
});

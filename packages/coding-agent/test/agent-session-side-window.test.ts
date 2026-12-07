import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Ten exchanges of ~10K tokens each: about 100K tokens on a 60K-token model. */
function conversation(): AgentMessage[] {
	return Array.from({ length: 10 }, (_, i): AgentMessage[] => [
		{ role: "user", content: `question ${i} ${"q".repeat(20_000)}`, timestamp: i * 2 },
		{
			role: "assistant",
			content: [{ type: "text", text: `answer ${i} ${"a".repeat(20_000)}` }],
			api: "mock",
			provider: "mock",
			model: "mock-model",
			stopReason: "stop",
			timestamp: i * 2 + 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	]).flat();
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => ("text" in block ? block.text : "")).join("");
}

describe("side requests on a branch larger than the model's window", () => {
	const sessions: AgentSession[] = [];
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	function setup() {
		const side = createMockModel({ contextWindow: 60_000, handler: () => ({ content: ["Noted"] }) });
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: side.model, systemPrompt: ["system"], messages: conversation(), tools: [] },
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				resolver: () => async () => "test-key",
				authStorage: { usage: { ingestHeaders() {} }, oauth: { identity() {} } },
				hasLazyRuntimeMetadata: () => false,
			} as never,
			sideStreamFn: side.stream,
		});
		sessions.push(session);
		return { session, side };
	}

	it("sends the newest whole exchanges that fit the window, then the side prompt (notes capture)", async () => {
		const { session, side } = setup();
		const result = await session.runEphemeralTurn({ promptText: "Write down what a future session should know." });
		expect(result.replyText).toBe("Noted");
		const sent = side.calls[0]!.context.messages;
		const texts = sent.map(messageText);
		// The oldest exchanges are left out; the newest stays whole and the prompt comes last.
		expect(texts.some(text => text.startsWith("question 0 "))).toBe(false);
		expect(texts.some(text => text.startsWith("question 9 "))).toBe(true);
		expect(texts.some(text => text.startsWith("answer 9 "))).toBe(true);
		expect(texts.at(-1)).toBe("Write down what a future session should know.");
		// Cut at an exchange boundary: what remains starts with a question, never an orphaned answer.
		expect(sent[0]!.role).toBe("user");
		expect(texts[0]).toMatch(/^question \d /);
		// What fits is at most the model's window (~4 characters per token in tests).
		expect(JSON.stringify(sent).length / 4).toBeLessThan(60_000);
		// The session's own conversation is untouched.
		expect(session.messages).toHaveLength(20);
	});

	it("refuses, without sending, a side request whose own prompt is larger than the window", async () => {
		const { session, side } = setup();
		await expect(session.runEphemeralTurn({ promptText: "x".repeat(400_000) })).rejects.toThrow(
			"does not fit mock/mock-model's 60,000-token window even without earlier conversation",
		);
		expect(side.calls).toHaveLength(0);
	});
});

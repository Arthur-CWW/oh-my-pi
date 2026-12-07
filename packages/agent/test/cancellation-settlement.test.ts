import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type DisplayToolContent,
	registerCustomApi,
	type TextContent,
	type ToolCall,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage } from "./helpers";

const TEST_API = "cancellation-settlement-test" as Api;

it.each(["aborted", "error", "toolUse"] as const)(
	"drains late native updates and preserves the %s outcome without dispatching tools",
	async stopReason => {
		const model = { ...createMockModel().model, api: TEST_API };
		const provider = Object.assign(createAssistantMessageEventStream(), { waitForCancellationSettlement: true });
		const controller = new AbortController();
		const cancelled = Promise.withResolvers<void>();
		const partialSeen = Promise.withResolvers<void>();
		const lateCardSeen = Promise.withResolvers<DisplayToolContent>();
		const execute = vi.fn(async () => ({ content: [], details: {} }));
		const openArgStream = vi.fn(() => undefined);
		const beforeToolCall = vi.fn(() => undefined);
		const parameters = type({ value: "string" });
		const tool: AgentTool<typeof parameters> = {
			name: "echo",
			label: "Echo",
			description: "Echo a value",
			parameters,
			execute,
			openArgStream,
		};
		const context: AgentContext = { systemPrompt: [], messages: [], tools: [tool] };
		const first: TextContent = { type: "text", text: "Before cancellation." };
		const last: TextContent = { type: "text", text: "Native shutdown acknowledged." };
		const card: DisplayToolContent = { type: "displayTool", id: "native-1", name: "native", status: "running" };
		const completedCard: DisplayToolContent = {
			...card,
			status: "completed",
			result: { content: [{ type: "text", text: "Final native output" }] },
		};
		const call: ToolCall = { type: "toolCall", id: "late-1", name: tool.name, arguments: { value: "late" } };
		const partial = createAssistantMessage([]);
		const firstText = { ...partial, content: [first] };
		const firstCard = { ...partial, content: [first, card] };
		const finalText = { ...partial, content: [first, completedCard, last] };
		const finalCall = { ...partial, content: [...finalText.content, call] };
		const errorMessage =
			stopReason === "aborted" ? "Native prompt cancelled" : stopReason === "error" ? "stream read error" : undefined;
		const final: AssistantMessage = { ...finalCall, stopReason, errorMessage };
		const finishedReasons: AssistantMessage["stopReason"][] = [];
		const config: AgentLoopConfig = {
			model,
			convertToLlm: messages => messages.filter(message => message.role === "user"),
			// Exercise the same credential and request-finished wrappers as the session SDK.
			apiKey: () => "test-key",
			onRequestFinished: finished => {
				finishedReasons.push(finished.stopReason);
			},
			beforeToolCall,
		};
		registerCustomApi(
			TEST_API,
			(_model, _context, options) => {
				options?.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
				provider.push({ type: "start", partial });
				provider.push({ type: "text_start", contentIndex: 0, partial });
				provider.push({ type: "text_delta", contentIndex: 0, partial: firstText, delta: first.text });
				provider.push({ type: "text_end", contentIndex: 0, partial: firstText, content: first.text });
				provider.push({ type: "display_tool", contentIndex: 1, partial: firstCard });
				return provider;
			},
			TEST_API,
		);
		try {
			const run = agentLoop([createUserMessage("Go")], context, config, controller.signal);
			const updates = (async () => {
				for await (const event of run) {
					if (event.type !== "message_update" || event.assistantMessageEvent.type !== "display_tool") continue;
					const block = event.assistantMessageEvent.partial.content[event.assistantMessageEvent.contentIndex];
					if (block?.type === "displayTool") {
						if (block.status === "running") partialSeen.resolve();
						if (block.status === "completed") lateCardSeen.resolve(block);
					}
				}
			})();
			const ended = run.result().then(() => "ended" as const);
			expect(await Promise.race([partialSeen.promise, ended])).toBeUndefined();
			controller.abort("Local interrupt");
			expect(await Promise.race([cancelled.promise, ended])).toBeUndefined();

			provider.push({
				type: "display_tool",
				contentIndex: 1,
				partial: { ...partial, content: [first, completedCard] },
			});
			provider.push({ type: "text_start", contentIndex: 2, partial: finalText });
			provider.push({ type: "text_delta", contentIndex: 2, partial: finalText, delta: last.text });
			provider.push({ type: "text_end", contentIndex: 2, partial: finalText, content: last.text });
			provider.push({ type: "toolcall_start", contentIndex: 3, partial: finalCall });
			provider.push({ type: "toolcall_end", contentIndex: 3, partial: finalCall, toolCall: call });

			// Require a late message_update before releasing the terminal event. An
			// early synthesized abort instead wins this race and fails the test.
			expect(await Promise.race([lateCardSeen.promise, ended])).toMatchObject(completedCard);
			if (stopReason === "toolUse") provider.push({ type: "done", reason: stopReason, message: final });
			else provider.push({ type: "error", reason: stopReason, error: final });

			const messages = await run.result();
			await updates;
			expect(messages.find(message => message.role === "assistant")).toMatchObject({
				stopReason,
				errorMessage,
				content: [first, completedCard, last, call],
			});
			expect(finishedReasons).toEqual([stopReason]);
			expect(openArgStream).not.toHaveBeenCalled();
			expect(beforeToolCall).not.toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
		} finally {
			provider.end(final);
			unregisterCustomApis(TEST_API);
		}
	},
);

it("immediately aborts a direct stream with no cancellation settlement opt-in", async () => {
	const provider = createAssistantMessageEventStream();
	const controller = new AbortController();
	const model = createMockModel().model;
	const context: AgentContext = { systemPrompt: [], messages: [], tools: [] };
	const partial = createAssistantMessage([{ type: "text", text: "Partial response" }]);
	provider.push({ type: "start", partial });
	try {
		const run = agentLoop(
			[createUserMessage("Go")],
			context,
			{ model, convertToLlm: messages => messages.filter(message => message.role === "user") },
			controller.signal,
			() => provider,
		);
		for await (const event of run) {
			if (event.type === "message_start" && event.message.role === "assistant") controller.abort("Local interrupt");
		}
		expect(provider.done).toBe(false);
		expect((await run.result()).at(-1)).toMatchObject({
			stopReason: "aborted",
			errorMessage: "Local interrupt",
			content: partial.content,
		});
	} finally {
		provider.end(partial);
	}
});

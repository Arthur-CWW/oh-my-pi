import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { AppendOnlyContextManager } from "@oh-my-pi/pi-agent-core/append-only-context";
import { projectDisplayToolHistory } from "@oh-my-pi/pi-agent-core/display-tool-replay";
import type { AgentContext, AgentLoopConfig } from "@oh-my-pi/pi-agent-core/types";
import type { Api, AssistantMessage, Context, DisplayToolContent, Message, Model, Tool } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAssistantMessage, createUserMessage } from "./helpers";

function modelFor(api: Api): Model {
	return buildModel({
		api,
		provider: "custom-alias",
		id: "test-model",
		name: "Test model",
		baseUrl: "https://provider.example/",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	});
}

const target = modelFor("openai-completions");
const tools: Tool[] = [{ name: "bash", description: "Run a shell command", parameters: type({ command: "string" }) }];

function runCard(): DisplayToolContent {
	return {
		type: "displayTool",
		id: "run-1",
		name: "bash",
		status: "completed",
		arguments: { rendererOnly: true },
		replay: {
			source: "Antigravity",
			arguments: { command: "printf example; exit 7" },
			output: "example\n[truncated]",
		},
		result: {
			content: [{ type: "text", text: "unbounded renderer output" }],
			details: { exitCode: 7 },
			isError: true,
		},
	};
}

function history(...content: AssistantMessage["content"]): AssistantMessage {
	return { ...createAssistantMessage(content), api: "antigravity-acp", provider: "antigravity" };
}

it("replays each activity result before later assistant text, with its original call id and bounded output", () => {
	const first = runCard();
	const second: DisplayToolContent = {
		type: "displayTool",
		id: "run-2",
		name: "bash",
		status: "running",
		replay: { source: "Antigravity", arguments: { command: "ls" }, output: "partial output" },
	};
	const before = { type: "text", text: "First" } as const;
	const between = { type: "text", text: "Next" } as const;
	const after = { type: "text", text: "Then" } as const;
	const message = history(before, first, between, second, after);
	const context = { messages: [message], tools };
	const source = JSON.stringify(context.messages);
	const next = projectDisplayToolHistory(context, target);
	const [firstTurn, firstResult, secondTurn, secondResult, lastTurn] = next.messages;
	expect(next.messages).toHaveLength(5);
	expect(firstTurn).toMatchObject({
		role: "assistant",
		content: [before, { type: "toolCall", id: first.id, name: "bash", arguments: first.replay!.arguments }],
	});
	expect(firstResult).toEqual({
		role: "toolResult",
		toolCallId: first.id,
		toolName: "bash",
		content: [{ type: "text", text: first.replay!.output }],
		isError: true,
		timestamp: message.timestamp,
	});
	expect(secondTurn).toMatchObject({
		role: "assistant",
		content: [between, { type: "toolCall", id: second.id, name: "bash", arguments: second.replay!.arguments }],
	});
	expect(secondResult).toEqual({
		role: "toolResult",
		toolCallId: second.id,
		toolName: "bash",
		content: [{ type: "text", text: "[Tool result unconfirmed]\npartial output" }],
		isError: false,
		timestamp: message.timestamp,
	});
	expect(lastTurn).toMatchObject({ role: "assistant", content: [after] });
	// An outbound consumer editing the projected call cannot modify its source card.
	const call = firstTurn?.role === "assistant" ? firstTurn.content[1] : undefined;
	if (call?.type !== "toolCall") throw new Error("Expected projected tool call");
	call.arguments.command = "rewritten for wire";
	expect(first.replay!.arguments.command).toBe("printf example; exit 7");
	expect(JSON.stringify(context.messages)).toBe(source);
});

it("strips same-API displays even across provider aliases, and strips cards without opt-in across APIs", () => {
	const reply = { type: "text", text: "Done" } as const;
	const withoutReplay = { ...runCard(), id: "private", replay: undefined };
	const native = history(reply, runCard(), withoutReplay);
	const sameApi = modelFor("antigravity-acp");
	expect(projectDisplayToolHistory({ messages: [native], tools }, sameApi).messages).toEqual([
		{ ...native, content: [reply] },
	]);
	const privateOnly = history(reply, withoutReplay);
	expect(projectDisplayToolHistory({ messages: [privateOnly], tools }, target).messages).toEqual([
		{ ...privateOnly, content: [reply] },
	]);
});

it("uses labelled text, never tool history, without a wire tool catalog or on an incompatible transport", () => {
	const reply = { type: "text", text: "Done" } as const;
	const completed = runCard();
	const unconfirmed = { ...completed, id: "run-2", status: "unconfirmed", result: undefined } as const;
	const source = history(completed, unconfirmed, reply);
	const expected: Message[] = [
		{
			...source,
			content: [
				{ type: "text", text: "[Antigravity ran bash: printf example; exit 7 → exit 7]\nexample\n[truncated]" },
				{
					type: "text",
					text: "[Antigravity started bash: printf example; exit 7 → result unconfirmed]\nexample\n[truncated]",
				},
				reply,
			],
		},
	];
	const toolFree = projectDisplayToolHistory({ messages: [source], tools: [] }, modelFor("bedrock-converse-stream"));
	expect(toolFree.messages).toEqual(expected);
	expect(
		projectDisplayToolHistory({ messages: [source], tools }, { ...target, supportsTools: false }).messages,
	).toEqual(expected);
	expect(projectDisplayToolHistory({ messages: [source], tools }, modelFor("gitlab-duo-agent")).messages).toEqual(
		expected,
	);
});

it("reprojects for the selected request API without persisting pairs in live or append-only replay history", async () => {
	const message = history({ type: "text", text: "Done" }, runCard());
	const user = createUserMessage("Continue work");
	const journal = JSON.stringify(message);
	Object.freeze(message.content);
	Object.freeze(message);
	const appendOnlyContext = new AppendOnlyContextManager();
	const live: AgentContext = {
		systemPrompt: [],
		messages: [message],
		tools: [
			{
				name: "bash",
				label: "Bash",
				description: "Run a shell command",
				parameters: type({ command: "string" }),
				async execute() {
					throw new Error("Historical cards must not dispatch");
				},
			},
		],
	};
	let selected = modelFor("antigravity-acp");
	let omitTools = false;
	const seen: Context[] = [];
	const config: AgentLoopConfig = {
		model: selected,
		getModel: () => selected,
		appendOnlyContext,
		convertToLlm: (messages): Message[] =>
			messages.filter(message => message.role === "assistant" || message.role === "user"),
		prepareRequestContext: context => (omitTools ? { ...context, tools: [] } : context),
		beforeModelCall: context => {
			seen.push(context);
			return { stop: true };
		},
	};
	await agentLoop([user], live, config).result();
	selected = target;
	await agentLoop([user], live, config).result();
	omitTools = true;
	await agentLoop([user], live, config).result();

	expect(seen[0]?.messages).toEqual([{ ...message, content: [message.content[0]!] }, user]);
	expect(seen[1]?.messages.map(entry => entry.role)).toEqual(["assistant", "toolResult", "user"]);
	expect(seen[2]?.messages.map(entry => entry.role)).toEqual(["assistant", "user"]);
	expect(seen[2]?.messages[0]).toMatchObject({
		content: [message.content[0], { type: "text", text: expect.stringContaining("[Antigravity ran bash:") }],
	});
	expect(appendOnlyContext.log.entries()).toEqual([message, user]);
	expect(live.messages).toEqual([JSON.parse(journal)]);
});

import { describe, expect, it } from "bun:test";
import {
	type Ledger,
	inputBlocks,
	lateToolResultPrompt,
	planTurn,
	replayPrompt,
	RECEIPT_MESSAGE_DIGESTS,
	toolResultImagesPrompt,
	transcriptDigest,
	transcriptFingerprint,
	type TurnPlan,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type {
	AntigravityCliPayload,
	AssistantMessage,
	Message,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { healLeakedThinking } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function assistant(text: string, toolCallIds: string[] = [], payload?: AntigravityCliPayload): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			...toolCallIds.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "a.txt" } })),
		],
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: "gemini-3.8-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: toolCallIds.length > 0 ? "toolUse" : "stop",
		providerPayload: payload,
		timestamp: 0,
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

/** A transcript whose last message is a turn end agy recorded, as the transport stamps it. */
function recordedTurn(messages: Message[], conversationId: string): Message[] {
	const end = assistant("done");
	const withEnd = [...messages, end];
	end.providerPayload = {
		type: "antigravityCli",
		conversationId,
		digest: transcriptDigest(withEnd),
		checkpoint: { steps: 2, generations: 1, executions: 1 },
	};
	return withEnd;
}

function ledgerFor(messages: Message[], pendingToolCallId?: string): Ledger {
	const { digest, messageDigests } = transcriptFingerprint(messages);
	return { count: messages.length, digest, pendingToolCallId, messageDigests };
}

describe("planTurn", () => {
	it("resumes a parked ACP tool after visible markup passes through the shared stream", async () => {
		const model = getBundledModel<"antigravity-acp">("antigravity-cli", "gemini-4-neon");
		const inner = new AssistantMessageEventStream();
		const writer = new StepWriter(model, inner);
		const published = healLeakedThinking(model, inner);
		const prompt = user("Read the operating rules.");
		const id = "agy_read";
		writer.thinking("Read the guidance first.");
		writer.text("<think>Literal markup in the visible channel.</think>");
		writer.toolCall({ type: "toolCall", id, name: "read", arguments: { path: "skill://operating-rules" } });
		const ledger = ledgerFor([prompt, writer.output], id);
		writer.finish("toolUse", { type: "antigravityCli", conversationId: "conv-a", digest: ledger.digest });

		const reply = await published.result();
		const result = toolResult(id, "Follow the operating rules.");
		expect(planTurn([prompt, reply, result], ledger)).toEqual({ kind: "resume", toolResult: result, input: [] });
		expect(planTurn([user("A different request"), reply, result], ledger)).toMatchObject({
			kind: "fresh",
			reason: "live-receipt-mismatch",
		});
	});

	it("returns the held tool call's result to agy and steers with input sent after it", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"])];
		const result = toolResult("call-1", "file body");
		const steer = user("also check b.txt");

		const before = user("<irc>also check the deployment</irc>");
		const ledger = ledgerFor(seen, "call-1");

		expect(planTurn([...seen, result, steer], ledger)).toEqual({ kind: "resume", toolResult: result, input: [steer] });
		expect(planTurn([...seen, before, result, steer], ledger)).toEqual({
			kind: "resume", toolResult: result, input: [before, steer],
		});
		expect(planTurn([...seen, before, toolResult("other", "wrong result"), result], ledger)).toMatchObject({
			kind: "fresh", reason: "unexpected-tool-result",
		});
		expect(planTurn([...seen, result, { ...steer, historyRewriteAt: 1 }], ledger)).toMatchObject({
			kind: "fresh", reason: "rewrite-after-live-anchor",
		});
	});

	it("reseeds when assistant or tool-result text was edited", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"]), toolResult("call-1", "long output")];
		const ledger = ledgerFor([...seen, assistant("summary")]);
		const pruned = [user("read a.txt"), assistant("", ["call-1"]), toolResult("call-1", "[pruned]"), assistant("")];

		const plan = planTurn([...pruned, user("next")], ledger);

		expect(plan.kind).toBe("fresh");
	});

	it("rewinds to the newest recorded turn end when an earlier message was edited", () => {
		const first = recordedTurn([user("one")], "conv-a");
		const second = recordedTurn([...first, user("two")], "conv-a");
		const edited = [...first, user("two, edited")];

		const plan = planTurn(edited, ledgerFor(second));

		expect(plan).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: transcriptDigest(first),
			checkpoint: { steps: 2, generations: 1, executions: 1 },
			reason: "live-anchor-not-found",
			replay: [user("two, edited")],
		});
	});

	it("does not resume a held call whose result is missing", () => {
		const seen = [user("read a.txt"), assistant("reading", ["call-1"])];

		const plan = planTurn([...seen, user("never mind")], ledgerFor(seen, "call-1"));

		expect(plan).toEqual({ kind: "fresh", reason: "missing-pending-tool-result", replay: [...seen, user("never mind")] });
	});

	it("starts fresh from another provider's history with nothing recorded", () => {
		const foreign = [
			user("hi"),
			{ ...assistant("hello"), provider: "anthropic", api: "anthropic-messages" },
			user("go"),
		];

		expect(planTurn(foreign, undefined)).toEqual({ kind: "fresh", reason: "no-live-ledger", replay: foreign });
	});
});

/**
 * omp rewrites earlier history in place (compaction summaries, pruned tool output)
 * without changing what agy's native conversation holds. Those rewrites must keep
 * the live or recorded native state; any edit, insertion or removal of a retained
 * message must still reseed.
 */
describe("planTurn across omp view rewrites", () => {
	/** Append `end` with the receipt agy's step stamps; a checkpoint carries the bounded per-message digests. */
	function receipted(messages: Message[], end: AssistantMessage, checkpoint = false): Message[] {
		const withEnd = [...messages, end];
		const { digest, messageDigests } = transcriptFingerprint(withEnd);
		end.providerPayload = {
			type: "antigravityCli",
			conversationId: "conv-a",
			digest,
			...(checkpoint
				? {
						messageDigests: messageDigests.slice(-RECEIPT_MESSAGE_DIGESTS),
						messageCount: messageDigests.length,
						checkpoint: { steps: 4, generations: 2, executions: 1 },
					}
				: {}),
		};
		return withEnd;
	}

	const summary = (): UserMessage => ({ ...user("<summary>earlier work</summary>"), historyRewriteAt: 1 });
	const restored = (seen: Message[], next: Message): TurnPlan => ({
		kind: "restore",
		conversationId: "conv-a",
		digest: transcriptDigest(seen),
		checkpoint: { steps: 4, generations: 2, executions: 1 },
		reason: "no-live-ledger",
		replay: [next],
	});

	it("resumes the live conversation after a compaction replaced the head but kept the retained turns", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"));
		const next = user("three");

		const plan = planTurn([summary(), user("two"), seen.at(-1)!, next], ledgerFor(seen));

		expect(plan).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("returns a held tool result across a result pruned in place", () => {
		const head = [user("read both"), assistant("a", ["call-1"]), toolResult("call-1", "long output")];
		const seen = receipted(head, assistant("b", ["call-2"]));
		const pruned = { ...toolResult("call-1", "[Superseded by a newer read of this file]"), prunedAt: 1 };
		const held = toolResult("call-2", "b body");

		const plan = planTurn([head[0]!, head[1]!, pruned, seen.at(-1)!, held], ledgerFor(seen, "call-2"));

		expect(plan).toEqual({ kind: "resume", toolResult: held, input: [] });
	});

	it("reseeds when a retained message beside a compaction summary was edited", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"), true);
		const edited = [summary(), user("delete everything instead"), seen.at(-1)!, user("three")];

		expect(planTurn(edited, ledgerFor(seen)).kind).toBe("fresh");
		expect(planTurn(edited, undefined).kind).toBe("fresh");
	});

	it("reseeds when a message was inserted after a compaction summary", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"));

		const plan = planTurn([summary(), user("two"), user("injected"), seen.at(-1)!, user("three")], ledgerFor(seen));

		expect(plan.kind).toBe("fresh");
	});

	it("reseeds when an unpruned message beside a pruned tool result was edited", () => {
		const head = [user("read a.txt"), assistant("a", ["call-1"]), toolResult("call-1", "long output")];
		const seen = receipted([...head, user("summarize it")], assistant("done"), true);
		const pruned = { ...toolResult("call-1", "[Superseded by a newer read of this file]"), prunedAt: 1 };
		const edited = [head[0]!, head[1]!, pruned, user("now delete it"), seen.at(-1)!, user("next")];

		expect(planTurn(edited, ledgerFor(seen)).kind).toBe("fresh");
		expect(planTurn(edited, undefined).kind).toBe("fresh");
	});

	it("reseeds when a pruned result answers a call no retained step made", () => {
		const head = [user("read a.txt"), assistant("a", ["call-1"]), toolResult("call-1", "long output")];
		const seen = receipted(head, assistant("done"));
		const foreign = { ...toolResult("call-9", "[pruned]"), prunedAt: 1 };

		expect(planTurn([head[0]!, head[1]!, foreign, seen.at(-1)!, user("next")], ledgerFor(seen)).kind).toBe("fresh");
	});

	it("does not trust a receipt whose own step was edited, even beside a rewrite marker", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"));
		const edited = { ...(seen.at(-1) as AssistantMessage), content: [{ type: "text" as const, text: "rewritten" }] };

		expect(planTurn([summary(), user("two"), edited, user("three")], ledgerFor(seen)).kind).toBe("fresh");
	});

	it("does not trust a receipt when an earlier edit has no rewrite marker to explain it", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"));
		const edited = [user("one, edited"), assistant("first"), user("two"), seen.at(-1)!, user("three")];

		expect(planTurn(edited, ledgerFor(seen)).kind).toBe("fresh");
	});

	it("restores a recorded turn end across compaction or pruning once the live process is gone", () => {
		const seen = receipted([user("one"), assistant("first"), user("two")], assistant("second"), true);
		const next = user("three");
		expect(planTurn([summary(), user("two"), seen.at(-1)!, next], undefined)).toEqual(restored(seen, next));

		const head = [user("read a.txt"), assistant("a", ["call-1"]), toolResult("call-1", "long output")];
		const read = receipted(head, assistant("done"), true);
		const pruned = { ...toolResult("call-1", "[pruned]"), prunedAt: 1 };
		expect(planTurn([head[0]!, head[1]!, pruned, read.at(-1)!, next], undefined)).toEqual(restored(read, next));
	});

	it("persists bounded proof and reseeds a restore whose retained suffix outgrew it", () => {
		const long: Message[] = [];
		for (let turn = 0; turn < RECEIPT_MESSAGE_DIGESTS; turn++) long.push(user(`u${turn}`), assistant(`a${turn}`));
		const seen = receipted(long, assistant("end"), true);
		const payload = (seen.at(-1) as AssistantMessage).providerPayload;
		expect(payload?.type === "antigravityCli" && payload.messageDigests?.length).toBe(RECEIPT_MESSAGE_DIGESTS);

		// 128 retained messages exceed the persisted tail: unproven after a restart, proven live.
		const retained = [summary(), ...seen.slice(1)];
		expect(planTurn([...retained, user("next")], undefined).kind).toBe("fresh");
		expect(planTurn([...retained, user("next")], ledgerFor(seen)).kind).toBe("resume");
	});
});

describe("transcriptDigest", () => {
	it("includes assistant text, tool names, arguments, ordered ids and actual result content", () => {
		const original = [user("read"), assistant("reading", ["a", "b"]), toolResult("a", "original")];
		const digest = transcriptDigest(original);
		const variants: Message[][] = [
			[user("edited"), original[1]!, original[2]!],
			[original[0]!, assistant("edited", ["a", "b"]), original[2]!],
			[original[0]!, assistant("reading", ["b", "a"]), original[2]!],
			[original[0]!, original[1]!, toolResult("a", "edited")],
			[original[0]!, original[1]!, { ...toolResult("a", "original"), isError: true }],
			[original[0]!, original[1]!, { ...toolResult("a", "original"), toolName: "write" }],
		];
		const changedCall = assistant("reading", ["a", "b"]);
		const call = changedCall.content[1];
		if (call?.type !== "toolCall") throw new Error("Missing test tool call");
		call.arguments = { path: "different" };
		variants.push([original[0]!, changedCall, original[2]!]);
		for (const variant of variants) expect(transcriptDigest(variant)).not.toBe(digest);
	});

	it("ignores presentation metadata and object key insertion order", () => {
		const first = assistant("reading", ["a"]);
		const reordered = assistant("reading", ["a"]);
		const a = first.content[1];
		const b = reordered.content[1];
		if (a?.type !== "toolCall" || b?.type !== "toolCall") throw new Error("Missing test tool call");
		a.arguments = { path: "x", options: { first: 1, second: 2 } };
		b.arguments = { options: { second: 2, first: 1 }, path: "x" };
		reordered.timestamp = 999;
		reordered.duration = 12;
		reordered.usage.input = 999;
		const body = toolResult("a", "body");
		expect(transcriptDigest([first, body])).toBe(
			transcriptDigest([reordered, { ...body, details: { preview: "display" }, prunedAt: 123 }]),
		);
	});

	it("includes image bytes and MIME types but not presentation URLs", () => {
		const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
		const first: UserMessage = { role: "user", timestamp: 0, content: [image] };
		expect(transcriptDigest([first])).not.toBe(
			transcriptDigest([{ ...first, content: [{ ...image, data: "Yg==" }] }]),
		);
		expect(transcriptDigest([first])).not.toBe(
			transcriptDigest([{ ...first, content: [{ ...image, mimeType: "image/jpeg" }] }]),
		);
		expect(transcriptDigest([user("same")])).toBe(
			transcriptDigest([{ ...user("same"), content: [{ type: "text", text: "same" }] }]),
		);
	});
});

describe("replayPrompt", () => {
	it("keeps historical user, assistant and tool-result images in content order", () => {
		const firstImage = { type: "image" as const, data: "dXNlcg==", mimeType: "image/png" };
		const secondImage = { type: "image" as const, data: "YXNzaXN0YW50", mimeType: "image/png" };
		const thirdImage = { type: "image" as const, data: "dG9vbA==", mimeType: "image/jpeg" };
		const reply = assistant("image response", ["a"]);
		reply.content.push(secondImage);
		const body = toolResult("a", "before");
		body.content.push(thirdImage, { type: "text", text: "after" });
		const blocks = replayPrompt([{ ...user(""), content: [firstImage] }, reply, body, user("continue")]);
		expect(blocks.filter(block => block.type === "image")).toEqual([firstImage, secondImage, thirdImage]);
		const imageIndex = blocks.findIndex(block => block.type === "image" && block.data === thirdImage.data);
		expect(blocks[imageIndex - 1]).toEqual({ type: "text", text: "before" });
		expect(blocks[imageIndex + 1]).toEqual({ type: "text", text: "after" });
	});

	it("preserves direct and delayed result text/image ordering", () => {
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const content = [{ type: "text" as const, text: "before" }, image, { type: "text" as const, text: "after" }];
		expect(inputBlocks({ role: "user", content, timestamp: 0 })).toEqual(content);
		const blocks = lateToolResultPrompt({ ...toolResult("a", ""), content });
		expect(blocks.slice(1, -1)).toEqual(content);
	});

	it("extracts only image blocks with a tool_result envelope for live MCP continuations", () => {
		expect(toolResultImagesPrompt(toolResult("call-1", "plain text"))).toEqual([]);
		const first = { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/jpeg" };
		const second = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const mixed: ToolResultMessage = {
			...toolResult("call-2", "Read image file [image/jpeg]"),
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				first,
				{ type: "text", text: "note" },
				second,
			],
		};
		expect(toolResultImagesPrompt(mixed)).toEqual([
			{ type: "text", text: '<tool_result id="call-2" name="read">' },
			first,
			second,
			{ type: "text", text: "</tool_result>" },
		]);
		expect(toolResultImagesPrompt({ ...mixed, isError: true })[0]).toEqual({
			type: "text",
			text: '<tool_result id="call-2" name="read" error="true">',
		});
		const quoted = { ...mixed, toolCallId: 'call-"quoted"\\path', toolName: 'read "image"\nfile' };
		expect(toolResultImagesPrompt(quoted)[0]).toEqual({
			type: "text",
			text: `<tool_result id=${JSON.stringify(quoted.toolCallId)} name=${JSON.stringify(quoted.toolName)}>`,
		});
	});
	it("sends trailing user input as-is and labels earlier transcript messages", () => {
		const blocks = replayPrompt([
			user("read a.txt"),
			assistant("reading", ["call-1"]),
			toolResult("call-1", "FILE-BODY-42"),
			user("what did it say?"),
		]);

		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("FILE-BODY-42");
		expect(text).toContain("read a.txt");
		expect(text).toContain('id="call-1"');
		expect(blocks.at(-1)).toEqual({ type: "text", text: "what did it say?" });
	});

	it("budgets serialized ACP bytes while retaining the summary, newest turns and all live Unicode inputs", () => {
		const summary = {
			...user("Prior model work/tool state available.\n<summary>COMPACTED-STATE</summary>"),
			historyRewriteAt: 1,
		};
		const history: Message[] = [summary];
		for (let index = 0; index < 12; index++) {
			history.push(
				user(`historical request ${index}`),
				assistant(`historical response ${index}`, [`call-${index}-a`, `call-${index}-b`]),
				toolResult(`call-${index}-a`, `RESULT-${index}-A ${'汉字🧭"\\\n\u0000'.repeat(1_500)}`),
				toolResult(`call-${index}-b`, `RESULT-${index}-B`),
				assistant(`finished ${index}`),
			);
		}
		const liveText = `NEWEST-LIVE ${'汉字🧭"\\\n\u0000'.repeat(1_000)}`;
		const irc = `IRC-LIVE ${'🧑‍💻"\\\t'.repeat(800)}`;
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const blocks = replayPrompt(
			[...history, { ...user(liveText), content: [{ type: "text", text: liveText }, image] }, user(irc)],
			"/sessions/project/full-session.jsonl",
		);
		const payload = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "00000000-0000-0000-0000-000000000000", prompt: blocks },
		});
		expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(160_000);
		expect(blocks.slice(-3)).toEqual([{ type: "text", text: liveText }, image, { type: "text", text: irc }]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("COMPACTED-STATE");
		expect(text).toContain("historical request 11");
		expect(text).not.toContain("historical request 0");
		expect(text).toContain("Checkpoint replay shortened to fit the ACP prompt budget");
		expect(text).toContain("/sessions/project/full-session.jsonl");
		// Relocated guidance (agy native skills) arrives as tool results, which this replay may omit.
		expect(text).toContain("Re-read any skill or reference instructions loaded earlier");
		const calls = [...text.matchAll(/<tool_call id="([^"]+)"/g)].map(match => match[1]);
		const results = [...text.matchAll(/<tool_result id="([^"]+)"/g)].map(match => match[1]);
		expect(results.length).toBeGreaterThan(0);
		expect(results).toEqual(calls);
		for (const id of results) {
			expect(text.indexOf(`<tool_call id="${id}"`)).toBeLessThan(text.indexOf(`<tool_result id="${id}"`));
		}
	});

	it("keeps the opening assignment and newest tool turns in a shortened 45-turn fresh replay", () => {
		const task = "OPENING TASK: reconcile grants without changing their ownership";
		const fill = '🧭"\\\n\u0000'.repeat(500);
		const messages: Message[] = [];
		for (let index = 0; index < 45; index++) {
			messages.push(
				user(index === 0 ? task : `STEER-${index}`),
				assistant(`CALL-${index}`, [`id-${index}`]),
				toolResult(`id-${index}`, `RESULT-${index} ${fill}`),
			);
		}
		expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(160_000);
		const blocks = replayPrompt(messages, "/sessions/full.jsonl");
		expect(Buffer.byteLength(JSON.stringify(blocks))).toBeLessThanOrEqual(160_000 - 1_024);
		const taskIndex = blocks.findIndex(block => block.type === "text" && block.text === task);
		const omittedIndex = blocks.findIndex(block => block.type === "text" && block.text.includes("Earlier middle turns"));
		const latestIndex = blocks.findIndex(block => block.type === "text" && block.text === `RESULT-44 ${fill}`);
		expect(taskIndex).toBeGreaterThan(0);
		expect(omittedIndex).toBeGreaterThan(taskIndex);
		expect(latestIndex).toBeGreaterThan(omittedIndex);
		expect(blocks).toContainEqual({ type: "text", text: `RESULT-43 ${fill}` });
		expect(blocks).not.toContainEqual({ type: "text", text: "STEER-1" });
		expect(blocks.filter(block => block.type === "text" && block.text === task)).toHaveLength(1);
	});

	it("bounds a long opening assignment in serialized bytes, retaining its text over oversized images", () => {
		const task = `OPENING TASK ${'🧭"\\\u0000'.repeat(10_000)} END OF HUGE ASSIGNMENT`;
		const image = { type: "image" as const, data: "aW1h".repeat(8_000), mimeType: "image/png" };
		const opening = { ...user(""), content: [image, { type: "text" as const, text: task }] };
		const blocks = replayPrompt([
			opening, assistant("older answer".repeat(20_000)), user("RECENT REQUEST"), assistant("RECENT ANSWER"), user("LIVE"),
		]);
		const head = blocks.slice(1, blocks.findIndex(block => block.type === "text" && block.text.includes("Earlier middle turns")));
		expect(Buffer.byteLength(JSON.stringify(head))).toBeLessThanOrEqual(8_192 + 2);
		const text = head.find(block => block.type === "text" && block.text.startsWith("OPENING TASK"));
		expect(text?.type).toBe("text");
		if (text?.type !== "text") throw new Error("Missing opening task text");
		expect(task.startsWith(text.text)).toBe(true);
		expect(text.text.isWellFormed()).toBe(true);
		expect(JSON.stringify(head)).toContain("Opening task shortened");
		expect(JSON.stringify(head)).not.toContain("END OF HUGE ASSIGNMENT");
		expect(blocks).not.toContainEqual(image);
		expect(blocks).toContainEqual({ type: "text", text: "RECENT ANSWER" });
	});

	it.each([1_500, 0])("fits the mandatory replay with %i bytes left for the opening task", spare => {
		const limit = 160_000 - 1_024;
		const sessionFile = "/sessions/full.jsonl";
		const task = `OPENING TASK: ${"a".repeat(10_000)}`;
		const summary = `<summary>${"s".repeat(90_000)}</summary>`;
		const history = [user(task), assistant("x".repeat(170_000)), { ...user(summary), historyRewriteAt: 1 }];
		const baseline = replayPrompt([...history, user("LIVE")], sessionFile, undefined, "restore");
		// The budget charges a comma for every block, including the final block.
		const mandatoryBytes = Buffer.byteLength(JSON.stringify(baseline)) + 1;
		const live = `LIVE${"l".repeat(limit - mandatoryBytes - spare)}`;
		const blocks = replayPrompt([...history, user(live)], sessionFile);
		expect(Buffer.byteLength(JSON.stringify(blocks))).toBe(limit - 1);
		expect(blocks).toContainEqual({ type: "text", text: summary });
		expect(blocks.at(-1)).toEqual({ type: "text", text: live });
		const excerpt = blocks.find(block => block.type === "text" && block.text.startsWith("OPENING TASK:"));
		if (spare === 0) {
			expect(excerpt).toBeUndefined();
			expect(blocks).toEqual(replayPrompt([...history, user(live)], sessionFile, undefined, "restore"));
		} else {
			if (excerpt?.type !== "text") throw new Error("Missing opening task excerpt");
			expect(task).toStartWith(excerpt.text);
			expect(excerpt.text.length).toBeGreaterThan(1_000);
			expect(excerpt.text.length).toBeLessThan(spare);
		}
	});

	it("notifies when replay must be shortened, but not when it fits", () => {
		const messages = [user("OLD"), assistant("x".repeat(170_000)), user("LIVE")];
		let notices = 0;
		const shortened = replayPrompt(messages, "/sessions/full.jsonl", () => notices++);
		expect(notices).toBe(1);
		expect(JSON.stringify(shortened)).toContain("Checkpoint replay shortened");
		expect(replayPrompt([user("small")], "/sessions/full.jsonl", () => notices++)).toEqual([
			{ type: "text", text: "small" },
		]);
		expect(notices).toBe(1);
	});

	it("drops a whole oversized historical tool group even when a steer separates its parallel results", () => {
		const blocks = replayPrompt([
			user("OLD-GROUP"),
			assistant("parallel", ["parallel-a", "parallel-b"]),
			toolResult("parallel-a", "x".repeat(170_000)),
			user("OLD-STEER"),
			toolResult("parallel-b", "OLD-RESULT"),
			assistant("old done"),
			user("new request"),
			assistant("recent done"),
			user("LIVE"),
		]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("new request");
		expect(text).toContain("OLD-GROUP");
		expect(text).not.toContain("OLD-STEER");
		expect(text).not.toContain("OLD-RESULT");
		expect(text).not.toContain('id="parallel-');
		expect(blocks.at(-1)).toEqual({ type: "text", text: "LIVE" });
	});

	it("reserves the entire active turn when an effort-change checkpoint ends in a pending tool result", () => {
		const result = `PENDING-RESULT ${'汉字🧭"\\\n\u0000'.repeat(2_000)}`;
		const blocks = replayPrompt([
			{ ...user("<summary>COMPACTED-STATE</summary>"), historyRewriteAt: 1 },
			user("OLD"),
			assistant("x".repeat(200_000)),
			user("ACTIVE-USER"),
			assistant("ACTIVE-ASSISTANT", ["pending-a", "pending-b"]),
			toolResult("pending-a", "ACTIVE-FIRST-RESULT"),
			user("ACTIVE-IRC"),
			toolResult("pending-b", result),
		]);
		const payload = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "00000000-0000-0000-0000-000000000000", prompt: blocks },
		});
		expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(160_000);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("COMPACTED-STATE");
		expect(text).toContain("ACTIVE-USER");
		expect(text).toContain("ACTIVE-ASSISTANT");
		expect(text).toContain("ACTIVE-FIRST-RESULT");
		expect(text).toContain("ACTIVE-IRC");
		expect(blocks).toContainEqual({ type: "text", text: result });
		expect(text).toContain('<tool_call id="pending-b"');
		expect(text).toContain('<tool_result id="pending-b"');
		expect(text).not.toContain("<user>\nOLD\n</user>");
	});

	it("spills oversized live input with or without earlier checkpoint history", () => {
		const live = `LIVE-HEAD ${'🧭"\\\u0000'.repeat(55_000)} LIVE-TAIL`;
		const recent = [user(live), user("NEWEST IRC")];
		for (const messages of [recent, [user("OLD"), assistant("old reply"), ...recent]]) {
			let notices = 0;
			const blocks = replayPrompt(messages, "/sessions/full.jsonl", () => notices++);
			const payload = JSON.stringify(blocks);
			expect(notices).toBe(1);
			expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(158_976);
			expect(payload).toContain("Live input shortened");
			expect(payload).toContain("LIVE-HEAD");
			expect(payload).toContain("LIVE-TAIL");
			expect(blocks.at(-1)).toEqual({ type: "text", text: "NEWEST IRC" });
			expect(blocks.every(block => block.type !== "text" || block.text.isWellFormed())).toBe(true);
		}
		const memoryOnly = JSON.stringify(replayPrompt([user(live)]));
		expect(Buffer.byteLength(memoryOnly)).toBeLessThanOrEqual(158_976);
		expect(memoryOnly).toContain("omp-session read");
		expect(recent[0]?.content).toBe(live);
	});

	it("bounds an oversized active tool turn even without a session file", () => {
		const result = "LIVE-TOOL-RESULT " + "🧭".repeat(50_000);
		const messages = [
			user("OLD"),
			assistant("old reply"),
			user("LIVE-USER"),
			assistant("LIVE-CALL", ["live-call"]),
			toolResult("live-call", result),
		];
		const withoutPath = JSON.stringify(replayPrompt(messages));
		expect(Buffer.byteLength(withoutPath)).toBeLessThanOrEqual(158_976);
		expect(withoutPath).toContain("omp-session read");
		expect(messages.at(-1)?.content).toEqual([{ type: "text", text: result }]);
	});

	it("keeps the newest result when earlier results in the same active turn can be shortened", () => {
		const messages = [
			user("LIVE-USER"),
			assistant("FIRST", ["older"]),
			toolResult("older", "before " + "🧭".repeat(40_000)),
			assistant("LATEST", ["latest"]),
			toolResult("latest", "NEWEST RESULT"),
		];
		const blocks = replayPrompt(messages, "/sessions/full.jsonl");
		const text = JSON.stringify(blocks);
		expect(Buffer.byteLength(text)).toBeLessThan(160_000);
		expect(text).toContain("NEWEST RESULT");
		expect(text).toContain("Preview: before ");
		expect(text).toContain("/sessions/full.jsonl");
		expect(text).toContain("LIVE-USER");
	});

	it("bounds even a single oversized newest result with no old replay and keeps the slot", () => {
		const full = "NEWEST RESULT " + "🧭".repeat(45_000);
		const result = toolResult("newest", full);
		const messages = [user("LIVE INPUT"), assistant("CALL", ["newest"]), result];
		const blocks = replayPrompt(messages, "/sessions/full.jsonl");
		const text = blocks.map(block => block.type === "text" ? block.text : "").join("\n");
		expect(Buffer.byteLength(JSON.stringify(blocks))).toBeLessThan(160_000);
		expect(text).toContain("LIVE INPUT");
		expect(text).toContain('<tool_result id="newest"');
		expect(text).toContain("Preview: NEWEST RESULT");
		expect(text).toContain("/sessions/full.jsonl");
		expect(result.content).toEqual([{ type: "text", text: full }]);
	});

	it.each(["fresh", "restore"] as const)("spills a large summary in %s replay and keeps both ends", scope => {
		const summary = `SUMMARY-HEAD ${"🧭".repeat(56_000)} SUMMARY-TAIL`;
		const messages = [{ ...user(summary), historyRewriteAt: 1 }, user("LIVE")];
		const blocks = replayPrompt(messages, "/sessions/full.jsonl", undefined, scope);
		const payload = JSON.stringify(blocks);
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(158_976);
		expect(payload).toContain("Newest rewrite summary shortened");
		expect(payload).toContain("SUMMARY-HEAD");
		expect(payload).toContain("SUMMARY-TAIL");
		expect(blocks.every(block => block.type !== "text" || block.text.isWellFormed())).toBe(true);
		expect(blocks.at(-1)).toEqual({ type: "text", text: "LIVE" });
		const withoutPath = JSON.stringify(replayPrompt(messages));
		expect(Buffer.byteLength(withoutPath)).toBeLessThanOrEqual(158_976);
		expect(withoutPath).toContain("omp-session read");
	});

	it("spills the oldest active IRC inputs before the summary or live user input", () => {
		const messages = [
			{ ...user("SUMMARY INTACT"), historyRewriteAt: 1 },
			user("ACTIVE HEAD"), assistant("waiting", ["call"]),
			...Array.from({ length: 60 }, (_, index) => user(`\x3circ>IRC-${index}: ${"🧭".repeat(1_000)}\x3c/irc>`)),
			toolResult("call", "result"),
		];
		const payload = JSON.stringify(replayPrompt(messages, "/sessions/full.jsonl"));
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(158_976);
		expect(payload).toContain("Older active inputs");
		expect(payload).toContain("omp-session read");
		expect(payload).not.toContain("IRC-0:");
		expect(payload).toContain("IRC-59:");
		expect(payload).toContain("SUMMARY INTACT");
	});

	it("keeps both summary and live excerpts when neither fits intact", () => {
		const huge = "🧭\u0000".repeat(60_000);
		const messages = [
			{ ...user(`FIRST SUMMARY ${huge} LAST SUMMARY`), historyRewriteAt: 1 },
			user(`FIRST LIVE ${huge} LAST LIVE`),
		];
		const payload = JSON.stringify(replayPrompt(messages, "/sessions/full.jsonl"));
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(158_976);
		for (const fragment of ["FIRST SUMMARY", "LAST SUMMARY", "FIRST LIVE", "LAST LIVE"]) {
			expect(payload).toContain(fragment);
		}
	});

	it("can omit older summaries while preserving the newest summary within the ACP budget", () => {
		const blocks = replayPrompt([
			{ ...user("<summary>OLD-SUMMARY " + "🧭".repeat(50_000) + "</summary>"), historyRewriteAt: 1 },
			{ ...user("<summary>NEWEST-STATE</summary>"), historyRewriteAt: 2 },
			user("LIVE"),
		]);
		const payload = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "00000000-0000-0000-0000-000000000000", prompt: blocks },
		});
		expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(160_000);
		expect(blocks.at(-1)).toEqual({ type: "text", text: "LIVE" });
		expect(payload).toContain("NEWEST-STATE");
		expect(payload).not.toContain("OLD-SUMMARY");
	});

	it("clips the summary before touching live input when they exceed the budget together", () => {
		const live = "u".repeat(85_000);
		const blocks = replayPrompt([
			{ ...user("<summary>" + "s".repeat(85_000) + "</summary>"), historyRewriteAt: 1 },
			user(live),
		]);
		const payload = JSON.stringify(blocks);
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(158_976);
		expect(payload).toContain("Newest rewrite summary shortened");
		expect(blocks.at(-1)).toEqual({ type: "text", text: live });
	});

	it("does not let an interrupted call without a result pin unrelated older turns", () => {
		const blocks = replayPrompt([
			user("OLD-INTERRUPTED"),
			assistant("x".repeat(170_000), ["abandoned"]),
			user("RECENT-USER"),
			assistant("recent done"),
			user("LIVE"),
		]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("OLD-INTERRUPTED");
		expect(text).not.toContain('id="abandoned"');
		expect(text).toContain("RECENT-USER");
		expect(blocks.at(-1)).toEqual({ type: "text", text: "LIVE" });
	});
});

describe("planTurn linear checkpoint scan", () => {
	it("scans hundreds of invalidated checkpoints in a single O(N) pass and still restores an earlier matching checkpoint", () => {
		const messages: Message[] = [];
		const payloadBody = "x".repeat(800);
		// Build a 1,200-message transcript with 300 checkpoints where only checkpoint #5 matches.
		let matchingIndex = -1;
		let matchingDigest = "";
		for (let i = 0; i < 300; i++) {
			messages.push(user(`turn ${i} ${payloadBody}`));
			const step = assistant(`reply ${i} ${payloadBody}`);
			messages.push(step);
			if (i === 5) {
				matchingIndex = messages.length - 1;
				matchingDigest = transcriptDigest(messages);
				step.providerPayload = {
					type: "antigravityCli",
					conversationId: "conv-early",
					digest: matchingDigest,
					checkpoint: { steps: 10, generations: 5, executions: 1 },
				};
			} else {
				step.providerPayload = {
					type: "antigravityCli",
					conversationId: "conv-stale",
					digest: `invalidated-digest-${i}`,
					checkpoint: { steps: i * 2, generations: i, executions: 1 },
				};
			}
			messages.push(user(`follow ${i}`), assistant(`ack ${i}`));
		}
		messages.push(user("LIVE"));

		const startedAt = performance.now();
		const plan = planTurn(messages, undefined);
		const elapsedMs = performance.now() - startedAt;

		expect(plan.kind).toBe("restore");
		if (plan.kind === "restore") {
			expect(plan.conversationId).toBe("conv-early");
			expect(plan.digest).toBe(matchingDigest);
			expect(plan.replay.length).toBe(messages.length - matchingIndex - 1);
		}
		// Quadratic rescanning over 1,200 messages × 295 rejected checkpoints takes several seconds; O(N) is < 50ms.
		expect(elapsedMs).toBeLessThan(1_000);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	AgyHost,
	describeToolArguments,
	type AgyConnection,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { AssistantMessage, Context, Message, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ContentBlock, PromptRequest, PromptResponse, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const neon = getBundledModel<"antigravity-acp">("antigravity-cli", "gemini-4-neon");
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

class Clock {
	readonly timers = new Map<object, { ms: number; callback(): void }>();
	readonly schedule: AgyScheduler = (ms, callback) => {
		const token = {};
		this.timers.set(token, { ms, callback });
		return {
			cancel: () => {
				this.timers.delete(token);
			},
		};
	};
	fire(ms: number): void {
		// Callbacks may schedule new timers; only fire the current matching batch.
		const ready = [...this.timers].filter(([, timer]) => timer.ms === ms);
		for (const [token, timer] of ready) {
			this.timers.delete(token);
			timer.callback();
		}
	}
}

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	readonly cancellations = new Queue<void>();
	readonly promptHistory: FakePrompt[] = [];
	readonly loads: string[] = [];
	readonly created: string[] = [];
	readonly configurations: string[] = [];
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	cancelMode: "ack" | "hold" | "reject" = "ack";
	autoSteer = true;
	failLoad = false;
	/** Native context size reported while a conversation loads. */
	loadUsage: number | undefined;
	configureGate: Promise<void> | undefined;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions, roster: string[] = [model.id]) {
		this.options = options;
		// agy advertises either bare ids with a separate thought level or effort-suffixed ids (#19638).
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: roster[0],
				options: roster.map(value => ({ value, name: value })),
			},
		];
		if (roster.includes(model.id)) {
			configOptions.push({
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "medium",
				options: [
					{ value: "medium", name: "Medium" },
					{ value: "high", name: "High" },
				],
			});
		}
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.currentId = crypto.randomUUID();
				this.created.push(this.currentId);
				return { sessionId: this.currentId, configOptions };
			},
			loadSession: async params => {
				if (this.failLoad) throw new Error("Store version is incompatible");
				this.currentId = params.sessionId;
				this.loads.push(params.sessionId);
				this.text("replayed text must not leak");
				if (this.loadUsage !== undefined) this.usage(this.loadUsage);
				return { configOptions };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async params => {
				await this.configureGate;
				if (params.configId === "model" && !roster.includes(String(params.value))) {
					throw new Error(`Unknown model ID: ${params.value}`);
				}
				this.configurations.push(`${params.configId}:${params.value}`);
				return { configOptions };
			},
			prompt: request => {
				if (this.autoSteer) for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.promptHistory.push(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				this.cancellations.push(undefined);
				if (this.cancelMode === "reject") throw new Error("cancel write failed");
				if (this.cancelMode === "ack") this.acknowledgeCancel();
			},
		};
	}

	acknowledgeCancel(): void {
		for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
	}
	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	usage(used: number): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "usage_update", used, size: 1_000_000 },
		});
	}
	thought(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: id,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, id);
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: Partial<AgyHostOptions> = {}, roster?: string[]) {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-host-test-"));
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const instances: FakeAgy[] = [];
	const host = new AgyHost(dir, {
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		schedule: clock.schedule,
		startTransport: async input => {
			const fake = new FakeAgy(input, roster);
			instances.push(fake);
			started.push(fake);
			return fake;
		},
		...options,
	});
	cleanup.push(async () => {
		await host.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { host, started, instances, dir, clock };
}

function step(
	host: AgyHost,
	messages: Message[],
	extra: Partial<Context> = {},
	signal?: AbortSignal,
	options: Omit<AgyStepOptions, "signal"> & { selectedModel?: typeof model } = {},
) {
	const { selectedModel = model, ...stepOptions } = options;
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(selectedModel, stream);
	const done = host.step(selectedModel, { messages, tools, ...extra }, { ...stepOptions, signal }, writer);
	done.catch(() => undefined);
	return { writer, done, stream };
}

function result(message: AssistantMessage, text = "actual file body"): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (!call || call.type !== "toolCall") throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

async function parked(options: Partial<AgyHostOptions> = {}, stepOptions: Parameters<typeof step>[4] = {}) {
	const state = await fixture(options, stepOptions.selectedModel ? [stepOptions.selectedModel.id] : undefined);
	const messages = [user("read a.txt")];
	const first = step(state.host, messages, {}, undefined, stepOptions);
	const fake = await state.started.next();
	const prompt = await fake.prompts.next();
	fake.text("Reading now.");
	const output = fake.call();
	await first.done;
	return { ...state, fake, prompt, output, messages: [...messages, first.writer.output], first };
}

async function seedStore(dir: string, id: string, body: string): Promise<Database> {
	const store = conversationStorePath(dir, id);
	await mkdir(path.dirname(store), { recursive: true });
	const db = new Database(store);
	cleanup.push(async () => {
		db.close();
	});
	db.run("PRAGMA journal_mode = WAL");
	for (const table of ["steps", "gen_metadata", "executor_metadata", "parent_references"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, body TEXT)`);
		db.run(`INSERT INTO ${table} VALUES (0, ?)`, [body]);
	}
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	return db;
}

function textOf(blocks: ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

describe("AgyHost stateful steps", () => {
	it("visibly warns when a fresh replay omits history", async () => {
		const state = await fixture();
		const old = new StepWriter(model, new AssistantMessageEventStream());
		old.text("x".repeat(170_000));
		const run = step(state.host, [user("old"), old.output, user("live")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		expect(run.writer.output.content).toContainEqual({
			type: "text",
			text: expect.stringContaining("checkpoint replay omitted earlier conversation history"),
		});
		expect(textOf(prompt.request.prompt)).toContain("Checkpoint replay shortened");
		fake.text("Continuing.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
	});

	it.each([false, true])("rejects an ACP end without usable model output (replay shortened: %s)", async shortened => {
		const state = await fixture();
		const messages: Message[] = [];
		if (shortened) {
			const old = new StepWriter(model, new AssistantMessageEventStream());
			old.text("x".repeat(170_000));
			messages.push(user("old"), old.output);
		}
		const run = step(state.host, [...messages, user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		prompt.response.resolve({ stopReason: "end_turn" });
		await expect(run.done).rejects.toThrow("without a usable response");
		expect(fake.closed).toBe(true);
	});
	it("selects the model and thought level agy advertises, including effort-suffixed rosters", async () => {
		const turn = async (roster: string[], efforts: (string | undefined)[]) => {
			const state = await fixture({}, roster);
			let messages: Message[] = [];
			let fake: FakeAgy | undefined;
			for (const reasoning of efforts) {
				messages = [...messages, user("hello")];
				const run = step(state.host, messages, {}, undefined, { reasoning });
				fake ??= await state.started.next();
				const ended = run.done.then(() => Promise.reject(new Error("step ended without prompting")));
				const prompt = await Promise.race([fake.prompts.next(), ended]);
				fake.text("Done.");
				prompt.response.resolve({ stopReason: "end_turn" });
				await run.done;
				messages = [...messages, run.writer.output];
			}
			return fake!.configurations;
		};
		expect(await turn([model.id], ["high", "medium"])).toEqual([
			`model:${model.id}`,
			"thought_level:high",
			"thought_level:medium",
		]);
		const suffixed = ["low", "medium", "high"].map(level => `${model.id}-${level}`);
		// No effort, or one the roster lacks (`xhigh`), takes the model's default level.
		expect(await turn(suffixed, ["high", "xhigh", "low", undefined])).toEqual([
			`model:${model.id}-high`,
			`model:${model.id}-medium`,
			`model:${model.id}-low`,
			`model:${model.id}-medium`,
		]);
	});
	it("publishes host tools with mixed-type unions without collapsing their properties", async () => {
		// Shape of a typed `yield`: section variants make `data` an object|string union,
		// which the CCA pipeline could only replace with an empty-object fallback (#19502).
		const yieldTool: Tool = {
			name: "yield",
			description: "Submit result",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					type: { anyOf: [{ type: "string" }, { type: "array", minItems: 1, items: { type: "string" } }] },
					data: {
						anyOf: [
							{ type: "object", properties: { status: { enum: ["ok", "fail"], type: "string" } } },
							{ enum: ["ok", "fail"], type: "string" },
						],
					},
					error: { type: "string" },
				},
				required: [],
			},
		};
		const state = await fixture();
		step(state.host, [user("finish")], { tools: [yieldTool] });
		const fake = await state.started.next();
		const [published] = fake.options.tools;
		const props = published.inputSchema.properties;
		expect(props && typeof props === "object" ? Object.keys(props) : []).toEqual(["type", "data", "error"]);
		expect(published.inputSchema).toMatchObject({
			additionalProperties: false,
			properties: { data: { anyOf: [{ type: "object" }, { type: "string" }] } },
		});
	});
	it("parks and resumes multiple serial tool steps under exactly one ACP prompt", async () => {
		const state = await parked();
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		await Promise.resolve();
		expect(released).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		const second = step(state.host, [...state.messages, result(state.first.writer.output)]);
		expect(await state.output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
		state.fake.text("Next file.");
		const nextOutput = state.fake.call("read", { path: "b.txt" });
		await second.done;
		const third = step(state.host, [
			...state.messages,
			result(state.first.writer.output),
			second.writer.output,
			result(second.writer.output, "second body"),
		]);
		await nextOutput;
		state.fake.text("Finished.");
		state.prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 },
		});
		await third.done;
		expect(state.fake.promptHistory).toHaveLength(1);
		expect(third.writer.output.content).toEqual([{ type: "text", text: "Finished." }]);
		expect(state.host.hasPendingTurn).toBe(false);
	});

	for (const suffixed of [false, true]) {
		it(`updates effort in place while a warm ${suffixed ? "effort-suffixed" : "bare-model"} ACP tool call is parked`, async () => {
			const roster = suffixed ? ["medium", "high", "xhigh"].map(level => `${model.id}-${level}`) : [model.id];
			const state = await fixture({}, roster);
			const messages = [user("read a.txt")];
			const first = step(state.host, messages, {}, undefined, { reasoning: "medium" });
			const fake = await state.started.next();
			const prompt = await fake.prompts.next();
			const conversationId = state.host.conversationId;
			const lifecycle: string[] = [];
			const cancel = fake.connection.cancel;
			const close = fake.connection.closeSession;
			fake.connection.cancel = async params => {
				lifecycle.push("cancel");
				return cancel(params);
			};
			fake.connection.closeSession = async params => {
				lifecycle.push("close");
				return close(params);
			};
			fake.text("Reading now.");
			const output = fake.call();
			await first.done;

			const next = step(
				state.host,
				[...messages, first.writer.output, result(first.writer.output)],
				{},
				undefined,
				{ reasoning: "xhigh" },
			);
			expect(await output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
			expect(fake.configurations.at(-1)).toBe(suffixed ? `model:${model.id}-xhigh` : "thought_level:xhigh");
			expect(state.host.conversationId).toBe(conversationId);
			expect(fake.created).toEqual([conversationId!]);
			expect(fake.promptHistory).toHaveLength(1);
			expect(lifecycle).toEqual([]);
			expect(state.instances).toHaveLength(1);
			fake.text("Finished at the new effort.");
			prompt.response.resolve({ stopReason: "end_turn" });
			await next.done;
			expect(next.writer.output.content).toEqual([{ type: "text", text: "Finished at the new effort." }]);
		});
	}

	it("accepts steering before returning the held tool result and ignores the old prompt end", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		const next = step(state.host, [
			...state.messages, user("peer interjection"), result(state.first.writer.output), user("also check b.txt"),
		]);
		const steer = await state.fake.prompts.next();
		expect(released).toBe(false);
		expect(next.writer.done).toBe(false);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await state.output;
		expect(steer.request.prompt).toEqual([
			{ type: "text", text: "peer interjection" },
			{ type: "text", text: "also check b.txt" },
		]);
		state.fake.text("Steered response.");
		steer.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(next.writer.output.content).toEqual([{ type: "text", text: "Steered response." }]);
	});

	it("steers parked MCP images and links mixed and image-only MCP replies to their prompt envelopes", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		const firstImage = { type: "image" as const, data: "c21hbGw=", mimeType: "image/jpeg" };
		const firstCall = state.first.writer.output.content.find(block => block.type === "toolCall");
		if (!firstCall || firstCall.type !== "toolCall") throw new Error("Expected first tool call");
		const firstResult: ToolResultMessage = {
			...result(state.first.writer.output, "Read image file [image/jpeg]"),
			content: [{ type: "text", text: "Read image file [image/jpeg]" }, firstImage],
		};
		const second = step(state.host, [...state.messages, firstResult]);
		const imageSteer = await state.fake.prompts.next();
		expect(released).toBe(false);
		expect(imageSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(firstCall.id)} name="read">` },
			firstImage,
			{ type: "text", text: "</tool_result>" },
		]);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		expect(await state.output).toEqual({
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(firstCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		state.fake.text("Checking second image.");
		const secondOutput = state.fake.call("read", { path: "b.png" });
		await second.done;

		const secondImage = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const secondCall = second.writer.output.content.find(block => block.type === "toolCall");
		if (!secondCall || secondCall.type !== "toolCall") throw new Error("Expected second tool call");
		const imageOnlyResult: ToolResultMessage = {
			...result(second.writer.output),
			content: [secondImage],
		};
		const third = step(state.host, [
			...state.messages,
			firstResult,
			second.writer.output,
			imageOnlyResult,
			user("compare both"),
		]);
		const combinedSteer = await state.fake.prompts.next();
		imageSteer.response.resolve({ stopReason: "end_turn" });
		expect(await secondOutput).toEqual({
			content: [
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(secondCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		expect(combinedSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(secondCall.id)} name="read">` },
			secondImage,
			{ type: "text", text: "</tool_result>" },
			{ type: "text", text: "compare both" },
		]);
		state.fake.text("Both show benches.");
		combinedSteer.response.resolve({ stopReason: "end_turn" });
		await third.done;
		expect(third.writer.output.content).toEqual([{ type: "text", text: "Both show benches." }]);
	});

	for (const withLedger of [true, false]) {
		it(`drains a deadline-held tool call with ${withLedger ? "a reported" : "an unreported"} cancellation ledger`, async () => {
			const receipts: Array<AssistantMessage["usage"] | undefined> = [];
			const successorReceipts: typeof receipts = [];
			const state = await parked(
				{ holdLimitMs: 20, cancelTimeoutMs: 300 },
				{ selectedModel: neon, onCancelledPrompt: usage => receipts.push(usage) },
			);
			state.fake.cancelMode = "hold";
			let released = false;
			void state.output.then(() => {
				released = true;
			});
			state.clock.fire(20);
			await state.fake.cancellations.next();
			expect(released).toBe(false);
			const next = step(
				state.host,
				[...state.messages, result(state.first.writer.output, "late actual body")],
				{},
				undefined,
				{ selectedModel: neon, onCancelledPrompt: usage => successorReceipts.push(usage) },
			);
			await Promise.resolve();
			expect(state.fake.promptHistory).toHaveLength(1);
			state.prompt.response.resolve({
				stopReason: "cancelled",
				usage: withLedger
					? { inputTokens: 400, cachedReadTokens: 12_000, outputTokens: 120, thoughtTokens: 20, totalTokens: 12_520 }
					: null,
			});
			expect((await state.output).isError).toBe(true);
			const late = await state.fake.prompts.next();
			expect(textOf(late.request.prompt)).toContain("late actual body");
			// The tool step is already published and the continuation is not billed for this receipt.
			expect(state.first.writer.output.usage.totalTokens).toBe(0);
			expect(next.writer.output.usage.totalTokens).toBe(0);
			state.fake.text("Late result received.");
			late.response.resolve({ stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } });
			await next.done;
			expect(next.writer.output.usage.totalTokens).toBe(100);
			expect(successorReceipts).toEqual([]);
			if (withLedger) {
				expect(receipts).toEqual([expect.objectContaining({
					input: 400, cacheRead: 12_000, output: 120, reasoningTokens: 20, totalTokens: 12_520,
				})]);
				expect(receipts[0]!.cost.total).toBeCloseTo(0.0048, 12);
			} else {
				expect(receipts).toEqual([undefined]);
			}
		});
	}

	it("kills a turn when cancellation is not acknowledged, then reseeds instead of resuming it", async () => {
		const state = await parked({ holdLimitMs: 10, cancelTimeoutMs: 15 });
		state.fake.cancelMode = "hold";
		state.clock.fire(10);
		await state.fake.cancellations.next();
		state.clock.fire(15);
		await state.fake.exited;
		expect(state.fake.closed).toBe(true);
		expect((await state.output).isError).toBe(true);
		const next = step(state.host, [...state.messages, result(state.first.writer.output, "result survives reseed")]);
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("result survives reseed");
		restarted.text("Result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("does not treat an end_turn response as successful cancellation", async () => {
		const state = await parked({ holdLimitMs: 10, cancelTimeoutMs: 100 });
		state.fake.cancelMode = "hold";
		state.clock.fire(10);
		await state.fake.cancellations.next();
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await state.fake.exited;
		expect(state.fake.closed).toBe(true);
		expect((await state.output).isError).toBe(true);
	});

	it("cancels and reseeds an edited assistant prefix instead of silently reusing history", async () => {
		const state = await parked();
		const edited = {
			...state.first.writer.output,
			content: state.first.writer.output.content.map(block =>
				block.type === "text" ? { ...block, text: "Edited text" } : block,
			),
		};
		const next = step(state.host, [state.messages[0]!, edited, result(edited)]);
		await state.fake.cancellations.next();
		const prompt = await state.fake.prompts.next();
		expect((await state.output).isError).toBe(true);
		expect(state.fake.created).toHaveLength(2);
		expect(textOf(prompt.request.prompt)).toContain("Edited text");
		state.fake.text("Edited history received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("restarts on tool-set changes and carries the actual result and historical images into the reseed", async () => {
		const state = await parked();
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const toolResult = result(state.first.writer.output);
		toolResult.content.push(image);
		const next = step(state.host, [...state.messages, toolResult], {
			tools: [...tools, { name: "write", description: "Write", parameters: type({ text: "string" }) }],
		});
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(state.fake.closed).toBe(true);
		expect(restarted.options.tools).toHaveLength(2);
		expect(prompt.request.prompt).toContainEqual(image);
		restarted.text("Image received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("reloads completed conversation state on a tool-set change without leaking replay chunks", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");
		const second = step(state.host, [user("hello"), first.writer.output, user("continue")], { tools: [] });
		const restarted = await state.started.next();
		const continuation = await restarted.prompts.next();
		expect(restarted.loads).toEqual([id]);
		expect(continuation.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		expect(second.writer.output.content).toEqual([]);
		restarted.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("ignores post-terminal updates while the next step is still being configured", async () => {
		const state = await fixture();
		const first = step(state.host, [user("first")]);
		const fake = await state.started.next();
		const initial = await fake.prompts.next();
		fake.text("First answer.");
		initial.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const next = step(state.host, [user("first"), first.writer.output, user("second")]);
		fake.text("late text from the old turn");
		const prompt = await fake.prompts.next();
		expect(next.writer.output.content).toEqual([]);
		fake.text("Second answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(first.writer.output.content).toEqual([{ type: "text", text: "First answer." }]);
	});
	it("reseeds the supplied transcript when a native session load rejects", async () => {
		const state = await fixture();
		const first = step(state.host, [user("remember image")]);
		const fake = await state.started.next();
		const initial = await fake.prompts.next();
		fake.text("Remembered.");
		initial.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(state.host, [user("remember image"), first.writer.output, user("continue")], { tools: [] });
		const reloader = await state.started.next();
		reloader.failLoad = true;
		const reseeded = await state.started.next();
		const prompt = await reseeded.prompts.next();
		expect(reloader.closed).toBe(true);
		expect(second.writer.output.content).toContainEqual({
			type: "text",
			text: expect.stringContaining("could not load its native checkpoint; using degraded replay"),
		});
		expect(textOf(prompt.request.prompt)).toContain("Remembered.");
		reseeded.text("Continued from replay.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});
	it("cancels a parked turn before restarting for a rotated credential version", async () => {
		const state = await parked();
		state.fake.cancelMode = "hold";
		const next = step(state.host, [...state.messages, result(state.first.writer.output)], {}, undefined, {
			credentialVersion: "new-version",
		});
		await state.fake.cancellations.next();
		expect(state.instances).toHaveLength(1);
		state.fake.acknowledgeCancel();
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("actual file body");
		expect(state.fake.closed).toBe(true);
		restarted.text("Done after credential rotation.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("defers a mid-turn OAuth refresh to the turn boundary while the parked grant is unexpired", async () => {
		const hour = Date.now() + 3_600_000;
		const grant = { credentialVersion: "v1", credentialExpiresAt: hour };
		const refreshed = { ...grant, credentialVersion: "v2", credentialExpiresAt: hour + 3_300_000 };
		const state = await parked({}, grant);
		const continued = [...state.messages, result(state.first.writer.output)];
		const resumed = step(state.host, continued, {}, undefined, refreshed);
		// The parked tool call is released on the same process: no cancel, restart or replay.
		expect(await state.output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
		expect(state.instances).toHaveLength(1);
		expect(state.fake.closed).toBe(false);
		expect(state.fake.promptHistory).toHaveLength(1);
		state.fake.text("Done within the turn.");
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
		expect(resumed.writer.output.content).toEqual([{ type: "text", text: "Done within the turn." }]);
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");

		// The next turn restarts agy on the refreshed grant and reloads the conversation.
		const next = step(state.host, [...continued, resumed.writer.output, user("next")], {}, undefined, refreshed);
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(state.fake.closed).toBe(true);
		expect(restarted.loads).toEqual([id]);
		expect(prompt.request.prompt).toEqual([{ type: "text", text: "next" }]);
		restarted.text("Next turn.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it.each([
		["the parked grant is about to expire", { credentialExpiresAt: Date.now() + 30_000 }],
		["the parked grant expiry is unknown", { credentialExpiresAt: undefined }],
	])("restarts a parked turn immediately for a rotated credential when %s", async (_, held) => {
		const grant = { credentialVersion: "v1", ...held };
		const state = await parked({}, grant);
		const resumed = step(state.host, [...state.messages, result(state.first.writer.output)], {}, undefined, {
			...grant,
			credentialVersion: "v2",
			credentialExpiresAt: Date.now() + 3_600_000,
		});
		await state.fake.cancellations.next();
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(state.fake.closed).toBe(true);
		expect(textOf(prompt.request.prompt)).toContain("actual file body");
		restarted.text("Replayed.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("keeps 45 parked steps on ACP, then recovers a rotated credential without a false checkpoint", async () => {
		const state = await fixture();
		const task = "Implement receipts without replacing the legacy source";
		const messages: Message[] = [user(task)];
		let run = step(state.host, messages);
		const fake = await state.started.next();
		await fake.prompts.next();
		// Simulate a readable store that has not committed the parked tool calls.
		await seedStore(state.dir, fake.currentId, "stale native prefix");
		let reply = fake.call();
		for (let index = 0; index < 45; index++) {
			await run.done;
			const { output } = run.writer;
			expect(output.stopReason).toBe("toolUse");
			const payload = output.providerPayload;
			if (payload?.type !== "antigravityCli") throw new Error("Missing Antigravity ledger payload");
			expect(payload.checkpoint).toBeUndefined();
			messages.push(output, result(output, `RESULT-${index} ${"x".repeat(4_000)}`));
			if (index === 44) break;
			run = step(state.host, messages);
			await reply;
			reply = fake.call();
		}
		expect(fake.promptHistory).toHaveLength(1);
		expect(state.instances).toHaveLength(1);
		const next = step(state.host, messages, {}, undefined, {
			credentialVersion: "rotated",
			sessionFile: "/sessions/full.jsonl",
		});
		const restarted = await state.started.next();
		const { request, response } = await restarted.prompts.next();
		expect(fake.closed).toBe(true);
		expect(restarted.loads).toEqual([]);
		expect(Buffer.byteLength(JSON.stringify(request.prompt))).toBeLessThanOrEqual(160_000 - 1_024);
		expect(textOf(request.prompt)).toContain(task);
		expect(textOf(request.prompt)).toContain(`RESULT-44 ${"x".repeat(4_000)}`);
		expect(textOf(request.prompt)).toContain("Earlier middle turns");
		restarted.text("Continued.");
		response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it.each([true, false])("preserves the real task on shortened replay (checkpoint valid: %s)", async valid => {
		const state = await fixture();
		const task = "Initial task to preserve on either recovery path";
		const first = step(state.host, [user(task)]);
		const fake = await state.started.next();
		const firstPrompt = await fake.prompts.next();
		const sourceId = fake.currentId;
		const db = await seedStore(state.dir, sourceId, task);
		fake.text("I have the assignment.");
		firstPrompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		if (!valid) db.run("UPDATE steps SET body = 'mismatched prefix'");

		const old = new StepWriter(model, new AssistantMessageEventStream());
		old.text("x".repeat(170_000));
		const recent = new StepWriter(model, new AssistantMessageEventStream());
		recent.text("NEWEST ANSWER");
		const branch = step(state.host, [
			user(task), first.writer.output, user("FIRST SUFFIX STEER"), old.output,
			user("NEWEST QUESTION"), recent.output, user("LIVE INPUT"),
		]);
		const { request, response } = await fake.prompts.next();
		const text = textOf(request.prompt);
		expect(Buffer.byteLength(JSON.stringify(request.prompt))).toBeLessThanOrEqual(160_000 - 1_024);
		expect(text).toContain("Earlier middle turns");
		expect(text).not.toContain("FIRST SUFFIX STEER");
		expect(text).toContain("NEWEST ANSWER");
		expect(text).toEndWith("LIVE INPUT");
		const visible = branch.writer.output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		expect(visible).toContain("checkpoint replay omitted earlier conversation history");
		if (valid) {
			expect(visible).not.toContain("using degraded replay");
			const forkId = request.sessionId;
			expect(forkId).not.toBe(sourceId);
			expect(fake.loads).toEqual([forkId]);
			expect(text).not.toContain(task);
			const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
			try {
				expect(fork.query("SELECT body FROM steps").get()).toEqual({ body: task });
			} finally {
				fork.close();
			}
		} else {
			expect(visible).toContain("could not load its native checkpoint; using degraded replay");
			expect(fake.loads).toEqual([]);
			expect(fake.created).toHaveLength(2);
			expect(text).toContain(task);
			expect(text.indexOf(task)).toBeLessThan(text.indexOf("Earlier middle turns"));
		}
		fake.text("Recovered.");
		response.resolve({ stopReason: "end_turn" });
		await branch.done;
	});

	it("forks a matching completed checkpoint on rollback and leaves its source history intact", async () => {
		const state = await fixture();
		const first = step(state.host, [user("remember 41")]);
		const fake = await state.started.next();
		const firstPrompt = await fake.prompts.next();
		const sourceId = fake.currentId;
		const db = await seedStore(state.dir, sourceId, "41");
		fake.text("Remembered 41.");
		firstPrompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		expect(first.writer.output.providerPayload?.type).toBe("antigravityCli");
		const second = step(state.host, [user("remember 41"), first.writer.output, user("overwrite 77")]);
		const secondPrompt = await fake.prompts.next();
		for (const table of ["steps", "gen_metadata", "executor_metadata", "parent_references"])
			db.run(`INSERT INTO ${table} VALUES (1, '77')`);
		fake.text("Remembered 77.");
		secondPrompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
		const branch = step(state.host, [user("remember 41"), first.writer.output, user("what was the first number?")]);
		const branchPrompt = await fake.prompts.next();
		const forkId = state.host.conversationId!;
		expect(forkId).not.toBe(sourceId);
		expect(fake.loads).toEqual([forkId]);
		expect(branch.writer.output.content).toEqual([]);
		expect(branchPrompt.request.prompt).toEqual([{ type: "text", text: "what was the first number?" }]);
		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT body FROM steps ORDER BY idx").all()).toEqual([{ body: "41" }]);
			expect(db.query("SELECT body FROM steps ORDER BY idx").all()).toEqual([{ body: "41" }, { body: "77" }]);
		} finally {
			fork.close();
		}
		fake.text("41");
		branchPrompt.response.resolve({ stopReason: "end_turn" });
		await branch.done;
	});

	it("stops and settles pending tools when a steering prompt rejects", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		const next = step(state.host, [...state.messages, result(state.first.writer.output), user("steer")]);
		const steer = await state.fake.prompts.next();
		steer.response.reject(new Error("prompt rejected"));
		await expect(next.done).rejects.toThrow("prompt rejected");
		expect((await state.output).isError).toBe(true);
		expect(state.fake.closed).toBe(true);
	});

	it("aborts setup promptly even when the pending configuration never settles", async () => {
		const state = await fixture();
		const abort = new AbortController();
		const run = step(state.host, [user("hi")], {}, abort.signal);
		const fake = await state.started.next();
		fake.configureGate = Promise.withResolvers<void>().promise;
		abort.abort();
		await expect(run.done).rejects.toThrow("aborted");
		expect(fake.closed).toBe(true);
	});

	it("aborts during steering without waiting for either ACP prompt", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		const abort = new AbortController();
		const next = step(
			state.host,
			[...state.messages, result(state.first.writer.output), user("steer")],
			{},
			abort.signal,
		);
		await state.fake.prompts.next();
		abort.abort();
		await expect(next.done).rejects.toThrow("aborted");
		expect((await state.output).isError).toBe(true);
		expect(state.fake.closed).toBe(true);
	});

	it("settles a parked tool and active step on process exit", async () => {
		const state = await parked();
		state.fake.exit.resolve(23);
		await state.output;
		expect(state.fake.closed).toBe(true);
		const next = step(state.host, [...state.messages, result(state.first.writer.output)]);
		const restarted = await state.started.next();
		await restarted.prompts.next();
		restarted.exit.resolve(24);
		await expect(next.done).rejects.toThrow("exited with code 24");
	});

	it("never emits unknown, foreign or unannounced tool calls", async () => {
		for (const kind of ["unknown", "foreign", "unannounced"] as const) {
			const state = await fixture();
			const run = step(state.host, [user("read")]);
			const fake = await state.started.next();
			await fake.prompts.next();
			const call =
				kind === "unannounced"
					? fake.options.onCall("read", { path: "a" }, fake.currentId)
					: fake.call(
							kind === "unknown" ? "missing" : "read",
							{ path: "a" },
							kind === "foreign" ? crypto.randomUUID() : fake.currentId,
						);
			if (kind === "unannounced" || kind === "foreign") state.clock.fire(30);
			expect((await call).isError).toBe(true);
			await expect(run.done).rejects.toThrow();
			expect(run.writer.output.content.some(block => block.type === "toolCall")).toBe(false);
			expect(fake.closed).toBe(true);
		}
	});

	it("returns invalid tool arguments to the model and parks a corrected call", async () => {
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		const [diagnostic, schema] = text.split("Expected schema: ");
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(diagnostic).toContain("read");
		expect(diagnostic).toContain("path: expected string, received integer");
		expect(schema).toBe(JSON.stringify(advertised));
		expect(state.host.hasPendingTurn).toBe(true);
		const corrected = fake.call("read", { path: "a" });
		let released = false;
		void corrected.then(() => {
			released = true;
		});
		await run.done;
		expect(released).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		expect((await corrected).isError).toBe(true);
	});

	it("returns the expected schema when a required argument is missing", async () => {
		const fileTool: Tool = {
			name: "read",
			description: "Read a file",
			parameters: type({ file_path: "string" }),
		};
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")], { tools: [fileTool] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = textOf(output.content);
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(text).toContain("file_path: is required");
		expect(text).toContain("Expected schema: ");
		expect(text).toContain(JSON.stringify(advertised));
		expect(run.writer.output.content.some(block => block.type === "toolCall")).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds a large invalid-arguments diagnostic and keeps the turn active", async () => {
		const keys = Array.from({ length: 200 }, (_, index) => `key${index}`);
		const wide: Tool = {
			name: "wide",
			description: "Wide schema",
			parameters: type(Object.fromEntries(keys.map(key => [key, "string"]))),
		};
		const state = await fixture();
		const run = step(state.host, [user("wide")], { tools: [wide] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("wide", {}, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text.length).toBeLessThanOrEqual(16_387);
		expect(text).toContain("more");
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds long diagnostic paths without dropping the expected schema", () => {
		const message = describeToolArguments(
			{
				name: "read",
				description: "Read",
				inputSchema: {
					type: "object",
					properties: {},
					additionalProperties: false,
				},
			},
			{ ["x".repeat(17_000)]: 1 },
		);
		expect(message).toContain("Expected schema:");
		expect(message.length).toBeLessThanOrEqual(16_387);
	});

	it("close clears pending calls and deadline timers without a later cancel", async () => {
		const state = await parked({ holdLimitMs: 10 });
		state.host.close();
		expect((await state.output).isError).toBe(true);
		state.clock.fire(10);
		expect(state.clock.timers.size).toBe(0);
		expect(state.fake.closed).toBe(true);
		expect(state.host.hasPendingTurn).toBe(false);
	});

	it("closes a transport that arrives after an abort during startup", async () => {
		const gate = Promise.withResolvers<AgyTransport>();
		let startup: AgyTransportOptions | undefined;
		const started = Promise.withResolvers<void>();
		const state = await fixture({
			startTransport: options => {
				startup = options;
				started.resolve();
				return gate.promise;
			},
		});
		const abort = new AbortController();
		const first = step(state.host, [user("hi")], {}, abort.signal);
		await started.promise;
		abort.abort();
		await expect(first.done).rejects.toThrow("aborted");
		if (!startup) throw new Error("Missing transport options");
		const late = new FakeAgy(startup);
		gate.resolve(late);
		await late.exited;
		expect(late.closed).toBe(true);
	});

	it("times out setup without leaking the old transport", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hi")]);
		const fake = await state.started.next();
		const gate = Promise.withResolvers<void>();
		fake.configureGate = gate.promise;
		const configuring = Promise.withResolvers<void>();
		const configure = fake.connection.setSessionConfigOption;
		fake.connection.setSessionConfigOption = params => {
			configuring.resolve();
			return configure(params);
		};
		await configuring.promise;
		state.clock.fire(500);
		await expect(first.done).rejects.toThrow("setup timed out");
		expect(fake.closed).toBe(true);
		gate.resolve();
	});

	it("prices Neon's uncached input, thinking-inclusive output and cached reads at the flat API rates", () => {
		const writer = new StepWriter(neon, new AssistantMessageEventStream());
		// Captured agy 1.5.12 whole-turn usage from a multi-request tool turn.
		writer.usage(90_000, {
			inputTokens: 192_984,
			outputTokens: 50_553,
			cachedReadTokens: 1_559_852,
			cachedWriteTokens: 0,
			thoughtTokens: 39_843,
			totalTokens: 1_803_389,
		});
		const { usage } = writer.output;
		expect(usage.input).toBe(192_984);
		expect(usage.cacheRead).toBe(1_559_852);
		expect(usage.output).toBe(50_553);
		expect(usage.reasoningTokens).toBe(39_843);
		expect(usage.totalTokens).toBe(1_803_389);
		expect(usage.contextTokens).toBe(90_000);
		expect(usage.cost.input).toBeCloseTo(0.578952, 12);
		expect(usage.cost.output).toBeCloseTo(0.758295, 12);
		expect(usage.cost.cacheRead).toBeCloseTo(0.2339778, 12);
		expect(usage.cost.cacheWrite).toBe(0);
		expect(usage.cost.total).toBeCloseTo(1.5712248, 12);
	});

	it("uses the selected custom token rates instead of applying Neon's default card again", () => {
		const writer = new StepWriter(
			{ ...neon, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 3 } },
			new AssistantMessageEventStream(),
		);
		writer.usage(1_500, {
			inputTokens: 500,
			outputTokens: 200,
			cachedReadTokens: 700,
			cachedWriteTokens: 100,
			totalTokens: 1_500,
		});
		expect(writer.output.usage.cacheWrite).toBe(100);
		expect(writer.output.usage.cost.cacheWrite).toBeCloseTo(0.0003, 12);
		expect(writer.output.usage.cost.total).toBeCloseTo(0.0012, 12);
	});
	it("keeps completed stream output immutable and emits exactly one terminal event", () => {
		const stream = new AssistantMessageEventStream();
		const writer = new StepWriter(model, stream);
		writer.thinking("reasoning");
		writer.text("answer");
		writer.finish("stop", { type: "antigravityCli", conversationId: crypto.randomUUID(), digest: "a".repeat(64) });
		const snapshot = JSON.stringify(writer.output);
		writer.text("late");
		writer.thinking("late");
		writer.estimateContext(999);
		writer.usage(999, { inputTokens: 102, outputTokens: 10, totalTokens: 112 });
		writer.fail({ stopReason: "error", message: "late failure", status: 500, id: 500 });
		expect(JSON.stringify(writer.output)).toBe(snapshot);
		expect(stream.queue.map(event => event.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
	});
	it("rejects concurrent steps while the first request is still starting", async () => {
		const state = await fixture();
		const first = step(state.host, [user("first")]);
		const second = step(state.host, [user("second")]);
		await expect(second.done).rejects.toThrow("already running");
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
	});
});

describe("AgyHost quota retry notices", () => {
	async function quotaFailure(notify: (fake: FakeAgy, text: string) => void, notice: string) {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		notify(fake, notice);
		// agy keeps retrying until cancelled; later notices must not reach the transcript either.
		fake.text("⚠ API error (attempt 2): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.");
		const error: unknown = await run.done.then(
			() => undefined,
			cause => cause,
		);
		return { fake, run, error };
	}

	for (const [kind, notify] of [
		["message", (fake: FakeAgy, text: string) => fake.text(text)],
		["thought", (fake: FakeAgy, text: string) => fake.thought(text)],
	] as const) {
		it(`cancels the turn and fails with a 429 when a ${kind} chunk reports quota exhaustion`, async () => {
			const { fake, run, error } = await quotaFailure(
				notify,
				"⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
			);
			await fake.cancellations.next();
			const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
			expect(result.status).toBe(429);
			expect(result.message).toContain("RESOURCE_EXHAUSTED (code 429)");
			expect(AIError.isUsageLimitOutcome(result.status, result.message)).toBe(true);
			expect(run.writer.output.content).toEqual([]);
			expect(fake.closed).toBe(true);
		});

		it(`detects a quota notice split across ${kind} chunks`, async () => {
			const { fake, run, error } = await quotaFailure((fake, text) => {
				for (const chunk of text.split("|")) notify(fake, chunk);
			}, "⚠ API |error (attempt 1): |RESOURCE_|EXHAUSTED (code 429): Resource has been exhausted.");
			await fake.cancellations.next();
			const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
			expect(result.status).toBe(429);
			expect(result.message).toContain("RESOURCE_EXHAUSTED (code 429)");
			expect(run.writer.output.content).toEqual([]);
		});
	}

	it("streams lines before a split notice and still fails with a 429", async () => {
		const { fake, run, error } = await quotaFailure((fake, text) => {
			for (const chunk of text.split("|")) fake.text(chunk);
		}, "Working on it.\n⚠ API error (attempt 1): |RESOURCE_EXHAUSTED (code 429): quota.");
		await fake.cancellations.next();
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(result.status).toBe(429);
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Working on it.\n" }]);
	});

	it("carries agy's reset window as a retry hint for the credential block", async () => {
		const { error } = await quotaFailure(
			(fake, text) => fake.text(text),
			"\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h40m0s.",
		);
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(extractProviderRetryHint(model.provider, result.message)).toBe((3 * 60 + 40) * 60_000);
	});

	it("keeps prose about API errors and quota codes as visible text", async () => {
		const state = await fixture();
		const run = step(state.host, [user("explain the error")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const prose = [
			"An API error (attempt 3): RESOURCE_EXHAUSTED means the quota ran out.",
			"\nRetry when you see code 429.",
			"\nAPI error (attempt 1): UNAVAILABLE ",
			"(code 503): try again.",
			"\nAPI",
			" errors are rare.",
		];
		for (const chunk of prose) fake.text(chunk);
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toEqual([{ type: "text", text: prose.join("") }]);
		expect(fake.closed).toBe(false);
	});

	it("grows context across silent toolUse steps and bills the turn once from its response.usage", async () => {
		const state = await parked();
		const firstUsage = state.first.writer.output.usage;
		expect(firstUsage.contextTokens).toBeGreaterThan(0);
		// The ACP prompt's final ledger covers every tool step: parked steps bill nothing.
		expect([firstUsage.input, firstUsage.output, firstUsage.totalTokens]).toEqual([0, 0, 0]);

		const bigResult = "file-chunk ".repeat(4_000);
		const second = step(state.host, [...state.messages, result(state.first.writer.output, bigResult)]);
		await state.output;
		state.fake.text("Checking another file.");
		const nextOutput = state.fake.call("read", { path: "b.txt" });
		await second.done;
		const secondUsage = second.writer.output.usage;
		expect(secondUsage.contextTokens).toBeGreaterThan((firstUsage.contextTokens ?? 0) + 5_000);
		expect([secondUsage.input, secondUsage.output, secondUsage.totalTokens]).toEqual([0, 0, 0]);

		const third = step(state.host, [
			...state.messages,
			result(state.first.writer.output, bigResult),
			second.writer.output,
			result(second.writer.output, "second body"),
		]);
		await nextOutput;
		state.fake.text("Done.");
		state.prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 120, cachedReadTokens: 8_000, outputTokens: 15, totalTokens: 8_135 },
		});
		await third.done;
		expect(third.writer.output.usage.input).toBe(120);
		expect(third.writer.output.usage.cacheRead).toBe(8_000);
		expect(third.writer.output.usage.output).toBe(15);
		expect(third.writer.output.usage.totalTokens).toBe(8_135);
		expect(third.writer.output.usage.contextTokens).toBeGreaterThanOrEqual(secondUsage.contextTokens ?? 0);
		// Session totals sum every assistant message: the turn counts exactly once.
		const steps = [state.first, second, third].map(run => run.writer.output.usage);
		expect(steps.reduce((sum, usage) => sum + usage.totalTokens, 0)).toBe(8_135);
		expect(steps.reduce((sum, usage) => sum + usage.output, 0)).toBe(15);
	});

	it("keeps the native size reported while reloading the conversation on a restarted process", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.usage(40_000);
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		expect(first.writer.output.usage.contextTokens).toBe(40_000);
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");
		const second = step(state.host, [user("hello"), first.writer.output, user("continue")], { tools: [] });
		const restarted = await state.started.next();
		restarted.loadUsage = 150_000;
		const continuation = await restarted.prompts.next();
		expect(restarted.loads).toEqual([id]);
		restarted.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(second.writer.output.usage.contextTokens).toBe(150_000);
	});

	it("keeps measuring the same native conversation across a reload that reports no size", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.usage(90_000);
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(state.host, [user("hello"), first.writer.output, user("continue")], { tools: [] });
		const restarted = await state.started.next();
		const continuation = await restarted.prompts.next();
		restarted.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
		// Not the small omp transcript estimate: agy's native conversation still holds ~90k.
		expect(second.writer.output.usage.contextTokens).toBeGreaterThanOrEqual(90_000);
	});

	it("records a usage_update agy sends between turns", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		fake.usage(75_000);
		const second = step(state.host, [user("hello"), first.writer.output, user("again")]);
		const next = await fake.prompts.next();
		fake.text("Again.");
		next.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(second.writer.output.usage.contextTokens).toBe(75_000);
	});

	it("advances Neon context estimates across silent tool steps but prices the final prompt ledger only once", async () => {
		const state = await fixture({}, [neon.id]);
		const messages = [user("read a.txt")];
		const neonStep = (transcript: Message[]) => step(state.host, transcript, {}, undefined, { selectedModel: neon });
		const first = neonStep(messages);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.options.onUpdate({
			sessionId: fake.currentId,
			update: { sessionUpdate: "usage_update", used: 50_000, size: 1_000_000 },
		});
		fake.text("Reading.");
		const out1 = fake.call("read", { path: "a.txt" });
		await first.done;
		expect(first.writer.output.usage.contextTokens).toBe(50_000);
		expect(first.writer.output.usage.totalTokens).toBe(0);
		expect(first.writer.output.usage.cost.total).toBe(0);

		const bigResult = "payload ".repeat(5_000);
		const second = neonStep([...messages, first.writer.output, result(first.writer.output, bigResult)]);
		await out1;
		fake.text("Reading next.");
		const out2 = fake.call("read", { path: "b.txt" });
		await second.done;
		expect(second.writer.output.usage.contextTokens).toBeGreaterThan(58_000);
		expect(second.writer.output.usage.input).toBe(0);
		expect(second.writer.output.usage.output).toBe(0);
		expect(second.writer.output.usage.cost.total).toBe(0);

		const third = neonStep([
			...messages,
			first.writer.output,
			result(first.writer.output, bigResult),
			second.writer.output,
			result(second.writer.output, "small"),
		]);
		await out2;
		fake.options.onUpdate({
			sessionId: fake.currentId,
			update: { sessionUpdate: "usage_update", used: 64_321, size: 1_000_000 },
		});
		fake.text("Complete.");
		prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 500, cachedReadTokens: 63_000, outputTokens: 821, totalTokens: 64_321 },
		});
		await third.done;
		expect(third.writer.output.usage.contextTokens).toBe(64_321);
		expect(third.writer.output.usage.input).toBe(500);
		expect(third.writer.output.usage.cacheRead).toBe(63_000);
		expect(third.writer.output.usage.output).toBe(821);
		expect(third.writer.output.usage.cost.total).toBeCloseTo(0.023265, 12);
	});

	it.each(["model", "thought_level"] as const)(
		"publishes the latest matching ACP usage update only after %s configuration succeeds",
		async lastOption => {
			const state = await fixture();
			const effort = lastOption === "thought_level" ? "high" : undefined;
			const run = step(state.host, [user("hello")], {}, undefined, { reasoning: effort });
			const fake = await state.started.next();
			const configuring = new Queue<string>();
			const gate = Promise.withResolvers<void>();
			const configure = fake.connection.setSessionConfigOption;
			fake.connection.setSessionConfigOption = async params => {
				configuring.push(params.configId);
				if (params.configId === lastOption) await gate.promise;
				return configure(params);
			};
			expect(await configuring.next()).toBe("model");
			fake.usage(41_000);
			expect(state.host.getNativeContextTokens(model.id)).toBeUndefined();
			if (effort) {
				expect(await configuring.next()).toBe("thought_level");
				fake.usage(42_000);
			}
			fake.options.onUpdate({
				sessionId: crypto.randomUUID(),
				update: { sessionUpdate: "usage_update", used: 99_000, size: 1_000_000 },
			});
			expect(state.host.getNativeContextTokens(model.id)).toBeUndefined();
			gate.resolve();
			const prompt = await fake.prompts.next();
			expect(state.host.getNativeContextTokens(model.id)).toBe(effort ? 42_000 : 41_000);
			expect(state.host.getNativeContextTokens(neon.id)).toBeUndefined();
			fake.text("Done.");
			prompt.response.resolve({ stopReason: "end_turn" });
			await run.done;
		},
	);

	it("does not expose a prompt ledger or local estimate as live Neon occupancy", async () => {
		const state = await fixture({}, [neon.id]);
		expect(state.host.getNativeContextTokens(neon.id)).toBeUndefined();
		const run = step(state.host, [user("hi")], {}, undefined, { selectedModel: neon });
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		expect(state.host.getNativeContextTokens(neon.id)).toBeUndefined();
		fake.text("Done.");
		prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 12_000, outputTokens: 300, totalTokens: 12_300 },
		});
		await run.done;
		expect(run.writer.output.usage).toMatchObject({ totalTokens: 12_300, contextTokens: 12_300 });
		expect(state.host.getNativeContextTokens(neon.id)).toBeUndefined();
	});

	it("does not price a completed Neon prompt without a provider usage ledger", async () => {
		const state = await fixture({}, [neon.id]);
		const run = step(state.host, [user("hi")], {}, undefined, { selectedModel: neon });
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.options.onUpdate({
			sessionId: fake.currentId,
			update: { sessionUpdate: "usage_update", used: 123_456, size: 1_000_000 },
		});
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn", usage: null });
		await run.done;
		expect(run.writer.output.usage.contextTokens).toBe(123_456);
		expect(run.writer.output.usage.cost.total).toBe(0);
	});
});

/**
 * KERNEL forensics: a mid-turn `Operation aborted` kills the ACP process, and a
 * later rewind, model switch or omp compaction changes the transcript the next
 * step receives. Each must continue from agy's native state when it still
 * matches, or fork the newest recorded turn end, never lose the interrupted work.
 */
describe("AgyHost across aborts, rewinds and omp rewrites", () => {
	/** One completed turn whose native store and checkpoint are recorded. */
	async function recorded() {
		const state = await fixture();
		const first = step(state.host, [user("remember 41")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const sourceId = fake.currentId;
		await seedStore(state.dir, sourceId, "41");
		fake.text("Remembered 41.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const turnEnd = first.writer.output;
		if (turnEnd.providerPayload?.type !== "antigravityCli" || !turnEnd.providerPayload.checkpoint) {
			throw new Error("Expected a recorded turn end");
		}
		return { ...state, fake, sourceId, turnEnd, head: [user("remember 41"), turnEnd] };
	}

	it("restores the last turn end after a mid-stream abort and replays the interrupted turn", async () => {
		const state = await recorded();
		state.fake.usage(90_000);
		expect(state.host.getNativeContextTokens(model.id)).toBe(90_000);
		expect(state.host.getNativeContextTokens(neon.id)).toBeUndefined();
		const abort = new AbortController();
		const interrupted = step(state.host, [...state.head, user("count to ten")], {}, abort.signal);
		await state.fake.prompts.next();
		state.fake.text("one two\n");
		abort.abort();
		await expect(interrupted.done).rejects.toThrow("aborted");
		expect(state.fake.closed).toBe(true);
		expect(state.host.getNativeContextTokens(model.id)).toBeUndefined();
		// omp keeps the partial turn as aborted; the user then continues.
		const partial: AssistantMessage = { ...interrupted.writer.output, stopReason: "aborted" };
		expect(textOf(partial.content.flatMap(block => (block.type === "text" ? [block] : [])))).toContain("one two");

		const resumed = step(state.host, [...state.head, user("count to ten"), partial, user("continue")]);
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		const forkId = state.host.conversationId!;
		expect(forkId).not.toBe(state.sourceId);
		expect(restarted.loads).toEqual([forkId]);
		expect(state.host.getNativeContextTokens(model.id)).toBeUndefined();
		restarted.options.onUpdate({
			sessionId: state.sourceId,
			update: { sessionUpdate: "usage_update", used: 80_000, size: 1_000_000 },
		});
		expect(state.host.getNativeContextTokens(model.id)).toBeUndefined();
		restarted.usage(42_000);
		expect(state.host.getNativeContextTokens(model.id)).toBe(42_000);
		const replay = textOf(prompt.request.prompt);
		expect(replay).toContain("count to ten");
		expect(replay).toContain("one two");
		expect(replay).not.toContain("Remembered 41.");
		expect(prompt.request.prompt.at(-1)).toEqual({ type: "text", text: "continue" });
		restarted.text("three four");
		prompt.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("cancels a tool parked when the user aborted, then rewinds by forking the prior turn end", async () => {
		const state = await recorded();
		const reading = step(state.host, [...state.head, user("read a.txt")]);
		await state.fake.prompts.next();
		state.fake.text("Reading.");
		const parkedCall = state.fake.call();
		await reading.done;
		// The abort lands while omp runs the tool: no agy step is active, so the call stays parked.
		const rewind = step(state.host, [...state.head, user("never mind; what was the number?")]);
		await state.fake.cancellations.next();
		expect((await parkedCall).isError).toBe(true);
		const prompt = await state.fake.prompts.next();
		const forkId = state.host.conversationId!;
		expect(forkId).not.toBe(state.sourceId);
		expect(state.fake.loads).toEqual([forkId]);
		expect(prompt.request.prompt).toEqual([{ type: "text", text: "never mind; what was the number?" }]);
		state.fake.text("41");
		prompt.response.resolve({ stopReason: "end_turn" });
		await rewind.done;
	});

	it("continues the same turn when the aborted tool's result arrives with the next input", async () => {
		const state = await parked();
		const aborted = { ...result(state.first.writer.output, "Tool execution aborted by the user"), isError: true };
		const next = step(state.host, [...state.messages, aborted, user("continue")]);
		const prompt = await state.fake.prompts.next();
		expect(prompt.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		expect(await state.output).toEqual({
			content: [{ type: "text", text: "Tool execution aborted by the user" }],
			isError: true,
		});
		expect(state.fake.created).toHaveLength(1);
		state.fake.text("Continuing.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("keeps the live conversation when omp compacts the branch head between turns", async () => {
		const state = await recorded();
		const second = step(state.host, [...state.head, user("now remember 77")]);
		const secondPrompt = await state.fake.prompts.next();
		state.fake.text("Remembered 77.");
		secondPrompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
		const compacted: Message[] = [
			{ role: "user", content: "<summary>Remembered 41.</summary>", timestamp: 0, historyRewriteAt: 1 },
			user("now remember 77"),
			second.writer.output,
			user("what are both numbers?"),
		];

		const third = step(state.host, compacted);
		const prompt = await state.fake.prompts.next();
		expect(prompt.request.prompt).toEqual([{ type: "text", text: "what are both numbers?" }]);
		expect(state.fake.created).toHaveLength(1);
		expect(state.fake.loads).toEqual([]);
		state.fake.text("41 and 77.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await third.done;
	});

	it("rewinds across a Neon to Anthropic switch by forking the agy turn end and replaying the foreign turns", async () => {
		const state = await recorded();
		const claude: AssistantMessage = {
			...state.turnEnd,
			content: [{ type: "text", text: "Claude answered while agy was idle." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			providerPayload: undefined,
		};
		const back = step(state.host, [...state.head, user("ask Claude"), claude, user("back on neon")]);
		const prompt = await state.fake.prompts.next();
		const forkId = state.host.conversationId!;
		expect(forkId).not.toBe(state.sourceId);
		expect(state.fake.loads).toEqual([forkId]);
		expect(textOf(prompt.request.prompt)).toContain("Claude answered while agy was idle.");
		expect(prompt.request.prompt.at(-1)).toEqual({ type: "text", text: "back on neon" });
		state.fake.text("Back.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await back.done;
	});
});

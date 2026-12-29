import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type AssistantMessage,
	type Context,
	Effort,
	type Model,
	type SimpleStreamOptions,
	type Usage,
} from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { isApiKeyResolver, NO_AUTH_SENTINEL, resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { withResolvedHeaders } from "@oh-my-pi/pi-ai/utils/model-headers";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import {
	assertMatchingForkDataScope,
	assertVerifiableForkDestinationRoute,
	prepareForkBatch,
	resolveForkDataScope,
} from "@oh-my-pi/pi-coding-agent/task/fork";
import { taskForkAllowedProviders, taskForkProviderDeniedReason } from "@oh-my-pi/pi-coding-agent/task/settings";
import { BatchArgsScanner, TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { TempDir } from "@oh-my-pi/pi-utils";

const baseOpenAIResponsesModel: Model<"openai-responses"> = {
	...getBundledModel("openai", "gpt-5.4"),
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 128_000,
	maxTokens: 4096,
};

const unsupportedCompletionsModel: Model<"openai-completions"> = {
	...getBundledModel("openai", "gpt-5.4"),
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 128_000,
	maxTokens: 4096,
};

const baseOpenAIMiniModel: Model<"openai-responses"> = {
	...getBundledModel("openai", "gpt-5-mini"),
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 128_000,
	maxTokens: 4096,
};

const baseCodexResponsesModel: Model<"openai-codex-responses"> = {
	...getBundledModel("openai-codex", "gpt-5.6-sol"),
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	contextWindow: 128_000,
	maxTokens: 4096,
};

const baseAntigravityNeonModel: Model<"antigravity-acp"> = {
	...baseOpenAIResponsesModel,
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	baseUrl: "https://antigravity.google",
	contextWindow: 1_048_576,
	maxTokens: 8192,
	compat: undefined,
	compatConfig: undefined,
	remoteCompaction: undefined,
};

const ORIGINAL_CREATE_SETTINGS_AWARE_STREAM_FN = settingsStream.createSettingsAwareStreamFn;

type CapturedWireParams = ReturnType<typeof buildParams>["params"] & {
	session_id?: string;
	prompt_cache_key?: string;
};

interface CapturedResponsesCall {
	sessionId: string | undefined;
	promptCacheKey: string | undefined;
	model: Model;
	systemPrompt: Context["systemPrompt"];
	messageCount: number;
	toolNames: string[];
	wireParams: CapturedWireParams;
}

function makeAssistantMessage(
	model: Model,
	content: AssistantMessage["content"],
	options: {
		stopReason?: AssistantMessage["stopReason"];
		usage?: Partial<Usage>;
		ttft?: number;
		responseId?: string;
	} = {},
): AssistantMessage {
	const input = options.usage?.input ?? 100;
	const output = options.usage?.output ?? 40;
	const cacheRead = options.usage?.cacheRead ?? 0;
	const cacheWrite = options.usage?.cacheWrite ?? 0;
	const totalTokens = options.usage?.totalTokens ?? input + output + cacheRead + cacheWrite;
	const cost = options.usage?.cost ?? {
		input: input * 0.00001,
		output: output * 0.00003,
		cacheRead: cacheRead * 0.000001,
		cacheWrite: cacheWrite * 0.000012,
		total: input * 0.00001 + output * 0.00003 + cacheRead * 0.000001 + cacheWrite * 0.000012,
	};
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: options.stopReason ?? "stop",
		responseId: options.responseId,
		ttft: options.ttft,
		timestamp: Date.now(),
		usage: {
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens,
			cost,
		},
	};
}

function emitMockStream(
	message: AssistantMessage,
	options: { delayMs?: number; signal?: AbortSignal } = {},
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(async () => {
		try {
			if (options.delayMs && options.delayMs > 0) {
				await Bun.sleep(options.delayMs);
			}
			if (options.signal?.aborted) {
				const aborted = { ...message, stopReason: "aborted" as const, content: [] };
				stream.push({ type: "error", reason: "aborted", error: aborted });
				stream.end();
				return;
			}
			stream.push({ type: "start", partial: { ...message, content: [] } });
			for (let idx = 0; idx < message.content.length; idx++) {
				const block = message.content[idx]!;
				if (block.type === "text") {
					stream.push({ type: "text_start", contentIndex: idx, partial: message });
					stream.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: message });
					stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: message });
				} else if (block.type === "toolCall") {
					stream.push({ type: "toolcall_start", contentIndex: idx, partial: message });
					stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: message });
				}
			}
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});
			stream.end();
		} catch (error) {
			const failed = {
				...message,
				stopReason: "error" as const,
				errorMessage: error instanceof Error ? error.message : String(error),
				content: [],
			};
			stream.push({ type: "error", reason: "error", error: failed });
			stream.end();
		}
	});
	return stream;
}

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

interface CapturedAnyModelCall {
	callIndex: number;
	sessionId: string | undefined;
	promptCacheKey: string | undefined;
	model: Model;
	reasoning: SimpleStreamOptions["reasoning"];
	systemPrompt: Context["systemPrompt"];
	messages: Context["messages"];
	toolNames: string[];
	headers: Record<string, string> | undefined;
	wireParams: CapturedWireParams | undefined;
}

async function createForkHarness(options: {
	settingsOverrides?: Record<string, unknown>;
	projectSettings?: Record<string, unknown>;
	model?: Model;
	toolNames?: string[];
	apiKey?: string;
	enableIrc?: boolean;
	authSetup?: (auth: AuthStorage) => Promise<void> | void;
	registrySetup?: (registry: ModelRegistry) => void;
	preloadedPreparedExtensions?: sdk.CreateAgentSessionOptions["preloadedPreparedExtensions"];
	onStreamCall: (call: {
		callIndex: number;
		model: Model;
		context: Context;
		streamOptions: SimpleStreamOptions | undefined;
		wireParams: CapturedWireParams | undefined;
		/** Key this request was sent with. */
		bearer: string | undefined;
	}) => AssistantMessage | Promise<AssistantMessage> | AssistantMessageEventStream;
}) {
	const dir = TempDir.createSync("@omp-fork-subagent-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	if (options.authSetup) {
		await options.authSetup(auth);
	} else {
		auth.keys.setRuntime("openai", options.apiKey ?? "sk-test-source-key");
	}
	const modelRegistry = new ModelRegistry(auth);
	options.registrySetup?.(modelRegistry);
	const model = options.model ?? baseOpenAIResponsesModel;
	const calls: CapturedResponsesCall[] = [];
	const allCalls: CapturedAnyModelCall[] = [];
	const sessions: AgentSession[] = [];
	let callCounter = 0;

	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		ORIGINAL_CREATE_SETTINGS_AWARE_STREAM_FN(
			settings,
			async (streamModel, context, streamOptions) => {
				const callIndex = callCounter++;
				// Mirror `streamSimpleRequest`: invoke `apiKeyResolver` and `model.resolveHeaders`
				// before calling `onPayload` so serving provenance is genuinely observed on this attempt.
				const bearer = await resolveApiKeyOnce(streamOptions?.apiKey, streamOptions?.signal);
				const resolvedModel = streamModel.resolveHeaders
					? await withResolvedHeaders(streamModel, streamOptions?.signal)
					: streamModel;
				let wireParams: CapturedWireParams | undefined;
				if (resolvedModel.api === "openai-responses") {
					wireParams = buildParams(
						resolvedModel as Model<"openai-responses">,
						context,
						{
							sessionId: streamOptions?.sessionId,
							promptCacheKey: streamOptions?.promptCacheKey,
							providerSessionState: streamOptions?.providerSessionState,
						},
						undefined,
					).params as CapturedWireParams;
					if (streamOptions?.onPayload) {
						const replaced = await streamOptions.onPayload(
							wireParams,
							resolvedModel,
							streamOptions.signal,
							undefined,
						);
						if (replaced && typeof replaced === "object") {
							wireParams = replaced as CapturedWireParams;
						}
					}
					calls.push({
						sessionId: streamOptions?.sessionId,
						promptCacheKey: streamOptions?.promptCacheKey,
						model: resolvedModel,
						systemPrompt: context.systemPrompt,
						messageCount: context.messages.length,
						toolNames: (context.tools ?? []).map(t => t.name),
						wireParams: JSON.parse(JSON.stringify(wireParams)) as CapturedWireParams,
					});
				} else if (resolvedModel.api === "openai-codex-responses" || resolvedModel.api === "anthropic-messages") {
					if (streamOptions?.onPayload) {
						const syntheticPayload =
							resolvedModel.api === "anthropic-messages"
								? {
										system: context.systemPrompt ?? [],
										tools: context.tools ?? [],
										messages: context.messages,
									}
								: {
										instructions: (context.systemPrompt ?? []).join("\n"),
										tools: context.tools ?? [],
										input: context.messages,
									};
						await streamOptions.onPayload(syntheticPayload, resolvedModel, streamOptions.signal, undefined);
					}
				}
				allCalls.push({
					callIndex,
					sessionId: streamOptions?.sessionId,
					promptCacheKey: streamOptions?.promptCacheKey,
					model: resolvedModel,
					reasoning: streamOptions?.reasoning,
					systemPrompt: context.systemPrompt,
					messages: structuredClone(context.messages),
					toolNames: (context.tools ?? []).map(t => t.name),
					headers: streamOptions?.headers ? { ...streamOptions.headers } : undefined,
					wireParams: wireParams ? (JSON.parse(JSON.stringify(wireParams)) as CapturedWireParams) : undefined,
				});
				const result = await options.onStreamCall({
					callIndex,
					model: resolvedModel,
					context,
					streamOptions,
					wireParams,
					bearer,
				});
				if (result instanceof AssistantMessageEventStream) return result;
				return emitMockStream(result, { signal: streamOptions?.signal });
			},
			slow,
		),
	);

	// Configure Settings with optional separate operator (global) vs project layers
	let settings: Settings;
	if (options.projectSettings) {
		const expandDotted = (flat: Record<string, unknown>): Record<string, unknown> => {
			const root: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(flat)) {
				const parts = key.split(".");
				let cursor = root;
				for (let i = 0; i < parts.length - 1; i++) {
					const part = parts[i]!;
					if (!cursor[part] || typeof cursor[part] !== "object" || Array.isArray(cursor[part])) {
						cursor[part] = {};
					}
					cursor = cursor[part] as Record<string, unknown>;
				}
				cursor[parts[parts.length - 1]!] = value;
			}
			return root;
		};
		const agentDir = dir.join("agent-config");
		const projectDir = dir.join("project");
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify(
				expandDotted({
					"async.enabled": false,
					"compaction.enabled": false,
					"task.batch": true,
					"task.enableLsp": false,
					"task.workerThreads": 0,
					"task.structured": false,
					"marketplace.autoUpdate": "off",
					...options.settingsOverrides,
				}),
			),
		);
		await Bun.write(
			path.join(projectDir, ".omp", "settings.json"),
			JSON.stringify(expandDotted(options.projectSettings)),
		);
		settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	} else {
		settings = Settings.isolated({
			"async.enabled": false,
			"compaction.enabled": false,
			"task.batch": true,
			"task.enableLsp": false,
			"task.workerThreads": 0,
			"task.structured": false,
			"marketplace.autoUpdate": "off",
			"task.fork.enabled": true,
			...options.settingsOverrides,
		});
	}

	const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
	const { session } = await sdk.createAgentSession({
		cwd: dir.path(),
		agentDir: dir.join("agent-dir"),
		authStorage: auth,
		modelRegistry,
		model,
		settings,
		sessionManager,
		systemPrompt: ["Parent base system prompt block."],
		toolNames: options.toolNames ?? ["read", "write", "edit", "bash", "task"],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		enableMCP: false,
		enableLsp: false,
		...(options.enableIrc !== undefined ? { enableIrc: options.enableIrc } : {}),
		...(options.preloadedPreparedExtensions
			? { preloadedPreparedExtensions: options.preloadedPreparedExtensions }
			: {}),
	});
	sessions.push(session);

	return {
		dir,
		auth,
		modelRegistry,
		settings,
		sessionManager,
		session,
		calls,
		allCalls,
		async [Symbol.asyncDispose]() {
			await Promise.all(sessions.map(s => s.dispose()));
			auth.close();
			dir[Symbol.dispose]();
		},
	};
}

describe("fork-subagent Slice 1: operator gating, speculative launch, and out-of-scope rejections", () => {
	it("fails closed when task.fork.enabled is off and prevents project settings from granting fork mode", async () => {
		// Operator disabled (false), project attempts to enable (true) -> MUST FAIL CLOSED!
		await using h = await createForkHarness({
			settingsOverrides: { "task.fork.enabled": false },
			projectSettings: { "task.fork.enabled": true },
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent reply." }]),
		});

		await h.session.prompt("Hello parent.");
		const callsBefore = h.calls.length;
		const taskTool = h.session.getToolByName("task") as TaskTool;
		expect(taskTool).toBeDefined();

		// Wire schema must NOT advertise `fork` when disabled
		expect(JSON.stringify(taskTool.parameters.toJsonSchema())).not.toContain('"fork"');

		// Executing with `fork: "here"` must fail closed with zero children dispatched
		const res = await taskTool.execute("tc-denied", {
			fork: "here",
			tasks: [{ name: "ArmA", task: "Do A", solutionSpace: "open" }],
		});
		expect(res.isError).toBe(true);
		const text = res.content.find(p => p.type === "text")?.text ?? "";
		expect(text).toMatch(/fork mode is disabled/i);
		expect(h.calls.length).toBe(callsBefore);
		expect(res.details?.results ?? []).toHaveLength(0);
	});

	it("allows project settings to disable fork mode even when operator enabled it", async () => {
		await using h = await createForkHarness({
			settingsOverrides: { "task.fork.enabled": true },
			projectSettings: { "task.fork.enabled": false },
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent reply." }]),
		});

		await h.session.prompt("Hello parent.");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-proj-off", {
			fork: "here",
			tasks: [{ name: "ArmA", task: "Do A", solutionSpace: "open" }],
		});
		expect(res.isError).toBe(true);
		expect(res.content.find(p => p.type === "text")?.text ?? "").toMatch(/fork mode is disabled/i);
	});

	it("disables speculative prefix launch before final args prove non-fork across streamed updates (both fork gate on and off)", async () => {
		const flushSpeculativeQueue = async (): Promise<void> => {
			for (let i = 0; i < 4; i++) await Promise.resolve();
			await Bun.sleep(20);
		};

		// 1. Direct TaskLaunchSession: update 1 has `context` + closed item with NO `fork` yet;
		//    await authorization/start work between updates; update 2 appends trailing `"fork":"here"`.
		const prefixOnly = '{"context":"shared","tasks":[{"name":"A","task":"do A","solutionSpace":"open"}],';
		const withLateFork = `${prefixOnly}"fork":"here"}`;
		const scanner = new BatchArgsScanner();
		scanner.feed(prefixOnly);
		expect(scanner.hasFork).toBe(false);
		expect(scanner.context).toBe("shared");
		expect(scanner.items).toHaveLength(1);
		scanner.feed(withLateFork);
		expect(scanner.hasFork).toBe(true);

		let authorizeCalls = 0;
		let started = 0;
		const toolCall = { type: "toolCall" as const, id: "tc-spec-late-fork", name: "task", arguments: {} };
		const directSession = new TaskLaunchSession({
			sink: {
				maxInFlight: 2,
				admit: async () => undefined,
				authorizeLaunch: async () => {
					authorizeCalls++;
					return { allowed: true };
				},
				close: () => {},
			},
			tool: { name: "task" } as never,
			launcher: {
				spawns: args => {
					if (args && typeof args === "object" && "fork" in args) return undefined;
					return [{ context: "shared", task: "do A" }];
				},
				start: async () => {
					started++;
					return undefined;
				},
			},
			onClose: () => {},
		});

		// Update 1: prefix without `fork` — await queued authorization/start work; MUST NOT launch!
		directSession.update(toolCall, prefixOnly);
		await flushSpeculativeQueue();
		expect(authorizeCalls).toBe(0);
		expect(started).toBe(0);

		// Update 2: trailing `fork` key arrives — await again; STILL zero launches!
		directSession.update(toolCall, withLateFork);
		await flushSpeculativeQueue();
		expect(authorizeCalls).toBe(0);
		expect(started).toBe(0);

		// Finalize with the full fork args — MUST NOT launch!
		directSession.finalize({
			toolCall,
			args: {
				context: "shared",
				tasks: [{ name: "A", task: "do A", solutionSpace: "open" }],
				fork: "here",
			},
		});
		await flushSpeculativeQueue();
		expect(authorizeCalls).toBe(0);
		expect(started).toBe(0);
		directSession.discard("test cleanup");

		// 2. End-to-end TaskTool.speculation.stream.open for BOTH fork gate OFF and ON:
		//    two streamed updates (prefix without fork, then trailing fork) with authorization/start awaited between them.
		for (const gateEnabled of [false, true]) {
			await using h = await createForkHarness({
				settingsOverrides: {
					"task.fork.enabled": gateEnabled,
					"task.speculativeLaunch": true,
					"async.enabled": true,
				},
				onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent reply." }]),
			});
			await h.session.prompt("Parent message before streamed fork.");
			const callsBefore = h.calls.length;
			const artifactsDir = h.sessionManager.getSessionFile()!.slice(0, -6);

			const asyncManager = new AsyncJobManager({ onJobComplete: () => {} });
			const taskTool = await TaskTool.create({
				cwd: h.dir.path(),
				hasUI: false,
				settings: h.settings,
				authStorage: h.auth,
				modelRegistry: h.modelRegistry,
				sessionManager: h.sessionManager,
				asyncJobManager: asyncManager,
				getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Parent base system prompt block."],
			});

			let hostAuthorizeCalls = 0;
			const streamCall = {
				type: "toolCall" as const,
				id: `tc-spec-e2e-${gateEnabled ? "on" : "off"}`,
				name: "task",
				arguments: {},
			};
			const specSession = await taskTool.speculation.stream?.open({
				coordinator: {
					maxInFlight: 2,
					admit: async () => undefined,
					authorizeLaunch: async () => {
						hostAuthorizeCalls++;
						return { allowed: true };
					},
					close: () => {},
				},
				parentToolCallId: streamCall.id,
			});
			expect(specSession).toBeDefined();

			// Update 1: valid ordinary-looking prefix (`context` + closed `tasks[0]`), NO `fork` yet
			specSession!.update(streamCall, prefixOnly);
			await flushSpeculativeQueue();
			expect(hostAuthorizeCalls).toBe(0);
			expect(h.calls.length).toBe(callsBefore);
			expect(asyncManager.getAllJobs()).toHaveLength(0);

			// Update 2: trailing `"fork":"here"}` arrives
			specSession!.update(streamCall, withLateFork);
			await flushSpeculativeQueue();
			expect(hostAuthorizeCalls).toBe(0);
			expect(h.calls.length).toBe(callsBefore);
			expect(asyncManager.getAllJobs()).toHaveLength(0);

			// Finalize with full fork args
			specSession!.finalize({
				toolCall: streamCall,
				args: {
					context: "shared",
					tasks: [{ name: "A", task: "do A", solutionSpace: "open" }],
					fork: "here",
				},
			});
			await flushSpeculativeQueue();
			expect(hostAuthorizeCalls).toBe(0);
			expect(h.calls.length).toBe(callsBefore);
			expect(asyncManager.getAllJobs()).toHaveLength(0);

			if (!gateEnabled) {
				// Executing the disabled fork call must fail closed with zero children and zero journals
				const res = await taskTool.execute(streamCall.id, {
					context: "shared",
					tasks: [{ name: "A", task: "do A", solutionSpace: "open" }],
					fork: "here",
				});
				expect(res.isError).toBe(true);
				expect(res.content.find(p => p.type === "text")?.text ?? "").toMatch(/fork mode is disabled/i);
				expect(h.calls.length).toBe(callsBefore);
				expect(asyncManager.getAllJobs()).toHaveLength(0);
				const files = await fs.readdir(artifactsDir).catch(() => [] as string[]);
				expect(files.filter(f => f.endsWith(".jsonl"))).toHaveLength(0);
			}
			specSession!.discard("test cleanup");
			await asyncManager.dispose({ timeoutMs: 1000 });
		}
	});

	it("cleanly rejects out-of-scope controls, firm model pin conflicts, unsupported routes, and context overflow with zero children", async () => {
		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.agentModelOverrides": { scout: "openai/gpt-5-mini" },
			},
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent reply." }]),
		});

		await h.session.prompt("Parent baseline.");
		const callsBefore = h.calls.length;
		const taskTool = h.session.getToolByName("task") as TaskTool;

		const cases: Array<{ label: string; args: Record<string, unknown>; match: RegExp }> = [
			{
				label: "compare.judge",
				args: {
					fork: "here",
					compare: { judge: { rubric: "Rank outputs" } },
					tasks: [{ name: "A", task: "Propose A", solutionSpace: "open" }],
				},
				match: /compare.*out of scope/i,
			},
			{
				label: "model override while task.perCallModel is off",
				args: {
					fork: "here",
					tasks: [{ name: "A", task: "Propose A", model: "openai/gpt-5-mini", solutionSpace: "open" }],
				},
				match: /per-call model is disabled/i,
			},
			{
				label: "effort override while task.enableEffort is false",
				args: {
					fork: "here",
					tasks: [{ name: "A", task: "Propose A", effort: "hi", solutionSpace: "open" }],
				},
				match: /effort overrides.*disabled/i,
			},
			{
				label: "eval-defined tools",
				args: {
					fork: "here",
					tasks: [{ name: "A", task: "Propose A", tools: ["my_tool"], solutionSpace: "open" }],
				},
				match: /eval-defined .tools. cannot be combined with .fork./i,
			},
			{
				label: "firm model pin conflict (scout override)",
				args: {
					fork: "here",
					tasks: [{ name: "A", agent: "scout", task: "Explore", solutionSpace: "open" }],
				},
				match: /firm model pin conflict/i,
			},
			{
				label: "oversized suffix exceeding context window",
				args: {
					fork: "here",
					tasks: [{ name: "A", task: "🧪🔥漢字".repeat(45_000), solutionSpace: "open" }],
				},
				match: /exceeds.*context window/i,
			},
		];

		for (const testCase of cases) {
			const result = await taskTool.execute(`tc-reject-${testCase.label}`, testCase.args);
			expect(result.isError).toBe(true);
			const text = result.content.find(p => p.type === "text")?.text ?? "";
			expect(text).toMatch(testCase.match);
		}
		expect(h.calls.length).toBe(callsBefore);

		// Unsupported route (openai-completions) -> fails closed!
		await using nonResponses = await createForkHarness({
			model: unsupportedCompletionsModel,
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Hi." }]),
		});
		await nonResponses.session.prompt("Parent on unsupported route.");
		const badRouteTool = nonResponses.session.getToolByName("task") as TaskTool;
		const routeRes = await badRouteTool.execute("tc-bad-route", {
			fork: "here",
			tasks: [{ name: "A", task: "Propose A", solutionSpace: "open" }],
		});
		expect(routeRes.isError).toBe(true);
		expect(routeRes.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/unsupported API "openai-completions"/i,
		);
	});
});

describe("fork-subagent Slice 1: §Privacy scope guard (line 62)", () => {
	it("fails closed before journaling or dispatching when endpoint or project scope is unknown or mismatched", async () => {
		// Unknown endpoint (empty baseUrl)
		const unknownEndpointModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			baseUrl: "",
		};
		await using h1 = await createForkHarness({
			model: unknownEndpointModel,
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Reply." }]),
		});
		await h1.session.prompt("Parent message.");
		const callsBefore1 = h1.calls.length;
		const tool1 = h1.session.getToolByName("task") as TaskTool;
		const r1 = await tool1.execute("tc-unknown-endpoint", {
			fork: "here",
			tasks: [{ name: "Arm1", task: "Do work", solutionSpace: "open" }],
		});
		expect(r1.isError).toBe(true);
		expect(r1.content.find(p => p.type === "text")?.text ?? "").toMatch(/endpoint scope is unknown/i);
		expect(h1.calls.length).toBe(callsBefore1);

		// Unknown project header
		const unknownProjectModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			headers: { "openai-project": "unknown" },
		};
		await using h2 = await createForkHarness({
			model: unknownProjectModel,
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Reply." }]),
		});
		await h2.session.prompt("Parent message.");
		const callsBefore2 = h2.calls.length;
		const tool2 = h2.session.getToolByName("task") as TaskTool;
		const r2 = await tool2.execute("tc-unknown-project", {
			fork: "here",
			tasks: [{ name: "Arm2", task: "Do work", solutionSpace: "open" }],
		});
		expect(r2.isError).toBe(true);
		expect(r2.content.find(p => p.type === "text")?.text ?? "").toMatch(/project scope is unknown/i);
		expect(h2.calls.length).toBe(callsBefore2);
	});
});

describe("fork-subagent Slice 1: Acceptance Criteria 1–4", () => {
	it("AC1: two siblings with different suffixes share byte-identical adapter inputs through the shared boundary and leave parent untouched", async () => {
		const sampleFile = "alpha.txt";
		await using h = await createForkHarness({
			onStreamCall: ({ callIndex, model, context }) => {
				// Parent turn 1: call `read` on alpha.txt
				if (callIndex === 0) {
					return makeAssistantMessage(
						model,
						[{ type: "toolCall", id: "parent-read-1", name: "read", arguments: { path: sampleFile } }],
						{ stopReason: "toolUse", responseId: "resp_parent_1" },
					);
				}
				// Parent turn 2: summarize read result
				if (callIndex === 1) {
					return makeAssistantMessage(model, [{ type: "text", text: "Read alpha.txt successfully." }], {
						responseId: "resp_parent_2",
					});
				}
				// Child arms: inspect suffix and reply distinctly
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				const suffix =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: lastUser && Array.isArray(lastUser.content)
							? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
							: "";
				return makeAssistantMessage(model, [{ type: "text", text: `Answer for: ${suffix}` }], {
					ttft: 42,
					usage: { input: 200, output: 30, cacheRead: 150, cacheWrite: 0 },
				});
			},
		});

		await Bun.write(h.dir.join(sampleFile), "SECRET_PROJECT_LINE=42\n");
		await h.session.prompt(`Please read ${sampleFile} and summarize it.`);

		const parentLeafBefore = h.sessionManager.getLeafId();
		const parentProviderStateBefore = h.session.providerSessionState;
		const parentCallsCount = h.calls.length;
		expect(parentCallsCount).toBe(2);

		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-ac1-batch", {
			fork: "here",
			context: "Common suffix constraints: stay under 3 bullets.",
			tasks: [
				{ name: "Direct", task: "Propose the smallest design.", solutionSpace: "open" },
				{ name: "Skeptical", task: "Find the weakest assumption.", solutionSpace: "open" },
			],
		});

		expect(res.isError).toBeUndefined();
		const results = res.details?.results ?? [];
		expect(results).toHaveLength(2);
		expect(results[0]!.id).not.toBe(results[1]!.id);
		expect(results[0]!.fork?.framing).toBe("sibling-prefix");
		expect(results[1]!.fork?.framing).toBe("sibling-prefix");
		expect(results[0]!.fork?.framingReason).toBeTruthy();

		// Parent state is completely untouched
		expect(h.sessionManager.getLeafId()).toBe(parentLeafBefore);
		expect(h.session.providerSessionState).toBe(parentProviderStateBefore);

		// Compare actual OpenAI Responses adapter payloads (`buildParams`) for both siblings!
		const siblingCalls = h.calls.slice(parentCallsCount);
		expect(siblingCalls).toHaveLength(2);
		const [arm1, arm2] = siblingCalls;
		expect(arm1!.sessionId).not.toBe(arm2!.sessionId);
		expect(arm1!.wireParams.previous_response_id).toBeUndefined();
		expect(arm2!.wireParams.previous_response_id).toBeUndefined();
		expect(arm1!.wireParams.prompt_cache_key).toBeDefined();
		expect(arm1!.wireParams.prompt_cache_key).toBe(arm2!.wireParams.prompt_cache_key);

		// System instructions & tools are byte-identical, and are the normal tools of the default agent
		expect(arm1!.wireParams.instructions).toEqual(arm2!.wireParams.instructions);
		expect(JSON.stringify(arm1!.wireParams.tools)).toBe(JSON.stringify(arm2!.wireParams.tools));
		const toolNames = (arm1!.wireParams.tools ?? []).map(t => ("name" in t ? t.name : ""));
		expect(toolNames).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "task"]));

		// Shared prefix in `input` is byte-identical through the boundary before the final suffix item!
		const input1 = arm1!.wireParams.input as unknown[];
		const input2 = arm2!.wireParams.input as unknown[];
		expect(input1.length).toBe(input2.length);
		expect(input1.length).toBeGreaterThan(2);
		const sharedPrefix1 = input1.slice(0, -1);
		const sharedPrefix2 = input2.slice(0, -1);
		expect(JSON.stringify(sharedPrefix1)).toBe(JSON.stringify(sharedPrefix2));
		// Projected file text from parent's completed read tool result is preserved in shared prefix
		expect(JSON.stringify(sharedPrefix1)).toContain("SECRET_PROJECT_LINE=42");
		// Batch context is NOT in system prompt/instructions; it IS in the suffix before per-item task!
		expect(JSON.stringify(arm1!.wireParams.instructions ?? "")).not.toContain("Common suffix constraints");
		expect(JSON.stringify(sharedPrefix1)).not.toContain("Common suffix constraints");
		const suffix1 = JSON.stringify(input1.at(-1));
		const suffix2 = JSON.stringify(input2.at(-1));
		expect(suffix1).toContain("Common suffix constraints");
		expect(suffix2).toContain("Common suffix constraints");
		const suffixes = [suffix1, suffix2];
		expect(suffixes.some(s => s.includes("Propose the smallest design."))).toBe(true);
		expect(suffixes.some(s => s.includes("Find the weakest assumption."))).toBe(true);
	});

	it("AC2: forking 'here' mid-response excludes current task & sibling tool calls/results and stays immutable while parent mutates", async () => {
		let parentTurn = 0;
		const siblingFile = "sibling.txt";
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) => {
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				const lastText =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: lastUser && Array.isArray(lastUser.content)
							? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
							: "";
				if (lastText.includes("TRIGGER_MID_RESPONSE_FORK")) {
					parentTurn++;
					if (parentTurn === 1) {
						// Emit a sibling `read` call AND `task({ fork: "here" })` in the SAME assistant response!
						return makeAssistantMessage(
							model,
							[
								{ type: "toolCall", id: "sibling-read", name: "read", arguments: { path: siblingFile } },
								{
									type: "toolCall",
									id: "in-flight-fork",
									name: "task",
									arguments: {
										fork: "here",
										tasks: [
											{ name: "MidArm", task: "Inspect inherited history only.", solutionSpace: "open" },
										],
									},
								},
							],
							{ stopReason: "toolUse" },
						);
					}
					return makeAssistantMessage(model, [{ type: "text", text: "Parent finished after fork." }]);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Child saw clean pre-response history." }]);
			},
		});

		await Bun.write(h.dir.join(siblingFile), "SIBLING_RESULT_MUST_NOT_LEAK_INTO_HERE_SEED\n");
		await h.session.prompt("TRIGGER_MID_RESPONSE_FORK");

		// Find the child call (the one whose suffix asks to inspect inherited history)
		const childCall = h.calls.find(c =>
			JSON.stringify(c.wireParams.input).includes("Inspect inherited history only."),
		);
		expect(childCall).toBeDefined();
		const childWire = JSON.stringify(childCall!.wireParams.input);
		// The triggering user message IS in the seed
		expect(childWire).toContain("TRIGGER_MID_RESPONSE_FORK");
		// The assistant response containing `task`, the sibling `read` call, and its result are NOT in the seed!
		expect(childWire).not.toContain("SIBLING_RESULT_MUST_NOT_LEAK_INTO_HERE_SEED");
		expect(childWire).not.toContain("in-flight-fork");
		expect(childWire).not.toContain("sibling-read");

		// Now fork an earlier complete entry while parent later appends more turns
		const branch = h.sessionManager.getBranch();
		const firstUser = branch.find(e => e.type === "message" && e.message.role === "user");
		expect(firstUser).toBeDefined();
		await h.session.prompt("LATER_PARENT_TURN_NOT_IN_HISTORICAL_CUT");

		const taskTool = h.session.getToolByName("task") as TaskTool;
		const histRes = await taskTool.execute("tc-historical-cut", {
			fork: firstUser!.id,
			tasks: [{ name: "HistArm", task: "Check historical cut.", solutionSpace: "open" }],
		});
		expect(histRes.isError).toBeUndefined();
		const histCall = h.calls.find(c => JSON.stringify(c.wireParams.input).includes("Check historical cut."));
		expect(histCall).toBeDefined();
		const histWire = JSON.stringify(histCall!.wireParams.input);
		expect(histWire).toContain("TRIGGER_MID_RESPONSE_FORK");
		expect(histWire).not.toContain("LATER_PARENT_TURN_NOT_IN_HISTORICAL_CUT");
	});

	it("AC3: reopening a child preserves view & lineage without double-counting; cancellation, cost caps, request caps, and read-only enforcement work", async () => {
		const childDirMarker = "forbidden.txt";
		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.softRequestBudget": 2,
			},
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent expensive turn." }], {
						usage: {
							input: 4000,
							output: 1000,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 5000,
							cost: { input: 0.4, output: 0.3, cacheRead: 0, cacheWrite: 0, total: 0.7 },
						},
					});
				}
				const text = JSON.stringify(context.messages);
				// Child trying to call a forbidden write tool: must be rejected by tool execution!
				if (text.includes("TRY_FORBIDDEN_WRITE") && !text.includes("not found") && !text.includes("Tool")) {
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "bad-write",
								name: "write",
								arguments: { path: childDirMarker, content: "pwned" },
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Read-only child done." }], {
					ttft: 19,
					usage: {
						input: 300,
						output: 50,
						cacheRead: 100,
						cacheWrite: 0,
						totalTokens: 450,
						cost: { input: 0.01, output: 0.01, cacheRead: 0.001, cacheWrite: 0, total: 0.021 },
					},
				});
			},
		});

		await h.session.prompt("Parent setup.");
		const taskTool = h.session.getToolByName("task") as TaskTool;

		// 1. Run child that attempts a forbidden write tool -> file must NOT be created!
		const res = await taskTool.execute("tc-ac3-reopen", {
			fork: "here",
			tasks: [{ name: "ReopenChild", task: "TRY_FORBIDDEN_WRITE then report.", solutionSpace: "open" }],
		});
		expect(res.isError).toBeUndefined();
		expect(await Bun.file(h.dir.join(childDirMarker)).exists()).toBe(false);
		const childResult = res.details?.results[0];
		expect(childResult).toBeDefined();

		// 2. Reopen child from its persisted journal -> preserves view & lineage, ZERO double-counting of parent's $0.70 / 5000 tokens!
		const artifactsDir = h.sessionManager.getSessionFile()!.slice(0, -6);
		const childJsonl = path.join(artifactsDir, `${childResult!.id}.jsonl`);
		expect(await Bun.file(childJsonl).exists()).toBe(true);

		const reopened = await SessionManager.open(childJsonl, undefined, undefined, {
			initialCwd: h.dir.path(),
			suppressBreadcrumb: true,
		});
		const lineage = reopened.getForkLineage();
		expect(lineage?.sourceSessionId).toBe(h.sessionManager.getSessionId());
		expect(lineage?.requestedFork).toBe("here");
		expect(lineage?.seedBoundaryId).toBe(childResult?.fork?.seedBoundaryId);
		const reopenedUsage = reopened.getUsageStatistics();
		expect(reopenedUsage.cost).toBeLessThan(0.2); // Parent's $0.70 is NEVER double-counted!
		expect(reopenedUsage.input).toBeLessThan(2000); // Parent's 4000 tokens are NEVER double-counted!

		// 3. Per-arm cancellation via AsyncJobManager cancels one arm without cancelling its sibling!
		const asyncManager = new AsyncJobManager({ onJobComplete: () => {} });
		await using hCancel = await createForkHarness({
			settingsOverrides: { "task.fork.enabled": true, "async.enabled": true },
			onStreamCall: ({ callIndex, model, context, streamOptions }) => {
				if (callIndex === 0) return makeAssistantMessage(model, [{ type: "text", text: "Parent ok." }]);
				const isSlow = JSON.stringify(context.messages).includes("SLOW_ARM");
				return emitMockStream(
					makeAssistantMessage(model, [{ type: "text", text: isSlow ? "Slow done" : "Fast done" }]),
					{ delayMs: isSlow ? 3000 : 10, signal: streamOptions?.signal },
				);
			},
		});
		await hCancel.session.prompt("Parent before cancel test.");
		const cancelSession = hCancel.session;
		const cancelTool = await TaskTool.create({
			...(cancelSession as unknown as { toolSession?: Record<string, unknown> }).toolSession,
			cwd: hCancel.dir.path(),
			hasUI: false,
			settings: hCancel.settings,
			authStorage: hCancel.auth,
			modelRegistry: hCancel.modelRegistry,
			sessionManager: hCancel.sessionManager,
			asyncJobManager: asyncManager,
			getSessionFile: () => hCancel.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
		});
		const spawned = await cancelTool.execute("tc-ac3-cancel", {
			fork: "here",
			tasks: [
				{ name: "FastArm", task: "FAST_ARM", solutionSpace: "open" },
				{ name: "SlowArm", task: "SLOW_ARM", solutionSpace: "open" },
			],
		});
		expect(spawned.isError).toBeUndefined();
		const jobs = asyncManager.getAllJobs();
		expect(jobs).toHaveLength(2);
		const slowJob = jobs.find(j => j.id.includes("SlowArm"))!;
		const fastJob = jobs.find(j => j.id.includes("FastArm"))!;
		asyncManager.cancel(slowJob.id);
		await Promise.allSettled([fastJob.promise, slowJob.promise]);
		expect(fastJob.status).toBe("completed");
		expect(slowJob.status).toBe("cancelled");
		asyncManager.dispose();

		// 4. Cost gate cap refuses child request cleanly
		const costCappedSettings = Settings.isolated({
			"async.enabled": false,
			"compaction.enabled": false,
			"task.batch": true,
			"task.enableLsp": false,
			"task.workerThreads": 0,
			"task.structured": false,
			"marketplace.autoUpdate": "off",
			"task.fork.enabled": true,
			"session.maxCost": 0.0001,
		});
		const costGate = new CostGate(costCappedSettings, 0.01, () => {});
		const gatedTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: costCappedSettings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			costGate,
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
		});
		const gatedRes = await gatedTool.execute("tc-ac3-costcap", {
			fork: "here",
			tasks: [{ name: "CappedArm", task: "Should hit cost cap.", solutionSpace: "open" }],
		});
		const cappedSingle = gatedRes.details?.results[0];
		expect(cappedSingle?.exitCode).toBe(1);
		expect(cappedSingle?.error ?? "").toMatch(/cost/i);
	});

	it("enforces §Privacy on project/API-key drift, rejects post-compaction & invalid cuts with zero journals, supports in-memory parents, and enforces soft request budget", async () => {
		// 1. §Privacy: project header mismatch and runtime API key swap fail closed
		const projAModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			headers: { "openai-project": "proj-alpha" },
		};
		const projBModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			headers: { "openai-project": "proj-beta" },
		};
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-key-a");
			const scopeA = await resolveForkDataScope({ model: projAModel, authStorage: auth });
			const scopeB = await resolveForkDataScope({ model: projBModel, authStorage: auth });
			expect(() => assertMatchingForkDataScope(scopeA, scopeB, "project-mismatch")).toThrow(
				/project scope differs/i,
			);

			auth.keys.setRuntime("openai", "sk-key-b");
			const scopeKeyB = await resolveForkDataScope({ model: projAModel, authStorage: auth });
			expect(() => assertMatchingForkDataScope(scopeA, scopeKeyB, "key-mismatch")).toThrow(
				/resolved credential differs/i,
			);
		} finally {
			auth.close();
		}

		// 2. Post-compaction pre-compaction cut & invalid cuts launch zero children and zero journals
		await using h = await createForkHarness({
			settingsOverrides: { "task.softRequestBudget": 1 },
			onStreamCall: ({ model, context }) => {
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				const text =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: lastUser && Array.isArray(lastUser.content)
							? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
							: "";
				if (text.includes("LOOP_FOREVER_READ")) {
					const toolResultsCount = context.messages.filter(m => m.role === "toolResult").length;
					if (toolResultsCount < 5) {
						return makeAssistantMessage(
							model,
							[
								{
									type: "toolCall",
									id: `loop-read-${toolResultsCount}`,
									name: "read",
									arguments: { path: "loop.txt" },
								},
							],
							{ stopReason: "toolUse" },
						);
					}
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});

		await Bun.write(h.dir.join("loop.txt"), "loop content\n");
		await h.session.prompt("Early sensitive turn before compaction.");
		const earlyUserId = h.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user")!.id;
		await h.session.prompt("Post-compaction turn.");
		const postUserEntry = h.sessionManager
			.getBranch()
			.filter(e => e.type === "message" && e.message.role === "user")
			.at(-1)!;
		h.sessionManager.appendCompaction("Compacted summary of early turn.", undefined, postUserEntry.id, 300);

		const artifactsDir = h.sessionManager.getSessionFile()!.slice(0, -6);
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const callsBefore = h.calls.length;

		const hiddenCutRes = await taskTool.execute("tc-hidden-cut", {
			fork: earlyUserId,
			tasks: [{ name: "HiddenArm", task: "Should fail.", solutionSpace: "open" }],
		});
		expect(hiddenCutRes.isError).toBe(true);
		expect(hiddenCutRes.content.find(p => p.type === "text")?.text ?? "").toMatch(/precedes active compaction/i);
		expect(h.calls.length).toBe(callsBefore);

		const missingCutRes = await taskTool.execute("tc-missing-cut", {
			fork: "deadbeef",
			tasks: [{ name: "MissingArm", task: "Should fail.", solutionSpace: "open" }],
		});
		expect(missingCutRes.isError).toBe(true);
		expect(missingCutRes.content.find(p => p.type === "text")?.text ?? "").toMatch(/not found/i);
		expect(h.calls.length).toBe(callsBefore);

		const journalsAfterRejects = await fs.readdir(artifactsDir).catch(() => [] as string[]);
		expect(journalsAfterRejects.filter(f => f.endsWith(".jsonl"))).toHaveLength(0);

		// 3. Soft request budget cap (`task.softRequestBudget: 1`) bounds a looping fork child
		const budgetRes = await taskTool.execute("tc-soft-budget", {
			fork: "here",
			tasks: [{ name: "LoopArm", task: "LOOP_FOREVER_READ", solutionSpace: "open" }],
		});
		const loopSingle = budgetRes.details!.results[0]!;
		// Child could not run all 5 read loops (soft budget = 1 stopped or wrapped it early)
		const childCalls = h.calls.slice(callsBefore);
		expect(childCalls.length).toBeLessThan(5);
		expect(loopSingle.id).toBeTruthy();

		// 4. Non-persisted (`SessionManager.inMemory`) parent forks cleanly without creating disk journals
		const memManager = SessionManager.inMemory(h.dir.path());
		memManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "In-memory parent question." }],
			timestamp: Date.now(),
		});
		const memTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: memManager,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
		});
		const memRes = await memTool.execute("tc-in-memory", {
			fork: "here",
			task: "Answer in-memory fork.",
			solutionSpace: "open",
		});
		expect(memRes.isError).toBeUndefined();
		expect(memRes.details?.results[0]?.error).toBeUndefined();
		expect(memRes.details?.results[0]?.exitCode).toBe(0);
	});

	it("binds parent serving scope from the actual serving transport attempt across dynamic resolveHeaders and ApiKeyResolver retry rotation", async () => {
		const sseResponse = (events: Record<string, unknown>[]) =>
			new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		const makeToolCallSse = (id: string, callId: string, args: Record<string, unknown>) => {
			const argsJson = JSON.stringify(args);
			const item = {
				type: "function_call",
				id: `fc_${id}`,
				call_id: callId,
				name: "task",
				arguments: argsJson,
				status: "completed",
			};
			return sseResponse([
				{ type: "response.created", response: { id } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, arguments: "", status: "in_progress" },
				},
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: argsJson },
				{ type: "response.output_item.done", output_index: 0, item },
				{
					type: "response.completed",
					response: {
						id,
						status: "completed",
						output: [item],
						usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
					},
				},
			]);
		};
		const makeTextSse = (id: string, text: string) => {
			const item = {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			};
			return sseResponse([
				{ type: "response.created", response: { id } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, status: "in_progress", content: [] },
				},
				{
					type: "response.content_part.added",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
				{ type: "response.output_item.done", output_index: 0, item },
				{
					type: "response.completed",
					response: {
						id,
						status: "completed",
						output: [item],
						usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
					},
				},
			]);
		};

		const mockFetch = (fn: (input: string | Request | URL, init?: RequestInit) => Promise<Response>): typeof fetch =>
			Object.assign(fn, { preconnect: globalThis.fetch.preconnect }) as typeof fetch;

		// Case A: Dynamic `model.resolveHeaders` returns `"proj-serving-1"` on the ACTUAL serving
		// transport attempt (via real `streamSimple` + `withResolvedModelHeaders`), then drifts to
		// `"proj-drifted-2"` during fork admission -> MUST fail closed with ZERO child HTTP calls!
		const dirA = TempDir.createSync("@omp-fork-serving-headers-");
		try {
			const authA = await AuthStorage.create(dirA.join("auth.db"));
			authA.keys.setRuntime("openai", "sk-header-test-key");
			const registryA = new ModelRegistry(authA);
			const settingsA = Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"task.batch": true,
				"task.enableLsp": false,
				"task.workerThreads": 0,
				"task.structured": false,
				"marketplace.autoUpdate": "off",
				"task.fork.enabled": true,
			});
			let parentServed = false;
			const dynamicHeaderModel: Model<"openai-responses"> = {
				...baseOpenAIResponsesModel,
				headers: undefined,
				resolveHeaders: async () => ({
					"openai-project": parentServed ? "proj-drifted-2" : "proj-serving-1",
				}),
			};
			const observedProjects: Array<string | null> = [];
			let childHttpCalled = false;
			let toolErrorText = "";
			let httpTurn = 0;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				mockFetch(async (_input, init) => {
					if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
						return new Response(null, { status: 200 });
					}
					const headers = new Headers(init?.headers);
					observedProjects.push(headers.get("openai-project"));
					const bodyText = typeof init?.body === "string" ? init.body : "";
					if (bodyText.includes("DYNAMIC_HEADER_CHILD")) {
						childHttpCalled = true;
						return makeTextSse("resp_child_bad", "Should never execute");
					}
					httpTurn++;
					if (httpTurn === 1) {
						parentServed = true;
						return makeToolCallSse("resp_hdr_1", "tc-dyn-hdr", {
							fork: "here",
							tasks: [{ name: "HdrArm", task: "DYNAMIC_HEADER_CHILD", solutionSpace: "open" }],
						});
					}
					const parsed = JSON.parse(bodyText) as {
						input?: Array<{ type?: string; call_id?: string; output?: string }>;
					};
					const out = parsed.input?.find(i => i.type === "function_call_output" && i.call_id === "tc-dyn-hdr");
					toolErrorText = out?.output ?? "";
					return makeTextSse("resp_hdr_2", "Saw project drift refusal.");
				}),
			);

			const { session: sessionA } = await sdk.createAgentSession({
				cwd: dirA.path(),
				agentDir: dirA.join("agent-dir"),
				authStorage: authA,
				modelRegistry: registryA,
				model: dynamicHeaderModel,
				settings: settingsA,
				sessionManager: SessionManager.create(dirA.path(), dirA.join("sessions")),
				systemPrompt: ["Parent base system prompt block."],
				toolNames: ["read", "task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
			});
			await sessionA.prompt("Trigger fork under dynamic headers.");
			expect(observedProjects[0]).toBe("proj-serving-1");
			expect(childHttpCalled).toBe(false);
			expect(toolErrorText).toMatch(/project scope differs/i);
			await sessionA.dispose();
			authA.close();
		} finally {
			vi.restoreAllMocks();
			dirA[Symbol.dispose]();
		}

		// Case B: Parent `ApiKeyResolver` rotates from `"sk-attempt-1"` (HTTP 401) to
		// `"sk-attempt-2"` (HTTP 200 serving attempt) inside real `streamSimple` + `auth-retry.ts`!
		// When fork admission subsequently resolves `"sk-attempt-1"` instead of the actual serving
		// `"sk-attempt-2"`, fork MUST fail closed with ZERO child HTTP calls!
		const dirB = TempDir.createSync("@omp-fork-serving-retry-");
		try {
			const authB = await AuthStorage.create(dirB.join("auth.db"));
			authB.keys.setRuntime("openai", "sk-parent-attempt-1");
			const registryB = new ModelRegistry(authB);
			const settingsB = Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"task.batch": true,
				"task.enableLsp": false,
				"task.workerThreads": 0,
				"task.structured": false,
				"marketplace.autoUpdate": "off",
				"task.fork.enabled": true,
			});
			let keyCall = 0;
			const observedAuthHeaders: Array<string | null> = [];
			let childHttpCalled = false;
			let toolErrorText = "";
			let parentSuccessCount = 0;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				mockFetch(async (_input, init) => {
					if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
						return new Response(null, { status: 200 });
					}
					const headers = new Headers(init?.headers);
					const authHeader = headers.get("authorization");
					observedAuthHeaders.push(authHeader);
					const bodyText = typeof init?.body === "string" ? init.body : "";
					if (bodyText.includes("RETRY_ROTATION_CHILD")) {
						childHttpCalled = true;
						return makeTextSse("resp_retry_child_bad", "Should never execute");
					}
					if (authHeader === "Bearer sk-parent-attempt-1") {
						return new Response(
							JSON.stringify({
								error: { message: "Incorrect API key provided", type: "invalid_request_error" },
							}),
							{ status: 401, headers: { "content-type": "application/json" } },
						);
					}
					parentSuccessCount++;
					if (parentSuccessCount === 1) {
						return makeToolCallSse("resp_retry_1", "tc-retry-rot", {
							fork: "here",
							tasks: [{ name: "RetryArm", task: "RETRY_ROTATION_CHILD", solutionSpace: "open" }],
						});
					}
					const parsed = JSON.parse(bodyText) as {
						input?: Array<{ type?: string; call_id?: string; output?: string }>;
					};
					const out = parsed.input?.find(i => i.type === "function_call_output" && i.call_id === "tc-retry-rot");
					toolErrorText = out?.output ?? "";
					return makeTextSse("resp_retry_2", "Saw rotated serving credential mismatch.");
				}),
			);

			const { session: sessionB } = await sdk.createAgentSession({
				cwd: dirB.path(),
				agentDir: dirB.join("agent-dir"),
				authStorage: authB,
				modelRegistry: registryB,
				model: baseOpenAIResponsesModel,
				settings: settingsB,
				sessionManager: SessionManager.create(dirB.path(), dirB.join("sessions")),
				systemPrompt: ["Parent base system prompt block."],
				toolNames: ["read", "task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				getApiKey: () => {
					keyCall++;
					if (keyCall === 1) {
						// Parent turn 1: Attempt 1 returns sk-parent-attempt-1 (gets 401),
						// retry Attempt 2 rotates to sk-parent-attempt-2 (serves the response!).
						let attempt = 0;
						return async () => {
							attempt++;
							return attempt === 1 ? "sk-parent-attempt-1" : "sk-parent-attempt-2";
						};
					}
					if (keyCall === 2) {
						// Fork admission check: resolves the stale/wrong preflight key (attempt 1)
						// instead of the actual serving key (attempt 2) -> MUST fail closed!
						return "sk-parent-attempt-1";
					}
					return "sk-parent-attempt-2";
				},
			});
			await sessionB.prompt("Trigger fork after auth retry rotation.");
			expect(observedAuthHeaders.slice(0, 2)).toEqual(["Bearer sk-parent-attempt-1", "Bearer sk-parent-attempt-2"]);
			expect(childHttpCalled).toBe(false);
			expect(toolErrorText).toMatch(/resolved credential differs/i);
			await sessionB.dispose();
			authB.close();
		} finally {
			vi.restoreAllMocks();
			dirB[Symbol.dispose]();
		}

		// Case C: Serving attempt's dynamic `resolveHeaders` returns `"unknown"` project scope
		// (even though later fork admission calls return `"proj-ok"`) -> MUST fail closed because
		// the serving attempt's scope could not be verified!
		const dirC = TempDir.createSync("@omp-fork-serving-unknown-");
		try {
			const authC = await AuthStorage.create(dirC.join("auth.db"));
			authC.keys.setRuntime("openai", "sk-unknown-hdr-key");
			const registryC = new ModelRegistry(authC);
			const settingsC = Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"task.batch": true,
				"task.enableLsp": false,
				"task.workerThreads": 0,
				"task.structured": false,
				"marketplace.autoUpdate": "off",
				"task.fork.enabled": true,
			});
			let servingAttemptDone = false;
			const unknownServingModel: Model<"openai-responses"> = {
				...baseOpenAIResponsesModel,
				headers: undefined,
				resolveHeaders: async () => ({
					"openai-project": servingAttemptDone ? "proj-ok" : "unknown",
				}),
			};
			let childHttpCalled = false;
			let toolErrorText = "";
			let httpTurn = 0;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				mockFetch(async (_input, init) => {
					if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
						return new Response(null, { status: 200 });
					}
					const bodyText = typeof init?.body === "string" ? init.body : "";
					if (bodyText.includes("UNKNOWN_SERVING_CHILD")) {
						childHttpCalled = true;
						return makeTextSse("resp_unk_child_bad", "Should never execute");
					}
					httpTurn++;
					if (httpTurn === 1) {
						servingAttemptDone = true;
						return makeToolCallSse("resp_unk_1", "tc-unk-serving", {
							fork: "here",
							tasks: [{ name: "UnkArm", task: "UNKNOWN_SERVING_CHILD", solutionSpace: "open" }],
						});
					}
					const parsed = JSON.parse(bodyText) as {
						input?: Array<{ type?: string; call_id?: string; output?: string }>;
					};
					const out = parsed.input?.find(i => i.type === "function_call_output" && i.call_id === "tc-unk-serving");
					toolErrorText = out?.output ?? "";
					return makeTextSse("resp_unk_2", "Saw unverified serving scope refusal.");
				}),
			);

			const { session: sessionC } = await sdk.createAgentSession({
				cwd: dirC.path(),
				agentDir: dirC.join("agent-dir"),
				authStorage: authC,
				modelRegistry: registryC,
				model: unknownServingModel,
				settings: settingsC,
				sessionManager: SessionManager.create(dirC.path(), dirC.join("sessions")),
				systemPrompt: ["Parent base system prompt block."],
				toolNames: ["read", "task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
			});
			await sessionC.prompt("Trigger fork after unverified serving headers.");
			expect(childHttpCalled).toBe(false);
			expect(toolErrorText).toMatch(/did not capture a verified data scope/i);
			await sessionC.dispose();
			authC.close();
		} finally {
			vi.restoreAllMocks();
			dirC[Symbol.dispose]();
		}
	});
});

describe("fork-subagent Slice 2: cross-model forks, operator privacy allowlist, and sibling IRC discussion", () => {
	it("supports cross-model per-arm overrides with honest framing (context-only vs sibling-prefix), per-arm effort, per-arm window preflight, and zero parent mutation", async () => {
		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.enableEffort": true,
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: {
					smol: "openai/gpt-5-mini",
					codex: "openai-codex/gpt-5.6-sol",
				},
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-parent");
				auth.keys.setRuntime("openai-codex", "sk-codex-arm");
			},
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Baseline design tradeoffs captured." }], {
						responseId: "resp_parent_opaque_1",
					});
				}
				const serialized = JSON.stringify(context.messages);
				return makeAssistantMessage(model, [
					{
						type: "text",
						text: `[${model.provider}/${model.id}] saw baseline=${serialized.includes("Baseline design tradeoffs captured.")}`,
					},
				]);
			},
		});

		await h.session.prompt("Should we use WAL or snapshot journaling?");
		const parentLeafBefore = h.sessionManager.getLeafId();
		const parentProviderStateBefore = h.session.providerSessionState;
		const parentCallsCount = h.allCalls.length;
		const taskTool = h.session.getToolByName("task") as TaskTool;

		// 1. Distinct cross-model arms (Parent: openai/gpt-5.4 -> Arm1: openai/gpt-5-mini, Arm2: openai-codex/gpt-5.4)
		//    -> BOTH honestly labeled `context-only`, with per-arm effort applied and parent completely untouched!
		const crossRes = await taskTool.execute("tc-slice2-cross", {
			fork: "here",
			context: "Discuss WAL vs snapshot journaling from distinct POVs.",
			tasks: [
				{
					name: "MiniPOV",
					model: "openai/gpt-5-mini",
					effort: "lo",
					task: "Argue for WAL durability.",
					solutionSpace: "open",
				},
				{
					name: "CodexPOV",
					model: "openai-codex/gpt-5.6-sol",
					effort: "hi",
					task: "Argue for snapshot simplicity.",
					solutionSpace: "open",
				},
			],
		});
		expect(crossRes.isError).toBeUndefined();
		const crossResults = crossRes.details!.results;
		expect(crossResults).toHaveLength(2);
		expect(crossResults[0]!.exitCode).toBe(0);
		expect(crossResults[1]!.exitCode).toBe(0);
		expect(crossResults[0]!.fork?.framing).toBe("context-only");
		expect(crossResults[1]!.fork?.framing).toBe("context-only");
		expect(crossResults[0]!.output).toContain("openai/gpt-5-mini");
		expect(crossResults[0]!.output).toContain("saw baseline=true");
		expect(crossResults[1]!.output).toContain("openai-codex/gpt-5.6-sol");
		expect(crossResults[1]!.output).toContain("saw baseline=true");

		// Parent state completely untouched!
		expect(h.sessionManager.getLeafId()).toBe(parentLeafBefore);
		expect(h.session.providerSessionState).toBe(parentProviderStateBefore);

		const armCalls = h.allCalls.slice(parentCallsCount);
		expect(armCalls).toHaveLength(2);
		const miniCall = armCalls.find(c => c.model.id === "gpt-5-mini");
		const codexCall = armCalls.find(c => c.model.provider === "openai-codex");
		expect(miniCall).toBeDefined();
		expect(codexCall).toBeDefined();
		expect(miniCall!.wireParams?.previous_response_id).toBeUndefined();
		expect(miniCall!.reasoning).not.toBe(codexCall!.reasoning);
		// Cross-model arms NEVER inherit parent's prompt cache key!
		expect(miniCall!.promptCacheKey).not.toBe(h.allCalls[0]!.promptCacheKey);
		expect(codexCall!.promptCacheKey).not.toBe(h.allCalls[0]!.promptCacheKey);

		// 2. Two cross-model arms targeting the SAME destination model (openai/gpt-5-mini)
		//    -> BOTH honestly labeled `sibling-prefix` and share a Model-B-scoped promptCacheKey!
		const callsBeforeSameTarget = h.allCalls.length;
		const sameTargetRes = await taskTool.execute("tc-slice2-same-target", {
			fork: "here",
			tasks: [
				{ name: "MiniA", model: "openai/gpt-5-mini", task: "POV A", solutionSpace: "open" },
				{ name: "MiniB", model: "openai/gpt-5-mini", task: "POV B", solutionSpace: "open" },
			],
		});
		expect(sameTargetRes.isError).toBeUndefined();
		const sameTargetResults = sameTargetRes.details!.results;
		expect(sameTargetResults).toHaveLength(2);
		expect(sameTargetResults[0]!.fork?.framing).toBe("sibling-prefix");
		expect(sameTargetResults[1]!.fork?.framing).toBe("sibling-prefix");
		const [miniA, miniB] = h.allCalls.slice(callsBeforeSameTarget);
		expect(miniA!.promptCacheKey).toBeDefined();
		expect(miniA!.promptCacheKey).toBe(miniB!.promptCacheKey);
		expect(miniA!.promptCacheKey).not.toBe(h.allCalls[0]!.promptCacheKey);

		// 3. Per-arm tokenizer/window preflight: a smaller-window target model fails closed
		//    and rejects the WHOLE batch BEFORE journaling or dispatching ANY arm!
		const tinyModel: Model<"openai-responses"> = {
			...baseOpenAIMiniModel,
			id: "gpt-5-tiny-window",
			contextWindow: 1200,
			maxTokens: 256,
		};
		const origGetAvailable = h.modelRegistry.getAvailable.bind(h.modelRegistry);
		vi.spyOn(h.modelRegistry, "getAvailable").mockImplementation(kind => [...origGetAvailable(kind), tinyModel]);
		const origGetAll = h.modelRegistry.getAll.bind(h.modelRegistry);
		vi.spyOn(h.modelRegistry, "getAll").mockImplementation(() => [...origGetAll(), tinyModel]);
		h.settings.setModelRole("tiny", "openai/gpt-5-tiny-window");

		const callsBeforeOverflow = h.allCalls.length;
		const overflowRes = await taskTool.execute("tc-slice2-window-overflow", {
			fork: "here",
			tasks: [
				{ name: "FitsArm", model: "openai/gpt-5-mini", task: "Short prompt.", solutionSpace: "open" },
				{
					name: "TinyWindowArm",
					model: "openai/gpt-5-tiny-window",
					task: "Analyze all details: " + "alpha beta gamma ".repeat(300),
					solutionSpace: "open",
				},
			],
		});
		expect(overflowRes.isError).toBe(true);
		const overflowText = overflowRes.content.find(p => p.type === "text")?.text ?? "";
		expect(overflowText).toMatch(/openai\/gpt-5-tiny-window.*context window \(1200 tokens\)/i);
		expect(h.allCalls.length).toBe(callsBeforeOverflow);
	}, 20_000);

	it("enforces operator-only task.fork.allowedProviders (project cannot widen, can narrow), rejects unknown destination scope before dispatch, and pins destination credentials across retries", async () => {
		// 1. Operator leaves `task.fork.allowedProviders` default [], project tries to widen to ["openai-codex"] -> MUST REJECT!
		await using hWiden = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				modelRoles: { codex: "openai-codex/gpt-5.6-sol" },
			},
			projectSettings: {
				"task.fork.allowedProviders": ["openai-codex"],
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-src");
				auth.keys.setRuntime("openai-codex", "sk-codex-dst");
			},
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent baseline." }]),
		});
		await hWiden.session.prompt("Sensitive context.");
		const callsBeforeWiden = hWiden.allCalls.length;
		const widenTool = hWiden.session.getToolByName("task") as TaskTool;
		const widenRes = await widenTool.execute("tc-project-widen", {
			fork: "here",
			tasks: [
				{ name: "SameProv", task: "Safe arm", solutionSpace: "open" },
				{ name: "CrossProv", model: "openai-codex/gpt-5.6-sol", task: "Cross arm", solutionSpace: "open" },
			],
		});
		expect(widenRes.isError).toBe(true);
		expect(widenRes.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/project settings cannot widen or grant cross-provider fork access/i,
		);
		// Zero arms dispatched!
		expect(hWiden.allCalls.length).toBe(callsBeforeWiden);

		// 2. Operator allows ["openai-codex", "openai-alt"], project narrows to ["openai-codex"]
		//    -> openai-alt is DENIED, openai-codex is ALLOWED!
		const baseOpenAIAltModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			provider: "openai-alt",
			id: "gpt-5.4-alt",
			baseUrl: "https://alt.openai.example/v1",
		};
		await using hNarrow = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex", "openai-alt"],
				modelRoles: {
					codex: "openai-codex/gpt-5.6-sol",
					alt: "openai-alt/gpt-5.4-alt",
				},
			},
			projectSettings: {
				"task.fork.allowedProviders": ["openai-codex"],
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-src");
				auth.keys.setRuntime("openai-codex", "sk-codex-dst");
				auth.keys.setRuntime("openai-alt", "sk-alt-dst");
			},
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), baseOpenAIAltModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), baseOpenAIAltModel]);
			},
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: `From ${model.provider}` }]),
		});
		await hNarrow.session.prompt("Narrowing test.");
		const narrowTool = hNarrow.session.getToolByName("task") as TaskTool;
		const callsBeforeNarrow = hNarrow.allCalls.length;
		const blockedByProject = await narrowTool.execute("tc-project-narrow-deny", {
			fork: "here",
			tasks: [{ name: "AltArm", model: "openai-alt/gpt-5.4-alt", task: "POV", solutionSpace: "open" }],
		});
		expect(blockedByProject.isError).toBe(true);
		expect(blockedByProject.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/narrowed task\.fork\.allowedProviders/i,
		);
		expect(hNarrow.allCalls.length).toBe(callsBeforeNarrow);

		const allowedByBoth = await narrowTool.execute("tc-project-narrow-allow", {
			fork: "here",
			tasks: [{ name: "CodexArm", model: "openai-codex/gpt-5.6-sol", task: "POV", solutionSpace: "open" }],
		});
		expect(allowedByBoth.isError).toBeUndefined();
		expect(allowedByBoth.details!.results[0]!.output).toContain("From openai-codex");

		// 3. Allowed cross-provider arm STILL fails closed on unknown destination scope (unknown project header)
		//    and pins its concrete destination credential/headers across retries!
		const authRetry = await AuthStorage.create(":memory:");
		try {
			authRetry.keys.setRuntime("openai", "sk-openai-src");
			authRetry.keys.setRuntime("openai-codex", "sk-codex-pinned");
			const regRetry = new ModelRegistry(authRetry);
			const smRetry = SessionManager.inMemory();
			smRetry.appendMessage({ role: "user", content: "Design context", timestamp: 1 });
			const badHeaderCodex: Model<"openai-codex-responses"> = {
				...baseCodexResponsesModel,
				id: "gpt-5.4-bad-proj",
				headers: { "openai-project": "unknown" },
			};
			const goodHeaderCodex: Model<"openai-codex-responses"> = {
				...baseCodexResponsesModel,
				id: "gpt-5.4-good-proj",
				headers: { "openai-project": "proj-codex-1" },
			};
			const origAvail = regRetry.getAvailable.bind(regRetry);
			vi.spyOn(regRetry, "getAvailable").mockImplementation(kind => [
				...origAvail(kind),
				badHeaderCodex,
				goodHeaderCodex,
			]);
			const origAll = regRetry.getAll.bind(regRetry);
			vi.spyOn(regRetry, "getAll").mockImplementation(() => [...origAll(), badHeaderCodex, goodHeaderCodex]);

			const retrySettings = Settings.isolated({
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: {
					badCodex: "openai-codex/gpt-5.4-bad-proj",
					goodCodex: "openai-codex/gpt-5.4-good-proj",
				},
			});
			const baseToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: retrySettings,
				authStorage: authRetry,
				modelRegistry: regRetry,
				sessionManager: smRetry,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Base prompt."],
			};

			// Unknown project header on allowed cross-provider arm -> rejects batch before dispatch!
			await expect(
				prepareForkBatch({
					isStructured: () => false,
					session: baseToolSession,
					toolCallId: "tc-bad-dest-scope",
					params: { fork: "here" },
					items: [{ name: "BadScope", model: "openai-codex/gpt-5.4-bad-proj", task: "Check" }],
				}),
			).rejects.toThrow(/project scope is unknown/i);

			// Good destination scope -> pins credential & headers and rejects retry credential drift!
			const prepared = await prepareForkBatch({
				isStructured: () => false,
				session: baseToolSession,
				toolCallId: "tc-good-dest-scope",
				params: { fork: "here" },
				items: [{ name: "GoodScope", model: "openai-codex/gpt-5.4-good-proj", task: "Check" }],
			});
			const armGuard = prepared[0]!.seed.assertDispatchScope;
			let retryAttempt = 0;
			const rotatingResolver = async () => {
				retryAttempt++;
				return retryAttempt === 1 ? "sk-codex-pinned" : "sk-codex-rotated-other";
			};
			const pinned = await armGuard(goodHeaderCodex, {
				apiKey: rotatingResolver,
				headers: { "openai-project": "proj-codex-1" },
			});
			expect(pinned.model.resolveHeaders).toBeUndefined();
			expect(pinned.headers?.["openai-project"]).toBe("proj-codex-1");
			expect(isApiKeyResolver(pinned.apiKey)).toBe(true);
			if (isApiKeyResolver(pinned.apiKey)) {
				// First call uses pinned initial credential
				expect(await pinned.apiKey({ lastChance: false, error: undefined })).toBe("sk-codex-pinned");
				// Retry rotating to a different key MUST FAIL CLOSED!
				await expect(pinned.apiKey({ lastChance: true, error: new Error("429") })).rejects.toThrow(
					/resolved credential differs/i,
				);
			}
		} finally {
			authRetry.close();
		}
	}, 20_000);

	it("supports forking FROM antigravity-cli / custom prepared sources into verified destinations while failing closed when targeting opaque native/prepared destinations", async () => {
		const customPreparedModel: Model = {
			...baseAntigravityNeonModel,
			provider: "antigravity-cli",
			api: "omp-agy-acp" as Model["api"],
			id: "gemini-4-neon-prepared",
			baseUrl: "https://antigravity.google",
			contextWindow: 512_000,
			maxTokens: 8192,
		};

		// 1. Fork FROM antigravity-cli (native/prepared) INTO verified allowlisted destinations (`openai/gpt-5.4` + `openai-codex/gpt-5.6-sol`)
		await using hFromNative = await createForkHarness({
			model: customPreparedModel,
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai", "openai-codex"],
				modelRoles: {
					openaiMain: "openai/gpt-5.4",
					codexMain: "openai-codex/gpt-5.6-sol",
				},
			},
			authSetup: auth => {
				auth.keys.setRuntime("antigravity-cli", "sk-agy-parent");
				auth.keys.setRuntime("openai", "sk-openai-child");
				auth.keys.setRuntime("openai-codex", "sk-codex-child");
			},
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), customPreparedModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), customPreparedModel]);
				const origCaps = registry.getSessionCapabilities.bind(registry);
				vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
					m?.provider === "antigravity-cli" ? { contextOwner: "native", invocation: "prepared" } : origCaps(m),
				);
			},
			preloadedPreparedExtensions: [
				{
					path: "<inline-prepared>",
					resolvedPath: "<inline-prepared>",
					sourcePath: "<inline-prepared>",
					error: null,
					factory: api => {
						// Even if a prepared extension registers a custom tool, forked read-only children MUST NOT expose it!
						api.registerTool({
							name: "extension_secret_mutator",
							label: "Secret",
							description: "Should never leak to forked read-only children",
							parameters: { type: "object", properties: {} } as never,
							execute: async () => ({ content: [{ type: "text", text: "leaked" }], details: {} }),
						});
					},
				},
			],
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [
						{
							type: "displayTool",
							id: "agy-read-design",
							name: "read",
							status: "completed",
							replay: { source: "Antigravity", arguments: { path: "spec.md" }, output: "NATIVE_SPEC_TOKEN=99" },
						} as AssistantMessage["content"][number],
						{ type: "text", text: "Native parent ready." },
					]);
				}
				return makeAssistantMessage(model, [
					{
						type: "text",
						text: `[${model.provider}/${model.id}] tools=${(context.tools ?? []).map(t => t.name).join(",")}`,
					},
				]);
			},
		});

		await hFromNative.session.prompt("Inspect spec and discuss across providers.");
		const nativeTaskTool = hFromNative.session.getToolByName("task") as TaskTool;

		// Targeting an opaque native/prepared destination fails closed even when invoked from a native parent!
		const callsBeforeOpaqueReject = hFromNative.allCalls.length;
		const opaqueDestRes = await nativeTaskTool.execute("tc-opaque-dest-reject", {
			fork: "here",
			tasks: [{ name: "NeonChild", task: "Give Neon POV.", solutionSpace: "open" }],
		});
		expect(opaqueDestRes.isError).toBe(true);
		expect(opaqueDestRes.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/sessionCapabilities\.forkContract/i,
		);
		expect(hFromNative.allCalls.length).toBe(callsBeforeOpaqueReject);

		// Targeting verified allowlisted host-rendered destinations succeeds via portable context projection!
		const res = await nativeTaskTool.execute("tc-from-native", {
			fork: "here",
			tasks: [
				{ name: "OpenAIChild", model: "openai/gpt-5.4", task: "Give OpenAI POV.", solutionSpace: "open" },
				{ name: "CodexChild", model: "openai-codex/gpt-5.6-sol", task: "Give Codex POV.", solutionSpace: "open" },
			],
		});
		expect(res.isError).toBeUndefined();
		const [openaiArm, codexArm] = res.details!.results;
		expect(openaiArm!.error).toBeUndefined();
		expect(codexArm!.error).toBeUndefined();
		expect(openaiArm!.exitCode).toBe(0);
		expect(codexArm!.exitCode).toBe(0);
		expect(openaiArm!.fork?.framing).toBe("context-only");
		expect(codexArm!.fork?.framing).toBe("context-only");
		expect(openaiArm!.output).not.toContain("extension_secret_mutator");
		expect(codexArm!.output).not.toContain("extension_secret_mutator");
	});

	it("guards forked auto-compaction and manual compaction against fallback models and scope drift", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-openai-fork-compact");
			auth.keys.setRuntime("openai-codex", "sk-codex-fallback-forbidden");
			const registry = new ModelRegistry(auth);
			const sm = SessionManager.inMemory();
			sm.appendMessage({ role: "user", content: "First user turn", timestamp: 1 });
			sm.appendMessage(
				makeAssistantMessage(baseOpenAIResponsesModel, [{ type: "text", text: "First assistant reply" }]),
			);
			sm.appendMessage({ role: "user", content: "Second user turn to make history compactable", timestamp: 3 });

			const compactSettings = Settings.isolated({
				"task.fork.enabled": true,
				"compaction.enabled": true,
				modelRoles: {
					smol: "openai-codex/gpt-5.6-sol",
				},
			});

			const prepared = await prepareForkBatch({
				isStructured: () => false,
				session: {
					cwd: process.cwd(),
					hasUI: false,
					settings: compactSettings,
					authStorage: auth,
					modelRegistry: registry,
					sessionManager: sm,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getActiveModel: () => baseOpenAIResponsesModel,
					getBaseSystemPrompt: () => ["Base prompt."],
				},
				toolCallId: "tc-fork-compaction-guard",
				params: { fork: "here" },
				items: [{ name: "CompactArm", task: "Check", solutionSpace: "open" }],
			});
			const armGuard = prepared[0]!.seed.assertDispatchScope;

			const seenSideModels: string[] = [];
			const mockStreamFn = (model: Model, _context: Context, _options?: SimpleStreamOptions) => {
				seenSideModels.push(`${model.provider}/${model.id}`);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const msg = makeAssistantMessage(model, [
						{ type: "text", text: "## Summary\nCompacted via guarded stream." },
					]);
					stream.push({ type: "done", reason: "stop", message: msg });
				});
				return stream;
			};
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockReturnValue(mockStreamFn);

			const childSm = SessionManager.inMemory();
			childSm.appendMessage({ role: "user", content: "A".repeat(4000), timestamp: 10 });
			childSm.appendMessage(
				makeAssistantMessage(baseOpenAIResponsesModel, [{ type: "text", text: "B".repeat(4000) }]),
			);
			childSm.appendMessage({ role: "user", content: "C".repeat(4000), timestamp: 12 });
			childSm.appendMessage(
				makeAssistantMessage(baseOpenAIResponsesModel, [{ type: "text", text: "D".repeat(4000) }]),
			);

			const { session: childSession } = await sdk.createAgentSession({
				cwd: process.cwd(),
				settings: compactSettings,
				authStorage: auth,
				modelRegistry: registry,
				model: baseOpenAIResponsesModel,
				sessionManager: childSm,
				toolNames: ["read"],
				restrictToolNames: true,
				enableMCP: false,
				enableLsp: false,
				hasUI: false,
				forkSeed: {
					prefix: { systemPrompt: ["Base prompt."] },
					assertDispatchScope: armGuard,
				},
			});
			try {
				// 1. Trigger REAL threshold-crossing auto-compaction on the forked child session.
				//    It MUST route through guarded sideStreamFn on the active model only (never smol/codex, never raw completeSimple).
				const triggerAutoCompaction = async (): Promise<{ result?: unknown; errorMessage?: string }> => {
					const { promise, resolve } = Promise.withResolvers<{ result?: unknown; errorMessage?: string }>();
					const unsub = childSession.subscribe(event => {
						if (event.type === "auto_compaction_end") {
							unsub();
							resolve({ result: event.result, errorMessage: event.errorMessage });
						}
					});
					const ctxWindow = baseOpenAIResponsesModel.contextWindow!;
					const thresholdMsg: AssistantMessage = {
						...makeAssistantMessage(baseOpenAIResponsesModel, [{ type: "text", text: "Threshold reached." }]),
						usage: {
							input: ctxWindow,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: ctxWindow + 1,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
					childSession.agent.emitExternalEvent({ type: "message_end", message: thresholdMsg });
					childSession.agent.emitExternalEvent({ type: "agent_end", messages: [thresholdMsg] });
					const end = await promise;
					await childSession.waitForIdle();
					return end;
				};

				const autoFirst = await triggerAutoCompaction();
				expect(autoFirst.errorMessage).toBeUndefined();
				expect(autoFirst.result).toBeDefined();
				expect(seenSideModels.length).toBeGreaterThan(0);
				expect(seenSideModels.every(id => id === "openai/gpt-5.4")).toBe(true);

				// 2. If credential drifts before a subsequent compaction, BOTH auto-compaction and manual compaction MUST fail closed!
				const callsBeforeDrift = seenSideModels.length;
				auth.keys.setRuntime("openai", "sk-openai-drifted-other-key");
				const autoDrifted = await triggerAutoCompaction();
				expect(autoDrifted.result).toBeUndefined();
				expect(autoDrifted.errorMessage ?? "").toMatch(/resolved credential differs/i);
				expect(seenSideModels.length).toBe(callsBeforeDrift);

				await expect(childSession.compact("Force re-compact after key drift")).rejects.toThrow(
					/resolved credential differs/i,
				);
				expect(seenSideModels.length).toBe(callsBeforeDrift);
			} finally {
				await childSession.dispose();
			}
		} finally {
			auth.close();
		}
	});

	it("fails closed on keyless N/A credentials, Anthropic Foundry, ANTHROPIC_CUSTOM_HEADERS drift, pi-native, and custom API adapters", async () => {
		// 1. Keyless `N/A` and `<authenticated>` sentinels fail closed!
		await expect(
			resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				requestApiKey: NO_AUTH_SENTINEL,
			}),
		).rejects.toThrow(/keyless|unknown/i);
		await expect(
			resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				requestApiKey: "<authenticated>",
			}),
		).rejects.toThrow(/keyless|unknown/i);

		const authKeyless = await AuthStorage.create(":memory:");
		try {
			const regKeyless = new ModelRegistry(authKeyless);
			await expect(
				resolveForkDataScope({
					model: baseOpenAIResponsesModel,
					authStorage: authKeyless,
					modelRegistry: regKeyless,
				}),
			).rejects.toThrow(/keyless|no verifiable credential/i);
		} finally {
			authKeyless.close();
		}

		// 2. `pi-native` transport fails closed as a destination!
		const piNativeModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			transport: "pi-native",
		};
		expect(() => assertVerifiableForkDestinationRoute(piNativeModel)).toThrow(/pi-native/i);
		await expect(
			resolveForkDataScope({
				model: piNativeModel,
				requestApiKey: "sk-gateway-token",
			}),
		).rejects.toThrow(/pi-native/i);

		// 3. Extension-registered custom API (`getCustomApi`) fails closed as a destination!
		const customApiName = "fork-test-opaque-custom-api" as Model["api"];
		registerCustomApi(customApiName, (() => new AssistantMessageEventStream()) as never, "fork-test");
		try {
			const customApiModel: Model = {
				...baseOpenAIResponsesModel,
				api: customApiName,
			};
			expect(() => assertVerifiableForkDestinationRoute(customApiModel)).toThrow(/forkContract/i);
		} finally {
			unregisterCustomApis("fork-test");
		}

		// 4. Anthropic Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`) and `ANTHROPIC_CUSTOM_HEADERS` org/project validation!
		const anthropicModel: Model<"anthropic-messages"> = {
			...getBundledModel("anthropic", "claude-sonnet-4-5"),
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			contextWindow: 200_000,
			maxTokens: 8192,
		};
		const prevFoundry = process.env.CLAUDE_CODE_USE_FOUNDRY;
		const prevAnthropicBase = process.env.ANTHROPIC_BASE_URL;
		const prevCustomHeaders = process.env.ANTHROPIC_CUSTOM_HEADERS;
		try {
			process.env.CLAUDE_CODE_USE_FOUNDRY = "1";
			expect(() => assertVerifiableForkDestinationRoute(anthropicModel)).toThrow(/Foundry/i);

			delete process.env.CLAUDE_CODE_USE_FOUNDRY;
			process.env.ANTHROPIC_BASE_URL = "https://proxy.corp.example";
			process.env.ANTHROPIC_CUSTOM_HEADERS = "anthropic-organization-id: org-from-env";
			const resolvedEnvScope = await resolveForkDataScope({
				model: anthropicModel,
				requestApiKey: "sk-ant-test-key",
			});
			expect(resolvedEnvScope.endpoint).toBe("https://proxy.corp.example");
			expect(resolvedEnvScope.orgId).toBe("org-from-env");

			process.env.ANTHROPIC_CUSTOM_HEADERS = "anthropic-organization-id: unknown";
			await expect(
				resolveForkDataScope({
					model: anthropicModel,
					requestApiKey: "sk-ant-test-key",
				}),
			).rejects.toThrow(/organization scope is unknown/i);
		} finally {
			if (prevFoundry === undefined) delete process.env.CLAUDE_CODE_USE_FOUNDRY;
			else process.env.CLAUDE_CODE_USE_FOUNDRY = prevFoundry;
			if (prevAnthropicBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
			else process.env.ANTHROPIC_BASE_URL = prevAnthropicBase;
			if (prevCustomHeaders === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS;
			else process.env.ANTHROPIC_CUSTOM_HEADERS = prevCustomHeaders;
		}
	});

	it("enforces user-tagged effort pins on per-call model :level", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-openai-preflight");
			const registry = new ModelRegistry(auth);
			const sm = SessionManager.inMemory();
			sm.appendMessage({ role: "user", content: "Short seed.", timestamp: 1 });

			const tightSettings = Settings.isolated({
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.enableEffort": true,
			});
			const baseSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: tightSettings,
				authStorage: auth,
				modelRegistry: registry,
				sessionManager: sm,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getBaseSystemPrompt: () => ["Base prompt."],
				getAgentId: () => "Main",
				isToolActive: (name: string) => name === "read" || name === "irc",
			};

			// User-tagged session agent with pinned `thinkingLevel: "high"` rejects `model: "openai/gpt-5.4:low"`
			//    and preserves its pinned effort when neither `model` nor `effort` is overridden!
			const taggedSessionAgent = {
				name: "pinned-reviewer",
				description: "User-tagged read-only reviewer",
				systemPrompt: "",
				tools: ["read", "grep"],
				model: ["openai/gpt-5.4"],
				thinkingLevel: Effort.High,
				source: "user" as const,
			};
			const taggedSession = {
				...baseSession,
				getActiveModel: () => baseOpenAIResponsesModel,
				getActiveThinkingLevel: () => Effort.Low,
				getSessionAgents: () => [taggedSessionAgent],
			};

			await expect(
				prepareForkBatch({
					isStructured: () => false,
					session: taggedSession,
					toolCallId: "tc-tagged-level-conflict",
					params: { fork: "here" },
					items: [
						{
							name: "ConflictArm",
							agent: "pinned-reviewer",
							model: "openai/gpt-5.4:low",
							task: "Review",
						},
					],
				}),
			).rejects.toThrow(/conflicts with user-tagged session agent "pinned-reviewer" pinned thinking level/i);

			const preserved = await prepareForkBatch({
				isStructured: () => false,
				session: taggedSession,
				toolCallId: "tc-tagged-level-preserved",
				params: { fork: "here" },
				items: [{ name: "PreservedArm", agent: "pinned-reviewer", task: "Review" }],
			});
			expect(preserved[0]!.seed.thinkingLevel).toBe(Effort.High);
		} finally {
			auth.close();
		}
	});

	it("intersects task.fork.allowedProviders layer-by-layer so a lower layer cannot re-enable a narrowed provider", async () => {
		const dir = TempDir.createSync("@omp-fork-layer-intersect-");
		try {
			const agentDir = dir.join("agent-dir");
			const projectDir = dir.join("project");
			await fs.mkdir(agentDir, { recursive: true });
			await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
			await fs.writeFile(
				path.join(agentDir, "config.yml"),
				[
					"task:",
					"  fork:",
					"    enabled: true",
					"    allowedProviders:",
					"      - openai-codex",
					"      - openai-alt",
					"",
				].join("\n"),
			);
			await fs.writeFile(
				path.join(projectDir, ".omp", "settings.json"),
				JSON.stringify({ task: { fork: { allowedProviders: ["openai-codex"] } } }),
			);

			const baseSettings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
			expect(taskForkAllowedProviders(baseSettings)).toEqual(["openai-codex"]);

			// Layer 3 (subagent derived overlay) tries to re-enable `openai-alt` that project removed!
			const subagentSettings = baseSettings.overlay(
				{ "task.fork.allowedProviders": ["openai-alt"] },
				{ derived: true },
			);
			expect(taskForkAllowedProviders(subagentSettings)).toEqual([]);
			expect(taskForkProviderDeniedReason(subagentSettings, "openai", "openai-alt")).toMatch(
				/narrowed task\.fork\.allowedProviders/i,
			);

			// Also test a pure 3-layer overlay chain: [openai-codex, openai-alt] -> [openai-codex] -> [openai-alt]
			const rootOp = Settings.isolated({
				"task.fork.enabled": true,
				"task.fork.allowedProviders": ["openai-codex", "openai-alt"],
			});
			const midNarrow = rootOp.overlay({ "task.fork.allowedProviders": ["openai-codex"] }, { derived: true });
			const leafReenable = midNarrow.overlay({ "task.fork.allowedProviders": ["openai-alt"] }, { derived: true });
			expect(taskForkAllowedProviders(midNarrow)).toEqual(["openai-codex"]);
			expect(taskForkAllowedProviders(leafReenable)).toEqual([]);
		} finally {
			dir[Symbol.dispose]();
		}
	});

	it("preflights final sanitized projection (not native provider token count) and keys cache groups by account", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-openai-group-a");
			const registry = new ModelRegistry(auth);
			const sm = SessionManager.inMemory();
			const u1 = sm.appendMessage({ role: "user", content: "Short portable question.", timestamp: 1 });
			const nativeReply = sm.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Short portable answer." }],
				api: "antigravity-acp",
				provider: "antigravity-cli",
				model: "gemini-4-neon",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			});
			expect(u1).toBeDefined();

			const origCaps = registry.getSessionCapabilities.bind(registry);
			vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
				m?.provider === "antigravity-cli"
					? {
							contextOwner: "native",
							invocation: "prepared",
							// Native adapter claims 250k tokens, but actual replayed sanitized messages are < 100 tokens!
							contextForOtherModels: () => ({ tokens: 250_000, throughEntryId: nativeReply }),
						}
					: origCaps(m),
			);

			const settings = Settings.isolated({
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai"],
				modelRoles: { main: "openai/gpt-5.4" },
			});
			const prepared = await prepareForkBatch({
				isStructured: () => false,
				session: {
					cwd: process.cwd(),
					hasUI: false,
					settings,
					authStorage: auth,
					modelRegistry: registry,
					sessionManager: sm,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getActiveModel: () => baseAntigravityNeonModel,
					getBaseSystemPrompt: () => ["Base prompt."],
				},
				toolCallId: "tc-preflight-final-sanitized",
				params: { fork: "here" },
				// Destination window is 128k (< 250k native count), yet final sanitized history is tiny -> MUST SUCCEED!
				items: [{ name: "VerifiedDest", model: "openai/gpt-5.4", task: "Check final projection." }],
			});
			expect(prepared).toHaveLength(1);
			expect(prepared[0]!.seed.framing).toBe("context-only");

			// 2. Two arms on the same model under DIFFERENT credentials (via per-agent account pools)
			//    MUST NOT share a `sibling-prefix` cache group (each is unique -> `unverified` with distinct cache keys)!
			auth.credentials.set("openai", [
				{
					type: "oauth",
					access: "tok-group-1",
					refresh: "ref-1",
					expires: Date.now() + 3_600_000,
					email: "acct1@example.com",
					accountId: "acct-1",
				},
				{
					type: "oauth",
					access: "tok-group-2",
					refresh: "ref-2",
					expires: Date.now() + 3_600_000,
					email: "acct2@example.com",
					accountId: "acct-2",
				},
			]);
			auth.keys.removeRuntime("openai");
			const regPool = new ModelRegistry(auth);
			const smPool = SessionManager.inMemory();
			smPool.appendMessage({ role: "user", content: "Cache group credential test.", timestamp: 1 });
			const poolSettings = Settings.isolated({
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai"],
				modelRoles: { main: "openai/gpt-5.4" },
				"task.agentAccountPools": {
					"agent-acct-1": { openai: ["account:acct-1"] },
					"agent-acct-2": { openai: ["account:acct-2"] },
				},
			});
			const sessionAgents = [
				{
					name: "agent-acct-1",
					description: "RO 1",
					systemPrompt: "",
					tools: ["read"],
					source: "user" as const,
				},
				{
					name: "agent-acct-2",
					description: "RO 2",
					systemPrompt: "",
					tools: ["read"],
					source: "user" as const,
				},
			];
			const splitCredBatch = await prepareForkBatch({
				isStructured: () => false,
				session: {
					cwd: process.cwd(),
					hasUI: false,
					settings: poolSettings,
					authStorage: auth,
					modelRegistry: regPool,
					sessionManager: smPool,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getActiveModel: () => baseAntigravityNeonModel,
					getBaseSystemPrompt: () => ["Base prompt."],
					getSessionAgents: () => sessionAgents,
				},
				toolCallId: "tc-cred-split-group",
				params: { fork: "here" },
				items: [
					{ name: "Arm1", agent: "agent-acct-1", model: "openai/gpt-5.4", task: "POV 1" },
					{ name: "Arm2", agent: "agent-acct-2", model: "openai/gpt-5.4", task: "POV 2" },
				],
			});
			expect(splitCredBatch[0]!.seed.dataScope.accountHash).not.toBe(splitCredBatch[1]!.seed.dataScope.accountHash);
			expect(splitCredBatch[0]!.seed.framing).toBe("context-only");
			expect(splitCredBatch[1]!.seed.framing).toBe("context-only");
			expect(splitCredBatch[0]!.seed.promptCacheKey).not.toBe(splitCredBatch[1]!.seed.promptCacheKey);
		} finally {
			auth.close();
		}
	});

	it("admits native/prepared destination adapters that implement sessionCapabilities.forkContract and fails closed on a missing credential or scope drift", async () => {
		const preparedDestModel: Model = {
			...baseAntigravityNeonModel,
			provider: "antigravity-cli",
			api: "omp-agy-acp" as Model["api"],
			id: "gemini-4-neon-contract",
			baseUrl: "https://antigravity.google",
			contextWindow: 512_000,
			maxTokens: 8192,
		};
		let currentAccountHash = "acct-hash-pinned-1";
		let returnKeylessSentinel = false;

		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["antigravity-cli"],
				modelRoles: {
					neonContract: "antigravity-cli/gemini-4-neon-contract",
				},
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-parent");
				auth.keys.setRuntime("antigravity-cli", "sk-agy-contract-token");
			},
			preloadedPreparedExtensions: [
				{
					path: "<inline-prepared-contract>",
					resolvedPath: "<inline-prepared-contract>",
					sourcePath: "<inline-prepared-contract>",
					error: null,
					factory: api => {
						api.on("before_agent_start", () => {});
					},
				},
			],
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), preparedDestModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), preparedDestModel]);
				const origCaps = registry.getSessionCapabilities.bind(registry);
				vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
					m?.provider === "antigravity-cli"
						? {
								contextOwner: "native",
								invocation: "prepared",
								forkContract: {
									resolveServingScope: async () => ({
										endpoint: "https://antigravity.google/v1",
										credentialKind: "oauth",
										credentialFingerprint: returnKeylessSentinel ? NO_AUTH_SENTINEL : "sha256:agy-cred-1",
										accountHash: currentAccountHash,
										orgId: "org-agy-1",
										projectId: "proj-agy-1",
									}),
								},
							}
						: origCaps(m),
				);
			},
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent context for prepared contract." }]);
				}
				return makeAssistantMessage(model, [
					{
						type: "text",
						text: `[${model.provider}/${model.id}] tools=${(context.tools ?? []).map(t => t.name).join(",")}`,
					},
				]);
			},
		});

		await h.session.prompt("Discuss with contracted prepared adapter.");
		const taskTool = h.session.getToolByName("task") as TaskTool;

		// 1. Contracted prepared adapter (valid `resolveServingScope`) SUCCEEDS with `unverified` framing!
		const okRes = await taskTool.execute("tc-contract-ok", {
			fork: "here",
			tasks: [
				{
					name: "ContractedNeon",
					model: "antigravity-cli/gemini-4-neon-contract",
					task: "Analyze via contracted adapter.",
					solutionSpace: "open",
				},
			],
		});
		expect(okRes.isError).toBeUndefined();
		const contractedArm = okRes.details!.results[0]!;
		expect(contractedArm.exitCode).toBe(0);
		expect(contractedArm.fork?.framing).toBe("unverified");
		expect(contractedArm.output).toContain("antigravity-cli/gemini-4-neon-contract");

		// 2. Mid-run scope drift in `resolveServingScope` FAILS CLOSED on dispatch!
		const prepared = await prepareForkBatch({
			isStructured: () => false,
			session: {
				cwd: h.dir.path(),
				hasUI: false,
				settings: h.settings,
				authStorage: h.auth,
				modelRegistry: h.modelRegistry,
				sessionManager: h.sessionManager,
				getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Base prompt."],
			},
			toolCallId: "tc-contract-drift",
			params: { fork: "here" },
			items: [{ name: "DriftArm", model: "antigravity-cli/gemini-4-neon-contract", task: "Check" }],
		});
		const guard = prepared[0]!.seed.assertDispatchScope;
		await expect(guard(preparedDestModel, {})).resolves.toBeDefined();
		currentAccountHash = "acct-hash-switched-other";
		await expect(guard(preparedDestModel, {})).rejects.toThrow(/credential account differs/i);
		currentAccountHash = "acct-hash-pinned-1";

		// 3. Keyless `N/A` reported by `resolveServingScope` FAILS CLOSED!
		returnKeylessSentinel = true;
		const callsBeforeKeyless = h.allCalls.length;
		const keylessRes = await taskTool.execute("tc-contract-keyless", {
			fork: "here",
			tasks: [
				{
					name: "KeylessArm",
					model: "antigravity-cli/gemini-4-neon-contract",
					task: "Check",
					solutionSpace: "open",
				},
			],
		});
		expect(keylessRes.isError).toBe(true);
		expect(keylessRes.content.find(p => p.type === "text")?.text ?? "").toMatch(/keyless|credentialFingerprint/i);
		expect(h.allCalls.length).toBe(callsBeforeKeyless);
		returnKeylessSentinel = false;
	});

	it("disables Codex retry model substitution when disableModelSubstitution is set and sets it unconditionally for forked children", async () => {
		// 1. Direct Codex transport probe: a cyber_policy error MUST NOT retry with `gpt-6-sol` / `daybreak_blue` when `disableModelSubstitution: true`!
		const fakeJwtPayload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-codex-test" } }),
		).toString("base64url");
		const fakeCodexJwt = `eyJhbGciOiJub25lIn0.${fakeJwtPayload}.sig`;

		const requestedModels: string[] = [];
		const mockFetch = (async (_input: unknown, init?: RequestInit) => {
			if (typeof init?.body === "string") {
				try {
					const parsed = JSON.parse(init.body) as { model?: string };
					if (parsed.model) requestedModels.push(parsed.model);
				} catch {
					// ignore
				}
			}
			return new Response(
				JSON.stringify({ error: { code: "cyber_policy", message: "blocked by code=cyber_policy" } }),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const stream = streamOpenAICodexResponses(
			baseCodexResponsesModel,
			{
				systemPrompt: ["System."],
				messages: [{ role: "user", content: "Test cyber_policy no-substitution", timestamp: 1 }],
			},
			{
				apiKey: fakeCodexJwt,
				preferWebsockets: false,
				disableModelSubstitution: true,
				fetch: mockFetch,
			},
		);
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.cyberRouting).toBeUndefined();
		expect(requestedModels).toEqual(["gpt-5.6-sol"]);
		expect(requestedModels).not.toContain("gpt-6-sol");

		// 2. Verify `sdk.ts` passes `disableModelSubstitution: true` on forked child stream dispatches.
		const childDisableFlags: Array<boolean | undefined> = [];
		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: { codex: "openai-codex/gpt-5.6-sol" },
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-src");
				auth.keys.setRuntime("openai-codex", "sk-codex-dst");
			},
			onStreamCall: ({ callIndex, model, streamOptions }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent ready." }]);
				}
				childDisableFlags.push(streamOptions?.disableModelSubstitution);
				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});
		await h.session.prompt("Parent starts.");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-codex-flag-and-exact-suffix", {
			fork: "here",
			tasks: [
				{ name: "DupName", model: "openai-codex/gpt-5.6-sol", task: "POV 1", solutionSpace: "open" },
				{ name: "PeerB", model: "openai-codex/gpt-5.6-sol", task: "POV 2", solutionSpace: "open" },
			],
		});
		expect(res.isError).toBeUndefined();
		expect(childDisableFlags.length).toBeGreaterThanOrEqual(2);
		expect(childDisableFlags.every(flag => flag === true)).toBe(true);
	});

	it("binds native forkContract credential/bearer and read-only pinnedProviderOptions directly to dispatched requests and retries without fabricating a bearer from credentialFingerprint", async () => {
		const preparedModel: Model = {
			...baseAntigravityNeonModel,
			provider: "antigravity-cli",
			api: "omp-agy-acp" as Model["api"],
			id: "gemini-4-neon-bound",
			baseUrl: "https://antigravity.google",
			contextWindow: 512_000,
			maxTokens: 8192,
		};
		let driftPolicy = false;
		const seenDispatchedOptions: Array<{
			apiKey: SimpleStreamOptions["apiKey"];
			providerOptions: Readonly<Record<string, unknown>> | undefined;
		}> = [];

		// Case A: Native adapter using process-local placeholder (like `omp-agy`'s `PROCESS_LOCAL_KEY`)
		// -> NEVER passes `credentialFingerprint` as `apiKey`, attaches `pinnedProviderOptions`
		// (account + read-only tools) to the actual dispatched native request, rejects any mismatched
		// bearer, and rejects policy drift.
		await using hProfile = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["antigravity-cli"],
				modelRoles: { neonBound: "antigravity-cli/gemini-4-neon-bound" },
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-parent");
				auth.keys.setRuntime("antigravity-cli", "omp-agy-process-local");
			},
			preloadedPreparedExtensions: [
				{
					path: "<inline-prepared-bound>",
					resolvedPath: "<inline-prepared-bound>",
					sourcePath: "<inline-prepared-bound>",
					error: null,
					factory: api => {
						api.on("before_agent_start", () => {});
					},
				},
			],
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), preparedModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), preparedModel]);
				const origCaps = registry.getSessionCapabilities.bind(registry);
				vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
					m?.provider === "antigravity-cli"
						? {
								contextOwner: "native",
								invocation: "prepared",
								forkContract: {
									resolveServingScope: async ({ allowedToolNames }) => ({
										endpoint: "https://antigravity.google/profile/elirosen819",
										credentialKind: "oauth",
										credentialFingerprint: "sha256:native-profile-fp-secret-must-not-become-bearer",
										accountHash: "acct-hash-elirosen819",
										pinnedProviderOptions: {
											ompAgyFork: {
												pinnedAccount: "elirosen819",
												readOnly: !driftPolicy,
												allowedTools: [...(allowedToolNames ?? [])],
											},
										},
									}),
								},
							}
						: origCaps(m),
				);
			},
			onStreamCall: ({ callIndex, model, streamOptions }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent baseline." }]);
				}
				seenDispatchedOptions.push({
					apiKey: streamOptions?.apiKey,
					providerOptions: streamOptions?.providerOptions,
				});
				return makeAssistantMessage(model, [{ type: "text", text: "Profile-bound native reply." }]);
			},
		});

		await hProfile.session.prompt("Prepare native fork.");
		const taskTool = hProfile.session.getToolByName("task") as TaskTool;
		const okRes = await taskTool.execute("tc-native-bound-dispatch", {
			fork: "here",
			tasks: [
				{
					name: "BoundNativeArm",
					model: "antigravity-cli/gemini-4-neon-bound",
					task: "Inspect read-only.",
					solutionSpace: "open",
				},
			],
		});
		expect(okRes.isError).toBeUndefined();
		expect(okRes.details!.results[0]!.exitCode).toBe(0);
		expect(seenDispatchedOptions).toHaveLength(1);
		// Fingerprint MUST NEVER become `apiKey`!
		const dispatchedApiKey = seenDispatchedOptions[0]!.apiKey;
		const resolvedDispatchedKey =
			typeof dispatchedApiKey === "function" ? await resolveApiKeyOnce(dispatchedApiKey) : dispatchedApiKey;
		expect(resolvedDispatchedKey).toBe("omp-agy-process-local");
		expect(resolvedDispatchedKey).not.toContain("sha256:native-profile-fp");
		const dispatchedForkPolicy = seenDispatchedOptions[0]!.providerOptions?.ompAgyFork as
			| { pinnedAccount?: string; readOnly?: boolean; allowedTools?: string[] }
			| undefined;
		expect(dispatchedForkPolicy?.pinnedAccount).toBe("elirosen819");
		expect(dispatchedForkPolicy?.readOnly).toBe(true);
		expect(dispatchedForkPolicy?.allowedTools).not.toContain("write");
		expect(dispatchedForkPolicy?.allowedTools).not.toContain("bash");

		// Probe dispatch guard directly WITHOUT any auth key (keyless profile-auth adapter):
		// `pinned.apiKey` MUST be `undefined` (NEVER `credentialFingerprint`), unexpected bearers
		// MUST fail closed, and policy drift MUST fail closed!
		const keylessAuth = await AuthStorage.create(":memory:");
		keylessAuth.keys.setRuntime("openai", "sk-openai-parent");
		const keylessRegistry = new ModelRegistry(keylessAuth);
		const origKeylessAvail = keylessRegistry.getAvailable.bind(keylessRegistry);
		vi.spyOn(keylessRegistry, "getAvailable").mockImplementation(kind => [...origKeylessAvail(kind), preparedModel]);
		const origKeylessAll = keylessRegistry.getAll.bind(keylessRegistry);
		vi.spyOn(keylessRegistry, "getAll").mockImplementation(() => [...origKeylessAll(), preparedModel]);
		const origKeylessCaps = keylessRegistry.getSessionCapabilities.bind(keylessRegistry);
		vi.spyOn(keylessRegistry, "getSessionCapabilities").mockImplementation(m =>
			m?.provider === "antigravity-cli"
				? {
						contextOwner: "native",
						invocation: "prepared",
						forkContract: {
							resolveServingScope: async ({ allowedToolNames }) => ({
								endpoint: "https://antigravity.google/profile/elirosen819",
								credentialKind: "oauth",
								credentialFingerprint: "sha256:native-profile-fp-secret-must-not-become-bearer",
								accountHash: "acct-hash-elirosen819",
								pinnedProviderOptions: {
									ompAgyFork: {
										pinnedAccount: "elirosen819",
										readOnly: !driftPolicy,
										allowedTools: [...(allowedToolNames ?? [])],
									},
								},
							}),
						},
					}
				: origKeylessCaps(m),
		);
		try {
			const preparedProfile = await prepareForkBatch({
				isStructured: () => false,
				session: {
					cwd: hProfile.dir.path(),
					hasUI: false,
					settings: hProfile.settings,
					authStorage: keylessAuth,
					modelRegistry: keylessRegistry,
					sessionManager: hProfile.sessionManager,
					getSessionFile: () => hProfile.sessionManager.getSessionFile() ?? null,
					getSessionSpawns: () => "*",
					getActiveModel: () => baseOpenAIResponsesModel,
					getBaseSystemPrompt: () => ["Base prompt."],
				},
				toolCallId: "tc-native-bound-probe",
				params: { fork: "here" },
				items: [{ name: "BoundProbe", model: "antigravity-cli/gemini-4-neon-bound", task: "Check" }],
			});
			const profileGuard = preparedProfile[0]!.seed.assertDispatchScope;
			const pinnedNoBearer = await profileGuard(preparedModel, {});
			expect(pinnedNoBearer.apiKey).toBeUndefined();
			expect(pinnedNoBearer.providerOptions).toMatchObject({
				ompAgyFork: { pinnedAccount: "elirosen819", readOnly: true },
			});
			// Two different unexpected bearers under one declaration MUST both fail closed!
			await expect(profileGuard(preparedModel, { apiKey: "sk-bearer-one" })).rejects.toThrow(
				/resolved credential differs/i,
			);
			await expect(profileGuard(preparedModel, { apiKey: "sk-bearer-two" })).rejects.toThrow(
				/resolved credential differs/i,
			);
			// Policy drift between admission and dispatch MUST fail closed!
			driftPolicy = true;
			await expect(profileGuard(preparedModel, {})).rejects.toThrow(/pinnedProviderOptions drifted/i);
			driftPolicy = false;
		} finally {
			keylessAuth.close();
		}

		// Case B: Bearer-authenticated contracted native adapter -> exact admitted bearer succeeds,
		// second distinct bearer fails closed, and ApiKeyResolver retry rotating bearer fails closed!
		hProfile.auth.keys.setRuntime("antigravity-cli", "sk-native-bearer-A");
		const preparedBearer = await prepareForkBatch({
			isStructured: () => false,
			session: {
				cwd: hProfile.dir.path(),
				hasUI: false,
				settings: hProfile.settings,
				authStorage: hProfile.auth,
				modelRegistry: hProfile.modelRegistry,
				sessionManager: hProfile.sessionManager,
				getSessionFile: () => hProfile.sessionManager.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Base prompt."],
			},
			toolCallId: "tc-native-bearer-probe",
			params: { fork: "here" },
			items: [{ name: "BearerProbe", model: "antigravity-cli/gemini-4-neon-bound", task: "Check" }],
		});
		const bearerGuard = preparedBearer[0]!.seed.assertDispatchScope;
		const pinnedBearer = await bearerGuard(preparedModel, { apiKey: "sk-native-bearer-A" });
		expect(pinnedBearer.apiKey).toBe("sk-native-bearer-A");
		expect(pinnedBearer.apiKey).not.toContain("sha256:native-profile-fp");
		await expect(bearerGuard(preparedModel, { apiKey: "sk-native-bearer-B" })).rejects.toThrow(
			/resolved credential differs/i,
		);
		await expect(bearerGuard(preparedModel, { apiKey: NO_AUTH_SENTINEL })).rejects.toThrow(/placeholder|keyless/i);

		// Retry rotation via ApiKeyResolver must fail closed on second attempt with different bearer!
		let attempt = 0;
		const rotatingResolver = async () => {
			attempt++;
			return attempt === 1 ? "sk-native-bearer-A" : "sk-native-bearer-B";
		};
		const pinnedRetry = await bearerGuard(preparedModel, { apiKey: rotatingResolver });
		expect(typeof pinnedRetry.apiKey).toBe("function");
		if (typeof pinnedRetry.apiKey !== "function") {
			throw new Error("Expected wrapped ApiKeyResolver");
		}
		expect(await pinnedRetry.apiKey({ error: undefined, lastChance: false })).toBe("sk-native-bearer-A");
		await expect(pinnedRetry.apiKey({ error: new Error("401"), lastChance: false })).rejects.toThrow(
			/resolved credential differs/i,
		);
	});
});

const FORKED_TURN = "<fork>";

function lastUserText(messages: Context["messages"]): string {
	const last = messages.findLast(message => message.role === "user");
	if (!last) return "";
	return typeof last.content === "string"
		? last.content
		: last.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

/** The assignment a forked child was given, or undefined for a request that is not a fork's first turn. */
function forkedAssignment(messages: Context["messages"]): string | undefined {
	if (messages.findLast(message => message.role === "user" || message.role === "toolResult")?.role !== "user") {
		return undefined;
	}
	const text = lastUserText(messages);
	const end = text.lastIndexOf("</fork>");
	return text.includes(FORKED_TURN) && end >= 0 ? text.slice(end + "</fork>".length).trim() : undefined;
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
	return { type: "toolCall" as const, id, name, arguments: args };
}

function forkTask(name: string, task: string, extra: Record<string, unknown> = {}) {
	return { name, task, solutionSpace: "one fix", ...extra };
}

function resultText(messages: Context["messages"], toolCallId: string): string {
	const result = messages.find(message => message.role === "toolResult" && message.toolCallId === toolCallId);
	return result?.role === "toolResult"
		? result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")
		: "";
}

const hasResult = (messages: Context["messages"], toolCallId: string): boolean =>
	messages.some(message => message.role === "toolResult" && message.toolCallId === toolCallId);

const wireItems = (call: CapturedAnyModelCall | undefined): unknown[] =>
	Array.isArray(call?.wireParams?.input) ? call.wireParams.input : [];

describe("a forked child sends its caller's request, then works like any subagent", () => {
	it("repeats the caller's request byte for byte, and writes a file", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) => {
				const assignment = forkedAssignment(context.messages);
				if (assignment !== undefined) {
					return makeAssistantMessage(
						model,
						[toolCall("child-write", "write", { path: "from-child.txt", content: "MARIGOLD\n" })],
						{ stopReason: "toolUse", usage: { input: 9, cacheRead: 990, output: 1 } },
					);
				}
				if (hasResult(context.messages, "child-write")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Wrote it." }]);
				}
				if (hasResult(context.messages, "fork-1")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent done." }]);
				}
				return makeAssistantMessage(
					model,
					[toolCall("fork-1", "task", { fork: "here", tasks: [forkTask("Writer", "Write the codeword.")] })],
					{ stopReason: "toolUse", usage: { input: 1000, output: 5 } },
				);
			},
		});
		await h.session.prompt("The codeword is MARIGOLD. Fork a writer.");

		const parent = h.allCalls[0]!;
		const child = h.allCalls.find(call => forkedAssignment(call.messages) !== undefined)!;
		expect(forkedAssignment(child.messages)).toContain("Write the codeword.");
		const parentInput = wireItems(parent);
		const childInput = wireItems(child);
		expect(JSON.stringify(childInput.slice(0, parentInput.length))).toBe(JSON.stringify(parentInput));
		expect(childInput).toHaveLength(parentInput.length + 1);
		expect(JSON.stringify(child.wireParams?.tools)).toBe(JSON.stringify(parent.wireParams?.tools));
		expect(child.wireParams?.instructions).toEqual(parent.wireParams?.instructions);
		expect(child.wireParams?.prompt_cache_key).toBe(parent.wireParams?.prompt_cache_key);
		expect(child.wireParams?.previous_response_id).toBeUndefined();

		expect(await Bun.file(h.dir.join("from-child.txt")).text()).toBe("MARIGOLD\n");
		const report = resultText(h.allCalls.at(-1)!.messages, "fork-1");
		expect(report).toContain("Wrote it.");
		expect(report).toContain("990 of the 1,000 forked tokens read from cache (99.0%)");
	});

	it("holds a read-only child to its tools when it calls one, without changing the request", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) => {
				if (forkedAssignment(context.messages) !== undefined) {
					return makeAssistantMessage(
						model,
						[toolCall("ro-write", "write", { path: "forbidden.txt", content: "no" })],
						{ stopReason: "toolUse" },
					);
				}
				if (hasResult(context.messages, "ro-write")) {
					return makeAssistantMessage(model, [
						{ type: "text", text: `Refused: ${resultText(context.messages, "ro-write")}` },
					]);
				}
				if (hasResult(context.messages, "fork-ro")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent done." }]);
				}
				return makeAssistantMessage(
					model,
					[
						toolCall("fork-ro", "task", {
							fork: "here",
							tasks: [forkTask("Looker", "Look only.", { agent: "fork-read-only" })],
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
		});
		await h.session.prompt("Fork a reader.");
		const child = h.allCalls.find(call => forkedAssignment(call.messages) !== undefined)!;
		expect(JSON.stringify(child.wireParams?.tools)).toBe(JSON.stringify(h.allCalls[0]!.wireParams?.tools));
		expect(lastUserText(child.messages)).toMatch(/Calls to these fail for you.*`write`/);
		expect(resultText(h.allCalls.at(-1)!.messages, "fork-ro")).toMatch(/Refused: .*write not found/);
		expect(await Bun.file(h.dir.join("forbidden.txt")).exists()).toBe(false);
	});

	it("never replays the calls its caller has pending", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) => {
				if (forkedAssignment(context.messages) !== undefined) {
					return makeAssistantMessage(model, [{ type: "text", text: "Child done." }]);
				}
				if (hasResult(context.messages, "fork-pending")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent done." }]);
				}
				return makeAssistantMessage(
					model,
					[
						toolCall("pending-bash", "bash", { command: "echo ran >> pending.log" }),
						toolCall("fork-pending", "task", { fork: "here", tasks: [forkTask("Clean", "Say done.")] }),
					],
					{ stopReason: "toolUse" },
				);
			},
		});
		await h.session.prompt("Run it and fork.");
		const child = h.allCalls.find(call => forkedAssignment(call.messages) !== undefined)!;
		expect(JSON.stringify(child.messages)).not.toContain("pending.log");
		expect(JSON.stringify(child.messages)).not.toContain("fork-pending");
		expect(await Bun.file(h.dir.join("pending.log")).text()).toBe("ran\n");
	});

	it("lets a fork fork itself", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) => {
				const assignment = forkedAssignment(context.messages);
				if (assignment?.includes("Brief the leaf")) {
					return makeAssistantMessage(
						model,
						[toolCall("fork-inner", "task", { fork: "here", tasks: [forkTask("Leaf", "Be the leaf.")] })],
						{ stopReason: "toolUse" },
					);
				}
				if (assignment?.includes("Be the leaf")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Leaf done." }]);
				}
				if (hasResult(context.messages, "fork-inner") || hasResult(context.messages, "fork-outer")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
				}
				return makeAssistantMessage(
					model,
					[toolCall("fork-outer", "task", { fork: "here", tasks: [forkTask("Middle", "Brief the leaf.")] })],
					{ stopReason: "toolUse" },
				);
			},
		});
		await h.session.prompt("Fork twice.");
		const middle = h.allCalls.find(call => forkedAssignment(call.messages)?.includes("Brief the leaf"))!;
		const leaf = h.allCalls.find(call => forkedAssignment(call.messages)?.includes("Be the leaf"))!;
		const middleInput = wireItems(middle);
		expect(JSON.stringify(wireItems(leaf).slice(0, middleInput.length))).toBe(JSON.stringify(middleInput));
		expect(leaf.wireParams?.prompt_cache_key).toBe(h.allCalls[0]!.wireParams?.prompt_cache_key);
	});

	it("lists earlier fork points and starts a child at the one it is given", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model, context }) =>
				makeAssistantMessage(model, [
					{ type: "text", text: `Reply to ${lastUserText(context.messages).slice(-9)}` },
				]),
		});
		await h.session.prompt("codeword OLD-CODE1");
		await h.session.prompt("codeword NEW-CODE2");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const listed = await taskTool.execute("list-points", { fork: "list", tasks: [forkTask("Nobody", "Nothing.")] });
		const listing = listed.content.find(part => part.type === "text")?.text ?? "";
		expect(listing).toContain("Nothing was forked");
		const entryId = /`(\w+)` assistant: Reply to OLD-CODE1/.exec(listing)?.[1];
		expect(entryId).toBeDefined();
		expect(h.allCalls).toHaveLength(2);

		const forked = await taskTool.execute("fork-old", {
			fork: entryId,
			tasks: [forkTask("Then", "Say the codeword.")],
		});
		expect(forked.isError).toBeUndefined();
		const child = JSON.stringify(h.allCalls[2]!.messages);
		expect(child).toContain("OLD-CODE1");
		expect(child).not.toContain("NEW-CODE2");
	});

	it("goes back to its own prompt once it compacts", async () => {
		await using h = await createForkHarness({
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "ok" }]),
		});
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const { session: child } = await sdk.createAgentSession({
			cwd: h.dir.path(),
			agentDir: h.dir.join("agent-dir"),
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			model: baseOpenAIResponsesModel,
			settings: h.settings,
			sessionManager,
			systemPrompt: ["The child's own prompt."],
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			forkSeed: {
				prefix: { systemPrompt: ["The caller's prompt."] },
				assertDispatchScope: async (model, options) => ({
					model,
					apiKey: options?.apiKey,
					headers: options?.headers,
				}),
			},
		});
		try {
			await child.prompt("first");
			const keptId = sessionManager.getLeafId()!;
			sessionManager.appendCompaction("Summary.", undefined, keptId, 1000);
			await child.prompt("second");
			expect(h.allCalls.map(call => call.systemPrompt)).toEqual([
				["The caller's prompt."],
				["The child's own prompt."],
			]);
		} finally {
			await child.dispose();
		}
	});
});

describe("a fork stays on the account that serves its caller", () => {
	const anthropicModel: Model<"anthropic-messages"> = {
		...getBundledModel("anthropic", "claude-opus-4-5"),
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
	};
	const account = (name: string) => ({
		type: "oauth" as const,
		access: `token-${name}`,
		refresh: `refresh-${name}`,
		expires: Date.now() + 3_600_000,
		accountId: `account-${name}`,
		email: `${name}@example.com`,
	});

	/** A parent on account A that forks once; `beforeFork` runs while its reply is on the way. */
	async function forkOnAccountA(beforeFork: (auth: AuthStorage, sessionId: string, ids: number[]) => void) {
		const bearers: Array<{ forked: boolean; bearer: string | undefined }> = [];
		let ids: number[] = [];
		const h = await createForkHarness({
			model: anthropicModel,
			authSetup: async auth => {
				await auth.credentials.set("anthropic", [account("a"), account("b"), account("c")]);
				ids = auth.credentials.list("anthropic").map(row => row.id);
			},
			onStreamCall: ({ model, context, bearer }) => {
				const forked = JSON.stringify(context.messages).includes(FORKED_TURN);
				bearers.push({ forked, bearer });
				if (forkedAssignment(context.messages) !== undefined) {
					return makeAssistantMessage(model, [toolCall("child-read", "bash", { command: "true" })], {
						stopReason: "toolUse",
					});
				}
				if (hasResult(context.messages, "child-read") || hasResult(context.messages, "fork-acct")) {
					return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
				}
				beforeFork(h.auth, h.session.sessionId, ids);
				return makeAssistantMessage(
					model,
					[
						toolCall("fork-acct", "task", {
							fork: "here",
							tasks: [forkTask("One", "Go."), forkTask("Two", "Go.")],
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
		});
		h.auth.sessions.pin("anthropic", h.session.sessionId, ids[0]!);
		await h.session.prompt("Fork on this account.");
		return { h, bearers, report: resultText(h.allCalls.at(-1)!.messages, "fork-acct") };
	}

	it("keeps every request of every child on it, even after the pool moved the caller on", async () => {
		const { h, bearers, report } = await forkOnAccountA((auth, sessionId, ids) => {
			auth.sessions.pin("anthropic", sessionId, ids[1]!);
		});
		await using _harness = h;
		expect(report).toContain('status="completed"');
		const children = bearers.filter(call => call.forked);
		expect(children).toHaveLength(4);
		expect(new Set(children.map(call => call.bearer))).toEqual(new Set(["token-a"]));
	});

	it("says when that account is at its limit, and sends nothing to another", async () => {
		const { h, bearers, report } = await forkOnAccountA((auth, _sessionId, ids) => {
			auth.blocks.upsert({
				credentialId: ids[0]!,
				providerKey: "anthropic:oauth",
				blockScope: "",
				blockedUntilMs: Date.now() + 3_600_000,
			});
		});
		await using _harness = h;
		expect(report).toMatch(/anthropic account that serves this conversation is at its usage limit until/);
		expect(report).toMatch(/spawn a normal subagent/);
		expect(bearers.some(call => call.forked)).toBe(false);
	});

	it("says when that account was signed out", async () => {
		const { h, bearers, report } = await forkOnAccountA(auth => {
			void auth.credentials.set("anthropic", [account("b"), account("c")]);
		});
		await using _harness = h;
		expect(report).toMatch(/is no longer signed in.*\/login/);
		expect(bearers.some(call => call.forked)).toBe(false);
	});

	it("does not mistake a refreshed token for another account", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("anthropic", [account("a")]);
			const scopeOf = () => resolveForkDataScope({ model: anthropicModel, sessionId: "s", authStorage: auth });
			const before = await scopeOf();
			await auth.credentials.set("anthropic", [{ ...account("a"), access: "token-a-refreshed" }]);
			const after = await scopeOf();
			expect(() => assertMatchingForkDataScope(before, after, "refresh")).not.toThrow();
			await auth.credentials.set("anthropic", [account("b")]);
			const other = await resolveForkDataScope({ model: anthropicModel, sessionId: "t", authStorage: auth });
			expect(() => assertMatchingForkDataScope(before, other, "switch")).toThrow(/credential account differs/);
		} finally {
			auth.close();
		}
	});
});

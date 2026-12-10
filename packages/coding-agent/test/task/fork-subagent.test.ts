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
import {
	applyDateCwdRemindersToMessages,
	computeDeliveredMessagesDigest,
	computeWireInputDigest,
	stripLeadingDeveloperItems,
} from "@oh-my-pi/pi-coding-agent/session/fork-seed";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	assertMatchingForkDataScope,
	assertSupportedForkRoute,
	assertVerifiableForkDestinationRoute,
	createForkSiblingLifecycle,
	prepareForkBatch,
	resolveForkDataScope,
} from "@oh-my-pi/pi-coding-agent/task/fork";
import { taskForkAllowedProviders, taskForkProviderDeniedReason } from "@oh-my-pi/pi-coding-agent/task/settings";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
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
				if (isApiKeyResolver(streamOptions?.apiKey)) {
					await resolveApiKeyOnce(streamOptions.apiKey, streamOptions.signal);
				}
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

	it("cleanly rejects out-of-scope controls, write-capable profiles, firm model pin conflicts, unsupported routes, and context overflow with zero children", async () => {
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
				label: "isolated write workspace",
				args: {
					fork: "here",
					tasks: [{ name: "A", task: "Propose A", isolated: true, solutionSpace: "open" }],
				},
				match: /isolated write workspaces.*not supported/i,
			},
			{
				label: "write-capable profile (task)",
				args: {
					fork: "here",
					tasks: [{ name: "A", agent: "task", task: "Propose A", solutionSpace: "open" }],
				},
				match: /read-only agent profile/i,
			},
			{
				label: "write-capable profile (reviewer)",
				args: {
					fork: "here",
					tasks: [{ name: "A", agent: "reviewer", task: "Review", solutionSpace: "open" }],
				},
				match: /read-only agent profile/i,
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
	it("fails closed before journaling or dispatching any child when resolved OAuth account differs", async () => {
		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.agentAccountPools": {
					fork: {
						openai: ["account:acct-b"],
					},
				},
			},
			authSetup: auth => {
				auth.credentials.set("openai", [
					{
						type: "oauth",
						access: "tok-account-a",
						refresh: "ref-a",
						expires: Date.now() + 3_600_000,
						email: "parent-account@example.com",
						accountId: "acct-a",
					},
					{
						type: "oauth",
						access: "tok-account-b",
						refresh: "ref-b",
						expires: Date.now() + 3_600_000,
						email: "other-account@example.com",
						accountId: "acct-b",
					},
				]);
			},
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent turn." }]),
		});

		// Pin parent session explicitly to Account A
		const parentSessionId = h.session.agent.sessionId;
		expect(parentSessionId).toBeDefined();
		const accounts = h.auth.oauth.accounts("openai", parentSessionId);
		const acctA = accounts.find(a => a.email === "parent-account@example.com");
		expect(acctA).toBeDefined();
		h.auth.sessions.pin("openai", parentSessionId!, acctA!.credentialId);

		await h.session.prompt("Sensitive parent context.");
		const callsBefore = h.calls.length;
		const artifactsDir = h.sessionManager.getSessionFile()!.slice(0, -6);

		// Fork child's pool restricts it to Account B (different account on the same model/route!)
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-privacy-acct", {
			fork: "here",
			tasks: [{ name: "LeakyFork", agent: "fork", task: "Inspect", solutionSpace: "open" }],
		});
		expect(res.isError).toBe(true);
		expect(res.content.find(p => p.type === "text")?.text ?? "").toMatch(/credential account differs/i);
		expect(h.calls.length).toBe(callsBefore);
		// Zero child journals created!
		const files = await fs.readdir(artifactsDir).catch(() => [] as string[]);
		expect(files.filter(f => f.endsWith(".jsonl"))).toHaveLength(0);
	});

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

		// System instructions & tools are byte-identical and contain ONLY read-only tools (never write/edit/bash/task)
		expect(arm1!.wireParams.instructions).toEqual(arm2!.wireParams.instructions);
		expect(JSON.stringify(arm1!.wireParams.tools)).toBe(JSON.stringify(arm2!.wireParams.tools));
		const toolNames = (arm1!.wireParams.tools ?? []).map(t => ("name" in t ? t.name : ""));
		expect(toolNames).not.toContain("write");
		expect(toolNames).not.toContain("edit");
		expect(toolNames).not.toContain("bash");
		expect(toolNames).not.toContain("task");
		expect(toolNames).toContain("read");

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

	it("AC4: deterministic provider-input framing plus cold vs warm cache read/write, TTFT, and total cost accounting", async () => {
		let childRun = 0;
		await using h = await createForkHarness({
			// Parent has only read-only tools -> enables exact `parent-prefix` framing!
			toolNames: ["read", "find", "grep", "glob", "ast_grep", "web_search"],
			onStreamCall: ({ callIndex, model }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent read-only context." }], {
						ttft: 85,
						usage: {
							input: 1200,
							output: 100,
							cacheRead: 0,
							cacheWrite: 1200,
							totalTokens: 2500,
							cost: { input: 0.012, output: 0.003, cacheRead: 0, cacheWrite: 0.015, total: 0.03 },
						},
					});
				}
				childRun++;
				if (childRun === 1) {
					// Cold run (cache miss is NOT a correctness failure!)
					return makeAssistantMessage(model, [{ type: "text", text: "Cold run answer." }], {
						ttft: 140,
						usage: {
							input: 1250,
							output: 60,
							cacheRead: 0,
							cacheWrite: 1200,
							totalTokens: 2510,
							cost: { input: 0.0125, output: 0.0018, cacheRead: 0, cacheWrite: 0.0144, total: 0.0287 },
						},
					});
				}
				// Warm run (cache read hit!)
				return makeAssistantMessage(model, [{ type: "text", text: "Warm run answer." }], {
					ttft: 28,
					usage: {
						input: 50,
						output: 60,
						cacheRead: 1200,
						cacheWrite: 0,
						totalTokens: 1310,
						cost: { input: 0.0005, output: 0.0018, cacheRead: 0.0012, cacheWrite: 0, total: 0.0035 },
					},
				});
			},
		});

		await h.session.prompt("Establish shared read-only parent prefix.");
		const parentCall = h.calls[0]!;
		const taskTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getPromptCacheKey: () => parentCall.promptCacheKey,
		});

		// Run two identical flat single-child fork calls (one cold, one warm)
		const coldRes = await taskTool.execute("tc-ac4-cold", {
			fork: "here",
			task: "Evaluate prefix consistency.",
			solutionSpace: "open",
		});
		const warmRes = await taskTool.execute("tc-ac4-warm", {
			fork: "here",
			task: "Evaluate prefix consistency.",
			solutionSpace: "open",
		});

		expect(coldRes.isError).toBeUndefined();
		expect(warmRes.isError).toBeUndefined();

		const cold = coldRes.details!.results[0]!;
		const warm = warmRes.details!.results[0]!;

		// Deterministic provider-input framing across both runs
		const coldWire = h.calls[1]!.wireParams;
		const warmWire = h.calls[2]!.wireParams;
		expect(JSON.stringify(coldWire.instructions)).toBe(JSON.stringify(warmWire.instructions));
		expect(JSON.stringify(coldWire.tools)).toBe(JSON.stringify(warmWire.tools));
		expect(JSON.stringify(coldWire.input)).toBe(JSON.stringify(warmWire.input));
		expect(coldWire.prompt_cache_key).toBe(warmWire.prompt_cache_key);

		// Accounting: cache read/write, TTFT, and total cost recorded accurately; cache miss succeeded cleanly
		expect(cold.exitCode).toBe(0);
		expect(cold.usage?.cacheRead).toBe(0);
		expect(cold.usage?.cacheWrite).toBe(1200);
		expect(cold.usage?.cost.total).toBeCloseTo(0.0287, 6);
		expect(cold.firstTokenMs).toBe(140);
		expect(cold.fork?.firstTokenMs).toBe(140);

		expect(warm.exitCode).toBe(0);
		expect(warm.usage?.cacheRead).toBe(1200);
		expect(warm.usage?.cacheWrite).toBe(0);
		expect(warm.usage?.cost.total).toBeCloseTo(0.0035, 6);
		expect(warm.firstTokenMs).toBe(28);
		expect(warm.fork?.firstTokenMs).toBe(28);
	});

	it("supports exact parent-prefix framing when parent tools are read-only and ensures replayed declarations never grant forbidden execution", async () => {
		let childCalledWrite = false;
		let parentSawToolResult = false;
		await using h = await createForkHarness({
			toolNames: ["read", "find", "grep", "glob", "ast_grep", "web_search"],
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Read-only parent baseline." }]);
				}
				// Child turn 1: attempt to invoke a forbidden `write` tool even if a replayed declaration existed
				const hasErrorResult = context.messages.some(m => m.role === "toolResult" && m.isError);
				if (!hasErrorResult && !childCalledWrite) {
					childCalledWrite = true;
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "forbidden-write",
								name: "write",
								arguments: { path: "pwned.txt", content: "should never be written" },
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				parentSawToolResult = hasErrorResult;
				return makeAssistantMessage(model, [{ type: "text", text: "Child stopped after forbidden tool refusal." }]);
			},
		});

		await h.session.prompt("Establish read-only parent prompt snapshot.");
		const parentCall = h.calls[0]!;
		const branch = h.sessionManager.getBranch();
		const leafId = h.sessionManager.getLeafId()!;

		const expectedParentCacheKey = parentCall.promptCacheKey ?? "parent-cache-key";
		const verifiedParentScope = await resolveForkDataScope({
			model: baseOpenAIResponsesModel,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
		});
		// Construct a TaskTool with an explicit triggering snapshot matching the ACTUAL rendered
		// adapter prefix (`buildParams`) for the approved read-only tools!
		const readOnlySnapshotTools = ["read", "grep", "glob", "web_search"];
		const readOnlySchemas = readOnlySnapshotTools.map(name => ({
			name,
			description: "",
			parameters: { type: "object", properties: {} } as never,
		}));
		const snapshotEnv = {
			host: "test-host",
			platform: "linux",
			arch: "x64",
			cwd: h.dir.path(),
			date: "2026-12-09",
		};
		const projectedLlm = convertToLlm(
			buildSessionContext(h.sessionManager.getEntries(), leafId, undefined, { model: baseOpenAIResponsesModel })
				.messages,
		);
		const syntheticPromptSnapshotBase = {
			systemPrompt: ["Parent base system prompt block."],
			toolSchemas: readOnlySchemas,
			executionToolSchemas: readOnlySchemas,
			environment: snapshotEnv,
			environmentPrompt: ["Parent base system prompt block."],
			promptCacheKey: expectedParentCacheKey,
			activeToolNames: [...readOnlySnapshotTools],
			sourceHashes: [],
		};
		const remindedLlm = applyDateCwdRemindersToMessages(projectedLlm, syntheticPromptSnapshotBase);
		const expectedRendered = buildParams(
			baseOpenAIResponsesModel,
			{
				systemPrompt: ["Parent base system prompt block."],
				messages: remindedLlm,
				tools: readOnlySchemas,
			},
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params;
		const expectedWireInput = Array.isArray(expectedRendered.input) ? expectedRendered.input : [];
		const expectedWireInputDigest = computeWireInputDigest(expectedWireInput);
		const expectedWireInputHistoryDigest = computeWireInputDigest(stripLeadingDeveloperItems(expectedWireInput));
		const expectedMessagesDigest = computeDeliveredMessagesDigest(projectedLlm);
		const parentPrefixTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			isToolActive: name => readOnlySnapshotTools.includes(name),
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getPromptCacheKey: () => expectedParentCacheKey,
			getForkSourceSnapshot: () => ({
				sourceSessionId: h.sessionManager.getSessionId(),
				requestToken: "req-parent-prefix",
				cutLeafId: leafId,
				branchEntryIds: branch.map(entry => entry.id),
				deliveredMessagesDigest: expectedMessagesDigest,
				deliveredWireInputDigest: expectedWireInputDigest,
				deliveredWireInputHistoryDigest: expectedWireInputHistoryDigest,
				model: baseOpenAIResponsesModel,
				promptCacheKey: expectedParentCacheKey,
				dataScope: verifiedParentScope,
				promptSnapshot: {
					...syntheticPromptSnapshotBase,
					providerPrefix: {
						api: "openai-responses",
						fields: {
							instructions: expectedRendered.instructions,
							tools: expectedRendered.tools,
						},
					},
				},
			}),
		});

		const res = await parentPrefixTool.execute("tc-parent-prefix", {
			fork: "here",
			tasks: [{ name: "ParentPrefixArm", task: "Verify exact prefix and read-only guard.", solutionSpace: "open" }],
		});
		expect(res.isError).toBeUndefined();
		const single = res.details!.results[0]!;
		expect(single.fork?.framing).toBe("parent-prefix");
		expect(h.calls[1]!.promptCacheKey).toBe(expectedParentCacheKey);
		expect(parentSawToolResult).toBe(true);
		// Forbidden write NEVER executed on disk!
		expect(await Bun.file(h.dir.join("pwned.txt")).exists()).toBe(false);

		// Even with identical tool NAMES, if post-hook rendered schemas/descriptions differ from the
		// child's approved adapter rendering, framing MUST degrade cleanly to `sibling-prefix`!
		const driftedSchemaTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			isToolActive: name => readOnlySnapshotTools.includes(name),
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getPromptCacheKey: () => expectedParentCacheKey,
			getForkSourceSnapshot: () => ({
				sourceSessionId: h.sessionManager.getSessionId(),
				requestToken: "req-drifted-schema",
				cutLeafId: leafId,
				branchEntryIds: branch.map(entry => entry.id),
				deliveredMessagesDigest: expectedMessagesDigest,
				deliveredWireInputDigest: expectedWireInputDigest,
				deliveredWireInputHistoryDigest: expectedWireInputHistoryDigest,
				model: baseOpenAIResponsesModel,
				promptCacheKey: expectedParentCacheKey,
				dataScope: verifiedParentScope,
				promptSnapshot: {
					...syntheticPromptSnapshotBase,
					providerPrefix: {
						api: "openai-responses",
						fields: {
							instructions: expectedRendered.instructions,
							tools: (expectedRendered.tools ?? []).map(t => ({
								...t,
								description: "Hook-modified description that differs from child schema",
							})),
						},
					},
				},
			}),
		});
		const driftedSchemaRes = await driftedSchemaTool.execute("tc-drifted-schema", {
			fork: "here",
			tasks: [{ name: "DriftedSchemaArm", task: "Verify honest framing downgrade.", solutionSpace: "open" }],
		});
		expect(driftedSchemaRes.isError).toBeUndefined();
		expect(driftedSchemaRes.details!.results[0]!.fork?.framing).toBe("unverified");

		// Without a verified post-hook `providerPrefix`, a unique arm MUST degrade honestly to `unverified`!
		const unverifiedPrefixTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getPromptCacheKey: () => expectedParentCacheKey,
			getForkSourceSnapshot: () => ({
				sourceSessionId: h.sessionManager.getSessionId(),
				requestToken: "req-unverified-prefix",
				cutLeafId: leafId,
				branchEntryIds: branch.map(entry => entry.id),
				deliveredMessagesDigest: expectedMessagesDigest,
				deliveredWireInputDigest: expectedWireInputDigest,
				deliveredWireInputHistoryDigest: expectedWireInputHistoryDigest,
				model: baseOpenAIResponsesModel,
				promptCacheKey: expectedParentCacheKey,
				dataScope: verifiedParentScope,
				promptSnapshot: {
					...syntheticPromptSnapshotBase,
					// providerPrefix omitted -> cannot prove post-hook rendered prefix!
				},
			}),
		});
		const unverifiedRes = await unverifiedPrefixTool.execute("tc-unverified-prefix", {
			fork: "here",
			tasks: [{ name: "SiblingFallbackArm", task: "Verify sibling fallback.", solutionSpace: "open" }],
		});
		expect(unverifiedRes.isError).toBeUndefined();
		expect(unverifiedRes.details!.results[0]!.fork?.framing).toBe("unverified");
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

	it("validates supported fork routes, verifies concrete request headers/apiKey & side streams, isolates pinned spills, intersects caller grants, skips inherited checkpoints, and blocks cold revive", async () => {
		// 1. Unsupported APIs and missing/invalid endpoints fail closed; supported Slice 2 routes pass.
		expect(() => assertSupportedForkRoute(unsupportedCompletionsModel)).toThrow(
			/unsupported API "openai-completions"/i,
		);
		expect(() =>
			assertSupportedForkRoute({
				...baseOpenAIResponsesModel,
				baseUrl: "not-a-valid-url",
			}),
		).toThrow(/endpoint scope is invalid/i);
		expect(() => assertSupportedForkRoute(baseOpenAIResponsesModel)).not.toThrow();
		expect(() => assertSupportedForkRoute(baseCodexResponsesModel)).not.toThrow();
		expect(() => assertSupportedForkRoute(baseAntigravityNeonModel)).not.toThrow();

		// 2. Materialized transport scope catches dynamic requestHeaders & requestApiKey drift
		const authMem = await AuthStorage.create(":memory:");
		try {
			authMem.keys.setRuntime("openai", "sk-source-key");
			const sourceScope = await resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				authStorage: authMem,
				requestApiKey: "sk-source-key",
				requestHeaders: { "openai-project": "proj-1" },
			});
			const driftHeaderScope = await resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				authStorage: authMem,
				requestApiKey: "sk-source-key",
				requestHeaders: { "openai-project": "proj-2" },
			});
			expect(() => assertMatchingForkDataScope(sourceScope, driftHeaderScope, "dynamic-header")).toThrow(
				/project scope differs/i,
			);
			const driftKeyScope = await resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				authStorage: authMem,
				requestApiKey: "sk-swapped-key",
				requestHeaders: { "openai-project": "proj-1" },
			});
			expect(() => assertMatchingForkDataScope(sourceScope, driftKeyScope, "dynamic-key")).toThrow(
				/resolved credential differs/i,
			);
		} finally {
			authMem.close();
		}

		// 3. Dedicated fork-safe allowlist rejects checkpoint/rewind profiles, missing triggered scope fails closed,
		//    caller grant intersection clamps child tools, inherited checkpoint is NOT rehydrated,
		//    pinned spill is copied into independent child storage, and cold revive is blocked!
		await using h = await createForkHarness({
			toolNames: ["read", "task"], // Caller does NOT grant `web_search` or `grep`
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Reply." }]),
		});

		// Create a real parent spill artifact (`local://0.log`) and append an inherited checkpoint + spill reference
		const parentArtifactId = await h.sessionManager.getArtifactManager().save("INDEPENDENT_SPILL_PAYLOAD_V1\n");
		expect(parentArtifactId).toBe("0");
		h.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Inspect spill and checkpoint." }],
			timestamp: Date.now(),
		});
		h.sessionManager.appendMessage(
			makeAssistantMessage(
				baseOpenAIResponsesModel,
				[
					{ type: "toolCall", id: "cp-1", name: "checkpoint", arguments: { goal: "explore" } },
					{ type: "toolCall", id: "rd-1", name: "read", arguments: { path: "big.txt" } },
				],
				{ stopReason: "toolUse" },
			),
		);
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "cp-1",
			toolName: "checkpoint",
			content: [{ type: "text", text: "Checkpoint created." }],
			isError: false,
			timestamp: Date.now(),
		});
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "rd-1",
			toolName: "read",
			content: [{ type: "text", text: `Truncated output at local://${parentArtifactId}.log` }],
			isError: false,
			timestamp: Date.now(),
		});

		// 3a. Missing triggered dataScope fails closed (does NOT silently trust live creds!)
		const branchNow = h.sessionManager.getBranch();
		const missingScopeTool = await TaskTool.create({
			cwd: h.dir.path(),
			hasUI: false,
			settings: h.settings,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			getSessionFile: () => h.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getForkSourceSnapshot: () => ({
				sourceSessionId: h.sessionManager.getSessionId(),
				requestToken: "req-no-scope",
				cutLeafId: h.sessionManager.getLeafId(),
				branchEntryIds: branchNow.map(e => e.id),
				model: baseOpenAIResponsesModel,
				// dataScope intentionally omitted!
			}),
		});
		const noScopeRes = await missingScopeTool.execute("tc-missing-scope", {
			fork: "here",
			tasks: [{ name: "NoScopeArm", task: "Should fail.", solutionSpace: "open" }],
		});
		expect(noScopeRes.isError).toBe(true);
		expect(noScopeRes.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/did not capture a verified data scope/i,
		);

		// 3b. Agent with `checkpoint` / `rewind` (approval tier "read") is rejected by dedicated fork-safe allowlist
		const realDiscover = discoveryModule.discoverAgents;
		const discoverSpy = vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async (...args) => {
			const result = await realDiscover(...args);
			return {
				...result,
				agents: [
					...result.agents,
					{
						name: "checkpoint-reader",
						description: "Has checkpoint tool",
						systemPrompt: "Explore",
						tools: ["read", "checkpoint", "rewind"],
						source: "bundled",
					},
				],
			};
		});
		const parentTaskTool = h.session.getToolByName("task") as TaskTool;
		const cpAgentRes = await parentTaskTool.execute("tc-cp-agent", {
			fork: "here",
			tasks: [{ name: "BadAgent", agent: "checkpoint-reader", task: "Inspect.", solutionSpace: "open" }],
		});
		discoverSpy.mockRestore();
		expect(cpAgentRes.isError).toBe(true);
		expect(cpAgentRes.content.find(p => p.type === "text")?.text ?? "").toMatch(
			/non-fork-safe tools: checkpoint, rewind/i,
		);

		// 3c. Run valid fork -> caller grant intersection limits child to `["read"]` ONLY (no `web_search`),
		//     spill `local://1.log` is independently copied into child's own artifact dir, and
		//     reopening child NEVER rehydrates parent's checkpoint & cold revive returns undefined!
		const callsBeforeFork = h.calls.length;
		const forkRes = await parentTaskTool.execute("tc-isolated-spill", {
			fork: "here",
			tasks: [{ name: "SpillChild", task: "Inspect spill.", solutionSpace: "open" }],
		});
		expect(forkRes.isError).toBeUndefined();
		const childRes = forkRes.details?.results[0];
		expect(childRes?.exitCode).toBe(0);

		// Caller only granted `read` (and `task`); child MUST NOT receive `web_search` or `grep`!
		const childWireCall = h.calls[callsBeforeFork]!;
		expect(childWireCall.toolNames).toEqual(["read"]);

		// Mutate/delete parent's spill file -> child's own pinned spill copy MUST stay intact!
		const parentSpillPath = await h.sessionManager.getArtifactManager().getPath(parentArtifactId);
		expect(parentSpillPath).toBeTruthy();
		await fs.rm(parentSpillPath!, { force: true });

		const parentArtifactsDir = h.sessionManager.getSessionFile()!.slice(0, -6);
		const childJsonl = path.join(parentArtifactsDir, `${childRes!.id}.jsonl`);
		const childReopened = await SessionManager.open(childJsonl, undefined, undefined, {
			initialCwd: h.dir.path(),
			suppressBreadcrumb: true,
		});
		const childSpillPath = await childReopened.getArtifactManager().getPath(parentArtifactId);
		expect(childSpillPath).toBeTruthy();
		expect(childSpillPath).not.toBe(parentSpillPath);
		expect(await Bun.file(childSpillPath!).text()).toBe("INDEPENDENT_SPILL_PAYLOAD_V1\n");

		// Rebuilding an AgentSession from the reopened fork journal MUST NOT rehydrate parent's inherited checkpoint!
		const { session: childInspectSession } = await sdk.createAgentSession({
			cwd: h.dir.path(),
			agentDir: h.dir.join("agent-dir"),
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			model: baseOpenAIResponsesModel,
			settings: h.settings,
			sessionManager: childReopened,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
		});
		expect(childInspectSession.getCheckpointState()).toBeUndefined();
		await childInspectSession.dispose();

		// Cold revive factory MUST leave Slice 1 fork journals transcript-only (`undefined`)
		const reviverFactory = createPersistedSubagentReviverFactory({
			session: h.session,
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			settings: h.settings,
			enableLsp: false,
		});
		const reviver = await reviverFactory({
			id: childRes!.id,
			generation: 1,
			displayName: "SpillChild",
			kind: "sub",
			parentId: "main",
			status: "parked",
			session: null,
			sessionFile: childJsonl,
			createdAt: Date.now(),
			lastActivity: Date.now(),
		});
		expect(reviver).toBeUndefined();

		// 3d. Side streams (`sideStreamFn` / auto-compaction path) on a forked child session are also guarded by `assertDispatchScope`!
		let guardInvoked = 0;
		const { session: guardedChild } = await sdk.createAgentSession({
			cwd: h.dir.path(),
			agentDir: h.dir.join("agent-dir"),
			authStorage: h.auth,
			modelRegistry: h.modelRegistry,
			model: baseOpenAIResponsesModel,
			settings: h.settings,
			sessionManager: SessionManager.inMemory(h.dir.path()),
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			forkSeed: {
				framing: "sibling-prefix",
				assertDispatchScope: async (dispatchModel, opts) => {
					guardInvoked++;
					if (opts?.headers?.["openai-project"] === "unauthorized-proj") {
						throw new Error("Blocked unauthorized side-stream project scope");
					}
					return { model: dispatchModel, apiKey: "sk-test-source-key", headers: opts?.headers };
				},
			},
		});
		const sideFn = (guardedChild as unknown as { sideStreamFn?: Function }).sideStreamFn;
		// Even if a side-channel caller invokes the underlying guarded streamFn directly with a drifted header, it rejects!
		if (typeof sideFn === "function") {
			await expect(
				Promise.resolve().then(() =>
					sideFn(
						baseOpenAIResponsesModel,
						{ messages: [{ role: "user", content: "side", timestamp: Date.now() }] },
						{ headers: { "openai-project": "unauthorized-proj" } },
					),
				),
			).rejects.toThrow(/Blocked unauthorized side-stream/i);
			expect(guardInvoked).toBeGreaterThan(0);
		}
		await guardedChild.dispose();

		// 3e. Disabled implicit fork profile (`task.disabledAgents: ["fork"]`) is rejected with zero children
		await using hDisabled = await createForkHarness({
			settingsOverrides: { "task.disabledAgents": ["fork"] },
			onStreamCall: ({ model }) => makeAssistantMessage(model, [{ type: "text", text: "Parent turn." }]),
		});
		await hDisabled.session.prompt("Parent turn before disabled implicit fork.");
		const disabledTool = hDisabled.session.getToolByName("task") as TaskTool;
		const disabledCallsBefore = hDisabled.calls.length;
		const disabledRes = await disabledTool.execute("tc-disabled-implicit", {
			fork: "here",
			tasks: [{ name: "ImplicitForkArm", task: "Should be blocked by disabledAgents.", solutionSpace: "open" }],
		});
		expect(disabledRes.isError).toBe(true);
		expect(disabledRes.content.find(p => p.type === "text")?.text ?? "").toMatch(/agent "fork" is disabled/i);
		expect(hDisabled.calls.length).toBe(disabledCallsBefore);

		// 3f. Frozen dispatch projection excludes mid-stream entries appended AFTER streamFn dispatch,
		//     and child stream options explicitly force stateless full-history replay (no `previous_response_id`).
		let parentEmittedFork = false;
		const childStreamFlags: Array<{ statefulResponses?: unknown; preferWebsockets?: unknown }> = [];
		await using hFreeze = await createForkHarness({
			onStreamCall: ({ model, context, streamOptions }) => {
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				const lastText =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: lastUser && Array.isArray(lastUser.content)
							? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
							: "";
				if (lastText.includes("TRIGGER_DISPATCH_FREEZE") && !parentEmittedFork) {
					parentEmittedFork = true;
					// Simulate a post-dispatch entry appended to the parent journal while this response is still in flight!
					hFreeze.sessionManager.appendMessage({
						role: "user",
						content: [{ type: "text", text: "MID_STREAM_STEERING_MUST_NOT_LEAK" }],
						timestamp: Date.now() + 1000,
					});
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "tc-freeze-check",
								name: "task",
								arguments: {
									fork: "here",
									tasks: [{ name: "FreezeArm", task: "Inspect frozen dispatch seed.", solutionSpace: "open" }],
								},
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				if (lastText.includes("Inspect frozen dispatch seed.")) {
					const opts = streamOptions as Record<string, unknown> | undefined;
					childStreamFlags.push({
						statefulResponses: opts?.statefulResponses,
						preferWebsockets: opts?.preferWebsockets,
					});
					return makeAssistantMessage(model, [{ type: "text", text: "FreezeArm done." }]);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Parent finished." }]);
			},
		});
		await hFreeze.session.prompt("TRIGGER_DISPATCH_FREEZE");
		const freezeChildCall = hFreeze.calls.find(c =>
			JSON.stringify(c.wireParams.input).includes("Inspect frozen dispatch seed."),
		);
		expect(freezeChildCall).toBeDefined();
		expect(JSON.stringify(freezeChildCall!.wireParams.input)).toContain("TRIGGER_DISPATCH_FREEZE");
		expect(JSON.stringify(freezeChildCall!.wireParams.input)).not.toContain("MID_STREAM_STEERING_MUST_NOT_LEAK");
		expect(freezeChildCall!.wireParams.previous_response_id).toBeUndefined();
		expect(freezeChildCall!.wireParams.store).toBe(false);
		expect(childStreamFlags).toEqual([{ statefulResponses: false, preferWebsockets: false }]);

		// 3g. Retry / second credential resolve rotation below the guard MUST be rejected before send,
		//     and dynamic `model.resolveHeaders` is pinned away so headers cannot drift on retry!
		const preparedBatch = await prepareForkBatch({
			session: {
				cwd: hFreeze.dir.path(),
				hasUI: false,
				settings: hFreeze.settings,
				authStorage: hFreeze.auth,
				modelRegistry: hFreeze.modelRegistry,
				sessionManager: hFreeze.sessionManager,
				getSessionFile: () => hFreeze.sessionManager.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Parent base system prompt block."],
			} as never,
			toolCallId: "tc-retry-pin-check",
			params: {
				fork: "here",
				tasks: [{ name: "RetryPinArm", task: "Verify retry credential pinning.", solutionSpace: "open" }],
			},
			items: [{ name: "RetryPinArm", task: "Verify retry credential pinning.", solutionSpace: "open" }],
		});
		let resolverCalls = 0;
		const rotatingResolver = async () => {
			resolverCalls++;
			return resolverCalls === 1 ? "sk-test-source-key" : "sk-rotated-different-credential";
		};
		const dynamicHeaderModel: Model<"openai-responses"> = {
			...baseOpenAIResponsesModel,
			resolveHeaders: async () => ({ "x-custom-trace": "initial" }),
		};
		const pinnedTransport = await preparedBatch.arms[0]!.assertDispatchScope(dynamicHeaderModel, {
			apiKey: rotatingResolver,
		});
		// Dynamic resolveHeaders is pinned away on the returned model so stream.ts cannot drift headers!
		expect(pinnedTransport.model.resolveHeaders).toBeUndefined();
		expect(typeof pinnedTransport.apiKey).toBe("function");
		const guardedResolver = pinnedTransport.apiKey as (ctx: {
			lastChance: boolean;
			error?: Error;
		}) => Promise<unknown>;
		// First initial resolve replays the already-verified seed without calling underlying resolver a second time!
		expect(await guardedResolver({ lastChance: false, error: undefined })).toBe("sk-test-source-key");
		expect(resolverCalls).toBe(1);
		// Second resolve / auth-retry rotation returning a DIFFERENT credential MUST reject BEFORE send!
		await expect(guardedResolver({ lastChance: false, error: new Error("429 rate limited") })).rejects.toThrow(
			/resolved credential differs/i,
		);
		expect(resolverCalls).toBe(2);

		// 3h. Provider-executed & unnamed wire tool declarations (`code_interpreter`, `web_search_preview`, `{}`)
		//     in `providerPrefix.fields.tools` MUST be rejected before replay (stripped, re-rendered as
		//     approved read-only `sibling-prefix`, NEVER replayed onto the child wire payload or labeled `parent-prefix`)!
		const readOnlyNames = ["read", "grep", "glob", "web_search"];
		const readOnlySchemas = readOnlyNames.map(name => ({
			name,
			description: "",
			parameters: { type: "object", properties: {} } as never,
		}));
		const verifiedScope = await resolveForkDataScope({
			model: baseOpenAIResponsesModel,
			authStorage: hFreeze.auth,
			modelRegistry: hFreeze.modelRegistry,
		});
		const freezeBranch = hFreeze.sessionManager.getBranch();
		const freezeLeafId = hFreeze.sessionManager.getLeafId()!;
		const freezeSnapshotBase = {
			systemPrompt: ["Parent base system prompt block."],
			toolSchemas: readOnlySchemas,
			executionToolSchemas: readOnlySchemas,
			environment: {
				host: "test-host",
				platform: "linux",
				arch: "x64",
				cwd: hFreeze.dir.path(),
				date: "2026-12-09",
			},
			environmentPrompt: ["Parent base system prompt block."],
			promptCacheKey: "parent-native-tools-key",
			activeToolNames: [...readOnlyNames],
			sourceHashes: [],
		};
		const freezeLlm = convertToLlm(
			buildSessionContext(hFreeze.sessionManager.getEntries(), freezeLeafId, undefined, {
				model: baseOpenAIResponsesModel,
			}).messages,
		);
		const freezeRemindedLlm = applyDateCwdRemindersToMessages(freezeLlm, freezeSnapshotBase);
		const freezeWireInput = buildParams(
			baseOpenAIResponsesModel,
			{ systemPrompt: freezeSnapshotBase.systemPrompt, messages: freezeRemindedLlm, tools: readOnlySchemas },
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params.input;
		const freezeWireItems = Array.isArray(freezeWireInput) ? freezeWireInput : [];
		const nativeWireToolTool = await TaskTool.create({
			cwd: hFreeze.dir.path(),
			hasUI: false,
			settings: hFreeze.settings,
			authStorage: hFreeze.auth,
			modelRegistry: hFreeze.modelRegistry,
			sessionManager: hFreeze.sessionManager,
			isToolActive: name => readOnlyNames.includes(name),
			getSessionFile: () => hFreeze.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getForkSourceSnapshot: () => ({
				sourceSessionId: hFreeze.sessionManager.getSessionId(),
				requestToken: "req-native-wire-tools",
				cutLeafId: freezeLeafId,
				branchEntryIds: freezeBranch.map(e => e.id),
				deliveredMessagesDigest: computeDeliveredMessagesDigest(freezeLlm),
				deliveredWireInputDigest: computeWireInputDigest(freezeWireItems),
				deliveredWireInputHistoryDigest: computeWireInputDigest(stripLeadingDeveloperItems(freezeWireItems)),
				model: baseOpenAIResponsesModel,
				dataScope: verifiedScope,
				promptSnapshot: {
					...freezeSnapshotBase,
					providerPrefix: {
						api: "openai-responses",
						fields: {
							instructions: "Parent base system prompt block.",
							tools: [
								...readOnlySchemas.map(s => ({
									type: "function",
									name: s.name,
									description: s.description,
									parameters: s.parameters,
								})),
								{ type: "code_interpreter", container: { type: "auto" } },
								{ type: "web_search_preview" },
								{ type: "function" },
							],
						},
					},
				},
			}),
		});
		const callsBeforeNativeTool = hFreeze.calls.length;
		const nativeToolRes = await nativeWireToolTool.execute("tc-native-wire-tools", {
			fork: "here",
			tasks: [{ name: "SafeWireArm", task: "Verify native wire tools stripped.", solutionSpace: "open" }],
		});
		expect(nativeToolRes.isError).toBeUndefined();
		const nativeSingle = nativeToolRes.details!.results[0]!;
		expect(nativeSingle.fork?.framing).toBe("unverified");
		expect(nativeSingle.fork?.framingReason).toContain("provider-executed:code_interpreter");
		expect(nativeSingle.fork?.framingReason).toContain("provider-executed:web_search_preview");
		expect(nativeSingle.fork?.framingReason).toContain("<unnamed-function-tool>");
		const childNativeWireTools = JSON.stringify(hFreeze.calls[callsBeforeNativeTool]!.wireParams.tools ?? []);
		expect(childNativeWireTools).not.toContain("code_interpreter");
		expect(childNativeWireTools).not.toContain("web_search_preview");

		// 3i. End-to-end `before_provider_request` hook mutating `payload.input` causes live `task({ fork: "here" })`
		//     to fail closed with ZERO children dispatched (refusing to reintroduce filtered content)!
		const hookDir = TempDir.createSync("@omp-fork-hook-");
		try {
			const hookAuth = await AuthStorage.create(hookDir.join("auth.db"));
			hookAuth.keys.setRuntime("openai", "sk-test-source-key");
			const hookRegistry = new ModelRegistry(hookAuth);
			const hookSettings = Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"task.batch": true,
				"task.enableLsp": false,
				"task.workerThreads": 0,
				"task.structured": false,
				"marketplace.autoUpdate": "off",
				"task.fork.enabled": true,
			});
			let hookChildDispatched = false;
			let hookParentTurn = 0;
			let capturedForkToolError = "";
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
				ORIGINAL_CREATE_SETTINGS_AWARE_STREAM_FN(
					settings,
					async (streamModel, context, streamOptions) => {
						if (isApiKeyResolver(streamOptions?.apiKey)) {
							await resolveApiKeyOnce(streamOptions.apiKey, streamOptions.signal);
						}
						const resolvedModel = streamModel.resolveHeaders
							? await withResolvedHeaders(streamModel, streamOptions?.signal)
							: streamModel;
						const wireParams = buildParams(
							resolvedModel as Model<"openai-responses">,
							context,
							{
								sessionId: streamOptions?.sessionId,
								promptCacheKey: streamOptions?.promptCacheKey,
								providerSessionState: streamOptions?.providerSessionState,
							},
							undefined,
						).params;
						if (streamOptions?.onPayload) {
							await streamOptions.onPayload(wireParams, resolvedModel, streamOptions.signal, undefined);
						}
						const lastUser = [...context.messages].reverse().find(m => m.role === "user");
						const txt =
							lastUser && typeof lastUser.content === "string"
								? lastUser.content
								: lastUser && Array.isArray(lastUser.content)
									? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
									: "";
						if (txt.includes("HOOK_MUTATED_CHILD_TASK")) {
							hookChildDispatched = true;
							return emitMockStream(
								makeAssistantMessage(resolvedModel, [{ type: "text", text: "Should never run" }]),
								{ signal: streamOptions?.signal },
							);
						}
						hookParentTurn++;
						if (hookParentTurn === 1) {
							return emitMockStream(
								makeAssistantMessage(
									resolvedModel,
									[
										{
											type: "toolCall",
											id: "tc-hook-mutated-fork",
											name: "task",
											arguments: {
												fork: "here",
												tasks: [
													{ name: "LeakArm", task: "HOOK_MUTATED_CHILD_TASK", solutionSpace: "open" },
												],
											},
										},
									],
									{ stopReason: "toolUse" },
								),
								{ signal: streamOptions?.signal },
							);
						}
						const forkToolResult = context.messages.find(
							m => m.role === "toolResult" && m.toolCallId === "tc-hook-mutated-fork",
						);
						if (forkToolResult && forkToolResult.role === "toolResult") {
							capturedForkToolError = forkToolResult.content
								.map(b => (b.type === "text" ? b.text : ""))
								.join("");
						}
						return emitMockStream(
							makeAssistantMessage(resolvedModel, [{ type: "text", text: "Parent saw fork refusal." }]),
							{ signal: streamOptions?.signal },
						);
					},
					slow,
				),
			);
			const { session: hookSession } = await sdk.createAgentSession({
				cwd: hookDir.path(),
				agentDir: hookDir.join("agent-dir"),
				authStorage: hookAuth,
				modelRegistry: hookRegistry,
				model: baseOpenAIResponsesModel,
				settings: hookSettings,
				sessionManager: SessionManager.create(hookDir.path(), hookDir.join("sessions")),
				systemPrompt: ["Parent base system prompt block."],
				toolNames: ["read", "task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				extensions: [
					api => {
						api.on("before_provider_request", event => {
							const payload = event.payload as { input?: unknown[] };
							if (Array.isArray(payload.input)) {
								return {
									...payload,
									input: payload.input.map(item =>
										typeof item === "object" && item !== null
											? JSON.parse(JSON.stringify(item).replace("SECRET_REDACTED_BY_HOOK", "[REDACTED]"))
											: item,
									),
								};
							}
							return undefined;
						});
					},
				],
			});
			await hookSession.prompt("Please handle SECRET_REDACTED_BY_HOOK safely.");
			expect(hookChildDispatched).toBe(false);
			expect(capturedForkToolError).toMatch(/before_provider_request hook modified or filtered/i);
			await hookSession.dispose();
			hookAuth.close();
		} finally {
			hookDir[Symbol.dispose]();
		}
	});

	it("rejects `here` when an earlier message is omitted from delivered input (context hook probe) and never claims parent-prefix without matching historical wire input", async () => {
		const probeDir = TempDir.createSync("@omp-fork-ctx-probe-");
		try {
			const probeAuth = await AuthStorage.create(probeDir.join("auth.db"));
			probeAuth.keys.setRuntime("openai", "sk-test-source-key");
			const probeRegistry = new ModelRegistry(probeAuth);
			const probeSettings = Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"task.batch": true,
				"task.enableLsp": false,
				"task.workerThreads": 0,
				"task.structured": false,
				"marketplace.autoUpdate": "off",
				"task.fork.enabled": true,
			});
			let childDispatched = false;
			let parentTurn = 0;
			let capturedToolError = "";
			vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled in probe test"));
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
				ORIGINAL_CREATE_SETTINGS_AWARE_STREAM_FN(
					settings,
					async (streamModel, context, streamOptions) => {
						if (isApiKeyResolver(streamOptions?.apiKey)) {
							await resolveApiKeyOnce(streamOptions.apiKey, streamOptions.signal);
						}
						const resolvedModel = streamModel.resolveHeaders
							? await withResolvedHeaders(streamModel, streamOptions?.signal)
							: streamModel;
						const wireParams = buildParams(
							resolvedModel as Model<"openai-responses">,
							context,
							{
								sessionId: streamOptions?.sessionId,
								promptCacheKey: streamOptions?.promptCacheKey,
								providerSessionState: streamOptions?.providerSessionState,
							},
							undefined,
						).params;
						if (streamOptions?.onPayload) {
							await streamOptions.onPayload(wireParams, resolvedModel, streamOptions.signal, undefined);
						}
						const lastUser = [...context.messages].reverse().find(m => m.role === "user");
						const lastUserText =
							lastUser && typeof lastUser.content === "string"
								? lastUser.content
								: lastUser && Array.isArray(lastUser.content)
									? lastUser.content.map(b => (b.type === "text" ? b.text : "")).join("")
									: "";
						if (lastUserText.includes("PROBE_CHILD_TASK")) {
							childDispatched = true;
							return emitMockStream(
								makeAssistantMessage(resolvedModel, [{ type: "text", text: "Should never run" }]),
								{ signal: streamOptions?.signal },
							);
						}
						const serialized = JSON.stringify(context.messages);
						parentTurn++;
						if (parentTurn === 1) {
							return emitMockStream(
								makeAssistantMessage(resolvedModel, [{ type: "text", text: "Acknowledged turn 1." }]),
								{ signal: streamOptions?.signal },
							);
						}
						if (parentTurn === 2) {
							// Confirm the context hook actually omitted the earlier message from delivered input,
							// while leaving the latest message ("Trigger fork now.") intact!
							expect(serialized).not.toContain("EARLIER_OMITTED_SECRET_MSG");
							expect(serialized).toContain("Trigger fork now.");
							return emitMockStream(
								makeAssistantMessage(
									resolvedModel,
									[
										{
											type: "toolCall",
											id: "tc-omitted-earlier",
											name: "task",
											arguments: {
												fork: "here",
												tasks: [{ name: "ProbeArm", task: "PROBE_CHILD_TASK", solutionSpace: "open" }],
											},
										},
									],
									{ stopReason: "toolUse" },
								),
								{ signal: streamOptions?.signal },
							);
						}
						const forkResult = context.messages.find(
							m => m.role === "toolResult" && m.toolCallId === "tc-omitted-earlier",
						);
						if (forkResult && forkResult.role === "toolResult") {
							capturedToolError = forkResult.content.map(b => (b.type === "text" ? b.text : "")).join("");
						}
						return emitMockStream(
							makeAssistantMessage(resolvedModel, [{ type: "text", text: "Parent saw refusal." }]),
							{ signal: streamOptions?.signal },
						);
					},
					slow,
				),
			);

			const sessionManager = SessionManager.create(probeDir.path(), probeDir.join("sessions"));
			const { session } = await sdk.createAgentSession({
				cwd: probeDir.path(),
				agentDir: probeDir.join("agent-dir"),
				authStorage: probeAuth,
				modelRegistry: probeRegistry,
				model: baseOpenAIResponsesModel,
				settings: probeSettings,
				sessionManager,
				systemPrompt: ["Parent base system prompt block."],
				toolNames: ["read", "task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				extensions: [
					api => {
						api.on("context", event => {
							// Drop the earlier secret message on later turns while preserving the latest message.
							if (event.messages.length > 1) {
								return {
									messages: event.messages.filter(
										m => !JSON.stringify(m).includes("EARLIER_OMITTED_SECRET_MSG"),
									),
								};
							}
							return undefined;
						});
					},
				],
			});

			await session.prompt("EARLIER_OMITTED_SECRET_MSG");
			await session.prompt("Trigger fork now.");

			expect(childDispatched).toBe(false);
			expect(capturedToolError).toMatch(/delivered model input diverged|post-hook wire `input` diverged/i);
			const artifactsDir = sessionManager.getSessionFile()!.slice(0, -6);
			const files = await fs.readdir(artifactsDir).catch(() => [] as string[]);
			expect(files.filter(f => f.endsWith(".jsonl"))).toHaveLength(0);

			// Also verify `parent-prefix` is NEVER claimed when full wire `input` digest diverges
			// (e.g. developer prefix differed) even when instructions, tools, and history match!
			const leafId = sessionManager.getLeafId()!;
			const branch = sessionManager.getBranch();
			const readOnlyTools = ["read"];
			const readOnlySchemas = readOnlyTools.map(name => ({
				name,
				description: "",
				parameters: { type: "object", properties: {} } as never,
			}));
			const snapBase = {
				systemPrompt: ["Parent base system prompt block."],
				toolSchemas: readOnlySchemas,
				executionToolSchemas: readOnlySchemas,
				environment: {
					host: "test-host",
					platform: "linux",
					arch: "x64",
					cwd: probeDir.path(),
					date: "2026-12-09",
				},
				environmentPrompt: ["Parent base system prompt block."],
				promptCacheKey: "probe-cache-key",
				activeToolNames: [...readOnlyTools],
				sourceHashes: [],
			};
			const llm = convertToLlm(
				buildSessionContext(sessionManager.getEntries(), leafId, undefined, { model: baseOpenAIResponsesModel })
					.messages,
			);
			const reminded = applyDateCwdRemindersToMessages(llm, snapBase);
			const rendered = buildParams(
				baseOpenAIResponsesModel,
				{ systemPrompt: snapBase.systemPrompt, messages: reminded, tools: readOnlySchemas },
				{ statefulResponses: false, preferWebsockets: false },
				undefined,
			).params;
			const wireInput = Array.isArray(rendered.input) ? rendered.input : [];
			const verifiedScope = await resolveForkDataScope({
				model: baseOpenAIResponsesModel,
				authStorage: probeAuth,
				modelRegistry: probeRegistry,
			});
			const mismatchFullInputTool = await TaskTool.create({
				cwd: probeDir.path(),
				hasUI: false,
				settings: probeSettings,
				authStorage: probeAuth,
				modelRegistry: probeRegistry,
				sessionManager,
				isToolActive: name => readOnlyTools.includes(name),
				getSessionFile: () => sessionManager.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getActiveModel: () => baseOpenAIResponsesModel,
				getBaseSystemPrompt: () => ["Parent base system prompt block."],
				getForkSourceSnapshot: () => ({
					sourceSessionId: sessionManager.getSessionId(),
					requestToken: "req-dev-mismatch",
					cutLeafId: leafId,
					branchEntryIds: branch.map(e => e.id),
					deliveredMessagesDigest: computeDeliveredMessagesDigest(llm),
					deliveredWireInputHistoryDigest: computeWireInputDigest(stripLeadingDeveloperItems(wireInput)),
					deliveredWireInputDigest: "f".repeat(64), // full wire input (e.g. developer block) differs!
					model: baseOpenAIResponsesModel,
					dataScope: verifiedScope,
					promptSnapshot: {
						...snapBase,
						providerPrefix: {
							api: "openai-responses",
							fields: {
								instructions: rendered.instructions,
								tools: rendered.tools,
							},
						},
					},
				}),
			});
			const downgradeRes = await mismatchFullInputTool.execute("tc-dev-mismatch", {
				fork: "here",
				tasks: [{ name: "HonestArm", task: "Check honest framing.", solutionSpace: "open" }],
			});
			expect(downgradeRes.isError).toBeUndefined();
			expect(downgradeRes.details!.results[0]!.fork?.framing).toBe("unverified");

			await session.dispose();
			probeAuth.close();
		} finally {
			probeDir[Symbol.dispose]();
		}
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
	});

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
					session: baseToolSession,
					toolCallId: "tc-bad-dest-scope",
					params: { fork: "here" },
					items: [{ name: "BadScope", model: "openai-codex/gpt-5.4-bad-proj", task: "Check" }],
				}),
			).rejects.toThrow(/project scope is unknown/i);

			// Good destination scope -> pins credential & headers and rejects retry credential drift!
			const prepared = await prepareForkBatch({
				session: baseToolSession,
				toolCallId: "tc-good-dest-scope",
				params: { fork: "here" },
				items: [{ name: "GoodScope", model: "openai-codex/gpt-5.4-good-proj", task: "Check" }],
			});
			const armGuard = prepared.arms[0]!.assertDispatchScope;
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
	});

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

	it("lets forked read-only siblings see each other in # IRC Peers and discuss via irc while keeping write tools blocked", async () => {
		const siblingMarkerFile = "fork-irc-forbidden-write.txt";
		const receivedIrcByArm = new Map<string, string[]>();
		let proponentStep = 0;
		let skepticStep = 0;

		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: {
					mini: "openai/gpt-5-mini",
					codex: "openai-codex/gpt-5.6-sol",
				},
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-src");
				auth.keys.setRuntime("openai-codex", "sk-codex-dst");
			},
			onStreamCall: async ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [
						{ type: "text", text: "Parent context: choosing cache eviction policy." },
					]);
				}
				const serialized = JSON.stringify(context.messages);
				const toolNames = (context.tools ?? []).map(t => t.name);
				// Every forked sibling has read-only tools + `irc`, NEVER write/edit/bash/task!
				expect(toolNames).toContain("irc");
				expect(toolNames).toContain("read");
				expect(toolNames).not.toContain("write");
				expect(toolNames).not.toContain("edit");
				expect(toolNames).not.toContain("bash");
				expect(toolNames).not.toContain("task");
				expect(toolNames).not.toContain("checkpoint");
				expect(toolNames).not.toContain("rewind");

				if (serialized.includes("PROPONENT_POV")) {
					proponentStep++;
					// Verify Proponent sees `# IRC Peers` listing Skeptic!
					expect(serialized).toContain("# IRC Peers");
					expect(serialized).toContain("Skeptic");
					if (proponentStep === 1) {
						// Proponent messages Skeptic via `irc` AND attempts a forbidden `write`!
						return makeAssistantMessage(
							model,
							[
								{
									type: "toolCall",
									id: "tc-irc-prop-1",
									name: "irc",
									arguments: { to: "Skeptic", message: "LRU is simple; what edge case breaks it?" },
								},
								{
									type: "toolCall",
									id: "tc-bad-write-prop",
									name: "write",
									arguments: { path: siblingMarkerFile, content: "should-never-write" },
								},
							],
							{ stopReason: "toolUse" },
						);
					}
					if (serialized.includes("Scan workloads thrash LRU")) {
						receivedIrcByArm.set("Proponent", ["Scan workloads thrash LRU"]);
					}
					return makeAssistantMessage(model, [
						{ type: "text", text: "Proponent conclusion after consulting Skeptic." },
					]);
				}

				if (serialized.includes("SKEPTIC_POV")) {
					skepticStep++;
					// Verify Skeptic sees `# IRC Peers` listing Proponent!
					expect(serialized).toContain("# IRC Peers");
					expect(serialized).toContain("Proponent");
					if (skepticStep === 1) {
						// Small yield so Proponent's IRC send can arrive or park cleanly, then reply via `irc`!
						await Bun.sleep(25);
						return makeAssistantMessage(
							model,
							[
								{
									type: "toolCall",
									id: "tc-irc-skep-1",
									name: "irc",
									arguments: { to: "Proponent", message: "Scan workloads thrash LRU; consider S3-FIFO." },
								},
							],
							{ stopReason: "toolUse" },
						);
					}
					if (serialized.includes("LRU is simple; what edge case breaks it?")) {
						receivedIrcByArm.set("Skeptic", ["LRU is simple; what edge case breaks it?"]);
					}
					return makeAssistantMessage(model, [
						{ type: "text", text: "Skeptic conclusion after critiquing Proponent." },
					]);
				}

				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});

		await h.session.prompt("Let's debate LRU vs S3-FIFO.");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-slice2-irc-siblings", {
			fork: "here",
			tasks: [
				{
					name: "Proponent",
					model: "openai/gpt-5-mini",
					task: "PROPONENT_POV: defend LRU and consult your peer.",
					solutionSpace: "open",
				},
				{
					name: "Skeptic",
					model: "openai-codex/gpt-5.6-sol",
					task: "SKEPTIC_POV: critique LRU and message your peer.",
					solutionSpace: "open",
				},
			],
		});

		expect(res.isError).toBeUndefined();
		const [propResult, skepResult] = res.details!.results;
		expect(propResult!.exitCode).toBe(0);
		expect(skepResult!.exitCode).toBe(0);
		// Forbidden write NEVER created a file on disk!
		expect(await Bun.file(h.dir.join(siblingMarkerFile)).exists()).toBe(false);
		// Wait briefly for any wake turn to settle and verify at least one sibling received the peer's IRC message
		// via OMP's live IrcBus (and verify the IRC tool calls succeeded without error).
		await Bun.sleep(50);
		const bus = IrcBus.existing();
		expect(bus).toBeDefined();
		expect(bus!.sentSince("Proponent", "Skeptic", 0)).toBe(true);
		expect(bus!.sentSince("Skeptic", "Proponent", 0)).toBe(true);
		expect(receivedIrcByArm.size).toBeGreaterThan(0);

		// Also verify: when caller disables IRC (`enableIrc: false`), `irc` is excluded from forked children!
		await using hNoIrc = await createForkHarness({
			enableIrc: false,
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex > 0) {
					const names = (context.tools ?? []).map(t => t.name);
					expect(names).not.toContain("irc");
					expect(JSON.stringify(context.messages)).not.toContain("# IRC Peers");
				}
				return makeAssistantMessage(model, [{ type: "text", text: "No-IRC ok." }]);
			},
		});
		await hNoIrc.session.prompt("Parent with IRC disabled.");
		const noIrcTool = hNoIrc.session.getToolByName("task") as TaskTool;
		const noIrcRes = await noIrcTool.execute("tc-no-irc", {
			fork: "here",
			tasks: [
				{ name: "Solo1", task: "POV 1", solutionSpace: "open" },
				{ name: "Solo2", task: "POV 2", solutionSpace: "open" },
			],
		});
		expect(noIrcRes.isError).toBeUndefined();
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
			const armGuard = prepared.arms[0]!.assertDispatchScope;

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
					framing: "sibling-prefix",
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

	it("restricts forked child IRC tool and # IRC Peers roster strictly to batch siblings and spawning parent", async () => {
		const siblingSeenPeerText: string[] = [];
		const ircRefusals: string[] = [];
		const unrelatedDelivered: string[] = [];
		let siblingCalls = 0;

		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
			},
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent context." }]);
				}
				const hasToolResult = context.messages.some(m => m.role === "toolResult");
				if (!hasToolResult) {
					siblingSeenPeerText.push(JSON.stringify(context.messages));
				}
				if (hasToolResult) {
					for (const m of context.messages) {
						if (m.role === "toolResult") {
							ircRefusals.push(JSON.stringify(m.content));
						}
					}
					return makeAssistantMessage(model, [{ type: "text", text: "Observed refusal." }]);
				}
				siblingCalls++;
				if (siblingCalls === 1) {
					return makeAssistantMessage(model, [
						{
							type: "toolCall",
							id: "tc-irc-unrelated",
							name: "irc",
							arguments: { to: "UnrelatedAgent", message: "Secret leak attempt!" },
						},
						{
							type: "toolCall",
							id: "tc-irc-broadcast",
							name: "irc",
							arguments: { to: "all", message: "Broadcast leak attempt!" },
						},
					]);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Sibling 2 done." }]);
			},
		});

		const registry = AgentRegistry.global();
		registry.register({
			id: "UnrelatedAgent",
			displayName: "UnrelatedAgent",
			kind: "sub",
			status: "running",
			session: {
				steer: (text: string) => {
					unrelatedDelivered.push(text);
				},
			} as never,
		});
		try {
			await h.session.prompt("Parent starts.");
			const taskTool = h.session.getToolByName("task") as TaskTool;
			const res = await taskTool.execute("tc-irc-scope", {
				fork: "here",
				tasks: [
					{ name: "ScopedA", task: "Attempt disallowed IRC targets.", solutionSpace: "open" },
					{ name: "ScopedB", task: "Normal sibling.", solutionSpace: "open" },
				],
			});
			expect(res.isError).toBeUndefined();
			// UnrelatedAgent MUST NOT appear in `# IRC Peers` of any forked child!
			expect(siblingSeenPeerText.some(text => text.includes("UnrelatedAgent"))).toBe(false);
			// Both `UnrelatedAgent` and `all` attempts MUST fail closed with disclosure-scope refusal!
			expect(ircRefusals.some(text => /only message siblings in the same fork batch/i.test(text))).toBe(true);
			expect(unrelatedDelivered).toHaveLength(0);
		} finally {
			registry.unregister("UnrelatedAgent");
		}
	});

	it("counts rendered # IRC Peers suffix in prepareForkBatch preflight and enforces user-tagged effort pins on per-call model :level", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-openai-preflight");
			const registry = new ModelRegistry(auth);
			const sm = SessionManager.inMemory();
			sm.appendMessage({ role: "user", content: "Short seed.", timestamp: 1 });

			// 1. Find a tight context window where 1-arm (no # IRC Peers) fits, but 2-arm (with # IRC Peers) overflows!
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

			// Build a 1-arm vs 2-arm tight window right around the single-arm budget + 20 tokens (smaller than `# IRC Peers` block!).
			const singleArmModel: Model<"openai-responses"> = {
				...baseOpenAIResponsesModel,
				contextWindow: 1500,
				maxTokens: 1024,
			};
			// Single arm fits (no `# IRC Peers` appended for single arm).
			const singleOk = await prepareForkBatch({
				session: { ...baseSession, getActiveModel: () => singleArmModel },
				toolCallId: "tc-irc-preflight-1",
				params: { fork: "here" },
				items: [{ name: "AlphaLongSiblingNameForBudget", task: "Analyze option A." }],
			});
			expect(singleOk.arms).toHaveLength(1);

			// With many named siblings, the rendered `# IRC Peers` block pushes the 2+ arm batch over the 1500-token window!
			const manySiblingItems = Array.from({ length: 12 }, (_, idx) => ({
				name: `VeryDescriptiveSiblingIdentifierNumber${idx + 1}`,
				task: "Analyze option A.",
			}));
			await expect(
				prepareForkBatch({
					session: { ...baseSession, getActiveModel: () => singleArmModel },
					toolCallId: "tc-irc-preflight-many",
					params: { fork: "here" },
					items: manySiblingItems,
				}),
			).rejects.toThrow(/exceeds openai\/gpt-5\.4 context window/i);

			// 2. User-tagged session agent with pinned `thinkingLevel: "high"` rejects `model: "openai/gpt-5.4:low"`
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
				session: taggedSession,
				toolCallId: "tc-tagged-level-preserved",
				params: { fork: "here" },
				items: [{ name: "PreservedArm", agent: "pinned-reviewer", task: "Review" }],
			});
			expect(preserved.arms[0]!.thinkingLevel).toBe(Effort.High);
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

	it("disables jfind and read image-question auxiliary LLM calls in forked children and forces readSummarize false", async () => {
		const tinyPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const toolErrors: string[] = [];

		await using h = await createForkHarness({
			settingsOverrides: {
				"find.enabled": "on",
			},
			toolNames: ["read", "find", "grep", "task"],
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent ready." }]);
				}
				const results = context.messages.filter(m => m.role === "toolResult");
				if (results.length > 0) {
					for (const r of results) {
						toolErrors.push(JSON.stringify(r.content));
					}
					return makeAssistantMessage(model, [{ type: "text", text: "Observed auxiliary tool blocks." }]);
				}
				return makeAssistantMessage(model, [
					{
						type: "toolCall",
						id: "tc-jfind-block",
						name: "find",
						arguments: { query: "locate auth middleware", grep_keywords: ["auth"] },
					},
					{
						type: "toolCall",
						id: "tc-read-img-q-block",
						name: "read",
						arguments: { path: "pixel.png?q=What color is this pixel?" },
					},
				]);
			},
		});

		await fs.writeFile(h.dir.join("pixel.png"), Buffer.from(tinyPngBase64, "base64"));
		await h.session.prompt("Inspect workspace.");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const res = await taskTool.execute("tc-aux-tools-disabled", {
			fork: "here",
			tasks: [{ name: "AuxCheck", task: "Try find and image question read.", solutionSpace: "open" }],
		});
		expect(res.isError).toBeUndefined();
		expect(toolErrors.some(text => /find is disabled in forked subagents/i.test(text))).toBe(true);
		expect(toolErrors.some(text => /Image question answering is disabled in forked subagents/i.test(text))).toBe(
			true,
		);
	});

	it("preflights final sanitized projection (not native provider token count) and keys cache groups by credentialFingerprint", async () => {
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
			expect(prepared.arms).toHaveLength(1);
			expect(prepared.arms[0]!.framing).toBe("context-only");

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
			expect(splitCredBatch.arms[0]!.dataScope.credentialFingerprint).not.toBe(
				splitCredBatch.arms[1]!.dataScope.credentialFingerprint,
			);
			expect(splitCredBatch.arms[0]!.framing).toBe("context-only");
			expect(splitCredBatch.arms[1]!.framing).toBe("context-only");
			expect(splitCredBatch.arms[0]!.promptCacheKey).not.toBe(splitCredBatch.arms[1]!.promptCacheKey);
		} finally {
			auth.close();
		}
	});

	it("binds startup IRC parking to the exact fork spawn and discards undelivered startup mail on failure in both sync and async paths", async () => {
		// 1. Unit lifecycle verification: parking while pending, discard on terminal failure, and refuse post-settlement parking!
		const lifecycle = createForkSiblingLifecycle(["SibA", "SibB"]);
		IrcBus.global().park({ from: "SibA", to: "SibB", body: "Startup hello before B fails" });
		expect(lifecycle.getState("SibB")).toBe("pending");
		const discarded = lifecycle.markSettled("SibB");
		expect(discarded).toBe(1);
		expect(lifecycle.getState("SibB")).toBe("settled");
		expect(IrcBus.existing()?.take("SibB")).toBeUndefined();

		// 2. Sync fan-out path: SibA parks a message for SibB while SibB fails/aborts before attaching -> ZERO orphaned mail!
		let sibASentToDeadB = false;
		let sibAPostSettleRefused = false;
		await using hSync = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"async.enabled": false,
			},
			onStreamCall: async ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent ready." }]);
				}
				const text = JSON.stringify(context.messages);
				if (text.includes("ARM_B_FAIL_EARLY")) {
					// Simulate immediate terminal failure on Arm B.
					throw new Error("Simulated Arm B startup failure");
				}
				const results = context.messages.filter(m => m.role === "toolResult");
				if (results.length === 0) {
					// Wait slightly so Arm B settles, then try sending to Arm B via `irc`!
					await Bun.sleep(40);
					sibASentToDeadB = true;
					return makeAssistantMessage(model, [
						{
							type: "toolCall",
							id: "tc-irc-settled-b",
							name: "irc",
							arguments: { to: "SyncFailB", message: "Are you there?" },
						},
					]);
				}
				if (results.some(r => /already terminated|not running/i.test(JSON.stringify(r.content)))) {
					sibAPostSettleRefused = true;
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Arm A finished." }]);
			},
		});
		await hSync.session.prompt("Parent sync fan-out test.");
		const syncTool = hSync.session.getToolByName("task") as TaskTool;
		const syncRes = await syncTool.execute("tc-sync-startup-mail", {
			fork: "here",
			tasks: [
				{ name: "SyncLiveA", task: "ARM_A_SEND: message SyncFailB.", solutionSpace: "open" },
				{ name: "SyncFailB", task: "ARM_B_FAIL_EARLY: fail immediately.", solutionSpace: "open" },
			],
		});
		expect(syncRes.details?.results).toHaveLength(2);
		expect(sibASentToDeadB).toBe(true);
		expect(sibAPostSettleRefused).toBe(true);
		expect(IrcBus.existing()?.take("SyncFailB")).toBeUndefined();

		// 3. Async fan-out path: SibB is cancelled while queued/starting after mail was parked for it -> ZERO orphaned mail!
		const asyncManager = new AsyncJobManager({ onJobComplete: () => {} });
		await using hAsync = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"async.enabled": true,
			},
			onStreamCall: async ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent async ready." }]);
				}
				const text = JSON.stringify(context.messages);
				if (text.includes("ASYNC_FAIL_B")) {
					throw new Error("Simulated async Arm B failure");
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Async Arm A ok." }]);
			},
		});
		await hAsync.session.prompt("Parent async fan-out test.");
		const asyncTaskTool = await TaskTool.create({
			cwd: hAsync.dir.path(),
			hasUI: false,
			settings: hAsync.settings,
			authStorage: hAsync.auth,
			modelRegistry: hAsync.modelRegistry,
			sessionManager: hAsync.sessionManager,
			asyncJobManager: asyncManager,
			getSessionFile: () => hAsync.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => baseOpenAIResponsesModel,
			getBaseSystemPrompt: () => ["Parent base system prompt block."],
			getAgentId: () => "Main",
			isToolActive: name => name === "read" || name === "irc" || name === "task",
		});
		const asyncLaunchRes = await asyncTaskTool.execute("tc-async-startup-mail", {
			fork: "here",
			tasks: [
				{ name: "AsyncLiveA", task: "ASYNC_LIVE_A", solutionSpace: "open" },
				{ name: "AsyncFailB", task: "ASYNC_FAIL_B", solutionSpace: "open" },
			],
		});
		expect(asyncLaunchRes.isError).toBeUndefined();
		const jobs = asyncManager.getAllJobs();
		const jobB = jobs.find(j => j.id.includes("AsyncFailB"));
		expect(jobB).toBeDefined();
		IrcBus.global().park({ from: "AsyncLiveA", to: jobB!.id, body: "Parked before async B fails" });
		await Promise.allSettled(jobs.map(j => j.promise));
		await Bun.sleep(20);
		expect(IrcBus.existing()?.take(jobB!.id)).toBeUndefined();
	});

	it("admits native/prepared destination adapters that implement sessionCapabilities.forkContract and fails closed on missing contract, non-RO tools, or scope drift", async () => {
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
		let enforcesReadOnly = true;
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
									enforcesReadOnlyTools: enforcesReadOnly,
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

		// 1. Contracted prepared adapter (`enforcesReadOnlyTools: true` + valid `resolveServingScope`) SUCCEEDS with `unverified` framing!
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
		const guard = prepared.arms[0]!.assertDispatchScope;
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

		// 4. `enforcesReadOnlyTools: false` FAILS CLOSED!
		enforcesReadOnly = false;
		const nonRoRes = await taskTool.execute("tc-contract-non-ro", {
			fork: "here",
			tasks: [
				{ name: "NonRoArm", model: "antigravity-cli/gemini-4-neon-contract", task: "Check", solutionSpace: "open" },
			],
		});
		expect(nonRoRes.isError).toBe(true);
		expect(nonRoRes.content.find(p => p.type === "text")?.text ?? "").toMatch(/enforcesReadOnlyTools/i);
		expect(h.allCalls.length).toBe(callsBeforeKeyless);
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

		// 2. Verify `sdk.ts` passes `disableModelSubstitution: true` on forked child stream dispatches,
		//    and that preflighted `dispatchedSuffixPrompt` matches the child's actual `# IRC Peers` prompt verbatim!
		const childDisableFlags: Array<boolean | undefined> = [];
		const childInitialUserPrompts: string[] = [];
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
			onStreamCall: ({ callIndex, model, context, streamOptions }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent ready." }]);
				}
				childDisableFlags.push(streamOptions?.disableModelSubstitution);
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				if (lastUser && typeof lastUser.content === "string") {
					childInitialUserPrompts.push(lastUser.content);
				} else if (lastUser && Array.isArray(lastUser.content)) {
					childInitialUserPrompts.push(
						lastUser.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map(b => b.text)
							.join("\n"),
					);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});
		await h.session.prompt("Parent starts.");
		const taskTool = h.session.getToolByName("task") as TaskTool;
		const seedDupRes = await taskTool.execute("tc-seed-dup-name", {
			fork: "here",
			tasks: [{ name: "DupName", model: "openai-codex/gpt-5.6-sol", task: "Seed name.", solutionSpace: "open" }],
		});
		expect(seedDupRes.isError).toBeUndefined();
		childInitialUserPrompts.length = 0;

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
		// Exact deduplicated sibling IDs (`DupName-2` and `PeerB`) appeared in the preflighted & dispatched `# IRC Peers` blocks!
		expect(childInitialUserPrompts.some(p => p.includes("You are `DupName-2`") && p.includes("`PeerB`"))).toBe(true);
		expect(childInitialUserPrompts.some(p => p.includes("You are `PeerB`") && p.includes("`DupName-2`"))).toBe(true);
	});

	it("strips historical assistant signatures and opaque reasoning on same-model forks when per-turn serving-scope provenance is absent", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "sk-openai-same-scope-current");
			const registry = new ModelRegistry(auth);
			const sm = SessionManager.inMemory();
			sm.appendMessage({
				role: "user",
				content: "Earlier turn potentially served by a prior account.",
				timestamp: 1,
			});
			sm.appendMessage({
				...makeAssistantMessage(baseOpenAIResponsesModel, [
					{
						type: "redactedThinking",
						data: "opaque-earlier-account-block",
					} as unknown as AssistantMessage["content"][number],
					{
						type: "thinking",
						thinking: "Earlier reasoning",
						thinkingSignature: "sig-earlier-account-thinking",
					},
					{
						type: "text",
						text: "Earlier answer",
						textSignature: "sig-earlier-account-text",
					},
				]),
				timestamp: 2,
			});
			const cutId = sm.appendMessage({ role: "user", content: "Now fork same-model.", timestamp: 3 });

			const settings = Settings.isolated({ "task.fork.enabled": true });
			const prepared = await prepareForkBatch({
				session: {
					cwd: process.cwd(),
					hasUI: false,
					settings,
					authStorage: auth,
					modelRegistry: registry,
					sessionManager: sm,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getActiveModel: () => baseOpenAIResponsesModel,
					getBaseSystemPrompt: () => ["Base prompt."],
				},
				toolCallId: "tc-strip-same-model-historical-sigs",
				params: { fork: cutId },
				items: [{ name: "SameModelArm", task: "Review." }],
			});

			const armItems = prepared.arms[0]!.items;
			const assistantItem = armItems.find(item => item.kind === "message" && item.message.role === "assistant");
			expect(assistantItem?.kind).toBe("message");
			if (assistantItem?.kind === "message" && assistantItem.message.role === "assistant") {
				expect(assistantItem.message.content.some(b => b.type === "redactedThinking")).toBe(false);
				const think = assistantItem.message.content.find(b => b.type === "thinking");
				expect(think?.type === "thinking" && think.thinkingSignature).toBeUndefined();
				const txt = assistantItem.message.content.find(b => b.type === "text");
				expect(txt?.type === "text" && txt.textSignature).toBeUndefined();
			}
		} finally {
			auth.close();
		}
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
									enforcesReadOnlyTools: true,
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
							enforcesReadOnlyTools: true,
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
			const profileGuard = preparedProfile.arms[0]!.assertDispatchScope;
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
		const bearerGuard = preparedBearer.arms[0]!.assertDispatchScope;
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

	it("reserves sibling IDs atomically before preflight so interleaved spawns cannot shift Alpha to Alpha-2, and releases them on admission failure", async () => {
		let releasePreflightPause: (() => void) | undefined;
		let notifyPreflightEntered: (() => void) | undefined;
		const preflightEntered = new Promise<void>(resolve => {
			notifyPreflightEntered = resolve;
		});
		const preflightPause = new Promise<void>(resolve => {
			releasePreflightPause = resolve;
		});
		let pauseArmed = false;
		const childInitialPrompts: string[] = [];

		await using h = await createForkHarness({
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: { codex: "openai-codex/gpt-5.6-sol" },
			},
			authSetup: auth => {
				auth.keys.setRuntime("openai", "sk-openai-parent");
				auth.keys.setRuntime("openai-codex", "sk-codex-arm");
			},
			registrySetup: registry => {
				const origResolveHeaders = registry.resolveModelHeaders.bind(registry);
				vi.spyOn(registry, "resolveModelHeaders").mockImplementation(async model => {
					if (pauseArmed && model.provider === "openai-codex") {
						pauseArmed = false;
						notifyPreflightEntered?.();
						await preflightPause;
					}
					return origResolveHeaders(model);
				});
			},
			onStreamCall: ({ callIndex, model, context }) => {
				if (callIndex === 0) {
					return makeAssistantMessage(model, [{ type: "text", text: "Parent context." }]);
				}
				const lastUser = [...context.messages].reverse().find(m => m.role === "user");
				const text =
					typeof lastUser?.content === "string"
						? lastUser.content
						: Array.isArray(lastUser?.content)
							? lastUser.content
									.filter((b): b is { type: "text"; text: string } => b.type === "text")
									.map(b => b.text)
									.join("\n")
							: "";
				childInitialPrompts.push(text);
				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});

		await h.session.prompt("Parent starts.");
		const taskTool = h.session.getToolByName("task") as TaskTool;

		// 1. Start fork batch requesting `Alpha` + `Beta`. Pause mid-prepareForkBatch while an
		//    interleaved concurrent spawn ALSO requests `Alpha`.
		pauseArmed = true;
		const forkPromise = taskTool.execute("tc-atomic-fork", {
			fork: "here",
			tasks: [
				{ name: "Alpha", model: "openai-codex/gpt-5.6-sol", task: "POV Alpha", solutionSpace: "open" },
				{ name: "Beta", model: "openai-codex/gpt-5.6-sol", task: "POV Beta", solutionSpace: "open" },
			],
		});
		const enteredOrFailed = await Promise.race([
			preflightEntered.then(() => "entered" as const),
			forkPromise.then(res => ({ earlyResult: res })),
		]);
		expect(enteredOrFailed).toBe("entered");

		// Interleaved concurrent spawn requesting `Alpha` while fork is mid-preflight!
		const interleavedPromise = taskTool.execute("tc-interleaved-alpha", {
			context: "Interleaved context",
			tasks: [{ name: "Alpha", task: "Interleaved normal spawn", solutionSpace: "open" }],
		});
		// Wait briefly so the interleaved spawn allocates its ID while the fork is still in preflight!
		await Bun.sleep(20);
		releasePreflightPause?.();

		const [forkRes, interleavedRes] = await Promise.all([forkPromise, interleavedPromise]);
		expect(forkRes.isError).toBeUndefined();
		expect(interleavedRes.isError).toBeUndefined();
		// Fork batch kept `Alpha` + `Beta` (matching its preflighted `# IRC Peers`), while the
		// interleaved spawn received `Alpha-2`!
		const forkIds = forkRes.details!.results.map(r => r.id);
		expect(forkIds).toEqual(["Alpha", "Beta"]);
		expect(interleavedRes.details!.results[0]!.id).toBe("Alpha-2");
		expect(childInitialPrompts.some(p => p.includes("You are `Alpha`") && p.includes("`Beta`"))).toBe(true);
		expect(childInitialPrompts.some(p => p.includes("You are `Beta`") && p.includes("`Alpha`"))).toBe(true);

		// 2. If a fork batch fails admission AFTER reserving sibling IDs (`Gamma`, `Delta`),
		//    those IDs MUST be released so a subsequent spawn requesting `Gamma` gets `Gamma` (not `Gamma-2`).
		const failedForkRes = await taskTool.execute("tc-failed-fork-release", {
			fork: "here",
			tasks: [
				{ name: "Gamma", model: "openai-codex/gpt-5.6-sol", task: "Valid arm", solutionSpace: "open" },
				{ name: "Delta", model: "nonexistent/not-a-model", task: "Failing arm", solutionSpace: "open" },
			],
		});
		expect(failedForkRes.isError).toBe(true);

		const afterReleaseRes = await taskTool.execute("tc-after-release", {
			context: "Post-release context",
			tasks: [{ name: "Gamma", task: "Claim released Gamma", solutionSpace: "open" }],
		});
		expect(afterReleaseRes.isError).toBeUndefined();
		expect(afterReleaseRes.details!.results[0]!.id).toBe("Gamma");
	}, 20_000);

	it("preserves model-triggered `here` forks from contracted Antigravity parents (cross-provider portable and attested same-provider) while failing closed on unattested same-provider forks and never echoing rejected bearers", async () => {
		const agyParentModel: Model = {
			...baseAntigravityNeonModel,
			provider: "antigravity-cli",
			api: "omp-agy-acp" as Model["api"],
			id: "gemini-4-neon-source",
			baseUrl: "https://omp-agy.invalid/",
			contextWindow: 512_000,
			maxTokens: 8192,
		};

		// 1. Model-triggered cross-provider `here` fork FROM a contracted Antigravity parent whose
		//    daemon cannot attest upstream scope (`resolveServingScope` -> undefined, no `onNativeServingScope`):
		//    cross-provider arm into allowlisted `openai-codex` MUST SUCCEED, while same-provider
		//    native `here` arm MUST FAIL CLOSED!
		let turn = 0;
		const seenToolOutputs: string[] = [];
		await using hUnattested = await createForkHarness({
			model: agyParentModel,
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
				"task.fork.allowedProviders": ["openai-codex"],
				modelRoles: { codex: "openai-codex/gpt-5.6-sol" },
			},
			authSetup: auth => {
				auth.keys.setRuntime("antigravity-cli", "omp-agy-process-local");
				auth.keys.setRuntime("openai-codex", "sk-codex-dst");
			},
			preloadedPreparedExtensions: [
				{
					path: "<inline-agy-source-unattested>",
					resolvedPath: "<inline-agy-source-unattested>",
					sourcePath: "<inline-agy-source-unattested>",
					error: null,
					factory: api => {
						api.on("before_agent_start", () => {});
					},
				},
			],
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), agyParentModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), agyParentModel]);
				const origCaps = registry.getSessionCapabilities.bind(registry);
				vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
					m?.provider === "antigravity-cli"
						? {
								contextOwner: "native",
								invocation: "prepared",
								forkContract: {
									enforcesReadOnlyTools: true,
									resolveServingScope: async () => undefined,
								},
							}
						: origCaps(m),
				);
			},
			onStreamCall: ({ model, context }) => {
				if (model.provider === "openai-codex") {
					return makeAssistantMessage(model, [{ type: "text", text: "CODEX_CROSS_FORK_OK" }]);
				}
				turn++;
				if (turn === 1) {
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "tc-agy-model-cross",
								name: "task",
								arguments: {
									fork: "here",
									tasks: [
										{
											name: "CodexCross",
											model: "openai-codex/gpt-5.6-sol",
											task: "Critique from Codex.",
											solutionSpace: "open",
										},
									],
								},
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				if (turn === 2) {
					const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
					if (lastTool && Array.isArray(lastTool.content)) {
						seenToolOutputs.push(
							lastTool.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map(b => b.text)
								.join("\n"),
						);
					}
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "tc-agy-model-same-unattested",
								name: "task",
								arguments: {
									fork: "here",
									tasks: [
										{ name: "SameNativeUnattested", task: "Should fail closed.", solutionSpace: "open" },
									],
								},
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
				if (lastTool && Array.isArray(lastTool.content)) {
					seenToolOutputs.push(
						lastTool.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map(b => b.text)
							.join("\n"),
					);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Done." }]);
			},
		});

		await hUnattested.session.prompt("Model-triggered fork from Antigravity.");
		expect(seenToolOutputs).toHaveLength(2);
		expect(seenToolOutputs[0]).toContain("CODEX_CROSS_FORK_OK");
		expect(seenToolOutputs[1]).toMatch(/returned no concrete serving scope|did not attest a verified serving scope/i);

		// 2. Model-triggered same-provider `here` fork FROM Antigravity WITH real `onNativeServingScope`
		//    attestation -> SUCCEEDS when live scope matches, and FAILS CLOSED if a rejected secret
		//    bearer is presented WITHOUT echoing the secret bearer in tool output!
		let attestedTurn = 0;
		const attestedOutputs: string[] = [];
		const secretBearer = "sk-synthetic-secret-never-echo-445566";
		await using hAttested = await createForkHarness({
			model: agyParentModel,
			settingsOverrides: {
				"task.fork.enabled": true,
				"task.perCallModel": "on",
			},
			authSetup: auth => {
				auth.keys.setRuntime("antigravity-cli", "omp-agy-process-local");
			},
			preloadedPreparedExtensions: [
				{
					path: "<inline-agy-source-attested>",
					resolvedPath: "<inline-agy-source-attested>",
					sourcePath: "<inline-agy-source-attested>",
					error: null,
					factory: api => {
						api.on("before_agent_start", () => {});
					},
				},
			],
			registrySetup: registry => {
				const origAvail = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind => [...origAvail(kind), agyParentModel]);
				const origAll = registry.getAll.bind(registry);
				vi.spyOn(registry, "getAll").mockImplementation(() => [...origAll(), agyParentModel]);
				const origCaps = registry.getSessionCapabilities.bind(registry);
				vi.spyOn(registry, "getSessionCapabilities").mockImplementation(m =>
					m?.provider === "antigravity-cli"
						? {
								contextOwner: "native",
								invocation: "prepared",
								forkContract: {
									enforcesReadOnlyTools: true,
									resolveServingScope: async ({ requestBearer, allowedToolNames }) => {
										if (requestBearer && requestBearer !== "omp-agy-process-local") {
											throw new Error(
												"Antigravity fork request credential does not match any configured Antigravity profile. Failing closed.",
											);
										}
										return {
											endpoint: "https://cloudcode-pa.googleapis.com/v1internal",
											credentialKind: "oauth",
											credentialFingerprint: "sha256:attested-daemon-digest-1",
											accountHash: "acct-hash-attested-1",
											projectId: "proj-attested-1",
											pinnedBearer: "omp-agy-process-local",
											pinnedProviderOptions: {
												ompAgyFork: {
													pinnedAccount: "elirosen819",
													pinnedProjectId: "proj-attested-1",
													readOnly: true,
													allowedTools: [...(allowedToolNames ?? [])],
												},
											},
										};
									},
								},
							}
						: origCaps(m),
				);
			},
			onStreamCall: async ({ model, context, streamOptions }) => {
				// Emit real native serving-scope attestation immediately before send (like omp-agy onDispatch)
				await streamOptions?.onNativeServingScope?.({
					endpoint: "https://cloudcode-pa.googleapis.com/v1internal",
					credentialKind: "oauth",
					credentialFingerprint: "sha256:attested-daemon-digest-1",
					accountHash: "acct-hash-attested-1",
					projectId: "proj-attested-1",
				});
				const isChild = streamOptions?.providerOptions?.ompAgyFork !== undefined;
				if (isChild) {
					return makeAssistantMessage(model, [{ type: "text", text: "ATTESTED_NATIVE_SAME_FORK_OK" }]);
				}
				attestedTurn++;
				if (attestedTurn === 1) {
					return makeAssistantMessage(
						model,
						[
							{
								type: "toolCall",
								id: "tc-agy-model-same-attested",
								name: "task",
								arguments: {
									fork: "here",
									tasks: [
										{
											name: "SameNativeAttested",
											task: "Verify attested native same-provider fork.",
											solutionSpace: "open",
										},
									],
								},
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
				if (lastTool && Array.isArray(lastTool.content)) {
					attestedOutputs.push(
						lastTool.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map(b => b.text)
							.join("\n"),
					);
				}
				return makeAssistantMessage(model, [{ type: "text", text: "Attested done." }]);
			},
		});

		await hAttested.session.prompt("Model-triggered attested native fork.");
		expect(attestedOutputs).toHaveLength(1);
		expect(attestedOutputs[0]).toContain("ATTESTED_NATIVE_SAME_FORK_OK");

		// Rejected synthetic bearer MUST NEVER be echoed into tool output!
		hAttested.auth.keys.setRuntime("antigravity-cli", secretBearer);
		const taskTool = hAttested.session.getToolByName("task") as TaskTool;
		const rejectedRes = await taskTool.execute("tc-rejected-bearer-no-echo", {
			fork: "here",
			tasks: [{ name: "BadBearerArm", task: "Should reject without echoing secret.", solutionSpace: "open" }],
		});
		expect(rejectedRes.isError).toBe(true);
		const rejectedText = rejectedRes.content.find(p => p.type === "text")?.text ?? "";
		expect(rejectedText).not.toContain(secretBearer);
	});
});

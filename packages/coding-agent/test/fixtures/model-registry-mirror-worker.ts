import { type MessagePort, parentPort } from "node:worker_threads";
import { Type } from "@oh-my-pi/omptype/typebox";
import { type AgentTool, normalizeTools } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, type Model, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";
import { type FetchSeen, scriptedFetch } from "./model-registry-mirror-fetch";

/** What a worker-side stream through a mirrored custom API delivered. */
export interface StreamRecord {
	events: string[];
	stopReason: string;
	text: string;
	errorMessage: string | undefined;
	/** Requests the stream's `fetch` override served (empty without one). */
	fetched: FetchSeen[];
}

/** Worker-side reads and calls on a decoded registry mirror; each crosses to main as an async function. */
export interface MirrorProbe {
	/** JSON of the mirror's models of `provider` (functions dropped), in `getAll("all")` order. */
	providerModels(registry: ModelRegistry, provider: string): Promise<string>;
	/** JSON of `find(provider, id)`, or undefined. */
	find(registry: ModelRegistry, provider: string, id: string): Promise<string | undefined>;
	available(registry: ModelRegistry, provider: string, id: string): Promise<boolean>;
	apiKey(registry: ModelRegistry, provider: string): Promise<string | undefined>;
	/** `hasConfiguredAuth` of `provider/id` on the mirror: the pre-flight every model switch runs. */
	hasConfiguredAuth(registry: ModelRegistry, provider: string, id: string): Promise<boolean>;
	/**
	 * Stream `provider/id` through pi-ai's `streamSimple`; abort after `abortAfterDeltas` text deltas
	 * when given; pass this thread's {@link scriptedFetch} as the `fetch` override with `withFetch`.
	 */
	stream(
		registry: ModelRegistry,
		provider: string,
		id: string,
		abortAfterDeltas?: number,
		withFetch?: boolean,
	): Promise<StreamRecord>;
	/**
	 * Stream `provider/id` with one tool in the context, built as the agent loop builds it
	 * from a session tool whose own fields hold class instances (see {@link SessionBoundTool}).
	 */
	streamWithTools(registry: ModelRegistry, provider: string, id: string): Promise<StreamRecord>;
	/** Request-time headers of `provider/id` on the mirror, resolving `!command` values in this worker. */
	resolveHeaders(registry: ModelRegistry, provider: string, id: string): Promise<Record<string, string> | undefined>;
	/** `refreshRuntimeProviders` on the mirror (runs on main). */
	refreshRuntimeProviders(registry: ModelRegistry): Promise<void>;
	/** Register a provider on the mirror itself; returns whether the mirror then serves it. */
	registerLocally(registry: ModelRegistry, provider: string): Promise<boolean>;
	/** Summary of `getSessionCapabilities(model)` on the mirror, including a sync `contextForOtherModels` call. */
	sessionCapabilitiesSummary(
		registry: ModelRegistry,
		provider: string,
		id: string,
	): Promise<{
		invocation: string;
		contextOwner: string;
		contextResult: { readonly tokens: number; readonly throughEntryId: string } | undefined;
	}>;
	/** Bind a worker-local prepared stream on the mirror; returns whether local capabilities took effect. */
	bindPreparedLocally(
		registry: ModelRegistry,
		provider: string,
		api: string,
		sourceId: string | undefined,
		expectedToken: string,
		replyPrefix: string,
	): Promise<boolean>;
	/** Stream `provider/id` with explicit `extensionTurnTokens`. */
	streamWithTokens(
		registry: ModelRegistry,
		provider: string,
		id: string,
		extensionTurnTokens?: readonly string[],
	): Promise<StreamRecord>;
}

function isTestGlobals(value: unknown): value is { ready(probe: MirrorProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

class ProbeSession {
	readonly cwd = "/probe";
}

const PROBE_PARAMETERS = Type.Object({ path: Type.String() });

/** A session tool like `ExtensionToolWrapper`: its constructor fields are live class instances. */
class SessionBoundTool implements AgentTool<typeof PROBE_PARAMETERS> {
	readonly name = "probe_tool";
	readonly label = "Probe";
	readonly description = "Reads a path";
	readonly parameters = PROBE_PARAMETERS;

	constructor(readonly session: ProbeSession) {}

	async execute(): Promise<never> {
		throw new Error("not run");
	}
}

async function recordStream(
	model: Model<Api>,
	context: Context,
	abortAfterDeltas?: number,
	withFetch?: boolean,
	extensionTurnTokens?: readonly string[],
): Promise<StreamRecord> {
	const controller = new AbortController();
	const fetched: FetchSeen[] = [];
	const stream = streamSimple(model, context, {
		apiKey: "worker-request-key",
		signal: controller.signal,
		fetch: withFetch ? scriptedFetch(fetched) : undefined,
		...(extensionTurnTokens ? { extensionTurnTokens: [...extensionTurnTokens] } : {}),
	});
	const events: string[] = [];
	let deltas = 0;
	for await (const event of stream) {
		events.push(event.type === "text_delta" ? `text_delta:${event.delta}` : event.type);
		if (event.type === "text_delta" && ++deltas === abortAfterDeltas) controller.abort();
	}
	const result = await stream.result();
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	return { events, stopReason: result.stopReason, text, errorMessage: result.errorMessage, fetched };
}

function workerPreparedStream(expectedToken: string, replyPrefix: string) {
	return (model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
		const stream = new AssistantMessageEventStream();
		const message = (text: string, stopReason: "stop" | "error", errorMessage?: string) => ({
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 0,
			content: [{ type: "text" as const, text }],
			stopReason,
			errorMessage,
		});
		const matched = options?.extensionTurnTokens?.includes(expectedToken) === true;
		queueMicrotask(() => {
			if (!matched) {
				stream.push({
					type: "error",
					reason: "error",
					error: message("", "error", "no OMP session marked this request"),
				});
				return;
			}
			const reply = `${replyPrefix}:${expectedToken}`;
			stream.push({ type: "start", partial: message("", "stop") });
			stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: message(reply, "stop") });
			stream.push({ type: "done", reason: "stop", message: message(reply, "stop") });
		});
		return stream;
	};
}

const USER_HI: Context["messages"] = [{ role: "user", content: "hi", timestamp: 0 }];

const probe: MirrorProbe = {
	providerModels: async (registry, provider) =>
		JSON.stringify(registry.getAll("all").filter(model => model.provider === provider)),
	find: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		return model ? JSON.stringify(model) : undefined;
	},
	available: async (registry, provider, id) =>
		registry.getAvailable("all").some(model => model.provider === provider && model.id === id),
	apiKey: (registry, provider) => registry.getApiKeyForProvider(provider),
	hasConfiguredAuth: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return registry.hasConfiguredAuth(model);
	},
	stream: async (registry, provider, id, abortAfterDeltas, withFetch) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return recordStream(model, { messages: USER_HI }, abortAfterDeltas, withFetch);
	},
	streamWithTools: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		const tool = new SessionBoundTool(new ProbeSession());
		return recordStream(model, { messages: USER_HI, tools: normalizeTools([tool], { injectIntent: false }) });
	},
	resolveHeaders: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return registry.resolveModelHeaders(model);
	},
	refreshRuntimeProviders: registry => registry.refreshRuntimeProviders("online"),
	registerLocally: async (registry, provider) => {
		registry.registerProvider(
			provider,
			{
				baseUrl: "https://worker-local.example.invalid/v1",
				api: "openai-completions",
				apiKey: "worker-local-key",
				models: [
					{
						id: "worker-local-model",
						name: "Worker Local",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 4096,
						maxTokens: 1024,
					},
				],
			},
			"worker-local-extension",
		);
		return registry.find(provider, "worker-local-model") !== undefined;
	},
	sessionCapabilitiesSummary: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		const caps = registry.getSessionCapabilities(model);
		return {
			invocation: caps.invocation,
			contextOwner: caps.contextOwner,
			contextResult: caps.contextForOtherModels?.([]),
		};
	},
	bindPreparedLocally: async (registry, provider, api, sourceId, expectedToken, replyPrefix) => {
		registry.registerProvider(
			provider,
			{
				baseUrl: "https://worker-prepared.example.invalid/v1",
				api,
				apiKey: "worker-prepared-key",
				sessionCapabilities: {
					contextOwner: "native",
					invocation: "prepared",
					contextForOtherModels: () => ({ tokens: 202, throughEntryId: "worker-local-context" }),
				},
				streamSimple: workerPreparedStream(expectedToken, replyPrefix),
				models: [
					{
						id: "prepared-model",
						name: "Worker Prepared",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 4096,
						maxTokens: 1024,
					},
				],
			},
			sourceId,
		);
		const model = registry.find(provider, "prepared-model") ?? registry.find(provider, "runtime-model");
		if (!model) return false;
		return (
			registry.getSessionCapabilities(model).contextForOtherModels?.([])?.throughEntryId === "worker-local-context"
		);
	},
	streamWithTokens: async (registry, provider, id, extensionTurnTokens) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return recordStream(model, { messages: USER_HI }, undefined, undefined, extensionTurnTokens);
	},
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "model-registry-mirror-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await authService.boot?.(globals[authService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("model registry mirror fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});

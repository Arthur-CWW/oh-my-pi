import { threadId as nodeWorkerThreadId } from "node:worker_threads";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";

export const PREPARED_PROVIDER = "prepared-worker-test";
export const PREPARED_API = "prepared-worker-acp";
export const PREPARED_MODEL = "prepared-model";
export const SPAWN_ACCOUNT_ENTRY = "prepared-spawn-account";

function currentRuntimeThread(): string {
	return Bun.isMainThread ? "main" : `worker:${nodeWorkerThreadId}`;
}

interface PreparedTurn {
	readonly ctx: ExtensionContext;
	readonly id: string;
	readonly agentId: string;
	readonly model: string;
	readonly reason: string;
	readonly prompt: string;
	readonly thread: string;
	readonly account: string | null;
	readonly marker: string;
	onConsume(): void;
}

const PREPARED_TURNS_KEY = Symbol.for("omp-test:prepared-worker:turns:v1");
const preparedGlobals = globalThis as typeof globalThis & { [PREPARED_TURNS_KEY]?: Map<string, PreparedTurn> };
const preparedTurns = (preparedGlobals[PREPARED_TURNS_KEY] ??= new Map<string, PreparedTurn>());

function readSpawnAccount(ctx: ExtensionContext): string | null {
	let account: string | null = null;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== SPAWN_ACCOUNT_ENTRY) continue;
		const data = entry.data as { account?: unknown } | undefined;
		if (typeof data?.account === "string" && data.account.length > 0) account = data.account;
	}
	return account;
}

function assistantMessage(model: Model<Api>, text: string, stopReason: "stop" | "error", errorMessage?: string) {
	return {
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
		timestamp: Date.now(),
		content: [{ type: "text" as const, text }],
		stopReason,
		errorMessage,
	};
}

export default function preparedWorkerExtension(pi: ExtensionAPI): void {
	let preparedMarker: string | undefined;
	let journaledAccount: string | null = null;

	const clearPrepared = (): void => {
		if (!preparedMarker) return;
		preparedTurns.delete(preparedMarker);
		preparedMarker = undefined;
	};

	pi.registerProvider(PREPARED_PROVIDER, {
		baseUrl: "https://prepared-worker.example.invalid/v1",
		api: PREPARED_API,
		apiKey: "prepared-worker-key",
		sessionCapabilities: {
			contextOwner: "native",
			invocation: "prepared",
			contextForOtherModels: () => ({ tokens: 1, throughEntryId: `prepared:${currentRuntimeThread()}` }),
		},
		models: [
			{
				id: PREPARED_MODEL,
				name: "Prepared Worker Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 64_000,
				maxTokens: 4_096,
			},
		],
		streamSimple(model: Model<Api>, _context: Context, options?: SimpleStreamOptions) {
			const stream = new AssistantMessageEventStream();
			let current: PreparedTurn | undefined;
			for (const token of options?.extensionTurnTokens ?? []) {
				current = preparedTurns.get(token);
				if (current) break;
			}
			let refusal: string | undefined;
			if (!current) {
				refusal = "no OMP session marked this request";
			} else if (current.ctx.sessionManager.getSessionId() !== current.id) {
				refusal = "session changed after admission";
			} else if (current.model !== model.id) {
				refusal = "model changed after admission";
			}
			if (refusal || !current) {
				queueMicrotask(() => {
					stream.push({
						type: "error",
						reason: "error",
						error: assistantMessage(
							model,
							"",
							"error",
							`Antigravity cannot serve this request (${refusal}). No native request was sent.`,
						),
					});
				});
				return stream;
			}
			preparedTurns.delete(current.marker);
			current.onConsume();
			const admitted = current;
			void (async () => {
				const delayMatch = /DELAY_MS=(\d+)/.exec(admitted.prompt);
				const delayMs = delayMatch ? Number(delayMatch[1]) : 0;
				if (delayMs > 0) await Bun.sleep(delayMs);
				const payload = JSON.stringify({
					agentId: admitted.agentId,
					sessionId: admitted.id,
					thread: admitted.thread,
					reason: admitted.reason,
					account: admitted.account,
					prompt: admitted.prompt,
				});
				stream.push({ type: "start", partial: assistantMessage(model, "", "stop") });
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: payload,
					partial: assistantMessage(model, payload, "stop"),
				});
				stream.push({ type: "done", reason: "stop", message: assistantMessage(model, payload, "stop") });
			})();
			return stream;
		},
	});

	pi.on("before_subagent_spawn", event => ({
		journalEntries: [
			{
				customType: SPAWN_ACCOUNT_ENTRY,
				data: {
					childId: event.childId,
					account: `acct-${event.childId}`,
				},
			},
		],
	}));

	pi.on("session_start", (_event, ctx) => {
		journaledAccount = readSpawnAccount(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		clearPrepared();
		if (ctx.model?.provider !== PREPARED_PROVIDER || ctx.model.api !== PREPARED_API) return;
		const marker = `[prepared-turn:${Bun.randomUUIDv7()}]`;
		const turn: PreparedTurn = {
			ctx,
			id: ctx.sessionManager.getSessionId(),
			agentId: ctx.agent.id,
			model: ctx.model.id,
			reason: event.reason,
			prompt: event.prompt,
			thread: currentRuntimeThread(),
			account: journaledAccount ?? readSpawnAccount(ctx),
			marker,
			onConsume: () => {
				if (preparedMarker === marker) preparedMarker = undefined;
			},
		};
		preparedMarker = marker;
		preparedTurns.set(marker, turn);
		return { requestToken: marker };
	});

	pi.on("session_shutdown", () => {
		clearPrepared();
	});
}

/**
 * Off-thread agy conversation-store access. Turn-end checkpoints and rewind forks hash the whole
 * retained history (tens of MB of protobuf blobs in long sessions) inside a synchronous bun:sqlite
 * transaction; on the host thread that stalled the TUI for hundreds of milliseconds every turn.
 * One worker thread serializes every request, so checkpoint records and forks keep their order.
 */
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import type { AntigravityCliCheckpoint } from "../../types";

/** CLI-host selector; coding-agent's `cli/worker-selectors.ts` dispatches the same string. */
export const AGY_CONVERSATION_STORE_WORKER_ARG = "__omp_worker_agy_conversation_store";

const IDLE_MS = 30_000;
const SMOKE_TEST_TIMEOUT_MS = 30_000;

export type ConversationStoreCall =
	| { op: "checkpoint"; geminiDir: string; conversationId: string; digest: string }
	| {
			op: "fork";
			geminiDir: string;
			conversationId: string;
			checkpoint: AntigravityCliCheckpoint;
			digest: string;
	  };

export type ConversationStoreInbound = { type: "ping" } | ({ type: "call"; id: number } & ConversationStoreCall);

export type ConversationStoreOutbound =
	| { type: "pong" }
	| { type: "ok"; id: number; value: unknown }
	| { type: "error"; id: number; error: string };

let worker: Worker | undefined;
let idleTimer: Timer | undefined;
let nextId = 0;
const pending = new Map<number, PromiseWithResolvers<unknown>>();

/** Read and record a turn-end checkpoint without blocking this thread; see `readConversationCheckpoint`. */
export function readConversationCheckpointOffThread(
	geminiDir: string,
	conversationId: string,
	digest: string,
): Promise<AntigravityCliCheckpoint> {
	return call({ op: "checkpoint", geminiDir, conversationId, digest }) as Promise<AntigravityCliCheckpoint>;
}

/** Fork a recorded checkpoint without blocking this thread; see `forkConversation`. */
export function forkConversationOffThread(
	geminiDir: string,
	conversationId: string,
	checkpoint: AntigravityCliCheckpoint,
	digest: string,
): Promise<string> {
	return call({ op: "fork", geminiDir, conversationId, checkpoint, digest }) as Promise<string>;
}

function call(request: ConversationStoreCall): Promise<unknown> {
	clearTimeout(idleTimer);
	idleTimer = undefined;
	const id = nextId++;
	const resolvers = Promise.withResolvers<unknown>();
	pending.set(id, resolvers);
	const target = ensureWorker();
	// Hold the host open only while a request is in flight.
	target.ref();
	target.postMessage({ type: "call", id, ...request } satisfies ConversationStoreInbound);
	return resolvers.promise;
}

function ensureWorker(): Worker {
	if (worker) return worker;
	const spawned = spawnWorker();
	spawned.addEventListener("message", (event: MessageEvent<ConversationStoreOutbound>) => {
		const message = event.data;
		if (message.type === "pong") return;
		const resolvers = pending.get(message.id);
		if (!resolvers) return;
		pending.delete(message.id);
		if (message.type === "ok") resolvers.resolve(message.value);
		else resolvers.reject(new Error(message.error));
		if (pending.size === 0) scheduleIdle(spawned);
	});
	const died = (error: Error) => {
		if (worker !== spawned) return;
		worker = undefined;
		clearTimeout(idleTimer);
		idleTimer = undefined;
		for (const resolvers of pending.values()) resolvers.reject(error);
		pending.clear();
	};
	spawned.addEventListener("error", (event: ErrorEvent) =>
		died(event.error instanceof Error ? event.error : new Error(event.message)),
	);
	spawned.addEventListener("close", () => died(new Error("Antigravity CLI conversation-store worker exited")));
	worker = spawned;
	return spawned;
}

function scheduleIdle(idle: Worker): void {
	idle.unref();
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (worker !== idle || pending.size > 0) return;
		worker = undefined;
		idle.terminate();
	}, IDLE_MS);
	idleTimer.unref();
}

function spawnWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [AGY_CONVERSATION_STORE_WORKER_ARG] })
		: new Worker(new URL("./conversation-store-worker.ts", import.meta.url).href, { type: "module" });
}

/** `omp --smoke-test` probe: spawn the thread through the CLI host, ping, expect `pong`. */
export async function smokeTestAgyConversationStoreWorker(): Promise<void> {
	const label = "Antigravity CLI conversation-store worker";
	const probe = spawnWorker();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(
		() => reject(new Error(`${label} did not pong within ${SMOKE_TEST_TIMEOUT_MS}ms`)),
		SMOKE_TEST_TIMEOUT_MS,
	);
	probe.addEventListener("message", (event: MessageEvent<ConversationStoreOutbound>) => {
		if (event.data.type === "pong") resolve();
		else reject(new Error(`${label}: expected pong, got ${JSON.stringify(event.data)}`));
	});
	probe.addEventListener("error", (event: ErrorEvent) => reject(new Error(`${label}: ${event.message}`)));
	try {
		probe.postMessage({ type: "ping" } satisfies ConversationStoreInbound);
		await promise;
	} finally {
		clearTimeout(timer);
		probe.terminate();
	}
}

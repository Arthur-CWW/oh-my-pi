/**
 * Conversation-store worker thread: runs whole-history checkpoint fingerprints and rewind forks off
 * the host event loop. Spawned by `conversation-store-client.ts` through the CLI host's
 * `__omp_worker_agy_conversation_store` selector, or loaded directly outside a CLI host.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import type { ConversationStoreInbound, ConversationStoreOutbound } from "./conversation-store-client";
import { forkConversation, readConversationCheckpoint } from "./conversation-store";

if (!parentPort) throw new Error("Antigravity CLI conversation-store worker: missing parentPort");
const port = parentPort;

function send(message: ConversationStoreOutbound): void {
	port.postMessage(message);
}

function handle(data: unknown): void {
	const message = data as ConversationStoreInbound;
	if (message.type === "ping") {
		send({ type: "pong" });
		return;
	}
	try {
		const value =
			message.op === "checkpoint"
				? readConversationCheckpoint(message.geminiDir, message.conversationId, message.digest)
				: forkConversation(message.geminiDir, message.conversationId, message.checkpoint, message.digest);
		send({ type: "ok", id: message.id, value });
	} catch (error) {
		send({ type: "error", id: message.id, error: error instanceof Error ? error.message : String(error) });
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);

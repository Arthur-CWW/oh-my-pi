import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	PRUNE_REWRITE_BYTES_PER_SECOND,
	PRUNE_REWRITE_GATE_MIN_BYTES,
} from "@oh-my-pi/pi-coding-agent/session/prune-rewrite-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Regression: every per-turn prune that blanked anything rewrote the whole
 * session file, so a large transcript paid its full size in disk writes on
 * every turn. On a transcript past the gate floor, a prune landing inside the
 * byte-budget interval after the previous prune rewrite is undone and deferred
 * (no rewrite, live context untouched); once the interval elapses the next pass
 * blanks it and rewrites once. Throughout, the transcript reopened from disk
 * matches the live session.
 */
describe("AgentSession per-turn prune rewrite gate", () => {
	const PAD_BYTES = 1_500_000;
	const USELESS_TEXT = "match line\n".repeat(2000);
	const usage = {
		input: 100,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 110,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let session: AgentSession;

	function assistant(content: Array<Record<string, unknown>>): AgentMessage {
		return {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
			usage,
			timestamp: Date.now(),
		} as unknown as AgentMessage;
	}

	function uselessResult(toolCallId: string): AgentMessage {
		return {
			role: "toolResult",
			toolCallId,
			toolName: "grep",
			content: [{ type: "text", text: USELESS_TEXT }],
			isError: false,
			useless: true,
			timestamp: Date.now(),
		} as unknown as AgentMessage;
	}

	/** Commits a turn outside the agent loop; its agent end runs the per-turn prune passes. */
	async function commitTurn(messages: AgentMessage[]): Promise<void> {
		for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages });
		await session.waitForIdle();
	}

	function textOf(message: AgentMessage | undefined): string | undefined {
		if (message?.role !== "toolResult" || !Array.isArray(message.content)) return undefined;
		const block = message.content.find(candidate => candidate.type === "text");
		return block?.type === "text" ? block.text : undefined;
	}

	function liveText(toolCallId: string): string | undefined {
		return textOf(
			session.agent.state.messages.find(
				candidate => candidate.role === "toolResult" && candidate.toolCallId === toolCallId,
			),
		);
	}

	function toolResultEntries(manager: SessionManager): Array<{ id: string; text: string | undefined }> {
		return manager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "toolResult"
					? [{ id: entry.id, text: textOf(entry.message) }]
					: [],
			);
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-prune-rewrite-gate-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());

		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };

		sessionManager.appendMessage({ role: "user", content: "Investigate every module.", timestamp: Date.now() });
		sessionManager.appendMessage(assistant([{ type: "text", text: "Starting." }]) as never);
		// Each record stays below the journal's per-entry bound; together they
		// exercise the real persisted-byte gate without truncating the fixture.
		for (let index = 0; index < 4; index++) {
			sessionManager.appendCustomEntry("test-padding", { blob: "x".repeat(PAD_BYTES / 4) });
		}
		await sessionManager.flush();

		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.idleEnabled": false,
				"compaction.dropUseless": true,
				"compaction.supersedeReads": true,
			}),
			modelRegistry,
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			await tempDir?.remove();
		}
	});

	it("defers a prune rewrite inside the byte budget, then persists it once the interval elapses", async () => {
		const transcriptBytes = sessionManager.persistedTranscriptBytes ?? 0;
		expect(transcriptBytes).toBeGreaterThanOrEqual(Math.max(PAD_BYTES, PRUNE_REWRITE_GATE_MIN_BYTES));
		// Turn 1: the first prune rewrite of the process always goes through.
		await commitTurn([
			assistant([{ type: "toolCall", id: "call-a", name: "grep", arguments: { pattern: "A" } }]),
			uselessResult("call-a"),
			assistant([{ type: "text", text: "Nothing in A." }]),
		]);
		expect(liveText("call-a")).toBe(USELESS_NOTICE);

		// Turn 2, inside the real elapsed-time budget, retains the candidate.
		await commitTurn([
			assistant([{ type: "toolCall", id: "call-b", name: "grep", arguments: { pattern: "B" } }]),
			uselessResult("call-b"),
			assistant([{ type: "text", text: "Nothing in B." }]),
		]);
		expect(liveText("call-b")).toBe(USELESS_TEXT);
		const deferred = sessionManager
			.getBranch()
			.find(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "call-b",
			);
		expect(deferred?.type === "message" ? deferred.message : undefined).toMatchObject({
			content: [{ type: "text", text: USELESS_TEXT }],
			prunedAt: undefined,
		});

		// Integration boundary: SessionMaintenance reads the platform clock alongside
		// native journal timestamps; replacing that clock would bypass this admission.
		const intervalMs =
			((sessionManager.persistedTranscriptBytes ?? transcriptBytes) / PRUNE_REWRITE_BYTES_PER_SECOND) * 1000;
		await Bun.sleep(Math.ceil(intervalMs) + 100);
		await commitTurn([assistant([{ type: "text", text: "Moving on." }])]);
		expect(liveText("call-b")).toBe(USELESS_NOTICE);

		// Resume: the reopened transcript matches the live session entry for entry.
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reloaded = await SessionManager.open(sessionFile, tempDir.path());
		const live = toolResultEntries(sessionManager);
		expect(live.map(entry => entry.text)).toEqual([USELESS_NOTICE, USELESS_NOTICE]);
		expect(toolResultEntries(reloaded)).toEqual(live);
		const rebuilt = reloaded
			.buildSessionContext()
			.messages.filter(message => message.role === "toolResult")
			.map(message => textOf(message));
		expect(rebuilt).toEqual([liveText("call-a"), liveText("call-b")]);
		await reloaded.close();
		// The real-clock wait alone is ~6 s (1.5 MB at 256 KiB/s), above bun's 5 s default.
	}, 30_000);
});

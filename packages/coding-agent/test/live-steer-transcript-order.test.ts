import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DisplayToolContent } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A transport that owns its loop (Antigravity over ACP) keeps streaming ONE assistant reply across
 * an acknowledged steer: work from before the steer and work after it land in the same message,
 * which is journaled after the steer. The transcript must still draw the earlier work above the
 * steer — live, across a mid-stream rebuild, and after reload — and a mid-stream rebuild must keep
 * the reply's native display-tool cards and the prose after them.
 */
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const card = (id: string, marker: string, status: DisplayToolContent["status"]): DisplayToolContent => ({
	type: "displayTool",
	id,
	name: "bash",
	arguments: { command: `echo ${marker}` },
	status,
	...(status === "completed" ? { result: { content: [{ type: "text" as const, text: "ok" }] } } : {}),
});

const MARKERS = [
	"THINK_FIRST",
	"TOOL_ALPHA",
	"PROSE_AFTER_ALPHA",
	"STEER_NOW",
	"TOOL_BETA",
	"IRC_NOTE",
	"FINAL_ANSWER",
];

describe("live steer inside a streaming reply", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let streaming = true;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-live-steer-order-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		mode = new InteractiveMode(session, "test");
		mode.ui.requestRender = vi.fn();
		// Subscribes the transcript to the session, as at startup.
		await mode.init();
	});

	afterEach(async () => {
		mode?.stop();
		HistoryStorage.close();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	const settle = () => mode.eventController.runSerialized(async () => {});

	/** Transcript markers in drawn order, one per occurrence. */
	function drawnOrder(): string[] {
		const text = Bun.stripANSI(mode.chatContainer.children.map(child => child.render(160).join("\n")).join("\n"));
		const found: { marker: string; at: number }[] = [];
		for (const marker of MARKERS) {
			for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
				found.push({ marker, at });
			}
		}
		return found.sort((a, b) => a.at - b.at).map(entry => entry.marker);
	}

	function enqueueSnapshot(reply: AssistantMessage): void {
		session.agent.emitExternalEvent({
			type: "message_update",
			message: structuredClone(reply),
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial: structuredClone(reply) },
		});
	}

	async function stream(reply: AssistantMessage): Promise<void> {
		enqueueSnapshot(reply);
		await settle();
	}

	it("draws earlier work above the steer and keeps native cards across a rebuild, live and after reload", async () => {
		const timestamp = Date.now();
		const reply: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "omp-agy-acp",
			provider: "antigravity-cli",
			model: "gemini-4-hydrogen",
			stopReason: "stop",
			usage,
			timestamp,
		};
		session.agent.emitExternalEvent({ type: "message_start", message: structuredClone(reply) });
		await settle();
		reply.content.push({ type: "thinking", thinking: "THINK_FIRST" }, card("alpha", "TOOL_ALPHA", "completed"));
		reply.content.push({ type: "text", text: "PROSE_AFTER_ALPHA" });
		await stream(reply);

		// The transport accepts a steer after three blocks; OMP records it as delivered input.
		const steer = Promise.withResolvers<{ delivered: { text: string }; contentIndex: number }>();
		const recorded = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") recorded.resolve();
		});
		expect(session.captureHeldComposerFollowUp("steer")({ text: "STEER_NOW" }, steer.promise, () => {})).toBe(true);
		steer.resolve({ delivered: { text: "STEER_NOW" }, contentIndex: 3 });
		// The post-handover update may arrive in the same batch as the acknowledgment.
		reply.content.push(card("beta", "TOOL_BETA", "running"));
		enqueueSnapshot(reply);
		await recorded.promise;
		unsubscribe();
		await settle();
		const steerEntry = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		expect(steerEntry?.type === "message" && steerEntry.message).toMatchObject({
			liveSteered: true,
			steeredReply: { timestamp, contentIndex: 3 },
		});
		expect(drawnOrder()).toEqual(["THINK_FIRST", "TOOL_ALPHA", "PROSE_AFTER_ALPHA", "STEER_NOW", "TOOL_BETA"]);

		// A display setting rebuilds the transcript mid-stream.
		mode.rebuildChatFromMessages();
		expect(drawnOrder()).toEqual(["THINK_FIRST", "TOOL_ALPHA", "PROSE_AFTER_ALPHA", "STEER_NOW", "TOOL_BETA"]);

		const observation = Promise.withResolvers<Extract<AgentSessionEvent, { type: "irc_message" }>["message"]>();
		const unsubscribeIrc = session.subscribe(event => {
			if (event.type === "irc_message") observation.resolve(event.message);
		});
		expect(
			await session.deliverIrcMessage({ id: "peer-1", from: "Peer", to: "Main", body: "IRC_NOTE", ts: Date.now() }),
		).toBe("injected");
		const irc = await observation.promise;
		unsubscribeIrc();
		expect(irc.details).toMatchObject({ observedInReply: { timestamp, contentIndex: 4 } });

		reply.content[3] = card("beta", "TOOL_BETA", "completed");
		reply.content.push({ type: "text", text: "FINAL_ANSWER" });
		await stream(reply);
		session.agent.emitExternalEvent({ type: "message_end", message: structuredClone(reply) });
		// The agent admits the IRC input at the next boundary, after the assistant entry.
		session.agent.emitExternalEvent({ type: "message_start", message: irc });
		session.agent.emitExternalEvent({ type: "message_end", message: irc });
		await settle();
		const live = drawnOrder();
		expect(live).toEqual([
			"THINK_FIRST",
			"TOOL_ALPHA",
			"PROSE_AFTER_ALPHA",
			"STEER_NOW",
			"TOOL_BETA",
			"IRC_NOTE",
			"FINAL_ANSWER",
		]);

		// The journal keeps the steer before the whole reply; reload still draws it where it entered.
		streaming = false;
		mode.rebuildChatFromMessages();
		expect(drawnOrder()).toEqual(live);
	});
});

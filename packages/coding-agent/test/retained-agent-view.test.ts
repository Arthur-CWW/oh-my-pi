import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ManualScheduler, TspTestTerminal } from "../../tui/test/native/tsp-harness";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { readTranscriptCursor, RetainedAgentViews, transcriptSuffix } from "../src/modes/utils/retained-agent-views";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../src/registry/agent-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetSettingsForTest();
});

function appendTurn(manager: SessionManager, user: string, answer: string): void {
	manager.appendMessage({ role: "user", content: user, timestamp: Date.now() });
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: answer }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 3,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	manager.appendMessage(message);
}

async function createFixture() {
	const dir = TempDir.createSync("@omp-retained-agent-view-");
	cleanup.push(() => dir.removeSync());
	await Settings.init({ inMemory: true, cwd: dir.path() });
	await initTheme();
	const auth = await AuthStorage.create(":memory:");
	cleanup.push(() => auth.close());
	auth.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("missing bundled model");
	const sessions: AgentSession[] = [];
	cleanup.push(async () => {
		for (const session of sessions.reverse()) await session.dispose();
	});

	const createSession = (prompt: string, id?: string): AgentSession => {
		const manager = SessionManager.inMemory(dir.path());
		appendTurn(manager, prompt, `${prompt} completed`);
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: [], tools: [], messages: [] },
				getApiKey: () => "test-key",
				streamFn: createMockModel({ handler: () => ({ content: ["Live agent answer"] }) }).stream,
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		if (id) {
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session,
				status: "idle",
			});
		}
		return session;
	};

	const parent = createSession("parent request");
	const terminal = new TspTestTerminal({});
	const scheduler = new ManualScheduler();
	const composer = new Composer({ terminal, tuiOptions: { renderScheduler: scheduler } });
	const mode = new InteractiveMode(parent, "test", () => {}, undefined, undefined, undefined, composer);
	cleanup.push(() => mode.stop());
	await mode.init({ suppressWelcomeIntro: true });
	const paint = () => scheduler.flush(100, () => terminal.answerProbe() || terminal.deliver());
	paint();
	expect(mode.ui.nativeRendering).toBe(true);
	await mode.renderInitialMessages();
	paint();
	return { parent, terminal, mode, paint, createSession };
}

describe("native retained transcript views", () => {
	it("restores a settled parent by swapping roots and appending only its unseen turn", async () => {
		const { parent, terminal, mode, paint, createSession } = await createFixture();
		const parentChat = mode.chatContainer;
		const parentFirstBlock = parentChat.children[0];
		const id = "RetainedChild";
		createSession("child request", id);
		await mode.focusAgentSession(id);
		paint();
		const childChat = mode.chatContainer;
		expect(childChat).not.toBe(parentChat);
		appendTurn(parent.sessionManager, "unseen parent request", "unseen parent answer");

		const frameStart = terminal.log.length;
		const surface = terminal.surface;
		await mode.unfocusSession();
		paint();
		expect(mode.chatContainer).toBe(parentChat);
		expect(parentChat.children[0]).toBe(parentFirstBlock);
		expect(terminal.surface).toBe(surface);
		expect(terminal.log.slice(frameStart).filter(event => event.verb === "o" || event.verb === "x")).toEqual([]);
		const visibleParent = JSON.stringify(terminal.docs.get(surface!)?.snapshot());
		expect(visibleParent).toContain("unseen parent answer");
		expect(visibleParent.match(/unseen parent answer/g)).toHaveLength(1);
		expect(visibleParent).not.toContain("child request completed");

		await mode.focusAgentSession(id);
		paint();
		expect(mode.chatContainer).toBe(childChat);
		expect(JSON.stringify(terminal.docs.get(surface!)?.snapshot())).toContain("child request completed");
		expect(terminal.errors).toEqual([]);

		// A compaction while away cannot be presented as an appended suffix to the old root.
		const kept = parent.sessionManager.getEntriesView()[0]!;
		parent.sessionManager.appendCompaction("parent summary", undefined, kept.id, 1_000);
		await mode.unfocusSession();
		paint();
		expect(mode.chatContainer).not.toBe(parentChat);
		expect(parentChat.children).toEqual([]);
		expect(JSON.stringify(terminal.docs.get(terminal.surface!)?.snapshot())).toContain("parent summary");

		AgentRegistry.global().unregister(id);
		expect(childChat.children).toEqual([]);
	});

	it("keeps a focused agent's live settled turn across a sibling round trip", async () => {
		const { terminal, mode, paint, createSession } = await createFixture();
		const a = createSession("agent A initial request", "RetainedA");
		createSession("agent B initial request", "RetainedB");
		await mode.focusAgentSession("RetainedA");
		paint();
		const aChat = mode.chatContainer;
		const firstBlock = aChat.children[0];
		const initialBlockCount = aChat.children.length;
		const surface = terminal.surface!;
		const visible = () => JSON.stringify(terminal.docs.get(surface)?.snapshot());

		await a.prompt("Live agent request");
		await a.waitForRunEnd();
		await mode.eventController.runSerialized(async () => {});
		paint();
		expect(visible()).toContain("Live agent answer");
		const liveBlock = aChat.children.findLast(
			(block, index) => index >= initialBlockCount && block instanceof AssistantMessageComponent,
		);
		expect(liveBlock).toBeDefined();

		await mode.focusAgentSession("RetainedB");
		paint();
		expect(visible()).toContain("agent B initial request completed");
		expect(visible()).not.toContain("Live agent answer");
		const frameStart = terminal.log.length;
		await mode.focusAgentSession("RetainedA");
		paint();

		expect(mode.chatContainer).toBe(aChat);
		expect(aChat.children[0]).toBe(firstBlock);
		expect(aChat.children).toContain(liveBlock!);
		expect(terminal.surface).toBe(surface);
		expect(terminal.log.slice(frameStart).filter(event => event.verb === "o" || event.verb === "x")).toEqual([]);
		expect(visible().match(/Live agent request/g)).toHaveLength(1);
		expect(visible().match(/Live agent answer/g)).toHaveLength(1);
		expect(visible()).not.toContain("agent B initial request completed");
		expect(terminal.errors).toEqual([]);
	});

	it("replays an unseen journal append even when a later turn settled in the focused view", async () => {
		const { terminal, mode, paint, createSession } = await createFixture();
		const a = createSession("agent A initial request", "RetainedA");
		createSession("agent B initial request", "RetainedB");
		await mode.focusAgentSession("RetainedA");
		paint();
		const aChat = mode.chatContainer;
		appendTurn(a.sessionManager, "unseen request", "unseen answer");
		await a.prompt("Live agent request");
		await a.waitForRunEnd();
		await mode.eventController.runSerialized(async () => {});
		paint();
		expect(JSON.stringify(terminal.docs.get(terminal.surface!)?.snapshot())).not.toContain("unseen answer");

		await mode.focusAgentSession("RetainedB");
		paint();
		await mode.focusAgentSession("RetainedA");
		paint();
		expect(mode.chatContainer).not.toBe(aChat);
		const replayed = JSON.stringify(terminal.docs.get(terminal.surface!)?.snapshot());
		expect(replayed.match(/unseen answer/g)).toHaveLength(1);
		expect(replayed.match(/Live agent answer/g)).toHaveLength(1);
	});

	it("rejects a same-length rewrite rather than restoring obsolete text", async () => {
		const manager = SessionManager.inMemory();
		appendTurn(manager, "user", "old answer");
		const before = readTranscriptCursor(manager);
		const entry = manager.getEntriesView()[1];
		if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("missing assistant entry");
		entry.message.content = [{ type: "text", text: "rewritten answer" }];
		await manager.rewriteEntries();
		expect(transcriptSuffix(before, readTranscriptCursor(manager))).toBeUndefined();
	});

	it("disposes the oldest parked view and releases the rest on clear", () => {
		const disposed: string[] = [];
		const cache = new RetainedAgentViews<{ dispose(): void }>(2);
		for (const id of ["parent", "child", "sibling"]) {
			cache.put(id, {
				dispose: () => {
					disposed.push(id);
				},
			});
		}
		expect(disposed).toEqual(["parent"]);
		// Taking a view transfers ownership to the mounted composer; clearing can't dispose it.
		const mounted = cache.take("child");
		cache.clear();
		expect(disposed).toEqual(["parent", "sibling"]);
		mounted!.dispose();
		expect(disposed).toEqual(["parent", "sibling", "child"]);
	});
});

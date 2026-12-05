import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { IrcBus } from "../src/irc/bus";
import { localIrcSenderLinks } from "../src/irc/sender-links";
import { AgentRegistry, MAIN_AGENT_ID } from "../src/registry/agent-registry";
import { createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const CHILD_ID = "Research.DeepIdentity";

// Invariants: links use the actual Main journal namespace, never a child's
// journal or a guessed root; display metadata must not alter model-visible text.
// Real SDK sessions stay idle: every send consumes an already-parked bus waiter.
async function scenario(run: (registry: AgentRegistry, bus: IrcBus, sessions: AgentSession[]) => Promise<void>) {
	const dir = TempDir.createSync(path.join(tmpdir(), "omp-irc-session-identity-"));
	const cwd = dir.path();
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(cwd);
	const sessions: AgentSession[] = [];
	const registry = new AgentRegistry();
	let authStorage: AuthStorage | undefined;
	try {
		authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		for (const [index, id] of [MAIN_AGENT_ID, CHILD_ID].entries()) {
			const manager = SessionManager.inMemory(cwd);
			try {
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					authStorage,
					modelRegistry,
					agentId: id,
					taskDepth: index,
					parentAgentId: index ? MAIN_AGENT_ID : undefined,
					settings: Settings.isolated({ "compaction.enabled": false }),
					model: getBundledModel("openai", "gpt-4o"),
					sessionManager: manager,
					disableExtensionDiscovery: true,
					extensions: [],
					customTools: [],
					skills: [],
					rules: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					skipPythonPreflight: true,
					toolNames: [],
					restrictToolNames: true,
					preservePrompt: false,
				});
				sessions.push(session);
				registry.register({
					id,
					displayName: index ? "Identity child" : "Identity root",
					kind: index ? "sub" : "main",
					parentId: index ? MAIN_AGENT_ID : undefined,
					session,
					status: "running",
				});
			} catch (error) {
				await manager.close();
				throw error;
			}
		}
		await run(registry, new IrcBus(registry), sessions);
	} finally {
		const cleanup = await Promise.allSettled(sessions.reverse().map(session => session.dispose()));
		for (const id of [MAIN_AGENT_ID, CHILD_ID]) registry.unregister(id);
		authStorage?.close();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		__resetDirsFromEnvForTests();
		await dir.remove();
		expect(cleanup.filter(result => result.status === "rejected")).toEqual([]);
	}
}

async function consume(bus: IrcBus, input: Omit<IrcMessage, "id" | "ts">): Promise<IrcMessage> {
	const controller = new AbortController();
	// Register synchronously before send so no prompt, wake, or inbox path runs.
	const pending = bus.wait(input.to, { from: input.from }, 0, controller.signal);
	try {
		expect(await bus.send(input)).toEqual({ to: input.to, outcome: "injected" });
		const received = await pending;
		if (!received) throw new Error("Direct waiter unexpectedly timed out");
		expect(received.from).toBe(input.from);
		expect(received.to).toBe(input.to);
		expect(received.body).toBe(input.body);
		expect(received.id).toBeTruthy();
		// Sender links are display metadata: the routed message fields stay exactly as sent.
		const text = JSON.stringify({ from: received.from, to: received.to, body: received.body });
		expect(text).not.toContain("arthur://");
		expect(text).not.toContain("\\u001b");
		return received;
	} finally {
		controller.abort();
		await pending.catch(() => undefined);
	}
}

describe("IRC exact session identity through real SDK sessions", () => {
	it(
		"anchors Main and full child paths to Main's journal without changing consumed messages",
		() =>
			scenario(async (registry, bus, [main, child]) => {
				const root = main.sessionManager.getSessionId();
				const childJournal = child.sessionManager.getSessionId();
				expect(root).not.toBe(childJournal);
				const mainMessage = await consume(bus, {
					from: MAIN_AGENT_ID,
					to: CHILD_ID,
					body: "Inspect the root identity.",
				});
				expect(mainMessage.senderLinks).toEqual([
					{ label: MAIN_AGENT_ID, href: `arthur://tern/session/${encodeURIComponent(root)}` },
				]);
				const childMessage = await consume(bus, {
					from: CHILD_ID,
					to: MAIN_AGENT_ID,
					body: "The nested child has replied.",
				});
				expect(childMessage.senderLinks).toEqual([
					{ label: CHILD_ID, href: `arthur://tern/session/${encodeURIComponent(`${root}.${CHILD_ID}`)}` },
				]);
				expect(childMessage.senderLinks?.[0].href).not.toContain(childJournal);
				expect(localIrcSenderLinks(CHILD_ID, registry)).toEqual(childMessage.senderLinks);
			}),
		60_000,
	);

	it(
		"preserves an explicit historical sender target instead of retargeting to the local root",
		() =>
			scenario(async (_registry, bus, [main]) => {
				const historicalRoot = crypto.randomUUID();
				expect(historicalRoot).not.toBe(main.sessionManager.getSessionId());
				const senderLinks = [{ label: CHILD_ID, href: `arthur://tern/session/${historicalRoot}.${CHILD_ID}` }];
				const received = await consume(bus, {
					from: CHILD_ID,
					to: MAIN_AGENT_ID,
					body: "Historical sender context.",
					senderLinks,
				});
				expect(received.senderLinks).toEqual(senderLinks);
			}),
		60_000,
	);

	it(
		"omits Main and child links when the authoritative root is absent rather than guessing",
		() =>
			scenario(async (registry, bus) => {
				registry.unregister(MAIN_AGENT_ID);
				expect(localIrcSenderLinks(MAIN_AGENT_ID, registry)).toBeUndefined();
				expect(localIrcSenderLinks(CHILD_ID, registry)).toBeUndefined();
				const mainMessage = await consume(bus, {
					from: MAIN_AGENT_ID,
					to: CHILD_ID,
					body: "No registered root namespace.",
				});
				expect(mainMessage.senderLinks).toBeUndefined();
				const childMessage = await consume(bus, {
					from: CHILD_ID,
					to: CHILD_ID,
					body: "A child journal is not a root fallback.",
				});
				expect(childMessage.senderLinks).toBeUndefined();
			}),
		60_000,
	);
});

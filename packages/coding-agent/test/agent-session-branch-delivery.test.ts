import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "./utilities";

describe("late branch delivery", () => {
	let root: string;
	let auth: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-branch-delivery-"));
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			auth?.close();
			auth = undefined;
			await removeWithRetries(root);
		}
	});

	async function seedSession() {
		auth = await AuthStorage.create(":memory:");
		const manager = SessionManager.create(root, path.join(root, "sessions"));
		const user = userMsg("original request");
		const turn = assistantMsg("foreground reply");
		const agent = new Agent({ initialState: { systemPrompt: ["Test"], tools: [] } });
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "memory.backend": "off", "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
		const fork = manager.appendMessage(user);
		const origin = manager.appendMessage(turn);
		agent.replaceMessages([user, turn]);
		const delivery = session.captureBranchDelivery(origin);
		if (!delivery) throw new Error("Expected a delivery cursor for the loaded turn");
		return { session, manager, user, turn, fork, origin, delivery };
	}

	it.each([false, true])("extends the idle origin and publishes without a turn (metadata=%s)", async metadata => {
		const { session, manager, user, turn, origin, delivery } = await seedSession();
		const parent = metadata ? manager.appendCustomEntry("test:state", { phase: "retained" }) : origin;
		const reply = assistantMsg("late reply");
		const card = { role: "custom", customType: "test:card", content: "late card", display: true, timestamp: 1 } as const;
		const events: string[] = [];
		const liveAtStart: unknown[] = [];
		session.subscribe(event => {
			events.push(event.type);
			if (event.type === "message_start") liveAtStart.push(session.messages.at(-1));
		});

		const cardId = delivery.append([reply, card]);
		expect(cardId).toBeDefined();
		expect(cardId).toBe(manager.getLeafId() ?? undefined);
		const [replyEntry, cardEntry] = manager.getBranch().slice(-2);
		expect(replyEntry).toMatchObject({ parentId: parent, message: reply });
		expect(cardEntry).toMatchObject({ id: cardId, parentId: replyEntry?.id, message: card });
		expect(session.messages).toEqual([user, turn, reply, card]);
		expect(manager.buildSessionContext().messages).toEqual(session.messages);
		expect(liveAtStart).toEqual([card, card]);
		expect(events).toEqual(["message_start", "message_end", "message_start", "message_end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("does not treat a later conversation message as same-turn metadata", async () => {
		const { session, manager, origin, delivery } = await seedSession();
		const newer = userMsg("newer request");
		const selected = manager.appendMessage(newer);
		session.agent.appendMessage(newer);
		manager.appendCustomEntry("test:state", { committed: true });
		const tip = manager.getLeafId();

		const detached = delivery.append([assistantMsg("late on older turn")]);
		expect(detached).toBeDefined();
		expect(manager.getEntry(detached!)).toMatchObject({ parentId: origin, activeLeafId: tip });
		expect(manager.getLeafEntry()).toMatchObject({ parentId: selected });
		expect(manager.getLeafId()).toBe(tip);
		expect(session.messages.at(-1)).toBe(newer);
	});

	it("keeps an off-branch result and its continuation out of the selected transcript after reload", async () => {
		const { session, manager, fork, origin, delivery } = await seedSession();
		manager.branch(fork);
		const selected = manager.appendMessage(assistantMsg("other branch"));
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		const selectedMessages = [...session.messages];
		const events: string[] = [];
		session.subscribe(event => {
			events.push(event.type);
		});

		const first = delivery.append([assistantMsg("late on origin")]);
		const next = delivery.append([assistantMsg("still on origin")]);
		expect(first).toBeDefined();
		expect(next).toBeDefined();
		expect(manager.getEntry(first!)).toMatchObject({ parentId: origin, activeLeafId: selected });
		expect(manager.getEntry(next!)).toMatchObject({ parentId: first, activeLeafId: selected });
		expect(manager.getLeafId()).toBe(selected);
		expect(session.messages).toEqual(selectedMessages);
		expect(events).toEqual([]);

		await manager.flush();
		await manager.setSessionFile(manager.getSessionFile()!);
		expect(manager.getLeafId()).toBe(selected);
		expect(manager.buildSessionContext().messages).toEqual(selectedMessages);
		expect(manager.getEntry(next!)).toMatchObject({ parentId: first, activeLeafId: selected });
	});

	it("refuses a capture made before clearing the context", async () => {
		const { session, manager, origin, delivery } = await seedSession();
		expect(await session.resetSessionContext()).toBeDefined();
		const leaf = manager.getLeafId();
		const entryCount = manager.getEntriesView().length;

		expect(delivery.append([assistantMsg("stale before clear")])).toBeUndefined();
		expect(manager.getEntry(origin)).toBeDefined();
		expect(manager.getEntriesView()).toHaveLength(entryCount);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.buildSessionContext().messages).toEqual([]);
	});

	it("refuses an old capture after reopening even when session and entry IDs match", async () => {
		const { session, manager, origin, delivery } = await seedSession();
		const id = manager.getSessionId();
		await manager.flush();
		await manager.setSessionFile(manager.getSessionFile()!);
		expect(manager.getSessionId()).toBe(id);
		expect(manager.getLeafId()).toBe(origin);
		expect(session.captureBranchDelivery(origin)).toBeDefined();

		expect(delivery.append([assistantMsg("stale after reopen")])).toBeUndefined();
		expect(manager.getLeafId()).toBe(origin);
	});
});

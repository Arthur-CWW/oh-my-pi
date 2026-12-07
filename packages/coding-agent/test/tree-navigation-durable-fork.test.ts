import { expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Arthur's report: "i time travelled back in session and then forked and it only forked at the head".
// A `/tree` move without a summary changed only the in-memory leaf, so a restart or a terminal fork
// (`--fork <journal>`, which reads the journal) started from the head instead of the selected point.
it("a session-tree navigation survives a reload and a fork read from the journal", async () => {
	using root = TempDir.createSync("@omp-tree-durable-fork-");
	const previousAgentDir = getAgentDir();
	setAgentDir(root.path());
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth);
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model");
	const sessionDir = path.join(root.path(), "sessions");
	const manager = SessionManager.create(root.path(), sessionDir);
	const question = manager.appendMessage({ role: "user", content: "KEEP question", timestamp: 1 });
	const kept = manager.appendMessage(createAssistantMessage("KEEP answer"));
	manager.appendMessage({ role: "user", content: "FUTURE question", timestamp: 2 });
	manager.appendMessage(createAssistantMessage("FUTURE answer"));
	await manager.ensureOnDisk();
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["tree proof"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
		}),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry: registry,
		memoryEnabled: false,
	});
	const keptPath = [question, kept];
	const ids = (branch: readonly SessionEntry[]) => branch.map(entry => entry.id);
	try {
		await session.navigateTree(kept, { summarize: false });
		// The in-memory leaf is the selected entry itself; the marker stays off every branch.
		expect(manager.getLeafId()).toBe(kept);
		expect(ids(manager.getBranch())).toEqual(keptPath);
		await manager.flush();
		const file = manager.getSessionFile()!;

		// A restart reopens the journal: the leaf is still the navigated point.
		const reopened = await SessionManager.open(file, sessionDir);
		try {
			expect(reopened.getLeafId()).toBe(kept);
			expect(ids(reopened.getBranch())).toEqual(keptPath);
		} finally {
			await reopened.close();
		}
		// A terminal fork reads the journal: it starts at the navigated point, not the head.
		const child = await SessionManager.forkFrom(file, root.path(), sessionDir);
		try {
			expect(ids(child.getBranch())).toEqual(keptPath);
			// The marker never reaches the model.
			expect(JSON.stringify(child.buildSessionContext().messages)).not.toContain("FUTURE");
		} finally {
			await child.close();
		}
		// Navigating to where the leaf already is records nothing.
		const count = manager.getEntries().length;
		await session.navigateTree(manager.getLeafId()!, { summarize: false });
		expect(manager.getEntries()).toHaveLength(count);
	} finally {
		await session.dispose();
		auth.close();
		setAgentDir(previousAgentDir);
	}
});

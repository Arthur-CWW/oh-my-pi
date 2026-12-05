import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

it("replaces tool results in its admitted transition without rewriting the original branch", async () => {
	using root = TempDir.createSync("@omp-tree-recovery-");
	const previousAgentDir = getAgentDir();
	setAgentDir(root.path());
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth);
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model");
	const manager = SessionManager.inMemory(root.path());
	manager.appendMessage({ role: "user", content: "Preserve this request", timestamp: 1 });
	const assistant = createAssistantMessage("");
	assistant.content = [
		{ type: "toolCall", id: "first", name: "read", arguments: { path: "a" } },
		{ type: "toolCall", id: "second", name: "read", arguments: { path: "b" } },
	];
	assistant.stopReason = "toolUse";
	const target = manager.appendMessage(assistant);
	const result = (id: string, text: string): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2,
	});
	manager.appendMessage(result("first", "old first"));
	manager.appendMessage(result("second", "old second"));
	const original = manager.getEntries().map(entry => [entry.id, JSON.stringify(entry)] as const);
	const oldLeaf = manager.getLeafId();
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["branch proof"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
		}),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry: registry,
		memoryEnabled: false,
	});
	try {
		await expect(
			session.navigateTree(target, { summarize: false, replaceToolResults: [result("first", "incomplete")] }),
		).rejects.toThrow("exactly match");
		expect(manager.getLeafId()).toBe(oldLeaf);
		expect(manager.getEntries().map(entry => [entry.id, JSON.stringify(entry)] as const)).toEqual(original);
		await session.navigateTree(target, {
			summarize: false,
			replaceToolResults: [result("second", "new second"), result("first", "new first")],
		});
		for (const [id, encoded] of original) expect(JSON.stringify(manager.getEntry(id))).toBe(encoded);
		expect(manager.getLeafId()).not.toBe(oldLeaf);
		const results = manager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		expect(results.map(message => message.toolCallId)).toEqual(["first", "second"]);
		expect(results.map(message => message.content)).toEqual([
			[{ type: "text", text: "new first" }],
			[{ type: "text", text: "new second" }],
		]);
		expect(session.model?.id).toBe(model.id);
		expect(session.model?.provider).toBe(model.provider);
	} finally {
		await session.dispose();
		auth.close();
		setAgentDir(previousAgentDir);
	}
});

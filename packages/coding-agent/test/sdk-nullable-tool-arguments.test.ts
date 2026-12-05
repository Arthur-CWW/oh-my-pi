import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

test("extension tools distinguish explicit nullable values from omission", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-nullable-tool-"));
	let auth: AuthStorage | undefined;
	let session: AgentSession | undefined;
	try {
		auth = await AuthStorage.create(join(root, "auth.db"));
		const settings = Settings.isolated({ "compaction.enabled": false });
		const registry = new ModelRegistry(auth, join(root, "models.yml"), { settings });
		const observed: unknown[] = [];
		({ session } = await createAgentSession({
			cwd: root,
			agentDir: join(root, "agent"),
			authStorage: auth,
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o")!,
			sessionManager: SessionManager.inMemory(root),
			settings,
			toolNames: [],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			cacheWarming: "off",
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			extensions: [
				pi =>
					pi.registerTool({
						name: "nullable_regression",
						label: "nullable regression",
						description: "Test nullable arguments",
						parameters: Type.Object({ hmrPath: Type.Optional(Type.Union([Type.String(), Type.Null()])) }),
						execute: async (_id, args) => {
							observed.push(args.hmrPath);
							return { content: [{ type: "text", text: "ok" }], details: undefined };
						},
					}),
			],
		}));
		const tool = session.getToolByName("nullable_regression")!;
		for (const args of [{ hmrPath: null }, {}, { hmrPath: "/hmr" }]) {
			const call = { type: "toolCall" as const, id: "test", name: tool.name, arguments: args };
			await tool.execute(call.id, validateAgentToolArguments(tool, call));
		}
		expect(observed).toEqual([null, undefined, "/hmr"]);
	} finally {
		await session?.dispose();
		auth?.close();
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);

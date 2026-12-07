import { expect, test } from "bun:test";
import { join } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import type { TurnWorkers } from "../src/extensibility/extensions/types";
import { createAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

test("turn workers survive a metadata refresh, not a route change or turn end", async () => {
	const dir = TempDir.createSync("omp-turn-workers-");
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(join(cwd, "auth.db"));
	authStorage.keys.setRuntime("openai", "test-key");
	let workers: TurnWorkers | undefined;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		authStorage,
		sessionManager: SessionManager.inMemory(cwd),
		model: getBundledModel("openai", "gpt-4o"),
		settings: Settings.isolated({ "compaction.enabled": false }),
		extensions: [
			pi => {
				pi.on("before_agent_start", event => {
					workers = event.workers;
				});
			},
		],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		toolNames: ["task"],
		skills: [],
		rules: [],
		promptTemplates: [],
		slashCommands: [],
	});
	const mock = createMockModel({ responses: [{ content: ["Done"] }] });
	session.agent.streamFn = async (model, context, options) => {
		started.resolve();
		await release.promise;
		return mock.stream(model, context, options);
	};
	const prompt = session.prompt("Keep this turn active while the model metadata changes.");
	try {
		await Promise.race([
			started.promise,
			prompt.then(() => {
				throw new Error("The prompt ended before streaming");
			}),
		]);
		const active = session.model;
		const capability = workers;
		if (!active || !capability) throw new Error("Expected an active model and issued worker capability");
		const id = Bun.randomUUIDv7();
		const status = () => capability.status(id);
		// An unknown id reaches the worker lookup only while the turn is authorized.
		expect(status).toThrow(`No worker named "${id}" was delegated in this session.`);
		session.agent.setModel({ ...active, name: `${active.name} (refreshed)` });
		expect(session.model).not.toBe(active);
		expect(status).toThrow(`No worker named "${id}" was delegated in this session.`);
		session.agent.setModel({ ...active, id: "different-route" });
		expect(status).toThrow("Task worker turn is no longer active.");
		session.agent.setModel(active);
		release.resolve();
		await prompt;
		expect(capability.signal.aborted).toBe(true);
		expect(status).toThrow();
	} finally {
		release.resolve();
		await prompt.catch(() => {});
		await session.dispose();
		authStorage.close();
		await dir.remove();
	}
});

test("a subagent's turn gets workers up to the task depth limit, like its task tool", async () => {
	for (const [taskDepth, expected] of [
		[1, true],
		[2, false],
	] as const) {
		const dir = TempDir.createSync("omp-turn-workers-sub-");
		const cwd = dir.path();
		const authStorage = await AuthStorage.create(join(cwd, "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		let offered: TurnWorkers | undefined;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage,
			sessionManager: SessionManager.inMemory(cwd),
			model: getBundledModel("openai", "gpt-4o"),
			settings: Settings.isolated({ "compaction.enabled": false, "task.maxRecursionDepth": 2 }),
			taskDepth,
			extensions: [
				pi => {
					pi.on("before_agent_start", event => {
						offered = event.workers;
					});
				},
			],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			toolNames: ["task"],
			skills: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
		});
		const mock = createMockModel({ responses: [{ content: ["Done"] }] });
		session.agent.streamFn = (model, context, options) => mock.stream(model, context, options);
		try {
			await session.prompt("Delegate if useful.");
			expect(offered !== undefined).toBe(expected);
		} finally {
			await session.dispose();
			authStorage.close();
			await dir.remove();
		}
	}
});

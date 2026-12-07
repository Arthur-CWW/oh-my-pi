import { expect, test } from "bun:test";
import { join } from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { TurnWorkers } from "../src/extensibility/extensions/types";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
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

test("a detached Anthropic 429 hands off a long retry-after to the owner without polling", async () => {
	using dir = TempDir.createSync("omp-turn-workers-retry-");
	const cwd = dir.path();
	const agentId = "LimitedWorker";
	const error = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}} retry-after-ms=2959000`;
	const child = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5", responses: [{ throw: error }] });
	let ownerWoken = false;
	const parent = createMockModel({
		responses: [
			{
				content: [
					{
						type: "toolCall",
						name: "task",
						arguments: {
							context: "Report your result.",
							tasks: [{ name: agentId, agent: "task", task: "Report a result.", solutionSpace: "Report only." }],
						},
					},
				],
			},
		],
		handler: context => {
			if (JSON.stringify(context.messages).includes("Rate-limited until")) {
				ownerWoken = true;
			}
			return { content: ["Acknowledged"] };
		},
	});
	const authStorage = await AuthStorage.create(join(cwd, "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, join(cwd, "models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	modelRegistry.find = (provider, id) => (provider === child.provider && id === child.id ? child : find(provider, id));
	modelRegistry.getAvailable = () => [child];
	const source = "test/turn-workers-retry";
	registerMockApi(source);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		authStorage,
		modelRegistry,
		sessionManager: SessionManager.create(cwd, join(cwd, "sessions")),
		model: child,
		settings: Settings.isolated({
			"async.enabled": true,
			"task.batch": true,
			"task.completionProbe": false,
			"task.agentIdleTtlMs": 0,
			"compaction.enabled": false,
			"retry.waitForUsageReset": true,
			"retry.modelFallback": false,
			"todo.enabled": false,
			"advisor.enabled": false,
			modelRoles: { default: `${child.provider}/${child.id}` },
		}),
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		cacheWarming: "off",
		toolNames: ["task"],
		skills: [],
		rules: [],
		promptTemplates: [],
		slashCommands: [],
	});
	session.agent.streamFn = parent.stream;
	try {
		await session.prompt("Delegate briefly and acknowledge the worker's result.");
		const job = session.asyncJobManager?.getJob(agentId);
		if (!job) throw new Error(`Task did not detach: ${JSON.stringify(session.messages.at(-2))}`);
		await job.promise;
		await session.asyncJobManager?.drainDeliveries({ filter: { ownerId: job.ownerId } });
		await session.waitForIdle();
		const deadline = /Rate-limited until (?:.* )?\d\d:\d\d \(anthropic, quota exhausted\)/;
		expect(child.calls).toHaveLength(1);
		expect(job?.status).toBe("failed");
		expect(job?.latestDetails).toMatchObject({
			progress: [{ status: "failed", retryFailure: { errorMessage: expect.stringMatching(deadline) } }],
		});
		const notices = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "async-result");
		expect(notices).toHaveLength(1);
		expect(JSON.stringify(notices[0])).toMatch(deadline);
		expect(ownerWoken).toBe(true);
	} finally {
		await session.dispose();
		await AgentLifecycleManager.global().release(agentId);
		unregisterCustomApis(source);
		authStorage.close();
	}
}, 15_000);

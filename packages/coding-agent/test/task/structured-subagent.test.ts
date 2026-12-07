import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import {
	disableProvider,
	enableProvider,
	getDisabledProviders,
	isProviderEnabled,
	setDisabledProviders,
} from "@oh-my-pi/pi-coding-agent/capability";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentCompactionThresholdOverride } from "@oh-my-pi/pi-coding-agent/config/compaction-threshold";
import type {
	BeforeSubagentSpawnEvent,
	TurnWorkerUpdate,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import {
	buildStructuredSubagentRecoveryHint,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-tui/tools/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

import { cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskAgentModelOverrides, cfgTaskEnableEffort } from "@oh-my-pi/pi-coding-agent/task/settings";

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};

function session(
	options: {
		cwd?: string;
		settings?: Settings;
		planMode?: boolean;
		outputSchema?: unknown;
		maxDepth?: number;
		isolationEnabled?: boolean;
		isolationApply?: boolean;
		modelRoles?: Record<string, string>;
		agentServiceTierOverrides?: Record<string, string>;
		agentCompactionThresholdOverrides?: Record<string, AgentCompactionThresholdOverride>;
		sessionAgents?: readonly AgentDefinition[];
	} = {},
): ToolSession {
	return {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		settings:
			options.settings ??
			Settings.isolated({
				"task.maxRecursionDepth": options.maxDepth ?? 2,
				"task.isolation.enabled": options.isolationEnabled ?? false,
				"isolation.backend": "rcopy",
				"task.enableLsp": true,
				...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
				...(options.isolationApply !== undefined ? { "task.isolation.apply": options.isolationApply } : {}),
				...(options.agentServiceTierOverrides
					? { "task.agentServiceTierOverrides": options.agentServiceTierOverrides }
					: {}),
				...(options.agentCompactionThresholdOverrides
					? { "task.agentCompactionThresholdOverrides": options.agentCompactionThresholdOverrides }
					: {}),
			}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
	} as unknown as ToolSession;
}

function request(overrides: Partial<StructuredSubagentRequest> = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function result(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

afterEach(() => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
});

describe("structured subagent primitive", () => {
	it("routes allowed Task types and supplies the native progress and result for each handle", async () => {
		using cwd = TempDir.createSync("extension-workers");
		const settings = Settings.isolated({
			"task.agentModelOverrides": { scout: "@smol" },
			"task.perCallModel": "off",
			modelRoles: { task: "mock/target", smol: "mock/other" },
		});
		const owner = session({ cwd: cwd.path(), settings });
		const parentModel = createMockModel({ id: "inherited-parent" });
		owner.getActiveModel = () => parentModel;
		const agents: AgentDefinition[] = [
			{ ...AGENT, name: "task", description: "Core implementation", model: ["@task"] },
			{ ...AGENT, name: "scout", description: "Read-only discovery", model: ["@task"] },
			{ ...AGENT, name: "daybreak" },
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents, projectAgentsDir: null });
		const run = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const agent = options.agent.name;
			const model = agent === "scout" ? "mock/other" : "mock/target";
			const row = { ...result(), id: options.id, agent, resolvedModel: model };
			options.onProgress?.({
				index: 0,
				id: row.id,
				agent,
				agentSource: "bundled",
				task: row.task,
				status: "running",
				resolvedModel: model,
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			});
			return row;
		});
		const workers = TaskTool.withAgents(owner, agents).openTurnWorkers(new AbortController().signal, () => true)!;
		expect(workers.agents).toEqual([
			{ name: "task", description: "Core implementation" },
			{ name: "scout", description: "Read-only discovery" },
			{ name: "daybreak", description: "Test worker" },
		]);
		await expect(workers.delegate("missing", { task: "Do not spawn" })).rejects.toThrow(
			'Unknown agent type "missing". Available: task, scout, daybreak.',
		);
		expect(run).not.toHaveBeenCalled();
		for (const [agent, model] of [
			["scout", "mock/other"],
			["task", "mock/target"],
		] as const) {
			const updates: TurnWorkerUpdate[] = [];
			const name = agent === "scout" ? "FindTarget" : "ImplementTarget";
			const id = await workers.delegate(
				agent,
				{
					name,
					context: "# Goal\nInspect the target.",
					task: "Inspect the target.",
					solutionSpace: "Inspect only.",
				},
				update => updates.push(update),
			);
			expect(id).toBe(name);
			expect(await workers.result(id)).toEqual({ status: "completed", text: result().output });
			// Progress frames carry one card id per delegation, distinct from the agent id.
			const card = updates[0]?.id;
			expect(card).toEqual(expect.any(String));
			expect(card).not.toBe(id);
			expect(run.mock.lastCall?.[0]).toMatchObject({
				id: name,
				agent: { name: agent },
				modelOverride: [model],
				context: "# Goal\nInspect the target.",
			});
			expect(updates).toEqual([
				expect.objectContaining({ id: card, status: "queued" }),
				expect.objectContaining({
					id: card,
					result: expect.objectContaining({
						details: expect.objectContaining({
							progress: [expect.objectContaining({ agent, resolvedModel: model })],
						}),
					}),
				}),
				expect.objectContaining({
					id: card,
					status: "completed",
					result: expect.objectContaining({
						details: expect.objectContaining({
							results: [expect.objectContaining({ agent, resolvedModel: model })],
						}),
					}),
				}),
			]);
		}
		const journalEntry = { customType: "provider-account", data: { account: "test-profile" } };
		expect(workers.supportsUnrestrictedModelInheritance).toBe(true);
		// A tool roster is no reason to refuse a native worker: the executor records it for the plugin.
		const restricted = await workers.delegate(
			"scout",
			{ name: "RestrictedScout", task: "Inspect the target read-only." },
			undefined,
			{ requiresUnrestrictedTools: true, journalEntry },
		);
		await workers.result(restricted);
		expect(run.mock.lastCall?.[0]).toMatchObject({
			id: "RestrictedScout",
			modelOverride: ["mock/inherited-parent"],
		});
		const inherited = await workers.delegate(
			"scout",
			{ name: "InheritedScout", task: "Inspect the target." },
			undefined,
			{ journalEntry },
		);
		await workers.result(inherited);
		expect(run.mock.lastCall?.[0]).toMatchObject({
			id: "InheritedScout",
			modelOverride: ["mock/inherited-parent"],
			inheritedWorkerRoute: { model: parentModel, journalEntry },
		});
	});

	it("runs a worker as a background job that a later turn controls by its agent id", async () => {
		const owner = session({
			settings: Settings.isolated({ "async.enabled": true }),
		});
		const manager = new AsyncJobManager({});
		owner.asyncJobManager = manager;
		const tool = TaskTool.withAgents(owner, [AGENT]);
		const finish = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await finish.promise;
			return { ...result(), id: options.id, agent: options.agent.name };
		});
		const firstTurn = new AbortController();
		const first = tool.openTurnWorkers(firstTurn.signal, () => !firstTurn.signal.aborted)!;
		const id = await first.delegate("worker", { name: "SlowWorker", task: "Work slowly." });
		const cancelled = await first.delegate("worker", { name: "CancelledWorker", task: "Work slowly." });
		expect(id).toBe("SlowWorker");
		expect(manager.getJob(id)?.status).toBe("running");
		// The delegating turn ends; its workers keep running as jobs, as a `task` call's would.
		firstTurn.abort();
		expect(() => first.status(id)).toThrow();
		const later = tool.openTurnWorkers(new AbortController().signal, () => true)!;
		expect(["queued", "running"]).toContain(later.status(id));
		expect(() => later.status("NeverDelegated")).toThrow('No worker named "NeverDelegated"');
		later.cancel(cancelled);
		expect(later.status(cancelled)).toBe("cancelled");
		finish.resolve();
		expect(await later.result(id)).toEqual({ status: "completed", text: result().output });
		expect(later.status(id)).toBe("completed");
		// The result a `result` call returned does not wake the parent again.
		expect(manager.isJobResultConsumed(id)).toBe(true);
		expect(manager.hasPendingDeliveries()).toBe(false);
		expect(await later.result(cancelled)).toMatchObject({ status: "cancelled" });
	});

	it("waits for the first worker atomically and reports a revived run", async () => {
		const owner = session({
			settings: Settings.isolated({ "async.enabled": true }),
		});
		const manager = new AsyncJobManager({});
		owner.asyncJobManager = manager;
		owner.getAgentId = () => "Main";
		const tool = TaskTool.withAgents(owner, [AGENT]);
		const gates = new Map(["FirstDone", "LaterDone"].map(name => [name, Promise.withResolvers<void>()]));
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await gates.get(options.id)?.promise;
			return { ...result(), id: options.id, agent: options.agent.name, output: `${options.id} done` };
		});
		const workers = tool.openTurnWorkers(new AbortController().signal, () => true)!;
		const first = await workers.delegate("worker", { name: "FirstDone", task: "Finish first." });
		const later = await workers.delegate("worker", { name: "LaterDone", task: "Finish later." });
		const ownerId = "Main";
		expect(manager.getJob(first)?.ownerId).toBe(ownerId);
		const delivered: string[] = [];
		manager.registerDeliverySink(ownerId, jobId => {
			delivered.push(jobId);
		});
		// The first worker finishes while the wait is already in flight: its result is claimed
		// by the wait and never pushed to the parent as a delivery.
		const claim = workers.wait([first, later], 60_000);
		gates.get(first)?.resolve();
		expect(await claim).toEqual({ id: first, status: "completed", text: "FirstDone done" });
		await manager.drainDeliveries({ timeoutMs: 1000 });
		expect(delivered).toEqual([]);
		expect(await workers.wait([later], 5)).toBeUndefined();
		// The sibling's result still reaches the parent.
		gates.get(later)?.resolve();
		await manager.getJob(later)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1000 });
		expect(delivered).toEqual([later]);

		// A message revives a finished worker as a new owner-routed job of the same agent. Its job
		// carries the parent-facing summary; `result` answers with the published `<id>.md` instead,
		// in the same plain form as the first run's answer.
		using artifacts = TempDir.createSync("revived-worker-");
		owner.getArtifactsDir = () => artifacts.path();
		const revived = Promise.withResolvers<{ text: string; agentOutputPublished: boolean }>();
		manager.register("task", `Revived ${first}`, () => revived.promise, {
			id: `${first}-2`,
			agentId: first,
			ownerId,
		});
		expect(workers.status(first)).toBe("running");
		const answer = workers.result(first);
		await Bun.write(path.join(artifacts.path(), `${first}.md`), "REVIVED-ANSWER");
		revived.resolve({
			text: `<task-result id="${first}" status="completed">\n<output>\nREVIVED-ANSWER\n</output>\n</task-result>`,
			agentOutputPublished: true,
		});
		expect(await answer).toEqual({ status: "completed", text: "REVIVED-ANSWER" });
		expect(workers.status(first)).toBe("completed");
		const stopped = Promise.withResolvers<string>();
		const stop = ({ signal }: { signal: AbortSignal }) => {
			signal.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
			return stopped.promise;
		};
		manager.register("task", `Revived ${later}`, stop, {
			id: `${later}-2`,
			agentId: later,
			ownerId,
		});
		expect(workers.status(later)).toBe("running");
		workers.cancel(later);
		await manager.getJob(`${later}-2`)?.promise.catch(() => {});
		expect(workers.status(later)).toBe("cancelled");
	});

	it("offers the agent types a task call would, with the same disabled agents and spawn policy", async () => {
		const owner = session({
			settings: Settings.isolated({ "task.disabledAgents": ["daybreak"] }),
			sessionAgents: [{ ...AGENT, name: "m1", model: ["a/x"] }],
		});
		const agents = [AGENT, { ...AGENT, name: "local", source: "project" as const }, { ...AGENT, name: "daybreak" }];
		const workers = TaskTool.withAgents(owner, agents).openTurnWorkers(new AbortController().signal, () => true)!;
		expect(workers.agents.map(agent => agent.name)).toEqual(["worker", "local", "m1"]);
		const run = vi.spyOn(executorModule, "runSubprocess");
		await expect(workers.delegate("daybreak", { task: "Do not spawn" })).rejects.toThrow(
			'Unknown agent type "daybreak"',
		);
		expect(run).not.toHaveBeenCalled();
		owner.getSessionSpawns = () => "worker";
		const narrowed = TaskTool.withAgents(owner, agents).openTurnWorkers(new AbortController().signal, () => true)!;
		expect(narrowed.agents.map(agent => agent.name)).toEqual(["worker"]);
	});

	it("accepts project agent definitions but not a model supplied by the extension worker call", async () => {
		mockDiscovery({ ...AGENT, source: "project" });
		await expect(resolveEffectiveSubagentPolicy(request({ extensionWorker: true }))).resolves.toBeDefined();
		await expect(
			resolveEffectiveSubagentPolicy(request({ extensionWorker: true, model: "mock/other" })),
		).rejects.toThrow("configured model");
	});

	it("resolves user-tagged model agents for task and eval but rejects untagged names", async () => {
		mockDiscovery();
		const taggedSession = session();
		taggedSession.getSessionAgents = () => [{ ...AGENT, name: "m1", model: ["a/x"] }];
		for (const invocationKind of ["task", "eval"] satisfies StructuredSubagentRequest["invocationKind"][]) {
			const policy = await resolveEffectiveSubagentPolicy(
				request({ session: taggedSession, agent: "m1", invocationKind }),
			);
			expect(policy.agent.name).toBe("m1");
			expect(policy.modelOverride).toEqual(["a/x"]);
		}
		await expect(resolveEffectiveSubagentPolicy(request({ session: taggedSession, agent: "m9" }))).rejects.toThrow(
			'Unknown agent "m9". Available: worker, m1',
		);
	});

	it("keeps discovered agents authoritative on pseudonym collisions", async () => {
		mockDiscovery({ ...AGENT, name: "m1", model: ["b/y"] });
		const taggedSession = session();
		taggedSession.getSessionAgents = () => [{ ...AGENT, name: "m1", model: ["a/x"] }];
		const policy = await resolveEffectiveSubagentPolicy(request({ session: taggedSession, agent: "m1" }));
		expect(policy.modelOverride).toEqual(["b/y"]);
	});

	it("rescans agents when a plugin provider is disabled while an earlier discovery is in flight", async () => {
		const previouslyDisabled = getDisabledProviders();
		enableProvider("omp-plugins");
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let scans = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
			const pluginsEnabled = isProviderEnabled("omp-plugins");
			if (++scans === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
			const agents = pluginsEnabled ? [AGENT, { ...AGENT, name: "plugin-worker" }] : [AGENT];
			return { agents, projectAgentsDir: null };
		});
		try {
			const first = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			await firstEntered.promise;
			disableProvider("omp-plugins");
			const second = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			releaseFirst.resolve();

			expect((await first).agent.name).toBe("plugin-worker");
			await expect(second).rejects.toThrow('Unknown agent "plugin-worker"');
		} finally {
			setDisabledProviders(previouslyDisabled);
		}
	});

	it("uses caller, agent, then session schemas in precedence order", async () => {
		mockDiscovery();
		const callerSchema = { type: "object", properties: { caller: { type: "string" } } };
		const caller = await resolveEffectiveSubagentPolicy(
			request({ outputSchema: callerSchema, schemaMode: "strict" }),
		);
		expect(caller.schema).toEqual({
			schema: callerSchema,
			source: "caller",
			mode: "strict",
			outputSchemaOverridesAgent: true,
		});

		const agent = await resolveEffectiveSubagentPolicy(
			request({ session: session({ outputSchema: { session: true } }) }),
		);
		expect(agent.schema.source).toBe("agent");
		expect(agent.schema.schema).toBe(AGENT.output);

		const noAgentOutput = { ...AGENT, output: undefined };
		mockDiscovery(noAgentOutput);
		const inheritedSession = session({ outputSchema: { session: true } });
		inheritedSession.outputSchemaMode = "strict";
		const inherited = await resolveEffectiveSubagentPolicy(request({ session: inheritedSession }));
		expect(inherited.schema).toMatchObject({ source: "session", mode: "strict", outputSchemaOverridesAgent: false });
	});

	it("gives task and eval invocations identical blocked-agent preflight errors", async () => {
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "worker";
		try {
			const discover = vi.spyOn(discoveryModule, "discoverAgents");
			const taskRequest = request();
			const evalRequest = request({ session: taskRequest.session, invocationKind: "eval" });
			const messages: string[] = [];
			for (const candidate of [taskRequest, evalRequest]) {
				try {
					await resolveEffectiveSubagentPolicy(candidate);
				} catch (error) {
					expect(error).toBeInstanceOf(StructuredSubagentError);
					messages.push((error as Error).message);
				}
			}
			expect(messages).toEqual([
				"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
				"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
			]);
			expect(discover).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}
	});

	it("attenuates plan-mode agents and rejects mutable isolation controls before discovery", async () => {
		mockDiscovery();
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: session({ planMode: true }), enableLsp: true, enableIrc: true }),
		);
		expect(policy.effectiveAgent.tools).toEqual(["read", "grep", "glob", "web_search", "ast_grep"]);
		expect(policy.effectiveAgent.spawns).toBeUndefined();
		expect(policy.enableLsp).toBe(false);
		expect(policy.enableIrc).toBe(false);

		vi.restoreAllMocks();
		const discover = vi.spyOn(discoveryModule, "discoverAgents");
		await expect(
			resolveEffectiveSubagentPolicy(
				request({ session: session({ planMode: true }), isolation: { requested: false } }),
			),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");

		const planSession = session({ planMode: true });
		const customTools = createEvalCustomTools(planSession, [
			{
				name: "word_count",
				description: "Count words",
				parameters: { type: "object", properties: {} },
				language: "python",
			},
		]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: planSession, customTools }))).rejects.toThrow(
			"Eval-defined tools are unavailable in plan mode.",
		);
		expect(discover).not.toHaveBeenCalled();
	});
	it("reloads project task and retry policy before resolving an agent added during the session", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-hot-reload-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(projectDir, { recursive: true });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			"task:\n  enableEffort: true\nretry:\n  modelFallback: true\n",
		);
		const liveSettings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		const liveSession = {
			...session(),
			cwd: projectDir,
			settings: liveSettings,
		} as ToolSession;

		try {
			await Bun.write(
				path.join(projectDir, ".omp", "config.yml"),
				"task:\n  agentModelOverrides:\n    hot-worker: xai-oauth/grok-4.6:medium\n  enableEffort: false\nretry:\n  modelFallback: false\n",
			);
			await Bun.write(
				path.join(projectDir, ".omp", "agents", "hot-worker.md"),
				"---\nname: hot-worker\ndescription: Newly added worker.\nmodel: openai/gpt-4o\n---\n\nInspect the assignment.\n",
			);

			const policy = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "hot-worker" }));

			expect(policy.modelOverride).toEqual(["xai-oauth/grok-4.6:medium"]);
			expect(cfgTaskEnableEffort.get(liveSettings)).toBe(false);
			expect(cfgRetryModelFallback.get(liveSettings)).toBe(false);
		} finally {
			liveSettings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("resolves only the exact case-sensitive service-tier override into the policy", async () => {
		mockDiscovery({ ...AGENT, name: "scout" });

		const exact = await resolveEffectiveSubagentPolicy(
			request({ session: session({ agentServiceTierOverrides: { scout: "priority" } }), agent: "scout" }),
		);
		expect(exact.serviceTierOverride).toBe("priority");

		const differentCase = await resolveEffectiveSubagentPolicy(
			request({ session: session({ agentServiceTierOverrides: { Scout: "priority" } }), agent: "scout" }),
		);
		expect(differentCase.serviceTierOverride).toBeUndefined();
	});

	it("resolves only the exact case-sensitive compaction threshold override into the policy", async () => {
		mockDiscovery({ ...AGENT, name: "scout" });
		const resolve = (overrides: Record<string, AgentCompactionThresholdOverride>) =>
			resolveEffectiveSubagentPolicy(
				request({ session: session({ agentCompactionThresholdOverrides: overrides }), agent: "scout" }),
			);

		expect((await resolve({ scout: "80%", task: 90000 })).compactionThresholdOverride).toEqual({
			thresholdPercent: 80,
			thresholdTokens: -1,
		});
		expect((await resolve({ Scout: "80%" })).compactionThresholdOverride).toBeUndefined();
		expect((await resolve({ task: 90000 })).compactionThresholdOverride).toBeUndefined();
	});

	it("reloads persisted per-agent service-tier overrides before each launch", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-tier-reload-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const liveSettings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		const liveSession = session({ cwd: projectDir, settings: liveSettings });
		mockDiscovery({ ...AGENT, name: "scout" });
		const configPath = path.join(agentDir, "config.yml");

		try {
			await Bun.write(configPath, "task:\n  agentServiceTierOverrides:\n    scout: priority\n");
			const first = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "scout" }));
			expect(first.serviceTierOverride).toBe("priority");

			await Bun.write(configPath, "task:\n  agentServiceTierOverrides:\n    scout: none\n");
			const second = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "scout" }));
			expect(second.serviceTierOverride).toBe("none");
		} finally {
			liveSettings.cancelPendingSaves();
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("forwards parent-authorized model agents to nested subagent sessions", async () => {
		mockDiscovery();
		const inheritedAgent: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y"] };
		const parentSession = session({ sessionAgents: [inheritedAgent] });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});

		const settled = await runStructuredSubagent(request({ session: parentSession, retainArtifacts: true }));

		expect(dispatched[0]?.inheritedSessionAgents).toEqual([inheritedAgent]);
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});
	it("preserves user-tagged effort while ordinary sessions enforce the task ceiling on later switches", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Missing bundled anthropic/claude-sonnet-4-5");
		const selector = `${model.provider}/${model.id}`;
		const agents: AgentDefinition[] = [
			{ ...AGENT, name: "m1", model: [`${selector}:high`], thinkingLevel: Effort.High },
			{ ...AGENT, name: "m2", model: [selector], thinkingLevel: Effort.Medium },
			{ ...AGENT, name: "m3", model: [selector], thinkingLevel: Effort.High },
		];
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-real-task-effort-"));
		const previousWorktreeDir = process.env.OMP_WORKTREE_DIR;
		const settings = Settings.isolated({ "task.maxEffort": "low", "compaction.enabled": false });
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		try {
			process.env.OMP_WORKTREE_DIR = path.join(root, "worktrees");
			const owner = session({ cwd: root, settings, sessionAgents: agents });
			for (const [index, agent] of agents.entries()) {
				const policy = await resolveEffectiveSubagentPolicy(
					request({ session: owner, agent: agent.name, effort: "hi" }),
				);
				expect(policy.effort).toBe(index === 0 ? undefined : "hi");
				let child: AgentSession | undefined;
				try {
					({ session: child } = await createAgentSession({
						cwd: root,
						agentDir: path.join(root, "agent"),
						settings,
						authStorage,
						model,
						sessionManager: SessionManager.inMemory(root),
						thinkingLevel: policy.effectiveAgent.thinkingLevel,
						thinkingLevelCeiling: policy.effort === undefined ? undefined : Effort.Low,
						cacheWarming: "off",
						toolNames: [],
						restrictToolNames: true,
						spawns: "",
						enableLsp: false,
						enableMCP: false,
						enableIrc: false,
						disableExtensionDiscovery: true,
						skills: [],
						rules: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
					}));
					expect(child.thinkingLevel).toBe(index === 0 ? Effort.High : Effort.Low);
					// A public session control must not escape the ordinary task's ceiling.
					child.setThinkingLevel(Effort.High);
					expect(child.thinkingLevel).toBe(index === 0 ? Effort.High : Effort.Low);
					child.setThinkingLevel(Effort.Medium);
					expect(child.thinkingLevel).toBe(index === 0 ? Effort.Medium : Effort.Low);
				} finally {
					await child?.dispose();
				}
			}
		} finally {
			authStorage.close();
			if (previousWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = previousWorktreeDir;
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("holds the parent on an inline child until it settles, but not on a detached one", async () => {
		mockDiscovery();
		const awaits = AgentRegistry.global().awaits;
		const heldDuringRun: boolean[] = [];
		const childIds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			childIds.push(options.id);
			heldDuringRun.push(awaits.blocksOn("Main", options.id, Date.now()));
			return result();
		});

		const inline = await runStructuredSubagent(request({ detached: false, retainArtifacts: true }));
		const detached = await runStructuredSubagent(request({ detached: true, retainArtifacts: true }));

		expect(heldDuringRun).toEqual([true, false]);
		expect(awaits.blocksOn("Main", childIds[0]!, 0)).toBe(false);
		await fs.rm(inline.artifactsDir, { recursive: true, force: true });
		await fs.rm(detached.artifactsDir, { recursive: true, force: true });
	});
	it("propagates a custom thinking-suffixed role alias through policy, dispatch, and settlement", async () => {
		const customAgent = { ...AGENT, model: ["@reviewer:high"] };
		mockDiscovery(customAgent);
		const childSession = session({ modelRoles: { reviewer: "openai/gpt-4o" } });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return { ...result(), modelRole: options.modelRole };
		});

		const settled = await runStructuredSubagent(
			request({ session: childSession, agent: "worker", retainArtifacts: true }),
		);

		expect(settled.policy.modelRole).toBe("reviewer");
		expect(dispatched[0]?.modelRole).toBe("reviewer");
		expect(settled.result.modelRole).toBe("reviewer");
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});
	it("does not treat a spawn handle as the HUD description", async () => {
		mockDiscovery();
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});

		const handleOnly = await runStructuredSubagent(
			request({ identity: { id: "AuthLoader", label: "AuthLoader" }, retainArtifacts: true }),
		);
		expect(dispatched[0]?.description).toBeUndefined();
		expect(dispatched[0]?.id).toBe("AuthLoader");
		await fs.rm(handleOnly.artifactsDir, { recursive: true, force: true });

		dispatched.length = 0;
		const evalLabeled = await runStructuredSubagent(
			request({
				invocationKind: "eval",
				identity: { label: "Refactor the auth flow" },
				retainArtifacts: true,
			}),
		);
		expect(dispatched[0]?.description).toBe("Refactor the auth flow");
		await fs.rm(evalLabeled.artifactsDir, { recursive: true, force: true });
	});

	it("derives modelRole from the raw selector source in request, override, definition order", async () => {
		const customAgent = { ...AGENT, model: ["@definition"] };
		mockDiscovery(customAgent);
		const roleSession = session({
			modelRoles: {
				request: "openai/gpt-4o",
				override: "openai/gpt-4o",
				definition: "openai/gpt-4o",
			},
		});
		cfgTaskAgentModelOverrides.override(roleSession.settings, { worker: "@override" });

		const requestPolicy = await resolveEffectiveSubagentPolicy(request({ session: roleSession, model: "@request" }));
		expect(requestPolicy.modelRole).toBe("request");

		const overridePolicy = await resolveEffectiveSubagentPolicy(request({ session: roleSession }));
		expect(overridePolicy.modelRole).toBe("override");

		const concreteOverrideSession = session({
			modelRoles: {
				override: "openai/gpt-4o",
				definition: "openai/gpt-4o",
			},
		});
		cfgTaskAgentModelOverrides.override(concreteOverrideSession.settings, { worker: "openai/gpt-4o" });
		const concreteOverridePolicy = await resolveEffectiveSubagentPolicy(
			request({ session: concreteOverrideSession }),
		);
		expect(concreteOverridePolicy.modelRole).toBeUndefined();

		const definitionPolicy = await resolveEffectiveSubagentPolicy(
			request({ session: session({ modelRoles: { definition: "openai/gpt-4o" } }) }),
		);
		expect(definitionPolicy.modelRole).toBe("definition");
	});
	it("falls through an empty request selector to the agent definition role", async () => {
		const customAgent = { ...AGENT, model: ["@definition"] };
		mockDiscovery(customAgent);
		const childSession = session({ modelRoles: { definition: "openai/gpt-4o" } });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, model: "" }));

		expect(policy.modelRole).toBe("definition");
		expect(policy.modelOverride).toEqual(["openai/gpt-4o"]);
	});

	it("falls through an empty configured override to the agent definition role", async () => {
		const customAgent = { ...AGENT, model: ["@definition"] };
		mockDiscovery(customAgent);
		const childSession = session({ modelRoles: { definition: "openai/gpt-4o" } });
		cfgTaskAgentModelOverrides.override(childSession.settings, { worker: "" });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession }));

		expect(policy.modelRole).toBe("definition");
		expect(policy.modelOverride).toEqual(["openai/gpt-4o"]);
	});
	it("falls through a configured alias that expands to no patterns", async () => {
		const customAgent = { ...AGENT, model: ["@definition"] };
		mockDiscovery(customAgent);
		const childSession = session({ modelRoles: { empty: "", definition: "openai/gpt-4o" } });
		cfgTaskAgentModelOverrides.override(childSession.settings, { worker: "@empty" });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession }));

		expect(policy.modelRole).toBe("definition");
		expect(policy.modelOverride).toEqual(["openai/gpt-4o"]);
	});

	it("lets before_subagent_spawn replace model patterns at dispatch without dropping role identity", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ modelRoles: { definition: "anthropic/claude-opus-4-5" } });
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return { model: "openai/gpt-4o", note: "pool test" };
		};
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});

		// Frontend preflight is side-effect free: stateful routers must not advance.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);

		const settled = await runStructuredSubagent(request({ session: childSession, retainArtifacts: true }));
		expect(dispatched[0]).toMatchObject({
			modelOverride: ["openai/gpt-4o"],
			modelRole: "definition",
			modelSelectionExplicit: true,
			modelRoute: "pool test",
		});
		expect(events).toEqual([
			expect.objectContaining({
				type: "before_subagent_spawn",
				agent: "worker",
				invocationKind: "task",
				modelRole: "definition",
				patterns: ["anthropic/claude-opus-4-5"],
			}),
		]);
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("rejects dispatch before leasing artifacts when an extension blocks the spawn", async () => {
		mockDiscovery();
		const blockedSession = session();
		blockedSession.emitBeforeSubagentSpawn = async () => ({ block: true, reason: "pool exhausted" });
		const run = vi.spyOn(executorModule, "runSubprocess");
		const error = await runStructuredSubagent(request({ session: blockedSession })).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect(error as StructuredSubagentError).toMatchObject({ kind: "preflight", message: "pool exhausted" });
		expect(run).not.toHaveBeenCalled();
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("does not assign a role when a child uses an explicit model selector", async () => {
		mockDiscovery();
		const childSession = session({ modelRoles: { reviewer: "openai/gpt-4o" } });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});

		const settled = await runStructuredSubagent(
			request({ session: childSession, model: "openai/gpt-4o", retainArtifacts: true }),
		);

		expect(settled.policy.modelRole).toBeUndefined();
		expect(dispatched[0]?.modelRole).toBeUndefined();
		expect(settled.result.modelRole).toBeUndefined();
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("leases temporary artifacts for a retained invocation and registers them for agent URLs", async () => {
		mockDiscovery();
		let artifactsDir: string | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir;
			expect(await fs.stat(options.artifactsDir ?? "")).toBeDefined();
			return result();
		});

		const settled = await runStructuredSubagent(request({ retainArtifacts: true }));
		expect(settled.temporaryArtifacts).toBe(true);
		expect(artifactsDir).toBe(settled.artifactsDir);
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		expect(settled.result.structuredOutput).toMatchObject({
			source: "agent",
			mode: "permissive",
			data: { ok: true },
		});
		expect(path.basename(settled.artifactsDir)).toStartWith("omp-task-");
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("retains temporary artifacts when the run failed but yielded schema-valid structured output", async () => {
		// Regression: a task can produce schema-valid data and then fail (or
		// exceed its runtime limit). The async notice still advertises the
		// full payload at `agent://<id>` for schema-valid output, so
		// retention must not require `exitCode === 0` too — otherwise the
		// directory is already gone by the time the model follows that URL
		// (PR #10625 review).
		mockDiscovery();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			return {
				...result(),
				exitCode: 1,
				error: "runtime limit exceeded",
				structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { ok: true } },
			};
		});

		const settled = await runStructuredSubagent(request({ retainArtifacts: true }));
		expect(settled.result.exitCode).toBe(1);
		expect(settled.result.structuredOutput?.status).toBe("valid");
		await expect(fs.stat(settled.artifactsDir)).resolves.toBeDefined();
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});
	it("uses identical non-plan LSP and IRC policy for task and eval invocations", async () => {
		mockDiscovery();
		const taskPolicy = await resolveEffectiveSubagentPolicy(request());
		const evalPolicy = await resolveEffectiveSubagentPolicy(request({ invocationKind: "eval" }));

		expect(evalPolicy.enableLsp).toBe(taskPolicy.enableLsp);
		expect(evalPolicy.enableIrc).toBe(taskPolicy.enableIrc);
	});

	it("rejects an invalid caller schema before executor dispatch in both modes", async () => {
		mockDiscovery();
		const dispatch = vi.spyOn(executorModule, "runSubprocess");

		for (const schemaMode of ["permissive", "strict"] as const) {
			await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode }))).rejects.toThrow(
				schemaMode === "strict"
					? "Invalid strict caller output schema: boolean false schema rejects all outputs"
					: "Invalid caller output schema: boolean false schema rejects all outputs",
			);
		}
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("returns a prose answer in one turn when structured task results are disabled", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unstructured-forwarding-"));
		const cwd = path.join(root, "project");
		await fs.mkdir(cwd, { recursive: true });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		const sourceId = "structured-subagent-unstructured-regression";
		registerMockApi(sourceId);
		const report = "The direct answer is complete without a yield call.";
		const model = createMockModel({
			id: "structured-subagent-unstructured",
			handler: () => ({ content: [report] }),
		});
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const find = modelRegistry.find.bind(modelRegistry);
		modelRegistry.find = (provider, id) => (provider === "mock" && id === model.id ? model : find(provider, id));
		modelRegistry.getAvailable = () => [model];
		mockDiscovery({
			...AGENT,
			tools: ["read", "yield"],
			model: [`mock/${model.id}`],
		});
		const parentSession = Object.assign(session({ cwd }), {
			authStorage,
			modelRegistry,
			restrictToolNames: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
		});
		const agentId = "UnstructuredForwarding";
		let artifactsDir: string | undefined;

		try {
			const settled = await runStructuredSubagent(
				request({
					session: parentSession,
					structured: false,
					identity: { id: agentId },
					keepAlive: false,
				}),
			);
			artifactsDir = settled.artifactsDir;

			expect(model.calls).toHaveLength(1);
			expect(model.calls[0]?.context.tools?.some(tool => tool.name === "yield") ?? false).toBe(false);
			expect(settled.result.exitCode).toBe(0);
			expect(settled.result.output).toBe(report);
			expect(settled.result.structuredOutput).toBeUndefined();
		} finally {
			const ref = AgentRegistry.global().get(agentId);
			try {
				await ref?.session?.dispose();
			} finally {
				try {
					AgentRegistry.global().unregister(agentId);
					if (artifactsDir) await fs.rm(artifactsDir, { recursive: true, force: true });
				} finally {
					unregisterCustomApis(sourceId);
					authStorage.close();
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		}
	});

	it("does not return unavailable structured metadata without an effective schema", async () => {
		const unstructuredAgent = { ...AGENT, output: undefined };
		mockDiscovery(unstructuredAgent);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			const completed = result();
			completed.structuredOutput = { source: "none", mode: "permissive", status: "unavailable" };
			return completed;
		});

		const settled = await runStructuredSubagent(request({ retainArtifacts: true }));

		expect(settled.result).not.toHaveProperty("structuredOutput");
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("keeps invalid inherited schemas permissive but rejects them when session strict mode is inherited", async () => {
		const invalidAgent = { ...AGENT, output: false };
		mockDiscovery(invalidAgent);
		expect((await resolveEffectiveSubagentPolicy(request())).schema).toMatchObject({
			source: "agent",
			mode: "permissive",
		});

		const noAgentOutput = { ...AGENT, output: undefined };
		mockDiscovery(noAgentOutput);
		const strictSession = session({ outputSchema: false });
		strictSession.outputSchemaMode = "strict";
		await expect(resolveEffectiveSubagentPolicy(request({ session: strictSession }))).rejects.toThrow(
			"Invalid strict effective output schema: boolean false schema rejects all outputs",
		);
	});

	it("persists nested patch text with the compatible recovery path and wording", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-subagent-"));
		const completed = result();
		completed.patchPath = "/recovery/Worker.patch";
		completed.branchName = "omp/task/Worker";
		completed.nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];

		const hint = await buildStructuredSubagentRecoveryHint(completed, artifactsDir);
		const nestedPath = path.join(artifactsDir, "Worker.nested-0-sub_nested.patch");

		expect(hint).toContain("Captured patch preserved at /recovery/Worker.patch.");
		expect(hint).toContain(`Captured nested patch preserved at ${nestedPath}.`);
		expect(hint).toContain("Captured branch preserved as omp/task/Worker.");
		expect(await fs.readFile(nestedPath, "utf8")).toBe("diff --git a/file b/file\n");
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});

	it("names the failure when nested patches cannot be written as a fallback", async () => {
		// `Bun.write` creates missing parents, so a genuine failure needs a path
		// that cannot become a directory: a regular file in its place.
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-subagent-unwritable-"));
		const artifactsDir = path.join(parent, "artifacts");
		await fs.writeFile(artifactsDir, "");
		const completed = result();
		completed.nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];

		const hint = await buildStructuredSubagentRecoveryHint(completed, artifactsDir);

		expect(hint).toMatch(/Nested patches could not be written: .*(ENOTDIR|EEXIST)/);
		expect(hint).not.toContain("Captured nested patch preserved");
		await fs.rm(parent, { recursive: true, force: true });
	});

	it("cleans ephemeral artifacts when isolation setup fails without recovery", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockRejectedValue(new Error("not a repository"));

		await expect(
			runStructuredSubagent(
				request({ session: session({ isolationEnabled: true }), isolation: { requested: true } }),
			),
		).rejects.toThrow("Isolated subagent execution could not be prepared: not a repository");
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("reuses a cached output manager across concurrent allocations and sanitizes artifact ids", async () => {
		mockDiscovery();
		const sharedSession = session();
		const ids: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			ids.push(options.id);
			return result();
		});

		const settled = await Promise.all([
			runStructuredSubagent(
				request({ session: sharedSession, identity: { label: "../../Worker" }, retainArtifacts: true }),
			),
			runStructuredSubagent(
				request({ session: sharedSession, identity: { label: "../../Worker" }, retainArtifacts: true }),
			),
		]);

		expect(ids.sort()).toEqual(["Worker", "Worker-2"]);
		expect(sharedSession.agentOutputManager).toBeDefined();
		for (const run of settled) await fs.rm(run.artifactsDir, { recursive: true, force: true });
	});

	it("suppresses plan capability sources while preserving non-plan propagation", async () => {
		mockDiscovery();
		const mcpManager = {} as NonNullable<ToolSession["mcpManager"]>;
		const extensionPaths = ["/plugins/example.ts"];
		const preparedExtensions = [
			{
				path: extensionPaths[0]!,
				resolvedPath: extensionPaths[0]!,
				sourcePath: extensionPaths[0]!,
				factory: () => {},
				error: null,
			},
		] as NonNullable<ToolSession["preparedExtensions"]>;
		const customToolPaths = [{ path: "/tools/example.ts", source: "project" }] as unknown as NonNullable<
			ToolSession["customToolPaths"]
		>;
		const planSession = session({ planMode: true });
		Object.assign(planSession, { mcpManager, extensionPaths, customToolPaths });
		const nonPlanSession = session();
		let explicitRoot = "/plugins/explicit";
		const extensionRoots = () => ({
			explicit: [explicitRoot],
			mode: "explicit-only" as const,
			configured: ["/plugins/configured"],
			configuredLevel: "project" as const,
		});
		Object.assign(nonPlanSession, {
			mcpManager,
			extensionPaths,
			customToolPaths,
			preparedExtensions,
			effectiveExtensionRoots: extensionRoots,
		});
		const mcpDisabledSession = session();
		mcpDisabledSession.enableMCP = false;
		const restrictedSession = session();
		const getApiKey = async () => "exact-account-key";
		Object.assign(restrictedSession, {
			restrictToolNames: true,
			getApiKey,
			mcpManager,
			extensionPaths,
			customToolPaths,
		});
		const options = [] as executorModule.ExecutorOptions[];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			options.push(executorOptions);
			return result();
		});

		const planRun = await runStructuredSubagent(request({ session: planSession, retainArtifacts: true }));
		const nonPlanRun = await runStructuredSubagent(request({ session: nonPlanSession, retainArtifacts: true }));
		const mcpDisabledRun = await runStructuredSubagent(
			request({ session: mcpDisabledSession, retainArtifacts: true }),
		);
		const restrictedRun = await runStructuredSubagent(request({ session: restrictedSession, retainArtifacts: true }));

		expect(options[0]).toMatchObject({
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		});
		expect(options[0]?.mcpManager).toBeUndefined();
		expect(options[1]).toMatchObject({
			enableMCP: true,
			mcpManager,
			preloadedExtensionPaths: extensionPaths,
			preloadedPreparedExtensions: preparedExtensions,
			preloadedCustomToolPaths: customToolPaths,
		});
		expect(options[1]?.restrictToolNames).toBe(false);
		expect(options[1]?.extensionRoots?.()).toEqual(extensionRoots());
		explicitRoot = "/plugins/explicit-after-spawn";
		expect(options[1]?.extensionRoots?.().explicit).toEqual([explicitRoot]);
		expect(options[2]).toMatchObject({ enableMCP: false });
		expect(options[2]?.mcpManager).toBeUndefined();
		expect(options[3]).toMatchObject({
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		});
		expect(options[3]?.mcpManager).toBeUndefined();
		expect(options[3]?.getApiKey).toBe(getApiKey);
		await fs.rm(planRun.artifactsDir, { recursive: true, force: true });
		await fs.rm(nonPlanRun.artifactsDir, { recursive: true, force: true });
		await fs.rm(mcpDisabledRun.artifactsDir, { recursive: true, force: true });
		await fs.rm(restrictedRun.artifactsDir, { recursive: true, force: true });
	});

	it("keeps nothing of the spawning session alive in what a parked child retains", async () => {
		// A parked child keeps its spawn options (its revive capture) for as long as it can be
		// revived. Nothing in them may hold the session that spawned it: a lead whose lanes spawn
		// reviewers would otherwise keep every finished lane in memory.
		mockDiscovery();
		const roots = { explicit: [], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const extensionRoots = () => roots;
		// createAgentSession gives every tool session its own protocol options; the fallback
		// built from a bare test session would close over that session.
		const localProtocolOptions = { getArtifactsDir: () => null, getSessionId: () => null };
		const descriptor = {
			name: "review_echo",
			description: "Echo a review note.",
			parameters: { type: "object", properties: {} },
			language: "python" as const,
		};
		// What the executor carries past the run; these four end with it.
		const runScoped = new Set(["onProgress", "onToolResult", "onCleanupDeferred", "signal"]);
		const kept: Array<Partial<executorModule.ExecutorOptions>> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			kept.push(Object.fromEntries(Object.entries(executorOptions).filter(([key]) => !runScoped.has(key))));
			return result();
		});
		const spawners: WeakRef<ToolSession>[] = [];
		const spawn = async (): Promise<void> => {
			const parent = session();
			Object.assign(parent, { effectiveExtensionRoots: extensionRoots, localProtocolOptions });
			spawners.push(new WeakRef(parent));
			const customTools = createEvalCustomTools(parent, [descriptor]);
			const run = await runStructuredSubagent(request({ session: parent, customTools, retainArtifacts: true }));
			await fs.rm(run.artifactsDir, { recursive: true, force: true });
		};
		for (let i = 0; i < 3; i++) await spawn();
		// The spy's call log holds each run's whole options; keep only `kept`.
		vi.restoreAllMocks();
		// A WeakRef target read in a job stays alive until that job ends: yield, collect, then read.
		const alive = () => spawners.filter(ref => ref.deref() !== undefined).length;
		let remaining = alive();
		for (let i = 0; i < 10 && remaining > 0; i++) {
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			Bun.gc(true);
			remaining = alive();
		}

		expect(kept).toHaveLength(3);
		for (const options of kept) {
			expect(options.extensionRoots?.()).toBe(roots);
			expect(options.customTools?.map(tool => tool.name)).toEqual(["review_echo"]);
		}
		expect(remaining).toBe(0);
		// With its spawner gone, the child's kernel-defined tool reports itself unavailable.
		const tool = kept[0]!.customTools![0]!;
		const outcome = await tool.execute("call-1", {}, undefined, undefined as never, undefined);
		expect(outcome.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('The session whose python kernel defined "review_echo" has ended.'),
			},
		]);
	});

	it("leaves no temporary lease or registration when output ID allocation fails before admission", async () => {
		mockDiscovery();
		const failingSession = session();
		failingSession.agentOutputManager = {
			allocate: async () => {
				throw new Error("allocate failed");
			},
		} as unknown as ToolSession["agentOutputManager"];
		const before = (await fs.readdir(os.tmpdir())).filter(name => name.startsWith("omp-task-")).sort();

		await expect(runStructuredSubagent(request({ session: failingSession }))).rejects.toThrow("allocate failed");

		const after = (await fs.readdir(os.tmpdir())).filter(name => name.startsWith("omp-task-")).sort();
		expect(after).toEqual(before);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("unregisters and removes a temporary lease when plan reference loading fails", async () => {
		mockDiscovery();
		vi.spyOn(planHandoff, "loadOverallPlanReference").mockRejectedValue(new Error("plan unavailable"));
		const remove = vi.spyOn(fs, "rm");

		await expect(runStructuredSubagent(request())).rejects.toThrow("Subagent execution failed: plan unavailable");

		const artifactsDir = remove.mock.calls[0]?.[0];
		expect(typeof artifactsDir).toBe("string");
		expect(artifactsDirsFromRegistry()).toEqual([]);
		await expect(fs.stat(artifactsDir as string)).rejects.toThrow();
	});

	it("cleans failed nonisolated handle artifacts", async () => {
		mockDiscovery();
		let artifactsDir: string | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir;
			return { ...result(), exitCode: 1, error: "agent failed" };
		});

		await runStructuredSubagent(request({ invocationKind: "eval", retainArtifacts: true }));

		expect(artifactsDirsFromRegistry()).toEqual([]);
		await expect(fs.stat(artifactsDir ?? "")).rejects.toThrow();
	});

	it("reports a run that failed before yielding as unavailable, not schema-invalid", async () => {
		// Production 2026-09-21: a scout whose model stream died mid-prose
		// ("Anthropic stream envelope error: stream ended before message_stop")
		// was delivered as `Structured output: schema invalid: <provider error>`
		// with its half-streamed text as the offending payload. No payload was
		// ever validated, so the status is "unavailable", the error is the
		// provider's, and the partial prose is not presented as data.
		mockDiscovery();
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue({
			...result(),
			exitCode: 1,
			output: "I'll systematically investigate the codebase",
			stderr: error,
			error,
		});

		const settled = await runStructuredSubagent(request());

		expect(settled.result.structuredOutput).toEqual({
			source: "agent",
			mode: "permissive",
			status: "unavailable",
			error,
		});
		expect(settled.result.structuredOutput).not.toHaveProperty("data");
	});

	it("retains a detached task's artifacts on failure even without valid structured output", async () => {
		// Regression: a detached (async) task job that fails without a valid
		// structured payload previously had its temp dir wiped immediately,
		// breaking the "failed agent stays interrogable" invariant
		// (task/index.ts) — the model could no longer read the failure via
		// agent://<id> or history://<id> (PR #10625 review).
		mockDiscovery();
		let artifactsDir: string | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir;
			return { ...result(), exitCode: 1, error: "agent failed" };
		});

		const settled = await runStructuredSubagent(request({ retainArtifacts: true, detached: true }));

		expect(settled.result.exitCode).toBe(1);
		expect(settled.result.structuredOutput?.status).toBe("unavailable");
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		await expect(fs.stat(artifactsDir ?? "")).resolves.toBeDefined();
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("retains isolated failure artifacts needed for recovery", async () => {
		mockDiscovery();
		let artifactsDir: string | undefined;
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
			artifactsDir = baseOptions.artifactsDir;
			return { ...result(), exitCode: 1, error: "agent failed", patchPath: "/recovery/Worker.patch" };
		});

		const settled = await runStructuredSubagent(
			request({ session: session({ isolationEnabled: true }), isolation: { requested: true } }),
		);

		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		expect(await fs.stat(artifactsDir ?? "")).toBeDefined();
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("names the preserved branch when nested persistence fails after a branch commit", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async () => ({
			...result(),
			branchName: "omp/task/Worker",
			branchBaseSha: "base",
			nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
			error: "Nested patch capture failed: ENOSPC. Isolation workspace retained at /wt/abc.",
		}));

		const settled = await runStructuredSubagent(
			request({ session: session({ isolationEnabled: true }), isolation: { requested: true } }),
		);

		expect(settled.mergeSummary).toContain("omp/task/Worker");
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("defaults task isolation to auto-apply and lets config retain artifacts", async () => {
		mockDiscovery();
		const defaultPolicy = await resolveEffectiveSubagentPolicy(
			request({ session: session({ isolationEnabled: true }), isolation: { requested: true } }),
		);
		expect(defaultPolicy.applyChanges).toBe(true);

		const capturePolicy = await resolveEffectiveSubagentPolicy(
			request({
				session: session({ isolationEnabled: true, isolationApply: false }),
				isolation: { requested: true },
			}),
		);
		expect(capturePolicy.applyChanges).toBe(false);

		const evalPolicy = await resolveEffectiveSubagentPolicy(
			request({
				invocationKind: "eval",
				session: session({ isolationEnabled: true, isolationApply: false }),
				isolation: { requested: true },
			}),
		);
		expect(evalPolicy.applyChanges).toBe(true);
	});

	it("retains successful isolated task artifacts when auto-apply is disabled", async () => {
		mockDiscovery();
		let artifactsDir: string | undefined;
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
			artifactsDir = baseOptions.artifactsDir;
			return { ...result(), patchPath: "/recovery/Worker.patch" };
		});
		const merge = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const settled = await runStructuredSubagent(
			request({
				session: session({ isolationEnabled: true, isolationApply: false }),
				isolation: { requested: true },
			}),
		);

		expect(merge).not.toHaveBeenCalled();
		expect(settled.changesApplied).toBeNull();
		expect(settled.mergeSummary).toContain("/recovery/Worker.patch");
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		expect(await fs.stat(artifactsDir ?? "")).toBeDefined();
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});
});

describe("agent frontmatter structured opt-in", () => {
	const MOCK_API_SOURCE = "test/structured-subagent-opt-in";
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;

	function restoreEnvValue(key: string, value: string | undefined): void {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	}

	/** A user agent whose `output` requires `verdict`; only the frontmatter `structured` flag varies. */
	function agentFile(name: string, structured: boolean): string {
		return [
			"---",
			`name: ${name}`,
			"description: Reports a verdict",
			"model: mock/mock-model",
			...(structured ? ["structured: true"] : []),
			"output:",
			"  properties:",
			"    verdict:",
			"      type: string",
			"  optionalProperties:",
			"    note:",
			"      type: string",
			"---",
			"",
			`Role marker ${name}.`,
		].join("\n");
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-opt-in-"));
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(MOCK_API_SOURCE);
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		// The child sessions opened agent.db and models.db under root; Windows cannot delete open files.
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	it.each([
		{ setting: false, structured: { reporter: true, plain: false } },
		{ setting: true, structured: { reporter: true, plain: true } },
	])(
		"task.structured=$setting: yield and schema follow the agent opt-in",
		async ({ setting, structured }) => {
			// Under the isolated HOME so project discovery stops before the developer's real ~/.omp.
			const cwd = path.join(root, "home", "work");
			await fs.mkdir(cwd, { recursive: true });
			const agentsDir = path.join(root, "home", ".omp", "agent", "agents");
			await Bun.write(path.join(agentsDir, "reporter.md"), agentFile("reporter", true));
			await Bun.write(path.join(agentsDir, "plain.md"), agentFile("plain", false));

			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			const childTools = new Map<string, string[]>();
			const rejections = new Map<string, string>();
			const mock = createMockModel({
				handler: context => {
					const system = context.systemPrompt?.join("\n") ?? "";
					const agent = ["reporter", "plain"].find(name => system.includes(`Role marker ${name}.`));
					if (!agent) return { content: ["label"] };
					const tools = (context.tools ?? []).map(tool => tool.name);
					if (!childTools.has(agent)) childTools.set(agent, tools);
					if (!tools.includes("yield")) return { content: [`${agent} prose report`] };
					const last = context.messages.at(-1);
					if (last?.role === "toolResult" && last.toolName === "yield") {
						if (!last.isError) return { content: ["ok"] };
						rejections.set(agent, last.content.map(part => (part.type === "text" ? part.text : "")).join(""));
						return { content: [{ type: "toolCall", name: "yield", arguments: { data: { verdict: agent } } }] };
					}
					// First attempt omits the required `verdict`.
					return {
						content: [{ type: "toolCall", name: "yield", arguments: { data: { note: "no verdict yet" } } }],
					};
				},
			});
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

			const tool = await TaskTool.create({
				cwd,
				hasUI: false,
				settings: Settings.isolated({
					"task.structured": setting,
					"async.enabled": false,
					"task.agentIdleTtlMs": 0,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: "mock/mock-model" },
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				modelRegistry,
				authStorage,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			} as unknown as ToolSession);
			try {
				const result = await tool.execute("tc-opt-in", {
					context: "Report a verdict.",
					tasks: [
						{ agent: "reporter", name: "Reporter", task: "Report.", solutionSpace: "one fix: verdict given" },
						{ agent: "plain", name: "Plain", task: "Report.", solutionSpace: "one fix: verdict given" },
					],
				} as TaskParams);
				const results = new Map((result.details?.results ?? []).map(child => [child.agent, child]));
				for (const [agent, expectStructured] of Object.entries(structured)) {
					const child = results.get(agent);
					expect(child?.exitCode).toBe(0);
					if (expectStructured) {
						expect(childTools.get(agent)).toContain("yield");
						expect(rejections.get(agent)).toContain("does not match schema: verdict: is required");
						expect(child?.structuredOutput).toMatchObject({
							source: "agent",
							status: "valid",
							data: { verdict: agent },
						});
					} else {
						expect(childTools.get(agent)).not.toContain("yield");
						expect(rejections.has(agent)).toBe(false);
						expect(child?.output).toBe(`${agent} prose report`);
						expect(child?.structuredOutput).toBeUndefined();
					}
				}
			} finally {
				authStorage.close();
			}
		},
		30_000,
	);
});

describe("per-call model preflight", () => {
	const target = createMockModel({ id: "target" });
	const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
	function perCallSession(settings: Record<string, unknown>, warm = true, refreshPending = false): ToolSession {
		return Object.assign(
			session({
				settings: Settings.isolated({ "task.isolation.enabled": false, "task.maxRecursionDepth": 2, ...settings }),
			}),
			{
				getActiveModelString: () => "mock/parent",
				modelRegistry: {
					getAll: () => [target, painter],
					getAvailable: (kind?: string) => (!warm ? [] : kind === "chat" ? [target] : [target, painter]),
					isBackgroundRefreshPending: () => refreshPending,
				},
			},
		);
	}

	// `off` refuses every kind and `eval` refuses task calls. The selector is invalid on purpose:
	// the disabled gate is reported first, so a caller is never told to fix a selector it may not send.
	it.each([
		["off", "eval"],
		["eval", "task"],
	] as const)("rejects model under task.perCallModel: %s for %s calls", async (mode, invocationKind) => {
		mockDiscovery();
		await expect(
			resolveEffectiveSubagentPolicy(
				request({
					session: perCallSession({ "task.perCallModel": mode }),
					invocationKind,
					perCallModel: "@smol",
				}),
			),
		).rejects.toThrow(`task.perCallModel: ${mode}`);
	});

	it.each([
		["on", "task"],
		["eval", "eval"],
	] as const)("routes an approved model above the agent's own under %s for %s calls", async (mode, invocationKind) => {
		mockDiscovery({ ...AGENT, model: ["mock/agent-own"] });
		const policy = await resolveEffectiveSubagentPolicy(
			request({
				session: perCallSession({ "task.perCallModel": mode, modelRoles: { review: "mock/target" } }),
				invocationKind,
				perCallModel: "mock/target:high",
			}),
		);
		expect(policy.modelOverride).toEqual(["mock/target:high"]);
		// A requested model never falls back to the parent's.
		expect(policy.parentActiveModelPattern).toBeUndefined();
	});

	it.each(["SDK overlay", "nested subagent"])("reloads removed on-disk role grants through an %s", async kind => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-grant-reload-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(projectDir, { recursive: true });
		const configPath = path.join(agentDir, "config.yml");
		const taskConfig = 'task:\n  perCallModel: "on"\n  isolation:\n    enabled: false\n';
		await Bun.write(configPath, `${taskConfig}modelRoles:\n  review: mock/target\n`);
		const liveSettings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		const child = executorModule.createSubagentSettings(liveSettings, {
			modelRoles: { ...liveSettings.getModelRoles(), advisor: "mock/other" },
		});
		const settings = kind === "SDK overlay" ? liveSettings.overlay({}) : executorModule.createSubagentSettings(child);
		const liveSession = Object.assign(perCallSession({}), { cwd: projectDir, settings });
		const call = request({ session: liveSession, perCallModel: "mock/target:high" });
		mockDiscovery();

		try {
			expect((await resolveEffectiveSubagentPolicy(call)).modelOverride).toEqual(["mock/target:high"]);
			await Bun.write(configPath, taskConfig);
			await expect(resolveEffectiveSubagentPolicy(call)).rejects.toThrow(
				'Per-call model mock/target is not approved for agent "worker"',
			);
		} finally {
			liveSettings.cancelPendingSaves();
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["a selector that is not provider/model-id", "@smol", {}, false, /invalid `model`/],
		// Shaped like provider/model-id, but names the configured custom role `review`.
		["a legacy alias of a custom role", "pi/review", {}, false, /invalid `model`/],
		["an unavailable model", "mock/missing", {}, false, /No available model matches/],
		["a non-chat model", "mock/painter", {}, false, /image model; a subagent needs a chat model/],
		["a non-chat model while discovery is running", "mock/painter", {}, true, /image model/],
		["an unapproved model", "mock/target", { modelRoles: {} }, false, /not approved/],
		[
			"a model for an agent with an override",
			"mock/target",
			{ "task.agentModelOverrides": { worker: "mock/target" } },
			false,
			/conflicts with task\.agentModelOverrides/,
		],
	] as const)("rejects %s", async (_name, perCallModel, settings, refreshPending, error) => {
		mockDiscovery();
		await expect(
			resolveEffectiveSubagentPolicy(
				request({
					session: perCallSession(
						{ "task.perCallModel": "on", modelRoles: { review: "mock/x" }, ...settings },
						true,
						refreshPending,
					),
					perCallModel,
				}),
			),
		).rejects.toThrow(error);
	});

	// Both defer to the executor's post-refresh check: an unloaded model while discovery runs,
	// and availability plus approval while the registry is cold.
	it.each([
		["a model discovery has not loaded yet", "mock/missing", true, true],
		["an unapproved model while the registry is cold", "mock/target", false, false],
	] as const)("defers %s to the executor", async (_name, perCallModel, warm, refreshPending) => {
		mockDiscovery();
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: perCallSession({ "task.perCallModel": "on" }, warm, refreshPending), perCallModel }),
		);
		expect(policy.modelOverride).toEqual([perCallModel]);
		expect(policy.perCallModelGrants).toBeDefined();
	});

	it("leaves calls without model on their configured routing", async () => {
		mockDiscovery({ ...AGENT, model: ["mock/agent-own"] });
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: perCallSession({ "task.perCallModel": "on" }) }),
		);
		expect(policy.modelOverride).toEqual(["mock/agent-own"]);
		expect(policy.perCallModelGrants).toBeUndefined();
		expect(policy.parentActiveModelPattern).toBe("mock/parent");
	});

	it("rejects a per-call model for a level-tagged agent, even its own selector", async () => {
		mockDiscovery();
		const tagged: AgentDefinition = { ...AGENT, name: "m1", model: ["mock/target:high"], thinkingLevel: Effort.High };
		const taggedSession = Object.assign(perCallSession({ "task.perCallModel": "on", "task.maxEffort": "low" }), {
			getSessionAgents: () => [tagged],
		});
		const error = await resolveEffectiveSubagentPolicy(
			request({ session: taggedSession, agent: "m1", perCallModel: "mock/target:high" }),
		).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect((error as StructuredSubagentError).kind).toBe("preflight");
		expect((error as Error).message).toContain('agent "m1"');
		expect((error as Error).message).toContain("Omit model");
	});

	it("routes a per-call model for an untagged mention through its own model grant", async () => {
		mockDiscovery();
		const untagged: AgentDefinition = { ...AGENT, name: "m2", model: ["mock/target"], thinkingLevel: "auto" };
		const untaggedSession = Object.assign(perCallSession({ "task.perCallModel": "on" }), {
			getSessionAgents: () => [untagged],
		});
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: untaggedSession, agent: "m2", perCallModel: "mock/target:low" }),
		);
		expect(policy.modelOverride).toEqual(["mock/target:low"]);
	});

	it("treats a discovered agent's frontmatter level as its own, not a user tag", async () => {
		mockDiscovery({ ...AGENT, name: "m1", source: "project", thinkingLevel: Effort.High });
		const tagged: AgentDefinition = { ...AGENT, name: "m1", model: ["mock/target:high"], thinkingLevel: Effort.High };
		const shadowedSession = Object.assign(
			perCallSession({ "task.perCallModel": "on", modelRoles: { review: "mock/target" } }),
			{ getSessionAgents: () => [tagged] },
		);
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: shadowedSession, agent: "m1", perCallModel: "mock/target:low" }),
		);
		expect(policy.modelOverride).toEqual(["mock/target:low"]);
	});
});

describe("session upstream routing inheritance", () => {
	it("preserves @upstream provider pinning on inherited subagent models", async () => {
		const baseModel = getBundledModel("openrouter", "z-ai/glm-4.7");
		if (!baseModel) throw new Error("Expected bundled openrouter/z-ai/glm-4.7");
		const routedModel = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [baseModel]).model;
		if (!routedModel) throw new Error("Expected @cerebras routed model");

		using dir = TempDir.createSync("@omp-subagent-upstream-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openrouter", "test-key");
		const settings = Settings.isolated({ "task.isolation.enabled": false, "async.enabled": false });
		const { session: parentSession } = await createAgentSession({
			cwd: dir.path(),
			authStorage,
			settings,
			sessionManager: SessionManager.inMemory(dir.path()),
			model: routedModel,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
		});

		try {
			const runSpy = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue({
				index: 0,
				id: "task-1",
				agent: "task",
				agentSource: "bundled",
				task: "do work",
				exitCode: 0,
				output: '{"done":true}',
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			});

			const taskTool = parentSession.getToolByName("task");
			if (!taskTool) throw new Error("Expected task tool on parent session");
			const result = await taskTool.execute("call-1", {
				i: "run worker",
				context: "test",
				tasks: [{ name: "Worker", solutionSpace: "single", steps: ["do work"] }],
			});
			expect(result.isError).toBeFalsy();
			expect(runSpy).toHaveBeenCalledTimes(1);
			const spawnOptions = runSpy.mock.calls[0]?.[0];
			expect(spawnOptions?.modelOverride).toEqual(["openrouter/z-ai/glm-4.7@cerebras"]);
			expect(spawnOptions?.parentActiveModelPattern).toBe("openrouter/z-ai/glm-4.7@cerebras");
		} finally {
			await parentSession.dispose();
		}
	});
});

/**
 * A child on a prepared native adapter runs its provider's own agent. That agent never sees the
 * OMP system prompt, so the task's shared context reaches it as a journal entry. The entry also marks an
 * agent type with an explicit tool roster, which the provider plugin enforces natively.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	type ExecutorOptions,
	runSubprocess,
	SUBAGENT_ASSIGNMENT_ENTRY,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_API_SOURCE = "test/native-agent-subagent";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const TASK: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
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

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-agent-subagent-"));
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
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** Spawns one child on the mock model and records what its extension sees at its first turn. */
async function spawn(options: { nativeAgent: boolean; agent?: AgentDefinition } & Partial<ExecutorOptions>) {
	const { nativeAgent, agent = TASK, ...overrides } = options;
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	if (nativeAgent) {
		modelRegistry.registerProvider("mock", {
			api: "mock",
			sessionCapabilities: { contextOwner: "native", invocation: "prepared" },
		});
	}
	let requests = 0;
	const mock = createMockModel({
		handler: context => {
			requests++;
			if (!context.tools?.some(tool => tool.name === "yield")) return { content: ["done"] };
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const assignments: unknown[] = [];
	const observer: ExtensionFactory = pi => {
		pi.on("before_agent_start", (_event, ctx) => {
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "custom" && entry.customType === SUBAGENT_ASSIGNMENT_ENTRY) assignments.push(entry.data);
			}
		});
	};
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"async.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent,
			task: "Quote the token from your context.",
			index: 0,
			id: "NativeChild",
			parentAgentId: "Main",
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			preloadedPreparedExtensions: [
				{
					path: "<inline-0>",
					resolvedPath: "<inline-0>",
					sourcePath: "<inline-0>",
					factory: observer,
					error: null,
				},
			],
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...overrides,
		});
		return { result, requests, assignments };
	} finally {
		authStorage.close();
	}
}

it("hands a native child its shared context and solution space before its first turn", async () => {
	const { result, assignments } = await spawn({
		nativeAgent: true,
		context: "  Token: CTX-7319  ",
		solutionSpace: "one fix",
	});
	expect(result.error).toBeUndefined();
	expect(result.exitCode).toBe(0);
	expect(assignments).toEqual([{ context: "Token: CTX-7319", solutionSpace: "one fix" }]);
}, 30_000);

it("keeps the assignment out of a child that OMP runs itself", async () => {
	const { result, assignments } = await spawn({ nativeAgent: false, context: "Token: CTX-7319" });
	expect(result.exitCode).toBe(0);
	expect(assignments).toEqual([]);
}, 30_000);

it("runs a restricted agent type on a native model and records its roster for the plugin", async () => {
	const scout: AgentDefinition = { ...TASK, name: "scout", tools: ["read", "grep"] };
	const native = await spawn({ nativeAgent: true, agent: scout, context: "Token: CTX-7319" });
	expect(native.result.error).toBeUndefined();
	expect(native.result.exitCode).toBe(0);
	expect(native.requests).toBeGreaterThan(0);
	expect(native.assignments).toEqual([{ context: "Token: CTX-7319", restrictedTools: true }]);

	// A session that loads no extensions has no provider plugin to serve it.
	const restricted = await spawn({ nativeAgent: true, restrictToolNames: true, id: "RestrictedChild" });
	expect(restricted.result.error).toContain("runs without extensions");
	expect(restricted.requests).toBe(0);

	// A model OMP runs itself enforces the roster call by call and needs no entry.
	const enforced = await spawn({ nativeAgent: false, agent: scout, id: "EnforcedChild" });
	expect(enforced.result.exitCode).toBe(0);
	expect(enforced.requests).toBeGreaterThan(0);
	expect(enforced.assignments).toEqual([]);
}, 60_000);

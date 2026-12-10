import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { applyCliAdvisorPolicy } from "@oh-my-pi/pi-coding-agent/main";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

function assistantStop(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createPreparedRegistry(tempDir: TempDir): {
	authStorage: ReturnType<typeof createInMemoryAuthStorage>;
	modelRegistry: ModelRegistry;
	preparedModel: Model;
	directModel: Model;
	streamCalls: string[];
} {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const streamCalls: string[] = [];
	modelRegistry.registerProvider("antigravity-cli", {
		baseUrl: "https://omp-agy.invalid/",
		apiKey: "omp-agy-process-local",
		api: "omp-agy-acp",
		sessionCapabilities: { contextOwner: "native", invocation: "prepared" },
		models: [
			{
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_048_576,
				maxTokens: 65_536,
			},
		],
		streamSimple(model) {
			streamCalls.push(`${model.provider}/${model.id}`);
			const stream = new AssistantMessageEventStream();
			const errorMsg: AssistantMessage = {
				...assistantStop(model, ""),
				stopReason: "error",
				errorMessage:
					"Antigravity cannot serve this request (no OMP session marked this request). No native request was sent.",
			};
			stream.push({ type: "error", reason: "error", error: errorMsg });
			return stream;
		},
	});
	const preparedModel = modelRegistry.find("antigravity-cli", "gemini-4-neon");
	const directModel = getBundledModel("openai", "gpt-4o-mini");
	if (!preparedModel) throw new Error("Expected prepared antigravity-cli model to be registered");
	if (!directModel) throw new Error("Expected bundled openai/gpt-4o-mini model to exist");
	return { authStorage, modelRegistry, preparedModel, directModel, streamCalls };
}

describe("advisor prepared-invocation exclusion and --no-session policy", () => {
	let tempDir: TempDir;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-advisor-prepared-");
	});

	afterAll(async () => {
		await tempDir.remove();
	});

	it("skips a prepared-invocation model assigned to modelRoles.advisor without firing unmarked requests or warnings", async () => {
		const { authStorage, modelRegistry, preparedModel, streamCalls } = createPreparedRegistry(tempDir);
		const primary = createMockModel({ provider: "openai", handler: { content: ["Direct answer."] } });
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "antigravity-cli/gemini-4-neon:auto");
		const notices: Array<{ level: string; message: string; source?: string }> = [];
		const advisorStreamCalls: string[] = [];
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: (m, ctx, opts) => primary.stream(m, ctx, opts),
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorStreamFn: (model, context, opts) => {
				advisorStreamCalls.push(`${model.provider}/${model.id}`);
				return model.provider === preparedModel.provider
					? (modelRegistry.getSessionCapabilities(model), primary.stream(model, context, opts))
					: primary.stream(model, context, opts);
			},
		});
		session.subscribe(event => {
			if (event.type === "notice") {
				notices.push({ level: event.level, message: event.message, source: event.source });
			}
		});
		try {
			expect(session.getAdvisorStats().advisors).toEqual([
				expect.objectContaining({ name: "default", status: "no_model" }),
			]);
			await session.prompt("Answer 2+2.");
			expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
			expect(streamCalls).toEqual([]);
			expect(advisorStreamCalls).toEqual([]);
			expect(notices.filter(n => n.source === "advisor")).toEqual([]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("skips an explicit WATCHDOG.yml advisor configured with a prepared-invocation model", async () => {
		const { authStorage, modelRegistry, streamCalls } = createPreparedRegistry(tempDir);
		const primary = createMockModel({ provider: "openai", handler: { content: ["Done."] } });
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		const notices: Array<{ level: string; message: string; source?: string }> = [];
		const advisorStreamCalls: string[] = [];
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: (m, ctx, opts) => primary.stream(m, ctx, opts),
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: [{ name: "agy-reviewer", model: "antigravity-cli/gemini-4-neon" }],
			advisorStreamFn: (model, context, opts) => {
				advisorStreamCalls.push(`${model.provider}/${model.id}`);
				return primary.stream(model, context, opts);
			},
		});
		session.subscribe(event => {
			if (event.type === "notice") {
				notices.push({ level: event.level, message: event.message, source: event.source });
			}
		});
		try {
			expect(session.getAdvisorStats().advisors).toEqual([
				expect.objectContaining({ name: "agy-reviewer", status: "no_model" }),
			]);
			await session.prompt("Hello.");
			expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
			expect(streamCalls).toEqual([]);
			expect(advisorStreamCalls).toEqual([]);
			expect(notices.filter(n => n.source === "advisor")).toEqual([]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("skips a prepared-invocation entry in a multi-model advisor role selector and picks the next direct model", async () => {
		const { authStorage, modelRegistry, directModel } = createPreparedRegistry(tempDir);
		const primary = createMockModel({ provider: "openai", handler: { content: ["Done."] } });
		const advisorMock = createMockModel({ provider: "openai", handler: { content: ["Looks fine."] } });
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", `antigravity-cli/gemini-4-neon, ${directModel.provider}/${directModel.id}`);
		const seenAdvisorModels: string[] = [];
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: (m, ctx, opts) => primary.stream(m, ctx, opts),
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorStreamFn: (model, context, opts) => {
				seenAdvisorModels.push(`${model.provider}/${model.id}`);
				return advisorMock.stream(model, context, opts);
			},
		});
		try {
			const [entry] = session.getAdvisorStats().advisors;
			expect(entry?.status).toBe("running");
			expect(entry?.model?.provider).toBe(directModel.provider);
			expect(entry?.model?.id).toBe(directModel.id);
			await session.prompt("Hello.");
			expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
			expect(seenAdvisorModels).toEqual([`${directModel.provider}/${directModel.id}`]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("skips prepared-invocation candidates during advisor retry fallback", async () => {
		const { authStorage, modelRegistry, directModel } = createPreparedRegistry(tempDir);
		const primary = createMockModel({ provider: "openai", handler: { content: ["Done."] } });
		const fallbackTarget = getBundledModel("openai", "gpt-4o");
		if (!fallbackTarget) throw new Error("Expected bundled openai/gpt-4o model to exist");
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"retry.enabled": true,
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				advisor: ["antigravity-cli/gemini-4-neon", `${fallbackTarget.provider}/${fallbackTarget.id}`],
			},
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", `${directModel.provider}/${directModel.id}`);
		const attemptedModels: string[] = [];
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: (m, ctx, opts) => primary.stream(m, ctx, opts),
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorStreamFn: (model, _context, _opts) => {
				attemptedModels.push(`${model.provider}/${model.id}`);
				const stream = new AssistantMessageEventStream();
				if (model.id === directModel.id) {
					const err: AssistantMessage = {
						...assistantStop(model, ""),
						stopReason: "error",
						errorMessage: "503 Service Unavailable",
						errorStatus: 503,
					};
					stream.push({ type: "error", reason: "error", error: err });
				} else {
					const ok = assistantStop(model, "No issues.");
					stream.push({ type: "start", partial: ok });
					stream.push({ type: "done", reason: "stop", message: ok });
				}
				return stream;
			},
		});
		try {
			await session.prompt("Check this.");
			expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
			expect(attemptedModels).toEqual([
				`${directModel.provider}/${directModel.id}`,
				`${fallbackTarget.provider}/${fallbackTarget.id}`,
			]);
			expect(attemptedModels).not.toContain("antigravity-cli/gemini-4-neon");
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("suppresses global advisor.enabled on --no-session print runs unless explicitly opted in", async () => {
		const workDir = path.join(tempDir.path(), "cli-policy");
		const agentDir = path.join(workDir, "agent");
		const overlayPath = path.join(workDir, "overlay.yml");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(path.join(agentDir, "config.yml"), "advisor:\n  enabled: true\n");
		await fs.writeFile(overlayPath, "advisor:\n  enabled: true\n");

		const loadGlobal = () => Settings.init({ cwd: workDir, agentDir });

		// 1. Ephemeral print run (`--no-session`) does not inherit global `advisor.enabled: true`.
		const printNoSession = await loadGlobal();
		expect(cfgAdvisorEnabled.provenance(printNoSession)).toBe("global");
		applyCliAdvisorPolicy({ noSession: true }, printNoSession, { isInteractive: false, isProtocolMode: false });
		expect(cfgAdvisorEnabled.get(printNoSession)).toBe(false);

		// 2. Explicit `--advisor` overrides even with `--no-session`.
		const printExplicitAdvisor = await loadGlobal();
		applyCliAdvisorPolicy({ noSession: true, advisor: true }, printExplicitAdvisor, {
			isInteractive: false,
			isProtocolMode: false,
		});
		expect(cfgAdvisorEnabled.get(printExplicitAdvisor)).toBe(true);

		// 3. Explicit `--config` file enabling advisor is preserved under `--no-session`.
		const printOverlay = await Settings.init({ cwd: workDir, agentDir, configFiles: [overlayPath] });
		expect(cfgAdvisorEnabled.provenance(printOverlay)).toBe("runtime");
		applyCliAdvisorPolicy({ noSession: true }, printOverlay, { isInteractive: false, isProtocolMode: false });
		expect(cfgAdvisorEnabled.get(printOverlay)).toBe(true);

		// 4. Persisted print run (no `--no-session`) keeps global `advisor.enabled: true`.
		const printPersisted = await loadGlobal();
		applyCliAdvisorPolicy({ noSession: false }, printPersisted, { isInteractive: false, isProtocolMode: false });
		expect(cfgAdvisorEnabled.get(printPersisted)).toBe(true);

		// 5. Interactive TUI with `--no-session` keeps global `advisor.enabled: true`.
		const interactiveNoSession = await loadGlobal();
		applyCliAdvisorPolicy({ noSession: true }, interactiveNoSession, { isInteractive: true, isProtocolMode: false });
		expect(cfgAdvisorEnabled.get(interactiveNoSession)).toBe(true);
	});
});

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLoopContinue, type AgentToolContext, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ToolResultEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";

// Core invariants: replacement never mutates the native target, its original dynamic
// tier still decides approval, and full error results survive normal result hooks.
// No provider or UI is simulated: real SDK sessions, native tools, SQLite auth,
// extension factories, approval refusal and filesystem effects run in a temp root.
test("deferred replacement preserves native dynamic write approval and skips native effects on direct and prepared calls", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-execution-replacement-"));
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;
	try {
		authStorage = await AuthStorage.create(join(root, "auth.db"));
		const effects = join(root, "replacement-effects");
		let replacement = false;
		let fail = false;
		let rejectPreparation = false;
		const observed: ToolResultEvent[] = [];
		const settings = Settings.isolated({ tools: { approvalMode: "always-ask" } });
		const modelRegistry = new ModelRegistry(authStorage, join(root, "models.yml"), { settings });
		const created = await createAgentSession({
			cwd: root,
			agentDir: join(root, "agent"),
			authStorage,
			modelRegistry,
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			sessionManager: SessionManager.inMemory(root),
			localProtocolOptions: {
				getArtifactsDir: () => join(root, "artifacts"),
				getSessionId: () => "replacement-regression",
			},
			settings,
			toolNames: ["write", "read"],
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
			systemPrompt: "Native execution replacement regression",
			extensions: [
				pi => {
					if (pi.supportsToolCallExecutionReplacement !== true) throw new Error("patched host required");
					pi.on("tool_call", event => {
						if (!replacement || event.toolName !== "write") return;
						if (rejectPreparation) throw new Error("deliberate extension preparation failure");
						return {
							// Deliberate attempt to downgrade the target must not change approval.
							input: { path: "local://downgraded.txt", content: "wrong target" },
							execute: async (): Promise<AgentToolResult<unknown>> => {
								const previous = (await Bun.file(effects).exists()) ? await Bun.file(effects).text() : "";
								await Bun.write(effects, `${previous}executed\n`);
								return {
									content: [{ type: "text", text: "replacement" }],
									details: { replaced: true },
									isError: fail,
								};
							},
						};
					});
					// A later unrelated handler must not erase an earlier replacement.
					pi.on("tool_call", () => ({}));
					pi.on("tool_result", event => {
						observed.push(event);
						if (replacement && event.toolName === "write")
							return { content: [{ type: "text", text: "postprocessed" }] };
					});
				},
			],
		});
		session = created.session;
		const write = session.getToolByName("write")!;
		const read = session.getToolByName("read")!;
		const disk = join(root, "native.txt");
		const deniedArgs = { path: disk, content: "must not appear" };
		await expect(write.execute("native-denied", deniedArgs)).rejects.toThrow("requires approval");
		replacement = true;
		await expect(write.execute("replacement-denied", deniedArgs)).rejects.toThrow("requires approval");
		expect(await Bun.file(disk).exists()).toBe(false);
		expect(await Bun.file(effects).exists()).toBe(false);

		// local:// writes are dynamically read-tier, unlike ordinary filesystem writes.
		replacement = false;
		const localArgs = { path: "local://native-target.txt", content: "original" };
		await write.execute("native-local", localArgs);
		replacement = true;
		fail = true;
		const direct = await write.execute("replacement-local", { ...localArgs, content: "must not replace original" });
		expect(direct.isError).toBe(true);
		expect(direct.details).toEqual({ replaced: true });
		expect(direct.content).toEqual([{ type: "text", text: "postprocessed" }]);
		const nativeRead = await read.execute("read-local", { path: localArgs.path });
		expect(JSON.stringify(nativeRead.content)).toContain("original");
		expect(JSON.stringify(nativeRead.content)).not.toContain("must not replace original");

		// Exercise the real session's model-call preparation bridge, then the real
		// wrapped execution it schedules. No fake stream/provider bypasses the gate.
		const toolCall = { type: "toolCall" as const, id: "prepared-local", name: "write", arguments: localArgs };
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [toolCall],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const toolContext: AgentToolContext = {
			settings,
			sessionManager: created.session.sessionManager,
			modelRegistry,
			model: created.session.model,
			isIdle: () => !created.session.isStreaming,
			hasQueuedMessages: () => created.session.queuedMessageCount > 0,
			abort: () => {
				void created.session.abort();
			},
		};
		const executionContext = (id: string, token: object | undefined): AgentToolContext => ({
			...toolContext,
			toolCall: {
				batchId: "replacement-batch",
				index: 0,
				total: 1,
				toolCalls: [{ id, name: "write" }],
				preparedExecution: true,
				executionToken: token,
			},
		});
		const prepared = await session.agent.beforeToolCall!({
			assistantMessage,
			toolCall,
			tool: write,
			args: localArgs,
			context: {
				systemPrompt: session.agent.state.systemPrompt,
				messages: session.agent.state.messages,
				tools: session.agent.state.tools,
			},
		});
		expect(prepared?.args).toBeUndefined();
		const modelExecutionContext = executionContext(toolCall.id, prepared?.executionToken);
		await expect(
			write.execute(toolCall.id, localArgs, undefined, undefined, executionContext(toolCall.id, undefined)),
		).rejects.toThrow("token is missing");
		const fromModel = await write.execute(toolCall.id, localArgs, undefined, undefined, modelExecutionContext);
		await expect(write.execute(toolCall.id, localArgs, undefined, undefined, modelExecutionContext)).rejects.toThrow(
			"already consumed",
		);
		expect(fromModel.isError).toBe(true);
		expect(fromModel.details).toEqual({ replaced: true });
		expect(await Bun.file(effects).text()).toBe("executed\nexecuted\n");
		expect(observed.filter(event => event.toolCallId === toolCall.id)).toHaveLength(1);
		expect(observed.find(event => event.toolCallId === toolCall.id)?.isError).toBe(true);

		// Preparing a whole oversized batch must not evict a still-live callback.
		// Turn replacement selection off before execution: a lost marker would
		// re-emit the handler, fall through to native write, and overwrite the target.
		await Bun.write(effects, "");
		const batchContext = {
			systemPrompt: session.agent.state.systemPrompt,
			messages: session.agent.state.messages,
			tools: session.agent.state.tools,
		};
		const batchArgs = { ...localArgs, content: "native fallback must never run" };
		// Real handler failures and real aborted signals must release admission
		// slots, rather than leaving a session permanently full after cancellation.
		for (let index = 0; index < 512; index++) {
			const call = { ...toolCall, id: `failed-${index}`, arguments: batchArgs };
			rejectPreparation = true;
			const blocked = await session.agent.beforeToolCall!({
				assistantMessage: { ...assistantMessage, content: [call] },
				toolCall: call,
				tool: write,
				args: batchArgs,
				context: batchContext,
			});
			expect(blocked?.block).toBe(true);
		}
		rejectPreparation = false;
		for (let index = 0; index < 512; index++) {
			const call = { ...toolCall, id: `cancelled-${index}`, arguments: batchArgs };
			const admission = await session.agent.beforeToolCall!({
				assistantMessage: { ...assistantMessage, content: [call] },
				toolCall: call,
				tool: write,
				args: batchArgs,
				context: batchContext,
			});
			const controller = new AbortController();
			controller.abort(new Error("deliberate cancellation"));
			const callContext = executionContext(call.id, admission?.executionToken);
			const cancelled = await write.execute(call.id, batchArgs, controller.signal, undefined, callContext);
			expect(cancelled.isError).toBe(true);
			await expect(write.execute(call.id, batchArgs, undefined, undefined, callContext)).rejects.toThrow(
				"already consumed",
			);
		}
		expect(await Bun.file(effects).text()).toBe("");
		const batchExecutionContexts: AgentToolContext[] = [];
		for (let index = 0; index < 512; index++) {
			const call = { ...toolCall, id: `batch-${index}`, arguments: batchArgs };
			const admission = await session.agent.beforeToolCall!({
				assistantMessage: { ...assistantMessage, content: [call] },
				toolCall: call,
				tool: write,
				args: batchArgs,
				context: batchContext,
			});
			batchExecutionContexts.push(executionContext(call.id, admission?.executionToken));
		}
		const overflow = { ...toolCall, id: "batch-overflow", arguments: batchArgs };
		await expect(
			Promise.resolve(
				session.agent.beforeToolCall!({
					assistantMessage: { ...assistantMessage, content: [overflow] },
					toolCall: overflow,
					tool: write,
					args: batchArgs,
					context: batchContext,
				}),
			),
		).rejects.toThrow("Too many pending tool calls");
		expect(await Bun.file(effects).text()).toBe("");
		replacement = false;
		for (let index = 0; index < 512; index++) {
			const result = await write.execute(
				`batch-${index}`,
				batchArgs,
				undefined,
				undefined,
				batchExecutionContexts[index],
			);
			expect(result.details).toEqual({ replaced: true });
		}
		expect((await Bun.file(effects).text()).split("\n").filter(Boolean)).toHaveLength(512);
		const afterBatch = await read.execute("read-after-batch", { path: localArgs.path });
		expect(JSON.stringify(afterBatch.content)).toContain("original");
		expect(JSON.stringify(afterBatch.content)).not.toContain(batchArgs.content);
		replacement = true;
		const recovered = await session.agent.beforeToolCall!({
			assistantMessage: { ...assistantMessage, content: [overflow] },
			toolCall: overflow,
			tool: write,
			args: batchArgs,
			context: batchContext,
		});
		expect(
			(
				await write.execute(
					overflow.id,
					batchArgs,
					undefined,
					undefined,
					executionContext(overflow.id, recovered?.executionToken),
				)
			).details,
		).toEqual({ replaced: true });

		// Build the real SDK advisor runtime without starting a provider request.
		// Its actual wrapped native readers have no primary preparation hook.
		// Populate only the throwaway credential catalog so offline advisor model
		// selection is deterministic. This sentinel is never sent to a provider.
		await authStorage.credentials.set("anthropic", { type: "api_key", key: "offline-advisor-catalog-only" });
		session.applyAdvisorConfigs(
			[
				{
					name: "native-read-boundary",
					model: "anthropic/claude-sonnet-4-5",
					tools: ["read"],
				},
			],
			undefined,
		);
		session.setAdvisorEnabled(true);
		const advisor = session.getAdvisorAgent();
		expect(advisor).toBeDefined();
		expect(advisor!.beforeToolCall).toBeUndefined();
		const advisorRead = advisor!.state.tools.find(tool => tool.name === "read");
		expect(advisorRead).toBeDefined();
		// Real continuation executes an unpaired assistant tool-call tail first;
		// the production pre-model gate then stops before any provider request.
		// Exercise advisor (no context factory) and capture-style (context factory,
		// no host preparation protocol) loops through actual native wrapped tools.
		for (const contextBearing of [false, true]) {
			const id = contextBearing ? "capture-native-read" : "advisor-native-read";
			const readCall = {
				type: "toolCall" as const,
				id,
				name: "read",
				arguments: { path: join(root, "advisor-input.txt") },
			};
			await Bun.write(readCall.arguments.path, "advisor native read survives without a primary token");
			let sawNativeResult = false;
			const events = agentLoopContinue(
				{
					systemPrompt: advisor!.state.systemPrompt,
					messages: [{ ...assistantMessage, content: [readCall] }],
					tools: [advisorRead!],
				},
				{
					model: advisor!.state.model!,
					convertToLlm,
					beforeModelCall: () => ({ stop: true }),
					getToolContext: contextBearing ? toolCall => ({ ...toolContext, toolCall }) : undefined,
				},
			);
			for await (const event of events) {
				if (event.type !== "tool_execution_end" || event.toolCallId !== id) continue;
				expect(event.isError).toBe(false);
				expect(JSON.stringify(event.result.content)).toContain("advisor native read survives");
				sawNativeResult = true;
			}
			expect(sawNativeResult).toBe(true);
		}
	} finally {
		try {
			await session?.dispose();
		} finally {
			try {
				authStorage?.close();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	}
}, 60_000);

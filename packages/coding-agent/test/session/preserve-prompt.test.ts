import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple, type AssistantMessage, type Context } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { DateCwdReminderInjector, renderDateCwdReminder } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	applyProviderPromptPrefix,
	assertPreservedExecutionTool,
	captureProviderPromptPrefix,
	preservedExecutionTools,
	preservedRequestPrefix,
	promptEnvironment,
	snapshotTools,
	type PromptSnapshot,
	type ProviderPromptPrefix,
} from "@oh-my-pi/pi-coding-agent/session/preserve-prompt";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildSystemPrompt, buildSystemPromptToolMetadata } from "@oh-my-pi/pi-coding-agent/system-prompt";
import {
	coldLegacySubagentCanRefresh,
	createPersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadSummarizeEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { dispatchToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";

const model = getBundledModel("anthropic", "claude-haiku-4-5");
if (!model) throw new Error("Bundled Haiku model required for real Anthropic request preparation");
const dirs: string[] = [];
const sessions: AgentSession[] = [];
const authStores: AuthStorage[] = [];
const registeredIds: string[] = [];

async function workspace(): Promise<string> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-preserve-prompt-"));
	dirs.push(cwd);
	return cwd;
}

/** Use the real provider builder and its real veto hook; no HTTP transport or model response is faked. */
async function prepareAnthropic(
	context: Context,
	source?: ProviderPromptPrefix,
	sourceHookMutation = false,
): Promise<{ prefix: ProviderPromptPrefix; failure: AssistantMessage }> {
	let prefix: ProviderPromptPrefix | undefined;
	const stream = streamSimple(model, context, {
		apiKey: "request-preparation-only-never-sent",
		onPayload(payload) {
			if (
				sourceHookMutation &&
				payload &&
				typeof payload === "object" &&
				"system" in payload &&
				Array.isArray(payload.system)
			) {
				payload.system.push(structuredClone(payload.system[0]));
			}
			const effective = source ? applyProviderPromptPrefix(payload, source, model.api) : payload;
			prefix = captureProviderPromptPrefix(effective, model.api);
			throw new Error("Request deliberately vetoed before transport");
		},
	});
	const failure = await stream.result();
	if (!prefix) throw new Error(`Real provider request did not reach its payload hook: ${failure.errorMessage}`);
	return { prefix, failure };
}

async function sourceFixture(): Promise<{
	cwd: string;
	snapshot: PromptSnapshot;
	context: Context;
	failure: AssistantMessage;
	tools: Tool[];
}> {
	const cwd = await workspace();
	const settings = Settings.isolated();
	cfgReadSummarizeEnabled.set(settings, false);
	const manager = SessionManager.inMemory(cwd);
	const toolSession: ToolSession = {
		cwd,
		settings,
		hasUI: false,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "",
	};
	const tools: Tool[] = [new ReadTool(toolSession), new GlobTool(toolSession, { rootPathAlias: true })];
	const { systemPrompt } = await buildSystemPrompt({
		cwd,
		toolNames: tools.map(tool => tool.name),
		tools: buildSystemPromptToolMetadata(new Map(tools.map(tool => [tool.name, tool]))),
		contextFiles: [],
		skills: [],
		rules: [],
		includeWorkspaceTree: false,
	});
	let prepared: Context | undefined;
	const agent = new Agent({
		initialState: { model, systemPrompt, tools },
		// This is the real public request-transform API: the snapshot must include its additional block.
		transformProviderContext: context => ({
			...context,
			systemPrompt: [...(context.systemPrompt ?? []), systemPrompt[0]!],
		}),
		prepareRequestContext: context => {
			prepared = context;
			return context;
		},
	});
	agent.setBeforeModelCall(() => ({ stop: true }));
	await agent.prompt("Inspect the workspace without making changes.");
	if (!prepared) throw new Error("Agent did not prepare a request before its dispatch gate");
	const { prefix, failure } = await prepareAnthropic(prepared, undefined, true);
	const snapshot: PromptSnapshot = {
		systemPrompt: prepared.systemPrompt ?? [],
		toolSchemas: snapshotTools(prepared.tools ?? []),
		executionToolSchemas: snapshotTools(tools),
		environment: promptEnvironment(cwd, "2026-10-18"),
		environmentPrompt: systemPrompt,
		promptCacheKey: manager.getSessionId(),
		providerPrefix: prefix,
	};
	return { cwd, snapshot, context: prepared, failure, tools };
}

afterEach(async () => {
	for (const session of sessions.splice(0).reverse()) await session.dispose();
	for (const id of registeredIds.splice(0)) AgentRegistry.global().unregister(id);
	for (const auth of authStores.splice(0)) auth.close();
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("preserved provider prefix", () => {
	it("keeps source tool order, descriptions and transformed system blocks byte-identical despite destination discovery changes", async () => {
		const { snapshot, context } = await sourceFixture();
		const destination = await workspace();
		const { systemPrompt } = await buildSystemPrompt({
			cwd: destination,
			contextFiles: [],
			skills: [],
			rules: [],
			includeWorkspaceTree: false,
		});
		const changed: Context = {
			...context,
			systemPrompt,
			tools: snapshot
				.toolSchemas!.toReversed()
				.map(tool => ({ ...tool, description: `${tool.description}\nDestination-only documentation.` })),
		};
		const before = await prepareAnthropic(changed);
		expect(JSON.stringify(before.prefix.fields.tools)).not.toBe(
			JSON.stringify(snapshot.providerPrefix!.fields.tools),
		);
		const after = await prepareAnthropic(preservedRequestPrefix(changed, snapshot), snapshot.providerPrefix);
		expect(JSON.stringify(after.prefix.fields.tools)).toBe(JSON.stringify(snapshot.providerPrefix!.fields.tools));
		expect(JSON.stringify(after.prefix.fields.system)).toBe(JSON.stringify(snapshot.providerPrefix!.fields.system));
	});

	it("executes a real filesystem read but fails explicitly after its actual implementation disappears", async () => {
		const { cwd, snapshot, tools } = await sourceFixture();
		const filename = path.join(cwd, "input.txt");
		await Bun.write(filename, "preserved execution reaches the real filesystem\n");
		const registry = new Map(tools.map(tool => [tool.name, tool]));
		snapshot.executionToolSchemas.find(tool => tool.name === "read")!.description +=
			"\nSource documentation differs from the destination.";
		const read = preservedExecutionTools(snapshot, name => registry.get(name)).find(tool => tool.name === "read")!;
		const result = await read.execute("read-before-removal", { path: filename });
		expect(
			result.content.some(
				part => part.type === "text" && part.text.includes("preserved execution reaches the real filesystem"),
			),
		).toBe(true);
		registry.delete("read");
		await expect(read.execute("read-after-removal", { path: filename })).rejects.toThrow(
			/read not available on .+ after move/,
		);
	});

	it("reports a removed mounted implementation through real command dispatch instead of hiding it behind a generic lookup error", async () => {
		const { snapshot, tools } = await sourceFixture();
		const registry = new Map(tools.map(tool => [tool.name, tool]));
		const state: ToolCommandState = {
			tools: registry,
			mountedNames: new Set(["glob"]),
			builtInNames: new Set(["read", "glob"]),
			isActive: name => name === "read",
			assertAvailable: (name, tool) => assertPreservedExecutionTool(snapshot, name, tool),
		};
		registry.delete("glob");
		const { result } = await dispatchToolCommand(state, "glob", { pattern: "*" }, "removed-device");
		expect(result.isError).toBe(true);
		expect(
			result.content.some(part => part.type === "text" && /glob not available on .+ after move/.test(part.text)),
		).toBe(true);
	});

	it("does not call an incompatible real implementation under an old schema", async () => {
		const { snapshot, tools } = await sourceFixture();
		// Mutate the captured JSON contract, not the running tool or its implementation.
		const incompatible = structuredClone(snapshot);
		incompatible.executionToolSchemas[0]!.parameters = {
			type: "object",
			properties: { incompatible: { type: "string" } },
			required: ["incompatible"],
		};
		const registry = new Map(tools.map(tool => [tool.name, tool]));
		const read = preservedExecutionTools(incompatible, name => registry.get(name))[0]!;
		await expect(read.execute("incompatible", { incompatible: "value" })).rejects.toThrow(
			/not available on .+ after move/,
		);
	});

	it("restores prior date/cwd injections before appending new host truth and never reanchors them after compaction", async () => {
		const source = await sourceFixture();
		const injector = new DateCwdReminderInjector();
		const old = injector.transform(source.context, "2026-10-17", source.cwd);
		const state = injector.snapshot(source.context.messages);
		const resumed = new DateCwdReminderInjector();
		// Resume transports persisted JSON messages, not the live request's executable tools/proxies.
		const copied: Context = { ...source.context, messages: JSON.parse(JSON.stringify(source.context.messages)) };
		resumed.restore(copied.messages, JSON.parse(JSON.stringify(state)));
		const moved = resumed.transform(copied, "2026-10-18", "/destination/workspace");
		expect(JSON.stringify(moved.messages.slice(0, old.messages.length))).toBe(JSON.stringify(old.messages));
		expect(moved.messages.at(-1)?.role).toBe("developer");
		const legacy = new DateCwdReminderInjector();
		legacy.restoreFirstUserReminder(copied.messages, renderDateCwdReminder("2026-10-17", source.cwd));
		const legacyMoved = legacy.transform(copied, "2026-10-18", "/destination/workspace");
		expect(JSON.stringify(legacyMoved.messages.slice(0, old.messages.length))).toBe(JSON.stringify(old.messages));
		const compacted: Context = {
			...copied,
			messages: [{ role: "user", content: "Compacted conversation summary", timestamp: 1 }],
		};
		const restoredAfterCompaction = new DateCwdReminderInjector();
		restoredAfterCompaction.restore(compacted.messages, state);
		const next = restoredAfterCompaction.transform(compacted, "2026-10-18", "/destination/workspace");
		expect(JSON.stringify(next.messages)).not.toContain(source.cwd);
		expect(JSON.stringify(next.messages)).toContain("/destination/workspace");
	});

	it("refuses names-only legacy continuation instead of claiming reconstructed schemas are exact", async () => {
		const cwd = await workspace();
		const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStores.push(auth);
		const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		const manager = SessionManager.inMemory(cwd);
		manager.appendSessionInit({
			systemPrompt: ["Historical source block"],
			task: "Historical task",
			tools: ["read"],
		});
		manager.appendMessage({ role: "user", content: "Historical request", timestamp: 1 });
		await expect(
			createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRegistry: registry,
				settings: Settings.isolated(),
				sessionManager: manager,
				preservePrompt: true,
			}),
		).rejects.toThrow(/requires an effective request schema snapshot/);
	});

	it("rejects a live --prompt-snapshot file that carries no provider request prefix", async () => {
		const cwd = await workspace();
		const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStores.push(auth);
		const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({ role: "user", content: "Historical request", timestamp: 1 });
		const promptSnapshotFile = path.join(cwd, "snapshot.json");
		await Bun.write(promptSnapshotFile, JSON.stringify({ systemPrompt: ["names only"], toolSchemas: [] }));
		await expect(
			createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRegistry: registry,
				settings: Settings.isolated(),
				sessionManager: manager,
				preservePrompt: true,
				promptSnapshotFile,
			}),
		).rejects.toThrow(/is not a captured provider request snapshot/);
		expect(manager.getSessionInit()?.promptSnapshot).toBeUndefined();
	});

	it("refreshes a snapshot-less legacy child normally only when its latest recorded request is known to be over an hour old", () => {
		const manager = SessionManager.inMemory(os.tmpdir());
		manager.appendSessionInit({
			systemPrompt: ["Historical source block"],
			task: "Historical task",
			tools: ["read"],
		});
		manager.appendMessage({ role: "user", content: "Historical request", timestamp: 1 });
		const entries = manager.getEntries();
		const latest = Math.max(...entries.map(entry => Date.parse(entry.timestamp)), 1);
		expect(coldLegacySubagentCanRefresh(entries, latest + 60 * 60 * 1000 + 1)).toBe(true);
		expect(coldLegacySubagentCanRefresh(entries, latest + 60 * 60 * 1000 - 1)).toBe(false);
		expect(coldLegacySubagentCanRefresh([], latest + 2 * 60 * 60 * 1000)).toBe(false);
		const corrupt = entries.map(entry => (entry.type === "message" ? { ...entry, timestamp: "not-a-date" } : entry));
		expect(coldLegacySubagentCanRefresh(corrupt, latest + 2 * 60 * 60 * 1000)).toBe(false);
	});

	it.each([true, false])(
		"cold revival consumes the child's effective snapshot only when preservation is opted in (%p)",
		async preservePrompt => {
			const fixture = await sourceFixture();
			const destination = await workspace();
			const manager = SessionManager.create(fixture.cwd, path.join(fixture.cwd, "sessions"));
			const basePrompt = fixture.snapshot.systemPrompt.slice(0, -1);
			manager.appendSessionInit({
				systemPrompt: basePrompt,
				task: "Inspect workspace",
				tools: fixture.tools.map(tool => tool.name),
				restrictToolNames: true,
				readOnly: true,
				spawns: "",
				resolvedModel: `anthropic/${model.id}`,
			});
			manager.appendPromptSnapshot(fixture.snapshot, `anthropic/${model.id}`);
			manager.appendMessage(fixture.context.messages[0]!);
			manager.appendMessage(fixture.failure);
			const sessionFile = manager.getSessionFile()!;
			await manager.close();
			const auth = await AuthStorage.create(path.join(destination, "auth.db"));
			authStores.push(auth);
			auth.keys.setRuntime("anthropic", "request-preparation-only-never-sent");
			const registry = new ModelRegistry(auth, path.join(destination, "models.yml"));
			const settings = Settings.isolated();
			const { session: parent } = await createAgentSession({
				cwd: destination,
				agentDir: destination,
				modelRegistry: registry,
				model,
				settings,
				sessionManager: SessionManager.inMemory(destination),
				preservePrompt,
				providerPromptCacheKey: "different-parent-key",
				toolNames: ["read"],
				restrictToolNames: true,
				spawns: "",
				enableMCP: false,
				enableIrc: false,
				enableLsp: false,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				rules: [],
				promptTemplates: [],
				slashCommands: [],
			});
			sessions.push(parent);
			const id = `preserve-child-${path.basename(destination)}`;
			const ref = AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: "Main",
				session: null,
				sessionFile,
				status: "parked",
			});
			registeredIds.push(id);
			const factory = createPersistedSubagentReviverFactory({
				session: parent,
				authStorage: auth,
				modelRegistry: registry,
				settings,
				enableLsp: false,
			});
			const revive = await factory(ref);
			if (!revive) throw new Error("Persisted child was unexpectedly transcript-only");
			const child = await revive(ref);
			if (!(child instanceof AgentSession))
				throw new Error("Expected local cold revival for request-boundary inspection");
			sessions.push(child);
			let prepared: Context | undefined;
			child.agent.setBeforeModelCall(context => {
				prepared = context;
				return { stop: true };
			});
			await child.prompt("Continue the inspection.");
			if (!prepared) throw new Error("Revived child never reached its real request preparation boundary");
			expect(JSON.stringify(prepared.systemPrompt)).toBe(
				JSON.stringify(preservePrompt ? fixture.snapshot.systemPrompt : basePrompt),
			);
			if (preservePrompt) {
				expect(JSON.stringify(snapshotTools(prepared.tools ?? []))).toBe(
					JSON.stringify(fixture.snapshot.toolSchemas),
				);
				expect(child.agent.promptCacheKey).toBe(fixture.snapshot.promptCacheKey);
			} else {
				expect(child.agent.promptCacheKey).not.toBe(fixture.snapshot.promptCacheKey);
			}
			expect(child.agent.promptCacheKey).not.toBe(parent.agent.promptCacheKey);
			const persisted = extractSessionInit(child.sessionManager.getEntries());
			expect(persisted?.promptSnapshot?.providerPrefix).toEqual(fixture.snapshot.providerPrefix);
			expect(persisted?.task).toBe("Inspect workspace");
			expect(persisted?.readOnly).toBe(true);
			await child.prompt("Continue without changing the environment.");
			const environmentNotices = child.agent.state.messages.filter(
				message =>
					message.role === "custom" &&
					message.customType === "tool-roster-notice" &&
					typeof message.content === "string" &&
					message.content.includes("[environment changed]"),
			);
			expect(environmentNotices).toHaveLength(preservePrompt ? 1 : 0);
		},
	);
});

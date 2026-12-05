import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	resolveAgentModelSelection,
	resolveModelOverrideWithAuthFallback,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { SessionManager, extractSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { localSession } from "./helpers/local-session";

const sol = "openai-codex/gpt-6.1-sol:medium";
const opus = "anthropic/claude-opus-5-5";
const luna = "openai-codex/gpt-6-luna:medium";

async function sandbox(run: (root: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-role-resolution-"));
	try {
		await run(root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

describe("task role resolution", () => {
	test("keeps project, overlay and runtime ownership distinct even when selectors coincide", async () => {
		await sandbox(async root => {
			const agentDir = path.join(root, "agent");
			const cwd = path.join(root, "project");
			const globalFile = path.join(agentDir, "config.yml");
			const projectFile = path.join(cwd, ".omp", "config.yml");
			const overlayFile = path.join(root, "testing.yml");
			await fs.mkdir(agentDir, { recursive: true });
			await fs.mkdir(path.dirname(projectFile), { recursive: true });
			await fs.writeFile(globalFile, `modelRoles:\n  slow: ${sol}\n`);
			await fs.writeFile(projectFile, `modelRoles:\n  slow: ${opus}\n`);
			await fs.writeFile(overlayFile, `modelRoles:\n  slow: ${luna}\n`);
			const project = await Settings.loadReadOnly({ agentDir, cwd });
			expect(resolveAgentModelSelection({ agentModel: "@slow", settings: project }).patterns).toEqual([opus]);
			expect(project.getModelRoleSourceDescription("slow")).toBe(`project: ${projectFile}`);
			expect(project.overlay({}, { derived: true }).getModelRoleSourceDescription("slow")).toBe(
				`project: ${projectFile}`,
			);

			const overlay = await Settings.loadReadOnly({ agentDir, cwd, configFiles: [overlayFile] });
			expect(resolveAgentModelSelection({ agentModel: "@slow", settings: overlay }).patterns).toEqual([luna]);
			expect(overlay.getModelRoleSourceDescription("slow")).toBe(`overlay: ${overlayFile}`);
			expect((await overlay.cloneForCwd(cwd)).getModelRoleSourceDescription("slow")).toBe(`overlay: ${overlayFile}`);
			const runtime = overlay.overlay({ modelRoles: { slow: luna } });
			expect(runtime.getModelRoleSourceDescription("slow")).toBe("runtime");
			expect(overlay.getModelRoleSourceDescription("slow")).toBe(`overlay: ${overlayFile}`);

			await fs.writeFile(projectFile, "modelRoles:\n  slow: null\n");
			const cleared = await Settings.loadReadOnly({ agentDir, cwd });
			expect(cleared.getModelRole("slow")).toBe(sol);
			expect(cleared.getModelRoleSourceDescription("slow")).toBe(`global: ${globalFile}`);
			// No resolver or source lookup may rewrite the operator's global config.
			expect(await fs.readFile(globalFile, "utf8")).toBe(`modelRoles:\n  slow: ${sol}\n`);
		});
	});

	test.each([
		{ label: "legacy role", modelSource: undefined },
		{ label: "legacy attribution", modelSource: "@slow (global: saved/config.yml): anthropic/claude-sonnet-4-5" },
		{ label: "legacy override", override: "anthropic/claude-sonnet-4-5" },
		{ label: "legacy local model", local: true },
		{ label: "legacy thinking only", thinking: true },
		{ label: "new spawn pin", pin: true },
		{ label: "removed credentials", noAuth: true },
	] as Array<{
		label: string;
		modelSource?: string;
		override?: string;
		local?: boolean;
		thinking?: boolean;
		pin?: boolean;
		noAuth?: boolean;
	}>)("cold revival resolves $label from JSONL", async ({ modelSource, override, local, thinking, pin, noAuth }) => {
		await sandbox(async root => {
			const recorded = "anthropic/claude-sonnet-4-5";
			const settings = Settings.isolated({
				modelRoles: { slow: "anthropic/claude-haiku-4-5:medium" },
				...(override ? { "task.agentModelOverrides": { reviewer: override } } : {}),
				"compaction.enabled": false,
			});
			const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
			// No request is dispatched: these credentials only admit SDK construction.
			if (!noAuth) authStorage.keys.setRuntime("anthropic", "request-preparation-only-never-sent");
			const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"), { settings });
			const model = modelRegistry.find("anthropic", "claude-haiku-4-5");
			if (!model) throw new Error("Missing bundled anthropic/claude-haiku-4-5");
			const manager = SessionManager.create(root, path.join(root, "sessions"));
			// These initial journal records and the absent modelSelection field are
			// the pre-upgrade format, not a synthetic post-upgrade provenance marker.
			manager.appendModelChange(recorded, "default");
			manager.appendThinkingLevelChange("low");
			manager.appendSessionInit({
				systemPrompt: ["Keep the recorded child contract"],
				task: "Saved task",
				tools: ["read"],
				restrictToolNames: true,
				readOnly: true,
				spawns: "",
				agent: "reviewer",
				modelRole: "slow",
				resolvedModel: recorded,
				...(modelSource ? { modelSource } : {}),
				...(pin ? { modelSelection: { kind: "spawn" as const, pattern: recorded } } : {}),
			});
			manager.appendMessage({ role: "user", content: "Saved request", timestamp: Date.now() });
			if (local) manager.appendModelChange(recorded, "temporary");
			if (thinking) manager.appendThinkingLevelChange("high");
			const sessionFile = manager.getSessionFile()!;
			await manager.ensureOnDisk();
			await manager.close();
			const id = `role-revive-${path.basename(root)}`;
			let parent: AgentSession | undefined;
			let child: AgentSession | undefined;
			const previousWorktreeDir = process.env.OMP_WORKTREE_DIR;
			try {
				process.env.OMP_WORKTREE_DIR = path.join(root, "worktrees");
				({ session: parent } = await createAgentSession({
					cwd: root,
					agentDir: root,
					settings,
					model,
					modelRegistry,
					authStorage,
					sessionManager: SessionManager.inMemory(root),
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
				}));
				const ref = AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					parentId: "Main",
					session: null,
					sessionFile,
					status: "parked",
				});
				const factory = createPersistedSubagentReviverFactory({
					session: parent,
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
				});
				const revive = await factory(ref);
				if (!revive) throw new Error("Recorded child unexpectedly became transcript-only");
				if (noAuth) {
					await expect(revive(ref)).rejects.toThrow("credentials");
					return;
				}
				child = localSession(await revive(ref));
				expect(`${child.model?.provider}/${child.model?.id}`).toBe(
					override || local || pin ? recorded : "anthropic/claude-haiku-4-5",
				);
				if (thinking) expect(child.configuredThinkingLevel()).toBe(Effort.High);
				if (!thinking && !override && !local && !pin) expect(child.configuredThinkingLevel()).toBe(Effort.Medium);
				const init = extractSessionInit(child.sessionManager.getEntries());
				expect(init?.modelSource).toBe(modelSource);
				expect(init?.modelRole).toBe("slow");
				expect(init?.resolvedModel).toBe(recorded);
			} finally {
				try {
					await child?.dispose();
					await parent?.dispose();
				} finally {
					AgentRegistry.global().unregister(id);
					if (previousWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
					else process.env.OMP_WORKTREE_DIR = previousWorktreeDir;
					authStorage.close();
				}
			}
		});
	});

	test.each(["requestModel", "settingsOverride", "agentModel"] as const)(
		"treats a literal pin from %s as explicit without borrowing an unrelated role",
		source => {
			const selection = resolveAgentModelSelection({
				[source]: opus,
				settings: Settings.isolated({}),
				activeModelPattern: sol,
			});
			expect(selection).toEqual({ patterns: [opus], role: undefined, explicit: true });
		},
	);

	test.each([undefined, "default", "@default", "*"])(
		"preserves parent inheritance for the unconfigured agent selector %s",
		agentModel => {
			const selection = resolveAgentModelSelection({
				agentModel,
				settings: Settings.isolated({}),
				activeModelPattern: sol,
			});
			expect(selection).toEqual({ patterns: [sol], role: undefined, explicit: false });
		},
	);

	test.each(["unavailable", "disabled"])(
		"refuses an %s role before opening a child or spending on a default provider",
		async reason => {
			await sandbox(async root => {
				const roleSelector = reason === "unavailable" ? "openai-codex/no-such-configured-role-model" : sol;
				const settings = Settings.isolated({
					modelRoles: { slow: roleSelector, default: opus },
					disabledProviders: reason === "disabled" ? ["openai-codex"] : [],
					"task.softRequestBudget": 0,
				});
				const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
				try {
					const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"), { settings });
					const result = await runSubprocess({
						cwd: root,
						agent: {
							name: "slow",
							description: "Configured role",
							systemPrompt: "Reply OK.",
							model: ["@slow"],
							source: "user",
							filePath: "",
							tools: [],
						},
						task: "Reply OK.",
						id: "RoleFailure",
						index: 0,
						modelOverride: [roleSelector],
						modelRole: "slow",
						parentActiveModelPattern: opus,
						modelRegistry,
						authStorage,
						settings,
						artifactsDir: root,
						enableLsp: false,
						enableMCP: false,
						preloadedExtensionPaths: [],
						noContextFiles: true,
						skills: [],
						rules: [],
						maxRuntimeMs: 5000,
					});
					expect(result.exitCode).toBe(1);
					expect(result.error).toContain("Model role @slow (runtime)");
					expect(result.error).toContain("refusing to substitute the parent/default model");
					expect(result.requests).toBe(0);
					expect(result.resolvedModel).toBeUndefined();
					expect(await fs.stat(path.join(root, "RoleFailure.jsonl")).catch(() => null)).toBeNull();
				} finally {
					authStorage.close();
				}
			});
		},
	);

	test("refuses a real failing command-backed credential before substituting another provider", async () => {
		await sandbox(async root => {
			const modelsFile = path.join(root, "models.yml");
			await fs.writeFile(modelsFile, JSON.stringify({ providers: { anthropic: { apiKey: "!false" } } }));
			const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
			try {
				const settings = Settings.isolated({});
				const registry = new ModelRegistry(authStorage, modelsFile, { settings });
				await expect(
					resolveModelOverrideWithAuthFallback([opus], undefined, registry, settings, "FailedCredential", {
						allowParentFallback: false,
					}),
				).rejects.toThrow("has no working provider credentials; refusing to substitute");
			} finally {
				authStorage.close();
			}
		});
	});

	test.each(["unavailable", "credentials"])(
		"refuses a direct pin with %s failure before spending on the parent",
		async reason => {
			await sandbox(async root => {
				const pin = reason === "unavailable" ? "openai-codex/no-such-configured-role-model" : opus;
				const modelsFile = path.join(root, "models.yml");
				await fs.writeFile(modelsFile, JSON.stringify({ providers: { anthropic: { apiKey: "!false" } } }));
				const settings = Settings.isolated({ modelRoles: { default: sol }, "task.softRequestBudget": 0 });
				const selection = resolveAgentModelSelection({ agentModel: pin, settings, activeModelPattern: sol });
				const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
				try {
					const modelRegistry = new ModelRegistry(authStorage, modelsFile, { settings });
					const result = await runSubprocess({
						cwd: root,
						agent: {
							name: "pinned",
							description: "Explicit model",
							systemPrompt: "Reply OK.",
							model: [pin],
							source: "user",
							tools: [],
						},
						task: "Reply OK.",
						id: "PinFailure",
						index: 0,
						modelOverride: selection.patterns,
						modelRole: selection.role,
						modelSelectionExplicit: selection.explicit,
						parentActiveModelPattern: sol,
						modelRegistry,
						authStorage,
						settings,
						artifactsDir: root,
						enableLsp: false,
						enableMCP: false,
						preloadedExtensionPaths: [],
						noContextFiles: true,
						skills: [],
						rules: [],
						maxRuntimeMs: 5000,
					});
					expect(result.exitCode).toBe(1);
					expect(result.error).toContain("refusing to substitute the parent/default model");
					expect(result.requests).toBe(0);
					expect(result.resolvedModel).toBeUndefined();
					expect(await fs.stat(path.join(root, "PinFailure.jsonl")).catch(() => null)).toBeNull();
				} finally {
					authStorage.close();
				}
			});
		},
	);

	test("retains spawn provenance when a real journal is reopened and its request prefix is updated", async () => {
		await sandbox(async root => {
			const modelSource = `@slow (project: ${root}/project/.omp/config.yml): ${opus}`;
			const manager = SessionManager.create(root, root);
			try {
				await manager.ensureOnDisk();
				manager.appendSessionInit({
					systemPrompt: ["Role source regression"],
					task: "No provider request",
					tools: [],
					modelRole: "slow",
					resolvedModel: opus,
					modelSource,
				});
				const sessionFile = manager.getSessionFile()!;
				await manager.flush();
				const loaded = await loadSessionFile(sessionFile);
				expect(extractSessionInit(loaded.entries)?.modelSource).toBe(modelSource);
				const init = extractSessionInit(loaded.entries)!;
				manager.appendSessionInit({ ...init, systemPrompt: ["Updated request prefix"] });
				await manager.flush();
				expect(extractSessionInit((await loadSessionFile(sessionFile)).entries)?.modelSource).toBe(modelSource);
			} finally {
				await manager.close();
			}
		});
	});
});

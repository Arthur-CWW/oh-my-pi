import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	AgentRegistry,
	createAgentSession,
	createTaskWorkspaceLifetimeGetter,
	type CreateAgentSessionOptions,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { writeIsolationOwner } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { revivePersistedSubagent } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import {
	authorizeCliTaskWorkspace,
	bindTaskFactoryAuthority,
	createTaskFactoryAuthority,
	getTaskSourceAuthority,
	getTaskWorkspaceLifetime,
} from "@oh-my-pi/pi-coding-agent/task/source-authority";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { type } from "@oh-my-pi/omptype";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

// Invariants: only the production CLI owner declaration or a live native parent
// proven by the production task factory can confer lifetime. A persisted journal
// alone never proves ownership, and changing the owner's incarnation revokes it.
// All sessions, journals, auth storage, owner markers and model entries are real;
// no prompt, completion, provider refresh or model execution is requested.
describe.skipIf(!hasTmpfs || process.platform !== "linux")(
	"task source factory ownership (requires Linux /dev/shm tmpfs)",
	() => {
		let root: string;
		let previousAgentDir: string;
		let previousAgentDirEnv: string | undefined;
		let previousDistressRootEnv: string | undefined;
		let auth: AuthStorage;
		let registry: ModelRegistry;
		let settings: Settings;
		let model: NonNullable<CreateAgentSessionOptions["model"]>;
		const sessions: AgentSession[] = [];
		const managers: SessionManager[] = [];

		beforeEach(async () => {
			root = fs.mkdtempSync("/dev/shm/omp-task-source-factory-");
			previousAgentDir = getAgentDir();
			previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
			previousDistressRootEnv = process.env.OMP_SESSION_DISTRESS_ROOT;
			setAgentDir(path.join(root, "agent"));
			process.env.OMP_SESSION_DISTRESS_ROOT = path.join(root, "distress");
			auth = await AuthStorage.create(path.join(root, "agent", "auth.db"));
			auth.keys.setRuntime("anthropic", "test-key");
			settings = Settings.isolated({
				"memory.backend": "off",
				"autolearn.enabled": false,
				"compaction.enabled": false,
				includeWorkspaceTree: false,
			});
			registry = new ModelRegistry(auth, path.join(root, "agent", "models.yml"), { settings });
			const bundled = registry
				.getAvailable()
				.find(candidate => candidate.provider === "anthropic" && candidate.id === "claude-sonnet-4-5");
			if (!bundled) throw new Error("Expected bundled authenticated chat model");
			model = bundled;
		});

		afterEach(async () => {
			try {
				for (const session of sessions.splice(0).reverse()) await session.dispose();
				for (const manager of managers.splice(0).reverse()) await manager.close();
				await settings?.flush();
			} finally {
				settings?.cancelPendingSaves();
				auth?.close();
				closeSessionIndex();
				closeModelCache();
				setAgentDir(previousAgentDir);
				if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
				if (previousDistressRootEnv === undefined) delete process.env.OMP_SESSION_DISTRESS_ROOT;
				else process.env.OMP_SESSION_DISTRESS_ROOT = previousDistressRootEnv;
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		async function journal(cwd = path.join(root, "workspace")): Promise<SessionManager> {
			fs.mkdirSync(cwd, { recursive: true });
			const manager = SessionManager.create(cwd, path.join(root, "sessions", crypto.randomUUID()));
			managers.push(manager);
			manager.appendMessage({ role: "user", content: "Retain this native source journal.", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			return manager;
		}

		function file(manager: SessionManager): string {
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected actual persisted journal");
			return sessionFile;
		}

		function nativeOptions(
			manager: SessionManager,
			options: Partial<CreateAgentSessionOptions> & Record<string, unknown> = {},
		): CreateAgentSessionOptions {
			return {
				cwd: manager.getCwd(),
				agentDir: path.join(root, "agent"),
				authStorage: auth,
				modelRegistry: registry,
				sessionManager: manager,
				settings,
				agentRegistry: new AgentRegistry(),
				bindProcessState: false,
				model,
				cacheWarming: "off",
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				systemPrompt: "Preserve real task source ownership without calling a model.",
				contextFiles: [],
				rules: [],
				skills: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: [],
				restrictToolNames: true,
				...options,
			};
		}

		async function native(options: CreateAgentSessionOptions): Promise<AgentSession> {
			const { session } = await createAgentSession(options);
			sessions.push(session);
			return session;
		}

		async function childJournal(parent: SessionManager, cwd = parent.getCwd()): Promise<SessionManager> {
			const sessionFile = path.join(file(parent).slice(0, -6), `${crypto.randomUUID()}.jsonl`);
			fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
			// The same real journal opening and parent lease used by runSubprocess.
			const child = await SessionManager.open(sessionFile, undefined, undefined, {
				initialCwd: cwd,
				parentSession: file(parent),
				suppressBreadcrumb: true,
			});
			managers.push(child);
			child.appendMessage({ role: "user", content: "Actual child checkpoint.", timestamp: Date.now() });
			await child.ensureOnDisk();
			await child.flush();
			return child;
		}

		function factoryOptions(
			parent: AgentSession,
			lifetime?: ExecutorOptions["getParentTaskWorkspaceLifetime"],
		): ExecutorOptions {
			const agent = getBundledAgent("task");
			if (!agent) throw new Error("Expected bundled task agent");
			return {
				cwd: parent.sessionManager.getCwd(),
				agent,
				task: "Retain the native journal.",
				index: 0,
				id: crypto.randomUUID(),
				sessionFile: parent.sessionManager.getSessionFile(),
				persistArtifacts: true,
				keepAlive: true,
				getParentTaskDetachSource: () => parent.getTaskDetachSource(),
				getParentTaskWorkspaceLifetime: lifetime,
			};
		}

		async function retainedRoot(cwd?: string) {
			const manager = await journal(cwd);
			const options = nativeOptions(manager);
			await authorizeCliTaskWorkspace(options, manager);
			const session = await native(options);
			const declaration = getTaskWorkspaceLifetime(options, manager);
			const lifetime = createTaskWorkspaceLifetimeGetter(manager, () => session, options);
			return { manager, session, options, declaration, lifetime };
		}

		async function nativeChild(
			manager: SessionManager,
			options: ExecutorOptions,
			authority = createTaskFactoryAuthority(options, file(manager)),
			sdkOptions: Partial<CreateAgentSessionOptions> = {},
		): Promise<AgentSession> {
			const childOptions = nativeOptions(manager, { taskDepth: 1, ...sdkOptions });
			await bindTaskFactoryAuthority(childOptions, authority, manager);
			return native(childOptions);
		}

		it("propagates sealed factory ownership from a retained CLI root through actual native child and grandchild sessions", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			expect(parent.declaration).toBe("caller-retained");
			expect(parent.session.getTaskWorkspaceLifetime()).toBe("caller-retained");
			const options = factoryOptions(parent.session, parent.lifetime);
			const childSession = await nativeChild(child, options);
			expect(childSession.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: child.getSessionId(),
				sessionFile: file(child),
			});
			expect(childSession.getTaskWorkspaceLifetime()).toBeUndefined();
			const grandchild = await childJournal(child);
			const grandchildSession = await nativeChild(grandchild, factoryOptions(childSession));
			expect(grandchildSession.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: grandchild.getSessionId(),
				sessionFile: file(grandchild),
			});
			expect(grandchildSession.getTaskWorkspaceLifetime()).toBeUndefined();
			const rootAttempt = nativeOptions(child);
			await authorizeCliTaskWorkspace(rootAttempt, child);
			expect(getTaskWorkspaceLifetime(rootAttempt, child)).toBeUndefined();
		});

		it.each(["ordinary", "isolated", "owner-ancestry", "wrong-parent"] as const)(
			"cold-revives %s child with only a live native parent's authority",
			async mode => {
				const parent = await retainedRoot();
				const recordedParent = mode === "wrong-parent" ? await journal() : parent.manager;
				const child = await childJournal(recordedParent, parent.manager.getCwd());
				child.appendSessionInit({
					task: "Retain the native journal.",
					agent: "task",
					systemPrompt: ["Persisted task"],
					tools: [],
					restrictToolNames: true,
					resolvedModel: `${model.provider}/${model.id}`,
					isolated: mode === "isolated" ? true : undefined,
				});
				await child.flush();
				const sessionFile = file(child);
				await child.close();
				if (mode === "owner-ancestry") await writeIsolationOwner(parent.manager.getCwd(), "cold-isolated-owner");
				const id = `cold-${crypto.randomUUID()}`;
				const ref = AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					parentId: parent.session.getAgentId(),
					status: "parked",
					session: null,
					sessionFile,
				});
				const revived = await revivePersistedSubagent(
					{
						id,
						displayName: id,
						parentId: ref.parentId,
						sessionFile,
						taskDepth: 1,
						root: parent.session,
						rootAgentId: parent.session.getAgentId()!,
						costGate: parent.session.costGate,
						asyncJobManager: undefined,
						artifactManager: undefined,
						preparedExtensions: undefined,
						authStorage: auth,
						modelRegistry: registry,
						settings,
						enableLsp: false,
						preservePrompt: false,
						eventBus: undefined,
						subagentEventBus: undefined,
					},
					ref,
				);
				sessions.push(revived);
				expect(revived.getTaskDetachSource().kind).toBe(mode === "ordinary" ? "stable-persisted" : "unleased");
			},
			30_000,
		);

		it.each([
			["old caller-retained scalar", { taskWorkspaceLifetime: "caller-retained" }],
			["old stable source scalar", { taskDetachSourceKind: "stable-persisted" }],
			[
				"forged source authority",
				{
					taskWorkspaceLifetime: "caller-retained",
					taskDetachSourceKind: "stable-persisted",
					taskSourceAuthority: { kind: "stable-persisted", lifetime: "caller-retained" },
				},
			],
		] as const)("keeps raw SDK %s unleased despite a real persistent journal", async (_name, declaration) => {
			const manager = await journal();
			const options = nativeOptions(manager, {
				...declaration,
				...("taskSourceAuthority" in declaration
					? {
							taskSourceAuthority: {
								...declaration.taskSourceAuthority,
								manager,
								sessionId: manager.getSessionId(),
								sessionFile: file(manager),
								cwd: manager.getCwd(),
							},
						}
					: {}),
			});
			const session = await native(options);
			const child = await childJournal(manager);
			const lifetime = createTaskWorkspaceLifetimeGetter(manager, () => session, options);
			expect(getTaskWorkspaceLifetime(options, manager)).toBeUndefined();
			expect(session.getTaskWorkspaceLifetime()).toBeUndefined();
			expect(session.getTaskDetachSource().kind).toBe("unleased");
			expect(createTaskFactoryAuthority(factoryOptions(session, lifetime), file(child))).toBeUndefined();
			const childSession = await nativeChild(child, factoryOptions(session, lifetime));
			expect(childSession.getTaskDetachSource().kind).toBe("unleased");
			expect(childSession.getTaskWorkspaceLifetime()).toBeUndefined();
		});

		it.each(["parent", "task", "isolated", "temporary"] as const)(
			"rejects known %s root provenance even when a trusted host requests retained ownership and SDK scalars declare it",
			async provenance => {
				const ancestor = await journal();
				const manager =
					provenance === "parent"
						? await childJournal(ancestor)
						: provenance === "temporary"
							? SessionManager.inMemory(ancestor.getCwd())
							: await journal();
				if (provenance === "temporary") managers.push(manager);
				if (provenance === "task" || provenance === "isolated") {
					manager.appendSessionInit({
						systemPrompt: ["Actual persisted task revival contract"],
						task: "Work owned by the task lifecycle",
						tools: [],
						agent: "task",
						...(provenance === "isolated" ? { isolated: true } : {}),
					});
					await manager.flush();
				}
				const options = nativeOptions(manager, {
					taskWorkspaceLifetime: "caller-retained",
					taskDetachSourceKind: "stable-persisted",
				});
				await authorizeCliTaskWorkspace(options, manager);
				const session = await native(options);
				const lifetime = createTaskWorkspaceLifetimeGetter(manager, () => session, options);
				expect(getTaskWorkspaceLifetime(options, manager)).toBeUndefined();
				expect(session.getTaskWorkspaceLifetime()).toBeUndefined();
				expect(session.getTaskDetachSource().kind).toBe("unleased");
				const child = await childJournal(ancestor);
				expect(createTaskFactoryAuthority(factoryOptions(session, lifetime), file(child))).toBeUndefined();
				expect((await nativeChild(child, factoryOptions(session, lifetime))).getTaskDetachSource().kind).toBe(
					"unleased",
				);
			},
		);

		it("rejects an actual isolation owner in canonical cwd ancestry even when SDK declarations claim retained ownership", async () => {
			const sandbox = path.join(root, "sandbox");
			fs.mkdirSync(path.join(sandbox, "m", "nested"), { recursive: true });
			await writeIsolationOwner(sandbox, "ancestor-owned-task");
			const alias = path.join(root, "workspace-alias");
			fs.symlinkSync(path.join(sandbox, "m", "nested"), alias, "dir");
			const manager = await journal(alias);
			const options = nativeOptions(manager, {
				taskWorkspaceLifetime: "caller-retained",
				taskDetachSourceKind: "stable-persisted",
			});
			await authorizeCliTaskWorkspace(options, manager);
			const session = await native(options);
			const lifetime = createTaskWorkspaceLifetimeGetter(manager, () => session, options);
			const child = await childJournal(manager);
			expect(getTaskWorkspaceLifetime(options, manager)).toBeUndefined();
			expect(session.getTaskDetachSource().kind).toBe("unleased");
			expect((await nativeChild(child, factoryOptions(session, lifetime))).getTaskDetachSource().kind).toBe(
				"unleased",
			);
		});

		it("does not let a nonisolated descendant erase an ancestor's actual isolation ownership", async () => {
			const parent = await retainedRoot();
			const isolatedCwd = path.join(root, "isolated", "m");
			fs.mkdirSync(isolatedCwd, { recursive: true });
			await writeIsolationOwner(path.dirname(isolatedCwd), "isolated-child");
			const child = await childJournal(parent.manager, isolatedCwd);
			// Even an otherwise eligible factory lease cannot override the actual
			// canonical workspace marker at healthy SDK construction.
			const childSession = await nativeChild(child, factoryOptions(parent.session, parent.lifetime));
			expect(childSession.getTaskDetachSource().kind).toBe("unleased");
			const grandchild = await childJournal(child);
			expect((await nativeChild(grandchild, factoryOptions(childSession))).getTaskDetachSource().kind).toBe(
				"unleased",
			);
		});

		it("refuses temporary artifacts, absent child journals and one-shot lifecycle cleanup despite a valid root owner", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const options = factoryOptions(parent.session, parent.lifetime);
			const temporary = SessionManager.inMemory(parent.manager.getCwd());
			managers.push(temporary);
			expect(createTaskFactoryAuthority({ ...options, persistArtifacts: false }, file(child))).toBeUndefined();
			expect(
				createTaskFactoryAuthority({ ...options, sessionFile: temporary.getSessionFile() }, file(child)),
			).toBeUndefined();
			expect(createTaskFactoryAuthority(options, temporary.getSessionFile() ?? null)).toBeUndefined();
			expect(createTaskFactoryAuthority({ ...options, keepAlive: false }, file(child))).toBeUndefined();
			expect((await nativeChild(child, { ...options, persistArtifacts: false })).getTaskDetachSource().kind).toBe(
				"unleased",
			);
			expect((await nativeChild(child, { ...options, keepAlive: false })).getTaskDetachSource().kind).toBe(
				"unleased",
			);
		});

		it("does not transfer root or child authority by copying option fields or a visible token onto raw SDK options", async () => {
			const parent = await retainedRoot();
			const copiedRoot = { ...parent.options };
			const copiedSession = await native(copiedRoot);
			const copiedLifetime = createTaskWorkspaceLifetimeGetter(parent.manager, () => copiedSession, copiedRoot);
			const child = await childJournal(parent.manager);
			expect(createTaskFactoryAuthority(factoryOptions(copiedSession, copiedLifetime), file(child))).toBeUndefined();
			const childOptions = nativeOptions(child, { taskDepth: 1 });
			await bindTaskFactoryAuthority(
				childOptions,
				createTaskFactoryAuthority(factoryOptions(parent.session, parent.lifetime), file(child)),
				child,
			);
			const token = getTaskSourceAuthority(childOptions, child);
			const copiedChild = await native({ ...childOptions, taskSourceAuthority: token } as CreateAgentSessionOptions);
			expect(copiedChild.getTaskDetachSource().kind).toBe("unleased");
		});

		it("rebinds a genuine warm factory lease only through the exact parked SDK ref without admitting the old manager token", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const options = factoryOptions(parent.session, parent.lifetime);
			const authority = createTaskFactoryAuthority(options, file(child));
			const agentRegistry = new AgentRegistry();
			const agentId = `warm-child-${crypto.randomUUID()}`;
			const childOptions = nativeOptions(child, { taskDepth: 1, agentRegistry, agentId, expectedAgentRef: null });
			await bindTaskFactoryAuthority(childOptions, authority, child);
			const original = await native(childOptions);
			const ref = agentRegistry.get(agentId);
			if (!ref || ref.session !== original) throw new Error("Expected actual SDK child ref");
			expect(original.getTaskDetachSource().kind).toBe("stable-persisted");
			const originalToken = getTaskSourceAuthority(childOptions, child);
			expect(originalToken).toBeDefined();
			expect(agentRegistry.setStatus(agentId, "parked", ref)).toBe(true);
			expect(agentRegistry.detachSession(agentId, original)).toBe(true);
			await original.dispose();
			expect(agentRegistry.get(agentId)).toBe(ref);
			// Warm revival reuses the captured actual lease, not subsequently
			// modified executor options or a newly inferred journal shape.
			options.persistArtifacts = false;
			options.keepAlive = false;
			expect(createTaskFactoryAuthority(options, file(child))).toBeUndefined();
			const reopened = await SessionManager.open(file(child));
			managers.push(reopened);
			const replay = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["No provider calls"], tools: [] } }),
				sessionManager: reopened,
				settings,
				modelRegistry: registry,
				memoryEnabled: false,
				agentKind: "sub",
				taskSourceAuthority: originalToken,
			});
			sessions.push(replay);
			expect(replay.getTaskDetachSource().kind).toBe("unleased");
			const revived = await nativeChild(reopened, options, authority, {
				agentRegistry,
				agentId,
				expectedAgentRef: ref,
			});
			expect(revived.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: reopened.getSessionId(),
				sessionFile: file(reopened),
			});
		});

		it("recovers an existing grandchild lease after authentic same-ref parent warm revival and rejects replaced incarnations", async () => {
			const parent = await retainedRoot();
			const agentRegistry = new AgentRegistry();
			const child = await childJournal(parent.manager);
			const childId = `warm-parent-${crypto.randomUUID()}`;
			const childFactory = factoryOptions(parent.session, parent.lifetime);
			const childAuthority = createTaskFactoryAuthority(childFactory, file(child));
			expect(childAuthority).toBeDefined();
			const c1 = await nativeChild(child, childFactory, childAuthority, {
				agentRegistry,
				agentId: childId,
				expectedAgentRef: null,
			});
			const childRef = agentRegistry.get(childId);
			if (!childRef || childRef.session !== c1) throw new Error("Expected actual SDK child ref");
			const cachedChildSource = c1.getTaskDetachSource();
			expect(cachedChildSource.kind).toBe("stable-persisted");
			const grandchild = await childJournal(child);
			const grandchildId = `warm-grandchild-${crypto.randomUUID()}`;
			const grandchildFactory = factoryOptions(c1);
			const grandchildAuthority = createTaskFactoryAuthority(grandchildFactory, file(grandchild));
			expect(grandchildAuthority).toBeDefined();
			const g1 = await nativeChild(grandchild, grandchildFactory, grandchildAuthority, {
				agentRegistry,
				agentId: grandchildId,
				expectedAgentRef: null,
			});
			const grandchildRef = agentRegistry.get(grandchildId);
			if (!grandchildRef || grandchildRef.session !== g1) throw new Error("Expected actual SDK grandchild ref");
			expect(g1.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: grandchild.getSessionId(),
				sessionFile: file(grandchild),
			});
			const cachedFactory = { ...grandchildFactory, getParentTaskDetachSource: () => cachedChildSource };
			const freshGrandchild = await childJournal(child);
			expect(agentRegistry.setStatus(childId, "parked", childRef)).toBe(true);
			expect(agentRegistry.detachSession(childId, c1)).toBe(true);
			await c1.dispose();
			expect(agentRegistry.get(childId)).toBe(childRef);
			expect(g1.getTaskDetachSource().kind).toBe("unleased");
			expect(c1.getTaskDetachSource().kind).toBe("unleased");
			expect(createTaskFactoryAuthority(cachedFactory, file(freshGrandchild))).toBeUndefined();

			const reopenedChild = await SessionManager.open(file(child));
			managers.push(reopenedChild);
			const c2 = await nativeChild(reopenedChild, childFactory, childAuthority, {
				agentRegistry,
				agentId: childId,
				expectedAgentRef: childRef,
			});
			expect(agentRegistry.get(childId)).toBe(childRef);
			expect(childRef.session).toBe(c2);
			// The existing descendant must observe the SDK publication directly;
			// reading C2 first would hide the disposed-C1 callback regression.
			expect(g1.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: grandchild.getSessionId(),
				sessionFile: file(grandchild),
			});
			expect(c2.getTaskDetachSource().kind).toBe("stable-persisted");
			expect(c1.getTaskDetachSource().kind).toBe("unleased");
			expect(createTaskFactoryAuthority(cachedFactory, file(freshGrandchild))).toBeUndefined();
			expect(createTaskFactoryAuthority(grandchildFactory, file(freshGrandchild))).toBeUndefined();

			expect(agentRegistry.setStatus(grandchildId, "parked", grandchildRef)).toBe(true);
			expect(agentRegistry.detachSession(grandchildId, g1)).toBe(true);
			await g1.dispose();
			const reopenedGrandchild = await SessionManager.open(file(grandchild));
			managers.push(reopenedGrandchild);
			const g2 = await nativeChild(reopenedGrandchild, grandchildFactory, grandchildAuthority, {
				agentRegistry,
				agentId: grandchildId,
				expectedAgentRef: grandchildRef,
			});
			expect(agentRegistry.get(grandchildId)).toBe(grandchildRef);
			expect(grandchildRef.session).toBe(g2);
			expect(g2.getTaskDetachSource()).toMatchObject({
				kind: "stable-persisted",
				sessionId: grandchild.getSessionId(),
				sessionFile: file(grandchild),
			});

			expect(agentRegistry.setStatus(childId, "parked", childRef)).toBe(true);
			expect(agentRegistry.detachSession(childId, c2)).toBe(true);
			await c2.dispose();
			const replacement = await native(
				nativeOptions(reopenedChild, {
					taskDepth: 1,
					agentRegistry,
					agentId: childId,
				}),
			);
			const replacementRef = agentRegistry.get(childId);
			if (!replacementRef || replacementRef === childRef) throw new Error("Expected unrelated same-name SDK ref");
			expect(replacement.getTaskDetachSource().kind).toBe("unleased");
			expect(g2.getTaskDetachSource().kind).toBe("unleased");
			await expect(
				nativeChild(reopenedChild, childFactory, childAuthority, {
					agentRegistry,
					agentId: childId,
					expectedAgentRef: childRef,
				}),
			).rejects.toThrow("already owned by another session generation");
			expect(agentRegistry.get(childId)).toBe(replacementRef);
			expect(replacementRef.session).toBe(replacement);
			expect(agentRegistry.setStatus(childId, "parked", replacementRef)).toBe(true);
			expect(agentRegistry.detachSession(childId, replacement)).toBe(true);
			await replacement.dispose();
			const unrelatedWarm = await nativeChild(reopenedChild, childFactory, childAuthority, {
				agentRegistry,
				agentId: childId,
				expectedAgentRef: replacementRef,
			});
			expect(unrelatedWarm.getTaskDetachSource().kind).toBe("unleased");
			expect(g2.getTaskDetachSource().kind).toBe("unleased");
		});

		it.each(["session ID", "cwd"] as const)(
			"refuses a sealed warm token when the exact reopened journal path has incompatible %s",
			async mismatch => {
				const parent = await retainedRoot();
				const childCwd = path.join(root, "child-workspace");
				fs.mkdirSync(childCwd, { mode: 0o700 });
				const child = await childJournal(parent.manager, childCwd);
				const childFactory = { ...factoryOptions(parent.session, parent.lifetime), cwd: childCwd };
				const authority = createTaskFactoryAuthority(childFactory, file(child));
				const agentRegistry = new AgentRegistry();
				const agentId = `incompatible-warm-${crypto.randomUUID()}`;
				const original = await nativeChild(child, childFactory, authority, {
					agentRegistry,
					agentId,
					expectedAgentRef: null,
				});
				const ref = agentRegistry.get(agentId);
				if (!ref || ref.session !== original) throw new Error("Expected actual SDK child ref");
				expect(original.getTaskDetachSource().kind).toBe("stable-persisted");
				expect(agentRegistry.setStatus(agentId, "parked", ref)).toBe(true);
				expect(agentRegistry.detachSession(agentId, original)).toBe(true);
				await original.dispose();
				await child.close();
				const sourceFile = file(child);
				const originalJournal = fs.readFileSync(sourceFile);
				const sourceCwd = child.getCwd();
				const heldCwd = `${sourceCwd}.held`;
				const fallbackCwd = path.join(root, "incompatible-workspace");
				fs.mkdirSync(fallbackCwd, { recursive: true });
				if (mismatch === "session ID") {
					// Replace the parked checkpoint with a different real journal, not
					// a fabricated header, while keeping the factory's exact file path.
					const incompatible = await childJournal(parent.manager, sourceCwd);
					await incompatible.close();
					fs.copyFileSync(file(incompatible), sourceFile);
				} else {
					// A real missing cwd forces SessionManager.open to adopt the launch
					// fallback while retaining the original session ID and file path.
					fs.renameSync(sourceCwd, heldCwd);
				}
				try {
					const reopened = await SessionManager.open(sourceFile, undefined, undefined, {
						initialCwd: fallbackCwd,
					});
					managers.push(reopened);
					expect(file(reopened)).toBe(sourceFile);
					if (mismatch === "session ID") {
						expect(reopened.getSessionId()).not.toBe(child.getSessionId());
						expect(reopened.getCwd()).toBe(sourceCwd);
					} else {
						expect(reopened.getSessionId()).toBe(child.getSessionId());
						expect(reopened.getCwd()).toBe(fallbackCwd);
					}
					const options = nativeOptions(reopened, { taskDepth: 1, agentRegistry, agentId, expectedAgentRef: ref });
					await bindTaskFactoryAuthority(options, authority, reopened);
					expect(getTaskSourceAuthority(options, reopened)).toBeUndefined();
					const rejected = await native(options);
					expect(rejected.getTaskDetachSource().kind).toBe("unleased");
					expect(agentRegistry.setStatus(agentId, "parked", ref)).toBe(true);
					expect(agentRegistry.detachSession(agentId, rejected)).toBe(true);
					await rejected.dispose();
					await reopened.close();
				} finally {
					if (mismatch === "session ID") fs.writeFileSync(sourceFile, originalJournal);
					else fs.renameSync(heldCwd, sourceCwd);
				}
			},
		);

		it("revokes retained ownership after the real parent manager changes journals even if the caller updates its lease", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const options = factoryOptions(parent.session, parent.lifetime);
			expect(createTaskFactoryAuthority(options, file(child))).toBeDefined();
			expect(parent.session.getTaskWorkspaceLifetime()).toBe("caller-retained");
			await parent.manager.newSession();
			await parent.manager.flush();
			expect(parent.session.getTaskWorkspaceLifetime()).toBeUndefined();
			expect(createTaskFactoryAuthority(options, file(child))).toBeUndefined();
			expect(
				createTaskFactoryAuthority({ ...options, sessionFile: file(parent.manager) }, file(child)),
			).toBeUndefined();
		});

		it("revokes retained ownership when the actual native root is disposed", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const options = factoryOptions(parent.session, parent.lifetime);
			expect(createTaskFactoryAuthority(options, file(child))).toBeDefined();
			expect(parent.session.getTaskWorkspaceLifetime()).toBe("caller-retained");
			await parent.session.dispose();
			expect(parent.session.getTaskWorkspaceLifetime()).toBeUndefined();
			expect(createTaskFactoryAuthority(options, file(child))).toBeUndefined();
		});

		it("refuses forged positive factory parent callbacks even when they name a real retained native journal", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const forgedOptions: ExecutorOptions = {
				...factoryOptions(parent.session, parent.lifetime),
				getParentTaskDetachSource: () => ({
					kind: "stable-persisted",
					sessionId: parent.manager.getSessionId(),
					sessionFile: file(parent.manager),
				}),
				getParentTaskWorkspaceLifetime: () => "caller-retained",
			};
			expect(createTaskFactoryAuthority(forgedOptions, file(child))).toBeUndefined();
			expect((await nativeChild(child, forgedOptions)).getTaskDetachSource().kind).toBe("unleased");
		});

		it("revokes a cached authentic native parent read after disposal even when a caller replays its retained scalar", async () => {
			const parent = await retainedRoot();
			const child = await childJournal(parent.manager);
			const authenticRead = parent.session.getTaskDetachSource();
			const replayOptions: ExecutorOptions = {
				...factoryOptions(parent.session, parent.lifetime),
				getParentTaskDetachSource: () => authenticRead,
				getParentTaskWorkspaceLifetime: () => "caller-retained",
			};
			expect(createTaskFactoryAuthority(replayOptions, file(child))).toBeDefined();
			await parent.session.dispose();
			expect(createTaskFactoryAuthority(replayOptions, file(child))).toBeUndefined();
			expect((await nativeChild(child, replayOptions)).getTaskDetachSource().kind).toBe("unleased");
		});

		async function ownedNativeChild(options: Partial<CreateAgentSessionOptions> = {}) {
			const parent = await retainedRoot();
			const manager = await childJournal(parent.manager);
			const id = `held-native-${crypto.randomUUID()}`;
			const childOptions = nativeOptions(manager, {
				...options,
				taskDepth: 1,
				agentId: id,
				agentRegistry: AgentRegistry.global(),
			});
			await bindTaskFactoryAuthority(
				childOptions,
				createTaskFactoryAuthority(factoryOptions(parent.session, parent.lifetime), file(manager)),
				manager,
			);
			const session = await native(childOptions);
			const ref = AgentRegistry.global().get(id);
			if (!ref || ref.session !== session) throw new Error("Expected SDK-owned native child registration");
			return { manager, session, id, ref };
		}

		it("retains SDK registration and the exact source identity after failed detach so structural changes cannot strand its retry", async () => {
			const { manager, session, id, ref } = await ownedNativeChild();
			const sessionId = session.sessionId;
			const sourceFile = file(manager);
			const sourceCwd = manager.getCwd();
			const spoolRoot = path.join(root, "held-spool");
			fs.mkdirSync(spoolRoot, { mode: 0o700 });
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot });
			manager.appendCustomEntry("held-native-tail", {
				text: "The original native tail must survive refused identity changes.",
			});
			const entries = structuredClone(manager.getEntries());
			const leaf = manager.getLeafId();
			if (!leaf) throw new Error("Expected real native source leaf");
			const sessionsDir = path.dirname(sourceFile);
			const held = `${sessionsDir}.held`;
			fs.renameSync(sessionsDir, held);
			fs.writeFileSync(sessionsDir, "Real ENOTDIR obstruction for native publication");
			try {
				const started = performance.now();
				await expect(session.prepareTaskDetach(() => {})).rejects.toMatchObject({ code: "pending-durability" });
				expect(performance.now() - started).toBeLessThanOrEqual(1500);
				await expect(session.dispose()).rejects.toMatchObject({ code: "pending-durability" });
				expect(AgentRegistry.global().get(id)).toBe(ref);
				expect(session.isDisposed).toBe(false);
				const changes = [
					() => session.newSession(),
					() => session.fork(),
					() => session.switchSession(sourceFile),
					() => session.branch(leaf),
					() => session.navigateTree(leaf),
				];
				for (const change of changes) {
					const admittedAt = performance.now();
					await expect(change()).rejects.toMatchObject({ code: "pending-durability" });
					expect(performance.now() - admittedAt).toBeLessThanOrEqual(1500);
					expect(session.sessionId).toBe(sessionId);
					expect(file(manager)).toBe(sourceFile);
					expect(manager.getCwd()).toBe(sourceCwd);
					expect(manager.getLeafId()).toBe(leaf);
					expect(manager.getEntries()).toEqual(entries);
					expect(session.getTaskDetachSource().kind).toBe("stable-persisted");
				}
			} finally {
				fs.unlinkSync(sessionsDir);
				fs.renameSync(held, sessionsDir);
				if (session.hasPendingTaskDetach) await session.prepareTaskDetach(() => {});
			}
			expect(session.hasPendingTaskDetach).toBe(false);
			expect(fs.readFileSync(sourceFile, "utf8")).toContain(
				"The original native tail must survive refused identity changes.",
			);
			await session.dispose();
			expect(AgentRegistry.global().get(id)).toBeUndefined();
		}, 30_000);

		it("preserves SDK credential listeners and live tool resources on response refusal and releases them only on actual teardown", async () => {
			let extension: ExtensionAPI | undefined;
			let shutdowns = 0;
			const { session, manager, id, ref } = await ownedNativeChild({
				restrictToolNames: false,
				extensions: [
					api => {
						extension = api;
						api.on("session_shutdown", () => {
							shutdowns++;
						});
					},
				],
			});
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			const api = extension;
			if (!api) throw new Error("Expected the real SDK extension API");
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "auth") notices.push(event.message);
			});
			const release = session.acquireControlResponseHold();
			try {
				await expect(session.dispose()).rejects.toMatchObject({ code: "pending-response" });
				expect(AgentRegistry.global().get(id)).toBe(ref);
				expect(session.isDisposed).toBe(false);
				// Disable an isolated stored account directly: no refresh or provider call.
				await auth.credentials.set("anthropic", [
					{
						type: "oauth",
						access: "unused-local-record",
						refresh: "unused-local-record",
						expires: 0,
						email: "held-native@example.test",
					},
				]);
				const [account] = auth.credentials.list("anthropic");
				if (!account) throw new Error("Expected actual isolated credential row");
				await auth.credentials.disable(account.id, "Local test account retirement");
				expect(notices).toHaveLength(1);
				// This late registration depends on the SDK resource callback's live
				// onToolRegistered subscription, not just the extension's own tool map.
				api.registerTool({
					name: "inspect_held_native_journal",
					label: "Inspect held journal",
					description: "Read this retained native session journal.",
					parameters: type({}),
					execute: async () => ({
						content: [{ type: "text", text: await fs.promises.readFile(file(manager), "utf8") }],
						details: {},
					}),
				});
				await api.setActiveTools(["inspect_held_native_journal"]);
				expect(session.getEnabledToolNames()).toContain("inspect_held_native_journal");
				expect(shutdowns).toBe(0);
			} finally {
				release();
			}
			await session.dispose();
			await session.dispose();
			expect(shutdowns).toBe(1);
			expect(AgentRegistry.global().get(id)).toBeUndefined();
		}, 30_000);
	},
);

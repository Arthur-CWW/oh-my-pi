import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { unlinkSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { bindPreparedExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

interface SessionFixture {
	session: AgentSession;
	manager: SessionManager;
	auth: AuthStorage;
	shutdownEntered: Promise<void>;
	expectedDisposalFailure?: boolean;
}

const fixtures: SessionFixture[] = [];
const pendingGates: Array<() => void> = [];
let caseRoot: TempDir;
let originalAgentDir: string;

async function makeSession(onShutdown?: () => Promise<void>): Promise<SessionFixture> {
	const cwd = caseRoot.path();
	const manager = SessionManager.create(cwd, path.join(cwd, Bun.randomUUIDv7()));
	await manager.ensureOnDisk();
	const auth = await AuthStorage.create(":memory:");
	const modelRegistry = new ModelRegistry(auth);
	const settings = Settings.isolated();
	const entered = Promise.withResolvers<void>();
	const loaded = onShutdown
		? await bindPreparedExtensions(
				[
					{
						path: import.meta.path,
						resolvedPath: import.meta.path,
						sourcePath: import.meta.path,
						error: null,
						factory: pi => {
							pi.on("session_shutdown", async () => {
								entered.resolve();
								await onShutdown();
							});
						},
					},
				],
				cwd,
			)
		: undefined;
	const session = new AgentSession({
		agent: new Agent({ initialState: { systemPrompt: ["Lifecycle resources"], tools: [] }, convertToLlm }),
		sessionManager: manager,
		settings,
		modelRegistry,
		agentId: Bun.randomUUIDv7(),
		agentKind: "sub",
		extensionRunner: loaded
			? new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, manager, modelRegistry)
			: undefined,
	});
	const fixture = { session, manager, auth, shutdownEntered: entered.promise };
	fixtures.push(fixture);
	return fixture;
}

async function makeJournalAt(file: string, source?: string): Promise<void> {
	let seed: SessionManager | undefined;
	if (!source) {
		seed = SessionManager.create(caseRoot.path(), path.join(caseRoot.path(), Bun.randomUUIDv7()));
		await seed.ensureOnDisk();
		source = seed.getSessionFile()!;
	}
	try {
		const journal = await SessionManager.forkFrom(source, caseRoot.path(), path.dirname(file), undefined, {
			sessionFile: file,
			copyArtifacts: false,
		});
		try {
			journal.appendSessionInit({ systemPrompt: ["Lifecycle replay"], task: "work", tools: [] });
			await journal.ensureOnDisk();
			await journal.flush();
		} finally {
			await journal.close();
		}
	} finally {
		await seed?.close();
	}
}

async function makeWrappedSession(id: string, file: string): Promise<SessionFixture> {
	const manager = await SessionManager.open(file);
	const auth = await AuthStorage.create(":memory:");
	const entered = Promise.withResolvers<void>();
	const created = await createAgentSession({
		cwd: caseRoot.path(),
		agentDir: caseRoot.path(),
		sessionManager: manager,
		authStorage: auth,
		model: getBundledModel("openai", "gpt-4o"),
		modelRegistry: new ModelRegistry(auth),
		settings: Settings.isolated({ "providers.cacheWarming": "off", "compaction.enabled": false }),
		agentId: id,
		parentTaskPrefix: id,
		taskDepth: 1,
		extensions: [
			pi => {
				pi.on("session_shutdown", () => entered.resolve());
			},
		],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		toolNames: [],
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		preloadedCustomToolPaths: [],
	});
	const fixture = { session: created.session, manager, auth, shutdownEntered: entered.promise };
	fixtures.push(fixture);
	return fixture;
}

interface SessionStub {
	session: AgentSession;
	disposeCalls: () => number;
}

/** Minimal session: the lifecycle manager only ever calls dispose() on it. */
function makeSessionStub(dispose?: () => Promise<void>): SessionStub {
	let calls = 0;
	const stub = {
		getPendingTaskDetach: async () => false,
		reserveLifecycleAdmission: async () => 1,
		assertLifecycleAdmission: async () => {},
		finishLifecycleAdmission: async () => {},
		dispose: async () => {
			calls++;
			await dispose?.();
		},
	};
	return { session: stub as unknown as AgentSession, disposeCalls: () => calls };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	const gate = Promise.withResolvers<void>();
	pendingGates.push(gate.resolve);
	return { promise: gate.promise, resolve: gate.resolve };
}

async function until(check: () => boolean): Promise<void> {
	const deadline = performance.now() + 5_000;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error("Lifecycle transition did not settle");
		await Bun.sleep(5);
	}
}

const TTL = 20;

describe("AgentLifecycleManager", () => {
	let registry: AgentRegistryApi;
	let lifecycle: AgentLifecycleApi;

	beforeEach(() => {
		caseRoot = TempDir.createSync("@omp-lifecycle-real-");
		originalAgentDir = getAgentDir();
		setAgentDir(caseRoot.path());
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registry = AgentRegistry.global();
		lifecycle = AgentLifecycleManager.global();
	});
	afterEach(async () => {
		for (const resolve of pendingGates.splice(0)) resolve();
		try {
			await lifecycle.dispose(Date.now() + 5_000);
			for (const fixture of fixtures.splice(0)) {
				try {
					await fixture.session.dispose();
				} catch (error) {
					if (!fixture.expectedDisposalFailure) throw error;
				} finally {
					await fixture.manager.close();
					fixture.auth.close();
				}
			}
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			closeSessionIndex();
			setAgentDir(originalAgentDir);
			caseRoot[Symbol.dispose]();
		}
	});

	function registerIdleSub(
		id: string,
		session: AgentSession | null,
		sessionFile: string | null = path.join(caseRoot.path(), `${id}.jsonl`),
	) {
		return registry.register({ id, displayName: "task", kind: "sub", session, sessionFile, status: "idle" });
	}

	it("registerIfAvailable never replaces a collision and reuses only the exact expected ref", async () => {
		const parked = registerIdleSub("generation-Sub", null);
		registry.setStatus("generation-Sub", "parked", parked);
		const next = {
			id: "generation-Sub",
			displayName: "replacement",
			kind: "sub" as const,
			session: null,
			status: "running" as const,
		};

		expect(registry.registerIfAvailable(next, null)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBe(parked);
		expect(registry.registerIfAvailable(next, parked)).toBe(parked);
		expect(registry.get("generation-Sub")).toBe(parked);

		registry.setStatus("generation-Sub", "aborted", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		const staleSession = (await makeSession()).session;
		expect(registry.attachSession("generation-Sub", staleSession, undefined, parked)).toBe(false);
		expect(registry.setStatus("generation-Sub", "idle", parked)).toBe(false);
		expect(registry.get("generation-Sub")).toMatchObject({ status: "aborted", session: null });

		registry.unregister("generation-Sub", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBeUndefined();
	});

	it("global() rebinds to the current registry after a lone AgentRegistry reset so release still emits aborted", async () => {
		// A prior test file constructed the lifecycle global against registry A,
		// then reset only the registry — the global is now registry B. The stranded
		// manager (issue #11432) would run the terminal transition on the dead A
		// while consumers subscribe to B, so status_changed never arrives.
		const staleManager = lifecycle;
		AgentRegistry.resetGlobalForTests();
		const rebound = AgentLifecycleManager.global();
		expect(rebound).not.toBe(staleManager);

		const current = AgentRegistry.global();
		const ref = current.register({
			id: "Remote-Killed-Sub",
			displayName: "remote kill",
			kind: "sub",
			session: (await makeSession()).session,
			sessionFile: null,
			status: "running",
		});
		const killed = deferred();
		const unsubscribe = current.onChange(event => {
			if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted") killed.resolve();
		});
		try {
			await rebound.release("Remote-Killed-Sub", ref, { tombstone: true });
			await killed.promise;
			expect(current.get("Remote-Killed-Sub")).toMatchObject({ status: "aborted", session: null });
		} finally {
			unsubscribe();
		}
	});

	it("adopt arms the TTL: an idle agent is parked — session disposed, ref + sessionFile retained", async () => {
		const stub = await makeSession();
		registerIdleSub("1-Sub", stub.session, "/tmp/1-Sub.jsonl");
		lifecycle.adopt("1-Sub", { idleTtlMs: TTL });

		await until(() => registry.get("1-Sub")?.status === "parked" && stub.session.isDisposed);

		const ref = registry.get("1-Sub");
		expect(stub.session.isDisposed).toBe(true);
		expect(ref?.status).toBe("parked");
		expect(ref?.session).toBeNull();
		expect(ref?.sessionFile).toBe("/tmp/1-Sub.jsonl");
		expect(lifecycle.has("1-Sub")).toBe(true);
	});

	it("running disarms the timer; returning to idle re-arms a fresh TTL", async () => {
		const stub = await makeSession();
		registerIdleSub("2-Sub", stub.session);
		lifecycle.adopt("2-Sub", { idleTtlMs: TTL });
		registry.setStatus("2-Sub", "running");

		await Bun.sleep(TTL * 10);
		expect(registry.get("2-Sub")?.status).toBe("running");
		expect(registry.get("2-Sub")?.session).toBe(stub.session);
		expect(stub.session.isDisposed).toBe(false);

		registry.setStatus("2-Sub", "idle");
		await until(() => registry.get("2-Sub")?.status === "parked" && stub.session.isDisposed);
		expect(registry.get("2-Sub")?.status).toBe("parked");
		expect(stub.session.isDisposed).toBe(true);
	});

	it("ensureLive revives a parked agent through its reviver and flips it back to idle", async () => {
		const revived = await makeSession();
		registry.register({
			id: "3-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/3-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("3-Sub", { idleTtlMs: 0, revive: async () => revived.session });

		const session = await lifecycle.ensureLive("3-Sub");

		expect(session).toBe(revived.session);
		const ref = registry.get("3-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(revived.session);
		expect(ref?.sessionFile).toBe("/tmp/3-Sub.jsonl");
	});

	it("reclaimDeadCorpse frees a parked, session-less, unadopted id and refuses live/adopted refs (#8490)", async () => {
		// A corpse: registered running, then parked with no session and no adoption
		// (the isolated-run finalize / interrupted-construction outcome). It cannot
		// be revived and would otherwise poison its id for the process lifetime.
		const corpse = registry.register({
			id: "Corpse-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Corpse-Sub.jsonl",
			status: "running",
		});
		registry.setStatus("Corpse-Sub", "parked", corpse);
		await expect(lifecycle.ensureLive("Corpse-Sub")).rejects.toThrow(/parked and cannot be revived/);

		// A live ref is never reclaimed.
		const live = await makeSession();
		registry.register({
			id: "Live-Sub",
			displayName: "task",
			kind: "sub",
			session: live.session,
			status: "running",
		});
		expect(await lifecycle.reclaimDeadCorpse("Live-Sub", registry.get("Live-Sub")!)).toBe(false);
		expect(registry.get("Live-Sub")?.session).toBe(live.session);

		// An adopted (revivable) parked agent is never reclaimed.
		const adopted = registry.register({
			id: "Adopted-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Adopted-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("Adopted-Sub", { idleTtlMs: 0, revive: async () => (await makeSession()).session }, adopted);
		expect(await lifecycle.reclaimDeadCorpse("Adopted-Sub", adopted)).toBe(false);
		expect(registry.get("Adopted-Sub")).toBe(adopted);

		// A stale expected ref (points at a different agent) is never reclaimed.
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", adopted)).toBe(false);

		// The corpse is reclaimed, and its id becomes registerable again.
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", corpse)).toBe(true);
		expect(registry.get("Corpse-Sub")).toBeUndefined();
		const respawn = registry.registerIfAvailable(
			{ id: "Corpse-Sub", displayName: "task", kind: "sub", session: null, status: "running" },
			null,
		);
		expect(respawn?.status).toBe("running");
		expect(registry.get("Corpse-Sub")).toBe(respawn);
	});

	it("reclaimDeadCorpse preserves an unadopted parked ref when its persisted session can cold-revive", async () => {
		const revived = await makeSession();
		const cold = registry.register({
			id: "Cold-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				factoryCalls++;
				expect(ref).toBe(cold);
				return async () => revived.session;
			},
			() => 0,
		);

		expect(await lifecycle.reclaimDeadCorpse("Cold-Sub", cold)).toBe(false);
		expect(registry.get("Cold-Sub")).toBe(cold);
		expect(factoryCalls).toBe(1);

		// The preserved ref remains messageable through the normal cold-revive path.
		expect(await lifecycle.ensureLive("Cold-Sub")).toBe(revived.session);
		expect(registry.get("Cold-Sub")?.session).toBe(revived.session);
	});

	it("concurrent ensureLive calls during a slow revive coalesce into one reviver run", async () => {
		const gate = deferred();
		const revived = await makeSession();
		let reviverRuns = 0;
		registry.register({
			id: "4-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/4-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("4-Sub", {
			idleTtlMs: 0,
			revive: async () => {
				reviverRuns++;
				await gate.promise;
				return revived.session;
			},
		});

		const first = lifecycle.ensureLive("4-Sub");
		const second = lifecycle.ensureLive("4-Sub");
		gate.resolve();
		const [a, b] = await Promise.all([first, second]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
	});

	it("tombstoning a parked agent during revive prevents the stale session from attaching", async () => {
		const gate = deferred();
		const revived = await makeSession();
		const ref = registry.register({
			id: "Revive-Killed",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Revive-Killed.jsonl",
			status: "parked",
		});
		lifecycle.adopt(
			"Revive-Killed",
			{
				idleTtlMs: 0,
				revive: async () => {
					await gate.promise;
					return revived.session;
				},
			},
			ref,
		);

		const revival = lifecycle.ensureLive("Revive-Killed");
		expect(await lifecycle.release("Revive-Killed", ref, { tombstone: true })).toBe(true);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });

		gate.resolve();
		await expect(revival).rejects.toThrow(/became terminal/);
		expect(revived.session.isDisposed).toBe(true);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });
	});

	it("ensureLive on an unknown id throws and points at history://", async () => {
		await expect(lifecycle.ensureLive("9-Ghost")).rejects.toThrow(/history:\/\/9-Ghost/);
	});

	it("ensureLive on a parked agent without a reviver throws as not revivable", async () => {
		registry.register({ id: "5-Sub", displayName: "task", kind: "sub", session: null, status: "parked" });
		lifecycle.adopt("5-Sub", { idleTtlMs: 0 });

		await expect(lifecycle.ensureLive("5-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("ensureLive cold-revives a parked ref via the persisted factory and rejoins the lifecycle", async () => {
		const revived = await makeSession();
		// Restored from disk (hub scan / resume): parked with a sessionFile but NEVER adopted.
		registry.register({
			id: "6-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/6-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryCalls++;
				return async () => revived.session;
			},
			() => TTL,
		);

		const session = await lifecycle.ensureLive("6-Sub");

		expect(factoryCalls).toBe(1);
		expect(session).toBe(revived.session);
		expect(registry.get("6-Sub")?.status).toBe("idle");
		expect(registry.get("6-Sub")?.session).toBe(revived.session);

		// Adopted on demand with the configured TTL: it re-parks like any idle subagent.
		await until(() => registry.get("6-Sub")?.status === "parked" && revived.session.isDisposed);
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(revived.session.isDisposed).toBe(true);
	});

	it("keeps the replacement agent parkable when a stale cold-revive factory finishes", async () => {
		const id = "ReplacedDuringColdRevive";
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			status: "parked",
			sessionFile: "/old.jsonl",
			session: null,
		});
		const ready = Promise.withResolvers<void>();
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				await ready.promise;
				return async () => makeSessionStub().session;
			},
			() => 0,
		);

		const stale = lifecycle.ensureLive(id);
		const live = makeSessionStub();
		const replacement = registerIdleSub(id, live.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, replacement);
		ready.resolve();

		await expect(stale).rejects.toThrow(/changed while its persisted session was being prepared/);
		await lifecycle.park(id);
		expect(replacement.status).toBe("parked");
		expect(live.disposeCalls()).toBe(1);
	});

	it("a persisted factory that declines leaves the parked ref transcript-only", async () => {
		registry.register({
			id: "7-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/7-Sub.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedSubagentReviverFactory(
			async () => undefined,
			() => TTL,
		);

		await expect(lifecycle.ensureLive("7-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("a failed cold revive is not sticky: the next ensureLive re-runs the factory", async () => {
		const revived = await makeSession();
		registry.register({
			id: "8-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/8-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryCalls++;
				const failFirst = factoryCalls === 1;
				return async () => {
					if (failFirst) throw new Error("stale context");
					return revived.session;
				};
			},
			() => TTL,
		);

		await expect(lifecycle.ensureLive("8-Sub")).rejects.toThrow(/stale context/);
		expect(registry.get("8-Sub")?.status).toBe("parked");

		const session = await lifecycle.ensureLive("8-Sub");
		expect(factoryCalls).toBe(2);
		expect(session).toBe(revived.session);
		expect(registry.get("8-Sub")?.status).toBe("idle");
	});

	it("release disposes a live adopted agent, unregisters it, and leaves no pending park", async () => {
		const stub = await makeSession();
		registerIdleSub("6-Sub", stub.session);
		lifecycle.adopt("6-Sub", { idleTtlMs: TTL });

		await lifecycle.release("6-Sub");

		expect(stub.session.isDisposed).toBe(true);
		expect(registry.get("6-Sub")).toBeUndefined();
		expect(lifecycle.has("6-Sub")).toBe(false);

		// The disarmed timer must not fire a late park (which would double-dispose).
		await Bun.sleep(TTL * 10);
		expect(stub.session.isDisposed).toBe(true);
		expect(registry.get("6-Sub")).toBeUndefined();
	});

	it("keeps owned resources through parking and releases them with the agent", async () => {
		const stub = await makeSession();
		const resource = path.join(caseRoot.path(), "owned-resource");
		await fsp.mkdir(resource);
		const releaseResource = () => fsp.rm(resource, { recursive: true });
		registerIdleSub("Owned-Sub", stub.session);
		lifecycle.adopt("Owned-Sub", { idleTtlMs: TTL, onRelease: releaseResource });

		await until(() => registry.get("Owned-Sub")?.status === "parked" && stub.session.isDisposed);

		expect(registry.get("Owned-Sub")?.status).toBe("parked");
		expect(stub.session.isDisposed).toBe(true);
		expect((await fsp.stat(resource)).isDirectory()).toBe(true);

		await lifecycle.release("Owned-Sub");

		await expect(fsp.stat(resource)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps the release hook when a dead thread's warm reviver is dropped, through cold revival", async () => {
		const manager = new AgentLifecycleManager(registry);
		const warm = await makeSession();
		const revived = await makeSession();
		const workspace = path.join(caseRoot.path(), "owned-workspace");
		await fsp.mkdir(workspace);
		const releaseWorkspace = () => fsp.rm(workspace, { recursive: true });
		const warmReviver = async () => warm.session;
		const ref = registerIdleSub("Iso-Sub", warm.session);
		manager.adopt("Iso-Sub", { idleTtlMs: 0, revive: warmReviver, onRelease: releaseWorkspace }, ref);
		// The session's worker died: the bridge parks the ref, then drops the reviver that lived there.
		registry.detachSession("Iso-Sub", ref);
		registry.setStatus("Iso-Sub", "parked", ref);
		expect(manager.forgetReviver("Iso-Sub", warmReviver)).toBe(true);
		manager.setPersistedSubagentReviverFactory(
			async () => async () => revived.session,
			() => 0,
		);

		expect(await manager.ensureLive("Iso-Sub")).toBe(revived.session);
		await manager.release("Iso-Sub");

		expect(revived.session.isDisposed).toBe(true);
		await expect(fsp.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not let one stuck adopted agent block sibling disposal", async () => {
		const gate = deferred();
		const stuck = await makeSession(() => gate.promise);
		const sibling = await makeSession();
		registerIdleSub("stuck-Sub", stuck.session);
		registerIdleSub("sibling-Sub", sibling.session);
		lifecycle.adopt("stuck-Sub", { idleTtlMs: TTL });
		lifecycle.adopt("sibling-Sub", { idleTtlMs: TTL });

		await lifecycle.dispose(Date.now());

		await stuck.shutdownEntered;
		await sibling.session.dispose();
		expect(stuck.session.isDisposed).toBe(true);
		expect(sibling.session.isDisposed).toBe(true);
		gate.resolve();
		await stuck.session.dispose();
	});

	it("a delayed release cannot remove or mutate a replacement ref with the same id", async () => {
		const gate = deferred();
		const oldSession = await makeSession(() => gate.promise);
		const oldRef = registerIdleSub("cas-Sub", oldSession.session);
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, oldRef);
		const releasing = lifecycle.release("cas-Sub", oldRef);
		await oldSession.shutdownEntered;
		expect(oldSession.session.isDisposed).toBe(true);

		const replacementSession = await makeSession();
		const replacement = registerIdleSub("cas-Sub", replacementSession.session, "/tmp/replacement.jsonl");
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, replacement);
		expect(registry.setStatus("cas-Sub", "aborted", oldRef)).toBe(false);
		expect(registry.detachSession("cas-Sub", oldRef)).toBe(false);
		expect(registry.unregister("cas-Sub", oldRef)).toBe(false);

		gate.resolve();
		await releasing;

		expect(registry.get("cas-Sub")).toBe(replacement);
		expect(replacement.status).toBe("idle");
		expect(replacement.session).toBe(replacementSession.session);
		expect(replacementSession.session.isDisposed).toBe(false);
		expect(lifecycle.has("cas-Sub", replacement)).toBe(true);
	});

	it("adopt(Main) is a no-op: Main is never adopted or parked", async () => {
		const stub = await makeSession();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: stub.session,
			status: "idle",
		});
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: TTL });

		expect(lifecycle.has(MAIN_AGENT_ID)).toBe(false);
		await Bun.sleep(TTL * 10);
		expect(registry.get(MAIN_AGENT_ID)?.status).toBe("idle");
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(stub.session);
		expect(stub.session.isDisposed).toBe(false);
	});

	it("isParking is true while park is in flight; session is detached before dispose", async () => {
		const gate = deferred();
		const stub = await makeSession(() => gate.promise);
		registerIdleSub("7-Sub", stub.session);
		lifecycle.adopt("7-Sub", { idleTtlMs: 0 });

		// park() registers the in-flight entry synchronously, then yields a
		// cancel window before detach. During dispose we hold the gate open.
		const parking = lifecycle.park("7-Sub");

		expect(lifecycle.isParking("7-Sub")).toBe(true);
		expect(registry.get("7-Sub")?.status).toBe("idle"); // cancel window not yet elapsed
		expect(registry.get("7-Sub")?.session).toBe(stub.session);

		await stub.shutdownEntered;

		expect(stub.session.isDisposed).toBe(true);
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		// Detach + parked happen BEFORE dispose resolves — callers never see a
		// dying session attached to an idle ref.
		expect(registry.get("7-Sub")?.status).toBe("parked");
		expect(registry.get("7-Sub")?.session).toBeNull();

		gate.resolve();
		await parking;

		expect(lifecycle.isParking("7-Sub")).toBe(false);
		expect(registry.get("7-Sub")?.status).toBe("parked");
		expect(registry.get("7-Sub")?.session).toBeNull();
	});

	it("does not revive the next owner of an id while the previous owner's park is disposing", async () => {
		const disposing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const id = "ReplacedWhileParking";
		const original = makeSessionStub(async () => {
			disposing.resolve();
			await finish.promise;
		});
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await disposing.promise;
		const live = lifecycle.ensureLive(id);
		const replacement = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: `/new/${id}.jsonl`,
		});
		const revive = vi.fn(async () => makeSessionStub().session);
		lifecycle.setPersistedSubagentReviverFactory(
			async () => revive,
			() => 0,
		);
		finish.resolve();
		await parking;
		await expect(live).rejects.toThrow(/changed while waiting/);
		expect(replacement.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("does not revive the next owner of an id that took over while a killed agent was reopening", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-replaced-");
		const id = "ReplacedWhileReopening";
		const sessionFile = path.join(tempDir.path(), `${id}.jsonl`);
		await Bun.write(sessionFile, "");
		const killed = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: makeSessionStub().session,
			sessionFile,
			status: "running",
		});
		expect(await lifecycle.release(id, killed, { tombstone: true })).toBe(true);
		const revive = vi.fn(async () => makeSessionStub().session);
		lifecycle.setPersistedSubagentReviverFactory(
			async () => revive,
			() => 0,
		);

		// Swap in a new owner while the reopen awaits the tombstone removal.
		let replacement: AgentRef | undefined;
		vi.spyOn(fsp, "rm").mockImplementation((async (target: string) => {
			if (!target.endsWith(".tombstone")) return;
			const reopened = registry.get(id);
			if (reopened) registry.unregister(id, reopened);
			replacement = registry.register({
				id,
				displayName: "task",
				kind: "sub",
				status: "parked",
				session: null,
				sessionFile: `/new/${id}.jsonl`,
			});
		}) as typeof fsp.rm);

		await expect(lifecycle.ensureLive(id)).rejects.toThrow(/changed while reopening/);
		expect(replacement?.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("ensureLive during pre-detach park cancels park and keeps the live session", async () => {
		const gate = deferred();
		const stub = await makeSession(() => gate.promise);
		registerIdleSub("Race-Keep", stub.session, "/tmp/Race-Keep.jsonl");
		lifecycle.adopt("Race-Keep", { idleTtlMs: 0 });

		const parking = lifecycle.park("Race-Keep");
		// Same tick as park start: cancel window is still open.
		const live = lifecycle.ensureLive("Race-Keep");

		const session = await live;
		await parking;

		expect(session).toBe(stub.session);
		expect(stub.session.isDisposed).toBe(false);
		expect(lifecycle.isParking("Race-Keep")).toBe(false);
		expect(registry.get("Race-Keep")?.status).toBe("idle");
		expect(registry.get("Race-Keep")?.session).toBe(stub.session);
	});

	it("a same-turn kill rejects the caller that cancelled the park, but a later call can revive", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-kill-cancelled-park-");
		const id = "KillCancelledPark";
		const disposing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const original = makeSessionStub(() => {
			disposing.resolve();
			return finish.promise;
		});
		const ref = registerIdleSub(id, original.session, path.join(tempDir.path(), `${id}.jsonl`));
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const revived = makeSessionStub();
		const factory = vi.fn(async () => async () => revived.session);
		lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);

		const parking = lifecycle.park(id);
		const live = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		try {
			await expect(live).rejects.toThrow(/changed while waiting/);
			await disposing.promise;
			// The park has finished and the ref is aborted, but release still owns disposal.
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/still shutting down/);
			expect(factory).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			await Promise.all([parking, killing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBe(ref);
		expect(ref).toMatchObject({ status: "aborted", session: null });
		expect(await lifecycle.ensureLive(id)).toBe(revived.session);
		expect(registry.get(id)).not.toBe(ref);
	});

	it("rejects park waiters and new callers while a plain release disposes the session", async () => {
		const id = "RemoveWhileParking";
		const disposing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const original = makeSessionStub(() => {
			disposing.resolve();
			return finish.promise;
		});
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);

		const parking = lifecycle.park(id);
		const waiter = lifecycle.ensureLive(id);
		const removing = lifecycle.release(id, ref);
		try {
			await expect(waiter).rejects.toThrow(/changed while waiting/);
			await disposing.promise;
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/being removed and cannot be revived/);
		} finally {
			finish.resolve();
			await Promise.all([parking, removing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBeUndefined();
	});

	it("a kill waiting for a detached park does not fence a replacement with the same id", async () => {
		const id = "KillReplacedPark";
		const disposing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const original = makeSessionStub(() => {
			disposing.resolve();
			return finish.promise;
		});
		const ref = registerIdleSub(id, original.session, null);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await disposing.promise;
		const stale = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		const replacementSession = makeSessionStub().session;
		const replacement = registerIdleSub(id, replacementSession);
		const fresh = lifecycle.ensureLive(id);
		finish.resolve();

		await Promise.all([expect(stale).rejects.toThrow(/changed while waiting/), parking, killing]);
		expect(await fresh).toBe(replacementSession);
		expect(registry.get(id)).toBe(replacement);
		expect(replacement.status).toBe("idle");
	});

	it("ensureLive after park detaches waits for dispose then revives once", async () => {
		const gate = deferred();
		const stub = await makeSession(() => gate.promise);
		const revived = await makeSession();
		let reviverRuns = 0;
		registerIdleSub("Race-Revive", stub.session, "/tmp/Race-Revive.jsonl");
		lifecycle.adopt("Race-Revive", {
			idleTtlMs: 0,
			revive: async () => {
				reviverRuns++;
				return revived.session;
			},
		});

		const parking = lifecycle.park("Race-Revive");
		await stub.shutdownEntered;
		expect(registry.get("Race-Revive")?.status).toBe("parked");
		expect(registry.get("Race-Revive")?.session).toBeNull();
		expect(stub.session.isDisposed).toBe(true);

		const first = lifecycle.ensureLive("Race-Revive");
		const second = lifecycle.ensureLive("Race-Revive");

		expect(reviverRuns).toBe(0);

		gate.resolve();
		const [a, b] = await Promise.all([first, second, parking]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
		expect(registry.get("Race-Revive")?.status).toBe("idle");
		expect(registry.get("Race-Revive")?.session).toBe(revived.session);
		expect(stub.session.isDisposed).toBe(true);
	});

	it("concurrent park calls coalesce into one dispose", async () => {
		const stub = await makeSession();
		registerIdleSub("Race-ParkOnce", stub.session);
		lifecycle.adopt("Race-ParkOnce", { idleTtlMs: 0 });

		const a = lifecycle.park("Race-ParkOnce");
		const b = lifecycle.park("Race-ParkOnce");
		await Promise.all([a, b]);

		expect(stub.session.isDisposed).toBe(true);
		expect(registry.get("Race-ParkOnce")?.status).toBe("parked");
		expect(registry.get("Race-ParkOnce")?.session).toBeNull();
	});

	it("dispose failure still leaves the agent parked and detached", async () => {
		const stub = await makeSession();
		stub.expectedDisposalFailure = true;
		stub.session.addDisposer(() => {
			unlinkSync(path.join(caseRoot.path(), "absent-cleanup-file"));
		});
		registerIdleSub("Park-FailDispose", stub.session, "/tmp/Park-FailDispose.jsonl");
		lifecycle.adopt("Park-FailDispose", {
			idleTtlMs: 0,
			revive: async () => (await makeSession()).session,
		});

		await lifecycle.park("Park-FailDispose");

		expect(stub.session.isDisposed).toBe(true);
		expect(registry.get("Park-FailDispose")?.status).toBe("parked");
		expect(registry.get("Park-FailDispose")?.session).toBeNull();
		expect(lifecycle.isParking("Park-FailDispose")).toBe(false);

		// Still revivable after a failed dispose.
		const session = await lifecycle.ensureLive("Park-FailDispose");
		expect(session).toBeTruthy();
		expect(registry.get("Park-FailDispose")?.status).toBe("idle");
	});

	it("revive failure leaves the agent parked without a live session", async () => {
		const gate = deferred();
		const stub = await makeSession(() => gate.promise);
		registerIdleSub("Park-FailRevive", stub.session, "/tmp/Park-FailRevive.jsonl");
		lifecycle.adopt("Park-FailRevive", {
			idleTtlMs: 0,
			revive: async () => {
				throw new Error("revive blew up");
			},
		});

		const parking = lifecycle.park("Park-FailRevive");
		await stub.shutdownEntered;
		const ensure = lifecycle.ensureLive("Park-FailRevive");
		gate.resolve();
		await parking;

		await expect(ensure).rejects.toThrow(/revive blew up/);
		expect(registry.get("Park-FailRevive")?.status).toBe("parked");
		expect(registry.get("Park-FailRevive")?.session).toBeNull();
		expect(lifecycle.has("Park-FailRevive")).toBe(true);
	});

	it("cancelled park re-arms the idle TTL so a later park still fires", async () => {
		const stub = await makeSession();
		registerIdleSub("Park-Rearm", stub.session, "/tmp/Park-Rearm.jsonl");
		lifecycle.adopt("Park-Rearm", { idleTtlMs: TTL });

		// Force an early park, then cancel it via ensureLive.
		const parking = lifecycle.park("Park-Rearm");
		const kept = await lifecycle.ensureLive("Park-Rearm");
		await parking;
		expect(kept).toBe(stub.session);
		expect(stub.session.isDisposed).toBe(false);
		expect(registry.get("Park-Rearm")?.status).toBe("idle");

		// Fresh TTL from the cancel path.
		await until(() => registry.get("Park-Rearm")?.status === "parked" && stub.session.isDisposed);
		expect(registry.get("Park-Rearm")?.status).toBe("parked");
		expect(stub.session.isDisposed).toBe(true);
	});

	it("idleTtlMs <= 0 adopts without a timer: the agent never parks", async () => {
		const stub = await makeSession();
		registerIdleSub("8-Sub", stub.session);
		lifecycle.adopt("8-Sub", { idleTtlMs: 0 });

		await Bun.sleep(TTL * 2);
		const ref = registry.get("8-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(stub.session);
		expect(stub.session.isDisposed).toBe(false);
		expect(lifecycle.has("8-Sub")).toBe(true);
	});

	it("tombstone release keeps a killed ref as terminal `aborted` so a persisted-subagent rescan cannot resurrect it as parked", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-tombstone-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Killed-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await makeJournalAt(rootSessionFile);
		await makeJournalAt(workerSessionFile, rootSessionFile);
		const fixture = await makeWrappedSession(workerId, workerSessionFile);
		const ref = registry.get(workerId);
		if (!ref || ref.session !== fixture.session) throw new Error("The real SDK did not register its exact session");

		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		// The kill disposes the live session but keeps the ref registered as a
		// terminal, hard-killed row (session detached) instead of removing it.
		expect(fixture.session.isDisposed).toBe(true);
		expect(registry.get(workerId)?.status).toBe("aborted");
		expect(registry.get(workerId)?.session).toBeNull();
		// Without a reviver the kill stands: ensureLive must not hand back the
		// disposed session (the ref carries session === null).
		await expect(lifecycle.ensureLive(workerId)).rejects.toThrow(/was killed/);

		// Reopening after the original registry is gone must preserve the terminal
		// decision from the sidecar, not infer a fresh parked agent from the JSONL.
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("aborted");
	});

	it("ensureLive revives a killed agent from its transcript as a fresh generation", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Reopen-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: workerId,
					timestamp: "2026-08-13T17:14:48.000Z",
					cwd: "/tmp",
				}),
				JSON.stringify({
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp: "2026-08-13T17:14:48.000Z",
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				}),
			].join("\n"),
		);
		const killed = registry.register({
			id: workerId,
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: (await makeSession()).session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release(workerId, killed, { tombstone: true })).toBe(true);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);

		const revived = await makeSession();
		let reviverRuns = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => async () => {
				reviverRuns++;
				return revived.session;
			},
			() => 0,
		);

		// Concurrent sends to the killed agent share one reopen and one revive.
		const [a, b] = await Promise.all([lifecycle.ensureLive(workerId), lifecycle.ensureLive(workerId)]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
		const live = registry.get(workerId);
		expect(live).not.toBe(killed);
		expect(live).toMatchObject({ status: "idle", session: revived.session, parentId: MAIN_AGENT_ID });
		// The killed generation stays fenced off from delayed work.
		expect(registry.setStatus(workerId, "running", killed)).toBe(false);
		// The kill marker is gone, so a restart lists the agent as parked again.
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("parked");
	});

	it("a killed transcript no reviver can rebuild stays killed", async () => {
		using tempDir = TempDir.createSync("@omp-lifecycle-reopen-refused-");
		const workerSessionFile = path.join(tempDir.path(), "Refused-Sub.jsonl");
		await Bun.write(workerSessionFile, "");
		const killed = registry.register({
			id: "Refused-Sub",
			displayName: "task",
			kind: "sub",
			session: (await makeSession()).session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release("Refused-Sub", killed, { tombstone: true })).toBe(true);
		lifecycle.setPersistedSubagentReviverFactory(
			async () => undefined,
			() => 0,
		);

		await expect(lifecycle.ensureLive("Refused-Sub")).rejects.toThrow(/cannot be resumed/);
		expect(registry.get("Refused-Sub")).toBe(killed);
		expect(killed.status).toBe("aborted");
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
	});

	it("publishes an aborted status only after the session is detached", async () => {
		const stub = await makeSession();
		const ref = registry.register({
			id: "Published-Aborted",
			displayName: "task",
			kind: "sub",
			session: stub.session,
			sessionFile: null,
			status: "running",
		});
		let observed: { status: string; session: AgentSessionHandle | null } | undefined;
		const unsubscribe = registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === ref.id) {
				observed = { status: event.ref.status, session: event.ref.session };
			}
		});

		await lifecycle.release(ref.id, ref, { tombstone: true });
		unsubscribe();

		expect(observed).toEqual({ status: "aborted", session: null });
	});

	it("tombstone release survives the dispose-path unregister racing the sidecar write (#10531)", async () => {
		const workerId = "Raced-Sub";
		const workerSessionFile = path.join(caseRoot.path(), `${workerId}.jsonl`);
		await makeJournalAt(workerSessionFile);
		const fixture = await makeWrappedSession(workerId, workerSessionFile);
		const ref = registry.get(workerId);
		if (!ref || ref.session !== fixture.session) throw new Error("The real SDK did not register its exact session");
		let concurrentDisposal: Promise<void> | undefined;
		const unsubscribe = registry.onChange(event => {
			if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted") {
				concurrentDisposal = fixture.session.dispose();
			}
		});
		try {
			expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
			if (!concurrentDisposal) throw new Error("The real SDK cleanup did not race terminal publication");
			await concurrentDisposal;
			expect(registry.get(workerId)).toBe(ref);
			expect(ref.status).toBe("aborted");
			expect(ref.session).toBeNull();
			expect(fixture.session.isDisposed).toBe(true);
			expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(true);
		} finally {
			unsubscribe();
		}
	});

	it("tombstone release disposes the detached session when sidecar persistence fails", async () => {
		if (process.getuid?.() === 0)
			throw new Error("Real permission-failure coverage requires an unprivileged test user");
		const directory = path.join(caseRoot.path(), "denied-sidecar");
		await fsp.mkdir(directory);
		const workerSessionFile = path.join(directory, "Persist-Failure.jsonl");
		await makeJournalAt(workerSessionFile);
		const fixture = await makeWrappedSession("Persist-Failure", workerSessionFile);
		const ref = registry.get("Persist-Failure");
		if (!ref || ref.session !== fixture.session) throw new Error("The real SDK did not register its exact session");
		await fsp.chmod(directory, 0o500);
		try {
			await expect(lifecycle.release("Persist-Failure", ref, { tombstone: true })).rejects.toMatchObject({
				code: "EACCES",
			});
		} finally {
			await fsp.chmod(directory, 0o700);
		}
		expect(fixture.session.isDisposed).toBe(true);
		expect(registry.get("Persist-Failure")).toMatchObject({ status: "aborted", session: null });
	});

	it("a cold revive whose factory resolves after dispose rejects without adopting or arming a TTL", async () => {
		const gate = deferred();
		const revived = await makeSession();
		let reviverRuns = 0;
		let factoryEntered = false;
		// Restored-from-disk parked ref: never adopted, so dispose() does not track it.
		registry.register({
			id: "Cold-DisposeRace",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-DisposeRace.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryEntered = true;
				await gate.promise;
				return async () => {
					reviverRuns++;
					return revived.session;
				};
			},
			() => TTL,
		);

		const revival = lifecycle.ensureLive("Cold-DisposeRace");
		await until(() => factoryEntered);
		await lifecycle.dispose(Date.now()); // teardown while the factory is in flight
		gate.resolve(); // factory completes for a superseded owner

		await expect(revival).rejects.toThrow(/disposed/);
		// Rejected before the reviver ran: no session was ever created.
		expect(reviverRuns).toBe(0);
		expect(revived.session.isDisposed).toBe(false);
		// No adoption, no live session, no armed TTL that could fire a late park.
		expect(lifecycle.has("Cold-DisposeRace")).toBe(false);
		expect(registry.get("Cold-DisposeRace")?.session ?? null).toBeNull();
		expect(registry.get("Cold-DisposeRace")?.status).not.toBe("idle");
		await Bun.sleep(TTL * 10);
		expect(revived.session.isDisposed).toBe(false);
	});

	it("a cold revive whose session resolves after dispose disposes that session and rejects", async () => {
		const gate = deferred();
		const revived = await makeSession();
		let reviveEntered = false;
		registry.register({
			id: "Cold-SessionRace",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-SessionRace.jsonl",
			status: "parked",
		});
		// Factory resolves immediately (cold-adopts), but the reviver — which builds
		// the live session — is held open across dispose().
		lifecycle.setPersistedSubagentReviverFactory(
			async () => async () => {
				reviveEntered = true;
				await gate.promise;
				return revived.session;
			},
			() => TTL,
		);

		const revival = lifecycle.ensureLive("Cold-SessionRace");
		await until(() => reviveEntered);
		await lifecycle.dispose(Date.now()); // teardown while the reviver is in flight
		gate.resolve(); // reviver hands back a live session for a disposed owner

		await expect(revival).rejects.toThrow(/disposed/);
		expect(revived.session.isDisposed).toBe(true);
		expect(lifecycle.has("Cold-SessionRace")).toBe(false);
		expect(registry.get("Cold-SessionRace")?.session ?? null).toBeNull();
	});

	it("a new top-level owner can cold-revive after the previous global lifecycle was disposed", async () => {
		await lifecycle.dispose(Date.now());
		const revived = await makeSession();
		registry.register({
			id: "Next-Owner",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Next-Owner.jsonl",
			status: "parked",
		});

		const nextLifecycle = AgentLifecycleManager.global();
		nextLifecycle.setPersistedSubagentReviverFactory(
			async () => async () => revived.session,
			() => 0,
		);

		await expect(nextLifecycle.ensureLive("Next-Owner")).resolves.toBe(revived.session);
		expect(registry.get("Next-Owner")).toMatchObject({ status: "idle", session: revived.session });
		expect(revived.session.isDisposed).toBe(false);
	});
});

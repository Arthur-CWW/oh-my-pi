import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { AgentRegistry, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	__resetInstallIdCacheForTests,
	getAgentDir,
	getConfigRootDir,
	getInstallId,
	setAgentDir,
} from "@oh-my-pi/pi-utils/dirs";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

// Invariants: ordinary SDK startup and repeated warm work produce usable RAM
// controls; changing live inputs revokes preparation rather than applying a stale
// model/prompt pair. No prompt/completion API is called, even for local inference.
describe.skipIf(!hasTmpfs)("SDK prepared models (requires verified /dev/shm tmpfs)", () => {
	let root: string;
	let spoolRoot: string;
	let previousAgentDir: string;
	let previousAgentDirEnv: string | undefined;
	let previousDistressRootEnv: string | undefined;
	let previousConfigDirEnv: string | undefined;
	let auth: AuthStorage | undefined;
	let session: AgentSession | undefined;
	let manager: SessionManager;
	let settings: Settings;
	let providerAttempts = 0;
	const initialId = "falcon-h1-90m";
	const nextId = "lfm2.5-230m";
	const contextMarker = "Keep the prepared SDK workspace instructions across model changes.";

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prepared-model-sdk-"));
		spoolRoot = fs.mkdtempSync("/dev/shm/omp-prepared-model-sdk-");
		previousAgentDir = getAgentDir();
		previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		previousDistressRootEnv = process.env.OMP_SESSION_DISTRESS_ROOT;
		previousConfigDirEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = path.relative(os.homedir(), path.join(root, "config-root"));
		__resetInstallIdCacheForTests();
		providerAttempts = 0;
		// Host distress state otherwise lives under /run/user/<uid>/omp,
		// independently of private HOME/TMP/XDG directories.
		process.env.OMP_SESSION_DISTRESS_ROOT = path.join(spoolRoot, "host-distress");
		const agentDir = path.join(root, "agent");
		setAgentDir(agentDir);
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd);
		fs.writeFileSync(path.join(cwd, "AGENTS.md"), contextMarker);
		auth = await AuthStorage.create(path.join(agentDir, "auth.db"));
		const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"));
		// These are genuinely bundled, unauthenticated local runners, classified
		// as tiny rather than chat. Do not replace them with fabricated models or
		// add a runtime key just to get past real registry authorization.
		const available = registry.getAvailable("all");
		const initial = available.find(model => model.provider === "local" && model.id === initialId);
		const next = available.find(model => model.provider === "local" && model.id === nextId);
		if (!initial || !next) throw new Error("Expected bundled keyless local tiny models");
		settings = await Settings.loadIsolated({
			cwd,
			agentDir,
			overrides: {
				"memory.backend": "off",
				"autolearn.enabled": false,
				"compaction.enabled": false,
				includeModelInPrompt: true,
				includeWorkspaceTree: false,
				personality: "default",
			},
		});
		manager = SessionManager.create(cwd, path.join(root, "sessions"));
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			authStorage: auth,
			modelRegistry: registry,
			sessionManager: manager,
			settings,
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
			model: initial,
			scopedModels: [{ model: initial }, { model: next }],
			cacheWarming: "off",
			extensions: [
				pi => {
					pi.on("before_provider_request", () => {
						providerAttempts++;
						throw new Error("Provider requests are forbidden in prepared-control regressions");
					});
				},
			],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: ["read", "bash"],
			restrictToolNames: true,
		}));
		await manager.ensureOnDisk();
		await manager.flush();
	});

	afterEach(async () => {
		try {
			await session?.dispose();
			await settings?.flush();
		} finally {
			session = undefined;
			settings?.cancelPendingSaves();
			auth?.close();
			auth = undefined;
			closeSessionIndex();
			setAgentDir(previousAgentDir);
			if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
			if (previousDistressRootEnv === undefined) delete process.env.OMP_SESSION_DISTRESS_ROOT;
			else process.env.OMP_SESSION_DISTRESS_ROOT = previousDistressRootEnv;
			if (previousConfigDirEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = previousConfigDirEnv;
			__resetInstallIdCacheForTests();
			fs.rmSync(spoolRoot, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	async function buffer() {
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected an ordinary durable session file");
		const durable = fs.readFileSync(sessionFile, "utf8");
		await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
		return { sessionFile, durable };
	}

	async function restoreDurablePersistence(): Promise<void> {
		await session!.distress.setPersistenceMode({ mode: "durable" });
		// The mode change acknowledges a queued worker, not durable completion.
		// flush() itself refuses buffered/pending storage, so first await the
		// worker's real acknowledgement, then drain the restored durable backend.
		while (manager.getPersistenceStatus().flushing) {
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
		}
		const status = manager.getPersistenceStatus();
		expect(status.error).toBeUndefined();
		expect(status).toMatchObject({ mode: "durable", pending: false, flushing: false });
		await manager.flush();
	}

	it("materializes the real installation identity before disk-free model controls", async () => {
		const file = path.join(getConfigRootDir(), "install-id");
		const installed = fs.readFileSync(file, "utf8").trim();
		expect(installed).toMatch(/^[0-9a-f-]{36}$/);
		const retained = `${file}.retained`;
		fs.renameSync(file, retained);
		try {
			await buffer();
			expect(await session!.distress.setPreparedModel(`local/${nextId}`)).toBe(true);
			expect(getInstallId()).toBe(installed);
			expect(fs.existsSync(file)).toBe(false);
		} finally {
			fs.renameSync(retained, file);
		}
	});

	it("folds an explicitly nonwaking idle aside into actual native context without dispatching a provider", async () => {
		const active = session!;
		const errors: unknown[] = [];
		await initializeExtensions(active, {
			mode: "rpc",
			reportSendError: (_action, error) => {
				errors.push(error);
			},
			reportRuntimeError: error => {
				errors.push(error);
			},
		});
		await buffer();
		const events: string[] = [];
		const unsubscribe = active.subscribe(event => {
			events.push(event.type);
		});
		try {
			const dispatched = await active.sendCustomMessage(
				{
					customType: "nonwaking-control-regression",
					content: "Retained passive control context",
					display: true,
					attribution: "agent",
				},
				{ deliverAs: "aside", triggerTurn: false },
			);
			expect(dispatched).toBe(false);
			expect(providerAttempts).toBe(0);
			expect(events).not.toContain("agent_start");
			expect(events).toContain("message_end");
			expect(errors).toEqual([]);
			expect(
				active.agent.state.messages.some(
					message => message.role === "custom" && message.customType === "nonwaking-control-regression",
				),
			).toBe(true);
			expect(
				manager
					.getEntries()
					.some(entry => entry.type === "custom_message" && entry.customType === "nonwaking-control-regression"),
			).toBe(true);
		} finally {
			unsubscribe();
		}
	});

	it("keeps generated prompts switchable after real SDK startup and repeated normal-mode preparation", async () => {
		const active = session!;
		expect(active.systemPrompt.join("\n")).toContain(contextMarker);
		expect(active.systemPrompt.join("\n")).toContain(initialId);

		// No explicit warm here: startup used to swallow its preparation failure,
		// returning an apparently healthy session with unusable native controls.
		const startup = await buffer();
		expect(await active.distress.setPreparedModel(`local/${nextId}`)).toBe(true);
		expect(active.model?.id).toBe(nextId);
		expect(active.systemPrompt.join("\n")).toContain(nextId);
		expect(active.systemPrompt.join("\n")).toContain(contextMarker);
		expect(fs.readFileSync(startup.sessionFile, "utf8")).toBe(startup.durable);

		await restoreDurablePersistence();
		await active.distress.prepareModels();
		await active.distress.prepareModels();
		// The buffered switch must consume the generated prompt's prepared disk
		// inputs, not discover a replacement prompt after persistence withdrawal.
		fs.unlinkSync(path.join(manager.getCwd(), "AGENTS.md"));
		const repeated = await buffer();
		expect(await active.distress.setPreparedModel(`local/${initialId}`)).toBe(true);
		expect(active.model?.id).toBe(initialId);
		expect(active.systemPrompt.join("\n")).toContain(initialId);
		expect(active.systemPrompt.join("\n")).toContain(contextMarker);
		expect(fs.readFileSync(repeated.sessionFile, "utf8")).toBe(repeated.durable);
	});

	it("rejects a real settings mutation during asynchronous warm work and does not reuse the previous preparation", async () => {
		const active = session!;
		const beforePrompt = [...active.systemPrompt];
		const beforeModel = active.model;
		// prepareModels captures its revision before awaiting the real registry's
		// async metadata/auth preparation. The synchronous override occurs inside
		// that ownership interval: no injected producer, timer, or scheduler race.
		const warming = active.distress.prepareModels();
		cfgEnabledModels.override(settings, [`local/${initialId}`, `local/${nextId}`]);
		await expect(warming).rejects.toThrow(/changed during preparation/);
		const failed = await buffer();
		expect(await active.distress.setPreparedModel(`local/${nextId}`)).toBe(false);
		expect(active.model).toBe(beforeModel);
		expect(active.systemPrompt).toEqual(beforePrompt);
		expect(fs.readFileSync(failed.sessionFile, "utf8")).toBe(failed.durable);

		// Refusal must release normal-mode ownership so an actual fresh warm can
		// restore a coherent model/prompt pair rather than permanently wedging it.
		await restoreDurablePersistence();
		await active.distress.prepareModels();
		await buffer();
		expect(await active.distress.setPreparedModel(`local/${nextId}`)).toBe(true);
		expect(active.model?.id).toBe(nextId);
		expect(active.systemPrompt.join("\n")).toContain(nextId);
		expect(active.systemPrompt.join("\n")).toContain(contextMarker);
	});

	it("preserves prepared controls across unchanged durable settings saves and reloads but revokes real persisted changes", async () => {
		const active = session!;
		// The write precedes capture; only its real durable completion is allowed
		// to overlap warm work. Re-reading the same effective configuration must
		// not manufacture a mutation that revokes an otherwise coherent prompt.
		cfgEnabledModels.set(settings, [`local/${initialId}`, `local/${nextId}`]);
		await active.distress.prepareModels();
		await settings.flush();
		await settings.reloadFromDisk();
		const unchanged = await buffer();
		expect(await active.distress.setPreparedModel(`local/${nextId}`)).toBe(true);
		expect(active.model?.id).toBe(nextId);
		expect(active.systemPrompt.join("\n")).toContain(nextId);
		expect(active.systemPrompt.join("\n")).toContain(contextMarker);
		expect(fs.readFileSync(unchanged.sessionFile, "utf8")).toBe(unchanged.durable);

		await restoreDurablePersistence();
		await active.distress.prepareModels();
		cfgEnabledModels.set(settings, [`local/${initialId}`]);
		await settings.flush();
		await settings.reloadFromDisk();
		const beforeModel = active.model;
		const beforePrompt = [...active.systemPrompt];
		const beforeEntries = manager.getEntries();
		const changed = await buffer();
		await expect(active.distress.setPreparedModel(`local/${initialId}`)).rejects.toThrow(/settings expired/);
		expect(active.model).toBe(beforeModel);
		expect(active.systemPrompt).toEqual(beforePrompt);
		expect(manager.getEntries()).toEqual(beforeEntries);
		expect(fs.readFileSync(changed.sessionFile, "utf8")).toBe(changed.durable);
	});

	it("revokes prepared controls when a disk reload reorders precedence-sensitive model variants", async () => {
		const active = session!;
		await settings.flush();
		const configPath = path.join(settings.getAgentDir(), "config.yml");
		const config = fs.existsSync(configPath)
			? (Bun.YAML.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>)
			: {};
		const edit = (config.edit ?? {}) as Record<string, unknown>;
		// Both substrings match the starting model; changing their order changes
		// which valid edit dialect wins, despite identical key/value membership.
		const firstPattern = "local";
		const secondPattern = initialId;
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				...config,
				edit: { ...edit, modelVariants: { [firstPattern]: "replace", [secondPattern]: "hashline" } },
			}),
		);
		await settings.reloadFromDisk();
		expect(Object.keys(cfgEditModelVariants.get(settings))).toEqual([firstPattern, secondPattern]);
		await active.distress.prepareModels();

		// No setting setter runs here: the disk reload itself must observe this
		// semantic mutation, not treat unordered record equality as a no-op.
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				...config,
				edit: { ...edit, modelVariants: { [secondPattern]: "hashline", [firstPattern]: "replace" } },
			}),
		);
		await settings.reloadFromDisk();
		expect(Object.keys(cfgEditModelVariants.get(settings))).toEqual([secondPattern, firstPattern]);
		const beforeModel = active.model;
		const beforePrompt = [...active.systemPrompt];
		const beforeEntries = manager.getEntries();
		const buffered = await buffer();
		await expect(active.distress.setPreparedModel(`local/${nextId}`)).rejects.toThrow(/settings expired/);
		expect(active.model).toBe(beforeModel);
		expect(active.systemPrompt).toEqual(beforePrompt);
		expect(manager.getEntries()).toEqual(beforeEntries);
		expect(fs.readFileSync(buffered.sessionFile, "utf8")).toBe(buffered.durable);
	});

	it("refuses a stale prepared model after a real tool surface mutation without changing the live model or prompt", async () => {
		const active = session!;
		await active.distress.prepareModels();
		await active.setActiveToolsByName(["read"]);
		expect(active.getActiveToolNames()).toEqual(["read"]);
		const beforeModel = active.model;
		const beforePrompt = [...active.systemPrompt];
		const beforeEntries = manager.getEntries();
		const buffered = await buffer();
		await expect(active.distress.setPreparedModel(`local/${nextId}`)).rejects.toThrow(/not prepared/);
		expect(active.model).toBe(beforeModel);
		expect(active.systemPrompt).toEqual(beforePrompt);
		expect(manager.getEntries()).toEqual(beforeEntries);
		expect(fs.readFileSync(buffered.sessionFile, "utf8")).toBe(buffered.durable);
	});
});

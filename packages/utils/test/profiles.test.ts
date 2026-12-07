import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	__resetProfileSnapshotForTests,
	getActiveProfile,
	getAgentDbPath,
	getAgentDir,
	getConfigRootDir,
	getPythonGatewayDir,
	getSessionsDir,
	getStatsDbPath,
	normalizeProfileName,
	resolveProfileEnv,
	setAgentDir,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

describe("profile directories", () => {
	let tempRoot = "";
	let configDir = "";
	let originalAgentDir = "";
	let originalProfile: string | undefined;
	let originalAgentDirEnv: string | undefined;
	let originalOmpProfileEnv: string | undefined;
	let originalPiProfileEnv: string | undefined;
	let originalConfigDir: string | undefined;
	let originalXdgDataHome: string | undefined;
	let originalXdgStateHome: string | undefined;
	let originalXdgCacheHome: string | undefined;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		originalProfile = getActiveProfile();
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		originalOmpProfileEnv = process.env.OMP_PROFILE;
		originalPiProfileEnv = process.env.PI_PROFILE;
		originalConfigDir = process.env.PI_CONFIG_DIR;
		originalXdgDataHome = process.env.XDG_DATA_HOME;
		originalXdgStateHome = process.env.XDG_STATE_HOME;
		originalXdgCacheHome = process.env.XDG_CACHE_HOME;
		tempRoot = path.join(os.tmpdir(), "pi-utils-profiles", Snowflake.next());
		configDir = `.omp-profile-test-${Snowflake.next()}`;
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		// Other suites that run before this one (e.g. dirs-python-gateway) may have
		// called `setAgentDir`, which permanently mutates the module-level
		// pre-profile snapshot. Reset it here so each test starts from a clean
		// `PI_CODING_AGENT_DIR` baseline matching the env we just configured.
		delete process.env.PI_CODING_AGENT_DIR;
		__resetProfileSnapshotForTests();
		delete process.env.XDG_DATA_HOME;
		delete process.env.XDG_STATE_HOME;
		delete process.env.XDG_CACHE_HOME;
	});

	afterEach(async () => {
		setProfile(undefined);
		if (originalConfigDir === undefined) {
			delete process.env.PI_CONFIG_DIR;
		} else {
			process.env.PI_CONFIG_DIR = originalConfigDir;
		}
		if (originalXdgDataHome === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = originalXdgDataHome;
		}
		if (originalXdgStateHome === undefined) {
			delete process.env.XDG_STATE_HOME;
		} else {
			process.env.XDG_STATE_HOME = originalXdgStateHome;
		}
		if (originalXdgCacheHome === undefined) {
			delete process.env.XDG_CACHE_HOME;
		} else {
			process.env.XDG_CACHE_HOME = originalXdgCacheHome;
		}
		if (originalProfile) {
			setProfile(originalProfile);
		} else if (originalAgentDirEnv !== undefined) {
			setAgentDir(originalAgentDir);
		} else {
			setProfile(undefined);
		}
		if (originalOmpProfileEnv === undefined) {
			delete process.env.OMP_PROFILE;
		} else {
			process.env.OMP_PROFILE = originalOmpProfileEnv;
		}
		if (originalPiProfileEnv === undefined) {
			delete process.env.PI_PROFILE;
		} else {
			process.env.PI_PROFILE = originalPiProfileEnv;
		}
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	it("moves agent and root data under the named profile root", () => {
		setProfile("work");

		const root = path.join(os.homedir(), configDir, "profiles", "work");
		const agent = path.join(root, "agent");
		expect(getActiveProfile()).toBe("work");
		expect(getConfigRootDir()).toBe(root);
		expect(getAgentDir()).toBe(agent);
		expect(getAgentDbPath()).toBe(path.join(agent, "agent.db"));
		expect(getSessionsDir()).toBe(path.join(agent, "sessions"));
		expect(getStatsDbPath()).toBe(path.join(root, "stats.db"));
	});

	it("treats the default profile as regular mode", () => {
		setProfile("default");

		const root = path.join(os.homedir(), configDir);
		expect(getActiveProfile()).toBeUndefined();
		expect(getConfigRootDir()).toBe(root);
		expect(getAgentDir()).toBe(path.join(root, "agent"));
	});

	it("keeps XDG-backed named profile state under profile-specific roots", async () => {
		if (process.platform === "win32") return;

		process.env.XDG_DATA_HOME = path.join(tempRoot, "data");
		process.env.XDG_STATE_HOME = path.join(tempRoot, "state");
		process.env.XDG_CACHE_HOME = path.join(tempRoot, "cache");
		// Named profiles only adopt XDG when their *own* XDG path already exists,
		// so the profile location stays stable across activations.
		await fs.mkdir(path.join(process.env.XDG_DATA_HOME, "omp", "profiles", "work"), { recursive: true });
		await fs.mkdir(path.join(process.env.XDG_STATE_HOME, "omp", "profiles", "work"), { recursive: true });
		await fs.mkdir(path.join(process.env.XDG_CACHE_HOME, "omp", "profiles", "work"), { recursive: true });

		setProfile("work");

		expect(getAgentDbPath()).toBe(path.join(process.env.XDG_DATA_HOME, "omp", "profiles", "work", "agent.db"));
		expect(getSessionsDir()).toBe(path.join(process.env.XDG_DATA_HOME, "omp", "profiles", "work", "sessions"));
		expect(getPythonGatewayDir()).toBe(
			path.join(process.env.XDG_STATE_HOME, "omp", "profiles", "work", "python-gateway"),
		);
	});

	it("does not silently switch a named profile to XDG once the base app dir appears", async () => {
		if (process.platform === "win32") return;

		process.env.XDG_DATA_HOME = path.join(tempRoot, "data");
		process.env.XDG_STATE_HOME = path.join(tempRoot, "state");
		process.env.XDG_CACHE_HOME = path.join(tempRoot, "cache");

		// Fresh install: XDG vars are set (typical Linux) but no $XDG/omp exists yet.
		// First activation must land in ~/<config-dir>/profiles/work because
		// the profile-specific XDG path does not exist.
		setProfile("work");
		const firstAgentDir = getAgentDir();
		expect(firstAgentDir).toBe(path.join(os.homedir(), configDir, "profiles", "work", "agent"));

		// Later, the base XDG app dir materializes (e.g. via `omp config init-xdg`
		// migrating only the default-profile data). The named profile must stay
		// in its original location until the user explicitly migrates it.
		await fs.mkdir(path.join(process.env.XDG_DATA_HOME, "omp"), { recursive: true });
		await fs.mkdir(path.join(process.env.XDG_STATE_HOME, "omp"), { recursive: true });
		await fs.mkdir(path.join(process.env.XDG_CACHE_HOME, "omp"), { recursive: true });

		setProfile(undefined);
		setProfile("work");
		expect(getAgentDir()).toBe(firstAgentDir);
	});

	it("rejects path-like profile names", () => {
		expect(() => setProfile("../work")).toThrow("Invalid OMP profile");
		expect(() => setProfile("work/team")).toThrow("Invalid OMP profile");
	});

	it("rejects trailing-dot profile names to avoid Windows path collisions", () => {
		for (const name of ["work.", "work.."]) {
			expect(() => setProfile(name)).toThrow("cannot end with");
		}
	});

	it("restores the pre-profile PI_CODING_AGENT_DIR override on reset", () => {
		const customAgentDir = path.join(tempRoot, "custom-agent");
		setAgentDir(customAgentDir);
		expect(getAgentDir()).toBe(customAgentDir);
		expect(process.env.PI_CODING_AGENT_DIR).toBe(customAgentDir);

		setProfile("work");
		expect(getActiveProfile()).toBe("work");
		expect(getAgentDir()).not.toBe(customAgentDir);

		setProfile(undefined);
		expect(getActiveProfile()).toBeUndefined();
		// Critical: reset must restore the user's override, not delete it.
		expect(process.env.PI_CODING_AGENT_DIR).toBe(customAgentDir);
		expect(getAgentDir()).toBe(customAgentDir);
	});

	it("clears PI_CODING_AGENT_DIR on reset when nothing was set originally", () => {
		delete process.env.PI_CODING_AGENT_DIR;
		// Force a baseline snapshot of "no override" via setProfile so a stale
		// module-load snapshot from a previous test cannot leak in.
		setProfile("work");
		setProfile(undefined);
		expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
	});

	it("rejects Windows reserved device names case-insensitively", () => {
		for (const name of ["CON", "con", "PRN", "AUX", "NUL", "COM0", "COM9", "lpt1", "LPT9", "CON.txt", "com1.bak"]) {
			expect(() => setProfile(name)).toThrow("Windows reserved device name");
		}
	});

	it("does not restore a profile-derived agent dir as the default baseline", () => {
		// Reproduces a child process that inherited OMP_PROFILE=work plus the
		// profile-derived PI_CODING_AGENT_DIR that setProfile propagates to
		// children. The module-load snapshot must not capture that profile dir as
		// the default baseline, or setProfile(undefined) would resolve default
		// mode into the work profile's agent dir.
		setProfile("work");
		const workAgentDir = path.join(os.homedir(), configDir, "profiles", "work", "agent");
		expect(getAgentDir()).toBe(workAgentDir);
		expect(process.env.PI_CODING_AGENT_DIR).toBe(workAgentDir);

		// Re-snapshot exactly as module load would, now that OMP_PROFILE and the
		// profile-derived PI_CODING_AGENT_DIR are present in the environment.
		__resetProfileSnapshotForTests();

		setProfile(undefined);
		expect(getActiveProfile()).toBeUndefined();
		expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
		expect(getAgentDir()).toBe(path.join(os.homedir(), configDir, "agent"));
	});
});

describe("profile env + name validation", () => {
	it("honors OMP_PROFILE precedence and treats empty/default as the default profile", () => {
		// OMP_PROFILE is canonical and wins over the legacy PI_PROFILE fallback.
		expect(resolveProfileEnv("work", "other")).toBe("work");
		// PI_PROFILE is consulted only when OMP_PROFILE is undefined.
		expect(resolveProfileEnv(undefined, "work")).toBe("work");
		// An explicitly-empty OMP_PROFILE selects the default profile; it must NOT
		// fall through to the lower-precedence PI_PROFILE.
		expect(resolveProfileEnv("", "work")).toBeUndefined();
		expect(resolveProfileEnv("   ", "work")).toBeUndefined();
		expect(resolveProfileEnv("default", "work")).toBeUndefined();
		expect(resolveProfileEnv(undefined, undefined)).toBeUndefined();
	});

	it("rejects uppercase profile names so isolation is filesystem-independent", () => {
		// `work` and `WORK` would collide on case-insensitive macOS/Windows but
		// differ on Linux; reject uppercase to keep profile identity stable.
		expect(() => normalizeProfileName("WORK")).toThrow("Invalid OMP profile");
		expect(() => normalizeProfileName("Work")).toThrow("Invalid OMP profile");
		expect(normalizeProfileName("work")).toBe("work");
		expect(normalizeProfileName("work-2.0_a")).toBe("work-2.0_a");
	});
});

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("profile database bindings", () => {
	let root = "";
	let home = "";
	let configRoot = "";
	let dataHome = "";
	let probe = "";

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-profile-db-"));
		home = path.join(root, "home");
		configRoot = path.join(home, ".omp");
		dataHome = path.join(root, "data");
		probe = path.join(root, "probe.ts");
		await fs.mkdir(home);
		const dirsUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "src", "dirs.ts")).href;
		await Bun.write(
			probe,
			[
				`import { getAgentDbPath, sameProfileLegacyAgentDb } from ${JSON.stringify(dirsUrl)};`,
				"const dbPath = getAgentDbPath(process.argv[2] || undefined);",
				"const donor = sameProfileLegacyAgentDb(process.argv[3] || dbPath);",
				"process.stdout.write(JSON.stringify({ dbPath, donor: donor ?? null }));",
			].join("\n"),
		);
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function resolveDb(overrides: Record<string, string | undefined> = {}, agentDir = "", target = "") {
		const env: Record<string, string | undefined> = {
			...process.env,
			HOME: home,
			PI_CONFIG_DIR: ".omp",
			OMP_PROFILE: "default",
			PI_PROFILE: undefined,
			PI_CODING_AGENT_DIR: undefined,
			XDG_DATA_HOME: dataHome,
			XDG_STATE_HOME: undefined,
			XDG_CACHE_HOME: undefined,
			...overrides,
		};
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete env[key];
		}
		const proc = Bun.spawn([process.execPath, probe, agentDir, target], {
			cwd: root,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			readStream(proc.stdout as ReadableStream<Uint8Array>),
			readStream(proc.stderr as ReadableStream<Uint8Array>),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout) as { dbPath: string; donor: { path: string; profile: string } | null };
	}

	it("does not switch to XDG when the app directory appears after first resolution", async () => {
		const localDb = path.join(configRoot, "agent", "agent.db");
		const xdgDir = path.join(dataHome, "omp");
		const first = await resolveDb();
		expect(first).toEqual({ dbPath: localDb, donor: null });
		await Bun.write(first.dbPath, "legacy fixture");
		await fs.mkdir(xdgDir, { recursive: true });
		expect(await resolveDb()).toEqual(first);
		await Bun.write(path.join(xdgDir, "agent.db"), "xdg fixture");
		expect(await resolveDb()).toEqual(first);
	});

	it("keeps a pinned XDG database when XDG_DATA_HOME is unset or replaced", async () => {
		const localDb = path.join(configRoot, "agent", "agent.db");
		const xdgDb = path.join(dataHome, "omp", "agent.db");
		const alternateDataHome = path.join(root, "alternate-data");
		await Bun.write(localDb, "legacy fixture");
		await Bun.write(xdgDb, "xdg fixture");
		await fs.mkdir(path.join(alternateDataHome, "omp"), { recursive: true });
		const expected = { dbPath: xdgDb, donor: { path: localDb, profile: "default" } };
		expect(await resolveDb()).toEqual(expected);
		expect(await resolveDb({ XDG_DATA_HOME: undefined })).toEqual(expected);
		expect(await resolveDb({ XDG_DATA_HOME: alternateDataHome }, path.dirname(localDb))).toEqual(expected);
	});

	it("prefers an unbound legacy database over an empty XDG directory", async () => {
		const localDb = path.join(configRoot, "agent", "agent.db");
		await Bun.write(localDb, "legacy fixture");
		await fs.mkdir(path.join(dataHome, "omp"), { recursive: true });
		expect(await resolveDb()).toEqual({ dbPath: localDb, donor: null });
	});

	it("isolates named profiles and alternate agent directories", async () => {
		const defaultLegacy = path.join(configRoot, "agent", "agent.db");
		const xdgDb = path.join(dataHome, "omp", "agent.db");
		const workAgent = path.join(configRoot, "profiles", "work", "agent");
		const workLegacy = path.join(workAgent, "agent.db");
		const workXdgDb = path.join(dataHome, "omp", "profiles", "work", "agent.db");
		const otherLegacy = path.join(configRoot, "profiles", "other", "agent", "agent.db");
		const alternate = path.join(root, "alternate-agent");
		const alternateDb = path.join(alternate, "agent.db");
		expect(await resolveDb({}, alternate)).toEqual({ dbPath: alternateDb, donor: null });
		await Bun.write(defaultLegacy, "default legacy fixture");
		await Bun.write(xdgDb, "default xdg fixture");
		await Bun.write(workLegacy, "work legacy fixture");
		await Bun.write(workXdgDb, "work xdg fixture");
		expect(await resolveDb()).toEqual({ dbPath: xdgDb, donor: { path: defaultLegacy, profile: "default" } });
		expect(await resolveDb({ OMP_PROFILE: "other" })).toEqual({ dbPath: otherLegacy, donor: null });
		const work = { OMP_PROFILE: "work" };
		expect(await resolveDb(work)).toEqual({ dbPath: workXdgDb, donor: { path: workLegacy, profile: "work" } });
		expect(await resolveDb(work, "", xdgDb)).toEqual({ dbPath: workXdgDb, donor: null });
		expect(await resolveDb(work, alternate)).toEqual({ dbPath: alternateDb, donor: null });
		expect(await resolveDb({ PI_CODING_AGENT_DIR: alternate }, "", xdgDb)).toEqual({
			dbPath: alternateDb,
			donor: null,
		});

		await fs.unlink(workLegacy);
		await fs.symlink(defaultLegacy, workLegacy);
		expect(await resolveDb(work)).toEqual({ dbPath: workXdgDb, donor: null });
	});

	it("publishes one complete binding when first launches disagree on XDG", async () => {
		const xdgDir = path.join(dataHome, "omp");
		await fs.mkdir(xdgDir, { recursive: true });
		const [xdg, local] = await Promise.all([resolveDb(), resolveDb({ XDG_DATA_HOME: undefined })]);
		expect([path.join(xdgDir, "agent.db"), path.join(configRoot, "agent", "agent.db")]).toContain(xdg.dbPath);
		expect(local).toEqual(xdg);
		expect(await resolveDb()).toEqual(xdg);
	});
});

describe("dirs module import behavior", () => {
	it("does not scrub inherited macOS malloc logging env variables on import", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-dirs-import-"));
		try {
			const probePath = path.join(root, "probe.ts");
			const dirsUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "src", "dirs.ts")).href;
			await Bun.write(
				probePath,
				[
					`import ${JSON.stringify(dirsUrl)};`,
					"process.stdout.write(JSON.stringify({",
					"	malloc: process.env.MallocStackLogging,",
					"	compact: process.env.MallocStackLoggingNoCompact,",
					"}));",
				].join("\n"),
			);

			const childEnv: Record<string, string | undefined> = {
				...process.env,
				MallocStackLogging: "0",
				MallocStackLoggingNoCompact: "0",
			};
			const proc = Bun.spawn([process.execPath, probePath], {
				stdout: "pipe",
				stderr: "pipe",
				env: childEnv,
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				malloc: "0",
				compact: "0",
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("exposes worker-host without loading agent env", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-worker-host-import-"));
		try {
			const workerHostUrl = import.meta.resolve("@oh-my-pi/pi-utils/worker-host");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(path.join(agentDir, ".env"), "OMP_WORKER_HOST_PROBE=from-agent-env\n");
			const probePath = path.join(root, "probe.ts");
			await Bun.write(
				probePath,
				[
					`import { declareWorkerHostEntry, workerHostEntry } from ${JSON.stringify(workerHostUrl)};`,
					"declareWorkerHostEntry();",
					"process.stdout.write(JSON.stringify({",
					"	envProbe: process.env.OMP_WORKER_HOST_PROBE ?? null,",
					"	hostDeclared: workerHostEntry() === Bun.main,",
					"}));",
				].join("\n"),
			);

			const childEnv: Record<string, string | undefined> = {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
			};
			delete childEnv.OMP_WORKER_HOST_PROBE;
			const proc = Bun.spawn([process.execPath, probePath], {
				stdout: "pipe",
				stderr: "pipe",
				env: childEnv,
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				envProbe: null,
				hostDeclared: true,
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("ignores inherited profile agent dir when OMP_PROFILE explicitly selects default", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-dirs-default-profile-"));
		const probeConfigDir = `.omp-default-profile-${Snowflake.next()}`;
		try {
			const dirsUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "src", "dirs.ts")).href;
			const workAgentDir = path.join(os.homedir(), probeConfigDir, "profiles", "work", "agent");
			const defaultAgentDir = path.join(os.homedir(), probeConfigDir, "agent");

			for (const ompProfile of ["", "default"]) {
				const probePath = path.join(root, `default-profile-${ompProfile || "empty"}.ts`);
				await Bun.write(
					probePath,
					[
						`import { getActiveProfile, getAgentDir } from ${JSON.stringify(dirsUrl)};`,
						"process.stdout.write(JSON.stringify({",
						"	activeProfile: getActiveProfile() ?? null,",
						"	agentDir: getAgentDir(),",
						"}));",
					].join("\n"),
				);

				const childEnv: Record<string, string | undefined> = {
					...process.env,
					PI_CONFIG_DIR: probeConfigDir,
					OMP_PROFILE: ompProfile,
					PI_PROFILE: "work",
					PI_CODING_AGENT_DIR: workAgentDir,
				};
				const proc = Bun.spawn([process.execPath, probePath], {
					stdout: "pipe",
					stderr: "pipe",
					env: childEnv,
				});
				const [stdout, stderr, exitCode] = await Promise.all([
					readStream(proc.stdout as ReadableStream<Uint8Array>),
					readStream(proc.stderr as ReadableStream<Uint8Array>),
					proc.exited,
				]);

				expect(exitCode, stderr).toBe(0);
				expect(JSON.parse(stdout)).toEqual({
					activeProfile: null,
					agentDir: defaultAgentDir,
				});
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
			await fs.rm(path.join(os.homedir(), probeConfigDir), { recursive: true, force: true });
		}
	});

	it("honors XDG dir keys from a profile .env applied after the resolver froze", async () => {
		if (process.platform === "win32") return;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-profile-env-xdg-"));
		const homeDir = path.join(root, "home");
		const xdgStateRoot = path.join(root, "xdg-state");
		const profileConfigDir = `.omp-env-xdg-${Snowflake.next()}`;
		try {
			const envUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "src", "env.ts")).href;
			const dirsUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "src", "dirs.ts")).href;
			const agentDir = path.join(homeDir, profileConfigDir, "profiles", "work", "agent");
			await fs.mkdir(agentDir, { recursive: true });
			// The profile's agent .env sets a directory-affecting key. env.ts parses
			// and applies it to the environment *after* dirs.ts froze the resolver at
			// import time — the exact ordering refreshDirsFromEnv() guards.
			await Bun.write(path.join(agentDir, ".env"), `XDG_STATE_HOME=${xdgStateRoot}\n`);
			// Named profiles only adopt XDG when their own XDG path already exists.
			const xdgProfileRoot = path.join(xdgStateRoot, "omp", "profiles", "work");
			await fs.mkdir(xdgProfileRoot, { recursive: true });

			const probePath = path.join(root, "probe.ts");
			await Bun.write(
				probePath,
				[
					`import ${JSON.stringify(envUrl)};`,
					`import { getActiveProfile, getAgentDir, getPythonGatewayDir } from ${JSON.stringify(dirsUrl)};`,
					"process.stdout.write(JSON.stringify({",
					"	activeProfile: getActiveProfile() ?? null,",
					"	agentDir: getAgentDir(),",
					"	pythonGateway: getPythonGatewayDir(),",
					"}));",
				].join("\n"),
			);

			const childEnv: Record<string, string | undefined> = {
				...process.env,
				HOME: homeDir,
				PI_CONFIG_DIR: profileConfigDir,
				OMP_PROFILE: "work",
				PI_PROFILE: "work",
			};
			delete childEnv.PI_CODING_AGENT_DIR;
			delete childEnv.XDG_DATA_HOME;
			delete childEnv.XDG_STATE_HOME;
			delete childEnv.XDG_CACHE_HOME;
			const proc = Bun.spawn([process.execPath, probePath], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
				env: childEnv,
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			// Before the fix the frozen resolver ignored the late XDG_STATE_HOME and
			// python-gateway resolved under the home-based agent dir. After the fix
			// it lands under the profile-specific XDG state root.
			expect(JSON.parse(stdout)).toEqual({
				activeProfile: "work",
				agentDir: path.join(homeDir, profileConfigDir, "profiles", "work", "agent"),
				pythonGateway: path.join(xdgProfileRoot, "python-gateway"),
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

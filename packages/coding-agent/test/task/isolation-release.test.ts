import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// Real SDK/executor/lifecycle integration, not substituted sessions/transports.
// Explicitly opt in to real requests through the configured canonical auth broker.
// Only read-only canonical config/auth locators cross into the isolated child.
const live = process.env.OMP_ISOLATION_LIVE === "1";
const configFile = process.env.OMP_ISOLATION_CONFIG ?? path.join(os.homedir(), ".omp/agent/testing.yml");
const authAgentDir =
	process.env.OMP_ISOLATION_AUTH_AGENT_DIR ??
	path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local/share"), "omp");

async function releaseScenario(followup: boolean, signalExit = false): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	try {
		await fs.access(configFile);
		await fs.access(authAgentDir);
		const code = `
			import * as fs from "node:fs";
			import * as path from "node:path";
			import { discoverAuthStorage, loadEffectiveAuthAccountPolicyConfig } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
			import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
			import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
			import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
			import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
			import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
			const finishCleanup = Promise.withResolvers();
			const cleanupStarted = Promise.withResolvers();
			if (${signalExit}) {
				postmortem.installProcessHandlers();
				process.once("SIGHUP", () => {
					// Real delayed owner cleanup, past the already-expired lifecycle grace.
					setTimeout(() => finishCleanup.resolve(), 100);
				});
			}
			const root = process.env.TEST_ROOT;
			const repo = path.join(root, "source");
			fs.mkdirSync(repo);
			function git(...args) {
				const child = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
				if (child.exitCode !== 0) throw new Error(child.stderr.toString());
				return child.stdout.toString().trim();
			}
			git("init", "--initial-branch=main");
			fs.writeFileSync(path.join(repo, "base.txt"), "base\\n");
			git("add", "."); git("commit", "-m", "baseline");
			const sourceHead = git("rev-parse", "HEAD");
			const artifactsDir = path.join(root, "artifacts");
			fs.mkdirSync(artifactsDir);
			const id = "RealRelease";
			const branch = "omp/task/" + id;
			const settings = await Settings.loadReadOnly({
				cwd: repo, agentDir: path.join(root, "agent"), configFiles: [process.env.OMP_ISOLATION_CONFIG],
				overrides: { "task.isolation.commits": "generic", "compaction.enabled": false },
			});
			const policy = await loadEffectiveAuthAccountPolicyConfig({ agentDir: process.env.OMP_ISOLATION_AUTH_AGENT_DIR });
			const storage = await discoverAuthStorage(process.env.OMP_ISOLATION_AUTH_AGENT_DIR, {
				accountPolicies: policy.accountPolicies,
				authStorageOptions: { defaultReservePct: policy.defaultReservePct },
			});
			const registry = new ModelRegistry(storage, path.join(root, "models.yml"), { settings });
			let worktree;
			let wakeObservedCapturedBranch = false;
			try {
				const result = await runIsolatedSubprocess({
					baseOptions: {
						cwd: repo, id, index: 0, task: "Reply exactly ready. Do not use tools.",
						agent: { name: "release-test", description: "Release integration", source: "bundled", systemPrompt: "Reply briefly without tools.", tools: [] },
						description: "release integration", modelOverride: "openai-codex/gpt-6-luna",
						thinkingLevel: "off", structured: false, keepAlive: true, maxRuntimeMs: 120000,
						authStorage: storage, modelRegistry: registry, settings,
						extensionRoots: () => ({ explicit: [], mode: "explicit-only" }),
						onRelease: ${signalExit} ? async () => {
							fs.writeFileSync(path.join(root, "release-started"), worktree);
							cleanupStarted.resolve();
							await finishCleanup.promise;
						} : undefined,
						deferIrcWakeRelease: release => {
							wakeObservedCapturedBranch = git("show", branch + ":task.txt") === "run-end";
							release();
						},
					},
					context: { repoRoot: repo }, openWorkspace: nativeWorkspace(undefined), agentId: id, mergeMode: "branch", artifactsDir,
					onSubprocessResult: result => {
						if (result.exitCode !== 0 || result.error) return;
						const slot = fs.readdirSync(process.env.OMP_WORKTREE_DIR).find(name => name.startsWith("t-repo-"));
						worktree = path.join(process.env.OMP_WORKTREE_DIR, slot, "m");
						fs.writeFileSync(path.join(worktree, "task.txt"), "run-end\\n");
					},
					buildFailureResult: error => { throw error; },
				});
				if (result.exitCode !== 0 || result.error || !worktree) throw new Error("Live task failed: " + result.error + result.stderr);
				if (!wakeObservedCapturedBranch) throw new Error("IRC wake released before actual branch capture");
				const runEnd = git("rev-parse", branch);
				if (${followup}) fs.writeFileSync(path.join(worktree, "task.txt"), "follow-up\\n");
				if (${signalExit}) {
					void AgentLifecycleManager.global().release(id);
					await cleanupStarted.promise;
					await AgentLifecycleManager.global().dispose(Date.now());
					if (!fs.existsSync(path.join(root, "release-started")) || !fs.existsSync(worktree)) {
						throw new Error("Expected pending owner cleanup after the shutdown grace expired");
					}
					process.kill(process.pid, "SIGHUP");
					await new Promise(() => {});
				}
				await AgentLifecycleManager.global().release(id);
				const released = git("rev-parse", branch);
				if (${followup} ? released === runEnd : released !== runEnd) throw new Error("Incorrect release recapture");
				if (git("show", branch + ":task.txt") !== (${followup} ? "follow-up" : "run-end")) throw new Error("Final branch lost task bytes");
				if (fs.existsSync(worktree)) throw new Error("Released workspace still registered");
				if (git("rev-parse", "HEAD") !== sourceHead || fs.existsSync(path.join(repo, "task.txt"))) throw new Error("Source checkout changed");
			} finally {
				finishCleanup.resolve();
				await AgentLifecycleManager.global().release(id);
				storage.close();
			}
		`;
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? "",
			HOME: root,
			TEST_ROOT: root,
			TMPDIR: root,
			XDG_CONFIG_HOME: path.join(root, "config"),
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
			XDG_CACHE_HOME: path.join(root, "cache"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			PI_CONFIG_FILES: "",
			OMP_PROFILE: "",
			OMP_WORKTREE_DIR: path.join(root, "slots"),
			OMP_ISOLATION_CONFIG: configFile,
			OMP_ISOLATION_AUTH_AGENT_DIR: authAgentDir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Isolation test",
			GIT_AUTHOR_EMAIL: "isolation@example.invalid",
			GIT_COMMITTER_NAME: "Isolation test",
			GIT_COMMITTER_EMAIL: "isolation@example.invalid",
			OTEL_SDK_DISABLED: "true",
			TERM: "dumb",
		};
		for (const key of ["LD_LIBRARY_PATH", "NIX_SSL_CERT_FILE", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
			if (process.env[key]) env[key] = process.env[key]!;
		}
		const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env,
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
		});
		const [out, err, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const expectedExit = signalExit ? 129 : 0;
		expect({ exit, failure: exit === expectedExit ? "" : out + err }).toEqual({ exit: expectedExit, failure: "" });
		if (signalExit) {
			const worktree = await fs.readFile(path.join(root, "release-started"), "utf8");
			expect(
				await fs.stat(worktree).then(
					() => true,
					() => false,
				),
			).toBe(false);
			const captured = Bun.spawnSync([
				"git",
				"-C",
				path.join(root, "source"),
				"show",
				"omp/task/RealRelease:task.txt",
			]);
			expect(captured.exitCode, captured.stderr.toString()).toBe(0);
			expect(captured.stdout.toString()).toBe("follow-up\n");
			expect(await fs.readFile(path.join(root, "source", "base.txt"), "utf8")).toBe("base\n");
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

test.skipIf(!live)(
	"unchanged release preserves branch identity and publishes captured bytes before IRC wakes (needs OMP_ISOLATION_LIVE=1)",
	async () => {
		await releaseScenario(false);
	},
	180_000,
);

test.skipIf(!live)(
	"release recaptures follow-up bytes without changing the source checkout (needs OMP_ISOLATION_LIVE=1)",
	async () => {
		await releaseScenario(true);
	},
	180_000,
);

test.skipIf(!live)(
	"SIGHUP joins timed-out owner cleanup until the registered sandbox is removed (needs OMP_ISOLATION_LIVE=1)",
	async () => {
		await releaseScenario(true, true);
	},
	180_000,
);

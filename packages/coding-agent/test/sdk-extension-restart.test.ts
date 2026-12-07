import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { chmod, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { resolveRestartEntryCmd } from "../src/modes/interactive-mode";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { AgentRegistry, type AgentRef } from "../src/registry/agent-registry";

// Invariants: refusal preserves work; acceptance closes admission synchronously;
// child work counts even when its parent is idle. Real SDK sessions and real
// shell processes exercise the production guards without provider calls/mocks.
async function scenario(
	run: (sessions: AgentSession[], register: (session: AgentSession, parentId?: string) => AgentRef) => Promise<void>,
	beforeShutdown?: () => { cancel: boolean },
) {
	const dir = TempDir.createSync(path.join(tmpdir(), "omp-restart-admission-"));
	const cwd = dir.path();
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(cwd);
	const sessions: AgentSession[] = [];
	const refs: AgentRef[] = [];
	let authStorage: AuthStorage | undefined;
	try {
		authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		for (let i = 0; i < 2; i++) {
			const manager = SessionManager.inMemory(cwd);
			try {
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					authStorage,
					modelRegistry,
					agentId: `restart-${path.basename(cwd)}-${i}`,
					taskDepth: i,
					parentAgentId: i ? `restart-${path.basename(cwd)}-0` : undefined,
					settings: Settings.isolated({ "compaction.enabled": false }),
					model: getBundledModel("openai", "gpt-4o"),
					sessionManager: manager,
					disableExtensionDiscovery: true,
					extensions: i === 0 && beforeShutdown ? [pi => pi.on("session_before_shutdown", beforeShutdown)] : [],
					customTools: [],
					skills: [],
					rules: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					skipPythonPreflight: true,
					toolNames: [],
					restrictToolNames: i !== 0 || !beforeShutdown,
					preservePrompt: false,
				});
				sessions.push(session);
			} catch (error) {
				await manager.close();
				throw error;
			}
		}
		await run(sessions, (session, parentId) => {
			const ref = AgentRegistry.global().register({
				id: `restart-${path.basename(cwd)}-${refs.length}`,
				displayName: "Restart admission regression",
				kind: parentId ? "sub" : "main",
				parentId,
				session,
				status: "running",
			});
			refs.push(ref);
			return ref;
		});
	} finally {
		const cleanup = await Promise.allSettled(sessions.reverse().map(session => session.dispose()));
		for (const ref of refs) AgentRegistry.global().unregister(ref.id, ref);
		authStorage?.close();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		__resetDirsFromEnvForTests();
		await dir.remove();
		expect(cleanup.filter(result => result.status === "rejected")).toEqual([]);
	}
}

async function runningBash(session: AgentSession) {
	let ready!: () => void;
	const started = new Promise<void>(resolve => {
		ready = resolve;
	});
	let output = "";
	const result = session.executeBash("printf restart-ready; sleep 0.3; printf restart-completed", chunk => {
		output += chunk;
		if (output.includes("restart-ready")) ready();
	});
	await Promise.race([
		started,
		result.then(() => {
			throw new Error("Bash exited before readiness");
		}),
	]);
	return { result, output: () => output };
}

describe("restart admission through the production SDK", () => {
	it(
		"refuses a nonforced restart veto without closing ingress, and does not ask on force",
		async () => {
			let vetoCalls = 0;
			await scenario(
				async ([session]) => {
					await expect(Promise.resolve().then(() => session.acceptRestart())).rejects.toThrow(
						"Session close cancelled by an extension",
					);
					expect(session.isDisposed).toBe(false);
					const bash = await runningBash(session);
					await bash.result;
					expect(bash.output()).toContain("restart-completed");
					await session.acceptRestart({ force: true });
					expect(session.isDisposed).toBe(true);
				},
				() => {
					vetoCalls++;
					return { cancel: true };
				},
			);
			expect(vetoCalls).toBe(1);
		},
		60_000,
	);

	it(
		"refuses a live shell without disposing or interrupting its output",
		() =>
			scenario(async ([session]) => {
				const bash = await runningBash(session);
				expect(() => session.acceptRestart()).toThrow();
				expect(session.isDisposed).toBe(false);
				await bash.result;
				expect(bash.output()).toContain("restart-completed");
				session.acceptRestart();
				expect(session.isDisposed).toBe(true);
			}),
		60_000,
	);

	it(
		"closes prompt and shell admission before a forced restart can yield to response flushing",
		() =>
			scenario(async ([session]) => {
				const bash = await runningBash(session);
				session.acceptRestart({ force: true });
				expect(session.isDisposed).toBe(true);
				await expect(session.prompt("This must never reach a provider")).rejects.toThrow();
				await expect(Promise.resolve().then(() => session.executeBash("printf should-not-run"))).rejects.toThrow();
				expect(() => session.acceptRestart({ force: true })).toThrow();
				await bash.result;
			}),
		60_000,
	);

	it(
		"refuses an idle parent's restart while a real registered child is executing",
		() =>
			scenario(async ([parent, child], register) => {
				const root = register(parent);
				const ref = register(child, root.id);
				const bash = await runningBash(child);
				expect(() => child.acceptRestart({ force: true })).toThrow("main agent");
				expect(() => parent.acceptRestart()).toThrow();
				expect(parent.isDisposed).toBe(false);
				await bash.result;
				AgentRegistry.global().unregister(ref.id, ref);
				parent.acceptRestart();
				expect(parent.isDisposed).toBe(true);
			}),
		60_000,
	);
});

it("executes the currently selected profile generation with inherited cwd and environment", async () => {
	const dir = TempDir.createSync(path.join(tmpdir(), "omp-restart-profile-"));
	const home = dir.path();
	const previousHome = process.env.HOME;
	try {
		const profiles = path.join(home, ".local/state/nix/profiles");
		await mkdir(profiles, { recursive: true });
		for (const generation of ["old", "selected"]) {
			const bin = path.join(home, generation, "bin");
			await mkdir(bin, { recursive: true });
			const executable = path.join(bin, "omp");
			await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' '${generation}' \"$PWD\" \"$RESTART_PROOF\"\n`);
			await chmod(executable, 0o755);
		}
		process.env.HOME = home;
		const profile = path.join(profiles, "omp");
		await symlink(path.join(home, "old"), profile);
		const cmd = resolveRestartEntryCmd();
		// Resolve before switching: retaining a realpath or process.execPath here
		// would execute the old generation after a profile update.
		await unlink(profile);
		await symlink(path.join(home, "selected"), profile);
		const child = Bun.spawn(cmd, {
			cwd: home,
			env: { ...process.env, RESTART_PROOF: "inherited" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [output, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		expect(output.trim().split("\n")).toEqual(["selected", home, "inherited"]);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		await dir.remove();
	}
});

it("exec replacement preserves changed environment without putting its values in argv", async () => {
	const secret = `restart-private-${crypto.randomUUID()}`;
	const moduleUrl = new URL("../src/modes/interactive-mode.ts", import.meta.url).href;
	const target = `console.log(JSON.stringify({
		value: process.env.RESTART_EXEC_SECRET, pid: process.pid, argv: process.argv,
		kernelArgv: process.platform === "linux" ? await Bun.file("/proc/self/cmdline").text() : undefined,
	}))`;
	const entrypoint = `
		const { execRestart } = await import(${JSON.stringify(moduleUrl)});
		process.env.RESTART_EXEC_SECRET = await Bun.stdin.text();
		execRestart([process.execPath, "-e", ${JSON.stringify(target)}]);
	`;
	const env = { ...process.env };
	delete env.RESTART_EXEC_SECRET;
	const child = Bun.spawn([process.execPath, "-e", entrypoint], {
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	child.stdin.write(secret);
	child.stdin.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const result = JSON.parse(stdout);
	expect(result.value).toBe(secret);
	expect(result.pid).toBe(child.pid);
	expect(JSON.stringify(result.argv)).not.toContain(secret);
	if (result.kernelArgv !== undefined) expect(result.kernelArgv).not.toContain(secret);
}, 60_000);

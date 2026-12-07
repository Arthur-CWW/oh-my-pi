import { expect, test } from "bun:test";
import { join } from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// The extension owns a real child process that remains alive across `new_session`.
// No prompt is sent and no external provider is substituted.
test("RPC native work belongs to the journal, not the foreground settlement predicate or process", async () => {
	await using temp = await TempDir.create("@rpc-native-work-");
	const extension = temp.join("native-work.ts");
	await Bun.write(
		extension,
		`
export default function(pi) {
  let task, old;
  pi.on("session_start", (_event, ctx) => {
    old = ctx.sessionManager.getSessionId();
    task = Bun.spawn([Bun.which("cat")], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    ctx.reportNativeWork({journal: old, provider: "fixture", busy: task.exitCode === null});
  });
  pi.on("session_switch", (_event, ctx) => {
    if (task.exitCode !== null) throw new Error("old-journal task exited before journal switch");
    ctx.reportNativeWork({journal: old, provider: "fixture", busy: true});
    ctx.reportNativeWork({journal: ctx.sessionManager.getSessionId(), provider: "fixture", busy: false});
  });
  pi.on("session_before_shutdown", () => task?.exitCode === null ? {cancel: true, reason: "old journal owns a child"} : undefined);
  pi.on("session_shutdown", async () => { if (task) {task.stdin.end(); await task.exited;} });
}
`,
	);
	const exe = Bun.env.OMP_NATIVE_WORK_COMPILED;
	const prefix = exe ? [exe] : [process.execPath, join(import.meta.dir, "../src/cli.ts")];
	const client = new RpcClient({
		command: [
			...prefix,
			"--mode",
			"rpc",
			"--offline",
			"--no-extensions",
			"--extension",
			extension,
			"--no-skills",
			"--no-rules",
			"--no-tools",
			"--no-lsp",
			"--no-title",
			"--no-prewalk",
		],
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH ?? "",
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_STATE_HOME: temp.join("state"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_CONFIG_FILES: "",
			PI_NO_TITLE: "1",
		},
	});
	try {
		await client.start();
		const first = await client.getState();
		expect(first).toMatchObject({
			isStreaming: false,
			isSettled: true,
			nativeWork: { journal: first.sessionId, busy: true, providers: { fixture: { busy: true } } },
		});
		expect(await client.newSession()).toEqual({ cancelled: false });
		const second = await client.getState();
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(second).toMatchObject({
			isStreaming: false,
			isSettled: true,
			nativeWork: { journal: second.sessionId, busy: false, providers: { fixture: { busy: false } } },
		});
	} finally {
		await client.stop();
	}
}, 60_000);

test("an idle new journal cannot bypass a retained old-journal shutdown veto", async () => {
	await using temp = await TempDir.create("@native-work-veto-");
	const work = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
	try {
		const { session } = await createAgentSession({
			cwd: temp.path(),
			agentDir: temp.join("agent"),
			sessionManager: SessionManager.inMemory(temp.path()),
			settings: Settings.isolated({}),
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			extensions: [
				pi => {
					pi.on("session_start", (_event, ctx) =>
						ctx.reportNativeWork?.({
							journal: ctx.sessionManager.getSessionId(),
							provider: "fixture",
							busy: work.exitCode === null,
						}),
					);
					pi.on("session_switch", (_event, ctx) =>
						ctx.reportNativeWork?.({
							journal: ctx.sessionManager.getSessionId(),
							provider: "fixture",
							busy: false,
						}),
					);
					pi.on("session_before_shutdown", () =>
						work.exitCode === null ? { cancel: true, reason: "old journal owns a child" } : undefined,
					);
				},
			],
		});
		try {
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw error.error;
				},
			});
			expect(session.extensionRunner?.getNativeWork()?.busy).toBe(true);
			expect(await session.newSession()).toBe(true);
			expect(session.extensionRunner?.getNativeWork()).toMatchObject({ journal: session.sessionId, busy: false });
			await expect(session.confirmLifecycleClose()).rejects.toThrow("old journal owns a child");
			work.stdin.end();
			await work.exited;
			await session.confirmLifecycleClose();
		} finally {
			await session.dispose();
		}
	} finally {
		if (work.exitCode === null) work.kill();
		await work.exited;
	}
});

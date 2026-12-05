import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const shutdownModule = path.resolve(import.meta.dir, "../src/session/prepared-shutdown.ts");

// Invariants: idle close actually terminates despite live handles, allows the
// response grace, and never invokes exit-time durable cleanup or removes worktrees.
// This integration deliberately uses the platform clock: fake timers cannot
// exercise a separate process's libc _exit or the real transport-response grace.
it.skipIf(process.platform !== "linux")(
	"prepared idle exit preserves a real git worktree and response grace without running exit cleanup",
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), "omp-prepared-shutdown-"));
		try {
			const repo = path.join(root, "repo");
			const worktree = path.join(root, "worktree");
			const cleanupMarker = path.join(root, "exit-cleanup");
			async function git(...args: string[]): Promise<void> {
				const process = Bun.spawn(["git", ...args], { stdout: "ignore", stderr: "pipe" });
				const [code, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
				if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
			}
			await git("init", "-q", repo);
			await git(
				"-C",
				repo,
				"-c",
				"user.name=Prepared exit regression",
				"-c",
				"user.email=test@invalid",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"initial",
			);
			await git("-C", repo, "worktree", "add", "-q", "-b", "prepared-exit", worktree);
			const draft = path.join(worktree, "unsaved-work.txt");
			await writeFile(draft, "work that must survive idle close\n");
			const script = [
				`import { preparedShutdown } from ${JSON.stringify(shutdownModule)};`,
				'import { writeFileSync } from "node:fs";',
				'if (!preparedShutdown) throw new Error("Linux native exit was not preloaded");',
				`process.on("exit", () => writeFileSync(${JSON.stringify(cleanupMarker)}, "cleanup ran"));`,
				// A live handle must not defeat the native exit, and a response which
				// completes during the grace must not be lost to immediate termination.
				"setInterval(() => {}, 1000);",
				"const admittedAt = performance.now();",
				'process.stdout.write("accepted\\n");',
				'process.on("exit", () => process.stdout.write("unexpected JS exit\\n"));',
				"preparedShutdown();",
				'setTimeout(() => process.stdout.write(JSON.stringify({ graceElapsedMs: performance.now() - admittedAt }) + "\\n"), 100);',
			].join("\n");
			const child = Bun.spawn([process.execPath, "--eval", script], {
				cwd: worktree,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);
			try {
				const [code, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(code, stderr).toBe(0);
				const lines = stdout.trim().split("\n");
				expect(lines[0]).toBe("accepted");
				expect(JSON.parse(lines[1]!).graceElapsedMs).toBeGreaterThanOrEqual(75);
				expect(stdout).not.toContain("unexpected JS exit");
				expect(await Bun.file(cleanupMarker).exists()).toBe(false);
				expect(await readFile(draft, "utf8")).toBe("work that must survive idle close\n");
				await git("-C", worktree, "rev-parse", "--is-inside-work-tree");
			} finally {
				clearTimeout(deadline);
				if (child.exitCode === null) child.kill("SIGKILL");
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	15_000,
);

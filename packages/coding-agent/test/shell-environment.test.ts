import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDirenvPreflight } from "../src/exec/bash-executor";
import { applyShellEnvironment, withShellEnvironment } from "../src/exec/shell-environment";

test("execution environment scopes survive deferred work without crossing concurrent calls", async () => {
	const firstEntered = Promise.withResolvers<void>();
	const secondEntered = Promise.withResolvers<void>();
	const first = withShellEnvironment(
		() => ({ OMP_GH_MODEL: "first" }),
		async () => {
			firstEntered.resolve();
			await secondEntered.promise;
			return applyShellEnvironment("gh --version", "/tmp", {})?.OMP_GH_MODEL;
		},
	);
	const second = withShellEnvironment(
		() => ({ OMP_GH_MODEL: "second" }),
		async () => {
			await firstEntered.promise;
			secondEntered.resolve();
			return applyShellEnvironment("gh --version", "/tmp", {})?.OMP_GH_MODEL;
		},
	);
	expect(await Promise.all([first, second])).toEqual(["first", "second"]);
	expect(applyShellEnvironment("gh --version", "/tmp", undefined)).toBeUndefined();
});

test.skipIf(!Bun.which("direnv"))(
	"real direnv cannot replace an execution-only wrapper or rewrite the command",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "omp-shell-environment-"));
		const saved: Record<string, string | undefined> = {};
		for (const key of ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
			saved[key] = process.env[key];
			process.env[key] = join(root, key.toLowerCase());
			await mkdir(process.env[key]!, { recursive: true });
		}
		try {
			const cwd = join(root, "project");
			await mkdir(cwd);
			await writeFile(join(cwd, ".envrc"), 'PATH_add /direnv/toolchain\nexport OMP_GH_MODEL="direnv model"\n');
			// Match the executor's clean baseline, including its isolated trust store.
			const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("DIRENV_")));
			const allow = Bun.spawn(["direnv", "allow", cwd], { env, stdout: "pipe", stderr: "pipe" });
			expect(await allow.exited, await new Response(allow.stderr).text()).toBe(0);
			const command = "command -v gh";
			const preflight = await withShellEnvironment(
				({ env }) => ({
					PATH: `/disclosure/bin:${env.PATH ?? ""}`,
					OMP_GH_MODEL: "posting model",
				}),
				() => applyDirenvPreflight(command, cwd, { direnvSetting: "auto" }),
			);
			expect(preflight.command).toBe(command);
			expect(preflight.env?.PATH?.startsWith("/disclosure/bin:/direnv/toolchain:")).toBe(true);
			expect(preflight.env?.OMP_GH_MODEL).toBe("posting model");
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(root, { recursive: true, force: true });
		}
	},
);

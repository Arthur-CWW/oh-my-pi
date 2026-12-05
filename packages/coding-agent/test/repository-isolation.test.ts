import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { mergeIsolatedChanges } from "../src/task/isolation-runner";
import {
	createRepositoryIsolation,
	cleanupRepositoryIsolation,
	sweepRepositoryIsolations,
	REPOSITORY_ISOLATION_FILE,
} from "../src/task/repository-isolation";

// Invariants: isolation is a native shared-store workspace, never a directory
// copy; live owners survive sweeps; dead owners lose no tracked, staged, binary,
// or untracked bytes; failed recovery/apply never destroys the remaining copy.
// All repositories, ownership processes and failure modes below are real.
// These integration scenarios spawn many Git/jj processes and can run under suite load.
const INTEGRATION_TIMEOUT_MS = 60_000;
const original = Buffer.from("first\noriginal\nlast\n");
const staged = Buffer.from("first\nstaged-only\nlast\n");
const edited = Buffer.from("first\nworking-edit\nlast\n");
const binary = Buffer.from([0, 255, 1, 128, 0, 13, 10, 42]);
const untracked = Buffer.from("untracked recovery: 雪\n");
const helper = path.resolve(import.meta.dir, "../src/task/repository-isolation.ts");

function execute(args: string[], cwd: string, input?: Uint8Array) {
	return Bun.spawnSync(args, {
		cwd,
		stdin: input ?? "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Isolation test",
			GIT_AUTHOR_EMAIL: "isolation@example.invalid",
			GIT_COMMITTER_NAME: "Isolation test",
			GIT_COMMITTER_EMAIL: "isolation@example.invalid",
		},
	});
}
function command(args: string[], cwd: string, input?: Uint8Array): Buffer {
	const result = execute(args, cwd, input);
	if (result.exitCode !== 0) throw new Error(`${args.join(" ")}: ${result.stderr.toString()}`);
	return Buffer.from(result.stdout);
}
const git = (cwd: string, ...args: string[]) =>
	command(["git", ...args], cwd)
		.toString()
		.trim();
const jj = (cwd: string, ...args: string[]) =>
	command(["jj", ...args], cwd)
		.toString()
		.trim();

async function scenario(run: (dir: string, root: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-repository-isolation-"));
	try {
		await run(dir, path.join(dir, "slots"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
async function gitRepo(dir: string, subdirectory = "nested") {
	const repo = path.join(dir, "source");
	await fs.mkdir(path.join(repo, subdirectory), { recursive: true });
	git(repo, "init", "--initial-branch=main");
	git(repo, "config", "core.autocrlf", "false");
	await fs.writeFile(path.join(repo, "tracked.txt"), original);
	await fs.writeFile(path.join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3]));
	await fs.writeFile(path.join(repo, subdirectory, "keep.txt"), "nested baseline\n");
	await fs.writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "baseline");
	return repo;
}
async function edit(cwd: string, withStage: boolean) {
	if (withStage) {
		await fs.writeFile(path.join(cwd, "tracked.txt"), staged);
		git(cwd, "add", "tracked.txt");
	}
	await fs.writeFile(path.join(cwd, "tracked.txt"), edited);
	await fs.writeFile(path.join(cwd, "binary.bin"), binary);
	await fs.mkdir(path.join(cwd, "new directory"), { recursive: true });
	await fs.writeFile(path.join(cwd, "new directory", "雪.txt"), untracked);
}
async function expectEdits(cwd: string) {
	expect(await fs.readFile(path.join(cwd, "tracked.txt"))).toEqual(edited);
	expect(await fs.readFile(path.join(cwd, "binary.bin"))).toEqual(binary);
	expect(await fs.readFile(path.join(cwd, "new directory", "雪.txt"))).toEqual(untracked);
}
interface Recovery {
	store: string;
	base: string;
	commit: string;
	kind: "git" | "jj";
	submodules: Array<{ relativePath: string; store: string; base: string; commit: string; artifactPath: string }>;
}
async function restore(recovery: string, target: string) {
	const manifest: Recovery = JSON.parse(await fs.readFile(path.join(recovery, "recovery.json"), "utf8"));
	command(["git", "clone", "--shared", "--no-checkout", manifest.store, target], path.dirname(target));
	command(["git", "unpack-objects"], target, await fs.readFile(path.join(recovery, "objects.pack")));
	git(target, "checkout", "--detach", manifest.commit);
	for (const module of manifest.submodules) {
		const cwd = path.join(target, module.relativePath);
		await fs.mkdir(path.dirname(cwd), { recursive: true });
		command(["git", "clone", "--shared", "--no-checkout", module.store, cwd], target);
		command(
			["git", "unpack-objects"],
			cwd,
			await fs.readFile(path.join(recovery, module.artifactPath, "objects.pack")),
		);
		git(cwd, "checkout", "--detach", module.commit);
	}
	return manifest;
}
async function deadOwner(baseCwd: string, root: string) {
	const code = `
		import { createRepositoryIsolation } from ${JSON.stringify(helper)};
		import * as fs from "node:fs/promises";
		import * as path from "node:path";
		const { baseCwd, root } = JSON.parse(process.env.OMP_ISOLATION_SCENARIO);
		const isolated = await createRepositoryIsolation(baseCwd, "dead-child", root);
		await fs.writeFile(path.join(isolated.mergedDir, "tracked.txt"), ${JSON.stringify(staged.toString())});
		const added = Bun.spawnSync(["git", "add", "tracked.txt"], { cwd: isolated.mergedDir });
		if (added.exitCode !== 0) throw new Error("cannot stage actual task edit");
		await fs.writeFile(path.join(isolated.mergedDir, "tracked.txt"), ${JSON.stringify(edited.toString())});
		await fs.writeFile(path.join(isolated.mergedDir, "binary.bin"), new Uint8Array(${JSON.stringify([...binary])}));
		await fs.mkdir(path.join(isolated.mergedDir, "new directory"));
		await fs.writeFile(path.join(isolated.mergedDir, "new directory", "雪.txt"), ${JSON.stringify(untracked.toString())});
		await fs.mkdir(path.join(isolated.mergedDir, "node_modules"), { recursive: true });
		await fs.writeFile(path.join(isolated.mergedDir, "node_modules", "generated.bin"), new Uint8Array(${JSON.stringify([...binary])}));
		console.log(JSON.stringify(isolated));
	`;
	const child = Bun.spawn([process.execPath, "-e", code], {
		env: { ...process.env, OMP_ISOLATION_SCENARIO: JSON.stringify({ baseCwd, root }) },
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	const [out, err, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exit !== 0) throw new Error(`isolation owner child failed: ${err}`);
	return JSON.parse(out.trim().split("\n").at(-1)!) as { mergedDir: string; kind: "git" };
}

test("rejects nonrepositories before copying content or materializing any isolation slot", async () => {
	await scenario(async (dir, root) => {
		const source = path.join(dir, "plain");
		await fs.mkdir(source);
		await fs.writeFile(path.join(source, "private.bin"), binary);
		await expect(createRepositoryIsolation(source, "not-a-repo", root)).rejects.toThrow();
		expect(await fs.readFile(path.join(source, "private.bin"))).toEqual(binary);
		expect(await fs.readdir(source)).toEqual(["private.bin"]);
		expect(await fs.readdir(dir)).toEqual(["plain"]);
	});
});

test(
	"a failed source snapshot leaves no slot and preserves an unregistered nested repository",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const nested = await gitRepo(repo);
			await edit(nested, true);
			const worktrees = git(repo, "worktree", "list", "--porcelain");
			await expect(createRepositoryIsolation(repo, "failed-source-snapshot", root)).rejects.toThrow(
				"Unregistered nested repository requires manual recovery",
			);
			expect(await fs.readdir(root)).toEqual([]);
			expect(git(repo, "worktree", "list", "--porcelain")).toBe(worktrees);
			await expectEdits(nested);
			expect(command(["git", "show", ":tracked.txt"], nested)).toEqual(staged);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"enclosing subdirectory creates a registered Git worktree and live-owner sweeps preserve edits",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			await fs.writeFile(path.join(repo, "inherited.txt"), "uncommitted source bytes\n");
			const isolated = await createRepositoryIsolation(path.join(repo, "nested"), "live-owner", root);
			expect(isolated.kind).toBe("git");
			expect((await fs.stat(path.join(isolated.mergedDir, ".git"))).isFile()).toBe(true);
			expect(
				await fs.realpath(git(isolated.mergedDir, "rev-parse", "--path-format=absolute", "--git-common-dir")),
			).toBe(await fs.realpath(path.join(repo, ".git")));
			expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${isolated.mergedDir}\n`);
			expect(await fs.readFile(path.join(isolated.mergedDir, "inherited.txt"), "utf8")).toBe(
				"uncommitted source bytes\n",
			);
			await edit(isolated.mergedDir, true);
			const swept = await sweepRepositoryIsolations(root);
			expect(swept.removed).toEqual([]);
			expect(swept.retained).toContain(path.dirname(isolated.mergedDir));
			await expectEdits(isolated.mergedDir);
			expect(await fs.readFile(path.join(repo, "tracked.txt"))).toEqual(original);
			await cleanupRepositoryIsolation(isolated.mergedDir);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"dead-owner sweep drops ignored generated payloads only after saving tracked, staged-only, binary and untracked bytes",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			await fs.mkdir(path.join(repo, "node_modules"));
			await fs.writeFile(path.join(repo, "node_modules", "source-cache.bin"), binary);
			const isolated = await deadOwner(path.join(repo, "nested"), root);
			expect(await fs.readFile(path.join(isolated.mergedDir, "node_modules", "generated.bin"))).toEqual(binary);
			expect(
				await fs.stat(path.join(isolated.mergedDir, "node_modules", "source-cache.bin")).catch(() => null),
			).toBeNull();
			expect(git(isolated.mergedDir, "check-ignore", "node_modules/generated.bin")).toBe(
				"node_modules/generated.bin",
			);
			const swept = await sweepRepositoryIsolations(root);
			expect(swept.removed).toEqual([path.dirname(isolated.mergedDir)]);
			expect(swept.retained).toEqual([]);
			expect(await fs.stat(isolated.mergedDir).catch(() => null)).toBeNull();
			expect(await fs.stat(path.dirname(isolated.mergedDir)).catch(() => null)).toBeNull();
			expect(
				await fs.stat(path.join(isolated.mergedDir, "node_modules", "generated.bin")).catch(() => null),
			).toBeNull();
			expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(isolated.mergedDir);
			const recoveries = await fs.readdir(path.join(root, "recovery"));
			expect(recoveries).toHaveLength(1);
			const target = path.join(dir, "restored");
			const manifest = await restore(path.join(root, "recovery", recoveries[0]), target);
			await expectEdits(target);
			expect(await fs.stat(path.join(target, "node_modules")).catch(() => null)).toBeNull();
			expect(command(["git", "show", `${manifest.commit}^:tracked.txt`], target)).toEqual(staged);
			expect(await fs.readFile(path.join(repo, "tracked.txt"))).toEqual(original);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"failed real patch application leaves saved recovery intact and recoverable on a clean base",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const isolated = await createRepositoryIsolation(repo, "apply-failure", root);
			await edit(isolated.mergedDir, true);
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			const packFile = path.join(recovery, "objects.pack");
			const saved = await fs.readFile(packFile);
			const target = path.join(dir, "apply-target");
			const manifest = await restore(recovery, target);
			const patchFile = path.join(recovery, "changes.patch");
			const patch = await fs.readFile(patchFile);
			git(target, "checkout", "--detach", manifest.base);
			const conflicting = Buffer.from("first\nconflicting downstream edit\nlast\n");
			await fs.writeFile(path.join(target, "tracked.txt"), conflicting);
			const failed = execute(["git", "apply", "--binary", "-"], target, patch);
			expect(failed.exitCode).not.toBe(0);
			expect(await fs.readFile(path.join(target, "tracked.txt"))).toEqual(conflicting);
			expect(await fs.readFile(packFile)).toEqual(saved);
			expect(await fs.readFile(patchFile)).toEqual(patch);
			git(target, "reset", "--hard", manifest.base);
			command(["git", "apply", "--binary", "-"], target, patch);
			await expectEdits(target);
			await restore(recovery, path.join(dir, "second-restore"));
			await expectEdits(path.join(dir, "second-restore"));
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"a genuinely missing Git blob makes recovery fail without deleting task edits",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const isolated = await createRepositoryIsolation(repo, "save-failure", root);
			await edit(isolated.mergedDir, false);
			const oid = git(repo, "rev-parse", "HEAD:tracked.txt");
			const object = path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
			const blob = await fs.readFile(object);
			await fs.unlink(object);
			try {
				await expect(cleanupRepositoryIsolation(isolated.mergedDir)).rejects.toThrow();
				await expectEdits(isolated.mergedDir);
				expect(git(repo, "worktree", "list", "--porcelain")).toContain(isolated.mergedDir);
			} finally {
				await fs.writeFile(object, blob);
			}
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			await restore(recovery, path.join(dir, "after-repair"));
			await expectEdits(path.join(dir, "after-repair"));
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"jj isolation registers a true shared-store workspace and saved artifacts restore all edited bytes",
	async () => {
		await scenario(async (dir, root) => {
			const repo = path.join(dir, "jj-source");
			command(["jj", "git", "init", "--no-colocate", repo], dir);
			jj(repo, "config", "set", "--repo", "user.name", "Isolation test");
			jj(repo, "config", "set", "--repo", "user.email", "isolation@example.invalid");
			await fs.writeFile(path.join(repo, "tracked.txt"), original);
			await fs.writeFile(path.join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3]));
			jj(repo, "file", "track", ".");
			jj(repo, "config", "set", "--repo", "snapshot.auto-track", "none()");
			jj(repo, "describe", "-m", "jj baseline");
			jj(repo, "new");
			const isolated = await createRepositoryIsolation(repo, "jj-owner", root);
			expect(isolated.kind).toBe("jj");
			const sharedRepo = (await fs.readFile(path.join(isolated.mergedDir, ".jj", "repo"), "utf8")).trim();
			expect(await fs.realpath(path.resolve(isolated.mergedDir, ".jj", sharedRepo))).toBe(
				await fs.realpath(path.join(repo, ".jj", "repo")),
			);
			expect(jj(repo, "workspace", "list", "-T", 'name ++ "\\n"').split("\n")).toHaveLength(2);
			await edit(isolated.mergedDir, false);
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			expect(jj(repo, "workspace", "list", "-T", 'name ++ "\\n"').split("\n")).toHaveLength(1);
			await restore(recovery, path.join(dir, "jj-restored"));
			await expectEdits(path.join(dir, "jj-restored"));
			expect(await fs.readFile(path.join(repo, "tracked.txt"))).toEqual(original);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"colocated jj repositories remain isolatable and recover edits instead of failing repository discovery",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			command(["jj", "git", "init", "--colocate", repo], dir);
			jj(repo, "config", "set", "--repo", "user.name", "Isolation test");
			jj(repo, "config", "set", "--repo", "user.email", "isolation@example.invalid");
			const isolated = await createRepositoryIsolation(path.join(repo, "nested"), "colocated-owner", root);
			await edit(isolated.mergedDir, isolated.kind === "git");
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			const target = path.join(dir, "colocated-restored");
			await restore(recovery, target);
			await expectEdits(target);
			expect(await fs.readFile(path.join(repo, "tracked.txt"))).toEqual(original);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"sweep leaves legacy slots alone and retains dead repository slots missing recovery metadata",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const legacy = path.join(root, "tabc123");
			await fs.mkdir(path.join(legacy, "m"), { recursive: true });
			await fs.writeFile(path.join(legacy, "m", "legacy.bin"), binary);
			const isolated = await deadOwner(repo, root);
			await fs.unlink(path.join(path.dirname(isolated.mergedDir), REPOSITORY_ISOLATION_FILE));
			const swept = await sweepRepositoryIsolations(root);
			expect(swept.removed).toEqual([]);
			expect(swept.retained).toEqual([path.dirname(isolated.mergedDir)]);
			expect(await fs.readFile(path.join(legacy, "m", "legacy.bin"))).toEqual(binary);
			await expectEdits(isolated.mergedDir);
			expect(command(["git", "show", ":tracked.txt"], isolated.mergedDir)).toEqual(staged);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"cleanup refuses an untracked nested Git repository so its independent edits are not deleted",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const isolated = await createRepositoryIsolation(repo, "nested-repo-owner", root);
			await edit(isolated.mergedDir, true);
			const vendor = path.join(isolated.mergedDir, "vendor");
			await fs.mkdir(vendor);
			const nested = await gitRepo(vendor);
			await edit(nested, true);
			await expect(cleanupRepositoryIsolation(isolated.mergedDir)).rejects.toThrow();
			await expectEdits(isolated.mergedDir);
			await expectEdits(nested);
			expect(command(["git", "show", ":tracked.txt"], nested)).toEqual(staged);
			expect(git(nested, "rev-parse", "HEAD")).toBe(git(nested, "rev-parse", "main"));
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"the first task isolation in each worktree root recovers dead slots without removing live owners",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const live = await createRepositoryIsolation(repo, "first-root-owner", root);
			const secondRoot = path.join(dir, "second-slots");
			const dead = await deadOwner(repo, secondRoot);
			const next = await createRepositoryIsolation(repo, "second-root-owner", secondRoot);
			expect(await fs.stat(dead.mergedDir).catch(() => null)).toBeNull();
			expect(await fs.stat(live.mergedDir).then(stat => stat.isDirectory())).toBe(true);
			const recoveries = await fs.readdir(path.join(secondRoot, "recovery"));
			expect(recoveries).toHaveLength(1);
			await restore(path.join(secondRoot, "recovery", recoveries[0]), path.join(dir, "second-root-restored"));
			await expectEdits(path.join(dir, "second-root-restored"));
			await cleanupRepositoryIsolation(live.mergedDir);
			await cleanupRepositoryIsolation(next.mergedDir);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"an existing recovery lock retains a dead owner's workspace and all recoverable bytes",
	async () => {
		await scenario(async (dir, root) => {
			const repo = await gitRepo(dir);
			const isolated = await deadOwner(repo, root);
			const base = path.dirname(isolated.mergedDir);
			await fs.writeFile(path.join(base, ".recovery-lock"), "interrupted recovery\n", { flag: "wx", mode: 0o600 });
			const swept = await sweepRepositoryIsolations(root);
			expect(swept.removed).toEqual([]);
			expect(swept.retained).toContain(base);
			await expectEdits(isolated.mergedDir);
			expect(command(["git", "show", ":tracked.txt"], isolated.mergedDir)).toEqual(staged);
			expect(await fs.readFile(path.join(base, ".recovery-lock"), "utf8")).toBe("interrupted recovery\n");
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

async function namedRepo(dir: string, name: string): Promise<string> {
	const container = path.join(dir, name);
	await fs.mkdir(container);
	return gitRepo(container, "baseline-directory");
}
function addSubmodule(parent: string, source: string, relative: string): void {
	git(parent, "-c", "protocol.file.allow=always", "submodule", "add", source, relative);
	git(parent, "commit", "-am", `add ${relative}`);
}

test(
	"recursive submodules use registered shared stores and recover staged, working, binary and untracked bytes without touching the source",
	async () => {
		await scenario(async (dir, root) => {
			const leaf = await namedRepo(dir, "leaf");
			const middle = await namedRepo(dir, "middle");
			addSubmodule(middle, leaf, "nested");
			const repo = await gitRepo(dir);
			addSubmodule(repo, middle, "packages/module");
			git(repo, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
			const sourceModule = path.join(repo, "packages/module");
			const sourceLeaf = path.join(sourceModule, "nested");
			await edit(sourceModule, true);
			const sourceHead = git(repo, "rev-parse", "HEAD");
			const sourceStatus = git(repo, "status", "--porcelain=v1");
			const sourceIndex = git(sourceModule, "write-tree");
			const isolated = await createRepositoryIsolation(path.join(repo, "packages"), "recursive-submodules", root);
			const module = path.join(isolated.mergedDir, "packages/module");
			const nested = path.join(module, "nested");
			for (const [target, source] of [
				[module, sourceModule],
				[nested, sourceLeaf],
			]) {
				expect((await fs.stat(path.join(target, ".git"))).isFile()).toBe(true);
				expect(await fs.realpath(git(target, "rev-parse", "--path-format=absolute", "--git-common-dir"))).toBe(
					await fs.realpath(git(source, "rev-parse", "--path-format=absolute", "--git-common-dir")),
				);
				expect(git(source, "worktree", "list", "--porcelain")).toContain(`worktree ${target}\n`);
			}
			await expectEdits(module);
			expect(command(["git", "show", ":tracked.txt"], module)).toEqual(staged);
			await edit(nested, true);
			git(nested, "add", ".");
			git(nested, "commit", "-m", "task leaf commit");
			const leafCommit = git(nested, "rev-parse", "HEAD");
			await fs.writeFile(path.join(nested, "after-commit.bin"), binary);
			git(module, "add", "nested");
			git(module, "commit", "-m", "task module commit");
			const moduleCommit = git(module, "rev-parse", "HEAD");
			git(isolated.mergedDir, "add", "packages/module");
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			expect(await fs.stat(isolated.mergedDir).catch(() => null)).toBeNull();
			expect(git(repo, "rev-parse", "HEAD")).toBe(sourceHead);
			expect(git(repo, "status", "--porcelain=v1")).toBe(sourceStatus);
			expect(git(sourceModule, "write-tree")).toBe(sourceIndex);
			await expectEdits(sourceModule);
			expect(git(sourceModule, "cat-file", "-t", moduleCommit)).toBe("commit");
			expect(git(sourceLeaf, "cat-file", "-t", leafCommit)).toBe("commit");
			for (const [target, source] of [
				[module, sourceModule],
				[nested, sourceLeaf],
			]) {
				expect(git(source, "worktree", "list", "--porcelain")).not.toContain(`worktree ${target}\n`);
			}
			const restored = path.join(dir, "recursive-restored");
			const manifest = await restore(recovery, restored);
			expect(manifest.submodules.map(module => module.relativePath)).toEqual([
				"packages/module",
				"packages/module/nested",
			]);
			await expectEdits(path.join(restored, "packages/module"));
			await expectEdits(path.join(restored, "packages/module/nested"));
			expect(await fs.readFile(path.join(restored, "packages/module/nested/after-commit.bin"))).toEqual(binary);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"submodules introduced by a task keep committed objects and recursive recovery after their temporary admin stores are removed",
	async () => {
		await scenario(async (dir, root) => {
			const leaf = await namedRepo(dir, "new-leaf");
			const middle = await namedRepo(dir, "new-middle");
			addSubmodule(middle, leaf, "nested");
			const repo = await gitRepo(dir);
			const isolated = await createRepositoryIsolation(repo, "new-submodule", root);
			git(isolated.mergedDir, "-c", "protocol.file.allow=always", "submodule", "add", middle, "packages/new");
			git(isolated.mergedDir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
			const module = path.join(isolated.mergedDir, "packages/new");
			const nested = path.join(module, "nested");
			await edit(nested, true);
			git(nested, "add", ".");
			git(nested, "commit", "-m", "introduced leaf commit");
			const leafCommit = git(nested, "rev-parse", "HEAD");
			await edit(module, true);
			git(module, "add", "nested");
			git(module, "commit", "-m", "introduced module commit");
			const moduleCommit = git(module, "rev-parse", "HEAD");
			git(isolated.mergedDir, "add", "packages/new");
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			expect(git(repo, "cat-file", "-t", moduleCommit)).toBe("commit");
			expect(git(repo, "cat-file", "-t", leafCommit)).toBe("commit");
			const restored = path.join(dir, "introduced-restored");
			await restore(recovery, restored);
			await expectEdits(path.join(restored, "packages/new"));
			await expectEdits(path.join(restored, "packages/new/nested"));
			expect(await fs.stat(path.join(repo, "packages/new")).catch(() => null)).toBeNull();
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"submodule recovery failure leaves the root and all nested registrations and edited bytes intact",
	async () => {
		await scenario(async (dir, root) => {
			const childRepo = await namedRepo(dir, "module-source");
			const repo = await gitRepo(dir);
			addSubmodule(repo, childRepo, "module");
			const isolated = await createRepositoryIsolation(repo, "module-save-failure", root);
			const module = path.join(isolated.mergedDir, "module");
			await edit(module, true);
			const recoveryRoot = path.join(root, "recovery");
			await fs.writeFile(recoveryRoot, "not a recovery directory\n", { flag: "wx" });
			await expect(cleanupRepositoryIsolation(isolated.mergedDir)).rejects.toThrow();
			await expectEdits(module);
			expect(command(["git", "show", ":tracked.txt"], module)).toEqual(staged);
			expect(git(repo, "worktree", "list", "--porcelain")).toContain(isolated.mergedDir);
			expect(git(path.join(repo, "module"), "worktree", "list", "--porcelain")).toContain(module);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"pure-jj automatic apply leaves real captured recovery available instead of entering the Git merge facade",
	async () => {
		await scenario(async (dir, root) => {
			const repo = path.join(dir, "pure-source");
			command(["jj", "git", "init", "--no-colocate", repo], dir);
			jj(repo, "config", "set", "--repo", "user.name", "Isolation test");
			jj(repo, "config", "set", "--repo", "user.email", "isolation@example.invalid");
			await fs.writeFile(path.join(repo, "tracked.txt"), original);
			await fs.writeFile(path.join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3]));
			jj(repo, "file", "track", ".");
			jj(repo, "new", "-m", "source");
			const isolated = await createRepositoryIsolation(repo, "pure-apply", root);
			await edit(isolated.mergedDir, false);
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			const result: SingleResult = {
				index: 0,
				id: "pure-apply",
				agent: "task",
				agentSource: "bundled",
				task: "capture",
				assignment: "capture",
				exitCode: 0,
				output: await fs.readFile(path.join(recovery, "changes.patch"), "utf8"),
				stderr: "",
				truncated: false,
				durationMs: 0,
				tokens: 0,
				requests: 0,
				patchPath: path.join(recovery, "changes.patch"),
			};
			for (const mergeMode of ["patch", "branch"] as const) {
				const outcome = await mergeIsolatedChanges({ result, repoRoot: repo, mergeMode });
				expect(outcome.changesApplied).toBe(false);
				expect(outcome.mergedBranchForNestedPatches).toBe(false);
				expect(await fs.readFile(path.join(repo, "tracked.txt"))).toEqual(original);
			}
			await restore(recovery, path.join(dir, "pure-restored"));
			await expectEdits(path.join(dir, "pure-restored"));
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

test(
	"pure-jj gitlinks preserve uninitialized references and recover initialized recursive shared-store submodules",
	async () => {
		await scenario(async (dir, root) => {
			const leaf = await namedRepo(dir, "jj-leaf");
			const middle = await namedRepo(dir, "jj-middle");
			addSubmodule(middle, leaf, "nested");
			const origin = await gitRepo(dir);
			addSubmodule(origin, middle, "module");
			const repo = path.join(dir, "jj-gitlinks");
			command(["jj", "git", "clone", "--no-colocate", origin, repo], dir);
			jj(repo, "config", "set", "--repo", "user.name", "Isolation test");
			jj(repo, "config", "set", "--repo", "user.email", "isolation@example.invalid");
			const empty = await createRepositoryIsolation(repo, "uninitialized-jj-gitlinks", root);
			await fs.writeFile(path.join(empty.mergedDir, "task.txt"), "gitlinks are not a blanket refusal\n");
			const emptyRecovery = await cleanupRepositoryIsolation(empty.mergedDir);
			const emptyRestore = path.join(dir, "jj-gitlinks-restored");
			await restore(emptyRecovery, emptyRestore);
			expect(await fs.readFile(path.join(emptyRestore, "task.txt"), "utf8")).toBe(
				"gitlinks are not a blanket refusal\n",
			);
			expect(git(emptyRestore, "ls-tree", "HEAD", "module")).toContain("160000 commit");
			const sourceModule = path.join(repo, "module");
			git(middle, "worktree", "add", "--detach", sourceModule, "HEAD");
			git(path.join(middle, "nested"), "worktree", "add", "--detach", path.join(sourceModule, "nested"), "HEAD");
			const isolated = await createRepositoryIsolation(repo, "initialized-jj-gitlinks", root);
			await edit(path.join(isolated.mergedDir, "module"), true);
			await edit(path.join(isolated.mergedDir, "module/nested"), true);
			const recovery = await cleanupRepositoryIsolation(isolated.mergedDir);
			const target = path.join(dir, "jj-initialized-restored");
			await restore(recovery, target);
			await expectEdits(path.join(target, "module"));
			await expectEdits(path.join(target, "module/nested"));
			expect(await fs.readFile(path.join(sourceModule, "tracked.txt"))).toEqual(original);
		});
	},
	INTEGRATION_TIMEOUT_MS,
);

import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import {
	createRepositoryIsolation,
	cleanupRepositoryIsolation,
} from "@oh-my-pi/pi-coding-agent/task/repository-isolation";
import {
	ISOLATION_OWNER_FILE,
	RETAINED_BACKEND_FILE,
	writeIsolationOwner,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";

async function scenario(body: (root: string, slots: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-"));
	const slots = path.join(root, "slots");
	await fs.mkdir(slots);
	const previous = process.env.OMP_WORKTREE_DIR;
	delete process.env.OMP_WORKTREE_DIR;
	setWorktreesDir(slots);
	try {
		await body(root, slots);
	} finally {
		setWorktreesDir(undefined);
		if (previous === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = previous;
		await fs.rm(root, { recursive: true, force: true });
	}
}
function git(cwd: string, ...args: string[]): void {
	const child = Bun.spawnSync(["git", ...args], {
		cwd,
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
	if (child.exitCode !== 0) throw new Error(child.stderr.toString());
}
async function repository(root: string): Promise<string> {
	const repo = path.join(root, "source");
	await fs.mkdir(repo);
	git(repo, "init", "--initial-branch=main");
	await fs.writeFile(path.join(repo, "tracked.txt"), "source\n");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "baseline");
	return repo;
}
async function legacy(slots: string, name: string): Promise<string> {
	const base = path.join(slots, name);
	await fs.mkdir(path.join(base, "m"), { recursive: true });
	await fs.writeFile(path.join(base, "m", "work.txt"), "uncaptured\n");
	return base;
}

test("clear and clear --all preserve real live repository task registrations and uncaptured edits", async () => {
	await scenario(async (root, slots) => {
		const repo = await repository(root);
		const isolation = await createRepositoryIsolation(repo, "live-owner", slots);
		await fs.writeFile(path.join(isolation.mergedDir, "task.txt"), "owned\n");
		for (const all of [false, true]) {
			expect(await clearWorktrees({ all, dryRun: false, json: true })).toEqual({ removed: 0, failed: 0 });
			expect(await fs.readFile(path.join(isolation.mergedDir, "task.txt"), "utf8")).toBe("owned\n");
		}
		await cleanupRepositoryIsolation(isolation.mergedDir);
	});
});

test("unverifiable legacy owners and native-backend descriptors never enter plain recursive clear", async () => {
	await scenario(async (_root, slots) => {
		const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await child.exited;
		const live = await legacy(slots, "tlive");
		await writeIsolationOwner(live, "live");
		const dead = await legacy(slots, "tdead");
		await fs.writeFile(path.join(dead, ISOLATION_OWNER_FILE), JSON.stringify({ pid: child.pid, id: "dead" }));
		const ownerless = await legacy(slots, "townerless");
		const corrupt = await legacy(slots, "tcorrupt");
		await fs.writeFile(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");
		await fs.writeFile(path.join(dead, RETAINED_BACKEND_FILE), "{ not json");
		const pending = path.join(slots, "tpending");
		await fs.mkdir(pending);
		await writeIsolationOwner(pending, "pending");
		for (const all of [false, true]) {
			expect(await clearWorktrees({ all, dryRun: false, json: true })).toEqual({ removed: 0, failed: 0 });
			for (const base of [live, dead, ownerless, corrupt]) {
				expect(await fs.readFile(path.join(base, "m", "work.txt"), "utf8")).toBe("uncaptured\n");
			}
			expect((await fs.stat(pending)).isDirectory()).toBe(true);
		}
	});
});

test("clear still removes unrelated stray entries but never deletes durable repository recovery", async () => {
	await scenario(async (root, slots) => {
		const repo = await repository(root);
		const isolation = await createRepositoryIsolation(repo, "saved-owner", slots);
		await fs.writeFile(path.join(isolation.mergedDir, "task.txt"), "recovered\n");
		const recovery = await cleanupRepositoryIsolation(isolation.mergedDir);
		const pack = await fs.readFile(path.join(recovery, "objects.pack"));
		const patch = await fs.readFile(path.join(recovery, "changes.patch"));
		await fs.mkdir(path.join(slots, "empty-stray"));
		expect(await clearWorktrees({ all: true, dryRun: false, json: true })).toEqual({ removed: 1, failed: 0 });
		expect(await fs.readFile(path.join(recovery, "objects.pack"))).toEqual(pack);
		expect(await fs.readFile(path.join(recovery, "changes.patch"))).toEqual(patch);
		expect(await fs.stat(path.join(slots, "empty-stray")).catch(() => null)).toBeNull();
	});
});

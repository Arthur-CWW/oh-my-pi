import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Dirent } from "node:fs";

const ISOLATION_OWNER_FILE = ".omp-isolation-owner.json";
async function processToken(pid: number): Promise<string | null> {
	if (process.platform === "linux") {
		try {
			const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
			const boot = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
			const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			return start ? `${boot}:${start}` : null;
		} catch {
			return null;
		}
	}
	try {
		return await command(["ps", "-o", "lstart=", "-p", String(pid)], ".");
	} catch {
		return null;
	}
}
async function writeIsolationOwner(base: string, id: string): Promise<void> {
	await durable(
		path.join(base, ISOLATION_OWNER_FILE),
		JSON.stringify({ pid: process.pid, id, startToken: await processToken(process.pid) }),
	);
}
async function hasLiveIsolationOwner(base: string): Promise<boolean> {
	const owner = JSON.parse(await fs.readFile(path.join(base, ISOLATION_OWNER_FILE), "utf8"));
	if (!Number.isInteger(owner.pid) || owner.pid <= 0) return true;
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		return true;
	}
	const token = await processToken(owner.pid);
	// Old Linux tokens lack a boot id; unverifiable live owners are retained.
	return (
		!token ||
		!owner.startToken ||
		(process.platform === "linux" && !String(owner.startToken).includes(":")) ||
		token === owner.startToken
	);
}

export const REPOSITORY_ISOLATION_FILE = ".omp-repository-isolation.json";
export interface RepositoryIsolation {
	mergedDir: string;
	kind: "git" | "jj";
}
interface Submodule {
	relativePath: string;
	source: string;
	store: string;
	base: string;
}
interface IsolationRecord extends RepositoryIsolation {
	version: 2;
	source: string;
	store: string;
	base: string;
	submodules: Submodule[];
	workspaceName?: string;
}
interface SavedSubmodule extends Submodule {
	commit: string;
	artifactPath: string;
	fullHistory: boolean;
	workspaceStore: string;
}

async function command(
	args: string[],
	cwd: string,
	env?: { [key: string]: string },
	emptyExit?: number,
): Promise<string> {
	const child = Bun.spawn(args, {
		cwd,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code === emptyExit) return "";
	if (code !== 0) throw new Error(`${args[0]} ${args[1]} failed at ${cwd}: ${err.trim()}`);
	return out.trim();
}
async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
async function durable(file: string, content: string): Promise<void> {
	const handle = await fs.open(file, "wx", 0o600);
	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}
}
async function syncDirectory(dir: string): Promise<void> {
	const handle = await fs.open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}
function childPath(root: string, relative: string): string {
	if (
		!relative ||
		path.isAbsolute(relative) ||
		relative.split(/[\\/]/).some(part => part === ".." || part === ".git" || part === ".jj")
	) {
		throw new Error(`Unsafe repository-relative path: ${relative}`);
	}
	const target = path.resolve(root, relative);
	if (target === root || !target.startsWith(root + path.sep))
		throw new Error(`Repository path escapes its workspace: ${relative}`);
	return target;
}
async function containedDirectory(root: string, relative: string): Promise<string> {
	const target = childPath(root, relative);
	if ((await fs.realpath(target)) !== target)
		throw new Error(`Symlinked submodule requires manual recovery: ${target}`);
	return target;
}
async function gitStore(cwd: string): Promise<string> {
	return fs.realpath(await command(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd));
}

/** The nearest repository wins, including a pure jj workspace inside an outer Git tree. */
export async function repositoryTaskRoot(cwd: string): Promise<{ root: string; kind: "git" | "jj"; store: string }> {
	let root = await fs.realpath(cwd);
	for (;;) {
		if (await exists(path.join(root, ".jj"))) {
			const jjRoot = await command(["jj", "root"], root);
			if (await exists(path.join(jjRoot, ".git")))
				return { root: jjRoot, kind: "git", store: await gitStore(jjRoot) };
			let repo = path.join(jjRoot, ".jj", "repo");
			if ((await fs.stat(repo)).isFile())
				repo = path.resolve(path.dirname(repo), (await fs.readFile(repo, "utf8")).trim());
			const storeDir = path.join(await fs.realpath(repo), "store");
			const target = path.join(storeDir, "git_target");
			const store = (await exists(target))
				? path.resolve(storeDir, (await fs.readFile(target, "utf8")).trim())
				: path.join(storeDir, "git");
			if (!(await exists(store)))
				throw new Error("Task isolation requires a Git-backed jj shared store; this jj backend is unsupported.");
			return { root: jjRoot, kind: "jj", store: await fs.realpath(store) };
		}
		if (await exists(path.join(root, ".git"))) return { root, kind: "git", store: await gitStore(root) };
		const parent = path.dirname(root);
		if (parent === root)
			throw new Error("Repository-backed task isolation requires a Git checkout or Git-backed jj workspace.");
		root = parent;
	}
}

async function configuredSubmodules(cwd: string): Promise<Set<string>> {
	if (!(await exists(path.join(cwd, ".gitmodules")))) return new Set();
	const entries = await command(
		["git", "config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"],
		cwd,
		undefined,
		1,
	);
	return new Set(
		entries
			.split("\0")
			.filter(Boolean)
			.map(entry => entry.slice(entry.indexOf("\n") + 1)),
	);
}
function indexLinks(entries: string): string[] {
	return entries
		.split("\0")
		.filter(entry => entry.startsWith("160000 "))
		.map(entry => entry.slice(entry.indexOf("\t") + 1));
}
async function collectSubmodules(
	cwd: string,
	prefix = "",
	known: readonly Submodule[] = [],
	tree?: { store: string; commit: string },
): Promise<Submodule[]> {
	const links = indexLinks(
		await command(
			tree
				? ["git", `--git-dir=${tree.store}`, "ls-tree", "-r", "-z", tree.commit]
				: ["git", "ls-files", "--stage", "-z"],
			cwd,
		),
	);
	const configured = await configuredSubmodules(cwd);
	const result: Submodule[] = [];
	for (const relative of links) {
		const relativePath = prefix ? `${prefix}/${relative}` : relative;
		if (!configured.has(relative) && !known.some(module => module.relativePath === relativePath)) {
			throw new Error(`Unregistered nested repository requires manual recovery: ${relativePath}`);
		}
		const target = childPath(cwd, relative);
		if (!(await exists(path.join(target, ".git")))) continue; // Uninitialized gitlink: no private checkout bytes.
		await containedDirectory(cwd, relative);
		if ((await fs.realpath(await command(["git", "rev-parse", "--show-toplevel"], target))) !== target)
			throw new Error(`Invalid submodule root: ${target}`);
		const module: Submodule = {
			relativePath,
			source: target,
			store: await gitStore(target),
			base: await command(["git", "rev-parse", "HEAD"], target),
		};
		result.push(module, ...(await collectSubmodules(target, relativePath, known)));
	}
	return result;
}

/** Snapshot through a private index; the source's index, HEAD and refs never change.
 * Working snapshots parent the staged-only snapshot, retaining both sets of bytes.
 */
async function gitSnapshot(cwd: string, temporaryDir: string, knownLinks: readonly string[] = []): Promise<string> {
	const untracked = await command(["git", "ls-files", "--others", "--exclude-standard", "-z"], cwd);
	if (untracked.split("\0").some(file => file.split(/[\\/]/).includes(".jj")))
		throw new Error(`Nested jj repository requires manual recovery: ${cwd}`);
	const head = await command(["git", "rev-parse", "HEAD"], cwd);
	const stagedTree = await command(["git", "write-tree"], cwd);
	const author = {
		GIT_AUTHOR_NAME: "OMP recovery",
		GIT_AUTHOR_EMAIL: "recovery@omp.local",
		GIT_COMMITTER_NAME: "OMP recovery",
		GIT_COMMITTER_EMAIL: "recovery@omp.local",
	};
	const staged = await command(
		["git", "commit-tree", stagedTree, "-p", head, "-m", "OMP staged recovery"],
		cwd,
		author,
	);
	const index = path.join(temporaryDir, `index-${crypto.randomUUID()}`);
	const env = { ...author, GIT_INDEX_FILE: index };
	try {
		await command(["git", "read-tree", head], cwd, env);
		await command(["git", "add", "-A", "--", "."], cwd, env);
		const entries = await command(["git", "ls-files", "--stage", "-z"], cwd, env);
		const allowed = await configuredSubmodules(cwd);
		for (const relative of knownLinks) allowed.add(relative);
		for (const relative of indexLinks(entries)) {
			childPath(cwd, relative);
			if (!allowed.has(relative))
				throw new Error(`Unregistered nested repository requires manual recovery: ${path.join(cwd, relative)}`);
		}
		const tree = await command(["git", "write-tree"], cwd, env);
		return await command(["git", "commit-tree", tree, "-p", staged, "-m", "OMP working tree recovery"], cwd, env);
	} finally {
		await fs.rm(index, { force: true });
	}
}
function directLinks(modules: readonly Submodule[], prefix: string): string[] {
	const start = prefix ? `${prefix}/` : "";
	return modules
		.filter(module => module.relativePath.startsWith(start))
		.map(module => module.relativePath.slice(start.length));
}
async function materializeGit(source: string, target: string, head: string, snapshot: string): Promise<void> {
	await command(["git", "worktree", "add", "--detach", target, head], source);
	// Populate WIP from repository objects, not a filesystem copy. Keep the real
	// source HEAD and staged tree so native task-only delta/merge logic is unchanged.
	await command(["git", "restore", `--source=${snapshot}`, "--staged", "--worktree", "--", "."], target);
	await command(["git", "read-tree", `${snapshot}^`], target);
}

export async function createRepositoryIsolation(
	baseCwd: string,
	id: string,
	root: string,
): Promise<RepositoryIsolation> {
	const repo = await repositoryTaskRoot(baseCwd);
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	const rootDir = await fs.realpath(root);
	await ensureRepositoryIsolationSweep(rootDir);
	const baseline =
		repo.kind === "git"
			? await command(["git", "rev-parse", "HEAD"], repo.root)
			: await command(["jj", "log", "--no-graph", "-r", "@", "-T", "commit_id"], repo.root);
	const submodules = await collectSubmodules(
		repo.root,
		"",
		[],
		repo.kind === "jj" ? { store: repo.store, commit: baseline } : undefined,
	);
	const base = await fs.mkdtemp(path.join(rootDir, "t-repo-"));
	const mergedDir = path.join(base, "m");
	const workspaceName = `omp-${crypto.randomUUID()}`;
	const record: IsolationRecord = {
		version: 2,
		mergedDir,
		kind: repo.kind,
		source: repo.root,
		store: repo.store,
		base: baseline,
		submodules,
		...(repo.kind === "jj" ? { workspaceName } : {}),
	};
	let snapshot: string | undefined;
	try {
		await writeIsolationOwner(base, id);
		if (repo.kind === "git") snapshot = await gitSnapshot(repo.root, base, directLinks(submodules, ""));
		await durable(path.join(base, REPOSITORY_ISOLATION_FILE), JSON.stringify(record));
		await syncDirectory(base);
		await syncDirectory(rootDir);
	} catch (error) {
		// No registration command ran. Discard only our sidecars, not anything
		// unexpectedly present in the slot (including a checkout).
		try {
			await fs.rm(path.join(base, REPOSITORY_ISOLATION_FILE), { force: true });
			await fs.rm(path.join(base, ISOLATION_OWNER_FILE), { force: true });
			await fs.rmdir(base);
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				`Task isolation preparation failed; could not clear ${base}: ${String(error)}; ${String(cleanupError)}`,
			);
		}
		throw error;
	}
	// A failed registration command may already have created a workspace.
	// Keep the durable ownership and recovery records on every failure from here.
	if (snapshot !== undefined) await materializeGit(repo.root, mergedDir, baseline, snapshot);
	else await command(["jj", "workspace", "add", "--name", workspaceName, "--revision", "@", mergedDir], repo.root);
	for (const module of submodules) {
		const target = childPath(mergedDir, module.relativePath);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await materializeGit(
			module.source,
			target,
			module.base,
			await gitSnapshot(module.source, base, directLinks(submodules, module.relativePath)),
		);
	}
	return { mergedDir, kind: repo.kind };
}
async function readRecord(mergedDir: string): Promise<IsolationRecord> {
	const record = JSON.parse(
		await fs.readFile(path.join(path.dirname(mergedDir), REPOSITORY_ISOLATION_FILE), "utf8"),
	) as IsolationRecord;
	if (
		record.version !== 2 ||
		record.mergedDir !== mergedDir ||
		!path.isAbsolute(mergedDir) ||
		!["git", "jj"].includes(record.kind) ||
		!path.isAbsolute(record.store) ||
		!path.isAbsolute(record.source) ||
		!Array.isArray(record.submodules)
	)
		throw new Error(`Invalid repository isolation metadata: ${mergedDir}`);
	for (const module of record.submodules) {
		childPath(mergedDir, module.relativePath);
		if (!path.isAbsolute(module.store) || !path.isAbsolute(module.source))
			throw new Error(`Invalid submodule recovery metadata: ${mergedDir}`);
	}
	if ((await fs.realpath(mergedDir)) !== mergedDir) throw new Error(`Workspace path changed; retaining ${mergedDir}`);
	if (record.kind === "git" && (await gitStore(mergedDir)) !== record.store)
		throw new Error(`Repository store changed; retaining workspace ${mergedDir}`);
	return record;
}
async function savePack(
	store: string,
	base: string,
	commit: string,
	destination: string,
	fullHistory: boolean,
): Promise<void> {
	if (!/^[a-f0-9]{40,64}$/.test(commit) || !/^[a-f0-9]{40,64}$/.test(base))
		throw new Error("Invalid recovery object id");
	for (const name of ["objects.pack", "changes.patch"]) {
		const file = await fs.open(path.join(destination, name), "wx", 0o600);
		try {
			const args =
				name === "objects.pack"
					? ["pack-objects", "--stdout", "--revs"]
					: ["diff", "--binary", "--full-index", "--no-ext-diff", base, commit, "--"];
			const child = Bun.spawn(["git", `--git-dir=${store}`, ...args], {
				stdin:
					name === "objects.pack"
						? new TextEncoder().encode(`${commit}\n${fullHistory ? "" : `^${base}\n`}`)
						: "ignore",
				stdout: file.fd,
				stderr: "pipe",
			});
			const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
			if (code !== 0) throw new Error(`Recovery ${name} failed: ${err}`);
			await file.sync();
		} finally {
			await file.close();
		}
	}
	await syncDirectory(destination);
}

/** Persist root and recursive submodule recovery before any unregister/removal. */
async function captureRepositoryIsolation(
	mergedDir: string,
): Promise<{ recovery: string; record: IsolationRecord; submodules: SavedSubmodule[] }> {
	const record = await readRecord(mergedDir);
	const base = path.dirname(mergedDir);
	let jjCommit: string | undefined;
	if (record.kind === "jj") {
		await command(["jj", "file", "track", "."], mergedDir);
		jjCommit = await command(["jj", "log", "--no-graph", "-r", "@", "-T", "commit_id"], mergedDir);
	}
	const modules = await collectSubmodules(
		mergedDir,
		"",
		record.submodules,
		jjCommit ? { store: record.store, commit: jjCommit } : undefined,
	);
	for (const planned of record.submodules) {
		const current = modules.find(module => module.relativePath === planned.relativePath);
		if (!current || current.store !== planned.store)
			throw new Error(
				`Submodule registration changed; retaining workspace ${childPath(mergedDir, planned.relativePath)}`,
			);
	}
	const recoveryRoot = path.join(path.dirname(base), "recovery");
	await fs.mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
	const recovery = await fs.mkdtemp(path.join(recoveryRoot, `${path.basename(base)}-`));
	const savedModules: SavedSubmodule[] = [];
	if (modules.length) await fs.mkdir(path.join(recovery, "repositories"), { mode: 0o700 });
	for (const [index, module] of modules.entries()) {
		const commit = await gitSnapshot(module.source, recovery, directLinks(modules, module.relativePath));
		const original = record.submodules.find(entry => entry.relativePath === module.relativePath);
		let store = module.store;
		let moduleBase = original?.base;
		// Newly introduced submodule stores may live inside the root worktree's
		// soon-removed admin dir. Import their reachable objects into the durable
		// source store, without changing its refs/HEAD/index. Their complete new
		// repository history is task-introduced data, included in its own pack.
		if (!original) {
			await command(
				[
					"git",
					`--git-dir=${record.store}`,
					"fetch",
					"--no-tags",
					"--no-write-fetch-head",
					"--no-auto-maintenance",
					module.store,
					commit,
				],
				record.source,
			);
			store = record.store;
			moduleBase = await command(["git", `--git-dir=${store}`, "mktree"], record.source);
		}
		const artifactPath = `repositories/${index}`;
		const destination = path.join(recovery, artifactPath);
		await fs.mkdir(destination, { mode: 0o700 });
		await savePack(store, moduleBase!, commit, destination, !original);
		savedModules.push({
			...module,
			store,
			workspaceStore: module.store,
			base: moduleBase!,
			commit,
			artifactPath,
			fullHistory: !original,
		});
	}
	if (modules.length) await syncDirectory(path.join(recovery, "repositories"));
	const commit = record.kind === "git" ? await gitSnapshot(mergedDir, recovery, directLinks(modules, "")) : jjCommit!;
	await savePack(record.store, record.base, commit, recovery, false);
	await durable(
		path.join(recovery, "recovery.json"),
		JSON.stringify({ ...record, submodules: savedModules, commit, savedAt: new Date().toISOString() }),
	);
	await syncDirectory(recovery);
	await syncDirectory(recoveryRoot);
	return { recovery, record, submodules: savedModules };
}

export async function saveRepositoryIsolation(mergedDir: string): Promise<string> {
	return (await captureRepositoryIsolation(mergedDir)).recovery;
}

/** Every recovery must succeed before the first registered workspace is removed. */
export async function cleanupRepositoryIsolation(mergedDir: string): Promise<string> {
	const base = path.dirname(mergedDir);
	const owner = JSON.parse(await fs.readFile(path.join(base, ISOLATION_OWNER_FILE), "utf8"));
	const own = owner.pid === process.pid && owner.startToken && owner.startToken === (await processToken(process.pid));
	if (!own && (await hasLiveIsolationOwner(base)))
		throw new Error(`Live or unverifiable owner; retaining workspace ${mergedDir}`);
	const lock = await fs.open(path.join(base, ".recovery-lock"), "wx", 0o600);
	let completed = false;
	try {
		const { recovery, record, submodules } = await captureRepositoryIsolation(mergedDir);
		// Leaves first, including task-added linked submodules. A newly cloned
		// submodule is its store's main worktree, removed with its owned ancestor
		// only after its objects have been imported and packed durably.
		for (const module of [...submodules].reverse()) {
			const target = await containedDirectory(mergedDir, module.relativePath);
			if ((await gitStore(target)) !== module.workspaceStore)
				throw new Error(`Submodule store changed; retaining ${target}`);
			const admin = await fs.realpath(await command(["git", "rev-parse", "--absolute-git-dir"], target));
			if (admin !== module.workspaceStore) {
				await command(
					["git", `--git-dir=${module.workspaceStore}`, "worktree", "remove", "--force", "--force", target],
					record.source,
				);
			}
		}
		if (record.kind === "git") {
			await command(
				["git", `--git-dir=${record.store}`, "worktree", "remove", "--force", "--force", mergedDir],
				record.source,
			);
		} else {
			if (!record.workspaceName) throw new Error("Missing jj workspace name; retained");
			await command(["jj", "workspace", "forget", record.workspaceName], record.source);
			await fs.rm(mergedDir, { recursive: true });
		}
		await fs.rm(base, { recursive: true });
		completed = true;
		console.info("Saved task isolation recovery", { recovery, mergedDir });
		return recovery;
	} finally {
		await lock.close();
		if (!completed) await fs.rm(path.join(base, ".recovery-lock"), { force: true });
	}
}

/** Unknown owners, legacy native mounts and unverifiable recovery remain untouched. */
export async function sweepRepositoryIsolations(root: string): Promise<{ removed: string[]; retained: string[] }> {
	const result = { removed: [] as string[], retained: [] as string[] };
	let entries: Dirent[];
	try {
		entries = await fs.readdir(root, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
		throw error;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith("t-repo-")) continue;
		const base = path.join(root, entry.name);
		try {
			if (await hasLiveIsolationOwner(base)) {
				result.retained.push(base);
				continue;
			}
			const checkout = path.join(await fs.realpath(base), "m");
			if (!(await exists(checkout))) throw new Error(`Repository task checkout missing: ${checkout}`);
			await cleanupRepositoryIsolation(checkout);
			result.removed.push(base);
		} catch (error) {
			result.retained.push(base);
			console.warn("Retaining task isolation; ownership or recovery is not safe", { base, error: String(error) });
		}
	}
	return result;
}
const isolationSweeps = new Map<string, Promise<void>>();
function ensureRepositoryIsolationSweep(root: string): Promise<void> {
	let sweep = isolationSweeps.get(root);
	if (!sweep) {
		sweep = sweepRepositoryIsolations(root).then(
			() => {},
			error => {
				console.warn("Task isolation sweep failed; workspaces retained", { error: String(error) });
			},
		);
		isolationSweeps.set(root, sweep);
	}
	return sweep;
}

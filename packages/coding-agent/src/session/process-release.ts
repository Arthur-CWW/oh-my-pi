/**
 * Where this omp process and the plugins it loaded came from, read from the process itself:
 * the store path its launcher exported, the profile generation that names that path, and the
 * release directory each extension was imported from. `/session` shows these so an agent (or
 * Arthur, looking at one) can tell which build it runs and whether a restart would change it.
 *
 * Nothing here reads a mutable "current" pointer as the answer. The default profile link is read
 * only to say a newer generation is selected; the running generation comes from the launch path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isCompiledBinary, isRecord } from "@oh-my-pi/pi-utils";

export interface OmpRelease {
	/** Immutable store path the launcher exported as `OMP_EVENT_RELEASE`. */
	storePath: string;
	/** Generation `N` of the one `<profile>-N-link` naming `storePath`; absent when none or several do. */
	generation?: number;
	/** Generation the default profile link selects now; differs from `generation` when a restart would upgrade. */
	profileGeneration?: number;
	/** Fork commit the release was built from (`share/omp/patchset.json`). */
	forkSha?: string;
	/** Upstream tag the fork is based on. */
	version?: string;
}

export interface PluginRelease {
	/** Release directory the extensions were imported from (symlinks resolved at load). */
	root: string;
	/** Commit named by the release: `release.json` `commit`, else the checkout's `HEAD`. */
	commit?: string;
	/** Branch when the root is a working checkout on a branch rather than a detached release. */
	branch?: string;
	/** Extension names loaded from this root, in load order. */
	extensions: string[];
}

const STORE_PATH = /^\/nix\/store\/[0-9a-z]{32}-[^/]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PROFILE = "omp";

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function profilesDir(): string {
	return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "nix", "profiles");
}

/** The generation of `<profile>-N-link` resolving to `storePath`, when exactly one does. */
function generationOf(dir: string, names: readonly string[], storePath: string): number | undefined {
	const pattern = new RegExp(`^${PROFILE}-(\\d+)-link$`);
	let found: number | undefined;
	for (const name of names) {
		const match = pattern.exec(name);
		if (!match) continue;
		let target: string;
		try {
			target = path.resolve(dir, fs.readlinkSync(path.join(dir, name)));
		} catch {
			continue;
		}
		if (target !== storePath) continue;
		// A store path shared by several generations does not identify the launch generation.
		if (found !== undefined) return undefined;
		found = Number(match[1]);
	}
	return found;
}

/** The generation the default profile link (`<profile>` → `<profile>-N-link`) selects now. */
function selectedGeneration(dir: string): number | undefined {
	try {
		const match = new RegExp(`^${PROFILE}-(\\d+)-link$`).exec(fs.readlinkSync(path.join(dir, PROFILE)));
		return match ? Number(match[1]) : undefined;
	} catch {
		return undefined;
	}
}

let launched: { storePath: string; generation?: number; forkSha?: string; version?: string } | null | undefined;

/** Read once: the launch store path is fixed for the life of the process. */
function launchedRelease(): typeof launched {
	if (launched !== undefined) return launched;
	launched = null;
	const storePath = process.env.OMP_EVENT_RELEASE;
	if (!isCompiledBinary() || !storePath || !STORE_PATH.test(storePath)) return launched;
	// The wrapper exports its own path; accept it only when it selects the binary actually running.
	const layout = readJson(path.join(storePath, "share", "omp", "protected-layout.json"));
	let executable: string;
	try {
		executable = fs.realpathSync(process.execPath);
	} catch {
		return launched;
	}
	if (!isRecord(layout) || layout.executable !== executable) return launched;
	const patchset = readJson(path.join(storePath, "share", "omp", "patchset.json"));
	const fork = isRecord(patchset) && isRecord(patchset.fork) ? patchset.fork : undefined;
	const dir = profilesDir();
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {}
	launched = {
		storePath,
		generation: generationOf(dir, names, storePath),
		forkSha: typeof fork?.rev === "string" && COMMIT.test(fork.rev) ? fork.rev : undefined,
		version: typeof fork?.upstreamTag === "string" ? fork.upstreamTag : undefined,
	};
	return launched;
}

/** The release this process runs, with the generation the profile selects now; undefined for dev builds. */
export function currentOmpRelease(): OmpRelease | undefined {
	const release = launchedRelease();
	if (!release) return undefined;
	return { ...release, profileGeneration: selectedGeneration(profilesDir()) };
}

/** Whether a restart would run a different generation than this process. */
export function restartWouldUpgrade(release: OmpRelease): boolean {
	return (
		release.generation !== undefined &&
		release.profileGeneration !== undefined &&
		release.profileGeneration !== release.generation
	);
}

interface ReleaseRoot {
	root: string;
	commit?: string;
	branch?: string;
}

const rootCache = new Map<string, ReleaseRoot | null>();

function gitHead(dir: string): { commit?: string; branch?: string } | undefined {
	let gitDir = path.join(dir, ".git");
	try {
		const stats = fs.statSync(gitDir);
		if (stats.isFile()) {
			const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, "utf8"));
			if (!pointer) return undefined;
			gitDir = path.resolve(dir, pointer[1].trim());
		}
		const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
		if (COMMIT.test(head)) return { commit: head };
		const ref = /^ref:\s*(refs\/heads\/(.+))$/.exec(head);
		if (!ref) return {};
		let commit: string | undefined;
		try {
			commit = fs.readFileSync(path.join(gitDir, ref[1]), "utf8").trim();
		} catch {}
		return { commit: commit && COMMIT.test(commit) ? commit : undefined, branch: ref[2] };
	} catch {
		return undefined;
	}
}

/** Nearest ancestor of `dir` that is a release (`release.json` with a commit) or a checkout. */
function releaseRoot(dir: string): ReleaseRoot | null {
	const cached = rootCache.get(dir);
	if (cached !== undefined) return cached;
	let found: ReleaseRoot | null = null;
	const manifest = readJson(path.join(dir, "release.json"));
	if (isRecord(manifest) && typeof manifest.commit === "string" && COMMIT.test(manifest.commit)) {
		found = { root: dir, commit: manifest.commit };
	} else {
		const head = gitHead(dir);
		if (head) found = { root: dir, ...head };
		else {
			const parent = path.dirname(dir);
			found = parent === dir ? null : releaseRoot(parent);
		}
	}
	rootCache.set(dir, found);
	return found;
}

/**
 * The name of the package an extension file belongs to (nearest `package.json` at or
 * below the release root, scope dropped), else its label or file name.
 */
function extensionName(extension: { path: string; label?: string }, sourcePath: string, root: string): string {
	for (let dir = path.dirname(sourcePath); dir.startsWith(root); dir = path.dirname(dir)) {
		const manifest = readJson(path.join(dir, "package.json"));
		if (isRecord(manifest) && typeof manifest.name === "string" && manifest.name) {
			return manifest.name.replace(/^@[^/]+\//, "");
		}
		if (dir === root) break;
	}
	if (extension.label) return extension.label;
	const base = path.basename(extension.path).replace(/\.[cm]?[jt]s$/, "");
	return base === "index" ? path.basename(path.dirname(extension.path)) : base;
}

/** Extensions grouped by the release directory they were imported from; inline factories are skipped. */
export function pluginReleases(
	extensions: readonly { path: string; label?: string; sourcePath?: string }[],
): PluginRelease[] {
	const byRoot = new Map<string, PluginRelease>();
	for (const extension of extensions) {
		if (!extension.sourcePath || !path.isAbsolute(extension.sourcePath)) continue;
		const release = releaseRoot(path.dirname(extension.sourcePath));
		const key = release?.root ?? path.dirname(extension.sourcePath);
		let entry = byRoot.get(key);
		if (!entry) {
			entry = { root: key, commit: release?.commit, branch: release?.branch, extensions: [] };
			byRoot.set(key, entry);
		}
		const name = extensionName(extension, extension.sourcePath, key);
		if (!entry.extensions.includes(name)) entry.extensions.push(name);
	}
	return [...byRoot.values()];
}

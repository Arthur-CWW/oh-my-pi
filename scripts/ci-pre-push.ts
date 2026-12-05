import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const pinnedUpstream = "31ffee513f27a01bba7d4dfbe12bae239cdc646a";
const [baseFlag, base, headFlag, head, ...extra] = Bun.argv.slice(2);
if (baseFlag !== "--base" || headFlag !== "--head" || !base || !head || extra.length) {
	throw new Error("Usage: bun scripts/ci-pre-push.ts --base SHA --head SHA");
}
const root = path.resolve(import.meta.dir, "..");
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stderr: "inherit" });
const isAncestor = (a: string, b: string) => git("merge-base", "--is-ancestor", a, b).exitCode === 0;
if (!isAncestor(base, head)) throw new Error("Land gate needs an exact fast-forward candidate");
// Initial import must test the fork delta, not revalidate pristine upstream history.
const from = isAncestor(base, pinnedUpstream) && isAncestor(pinnedUpstream, head) ? pinnedUpstream : base;
const diff = git("diff", "--name-only", "-z", from, head, "--");
if (diff.exitCode) throw new Error("Cannot enumerate changed packages");
const changed = diff.stdout.toString().split("\0").filter(Boolean);
const packages = new Set(changed.flatMap(file => /^packages\/([^/]+)\//.exec(file)?.[1] ?? []));
const all = changed.some(file => /^(?:bun\.(?:lock|json)|bunfig\.toml|package\.json|tsconfig[^/]*\.json)$/.test(file));
const dirList = all
	? [...new Bun.Glob("packages/*/package.json").scanSync({ cwd: root })].map(file => file.split("/")[1])
	: [...packages];

async function run(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
	console.log(`pre-push: ${args.slice(1).join(" ")}`);
	const status = await Bun.spawn(args, { cwd: root, stdout: "inherit", stderr: "inherit", ...options }).exited;
	if (status) throw new Error(`${args[1]} failed with status ${status}`);
}

const start = performance.now();
if (dirList.length > 0) {
	const minimum = (await Bun.file(path.join(root, "packages/coding-agent/package.json")).json()).engines.bun;
	if (!Bun.semver.satisfies(Bun.version, minimum))
		throw new Error(`Load this checkout's Bun toolchain (${minimum}) before running land`);
	await run([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"]);
	const checks = await Promise.allSettled(
		dirList.map(async name => {
			const cwd = path.join(root, "packages", name);
			const manifest = await readFile(path.join(cwd, "package.json"), "utf8").catch(error => {
				if (error.code !== "ENOENT") throw error;
			});
			if (manifest && JSON.parse(manifest).scripts?.["check:types"]) {
				await run([process.execPath, "run", "check:types"], { cwd });
			}
		}),
	);
	const failures = checks.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
	if (failures.length > 0) throw new AggregateError(failures, "Package typecheck failed");
}

if (
	all ||
	changed.some(file => /^(?:packages\/(?:coding-agent|natives)\/|crates\/|scripts\/ci-pre-push\.ts$)/.test(file))
) {
	const tests = [
		"sdk-extension-restart",
		"reload-plugins-mcp",
		"provider-model-overrides",
		"extension-durable-compaction",
	];
	// SDK suites can initialize process-global settings. A scratch HOME alone
	// does not isolate those from another suite in the same bun test process.
	for (const name of tests) {
		const scratch = await mkdtemp(path.join(tmpdir(), "omp-pre-push-"));
		try {
			const env = { HOME: scratch, TMPDIR: scratch, PATH: process.env.PATH ?? "", PI_SKIP_VERSION_CHECK: "1" };
			await run([process.execPath, "test", `packages/coding-agent/test/${name}.test.ts`], { env });
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}
}
console.log(`pre-push: OMP checks passed in ${((performance.now() - start) / 1_000).toFixed(2)}s`);

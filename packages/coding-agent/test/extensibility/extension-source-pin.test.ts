import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// runtime-sync publishes the agents tree as `source/agents` -> `.agents-releases/<release>` and
// switches that symlink while sessions run. A session must load all of its extensions, and every module
// they import (eagerly or later), from the one release it first saw.

const roots: string[] = [];
afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

async function release(root: string, name: string): Promise<void> {
	const dir = path.join(root, ".agents-releases", name);
	for (const extension of ["first", "second"]) {
		await fs.mkdir(path.join(dir, extension), { recursive: true });
		await fs.writeFile(path.join(dir, extension, "release.ts"), `export const release = ${JSON.stringify(name)};\n`);
		await fs.writeFile(
			path.join(dir, extension, "index.ts"),
			[
				`import { release } from "./release.ts";`,
				`export const loadedFrom = release;`,
				`export async function lateRelease() { return (await import("./late.ts")).release; }`,
				`export default function (pi) { pi.registerCommand("${extension}-" + release, { handler: async () => {} }); }`,
			].join("\n"),
		);
		await fs.writeFile(path.join(dir, extension, "late.ts"), `export const release = ${JSON.stringify(name)};\n`);
	}
}

async function publish(root: string, name: string): Promise<void> {
	const next = path.join(root, ".agents-next");
	await fs.symlink(path.join(".agents-releases", name), next);
	await fs.rename(next, path.join(root, "agents"));
}

describe("extension source pinning", () => {
	it("keeps every extension of a process on the release it first resolved, across a symlink switch", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-extension-pin-")));
		roots.push(root);
		await release(root, "a");
		await release(root, "b");
		await publish(root, "a");

		const first = await importExtensionModule(path.join(root, "agents", "first", "index.ts"), root);
		await publish(root, "b"); // switched mid-load: the second extension imports after the switch
		const second = await importExtensionModule(path.join(root, "agents", "second", "index.ts"), root);

		expect([first.error, second.error]).toEqual([null, null]);
		// Identity stays the configured path; the imported file is the release that path first named.
		expect(second.resolvedPath).toBe(path.join(root, "agents", "second", "index.ts"));
		expect([first.sourcePath, second.sourcePath]).toEqual([
			path.join(root, ".agents-releases", "a", "first", "index.ts"),
			path.join(root, ".agents-releases", "a", "second", "index.ts"),
		]);
		const commands: string[] = [];
		const api = { registerCommand: (name: string) => commands.push(name) };
		for (const prepared of [first, second]) await prepared.factory?.(api as never);
		expect(commands).toEqual(["first-a", "second-a"]);
	});
});

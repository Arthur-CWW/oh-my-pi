import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pluginReleases, restartWouldUpgrade } from "../../src/session/process-release";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-process-release-")));
	roots.push(root);
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), content);
	}
	return root;
}

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("pluginReleases", () => {
	it("groups extensions by the release that holds them and names them by package", () => {
		const root = tree({
			"service/release.json": JSON.stringify({ commit: A }),
			"service/packages/omp-session/package.json": JSON.stringify({ name: "@wirebabel/omp-session" }),
			"service/packages/omp-session/index.ts": "",
			"checkout/.git/HEAD": `${B}\n`,
			"checkout/packages/library/package.json": JSON.stringify({ name: "library" }),
			"checkout/packages/library/index.ts": "",
			"checkout/packages/grok/package.json": JSON.stringify({ name: "@arthur/grok" }),
			"checkout/packages/grok/src/index.ts": "",
		});
		const at = (file: string) => ({ path: file, sourcePath: path.join(root, file) });
		expect(
			pluginReleases([
				at("service/packages/omp-session/index.ts"),
				at("checkout/packages/library/index.ts"),
				at("checkout/packages/grok/src/index.ts"),
				{ path: "<inline>" },
			]),
		).toEqual([
			{ root: path.join(root, "service"), commit: A, branch: undefined, extensions: ["omp-session"] },
			{ root: path.join(root, "checkout"), commit: B, branch: undefined, extensions: ["library", "grok"] },
		]);
	});

	it("reports a working checkout's branch", () => {
		const root = tree({
			"repo/.git/HEAD": "ref: refs/heads/topic\n",
			"repo/.git/refs/heads/topic": `${A}\n`,
			"repo/ext.ts": "",
		});
		expect(pluginReleases([{ path: "ext.ts", sourcePath: path.join(root, "repo/ext.ts") }])).toEqual([
			{ root: path.join(root, "repo"), commit: A, branch: "topic", extensions: ["ext"] },
		]);
	});
});

describe("restartWouldUpgrade", () => {
	it("is true only when both generations are known and differ", () => {
		const storePath = `/nix/store/${"0".repeat(32)}-omp-19.1.1`;
		expect(restartWouldUpgrade({ storePath, generation: 153, profileGeneration: 154 })).toBe(true);
		expect(restartWouldUpgrade({ storePath, generation: 153, profileGeneration: 153 })).toBe(false);
		expect(restartWouldUpgrade({ storePath, profileGeneration: 154 })).toBe(false);
	});
});

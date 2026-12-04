import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { relocateMovedHomePath } from "../../src/task/persisted-revive";

describe("relocateMovedHomePath", () => {
	it("keeps existing paths, remaps foreign home roots, rejects gone workspaces", async () => {
		const dir = await fs.mkdtemp(path.join(os.homedir(), ".omp-relocate-test-"));
		try {
			const rel = path.relative(os.homedir(), dir);
			expect(await relocateMovedHomePath(dir)).toBe(dir);
			expect(await relocateMovedHomePath(`/Users/someone/${rel}`)).toBe(dir);
			expect(await relocateMovedHomePath(`/home/someone/${rel}`)).toBe(dir);
			expect(await relocateMovedHomePath(`/Users/someone/${rel}-missing`)).toBeUndefined();
			expect(await relocateMovedHomePath("/opt/nowhere-omp-test")).toBeUndefined();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { acquireAgyAccountPermit } from "../src/providers/antigravity-cli/account-queue";

it("queues a credential across real processes without blocking a different credential", async () => {
	const root = await fs.mkdtemp(path.join(tmpdir(), "agy-account-permit-"));
	const same = "a".repeat(64);
	const other = "b".repeat(64);
	await Promise.all([fs.writeFile(path.join(root, `${same}.enabled`), ""), fs.writeFile(path.join(root, `${other}.enabled`), "")]);
	const module = new URL("../src/providers/antigravity-cli/account-queue.ts", import.meta.url).href;
	const child = Bun.spawn([process.execPath, "-e", `
		import { acquireAgyAccountPermit } from ${JSON.stringify(module)};
		const permit = await acquireAgyAccountPermit(${JSON.stringify(same)}, undefined, ${JSON.stringify(root)});
		if (!permit) process.exit(2);
		console.log("held");
		await new Response(Bun.stdin.stream()).text();
		permit.release();
	`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
	try {
		const output = child.stdout.getReader();
		const line = await output.read();
		output.releaseLock();
		expect(new TextDecoder().decode(line.value)).toContain("held");
		const independent = await acquireAgyAccountPermit(other, AbortSignal.timeout(1000), root);
		expect(independent).toBeDefined();
		independent?.release();
		await expect(acquireAgyAccountPermit(same, AbortSignal.timeout(180), root)).rejects.toBeDefined();
		const queued = acquireAgyAccountPermit(same, AbortSignal.timeout(1000), root);
		child.kill("SIGTERM");
		await child.exited;
		const recovered = await queued;
		expect(recovered).toBeDefined();
		recovered?.release();
		await fs.unlink(path.join(root, `${same}.enabled`));
		expect(await acquireAgyAccountPermit(same, undefined, root)).toBeUndefined();
	} finally {
		child.kill();
		await child.exited;
		await fs.rm(root, { recursive: true, force: true });
	}
});

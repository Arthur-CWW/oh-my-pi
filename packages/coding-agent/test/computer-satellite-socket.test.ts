import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { privateSocketPath } from "../src/tools/computer/satellite";

async function listen(target: string): Promise<net.Server> {
	const server = net.createServer(socket => socket.destroy());
	const listening = once(server, "listening");
	server.listen(target);
	await listening;
	return server;
}

describe.skipIf(process.platform === "win32")("computer satellite socket path", () => {
	let dir: string;
	let target: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(await fs.realpath("/tmp"), "omp-satellite-"));
		target = path.join(dir, "satellite.sock");
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("rebinds after an unclean exit", async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				'const net = require("node:net"); net.createServer().listen(process.argv[1], () => console.log("ready"));',
				target,
			],
			{ stdout: "pipe", stderr: "inherit" },
		);
		const stdout = child.stdout.getReader();
		try {
			const { value } = await stdout.read();
			expect(new TextDecoder().decode(value)).toBe("ready\n");
		} finally {
			stdout.releaseLock();
			child.kill("SIGKILL");
			await child.exited;
		}

		expect((await fs.lstat(target)).isSocket()).toBe(true);
		const server = await listen(await privateSocketPath(target));
		try {
			expect(server.address()).toBe(target);
		} finally {
			await server[Symbol.asyncDispose]();
		}
	});

	test("refuses a live listener and leaves its socket in place", async () => {
		const server = await listen(target);
		try {
			const { ino } = await fs.lstat(target);
			await expect(privateSocketPath(target)).rejects.toThrow("refuses an existing socket path");
			expect((await fs.lstat(target)).ino).toBe(ino);
		} finally {
			await server[Symbol.asyncDispose]();
		}
	});

	test("refuses a regular file without changing it", async () => {
		await fs.writeFile(target, "keep me");
		await expect(privateSocketPath(target)).rejects.toThrow("refuses an existing socket path");
		expect(await fs.readFile(target, "utf8")).toBe("keep me");
	});

	test("refuses a symlink to a socket", async () => {
		const listener = path.join(dir, "listener.sock");
		const server = await listen(listener);
		try {
			await fs.symlink(listener, target);
			await expect(privateSocketPath(target)).rejects.toThrow("refuses an existing socket path");
			expect(await fs.readlink(target)).toBe(listener);
		} finally {
			await server[Symbol.asyncDispose]();
		}
	});
});

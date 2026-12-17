import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ComputerWorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/computer/protocol";
import { spawnRemoteComputerWorker } from "@oh-my-pi/pi-coding-agent/tools/computer/remote";

// A host-less computer.remoteSocket connects straight to a same-host satellite (OMP Mac Bridge), so
// macOS privacy grants stay with that stable app across OMP rebuilds. These tests use a fake
// satellite speaking the JSONL envelope wire; no SSH, native addon or Mac access is involved.
describe("computer satellite socket backend", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function socketPath(): Promise<string> {
		// Unix socket paths are length-limited; keep the directory short.
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sat-"));
		cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
		return path.join(directory, "s.sock");
	}

	it("validates the host-less configuration before connecting", () => {
		expect(() => spawnRemoteComputerWorker("", ["omp"], "")).toThrow(/remoteSocket is required/);
		expect(() => spawnRemoteComputerWorker("", ["omp"], "relative.sock")).toThrow(/absolute/);
		expect(() => spawnRemoteComputerWorker("", ["omp"], "/tmp/a\nb.sock")).toThrow(/absolute/);
	});

	it("exchanges wire envelopes with a local satellite without SSH", async () => {
		const target = await socketPath();
		const received: unknown[] = [];
		const server = net.createServer(socket => {
			socket.write(`${JSON.stringify({ message: { type: "ready" } })}\n`);
			let pending = "";
			socket.on("data", chunk => {
				pending += chunk.toString("utf8");
				for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
					const request = JSON.parse(pending.slice(0, end)) as { type: string; id?: string };
					pending = pending.slice(end + 1);
					received.push(request);
					if (request.type === "ping")
						socket.write(`${JSON.stringify({ message: { type: "pong", id: request.id } })}\n`);
				}
			});
		});
		const listening = Promise.withResolvers<void>();
		server.listen(target, () => listening.resolve());
		await listening.promise;
		cleanups.push(async () => {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		});

		const handle = spawnRemoteComputerWorker("", ["omp"], target);
		cleanups.push(() => handle.terminate());
		const messages: ComputerWorkerOutbound[] = [];
		const pong = Promise.withResolvers<void>();
		const errors: Error[] = [];
		handle.onError(error => errors.push(error));
		handle.onMessage(message => {
			messages.push(message);
			if (message.type === "pong") pong.resolve();
		});
		handle.send({ type: "ping", id: "probe" });
		await pong.promise;

		expect(messages).toEqual([{ type: "ready" }, { type: "pong", id: "probe" }]);
		expect(received).toEqual([{ type: "ping", id: "probe" }]);
		expect(errors).toEqual([]);
	});

	it("names the satellite, not SSH, when the socket is unavailable", async () => {
		const target = await socketPath();
		const handle = spawnRemoteComputerWorker("", ["omp"], target);
		const failure = Promise.withResolvers<Error>();
		handle.onError(error => failure.resolve(error));
		const error = await failure.promise;
		expect(error.message).toContain(`Computer socket backend ${target}`);
		expect(error.message).toContain("OMP Mac Bridge");
		expect(error.message).not.toContain("SSH");
		expect(() => handle.send({ type: "ping", id: "late" })).toThrow(error.message);
		await handle.terminate();
	});
});

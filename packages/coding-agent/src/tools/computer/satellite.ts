import { once } from "node:events";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { COMPUTER_REMOTE_ARG } from "../../cli/worker-selectors";
import { resolveWorkerSpawnCmd } from "../../subprocess/worker-client";
import { computerWireMessages } from "./remote-wire";

const SHUTDOWN_TIMEOUT_MS = 2500;

/** Prepare the immediate parent and reclaim only an abandoned, owned socket. */
export async function privateSocketPath(socketPath: string): Promise<string> {
	if (!path.isAbsolute(socketPath) || socketPath.includes("\0")) {
		throw new Error("Computer satellite socket path must be absolute");
	}
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("Computer satellite requires Unix ownership checks");
	const parent = path.dirname(socketPath);
	try {
		await fs.mkdir(parent, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const directory = await fs.lstat(parent);
	if (
		!directory.isDirectory() ||
		directory.isSymbolicLink() ||
		directory.uid !== uid ||
		(directory.mode & 0o777) !== 0o700
	) {
		throw new Error("Computer satellite socket parent must be an owned, non-symlink mode-0700 directory");
	}
	const canonicalParent = await fs.realpath(parent);
	// Writable ancestors may not let another user replace our private directory.
	// Root-owned sticky directories (including macOS /private/tmp) are safe.
	for (let ancestor = canonicalParent; ; ancestor = path.dirname(ancestor)) {
		const stat = await fs.lstat(ancestor);
		if (
			!stat.isDirectory() ||
			(stat.uid !== uid && stat.uid !== 0) ||
			((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))
		) {
			throw new Error(`Unsafe computer satellite socket ancestor: ${ancestor}`);
		}
		if (ancestor === path.dirname(ancestor)) break;
	}
	const target = path.join(canonicalParent, path.basename(socketPath));
	const refuse = (): never => {
		throw new Error(`Computer satellite refuses an existing socket path: ${target}`);
	};
	let existing: Stats;
	try {
		existing = await fs.lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return target;
		throw error;
	}
	if (!existing.isSocket() || existing.uid !== uid) refuse();

	const probe = net.createConnection(target);
	try {
		await once(probe, "connect");
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code !== "ECONNREFUSED" && code !== "ENOENT") throw error;
		// Recheck the identity after connecting so an observed replacement is left alone.
		try {
			const current = await fs.lstat(target);
			if (!current.isSocket() || current.uid !== uid || current.dev !== existing.dev || current.ino !== existing.ino)
				refuse();
			await fs.unlink(target);
		} catch (cleanupError) {
			if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
		}
		return target;
	} finally {
		probe.destroy();
	}
	return refuse();
}

/** Run in a Mac GUI login lineage; every socket gets a fresh consent-scoped helper. */
export async function runComputerSatellite(socketPath: string): Promise<void> {
	if (process.platform !== "darwin") throw new Error("The computer satellite requires macOS");
	const target = await privateSocketPath(socketPath);
	const command = resolveWorkerSpawnCmd(COMPUTER_REMOTE_ARG);
	const sessions = new Set<{ stop(): void; done: Promise<void> }>();
	let ready = false;
	let stopping = false;
	let socketIdentity: { dev: number; ino: number } | undefined;
	const finished = Promise.withResolvers<void>();
	// Startup errors also reject `started`; observe this lifetime rejection until awaited.
	void finished.promise.catch(() => {});
	const report = (error: unknown): void => {
		console.error(`Computer satellite: ${String(error)}`);
	};
	const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
		if (!ready || stopping) {
			socket.destroy();
			return;
		}
		try {
			// Bun.spawn preserves the GUI parent's launch lineage; never substitute node spawn.
			const child = Bun.spawn(command.cmd, {
				...(command.cwd ? { cwd: command.cwd } : {}),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			let closed = false;
			let killTimer: NodeJS.Timeout | undefined;
			const stop = (): void => {
				if (closed) return;
				closed = true;
				// EOF makes the helper revoke control and terminate its native session.
				try {
					void Promise.resolve(child.stdin.end()).catch(report);
				} catch (error) {
					report(error);
				}
				killTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch (error) {
						report(error);
					}
					socket.destroy();
				}, SHUTDOWN_TIMEOUT_MS);
			};
			socket.on("end", stop);
			socket.on("close", stop);
			socket.on("error", error => {
				report(error);
				stop();
			});
			const incoming = (async () => {
				for await (const message of computerWireMessages(socket)) {
					if (closed) break;
					child.stdin.write(`${JSON.stringify(message)}\n`);
					await child.stdin.flush();
				}
			})()
				.catch(error => {
					if (!closed) report(error);
				})
				.finally(stop);
			const outgoing = (async () => {
				for await (const message of computerWireMessages(child.stdout)) {
					// One bounded frame in flight; the callback waits for the socket write.
					const written = Promise.withResolvers<void>();
					socket.write(`${JSON.stringify(message)}\n`, error =>
						error ? written.reject(error) : written.resolve(),
					);
					await written.promise;
				}
			})()
				.catch(error => {
					report(error);
					socket.destroy();
				})
				.finally(stop);
			const session = {
				stop: () => {
					stop();
					socket.destroy();
				},
				done: Promise.resolve(),
			};
			sessions.add(session);
			session.done = (async () => {
				try {
					const exitCode = await child.exited;
					if (exitCode !== 0) report(`helper exited with status ${exitCode}`);
					stop();
					await outgoing;
				} finally {
					clearTimeout(killTimer);
					closed = true;
					socket.destroy();
					await Promise.all([incoming, outgoing]);
					sessions.delete(session);
				}
			})().catch(report);
			socket.resume();
		} catch (error) {
			report(error);
			socket.destroy();
		}
	});
	const serverClosed = Promise.withResolvers<void>();
	server.once("close", () => serverClosed.resolve());
	let listening = false;
	const stop = (): void => {
		if (stopping) return;
		stopping = true;
		ready = false;
		for (const session of sessions) session.stop();
		if (server.listening) server.close();
		finished.resolve();
	};
	server.on("error", error => {
		report(error);
		finished.reject(error);
		stop();
	});
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	try {
		const started = Promise.withResolvers<void>();
		server.once("error", started.reject);
		server.listen(target, () => {
			listening = true;
			server.removeListener("error", started.reject);
			started.resolve();
		});
		await started.promise;
		const stat = await fs.lstat(target);
		socketIdentity = { dev: stat.dev, ino: stat.ino };
		await fs.chmod(target, 0o600);
		if (!stopping) {
			ready = true;
			console.log(`Computer satellite listening ${target}`);
		}
		await finished.promise;
	} finally {
		stop();
		await Promise.all([...sessions].map(session => session.done));
		if (server.listening) server.close();
		if (listening) await serverClosed.promise;
		// Node normally unlinks on close. Only remove a leftover socket we bound.
		if (socketIdentity) {
			try {
				const stat = await fs.lstat(target);
				if (stat.isSocket() && stat.dev === socketIdentity.dev && stat.ino === socketIdentity.ino)
					await fs.unlink(target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
			}
		}
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
	}
}

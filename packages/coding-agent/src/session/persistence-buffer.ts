import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, type SessionStorage } from "./session-storage";
import { ArtifactManager } from "./artifacts";

/** A high-entropy id range avoids reusing sequential disk ids without reading that disk. */
export class BufferedArtifactManager extends ArtifactManager {
	#nextBufferedId: number;
	constructor(dir: string) {
		super(path.join(dir, "local"), dir);
		const seed = crypto.getRandomValues(new Uint32Array(2));
		this.#nextBufferedId = 0x1000000000000 + (seed[0] & 0xffff) * 0x100000000 + seed[1];
	}
	override async allocatePath(): Promise<{ id: string; path: string }> {
		await fs.promises.mkdir(this.dir, { recursive: true });
		for (;;) {
			const id = String(this.#nextBufferedId++);
			const filePath = path.join(this.dir, `${id}.log`);
			try {
				const handle = await fs.promises.open(filePath, "wx");
				await handle.close();
				return { id, path: filePath };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	}
}

/** A private tmpfs namespace. Logical session paths never escape into the durable backend. */
export class PersistenceBuffer {
	readonly root: string;
	readonly storage: SessionStorage;
	readonly blobs: string;
	readonly artifacts: string;
	revision = 0;
	readonly files = new Map<string, string>();
	/** Latest draft intent; null is a deletion tombstone, retained until its exact snapshot is acknowledged. */
	draft?: { text: string | null };

	constructor(spoolRoot: string) {
		if (!path.isAbsolute(spoolRoot)) throw new Error("Persistence spoolRoot must be absolute.");
		// Inspect only the explicitly selected mount, never the stalled session disk.
		if (Number(fs.statfsSync(spoolRoot).type) !== 0x01021994) {
			throw new Error("Persistence spoolRoot must be a tmpfs mount.");
		}
		this.root = fs.mkdtempSync(path.join(spoolRoot, "omp-persistence-"));
		this.blobs = path.join(this.root, "blobs");
		this.artifacts = path.join(this.root, "artifacts");
		fs.mkdirSync(path.join(this.root, "files"), { mode: 0o700 });
		fs.mkdirSync(this.blobs, { mode: 0o700 });
		fs.mkdirSync(this.artifacts, { mode: 0o700 });
		const backend = new FileSessionStorage();
		const absent: Record<string, true> = {
			claimSession: true,
			withSessionFileLockSync: true,
			deleteSessionWithArtifactsIf: true,
		};
		this.storage = new Proxy(backend, {
			get: (target, key) => {
				if (absent[String(key)]) return undefined;
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (/^(write|update|rename|unlink|delete)/.test(String(key))) this.revision++;
					if (typeof args[0] === "string") args[0] = this.file(args[0]);
					if (key === "rename" && typeof args[1] === "string") args[1] = this.file(args[1]);
					const result = Reflect.apply(value, target, args);
					if (key === "openWriter") {
						if (typeof result !== "object" || result === null) {
							throw new Error("Session storage openWriter() must return a writer object.");
						}
						return new Proxy(result, {
							get: (writer, method) => {
								const operation = Reflect.get(writer, method, writer);
								if (typeof operation !== "function") return operation;
								return (...values: unknown[]) => {
									if (method === "append" || method === "appendSync") this.revision++;
									return Reflect.apply(operation, writer, values);
								};
							},
						});
					}
					return result;
				};
			},
		});
	}

	file(logical: string): string {
		// Artifact paths already belong to this namespace, but may need their private parent.
		if (logical === this.root) return logical;
		if (logical.startsWith(`${this.root}${path.sep}`)) {
			fs.mkdirSync(path.dirname(logical), { recursive: true, mode: 0o700 });
			return logical;
		}
		let physical = this.files.get(logical);
		if (!physical) {
			physical = path.join(this.root, "files", String(this.files.size), path.basename(logical));
			fs.mkdirSync(path.dirname(physical), { mode: 0o700 });
			this.files.set(logical, physical);
		}
		return physical;
	}
}

import type * as Fs from "node:fs";

export interface DiagnosticWriterOptions {
	readonly file: string;
	readonly directory: string;
	readonly basename: string;
	readonly maxBytes: number;
	readonly retainBytes: number;
	readonly retainMs: number;
	readonly pid: number;
}

export interface DiagnosticWriter {
	append(line: string): void;
}

/**
 * Closure-free factory: the heartbeat worker runs this exact function's source,
 * including in a standalone binary. Dependencies and the shared FD/generation
 * are explicit, so main and worker cannot retain divergent append descriptors.
 */
export function createDiagnosticWriter(
	fs: typeof Fs,
	control: Int32Array,
	options: DiagnosticWriterOptions,
	threadId = 0,
): DiagnosticWriter {
	const LOCK = 0;
	const FD = 1;
	const GENERATION = 2;
	const prefix = `${options.basename}.`;

	function record(reason: "rotate" | "retire", generation: number, bytes: number, archive: string): string {
		return `${JSON.stringify({ ts: new Date().toISOString(), pid: options.pid, threadId, ev: "diag", name: "omp.rotation", source: "omp", reason, generation, bytes, archive })}\n`;
	}

	function archives() {
		const result: { file: string; generation: number; bytes: number; mtime: number }[] = [];
		for (const name of fs.readdirSync(options.directory)) {
			if (!name.startsWith(prefix)) continue;
			const suffix = name.slice(prefix.length);
			if (!/^[1-9][0-9]*$/.test(suffix)) continue;
			const generation = Number(suffix);
			if (!Number.isSafeInteger(generation)) continue;
			const file = `${options.file}.${suffix}`;
			try {
				const stat = fs.statSync(file);
				if (stat.isFile()) result.push({ file, generation, bytes: stat.size, mtime: stat.mtimeMs });
			} catch {}
		}
		return result.sort((a, b) => a.generation - b.generation);
	}

	function rotate(fd: number, bytes: number, prune: boolean): number {
		const existing = archives();
		const generation = Math.max(Atomics.load(control, GENERATION), existing.at(-1)?.generation ?? 0) + 1;
		const archive = `${options.file}.${generation}`;
		fs.renameSync(options.file, archive);
		let next: number;
		try {
			// appendFileSync users may have recreated the stable active path in
			// the rename/open window; adopt it rather than overwriting their bytes.
			next = fs.openSync(options.file, "a", 0o600);
		} catch {
			// The old FD stays valid and named. Restore its active pathname when
			// possible, without overwriting an independently recreated active file.
			if (!fs.existsSync(options.file)) {
				try {
					fs.renameSync(archive, options.file);
				} catch {}
			}
			return fd;
		}
		Atomics.store(control, FD, next);
		Atomics.store(control, GENERATION, generation);
		try {
			fs.closeSync(fd);
		} catch {}
		fs.writeSync(next, record("rotate", generation, bytes, archive));
		if (!prune) return next;
		const retained = archives();
		let total = retained.reduce((sum, item) => sum + item.bytes, 0);
		const oldestAllowed = Date.now() - options.retainMs;
		for (const item of retained) {
			if (total <= options.retainBytes) break;
			if (item.mtime > oldestAllowed) continue;
			try {
				fs.unlinkSync(item.file);
				total -= item.bytes;
				writeLine(record("retire", item.generation, item.bytes, item.file), false);
			} catch {}
		}
		return Atomics.load(control, FD);
	}

	function writeLine(line: string, prune = true): void {
		let fd = Atomics.load(control, FD);
		const current = fs.fstatSync(fd);
		// The extension independently appends to the active file; do not rely
		// on private byte accounting in either core writer.
		if (current.size >= options.maxBytes) {
			const active = fs.statSync(options.file);
			if (active.dev === current.dev && active.ino === current.ino) {
				const previousGeneration = Atomics.load(control, GENERATION);
				fd = rotate(fd, current.size, prune);
				// Retirement notices can themselves fill a very small active
				// file. Rotate those without recursively starting another prune.
				const after = fs.fstatSync(fd);
				if (after.size >= options.maxBytes && Atomics.load(control, GENERATION) !== previousGeneration) {
					fd = rotate(fd, after.size, false);
				}
			}
		}
		fs.writeSync(fd, line);
	}

	return {
		append(line: string): void {
			// A diagnostic writer dying while holding the lock must not hang
			// the application. Contended records are best-effort after 10 ms.
			let acquired = false;
			for (let attempt = 0; attempt < 10; attempt++) {
				if (Atomics.compareExchange(control, LOCK, 0, 1) === 0) {
					acquired = true;
					break;
				}
				Atomics.wait(control, LOCK, 1, 1);
			}
			if (!acquired) return;
			try {
				writeLine(line);
			} catch {
				// Open/rename/stat/write failures must never escape into a session.
			} finally {
				Atomics.store(control, LOCK, 0);
				Atomics.notify(control, LOCK);
			}
		},
	};
}

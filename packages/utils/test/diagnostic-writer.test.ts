import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { basename } from "node:path";
import { createDiagnosticWriter, type DiagnosticWriterOptions } from "../src/diagnostic-writer";
import { TempDir } from "../src/temp";

interface Event {
	ev: string;
	reason?: string;
	generation?: number;
	bytes?: number;
	archive?: string;
	index?: number;
	source?: string;
}
function readEvents(file: string): Event[] {
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
}
function fixture(root: TempDir, overrides: Partial<DiagnosticWriterOptions> = {}, operations = fs) {
	const file = root.join("capture.jsonl");
	const options: DiagnosticWriterOptions = {
		file,
		directory: root.path(),
		basename: basename(file),
		maxBytes: 1024,
		retainBytes: 2048,
		retainMs: 0,
		pid: process.pid,
		...overrides,
	};
	const control = new Int32Array(new SharedArrayBuffer(12));
	control[1] = fs.openSync(file, "a", 0o600);
	return {
		file,
		options,
		control,
		writer: createDiagnosticWriter(operations, control, options),
		close: () => fs.closeSync(control[1]!),
	};
}
const line = (index: number) => `${JSON.stringify({ ev: "data", name: "test", index, padding: "x".repeat(180) })}\n`;

describe("shared diagnostic file rotation", () => {
	it("bounds active and eligible archived bytes, keeps sequential generations, and continues recording", () => {
		using root = TempDir.createSync("omp-diag-rotate-");
		const state = fixture(root);
		try {
			for (let i = 0; i < 200; i++) {
				state.writer.append(line(i));
				const lines = fs.readFileSync(state.file, "utf8").trim().split("\n");
				const largest = Math.max(...lines.map(value => Buffer.byteLength(value + "\n")));
				expect(fs.statSync(state.file).size).toBeLessThanOrEqual(state.options.maxBytes + largest);
			}
			const archived = fs
				.readdirSync(root.path())
				.filter(name => /\.[0-9]+$/.test(name))
				.sort((a, b) => Number(a.split(".").at(-1)) - Number(b.split(".").at(-1)));
			const bytes = archived.reduce((sum, name) => sum + fs.statSync(root.join(name)).size, 0);
			expect(bytes).toBeLessThanOrEqual(state.options.retainBytes);
			const current = readEvents(state.file);
			expect(current.at(-1)?.index).toBe(199);
			expect(state.control[2]).toBeGreaterThan(1);
			const rotations = [...archived.flatMap(name => readEvents(root.join(name))), ...current].filter(
				event => event.reason === "rotate",
			);
			const generations = rotations.map(event => event.generation!);
			expect(generations).toEqual([...generations].sort((a, b) => a - b));
			expect(new Set(generations).size).toBe(generations.length);
		} finally {
			state.close();
		}
	});

	it("preserves young evidence over the byte budget and retires old archives only after both thresholds pass", () => {
		using root = TempDir.createSync("omp-diag-retain-");
		const state = fixture(root, { retainBytes: 1, retainMs: 60_000 });
		try {
			for (let i = 0; i < 100 && state.control[2] === 0; i++) state.writer.append(line(i));
			expect(state.control[2]).toBe(1);
			const first = `${state.file}.1`;
			expect(fs.existsSync(first)).toBe(true);
			expect(fs.statSync(first).size).toBeGreaterThan(state.options.retainBytes);
			fs.utimesSync(first, new Date(0), new Date(0));
			const generation = state.control[2]!;
			for (let i = 100; i < 200 && state.control[2] === generation; i++) state.writer.append(line(i));
			expect(state.control[2]).toBeGreaterThan(generation);
			expect(fs.existsSync(first)).toBe(false);
			expect(fs.existsSync(`${state.file}.2`)).toBe(true);
			const retired = readEvents(state.file).find(event => event.reason === "retire");
			expect(retired).toMatchObject({ source: "omp", ev: "diag", generation: 1, archive: first });
			expect(retired?.bytes).toBeGreaterThan(0);
		} finally {
			state.close();
		}
	});

	it("keeps the held descriptor and current evidence when reopening fails", () => {
		using root = TempDir.createSync("omp-diag-reopen-");
		const operations = {
			...fs,
			openSync: () => {
				throw new Error("reopen denied");
			},
		};
		const state = fixture(root, {}, operations);
		const fd = state.control[1];
		try {
			for (let i = 0; i < 20; i++) state.writer.append(line(i));
			expect(state.control[1]).toBe(fd);
			expect(state.control[2]).toBe(0);
			expect(fs.readdirSync(root.path())).toEqual(["capture.jsonl"]);
			expect(readEvents(state.file).map(event => event.index)).toEqual(Array.from({ length: 20 }, (_, i) => i));
		} finally {
			state.close();
		}
	});

	it("uses actual inode size when an independent append writer grows the active path", () => {
		using root = TempDir.createSync("omp-diag-external-");
		const state = fixture(root, { retainMs: 60_000 });
		try {
			fs.appendFileSync(state.file, line(0).repeat(10));
			state.writer.append(line(1));
			expect(state.control[2]).toBe(1);
			expect(readEvents(`${state.file}.1`)).toHaveLength(10);
			expect(readEvents(state.file).at(-1)?.index).toBe(1);
		} finally {
			state.close();
		}
	});
});

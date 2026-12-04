import { openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";

/** Opt-in only: no file, worker, clock reads or event objects when disabled. */
export const diagnosticEnabled = process.env.OMP_DIAG === "1";
const diagnosticFile = diagnosticEnabled
	? process.env.OMP_DIAG_FILE || join(tmpdir(), `omp-diag-${process.pid}.jsonl`)
	: undefined;
let fd: number | undefined;

// Inline source is intentional: a standalone compiled CLI has no adjacent TS
// worker file. This worker uses only builtins and never imports the application.
const heartbeatSource = `
const { openSync, writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
let fd;
try { fd = openSync(workerData.file, "a", 0o600); } catch { process.exit(0); }
const mainTicks = new Int32Array(workerData.mainTicks);
function beat() {
  try { writeSync(fd, JSON.stringify({ ts: new Date().toISOString(), pid: workerData.pid, ev: "heartbeat", name: "omp.heartbeat", mainTick: Atomics.load(mainTicks, 0) }) + "\\n"); } catch {}
}
beat();
setInterval(beat, 1000);
`;

if (diagnosticFile) {
	try {
		fd = openSync(diagnosticFile, "a", 0o600);
		if (isMainThread) {
			const mainTicks = new Int32Array(new SharedArrayBuffer(4));
			const heartbeat = new Worker(heartbeatSource, {
				eval: true,
				workerData: { file: diagnosticFile, pid: process.pid, mainTicks: mainTicks.buffer },
			});
			heartbeat.on("error", () => {});
			setInterval(() => Atomics.add(mainTicks, 0, 1), 500).unref();
			heartbeat.unref();
		}
	} catch {
		// Diagnostics must never prevent startup or change session behavior.
	}
}

type DiagnosticValue = string | number | boolean | null;

function append(
	ev: "enter" | "exit" | "data",
	name: string,
	durMs?: number,
	data?: Readonly<Record<string, DiagnosticValue>>,
): void {
	if (fd === undefined) return;
	try {
		writeSync(
			fd,
			`${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ev, name, ...(durMs === undefined ? {} : { durMs }), ...data })}\n`,
		);
	} catch {
		// Full disks, closed descriptors and invalid paths cannot break a turn.
	}
}

/** Synchronous breadcrumb before work starts, not a queued logger event. */
export function diagnosticEnter(name: string, data?: Readonly<Record<string, DiagnosticValue>>): number {
	if (!diagnosticEnabled) return 0;
	const start = performance.now();
	append("enter", name, undefined, data);
	return start;
}

export function diagnosticExit(name: string, start: number, data?: Readonly<Record<string, DiagnosticValue>>): void {
	if (!diagnosticEnabled) return;
	append("exit", name, performance.now() - start, data);
}

/** Callers gate data construction/hashing with diagnosticEnabled. Never pass payload or credential bytes. */
export function diagnosticRecord(name: string, data: Readonly<Record<string, DiagnosticValue>>): void {
	if (diagnosticEnabled) append("data", name, undefined, data);
}

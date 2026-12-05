import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isMainThread, threadId, Worker } from "node:worker_threads";
import { createDiagnosticWriter, type DiagnosticWriter, type DiagnosticWriterOptions } from "./diagnostic-writer";

/** Opt-in only: no file, worker, clock reads or event objects when disabled. */
export const diagnosticEnabled = process.env.OMP_DIAG === "1";
export const diagnosticDetailEnabled = diagnosticEnabled && process.env.OMP_DIAG_DETAIL === "1";
const diagnosticFile = diagnosticEnabled
	? process.env.OMP_DIAG_FILE || join(tmpdir(), `omp-diag-${process.pid}.jsonl`)
	: undefined;
let writer: DiagnosticWriter | undefined;
let lastSpanExited: string | null = null;
const subagentEnters = diagnosticEnabled ? new Map<string, number>() : undefined;
let mainCounters: Int32Array | undefined;
let microtaskTurn = 0;
let microtaskDepth = 0;
type WebSocketBatch = { started: number; messages: number; microtaskTurn: number };
const websocketBatches = diagnosticEnabled ? new Map<string, WebSocketBatch>() : undefined;

function setting(name: string, fallback: number, minimum: number): number {
	const value = Number(process.env[name] ?? fallback);
	return Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

if (diagnosticFile) {
	try {
		const options: DiagnosticWriterOptions = {
			file: diagnosticFile,
			directory: dirname(diagnosticFile),
			basename: basename(diagnosticFile),
			maxBytes: setting("OMP_DIAG_MAX_BYTES", 32 * 1024 * 1024, 1024),
			retainBytes: setting("OMP_DIAG_RETAIN_BYTES", 2 * 1024 * 1024 * 1024, 0),
			retainMs: setting("OMP_DIAG_RETAIN_SECONDS", 3600, 0) * 1000,
			pid: process.pid,
		};
		const control = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
		control[1] = fs.openSync(diagnosticFile, "a", 0o600);
		writer = createDiagnosticWriter(fs, control, options, threadId);
		if (isMainThread) {
			const mainTicks = new Int32Array(new SharedArrayBuffer(16));
			mainCounters = mainTicks;
			// A compiled standalone CLI has no adjacent worker module. The
			// closure-free factory is shared verbatim, not duplicated logic.
			const heartbeatSource = `
const fs = require("node:fs");
const { workerData, threadId, parentPort } = require("node:worker_threads");
const createWriter = (${createDiagnosticWriter.toString()});
const writer = createWriter(fs, new Int32Array(workerData.control), workerData.options, threadId);
const mainTicks = new Int32Array(workerData.mainTicks);
function beat() {
  try { writer.append(JSON.stringify({ ts: new Date().toISOString(), pid: workerData.options.pid, threadId, ev: "heartbeat", name: "omp.heartbeat", mainTick: Atomics.load(mainTicks, 0), immediateTurn: Atomics.load(mainTicks, 1), microtaskTurn: Atomics.load(mainTicks, 2), microtaskDepth: Atomics.load(mainTicks, 3) }) + "\\n"); } catch {}
}
beat();
setInterval(beat, 1000);
// Wake a sampled immediate without depending on the main thread's timer queue.
setInterval(() => parentPort.postMessage(null), 100);
`;
			const heartbeat = new Worker(heartbeatSource, {
				eval: true,
				trackUnmanagedFds: false,
				workerData: { options, control: control.buffer, mainTicks: mainTicks.buffer },
			});
			heartbeat.on("error", () => {});
			let lastTickAt = performance.now();
			let lastReportAt = lastTickAt;
			let immediateTurn = 0;
			const reportCounts = () => {
				for (const [name, count] of subagentEnters!) append("count", name, undefined, { count });
				subagentEnters!.clear();
			};
			setInterval(() => {
				Atomics.add(mainTicks, 0, 1);
				lastTickAt = performance.now();
				if (lastTickAt - lastReportAt >= 1000) {
					reportCounts();
					lastReportAt = lastTickAt;
				}
			}, 1000).unref();
			// Sample turns from the independent worker instead of continuously
			// rearming an immediate (which would itself burn a whole CPU core).
			const turn = () => {
				immediateTurn++;
				Atomics.store(mainTicks, 1, immediateTurn);
				const now = performance.now();
				if (now - lastTickAt >= 2500 && now - lastReportAt >= 1000) {
					append("starvation", "omp.starvation", undefined, {
						mainTick: Atomics.load(mainTicks, 0),
						immediateTurn,
						microtaskTurn,
						microtaskDepth,
						stalledMs: now - lastTickAt,
						lastSpanExited,
					});
					reportCounts();
					lastReportAt = now;
				}
				// The worker provides the next sample; never spin the event loop.
			};
			heartbeat.on("message", () => setImmediate(turn).unref());
			heartbeat.unref();
		}
	} catch {
		// Diagnostics must never prevent startup or change session behavior.
	}
}

type DiagnosticValue = string | number | boolean | null;
export type DiagnosticFields = Readonly<Record<string, DiagnosticValue>>;

function append(
	ev: "enter" | "exit" | "data" | "starvation" | "count",
	name: string,
	durMs?: number,
	data?: DiagnosticFields,
): void {
	if (writer === undefined) return;
	try {
		writer.append(
			`${JSON.stringify({ ts: new Date().toISOString(), ...data, pid: process.pid, threadId, ev, name, ...(durMs === undefined ? {} : { durMs }) })}\n`,
		);
	} catch {
		// Full disks, closed descriptors and invalid paths cannot break a turn.
	}
}

/** Synchronous breadcrumb before work starts, not a queued logger event. */
export function diagnosticEnter(name: string, data?: DiagnosticFields): number {
	if (!diagnosticEnabled) return 0;
	if (name.startsWith("omp.subagent:")) subagentEnters!.set(name, (subagentEnters!.get(name) ?? 0) + 1);
	const start = performance.now();
	append("enter", name, undefined, data);
	return start;
}

export function diagnosticExit(name: string, start: number, data?: DiagnosticFields): void {
	if (!diagnosticEnabled) return;
	lastSpanExited = name;
	append("exit", name, performance.now() - start, data);
}

/** Callers gate data construction/hashing with diagnosticEnabled. Never pass payload or credential bytes. */
export function diagnosticRecord(name: string, data: DiagnosticFields): void {
	if (diagnosticEnabled) append("data", name, undefined, data);
}

/** Counts only instrumented queueMicrotask callbacks, not all engine promise jobs.
 * Bun 1.4.4's async_hooks promise callbacks are no-ops and v8.promiseHooks is unimplemented.
 * Never self-rearms: an instrumentation probe cannot sustain a microtask checkpoint.
 */
export function diagnosticQueueMicrotask(name: string, callback: () => void, queueDepth = 1): void {
	if (!diagnosticEnabled) {
		queueMicrotask(callback);
		return;
	}
	microtaskDepth++;
	if (mainCounters) Atomics.store(mainCounters, 3, microtaskDepth);
	queueMicrotask(() => {
		microtaskTurn++;
		if (mainCounters) Atomics.store(mainCounters, 2, microtaskTurn);
		const data = { queueDepth, microtaskTurn, microtaskDepth };
		const started = diagnosticEnter(name, data);
		try {
			callback();
		} finally {
			microtaskDepth--;
			if (mainCounters) Atomics.store(mainCounters, 3, microtaskDepth);
			diagnosticExit(name, started, data);
		}
	});
}

/** Batch means deliveries before the next setImmediate, NOT Bun's inaccessible
 * native handle_data_loop boundary. host must be a hostname, never a URL/token.
 * A missing batch exit identifies a checkpoint that did not reach a macrotask.
 */
export function diagnosticWebSocketMessage<T>(purpose: string, host: string, callback: () => T): T {
	if (!diagnosticEnabled) return callback();
	const key = `${purpose}:${host}`;
	let batch = websocketBatches!.get(key);
	if (!batch) {
		batch = { started: diagnosticEnter("omp.websocket.batch", { purpose, host }), messages: 0, microtaskTurn };
		websocketBatches!.set(key, batch);
		const current = batch;
		setImmediate(() => {
			websocketBatches!.delete(key);
			diagnosticExit("omp.websocket.batch", current.started, {
				purpose,
				host,
				messages: current.messages,
				microtaskTurns: microtaskTurn - current.microtaskTurn,
				microtaskDepth,
			});
		}).unref();
		diagnosticQueueMicrotask("omp.microtask.probe", () => {});
	}
	batch.messages++;
	const data = { purpose, host, messages: batch.messages };
	const started = diagnosticEnter("omp.websocket.message", data);
	try {
		return callback();
	} finally {
		diagnosticExit("omp.websocket.message", started, data);
	}
}

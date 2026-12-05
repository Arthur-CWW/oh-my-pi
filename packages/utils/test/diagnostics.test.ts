import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { TempDir } from "../src/temp";

const phases = new URL("../src/loop-phase.ts", import.meta.url).href;
const diagnostics = new URL("../src/diagnostics.ts", import.meta.url).href;

interface Breadcrumb {
	ev: string;
	name: string;
	pid: number;
	ts: string;
	threadId: number;
	immediateTurn?: number;
	lastSpanExited?: string;
	count?: number;
	messages?: number;
	microtaskTurns?: number;
	durMs?: number;
	mainTick?: number;
	presentationCalls?: number;
}

function events(file: string): Breadcrumb[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
}

function launch(code: string, enabled: boolean, file: string, detail = false) {
	return Bun.spawn([process.execPath, "-e", code], {
		env: { ...process.env, OMP_DIAG: enabled ? "1" : "0", OMP_DIAG_FILE: file, OMP_DIAG_DETAIL: detail ? "1" : "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
}

describe("opt-in synchronous breadcrumbs", () => {
	it("gates per-entry ledger detail without losing synchronous phase attribution", async () => {
		using root = TempDir.createSync("@omp-diag-detail-");
		const code = `
			import { pushLoopPhase, popLoopPhase, currentLoopPhase } from ${JSON.stringify(phases)};
			pushLoopPhase("test.coarse");
			for (const label of ["ui.transcript-presentation", "ui.tool-describe", "ui.transcript-describe", "ui.tool-render"]) {
				pushLoopPhase(label);
				if (currentLoopPhase() !== label) throw new Error("lost attribution");
				popLoopPhase();
			}
			if (currentLoopPhase() !== "test.coarse") throw new Error("lost caller");
			popLoopPhase();
		`;
		for (const detail of [false, true]) {
			const file = root.join(detail ? "detail.jsonl" : "coarse.jsonl");
			expect(await launch(code, true, file, detail).exited).toBe(0);
			const recorded = events(file).filter(event => event.ev !== "heartbeat");
			expect(recorded.map(event => [event.ev, event.name])).toEqual(
				detail
					? [
							["enter", "omp.test.coarse"],
							["enter", "omp.ui.transcript-presentation"],
							["exit", "omp.ui.transcript-presentation"],
							["enter", "omp.ui.tool-describe"],
							["exit", "omp.ui.tool-describe"],
							["enter", "omp.ui.transcript-describe"],
							["exit", "omp.ui.transcript-describe"],
							["enter", "omp.ui.tool-render"],
							["exit", "omp.ui.tool-render"],
							["exit", "omp.test.coarse"],
						]
					: [
							["enter", "omp.test.coarse"],
							["exit", "omp.test.coarse"],
						],
			);
		}
	});

	it("does no diagnostic I/O with the flag off", async () => {
		using root = TempDir.createSync("@omp-diag-off-");
		const file = root.join("trace.jsonl");
		const child = launch(
			`
			import { pushLoopPhase, popLoopPhase } from ${JSON.stringify(phases)};
			import { diagnosticEnter, diagnosticExit, diagnosticRecord } from ${JSON.stringify(diagnostics)};
			pushLoopPhase("test.off"); popLoopPhase();
			const start = diagnosticEnter("omp.off"); diagnosticExit("omp.off", start);
			diagnosticRecord("omp.off", { bytes: 1 });
		`,
			false,
			file,
		);
		expect(await child.exited).toBe(0);
		expect(existsSync(file)).toBe(false);
	});

	it("leaves an unmatched enter while independent worker heartbeats continue through a permanent main-thread block", async () => {
		// This integration test must block a real JS thread: fake timers cannot
		// establish that another OS thread keeps writing while the main loop is stuck.
		using root = TempDir.createSync("@omp-diag-block-");
		const file = root.join("trace.jsonl");
		const child = launch(
			`
			import { pushLoopPhase } from ${JSON.stringify(phases)};
			pushLoopPhase("test.permanent-block");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
		`,
			true,
			file,
		);
		try {
			const deadline = performance.now() + 5000;
			while (events(file).filter(event => event.ev === "heartbeat").length < 2 && performance.now() < deadline) {
				await Bun.sleep(20);
			}
			const recorded = events(file);
			expect(
				recorded.filter(event => event.ev === "enter" && event.name === "omp.test.permanent-block"),
			).toHaveLength(1);
			expect(recorded.some(event => event.ev === "exit" && event.name === "omp.test.permanent-block")).toBe(false);
			const heartbeats = recorded.filter(event => event.ev === "heartbeat");
			expect(heartbeats.length).toBeGreaterThanOrEqual(2);
			expect(heartbeats.at(-1)?.mainTick).toBe(heartbeats[0]?.mainTick);
			expect(heartbeats.at(-1)?.ts).not.toBe(heartbeats[0]?.ts);
			expect(recorded.every(event => Number.isInteger(event.threadId))).toBe(true);
			expect(heartbeats.every(event => event.threadId > 0)).toBe(true);
			expect(recorded.find(event => event.ev === "enter")?.threadId).toBe(0);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	});

	it("reports advancing immediates with a stalled interval and the last exited span", async () => {
		using root = TempDir.createSync("@omp-diag-starvation-");
		const file = root.join("trace.jsonl");
		const child = launch(
			`
			// Suppress only this thread's interval. The independent worker still beats.
			// Dynamic import is required to install the timer shim before module initialization.
			globalThis.setInterval = () => ({ unref() {} });
			const { diagnosticEnter, diagnosticExit } = await import(${JSON.stringify(diagnostics)});
			const started = diagnosticEnter("omp.test.last");
			diagnosticExit("omp.test.last", started);
			// Real platform timers/worker scheduling are the integration behavior under test.
			await Bun.sleep(3200);
		`,
			true,
			file,
		);
		try {
			expect(await child.exited).toBe(0);
			const recorded = events(file);
			const starvation = recorded.find(event => event.ev === "starvation");
			expect(starvation?.name).toBe("omp.starvation");
			expect(starvation?.mainTick).toBe(0);
			expect(starvation?.immediateTurn).toBeGreaterThan(10);
			expect(starvation?.lastSpanExited).toBe("omp.test.last");
			expect(starvation?.threadId).toBe(0);
			expect(recorded.every(event => Number.isInteger(event.threadId))).toBe(true);
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	}, 6000);

	it("aggregates subagent enters once per second and closes WebSocket batches after microtask probes", async () => {
		using root = TempDir.createSync("@omp-diag-count-");
		const file = root.join("trace.jsonl");
		expect(
			await launch(
				`
			import { diagnosticEnter, diagnosticExit, diagnosticWebSocketMessage } from ${JSON.stringify(diagnostics)};
			for (let i = 0; i < 3; i++) {
				const start = diagnosticEnter("omp.subagent:Child");
				diagnosticExit("omp.subagent:Child", start);
				diagnosticWebSocketMessage("provider.test", "example.invalid", () => {});
			}
			// A real 1 s worker/main interval, not fake time, drives this integration record.
			await Bun.sleep(1200);
		`,
				true,
				file,
			).exited,
		).toBe(0);
		const recorded = events(file);
		expect(recorded.find(event => event.ev === "count" && event.name === "omp.subagent:Child")?.count).toBe(3);
		const batch = recorded.find(event => event.ev === "exit" && event.name === "omp.websocket.batch");
		expect(batch?.messages).toBe(3);
		expect(batch?.microtaskTurns).toBe(1);
		expect(recorded.filter(event => event.ev === "enter" && event.name === "omp.microtask.probe")).toHaveLength(1);
	});

	it("keeps main and heartbeat on the same rotated file while the main thread is blocked", async () => {
		// Real OS-thread timers are essential here; fake time cannot advance a
		// worker while the parent JS thread is inside Atomics.wait.
		using root = TempDir.createSync("@omp-diag-worker-rotation-");
		const file = root.join("trace.jsonl");
		const child = launch(
			`
			process.env.OMP_DIAG_MAX_BYTES = "1024";
			// This fixture must set the flag before first module evaluation.
			const { diagnosticEnter, diagnosticExit, diagnosticRecord } = await import(${JSON.stringify(diagnostics)});
			diagnosticRecord("test.pad", { value: "x".repeat(800) });
			const start = diagnosticEnter("test.rotate-block");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2400);
			diagnosticExit("test.rotate-block", start);
			await Bun.sleep(1200);
		`,
			true,
			file,
		);
		try {
			expect(await child.exited).toBe(0);
			const archived = events(`${file}.1`);
			expect(archived.some(event => event.ev === "enter" && event.name === "test.rotate-block")).toBe(true);
			expect(archived.some(event => event.ev === "exit" && event.name === "test.rotate-block")).toBe(false);
			const recorded = readdirSync(root.path())
				.filter(name => name.startsWith("trace.jsonl"))
				.flatMap(name => events(root.join(name)));
			expect(recorded.some(event => event.ev === "diag" && event.threadId > 0)).toBe(true);
			expect(recorded.filter(event => event.ev === "exit" && event.name === "test.rotate-block")).toHaveLength(1);
			const heartbeats = recorded.filter(event => event.ev === "heartbeat").sort((a, b) => a.ts.localeCompare(b.ts));
			expect(heartbeats.filter(event => event.mainTick === 0).length).toBeGreaterThanOrEqual(2);
			expect(heartbeats.at(-1)?.mainTick ?? 0).toBeGreaterThan(0);
		} finally {
			if (child.exitCode === null) {
				child.kill("SIGKILL");
				await child.exited;
			}
		}
	});

	it("counts per-entry calls without writing detail spans unless explicitly enabled", async () => {
		using root = TempDir.createSync("@omp-diag-detail-");
		const code = `
			import { pushLoopPhase, popLoopPhase } from ${JSON.stringify(phases)};
			pushLoopPhase("ui.native-frame");
			for (let i = 0; i < 100; i++) { pushLoopPhase("ui.transcript-presentation"); popLoopPhase(); }
			popLoopPhase();
		`;
		const coarseFile = root.join("coarse.jsonl");
		expect(await launch(code, true, coarseFile).exited).toBe(0);
		const coarse = events(coarseFile);
		expect(coarse.some(event => event.name === "omp.ui.transcript-presentation")).toBe(false);
		expect(coarse.find(event => event.name === "omp.detail-counts")?.presentationCalls).toBe(100);
		expect(coarse.filter(event => event.ev === "enter" && event.name === "omp.ui.native-frame")).toHaveLength(1);
		const detailFile = root.join("detail.jsonl");
		expect(await launch(code, true, detailFile, true).exited).toBe(0);
		expect(
			events(detailFile).filter(event => event.ev === "enter" && event.name === "omp.ui.transcript-presentation"),
		).toHaveLength(100);
	});

	it("records paired exits and durations without letting diagnostic failures escape", async () => {
		using root = TempDir.createSync("@omp-diag-pair-");
		const file = root.join("trace.jsonl");
		const code = `
			import { pushLoopPhase, popLoopPhase } from ${JSON.stringify(phases)};
			pushLoopPhase("test.outer");
			try { pushLoopPhase("test.inner"); try { throw new Error("expected"); } finally { popLoopPhase(); } } catch {}
			finally { popLoopPhase(); }
		`;
		expect(await launch(code, true, file).exited).toBe(0);
		const recorded = events(file).filter(event => event.ev !== "heartbeat");
		expect(recorded.map(event => [event.ev, event.name])).toEqual([
			["enter", "omp.test.outer"],
			["enter", "omp.test.inner"],
			["exit", "omp.test.inner"],
			["exit", "omp.test.outer"],
		]);
		for (const event of recorded.filter(event => event.ev === "exit")) expect(event.durMs).toBeGreaterThanOrEqual(0);
		// An existing directory cannot be opened as an append file.
		expect(await launch(code, true, root.path()).exited).toBe(0);
	});
});

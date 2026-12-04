import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { TempDir } from "../src/temp";

const phases = new URL("../src/loop-phase.ts", import.meta.url).href;
const diagnostics = new URL("../src/diagnostics.ts", import.meta.url).href;

interface Breadcrumb {
	ev: string;
	name: string;
	pid: number;
	ts: string;
	durMs?: number;
	mainTick?: number;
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
			for (const label of ["ui.transcript-presentation", "ui.tool-describe"]) {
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
			expect(recorded.map(event => [event.ev, event.name])).toEqual(detail ? [
				["enter", "omp.test.coarse"],
				["enter", "omp.ui.transcript-presentation"], ["exit", "omp.ui.transcript-presentation"],
				["enter", "omp.ui.tool-describe"], ["exit", "omp.ui.tool-describe"],
				["exit", "omp.test.coarse"],
			] : [["enter", "omp.test.coarse"], ["exit", "omp.test.coarse"]]);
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
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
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

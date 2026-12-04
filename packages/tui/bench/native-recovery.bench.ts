// Run: bun packages/tui/bench/native-recovery.bench.ts
import { NativeBackend } from "@oh-my-pi/pi-tui/native/backend";
import { card, md, node } from "@oh-my-pi/pi-tui/native/describe";
import { encodeTspJson, splitTspMessage, type TspHello } from "@oh-my-pi/pi-tui/native/encode";
import type { NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { settleNative } from "@oh-my-pi/pi-tui/native/settle";
import type { Component } from "@oh-my-pi/pi-tui/tui";
import { TSP_KINDS, type TspFrame } from "@oh-my-pi/pi-wire";
import { TspTestTerminal } from "../test/native/tsp-harness";

class Block implements Component {
	constructor(readonly content: NativeNode) {}
	describe(): NativeNode {
		return this.content;
	}
	render(): readonly string[] {
		return [];
	}
	getTranscriptBlockVersion(): number {
		return 0;
	}
}

const main = Array.from({ length: 500 }, (_, i) => {
	const block = new Block(
		card(
			{ collapsed: i % 2 === 0 },
			Array.from(
				{ length: 150 },
				(_, j) => new Block(md(`tool result ${i}/${j}\n${"brief output line; ".repeat(7)}日本語`)),
			),
		),
	);
	settleNative(block);
	return block;
});
const editor = new Block(node("editor", { text: "draft", cursor: 5 }));
const hello: TspHello = {
	r: "hello",
	v: 1,
	term: "tern",
	kinds: [...TSP_KINDS],
	features: ["adopt", "settle", "dock"],
	cols: 120,
	apc: 65_536,
	credits: 2,
};
const empty: ReadonlySet<Component> = new Set();
let backend: NativeBackend;
let start = 0;
let first = 0;
let longest = 0;
let queued = 0;
let idle: (() => void) | undefined;
let dirty = false;
let renderQueued = false;
let wire: string[] = [];
let currentSurface = "";

function measure(run: () => void): void {
	const at = performance.now();
	run();
	longest = Math.max(longest, performance.now() - at);
}

function next(run: () => void): void {
	queued++;
	setImmediate(() => {
		measure(run);
		if (--queued === 0) idle?.();
	});
}

function requestRecoveryRender(): void {
	if (renderQueued) return;
	renderQueued = true;
	next(() => {
		renderQueued = false;
		const scope = dirty ? undefined : empty;
		dirty = false;
		backend.render(scope);
	});
}

class Sink extends TspTestTerminal {
	override write(data: string): void {
		if (data.startsWith("\x1b_tsp;o")) {
			const open: { id: string } = JSON.parse(splitTspMessage(data)!.body);
			currentSurface = open.id;
		} else if (data.startsWith("\x1b_tsp;f")) {
			if (wire.length === 0) first = performance.now() - start;
			wire.push(data);
			// The envelope is at the beginning of the first APC chunk. Account for
			// render + actual encoding/write on the measured turn, not fake-terminal parsing.
			const match = /"sf":"(s:\d+)","s":(\d+),/.exec(data.slice(0, 120))!;
			next(() => backend.handleInput(encodeTspJson("e", { ev: "ack", sf: match[1], s: Number(match[2]) })));
		}
	}
}

const host = {
	terminal: new Sink({}),
	describeSurface: () => ({ main, dock: [editor] }),
	overlays: () => [],
	focused: () => editor,
	focusFromPointer: () => {},
	requestRender: () => {
		dirty = true;
		requestRecoveryRender();
	},
	requestRecoveryRender,
	requestComponentRender: requestRecoveryRender,
	appearanceChanged: () => {},
	motionChanged: () => {},
	invalidate: () => {},
};
backend = new NativeBackend(host, hello);

function stats(): { maxFrameOps: number; maxFrameBytes: number; totalOps: number } {
	let maxFrameOps = 0;
	let maxFrameBytes = 0;
	let totalOps = 0;
	for (const joined of wire) {
		const parts: string[] = [];
		for (let start = 0; start < joined.length;) {
			const end = joined.indexOf("\x1b\\", start) + 2;
			parts.push(splitTspMessage(joined.slice(start, end))!.body);
			start = end;
		}
		const body = parts.join("");
		const ops = (JSON.parse(body) as TspFrame).ops.length;
		maxFrameOps = Math.max(maxFrameOps, ops);
		maxFrameBytes = Math.max(maxFrameBytes, Buffer.byteLength(body));
		totalOps += ops;
	}
	return { maxFrameOps, maxFrameBytes, totalOps };
}

async function run(phase: string, trigger: () => void): Promise<void> {
	wire = [];
	first = 0;
	longest = 0;
	start = performance.now();
	measure(trigger);
	if (queued > 0) {
		const { promise, resolve } = Promise.withResolvers<void>();
		idle = resolve;
		await promise;
	}
	idle = undefined;
	const elapsed = performance.now() - start;
	console.log(
		JSON.stringify({
			phase,
			firstFrameMs: +first.toFixed(2),
			maxTurnMs: +longest.toFixed(2),
			elapsedMs: +elapsed.toFixed(2),
			frames: wire.length,
			...stats(),
		}),
	);
}

await run("initial", () => backend.start());
backend.stop();
await run("adopt", () => backend.resume(hello));
await run("resync", () => {
	backend.handleInput(encodeTspJson("e", { ev: "error", sf: currentSurface, msg: "unknown id benchmark" }));
});
backend.stop(false);

import { afterEach, describe, expect, it } from "bun:test";
import { card, md, node } from "@oh-my-pi/pi-tui/native/describe";
import type { NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { nativeComponentId } from "@oh-my-pi/pi-tui/native/reconcile";
import { RECOVERY_MAX_BYTES, RECOVERY_MAX_OPS } from "@oh-my-pi/pi-tui/native/recovery";
import { settleNative } from "@oh-my-pi/pi-tui/native/settle";
import { type Component, Container } from "@oh-my-pi/pi-tui/tui";
import type { TspFrame } from "@oh-my-pi/pi-wire";
import { TspHarness } from "./tsp-harness";

class Probe implements Component {
	#revision = 0;
	constructor(public current: NativeNode) {}
	render(): readonly string[] {
		return [];
	}
	describe(): NativeNode {
		return this.current;
	}
	getTranscriptBlockVersion(): number {
		return this.#revision;
	}
	change(node: NativeNode): void {
		this.current = node;
		this.#revision++;
	}
}

let harness: TspHarness | undefined;
afterEach(() => harness?.stop());

function transcript(): { group: Container; blocks: Probe[] } {
	const group = new Container();
	const blocks = Array.from({ length: 32 }, (_, i) => {
		const block = new Probe(
			card(
				{},
				Array.from({ length: 96 }, (_, j) => md(`${i}/${j} ${"🙂".repeat(40)}`)),
			),
		);
		if (i < 30) settleNative(block);
		group.addChild(block);
		return block;
	});
	return { group, blocks };
}

function ack(h: TspHarness): void {
	h.terminal.ackAll();
	h.flush();
}

function finish(h: TspHarness): void {
	for (let i = 0; i < 100; i++) {
		const sent = h.frames.length;
		ack(h);
		if (h.frames.length === sent) return;
	}
	throw new Error("recovery did not finish");
}

function expectBounded(frames: readonly TspFrame[]): void {
	expect(frames.length).toBeGreaterThan(1);
	for (const frame of frames) {
		expect(frame.ops.length).toBeLessThanOrEqual(RECOVERY_MAX_OPS);
		expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(RECOVERY_MAX_BYTES);
	}
}

describe("paced native surface recovery", () => {
	it("paints the focused dock and recent tail before walking an oversized nested transcript", async () => {
		const { group, blocks } = transcript();
		const composer = new Probe(node("editor", { text: "draft", cursor: 5 }));
		harness = await TspHarness.start(
			tui => {
				const provider = {
					renderFrame: () => ({ viewport: [] }),
					acknowledgeHistory: () => {},
					describeSurface: () => ({ main: [group], dock: [composer] }),
				};
				tui.setFrameProvider(provider);
				tui.setFocus(composer);
			},
			{ autoAck: false, credits: 1 },
		);
		const h = harness;
		const doc = h.terminal.docs.get(h.terminal.surface!)!;
		const editor = nativeComponentId(composer);
		const first = nativeComponentId(blocks[0]!);
		const last = nativeComponentId(blocks.at(-1)!);
		expect(h.frames).toHaveLength(1);
		expect(doc.focus).toBe(editor);
		expect(doc.has(`${last}.95`)).toBe(true);
		expect(doc.has(first)).toBe(false);

		composer.change(node("editor", { text: "draft updated", cursor: 13 }));
		h.tui.requestComponentRender(composer);
		h.flush();
		expect(h.frames).toHaveLength(1); // No backfill or editor update without a credit.
		ack(h);
		expect(doc.get(editor)?.p).toEqual({ text: "draft updated", cursor: 13 });
		expect(doc.has(first)).toBe(false);

		const pasted = `draft ${"🙂".repeat(28_000)} updated`;
		composer.change(node("editor", { text: pasted, cursor: pasted.length }));
		h.tui.requestComponentRender(composer);
		h.flush();
		ack(h);
		expect(doc.has(first)).toBe(false);
		blocks.at(-1)!.change(md("live changed during recovery"));
		await h.render();
		finish(h);
		expect(doc.get(editor)?.p).toEqual({ text: pasted, cursor: pasted.length });
		expect(doc.get(last)?.p).toEqual({ text: "live changed during recovery" });
		expect(doc.get(nativeComponentId(group))?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expect(doc.settled.has(first)).toBe(true);
		expectBounded(h.frames);
		expect(h.errors).toEqual([]);
	});

	it("pauses history without ACKs and reserves stalled probes for interactive work", async () => {
		const { group, blocks } = transcript();
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		harness = await TspHarness.start(
			tui => {
				const provider = {
					renderFrame: () => ({ viewport: [] }),
					acknowledgeHistory: () => {},
					describeSurface: () => ({ main: [group], dock: [editor] }),
				};
				tui.setFrameProvider(provider);
				tui.setFocus(editor);
			},
			{ autoAck: false, credits: 1 },
		);
		const h = harness;
		const doc = h.terminal.docs.get(h.terminal.surface!)!;
		const groupId = nativeComponentId(group);
		const draft = nativeComponentId(editor);
		const initialTail = doc.get(groupId);
		expect(h.frames).toHaveLength(1);
		expect(initialTail?.c?.length).toBeLessThan(blocks.length);

		h.stall(5000);
		await h.render(); // No-op unscoped render must not consume the available probe either.
		expect(h.frames).toHaveLength(1);
		editor.change(node("editor", { text: "/restart", cursor: 8 }));
		h.tui.requestComponentRender(editor);
		h.flush();
		expect(h.frames).toHaveLength(2);
		expect(doc.get(draft)?.p).toEqual({ text: "/restart", cursor: 8 });
		expect(doc.get(groupId)).toEqual(initialTail);

		const field = new Probe(node("input", { text: "search", cursor: 6 }));
		h.tui.showOverlay(field);
		h.tui.setFocus(field);
		await h.render();
		h.stall(499);
		expect(h.frames).toHaveLength(2);
		h.stall(1);
		expect(h.frames).toHaveLength(3);
		expect(doc.focus).toBe(nativeComponentId(field));
		expect(doc.get("layer")?.c?.[0]?.c?.[0]?.id).toBe(nativeComponentId(field));
		h.stall(5000);
		expect(h.frames).toHaveLength(3);
		expect(doc.get(groupId)).toEqual(initialTail);

		ack(h);
		expect(h.frames).toHaveLength(4);
		finish(h);
		expect(doc.get(groupId)?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expect(h.errors).toEqual([]);
	});

	it("rebuilds adopted IDs and pauses backfill under a /tree-like screen", async () => {
		const { group, blocks } = transcript();
		harness = await TspHarness.start(tui => tui.addChild(group), { autoAck: false, credits: 1 });
		const h = harness;
		finish(h);
		const sf = h.terminal.surface!;
		const doc = h.terminal.docs.get(sf)!;
		const first = nativeComponentId(blocks[0]!);
		const last = nativeComponentId(blocks.at(-1)!);
		h.tui.stop();
		h.flush();
		expect(
			doc.applyFrame({
				sf,
				s: 999,
				ops: [
					["del", first],
					["del", last],
				],
			}),
		).toEqual([]);
		const start = h.frames.length;
		h.tui.start();
		h.flush();
		expect(h.terminal.surface).toBe(sf);
		expect(h.frames[start]?.ops[0]).toEqual(["del", "main"]);
		expect(doc.has(last)).toBe(true);
		expect(doc.has(first)).toBe(false);

		const overlay = h.tui.showOverlay(new Probe(md("tree")), { fullscreen: true });
		h.flush();
		const screen = h.terminal.surface!;
		expect(screen).not.toBe(sf);
		ack(h);
		expect(doc.has(first)).toBe(false);
		overlay.hide();
		h.flush();
		finish(h);
		expect(h.terminal.surface).toBe(sf);
		expect(h.terminal.docs.get(sf)).toBe(doc);
		expect(doc.get(nativeComponentId(group))?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expectBounded(h.frames.slice(start).filter(frame => frame.sf === sf));
		blocks[0]!.change(md("settled block edited"));
		await h.render();
		expect(doc.get(first)?.p).toEqual({ text: "settled block edited" });
		expect(h.errors).toEqual([]);
	});

	it("discards outstanding recovery work on resync and on failed adoption", async () => {
		const { group, blocks } = transcript();
		harness = await TspHarness.start(tui => tui.addChild(group), { autoAck: false, credits: 1 });
		const h = harness;
		const original = h.terminal.surface!;
		const start = h.frames.length;
		h.event({ ev: "error", sf: original, msg: "unknown id child" });
		const fresh = h.terminal.surface!;
		expect(fresh).not.toBe(original);
		expect(h.frames.slice(start).every(frame => frame.sf === fresh)).toBe(true);
		finish(h);
		expectBounded(h.frames.slice(start));

		h.tui.stop();
		h.flush();
		h.terminal.docs.delete(fresh);
		h.tui.start();
		h.flush();
		const replacement = h.terminal.surface!;
		expect(replacement).not.toBe(fresh);
		const replacementStart = h.frames.findIndex(frame => frame.sf === replacement);
		finish(h);
		expect(h.frames.slice(replacementStart).every(frame => frame.sf === replacement)).toBe(true);
		expect(h.byId(nativeComponentId(group))?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expectBounded(h.frames.slice(replacementStart));
		expect(h.errors).toEqual([]);
	});

	it("does not prepend against a sibling evicted during backfill", async () => {
		const { group, blocks } = transcript();
		harness = await TspHarness.start(tui => tui.addChild(group), { autoAck: false, credits: 1 });
		const h = harness;
		const sf = h.terminal.surface!;
		const doc = h.terminal.docs.get(sf)!;
		const groupId = nativeComponentId(group);
		const evicted = doc.get(groupId)!.c![0]!.id;
		expect(doc.applyFrame({ sf, s: 999, ops: [["del", evicted]] })).toEqual([]);
		h.event({ ev: "gone", sf, ids: [evicted] });
		finish(h);
		expect(doc.get(groupId)?.c?.map(child => child.id)).toEqual(
			blocks.map(nativeComponentId).filter(id => id !== evicted),
		);
		expectBounded(h.frames);
		expect(h.errors).toEqual([]);
	});

	it("paces history committed after startup prepaint", async () => {
		harness = await TspHarness.start(undefined, { autoAck: false, credits: 1 });
		const h = harness;
		const original = h.terminal.surface!;
		const start = h.frames.length;
		const { group, blocks } = transcript();
		h.tui.addChild(group);
		h.tui.requestRender(false, { hydrateNativeMain: true });
		h.flush();
		expect(h.terminal.surface).not.toBe(original);
		expect(h.frames).toHaveLength(start + 1);
		expect(h.byId(nativeComponentId(blocks[0]!))).toBeUndefined();
		finish(h);
		expectBounded(h.frames.slice(start));
		expect(h.byId(nativeComponentId(group))?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expect(h.errors).toEqual([]);
	});

	it("preserves long Unicode text and isolates indivisible oversized props", async () => {
		const text = `${"x".repeat(4095)}🙂${"日本語\n\x1b".repeat(20_000)}`;
		const editor = new Probe(node("editor", { text, cursor: text.length, anchor: 2 }));
		const atomic = new Probe(node("rows", { cols: 80, lines: ["z".repeat(RECOVERY_MAX_BYTES + 1)] }));
		harness = await TspHarness.start(tui => {
			tui.addChild(editor);
			tui.addChild(atomic);
			tui.setFocus(editor);
		});
		const h = harness;
		const id = nativeComponentId(editor);
		expect(h.byId(id)?.p).toEqual({ text, cursor: text.length, anchor: 2 });
		expect(h.byId(nativeComponentId(atomic))?.p).toEqual(atomic.current.p);
		const oversized = h.frames.filter(frame => Buffer.byteLength(JSON.stringify(frame)) > RECOVERY_MAX_BYTES);
		expect(oversized).toHaveLength(1);
		expect(oversized[0]?.ops).toHaveLength(1);
		expect(oversized[0]?.ops[0]?.[1]).toBe(nativeComponentId(atomic));
		expectBounded(h.frames.filter(frame => !oversized.includes(frame)));
		expect(h.errors).toEqual([]);
	});

	/** Many small settled blocks, as a replayed session transcript mounts them. */
	function replayed(count: number): Probe[] {
		return Array.from({ length: count }, (_, i) => {
			const block = new Probe(card({}, [md(`message ${i} ${"word ".repeat(40)}`)]));
			settleNative(block);
			return block;
		});
	}

	it("rebuilds a warm surface through paced recovery when a replay mounts thousands of blocks", async () => {
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		const intro = new Probe(md("before replay"));
		harness = await TspHarness.start(
			tui => {
				tui.addChild(intro);
				tui.addChild(editor);
				tui.setFocus(editor);
			},
			{ autoAck: false, credits: 1 },
		);
		const h = harness;
		finish(h);
		const original = h.terminal.surface!;
		const start = h.frames.length;
		const blocks = replayed(3_600);
		h.tui.clear();
		for (const block of blocks) h.tui.addChild(block);
		h.tui.addChild(editor);
		await h.render();
		// One bounded frame on a fresh surface, not a synchronous 3,600-block add.
		expect(h.terminal.surface).not.toBe(original);
		expect(h.frames.length - start).toBe(1);
		expect(h.byId(nativeComponentId(blocks[0]!))).toBeUndefined();
		finish(h);
		const doc = h.terminal.docs.get(h.terminal.surface!)!;
		expect(doc.get("main")?.c?.map(child => child.id)).toEqual([...blocks, editor].map(nativeComponentId));
		expect(doc.focus).toBe(nativeComponentId(editor));
		expect(doc.settled.has(nativeComponentId(blocks[0]!))).toBe(true);
		expectBounded(h.frames.slice(start));
		expect(h.errors).toEqual([]);
	});

	it("rebuilds when the blocks mount nested under one transcript component", async () => {
		const group = new Container();
		harness = await TspHarness.start(tui => tui.addChild(group), { autoAck: false, credits: 1 });
		const h = harness;
		finish(h);
		const original = h.terminal.surface!;
		const blocks = replayed(500);
		for (const block of blocks) group.addChild(block);
		await h.render();
		expect(h.terminal.surface).not.toBe(original);
		finish(h);
		expect(h.byId(nativeComponentId(group))?.c?.map(child => child.id)).toEqual(blocks.map(nativeComponentId));
		expect(h.errors).toEqual([]);
	});

	it("keeps streaming additions as ordinary diffs on the same surface", async () => {
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		const history = replayed(400);
		harness = await TspHarness.start(tui => {
			for (const block of history) tui.addChild(block);
			tui.addChild(editor);
		});
		const h = harness;
		const original = h.terminal.surface!;
		const added = replayed(8);
		h.tui.removeChild(editor);
		for (const block of added) h.tui.addChild(block);
		h.tui.addChild(editor);
		await h.render();
		expect(h.terminal.surface).toBe(original);
		expect(h.byId("main")?.c?.map(child => child.id)).toEqual([...history, ...added, editor].map(nativeComponentId));
		expect(h.errors).toEqual([]);
	});

	it("keeps main backfill to one frame in flight even with higher credits, and stops older backfill cleanly on main eviction", async () => {
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		const blocks = replayed(300);
		harness = await TspHarness.start(
			tui => {
				for (const block of blocks) tui.addChild(block);
				tui.addChild(editor);
				tui.setFocus(editor);
			},
			{ autoAck: false, credits: 4 },
		);
		const h = harness;
		const sf = h.terminal.surface!;
		const doc = h.terminal.docs.get(sf)!;
		// Even with credits=4, older main backfill must not pipeline ahead of an unacked backfill frame.
		const initialFrames = h.frames.length;
		h.flush();
		expect(h.frames.length).toBe(initialFrames);
		ack(h);
		const afterOneAck = h.frames.length;
		expect(afterOneAck).toBe(initialFrames + 1);
		h.flush();
		expect(h.frames.length).toBe(afterOneAck);

		// Simulate Tern evicting the oldest mounted direct child of `main` once scrollback fills.
		const mountedMain = doc.get("main")!.c!.map(child => child.id);
		const evicted = mountedMain[0]!;
		expect(doc.applyFrame({ sf, s: 9999, ops: [["del", evicted]] })).toEqual([]);
		h.event({ ev: "gone", sf, ids: [evicted] });
		finish(h);

		// Recovery completed on the SAME surface (no resync), older blocks were not churned, and newest blocks stay intact.
		expect(h.terminal.surface).toBe(sf);
		expect(doc.has(nativeComponentId(blocks[0]!))).toBe(false);
		expect(doc.has(nativeComponentId(blocks[blocks.length - 1]!))).toBe(true);
		expect(h.errors).toEqual([]);

		// Subsequent normal diffs must NOT attempt to re-mount the skipped older blocks or trigger a rebuild.
		const framesBeforeDiff = h.frames.length;
		editor.change(node("editor", { text: "still responsive", cursor: 16 }));
		h.tui.requestRender();
		h.flush();
		expect(h.terminal.surface).toBe(sf);
		expect(h.frames.length).toBe(framesBeforeDiff + 1);
		expect(doc.get(nativeComponentId(editor))?.p).toEqual({ text: "still responsive", cursor: 16 });
	});

	it("stops older main backfill in place on '<id> is not a child of main' error instead of resyncing in a loop", async () => {
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		const blocks = replayed(300);
		harness = await TspHarness.start(
			tui => {
				for (const block of blocks) tui.addChild(block);
				tui.addChild(editor);
				tui.setFocus(editor);
			},
			{ autoAck: false, credits: 4 },
		);
		const h = harness;
		const sf = h.terminal.surface!;
		const doc = h.terminal.docs.get(sf)!;
		ack(h);
		const rejectedSeq = h.frames.at(-1)!.s;
		const missingId = doc.get("main")!.c![0]!.id;

		// Simulate Tern rejecting an older main prepend frame because its anchor was already evicted.
		h.event({ ev: "error", sf, s: rejectedSeq, op: 0, msg: `${missingId} is not a child of main` });
		h.flush();
		finish(h);

		// Surface stays intact (zero resyncs), recovery finishes cleanly, and typing continues without errors.
		expect(h.terminal.surface).toBe(sf);
		expect(doc.has(nativeComponentId(blocks[blocks.length - 1]!))).toBe(true);
		expect(doc.has(nativeComponentId(blocks[0]!))).toBe(false);
		editor.change(node("editor", { text: "after eviction error", cursor: 20 }));
		h.tui.requestRender();
		h.flush();
		expect(h.terminal.surface).toBe(sf);
		expect(doc.get(nativeComponentId(editor))?.p).toEqual({ text: "after eviction error", cursor: 20 });
	});

	it("does not reset the consecutive resync cap on an in-recovery ack", async () => {
		const editor = new Probe(node("editor", { text: "", cursor: 0 }));
		const blocks = replayed(600);
		harness = await TspHarness.start(
			tui => {
				for (const block of blocks) tui.addChild(block);
				tui.addChild(editor);
			},
			{ autoAck: false, credits: 1 },
		);
		const h = harness;
		const surfaces = new Set<string>([h.terminal.surface!]);
		for (let i = 0; i < 10; i++) {
			// Advance time past cooldown, ack one recovery frame, then inject an unrelated structural error mid-recovery.
			ack(h);
			h.flush(2_500);
			h.event({ ev: "error", sf: h.terminal.surface!, msg: "unknown id bogus" });
			h.flush();
			surfaces.add(h.terminal.surface!);
		}
		// Must cap at initial surface + MAX_CONSECUTIVE_RESYNCS (5), never looping forever.
		expect(surfaces.size).toBe(6);
	});
});

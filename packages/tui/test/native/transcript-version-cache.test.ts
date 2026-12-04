import { beforeAll, describe, expect, it } from "bun:test";
import { TranscriptContainer } from "../../src/chrome/transcript-container";
import { FramedMessageComponent } from "../../src/chrome/message-frame";
import { CustomMessageComponent } from "../../src/chat/custom-message";
import { PresentedBlock } from "../../src/chat/transcript-presentation";
import { TspDocument } from "../../src/native/apply";
import { col, text } from "../../src/native/describe";
import type { DescribeContext, NativeNode } from "../../src/native/node";
import { Reconciler } from "../../src/native/reconcile";
import { settleNative } from "../../src/native/settle";
import { initTheme } from "../../src/theme";
import type { Component } from "../../src/tui";

const cx: DescribeContext = { cols: 100, dark: true, reduceMotion: true, supports: () => true, feature: () => true };
beforeAll(async () => {
	await initTheme(false);
});

class Block implements Component {
	version = 0;
	describes = 0;
	metadataReads = 0;
	compact = true;
	trailers: readonly Component[] = [];
	node: NativeNode;
	constructor(label: string) {
		this.node = text(label);
	}
	render(): readonly string[] {
		return [];
	}
	describe(): NativeNode {
		this.describes++;
		return this.node;
	}
	getTranscriptBlockVersion(): number {
		return this.version;
	}
	isTranscriptBlockFinalized(): boolean {
		return true;
	}
	isTranscriptBlockCompact(): boolean {
		this.metadataReads++;
		return this.compact;
	}
	nativeTrailers(): readonly Component[] {
		return this.trailers;
	}
	setText(label: string): void {
		this.node = text(label);
		this.version++;
	}
}

describe("versioned native transcript history", () => {
	it("describes only the dirty tail while retaining settled history and identical output", () => {
		const transcript = new TranscriptContainer();
		const history = Array.from({ length: 1000 }, (_, i) => new Block(`history ${i}`));
		for (const block of history) transcript.addChild(block);
		const reconciler = new Reconciler("s:version");
		const document = new TspDocument("s:version");
		let frame = 0;
		const paint = () => {
			const regions = { main: transcript.nativeBlocks(cx), dock: [], layer: [] };
			expect(document.applyFrame({ sf: "s:version", s: ++frame, ops: reconciler.reconcile(regions, cx) })).toEqual(
				[],
			);
			return regions;
		};
		paint();
		const tail = new Block("tail 0");
		transcript.addChild(tail);
		paint();
		for (let i = 1; i <= 20; i++) {
			tail.setText(`tail ${i}`);
			paint();
		}
		expect(history.every(block => block.describes === 1 && block.metadataReads === 1)).toBe(true);
		expect(tail.describes).toBe(21);
		// A late edit to an old entry is not lost merely because it was settled/off-screen.
		history[3]!.setText("late historical result");
		const regions = paint();
		expect(history[3]!.describes).toBe(2);
		expect(history[4]!.describes).toBe(1);
		const fresh = new TspDocument("s:version");
		expect(
			fresh.applyFrame({ sf: "s:version", s: 1, ops: new Reconciler("s:version").reconcile(regions, cx) }),
		).toEqual([]);
		expect(document.snapshot()).toEqual(fresh.snapshot());
	});

	it("reuses explicit metadata revisions before finalization, including parked jobs", () => {
		const transcript = new TranscriptContainer();
		const active = new Block("pending");
		active.isTranscriptBlockFinalized = () => false;
		transcript.addChild(active);
		for (let i = 0; i < 4; i++) transcript.nativeBlocks(cx);
		expect(active.metadataReads).toBe(1);
		active.compact = false;
		active.version++;
		transcript.nativeBlocks(cx);
		expect(active.metadataReads).toBe(2);
	});

	it("invalidates compact runs and trailers after a version change, and context after resize", () => {
		const transcript = new TranscriptContainer();
		const first = new Block("first");
		const second = new Block("second");
		transcript.addChild(first);
		transcript.addChild(second);
		const context = { ...cx };
		const initial = transcript.nativeBlocks(context);
		expect(initial).toHaveLength(1);
		second.compact = false;
		second.version++;
		expect(transcript.nativeBlocks(context)).toHaveLength(2);
		const trailer = new Block("late notice");
		second.trailers = [trailer];
		second.version++;
		expect(transcript.nativeBlocks(context)).toContain(trailer);
		const reads = first.metadataReads;
		context.cols--;
		transcript.nativeBlocks(context);
		expect(first.metadataReads).toBe(reads + 1);
		context.hour12 = true;
		transcript.nativeBlocks(context);
		expect(first.metadataReads).toBe(reads + 2);
	});

	it("continues visiting unversioned child boundaries under an unchanged settled parent", () => {
		let value = "old";
		let calls = 0;
		const child: Component = {
			render: () => [],
			describe: () => {
				calls++;
				return text(value);
			},
		};
		const parent = new Block("parent");
		parent.node = col([child]);
		settleNative(parent);
		const reconciler = new Reconciler("s:children");
		const regions = { main: [parent], dock: [], layer: [] };
		reconciler.reconcile(regions, cx);
		value = "new";
		const ops = reconciler.reconcile(regions, cx);
		expect(parent.describes).toBe(1);
		expect(calls).toBe(2);
		expect(ops.some(op => op[0] === "text" || op[0] === "set")).toBe(true);
	});

	it("version-controls wrapped custom messages and propagates expansion/invalidation", () => {
		const message = { role: "custom" as const, customType: "example", content: "body", display: true, timestamp: 0 };
		const inner = new CustomMessageComponent(message);
		const wrapper = new PresentedBlock(inner, { type: "message", id: "entry", message });
		const version = wrapper.getTranscriptBlockVersion();
		expect(version).toBeNumber();
		wrapper.setExpanded(true);
		expect(wrapper.getTranscriptBlockVersion()).toBeGreaterThan(version!);
		const expanded = wrapper.getTranscriptBlockVersion();
		wrapper.invalidate();
		expect(wrapper.getTranscriptBlockVersion()).toBeGreaterThan(expanded!);
	});

	it("caches framed presentation without freezing an unversioned renderer body", () => {
		let value = "before";
		let calls = 0;
		const child: Component = {
			render: () => [],
			describe: () => {
				calls++;
				return text(value);
			},
		};
		const message = { role: "custom" as const, customType: "mutable", content: "body", display: true, timestamp: 0 };
		const inner = new FramedMessageComponent({ message, role: "test", customRenderer: () => child });
		const wrapper = new PresentedBlock(inner, { type: "message", id: "entry", message });
		const version = wrapper.getTranscriptBlockVersion();
		expect(version).toBeNumber();
		settleNative(wrapper);
		settleNative(inner);
		const reconciler = new Reconciler("s:mutable");
		const regions = { main: [wrapper], dock: [], layer: [] };
		reconciler.reconcile(regions, cx);
		value = "after";
		const ops = reconciler.reconcile(regions, cx);
		expect(wrapper.getTranscriptBlockVersion()).toBe(version);
		expect(calls).toBe(2);
		expect(JSON.stringify(ops)).toContain("after");
	});

	it("opts out when an unversioned renderer controls compactness", () => {
		let compact = false;
		const child = { render: () => [], describe: () => text("body"), isTranscriptBlockCompact: () => compact };
		const message = { role: "custom" as const, customType: "mutable", content: "body", display: true, timestamp: 0 };
		const inner = new FramedMessageComponent({ message, role: "test", customRenderer: () => child });
		const wrapper = new PresentedBlock(inner, { type: "message", id: "entry", message });
		expect(inner.getTranscriptBlockVersion()).toBeUndefined();
		expect(wrapper.getTranscriptBlockVersion()).toBeUndefined();
		const transcript = new TranscriptContainer();
		transcript.addChild(wrapper);
		transcript.addChild(new Block("neighbor"));
		expect(transcript.nativeBlocks(cx)).toHaveLength(2);
		compact = true;
		expect(transcript.nativeBlocks(cx)).toHaveLength(1);
	});
});

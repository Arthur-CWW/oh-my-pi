import { afterEach, describe, expect, it } from "bun:test";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { setTranscriptPresenters, TranscriptPresentationState } from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import { text } from "@oh-my-pi/pi-tui/native/describe";
import type { DescribeContext } from "@oh-my-pi/pi-tui/native/node";
import { Reconciler } from "@oh-my-pi/pi-tui/native/reconcile";
import {
	currentLoopPhase,
	pushLoopPhase,
	popLoopPhase,
	resetLoopPhaseWindow,
	takeLoopPhaseAttribution,
} from "@oh-my-pi/pi-utils/loop-phase";

const cx: DescribeContext = { cols: 80, dark: true, reduceMotion: true, supports: () => true, feature: () => true };

afterEach(() => {
	setTranscriptPresenters([]);
	resetLoopPhaseWindow();
	while (currentLoopPhase() !== undefined) popLoopPhase();
});

describe("synchronous render phase attribution", () => {
	it("attributes native block collection without changing its identity or output", () => {
		let now = 0;
		const transcript = new TranscriptContainer();
		const child = {
			render: () => ["kept"],
			nativeTrailers: () => {
				expect(currentLoopPhase()).toBe("ui.transcript-native-blocks");
				now += 500;
				return [];
			},
		};
		transcript.addChild(child);
		resetLoopPhaseWindow(0, () => now);
		const blocks = transcript.nativeBlocks(cx);
		expect(blocks).toEqual([child]);
		expect(takeLoopPhaseAttribution(now)).toEqual({ label: "ui.transcript-native-blocks", ms: 500 });
		expect(transcript.nativeBlocks(cx)).toBe(blocks);
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("restores the caller phase after a rendering exception", () => {
		const transcript = new TranscriptContainer();
		transcript.addChild({
			render: () => {
				expect(currentLoopPhase()).toBe("ui.transcript-render");
				throw new Error("render failed");
			},
		});
		pushLoopPhase("caller");
		expect(() => transcript.render(80)).toThrow("render failed");
		expect(currentLoopPhase()).toBe("caller");
		popLoopPhase();
	});

	it("names reconciliation and restores the stack when describe throws", () => {
		const reconciler = new Reconciler("s:phase");
		const child = {
			render: () => [],
			describe: () => {
				expect(currentLoopPhase()).toBe("ui.native-reconcile");
				throw new Error("describe failed");
			},
		};
		expect(() => reconciler.reconcile({ main: [child], dock: [], layer: [] }, cx)).toThrow("describe failed");
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("keeps presentation caching and invalidation while attributing presenter time", () => {
		let now = 0;
		let calls = 0;
		setTranscriptPresenters([
			() => {
				expect(currentLoopPhase()).toBe("ui.transcript-presentation");
				calls++;
				now += 500;
				return "compact";
			},
		]);
		const presentation = new TranscriptPresentationState(
			() => ({
				type: "message",
				id: "entry",
				message: { role: "custom", customType: "probe", content: "hello", display: true, timestamp: 0 },
			}),
			() => false,
		);
		resetLoopPhaseWindow(0, () => now);
		const shown = presentation.shown;
		expect(shown.mode).toBe("compact");
		expect(presentation.shown).toBe(shown);
		expect(calls).toBe(1);
		expect(takeLoopPhaseAttribution(now)).toEqual({ label: "ui.transcript-presentation", ms: 500 });
		presentation.markStale();
		expect(presentation.shown).toBe(shown);
		expect(calls).toBe(2);
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("leaves native wire output unchanged for an unchanged frame", () => {
		const reconciler = new Reconciler("s:phase");
		const child = { render: () => [], describe: () => text("kept") };
		const regions = { main: [child], dock: [], layer: [] };
		expect(reconciler.reconcile(regions, cx).length).toBeGreaterThan(0);
		expect(reconciler.reconcile(regions, cx)).toEqual([]);
		expect(currentLoopPhase()).toBeUndefined();
	});
});

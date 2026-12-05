import { afterEach, describe, expect, it } from "bun:test";
import { type LogEvent, registerLogSink } from "@oh-my-pi/pi-utils/logger";
import { Editor } from "@oh-my-pi/pi-tui/components/editor";
import { card, md, node } from "@oh-my-pi/pi-tui/native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "@oh-my-pi/pi-tui/native/node";
import { nativeComponentId } from "@oh-my-pi/pi-tui/native/reconcile";
import { settleNative } from "@oh-my-pi/pi-tui/native/settle";
import { isNativeRendering, onNativeRenderingChange } from "@oh-my-pi/pi-tui/native/state";
import { type Component, Container } from "@oh-my-pi/pi-tui/tui";
import type { TspOp } from "@oh-my-pi/pi-wire";
import { defaultEditorTheme } from "../test-themes";
import { ManualScheduler, TspHarness, TspTestTerminal } from "./tsp-harness";

class Probe implements Component {
	current: NativeNode;
	events: NativeUiEvent[] = [];
	constructor(current: NativeNode) {
		this.current = current;
	}
	render(): readonly string[] {
		return ["probe rows"];
	}
	describe(): NativeNode {
		return this.current;
	}
	handleNativeEvent(event: NativeUiEvent): void {
		this.events.push(event);
	}
}

let harness: TspHarness | undefined;
afterEach(() => {
	harness?.stop();
	harness = undefined;
});

const opsOf = (h: TspHarness, from: number): TspOp[] => h.frames.slice(from).flatMap(frame => frame.ops);

describe("native backend", () => {
	it("keeps at most `credits` frames unacknowledged and coalesces changes made while blocked", async () => {
		const stream = new Probe(md("", { stream: true }));
		harness = await TspHarness.start(tui => tui.addChild(stream), { credits: 2, autoAck: false });
		const h = harness;
		const id = nativeComponentId(stream);
		let text = "";
		for (const token of ["one", " two", " three", " four", " five"]) {
			text += token;
			stream.current = md(text, { stream: true });
			await h.render();
		}
		expect(h.frames.length).toBe(2);
		const sent = h.frames.length;

		h.terminal.ackAll();
		h.flush();
		expect(opsOf(h, sent)).toEqual([["text", id, "append", " two three four five"]]);
		expect(h.byId(id)?.p).toEqual({ text: "one two three four five", stream: true });
		expect(h.errors).toEqual([]);
	});

	it("renders a credit-blocked change once the oldest frame stalls, without any ack", async () => {
		const stream = new Probe(md("one", { stream: true }));
		harness = await TspHarness.start(tui => tui.addChild(stream), { credits: 2, autoAck: false });
		const h = harness;
		const id = nativeComponentId(stream);
		stream.current = md("one two", { stream: true });
		await h.render();
		stream.current = md("one two three", { stream: true });
		await h.render();
		const sent = h.frames.length;

		h.stall(249);
		expect(h.frames.length).toBe(sent);
		h.stall(1);
		expect(h.frames.length).toBe(sent + 1);
		expect(h.byId(id)?.p).toEqual({ text: "one two three", stream: true });
	});

	it("warns once for a stall that spans several credit resets, then logs how long it lasted when acks return", async () => {
		const stream = new Probe(md("", { stream: true }));
		harness = await TspHarness.start(tui => tui.addChild(stream), { credits: 2, autoAck: false });
		const h = harness;
		const logged: LogEvent[] = [];
		const unregister = registerLogSink(event => {
			if (event.message.startsWith("TSP: terminal")) logged.push(event);
		});
		try {
			let text = "";
			const stalls = 4;
			for (let stall = 0; stall < stalls; stall++) {
				for (let frame = 0; frame < 2; frame++) {
					text += ` ${stall}.${frame}`;
					stream.current = md(text, { stream: true });
					await h.render();
				}
				h.stall(250 * 2 ** stall);
			}
			h.terminal.ackAll();
			h.flush();
		} finally {
			unregister();
		}
		expect(logged.map(event => event.level)).toEqual(["warn", "debug"]);
		expect(logged[0]?.message).toContain("stopped acknowledging");
		expect(logged[1]?.context).toMatchObject({ stalledMs: 3750, resets: 4 });
	});

	it("coalesces changes to one probe per backoff interval without acknowledging frames", async () => {
		const stream = new Probe(md("start"));
		harness = await TspHarness.start(tui => tui.addChild(stream), { credits: 2, autoAck: false });
		const h = harness;
		for (const [round, delay] of [250, 500, 1000, 2000, 2000].entries()) {
			for (let i = 0; i < 20; i++) {
				stream.current = md(`${round}-${i}`);
				await h.render();
			}
			const sent = h.frames.length;
			h.stall(delay - 1);
			expect(h.frames.length).toBe(sent);
			h.stall(1);
			expect(h.frames.length).toBe(sent + 1);
			expect(h.byId(nativeComponentId(stream))?.p).toEqual({ text: `${round}-19` });
		}
	});

	it("keeps a screen stall timer when a late inline acknowledgement arrives", async () => {
		const inline = new Probe(md("inline"));
		const screen = new Probe(md("one"));
		harness = await TspHarness.start(tui => tui.addChild(inline), { credits: 2, autoAck: false });
		const h = harness;
		const inlineId = h.terminal.surface!;
		h.tui.showOverlay(screen, { fullscreen: true });
		await h.render();
		const screenId = h.terminal.surface!;
		screen.current = md("two");
		await h.render();
		screen.current = md("three");
		await h.render();
		const sent = h.frames.length;
		h.event({ ev: "ack", sf: inlineId, s: 1 });
		h.stall(250);
		expect(h.frames.length).toBe(sent + 1);
		expect(h.frames.at(-1)?.sf).toBe(screenId);
		expect(h.byId(nativeComponentId(screen))?.p).toEqual({ text: "three" });
	});

	it("routes pointer events to the component that described the node, with its keypath and item key", async () => {
		const other = new Probe(node("text", { text: "other" }));
		const target = new Probe(
			card({ collapsible: true, collapsed: true }, [
				{
					...node("list", { selected: "b" }, [
						{ ...node("item", { label: "A" }), key: "a" },
						{ ...node("item", { label: "B" }), key: "b" },
					]),
					key: "body",
				},
			]),
		);
		harness = await TspHarness.start(tui => {
			tui.addChild(other);
			tui.addChild(target);
		});
		const h = harness;
		const base = nativeComponentId(target);
		// The list's selection is sent as the wire id of the item with that key.
		expect(h.byId(`${base}.body`)?.p).toEqual({ selected: `${base}.body/b` });

		h.event({ ev: "toggle", sf: h.terminal.surface!, id: base, collapsed: false });
		h.event({ ev: "select", sf: h.terminal.surface!, id: `${base}.body`, item: `${base}.body/a` });
		h.event({ ev: "action", sf: h.terminal.surface!, id: `${base}.body/b`, act: "copy-path", mods: ["shift"] });
		expect(target.events).toEqual([
			{ type: "toggle", key: "", collapsed: false },
			{ type: "select", key: "body", item: "a" },
			{ type: "action", key: "body/b", act: "copy-path", mods: ["shift"] },
		]);
		expect(other.events).toEqual([]);
	});

	it("falls back to the row renderer when the terminal never answers hello", async () => {
		const text = new Probe(node("text", { text: "unused" }));
		harness = await TspHarness.start(tui => tui.addChild(text), { reply: false });
		expect(harness.frames).toEqual([]);
		expect(harness.terminal.surface).toBeUndefined();
		expect(isNativeRendering()).toBe(false);
		expect(harness.terminal.rowBytes).toContain("probe rows");
	});

	it("applies a change to a settled block deep in main as targeted ops", async () => {
		const block = new Probe(card({ status: "running", collapsed: true }, [md("done?")]));
		const inner = new Container();
		inner.addChild(block);
		const outer = new Container();
		outer.addChild(inner);
		settleNative(block);
		harness = await TspHarness.start(tui => tui.addChild(outer));
		const h = harness;
		const id = nativeComponentId(block);
		expect(h.frames.flatMap(frame => frame.ops)).toContainEqual(["settle", id]);
		const sent = h.frames.length;

		block.current = card({ status: "done", collapsed: false }, [md("done.")]);
		await h.render();
		expect(h.errors).toEqual([]);
		expect(opsOf(h, sent)).toContainEqual(["set", id, { status: "done", collapsed: false }]);
		expect(h.byId(id)).toEqual({
			id,
			k: "card",
			p: { status: "done", collapsed: false },
			c: [{ id: `${id}.0`, k: "md", p: { text: "done." } }],
		});
	});

	it("walks only the dock for typing and caret edits in a docked editor; any other render walks the transcript", async () => {
		const block = new Probe(md("hello"));
		let described = 0;
		const transcript: Component = {
			render: () => [],
			describe: () => {
				described++;
				return block.current;
			},
		};
		const editor = new Editor(defaultEditorTheme);
		const provider = {
			renderFrame: () => ({ viewport: [] }),
			acknowledgeHistory: () => {},
			describeSurface: () => ({ main: [transcript], dock: [editor] }),
		};
		harness = await TspHarness.start(tui => {
			tui.setFrameProvider(provider);
			tui.setFocus(editor);
		});
		const h = harness;
		const walked = described;
		for (const key of ["h", "i", "\x7f", "o"]) {
			h.terminal.send(key);
			h.flush();
		}
		expect(h.find(n => n.k === "editor")?.p).toMatchObject({ text: "ho" });
		expect(described).toBe(walked);
		// Home as the terminal applies it to its own caret: a TSP edit that only moves it.
		const field = h.find(n => n.k === "editor")!;
		h.event({ ev: "edit", sf: h.terminal.surface!, id: field.id, from: 0, to: 0, text: "", cursor: 0, len: 2 });
		expect(editor.getCursor()).toEqual({ line: 0, col: 0 });
		expect(h.find(n => n.k === "editor")?.p).toMatchObject({ text: "ho", cursor: 0 });
		expect(described).toBe(walked);

		block.current = md("changed");
		await h.render();
		expect(described).toBe(walked + 1);
		expect(h.find(n => n.k === "md")?.p).toEqual({ text: "changed" });
		expect(h.errors).toEqual([]);
	});

	it("adopts its surface after a stop/start cycle instead of re-adding the transcript", async () => {
		const block = new Probe(md("kept"));
		harness = await TspHarness.start(tui => tui.addChild(block));
		const h = harness;
		const surface = h.terminal.surface;
		h.tui.stop();
		h.flush();
		expect(isNativeRendering()).toBe(false);
		h.tui.start();
		h.flush();
		expect(h.terminal.surface).toBe(surface);
		expect(isNativeRendering()).toBe(true);
		expect(h.errors).toEqual([]);
		expect(h.region("main")?.c?.map(child => child.id)).toEqual([nativeComponentId(block)]);
		expect(h.region("dock")).toBeDefined();
	});

	it("opens a fresh surface when optimistic adoption reports gone", async () => {
		const block = new Probe(md("kept"));
		harness = await TspHarness.start(tui => tui.addChild(block));
		const h = harness;
		const original = h.terminal.surface!;
		h.tui.stop();
		h.flush();
		h.terminal.docs.delete(original);
		h.tui.start();
		h.flush();
		expect(h.terminal.surface).not.toBe(original);
		expect(h.byId(nativeComponentId(block))?.p).toEqual({ text: "kept" });
		expect(h.errors).toEqual([]);
	});

	it("keeps settled and live main nodes editable after adopting a closed surface", async () => {
		const block = new Probe(card({ status: "running", collapsed: true }, [md("before")]));
		const inner = new Container();
		inner.addChild(block);
		const outer = new Container();
		outer.addChild(inner);
		const live = new Probe(md("live before"));
		const editor = new Probe(node("editor", { text: "draft", cursor: 5 }));
		settleNative(block);
		const provider = {
			renderFrame: () => ({ viewport: [] }),
			acknowledgeHistory: () => {},
			describeSurface: () => ({ main: [outer, live], dock: [editor] }),
		};
		harness = await TspHarness.start(tui => {
			tui.setFrameProvider(provider);
			tui.setFocus(editor);
		});
		const h = harness;
		const surface = h.terminal.surface!;
		const document = h.terminal.docs.get(surface)!;
		const id = nativeComponentId(block);
		const liveId = nativeComponentId(live);
		expect(document.settled.has(id)).toBe(true);

		h.tui.stop();
		h.flush();
		// keep:true retains main's whole tree, not just the settled roots.
		expect(document.has(id)).toBe(true);
		expect(document.has(`${id}.0`)).toBe(true);
		expect(document.has(liveId)).toBe(true);
		expect(document.has("dock")).toBe(false);
		expect(document.has("layer")).toBe(false);
		expect(document.focus).toBeNull();

		// The retained tree can lose descendants while the external editor runs.
		expect(
			document.applyFrame({
				sf: surface,
				s: 999,
				ops: [
					["del", id],
					["del", liveId],
				],
			}),
		).toEqual([]);
		live.current = md("live after");
		const sent = h.frames.length;
		h.tui.start();
		h.flush();
		expect(h.terminal.surface).toBe(surface);
		expect(h.terminal.docs.get(surface)).toBe(document);
		expect(h.byId(liveId)?.p).toEqual({ text: "live after" });
		expect(h.frames[sent]?.ops.slice(0, 2)).toEqual([
			["del", "main"],
			["add", "main", surface, null, { id: "main", k: "col" }],
		]);
		expect(h.errors).toEqual([]);
		expect(document.focus).toBe(nativeComponentId(editor));

		// Mutate the rebuilt settled root and child afterwards to expose stale ids.
		block.current = card({ status: "done", collapsed: false }, [md("after")]);
		await h.render();
		expect(h.byId(id)).toEqual({
			id,
			k: "card",
			p: { status: "done", collapsed: false },
			c: [{ id: `${id}.0`, k: "md", p: { text: "after" } }],
		});
		expect(h.errors).toEqual([]);
	});

	it("announces native rendering once its surface is open, on start and after a stop/start cycle", () => {
		// Tern drops the shell's title when a command's first surface opens, so
		// the tab title omp writes when rendering turns native must follow the `o`.
		const h = new TspHarness(new TspTestTerminal({}), new ManualScheduler());
		harness = h;
		h.tui.addChild(new Probe(md("kept")));
		const openWhenAnnounced: (string | undefined)[] = [];
		const unwatch = onNativeRenderingChange(on => {
			if (on) openWhenAnnounced.push(h.terminal.surface);
		});
		try {
			h.tui.start();
			h.flush();
			const surface = h.terminal.surface;
			h.tui.stop();
			h.flush();
			h.tui.start();
			h.flush();
			expect(surface).toBeDefined();
			expect(openWhenAnnounced).toEqual([surface, surface]);
		} finally {
			unwatch();
		}
	});

	it("shows a fullscreen overlay on a screen surface over the session, which resumes untouched", async () => {
		const transcript = new Probe(md("hello"));
		const editor = new Probe(node("editor", { text: "/settings", cursor: 9 }));
		const settings = new Probe(node("text", { text: "Settings" }));
		const provider = {
			renderFrame: () => ({ viewport: [] }),
			acknowledgeHistory: () => {},
			describeSurface: () => ({ main: [transcript], dock: [editor] }),
		};
		harness = await TspHarness.start(tui => {
			tui.setFrameProvider(provider);
			tui.setFocus(editor);
		});
		const h = harness;
		const session = h.terminal.surface!;
		const editorId = nativeComponentId(editor);
		const sessionDoc = () => h.terminal.docs.get(session)!;
		expect(sessionDoc().focus).toBe(editorId);
		const before = sessionDoc().snapshot();
		const logged = h.terminal.log.length;
		const sent = h.frames.length;
		const lifecycle = () =>
			h.terminal.log.slice(logged).filter(message => message.verb === "o" || message.verb === "x");

		const overlay = h.tui.showOverlay(settings, { width: "100%", fullscreen: true });
		h.tui.setFocus(settings);
		await h.render();
		const cover = h.terminal.surface!;
		expect(lifecycle()).toEqual([{ verb: "o", body: expect.objectContaining({ id: cover, mode: "screen" }) }]);
		expect(h.region("main")?.c?.map(child => child.id)).toEqual([nativeComponentId(settings)]);
		expect(h.frames.slice(sent).every(frame => frame.sf === cover)).toBe(true);
		expect(sessionDoc().snapshot()).toEqual(before);

		overlay.hide();
		h.flush();
		// Only the cover opened and closed: the session was never closed, reopened or adopted.
		expect(lifecycle()).toEqual([
			{ verb: "o", body: expect.objectContaining({ id: cover, mode: "screen" }) },
			{ verb: "x", body: { id: cover, keep: false } },
		]);
		expect(h.terminal.surface).toBe(session);
		expect(h.region("dock")?.c?.map(child => child.id)).toEqual([editorId]);
		expect(sessionDoc().focus).toBe(editorId);
		expect(h.errors).toEqual([]);
	});

	it("closes its surfaces ahead of stop, after the render already requested, and paints nothing until then", async () => {
		const block = new Probe(md("kept"));
		harness = await TspHarness.start(tui => tui.addChild(block));
		const h = harness;
		const surface = h.terminal.surface;
		const logged = h.terminal.log.length;
		const rows = h.terminal.rowBytes.length;
		// The exit's status line: requested, still waiting for the scheduler.
		block.current = md("closing");
		h.tui.requestRender();
		h.tui.closeNative();
		block.current = md("changed");
		await h.render();
		h.stop();
		harness = undefined;
		const sent = h.terminal.log.slice(logged);
		expect(sent.map(message => message.verb)).toEqual(["f", "x"]);
		expect(sent[0]!.body).toMatchObject({
			sf: surface,
			ops: [["text", nativeComponentId(block), "replace", "closing"]],
		});
		expect(sent[1]!.body).toEqual({ id: surface, keep: true });
		expect(h.terminal.rowBytes.slice(rows)).not.toContain("probe rows");
	});

	it("fills a narrow pane with centered sheets whose content is tall, keeps them full, and leaves short or anchored ones", async () => {
		const tall = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
		const sheet = (text: string, nativeOverlay?: Component["nativeOverlay"]): Probe =>
			Object.assign(new Probe(md(text)), nativeOverlay ? { nativeOverlay } : {});
		// An extension dialog without a description: measured through its `rows` fallback.
		const rowsDialog = (lines: number): Component => ({
			render: () => Array.from({ length: lines }, (_, i) => `row ${i}`),
			invalidate: () => {},
		});
		const shrinking = sheet(tall, { role: "tall", size: "lg" });
		harness = await TspHarness.start(
			tui => {
				tui.showOverlay(shrinking);
				tui.showOverlay(sheet("short", { role: "short", size: "lg" }));
				tui.showOverlay(sheet(tall, { role: "top-tall", size: "md", anchor: "top" }));
				tui.showOverlay(rowsDialog(12), { width: "80%" });
				tui.showOverlay(rowsDialog(2), { width: "80%" });
			},
			{ cols: 99, rows: 20 },
		);
		const h = harness;
		await h.render();
		// Role-less overlays are the generic dialogs, in show order.
		const sizes = (): [string, unknown][] =>
			h
				.findAll(n => n.k === "overlay")
				.map(n => [String(n.p?.role ?? "dialog"), n.p && "size" in n.p ? n.p.size : undefined]);
		const narrow: [string, unknown][] = [
			["tall", "full"],
			["short", "lg"],
			["top-tall", "md"],
			["dialog", "full"],
			["dialog", "lg"],
		];
		expect(sizes()).toEqual(narrow);

		// Shrinking content (a filter, a reload) never makes a filled sheet jump back.
		shrinking.current = md("one line");
		await h.render();
		expect(sizes()).toEqual(narrow);

		h.event({ ev: "resize", cols: 100 });
		await h.render();
		expect(sizes()).toEqual([
			["tall", "lg"],
			["short", "lg"],
			["top-tall", "md"],
			["dialog", "lg"],
			["dialog", "lg"],
		]);

		h.event({ ev: "resize", cols: 99 });
		await h.render();
		expect(sizes()).toEqual(narrow);
		expect(h.errors).toEqual([]);
	});

	it("describes again what a `features` event changes, without waiting for a new hello", async () => {
		// A component that shows one thing on a host with the tray, another without (omp's HUD).
		class Gated implements Component {
			render(): readonly string[] {
				return ["gated rows"];
			}
			describe(cx: DescribeContext): NativeNode {
				return md(cx.feature("tray") ? "in the tray" : "own counters");
			}
		}
		const gated = new Gated();
		harness = await TspHarness.start(tui => tui.addChild(gated), {
			features: ["blobs", "settle", "adopt", "dock", "tray"],
		});
		const h = harness;
		const id = nativeComponentId(gated);
		expect(h.byId(id)?.p).toEqual({ text: "in the tray" });

		h.event({ ev: "features", features: ["blobs", "settle", "adopt", "dock"] });
		expect(h.byId(id)?.p).toEqual({ text: "own counters" });
		h.event({ ev: "features", features: ["blobs", "settle", "adopt", "dock", "tray"] });
		expect(h.byId(id)?.p).toEqual({ text: "in the tray" });
		expect(h.errors).toEqual([]);
	});

	it("resyncs the surface with close→reopen on structural TSP desync errors and rate-limits bursts", async () => {
		class Label implements Component {
			text = "hello";
			render(): readonly string[] {
				return [this.text];
			}
			describe(): NativeNode {
				return md(this.text);
			}
		}
		const label = new Label();
		harness = await TspHarness.start(tui => tui.addChild(label));
		const h = harness;
		const initialSf = h.terminal.surface!;
		expect(h.byId(nativeComponentId(label))?.p).toEqual({ text: "hello" });

		// Non-structural error does not close or reopen the surface.
		h.event({ ev: "error", sf: initialSf, msg: "unknown blob abc" });
		expect(h.terminal.surface).toBe(initialSf);

		// Structural desync error triggers close(keep:false) -> open(new surface) -> re-render.
		const logBefore = h.terminal.log.length;
		h.event({ ev: "error", sf: initialSf, msg: "node x is not a child of main" });
		const secondSf = h.terminal.surface!;
		expect(secondSf).not.toBe(initialSf);
		const delta = h.terminal.log.slice(logBefore);
		expect(delta[0]).toEqual({ verb: "x", body: { id: initialSf, keep: false } });
		expect(delta[1]).toMatchObject({ verb: "o", body: { id: secondSf } });
		expect(h.byId(nativeComponentId(label))?.p).toEqual({ text: "hello" });

		// Stale surface id from before the resync is ignored.
		h.event({ ev: "error", sf: initialSf, msg: "unknown surface" });
		expect(h.terminal.surface).toBe(secondSf);

		// Burst within cooldown window does not resync immediately, then triggers ONE trailing resync once cooldown expires.
		h.stall(1000);
		h.event({ ev: "error", sf: secondSf, msg: "unknown id foo" });
		h.event({ ev: "error", sf: secondSf, msg: "malformed f body" });
		expect(h.terminal.surface).toBe(secondSf);

		const logBeforeTrailing = h.terminal.log.length;
		h.stall(1000);
		const thirdSf = h.terminal.surface!;
		expect(thirdSf).not.toBe(secondSf);
		const trailingCloses = h.terminal.log.slice(logBeforeTrailing).filter(m => m.verb === "x");
		expect(trailingCloses).toEqual([{ verb: "x", body: { id: secondSf, keep: false } }]);
		expect(h.byId(nativeComponentId(label))?.p).toEqual({ text: "hello" });

		// A newer frame can be acknowledged without restoring a missing, unchanged subtree.
		h.stall(500);
		const id = nativeComponentId(label);
		const doc = h.terminal.docs.get(thirdSf)!;
		const rejected = h.frames.at(-1)!;
		expect(doc.applyFrame({ sf: thirdSf, s: rejected.s, ops: [["del", id]] })).toEqual([]);
		h.event({ ev: "error", sf: thirdSf, s: rejected.s, op: 0, msg: `unknown id ${id}` });
		expect(h.terminal.surface).toBe(thirdSf);
		h.tui.showOverlay(new Probe(md("acknowledged overlay")));
		await h.render();
		expect(h.frames.at(-1)!.s).toBeGreaterThan(rejected.s);
		expect(h.byId(id)).toBeUndefined();
		h.stall(1500);
		expect(h.terminal.surface).not.toBe(thirdSf);
		expect(h.byId(id)?.p).toEqual({ text: "hello" });
		label.text = "updated";
		await h.render();

		// After cooldown expires, each structural desync pattern triggers a resync.
		for (const msg of ["unknown id foo", "chunked f message dropped", "malformed f body", "unknown surface"]) {
			h.stall(2000);
			const prevSf = h.terminal.surface!;
			h.event({ ev: "error", sf: prevSf, msg });
			expect(h.terminal.surface).not.toBe(prevSf);
			expect(h.byId(nativeComponentId(label))?.p).toEqual({ text: "updated" });
		}
		expect(h.errors).toEqual([]);
	});

	it("repairs the visible screen (not inline) on unscoped frame-parser errors", async () => {
		const inline = new Probe(md("history"));
		const screen = new Probe(md("fullscreen tree"));
		harness = await TspHarness.start(tui => tui.addChild(inline));
		const h = harness;
		const inlineSf = h.terminal.surface!;
		const doc = h.terminal.docs.get(inlineSf);
		h.tui.showOverlay(screen, { fullscreen: true });
		await h.render();
		const originalScreen = h.terminal.surface!;
		expect(originalScreen).not.toBe(inlineSf);

		h.event({ ev: "error", msg: "chunked b message c=30 dropped: timed out" });
		expect(h.terminal.surface).toBe(originalScreen);
		h.event({ ev: "error", msg: "chunked f message c=30 dropped: timed out" });
		const repairedScreen = h.terminal.surface!;
		expect(repairedScreen).not.toBe(originalScreen);
		expect(h.byId(nativeComponentId(screen))?.p).toEqual({ text: "fullscreen tree" });

		h.event({ ev: "error", msg: "malformed f body: expected value at line 1 column 1" });
		expect(h.terminal.surface).toBe(repairedScreen);
		h.stall(2000);
		expect(h.terminal.surface).not.toBe(repairedScreen);
		expect(h.byId(nativeComponentId(screen))?.p).toEqual({ text: "fullscreen tree" });
		expect(h.terminal.docs.get(inlineSf)).toBe(doc);
		expect(h.errors).toEqual([]);
	});

	it("logs the first frame rejection, not every operation rejected on a retired or pending surface", async () => {
		harness = await TspHarness.start(tui => tui.addChild(new Probe(md("history"))));
		const h = harness;
		const logged: LogEvent[] = [];
		const removeLog = registerLogSink(event => {
			if (event.message === "TSP: terminal reported an error") logged.push(event);
		});
		try {
			const retired = h.terminal.surface!;
			h.event({ ev: "error", sf: retired, s: 1, op: 0, msg: "unknown id first" });
			const pending = h.terminal.surface!;
			expect(pending).not.toBe(retired);
			for (let op = 1; op <= 1000; op++) {
				h.event({ ev: "error", sf: retired, s: 1, op, msg: `unknown id old-${op}` });
				h.event({ ev: "error", sf: pending, s: 1, op, msg: `unknown id new-${op}` });
			}
			expect(logged.map(event => event.context?.msg)).toEqual(["unknown id first", "unknown id new-1"]);
			h.stall(2000);
			expect(h.terminal.surface).not.toBe(pending);
		} finally {
			removeLog();
		}
	});

	it("caps consecutive desync resyncs without a healthy ack and cancels pending retry on stop", async () => {
		class Label implements Component {
			render(): readonly string[] {
				return ["hello"];
			}
			describe(): NativeNode {
				return md("hello");
			}
		}
		harness = await TspHarness.start(tui => tui.addChild(new Label()), { autoAck: false });
		const h = harness;
		for (let i = 0; i < 5; i++) {
			if (i > 0) h.stall(2000);
			const prevSf = h.terminal.surface!;
			h.event({ ev: "error", sf: prevSf, msg: "unknown surface" });
			expect(h.terminal.surface).not.toBe(prevSf);
		}
		// 6th consecutive error without any ack is suppressed by the cap.
		h.stall(2000);
		const cappedSf = h.terminal.surface!;
		h.event({ ev: "error", sf: cappedSf, msg: "unknown surface" });
		expect(h.terminal.surface).toBe(cappedSf);

		// A healthy ack resets the consecutive counter so resyncs work again.
		h.terminal.ackAll();
		h.event({ ev: "error", sf: cappedSf, msg: "unknown surface" });
		expect(h.terminal.surface).not.toBe(cappedSf);
		expect(h.errors).toEqual([]);
	});
});

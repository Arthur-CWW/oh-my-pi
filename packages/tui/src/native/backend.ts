import { popLoopPhase, pushLoopPhase } from "@oh-my-pi/pi-utils/loop-phase";
/**
 * Native (Tern Surface Protocol) backend: owns the surfaces a TSP terminal
 * shows, sends reconciled frames under credit-based flow control, uploads
 * blobs, and routes terminal events back to components.
 *
 * Surfaces. An inline surface (`mode:"inline"`) holds the session: its root
 * (id = surface id) gets the fixed regions `main`, `dock` and `layer` on the
 * first frame. While a fullscreen overlay is topmost, a `mode:"screen"`
 * surface shows it instead and the inline surface pauses (the way the ANSI
 * path borrows the alternate screen); closing the overlay closes that surface
 * and the next inline frame catches up.
 *
 * Flow control. At most `credits` frames per surface are unacknowledged. A
 * render while blocked only marks the surface dirty; the next `ack` reconciles
 * once against the last sent state, so every intermediate change coalesces
 * into one frame (`set`s merged, `text append`s joined).
 *
 * Blobs. Each image's bytes reach the terminal once per connection. A
 * terminal with the `blobs` feature is asked first which it already holds:
 * under `TERN_BLOB_DIR` (Tern's on-disk blob cache, on this machine) every new
 * blob is written there and then asked about, so its bytes never cross the
 * pty; otherwise the first pass after (re)connecting asks, so a resumed
 * session doesn't resend what the terminal kept. Whatever the reply lacks
 * (or a reply that never comes) is sent inline with `b`. Frames never wait:
 * the terminal draws an image whose blob arrives after the frame.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as logger from "@oh-my-pi/pi-utils/logger";
import {
	TSP_DEFAULT_APC_LIMIT,
	TSP_DEFAULT_CREDITS,
	TSP_KINDS,
	TSP_VERSION,
	type TspEvent,
	type TspFrame,
	type TspKind,
	type TspNode,
	type TspOp,
} from "@oh-my-pi/pi-wire";
import { onMotionEffectsChange } from "../motion-effects";
import { onSpinnerIntervalChange } from "../spinner-clock";
import type { Terminal } from "../terminal";
import { getCurrentThemeName, isLightTheme, setNativeSymbolPreset } from "../theme/theme";
import type { Component, OverlayOptions, RenderScheduler, RenderTimer } from "../tui";
import { TspDocument } from "./apply";
import { getNativeBlob, type NativeBlob } from "./blobs";
import { node } from "./describe";
import { encodeTspJson, encodeTspMessage, type TspHello, TspReader, splitTspMessage } from "./encode";
import { estimateRows } from "./measure";
import type { DescribeContext, NativeChild, NativeNode, NativeSurface, NativeUiEvent } from "./node";
import { NARROW_SHEET_COLS } from "./overlay";
import { resetQuietMotion } from "./quiet";
import { NativeRebuildRequired, nativeComponentId, Reconciler } from "./reconcile";
import { RecoveryFrames } from "./recovery";
import { setNativeButtons, setNativePacing, setNativeRendering } from "./state";

/** Share of the viewport's rows a centered sheet's content must reach to fill a narrow pane. */
const SHEET_FILL_FRACTION = 0.5;

/** A visible TUI overlay, bottom to top. */
export interface NativeOverlay {
	readonly component: Component;
	readonly options: OverlayOptions | undefined;
	/** Keyboard focus is inside this overlay. */
	readonly focused: boolean;
}

/** What the backend needs from the TUI. */
export interface NativeHost {
	readonly terminal: Terminal;
	/** `main`/`dock` content: the frame provider's surface, or the TUI children. */
	describeSurface(cx: DescribeContext): NativeSurface;
	/** Visible overlays, bottom to top. */
	overlays(): readonly NativeOverlay[];
	/** Component receiving keyboard input. */
	focused(): Component | null;
	/**
	 * The user clicked into a node described by `owners[0]` (then the
	 * components containing it, innermost first): move keyboard focus there.
	 * `field` is the outermost owner that takes keys and whose focus target is
	 * the clicked `editor`/`input`, if any; `sheet` tells the overlays that
	 * don't hold the keys while the user works beside them.
	 */
	focusFromPointer(
		owners: readonly Component[],
		field: Component | null,
		sheet: (overlay: Component) => boolean,
	): void;
	requestRender(): void;
	/** A self-contained change of `component` (`TUI.requestComponentRender`). */
	requestComponentRender(component: Component): void;
	/** Schedule another recovery slice without discarding queued component render scopes. */
	requestRecoveryRender(): void;
	/** The terminal switched appearance. */
	appearanceChanged(dark: boolean): void;
	/** Reduce Motion toggled. */
	motionChanged(reduce: boolean): void;
	/** Theme-derived output changed (symbol preset): drop render and describe caches. */
	invalidate(): void;
}

export interface NativeBackendOptions {
	/** Keep the reference document and recent frames for debugging. */
	readonly mirror?: boolean;
	/** Append every TSP message to this JSONL file. Defaults to `PI_TUI_TSP_RECORD`. */
	readonly recordPath?: string;
	/** Log the `rows` fallback count per frame. Defaults to `PI_TUI_NATIVE_STATS=1`. */
	readonly stats?: boolean;
	/** Clock and timers (stall wake-up); defaults to `Date.now` and unref'd `setTimeout`. */
	readonly scheduler?: RenderScheduler;
}

/** Real clock and timers that never keep the process alive on their own. */
const DEFAULT_SCHEDULER: RenderScheduler = {
	now: () => Date.now(),
	scheduleImmediate: callback => {
		setImmediate(callback);
	},
	scheduleRender: (callback, delayMs) => {
		const timer = setTimeout(callback, delayMs);
		timer.unref();
		return { cancel: () => clearTimeout(timer) };
	},
};

/** Frames kept for the debug `tsp` op. */
const RECENT_FRAMES = 64;
/** An unanswered frame older than this no longer holds rendering back. */
const STALLED_ACK_MS = 250;
const MAX_STALL_PROBE_MS = 2000;
/**
 * New components one warm frame may mount in `main`. Streaming adds a few
 * blocks per frame; a replayed transcript adds thousands, which go through
 * paced recovery on a fresh surface instead (see `NativeRebuildRequired`).
 */
const MAIN_MOUNT_BUDGET = 32;
/** Role of the session's surfaces; a screen page may name its own. */
const SESSION_ROLE = "omp.session";
/** A `blobs` query unanswered this long counts its ids as missing: they go inline. */
const BLOB_REPLY_MS = 3000;
/** Expired queries kept to pair late replies with their queries, at most. */
const MAX_BLOB_QUERIES = 16;
/** Minimum interval between self-healing surface resyncs after structural TSP desync errors. */
const DESYNC_RESYNC_COOLDOWN_MS = 2000;
/** Maximum consecutive resyncs without a healthy ack before pausing to avoid infinite loops. */
const MAX_CONSECUTIVE_RESYNCS = 5;
/** Frame transport can fail before Tern can decode a surface id. */
const FRAME_TRANSPORT_ERROR_PATTERN = /^(?:chunked f\b.*\bdropped|malformed f body\b)/i;
/** Scoped TSP tree errors recoverable by close→reopen. */
const TREE_DESYNC_ERROR_PATTERN = /is not a child of|unknown id|unknown surface/i;
/**
 * Rejections naming a `main` child Tern evicted from its scrollback during older-history
 * backfill: a prepend anchored on it, or ops finishing its subtree. Stop backfill instead of resyncing.
 */
const EVICTED_MAIN_CHILD_ERROR_PATTERN = /^(?:(\S+) is not a child of main|unknown id (\S+))$/;
/** Backfill frames remembered for matching a late error's `s`; backfill keeps one frame in flight. */
const BACKFILL_FRAME_HISTORY = 8;

/** The top-level `main` adds of one recovery frame, newest first. */
interface BackfillFrame {
	/**
	 * The oldest `main` child mounted before this frame: its first add's anchor. Tern
	 * evicts the oldest child first, and the frame opens by finishing that child's subtree.
	 */
	readonly anchor: string | null;
	readonly adds: readonly { readonly op: number; readonly id: string; readonly before: string | null }[];
}

/** Drop the oldest sequence keys beyond {@link BACKFILL_FRAME_HISTORY} (insertion order is send order). */
function trimBackfillHistory(history: Map<number, unknown> | Set<number>): void {
	for (const oldest of history.keys()) {
		if (history.size <= BACKFILL_FRAME_HISTORY) break;
		history.delete(oldest);
	}
}

/** A `blobs` query awaiting its reply; `timer` is unset once its ids no longer depend on it. */
interface BlobQuery {
	readonly ids: readonly string[];
	timer: RenderTimer | undefined;
}

/**
 * Save `blob` in the terminal's blob cache as `<dir>/<id>` (written aside,
 * then renamed; skipped when present). A failure only means the terminal
 * won't find it, so the blob goes inline.
 */
async function cacheBlob(dir: string, blob: NativeBlob): Promise<void> {
	const target = path.join(dir, blob.id);
	const temp = `${target}.tmp${process.pid}`;
	try {
		if (await Bun.file(target).exists()) return;
		// Not `Bun.write`: it would create a missing folder, which only Tern may.
		await fs.promises.writeFile(temp, blob.bytes);
		await fs.promises.rename(temp, target);
	} catch (error) {
		logger.debug("TSP: could not save a blob to the terminal's cache", { dir, id: blob.id, error: String(error) });
		await fs.promises.rm(temp, { force: true }).catch(() => {});
	}
}

/**
 * A `b` message's parameters. Tern names a blob by the sha256 of the bytes it
 * receives and ignores `id`, but Tern 0.5.3 and earlier reject a blob without
 * it, so it stays until those are gone.
 */
function blobParams(blob: NativeBlob): Record<string, string> {
	return { id: blob.id, mime: blob.mime };
}

class NativeContext implements DescribeContext {
	cols: number;
	reduceMotion: boolean;
	dark: boolean;
	hour12: boolean | undefined;
	#kinds: ReadonlySet<string>;
	#features: ReadonlySet<string>;

	constructor(hello: TspHello, cols: number) {
		this.cols = cols;
		this.reduceMotion = hello.reduceMotion === true;
		this.dark = hello.dark !== false;
		this.hour12 = hello.hour12;
		const kinds = new Set(hello.kinds);
		// `media` names files by path, which the terminal opens on its own machine. Tern exports
		// `TERN_BLOB_DIR` (its blob cache) into its local panes only: an ssh session or container
		// running omp elsewhere doesn't inherit it, and gets the kinds' fallbacks (image blobs).
		if (!Bun.env.TERN_BLOB_DIR) kinds.delete("media");
		this.#kinds = kinds;
		this.#features = new Set(hello.features);
	}

	supports(kind: TspKind): boolean {
		return this.#kinds.has(kind);
	}

	feature(name: string): boolean {
		return this.#features.has(name);
	}

	/** Adopts the features a `features` event lists; whether they differ from the ones held. */
	setFeatures(features: readonly string[]): boolean {
		const next = new Set(features);
		if (sameSet(next, this.#features)) return false;
		this.#features = next;
		return true;
	}

	/** Whether `other` advertises exactly the same kinds and features. */
	sameVocabulary(other: NativeContext): boolean {
		return sameSet(this.#kinds, other.#kinds) && sameSet(this.#features, other.#features);
	}
}

/** Whether `a` and `b` hold the same strings. */
function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const item of a) if (!b.has(item)) return false;
	return true;
}

/**
 * Kinds newer than some Tern builds that answer `TERM_PROGRAM=tern`: used only
 * once the real `hello` lists them, so the optimistic start never emits a node
 * an older terminal cannot draw (`media`: files Tern loads by path; `json`:
 * raw JSON values Tern draws as its own tree; `button`: omp's buttons, which
 * older builds get as role-styled rows; `shell`: the bash tool's live trace;
 * `buttons`, `menu`, `doc`: the plan review's dock and editable document).
 */
const UNASSUMED_KINDS: Partial<Record<TspKind, true>> = {
	media: true,
	json: true,
	button: true,
	shell: true,
	buttons: true,
	menu: true,
	doc: true,
};

/**
 * The reply a v1 terminal is assumed to give before its real `hello` arrives
 * (the `TERM_PROGRAM=tern` optimistic start): the whole vocabulary except
 * {@link UNASSUMED_KINDS}, the default APC limit and credits, the terminal's
 * width, the appearance omp already detected, full motion, and `blobs`, so a
 * resumed session's images are asked about rather than resent before the
 * reply comes.
 */
export function assumedTspHello(terminal: Terminal): TspHello {
	const appearance = terminal.appearance;
	return {
		r: "hello",
		v: TSP_VERSION,
		term: "tern",
		kinds: TSP_KINDS.filter(kind => !UNASSUMED_KINDS[kind]),
		features: ["blobs"],
		apc: TSP_DEFAULT_APC_LIMIT,
		credits: TSP_DEFAULT_CREDITS,
		cols: terminal.columns,
		dark: appearance === undefined ? !isLightTheme(getCurrentThemeName()) : appearance === "dark",
		reduceMotion: false,
	};
}

class Surface {
	readonly id: string;
	readonly mode: "inline" | "screen";
	/** The `o` role: `omp.session`, or a screen page's own (`NativeScreen.role`). */
	readonly role: string;
	reconciler: Reconciler;
	readonly doc: TspDocument | null;
	replaceMain = false;
	hydrate = false;
	cold = true;
	recovery: RecoveryFrames | undefined;
	dockRecovery: RecoveryFrames | undefined;
	recoveryChromeReady = false;
	recoveryNeedsDiff = false;
	recoveryDockDirty: "scoped" | "full" | undefined;
	/**
	 * Recent older-`main` backfill frames by sequence: each top-level `main` add with its op index.
	 * Tern applies a frame op by op, so a rejection at op `k` leaves the adds before `k` mounted.
	 */
	readonly backfillFrames = new Map<number, BackfillFrame>();
	/** Oldest top-level `main` block mounted so far during backfill (anchor for continuation frames). */
	lastBackfillOldest: string | null = null;
	/** Backfill frames already handled as rejected -> unmounted root ids whose cascading op errors need no resync. */
	readonly rejectedBackfill = new Map<number, ReadonlySet<string>>();
	seq = 0;
	acked = 0;
	/** Time credits were first exhausted, or undefined while credits are available. */
	blockedSince: number | undefined;
	/** Earliest next coalesced probe; backed off while acknowledgements do not advance. */
	nextProbeAt: number | undefined;
	probeDelay = STALLED_ACK_MS;
	/** Send time of the oldest frame left unanswered when the current stall began; cleared by the next ack. */
	stalledSince: number | undefined;
	/** Credit resets since {@link stalledSince}. */
	stallResets = 0;
	focus: string | null = null;
	dirty = false;
	stallTimer: RenderTimer | undefined;

	constructor(id: string, mode: "inline" | "screen", role: string, mirror: boolean) {
		this.id = id;
		this.mode = mode;
		this.role = role;
		this.reconciler = new Reconciler(id);
		this.doc = mirror ? new TspDocument(id) : null;
	}
}

function overlayAnchor(options: OverlayOptions | undefined): "center" | "top" | "bottom" {
	const anchor = options?.anchor;
	if (anchor?.startsWith("top")) return "top";
	if (anchor?.startsWith("bottom")) return "bottom";
	return "center";
}

function overlaySize(options: OverlayOptions | undefined, cols: number): "sm" | "md" | "lg" | "full" {
	if (options?.fullscreen) return "full";
	const width = options?.width;
	if (width === undefined) return "md";
	const fraction = typeof width === "number" ? width / Math.max(1, cols) : Number.parseFloat(width) / 100;
	if (!Number.isFinite(fraction)) return "md";
	if (fraction >= 0.75) return "lg";
	if (fraction >= 0.45) return "md";
	return "sm";
}

/** Blob ids referenced by `image` nodes and editor `decor` ranges an op adds or sets. */
function collectBlobs(op: TspOp, out: Set<string>): void {
	if (op[0] === "set") {
		const blob = op[2].blob;
		if (typeof blob === "string") out.add(blob);
		collectDecorBlobs(op[2].decor, out);
	} else if (op[0] === "add") {
		const visit = (wire: TspNode): void => {
			if (wire.k === "image" && typeof wire.p?.blob === "string") out.add(wire.p.blob);
			if (wire.k === "editor" || wire.k === "input") collectDecorBlobs(wire.p?.decor, out);
			if (wire.c) for (const child of wire.c) visit(child);
		};
		visit(op[4]);
	}
}

/** Blob ids of the ranges of an editor's `decor` prop. */
function collectDecorBlobs(decor: unknown, out: Set<string>): void {
	if (!Array.isArray(decor)) return;
	for (const range of decor) {
		const blob = typeof range === "object" && range !== null && "blob" in range ? range.blob : undefined;
		if (typeof blob === "string") out.add(blob);
	}
}

export class NativeBackend {
	#host: NativeHost;
	#hello: TspHello;
	#cx: NativeContext;
	#limit: number;
	#credits: number;
	#reader = new TspReader();
	#inline: Surface;
	#screen: Surface | null = null;
	#nextSurface = 1;
	#mirror: boolean;
	#recordPath: string | undefined;
	#stats: boolean;
	#scheduler: RenderScheduler;
	/** Timestamp of the last self-healing surface resync, for rate limiting. */
	#lastResyncAt: number | undefined;
	/** Consecutive resyncs since the last healthy terminal ack. */
	#consecutiveResyncs = 0;
	#reportedResyncCap = false;
	/** Single coalesced trailing retry timer when a desync error arrives during cooldown. */
	#resyncTimer: RenderTimer | undefined;
	/** Pending surface id and error message for {@link #resyncTimer}. */
	#pendingResync: { sf: string; msg: string } | undefined;
	#recent: TspFrame[] = [];
	#sawResize = false;
	#live = false;
	#overlayNodes = new Map<Component, { key: string; node: NativeNode }>();
	/** Centered sheets measured tall enough to fill a narrow pane; they keep filling until closed. */
	#fillingSheets = new Set<Component>();
	/** Pending delivery owns bytes until sent or confirmed held; settled descriptions may already be released. */
	#blobs = new Map<string, NativeBlob | "sent">();
	/** `blobs` queries sent, oldest first: the terminal answers each once, in order. */
	#blobQueries: BlobQuery[] = [];
	/** The next pass with new blobs asks the terminal which it holds (a fresh connection). */
	#askHeld = true;
	/** The inline description the last walked frame reconciled; a frame scoped to `dock` reuses it. */
	#inlineSurface: NativeSurface | null = null;
	/** Bumped when the connection resets or stops, so blob cache writes finishing later are dropped. */
	#blobEpoch = 0;
	#unbindMotion: (() => void) | undefined;

	constructor(host: NativeHost, hello: TspHello, options: NativeBackendOptions = {}) {
		this.#host = host;
		this.#hello = hello;
		this.#cx = new NativeContext(hello, hello.cols ?? host.terminal.columns);
		this.#limit = TSP_DEFAULT_APC_LIMIT;
		this.#credits = TSP_DEFAULT_CREDITS;
		this.#applyHello(hello);
		this.#mirror = options.mirror === true;
		this.#recordPath = options.recordPath ?? (Bun.env.PI_TUI_TSP_RECORD || undefined);
		this.#stats = options.stats ?? Bun.env.PI_TUI_NATIVE_STATS === "1";
		this.#scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
		this.#inline = this.#newSurface("inline");
	}

	/** The terminal's hello reply. */
	get hello(): TspHello {
		return this.#hello;
	}

	/** Describe context shared by every surface. */
	get context(): DescribeContext {
		return this.#cx;
	}

	/** `rows` fallback nodes in the last frame. */
	get fallbackCount(): number {
		return (this.#screen ?? this.#inline).reconciler.fallbackCount;
	}

	/**
	 * Open the inline surface and send the first frame. Native rendering is
	 * announced only once the surface is open: Tern drops the shell's title
	 * when a command's first surface opens, so the tab title set on the change
	 * has to follow the `o`.
	 */
	start(): void {
		if (this.#live) return;
		this.#live = true;
		this.#inlineSurface = null;
		this.#useNerdSymbols(true);
		this.#watchMotion();
		this.#open(this.#inline);
		setNativeRendering(true);
		this.render();
	}

	/** The terminal clocks spinners and span effects itself, so a motion change re-describes every component. */
	#watchMotion(): void {
		this.#unbindMotion?.();
		const changed = () => {
			resetQuietMotion();
			this.#host.invalidate();
			this.#host.requestRender();
		};
		const unbindSpinner = onSpinnerIntervalChange(changed);
		const unbindEffects = onMotionEffectsChange(changed);
		this.#unbindMotion = () => {
			unbindSpinner();
			unbindEffects();
		};
	}

	/**
	 * Tern's font carries every Nerd Font glyph, and it never answers the Glyph
	 * Protocol, so icons come from the nerd preset (process-local, not the
	 * user's saved setting) while a surface is live.
	 */
	#useNerdSymbols(on: boolean): void {
		if (setNativeSymbolPreset(on ? "nerd" : undefined)) this.#host.invalidate();
	}

	/**
	 * Close every surface. The inline transcript stays in scrollback unless
	 * `keep` is false (a revoked optimistic start: rows repaint from scratch).
	 */
	stop(keep = true): void {
		if (!this.#live) return;
		this.#live = false;
		this.#inlineSurface = null;
		if (this.#screen) this.#close(this.#screen, false);
		this.#screen = null;
		this.#close(this.#inline, keep);
		this.#inline.doc?.close();
		setNativeRendering(false);
		setNativeButtons(false);
		setNativePacing(false);
		this.#unbindMotion?.();
		this.#unbindMotion = undefined;
		this.#useNerdSymbols(false);
		this.#clearStallTimer(this.#inline);
		this.#clearResyncTimer();
		// Replies no longer reach the backend: forget the queries outright.
		this.#resetBlobs();
		this.#blobQueries = [];
	}

	/**
	 * After a stop/start cycle (external editor, suspend): adopt the closed
	 * inline surface so the transcript continues in place instead of being
	 * printed again. A `gone` reply for it opens a fresh surface.
	 */
	resume(hello: TspHello): void {
		if (this.#live) return;
		this.#hello = hello;
		this.#applyHello(hello);
		this.#live = true;
		this.#inlineSurface = null;
		this.#useNerdSymbols(true);
		this.#resetBlobs();
		this.#watchMotion();
		const surface = this.#inline;
		// Retained descendants may have been evicted while the editor owned the terminal.
		// Replace the retained main root rather than diffing against stale client IDs.
		surface.reconciler = new Reconciler(surface.id);
		surface.cold = true;
		surface.hydrate = false;
		surface.replaceMain = true;
		surface.blockedSince = undefined;
		surface.nextProbeAt = undefined;
		surface.probeDelay = STALLED_ACK_MS;
		surface.acked = surface.seq;
		surface.stalledSince = undefined;
		surface.stallResets = 0;
		surface.focus = null;
		surface.dirty = false;
		this.#write("o", { id: surface.id, mode: "inline", title: "omp", role: SESSION_ROLE, adopt: true });
		// After the `o`, as in `start()`.
		setNativeRendering(true);
		this.render();
	}

	/**
	 * The terminal's real `hello` reply after an optimistic start: adopt its
	 * APC limit, credits, cell size, kinds, appearance and motion preference.
	 * A width the terminal already reported in a `resize` event wins over the
	 * reply's. A different vocabulary, motion preference or clock re-describes
	 * every component, so kinds the terminal lacks fall back.
	 */
	confirm(hello: TspHello): void {
		const before = this.#cx;
		const sawResize = this.#sawResize;
		this.#hello = hello;
		this.#applyHello(hello);
		if (sawResize) {
			this.#cx.cols = before.cols;
			this.#sawResize = true;
		}
		if (this.#cx.dark !== before.dark) this.#host.appearanceChanged(this.#cx.dark);
		if (
			this.#cx.reduceMotion !== before.reduceMotion ||
			this.#cx.hour12 !== before.hour12 ||
			!this.#cx.sameVocabulary(before)
		)
			this.#host.invalidate();
		this.#host.requestRender();
	}

	/** The startup prepaint mounted the editor before the initial history was ready. */
	hydrateMain(): void {
		this.#inline.hydrate = !this.#inline.cold;
	}

	/** SIGWINCH: refresh the width used for `rows` fallback until the terminal reports one. */
	noteTerminalColumns(columns: number): void {
		if (this.#sawResize || columns === this.#cx.cols) return;
		this.#cx.cols = columns;
		this.#host.requestRender();
	}

	/**
	 * Reconcile and send a frame, unless the target surface is out of credits.
	 * `scope`: every change since the last frame was a self-contained change of
	 * these components (`TUI.requestComponentRender`). When all of them sit in
	 * `dock`, the frame reuses the last inline description and leaves `main`
	 * (the transcript) unwalked, so a keystroke costs the composer, not the
	 * session's length.
	 */
	render(scope?: ReadonlySet<Component>): void {
		pushLoopPhase("ui.native-frame");
		try {
			this.#renderSurface(scope);
		} finally {
			popLoopPhase();
		}
	}

	#renderSurface(scope?: ReadonlySet<Component>): void {
		if (!this.#live) return;
		const overlays = this.#host.overlays();
		let fullscreen = -1;
		for (let i = overlays.length - 1; i >= 0; i--) {
			// A picker/prefs sheet floats in `layer` over the transcript even
			// when the TUI shows it fullscreen.
			const o = overlays[i]!;
			if (o.options?.fullscreen && !o.component.nativeSheet?.(this.#cx) && !o.component.nativeOverlay) {
				fullscreen = i;
				break;
			}
		}
		let surface: Surface;
		let main: readonly NativeChild[];
		let dock: readonly NativeChild[];
		let layer: NativeChild[];
		let described: NativeSurface | null = null;
		let keepMain = false;
		if (fullscreen >= 0) {
			const component = overlays[fullscreen]!.component;
			const page = component.describeScreen?.(this.#cx);
			const role = page?.role ?? SESSION_ROLE;
			if (this.#screen?.role !== role) {
				// A page with another role is another surface: its styling keys off the `o`.
				if (this.#screen) this.#close(this.#screen, false);
				this.#screen = this.#newSurface("screen", role);
				this.#open(this.#screen);
			}
			surface = this.#screen;
			this.#inlineSurface = null;
			main = page?.main ?? [component];
			dock = page?.dock ?? [];
			layer = overlays.slice(fullscreen + 1).map(overlay => this.#overlayNode(overlay));
		} else {
			if (this.#screen) {
				this.#close(this.#screen, false);
				this.#screen = null;
			}
			if (this.#inline.hydrate) {
				this.#close(this.#inline, false);
				this.#inline = this.#newSurface("inline", this.#inline.role);
				this.#inlineSurface = null;
				this.#open(this.#inline);
			}
			surface = this.#inline;
			const last = this.#inlineSurface;
			keepMain = scope !== undefined && last !== null && surface.reconciler.mountedUnder(scope, last.dock);
			if (surface.recovery) {
				const changed = scope === undefined || scope.size > 0;
				if (changed) {
					if (!keepMain) {
						surface.recoveryNeedsDiff = true;
						surface.recoveryDockDirty = "full";
					} else {
						surface.recoveryDockDirty ??= "scoped";
					}
				}
				if (surface.dockRecovery || !surface.recoveryChromeReady) {
					if (this.#canRender(surface)) this.#advanceRecovery(surface, overlays);
					return;
				}
				if (!surface.recoveryDockDirty) {
					// Keep older `main` backfill strictly 1 frame in flight so Tern's `gone`
					// eviction events arrive before the next frame references an evicted anchor,
					// and never spend stalled probes on old history.
					if (surface.stalledSince === undefined && surface.seq === surface.acked) {
						this.#advanceRecovery(surface, overlays);
					}
					return;
				}
				if (!this.#canRender(surface)) return;
			}
			const reuse = surface.recovery ? surface.recoveryDockDirty === "scoped" : keepMain;
			described = reuse && last !== null ? last : this.#host.describeSurface(this.#cx);
			keepMain ||= surface.recovery !== undefined;
			main = described.main;
			dock = described.dock;
			layer = overlays.map(overlay => this.#overlayNode(overlay));
		}
		this.#pruneOverlayNodes(overlays);
		if (!(surface.recovery && surface.mode === "inline") && !this.#canRender(surface)) return;
		if (surface.cold) {
			this.#startRecovery(surface, main, dock, layer, described, overlays);
			return;
		}
		if (surface.recovery && surface.mode === "screen") {
			surface.recoveryNeedsDiff ||= scope === undefined || scope.size > 0;
			this.#advanceRecovery(surface, overlays);
			return;
		}
		surface.recoveryDockDirty = undefined;
		let ops: TspOp[];
		try {
			ops = surface.reconciler.reconcile(
				{ main, dock, layer },
				this.#cx,
				keepMain,
				surface.recovery ? Infinity : MAIN_MOUNT_BUDGET,
			);
		} catch (error) {
			if (!(error instanceof NativeRebuildRequired)) throw error;
			// The aborted frame sent nothing; its reconciler is discarded with the surface.
			const replacement = this.#replaceSurface(surface);
			logger.debug("TSP: rebuilding surface through paced recovery", {
				oldSf: surface.id,
				newSf: replacement.id,
				main: main.length,
			});
			this.#startRecovery(replacement, main, dock, layer, described, overlays);
			return;
		}
		if (described) this.#inlineSurface = described;
		const focus = this.#focusOp(surface);
		if (focus) ops.push(focus);
		if (surface.recovery) {
			if (ops.length === 0) this.#host.requestRecoveryRender();
			else {
				surface.dockRecovery = new RecoveryFrames(ops);
				this.#advanceRecovery(surface, overlays);
			}
			return;
		}
		if (this.#stats) {
			logger.debug("TSP frame", { sf: surface.id, ops: ops.length, rows: surface.reconciler.fallbackCount });
		}
		this.#measureSheets(surface, overlays);
		if (ops.length === 0) return;
		this.#uploadBlobs(ops);
		this.#sendFrame(surface, ops);
	}

	/** Build `surface`'s document from scratch in paced, credit-gated recovery frames. */
	#startRecovery(
		surface: Surface,
		main: readonly NativeChild[],
		dock: readonly NativeChild[],
		layer: NativeChild[],
		described: NativeSurface | null,
		overlays: readonly NativeOverlay[],
	): void {
		surface.cold = false;
		if (described) this.#inlineSurface = described;
		// Some hosts expose mutable region arrays; the recovery cursor owns its slots.
		const regions = { main: main.slice(), dock: dock.slice(), layer };
		surface.recovery = new RecoveryFrames(
			surface.reconciler.recover(
				regions,
				this.#cx,
				surface.replaceMain,
				ready => {
					surface.recoveryChromeReady = ready;
				},
				() => this.#focusOp(surface),
			),
		);
		surface.replaceMain = false;
		this.#advanceRecovery(surface, overlays);
	}

	/** Close `surface` and open a cold one of the same mode and role in its place. */
	#replaceSurface(surface: Surface): Surface {
		this.#close(surface, false);
		const replacement = this.#newSurface(surface.mode, surface.role);
		if (surface === this.#inline) {
			this.#resetBlobs();
			this.#inline = replacement;
			this.#inlineSurface = null;
		} else {
			this.#screen = replacement;
		}
		this.#open(replacement);
		return replacement;
	}

	#canRender(surface: Surface): boolean {
		surface.dirty = !this.#hasCredit(surface);
		if (surface.dirty) this.#armStallTimer(surface);
		return !surface.dirty;
	}

	#focusOp(surface: Surface): TspOp | undefined {
		const focused = this.#host.focused();
		const focus = focused ? surface.reconciler.focusTarget(focused) : null;
		if (focus === surface.focus) return;
		surface.focus = focus;
		return ["focus", focus];
	}

	#advanceRecovery(surface: Surface, overlays: readonly NativeOverlay[]): void {
		const dock = surface.dockRecovery;
		const recovery = dock ?? surface.recovery!;
		pushLoopPhase("ui.native-recovery");
		try {
			const filter = dock ? undefined : (op: TspOp) => surface.reconciler.filterRecoveryOp(op);
			const { ops, json } = recovery.take(surface.id, surface.seq + 1, filter);
			if (this.#stats && ops.length > 0) {
				logger.debug("TSP recovery frame", { sf: surface.id, ops: ops.length, bytes: Buffer.byteLength(json) });
			}
			if (ops.length > 0) {
				// Not gated on `recoveryChromeReady`: the final frame's walk resets it before it is sent.
				if (!dock) {
					let anchor: string | null = null;
					const adds: { op: number; id: string; before: string | null }[] = [];
					for (let op = 0; op < ops.length; op++) {
						const sent = ops[op]!;
						if (sent[0] !== "add" || sent[2] !== "main") continue;
						if (adds.length === 0) anchor = sent[3];
						adds.push({ op, id: sent[1], before: sent[3] });
					}
					if (adds.length > 0) {
						surface.backfillFrames.set(surface.seq + 1, { anchor, adds });
						surface.lastBackfillOldest = adds.at(-1)!.id;
						trimBackfillHistory(surface.backfillFrames);
					} else if (surface.lastBackfillOldest !== null) {
						surface.backfillFrames.set(surface.seq + 1, { anchor: surface.lastBackfillOldest, adds });
						trimBackfillHistory(surface.backfillFrames);
					}
				}
				this.#uploadBlobs(ops);
				this.#sendFrame(surface, ops, json);
			}
			if (recovery.done) {
				if (dock) surface.dockRecovery = undefined;
				else {
					surface.recovery = undefined;
					surface.lastBackfillOldest = null;
				}
				this.#measureSheets(surface, overlays);
			}
			// The normal TUI scheduler yields, observes pty backpressure, and lets a
			// screen overlay take over. One final diff catches changes coalesced
			// during backfill (the same model as a credit-blocked normal render).
			if (surface.recovery) this.#host.requestRecoveryRender();
			else if (surface.recoveryNeedsDiff || surface.recoveryDockDirty) {
				surface.recoveryNeedsDiff = false;
				this.#host.requestRender();
			}
		} finally {
			popLoopPhase();
		}
	}

	/**
	 * Handle one complete `ESC _ tsp;…` input string (events and late replies).
	 * Returns false when `sequence` isn't TSP.
	 */
	handleInput(sequence: string): boolean {
		const raw = splitTspMessage(sequence);
		if (!raw) return false;
		this.#record("in", raw.verb, raw.params, raw.body);
		const message = this.#reader.feed(sequence);
		if (message?.verb === "e") this.#handleEvent(message.event);
		else if (message?.reply.r === "blobs") this.#onBlobsReply(message.reply.have);
		return true;
	}

	/** Reference document of the live surface (mirror mode only). */
	document(): TspNode | undefined {
		return (this.#screen ?? this.#inline).doc?.snapshot();
	}

	/** Last sent frames, oldest first (mirror mode only). */
	recentFrames(count = RECENT_FRAMES): readonly TspFrame[] {
		return this.#recent.slice(-count);
	}

	#applyHello(hello: TspHello): void {
		this.#limit = hello.apc !== undefined && hello.apc > 0 ? hello.apc : TSP_DEFAULT_APC_LIMIT;
		this.#credits = hello.credits !== undefined && hello.credits > 0 ? hello.credits : TSP_DEFAULT_CREDITS;
		this.#cx = new NativeContext(hello, hello.cols ?? this.#cx.cols);
		// A changed vocabulary re-describes every component (`confirm`).
		setNativeButtons(this.#cx.supports("button"));
		setNativePacing(this.#cx.feature("pace"));
		this.#sawResize = false;
	}

	#newSurface(mode: "inline" | "screen", role = SESSION_ROLE): Surface {
		return new Surface(`s:${this.#nextSurface++}`, mode, role, this.#mirror);
	}

	#open(surface: Surface): void {
		this.#write("o", { id: surface.id, mode: surface.mode, title: "omp", role: surface.role });
	}

	#close(surface: Surface, keep: boolean): void {
		surface.recovery = undefined;
		surface.dockRecovery = undefined;
		surface.recoveryChromeReady = false;
		surface.recoveryNeedsDiff = false;
		surface.recoveryDockDirty = undefined;
		surface.backfillFrames.clear();
		surface.lastBackfillOldest = null;
		surface.rejectedBackfill.clear();
		this.#clearStallTimer(surface);
		if (this.#pendingResync?.sf === surface.id) this.#clearResyncTimer();
		this.#write("x", { id: surface.id, keep });
	}

	#clearResyncTimer(): void {
		this.#resyncTimer?.cancel();
		this.#resyncTimer = undefined;
		this.#pendingResync = undefined;
	}

	#resyncSurface(surface: Surface, msg: string): void {
		this.#clearStallTimer(surface);
		this.#clearResyncTimer();
		this.#close(surface, false);
		let replacement: Surface;
		if (surface === this.#inline) {
			this.#resetBlobs();
			this.#inline = this.#newSurface("inline", surface.role);
			replacement = this.#inline;
		} else if (surface === this.#screen) {
			this.#screen = this.#newSurface("screen", surface.role);
			replacement = this.#screen;
		} else {
			return;
		}
		this.#open(replacement);
		logger.warn("TSP: resynced surface after structural desync error", {
			oldSf: surface.id,
			newSf: replacement.id,
			mode: surface.mode,
			msg,
		});
		this.#host.requestRender();
	}

	#hasCredit(surface: Surface, allowProbe = true): boolean {
		if (surface.seq - surface.acked < this.#credits) return true;
		const now = this.#scheduler.now();
		surface.blockedSince ??= now;
		surface.nextProbeAt ??= surface.blockedSince + surface.probeDelay;
		return allowProbe && now >= surface.nextProbeAt;
	}

	/** An empty interactive diff must not use up the next stalled probe. */
	#recordProbe(surface: Surface): void {
		if (surface.seq - surface.acked < this.#credits) return;
		if (surface.stalledSince === undefined) {
			surface.stalledSince = surface.blockedSince;
			logger.warn("TSP: terminal stopped acknowledging frames; probing without credits", {
				sf: surface.id,
				s: surface.seq,
				acked: surface.acked,
			});
		}
		surface.stallResets++;
		surface.probeDelay = Math.min(surface.probeDelay * 2, MAX_STALL_PROBE_MS);
		surface.nextProbeAt = this.#scheduler.now() + surface.probeDelay;
	}

	/** Render again once `surface`'s oldest unacked frame counts as stalled, in case no ack ever arrives. */
	#armStallTimer(surface: Surface): void {
		if (surface.stallTimer) return;
		const delay = surface.nextProbeAt! - this.#scheduler.now();
		surface.stallTimer = this.#scheduler.scheduleRender(
			() => {
				surface.stallTimer = undefined;
				if (surface.recovery) this.#host.requestRecoveryRender();
				else this.#host.requestRender();
			},
			Math.max(0, delay),
		);
	}

	#clearStallTimer(surface: Surface): void {
		surface.stallTimer?.cancel();
		surface.stallTimer = undefined;
	}

	#sendFrame(surface: Surface, ops: readonly TspOp[], json?: string): void {
		this.#recordProbe(surface);
		surface.seq++;
		const frame: TspFrame = { sf: surface.id, s: surface.seq, ops };
		if (surface.doc) {
			const errors = surface.doc.applyFrame(frame);
			if (errors.length > 0) logger.warn("TSP: reference document rejected ops", { sf: surface.id, errors });
			this.#recent.push(frame);
			if (this.#recent.length > RECENT_FRAMES) this.#recent.splice(0, this.#recent.length - RECENT_FRAMES);
		}
		if (json === undefined) this.#write("f", frame);
		else {
			this.#record("out", "f", undefined, frame);
			this.#host.terminal.write(encodeTspMessage("f", json, undefined, this.#limit));
		}
	}

	/** Deliver the blobs `ops` reference that this connection hasn't handled yet (see the module doc). */
	#uploadBlobs(ops: readonly TspOp[]): void {
		const ids = new Set<string>();
		for (const op of ops) collectBlobs(op, ids);
		const fresh: NativeBlob[] = [];
		for (const id of ids) {
			if (this.#blobs.has(id)) continue;
			const blob = getNativeBlob(id);
			if (blob) fresh.push(blob);
			else logger.warn("TSP: image references an unregistered blob", { id });
		}
		if (fresh.length === 0) return;
		if (!this.#cx.feature("blobs")) {
			for (const blob of fresh) this.#sendBlob(blob);
			return;
		}
		const dir = Bun.env.TERN_BLOB_DIR;
		if (dir) {
			for (const blob of fresh) this.#blobs.set(blob.id, blob);
			void this.#cacheBlobs(dir, fresh);
			return;
		}
		if (this.#askHeld) {
			this.#askHeld = false;
			this.#askBlobs(fresh);
			return;
		}
		for (const blob of fresh) this.#sendBlob(blob);
	}

	/** Write `blobs` to the terminal's cache, then ask about the ones still pending. */
	async #cacheBlobs(dir: string, blobs: readonly NativeBlob[]): Promise<void> {
		const epoch = this.#blobEpoch;
		await Promise.all(blobs.map(blob => cacheBlob(dir, blob)));
		if (epoch !== this.#blobEpoch) return;
		const pending = blobs.filter(blob => this.#blobs.get(blob.id) === blob);
		if (pending.length > 0) this.#askBlobs(pending);
	}

	/** Ask the terminal which of `blobs` it holds; the reply (or its absence) settles them. */
	#askBlobs(blobs: readonly NativeBlob[]): void {
		for (const blob of blobs) this.#blobs.set(blob.id, blob);
		const ids = blobs.map(blob => blob.id);
		const query: BlobQuery = { ids, timer: undefined };
		query.timer = this.#scheduler.scheduleRender(() => {
			query.timer = undefined;
			logger.warn("TSP: no reply to a blobs query; sending its blobs inline", { ids: ids.length });
			this.#sendMissing(ids);
		}, BLOB_REPLY_MS);
		// Expired queries stay only to pair late replies; a terminal that never answers mustn't grow the list.
		while (this.#blobQueries.length >= MAX_BLOB_QUERIES && !this.#blobQueries[0]!.timer) this.#blobQueries.shift();
		this.#blobQueries.push(query);
		this.#write("q", { q: "blobs", ids });
	}

	/**
	 * The reply to the oldest outstanding query. Any `have` id still asked
	 * about is held by the terminal (whichever query asked); the query's other
	 * ids go inline.
	 */
	#onBlobsReply(have: readonly string[]): void {
		const query = this.#blobQueries.shift();
		for (const id of have) {
			const blob = this.#blobs.get(id);
			if (blob === undefined || blob === "sent") continue;
			// The bytes went another way; a recording still carries them so a replay without them shows the image.
			if (this.#recordPath) {
				const body = Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength).toString(
					"base64",
				);
				this.#record("out", "b", blobParams(blob), body);
			}
			this.#blobs.set(id, "sent");
		}
		if (!query?.timer) return;
		query.timer.cancel();
		query.timer = undefined;
		this.#sendMissing(query.ids);
	}

	/** Send inline every id of `ids` still waiting on a query. */
	#sendMissing(ids: readonly string[]): void {
		for (const id of ids) {
			const blob = this.#blobs.get(id);
			if (blob !== undefined && blob !== "sent") this.#sendBlob(blob);
		}
	}

	#sendBlob(blob: NativeBlob): void {
		this.#blobs.set(blob.id, "sent");
		const body = Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength).toString("base64");
		// The full body, so a replay (Tern's `surface-play`) shows the image.
		this.#record("out", "b", blobParams(blob), body);
		this.#host.terminal.write(encodeTspMessage("b", body, blobParams(blob), this.#limit));
	}

	/**
	 * A new connection (resume, or a fresh inline surface after `gone`): the
	 * terminal is asked again. Outstanding queries stay, without their
	 * deadlines, only to pair their replies.
	 */
	#resetBlobs(): void {
		this.#blobEpoch++;
		this.#blobs.clear();
		this.#askHeld = true;
		for (const query of this.#blobQueries) {
			query.timer?.cancel();
			query.timer = undefined;
		}
	}

	#write(verb: "o" | "f" | "x" | "q", body: unknown): void {
		this.#record("out", verb, undefined, body);
		this.#host.terminal.write(encodeTspJson(verb, body, undefined, this.#limit));
	}

	#record(dir: "in" | "out", verb: string, params: Readonly<Record<string, string>> | undefined, body: unknown): void {
		const path = this.#recordPath;
		if (!path) return;
		let payload = body;
		if (dir === "in" && typeof body === "string") {
			try {
				payload = JSON.parse(body);
			} catch {
				payload = body;
			}
		}
		try {
			fs.appendFileSync(path, `${JSON.stringify({ t: this.#scheduler.now(), dir, verb, params, body: payload })}\n`);
		} catch (error) {
			logger.warn("TSP: recording failed; disabling", { path, error: String(error) });
			this.#recordPath = undefined;
		}
	}

	#surfaceFor(sf: string | undefined): Surface | null {
		if (sf === undefined || sf === this.#inline.id) return this.#inline;
		return this.#screen?.id === sf ? this.#screen : null;
	}

	#handleEvent(event: TspEvent): void {
		switch (event.ev) {
			case "ack": {
				const surface = this.#surfaceFor(event.sf);
				if (!surface || event.s <= surface.acked) return;
				const acked = Math.min(event.s, surface.seq);
				if (acked <= surface.acked) return;
				surface.acked = acked;
				surface.blockedSince = undefined;
				surface.nextProbeAt = undefined;
				surface.probeDelay = STALLED_ACK_MS;
				if (surface.stalledSince !== undefined) {
					logger.debug("TSP: terminal acknowledging frames again", {
						sf: surface.id,
						stalledMs: this.#scheduler.now() - surface.stalledSince,
						resets: surface.stallResets,
					});
					surface.stalledSince = undefined;
					surface.stallResets = 0;
				}
				this.#clearStallTimer(surface);
				// ACK releases credit; only reset the resync loop breaker once recovery itself has finished.
				if (!this.#pendingResync && !surface.recovery) {
					this.#consecutiveResyncs = 0;
					this.#reportedResyncCap = false;
				}
				if (surface.recovery) this.#host.requestRecoveryRender();
				else if (surface.dirty) this.#host.requestRender();
				return;
			}
			case "resize": {
				this.#sawResize = true;
				if (event.cols === this.#cx.cols) return;
				this.#cx.cols = event.cols;
				this.#host.requestRender();
				return;
			}
			case "theme":
				this.#cx.dark = event.dark;
				this.#host.appearanceChanged(event.dark);
				return;
			case "motion":
				this.#cx.reduceMotion = event.reduce;
				this.#host.motionChanged(event.reduce);
				return;
			case "features":
				// A setting changed what the terminal does (Tern's Agents tray): kept for a
				// resumed surface too, and every component describes itself again, as after a
				// `hello` with another vocabulary.
				this.#hello = { ...this.#hello, features: event.features };
				if (!this.#cx.setFeatures(event.features)) return;
				setNativePacing(this.#cx.feature("pace"));
				this.#host.invalidate();
				this.#host.requestRender();
				return;
			case "visible":
				return;
			case "error": {
				const transportError = FRAME_TRANSPORT_ERROR_PATTERN.test(event.msg);
				const recoverable = transportError || (event.sf !== undefined && TREE_DESYNC_ERROR_PATTERN.test(event.msg));
				if (!recoverable) {
					logger.warn("TSP: terminal reported an error", event);
					return;
				}
				if (!this.#live) return;
				// The undecodable frame has no `sf`; target the surface currently receiving frames.
				const surface = event.sf === undefined ? (this.#screen ?? this.#inline) : this.#surfaceFor(event.sf);
				// A single rejected frame can report thousands of operations after its surface is retired.
				if (!surface || this.#pendingResync?.sf === surface.id) return;
				// The rest of a rejected backfill frame fails on ids its first rejected op never mounted.
				const rejectedSeq = event.s ?? surface.seq;
				const missing = EVICTED_MAIN_CHILD_ERROR_PATTERN.exec(event.msg);
				const missingId = missing?.[1] ?? missing?.[2];
				// Descendant ops finishing an evicted block report `unknown id <blockId>.<keypath>` (e.g. `6q4.run`).
				const missingDot = missingId?.indexOf(".") ?? -1;
				const missingRoot =
					missingId === undefined ? undefined : missingDot === -1 ? missingId : missingId.slice(0, missingDot);
				const rejectedRoots = surface.rejectedBackfill.get(rejectedSeq);
				if (rejectedRoots !== undefined && missingRoot !== undefined && rejectedRoots.has(missingRoot)) return;
				const backfill = surface.backfillFrames.get(rejectedSeq);
				// Tern applies ops in order: only the failed op and later ops anchored on an unmounted
				// id fail; independent ops with valid anchors still apply and stay reconciled.
				const failedOp = event.op ?? 0;
				// Only the oldest `main` child can have been evicted: the frame's anchor, or an older
				// block this frame prepended before the failed op. Anything else is a real desync.
				const evicted =
					backfill !== undefined &&
					missingRoot !== undefined &&
					(missingRoot === backfill.anchor ||
						backfill.adds.some(add => add.id === missingRoot && add.op < failedOp));
				if (evicted) {
					const unmountedRoots = new Set<string>([missingRoot]);
					for (const add of backfill.adds) {
						if (add.op < failedOp) continue;
						if (add.before !== null && unmountedRoots.has(add.before)) unmountedRoots.add(add.id);
					}
					const unmounted = [...unmountedRoots];
					if (missingId !== missingRoot) unmounted.push(missingId!);
					surface.reconciler.abortMainBackfill(unmounted);
					surface.backfillFrames.delete(rejectedSeq);
					surface.rejectedBackfill.set(rejectedSeq, unmountedRoots);
					trimBackfillHistory(surface.rejectedBackfill);
					// A rejected frame may never be acknowledged; backfill waits for one frame in flight.
					if (rejectedSeq > surface.acked && rejectedSeq <= surface.seq) surface.acked = rejectedSeq;
					logger.info("TSP: stopped older main backfill at terminal scrollback limit", {
						sf: surface.id,
						s: rejectedSeq,
						op: failedOp,
						missing: missingId,
						unmounted: unmountedRoots.size - 1,
					});
					if (surface.recovery) this.#host.requestRecoveryRender();
					return;
				}
				if (this.#consecutiveResyncs >= MAX_CONSECUTIVE_RESYNCS) {
					if (!this.#reportedResyncCap) {
						this.#reportedResyncCap = true;
						logger.warn("TSP: surface resync cap reached; waiting for terminal ack", {
							sf: surface.id,
							consecutiveResyncs: this.#consecutiveResyncs,
							msg: event.msg,
						});
					}
					return;
				}
				logger.warn("TSP: terminal reported an error", event);
				const now = this.#scheduler.now();
				const elapsed = this.#lastResyncAt === undefined ? DESYNC_RESYNC_COOLDOWN_MS : now - this.#lastResyncAt;
				if (elapsed < DESYNC_RESYNC_COOLDOWN_MS) {
					const remaining = DESYNC_RESYNC_COOLDOWN_MS - elapsed;
					this.#pendingResync = { sf: surface.id, msg: event.msg };
					if (!this.#resyncTimer) {
						this.#resyncTimer = this.#scheduler.scheduleRender(() => {
							const pending = this.#pendingResync;
							this.#resyncTimer = undefined;
							this.#pendingResync = undefined;
							if (!this.#live || !pending || this.#consecutiveResyncs >= MAX_CONSECUTIVE_RESYNCS) return;
							const target = this.#surfaceFor(pending.sf);
							if (!target) return;
							this.#lastResyncAt = this.#scheduler.now();
							this.#consecutiveResyncs++;
							this.#resyncSurface(target, pending.msg);
						}, remaining);
					}
					logger.debug("TSP: coalesced trailing surface resync for cooldown", {
						sf: surface.id,
						msg: event.msg,
						cooldownRemainingMs: remaining,
					});
					return;
				}
				this.#lastResyncAt = now;
				this.#consecutiveResyncs++;
				this.#resyncSurface(surface, event.msg);
				return;
			}
			case "gone":
				if (event.ids.includes(this.#inline.id)) {
					// Adopt found nothing (evicted, or another pane): start over.
					this.#resetBlobs();
					this.#inline = this.#newSurface("inline");
					if (this.#live) this.#open(this.#inline);
					this.#host.requestRender();
					return;
				}
				this.#surfaceFor(event.sf)?.reconciler.forget(event.ids);
				return;
			case "toggle":
			case "select":
			case "activate":
			case "action":
			case "change":
			case "edit":
			case "undo":
			case "send":
			case "comment":
			case "uncomment":
				this.#routeUiEvent(event);
				return;
			case "editing":
				// Edits arrive as `change` events; the editing state itself is the terminal's.
				return;
			case "focus": {
				const reconciler = this.#surfaceFor(event.sf)?.reconciler;
				const owners = reconciler?.owners(event.id) ?? [];
				if (!reconciler || owners.length === 0) return;
				const field =
					owners.findLast(owner => owner.handleInput && reconciler.focusTarget(owner) === event.id) ?? null;
				this.#host.focusFromPointer(owners, field, overlay => overlay.nativeSheet?.(this.#cx) === true);
				this.#host.requestRender();
				return;
			}
		}
	}

	#routeUiEvent(
		event: Extract<
			TspEvent,
			{
				ev:
					| "toggle"
					| "select"
					| "activate"
					| "action"
					| "change"
					| "edit"
					| "undo"
					| "send"
					| "comment"
					| "uncomment";
			}
		>,
	): void {
		const reconciler = this.#surfaceFor(event.sf)?.reconciler;
		const target = reconciler?.target(event.id);
		if (!reconciler || !target?.component.handleNativeEvent) return;
		// Explicit sends must address the live editor, not a stale or invented
		// descendant id that merely shares the component's namespace.
		if (event.ev === "send" && (!this.#live || reconciler.focusTarget(target.component) !== event.id)) return;
		// A list's items are nodes (`<list>/<key>`, or a component's root id) and
		// map back to their described key. Data-first kinds (picker, prefs) send
		// the program's own item ids (model ids, paths), which pass through.
		const item = (id: string): string =>
			id.startsWith(`${event.id}/`) || id.startsWith(`${event.id}.`) || !id.includes(".")
				? reconciler.itemKey(id)
				: id;
		let ui: NativeUiEvent;
		switch (event.ev) {
			case "toggle":
				ui = { type: "toggle", key: target.keypath, collapsed: event.collapsed };
				break;
			case "select":
				ui = { type: "select", key: target.keypath, item: item(event.item) };
				break;
			case "activate":
				ui = { type: "activate", key: target.keypath, item: item(event.item) };
				break;
			case "action":
				ui = { type: "action", key: target.keypath, act: event.act, value: event.value, mods: event.mods ?? [] };
				break;
			case "change":
				ui =
					"text" in event
						? { type: "docChange", key: target.keypath, text: event.text }
						: { type: "change", key: target.keypath, item: event.item, value: event.value };
				break;
			case "comment":
				ui =
					"comment" in event
						? { type: "commentNote", key: target.keypath, comment: event.comment, note: event.note }
						: { type: "comment", key: target.keypath, quote: event.quote, at: event.at, note: event.note };
				break;
			case "uncomment":
				ui = { type: "uncomment", key: target.keypath, comment: event.comment };
				break;
			case "edit": {
				const { from, to, text, cursor, len } = event;
				ui = { type: "edit", key: target.keypath, from, to, text, cursor, len };
				break;
			}
			case "undo":
				ui = { type: "undo", key: target.keypath };
				break;
			case "send":
				ui = { type: "send", key: target.keypath, text: event.text };
				break;
		}
		target.component.takeSelfContainedInput?.();
		target.component.handleNativeEvent(ui);
		// A selection edit or caret move in a docked field repaints like typing.
		if (target.component.takeSelfContainedInput?.() === true) this.#host.requestComponentRender(target.component);
		else this.#host.requestRender();
	}

	/**
	 * The `overlay` node wrapping a TUI overlay, memoized while its placement
	 * is unchanged; a component describing its own sheet goes in unwrapped.
	 */
	#overlayNode(overlay: NativeOverlay): NativeChild {
		if (overlay.component.nativeSheet?.(this.#cx)) return overlay.component;
		const own = overlay.component.nativeOverlay;
		const anchor = own?.anchor ?? overlayAnchor(overlay.options);
		let size = own?.size ?? overlaySize(overlay.options, this.#cx.cols);
		if (anchor === "center" && this.#cx.cols < NARROW_SHEET_COLS && this.#fillingSheets.has(overlay.component)) {
			size = "full";
		}
		const modal = overlay.focused || overlay.options?.fullscreen === true;
		const role = own?.role;
		const head = own?.head;
		const key = `${anchor}|${size}|${modal}|${role}|${JSON.stringify(head)}`;
		const cached = this.#overlayNodes.get(overlay.component);
		if (cached?.key === key) return cached.node;
		const wrapper = node(
			"overlay",
			{ anchor, size, modal, ...(role ? { role } : {}), ...(head ? { head } : {}) },
			[overlay.component],
			`ov-${nativeComponentId(overlay.component)}`,
		);
		this.#overlayNodes.set(overlay.component, { key, node: wrapper });
		return wrapper;
	}

	/**
	 * A narrow pane has no room for a floating sheet with margins, but a sheet
	 * stretched over content a few lines tall is mostly empty. The terminal lays
	 * the content out, so estimate its rows from what was just described: a
	 * centered sheet whose content reaches {@link SHEET_FILL_FRACTION} of the
	 * viewport fills the pane from the next frame on, and keeps filling while it
	 * stays open so a filter or a reload never makes it jump between sizes.
	 */
	#measureSheets(surface: Surface, overlays: readonly NativeOverlay[]): void {
		const cols = this.#cx.cols;
		if (cols >= NARROW_SHEET_COLS) return;
		const limit = Math.max(1, Math.ceil(this.#host.terminal.rows * SHEET_FILL_FRACTION));
		let grew = false;
		for (const { component, options } of overlays) {
			if (this.#fillingSheets.has(component) || component.nativeSheet?.(this.#cx)) continue;
			if ((component.nativeOverlay?.anchor ?? overlayAnchor(options)) !== "center") continue;
			const rows = estimateRows(component, cols, limit, child => surface.reconciler.described(child));
			if (rows < limit) continue;
			this.#fillingSheets.add(component);
			grew = true;
		}
		if (grew) this.#host.requestRender();
	}

	#pruneOverlayNodes(overlays: readonly NativeOverlay[]): void {
		if (this.#overlayNodes.size <= overlays.length) return;
		const live = new Set(overlays.map(overlay => overlay.component));
		for (const component of this.#overlayNodes.keys()) {
			if (live.has(component)) continue;
			this.#overlayNodes.delete(component);
			this.#fillingSheets.delete(component);
		}
	}
}

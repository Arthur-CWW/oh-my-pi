import { Spacer } from "../components/spacer";
import { Text } from "../components/text";
import { EMPTY_NODE, node, text } from "../native/describe";
import type { NativeNode, NativeUiEvent } from "../native/node";
import { styledSpans } from "../native/spans";
import { isNativeLinkEnabled } from "../render/hyperlink";
import { Container } from "../tui";

/** How long a native status toast stays up (ms). */
const TOAST_TTL = 2400;

/** A button on a notice's native toast (the Undo after a rewind). */
export interface StatusNoticeAction {
	/** The toast's action name (`undo`). */
	readonly act: string;
	/** The button's text. */
	readonly label: string;
	/** Runs when the button is clicked. */
	readonly run: () => void;
}

/** How a {@link StatusNotice} shows. */
export interface StatusNoticeOptions {
	/** Styles the ANSI line; resolved at render so a theme change re-shapes it. */
	styleFn?: (text: string) => string;
	/**
	 * Whether a native terminal toasts it (default). False keeps the notice to
	 * the ANSI transcript: background chatter such as MCP connection progress,
	 * which would otherwise re-toast on every server that connects or fails.
	 */
	toast?: boolean;
	/**
	 * A button on the native toast, which then stays up as long as the terminal keeps an action toast (6 s in
	 * Tern) instead of {@link TOAST_TTL}; the ANSI line has none.
	 */
	action?: StatusNoticeAction;
}

/**
 * A transient status notice (`showStatus`: "Thinking blocks: hidden", "Copied
 * to clipboard"). The ANSI render appends a blank row and the dim line to the
 * transcript; a native terminal shows ordinary notices as toasts instead, so
 * they never pile up in the history. OSC 8 links remain native text unless an
 * action needs the toast's button. Updating the text re-shows a toast; a notice
 * with `toast: false` describes nothing natively. An `action` puts a button
 * on the toast (Undo) whose click runs it.
 */
export class StatusNotice extends Container {
	readonly #text: Text;
	#message: string;
	#toast: boolean;
	#action: StatusNoticeAction | undefined;
	#native: NativeNode | undefined;
	#nativeLinksEnabled: boolean | undefined;

	constructor(message: string, options: StatusNoticeOptions = {}) {
		super();
		this.#message = message;
		this.#toast = options.toast ?? true;
		this.#action = options.action;
		this.#text = new Text(message, 1, 0).setStyleFn(options.styleFn);
		this.addChild(new Spacer(1));
		this.addChild(this.#text);
	}

	/** The text the notice currently shows. */
	get message(): string {
		return this.#message;
	}

	setMessage(message: string, options: StatusNoticeOptions = {}): void {
		const toast = options.toast ?? true;
		this.#text.setStyleFn(options.styleFn);
		this.#text.setText(message);
		if (message !== this.#message || toast !== this.#toast || options.action !== this.#action)
			this.#native = undefined;
		this.#message = message;
		this.#toast = toast;
		this.#action = options.action;
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (isNativeLinkEnabled()) return lines;
		// Extensions can supply OSC 8 independently of the hyperlink policy.
		// Strip only hyperlink controls, leaving their labels and ANSI styling.
		return lines.map(line => line.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, ""));
	}

	override describe(): NativeNode {
		if (!this.#toast) return EMPTY_NODE;
		const linksEnabled = isNativeLinkEnabled();
		if (this.#native && this.#nativeLinksEnabled === linksEnabled) return this.#native;
		const spans = styledSpans(this.#message);
		const action = this.#action;
		if (!action && spans.some(run => run.href !== undefined)) {
			// Toasts only accept strings. Keep existing OSC 8 destinations on a
			// text node, but never expose an href under the explicit off policy.
			this.#native = text(
				linksEnabled ? spans : spans.map(({ href: _href, ...run }) => run),
				{ wrap: "word", role: "omp.status" },
			);
		} else {
			const plain = spans.map(run => run.t).join("");
			this.#native = node(
				"toast",
				action
					? { text: plain, action: action.act, label: action.label, role: "omp.toast.status" }
					: { text: plain, ttl: TOAST_TTL, role: "omp.toast.status" },
			);
		}
		this.#nativeLinksEnabled = linksEnabled;
		return this.#native;
	}

	/** The toast's button. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type === "action" && this.#action && event.act === this.#action.act) this.#action.run();
	}
}

import { afterEach, describe, expect, it } from "bun:test";
import { StatusNotice } from "../src/chrome/status-notice";
import { EMPTY_NODE } from "../src/native/describe";
import { applyHyperlinkSetting, uriHyperlink } from "../src/render/hyperlink";

// Invariants: existing OSC 8 destinations survive native description, explicit
// off removes destinations without losing labels, and ordinary notices stay toasts.
afterEach(() => {
	applyHyperlinkSetting("auto");
});

describe("StatusNotice native links", () => {
	it("keeps session destinations actionable natively and intact in ANSI rendering", () => {
		applyHyperlinkSetting("always");
		const href = "omp://session/019a-stable-session";
		const link = uriHyperlink(href, "session");
		const notice = new StatusNotice(`Opened ${link}`);
		const described = notice.describe();
		expect(described.k).toBe("text");
		if (described.k !== "text") throw new Error("Expected link-capable native text");
		expect(described.p?.spans).toEqual([{ t: "Opened " }, { t: "session", s: undefined, href }]);
		expect(notice.describe()).toBe(described);
		expect(notice.render(100).join("\n")).toContain(link);
	});

	it("recomputes cached links when policy changes without losing readable styled labels", () => {
		applyHyperlinkSetting("always");
		const notice = new StatusNotice(`\x1b[1m${uriHyperlink("omp://session/stable", "session")}\x1b[0m`);
		const enabled = notice.describe();
		applyHyperlinkSetting("off");
		const disabled = notice.describe();
		expect(disabled).not.toBe(enabled);
		expect(disabled.k).toBe("text");
		if (disabled.k !== "text") throw new Error("Expected readable native text");
		expect(disabled.p?.spans).toEqual([{ t: "session", s: "strong" }]);
		applyHyperlinkSetting("auto");
		const restored = notice.describe();
		expect(restored.k).toBe("text");
		if (restored.k !== "text") throw new Error("Expected restored native link");
		expect(restored.p?.spans?.[0]?.href).toBe("omp://session/stable");
	});

	it("retains plain toast semantics and replaces cached content across message updates", () => {
		applyHyperlinkSetting("always");
		const notice = new StatusNotice("\x1b[2mCopied to clipboard\x1b[0m");
		const original = notice.describe();
		expect(original.k).toBe("toast");
		if (original.k !== "toast") throw new Error("Expected status toast");
		expect(original.p).toEqual({ text: "Copied to clipboard", ttl: 2400, role: "omp.toast.status" });
		expect(notice.describe()).toBe(original);
		expect(notice.render(100).join("\n")).toContain("Copied to clipboard");
		notice.setMessage(uriHyperlink("omp://session/next", "next session"));
		expect(notice.describe().k).toBe("text");
		notice.setMessage("Thinking blocks: hidden");
		const updated = notice.describe();
		expect(updated.k).toBe("toast");
		if (updated.k !== "toast") throw new Error("Expected updated status toast");
		expect(updated.p?.text).toBe("Thinking blocks: hidden");
		expect(notice.render(100).join("\n")).toContain("Thinking blocks: hidden");
		expect(notice.describe()).toBe(updated);
	});

	it("preserves an action toast over links and restores the link after its action is removed", () => {
		applyHyperlinkSetting("always");
		let undone = false;
		const message = `Rewound ${uriHyperlink("omp://session/rewound", "session")}`;
		const notice = new StatusNotice(message, {
			action: {
				act: "undo",
				label: "Undo",
				run: () => {
					undone = true;
				},
			},
		});
		const action = notice.describe();
		expect(action.k).toBe("toast");
		if (action.k !== "toast") throw new Error("Expected actionable toast");
		expect(action.p).toEqual({
			text: "Rewound session",
			action: "undo",
			label: "Undo",
			role: "omp.toast.status",
		});
		notice.handleNativeEvent({ type: "action", key: "", act: "undo", mods: [] });
		expect(undone).toBe(true);
		notice.setMessage(message);
		const linked = notice.describe();
		expect(linked.k).toBe("text");
		if (linked.k !== "text") throw new Error("Expected restored native link");
		expect(linked.p?.spans?.[1]?.href).toBe("omp://session/rewound");
	});

	it("keeps toast:false transcript-only even for links and invalidates when re-enabled", () => {
		applyHyperlinkSetting("always");
		const link = uriHyperlink("omp://session/background", "background session");
		const notice = new StatusNotice(link, { toast: false });
		expect(notice.describe()).toBe(EMPTY_NODE);
		expect(notice.render(100).join("\n")).toContain(link);
		notice.setMessage(link);
		expect(notice.describe().k).toBe("text");
		notice.setMessage(link, { toast: false });
		expect(notice.describe()).toBe(EMPTY_NODE);
	});

	it("strips only OSC 8 from cached ANSI rows after explicit off and restores links when enabled", () => {
		applyHyperlinkSetting("always");
		const stLink = uriHyperlink("omp://session/stable", "session");
		const belLink = "\x1b]8;;omp://session/other\x07other\x1b]8;;\x07";
		const message = `\x1b[1m${stLink} ${belLink}\x1b[0m`;
		const notice = new StatusNotice(message);
		const enabled = notice.render(100).join("\n");
		expect(enabled).toContain(stLink);
		expect(enabled).toContain(belLink);
		applyHyperlinkSetting("off");
		const disabled = notice.render(100).join("\n");
		expect(disabled).not.toContain("\x1b]8;");
		expect(disabled).toContain("session other");
		expect(disabled).toContain("\x1b[1m");
		expect(notice.message).toBe(message);
		notice.setMessage(`\x1b[1m${stLink} updated\x1b[0m`);
		const updated = notice.render(100).join("\n");
		expect(updated).not.toContain("\x1b]8;");
		expect(updated).toContain("session updated");
		const ordinary = new StatusNotice("\x1b[1mCopied to clipboard\x1b[0m");
		const ordinaryOff = ordinary.render(100).join("\n");
		applyHyperlinkSetting("always");
		expect(notice.render(100).join("\n")).toContain(stLink);
		expect(ordinary.render(100).join("\n")).toBe(ordinaryOff);
	});
});

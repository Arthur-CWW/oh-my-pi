import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { initTheme, theme } from "../src/theme";
import { buildIrcMessageCard } from "../src/chat/transcript-render-helpers";
import type { CustomMessage } from "../src/chat/messages";
import type { Component } from "../src/tui";
import { applyHyperlinkSetting } from "../src/render/hyperlink";
import { createIrcMessageCard } from "../src/tools/wait";

type Link = { label: string; href: string };
type IncomingDetails = {
	id?: string;
	ids?: string[];
	from: string;
	message: string;
	replyTo?: string;
	broadcast?: boolean;
	senderLinks: Link[];
};
// Captured incoming records always carry details, though a CustomMessage's are optional.
type CapturedIncoming = CustomMessage<IncomingDetails> & { details: IncomingDetails };

// Private, externally captured actual omp-session incomingDetails records only.
// No capture is synthesized here and no private fixture belongs in the repository.
const capturePath = process.env.OMP_IRC_LINK_CAPTURE;
const records: CapturedIncoming[] = capturePath ? JSON.parse(readFileSync(capturePath, "utf8")) : [];
const captureTest = it.skipIf(!capturePath);
const skipReason = "skip: OMP_IRC_LINK_CAPTURE must name an externally captured real incomingDetails JSON array";

function objects(value: unknown): Record<string, unknown>[] {
	if (!value || typeof value !== "object") return [];
	if (Array.isArray(value)) return value.flatMap(objects);
	// Native container nodes retain real component children until reconciliation.
	if ("describe" in value && typeof value.describe === "function") return objects(value.describe());
	return [value as Record<string, unknown>, ...Object.values(value).flatMap(objects)];
}

function nativeLinks(view: unknown): Link[] {
	return objects(view)
		.filter(value => typeof value.href === "string" && typeof value.t === "string")
		.map(value => ({ label: value.t as string, href: value.href as string }));
}

function terminalLinks(text: string): Link[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;([^\x1b\x07]+)(?:\x1b\\|\x07)([\s\S]*?)\x1b\]8;;(?:\x1b\\|\x07)/g)].map(
		match => ({ href: match[1]!, label: Bun.stripANSI(match[2]!) }),
	);
}

function describeCard(card: Component): unknown {
	return (card as Component & { describe(): unknown }).describe();
}

beforeAll(async () => {
	await initTheme();
});
afterEach(() => {
	applyHyperlinkSetting("auto");
});

describe("captured IRC sender identities stay presentation-only", () => {
	captureTest(`requires complete real incoming records (${skipReason})`, () => {
		expect(Array.isArray(records)).toBe(true);
		expect(records.length).toBeGreaterThan(0);
		for (const record of records) {
			expect(record.role).toBe("custom");
			expect(record.customType).toBe("irc:incoming");
			expect(typeof record.content).toBe("string");
			expect(typeof record.timestamp).toBe("number");
			for (const field of [record.details.from, record.details.message]) expect(typeof field).toBe("string");
			if (record.details.id === undefined) {
				expect(Array.isArray(record.details.ids)).toBe(true);
				expect(record.details.ids!.length).toBeGreaterThan(0);
				for (const id of record.details.ids!) expect(typeof id).toBe("string");
			} else expect(typeof record.details.id).toBe("string");
			expect(record.details.senderLinks.length).toBeGreaterThan(0);
			for (const link of record.details.senderLinks) {
				expect(typeof link.label).toBe("string");
				expect(link.href.startsWith("arthur://tern/session/")).toBe(true);
			}
			expect(new Set(record.details.senderLinks.map(link => link.href)).size).toBe(
				record.details.senderLinks.length,
			);
		}
	});

	captureTest(`retains distinct captured identities when their visible labels collide (${skipReason})`, () => {
		applyHyperlinkSetting("always");
		const original = structuredClone(records);
		const capturedLinks = [
			...new Map(records.flatMap(record => record.details.senderLinks).map(link => [link.href, link])).values(),
		];
		expect(capturedLinks.length).toBeGreaterThan(1);
		const base = records.find(record => typeof record.details.id === "string")!;
		expect(base).toBeDefined();
		// Metamorphic presentation-only transformation; the captured bytes stay untouched.
		const senderLinks = capturedLinks.map(link => ({ href: link.href, label: capturedLinks[0]!.label }));
		const transformed = { ...base, details: { ...base.details, senderLinks } };
		const card = buildIrcMessageCard(transformed, () => true);
		expect(nativeLinks(describeCard(card))).toEqual(senderLinks);
		expect(terminalLinks(card.render(4096)[0]!)).toEqual(senderLinks);
		expect(records).toEqual(original);
	});

	captureTest(`preserves every exact identity through shared live/transcript native/VT paths (${skipReason})`, () => {
		for (const record of records) {
			applyHyperlinkSetting("always");
			const original = structuredClone(record);
			let expanded = true;
			const card = buildIrcMessageCard(record, () => expanded);
			// Compare headers only: body markdown can legitimately contain unrelated links.
			expect(terminalLinks(card.render(4096)[0]!)).toEqual(record.details.senderLinks);
			expect(nativeLinks(describeCard(card))).toEqual(record.details.senderLinks);
			expect(objects(describeCard(card)).some(node => node.k === "elapsed")).toBe(true);
			expect(JSON.stringify(objects(describeCard(card)))).toContain(
				JSON.stringify(record.details.message).slice(1, -1),
			);
			const fullCard = card.render(4096).join("\n");
			expanded = false;
			const collapsedCard = card.render(4096).join("\n");
			if (record.details.message.split("\n").filter(line => line.trim()).length > 3) {
				expect(collapsedCard).toContain("more");
				expect(collapsedCard.split("\n").length).toBeLessThan(fullCard.split("\n").length);
			}
			applyHyperlinkSetting("off");
			expect(nativeLinks(describeCard(card))).toEqual([]);
			const off = card.render(4096).join("\n");
			expect(off).not.toContain("\x1b]8;");
			for (const link of record.details.senderLinks)
				expect(Bun.stripANSI(off.split("\n")[0]!)).toContain(link.label);
			expect(record).toEqual(original);
		}
	});
});

it("does not invent session targets for ambiguous Main or an absent sender", () => {
	applyHyperlinkSetting("always");
	for (const from of ["Main", undefined]) {
		const card = createIrcMessageCard({ kind: "incoming", from }, () => true, theme);
		expect(nativeLinks(describeCard(card))).toEqual([]);
		const rendered = card.render(120).join("\n");
		expect(rendered).not.toContain("\x1b]8;");
		expect(Bun.stripANSI(rendered)).toContain(from ?? "?");
	}
});

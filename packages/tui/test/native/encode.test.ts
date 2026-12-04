import { describe, expect, it } from "bun:test";
import {
	encodeTspHelloQuery,
	encodeTspMessage,
	parseTspMessage,
	splitTspMessage,
	TspReader,
} from "@oh-my-pi/pi-tui/native/encode";
import type { TspEvent } from "@oh-my-pi/pi-wire";

const encoder = new TextEncoder();

/** Split a byte stream of APC messages into complete `ESC _ … ESC \` strings. */
function messages(stream: string): string[] {
	return stream
		.split("\x1b\\")
		.filter(Boolean)
		.map(part => `${part}\x1b\\`);
}

describe("TSP framing", () => {
	it("advertises explicit prompt submission alongside native edit and undo", () => {
		const raw = splitTspMessage(encodeTspHelloQuery("test"))!;
		expect(JSON.parse(raw.body)).toEqual({
			q: "hello",
			v: [1],
			app: "omp",
			features: ["edit", "undo", "send"],
			ver: "test",
		});
	});

	it("reassembles a multiline send without altering its supplied text", () => {
		const reader = new TspReader();
		const event: Extract<TspEvent, { ev: "send" }> = {
			ev: "send",
			sf: "s:1",
			id: "a.line/input",
			text: "first\n€漢字🙂\nlast",
		};
		const decoded = messages(encodeTspMessage("e", JSON.stringify(event), undefined, 8)).map(message =>
			reader.feed(message),
		);
		expect(decoded.slice(0, -1).every(message => message === null)).toBe(true);
		expect(decoded.at(-1)).toEqual({ verb: "e", event });
	});

	it("rejects send events without a surface, target or string prompt", () => {
		const valid: Extract<TspEvent, { ev: "send" }> = { ev: "send", sf: "s:1", id: "a.line/input", text: "prompt" };
		for (const event of [
			{ ...valid, sf: undefined },
			{ ...valid, sf: null },
			{ ...valid, sf: 1 },
			{ ...valid, sf: "" },
			{ ...valid, id: undefined },
			{ ...valid, id: null },
			{ ...valid, id: 1 },
			{ ...valid, id: "" },
			{ ...valid, text: undefined },
			{ ...valid, text: null },
			{ ...valid, text: 1 },
			{ ...valid, text: ["prompt"] },
		]) {
			expect(parseTspMessage(encodeTspMessage("e", JSON.stringify(event)))).toBeNull();
		}
		expect(parseTspMessage(encodeTspMessage("e", JSON.stringify({ ...valid, text: "" })))).toEqual({
			verb: "e",
			event: { ...valid, text: "" },
		});
	});

	it("chunks a body over the APC limit and reassembles it byte-exact, never splitting a code point", () => {
		const body = JSON.stringify({ text: 'ab€漢字🙂🙃 é\u001b"quote" '.repeat(9) });
		const limit = 23;
		const chunks = messages(encodeTspMessage("f", body, undefined, limit)).map(message => splitTspMessage(message)!);

		expect(chunks.length).toBeGreaterThan(1);
		const ids = new Set(chunks.map(chunk => chunk.params.c));
		expect(ids.size).toBe(1);
		expect(chunks.map(chunk => chunk.params.m)).toEqual([...Array(chunks.length - 1).fill("1"), undefined]);
		for (const chunk of chunks) {
			expect(chunk.verb).toBe("f");
			expect(Object.keys(chunk.params).every(key => key === "c" || key === "m")).toBe(true);
			expect(encoder.encode(chunk.body).length).toBeLessThanOrEqual(limit);
			// Each chunk is whole UTF-8: no lone surrogates survive encoding.
			expect(chunk.body.isWellFormed()).toBe(true);
			expect(chunk.body).not.toContain("\x1b");
		}
		const joined = Buffer.concat(chunks.map(chunk => encoder.encode(chunk.body)));
		expect(joined.equals(Buffer.from(encoder.encode(body)))).toBe(true);
	});

	it("keeps every chunked APC frame within the total-byte limit including prefix, params and ST", () => {
		const cases = [
			{
				body: '{"sf":"s1","s":9,"ops":[["text","log","append","0123456789abcdefghij"]]}',
				limit: 44,
			},
			{
				body: '{"sf":"s1","s":2,"ops":[["text","m","append","héllo wörld ✓ 𝄞 done"]]}',
				limit: 32,
			},
			{
				body: '{"sf":"s1","s":3,"ops":[["text","m","replace","xab=1;q"]]}',
				limit: 60,
			},
			{
				// Every cut point in the first chunk's body budget leads with a parameter-shaped segment
				// (`z...z=1;`): chunkEnd must stay within budget AND reassemble to the exact JSON value.
				body: '{"k":"zzzzzzzzzzzzzzzz=1;"}',
				limit: 30,
			},
			{
				// Dense parameter-shaped run across multiple chunks.
				body: JSON.stringify({ msg: "a=1;b=2;c=3;d=4;e=5;f=6;g=7;h=8;" }),
				limit: 28,
			},
		];
		for (const { body, limit } of cases) {
			const stream = encodeTspMessage("f", body, undefined, limit);
			const frames = messages(stream);
			expect(frames.length).toBeGreaterThan(1);
			for (const raw of frames) {
				expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(limit);
			}
			const chunks = frames.map(raw => splitTspMessage(raw)!);
			expect(chunks.every(Boolean)).toBe(true);
			expect(chunks.every(chunk => chunk.body.isWellFormed())).toBe(true);
			expect(chunks.every(chunk => Object.keys(chunk.params).every(key => key === "c" || key === "m"))).toBe(true);
			const reassembled = chunks.map(chunk => chunk.body).join("");
			expect(JSON.parse(reassembled)).toEqual(JSON.parse(body));
		}
	});

	it("never cuts where the next chunk would lead with a parameter-shaped segment", () => {
		const event: TspEvent = { ev: "error", msg: "aaaaaaaaaax=1;tail-padding-to-force-chunking" };
		const body = JSON.stringify(event);
		// A cut at the body budget would start the next chunk with `x=1;`.
		const bodyIndex = body.indexOf("x=1;");
		const stream = encodeTspMessage("e", body, undefined, bodyIndex + 19);
		const chunks = messages(stream).map(message => splitTspMessage(message)!);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(chunk.body).not.toStartWith("x=1;");
			expect(Object.keys(chunk.params).every(key => key === "c" || key === "m")).toBe(true);
		}
		expect(chunks.map(chunk => chunk.body).join("")).toBe(body);
		const reader = new TspReader();
		const decoded = messages(stream).map(message => reader.feed(message));
		expect(decoded.at(-1)).toEqual({ verb: "e", event });
	});

	it("cuts a large base64 body within the total APC limit, with its parameters on the first chunk only", () => {
		const body = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString("base64");
		const limit = 8192;
		const frames = messages(encodeTspMessage("b", body, { mime: "image/png" }, limit));
		expect(frames.length).toBeGreaterThan(1);
		for (const raw of frames) {
			expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(limit);
		}
		const chunks = frames.map(message => splitTspMessage(message)!);
		expect(chunks[0]!.params).toEqual({ mime: "image/png", c: chunks[0]!.params.c!, m: "1" });
		expect(chunks.at(-1)!.params).toEqual({ c: chunks[0]!.params.c! });
		expect(chunks.map(chunk => chunk.body).join("")).toBe(body);
	});

	it("sends a frame at the exact total-byte limit unchunked and chunks one byte larger", () => {
		const limit = 40;
		// Framing overhead for verb "f" with no params is `\x1b_tsp;f;` (8) + `\x1b\\` (2) = 10 bytes.
		const exactBody = "x".repeat(limit - 10);
		const exactStream = encodeTspMessage("f", exactBody, undefined, limit);
		expect(exactStream).toBe(`\x1b_tsp;f;${exactBody}\x1b\\`);
		expect(Buffer.byteLength(exactStream, "utf8")).toBe(limit);

		const overBody = "x".repeat(limit - 9);
		const overFrames = messages(encodeTspMessage("f", overBody, undefined, limit));
		expect(overFrames.length).toBe(2);
		for (const raw of overFrames) {
			expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(limit);
		}
		expect(overFrames.map(raw => splitTspMessage(raw)!.body).join("")).toBe(overBody);
	});

	it("reassembles chunked terminal events and tolerates unknown fields", () => {
		const reader = new TspReader();
		const event = JSON.stringify({ ev: "toggle", sf: "s:1", id: "a.b", collapsed: false, future: { x: 1 } });
		const decoded = messages(encodeTspMessage("e", event, undefined, 8)).map(message => reader.feed(message));
		expect(decoded.slice(0, -1).every(message => message === null)).toBe(true);
		// Unknown fields survive decoding untouched.
		const last: unknown = decoded.at(-1);
		expect(last).toEqual({
			verb: "e",
			event: { ev: "toggle", sf: "s:1", id: "a.b", collapsed: false, future: { x: 1 } },
		});
	});

	it("decodes prefs change events whatever their value", () => {
		for (const value of [true, 50, "branch", ["c", "a"], null]) {
			const event = { ev: "change", sf: "s:1", id: "pf", item: "task.isolation.merge", value };
			const decoded: unknown = parseTspMessage(`\x1b_tsp;e;${JSON.stringify(event)}\x1b\\`);
			expect(decoded).toEqual({ verb: "e", event });
		}
		expect(parseTspMessage('\x1b_tsp;e;{"ev":"change","sf":"s:1","id":"pf"}\x1b\\')).toBeNull();
	});

	it("rejects malformed replies and events", () => {
		expect(parseTspMessage('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern"}\x1b\\')).toBeNull();
		expect(parseTspMessage('\x1b_tsp;e;{"ev":"ack"}\x1b\\')).toBeNull();
		expect(parseTspMessage("\x1b_tsp;e;{not json\x1b\\")).toBeNull();
		expect(parseTspMessage('\x1b_tsp;f;{"sf":"s:1","s":1,"ops":[]}\x1b\\')).toBeNull();
		expect(parseTspMessage('\x1b_25a1;e;{"ev":"ack","s":1}\x1b\\')).toBeNull();
		const tolerant: unknown = parseTspMessage(
			'\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":["col"],"x":2}\x1b\\',
		);
		expect(tolerant).toEqual({
			verb: "r",
			reply: { r: "hello", v: 1, term: "tern", kinds: ["col"], x: 2 },
		});
	});
});

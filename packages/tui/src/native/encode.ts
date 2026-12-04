/**
 * Tern Surface Protocol framing: `ESC _ tsp ; <verb> [; k=v]* ; <body> ESC \`.
 *
 * Bodies are UTF-8 JSON (JSON escapes every control character, so a body can
 * never contain ESC or BEL) or base64 for blob chunks. A body larger than the
 * negotiated `apc` limit is split across messages with the same verb, tagged
 * `c=<chunk-id>`, with `m=1` on every chunk but the last; the receiver joins
 * the bodies byte-wise. Chunks split on code-point boundaries, so every chunk
 * is valid UTF-8 on its own and the joined bytes equal the original body, and
 * never where the next chunk would lead with a `key=value;` segment the
 * receiver would read as a parameter (Tern's `tsp_chunks`).
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import {
	TSP_APC_ID,
	TSP_DEFAULT_APC_LIMIT,
	TSP_VERSION,
	type TspEvent,
	type TspReply,
	type TspVerb,
} from "@oh-my-pi/pi-wire";

const APC = "\x1b_";
const ST = "\x1b\\";
/** Every TSP message starts with this. */
export const TSP_PREFIX = `${APC}${TSP_APC_ID};`;
/** TSP input framing through ConPTY, whose input parser discards APC. */
export const TSP_OSC_PREFIX = `\x1b]877;${TSP_APC_ID};`;

/** The terminal's hello reply. */
export type TspHello = Extract<TspReply, { r: "hello" }>;

/** A decoded terminal → program message. */
export type TspIncoming = { verb: "r"; reply: TspReply } | { verb: "e"; event: TspEvent };

/** Message parameters (`k=v`, ASCII, never containing `;`). */
export type TspParams = Readonly<Record<string, string | number>>;

let nextChunkId = 1;

/** Whether `bytes` from `at` leads with a `key=value;` segment, which a receiver reads as one more parameter. */
function leadsWithParameter(bytes: Uint8Array, at: number): boolean {
	let i = at;
	// Key bytes: `[A-Za-z0-9_-]`.
	for (; i < bytes.length; i++) {
		const b = bytes[i]!;
		if (
			!((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b === 0x2d)
		)
			break;
	}
	if (i === at || bytes[i] !== 0x3d) return false;
	i++;
	// Value bytes: printable ASCII other than `;`.
	while (i < bytes.length && bytes[i]! >= 0x21 && bytes[i]! <= 0x7e && bytes[i] !== 0x3b) i++;
	return bytes[i] === 0x3b;
}

/**
 * Where the chunk of `bytes` starting at `start` ends: the safe cut nearest
 * below `start + budget` (above `start`). A cut is safe on a UTF-8 character
 * boundary where the rest doesn't lead with a parameter-shaped segment.
 * Returns `-1` when no parameter-safe cut exists within `budget` (so the caller
 * can escape `;` in JSON payloads rather than emitting a chunk that
 * `splitTspMessage` would misparse as a parameter).
 */
function chunkEnd(bytes: Uint8Array, start: number, budget: number, allowParamLeading: boolean): number {
	const target = start + budget;
	if (target >= bytes.length) return bytes.length;
	const isCharStart = (at: number): boolean => (bytes[at]! & 0xc0) !== 0x80;
	for (let at = target; at > start; at--) {
		if (isCharStart(at) && !leadsWithParameter(bytes, at)) return at;
	}
	if (!allowParamLeading) return -1;
	for (let at = target; at > start; at--) {
		if (isCharStart(at)) return at;
	}
	let at = start + 1;
	while (at < bytes.length && !isCharStart(at)) at++;
	return at;
}

/**
 * Chunk bodies for `body` of `byteLength` UTF-8 bytes, fitting each chunk's
 * body within its per-chunk byte budget (`firstBudget` for chunk 0,
 * `nextBudget` for middle chunks, `lastBudget` when the remainder fits in the
 * final chunk without `;m=1`). Pure ASCII without `;` (every base64 blob) has
 * no parameter-shaped segment and no multibyte character, so it is cut at the
 * exact budget. Returns `null` when `allowParamLeading` is false and a cut
 * would otherwise lead with a parameter-shaped segment.
 */
function chunkBodies(
	body: string,
	byteLength: number,
	firstBudget: number,
	nextBudget: number,
	lastBudget: number,
	allowParamLeading: boolean,
): string[] | null {
	const pieces: string[] = [];
	if (byteLength === body.length && !body.includes(";")) {
		for (let at = 0; at < body.length; ) {
			const budget = at === 0 ? firstBudget : body.length - at <= lastBudget ? lastBudget : nextBudget;
			const end = Math.min(body.length, at + budget);
			pieces.push(body.slice(at, end));
			at = end;
		}
		return pieces;
	}
	const bytes = Buffer.from(body, "utf8");
	for (let start = 0; start < bytes.length; ) {
		const budget = start === 0 ? firstBudget : bytes.length - start <= lastBudget ? lastBudget : nextBudget;
		const end = chunkEnd(bytes, start, budget, allowParamLeading);
		if (end === -1) return null;
		pieces.push(bytes.toString("utf8", start, end));
		start = end;
	}
	return pieces;
}

function frame(verb: TspVerb, params: string, body: string): string {
	return `${TSP_PREFIX}${verb}${params};${body}${ST}`;
}

function encodeParams(params: TspParams | undefined): string {
	if (!params) return "";
	let out = "";
	for (const key in params) out += `;${key}=${params[key]}`;
	return out;
}

/**
 * Encode one logical message, chunked when the full APC frame (`ESC _ tsp;… ESC \`)
 * exceeds `limit` UTF-8 bytes: the first chunk carries `params`, every chunk
 * `c=<id>` and all but the last `m=1`. Every emitted APC frame stays within
 * `limit` total bytes (including prefix, verb, params, `;`, body, and ST).
 */
export function encodeTspMessage(
	verb: TspVerb,
	body: string,
	params?: TspParams,
	limit: number = TSP_DEFAULT_APC_LIMIT,
): string {
	const maxBytes = Math.max(1, Math.trunc(limit));
	const base = encodeParams(params);
	const unchunkedOverhead = Buffer.byteLength(frame(verb, base, ""), "utf8");
	const unchunkedBudget = maxBytes - unchunkedOverhead;
	// Fast path: ASCII-length bound first, exact byte count only near the limit.
	if (unchunkedBudget >= 0 && body.length * 3 <= unchunkedBudget) return frame(verb, base, body);
	const byteLength = Buffer.byteLength(body, "utf8");
	if (byteLength <= unchunkedBudget) return frame(verb, base, body);
	const chunkId = (nextChunkId++).toString(36);
	const firstMoreOverhead = Buffer.byteLength(frame(verb, `${base};c=${chunkId};m=1`, ""), "utf8");
	const nextMoreOverhead = Buffer.byteLength(frame(verb, `;c=${chunkId};m=1`, ""), "utf8");
	const nextLastOverhead = Buffer.byteLength(frame(verb, `;c=${chunkId}`, ""), "utf8");
	const firstBudget = Math.max(1, maxBytes - firstMoreOverhead);
	const nextBudget = Math.max(1, maxBytes - nextMoreOverhead);
	const lastBudget = Math.max(1, maxBytes - nextLastOverhead);
	const canEscapeJsonSemicolon = verb !== "b" && body.includes(";");
	let pieces = chunkBodies(body, byteLength, firstBudget, nextBudget, lastBudget, !canEscapeJsonSemicolon);
	if (pieces === null) {
		// `;` is never a JSON structural character (only inside string literals): escaping it as `\u003b`
		// prevents any continuation chunk from starting with a `key=value;` parameter-shaped segment while
		// preserving the exact decoded JSON value and strict APC byte budget.
		const escaped = body.replaceAll(";", "\\u003b");
		pieces = chunkBodies(escaped, Buffer.byteLength(escaped, "utf8"), firstBudget, nextBudget, lastBudget, true)!;
	}
	let out = "";
	for (let i = 0; i < pieces.length; i++) {
		const more = i < pieces.length - 1 ? ";m=1" : "";
		out += frame(verb, `${i === 0 ? base : ""};c=${chunkId}${more}`, pieces[i]!);
	}
	return out;
}

/** Encode a JSON message body. */
export function encodeTspJson(verb: TspVerb, value: unknown, params?: TspParams, limit?: number): string {
	return encodeTspMessage(verb, JSON.stringify(value), params, limit);
}

/**
 * The `hello` query; callers follow it with a DA1 sentinel. `features: ["edit"]`
 * tells the terminal that omp applies its `edit` events (Tern SDK,
 * `protocol/input.md`), so it may keep a native selection in omp's editors;
 * without it, every key stays omp's. `"undo"` says omp applies `undo` events,
 * so the terminal may turn ⌃Z in a field into one.
 * `"send"` accepts an explicit prompt for a live composer without simulating keys.
 */
export function encodeTspHelloQuery(version?: string): string {
	return encodeTspJson("q", {
		q: "hello",
		v: [TSP_VERSION],
		app: "omp",
		features: ["edit", "undo", "send"],
		ver: version,
	});
}

/** One decoded APC message: verb, parameters and raw body. */
export interface TspRawMessage {
	verb: string;
	params: Record<string, string>;
	body: string;
}

const PARAM_PATTERN = /^[A-Za-z0-9_-]+=[\x21-\x3a\x3c-\x7e]*$/;

/** Split a complete `ESC _ tsp;… ESC \` string into verb, parameters and body; null when it isn't one. */
export function splitTspMessage(sequence: string): TspRawMessage | null {
	if (!sequence.startsWith(TSP_PREFIX) || !sequence.endsWith(ST)) return null;
	const inner = sequence.slice(TSP_PREFIX.length, -ST.length);
	let semi = inner.indexOf(";");
	if (semi <= 0) return semi === -1 && inner.length > 0 ? { verb: inner, params: {}, body: "" } : null;
	const verb = inner.slice(0, semi);
	const params: Record<string, string> = {};
	let pos = semi + 1;
	// A segment is a parameter only when another `;` follows it; the body is the rest.
	for (;;) {
		semi = inner.indexOf(";", pos);
		if (semi === -1) break;
		const segment = inner.slice(pos, semi);
		if (!PARAM_PATTERN.test(segment)) break;
		const eq = segment.indexOf("=");
		params[segment.slice(0, eq)] = segment.slice(eq + 1);
		pos = semi + 1;
	}
	return { verb, params, body: inner.slice(pos) };
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function decodeReply(value: Record<string, unknown>): TspReply | null {
	if (value.r === "hello") {
		if (typeof value.v !== "number" || typeof value.term !== "string" || !isStringArray(value.kinds)) return null;
		return value as TspHello;
	}
	if (value.r === "blobs") return isStringArray(value.have) ? (value as TspReply) : null;
	return null;
}

const EVENT_REQUIRED: Readonly<Record<string, Readonly<Record<string, "string" | "number" | "boolean" | "array">>>> = {
	ack: { s: "number" },
	resize: { cols: "number" },
	theme: { dark: "boolean" },
	motion: { reduce: "boolean" },
	features: { features: "array" },
	visible: { visible: "boolean" },
	toggle: { id: "string", collapsed: "boolean" },
	select: { id: "string", item: "string" },
	activate: { id: "string", item: "string" },
	action: { id: "string", act: "string" },
	// `value` varies by control (boolean, number, string, string[], null): the handler checks it.
	change: { id: "string", item: "string" },
	edit: { id: "string", from: "number", to: "number", text: "string", cursor: "number", len: "number" },
	undo: { id: "string" },
	focus: { id: "string" },
	error: { msg: "string" },
	gone: { ids: "array" },
};

function decodeEvent(value: Record<string, unknown>): TspEvent | null {
	if (typeof value.ev !== "string") return null;
	if (value.ev === "send") {
		const { sf, id, text } = value;
		if (typeof sf !== "string" || !sf || typeof id !== "string" || !id || typeof text !== "string") return null;
		return { ev: "send", sf, id, text };
	}
	const required = EVENT_REQUIRED[value.ev];
	if (!required) return null;
	for (const key in required) {
		const want = required[key];
		const got = value[key];
		if (want === "array" ? !isStringArray(got) : typeof got !== want) return null;
	}
	return value as TspEvent;
}

/**
 * Reassembles chunked terminal → program messages and decodes replies and
 * events. Unknown verbs, unknown events and unknown fields are tolerated
 * (ignored or passed through); malformed input yields null.
 */
export class TspReader {
	#chunks = new Map<string, string>();

	/** Feed one complete APC string. Returns the decoded message once complete, else null. */
	feed(sequence: string): TspIncoming | null {
		const raw = splitTspMessage(sequence);
		if (!raw) return null;
		let body = raw.body;
		const chunkId = raw.params.c;
		if (chunkId !== undefined) {
			const joined = (this.#chunks.get(chunkId) ?? "") + body;
			if (raw.params.m === "1") {
				this.#chunks.set(chunkId, joined);
				return null;
			}
			this.#chunks.delete(chunkId);
			body = joined;
		}
		return decodeTspBody(raw.verb, body);
	}
}

/** Decode an unchunked reply/event body. Null for malformed JSON, missing fields or program → terminal verbs. */
export function decodeTspBody(verb: string, body: string): TspIncoming | null {
	if (verb !== "r" && verb !== "e") return null;
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	if (verb === "r") {
		const reply = decodeReply(value);
		return reply ? { verb, reply } : null;
	}
	const event = decodeEvent(value);
	return event ? { verb, event } : null;
}

/** Decode one complete, unchunked terminal → program message. */
export function parseTspMessage(sequence: string): TspIncoming | null {
	const raw = splitTspMessage(sequence);
	return raw && raw.params.m !== "1" ? decodeTspBody(raw.verb, raw.body) : null;
}

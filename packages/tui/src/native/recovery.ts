import { TSP_TEXT_KINDS, type TspNode, type TspOp } from "@oh-my-pi/pi-wire";
import { getNativeBlob, type NativeBlob } from "./blobs";

/** Bound a logical `f` independently of Tern's physical APC chunk limit. */
export const RECOVERY_MAX_OPS = 512;
export const RECOVERY_MAX_BYTES = 48 * 1024;
const RECOVERY_SLICE_MS = 6;
// JSON takes at most six bytes per UTF-16 code unit. Leave room for ids/envelopes.
const TEXT_PART = 4096;
const TEXT_KINDS: ReadonlySet<string> = new Set(TSP_TEXT_KINDS);

function* textParts(text: string): Generator<string> {
	for (let start = 0; start < text.length;) {
		let end = Math.min(start + TEXT_PART, text.length);
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		yield text.slice(start, end);
		start = end;
	}
}

function* splitText(ops: Iterable<TspOp>): Generator<TspOp> {
	for (const op of ops) {
		if (op[0] === "text" && op[3].length > TEXT_PART) {
			let mode = op[2];
			for (const part of textParts(op[3])) {
				yield ["text", op[1], mode, part];
				mode = "append";
			}
			continue;
		}
		if (op[0] === "splice" && op[4].length > TEXT_PART) {
			let at = op[2];
			let del = op[3];
			for (const part of textParts(op[4])) {
				yield ["splice", op[1], at, del, part];
				at += part.length;
				del = 0;
			}
			continue;
		}
		// Cold recovery yields shallow adds. Keep regular dock subtree adds intact.
		if (op[0] !== "add" || op[4].c || !TEXT_KINDS.has(op[4].k)) {
			yield op;
			continue;
		}
		const node = op[4];
		const p = node.p as Record<string, unknown> | undefined;
		if (typeof p?.text !== "string" || p.text.length <= TEXT_PART) {
			yield op;
			continue;
		}
		const { text, ...rest } = p;
		const caret: Record<string, unknown> = {};
		if (node.k === "editor" || node.k === "input") {
			for (const key of ["cursor", "anchor"] as const) {
				if (rest[key] === undefined) continue;
				caret[key] = rest[key];
				delete rest[key];
			}
		}
		yield ["add", op[1], op[2], op[3], { ...node, p: rest } as TspNode];
		for (const part of textParts(text)) yield ["text", op[1], "append", part];
		if (Object.keys(caret).length > 0) yield ["set", op[1], caret];
	}
}

interface SerializedOp {
	readonly op: TspOp;
	readonly json: string;
	readonly bytes: number;
	/** A blob in a deferred add must survive the yield between packets. */
	readonly blob?: NativeBlob;
}

export class RecoveryFrames {
	readonly #ops: Iterator<TspOp>;
	#pending: SerializedOp | undefined;
	done = false;

	constructor(ops: Iterable<TspOp>) {
		this.#ops = splitText(ops);
	}

	take(sf: string, seq: number, filter?: (op: TspOp) => TspOp | null): { ops: TspOp[]; json: string } {
		const deadline = performance.now() + RECOVERY_SLICE_MS;
		const prefix = `{"sf":${JSON.stringify(sf)},"s":${seq},"ops":[`;
		let bytes = Buffer.byteLength(prefix) + 2;
		const ops: TspOp[] = [];
		const serialized: string[] = [];
		for (;;) {
			const pending = this.#pending;
			let raw: TspOp;
			if (pending) raw = pending.op;
			else {
				const next = this.#ops.next();
				if (next.done) {
					this.done = true;
					break;
				}
				raw = next.value;
			}
			const op = filter ? filter(raw) : raw;
			if (op === null) {
				this.#pending = undefined;
				if (performance.now() >= deadline) break;
				continue;
			}
			let item = pending;
			if (!item || op !== raw) {
				const json = JSON.stringify(op);
				item = { op, json, bytes: Buffer.byteLength(json) };
			}
			const size = item.bytes + (ops.length > 0 ? 1 : 0);
			if (ops.length > 0 && bytes + size > RECOVERY_MAX_BYTES) {
				const op = item.op;
				const blob = op[0] === "add" && op[4].k === "image" && op[4].p?.blob;
				this.#pending = blob ? { ...item, blob: getNativeBlob(blob) } : item;
				break;
			}
			// Some v1 values (a table's rows, for example) are atomic. Never truncate them:
			// send an oversized single op by itself and let APC chunking transport it.
			if (item.blob) getNativeBlob(item.blob.id);
			this.#pending = undefined;
			ops.push(item.op);
			serialized.push(item.json);
			bytes += size;
			if (ops.length === RECOVERY_MAX_OPS || bytes >= RECOVERY_MAX_BYTES || performance.now() >= deadline) break;
		}
		return { ops, json: `${prefix}${serialized.join(",")}]}` };
	}
}

/** The desktop wire is deliberately finite: oversized frames fail the connection. */
export const MAX_COMPUTER_WIRE_BYTES = 64 * 1024 * 1024;
export const MAX_COMPUTER_CAPTURE_BYTES = 24 * 1024 * 1024;

export async function* computerWireMessages(stream: AsyncIterable<string | Uint8Array>): AsyncGenerator<unknown> {
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	for await (const chunk of stream) {
		const bytes =
			typeof chunk === "string"
				? Buffer.from(chunk)
				: Buffer.isBuffer(chunk)
					? chunk
					: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		let start = 0;
		for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
			const frameBytes = pendingBytes + end - start;
			if (frameBytes > MAX_COMPUTER_WIRE_BYTES) throw new Error("Computer SSH frame exceeds limit");
			const suffix = bytes.subarray(start, end);
			const line =
				pendingBytes === 0
					? suffix.toString("utf8")
					: Buffer.concat([...pending, suffix], frameBytes).toString("utf8");
			pending = [];
			pendingBytes = 0;
			start = end + 1;
			if (line.length) yield JSON.parse(line);
		}
		const remaining = bytes.length - start;
		if (pendingBytes + remaining > MAX_COMPUTER_WIRE_BYTES) throw new Error("Computer SSH frame exceeds limit");
		if (remaining) {
			pending.push(bytes.subarray(start));
			pendingBytes += remaining;
		}
	}
	if (pendingBytes) throw new Error("Computer SSH connection ended inside a frame");
}

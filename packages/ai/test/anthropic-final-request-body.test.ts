import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { finalizeAnthropicRequestBody } from "../src/index";
import { getAnthropicRequestBodySnapshot } from "../src/providers/anthropic-client";

// Actual OAuth Haiku native pre-dispatch capture, 2026-10-23, with four 1h markers.
// Private captured bytes stay outside the repository. Point this variable at the
// verified fixture, e.g. /run/user/1000/cachekeeper-native-wire-capture/rawwire.json.
const capturePath = process.env.OMP_NATIVE_REQUEST_CAPTURE;
const captureSha256 = "d3803124a9d9a6c9b57eb93afb8a72a7498d7411dcae821fce69237925127bbc";
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("actual native Anthropic transport body proof", () => {
	const captured = async () => {
		if (!capturePath) throw new Error("OMP_NATIVE_REQUEST_CAPTURE is required");
		const bytes = await readFile(capturePath);
		expect(sha256(bytes)).toBe(captureSha256);
		return bytes.toString("utf8");
	};

	test.skipIf(!capturePath)(
		"changes only the anchored billing attestation on a genuine OAuth capture (requires OMP_NATIVE_REQUEST_CAPTURE)",
		async () => {
			const original = await captured();
			const finalized = finalizeAnthropicRequestBody(original);
			const before = JSON.parse(original);
			const after = JSON.parse(finalized);
			expect(before.system[0].text).toContain("cch=00000");
			expect(after.system[0].text).toMatch(/cch=[0-9a-f]{5}/);
			expect(after.system[0].text).not.toBe(before.system[0].text);
			after.system[0].text = before.system[0].text;
			expect(after).toEqual(before);
			expect(finalizeAnthropicRequestBody(finalized)).toBe(finalized);
		},
	);

	test.skipIf(!capturePath)(
		"decodes actual attested JSON and binds identity or gzip proof to physical bytes (requires OMP_NATIVE_REQUEST_CAPTURE)",
		async () => {
			const finalBody = finalizeAnthropicRequestBody(await captured());
			for (const contentEncoding of ["identity", "gzip"] as const) {
				const body = contentEncoding === "gzip" ? gzipSync(finalBody) : new TextEncoder().encode(finalBody);
				const proof = getAnthropicRequestBodySnapshot({ body, headers: { "content-encoding": contentEncoding } });
				expect(proof.body).toBe(finalBody);
				expect(proof.transport).toEqual({ contentEncoding, bodySha256: sha256(body), bodyBytes: body.byteLength });
				expect(Object.isFrozen(proof.transport)).toBe(true);
				if (contentEncoding === "gzip") {
					expect(proof.transport.bodySha256).not.toBe(sha256(finalBody));
					expect(() =>
						getAnthropicRequestBodySnapshot({
							body: body.subarray(0, body.length - 8),
							headers: { "content-encoding": "gzip" },
						}),
					).toThrow();
				}
			}
			const stringProof = getAnthropicRequestBodySnapshot({ body: finalBody });
			expect(stringProof.body).toBe(finalBody);
			expect(stringProof.transport.contentEncoding).toBe("identity");
			expect(stringProof.transport.bodySha256).toBe(sha256(finalBody));
		},
	);
});

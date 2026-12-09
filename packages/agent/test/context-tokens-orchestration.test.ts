import { describe, expect, it } from "bun:test";
import { calculateContextTokens, calculatePromptTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Usage } from "@oh-my-pi/pi-ai";

function usage(overrides: Partial<Usage>): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

describe("calculateContextTokens", () => {
	it("excludes provider orchestration tokens from context sizing", () => {
		// Codex-style turn: conversation prefix is ~186k, orchestration adds 5.5k;
		// context sizing must stay on the conversation, not the billable total.
		const u = usage({
			input: 5_517,
			output: 29,
			cacheRead: 181_248,
			cacheWrite: 0,
			totalTokens: 186_794 + 5_629,
			orchestration: { input: 5_629 },
		});
		expect(calculateContextTokens(u)).toBe(186_794);
		expect(calculatePromptTokens(u)).toBe(5_517 + 181_248);
	});

	it("keeps native totalTokens when no orchestration sidecar is present", () => {
		const u = usage({ input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115 });
		expect(calculateContextTokens(u)).toBe(115);
	});

	it("prefers finite positive usage.contextTokens over summed multi-step totalTokens and input+cacheRead", () => {
		// Regression for session 01a238cd entry 170b742b: a multi-step native Neon turn sums
		// cacheRead across internal tool steps (~937k) while actual context occupancy is 236,380.
		const u = usage({
			input: 13_712,
			output: 2_390,
			cacheRead: 921_396,
			cacheWrite: 0,
			totalTokens: 937_498,
			contextTokens: 236_380,
		});
		expect(calculateContextTokens(u)).toBe(236_380);
		expect(calculatePromptTokens(u)).toBe(236_380);
	});

	it("falls back when usage.contextTokens is zero, negative, or non-finite", () => {
		const base = { input: 1_000, output: 200, cacheRead: 5_000, cacheWrite: 0, totalTokens: 6_200 };
		for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const u = usage({ ...base, contextTokens: invalid });
			expect(calculateContextTokens(u)).toBe(6_200);
			expect(calculatePromptTokens(u)).toBe(6_000);
		}
	});
});

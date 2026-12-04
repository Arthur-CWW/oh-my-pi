import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";

it("bundles only Neon with flat API-equivalent Antigravity CLI rates", () => {
	const neon = getBundledModel("antigravity-cli", "gemini-4-neon");
	expect(neon.cost).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 });
	for (const sibling of getBundledModels("antigravity-cli")) {
		if (sibling !== neon) expect(sibling.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	}
});

it("antigravity-cli Gemini 4 Neon offers only agy's thought levels, defaulting to high", () => {
	// agy rejects a `thought_level` its roster omits ("Thinking level 'minimal' is not offered"),
	// and Neon opens at `high` rather than the `medium` its siblings default to.
	const model = buildModel({
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		baseUrl: "https://antigravity.google",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 262_144,
	});

	expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
	expect(model.thinking?.defaultLevel).toBe(Effort.High);
});

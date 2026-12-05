import { beforeAll, expect, it } from "bun:test";
import { createStartupStatusLine } from "../src/status-line/startup";
import { initTheme } from "../src/theme";

beforeAll(async () => {
	await initTheme();
});

it("keeps fallback visible in ANSI and native composer facts even when hook statuses are disabled", () => {
	const line = createStartupStatusLine({
		settings: { preset: "minimal", leftSegments: [], rightSegments: [], showHookStatus: false },
		gitEnabled: false,
		autoThinking: false,
		fastMode: false,
		usingSubscription: false,
		autoCompactEnabled: false,
		compactionBoundaries: null,
	});
	try {
		const warning = "FALLBACK serving openai-codex/gpt-6.1-sol (requested antigravity-cli/gemini-4-neon)";
		line.setModelFallbackStatus(warning);
		expect(line.render(200).join("\n")).toContain(warning);
		expect(JSON.stringify(line.describeComposerFacts())).toContain(warning);
		line.setModelFallbackStatus(undefined);
		expect(line.render(200).join("\n")).not.toContain("FALLBACK");
		expect(JSON.stringify(line.describeComposerFacts())).not.toContain("FALLBACK");
	} finally {
		line.dispose();
	}
});

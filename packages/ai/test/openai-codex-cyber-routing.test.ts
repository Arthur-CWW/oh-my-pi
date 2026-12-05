import { describe, expect, it } from "bun:test";
import { codexCyberDecision } from "../src/providers/openai-codex/cyber-routing";

// HskH3H5.jsonl:305, 2026-11-17: exact recorded provider error, not a policy refusal.
const hardware =
	"Codex error event: You’re approved for Daybreak Blue, but this response cannot be shown as this session was not authenticated with one of your authorized hardware keys. Please re-authenticate with your hardware key and try your request again. (code=cyber_policy)";

describe("Codex cyber routing decision", () => {
	it("classifies the recorded hardware-key payload as authentication for every route", () => {
		for (const model of ["gpt-6.1-sol", "gpt-6-sol", "gpt-daybreak-blue-latest", "gpt-6.1-terra"]) {
			expect(codexCyberDecision(hardware, model)).toBe("reauth");
			expect(codexCyberDecision({ code: "cyber_policy", message: hardware }, model)).toBe("reauth");
		}
	});

	it("routes only explicit cyber_policy failures on Sol, never unrelated errors or other model families", () => {
		// Synthetic parser inputs; no request is made and no refusal is provoked.
		for (const error of [{ code: "cyber_policy", message: "" }, "Codex error event: blocked (code=cyber_policy)"]) {
			for (const model of ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-sol-2026-11-08"])
				expect(codexCyberDecision(error, model)).toBe("daybreak");
			for (const model of ["gpt-6.1-terra", "gpt-6-luna", "gpt-daybreak-blue-latest", "claude-opus-5-5"])
				expect(codexCyberDecision(error, model)).toBeUndefined();
		}
		for (const code of ["rate_limit_exceeded", "access_program_not_enabled", "invalid_access_program", "401", ""])
			expect(codexCyberDecision({ code, message: "ordinary failure" }, "gpt-6.1-sol")).toBeUndefined();
	});
});

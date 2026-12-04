import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveAgentModelSelection, resolveCliModel, resolveModelOverride, resolveModelScope, resolveRoutedModelSelector } from "../src/config/model-resolver";
import { providerModelOverrides, remapProviderModelSelector } from "../src/config/provider-model-overrides";
import { Settings } from "../src/config/settings";

const target = "antigravity-cli/gemini-4-neon";
const overrides = { anthropic: target };
const neon = buildModel({
	id: "gemini-4-neon", name: "Neon", api: "antigravity-acp", provider: "antigravity-cli",
	baseUrl: "https://antigravity.google", reasoning: true, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1048576, maxTokens: 262144,
});

test("provider policy is opt-in, provider-qualified and preserves effort", () => {
	for (const suffix of ["", ":high", ":xhigh"]) {
		const original = `anthropic/retired-explicit-model${suffix}`;
		expect(remapProviderModelSelector(original, {})).toBe(original);
		expect(remapProviderModelSelector(original, overrides)).toBe(`${target}${suffix}`);
	}
	expect(remapProviderModelSelector("claude-opus", overrides)).toBe("claude-opus");
	expect(remapProviderModelSelector("openai-codex/gpt-6.1-sol:high", overrides)).toBe("openai-codex/gpt-6.1-sol:high");
});

test("bundled explicit agents, strict revive selectors, CLI and glob scope share the policy", async () => {
	const settings = Settings.isolated({ providerModelOverrides: overrides });
	const registry = { getAvailable: () => [neon], getAll: () => [neon] };
	for (const effort of ["high", "xhigh"]) {
		const selection = resolveAgentModelSelection({ agentModel: `anthropic/old-opus:${effort}`, settings });
		for (const exactOnly of [false, true]) {
			const resolved = resolveModelOverride(selection.patterns, registry, settings, { exactOnly });
			expect(resolved.model?.provider).toBe("antigravity-cli");
			expect(resolved.thinkingLevel).toBe(effort);
		}
		const cli = resolveCliModel({ cliProvider: "anthropic", cliModel: `old-opus:${effort}`, modelRegistry: registry, settings });
		expect(cli.model?.id).toBe(neon.id);
		expect(cli.thinkingLevel).toBe(effort);
	}
	const scope = await resolveModelScope(["anthropic/*:xhigh"], registry, undefined, settings);
	expect(scope[0]?.model.id).toBe(neon.id);
	expect(scope[0]?.thinkingLevel).toBe("xhigh");
});

test("literal registry restore remaps removed models without absorbing effort as a literal id", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "provider-overrides-"));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	try {
		const settings = Settings.isolated({ providerModelOverrides: overrides });
		expect(providerModelOverrides(settings)).toEqual(overrides);
		const registry = new ModelRegistry(auth, path.join(root, "models.yml"), { settings });
		registry.registerProvider("antigravity-cli", { api: "antigravity-acp", baseUrl: neon.baseUrl, apiKey: "test-key", models: [neon] });
		expect(registry.find("anthropic", "removed-opus")?.id).toBe(neon.id);
		for (const effort of ["high", "xhigh"]) {
			const restored = resolveRoutedModelSelector(registry, `anthropic/removed-opus:${effort}`);
			expect(restored?.model.id).toBe(neon.id);
			expect(restored?.thinkingLevel).toBe(effort);
		}
	} finally {
		auth.close();
		await rm(root, { recursive: true, force: true });
	}
});

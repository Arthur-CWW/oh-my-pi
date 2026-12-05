import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import {
	resolveAgentModelSelection,
	resolveCliModel,
	resolveModelOverride,
	resolveModelScope,
	resolveRoutedModelSelector,
} from "../src/config/model-resolver";
import { providerModelOverrides, remapProviderModelSelector } from "../src/config/provider-model-overrides";
import { Settings } from "../src/config/settings";

const replacementSpec = {
	id: "override-destination",
	name: "Override destination",
	api: "openai-completions" as const,
	provider: "openai" as const,
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1048576,
	maxTokens: 262144,
};
const replacement = buildModel(replacementSpec);
const target = `${replacement.provider}/${replacement.id}`;
const overrides = { anthropic: target };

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
	const registry = { getAvailable: () => [replacement], getAll: () => [replacement] };
	for (const effort of [ThinkingLevel.High, ThinkingLevel.XHigh]) {
		const selection = resolveAgentModelSelection({ agentModel: `anthropic/old-opus:${effort}`, settings });
		for (const exactOnly of [false, true]) {
			const resolved = resolveModelOverride(selection.patterns, registry, settings, { exactOnly });
			expect(resolved.model?.provider).toBe(replacement.provider);
			expect(resolved.thinkingLevel).toBe(effort);
		}
		const cli = resolveCliModel({
			cliProvider: "anthropic",
			cliModel: `old-opus:${effort}`,
			modelRegistry: registry,
			settings,
		});
		expect(cli.model?.id).toBe(replacement.id);
		expect(cli.thinkingLevel).toBe(effort);
	}
	const scope = await resolveModelScope(["anthropic/*:xhigh"], registry, undefined, settings);
	expect(scope[0]?.model.id).toBe(replacement.id);
	expect(scope[0]?.thinkingLevel).toBe(ThinkingLevel.XHigh);
});

test("literal registry restore remaps removed models without absorbing effort as a literal id", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "provider-overrides-"));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	try {
		const settings = Settings.isolated({ providerModelOverrides: overrides });
		expect(providerModelOverrides(settings)).toEqual(overrides);
		const registry = new ModelRegistry(auth, path.join(root, "models.yml"), { settings });
		registry.registerProvider(replacement.provider, {
			api: replacement.api,
			baseUrl: replacement.baseUrl,
			apiKey: "test-key",
			models: [replacementSpec],
		});
		expect(registry.find("anthropic", "removed-opus")?.id).toBe(replacement.id);
		for (const effort of [ThinkingLevel.High, ThinkingLevel.XHigh]) {
			const restored = resolveRoutedModelSelector(registry, `anthropic/removed-opus:${effort}`);
			expect(restored?.model.id).toBe(replacement.id);
			expect(restored?.thinkingLevel).toBe(effort);
		}
	} finally {
		auth.close();
		await rm(root, { recursive: true, force: true });
	}
});

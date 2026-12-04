import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "@oh-my-pi/pi-tui/overlays/model-selector";
import { cfgProviderModelOverrides } from "./model-settings";
import { isSettingsInitialized, type Settings, settings } from "./settings";

/** Host policy, never a captured session's model configuration. */
export function providerModelOverrides(scope?: Settings): Record<string, string> {
	const source = isSettingsInitialized() ? settings : scope;
	return source ? cfgProviderModelOverrides.get(source.grantAuthority()) : {};
}

/** One hop only: replacement chains/cycles never recurse, and effort stays caller-owned. */
export function remapProviderModelSelector(
	selector: string,
	overrides = providerModelOverrides(),
): string {
	const slash = selector.indexOf("/");
	if (slash < 1) return selector;
	const replacement = overrides[selector.slice(0, slash).toLowerCase()];
	if (typeof replacement !== "string" || !replacement.trim()) return selector;
	const target = replacement.trim();
	const { level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
	return level ? `${target}:${level}` : target;
}

import type { ModelRegistry } from "../config/model-registry";
import { resolveAgentModelSelection, resolveModelOverrideWithAuthFallback } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { cfgTaskAgentModelOverrides } from "./settings";

/** Resolve against the owner's current policy, not the model captured at spawn. */
export async function resolveReviveModel(options: {
	settings: Settings;
	agentName: string;
	agentModel?: string | string[];
	spawnPattern?: string | string[];
	sessionLocalModel?: string;
	modelRegistry: ModelRegistry;
	sessionId: string;
	parentActiveModelPattern?: string;
}) {
	const { settings, agentName, modelRegistry, sessionId, parentActiveModelPattern } = options;
	await modelRegistry.awaitBackgroundRefresh();
	const selection = resolveAgentModelSelection({
		requestModel: options.sessionLocalModel ?? options.spawnPattern,
		settingsOverride: cfgTaskAgentModelOverrides.get(settings)[agentName],
		agentModel: options.agentModel,
		settings,
		activeModelPattern: parentActiveModelPattern,
	});
	const resolved = await resolveModelOverrideWithAuthFallback(
		selection.patterns,
		parentActiveModelPattern,
		modelRegistry,
		settings,
		sessionId,
		{ allowParentFallback: false },
	);
	if (!resolved.model) {
		throw new Error(
			`Cannot revive subagent "${sessionId}": model ${JSON.stringify(selection.patterns)} is unavailable. Check the selector, disabled providers and provider credentials; refusing to substitute the parent/default model.`,
		);
	}
	return { ...resolved, model: resolved.model, role: selection.role, patterns: selection.patterns };
}

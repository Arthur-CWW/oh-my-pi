/**
 * Helper for wiring the `compact` action of an {@link ExtensionContext}.
 *
 * Extension-facing APIs accept `string | CompactOptions`, but `AgentSession.compact`
 * takes two positional arguments `(instructions, options)`. This helper splits the
 * union so the same adapter can be reused by print-mode, rpc-mode, and the executor.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import type { CompactOptions, ExtensionCompactResult, SetModelOptions } from "./types";

interface CompactableSession {
	compact(instructions?: string, options?: CompactOptions): Promise<unknown>;
}

export async function runExtensionCompact(
	session: CompactableSession,
	instructionsOrOptions: string | CompactOptions | undefined,
): Promise<void> {
	if (typeof instructionsOrOptions === "string") await session.compact(instructionsOrOptions);
	else await session.compact(undefined, instructionsOrOptions);
}

export function runExtensionCompactWithResult(
	session: { compactWithResult(instructions?: string, options?: CompactOptions): Promise<ExtensionCompactResult> },
	instructionsOrOptions: string | CompactOptions | undefined,
): Promise<ExtensionCompactResult> {
	return typeof instructionsOrOptions === "string"
		? session.compactWithResult(instructionsOrOptions)
		: session.compactWithResult(undefined, instructionsOrOptions);
}

interface SetModelCapableSession {
	modelRegistry: { getApiKey(model: Model): Promise<string | undefined> };
	setModel(model: Model, role?: string, options?: SetModelOptions): Promise<unknown>;
}

/**
 * Helper for wiring the `setModel` action of an {@link ExtensionContext}.
 *
 * Returns false when no API key is available for the requested model.
 */
export async function runExtensionSetModel(
	session: SetModelCapableSession,
	model: Model,
	options?: SetModelOptions,
): Promise<boolean> {
	const key = await session.modelRegistry.getApiKey(model);
	if (!key) return false;
	await session.setModel(model, undefined, options);
	return true;
}

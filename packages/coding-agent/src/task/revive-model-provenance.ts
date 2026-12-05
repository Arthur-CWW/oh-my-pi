import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";

/** The most recent explicit session model selection, not a spawn or automatic handoff. */
export function getExplicitReviveModel(manager: SessionManager): string | undefined {
	const branch = manager.getBranch();
	let auditedModel: string | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === "omp-session:control") {
			const data = entry.data;
			if (typeof data !== "object" || data === null) continue;
			const audit = data as { action?: unknown; applied?: unknown; after?: { model?: unknown } };
			if (
				audit.action === "set" &&
				Array.isArray(audit.applied) &&
				audit.applied.some(value => typeof value === "string" && value.startsWith("model=")) &&
				typeof audit.after?.model === "string"
			) {
				auditedModel ??= audit.after.model;
			}
			continue;
		}
		if (entry.type !== "model_change") continue;
		if (
			entry.resolvedModelIsFallback ||
			entry.role === EPHEMERAL_MODEL_CHANGE_ROLE ||
			entry.role === PREWALK_MODEL_CHANGE_ROLE
		)
			continue;
		if (entry.source === "explicit" || entry.role === "temporary" || auditedModel === entry.model) {
			return entry.model;
		}
		return undefined;
	}
	return undefined;
}

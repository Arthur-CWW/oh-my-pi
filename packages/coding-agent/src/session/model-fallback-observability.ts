import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { parseModelString } from "@oh-my-pi/pi-tui/overlays/model-selector";
import type { SessionManager } from "./session-manager";

export interface ModelFallbackNotice {
	from: string;
	to: string;
	reason?: string;
	served?: boolean;
}

const ENTRY_TYPE = "model-fallback-observation";
const Observation = type({
	"cleared?": "boolean",
	"from?": "string",
	"to?": "string",
	"reason?": "string | undefined",
	"served?": "boolean",
});

function selectorNamesModel(selector: string, identity: string): boolean {
	const parsed = parseModelString(selector, { allowMaxSuffix: true, allowAutoAlias: true });
	return !!parsed && `${parsed.provider}/${parsed.id}` === identity.split("@", 1)[0];
}

/** Append-only evidence, separate from the saved/requested model selectors. */
export function activeModelFallback(manager: SessionManager): ModelFallbackNotice | undefined {
	const branch = manager.getBranchView();
	let servedModel: string | undefined;
	let legacyTarget: string | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		// Older journals have model-change provenance but no observation entry.
		if (
			!legacyTarget &&
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.stopReason !== "aborted" &&
			Array.isArray(entry.message.content) &&
			entry.message.content.length > 0
		)
			servedModel ??= `${entry.message.provider}/${entry.message.model}`;
		if (entry.type === "model_change") {
			if (!legacyTarget && "source" in entry && entry.source === "explicit") return undefined;
			if (entry.resolvedModelIsFallback) {
				legacyTarget ??= entry.model;
			} else if (legacyTarget) {
				const targetServed = servedModel !== undefined && selectorNamesModel(legacyTarget, servedModel);
				if (servedModel && !targetServed && selectorNamesModel(entry.model, servedModel)) return undefined;
				return { from: entry.model, to: legacyTarget, served: targetServed };
			}
		}
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const data = entry.data;
		if (!Observation.allows(data) || data.cleared || !data.from || !data.to) return undefined;
		return {
			from: data.from,
			to: data.to,
			reason: data.reason,
			served: data.served === true,
		};
	}
	return undefined;
}

export function modelFallbackStatus(manager: SessionManager, selectedModel: string | undefined): string | undefined {
	const notice = activeModelFallback(manager);
	if (!notice) return undefined;
	// A routing decision is not proof the primary recovered or the fallback served.
	return selectedModel === notice.to
		? `FALLBACK ${notice.served ? "serving" : "selected"} ${notice.to} (requested ${notice.from})`
		: `FALLBACK recovery unproven; last ${notice.served ? "served" : "target"} ${notice.to} (requested ${notice.from})`;
}

function reportFailure(error: unknown): void {
	const message = `Model fallback evidence could not be recorded: ${String(error)}`;
	logger.error(message);
	process.stderr.write(`${message}\n`);
}

export function recordModelFallback(manager: SessionManager, notice: ModelFallbackNotice): void {
	const previous = activeModelFallback(manager);
	try {
		manager.appendCustomEntry(ENTRY_TYPE, { ...notice, from: previous?.from ?? notice.from, served: false });
	} catch (error) {
		reportFailure(error);
	}
	if (!notice.from.startsWith("antigravity-cli/") && !notice.to.startsWith("antigravity-cli/")) return;
	// The raw spool contract is deliberately independent of the agy-issues CLI.
	// Never guess which profile/account supplied a credential.
	try {
		const directory = path.join(process.env.HOME || os.homedir(), "state", "agy");
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		fs.appendFileSync(
			path.join(directory, "events.jsonl"),
			`${JSON.stringify({
				at: new Date().toISOString(),
				class: "crash",
				account: process.env.OMP_AGY_ACCOUNT || "unknown",
				reason: `model fallback: ${notice.from} -> ${notice.to}${notice.reason ? `; ${notice.reason}` : ""}`,
				session_id: manager.getSessionId(),
			})}\n`,
			{ mode: 0o600 },
		);
	} catch (error) {
		reportFailure(error);
	}
}

/** Explicit selection is sufficient; automatic routing alone is not recovery. */
export function clearModelFallback(manager: SessionManager): void {
	if (!activeModelFallback(manager)) return;
	try {
		manager.appendCustomEntry(ENTRY_TYPE, { cleared: true });
	} catch (error) {
		reportFailure(error);
	}
}

export function observeModelFallbackServing(manager: SessionManager, servedModel: string, isFallback: boolean): void {
	const notice = activeModelFallback(manager);
	if (!notice) return;
	if (servedModel === notice.to) {
		if (!notice.served) {
			try {
				manager.appendCustomEntry(ENTRY_TYPE, { ...notice, served: true });
			} catch (error) {
				reportFailure(error);
			}
		}
	} else if (!isFallback && selectorNamesModel(notice.from, servedModel)) {
		clearModelFallback(manager);
	}
}

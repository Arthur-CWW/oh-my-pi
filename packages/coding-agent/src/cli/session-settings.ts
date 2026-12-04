import { buildSessionContext, getRestorableSessionModels } from "../session/session-context";
import { type FileEntry, resolveSessionLeafId, type SessionEntry } from "../session/session-entries";
import { loadSessionFile } from "../session/session-loader";
import { migrateToCurrentVersion } from "../session/session-migrations";

/** Replay the active branch without opening a session manager or persisting migrations. */
export async function projectSessionSettings(filePath: string) {
	const loaded = await loadSessionFile(filePath, undefined, { throwIfMissing: true });
	if (loaded.invalidHeader || loaded.entries.length === 0) {
		throw new Error(`Invalid session file ${JSON.stringify(filePath)}: missing or invalid session header`);
	}
	if (loaded.malformedRecords > 0) {
		throw new Error(
			`Invalid session file ${JSON.stringify(filePath)}: ${loaded.malformedRecords} malformed record(s); cannot safely project settings`,
		);
	}

	// The loader returns freshly parsed records. Migration mutates only this in-memory copy.
	migrateToCurrentVersion(loaded.entries);
	const entries = loaded.entries.filter((entry: FileEntry): entry is SessionEntry => entry.type !== "session");
	const leafId = resolveSessionLeafId(entries);
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) byId.set(entry.id, entry);
	const seen = new Set<string>();
	let current = leafId === null ? undefined : byId.get(leafId);
	let lastModelChangeRole: string | undefined;
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		if (current.type === "model_change") {
			lastModelChangeRole = current.role ?? "default";
			break;
		}
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	const context = buildSessionContext(entries, leafId, byId);
	return {
		model: getRestorableSessionModels(context.models, lastModelChangeRole)[0],
		thinking: context.configuredThinkingLevel ?? context.thinkingLevel ?? "off",
		effectiveThinking: context.thinkingLevel ?? "off",
	};
}

import { type PersistedSessionInit, SessionManager } from "../session/session-manager";
import type { AgentRef } from "./agent-registry";

/** What a transcript records for rebuilding its agent; undefined when nothing can rebuild it faithfully. */
export async function peekReviveContract(
	sessionFile: string,
): Promise<{ cwd: string; init: PersistedSessionInit } | undefined> {
	const peek = await SessionManager.peekSessionInit(sessionFile);
	// No persisted contract (pre-session_init file, or a run killed while launching):
	// leave it transcript-only (history://) rather than resurrect a wrong or broken session.
	if (!peek?.init) return undefined;
	// Isolated runs are never resumable: their worktree is merged + cleaned,
	// and the parent was told messaging is impossible. A retained workspace
	// (capture/persist failure) still exists on disk, so gate on the stamped
	// contract — otherwise a restart + peer message revives the agent outside
	// isolation, in the parent cwd, contradicting the delivery notice.
	if (peek.init.isolated) return undefined;
	// Forked children carry a frozen source seed & transport scope guard that
	// cannot be reconstructed from a transcript alone; leave them transcript-only
	// (history://) for cold revive in Slice 1.
	if (peek.init.forkLineage) return undefined;
	return { cwd: peek.cwd, init: peek.init };
}

/** Whether a message from its parent redirects `ref`: it is live, or its transcript can be revived. */
export async function canRedirect(ref: AgentRef | undefined): Promise<boolean> {
	if (!ref) return false;
	if (ref.status === "running" || ref.status === "idle") return true;
	return ref.sessionFile !== null && (await peekReviveContract(ref.sessionFile)) !== undefined;
}

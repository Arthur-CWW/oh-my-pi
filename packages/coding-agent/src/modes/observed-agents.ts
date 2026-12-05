import { OBSERVED_AGENT_ENTRY, type ObservedAgentSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentRef } from "../registry/agent-registry";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";

type ObservedRef = AgentRef & { observation: ObservedAgentSnapshot };

function readSnapshot(value: unknown): ObservedAgentSnapshot | undefined {
	if (!isRecord(value)) return;
	const { id, source, name, status, activity, prompt, result, progress } = value;
	if (
		typeof id !== "string" ||
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
		typeof source !== "string" ||
		typeof name !== "string" ||
		typeof activity !== "string" ||
		(status !== "running" && status !== "idle" && status !== "aborted" && status !== "unconfirmed")
	)
		return;
	return {
		id,
		source,
		name,
		status,
		activity,
		prompt: typeof prompt === "string" ? prompt : undefined,
		result: typeof result === "string" ? result : undefined,
		progress: typeof progress === "string" ? progress : undefined,
	};
}

/** A projection over just this journal's branch; never register these rows as peers. */
export class ObservedAgents {
	readonly #rows = new Map<string, ObservedRef>();
	#branch?: readonly SessionEntry[];
	#scanned = 0;

	constructor(readonly journal: Pick<SessionManager, "getBranchView">) {}

	get rows(): ReadonlyMap<string, ObservedRef> {
		this.refresh();
		return this.#rows;
	}

	refresh(): boolean {
		const branch = this.journal.getBranchView();
		let changed = false;
		if (branch !== this.#branch || this.#scanned > branch.length) {
			this.#branch = branch;
			this.#scanned = 0;
			changed = this.#rows.size > 0;
			this.#rows.clear();
		}
		for (; this.#scanned < branch.length; ++this.#scanned) {
			const entry = branch[this.#scanned]!;
			if (entry.type !== "custom" || entry.customType !== OBSERVED_AGENT_ENTRY) continue;
			const observation = readSnapshot(entry.data);
			if (!observation) continue;
			const id = `observed:${observation.id}`;
			const timestamp = Date.parse(entry.timestamp);
			if (!Number.isFinite(timestamp)) continue;
			// The registry-shaped projection needs an existing lifecycle value; the UI uses
			// observation.status for the distinct, neutral unconfirmed state.
			const status = observation.status === "unconfirmed" ? "parked" : observation.status;
			const previous = this.#rows.get(id);
			if (previous) {
				previous.displayName = observation.name;
				previous.status = status;
				previous.observation = observation;
				previous.lastActivity = timestamp;
				previous.activity = observation.activity;
			} else {
				this.#rows.set(id, {
					id,
					generation: -1,
					displayName: observation.name,
					kind: "sub",
					parentId: MAIN_AGENT_ID,
					session: null,
					sessionFile: null,
					status,
					observation,
					createdAt: timestamp,
					lastActivity: timestamp,
					activity: observation.activity,
				});
			}
			changed = true;
		}
		return changed;
	}
}

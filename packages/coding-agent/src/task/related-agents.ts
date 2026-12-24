import type { AgentRef } from "../registry/agent-registry";
import { canRedirect } from "../registry/revive-contract";

/** A new spawn whose name says it continues the work of an agent its parent already has. */
export interface RelatedAgent {
	agentId: string;
	existingId: string;
	status: string;
}

/** Shortest shared name that counts: anything shorter is a coincidence. */
const MIN_STEM = 4;

/** `Parent.FinalCut2` and `FinalCut-2` → `FinalCut`. */
function nameStem(id: string): string {
	return id.slice(id.lastIndexOf(".") + 1).replace(/[-_]?\d+$/, "");
}

/** Same stem, or one extends the other by a whole word (`MoneyAd` → `MoneyAdOpus`). */
function sameWork(a: string, b: string): boolean {
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	return short.length >= MIN_STEM && long.startsWith(short) && /^(?:$|[A-Z\d_-])/.test(long.slice(short.length));
}

/**
 * For each spawned id, the parent's most recently active other child that a
 * message can redirect and whose name marks it as the same work. Names are the
 * only signal: a respawn after a change of direction nearly always reuses one.
 */
export async function findRelatedAgents(
	refs: readonly AgentRef[],
	parentId: string,
	spawnedIds: readonly string[],
): Promise<RelatedAgent[]> {
	const siblings = refs
		.filter(ref => ref.kind === "sub" && ref.parentId === parentId && !spawnedIds.includes(ref.id))
		.sort((a, b) => b.lastActivity - a.lastActivity);
	const related: RelatedAgent[] = [];
	for (const agentId of spawnedIds) {
		const stem = nameStem(agentId);
		for (const ref of siblings) {
			if (!sameWork(stem, nameStem(ref.id)) || !(await canRedirect(ref))) continue;
			related.push({ agentId, existingId: ref.id, status: ref.status === "aborted" ? "cancelled" : ref.status });
			break;
		}
	}
	return related;
}

import type { Tool } from "@oh-my-pi/pi-ai";
import { promptPrefixHash } from "./prompt-prefix-replay";

/** Execution implementations reconciled by a notice; hashes never enter its rendered text. */
export type ToolNoticeState = Record<string, string>;

export interface ToolNoticeDelta {
	added: string[];
	removed: string[];
	changed: string[];
}

/** Includes eval-only implementations, not just the provider's active wire roster. */
export function toolNoticeState(tools: readonly Tool[]): ToolNoticeState {
	return Object.fromEntries(tools.map(tool => [tool.name, promptPrefixHash(tool)]));
}

/** Replay structured notices, including pre-fingerprint notices, in transcript order. */
export function replayToolNotice(
	known: ToolNoticeState,
	details: Record<string, unknown>,
	current: ToolNoticeState,
): ToolNoticeState {
	const state = details.toolState;
	if (
		state !== null &&
		typeof state === "object" &&
		!Array.isArray(state) &&
		Object.values(state).every(hash => typeof hash === "string")
	) {
		return { ...state } as ToolNoticeState;
	}
	const next = { ...known };
	for (const key of ["added", "changed"]) {
		const names = details[key];
		if (!Array.isArray(names)) continue;
		for (const name of names) {
			if (typeof name === "string") {
				// Older notices named a schema without storing it. Reconcile its
				// current fingerprint rather than repeating that legacy announcement.
				Object.defineProperty(next, name, {
					value: Object.hasOwn(current, name) ? current[name] : "",
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
	}
	if (Array.isArray(details.removed)) {
		for (const name of details.removed) if (typeof name === "string") delete next[name];
	}
	return next;
}

export function toolNoticeDelta(known: ToolNoticeState, current: ToolNoticeState): ToolNoticeDelta {
	return {
		added: Object.keys(current)
			.filter(name => !Object.hasOwn(known, name))
			.sort(),
		removed: Object.keys(known)
			.filter(name => !Object.hasOwn(current, name))
			.sort(),
		changed: Object.keys(current)
			.filter(name => Object.hasOwn(known, name) && known[name] !== current[name])
			.sort(),
	};
}

/**
 * No timer or health probe: sampled at prompt delivery, invalidated by roster
 * events. A disappearance/reappearance must stay observed for five seconds
 * before it changes what the model is told. Execution gates remain immediate.
 */
export class ToolAvailabilityDebounce {
	#candidate: string | undefined;
	#since = 0;

	reset(): void {
		this.#candidate = undefined;
	}

	reconcile(known: ToolNoticeState, current: ToolNoticeState, now: number): ToolNoticeState {
		const delta = toolNoticeDelta(known, current);
		if (delta.added.length === 0 && delta.removed.length === 0) {
			this.reset();
			return current;
		}
		const candidate = promptPrefixHash([Object.keys(known).sort(), Object.keys(current).sort()]);
		if (candidate !== this.#candidate) {
			this.#candidate = candidate;
			this.#since = now;
		}
		if (now - this.#since >= 5_000) return current;
		// Schema updates need no health debounce. Do not commit membership that
		// the notice withheld, even when an environment notice is emitted now.
		const next = { ...known };
		for (const [name, hash] of Object.entries(current)) {
			if (Object.hasOwn(known, name)) next[name] = hash;
		}
		return next;
	}
}

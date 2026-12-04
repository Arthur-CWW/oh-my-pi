/**
 * Process-global pause gate for agent loops.
 *
 * Every agent in a process — main session, in-process subagents, advisor —
 * funnels through {@link ../agent-loop!agentLoop}, which polls this gate at its
 * two action boundaries: before each model call and before each tool call
 * starts. Engaging the gate therefore freezes independent work at its next safe
 * point without aborting anything: in-flight provider streams and
 * already-started tool executions (including nested agents they await) drain
 * before {@link AgentPauseGate.waitForQuiescence} resolves. Loops then park
 * until {@link AgentPauseGate.resume}. Queued steering/follow-up messages stay
 * queued and deliver normally after resume.
 *
 * A run's own `AbortSignal` still unwinds a parked loop immediately: the park
 * releases on abort (without releasing the gate), so cancelling one run never
 * requires resuming the whole process.
 *
 * Hosts drive the singleton {@link agentPauseGate} (e.g. the TUI `/pause`
 * command); agent loops use it to admit and track provider/tool operations.
 */

import { AsyncLocalStorage } from "node:async_hooks";

type ActiveOperation = { active: boolean; parent: ActiveOperation | undefined };

/**
 * Async ancestry for work launched before its eventual owner is known.
 * The scope itself is not active work; only runOperation regions are counted.
 */
export interface AgentPauseAdmissionScope {
	run<T>(operation: () => Promise<T>): Promise<T>;
	/** Transfer admission ancestry to the current owner, without admitting unrelated work. */
	adopt(): void;
}

/** Listener invoked with the new state on every pause/resume transition. */
export type AgentPauseListener = (paused: boolean) => void;

/** Freeze switch shared by every agent loop in the process. See module docs. */
export class AgentPauseGate {
	/** Pending while paused; resolved and cleared on resume. */
	#gate: PromiseWithResolvers<void> | undefined;
	#pausedAt = 0;
	#listeners = new Set<AgentPauseListener>();
	#operations = new AsyncLocalStorage<ActiveOperation>();
	#activeOperations = 0;
	#activityChanged: PromiseWithResolvers<void> | undefined;

	/** True while the gate is engaged. */
	get paused(): boolean {
		return this.#gate !== undefined;
	}

	/** Epoch ms when the current pause began; undefined when running. */
	get pausedAt(): number | undefined {
		return this.#gate ? this.#pausedAt : undefined;
	}

	/** Engage the gate. Returns false (and does nothing) when already paused. */
	pause(): boolean {
		if (this.#gate) return false;
		this.#gate = Promise.withResolvers<void>();
		this.#pausedAt = Date.now();
		this.#notify(true);
		this.#notifyActivityChanged();
		return true;
	}

	/**
	 * Release the gate, waking every parked loop. Returns the pause duration in
	 * ms, or undefined when the gate was not engaged.
	 */
	resume(): number | undefined {
		const gate = this.#gate;
		if (!gate) return undefined;
		this.#gate = undefined;
		gate.resolve();
		this.#notify(false);
		this.#notifyActivityChanged();
		return Date.now() - this.#pausedAt;
	}

	/** Subscribe to pause/resume transitions. Returns an unsubscribe function. */
	onChange(listener: AgentPauseListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Wait for a paused gate with no provider/tool work still in flight.
	 * Resume invalidates a pending observation; it never resolves this wait.
	 * Aborting cancels only the observer, not any foreground operation.
	 */
	async waitForQuiescence(signal?: AbortSignal): Promise<void> {
		while (true) {
			signal?.throwIfAborted();
			if (this.paused && this.#activeOperations === 0) {
				// Recheck after queued resume/start callbacks before publishing a
				// quiescent observation.
				await Promise.resolve();
				signal?.throwIfAborted();
				if (this.paused && this.#activeOperations === 0) return;
				continue;
			}
			this.#activityChanged ??= Promise.withResolvers<void>();
			const changed = this.#activityChanged.promise;
			if (!signal) {
				await changed;
				continue;
			}
			const aborted = Promise.withResolvers<never>();
			const onAbort = () => aborted.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([changed, aborted.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	/**
	 * Give speculative work mutable admission ancestry. An adopting foreground
	 * operation can then drain the work it awaits even after its launch-time
	 * provider has ended. Settling the scope releases its ownership link.
	 */
	createAdmissionScope(): AgentPauseAdmissionScope {
		const token: ActiveOperation = { active: false, parent: this.#operations.getStore() };
		let settled = false;
		return {
			run: async operation => {
				try {
					return await this.#operations.run(token, operation);
				} finally {
					settled = true;
					token.parent = undefined;
				}
			},
			adopt: () => {
				if (settled) return;
				const owner = this.#operations.getStore();
				// Reattaching from inside the child must not create an ancestry cycle.
				for (let ancestor = owner; ancestor; ancestor = ancestor.parent) {
					if (ancestor === token) return;
				}
				token.parent = owner;
				// The child may already be parked under its old, inactive provider.
				this.#notifyActivityChanged();
			},
		};
	}

	/**
	 * Admit and track one provider/tool region. Admission and the begin token
	 * are synchronous after the last pause check; parked waits are not active.
	 * Descendants of already-started work drain with their parent, including
	 * nested agents awaited by tools, rather than deadlocking behind the pause.
	 */
	async runOperation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		while (this.paused && !this.#hasActiveAncestor() && !signal?.aborted) {
			await this.waitUntilResumed(signal);
		}
		const token: ActiveOperation = { active: true, parent: this.#operations.getStore() };
		this.#activeOperations++;
		this.#notifyActivityChanged();
		try {
			return await this.#operations.run(token, operation);
		} finally {
			token.active = false;
			this.#activeOperations--;
			this.#notifyActivityChanged();
		}
	}

	#hasActiveAncestor(): boolean {
		for (let token = this.#operations.getStore(); token; token = token.parent) {
			if (token.active) return true;
		}
		return false;
	}

	#notifyActivityChanged(): void {
		const changed = this.#activityChanged;
		this.#activityChanged = undefined;
		changed?.resolve();
	}

	/**
	 * Park until the gate is released. Resolves immediately when not paused.
	 * An abort on `signal` releases only this wait — the gate stays engaged —
	 * so a cancelled run unwinds while the rest of the process stays frozen.
	 */
	async waitUntilResumed(signal?: AbortSignal): Promise<void> {
		// Loop: resume() swaps the gate promise, so a pause re-engaged while a
		// waiter is between awaits must re-park instead of slipping through.
		while (this.#gate) {
			if (this.#hasActiveAncestor()) return;
			if (signal?.aborted) return;
			const gate = this.#gate.promise;
			this.#activityChanged ??= Promise.withResolvers<void>();
			const changed = this.#activityChanged.promise;
			if (!signal) {
				await Promise.race([gate, changed]);
				continue;
			}
			const abort = Promise.withResolvers<void>();
			const onAbort = () => abort.resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([gate, changed, abort.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	#notify(paused: boolean): void {
		for (const listener of this.#listeners) {
			try {
				listener(paused);
			} catch {
				// Host UI listeners must never break the gate.
			}
		}
	}
}

/** The process-wide gate polled by the agent loop. */
export const agentPauseGate = new AgentPauseGate();

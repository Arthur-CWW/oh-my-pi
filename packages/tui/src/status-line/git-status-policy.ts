/**
 * Per-component git-status admission and freshness. Wall-clock timestamps are
 * data; callers measure elapsed work with performance.now(), not Date.now().
 * Cool down after completion for 10x the work, bounded to 10s–5min.
 */
export class GitStatusPolicy {
	#nextRefreshAt = 0;
	#settledCwd: string | undefined;
	#inFlightCwd: string | undefined;
	#generation = 0;
	#inFlightGeneration = 0;

	get nextRefreshAt(): number {
		return this.#nextRefreshAt;
	}

	get inFlight(): boolean {
		return this.#inFlightCwd !== undefined;
	}

	start(cwd: string, now: number): boolean {
		// A cwd/HEAD invalidation may bypass cooldown, never an active native call.
		if (this.inFlight || (this.#settledCwd === cwd && now < this.#nextRefreshAt)) return false;
		this.#inFlightCwd = cwd;
		this.#inFlightGeneration = this.#generation;
		return true;
	}

	/** False means discard the result and request another render, even if counts match. */
	complete(now: number, durationMs: number): boolean {
		if (!this.inFlight) return false;
		const cwd = this.#inFlightCwd;
		this.#inFlightCwd = undefined;
		if (this.#inFlightGeneration !== this.#generation) return false;
		this.#settledCwd = cwd;
		this.#nextRefreshAt = now + Math.min(300_000, Math.max(10_000, durationMs * 10));
		return true;
	}

	invalidate(): void {
		this.#nextRefreshAt = 0;
		this.#generation++;
	}

	/** Adopt settled startup freshness, not its in-flight ownership or generation. */
	adopt(source: GitStatusPolicy): void {
		if (this.inFlight) return;
		this.#settledCwd = source.#settledCwd;
		this.#nextRefreshAt = source.#nextRefreshAt;
	}
}

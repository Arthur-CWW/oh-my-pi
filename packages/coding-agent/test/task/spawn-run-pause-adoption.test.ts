import { expect, it } from "bun:test";
import { agentPauseGate, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";

// An admitted foreground task must drain the speculative child it actually awaits,
// even after the launch-time provider scope ends. Adoption must neither resume the
// global gate nor admit unrelated work. Deferreds only coordinate these real APIs.
for (const adoption of ["before the child boundary", "after the child has parked"] as const) {
	it(`drains an adopted speculative SpawnRun ${adoption} without resuming unrelated work`, async () => {
		const owner = new AbortController();
		const semaphore = new Semaphore(1);
		const approachBoundary = Promise.withResolvers<void>();
		const boundaryAttempted = Promise.withResolvers<void>();
		const childEntered = Promise.withResolvers<void>();
		const finishChildOperation = Promise.withResolvers<void>();
		const adoptNow = Promise.withResolvers<void>();
		const foregroundStarted = Promise.withResolvers<void>();
		const transitions: boolean[] = [];
		const unsubscribe = agentPauseGate.onChange(paused => transitions.push(paused));
		const completedBoundaries: string[] = [];
		let unrelatedEntered = false;
		let childAtOperation = false;
		let quiescent = false;
		let unrelated: Promise<void> | undefined;
		let foreground: Promise<AgentToolResult<TaskToolDetails>> | undefined;
		let child: SpawnRun | undefined;

		try {
			expect(agentPauseGate.paused).toBe(false);
			// This is the real provider admission region, not a provider implementation.
			// It deliberately finishes before the foreground tool adopts the run.
			child = await agentPauseGate.runOperation(async () => {
				const run = new SpawnRun(
					semaphore,
					async ({ signal }) => {
						await approachBoundary.promise;
						boundaryAttempted.resolve();
						await agentPauseGate.runOperation(async () => {
							childAtOperation = true;
							childEntered.resolve();
							await finishChildOperation.promise;
							completedBoundaries.push("tool");
						}, signal);
						// A later boundary must also inherit the new owner, not just
						// receive a one-time wake that leaves the task deadlocked again.
						return agentPauseGate.runOperation(async () => {
							completedBoundaries.push("provider");
							return {
								content: [{ type: "text", text: "child completed" }],
							} as AgentToolResult<TaskToolDetails>;
						}, signal);
					},
					{ detached: false },
				);
				await run.started;
				return run;
			});
			const run = child;
			foreground = agentPauseGate.runOperation(async () => {
				if (adoption === "before the child boundary") run.attach({ signal: owner.signal });
				foregroundStarted.resolve();
				if (adoption === "after the child has parked") {
					await adoptNow.promise;
					run.attach({ signal: owner.signal });
				}
				return await run.result;
			}, owner.signal);
			await foregroundStarted.promise;

			agentPauseGate.pause();
			const drained = agentPauseGate.waitForQuiescence().then(() => {
				quiescent = true;
			});
			unrelated = agentPauseGate.runOperation(async () => {
				unrelatedEntered = true;
			});
			approachBoundary.resolve();
			await boundaryAttempted.promise;
			if (adoption === "after the child has parked") {
				// runOperation reaches its parked await synchronously after the
				// signal above; no timer, polling, or patched gate is needed.
				expect(childAtOperation).toBe(false);
				expect(completedBoundaries).toEqual([]);
				expect(quiescent).toBe(false);
				adoptNow.resolve();
			}
			await childEntered.promise;
			expect(quiescent).toBe(false);
			expect(unrelatedEntered).toBe(false);
			finishChildOperation.resolve();

			const [childResult, foregroundResult] = await Promise.all([run.result, foreground, drained]);
			expect(childResult.content).toEqual([{ type: "text", text: "child completed" }]);
			expect(foregroundResult).toBe(childResult);
			expect(completedBoundaries).toEqual(["tool", "provider"]);
			expect(quiescent).toBe(true);
			expect(agentPauseGate.paused).toBe(true);
			expect(owner.signal.aborted).toBe(false);
			expect(unrelatedEntered).toBe(false);
			expect(transitions).toEqual([true]);
		} finally {
			// Resume only for cleanup, after observing actual child/owner completion
			// and quiescence under pause. Never cancel either run to make it drain.
			unsubscribe();
			approachBoundary.resolve();
			adoptNow.resolve();
			finishChildOperation.resolve();
			agentPauseGate.resume();
			await Promise.allSettled([child?.result, foreground, unrelated]);
		}
	});
}

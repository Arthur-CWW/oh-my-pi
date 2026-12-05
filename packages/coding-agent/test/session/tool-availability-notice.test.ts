import { describe, expect, it } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai";
import {
	replayToolNotice,
	ToolAvailabilityDebounce,
	toolNoticeDelta,
	toolNoticeState,
	type ToolNoticeState,
} from "../../src/session/tool-availability-notice";

// Schema data only: this exercises the real sans-I/O notice policy, not a
// substituted provider, transport, tool implementation, health probe or clock.
const schemas: Tool[] = [
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } as never },
	{ name: "eval", description: "Execute code", parameters: { type: "object", properties: {} } as never },
	{ name: "browser", description: "Control browser tabs", parameters: { type: "object", properties: {} } as never },
];
const source = toolNoticeState(schemas);
const destination = toolNoticeState([
	...schemas.slice(0, 2),
	{ name: "computer", description: "Control host windows", parameters: { type: "object", properties: {} } as never },
]);
const emptyDelta = { added: [], removed: [], changed: [] };

/** New-process reconstruction from JSON-only details, as persisted in a transcript. */
function resume(baseline: ToolNoticeState, shown: ToolNoticeState): ToolNoticeState {
	const details = JSON.parse(JSON.stringify({ ...toolNoticeDelta(baseline, shown), toolState: shown }));
	return replayToolNotice(baseline, details, destination);
}

describe("destination availability notice policy", () => {
	it("announces one stable added/removed delta, then none on later turns or a fresh process", () => {
		const policy = new ToolAvailabilityDebounce();
		const notices = [];
		let known = source;
		for (const now of [0, 4_999, 5_000, 5_001, 50_000]) {
			const shown = policy.reconcile(known, destination, now);
			const delta = toolNoticeDelta(known, shown);
			if (delta.added.length + delta.removed.length + delta.changed.length > 0) {
				notices.push(delta);
				known = resume(source, shown);
			}
		}
		// No full roster: unchanged read/eval are not mentioned.
		expect(notices).toEqual([{ added: ["computer"], removed: ["browser"], changed: [] }]);
		const fresh = new ToolAvailabilityDebounce();
		expect(toolNoticeDelta(known, fresh.reconcile(known, destination, 0))).toEqual(emptyDelta);
	});

	it("reports a later return to the source set against the shown destination, not the capture", () => {
		const policy = new ToolAvailabilityDebounce();
		const known = resume(source, destination);
		expect(toolNoticeDelta(known, policy.reconcile(known, source, 0))).toEqual(emptyDelta);
		const shown = policy.reconcile(known, source, 5_000);
		expect(toolNoticeDelta(known, shown)).toEqual({
			added: ["browser"],
			removed: ["computer"],
			changed: [],
		});
		const restored = resume(source, shown);
		expect(toolNoticeDelta(restored, new ToolAvailabilityDebounce().reconcile(restored, source, 0))).toEqual(
			emptyDelta,
		);
	});

	it("does not announce a transient loss/recovery or its later stable original state", () => {
		const policy = new ToolAvailabilityDebounce();
		const missing = toolNoticeState(schemas.slice(0, 2));
		const observations = [
			{ tools: missing, now: 0 },
			{ tools: missing, now: 4_999 },
			{ tools: source, now: 5_000 },
			{ tools: source, now: 50_000 },
		];
		expect(
			observations.map(({ tools, now }) => toolNoticeDelta(source, policy.reconcile(source, tools, now))),
		).toEqual(observations.map(() => emptyDelta));
	});

	it("restarts the quiet window for roster events between prompt observations", () => {
		const policy = new ToolAvailabilityDebounce();
		policy.reconcile(source, destination, 0);
		// A loss/recovery event happened before the next prompt sampled the
		// same set. It must not count the old candidate's five-second age.
		policy.reset();
		expect(toolNoticeDelta(source, policy.reconcile(source, destination, 8_000))).toEqual(emptyDelta);
		expect(toolNoticeDelta(source, policy.reconcile(source, destination, 12_999))).toEqual(emptyDelta);
		expect(toolNoticeDelta(source, policy.reconcile(source, destination, 13_000))).toEqual({
			added: ["computer"],
			removed: ["browser"],
			changed: [],
		});
	});

	it("does not classify eval-only implementations or tool order as newly available", () => {
		// The source's wire roster can be just read/eval, while execution
		// schemas also contain browser. Only execution schemas are the baseline.
		const current = toolNoticeState([...schemas].reverse());
		const policy = new ToolAvailabilityDebounce();
		expect(toolNoticeDelta(source, policy.reconcile(source, current, 0))).toEqual(emptyDelta);
	});

	it("reconciles schema changes immediately without committing deferred membership", () => {
		const policy = new ToolAvailabilityDebounce();
		const current = toolNoticeState([
			{
				name: "read",
				description: "Read files with line ranges",
				parameters: { type: "object", properties: {} } as never,
			},
			...schemas.slice(1, 2),
		]);
		const shown = policy.reconcile(source, current, 0);
		expect(toolNoticeDelta(source, shown)).toEqual({ added: [], removed: [], changed: ["read"] });
		// An environment/schema notice before debounce expiry must not silently
		// tell future processes that the withheld browser removal was shown.
		const known = resume(source, shown);
		expect(Object.keys(known).sort()).toEqual(["browser", "eval", "read"]);
		expect(toolNoticeDelta(known, policy.reconcile(known, current, 1))).toEqual(emptyDelta);
		expect(toolNoticeDelta(known, policy.reconcile(known, current, 5_000))).toEqual({
			added: [],
			removed: ["browser"],
			changed: [],
		});
	});

	it("replays legacy deltas without re-announcing their tools or forgetting unrelated tools", () => {
		const known = replayToolNotice(
			source,
			{
				added: ["computer"],
				removed: ["browser"],
				changed: ["read"],
			},
			destination,
		);
		expect(toolNoticeDelta(known, destination)).toEqual(emptyDelta);
	});
});

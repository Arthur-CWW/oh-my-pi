import { describe, expect, it } from "bun:test";
import {
	renderBranchSummaryContext,
	renderCompactionSummaryContext,
	renderHandoffSummaryContext,
} from "@oh-my-pi/pi-agent-core/compaction/messages";

describe("summary context", () => {
	// A provider-written summary carries tool output as it was: CRLF line ends, trailing spaces, blank runs.
	const summary = "Traceback:\r\n  File x  \n\n\n\nKeyError: 'state'\t\nOMP-SUMMARY-SLOT-7c1e $& $1";

	it("reaches the model byte for byte, whatever the template formatting does", () => {
		for (const render of [renderCompactionSummaryContext, renderHandoffSummaryContext, renderBranchSummaryContext]) {
			const text = render(summary);
			expect(text).toContain(summary);
			expect(text.split(summary)).toHaveLength(2);
		}
		expect(renderCompactionSummaryContext(summary)).toBe(
			`Prior model work/tool state available.\nMUST build on prior work; NEVER duplicate prior work.\n\n<summary>\n${summary}\n</summary>`,
		);
	});
});

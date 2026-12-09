import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	computeDeliveredMessagesDigest,
	computeWireInputDigest,
	estimateForkPreflightBudget,
	findNearestCompleteCut,
	ForkSeedValidationError,
	selectAndProjectForkSeed,
	stripLeadingDeveloperItems,
	validateForkSelectorSyntax,
} from "@oh-my-pi/pi-coding-agent/session/fork-seed";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const openaiResponsesModel: Model<"openai-responses"> = {
	...getBundledModel("openai", "gpt-5.4"),
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
};

function userMsg(text: string, ts = 1000): UserMessage {
	return { role: "user", content: text, timestamp: ts };
}

function assistantMsg(
	content: AssistantMessage["content"],
	options: {
		ts?: number;
		stopReason?: AssistantMessage["stopReason"];
		responseId?: string;
		cost?: number;
		input?: number;
		output?: number;
	} = {},
): AssistantMessage {
	const input = options.input ?? 500;
	const output = options.output ?? 120;
	const costTotal = options.cost ?? 0.05;
	return {
		role: "assistant",
		content,
		api: openaiResponsesModel.api,
		provider: openaiResponsesModel.provider,
		model: openaiResponsesModel.id,
		stopReason: options.stopReason ?? "stop",
		responseId: options.responseId,
		timestamp: options.ts ?? 1001,
		usage: {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			cost: { input: costTotal * 0.6, output: costTotal * 0.4, cacheRead: 0, cacheWrite: 0, total: costTotal },
		},
	};
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		details,
		timestamp: 1002,
	};
}

describe("fork-seed selector syntax", () => {
	it("accepts 'here' and exact entry IDs while rejecting URLs, paths, numeric offsets, and blanks", () => {
		expect(validateForkSelectorSyntax("here")).toBe("here");
		expect(validateForkSelectorSyntax("abc123def")).toBe("abc123def");
		// Valid 8-hex-character session entry IDs can consist solely of digits (0-9).
		expect(validateForkSelectorSyntax("14757889")).toBe("14757889");

		for (const bad of [
			"",
			"   ",
			" here ",
			"history://current/full",
			"agent://Scout",
			"/tmp/session.jsonl",
			"./session.jsonl",
			"../session.jsonl",
			"~/session.jsonl",
			"foo/bar",
			"foo.jsonl",
			123,
			null,
		]) {
			expect(() => validateForkSelectorSyntax(bad)).toThrow(ForkSeedValidationError);
		}
	});

	it("lets exact on-branch all-digit entry IDs win over numeric-offset diagnostics, and diagnoses missing numeric strings as offsets", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-all-digit");
		sm.appendMessage(userMsg("Synthetic numeric ID test"));
		const entries = sm.getEntries().map((entry, idx) => (idx === 0 ? { ...entry, id: "11231258" } : entry));
		const branch = entries;
		const seed = await selectAndProjectForkSeed({
			requestedFork: "11231258",
			toolCallId: "tc-all-digit",
			sourceSessionId: sm.getSessionId(),
			sourceEntries: entries,
			activeBranch: branch,
			model: openaiResponsesModel,
		});
		expect(seed.actualEntryId).toBe("11231258");

		// Missing numeric offset strings are rejected AFTER exact lookup misses
		for (const badOffset of ["-1", "+2", "0", "42"]) {
			await expect(
				selectAndProjectForkSeed({
					requestedFork: badOffset,
					toolCallId: "tc-offset",
					sourceSessionId: sm.getSessionId(),
					sourceEntries: entries,
					activeBranch: branch,
					model: openaiResponsesModel,
				}),
			).rejects.toThrow(/numeric offset/i);
		}
	});
});

describe("selectAndProjectForkSeed", () => {
	it("selects an explicit user message inclusively (retaining it) without mutating the source leaf", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-user");
		const u1 = sm.appendMessage(userMsg("First question"));
		const a1 = sm.appendMessage(assistantMsg([{ type: "text", text: "First answer" }]));
		const u2 = sm.appendMessage(userMsg("Second question"));
		const a2 = sm.appendMessage(assistantMsg([{ type: "text", text: "Second answer" }]));

		const leafBefore = sm.getLeafId();
		expect(leafBefore).toBe(a2);

		const seed = await selectAndProjectForkSeed({
			requestedFork: u2,
			toolCallId: "tc-1",
			sourceSessionId: sm.getSessionId(),
			sourceEntries: sm.getEntries(),
			activeBranch: sm.getBranch(),
			model: openaiResponsesModel,
		});

		expect(seed.actualEntryId).toBe(u2);
		expect(seed.messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
		expect((seed.messages[2] as UserMessage).content).toBe("Second question");
		expect(sm.getLeafId()).toBe(a2);
		expect(u1).not.toBe(a1);
	});

	it("rejects missing, off-branch, non-message, and at-or-before-/clear entry IDs", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-invalid");
		const u1 = sm.appendMessage(userMsg("Before clear"));
		const a1 = sm.appendMessage(assistantMsg([{ type: "text", text: "Old answer" }]));
		const clearId = sm.appendResetBoundary();
		const u2 = sm.appendMessage(userMsg("After clear"));
		const a2 = sm.appendMessage(assistantMsg([{ type: "text", text: "Branch A" }]));

		// Create an off-branch entry on a sibling branch, then move back to Branch A
		sm.branch(u2);
		const offBranch = sm.appendMessage(assistantMsg([{ type: "text", text: "Branch B" }]));
		sm.branch(a2);
		const modelChangeId = sm.appendModelChange("openai/gpt-5.4");

		await expect(
			selectAndProjectForkSeed({
				requestedFork: "nonexistent-id",
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/not found/i);

		await expect(
			selectAndProjectForkSeed({
				requestedFork: offBranch,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/off the caller's active branch/i);

		for (const preClear of [u1, a1, clearId]) {
			await expect(
				selectAndProjectForkSeed({
					requestedFork: preClear,
					toolCallId: "tc-1",
					sourceSessionId: sm.getSessionId(),
					sourceEntries: sm.getEntries(),
					activeBranch: sm.getBranch(),
					model: openaiResponsesModel,
				}),
			).rejects.toThrow(/\/clear/i);
		}

		await expect(
			selectAndProjectForkSeed({
				requestedFork: modelChangeId,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(new RegExp(a2));
	});

	it("rejects dangling tool calls and split tool-result groups, naming the nearest complete cut without silently advancing", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-tool-cuts");
		const u1 = sm.appendMessage(userMsg("Inspect two files"));
		const aWithCalls = sm.appendMessage(
			assistantMsg(
				[
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "b.ts" } },
				],
				{ stopReason: "toolUse" },
			),
		);
		const r1 = sm.appendMessage(toolResultMsg("call-1", "read", "contents of a.ts"));
		const r2 = sm.appendMessage(toolResultMsg("call-2", "read", "contents of b.ts"));

		// Dangling tool calls at the assistant turn -> reject, naming nearest complete cut (u1 at distance 1)
		await expect(
			selectAndProjectForkSeed({
				requestedFork: aWithCalls,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(new RegExp(`dangling tool call.*${u1}`, "i"));

		// Split tool-result group at r1 -> reject, naming r2
		await expect(
			selectAndProjectForkSeed({
				requestedFork: r1,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(new RegExp(`splits a tool-result group.*${r2}`, "i"));

		// Complete tool-result group at r2 -> succeeds!
		const seed = await selectAndProjectForkSeed({
			requestedFork: r2,
			toolCallId: "tc-1",
			sourceSessionId: sm.getSessionId(),
			sourceEntries: sm.getEntries(),
			activeBranch: sm.getBranch(),
			model: openaiResponsesModel,
		});
		expect(seed.actualEntryId).toBe(r2);
		expect(seed.messages.map(m => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult"]);
	});

	it("rejects cuts that would re-expose history hidden by active compaction, and rejects opaque compaction", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-compaction");
		const u1 = sm.appendMessage(userMsg("Secret early detail"));
		const a1 = sm.appendMessage(assistantMsg([{ type: "text", text: "Acknowledged secret" }]));
		const u2 = sm.appendMessage(userMsg("Kept recent turn"));
		const a2 = sm.appendMessage(assistantMsg([{ type: "text", text: "Kept answer" }]));
		sm.appendCompaction("Portable summary of early turns", "Summary", u2, 2000);
		const u3 = sm.appendMessage(userMsg("Post-compaction turn"));

		// u1 and a1 are hidden by compaction; u2/a2 precede compaction so projecting at them would re-expose u1/a1!
		for (const preCompaction of [u1, a1, u2, a2]) {
			await expect(
				selectAndProjectForkSeed({
					requestedFork: preCompaction,
					toolCallId: "tc-1",
					sourceSessionId: sm.getSessionId(),
					sourceEntries: sm.getEntries(),
					activeBranch: sm.getBranch(),
					model: openaiResponsesModel,
				}),
			).rejects.toThrow(/re-expose compacted history/i);
		}

		// u3 is after portable text compaction -> allowed!
		const postSeed = await selectAndProjectForkSeed({
			requestedFork: u3,
			toolCallId: "tc-1",
			sourceSessionId: sm.getSessionId(),
			sourceEntries: sm.getEntries(),
			activeBranch: sm.getBranch(),
			model: openaiResponsesModel,
		});
		expect(postSeed.messages[0]?.role).toBe("compactionSummary");
		expect(postSeed.items[0]?.kind).toBe("compaction");

		// Opaque provider-native compaction -> rejected!
		sm.appendCompaction("Placeholder", "Remote", "", 4000, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [{ type: "compaction", encrypted_content: "opaque-blob" }],
				},
			},
		});
		const u4 = sm.appendMessage(userMsg("After opaque compaction"));
		await expect(
			selectAndProjectForkSeed({
				requestedFork: u4,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/opaque provider-native compaction/i);
	});

	it("rejects unsupported media and unavailable immutable artifact/blob references, while pinning available artifacts", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-media");
		const uImg = sm.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Look at this screenshot" },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			timestamp: 1000,
		});

		await expect(
			selectAndProjectForkSeed({
				requestedFork: uImg,
				toolCallId: "tc-1",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/unsupported "image" media/i);

		const smRef = SessionManager.inMemory("/tmp/fork-seed-refs");
		smRef.appendMessage(userMsg("Run grep"));
		smRef.appendMessage(
			assistantMsg([{ type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "foo" } }], {
				stopReason: "toolUse",
			}),
		);
		const rSpill = smRef.appendMessage(toolResultMsg("c1", "grep", "truncated [raw output: local://7.log]"));

		// Unavailable artifact -> rejected
		await expect(
			selectAndProjectForkSeed({
				requestedFork: rSpill,
				toolCallId: "tc-1",
				sourceSessionId: smRef.getSessionId(),
				sourceEntries: smRef.getEntries(),
				activeBranch: smRef.getBranch(),
				model: openaiResponsesModel,
				readArtifact: async () => null,
			}),
		).rejects.toThrow(/local:\/\/7\.log.*unavailable/i);

		// Available artifact -> materialized & pinned for independent child retention!
		const pinnedSeed = await selectAndProjectForkSeed({
			requestedFork: rSpill,
			toolCallId: "tc-1",
			sourceSessionId: smRef.getSessionId(),
			sourceEntries: smRef.getEntries(),
			activeBranch: smRef.getBranch(),
			model: openaiResponsesModel,
			readArtifact: async id => (id === "7" ? "pinned spill body line 1\n" : null),
		});
		expect(pinnedSeed.pinnedArtifactIds).toEqual(["7"]);
		expect(pinnedSeed.pinnedArtifacts).toEqual([{ id: "7", content: "pinned spill body line 1\n" }]);

		// Immutable blob references are explicitly rejected in Slice 1
		const smBlob = SessionManager.inMemory("/tmp/fork-seed-blob");
		const uBlob = smBlob.appendMessage(userMsg(`Check blob:sha256:${"a".repeat(64)} please`));
		await expect(
			selectAndProjectForkSeed({
				requestedFork: uBlob,
				toolCallId: "tc-blob",
				sourceSessionId: smBlob.getSessionId(),
				sourceEntries: smBlob.getEntries(),
				activeBranch: smBlob.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/blob retention is not supported/i);
	});

	it("rejects pre-reset trigger captures after /clear, fails closed on missing model capture, and preserves canonical compaction leaf for direct host 'here'", async () => {
		// 1. Pre-reset trigger capture MUST be invalidated after appendResetBoundary()
		const smReset = SessionManager.inMemory("/tmp/fork-seed-reset-capture");
		const uPreReset = smReset.appendMessage(userMsg("PRE_RESET_SECRET_EXAMPLE"));
		const preResetBranchIds = smReset.getBranch().map(e => e.id);
		smReset.appendResetBoundary();
		smReset.appendMessage(userMsg("Post-reset clean prompt"));
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-stale-capture",
				sourceSessionId: smReset.getSessionId(),
				sourceEntries: smReset.getEntries(),
				activeBranch: smReset.getBranch(),
				model: openaiResponsesModel,
				triggerCapture: {
					sourceSessionId: smReset.getSessionId(),
					requestToken: "req-1",
					cutLeafId: uPreReset,
					branchEntryIds: preResetBranchIds,
					resetBoundaryId: undefined,
					model: openaiResponsesModel,
				},
			}),
		).rejects.toThrow(/\/clear|reset boundary/i);

		// 2. Model-emitted task({ fork: "here" }) without triggerCapture MUST fail closed
		const smNoCapture = SessionManager.inMemory("/tmp/fork-seed-missing-capture");
		smNoCapture.appendMessage(userMsg("Run a fork"));
		smNoCapture.appendMessage(
			assistantMsg([{ type: "toolCall", id: "tc-model-no-cap", name: "task", arguments: { fork: "here" } }], {
				stopReason: "toolUse",
			}),
		);
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-model-no-cap",
				sourceSessionId: smNoCapture.getSessionId(),
				sourceEntries: smNoCapture.getEntries(),
				activeBranch: smNoCapture.getBranch(),
				model: openaiResponsesModel,
			}),
		).rejects.toThrow(/triggering model request snapshot was not captured/i);

		// 3. Direct host "here" when compaction is the latest leaf MUST project [summary, retained], NOT raw pre-compaction text!
		const smComp = SessionManager.inMemory("/tmp/fork-seed-compaction-leaf");
		smComp.appendMessage(userMsg("RAW_COMPACTED_SECRET_MUST_NOT_LEAK"));
		smComp.appendMessage(assistantMsg([{ type: "text", text: "Acknowledged secret." }]));
		const uRetained = smComp.appendMessage(userMsg("Retained tail question"));
		smComp.appendCompaction("Clean summary only.", undefined, uRetained, 800);
		const compSeed = await selectAndProjectForkSeed({
			requestedFork: "here",
			toolCallId: "tc-direct-comp-leaf",
			sourceSessionId: smComp.getSessionId(),
			sourceEntries: smComp.getEntries(),
			activeBranch: smComp.getBranch(),
			model: openaiResponsesModel,
		});
		const serialized = JSON.stringify(compSeed.messages);
		expect(serialized).toContain("Clean summary only.");
		expect(serialized).toContain("Retained tail question");
		expect(serialized).not.toContain("RAW_COMPACTED_SECRET_MUST_NOT_LEAK");
	});

	it("persists child lineage and inherited entries in an independent journal without double-counting historical usage on reopen", async () => {
		using dir = TempDir.createSync("@omp-fork-seed-reopen-");
		const parent = SessionManager.create(dir.path(), dir.join("parent"));
		parent.appendMessage(userMsg("Read config.ts"));
		parent.appendMessage(
			assistantMsg([{ type: "toolCall", id: "c-read", name: "read", arguments: { path: "config.ts" } }], {
				stopReason: "toolUse",
				responseId: "resp_parent_secret_123",
				input: 1200,
				output: 300,
				cost: 0.25,
			}),
		);
		const rRead = parent.appendMessage(
			toolResultMsg("c-read", "read", "export const port = 8080;", { internalPrivateField: "must-not-copy" }),
		);
		parent.appendMessage(
			assistantMsg([{ type: "text", text: "Found port 8080." }], {
				responseId: "resp_parent_secret_456",
				input: 1500,
				output: 100,
				cost: 0.35,
			}),
		);

		const seed = await selectAndProjectForkSeed({
			requestedFork: "here",
			toolCallId: "tc-fork",
			sourceSessionId: parent.getSessionId(),
			sourceEntries: parent.getEntries(),
			activeBranch: parent.getBranch(),
			model: openaiResponsesModel,
		});

		const childPath = dir.join("child.jsonl");
		const child = await SessionManager.open(childPath, undefined, undefined, {
			initialCwd: dir.path(),
			parentSession: parent.getSessionId(),
			suppressBreadcrumb: true,
		});
		const lineage = child.seedFromFork({
			items: seed.items,
			lineage: {
				sourceSessionId: seed.sourceSessionId,
				requestedFork: "here",
				actualEntryId: seed.actualEntryId,
				framing: "sibling-prefix",
				framingReason: "re-rendered read-only child framing",
				seedMessageCount: seed.items.length,
			},
		});

		// Append child's own turn with its own usage
		child.appendMessage(userMsg("Propose smallest design", 2000));
		child.appendMessage(
			assistantMsg([{ type: "text", text: "Smallest design proposal." }], {
				ts: 2001,
				input: 400,
				output: 80,
				cost: 0.04,
			}),
		);
		await child.ensureOnDisk();
		await child.flush();

		// Mutate parent afterwards (append + clear) to prove child independence
		parent.appendResetBoundary();
		parent.appendMessage(userMsg("Parent moved on", 3000));

		// Reopen child from disk
		const reopened = await SessionManager.open(childPath, undefined, undefined, {
			initialCwd: dir.path(),
			suppressBreadcrumb: true,
		});
		const reopenedLineage = reopened.getForkLineage();
		expect(reopenedLineage).toEqual(lineage);
		expect(reopenedLineage?.sourceSessionId).toBe(parent.getSessionId());
		expect(reopenedLineage?.seedBoundaryId).toBe(lineage.seedBoundaryId);
		expect(reopenedLineage?.framing).toBe("sibling-prefix");

		// Inherited records are distinguishable and sanitized
		const entries = reopened.getEntries();
		const inherited = entries.filter(entry => entry.inheritedFromFork === true);
		expect(inherited).toHaveLength(seed.items.length);
		for (const entry of inherited) {
			if (entry.type === "message" && entry.message.role === "assistant") {
				expect(entry.message.responseId).toBeUndefined();
				expect(entry.message.usage.totalTokens).toBe(0);
				expect(entry.message.usage.cost.total).toBe(0);
			}
			if (entry.type === "message" && entry.message.role === "toolResult") {
				expect(entry.message.details).toBeUndefined();
			}
		}

		// Reopened context has inherited messages + child's own turn
		const ctx = reopened.buildSessionContext({ model: openaiResponsesModel });
		expect(ctx.messages.map(m => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"user",
			"assistant",
		]);

		// Usage statistics reflect ONLY the child's own turn (zero double-counting of parent's 0.60 USD / 3100 tokens!)
		const usage = reopened.getUsageStatistics();
		expect(usage.input).toBe(400);
		expect(usage.output).toBe(80);
		expect(usage.totalTokens).toBe(480);
		expect(usage.cost).toBeCloseTo(0.04, 6);
		expect(rRead).toBeTruthy();
	});

	it("preflights rendered seed + suffix + effective output cap with the real model tokenizer (catching high-token Unicode overflow)", () => {
		const fits = estimateForkPreflightBudget({
			model: openaiResponsesModel,
			systemPrompt: ["System instructions"],
			tools: [],
			seedMessages: [userMsg("short history")],
			suffixText: "short task",
			contextWindow: 16_000,
			maxOutputTokens: 4096,
		});
		expect(fits.fits).toBe(true);

		const overflows = estimateForkPreflightBudget({
			model: openaiResponsesModel,
			systemPrompt: ["System instructions"],
			tools: [],
			seedMessages: [userMsg("x".repeat(40_000))],
			suffixText: "y".repeat(20_000),
			contextWindow: 8_000,
			maxOutputTokens: 4096,
		});
		expect(overflows.fits).toBe(false);
		expect(overflows.totalTokens).toBeGreaterThan(8_000);

		// High-token Unicode suffix (~9,000 tokens) against a 4,096-token window:
		// 9,000 chars would be underestimated as ~2,250 tokens under `chars / 4` (falsely fitting 4,096),
		// whereas the real o200k_base tokenizer counts ~9,000+ tokens plus the effective output cap!
		const unicodeSuffix = "🧪🔥漢字".repeat(1500);
		expect(Math.ceil(unicodeSuffix.length / 4)).toBeLessThan(2500);
		const unicodeOverflow = estimateForkPreflightBudget({
			model: { ...openaiResponsesModel, contextWindow: 4096, maxTokens: 1024 },
			systemPrompt: ["System instructions"],
			tools: [],
			seedMessages: [userMsg("Short baseline prompt.")],
			suffixText: unicodeSuffix,
			contextWindow: 4096,
			maxOutputTokens: 1024,
		});
		expect(unicodeOverflow.suffixTokens).toBeGreaterThan(8000);
		expect(unicodeOverflow.outputHeadroom).toBeGreaterThanOrEqual(1024);
		expect(unicodeOverflow.fits).toBe(false);
		expect(unicodeOverflow.totalTokens).toBeGreaterThan(9000);
	});

	it("favors the earlier complete cut on equal-distance ties in findNearestCompleteCut", () => {
		const smTie = SessionManager.inMemory("/tmp/fork-seed-tie");
		const uBefore = smTie.appendMessage(userMsg("Before tool call"));
		smTie.appendMessage(
			assistantMsg([{ type: "toolCall", id: "single-call", name: "read", arguments: { path: "a.ts" } }], {
				stopReason: "toolUse",
			}),
		);
		smTie.appendMessage(toolResultMsg("single-call", "read", "file contents"));
		const branch = smTie.getBranch();
		// Assistant entry is at index 1: earlier complete cut (`uBefore`) is delta=1 backward,
		// later complete cut (`rSingle`) is delta=1 forward -> tie MUST favor `uBefore`!
		expect(findNearestCompleteCut(branch, 1, 0)).toBe(uBefore);
	});

	it("fails closed when a context hook or before_provider_request hook mutated/filtered the delivered 'here' input", async () => {
		const sm = SessionManager.inMemory("/tmp/fork-seed-hook-equiv");
		const u1 = sm.appendMessage(userMsg("SENSITIVE_FILTERED_MESSAGE"));
		const u2 = sm.appendMessage(userMsg("Visible prompt"));
		const branchIds = sm.getBranch().map(e => e.id);

		// 1. Context hook filtered u1 so deliveredMessagesDigest only reflects [u2] -> MUST reject!
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-ctx-hook",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
				triggerCapture: {
					sourceSessionId: sm.getSessionId(),
					requestToken: "req-ctx-hook",
					cutLeafId: u2,
					branchEntryIds: branchIds,
					deliveredMessagesDigest: "0".repeat(64), // mismatched digest
					model: openaiResponsesModel,
				},
			}),
		).rejects.toThrow(/delivered model input diverged/i);

		// 2. before_provider_request hook mutated payload.input -> MUST reject!
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-req-hook",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
				triggerCapture: {
					sourceSessionId: sm.getSessionId(),
					requestToken: "req-wire-hook",
					cutLeafId: u2,
					branchEntryIds: branchIds,
					providerHookMutatedInput: true,
					model: openaiResponsesModel,
				},
			}),
		).rejects.toThrow(/before_provider_request hook modified or filtered/i);

		// 3. Missing post-hook wire `input` digest on openai-responses -> MUST fail closed!
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-missing-wire-digest",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
				triggerCapture: {
					sourceSessionId: sm.getSessionId(),
					requestToken: "req-missing-wire",
					cutLeafId: u2,
					branchEntryIds: branchIds,
					deliveredMessagesDigest: computeDeliveredMessagesDigest([
						userMsg("SENSITIVE_FILTERED_MESSAGE"),
						userMsg("Visible prompt"),
					]),
					model: openaiResponsesModel,
				},
			}),
		).rejects.toThrow(/did not capture a verified post-hook wire `input` digest/i);

		// 4. Actual post-hook wire `input` omitted earlier message u1 (even though u2 is still last) -> MUST reject!
		const omittedOnlyU2Wire = buildParams(
			openaiResponsesModel,
			{ systemPrompt: [], messages: [userMsg("Visible prompt")] },
			{ statefulResponses: false, preferWebsockets: false },
			undefined,
		).params.input;
		await expect(
			selectAndProjectForkSeed({
				requestedFork: "here",
				toolCallId: "tc-omitted-wire",
				sourceSessionId: sm.getSessionId(),
				sourceEntries: sm.getEntries(),
				activeBranch: sm.getBranch(),
				model: openaiResponsesModel,
				triggerCapture: {
					sourceSessionId: sm.getSessionId(),
					requestToken: "req-omitted-wire",
					cutLeafId: u2,
					branchEntryIds: branchIds,
					deliveredWireInputHistoryDigest: computeWireInputDigest(
						stripLeadingDeveloperItems(Array.isArray(omittedOnlyU2Wire) ? omittedOnlyU2Wire : []),
					),
					model: openaiResponsesModel,
				},
			}),
		).rejects.toThrow(/actual post-hook wire `input` diverged/i);
		expect(u1).toBeTruthy();
	});
});

import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	canModelReadSeed,
	countSharedWireMessages,
	findNearestCompleteCut,
	ForkSeedValidationError,
	selectAndProjectForkSeed,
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

	it("rejects cuts that would re-expose history hidden by active compaction", async () => {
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
		expect(postSeed.entries.some(entry => entry.type === "compaction")).toBe(true);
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
});

describe("the entries a fork copies", () => {
	it("rebuild the source's context exactly, and never count as the child's work", async () => {
		using dir = TempDir.createSync("@omp-fork-copy-");
		const source = SessionManager.inMemory(dir.path());
		source.appendMessage(userMsg("hidden by compaction", 1));
		const keptId = source.appendMessage(userMsg("kept", 2));
		source.appendMessage(
			assistantMsg(
				[
					{ type: "thinking", thinking: "signed", thinkingSignature: "sig-1" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.png" } },
				],
				{ ts: 3, stopReason: "toolUse", responseId: "resp-1" },
			),
		);
		source.appendMessage({
			...toolResultMsg("call-1", "read", "see local://12.log and blob:sha256:" + "a".repeat(64)),
			content: [
				{ type: "text", text: "see local://12.log" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
		});
		source.appendCompaction("Summary so far.", "short", keptId, 900);
		source.appendCustomEntry("omp-unrelated-extension-state", { secret: true });
		const leaf = source.appendMessage(userMsg("latest", 5));

		const seed = await selectAndProjectForkSeed({
			requestedFork: leaf,
			toolCallId: "tc",
			sourceSessionId: "source",
			sourceEntries: source.getEntries(),
			activeBranch: source.getBranch(),
			model: openaiResponsesModel,
		});
		expect(JSON.stringify(seed.entries)).not.toContain("hidden by compaction");
		expect(seed.entries.some(entry => entry.type === "custom")).toBe(false);

		const file = dir.join("child.jsonl");
		const child = await SessionManager.open(file);
		child.seedFromFork({
			entries: seed.entries,
			lineage: {
				sourceSessionId: "source",
				requestedFork: leaf,
				actualEntryId: leaf,
				framing: "parent-prefix",
				seedMessageCount: seed.messages.length,
			},
		});
		const expected = JSON.stringify(source.buildSessionContext().messages);
		expect(JSON.stringify(child.buildSessionContext().messages)).toBe(expected);
		expect(child.getUsageStatistics().cost).toBe(0);
		await child.ensureOnDisk();
		await child.close();
		const reopened = await SessionManager.open(file);
		expect(JSON.stringify(reopened.buildSessionContext().messages)).toBe(expected);
		expect(reopened.getForkLineage()?.actualEntryId).toBe(leaf);
		await reopened.close();
	});

	it("keep a provider-native compaction for its own provider and refuse it to one that cannot read it", async () => {
		const source = SessionManager.inMemory("/tmp/fork-native-compaction");
		source.appendMessage(userMsg("before", 1));
		source.appendCompaction("", undefined, "", 900, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [{ type: "compaction", encrypted_content: "x" }],
				},
			},
		});
		const leaf = source.appendMessage(userMsg("after", 3));
		const seedNow = () =>
			selectAndProjectForkSeed({
				requestedFork: leaf,
				toolCallId: "tc",
				sourceSessionId: "source",
				sourceEntries: source.getEntries(),
				activeBranch: source.getBranch(),
				model: openaiResponsesModel,
			});
		const other: Model = { ...getBundledModel("anthropic", "claude-opus-4-5") };
		expect(canModelReadSeed(await seedNow(), openaiResponsesModel)).toBe(true);
		expect(canModelReadSeed(await seedNow(), other)).toBe(false);
	});
});

describe("countSharedWireMessages", () => {
	const parent = [
		{ role: "user", content: "hello" },
		{ role: "user", content: [{ type: "text", text: "tail", cache_control: { type: "ephemeral" } }] },
	];

	it("ignores cache breakpoints and accepts a last message the child continued", () => {
		const child = [
			{ role: "user", content: [{ type: "text", text: "hello" }] },
			{
				role: "user",
				content: [
					{ type: "text", text: "tail" },
					{ type: "text", text: "assignment" },
				],
			},
		];
		expect(countSharedWireMessages(parent, child)).toBe(2);
	});

	it("stops at the first message that changed", () => {
		expect(countSharedWireMessages(parent, [{ role: "user", content: "hullo" }, parent[1]])).toBe(0);
	});
});

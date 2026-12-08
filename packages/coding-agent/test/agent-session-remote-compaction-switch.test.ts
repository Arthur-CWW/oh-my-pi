/**
 * An OpenAI remote compaction stores the compacted history in an opaque,
 * provider-bound payload and only a placeholder summary. A model that cannot
 * replay that payload must read the history behind it instead of the
 * placeholder, from the first request after the switch, and a target too small
 * for that history must compact it before sending.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { UNADMITTED_INPUT_CUSTOM_TYPE } from "@oh-my-pi/pi-agent-core/compaction/entries";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");
const anthropicClaude = getBundledModel<"anthropic-messages">("anthropic", "claude-opus-5-5");

function assistant(model: Model, text: string, input = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/**
 * `turns` GPT turns behind an OpenAI remote compaction, then one kept reply.
 * The last usage report is the small post-compaction request.
 */
function seedRemoteCompaction(sessionManager: SessionManager, turns: number): void {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(assistant(gpt, `reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: {
				provider: gpt.provider,
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					compactionItem,
				],
				compactionItem,
			},
		},
	});
	sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	sessionManager.appendMessage(assistant(gpt, "Post-compaction reply.", 2_000));
}

function requestText(context: Context | undefined): string {
	return JSON.stringify(context?.messages ?? []);
}

function countFacts(text: string): number {
	return text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
}

describe("cross-provider session switches", () => {
	const originalEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_PROFILE: process.env.PI_PROFILE,
		OMP_PROFILE: process.env.OMP_PROFILE,
	};
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-compaction-switch-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		// `setAgentDir` writes the env and clears profile keys: put back exactly what was there, absent included.
		for (const [key, value] of Object.entries(originalEnv)) restoreEnvValue(key, value);
		__resetDirsFromEnvForTests();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	function startSession(
		sessionManager: SessionManager,
		model: Model,
		settings: Settings,
		mock = createMockModel({ handler: { content: ["ok"] } }),
	): { session: AgentSession; mock: MockModel } {
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		sessions.push(session);
		return { session, mock };
	}

	it("keeps a locally refused input out of the next Claude request even without a context rebuild", async () => {
		const sessionManager = SessionManager.inMemory();
		const rejectedText = "REJECTED oversized input";
		const refusal = "Input too large; no prompt was sent.";
		const input = Promise.withResolvers<string>();
		sessionManager.onEntryAppended = entry => {
			if (entry.type === "message" && entry.message.role === "user") input.resolve(entry.id);
		};
		const mock = createMockModel({
			responses: [
				async () => {
					sessionManager.appendCustomEntry(UNADMITTED_INPUT_CUSTOM_TYPE, { entryId: await input.promise });
					return { stopReason: "error", errorMessage: refusal };
				},
			],
			handler: { content: ["ok"] },
		});
		const { session } = startSession(sessionManager, gpt, Settings.isolated({ "compaction.enabled": false }), mock);
		await session.prompt(rejectedText);
		expect(session.getLastAssistantMessage()?.errorMessage).toBe(refusal);
		await session.setModel(claude);
		await session.prompt("Small request for Claude.");

		const toClaude = requestText(mock.calls[1]?.context);
		expect(toClaude).toContain("Small request for Claude.");
		expect(toClaude).not.toContain(rejectedText);
		expect(toClaude).not.toContain(refusal);
		expect(JSON.stringify(session.buildTranscriptSessionContext().messages)).toContain(rejectedText);
	});

	it("sends Claude a portable summary of what GPT compacted, and GPT its native payload after a switch back", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 6);
		const { session, mock } = startSession(sessionManager, gpt, Settings.isolated({ "compaction.enabled": false }));
		const summarySpy = vi
			.spyOn(compactionModule, "generateSummary")
			.mockImplementation(async messages => `PORTABLE-SUMMARY of ${countFacts(JSON.stringify(messages))} facts`);

		await session.setModel(claude);
		await session.prompt("What came before the compaction?");
		// Written once, from the history GPT's payload covers, before Claude's first request.
		expect(summarySpy).toHaveBeenCalledTimes(1);
		const toClaude = requestText(mock.calls[0]?.context);
		expect(toClaude).toContain("PORTABLE-SUMMARY of 6 facts");
		// Only the kept reply stays raw, like any compaction's tail; no compacted request is re-sent.
		expect(countFacts(toClaude)).toBe(0);
		expect(toClaude).toContain("reply 5:");
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(toClaude).not.toContain(NATIVE_STATE);
		expect(toClaude).toContain("Post-compaction reply.");
		// What the Anthropic encoder puts on the wire: the portable text, never GPT's blob or placeholder,
		// at the size of a summary plus the kept tail rather than the six compacted turns.
		const wire = JSON.stringify(convertAnthropicMessages(mock.calls[0]!.context.messages, anthropicClaude, false));
		expect(wire).toContain("PORTABLE-SUMMARY of 6 facts");
		expect(wire).not.toContain(NATIVE_STATE);
		expect(wire).not.toContain("encrypted_content");
		expect(wire).not.toContain(PLACEHOLDER);
		expect(countFacts(wire)).toBe(0);
		// Re-expanding the six compacted turns would send twelve messages of this size; the kept tail holds one.
		const turn = `${FACT} 0: ${"the quick brown fox jumps over the lazy dog. ".repeat(20)}`.length;
		expect(wire.length).toBeLessThan(4 * turn);

		await session.setModel(gpt);
		await session.prompt("Continue.");
		const toGpt = requestText(mock.calls[1]?.context);
		expect(toGpt).toContain(PLACEHOLDER);
		expect(toGpt).not.toContain("PORTABLE-SUMMARY");

		// Back on Claude, the stored summary is reused, not written again.
		await session.setModel(claude);
		await session.prompt("And now?");
		expect(summarySpy).toHaveBeenCalledTimes(1);
		expect(requestText(mock.calls[2]?.context)).toContain("PORTABLE-SUMMARY of 6 facts");
	});

	it("writes the portable summary with the session's own model, not the smol role", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 2);
		const smol = bundled("openai", "gpt-5.4-mini");
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.enabled": false, modelRoles: { smol: `${smol.provider}/${smol.id}` } }),
		);
		const summarySpy = vi.spyOn(compactionModule, "generateSummary").mockResolvedValue("PORTABLE-SUMMARY");

		await session.setModel(claude);
		await session.prompt("What came before the compaction?");

		expect(summarySpy).toHaveBeenCalledTimes(1);
		expect(summarySpy.mock.calls[0]?.[1]).toMatchObject({ provider: claude.provider, id: claude.id });
	});

	it("writes the portable summary before a native context owner's first prompt, and never refuses the prompt over it", async () => {
		vi.spyOn(modelRegistry, "getSessionCapabilities").mockImplementation(candidate =>
			(candidate as Model | undefined)?.provider === claude.provider
				? { contextOwner: "native", invocation: "prepared" }
				: { contextOwner: "host", invocation: "direct" },
		);
		const portable = (manager: SessionManager) =>
			manager
				.getBranch()
				.filter(entry => entry.type === "custom" && entry.customType === "compaction-portable-summary");

		const written = SessionManager.inMemory();
		seedRemoteCompaction(written, 2);
		// What the native owner's fresh import could read when its prompt went out.
		let portableAtPrompt = -1;
		const first = startSession(
			written,
			gpt,
			Settings.isolated({ "compaction.enabled": false }),
			createMockModel({
				handler: () => {
					portableAtPrompt = portable(written).length;
					return { content: ["ok"] };
				},
			}),
		);
		const summarySpy = vi.spyOn(compactionModule, "generateSummary").mockResolvedValue("PORTABLE-SUMMARY");
		await first.session.setModel(claude);
		await first.session.prompt("Continue natively.");
		expect(summarySpy).toHaveBeenCalledTimes(1);
		expect(portableAtPrompt).toBe(1);

		const failed = SessionManager.inMemory();
		seedRemoteCompaction(failed, 2);
		const second = startSession(failed, gpt, Settings.isolated({ "compaction.enabled": false }));
		summarySpy.mockRejectedValue(new Error("summarizer unavailable"));
		await second.session.setModel(claude);
		await second.session.prompt("Still sent.");
		expect(second.mock.calls).toHaveLength(1);
		expect(portable(failed)).toHaveLength(0);
	});

	it("summarizes a compacted history too large for the target without compacting the target's branch", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session, mock } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["soft"] }),
		);
		const compactSpy = vi.spyOn(compactionModule, "compact");
		const summarySpy = vi
			.spyOn(compactionModule, "generateSummary")
			.mockImplementation(async messages => `PORTABLE-SUMMARY of ${countFacts(JSON.stringify(messages))} facts`);

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		expect(summarySpy).toHaveBeenCalledTimes(1);
		expect(compactSpy).not.toHaveBeenCalled();
		const sent = requestText(mock.calls[0]?.context);
		expect(sent).toContain("PORTABLE-SUMMARY of 160 facts");
		expect(sent).not.toContain(PLACEHOLDER);
		expect(countFacts(sent)).toBe(0);
	});

	it("drops the portable summary for a branch that rewinds before it, and writes it again", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 6);
		const { session, mock } = startSession(sessionManager, gpt, Settings.isolated({ "compaction.enabled": false }));
		const summarySpy = vi.spyOn(compactionModule, "generateSummary").mockResolvedValue("PORTABLE-SUMMARY");
		const beforeSwitch = sessionManager.getLeafId();
		await session.setModel(claude);
		await session.prompt("First Claude question.");
		expect(summarySpy).toHaveBeenCalledTimes(1);

		// A branch from before the summary was written has none of it on its path.
		sessionManager.branch(beforeSwitch!);
		const path = sessionManager.getBranch();
		expect(path.some(entry => entry.type === "custom" && entry.customType === "compaction-portable-summary")).toBe(
			false,
		);
		expect(mock.calls).toHaveLength(1);
	});

	// Native lanes run before a configured endpoint, so an endpoint does not make the remote method portable.
	it.each([
		["no remote endpoint", {}],
		["a remote endpoint", { "compaction.remoteEndpoint": "https://compactor.invalid/summarize" }],
	])("skips the OpenAI remote method for a reader that cannot replay it, with %s", async (_label, extra) => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"], ...extra }),
		);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: `portable summary by ${model.provider}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));

		const result = await session.compact(undefined, { readerModel: claude });

		expect(result.summary).toBe("portable summary by openai");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		// Soft summarization re-expands the history behind the remote boundary.
		expect(countFacts(JSON.stringify(compactSpy.mock.calls[0]![0].messagesToSummarize))).toBeGreaterThan(0);
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("soft");
	});
});

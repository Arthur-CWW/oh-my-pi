import { describe, expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AdvisorRuntime } from "../src/advisor/runtime";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "omp-agy-acp",
		provider: "antigravity-cli",
		model: "native-progress-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

it("reviews a transient native step without consuming the transcript or its dedup state", async () => {
	const rules = {
		role: "custom",
		customType: "plan-mode-context",
		content: "This primary context must still appear in the final delta.",
		display: false,
		timestamp: 2,
	} satisfies AgentMessage;
	const step = assistant("Investigating the failure.");
	step.content.push(
		{ type: "thinking", thinking: "Hidden reasoning." },
		{
			type: "displayTool",
			id: "native-read",
			name: "read_file",
			arguments: { path: "report.txt" },
			status: "completed",
			result: { content: [{ type: "text", text: "Report contents." }] },
		},
	);
	const base: AgentMessage[] = [{ role: "user", content: "Investigate the failure.", timestamp: 1 }];
	const final = [...base, rules, assistant("Final diagnosis.")];
	async function reviews(reportProgress: boolean): Promise<string[]> {
		const prompts: string[] = [];
		const runtime = new AdvisorRuntime(
			{
				prompt: async input => {
					if (typeof input === "string") {
						prompts.push(input);
						return;
					}
					const text: string[] = [];
					for (const message of input) {
						if (message.role !== "user") continue;
						if (typeof message.content === "string") text.push(message.content);
						else for (const block of message.content) if (block.type === "text") text.push(block.text);
					}
					prompts.push(text.join("\n"));
				},
				abort: () => {},
				reset: () => {},
				state: { messages: [] },
			},
			{ snapshotMessages: () => final, includeReasoning: false },
		);
		try {
			runtime.onTurnEnd(base);
			expect(await runtime.waitForCatchup(2_000, 1)).toBe(true);
			if (reportProgress) {
				runtime.onProgress([rules, step], { dispatch: true });
				expect(await runtime.waitForCatchup(2_000, 1)).toBe(true);
			}
			runtime.onTurnEnd(final);
			expect(await runtime.waitForCatchup(2_000, 1)).toBe(true);
			return prompts;
		} finally {
			runtime.dispose();
		}
	}

	const withProgress = await reviews(true);
	const withoutProgress = await reviews(false);
	expect(withProgress).toHaveLength(3);
	expect(withProgress[1]).toContain("[in progress");
	expect(withProgress[1]).toContain("→ read_file [completed]");
	expect(withProgress[1]).toContain('"path": "report.txt"');
	expect(withProgress[1]).toContain("Report contents.");
	expect(withProgress[1]).not.toContain("Hidden reasoning.");
	expect(withProgress[2]).toContain(rules.content);
	expect(withProgress[2]).toBe(withoutProgress[1]);
});

async function withRunningPrimary(
	options: { native: boolean; reviewMode: "turn" | "agent-end"; reviewInterval: number },
	test: (fixture: {
		ctx: ExtensionContext;
		session: AgentSession;
		reviews: Context[];
		finish: () => Promise<void>;
	}) => Promise<void>,
): Promise<void> {
	const tempDir = TempDir.createSync("@pi-advisor-provider-progress-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const primary = createMockModel({ provider: "anthropic" });
	const advisor = createMockModel({ provider: "anthropic", handler: { content: ["No issues."] } });
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	if (options.native) {
		const getSessionCapabilities = modelRegistry.getSessionCapabilities.bind(modelRegistry);
		spyOn(modelRegistry, "getSessionCapabilities").mockImplementation(model =>
			model === primary ? { contextOwner: "native", invocation: "direct" } : getSessionCapabilities(model),
		);
	}
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const runner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry);
	const primaryStarted = Promise.withResolvers<void>();
	const primaryStream = new AssistantMessageEventStream();
	const reviews: Context[] = [];
	const settings = Settings.isolated({
		"advisor.syncBacklog": "strict",
		"advisor.reviewInterval": options.reviewInterval,
		"advisor.reviewMode": options.reviewMode,
		"compaction.enabled": false,
		"todo.enabled": false,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: [], tools: [] },
			streamFn: () => {
				primaryStarted.resolve();
				return primaryStream;
			},
		}),
		sessionManager,
		settings,
		modelRegistry,
		extensionRunner: runner,
		advisorTools: fixedAdvisorTools(),
		advisorStreamFn: (model, context, streamOptions) => {
			reviews.push(context);
			return advisor.stream(model, context, streamOptions);
		},
	});
	let prompt: Promise<unknown> | undefined;
	const final = { ...assistant("Primary complete."), api: primary.api, provider: primary.provider, model: primary.id };
	function finishStream(): void {
		if (primaryStream.done) return;
		primaryStream.push({ type: "start", partial: final });
		primaryStream.push({ type: "done", reason: "stop", message: final });
	}
	try {
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		expect(session.setAdvisorEnabled(true)).toBe(true);
		session.getAdvisorAgent()!.setModel(advisor);
		const ctx = runner.createContext();
		expect(ctx.reviewProviderProgress).toBeFunction();
		ctx.reviewProviderProgress?.([assistant("Idle progress must not count.")]);
		prompt = session.prompt("Start working.");
		await Promise.race([primaryStarted.promise, prompt]);
		expect(session.agent.state.isStreaming).toBe(true);
		await test({
			ctx,
			session,
			reviews,
			finish: async () => {
				finishStream();
				await prompt;
			},
		});
	} finally {
		finishStream();
		await prompt?.catch(() => {});
		await session.dispose();
		authStorage.close();
		await tempDir.remove();
	}
}

describe("native provider progress through ExtensionContext", () => {
	it("counts native steps toward the review interval and keeps them out of the primary transcript", async () => {
		await withRunningPrimary({ native: true, reviewMode: "turn", reviewInterval: 2 }, async fixture => {
			const { ctx, session, reviews, finish } = fixture;
			for (let step = 1; step <= 4; step++) {
				ctx.reviewProviderProgress?.([assistant(`Transient step ${step}.`)]);
				expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
				expect(reviews).toHaveLength(Math.floor(step / 2));
				if (step % 2 === 0) {
					const review = JSON.stringify(reviews.at(-1)?.messages);
					expect(review).toContain(`Transient step ${step - 1}.`);
					expect(review).toContain(`Transient step ${step}.`);
					expect(review).not.toContain("Idle progress");
				}
			}
			await finish();
			expect(JSON.stringify(session.messages)).not.toContain("Transient step");
		});
	});

	it.each([
		{ native: true, reviewMode: "agent-end" as const, reviewInterval: 1 },
		{ native: false, reviewMode: "turn" as const, reviewInterval: 1 },
	])("ignores progress with native=$native and reviewMode=$reviewMode", async options => {
		await withRunningPrimary(options, async ({ ctx, session, reviews, finish }) => {
			ctx.reviewProviderProgress?.([assistant("Ignored update.")]);
			expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
			expect(reviews).toHaveLength(0);
			await finish();
			expect(reviews).toHaveLength(1);
			const review = JSON.stringify(reviews[0]?.messages);
			expect(review).toContain("Primary complete.");
			expect(review).not.toContain("Ignored update.");
		});
	});
});

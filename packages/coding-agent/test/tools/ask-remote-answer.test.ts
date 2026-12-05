import { beforeAll, expect, test } from "bun:test";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { AgentToolContext, AgentToolResult, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ASK_PENDING_EVENT,
	ASK_SETTLED_EVENT,
	type AskPendingEvent,
	type RemoteAskAnswer,
} from "@oh-my-pi/pi-coding-agent/tools/ask";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Container, TUI } from "@oh-my-pi/pi-tui";
import { HtmlFormDialog } from "@oh-my-pi/pi-tui/html-form/dialog";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { getEditorTheme, initTheme } from "@oh-my-pi/pi-tui/theme";
import type { AskToolDetails } from "@oh-my-pi/pi-tui/tools/ask";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";

beforeAll(() => initTheme(false));

const DB_FORM = `<form><fieldset><legend>Database?</legend>
<label><input type="radio" name="db" value="sqlite" checked required> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
</fieldset></form>`;
const remote = (selectedOptions: string[], customInput?: string): RemoteAskAnswer => ({
	answers: [{ selectedOptions, ...(customInput === undefined ? {} : { customInput }) }],
	answeredBy: "agent://Main@nixbox",
});

interface Host {
	session: AgentSession;
	eventBus: EventBus;
	ui: TUI;
	editor: CustomEditor;
	pending: AskPendingEvent[];
	settled: unknown[];
	open(
		html?: string,
		signal?: AbortSignal,
		steering?: AbortSignal,
	): {
		first: Promise<AskPendingEvent>;
		result: Promise<AgentToolResult<AskToolDetails>>;
	};
	key(data: string): void;
	cancelForm(): void;
	dispose(): Promise<void>;
}

// Real SDK native-tool dispatch, event bus, controller dialogs and kitty's headless VT.
// This host composes only the editor surface; no provider, transport, dialog or timer is mocked.
async function scenario(rich: boolean, run: (host: Host) => Promise<void>, settings: Record<string, unknown> = {}) {
	const host = await createHost(rich, settings);
	try {
		await run(host);
	} finally {
		await host.dispose();
	}
}

async function createHost(rich: boolean, settings: Record<string, unknown>): Promise<Host> {
	const dir = TempDir.createSync(path.join(tmpdir(), "omp-remote-form-"));
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const eventBus = new EventBus();
	const manager = SessionManager.inMemory(cwd);
	const created = await createAgentSession({
		cwd,
		agentDir: cwd,
		authStorage,
		modelRegistry,
		eventBus,
		sessionManager: manager,
		model: getBundledModel("openai", "gpt-4o"),
		hasUI: true,
		settings: Settings.isolated({
			"ask.notify": "off",
			"speech.enabled": false,
			"compaction.enabled": false,
			...settings,
		}),
		disableExtensionDiscovery: true,
		extensions: [],
		customTools: [],
		skills: [],
		rules: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		toolNames: ["ask"],
		restrictToolNames: true,
		preservePrompt: false,
	});
	const { session } = created;
	const ui = new TUI(new VirtualTerminal(100, 40));
	const editor = new CustomEditor(getEditorTheme());
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const askContainer = new Container();
	ui.addChild(askContainer);
	ui.addChild(editorContainer);
	ui.setFocus(editor);
	// These are the production controller's dialog-host resources. Other interactive-mode
	// facilities are not mounted; closeLinkBrowser closes a real overlay if one exists.
	const controller = new ExtensionUiController({
		ui,
		editor,
		editorContainer,
		askContainer,
		session,
		sessionManager: manager,
		closeLinkBrowser: () => ui.hideOverlay(),
		statusLine: { setAwaitingAnswer: () => {} },
	} as unknown as InteractiveModeContext);
	const runner = session.extensionRunner!;
	const surface: ExtensionUIContext = {
		...runner.getUIContext(),
		timeoutStartsOnPresentation: true,
		formDialog: rich ? controller.showFormDialog.bind(controller) : undefined,
		select: controller.showHookSelector.bind(controller),
		input: controller.showHookInput.bind(controller),
		editor: controller.showHookEditor.bind(controller),
	};
	created.setToolUIContext(surface, true);
	await initializeExtensions(session, {
		uiContext: surface,
		reportSendError: (_action, error) => {
			throw error;
		},
		reportRuntimeError: error => {
			throw new Error(error.error);
		},
	});
	const pending: AskPendingEvent[] = [];
	const settled: unknown[] = [];
	eventBus.on(ASK_PENDING_EVENT, value => pending.push(value as AskPendingEvent));
	eventBus.on(ASK_SETTLED_EVENT, value => settled.push(value));
	return {
		session,
		eventBus,
		ui,
		editor,
		pending,
		settled,
		open(html = DB_FORM, signal?: AbortSignal, steering?: AbortSignal) {
			const first = Promise.withResolvers<AskPendingEvent>();
			const off = eventBus.on(ASK_PENDING_EVENT, value => {
				off();
				first.resolve(value as AskPendingEvent);
			});
			// A real extension execution context, with the same passive steering metadata
			// supplied by the agent loop. Native dispatch otherwise creates its own SDK context.
			const callerContext = steering
				? ({
						...runner.createContext(),
						hasQueuedMessages: () => session.queuedMessageCount > 0,
						toolCall: { steeringSignal: steering } as ToolCallContext,
					} satisfies AgentToolContext)
				: undefined;
			const result = runner.invokeNativeTool<AskToolDetails>("ask", { html }, { signal, callerContext });
			return { first: first.promise, result };
		},
		key(data: string) {
			const focused = ui.getFocused();
			if (!focused?.handleInput) throw new Error("No dialog has input focus");
			focused.handleInput(data);
		},
		cancelForm() {
			const dialog = ui.getFocused();
			if (!(dialog instanceof HtmlFormDialog)) throw new Error("No form has input focus");
			dialog.handleInput("\x1b");
			expect(ui.getFocused()).toBe(editor);
			dialog.handleNativeEvent({ type: "action", key: "actions/cancel", act: "cancel", mods: [] });
		},
		async dispose() {
			ui.stop();
			ui.dispose();
			await session.dispose();
			authStorage.close();
			await dir.remove();
		},
	};
}

for (const rich of [true, false]) {
	test(
		`remote form answer closes the ${rich ? "rich" : "fallback"} surface without aborting live session work`,
		() =>
			scenario(rich, async host => {
				const shell = host.session.executeBash("printf started; sleep 0.1; printf kept-running");
				const { first, result } = host.open();
				const ask = await first;
				if (rich) expect(host.ui.getFocused()).toBeInstanceOf(HtmlFormDialog);
				expect(ask.questions[0]).toMatchObject({
					id: "db",
					question: "Database?",
					options: ["SQLite", "Postgres"],
					multi: false,
				});
				expect(() => ask.answer(remote(["MySQL"]))).toThrow("enabled options");
				expect(() => ask.answer({ answers: [], answeredBy: "human" })).toThrow("one per field");
				expect(() => ask.answer({ ...remote(["Postgres"]), answeredBy: " " })).toThrow("name who answered");
				expect(() => ask.answer(remote(["SQLite", "Postgres"]))).toThrow("single answer");
				expect(() => ask.answer(remote(["SQLite"], "DuckDB"))).toThrow("single answer");
				expect(host.settled).toEqual([]);
				ask.answer(remote(["Postgres"]));
				expect(() => ask.answer(remote(["SQLite"]))).toThrow("no longer pending");
				const answered = await result;
				expect(answered.content[0]).toEqual({
					type: "text",
					text: 'User answers:\n{\n  "db": "pg"\n}\n(answered remotely by agent://Main@nixbox)',
				});
				expect(answered.details).toEqual({
					answers: [{ name: "db", question: "Database?", answer: "Postgres" }],
					answeredBy: "agent://Main@nixbox",
				});
				expect(host.ui.getFocused()).toBe(host.editor);
				expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
				expect((await shell).output).toContain("kept-running");
				expect(() => ask.answer(remote(["SQLite"]))).toThrow("no longer pending");
			}),
		60_000,
	);
}

test(
	"fallback remote custom text uses the form's Other value, not a retired question schema",
	() =>
		scenario(false, async host => {
			const { first, result } = host.open();
			(await first).answer(remote([], "DuckDB"));
			expect((await result).details?.answers).toEqual([
				{ name: "db", question: "Database?", answer: "Other: DuckDB" },
			]);
			expect(host.ui.getFocused()).toBe(host.editor);
		}),
	60_000,
);

test(
	"a completed local answer retires the callback and has no remote attribution",
	() =>
		scenario(false, async host => {
			const { first, result } = host.open();
			const ask = await first;
			host.key("\r");
			const answered = await result;
			expect(answered.details).toEqual({ answers: [{ name: "db", question: "Database?", answer: "SQLite" }] });
			expect(() => ask.answer(remote(["Postgres"]))).toThrow("no longer pending");
			expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
		}),
	60_000,
);

test(
	"required, numeric and text constraints reject remote data without closing the form",
	() =>
		scenario(true, async host => {
			const { first, result } = host.open(
				`<form><label>Count <input name="count" type="number" min="2" max="5" required></label><label>Code <input name="code" minlength="2" maxlength="3" pattern="[A-Z]+" required></label></form>`,
			);
			const ask = await first;
			const answer = (count: string, code: string): RemoteAskAnswer => ({
				answers: [
					{ selectedOptions: [], customInput: count },
					{ selectedOptions: [], customInput: code },
				],
				answeredBy: "human",
			});
			for (const pair of [
				["", "OK"],
				["NaN", "OK"],
				["1", "OK"],
				["6", "OK"],
				["3", "A"],
				["3", "LONG"],
				["3", "no"],
			]) {
				expect(() => ask.answer(answer(pair[0]!, pair[1]!))).toThrow();
				expect(host.ui.getFocused()).toBeInstanceOf(HtmlFormDialog);
			}
			expect(host.settled).toEqual([]);
			ask.answer(answer("3", "OK"));
			expect((await result).content[0]).toMatchObject({
				text: 'User answers:\n{\n  "count": 3,\n  "code": "OK"\n}\n(answered remotely by human)',
			});
		}),
	60_000,
);

test(
	"multi-choice labels are disambiguated and duplicate or disabled picks are refused",
	() =>
		scenario(true, async host => {
			const { first, result } = host.open(
				`<form><label>Features <select name="features" multiple required><option value="a">Same</option><option value="b">Same</option><option value="c" disabled>Disabled</option></select></label></form>`,
			);
			const ask = await first;
			const labels = ask.questions[0]!.options;
			expect(labels[0]).not.toBe(labels[1]);
			expect(labels).not.toContain("Disabled");
			for (const picks of [[], ["Disabled"], [labels[0]!, labels[0]!]])
				expect(() => ask.answer(remote(picks))).toThrow();
			ask.answer(remote(labels));
			expect((await result).content[0]).toMatchObject({
				text: 'User answers:\n{\n  "features": [\n    "a",\n    "b"\n  ]\n}\n(answered remotely by agent://Main@nixbox)',
			});
		}),
	60_000,
);

for (const control of [
	'<input name="secret" type="password" value="private-default">',
	'<input name="text" disabled value="private-default">',
	'<select name="pick" disabled><option>private-default</option></select>',
	'<fieldset disabled><input name="text" value="private-default"></fieldset>',
	'<input name="same"><input name="same">',
]) {
	test(
		"unsupported sensitive/disabled or duplicate-name form refuses remote settlement",
		() =>
			scenario(true, async host => {
				const { first, result } = host.open(`<form>${control}</form>`);
				const rejection = result.catch(error => error);
				const ask = await first;
				// Only a choice's actual visible label may be published; input defaults never are.
				if (!control.includes("<option>")) expect(JSON.stringify(ask)).not.toContain("private-default");
				expect(() =>
					ask.answer({
						answers: ask.questions.map(() => ({ selectedOptions: [], customInput: "remote" })),
						answeredBy: "human",
					}),
				).toThrow();
				expect(host.settled).toEqual([]);
				host.cancelForm();
				expect(await rejection).toBeInstanceOf(Error);
				expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
			}),
		60_000,
	);
}

for (const path of ["cancel", "abort", "steer"] as const) {
	test(
		`${path} retires the pending ask exactly once and cannot be overwritten remotely`,
		() =>
			scenario(true, async host => {
				const controller = new AbortController();
				const { first, result } = host.open(
					DB_FORM,
					path === "abort" ? controller.signal : undefined,
					path === "steer" ? controller.signal : undefined,
				);
				const rejection = result.catch(error => error);
				const ask = await first;
				if (path === "cancel") host.cancelForm();
				else controller.abort(path === "steer" ? "user" : undefined);
				if (path !== "cancel") expect(() => ask.answer(remote(["Postgres"]))).toThrow("no longer pending");
				expect((await rejection).message).toContain(path === "steer" ? "interrupted by message" : "cancelled");
				expect(() => ask.answer(remote(["Postgres"]))).toThrow("no longer pending");
				expect(host.ui.getFocused()).toBe(host.editor);
				expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
			}),
		60_000,
	);
}

test(
	"a real timeout retires the callback and preserves upstream timeout details",
	() =>
		scenario(
			true,
			async host => {
				const { first, result } = host.open();
				const ask = await first;
				expect((await result).details?.timedOut).toBe(true);
				expect(() => ask.answer(remote(["Postgres"]))).toThrow("no longer pending");
				expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
			},
			{ "ask.timeout": 0.02 },
		),
	60_000,
);

test(
	"synchronous supervision can answer before presentation without opening a stranded dialog",
	() =>
		scenario(true, async host => {
			host.eventBus.on(ASK_PENDING_EVENT, value => (value as AskPendingEvent).answer(remote(["Postgres"])));
			const { first, result } = host.open();
			const ask = await first;
			expect((await result).details?.answeredBy).toBe("agent://Main@nixbox");
			expect(host.ui.getFocused()).toBe(host.editor);
			expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
		}),
	60_000,
);

test(
	"peer steering leaves the ask pending and remote acceptance wins over a later cancellation",
	() =>
		scenario(false, async host => {
			const steering = new AbortController();
			const cancelled = new AbortController();
			const { first, result } = host.open(DB_FORM, cancelled.signal, steering.signal);
			const ask = await first;
			steering.abort("irc");
			expect(host.settled).toEqual([]);
			const answer = remote(["Postgres"]);
			ask.answer(answer);
			answer.answers[0]!.selectedOptions[0] = "SQLite";
			answer.answeredBy = "changed after acceptance";
			cancelled.abort();
			expect((await result).details).toEqual({
				answers: [{ name: "db", question: "Database?", answer: "Postgres" }],
				answeredBy: "agent://Main@nixbox",
			});
			expect(host.settled).toEqual([{ toolCallId: ask.toolCallId }]);
		}),
	60_000,
);

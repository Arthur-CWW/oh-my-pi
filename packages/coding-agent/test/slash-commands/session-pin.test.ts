import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { BorderedLoader } from "@oh-my-pi/pi-tui/overlays/bordered-loader";
import { SessionAccountSelectorComponent } from "@oh-my-pi/pi-tui/overlays/session-account-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

const PROVIDER = "pin-check-test";
const PROVIDER_NAME = "Pin Check Test";
const EMAIL_A = "a@example.com";
const EMAIL_B = "b@example.com";
const PIN_B = `/session pin ${EMAIL_B}`;
const settings = Settings.isolated();

type CheckAccount = NonNullable<ProviderConfig["oauth"]>["checkAccount"];

let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let session: AgentSession;
let a: number;
let b: number;

beforeAll(async () => {
	await initTheme();
});

beforeEach(async () => {
	authStorage = createInMemoryAuthStorage();
	await authStorage.credentials.set(
		PROVIDER,
		[EMAIL_A, EMAIL_B].map(email => ({
			type: "oauth" as const,
			email,
			access: `access:${email}`,
			refresh: `refresh:${email}`,
			expires: Date.now() + 60_000,
		})),
	);
	const accounts = authStorage.oauth.accounts(PROVIDER);
	a = accounts.find(account => account.email === EMAIL_A)!.credentialId;
	b = accounts.find(account => account.email === EMAIL_B)!.credentialId;
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, provider: PROVIDER };
	modelRegistry = new ModelRegistry(authStorage);
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry,
	});
});

afterEach(async () => {
	await session.dispose();
	modelRegistry.unregisterProvider(PROVIDER);
	authStorage.close();
});

function register(checkAccount?: CheckAccount): void {
	const config: ProviderConfig = {
		oauth: { name: PROVIDER_NAME, login: async () => "test-api-key", checkAccount },
	};
	modelRegistry.registerProvider(PROVIDER, config);
}

function currentPin() {
	return authStorage.sessions.sticky?.(PROVIDER, session.sessionId);
}

function textRuntime(options?: Pick<SlashCommandRuntime, "signal" | "runCommandInBackground">) {
	const output = vi.fn();
	const runtime: SlashCommandRuntime = {
		session,
		sessionManager: session.sessionManager,
		settings,
		cwd: session.sessionManager.getCwd(),
		output,
		refreshCommands: () => {},
		reloadPlugins: async () => {},
		...options,
	};
	return { runtime, output };
}

function tuiContext() {
	const outcome = Promise.withResolvers<string>();
	const status = vi.fn((message: string) => {
		if (message.startsWith("Kept ") || message.startsWith("Pinned ")) outcome.resolve(message);
	});
	const hide = vi.fn();
	const showOverlay = vi.fn(() => ({ hide, setHidden: () => {}, isHidden: () => false }));
	const ctx = createInteractiveModeContext({
		session,
		showStatus: status,
		ui: { getFocused: () => null, showOverlay },
	});
	return { ctx, outcome: outcome.promise, status, hide, showOverlay };
}

describe("/session pin OAuth validation", () => {
	it("checks B's exact stored credentials and keeps the previous explicit pin on rejection", async () => {
		const check = vi.fn(async () => "B is out of quota");
		register(check);
		expect(session.pinCurrentProviderOAuthAccount(a)).toBe(true);
		const before = { ...currentPin()! };
		const { runtime, output } = textRuntime();

		expect(await executeAcpBuiltinSlashCommand(PIN_B, runtime)).toEqual({ consumed: true });

		expect(check).toHaveBeenCalledTimes(1);
		expect(check).toHaveBeenCalledWith(
			expect.objectContaining({ email: EMAIL_B, access: `access:${EMAIL_B}`, refresh: `refresh:${EMAIL_B}` }),
			{ model: session.model, signal: expect.any(AbortSignal) },
		);
		expect(output.mock.calls).toEqual([[`Kept ${EMAIL_A}: B is out of quota`]]);
		expect(currentPin()).toEqual(before);
		expect(currentPin()?.explicit).toBe(true);
	});

	it("keeps the old pin and folds a thrown provider error to one line", async () => {
		register(async () => {
			throw new Error("B is not signed in\nUse /login");
		});
		expect(session.pinCurrentProviderOAuthAccount(a)).toBe(true);
		const before = { ...currentPin()! };
		const { runtime, output } = textRuntime();

		await executeAcpBuiltinSlashCommand(PIN_B, runtime);

		expect(output.mock.calls).toEqual([[`Kept ${EMAIL_A}: B is not signed in Use /login`]]);
		expect(currentPin()).toEqual(before);
	});

	it("does not promote or refresh an existing automatic affinity on rejection", async () => {
		register(async () => "B is out of quota");
		expect(authStorage.sessions.pin(PROVIDER, session.sessionId, a, { restoredAtMs: Date.now() - 1_000 })).toBe(true);
		const before = { ...currentPin()! };
		const { runtime, output } = textRuntime();

		await executeAcpBuiltinSlashCommand(PIN_B, runtime);

		expect(output.mock.calls).toEqual([[`Kept ${EMAIL_A}: B is out of quota`]]);
		expect(currentPin()).toEqual(before);
		expect(currentPin()?.explicit).toBeUndefined();
	});

	it("names automatic account selection when no account is active", async () => {
		register(async () => "B is out of quota");
		const { runtime, output } = textRuntime();

		await executeAcpBuiltinSlashCommand(PIN_B, runtime);

		expect(output.mock.calls).toEqual([["Kept automatic account selection: B is out of quota"]]);
		expect(currentPin()).toBeUndefined();
	});

	it("pins the account after a successful check", async () => {
		register(async () => undefined);
		expect(session.pinCurrentProviderOAuthAccount(a)).toBe(true);
		const { runtime, output } = textRuntime();

		await executeAcpBuiltinSlashCommand(PIN_B, runtime);

		expect(output.mock.calls).toEqual([[`Pinned ${EMAIL_B} to this session for ${PROVIDER_NAME}.`]]);
		expect(currentPin()).toMatchObject({ credentialId: b, explicit: true });
	});

	it("pins inline as before when the provider has no hook", async () => {
		register();
		const runCommandInBackground = vi.fn();
		const { runtime, output } = textRuntime({ runCommandInBackground });

		await executeAcpBuiltinSlashCommand(PIN_B, runtime);

		expect(runCommandInBackground).not.toHaveBeenCalled();
		expect(output.mock.calls).toEqual([[`Pinned ${EMAIL_B} to this session for ${PROVIDER_NAME}.`]]);
		expect(currentPin()).toMatchObject({ credentialId: b, explicit: true });
	});

	it("allows the RPC queue to abort validation even if the hook ignores its signal", async () => {
		const check = Promise.withResolvers<string | undefined>();
		let hookSignal: AbortSignal | undefined;
		register((_credentials, { signal }) => {
			hookSignal = signal;
			return check.promise;
		});
		expect(session.pinCurrentProviderOAuthAccount(a)).toBe(true);
		const before = { ...currentPin()! };
		const abort = new AbortController();
		const tasks: Promise<void>[] = [];
		const { runtime, output } = textRuntime({
			signal: abort.signal,
			runCommandInBackground: task => {
				tasks.push(task());
			},
		});

		expect(await executeAcpBuiltinSlashCommand(PIN_B, runtime)).toEqual({ consumed: true });
		expect(output).not.toHaveBeenCalled();
		abort.abort(new Error("Cancelled by the client"));
		await Promise.all(tasks);
		check.resolve(undefined);

		expect(hookSignal?.aborted).toBe(true);
		expect(output.mock.calls).toEqual([[`Kept ${EMAIL_A}: Aborted: Cancelled by the client`]]);
		expect(currentPin()).toEqual(before);
	});

	it("bounds validation to a 30-second deadline even if the hook does not settle", async () => {
		const timeout = new AbortController();
		const realTimeout = AbortSignal.timeout;
		const deadline = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(ms => (ms === 30_000 ? timeout.signal : realTimeout(ms)));
		try {
			const started = Promise.withResolvers<void>();
			register(() => {
				started.resolve();
				return new Promise(() => {});
			});
			const { runtime, output } = textRuntime();
			const command = executeAcpBuiltinSlashCommand(PIN_B, runtime);
			await started.promise;
			expect(deadline).toHaveBeenCalledWith(30_000);
			timeout.abort(new DOMException("Account check timed out", "TimeoutError"));
			await command;

			expect(output.mock.calls).toEqual([["Kept automatic account selection: Aborted: Account check timed out"]]);
			expect(currentPin()).toBeUndefined();
		} finally {
			deadline.mockRestore();
		}
	});

	it("keeps the pin when the TUI picker selects an account that fails validation", async () => {
		register(async () => "B is out of quota");
		expect(session.pinCurrentProviderOAuthAccount(a)).toBe(true);
		const { ctx, outcome, hide } = tuiContext();
		await new SelectorController(ctx).showSessionPinSelector();
		const picker = ctx.editorContainer.children[0];
		if (!(picker instanceof SessionAccountSelectorComponent)) throw new Error("Expected the session account picker");

		picker.handleInput("\x1b[B");
		picker.handleInput("\n");

		expect(await outcome).toBe(`Kept ${EMAIL_A}: B is out of quota`);
		expect(currentPin()).toMatchObject({ credentialId: a, explicit: true });
		expect(hide).toHaveBeenCalledTimes(1);
	});

	it("cancels a typed TUI pin with Escape before it can change affinity", async () => {
		const loading = Promise.withResolvers<BorderedLoader>();
		register(() => new Promise(() => {}));
		const { ctx, status, showOverlay, hide } = tuiContext();
		showOverlay.mockImplementation((component?: unknown) => {
			if (!(component instanceof BorderedLoader)) throw new Error("Expected a cancellable account loader");
			loading.resolve(component);
			return { hide, setHidden: () => {}, isHidden: () => false };
		});

		const command = executeBuiltinSlashCommand(PIN_B, { ctx });
		(await loading.promise).handleInput("\x1b");
		await command;

		expect(status.mock.calls).toEqual([["Kept automatic account selection: Aborted: Account check cancelled."]]);
		expect(currentPin()).toBeUndefined();
		expect(hide).toHaveBeenCalledTimes(1);
	});
});

import { afterEach, expect, test } from "bun:test";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type {
	IdleCompactionDecisionEvent,
	IdleCompactionDecisionEventResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { cfgCompactionIdleThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { IdleMaintenanceOptions } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Project } from "ts-morph";

/**
 * Offline, real-wall-clock scheduler regressions. No provider turn is started.
 * The confirmed response is read verbatim from a read-only captured journal, never
 * synthesized. Required: OMP_IDLE_CONTEXT_JOURNAL and OMP_IDLE_CONTEXT_ENTRY_ID.
 * Example capture: entry d91b4a37 in the journal identified by
 * /home/arthur/exploratory/streams/cache-keeper/hsk-large-miss-timeline.json.
 * Keep that private journal out of the repository. A missing capture is an error,
 * not a silently passing test. The catalog model's configurable TTL is shortened
 * to two seconds; neither the clock nor usage nor any session method is replaced.
 *
 * Private access is deliberately limited to replaying an observed terminal event
 * and inspecting scheduler state. ts-morph adds two methods to the actual source;
 * all existing production method bodies and dependencies remain unchanged.
 * The real extension's skip response terminates every due pass before compaction
 * can dispatch. These tests prove eligibility/redecision, not paid compaction.
 */
interface SchedulerProbe {
	dispose(): void;
	invalidate(): void;
	refresh(): void;
	__replayEnd(messages: AssistantMessage[]): void;
	__state(): { armed: boolean; owed: boolean };
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	const failures: unknown[] = [];
	for (const stop of cleanup.splice(0).reverse()) {
		try {
			await stop();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, "Real timer test cleanup or no-dispatch assertion failed");
});
// Real delays are the subject: fake time would miss timer loss and bounded retry.
function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}
async function eventually(predicate: () => boolean, timeout = 4_000): Promise<void> {
	const end = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() >= end) throw new Error("Real scheduler did not reach the expected state before deadline");
		await sleep(10);
	}
}

async function capturedResponse(): Promise<AssistantMessage> {
	const journal = process.env.OMP_IDLE_CONTEXT_JOURNAL;
	const id = process.env.OMP_IDLE_CONTEXT_ENTRY_ID;
	if (!journal || !id)
		throw new Error(
			"Set OMP_IDLE_CONTEXT_JOURNAL and OMP_IDLE_CONTEXT_ENTRY_ID to a captured successful cache-reading/writing assistant entry",
		);
	const input = createReadStream(journal, { encoding: "utf8" });
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			const entry = JSON.parse(line);
			if (entry.id !== id) continue;
			const message = entry.message as AssistantMessage;
			if (
				entry.type !== "message" ||
				message?.role !== "assistant" ||
				message.stopReason !== "stop" ||
				!(message.usage.cacheRead + message.usage.cacheWrite > 0)
			) {
				throw new Error("Capture must be a successful terminal assistant response with observed cache usage");
			}
			return message;
		}
		throw new Error("Captured assistant entry not found");
	} finally {
		lines.close();
		input.destroy();
	}
}

async function schedulerClass(
	temp: string,
): Promise<new (session: AgentSession, options: IdleMaintenanceOptions) => SchedulerProbe> {
	const sdkSourcePath = fileURLToPath(import.meta.resolve("@oh-my-pi/pi-coding-agent/session/idle-maintenance"));
	const sourcePath = process.env.OMP_IDLE_MAINTENANCE_SOURCE ?? sdkSourcePath;
	const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
	const source = project.createSourceFile("idle-maintenance.ts", await readFile(sourcePath, "utf8"));
	const cls = source.getClassOrThrow("IdleMaintenance");
	cls.addMethod({
		name: "__replayEnd",
		parameters: [{ name: "messages", type: "AgentMessage[]" }],
		statements: 'this.#observe({ type: "agent_end", messages });',
	});
	cls.addMethod({
		name: "__state",
		statements: "return { armed: this.#compactionTimer !== undefined, owed: this.#pending?.compaction === true };",
	});
	for (const declaration of source.getImportDeclarations()) {
		const specifier = declaration.getModuleSpecifierValue();
		// Resolve in the original SDK, not in the throwaway generated module.
		declaration.setModuleSpecifier(
			specifier.startsWith(".") ? resolve(dirname(sdkSourcePath), specifier) : import.meta.resolve(specifier),
		);
	}
	const output = join(temp, "idle-maintenance-probed.mjs");
	const transpiler = new Bun.Transpiler({ loader: "ts", target: "bun" });
	await writeFile(output, transpiler.transformSync(source.getFullText()));
	// This module's unique temporary path is selected at runtime, not author time.
	return (await import(pathToFileURL(output).href)).IdleMaintenance;
}

async function harness(
	decide?: (
		event: IdleCompactionDecisionEvent,
		ordinal: number,
	) => Promise<IdleCompactionDecisionEventResult | undefined> | IdleCompactionDecisionEventResult | undefined,
) {
	const temp = await mkdtemp(join(tmpdir(), "omp-idle-draft-real-"));
	cleanup.push(() => rm(temp, { recursive: true, force: true }));
	const Scheduler = await schedulerClass(temp);
	const captured = await capturedResponse();
	const catalogModel = getBundledModel(captured.provider, captured.model);
	if (!catalogModel) throw new Error("Captured model must exist in the pinned SDK catalog");
	const model = { ...catalogModel, promptCache: { short: 2, long: 2 } };
	const auth = await AuthStorage.create(join(temp, "auth.db"));
	cleanup.push(async () => auth.close());
	const manager = SessionManager.create(temp, temp);
	manager.appendMessage(captured);
	const settings = Settings.isolated({
		"compaction.idleEnabled": true,
		"compaction.idleThresholdTokens": 1,
		"recap.enabled": false,
		"contextPromotion.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	const registry = new ModelRegistry(auth, undefined, { ignoreLocalModelConfig: true });
	const queries: Array<{ at: number; event: IdleCompactionDecisionEvent }> = [];
	let compactionAttempts = 0;
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		(api: ExtensionAPI) => {
			// Defense in depth: even a broken scheduler cannot send a provider turn.
			// Count this real extension veto so an unexpected fire still fails.
			api.on("session_before_compact", async () => {
				compactionAttempts++;
				return { cancel: true };
			});
			api.on("idle_compaction_decision", async (event: IdleCompactionDecisionEvent) => {
				queries.push({ at: Date.now(), event });
				// This is a real policy extension, not a replaced runner/session method.
				return decide ? await decide(event, queries.length) : queries.length === 1 ? undefined : { skip: true };
			});
		},
		temp,
		new EventBus(),
		runtime,
	);
	const runner = new ExtensionRunner([extension], runtime, temp, manager, registry);
	const agent = new Agent({
		initialState: { model, systemPrompt: [], tools: [], messages: manager.buildSessionContext().messages },
	});
	const warmer = new CacheWarmer({
		stream: streamSimple,
		getMode: () => "off",
		getPromptTokens: () => session.getContextUsage()?.tokens ?? 0,
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		extensionRunner: runner,
		cacheWarmer: warmer,
	});
	cleanup.push(() => session.dispose());
	cleanup.push(async () => {
		expect(compactionAttempts).toBe(0);
	});
	// Feed the real cache tracker a captured real response, with warming disabled.
	// This tests scheduling over recorded input; it does NOT claim a live cache exists.
	session.startCacheWarming(model, { messages: [captured] }, { cacheRetention: "long" });
	warmer.onResponse(captured);
	const usage = session.getContextUsage();
	expect(usage).toBeDefined();
	if (!usage) throw new Error("Real session did not expose captured context usage");
	expect(usage.tokens).toBeGreaterThan(1);
	expect(session.promptCacheEntry?.ttlMs).toBe(2_000);
	let draft = false;
	let busy = false;
	const scheduler = new Scheduler(session, {
		isBlocked: () => draft || busy,
		blockedReason: () => (draft ? "draft" : "busy"),
	});
	cleanup.push(async () => scheduler.dispose());
	return {
		session,
		settings,
		scheduler,
		queries,
		captured,
		start: () => scheduler.__replayEnd([captured]),
		draft: (value: boolean) => {
			draft = value;
		},
		busy: (value: boolean) => {
			busy = value;
		},
	};
}

test("draft appearing at a real deadline retains a bounded retry and recovers without owner refresh", async () => {
	let held = true;
	const h = await harness(async (_event, ordinal) => (ordinal === 1 || held ? undefined : { skip: true }));
	h.start();
	await eventually(() => h.scheduler.__state().armed && h.queries.length === 1);
	h.draft(true);
	const due = h.queries[0].event.proposedAt;
	await sleep(Math.max(0, due - Date.now()) + 100);
	// Positive initial policy query proves the same real context was eligible.
	// A draft still queries policy so expiry and keeper evidence remain authoritative.
	expect(h.queries.length).toBe(2);
	expect(h.scheduler.__state()).toEqual({ armed: true, owed: true });
	h.draft(false); // Intentionally no refresh: timer recovery is the regression.
	held = false;
	await eventually(() => h.queries.length === 3, 2_000);
	const entry = h.session.promptCacheEntry;
	if (!entry) throw new Error("Confirmed cache entry disappeared");
	expect(h.queries[2].at).toBeGreaterThanOrEqual(entry.touchedAt + entry.ttlMs);
	await eventually(() => !h.scheduler.__state().owed);
}, 12_000);

test("clearing or abandoning a draft and refreshing promptly rearms the owed real stretch", async () => {
	const h = await harness(async () => ({ skip: true }));
	h.draft(true);
	h.start();
	await sleep(100);
	expect(h.queries.length).toBe(0);
	h.draft(false);
	h.scheduler.refresh();
	await eventually(() => h.queries.length === 1, 500);
	await eventually(() => !h.scheduler.__state().owed);
}, 8_000);

test("a draft acquired while the real asynchronous policy waits retries instead of losing the stretch", async () => {
	const gate = Promise.withResolvers<void>();
	const h = await harness(async (_event, ordinal) => {
		if (ordinal > 1) return { skip: true };
		await gate.promise;
		return undefined;
	});
	cleanup.push(async () => gate.resolve());
	h.start();
	await eventually(() => h.queries.length === 1);
	h.draft(true);
	gate.resolve();
	await eventually(() => h.scheduler.__state().armed);
	await sleep(100);
	expect(h.queries.length).toBe(1);
	h.draft(false);
	await eventually(() => h.queries.length === 2, 3_500);
	await eventually(() => !h.scheduler.__state().owed);
}, 10_000);

for (const change of ["invalidate", "dispose", "busy"] as const) {
	test(`${change} during an asynchronous extension answer cannot resurrect an old timer`, async () => {
		const gate = Promise.withResolvers<void>();
		const h = await harness(async (_event, ordinal) => {
			if (ordinal > 1) return { skip: true };
			await gate.promise;
			return undefined;
		});
		cleanup.push(async () => gate.resolve());
		h.start();
		await eventually(() => h.queries.length === 1);
		if (change === "busy") {
			h.busy(true); // Real owner's isBlocked contract, not a fake streaming state.
		} else h.scheduler[change]();
		gate.resolve();
		await sleep(100);
		if (change === "busy") {
			expect(h.scheduler.__state()).toEqual({ armed: true, owed: true });
			h.busy(false);
			await eventually(() => h.queries.length === 2, 3_500);
			await eventually(() => !h.scheduler.__state().owed);
		} else {
			await sleep(2_100);
			expect(h.scheduler.__state()).toEqual({ armed: false, owed: false });
			expect(h.queries.length).toBe(1);
		}
	}, 10_000);
}

test("a real threshold change during an extension answer prevents a stale eligible timer", async () => {
	const gate = Promise.withResolvers<void>();
	const h = await harness(async (_event, ordinal) => {
		if (ordinal > 1) return { skip: true };
		await gate.promise;
		return undefined;
	});
	cleanup.push(async () => gate.resolve());
	h.start();
	await eventually(() => h.queries.length === 1);
	const currentUsage = h.session.getContextUsage();
	if (!currentUsage) throw new Error("Real session context usage disappeared");
	cfgCompactionIdleThresholdTokens.override(h.settings, currentUsage.tokens + 1);
	gate.resolve();
	await sleep(2_100);
	expect(h.scheduler.__state().armed).toBe(false);
	expect(h.queries.length).toBe(1);
}, 10_000);

test("an already expired confirmed entry skips the whole stretch even after refresh", async () => {
	const h = await harness(async () => undefined);
	await sleep(2_100);
	h.start();
	await eventually(() => h.queries.length === 1 && !h.scheduler.__state().owed);
	h.scheduler.refresh();
	await sleep(1_100);
	expect(h.queries.length).toBe(1);
	expect(h.scheduler.__state().armed).toBe(false);
}, 10_000);

test("a real extension deferral survives native expiry and then skips without provider dispatch", async () => {
	let deferredUntil = 0;
	const h = await harness(async (_event, ordinal) => {
		if (ordinal > 1) return { skip: true };
		deferredUntil = Date.now() + 2_600;
		return { deferUntil: deferredUntil };
	});
	h.start();
	await eventually(() => h.scheduler.__state().armed && h.queries.length === 1);
	await sleep(Math.max(0, deferredUntil - Date.now() - 150));
	expect(h.queries.length).toBe(1);
	await eventually(() => h.queries.length === 2);
	expect(h.queries[1].at).toBeGreaterThanOrEqual(deferredUntil);
	await eventually(() => !h.scheduler.__state().owed);
	h.scheduler.refresh();
	await sleep(100);
	expect(h.queries.length).toBe(2);
}, 10_000);

test("a draft held through native expiry terminates its retry instead of polling forever", async () => {
	const h = await harness(async () => undefined);
	h.start();
	await eventually(() => h.scheduler.__state().armed && h.queries.length === 1);
	h.draft(true);
	await eventually(() => !h.scheduler.__state().owed, 4_500);
	expect(h.scheduler.__state().armed).toBe(false);
	const queriesAtExpiry = h.queries.length;
	expect(queriesAtExpiry).toBeGreaterThanOrEqual(2);
	await sleep(1_100);
	expect(h.queries.length).toBe(queriesAtExpiry);
	expect(h.scheduler.__state()).toEqual({ armed: false, owed: false });
}, 10_000);

test("a finite keeper deferral retains blocked work beyond native expiry", async () => {
	let cleared = false;
	let deferUntil = 0;
	const h = await harness(async () => {
		if (cleared) return { skip: true };
		// Anchor to real policy evaluation, not potentially slow SDK/fixture setup.
		if (deferUntil === 0) deferUntil = Date.now() + 4_000;
		return { deferUntil };
	});
	h.start();
	await eventually(() => h.scheduler.__state().armed && deferUntil > 0);
	h.draft(true);
	const entry = h.session.promptCacheEntry;
	if (!entry) throw new Error("Confirmed cache entry disappeared");
	await sleep(Math.max(0, entry.touchedAt + entry.ttlMs + 100 - Date.now()));
	expect(Date.now()).toBeLessThan(deferUntil);
	expect(h.scheduler.__state()).toEqual({ armed: true, owed: true });
	// At the actual keeper deadline the still-blocked scheduler must consult
	// policy before applying native expiry and retain the finite extension action.
	await eventually(() => h.queries.some(query => query.at >= deferUntil), 5_000);
	expect(h.scheduler.__state()).toEqual({ armed: true, owed: true });
	cleared = true;
	h.draft(false);
	h.scheduler.refresh();
	await eventually(() => !h.scheduler.__state().owed);
}, 12_000);

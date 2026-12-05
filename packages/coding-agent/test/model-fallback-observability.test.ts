import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	activeModelFallback,
	clearModelFallback,
	modelFallbackStatus,
	observeModelFallbackServing,
	recordModelFallback,
} from "../src/session/model-fallback-observability";
import { SessionManager } from "../src/session/session-manager";
import { buildSessionContext, getRestorableSessionModels } from "../src/session/session-context";

const neon = "antigravity-cli/gemini-4-neon";
const sol = "openai-codex/gpt-6.1-sol";
let home: string;
let originalHome: string | undefined;
let originalAccount: string | undefined;

beforeEach(() => {
	originalHome = process.env.HOME;
	originalAccount = process.env.OMP_AGY_ACCOUNT;
	home = fs.mkdtempSync(path.join(os.tmpdir(), "fallback-observation-"));
	process.env.HOME = home;
	delete process.env.OMP_AGY_ACCOUNT;
});

afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalAccount === undefined) delete process.env.OMP_AGY_ACCOUNT;
	else process.env.OMP_AGY_ACCOUNT = originalAccount;
	fs.rmSync(home, { recursive: true, force: true });
});

function fallback(manager: SessionManager) {
	manager.appendModelChange(neon);
	manager.appendModelChange(sol, "fallback", true);
	recordModelFallback(manager, {
		from: neon,
		to: sol,
		reason: "agy wire guard: trigger pattern computer-global-docs",
	});
}

describe("model fallback observability", () => {
	it("does not change healthy resume selection or label it fallback", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange(neon);
		expect(modelFallbackStatus(manager, neon)).toBeUndefined();
		const context = buildSessionContext(manager.getEntries());
		expect(getRestorableSessionModels(context.models, manager.getLastModelChangeRole())[0]).toBe(neon);
		expect(fs.existsSync(path.join(home, "state/agy/events.jsonl"))).toBe(false);
	});

	it("records a raw crash event without inferring an account or rewriting model entries", () => {
		const manager = SessionManager.inMemory();
		fallback(manager);
		const event = JSON.parse(fs.readFileSync(path.join(home, "state/agy/events.jsonl"), "utf8"));
		expect(event).toMatchObject({ class: "crash", account: "unknown", session_id: manager.getSessionId() });
		expect(event.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(event.reason).toContain(`model fallback: ${neon} -> ${sol}`);
		expect(event.reason).toContain("computer-global-docs");
		expect(manager.getEntries().filter(entry => entry.type === "model_change")).toMatchObject([
			{ model: neon, resolvedModelIsFallback: false },
			{ model: sol, role: "fallback", resolvedModelIsFallback: true },
		]);
		expect(modelFallbackStatus(manager, sol)).toBe(`FALLBACK selected ${sol} (requested ${neon})`);
	});

	it("keeps fallback visible until the primary actually serves, not merely routes", () => {
		const manager = SessionManager.inMemory();
		fallback(manager);
		observeModelFallbackServing(manager, sol, true);
		expect(modelFallbackStatus(manager, sol)).toContain(`FALLBACK serving ${sol}`);
		manager.appendModelChange(neon);
		expect(modelFallbackStatus(manager, neon)).toContain(`recovery unproven; last served ${sol}`);
		// Cold resume cannot pretend an old fallback became the primary.
		observeModelFallbackServing(manager, sol, false);
		expect(activeModelFallback(manager)).toBeDefined();
		observeModelFallbackServing(manager, neon, false);
		expect(modelFallbackStatus(manager, neon)).toBeUndefined();
	});

	it("clears on explicit selection and preserves the original request across fallback hops", () => {
		const manager = SessionManager.inMemory();
		fallback(manager);
		recordModelFallback(manager, { from: sol, to: "openai-codex/gpt-6.1-terra" });
		expect(activeModelFallback(manager)?.from).toBe(neon);
		clearModelFallback(manager);
		expect(activeModelFallback(manager)).toBeUndefined();
	});

	it("uses only the explicitly supplied agy account", () => {
		process.env.OMP_AGY_ACCOUNT = "isolated-test-account";
		fallback(SessionManager.inMemory());
		const event = JSON.parse(fs.readFileSync(path.join(home, "state/agy/events.jsonl"), "utf8"));
		expect(event.account).toBe("isolated-test-account");
	});

	it("recognizes legacy fallback provenance without mutating an old journal", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange(neon);
		manager.appendModelChange(sol, "fallback", true);
		const length = manager.getEntries().length;
		expect(modelFallbackStatus(manager, sol)).toContain(`FALLBACK selected ${sol}`);
		expect(manager.getEntries().length).toBe(length);
		const context = buildSessionContext(manager.getEntries());
		expect(getRestorableSessionModels(context.models, manager.getLastModelChangeRole())[0]).toBe(neon);
	});
});

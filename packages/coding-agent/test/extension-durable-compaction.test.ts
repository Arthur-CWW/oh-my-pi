import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionCompactResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Container } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const sourceProvider = "compact-fixture-source";
const readerProvider = "compact-fixture-reader";
const sourceId = "fixture-source";
const readerId = "fixture-reader";
const focus = "Keep the unresolved questions";
const summary = "Checkpoint: keep the unresolved questions and the latest result.";

const hasTmpfs = (() => {
	try {
		return process.platform === "linux" && Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

/** Exercise the native hook, journal, registry, and runtime without model inference. */
async function fixture(options: { durable?: boolean; credentialCheck?: boolean } = {}) {
	const dir = TempDir.createSync("@pi-extension-durable-compaction-");
	const auth = createInMemoryAuthStorage();
	const inputModels: string[] = [];
	const preparation: { focus?: string; tail: number }[] = [];
	const credentialsLog = dir.join("credentials.log");
	// The real credential resolver makes the chosen fallback observable. Both
	// programs deliberately return no key, so neither can dispatch inference.
	const credentialCommand = (provider: string) => {
		const script = `require('node:fs').appendFileSync(${JSON.stringify(credentialsLog)}, ${JSON.stringify(`${provider}\n`)})`;
		return `!${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
	};
	let session: AgentSession | undefined;
	const close = async () => {
		try {
			await session?.dispose();
		} finally {
			auth.close();
			dir.removeSync();
		}
	};
	try {
		const config = dir.join("models.json");
		const providers = Object.fromEntries(
			[
				{ provider: sourceProvider, id: sourceId, contextWindow: 64_000 },
				{ provider: readerProvider, id: readerId, contextWindow: 64_000 },
			].map(({ provider, id, contextWindow }) => [
				provider,
				{
					api: "openai-completions",
					baseUrl: "https://inference-disabled.invalid/v1",
					...(options.credentialCheck ? { apiKey: credentialCommand(provider) } : { auth: "none" }),
					models: [{ id, name: id, input: ["text"], reasoning: false, contextWindow, maxTokens: 4096 }],
				},
			]),
		);
		await Bun.write(config, JSON.stringify({ providers }));
		const settings = Settings.isolated({
			disabledProviders: [...getBundledProviders()],
			"compaction.enabled": false,
			"compaction.keepRecentTokens": 18_000,
			"compaction.reserveTokens": 100,
		});
		settings.setModelRole("smol", `${readerProvider}/${readerId}`);
		const registry = new ModelRegistry(auth, config, {
			settings,
			fetch: async () => {
				throw new Error("Network is not part of this fixture");
			},
		});
		const source = registry.find(sourceProvider, sourceId);
		const reader = registry.find(readerProvider, readerId);
		if (!source || !reader) throw new Error("Expected both configured test models");
		const manager =
			options.durable === false
				? SessionManager.inMemory(dir.path())
				: SessionManager.create(dir.path(), dir.join("sessions"));
		const runtime = new ExtensionRuntime();
		let pi!: ExtensionAPI;
		const extension = await loadExtensionFromFactory(
			api => {
				pi = api;
				api.on("session_before_compact", event => {
					preparation.push({ focus: event.customInstructions, tail: event.preparation.settings.keepRecentTokens });
					if (options.credentialCheck) return;
					return {
						compaction: {
							summary,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					};
				});
				api.registerCommand("record-model", {
					description: "Record the session model when native input is admitted",
					handler: async (_args, ctx) => {
						inputModels.push(ctx.model?.id ?? "no model");
					},
				});
			},
			dir.path(),
			new EventBus(),
			runtime,
			"extension-durable-compaction",
		);
		const runner = new ExtensionRunner([extension], runtime, dir.path(), manager, registry);
		const rejectInference = () => {
			throw new Error("Inference is not part of this fixture");
		};
		const agent = new Agent({
			getApiKey: model => registry.getApiKey(model, manager.getSessionId()),
			initialState: {
				model: source,
				systemPrompt: ["Retain the durable journal test instructions."],
				tools: [],
				messages: [],
			},
			streamFn: rejectInference,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry: registry,
			settings,
			extensionRunner: runner,
			sideStreamFn: rejectInference,
		});
		for (let i = 0; i < 6; i++) {
			const question = { role: "user" as const, content: `question ${i}`, timestamp: Date.now() };
			const answer: AssistantMessage = {
				...createAssistantMessage(`result ${i}: ${"durable history and context ".repeat(400)}`),
				api: source.api,
				provider: source.provider,
				model: source.id,
			};
			for (const message of [question, answer]) {
				agent.appendMessage(message);
				manager.appendMessage(message);
			}
		}
		if (options.durable !== false) {
			await manager.ensureOnDisk();
			await manager.flush();
		}
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw error;
			},
		});
		return {
			session,
			manager,
			pi,
			ctx: runner.createCommandContext(),
			source,
			reader,
			credentialsLog,
			inputModels,
			preparation,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

const modelChanges = (manager: SessionManager) => manager.getEntries().filter(entry => entry.type === "model_change");

beforeAll(async () => {
	await initTheme();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("durable extension compaction", () => {
	it.each([false, true])("fences native input through guarded target admission (refusal: %p)", async refused => {
		const { session, manager, ctx, pi, reader, source, inputModels, preparation, close } = await fixture();
		const enteredFence = Promise.withResolvers<void>();
		const releaseFence = Promise.withResolvers<void>();
		try {
			const file = manager.getSessionFile()!;
			const leaf = manager.getLeafId();
			const preflight = ctx.measureModelAdmission(reader);
			expect(preflight).toMatchObject({ fits: true, limitTokens: 54_400 });
			expect(ctx.measureModelAdmission({ ...reader, contextWindow: 0 })).toMatchObject({
				fits: false,
				limitTokens: 0,
			});
			const synced: number[] = [];
			const fsync = fs.fsyncSync;
			vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
				fsync(fd);
				synced.push(fs.fstatSync(fd).ino);
			});
			const previousChanges = modelChanges(manager).length;
			const refusal = new Error("Refused the effective target's smaller prompt budget");
			const target = refused ? { ...reader, contextWindow: 128 } : reader;
			let checkpoint: ExtensionCompactResult | undefined;
			expect(pi.supportsModelCommitGuard).toBe(true);
			const compacting = ctx.compactWithResult({
				mode: "soft",
				durable: true,
				sourceProviderOnly: true,
				suppressContinuation: true,
				readerModel: reader,
				keepRecentTokens: 100,
				customInstructions: focus,
				beforeFlush: async result => {
					checkpoint = result;
					expect(result).toMatchObject({ compacted: true, durable: true, entryId: manager.getLeafId(), summary });
					expect(result.entryId).not.toBe(leaf);
					const inodes = [fs.statSync(file).ino, fs.statSync(path.dirname(file)).ino];
					expect(synced).toEqual(expect.arrayContaining(inodes));
					const persisted = (await loadSessionFile(file)).entries.find(entry => entry.id === result.entryId);
					expect(persisted).toMatchObject({
						type: "compaction",
						firstKeptEntryId: result.firstKeptEntryId,
						tokensBefore: result.tokensBefore,
						tokensAfter: result.tokensAfter,
						summary,
					});
					expect(result.tokensAfter).toBeGreaterThan(0);
					enteredFence.resolve();
					await releaseFence.promise;
					expect(
						await pi.setModel(target, {
							beforeCommit: effective => {
								expect(effective).toBe(target);
								expect(session.model?.provider).toBe(sourceProvider);
								expect(modelChanges(manager)).toHaveLength(previousChanges);
								const admission = ctx.measureModelAdmission(effective);
								expect(admission.tokens).toBeLessThan(preflight.tokens);
								expect(admission.fits).toBe(!refused);
								if (!admission.fits) throw refusal;
							},
						}),
					).toBe(true);
				},
			});
			const settled = compacting.then(
				result => ({ result }),
				(error: unknown) => ({ error }),
			);
			let input: Promise<boolean> | undefined;
			try {
				expect(await Promise.race([enteredFence.promise, settled])).toBeUndefined();
				input = session.prompt("/record-model");
				await setImmediate();
				expect(session.isCompacting).toBe(true);
				expect(inputModels).toEqual([]);
				expect(preparation).toEqual([{ focus, tail: 100 }]);
			} finally {
				releaseFence.resolve();
			}
			if (refused) {
				expect(await settled).toEqual({ error: refusal });
			} else {
				if (!checkpoint) throw new Error("Expected the durable checkpoint to complete");
				expect(await settled).toEqual({ result: checkpoint });
			}
			await input;
			expect(session.model?.provider).toBe(refused ? source.provider : reader.provider);
			expect(modelChanges(manager)).toHaveLength(previousChanges + (refused ? 0 : 1));
			expect(inputModels).toEqual([refused ? sourceId : readerId]);
		} finally {
			await close();
		}
	});

	it("releases the TUI loader and queued prompt after a guarded refusal", async () => {
		const { session, manager, inputModels, reader, pi, close } = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const statusContainer = new Container();
			const ui = {
				session,
				statusContainer,
				keybindings: KeybindingsManager.inMemory(),
				ui: { requestRender() {}, requestComponentRender() {} },
				statusLine: { invalidate() {} },
				rebuildChatFromMessages() {
					expect(statusContainer.children).toHaveLength(0);
					expect(manager.getLeafEntry()?.type).toBe("compaction");
				},
				flushCompactionQueue: async () => {
					await session.prompt("/record-model");
				},
			} as unknown as InteractiveModeContext;
			const refusal = new Error("Target refused by the model commit guard");
			const pending = new CommandController(ui).executeCompactionWithResult({
				mode: "soft",
				durable: true,
				keepRecentTokens: 100,
				beforeFlush: async checkpoint => {
					expect(checkpoint.durable).toBe(true);
					entered.resolve();
					await release.promise;
					await pi.setModel(reader, {
						beforeCommit: () => {
							throw refusal;
						},
					});
				},
			});
			const settled = pending.then(
				result => ({ result }),
				(error: unknown) => ({ error }),
			);
			try {
				expect(await Promise.race([entered.promise, settled])).toBeUndefined();
				expect(statusContainer.children).toHaveLength(1);
				expect(inputModels).toEqual([]);
			} finally {
				release.resolve();
			}
			expect(await settled).toEqual({ error: refusal });
			expect(statusContainer.children).toHaveLength(0);
			expect(inputModels).toEqual([sourceId]);
		} finally {
			await close();
		}
	});

	it("never asks a different provider for credentials with sourceProviderOnly set", async () => {
		const { ctx, reader, credentialsLog, manager, close } = await fixture({ credentialCheck: true });
		try {
			const options = { mode: "soft", readerModel: reader, keepRecentTokens: 100 } as const;
			await expect(ctx.compactWithResult({ ...options, sourceProviderOnly: true })).resolves.toMatchObject({
				compacted: false,
				durable: false,
				error: `No source-provider summarizer is available for ${sourceProvider}`,
			});
			const credentialLookups = (await Bun.file(credentialsLog).text()).trim().split("\n");
			expect(credentialLookups).toContain(sourceProvider);
			expect(credentialLookups).not.toContain(readerProvider);
			expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);

			await expect(ctx.compactWithResult(options)).resolves.toMatchObject({ compacted: false });
			expect((await Bun.file(credentialsLog).text()).trim().split("\n")).toContain(readerProvider);
			expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		} finally {
			await close();
		}
	});

	it("distinguishes pre-commit cancellation from a late failure after persistence", async () => {
		const { ctx, preparation, close } = await fixture();
		try {
			await expect(
				ctx.compactWithResult({ mode: "soft", durable: true, signal: AbortSignal.abort() }),
			).resolves.toMatchObject({
				compacted: false,
				durable: false,
				aborted: true,
			});
			expect(preparation).toHaveLength(0);
			await expect(
				ctx.compactWithResult({
					mode: "soft",
					durable: true,
					keepRecentTokens: 100,
					onComplete: () => {
						throw new Error("Late callback failure");
					},
				}),
			).resolves.toMatchObject({ compacted: true, durable: true, error: "Late callback failure", summary });
		} finally {
			await close();
		}
	});

	it("does not run the fenced callback when the published journal inode changes before sync", async () => {
		const { ctx, manager, session, close } = await fixture();
		const file = manager.getSessionFile()!;
		const original = `${file}.original`;
		let replaced = false;
		const unsubscribe = manager.onJournalCommitted(() => {
			if (replaced || manager.getLeafEntry()?.type !== "compaction") return;
			// Preserve the append exactly, but take its attested inode away before fsync.
			fs.renameSync(file, original);
			fs.copyFileSync(original, file);
			replaced = true;
		});
		try {
			let callbackRan = false;
			const result = await ctx.compactWithResult({
				mode: "soft",
				durable: true,
				keepRecentTokens: 100,
				beforeFlush: () => {
					callbackRan = true;
				},
			});
			expect(replaced).toBe(true);
			expect(result).toMatchObject({
				compacted: true,
				durable: false,
				entryId: manager.getLeafId(),
				error: expect.stringContaining("changed before storage sync"),
			});
			expect(callbackRan).toBe(false);
			expect(session.isCompacting).toBe(false);
		} finally {
			unsubscribe();
			if (fs.existsSync(original)) fs.renameSync(original, file);
			await close();
		}
	});

	it("refuses a RAM-only journal before generating a summary", async () => {
		const { ctx, preparation, close } = await fixture({ durable: false });
		try {
			await expect(ctx.compactWithResult({ mode: "soft", durable: true })).resolves.toMatchObject({
				compacted: false,
				durable: false,
				error: expect.stringContaining("durable storage"),
			});
			expect(preparation).toHaveLength(0);
		} finally {
			await close();
		}
	});

	it.skipIf(!hasTmpfs)("refuses a buffered journal without checkpointing or dispatching", async () => {
		using spool = TempDir.createSync("/dev/shm/omp-compact-buffered-");
		const { ctx, manager, preparation, close } = await fixture();
		try {
			await manager.setPersistenceMode({ mode: "buffered", spoolRoot: spool.path() });
			await expect(ctx.compactWithResult({ mode: "soft", durable: true })).resolves.toMatchObject({
				compacted: false,
				durable: false,
				error: expect.stringContaining("persistence is buffered"),
			});
			expect(preparation).toHaveLength(0);
		} finally {
			await close();
		}
	});
});

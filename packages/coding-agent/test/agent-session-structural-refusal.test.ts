import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; error: unknown };

interface JournalObstruction {
	parkedFile: string;
	restore: () => void;
}

// Install both handlers immediately, before releasing any callback/process gate.
// Bun's rejects matcher must not own a still-pending structural operation.
function observe<T>(promise: Promise<T>): Promise<Outcome<T>> {
	return promise.then(
		value => ({ status: "fulfilled" as const, value }),
		error => ({ status: "rejected" as const, error }),
	);
}

async function within<T>(promise: Promise<T>, description: string, milliseconds = 20_000): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	// A watchdog, not a fake clock: the native worker owns the real 1000ms fence.
	const timer = setTimeout(() => timeout.reject(new Error(`Timed out: ${description}`)), milliseconds);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

function expectRefusal(outcome: Outcome<unknown>): void {
	expect(outcome.status).toBe("rejected");
	if (outcome.status !== "rejected") throw new Error("Structural operation incorrectly committed");
	expect(outcome.error).toBeInstanceOf(Error);
	expect(outcome.error).toMatchObject({ code: "pending-durability" });
}

// Invariants: precommit refusal leaves A's event subscriber alive; failed
// post-adoption rollback fences the mixed incarnation instead of writing A into
// B; every begun Bash transition resolves ownership even when capture drain
// re-enters buffered persistence. All I/O, buffers, callbacks and shells are real.
describe.skipIf(!hasTmpfs || process.platform !== "linux")(
	"SDK structural refusal recovery (requires Linux /dev/shm tmpfs and mkfifo)",
	() => {
		let root: string;
		let spoolRoot: string;
		let previousAgentDir: string;
		let previousAgentDirEnv: string | undefined;
		let previousDistressRootEnv: string | undefined;
		let auth: AuthStorage | undefined;
		let settings: Settings | undefined;
		let manager: SessionManager | undefined;
		let session: AgentSession | undefined;
		let setup: Promise<void>;
		const releases: (() => void)[] = [];
		const restorations: (() => void)[] = [];
		const operations: Promise<unknown>[] = [];
		const processes: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];

		async function setupFixture(): Promise<void> {
			root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-structural-refusal-"));
			spoolRoot = fs.mkdtempSync("/dev/shm/omp-structural-refusal-");
			previousAgentDir = getAgentDir();
			previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
			previousDistressRootEnv = process.env.OMP_SESSION_DISTRESS_ROOT;
			process.env.OMP_SESSION_DISTRESS_ROOT = path.join(spoolRoot, "host-distress");
			const agentDir = path.join(root, "agent");
			setAgentDir(agentDir);
			const cwd = path.join(root, "workspace-a");
			fs.mkdirSync(cwd);
			const fixtureManager = SessionManager.create(cwd, path.join(root, "sessions-a"));
			manager = fixtureManager;
			const fixtureAuth = await AuthStorage.create(path.join(agentDir, "auth.db"));
			auth = fixtureAuth;
			const fixtureSettings = Settings.isolated({
				"memory.backend": "off",
				"autolearn.enabled": false,
				"compaction.enabled": false,
				includeWorkspaceTree: false,
			});
			settings = fixtureSettings;
			const registry = new ModelRegistry(fixtureAuth, path.join(agentDir, "models.yml"), {
				settings: fixtureSettings,
			});
			const model = registry
				.getAvailable("all")
				.find(candidate => candidate.provider === "local" && candidate.id === "falcon-h1-90m");
			if (!model) throw new Error("Expected bundled keyless local tiny model");
			({ session } = await createAgentSession({
				cwd,
				agentDir,
				authStorage: fixtureAuth,
				modelRegistry: registry,
				sessionManager: fixtureManager,
				settings: fixtureSettings,
				agentRegistry: new AgentRegistry(),
				bindProcessState: false,
				model,
				cacheWarming: "off",
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				systemPrompt: "Preserve transcript ownership across refused structural transitions.",
				contextFiles: [],
				rules: [],
				skills: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: [],
				restrictToolNames: true,
			}));
			fixtureManager.appendMessage({
				role: "user",
				content: "Only session A owns this conversation",
				timestamp: Date.now(),
			});
			session!.agent.replaceMessages(fixtureManager.buildSessionContext().messages);
			await fixtureManager.ensureOnDisk();
			await fixtureManager.flush();
		}

		beforeEach(() => {
			setup = setupFixture();
			return setup;
		});

		afterEach(async () => {
			try {
				try {
					await setup;
				} finally {
					for (const release of releases.splice(0)) release();
					for (const restore of restorations.splice(0).reverse()) restore();
					session?.abortBash();
					for (const process of processes.splice(0)) {
						process.kill();
						await process.exited;
					}
					await within(Promise.all(operations.splice(0)), "structural callback cleanup");
					if (manager) await waitForWorker(manager);
					if (session) await session.dispose();
					else await manager?.close();
					await settings?.flush();
				}
			} finally {
				settings?.cancelPendingSaves();
				auth?.close();
				session = undefined;
				manager = undefined;
				settings = undefined;
				auth = undefined;
				closeSessionIndex();
				closeModelCache();
				setAgentDir(previousAgentDir);
				if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
				if (previousDistressRootEnv === undefined) delete process.env.OMP_SESSION_DISTRESS_ROOT;
				else process.env.OMP_SESSION_DISTRESS_ROOT = previousDistressRootEnv;
				fs.rmSync(spoolRoot, { recursive: true, force: true });
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		function file(owner = manager!): string {
			const current = owner.getSessionFile();
			if (!current) throw new Error("Expected real persisted SDK session");
			return current;
		}

		function gate() {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			releases.push(release.resolve);
			return { entered, release };
		}

		function track<T>(operation: Promise<T>): Promise<Outcome<T>> {
			const outcome = observe(operation);
			operations.push(outcome);
			return outcome;
		}

		async function waitForWorker(owner: SessionManager): Promise<void> {
			await within(
				(async () => {
					while (owner.getPersistenceStatus().flushing) {
						const turn = Promise.withResolvers<void>();
						setImmediate(turn.resolve);
						await turn.promise;
					}
				})(),
				"native persistence worker completion",
			);
		}

		function obstructJournal(source: string): JournalObstruction {
			const directory = path.dirname(source);
			const parked = `${directory}.held`;
			fs.renameSync(directory, parked);
			fs.writeFileSync(directory, "Real ENOTDIR journal obstruction, not substituted storage");
			let restored = false;
			const restore = () => {
				if (restored) return;
				fs.unlinkSync(directory);
				fs.renameSync(parked, directory);
				restored = true;
			};
			restorations.push(restore);
			return { parkedFile: path.join(parked, path.basename(source)), restore };
		}

		async function createTarget(): Promise<{ file: string; id: string; cwd: string }> {
			const cwd = path.join(root, "workspace-b");
			fs.mkdirSync(cwd);
			const target = SessionManager.create(cwd, path.join(root, "sessions-b"));
			try {
				target.appendMessage({
					role: "user",
					content: "Only session B owns this conversation",
					timestamp: Date.now(),
				});
				await target.ensureOnDisk();
				await target.flush();
				return { file: file(target), id: target.getSessionId(), cwd };
			} finally {
				await target.close();
			}
		}

		function rebufferOnCaptureAbort(customType: string) {
			const barrier = gate();
			const capture = track(
				session!.runAutolearnCapture(async signal => {
					const aborted = Promise.withResolvers<void>();
					if (signal.aborted) aborted.resolve();
					else signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
					// This is the public capture callback, not a replaced producer or an
					// injected private task. It performs real native persistence operations.
					await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
					manager!.appendCustomEntry(customType, { text: "RAM tail captured while structural drain waits" });
					barrier.entered.resolve();
					await barrier.release.promise;
				}),
			);
			return { ...barrier, capture };
		}

		async function expectOldEventPersistence(source: string, customType: string): Promise<void> {
			expect(session!.isDisposed).toBe(false);
			// The supported plan-mode aside path emits real agent-core message_end,
			// whose persistence depends on the subscriber a transition disconnected.
			// Ordinary idle sendCustomMessage and executeBash append directly and
			// therefore cannot expose that missing subscription.
			session!.setPlanModeState({ enabled: true, planFilePath: path.join(root, "plan.md") });
			const ended = Promise.withResolvers<void>();
			let ends = 0;
			const unsubscribe = session!.subscribe(event => {
				if (
					event.type === "message_end" &&
					event.message.role === "custom" &&
					event.message.customType === customType
				) {
					ends++;
					ended.resolve();
				}
			});
			try {
				expect(
					await session!.sendCustomMessage(
						{
							customType,
							content: "Subsequent A aside must survive refused transition — 多语言",
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "aside" },
					),
				).toBe(false);
				await within(ended.promise, "old session agent message_end after refusal", 1_500);
				expect(ends).toBe(1);
				expect(
					manager!
						.getEntries()
						.filter(entry => entry.type === "custom_message" && entry.customType === customType),
				).toHaveLength(1);
				// Recover through the actual write-side boundary, not by disabling the
				// buffer or swapping storage. Reopen the disk transcript as the oracle.
				await manager!.prepareDurableOperation();
				await manager!.flush();
				const loaded = await loadSessionFile(source);
				expect(
					loaded.entries.filter(entry => entry.type === "custom_message" && entry.customType === customType),
				).toHaveLength(1);
			} finally {
				unsubscribe();
			}
		}

		it("refuses a late control reply during real newSession durable preparation without pinning the replacement", async () => {
			const owner = manager!;
			const source = file();
			const id = session!.sessionId;
			const durableArtifacts = owner.getArtifactsDir();
			if (!durableArtifacts) throw new Error("Expected durable artifacts directory");
			await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
			const content = "Outgoing session artifact retained through response admission race — 多语言";
			const artifactId = await owner.saveArtifact(content);
			if (artifactId === undefined) throw new Error("Expected buffered artifact");
			const artifactSource = await owner.getArtifactPath(artifactId);
			if (!artifactSource) throw new Error("Expected readable buffered artifact");
			const destination = path.join(durableArtifacts, "local", path.basename(artifactSource));
			fs.mkdirSync(path.dirname(destination), { recursive: true });
			expect(Bun.spawnSync(["mkfifo", destination]).exitCode).toBe(0);
			// EOF is withheld by a real process, so the flush worker remains in its
			// artifact read after acknowledging that durable preparation has begun.
			const writer = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
			import * as fs from "node:fs";
			const fd = fs.openSync(process.argv[1], "w");
			try {
				fs.writeSync(fd, process.argv[2]);
				console.log("opened");
				await Bun.stdin.text();
			} finally { fs.closeSync(fd); }
		`,
					destination,
					content,
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
			);
			processes.push(writer);
			const outcome = track(session!.newSession());
			const reader = writer.stdout.getReader();
			let accidentalRelease: (() => void) | undefined;
			try {
				const ready = await within(reader.read(), "newSession durable artifact FIFO read");
				expect(new TextDecoder().decode(ready.value)).toBe("opened\n");
				expect(session!.isSessionTransitioning).toBe(true);
				expect(session!.sessionManager).toBe(owner);
				expect(session!.sessionId).toBe(id);
				expect(file()).toBe(source);
				expect(session!.hasPendingTaskDetach).toBe(false);
				let refusal: unknown;
				try {
					accidentalRelease = session!.acquireControlResponseHold();
				} catch (error) {
					refusal = error;
				}
				expect(refusal).toBeInstanceOf(Error);
				expect(refusal).toMatchObject({ code: "pending-durability" });
				expect(session!.hasPendingTaskDetach).toBe(false);
			} finally {
				accidentalRelease?.();
				reader.releaseLock();
				writer.stdin.end();
			}
			expect(await within(writer.exited, "durable FIFO writer release")).toBe(0);
			fs.unlinkSync(destination);
			fs.writeFileSync(destination, content);
			const result = await within(outcome, "newSession completion after refused late reply");
			expect(result.status).toBe("fulfilled");
			if (result.status !== "fulfilled") throw result.error;
			expect(result.value).toBe(true);
			expect(session!.sessionId).not.toBe(id);
			expect(session!.isSessionTransitioning).toBe(false);
			expect(session!.hasPendingTaskDetach).toBe(false);
			// Ordinary admission still pins the settled incarnation and retains the
			// existing forward-order structural fence until explicitly released.
			const release = session!.acquireControlResponseHold();
			try {
				expect(session!.hasPendingTaskDetach).toBe(true);
				expectRefusal(await track(session!.newSession()));
			} finally {
				release();
			}
			expect(session!.hasPendingTaskDetach).toBe(false);
		}, 30_000);

		it("keeps A's agent event persistence after newSession abort capture re-enters buffering before commit", async () => {
			const source = file();
			const id = session!.sessionId;
			const messages = [...session!.messages];
			const capture = rebufferOnCaptureAbort("new-abort-tail");
			const outcome = track(session!.newSession());
			try {
				await within(capture.entered.promise, "newSession abort capture callback");
				expect(manager!.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true });
			} finally {
				capture.release.resolve();
			}
			expectRefusal(await within(outcome, "newSession precommit refusal", 1_500));
			expect((await capture.capture).status).toBe("fulfilled");
			expect(session!.sessionId).toBe(id);
			expect(file()).toBe(source);
			expect(session!.messages).toEqual(messages);
			expect(session!.isSessionTransitioning).toBe(false);
			await expectOldEventPersistence(source, "after-refused-new");
			expect(
				(await loadSessionFile(source)).entries.filter(
					entry => entry.type === "custom" && entry.customType === "new-abort-tail",
				),
			).toHaveLength(1);
		}, 30_000);

		it("keeps A's agent event persistence when the before-switch reconciler re-enters buffering", async () => {
			const target = await createTarget();
			const source = file();
			const id = session!.sessionId;
			const messages = [...session!.messages];
			const barrier = gate();
			session!.setSessionBeforeSwitchReconciler(async () => {
				await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
				manager!.appendCustomEntry("switch-reconciler-tail", {
					text: "A reconciler still owns this native RAM tail",
				});
				barrier.entered.resolve();
				await barrier.release.promise;
			});
			const outcome = track(session!.switchSession(target.file));
			try {
				await within(barrier.entered.promise, "before-switch reconciler callback");
				expect(manager!.getPersistenceStatus()).toMatchObject({ mode: "buffered", pending: true });
			} finally {
				barrier.release.resolve();
			}
			expectRefusal(await within(outcome, "switchSession precommit refusal", 1_500));
			expect(session!.sessionId).toBe(id);
			expect(file()).toBe(source);
			expect(session!.messages).toEqual(messages);
			expect(session!.isSessionTransitioning).toBe(false);
			await expectOldEventPersistence(source, "after-refused-switch");
			expect(
				(await loadSessionFile(target.file)).entries.some(
					entry => entry.type === "custom_message" && entry.customType === "after-refused-switch",
				),
			).toBe(false);
		}, 30_000);

		it("terminally fences adopted B when rejected cwd and real journal failure prevent rollback, retaining B's native RAM tail", async () => {
			const target = await createTarget();
			const source = file();
			const sourceDisk = fs.readFileSync(source, "utf8");
			const targetDisk = fs.readFileSync(target.file, "utf8");
			const barrier = gate();
			let obstruction: JournalObstruction | undefined;
			let pendingSpool: string | undefined;
			let retainedEntries: SessionEntry[] | undefined;
			const outcome = track(
				session!.switchSession(target.file, {
					onCwdChange: async (newCwd, previousCwd) => {
						expect(newCwd).toBe(target.cwd);
						expect(previousCwd).toBe(path.join(root, "workspace-a"));
						expect(manager!.getSessionId()).toBe(target.id);
						expect(file()).toBe(target.file);
						await session!.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
						manager!.appendCustomEntry("adopted-b-tail", {
							text: "B native RAM tail must not be destroyed by failed rollback",
						});
						pendingSpool = manager!.getPersistenceStatus().spoolRoot;
						retainedEntries = structuredClone(manager!.getEntries());
						obstruction = obstructJournal(target.file);
						barrier.entered.resolve();
						await barrier.release.promise;
						return false;
					},
				}),
			);
			let releasedAt = 0;
			try {
				await within(barrier.entered.promise, "post-adoption cwd callback");
				expect(pendingSpool).toBeDefined();
			} finally {
				releasedAt = performance.now();
				barrier.release.resolve();
			}
			expectRefusal(await within(outcome, "bounded post-adoption rollback refusal", 1_500));
			expect(performance.now() - releasedAt).toBeLessThan(1_500);
			expect(session!.isDisposed).toBe(true);
			expect(session!.isSessionTransitioning).toBe(false);
			expect(manager!.getSessionId()).toBe(target.id);
			expect(file()).toBe(target.file);
			await waitForWorker(manager!);
			expect(manager!.getEntries()).toEqual(retainedEntries!);
			expect(manager!.getPersistenceStatus()).toMatchObject({
				mode: "buffered",
				pending: true,
				flushing: false,
				spoolRoot: pendingSpool,
			});
			expect(fs.existsSync(pendingSpool!)).toBe(true);

			// Assert the terminal fence before attempting prompt(), so even a broken
			// implementation cannot send an unrelated model/network request.
			const prompt = observe(session!.prompt("Must never append A into adopted B"));
			const commandMarker = path.join(root, "forbidden-terminal-bash");
			const bash = observe(session!.executeBash(`printf forbidden > ${JSON.stringify(commandMarker)}`));
			const [promptOutcome, bashOutcome] = await within(
				Promise.all([prompt, bash]),
				"terminal submission fences",
				1_500,
			);
			expect(promptOutcome.status).toBe("rejected");
			expect(bashOutcome.status).toBe("rejected");
			if (promptOutcome.status === "rejected") expect(promptOutcome.error).toBeInstanceOf(Error);
			if (bashOutcome.status === "rejected") expect(bashOutcome.error).toBeInstanceOf(Error);
			expect(fs.existsSync(commandMarker)).toBe(false);
			expect(manager!.getEntries()).toEqual(retainedEntries!);
			expect(fs.readFileSync(source, "utf8")).toBe(sourceDisk);
			expect(fs.readFileSync(obstruction!.parkedFile, "utf8")).toBe(targetDisk);
			obstruction!.restore();
			expect(
				(await loadSessionFile(target.file)).entries.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "Only session A owns this conversation",
				),
			).toBe(false);
		}, 30_000);

		it("finalizes refused branch Bash ownership when auto-learn drain re-enters buffering so the real command records once in A", async () => {
			const source = file();
			const id = session!.sessionId;
			const selected = manager!
				.getEntries()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!selected) throw new Error("Expected real user entry for branch");
			const fifo = path.join(root, "release-owned-bash");
			const made = Bun.spawnSync(["mkfifo", fifo]);
			expect(made.exitCode, made.stderr.toString()).toBe(0);
			const ready = Promise.withResolvers<void>();
			let output = "";
			const command =
				'printf "STRUCTURAL_BASH_READY\\n"; IFS= read -r release < ' +
				JSON.stringify(fifo) +
				'; printf "STRUCTURAL_BASH_FINISHED\\n"';
			const bash = observe(
				session!.executeBash(command, chunk => {
					output += chunk;
					if (output.includes("STRUCTURAL_BASH_READY")) ready.resolve();
				}),
			);
			await within(
				Promise.race([
					ready.promise,
					bash.then(() => {
						throw new Error("Owned Bash exited before its FIFO barrier");
					}),
				]),
				"real owned Bash readiness",
			);
			const capture = rebufferOnCaptureAbort("branch-capture-tail");
			const outcome = track(session!.branch(selected.id));
			try {
				await within(capture.entered.promise, "branch auto-learn drain after Bash ownership begins");
				expect(session!.isBashRunning).toBe(true);
			} finally {
				capture.release.resolve();
			}
			expectRefusal(await within(outcome, "branch precommit refusal", 1_500));
			expect((await capture.capture).status).toBe("fulfilled");
			expect(session!.sessionId).toBe(id);
			expect(file()).toBe(source);
			expect(session!.isSessionTransitioning).toBe(false);
			expect(session!.isDisposed).toBe(false);
			expect(session!.isBashRunning).toBe(true);

			// Release only the process this test owns, after refusal. Its result must
			// not wait forever on a BashSessionTransition abandoned during drain.
			const writer = Bun.spawn(
				[
					process.execPath,
					"-e",
					'import * as fs from "node:fs"; fs.writeFileSync(process.argv[1], "continue\\n");',
					fifo,
				],
				{
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			processes.push(writer);
			expect(await within(writer.exited, "owned FIFO release")).toBe(0);
			const result = await within(bash, "Bash result after refused branch", 1_500);
			expect(result.status).toBe("fulfilled");
			if (result.status !== "fulfilled") throw result.error;
			expect(result.value.exitCode).toBe(0);
			expect(result.value.cancelled).toBe(false);
			expect(result.value.output).toContain("STRUCTURAL_BASH_FINISHED");
			expect(session!.isBashRunning).toBe(false);
			expect(
				manager!
					.getEntries()
					.filter(
						entry =>
							entry.type === "message" &&
							entry.message.role === "bashExecution" &&
							entry.message.command === command,
					),
			).toHaveLength(1);
			await manager!.prepareDurableOperation();
			await manager!.flush();
			const loaded = await loadSessionFile(source);
			const commands = loaded.entries.flatMap(entry =>
				entry.type === "message" && entry.message.role === "bashExecution" && entry.message.command === command
					? [entry.message]
					: [],
			);
			expect(commands).toHaveLength(1);
			expect(commands[0]!.output).toContain("STRUCTURAL_BASH_FINISHED");
			expect(
				loaded.entries.filter(entry => entry.type === "custom" && entry.customType === "branch-capture-tail"),
			).toHaveLength(1);
			expect(fs.readdirSync(path.dirname(source)).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(source),
			]);
		}, 30_000);
	},
);

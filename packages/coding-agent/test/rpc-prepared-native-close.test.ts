import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const hasTmpfs = (() => {
	try {
		return Number(fs.statfsSync("/dev/shm").type) === 0x01021994;
	} catch {
		return false;
	}
})();

// Invariants: the initialized RPC host exposes native close without constructor
// injection; accepted idle close survives stdin EOF without publishing RAM-only
// history or running ordinary teardown, even with live event-loop handles.
describe.skipIf(process.platform !== "linux" || !hasTmpfs)(
	"RPC prepared native close (requires Linux and verified tmpfs)",
	() => {
		for (const [mode, closeKind] of [
			["rpc", "prepared"],
			["rpc-ui", "prepared"],
			["rpc", "ordinary-background"],
			["rpc-ui", "ordinary-background"],
			["rpc", "ordinary-fenced"],
			["rpc-ui", "ordinary-fenced"],
		] as const) {
			it(`${mode} ${closeKind === "prepared" ? "preserves the checkpoint and worktree when stdin EOF races accepted nonforce close" : closeKind === "ordinary-fenced" ? "closes native admission before real background shutdown without another stdin frame" : "executes real background shutdown without another stdin frame"}`, async () => {
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-native-close-"));
				const spoolRoot = fs.mkdtempSync("/dev/shm/omp-rpc-native-close-");
				const script = `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
const [root, spoolRoot, mode, closeKind] = process.argv.slice(1);
function git(...args) {
  const result = Bun.spawnSync(["git", ...args], { cwd: root });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}
git("init", "--quiet", "repo");
const repo = path.join(root, "repo");
function repoGit(...args) { return git("-C", repo, ...args); }
fs.writeFileSync(path.join(repo, "tracked.txt"), "committed checkpoint\\n");
repoGit("add", "tracked.txt");
repoGit("-c", "user.name=Native close test", "-c", "user.email=native-close@example.invalid", "commit", "--quiet", "-m", "checkpoint");
const worktree = path.join(root, "worktree");
repoGit("worktree", "add", "--quiet", "-b", "preserved-close", worktree);
fs.writeFileSync(path.join(worktree, "tracked.txt"), "uncommitted work must survive\\n");
const auth = await AuthStorage.create(path.join(root, "auth.db"));
const registry = new ModelRegistry(auth);
const model = registry.find("anthropic", "claude-sonnet-4-5");
assert.ok(model, "Expected bundled model; no provider requests are made");
const manager = SessionManager.create(worktree, path.join(root, "sessions"));
const message = { role: "user", content: "Durable RPC checkpoint", timestamp: Date.now() };
manager.appendMessage(message);
const extensionPath = path.join(root, "close-observer.ts");
fs.writeFileSync(extensionPath, [
  'import * as fs from "node:fs";',
  'export default function(pi) {',
  '  globalThis.__rpcCloseVetoCalls = 0;',
  '  pi.on("session_before_shutdown", () => ({ cancel: ++globalThis.__rpcCloseVetoCalls === 1 }));',
  '  pi.on("session_start", (_event, ctx) => { globalThis.__rpcCloseContext = ctx; globalThis.__rpcCloseDistress = ctx.distress; });',
  '  pi.on("session_shutdown", () => { fs.writeFileSync(' + JSON.stringify(path.join(root, "ordinary-session-shutdown")) + ', "ordinary session cleanup ran"); });',
  '}',
].join("\\n"));
const loaded = await loadExtensions([extensionPath], worktree);
assert.deepEqual(loaded.errors, []);
const extensionRunner = new ExtensionRunner(loaded.extensions, loaded.runtime, worktree, manager, registry);
const agent = new Agent({ initialState: { model, systemPrompt: ["No provider calls"], tools: [], messages: [message] } });
const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry: registry, memoryEnabled: false, extensionRunner });
assert.equal(session.distress.prepareShutdown, undefined, "Only initialized RPC may install native close");
await manager.ensureOnDisk();
await manager.flush();
const sessionFile = manager.getSessionFile();
assert.ok(sessionFile);
let durable = fs.readFileSync(sessionFile, "utf8");
await session.distress.setPersistenceMode({ mode: "buffered", spoolRoot });
manager.appendCustomEntry("rpc-buffered-close-tail", { text: "Never flush this tail during native close" });
assert.ok(manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "rpc-buffered-close-tail"));
fs.writeFileSync(path.join(root, "checkpoint.json"), JSON.stringify({ sessionFile, durable, worktree }));
process.on("exit", () => fs.writeFileSync(path.join(root, "ordinary-exit"), "ordinary cleanup ran"));
setInterval(() => {}, 1000); // Event-loop exhaustion cannot pass as native exit.
const stdin = Bun.stdin.stream().getReader();
let initializedUI = false;
let accepted = false;
const input = new ReadableStream({
  async pull(controller) {
    if (!accepted) {
      // highWaterMark:0 prevents eager prefetch. This pull is requested by
      // readRpcInputFrames only after RPC extension/UI initialization finishes.
      if (mode === "rpc-ui") assert.equal(initializedUI, true);
      assert.equal(session.isBusyForSnapshot, false);
      assert.ok(session.distress.prepareShutdown, "Initialized RPC must install the native handler");
      const retainedDistress = globalThis.__rpcCloseDistress;
      assert.ok(retainedDistress?.prepareShutdown, "Real session_start context must retain the native capability");
      const close = await retainedDistress.prepareShutdown(); // Deliberately nonforce.
      assert.equal(retainedDistress.preparedShutdownDurability, true);
      assert.throws(close, error => error.code === "pending-durability");
      assert.equal(session.isDisposed, false);
      assert.equal(fs.readFileSync(sessionFile, "utf8"), durable);
      manager.appendCustomEntry("rpc-final-close-audit", { text: "The final native close audit must be durable" });
      retainedDistress.flushBufferedPersistence();
      const deadline = performance.now() + 20000;
      while (retainedDistress.getPersistenceStatus().pending || retainedDistress.getPersistenceStatus().flushing || retainedDistress.getPersistenceStatus().error) {
        if (performance.now() >= deadline) throw new Error("Actual RPC native flush did not acknowledge the final close tail");
        await Bun.sleep(10);
      }
      durable = fs.readFileSync(sessionFile, "utf8");
      assert(durable.includes('"customType":"rpc-final-close-audit"'));
      fs.writeFileSync(path.join(root, "checkpoint.json"), JSON.stringify({ sessionFile, durable, worktree }));
      if (closeKind === "prepared") {
        await close();
        assert.equal(session.isDisposed, true);
      } else {
        assert.equal(session.isDisposed, false);
        if (closeKind === "ordinary-fenced") {
          await manager.prepareDurableOperation();
          assert.equal(retainedDistress.preparedGracefulShutdownControl, true);
          await assert.rejects(
            retainedDistress.prepareShutdown({ graceful: true }),
            { code: "shutdown-vetoed" },
          );
          assert.equal(session.isDisposed, false);
          const accept = await retainedDistress.prepareShutdown({ graceful: true });
          assert.equal(globalThis.__rpcCloseVetoCalls, 2);
          assert.equal(typeof accept.assertCurrent, "function");
          await accept.assertCurrent();
          await accept();
          assert.equal(session.isDisposed, true);
          await assert.rejects(session.executeBash("printf forbidden-after-close"), /Session is closing/);
        }
        // Genuine extension control outside RPC input dispatch; stdin stays open.
        setTimeout(() => globalThis.__rpcCloseContext.shutdown(), 0);
      }
      accepted = true;
      assert.equal(globalThis.__rpcCloseVetoCalls, closeKind === "ordinary-fenced" ? 2 : 0);
      assert.equal(fs.readFileSync(sessionFile, "utf8"), durable);
      console.log(JSON.stringify({ testEvent: "accepted", mode, initializedUI }));
    }
    const next = await stdin.read();
    if (next.done) {
      console.log(JSON.stringify({ testEvent: "stdin-eof-after-acceptance" }));
      controller.close();
    } else controller.enqueue(next.value);
  },
}, { highWaterMark: 0 });
await runRpcMode(session, {
  input,
  headless: mode === "rpc",
  ...(mode === "rpc-ui" ? { setToolUIContext(ui, hasUI) { assert.ok(ui); assert.equal(hasUI, true); initializedUI = true; } } : {}),
});
`;
				const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "agent") };
				delete env.OMP_NATIVE_RESTART_RECEIPT;
				const child = Bun.spawn([process.execPath, "--eval", script, root, spoolRoot, mode, closeKind], {
					cwd: path.resolve(import.meta.dir, ".."),
					env,
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
				const watchdog = setTimeout(() => child.kill("SIGKILL"), 30_000);
				try {
					const events: Array<{ testEvent?: string; mode?: string; initializedUI?: boolean }> = [];
					const stdout = (async () => {
						let pending = "";
						const decoder = new TextDecoder();
						for await (const chunk of child.stdout) {
							pending += decoder.decode(chunk, { stream: true });
							let newline: number;
							while ((newline = pending.indexOf("\n")) !== -1) {
								const line = pending.slice(0, newline);
								pending = pending.slice(newline + 1);
								if (!line.trim()) continue;
								const event = JSON.parse(line);
								events.push(event);
								// Close real stdin immediately on acceptance, within native grace.
								if (event.testEvent === "accepted" && closeKind === "prepared") child.stdin.end();
							}
						}
					})();
					const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), stdout]);
					expect(code, stderr).toBe(0);
					expect(events.filter(event => event.testEvent === "accepted")).toEqual([
						{ testEvent: "accepted", mode, initializedUI: mode === "rpc-ui" },
					]);
					expect(events.some(event => event.testEvent === "stdin-eof-after-acceptance")).toBe(
						closeKind === "prepared",
					);
					const checkpoint = JSON.parse(fs.readFileSync(path.join(root, "checkpoint.json"), "utf8"));
					const finalJournal = fs.readFileSync(checkpoint.sessionFile, "utf8");
					if (closeKind === "prepared") expect(finalJournal).toBe(checkpoint.durable);
					expect(finalJournal).toContain("rpc-final-close-audit");
					expect(checkpoint.durable).toContain("Durable RPC checkpoint");
					expect(fs.existsSync(path.join(root, "ordinary-session-shutdown"))).toBe(closeKind !== "prepared");
					expect(checkpoint.durable).toContain("rpc-buffered-close-tail");
					expect(checkpoint.durable).toContain("rpc-final-close-audit");
					expect(fs.existsSync(path.join(root, "ordinary-exit"))).toBe(closeKind !== "prepared");
					expect(fs.readFileSync(path.join(checkpoint.worktree, "tracked.txt"), "utf8")).toBe(
						"uncommitted work must survive\n",
					);
					const worktrees = Bun.spawnSync([
						"git",
						"-C",
						path.join(root, "repo"),
						"worktree",
						"list",
						"--porcelain",
					]);
					expect(worktrees.exitCode, worktrees.stderr.toString()).toBe(0);
					expect(worktrees.stdout.toString()).toContain(`worktree ${checkpoint.worktree}\n`);
				} finally {
					clearTimeout(watchdog);
					if (child.exitCode === null) {
						child.kill("SIGKILL");
						await child.exited;
					}
					fs.rmSync(spoolRoot, { recursive: true, force: true });
					fs.rmSync(root, { recursive: true, force: true });
				}
			}, 40_000);
		}
	},
);

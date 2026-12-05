import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const recoveryModule = path.resolve(import.meta.dir, "../src/session/restart-recovery.ts");
const receiptEnv = "OMP_NATIVE_RESTART_RECEIPT";
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function runProcess(script: string) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-restart-recovery-"));
	try {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			RECOVERY_TEST_ROOT: root,
		};
		delete env[receiptEnv];
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: path.resolve(import.meta.dir, ".."),
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			// A deadline only bounds a stuck test-owned process; no sleeps or fake
			// process/exec/environment implementations stand in for a real image.
			signal: AbortSignal.timeout(5_000),
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		return JSON.parse(stdout);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function receivingScript(sessionId: string, sessionFile?: string) {
	return [
		`import { consumeRestartRecovery, restartBootId } from ${JSON.stringify(recoveryModule)};`,
		`const receipt = consumeRestartRecovery(${JSON.stringify(sessionId)}, ${JSON.stringify(sessionFile)});`,
		`const replay = consumeRestartRecovery(${JSON.stringify(sessionId)}, ${JSON.stringify(sessionFile)});`,
		`console.log(JSON.stringify({ receipt: receipt ?? null, replay: replay ?? null, bootId: restartBootId, envCleared: process.env[${JSON.stringify(receiptEnv)}] === undefined }));`,
	].join("\n");
}

// Core invariants: only the exact logical session crosses the process-image
// boundary, receipts cannot replay, and failed handoffs leave no recovery claim.
it.each([
	[7, "generated"],
	[4, "legacy"],
	[7, "explicitly named"],
] as const)(
	"transfers a persisted UUIDv%i %s session across real processes without replay or receipt leakage",
	async (version, naming) => {
		const intentId = randomUUID();
		const result = await runProcess(
			[
				`import * as fs from "node:fs";`,
				`import * as path from "node:path";`,
				`import { randomUUID } from "node:crypto";`,
				`import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";`,
				`import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";`,
				`const root = process.env.RECOVERY_TEST_ROOT;`,
				`const sessionDir = path.join(root, "sessions");`,
				`let manager = SessionManager.create(root, sessionDir);`,
				`manager.appendMessage({ role: "user", content: "Persisted restart checkpoint", timestamp: Date.now() });`,
				`await manager.ensureOnDisk(); await manager.flush();`,
				`let sessionId = manager.getSessionId(); let sessionFile = manager.getSessionFile();`,
				`await manager.close();`,
				// Compatibility input is a real persisted journal in the old UUIDv4 format,
				// opened through the same reader as a resumed user session.
				...(version === 4
					? [
							`const legacyId = randomUUID();`,
							`const legacyFile = sessionFile.replace(sessionId, legacyId);`,
							`const entries = fs.readFileSync(sessionFile, "utf8").trimEnd().split("\\n").map(line => JSON.parse(line));`,
							`for (const entry of entries) if (entry.type === "session") entry.id = legacyId;`,
							`fs.writeFileSync(legacyFile, entries.map(entry => JSON.stringify(entry)).join("\\n") + "\\n");`,
							`manager = await SessionManager.open(legacyFile, sessionDir);`,
							`sessionId = manager.getSessionId(); sessionFile = manager.getSessionFile();`,
							`await manager.close();`,
						]
					: []),
				...(naming === "explicitly named"
					? [
							`const namedFile = path.join(sessionDir, "user-selected-checkpoint.jsonl");`,
							`fs.renameSync(sessionFile, namedFile);`,
							`manager = await SessionManager.open(namedFile, sessionDir);`,
							`sessionId = manager.getSessionId(); sessionFile = manager.getSessionFile();`,
							`if (sessionFile !== namedFile) throw new Error("Explicit session filename was not preserved");`,
							`await manager.close();`,
						]
					: []),
				`const header = fs.readFileSync(sessionFile, "utf8").split("\\n").map(line => { try { return JSON.parse(line); } catch { return null; } }).find(entry => entry?.type === "session");`,
				`if (header.id !== sessionId) throw new Error("Persisted identity mismatch");`,
				`closeSessionIndex();`,
				`const receiver = ${JSON.stringify(receivingScript("__SESSION_ID__", "__SESSION_FILE__"))}.replaceAll("__SESSION_ID__", sessionId).replaceAll("__SESSION_FILE__", sessionFile);`,
				`import { createRestartHandoff, consumeRestartRecovery, restartBootId } from ${JSON.stringify(recoveryModule)};`,
				`const rollback = createRestartHandoff(${JSON.stringify(intentId)}, sessionId, sessionFile);`,
				`const sourceReceipt = consumeRestartRecovery(sessionId, sessionFile);`,
				`const child = Bun.spawn([process.execPath, "--eval", receiver], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });`,
				"rollback();",
				"const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);",
				"if (code !== 0) throw new Error(stderr);",
				`console.log(JSON.stringify({ sessionId, sessionFile, sourceBootId: restartBootId, sourceReceipt: sourceReceipt ?? null, sourceEnvCleared: process.env[${JSON.stringify(receiptEnv)}] === undefined, replacement: JSON.parse(stdout) }));`,
			].join("\n"),
		);
		expect(result.sourceReceipt).toBeNull();
		expect(result.sourceEnvCleared).toBe(true);
		expect(result.replacement.envCleared).toBe(true);
		expect(result.replacement.replay).toBeNull();
		expect(result.replacement.receipt).toMatchObject({
			intentId,
			sessionId: result.sessionId,
			sessionFile: result.sessionFile,
			sourceBootId: result.sourceBootId,
			recoveredBootId: result.replacement.bootId,
		});
		expect(result.sessionId[14]).toBe(String(version));
		expect(result.replacement.receipt.intentId).toMatch(uuidV4);
		expect(result.replacement.receipt.handoffId).toMatch(uuidV4);
		expect(result.sourceBootId).toMatch(uuidV4);
		expect(result.replacement.bootId).toMatch(uuidV4);
		expect(result.replacement.bootId).not.toBe(result.sourceBootId);
	},
);

it("discards malformed incoming session IDs and UUIDv7 nonces before they can claim recovery", async () => {
	const sessionId = randomUUID();
	const sessionFile = `/tmp/2026-10-25T00-00-00-000Z_${sessionId}.jsonl`;
	const receiver = receivingScript(sessionId, sessionFile);
	const result = await runProcess(
		[
			`import { createRestartHandoff } from ${JSON.stringify(recoveryModule)};`,
			`import { randomUUID } from "node:crypto";`,
			`const replacements = [
			["sessionId", "not-a-uuid"],
			["sessionId", "00000000-0000-1000-8000-000000000000"],
			["intentId", Bun.randomUUIDv7()],
			["handoffId", Bun.randomUUIDv7()],
			["sourceBootId", Bun.randomUUIDv7()],
		];`,
			`const results = [];`,
			`for (const [field, value] of replacements) {`,
			`  const rollback = createRestartHandoff(randomUUID(), ${JSON.stringify(sessionId)}, ${JSON.stringify(sessionFile)});`,
			`  const envelope = JSON.parse(process.env[${JSON.stringify(receiptEnv)}]);`,
			`  envelope[field] = value;`,
			`  const env = { ...process.env, [${JSON.stringify(receiptEnv)}]: JSON.stringify(envelope) };`,
			`  rollback();`,
			`  const child = Bun.spawn([process.execPath, "--eval", ${JSON.stringify(receiver)}], { env, stdout: "pipe", stderr: "pipe" });`,
			`  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);`,
			`  if (code !== 0) throw new Error(stderr);`,
			`  results.push(JSON.parse(stdout));`,
			`}`,
			`console.log(JSON.stringify(results));`,
		].join("\n"),
	);
	expect(result).toHaveLength(5);
	for (const replacement of result) {
		expect(replacement.receipt).toBeNull();
		expect(replacement.replay).toBeNull();
		expect(replacement.envCleared).toBe(true);
	}
});

it("rejects malformed session identities and paths while keeping restart nonces UUIDv4-only", async () => {
	const result = await runProcess(
		[
			`import { createRestartHandoff } from ${JSON.stringify(recoveryModule)};`,
			`import { randomUUID } from "node:crypto";`,
			`const sessionId = Bun.randomUUIDv7();`,
			`const sessionFile = "/tmp/2026-10-25T00-00-00-000Z_" + sessionId + ".jsonl";`,
			`const intentId = randomUUID();`,
			`const invalid = [
			[intentId, "not-a-uuid", sessionFile],
			[intentId, "00000000-0000-1000-8000-000000000000", sessionFile],
			[intentId, sessionId, "relative/" + sessionId + ".jsonl"],
			[intentId, sessionId, "/tmp/../tmp/2026-10-25T00-00-00-000Z_" + sessionId + ".jsonl"],
			[intentId, sessionId, ""],
			[intentId, sessionId, "/tmp/session" + String.fromCharCode(0) + ".jsonl"],
			[sessionId, sessionId, sessionFile],
		];`,
			`const rejected = invalid.map(args => { try { const rollback = createRestartHandoff(...args); rollback(); return false; } catch { return true; } });`,
			`console.log(JSON.stringify({ rejected, envCleared: process.env[${JSON.stringify(receiptEnv)}] === undefined }));`,
		].join("\n"),
	);
	expect(result.rejected).toEqual([true, true, true, true, true, true, true]);
	expect(result.envCleared).toBe(true);
});

it("discards a receipt for a different session or canonical file so an unrelated startup cannot claim recovery", async () => {
	const intentId = randomUUID();
	const sessionId = randomUUID();
	const sessionFile = `/tmp/2026-10-25T00-00-00-000Z_${sessionId}.jsonl`;
	for (const [receivedId, receivedFile, sentFile] of [
		[randomUUID(), sessionFile, sessionFile],
		[sessionId, `/tmp/other/2026-10-25T00-00-00-000Z_${sessionId}.jsonl`, sessionFile],
		[sessionId, undefined, sessionFile],
		[sessionId, sessionFile, undefined],
	]) {
		const receiver = receivingScript(receivedId!, receivedFile);
		const result = await runProcess(
			[
				`import { createRestartHandoff } from ${JSON.stringify(recoveryModule)};`,
				`const rollback = createRestartHandoff(${JSON.stringify(intentId)}, ${JSON.stringify(sessionId)}, ${JSON.stringify(sentFile)});`,
				`const child = Bun.spawn([process.execPath, "--eval", ${JSON.stringify(receiver)}], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });`,
				"rollback();",
				"const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);",
				"if (code !== 0) throw new Error(stderr);",
				"process.stdout.write(stdout);",
			].join("\n"),
		);
		expect(result.receipt).toBeNull();
		expect(result.replay).toBeNull();
		expect(result.envCleared).toBe(true);
	}
});

// Requires the real POSIX execve syscall; an unavailable API is not a failed exec.
it.skipIf(process.platform === "win32" || !process.execve)(
	"rolls back a real failed exec before a later process can report recovery (needs POSIX execve)",
	async () => {
		const intentId = randomUUID();
		const sessionId = randomUUID();
		const receiver = receivingScript(sessionId);
		const result = await runProcess(
			[
				`import { createRestartHandoff } from ${JSON.stringify(recoveryModule)};`,
				`const rollback = createRestartHandoff(${JSON.stringify(intentId)}, ${JSON.stringify(sessionId)});`,
				"let execFailed = false;",
				"try {",
				`  process.execve(${JSON.stringify(`/nonexistent-omp-restart-${randomUUID()}`)}, ["omp"], process.env);`,
				'} catch (error) { execFailed = error.code === "ENOENT"; } finally { rollback(); }',
				`const child = Bun.spawn([process.execPath, "--eval", ${JSON.stringify(receiver)}], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });`,
				"const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);",
				"if (code !== 0) throw new Error(stderr);",
				"console.log(JSON.stringify({ execFailed, replacement: JSON.parse(stdout) }));",
			].join("\n"),
		);
		expect(result.execFailed).toBe(true);
		expect(result.replacement.receipt).toBeNull();
		expect(result.replacement.envCleared).toBe(true);
	},
);

import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";

it("pairs coarse journal replay, rebuild, hub and power phases with detail disabled", async () => {
	using root = TempDir.createSync("@omp-resume-diagnostics-");
	const file = root.join("trace.jsonl");
	const source = new URL("../src/", import.meta.url).href;
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
		import { SessionManager } from ${JSON.stringify(`${source}session/session-manager.ts`)};
		import { AgentRegistry } from ${JSON.stringify(`${source}registry/agent-registry.ts`)};
		import { startPowerAssertion } from ${JSON.stringify(`${source}session/power-assertion-backend.ts`)};
		const cwd = ${JSON.stringify(root.path())};
		const manager = SessionManager.create(cwd, cwd + "/sessions");
		manager.appendMessage({ role: "user", content: "persisted child context", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant", content: [{ type: "text", text: "parked answer" }],
			api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: Date.now(),
		});
		const path = manager.getSessionFile();
		await manager.close();
		const reopened = await SessionManager.open(path, undefined, undefined, { throwIfMissing: true, suppressBreadcrumb: true });
		try {
			const messages = reopened.buildSessionContext().messages;
			if (messages[0]?.role !== "user" || messages[0].content !== "persisted child context") throw new Error("lost child history");
			const registry = new AgentRegistry();
			registry.register({ id: "child", displayName: "ResumeProbe", kind: "sub", session: null, status: "idle", sessionFile: path });
			if (!registry.setStatus("child", "parked") || registry.get("child")?.status !== "parked") throw new Error("lost child status");
			const assertion = startPowerAssertion({ idle: true, display: false, system: false, user: false, reason: "OMP diagnostic test" });
			assertion?.stop();
		} finally { await reopened.close(); }
	`,
		],
		{
			env: {
				...process.env,
				HOME: root.path(),
				XDG_STATE_HOME: root.join("state"),
				XDG_CONFIG_HOME: root.join("config"),
				OMP_DIAG: "1",
				OMP_DIAG_DETAIL: "0",
				OMP_DIAG_FILE: file,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = await new Response(child.stderr).text();
	expect(await child.exited, stderr).toBe(0);
	const events = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	for (const name of ["omp.task.open", "omp.task.replay", "omp.task.rebuild", "omp.hub.update", "omp.power.assert"]) {
		const matching = events.filter(event => event.name === name);
		expect(matching.filter(event => event.ev === "enter").length, name).toBeGreaterThan(0);
		const stack: number[] = [];
		for (const event of matching) {
			if (event.ev === "enter") stack.push(1);
			else if (event.ev === "exit") {
				expect(stack.pop(), name).toBe(1);
				expect(event.durMs, name).toBeGreaterThanOrEqual(0);
			}
		}
		expect(stack, name).toEqual([]);
	}
	const power = events.find(event => event.name === "omp.power.assert" && event.ev === "exit");
	expect(power).toMatchObject({ operation: "acquire", retryCount: 0 });
	expect(power).toHaveProperty("errorCode");
});

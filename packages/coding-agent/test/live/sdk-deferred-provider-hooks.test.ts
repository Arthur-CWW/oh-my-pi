import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	discoverAuthStorage,
	loadEffectiveAuthAccountPolicyConfig,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

// Live native HTTP: uses the same testing.yml and configured auth broker as the CLI smoke.
// Session/settings writes are temporary; native auth discovery uses the keeper's canonical credential source.
// Invariant: startup deferral must not lose transport capture or terminal activity cleanup.
test("startup-deferred observers pair the accepted native request with terminal cleanup", async () => {
	using root = TempDir.createSync("@omp-deferred-native-hooks-");
	const config = path.join(os.homedir(), ".omp/agent/testing.yml");
	const authAgentDir = path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local/share"), "omp");
	const originalAgentDir = getAgentDir();
	const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	const agentDir = root.join("agent");
	fs.mkdirSync(agentDir);
	setAgentDir(agentDir);
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	let authStorage: Awaited<ReturnType<typeof discoverAuthStorage>> | undefined;
	try {
		fs.accessSync(config, fs.constants.R_OK);
		const evidence = root.join("native-events.jsonl");
		const extension = root.join("deferred.ts");
		fs.writeFileSync(
			extension,
			`
			import * as fs from "node:fs";
			export default function(pi) {
				const record = event => fs.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify(event) + "\\n", { mode: 0o600 });
				pi.on("before_provider_request", event => { record({ type: event.type, purpose: event.purpose, preparationId: event.preparationId }); });
				pi.on("provider_request_snapshot", event => { record({ type: event.type, purpose: event.purpose, preparationId: event.preparationId, requestId: event.requestId, observedAt: event.observedAt }); });
				pi.on("provider_request_finished", event => { record({ type: event.type, purpose: event.purpose, preparationId: event.preparationId, requestId: event.requestId, stopReason: event.stopReason }); });
			}
		`,
		);
		const settings = await Settings.loadReadOnly({
			cwd: root.path(),
			agentDir,
			configFiles: [config],
			overrides: { "compaction.enabled": false },
		});
		const policy = await loadEffectiveAuthAccountPolicyConfig({ agentDir: authAgentDir });
		authStorage = await discoverAuthStorage(authAgentDir, {
			accountPolicies: policy.accountPolicies,
			authStorageOptions: { defaultReservePct: policy.defaultReservePct },
		});
		({ session } = await createAgentSession({
			cwd: root.path(),
			agentDir,
			settings,
			authStorage,
			sessionManager: SessionManager.inMemory(root.path()),
			modelPattern: "anthropic/claude-haiku-5-5",
			thinkingLevel: "off",
			preloadedExtensions: await loadExtensions([], root.path()),
			deferredExtensionPaths: [extension],
			disableExtensionDiscovery: true,
			enableLsp: false,
			enableMCP: false,
			skipPythonPreflight: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			preloadedCustomToolPaths: [],
			toolNames: [],
		}));
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Expected the real extension runner");
		expect(runner.hasHandlers("provider_request_snapshot")).toBe(false);
		expect(runner.hasHandlers("provider_request_finished")).toBe(false);
		// Exercise the first-turn barrier itself rather than manually adding handlers.
		await session.prompt("Reply with exactly: deferred native observers ready. Do not invoke tools.");
		const assistant = session.agent.state.messages.findLast(message => message.role === "assistant");
		if (!assistant || assistant.role !== "assistant") throw new Error("Native request produced no assistant message");
		expect(assistant.stopReason).toBe("stop");
		expect(assistant.requestPreparationId).toBeTruthy();
		expect(assistant.requestSnapshotId).toBeTruthy();
		expect(assistant.requestSnapshotAt).toBeGreaterThan(0);
		type Evidence = {
			type: string;
			purpose: string;
			preparationId?: string;
			requestId?: string;
			observedAt?: number;
			stopReason?: string;
		};
		const events: Evidence[] = fs
			.readFileSync(evidence, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const preparations = events.filter(
			event => event.type === "before_provider_request" && event.preparationId === assistant.requestPreparationId,
		);
		const snapshots = events.filter(
			event => event.type === "provider_request_snapshot" && event.requestId === assistant.requestSnapshotId,
		);
		const finished = events.filter(
			event => event.type === "provider_request_finished" && event.preparationId === assistant.requestPreparationId,
		);
		expect(preparations.length).toBeGreaterThan(0);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]).toMatchObject({
			purpose: "agent",
			preparationId: assistant.requestPreparationId,
			observedAt: assistant.requestSnapshotAt,
		});
		expect(finished).toHaveLength(1);
		expect(finished[0]).toMatchObject({
			purpose: "agent",
			requestId: assistant.requestSnapshotId,
			stopReason: "stop",
		});
	} finally {
		await session?.dispose();
		authStorage?.close();
		AgentStorage.close();
		setAgentDir(originalAgentDir);
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	}
}, 180_000);

/**
 * Subagent worker entry for the agents-bridge tests: the real link wiring of
 * `subagent-worker-entry` with identity, agents and shared jobs, plus a probe
 * driving real `AgentSession`s homed on this worker. Lifecycle-only sessions
 * have no provider model, stream override or API key.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobManagerApi } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { attachIrcWakeTurnMonitor } from "../../src/task/executor";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import { PeerAgentSession } from "../../src/thread/peer-agent-session";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";

/** What a worker-side peer handle reports about a session homed elsewhere. */
export interface PeerReport {
	isPeer: boolean;
	key: string;
	isStreaming: boolean;
	messageCount: number;
	sessionFile: string | undefined;
	canonical: boolean;
	casBySession: boolean;
}

/** Operations the test drives on the worker. */
export interface AgentsProbe {
	threadId(): Promise<string>;
	/** Build a real session (mock model) and register it as `id` in the (remote) registry. */
	open(id: string, options: { sessionFile?: string; gated?: boolean; monitored?: boolean }): Promise<string>;
	/** Native lifecycle-only session: real persistence/auth, no provider or API key. */
	openNative(id: string, sessionDir: string, extensionPath?: string): Promise<string>;
	executeNativeBash(id: string, command: string): Promise<string>;
	appendJournal(id: string, customType: string): Promise<void>;
	flushJournal(id: string): Promise<string | undefined>;
	journalCustomTypes(id: string): Promise<string[]>;
	holdControlResponse(id: string): Promise<void>;
	releaseControlResponse(id: string): Promise<void>;
	/** Run a prompt on the local session to completion. */
	prompt(id: string, text: string): Promise<void>;
	/** Emit a tool call on a specific session, even after another session takes its id. */
	toolCall(key: string, toolName: string): Promise<void>;
	/** Let gated model calls answer. */
	openGate(): Promise<void>;
	/** Rewrite the second message's text through `replaceMessages`, keeping the first and last objects (as pruning does). */
	rewriteInterior(id: string, text: string): Promise<void>;
	/** Custom message types of the local session's transcript. */
	localCustomTypes(id: string): Promise<string[]>;
	/** Keep the current ref object for `id`. */
	grab(id: string): Promise<number>;
	/** CAS `setStatus` with the grabbed ref, then with a fresh one. */
	cas(id: string, status: "idle" | "running"): Promise<{ grabbed: boolean; fresh: boolean; canonical: boolean }>;
	/** Read a session homed elsewhere through its peer handle. */
	peer(id: string): Promise<PeerReport>;
	/** Subscribe to events and run state of the session of `id` through its peer handle. */
	peerSubscribe(id: string): Promise<void>;
	/** Prompt the session of `id` through its peer handle (main routes it to the home thread). */
	peerPrompt(id: string, text: string): Promise<{ accepted: boolean }>;
	peerReserveLifecycleAdmission(id: string): Promise<number>;
	peerFinishLifecycleAdmission(id: string, token: number, commit: boolean): Promise<void>;
	peerPendingTaskDetach(id: string): Promise<boolean>;
	peerWaitForTaskDetach(id: string): Promise<void>;
	/** Event types and run states the peer subscriptions received. */
	peerSeen(): Promise<{ events: string[]; runStates: string[] }>;
	/** Adopt `id` into the main lifecycle with a reviver that builds a fresh session here. */
	adopt(id: string): Promise<void>;
	/** Adopt a native lifecycle session without installing any provider-backed reviver. */
	adoptNative(id: string): Promise<void>;
	/** Whether the local session of `key` was disposed. */
	disposed(key: string): Promise<boolean>;
	/** Whether the worker's lifecycle proxy manages the worker's registry proxy. */
	manages(): Promise<boolean>;
}

/** Test-only boot globals of the probe service. */
export interface AgentsProbeGlobals {
	ready(probe: AgentsProbe): void;
	jobs?: AsyncJobManagerApi;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const sessions = new Map<string, AgentSession>();
const byKey = new Map<string, AgentSession>();
const grabbed = new Map<string, AgentRef>();
const controlResponseReleases = new Map<string, () => void>();
const peerSeen: { events: string[]; runStates: string[] } = { events: [], runStates: [] };
let threadName = "";
let gate = Promise.withResolvers<void>();
let gateOpen = false;
let sharedJobs: AsyncJobManagerApi | undefined;

async function makeSession(id: string, gated: boolean): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({
		handler: async () => {
			if (gated && !gateOpen) await gate.promise;
			return { content: ["Done"] };
		},
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	sessions.set(id, session);
	byKey.set(session.instanceKey, session);
	return session;
}

async function makeNativeSession(id: string, sessionDir: string, extensionPath?: string): Promise<AgentSession> {
	const authStorage = await AuthStorage.create(":memory:");
	const sessionManager = SessionManager.create(sessionDir, sessionDir);
	const modelRegistry = new ModelRegistry(authStorage);
	let extensionRunner: ExtensionRunner | undefined;
	if (extensionPath) {
		const loaded = await loadExtensions([extensionPath], sessionDir);
		if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
		extensionRunner = new ExtensionRunner(loaded.extensions, loaded.runtime, sessionDir, sessionManager, modelRegistry);
	}
	const session = new AgentSession({
		agent: new Agent({ initialState: { systemPrompt: ["Native lifecycle admission"], tools: [] }, convertToLlm }),
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry,
		extensionRunner,
		agentId: id,
		agentKind: "sub",
		memoryEnabled: false,
		asyncJobManager: sharedJobs,
	});
	sessions.set(id, session);
	byKey.set(session.instanceKey, session);
	return session;
}

function local(id: string): AgentSession {
	const session = sessions.get(id);
	if (!session) throw new Error(`no local session ${id}`);
	return session;
}

const probe: AgentsProbe = {
	threadId: async () => threadName,
	open: async (id, options) => {
		const session = await makeSession(id, options.gated === true);
		const registry = AgentRegistry.global();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			session,
			sessionFile: options.sessionFile ?? null,
			status: "idle",
		});
		registry.syncSessionStatus(id, session);
		if (options.monitored) {
			attachIrcWakeTurnMonitor(session, {
				id,
				agent: { name: id, description: "test", systemPrompt: "test", source: "bundled" },
			});
		}
		return session.instanceKey;
	},
	openNative: async (id, sessionDir, extensionPath) => {
		const session = await makeNativeSession(id, sessionDir, extensionPath);
		const registry = AgentRegistry.global();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			session,
			sessionFile: session.sessionFile ?? null,
			status: "idle",
		});
		registry.syncSessionStatus(id, session);
		return session.instanceKey;
	},
	executeNativeBash: async (id, command) => {
		const result = await local(id).executeBash(command);
		if (result.exitCode !== 0) throw new Error(`Native bash exited ${result.exitCode}: ${result.output}`);
		return result.output;
	},
	appendJournal: async (id, customType) => {
		local(id).sessionManager.appendCustomEntry(customType, { id });
	},
	flushJournal: async id => {
		const manager = local(id).sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		return manager.getPersistenceStatus().journalStamp;
	},
	journalCustomTypes: async id =>
		local(id)
			.sessionManager.getEntries()
			.flatMap(entry => (entry.type === "custom" ? [entry.customType] : [])),
	prompt: async (id, text) => {
		await local(id).prompt(text);
	},
	toolCall: async (key, toolName) => {
		const session = byKey.get(key);
		if (!session) throw new Error(`no session ${key}`);
		const call = { toolCallId: `${key}-${toolName}`, toolName };
		session.agent.emitExternalEvent({ type: "tool_execution_start", ...call, args: {} });
		session.agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: { content: [] } });
	},
	rewriteInterior: async (id, text) => {
		const session = local(id);
		const messages = [...session.messages];
		const interior = messages[1];
		if (messages.length < 3 || interior?.role !== "assistant") throw new Error("need [user, assistant, …] history");
		messages[1] = { ...interior, content: [{ type: "text", text }] };
		session.agent.replaceMessages(messages);
	},
	openGate: async () => {
		gateOpen = true;
		gate.resolve();
		gate = Promise.withResolvers<void>();
	},
	holdControlResponse: async id => {
		if (controlResponseReleases.has(id)) throw new Error(`response already held for ${id}`);
		controlResponseReleases.set(id, local(id).acquireControlResponseHold());
	},
	releaseControlResponse: async id => {
		const release = controlResponseReleases.get(id);
		if (!release) throw new Error(`no held response for ${id}`);
		controlResponseReleases.delete(id);
		release();
	},
	localCustomTypes: async id =>
		local(id).messages.flatMap(message => (message.role === "custom" ? [message.customType] : [])),
	grab: async id => {
		const ref = AgentRegistry.global().get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		grabbed.set(id, ref);
		return ref.generation;
	},
	cas: async (id, status) => {
		const registry = AgentRegistry.global();
		const old = grabbed.get(id);
		if (!old) throw new Error(`nothing grabbed for ${id}`);
		const grabbedOk = registry.setStatus(id, status, old);
		const fresh = registry.get(id);
		const freshOk = fresh ? registry.setStatus(id, status, fresh) : false;
		return { grabbed: grabbedOk, fresh: freshOk, canonical: fresh === registry.get(id) };
	},
	peer: async id => {
		const registry = AgentRegistry.global();
		const session = registry.get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return {
			isPeer: session instanceof PeerAgentSession,
			key: session.instanceKey,
			isStreaming: session.isStreaming,
			messageCount: session.messages.length,
			sessionFile: session.sessionFile,
			canonical: session === registry.get(id)?.session,
			casBySession: registry.setStatus(id, "idle", session),
		};
	},
	peerSubscribe: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		session.subscribe(event => peerSeen.events.push(event.type));
		session.subscribeRunState(state => peerSeen.runStates.push(state));
	},
	peerPrompt: async (id, text) => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return { accepted: await session.prompt(text) };
	},
	peerReserveLifecycleAdmission: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!(session instanceof PeerAgentSession)) throw new Error(`no peer session for ${id}`);
		return session.reserveLifecycleAdmission({ requireIdle: true, requireEmptyQueue: true });
	},
	peerFinishLifecycleAdmission: async (id, token, commit) => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!(session instanceof PeerAgentSession)) throw new Error(`no peer session for ${id}`);
		await session.finishLifecycleAdmission(token, commit);
	},
	peerPendingTaskDetach: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!(session instanceof PeerAgentSession)) throw new Error(`no peer session for ${id}`);
		return session.getPendingTaskDetach();
	},
	peerWaitForTaskDetach: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!(session instanceof PeerAgentSession)) throw new Error(`no peer session for ${id}`);
		await session.waitForTaskDetach();
	},
	peerSeen: async () => ({ events: [...peerSeen.events], runStates: [...peerSeen.runStates] }),
	adopt: async id => {
		const registry = AgentRegistry.global();
		const ref = registry.get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		AgentLifecycleManager.global().adopt(
			id,
			{
				idleTtlMs: 0,
				revive: async () => makeSession(id, false),
			},
			ref,
		);
	},
	adoptNative: async id => {
		const ref = AgentRegistry.global().get(id);
		if (!ref || ref.session !== local(id)) throw new Error(`native adoption changed for ${id}`);
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 }, ref);
	},
	disposed: async key => {
		const session = byKey.get(key);
		if (!session) throw new Error(`no session ${key}`);
		return session.isDisposed;
	},
	manages: async () => AgentLifecycleManager.global().manages(AgentRegistry.global()),
};

function isProbeGlobals(value: unknown): value is AgentsProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "agents-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		sharedJobs = globals.jobs;
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [
	identityThreadService,
	agentsThreadService,
	asyncJobsThreadService,
	probeService,
];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		threadName = message.threadId;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});

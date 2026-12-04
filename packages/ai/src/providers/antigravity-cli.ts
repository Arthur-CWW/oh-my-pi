/**
 * Antigravity CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. Authentication is staged into an isolated
 * agy credential directory; inference always runs through the official CLI.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import * as AIError from "../error";
import type {
	AntigravityCliErrorPayload,
	Context,
	Model,
	ProviderSessionState,
	StreamFunction,
	StreamOptions,
} from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { agyGeminiDir } from "./antigravity-cli/binary";
import {
	agyCredentialKey,
	agyCredentialVersion,
	parseAgyApiKey,
	stageAgyCredentials,
} from "./antigravity-cli/credentials";
import { AgyHost } from "./antigravity-cli/host";
import { AgyCheckpointBudgetError } from "./antigravity-cli/reconcile";
import { StepWriter } from "./antigravity-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: Effort;
}

interface RetainedHost {
	host: AgyHost;
	account: string;
	idle?: NodeJS.Timeout;
}

const implicitSessions = new Map<string, RetainedHost>();
const activeAgyHosts = new WeakMap<Map<string, ProviderSessionState>, { sessionId: string | undefined; key: string }>();
const IDLE_MS = 5 * 60_000;

/** The last admitted account's measurement for this session, never a dormant account's report. */
export function getAntigravityNativeContextTokens(
	sessions: Map<string, ProviderSessionState> | undefined,
	sessionId: string | undefined,
	modelId: string,
): number | undefined {
	if (!sessions) return undefined;
	const active = activeAgyHosts.get(sessions);
	if (!active || active.sessionId !== sessionId) return undefined;
	const host = sessions.get(active.key);
	return host instanceof AgyHost ? host.getNativeContextTokens(modelId) : undefined;
}

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void runStep(model, context, options, writer).catch(async error => {
		if (error instanceof AgyCheckpointBudgetError && !options.signal?.aborted) {
			writer.fail({ id: AIError.create(AIError.Flag.PayloadRejected), status: undefined, stopReason: "error", message: error.message });
			return;
		}
		const upstream = error instanceof RequestError && readAgyUpstreamError(error.data);
		if (upstream && !options.signal?.aborted) {
			writer.output.providerPayload = { type: "antigravityCliError", agyUpstreamError: upstream };
			writer.fail({
				id: upstream._tag === "ContextTooLarge" ? AIError.create(AIError.Flag.ContextOverflow) : upstream.httpStatus,
				status: upstream.httpStatus,
				stopReason: "error",
				message: (error as RequestError).message,
			});
			return;
		}
		writer.fail(
			await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
			}),
		);
	});
	return stream;
};

function readAgyUpstreamError(data: unknown): AntigravityCliErrorPayload["agyUpstreamError"] | undefined {
	if (!data || typeof data !== "object" || !("agyUpstreamError" in data)) return undefined;
	const value = data.agyUpstreamError;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (!("_tag" in value) || typeof value._tag !== "string") return undefined;
	if (!("httpStatus" in value) || typeof value.httpStatus !== "number") return undefined;
	if (!Number.isInteger(value.httpStatus) || value.httpStatus < 300 || value.httpStatus > 599) return undefined;
	return value as AntigravityCliErrorPayload["agyUpstreamError"];
}

async function runStep(
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (!options.apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
	const account = agyCredentialKey(options.apiKey);
	const directory = path.join(agyGeminiDir(), account);
	await stageAgyCredentials(options.apiKey, directory);
	// The client publishes immutable, session-local skills before provider admission.
	// Never reuse a recorded foreign-provider prefix when this protocol is active.
	let providerContext = context;
	let nativeCwd = options.cwd;
	if (process.env.OMP_AGY_GUIDANCE !== "0" && options.sessionId && /^[a-f0-9-]{36}$/i.test(options.sessionId)) {
		const root = path.join(homedir(), ".omp", "agy-guidance", options.sessionId, "native-skills");
		let revision: string | undefined;
		try { revision = readFileSync(path.join(root, "current"), "utf8").trim(); }
		catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
		if (revision !== undefined) {
			if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error("Invalid native skills revision");
			nativeCwd = path.join(root, revision);
			if (readFileSync(path.join(nativeCwd, ".native-skills"), "utf8") !== "1\n") throw new Error("Invalid native skills marker");
			const brief = readFileSync(path.join(nativeCwd, "brief.txt"), "utf8");
			if (!brief.trim() || Buffer.byteLength(brief) > 4096) throw new Error("Invalid native skills brief");
			providerContext = { ...context, systemPrompt: [brief] };
		}
	}
	const stepOptions = {
		sessionFile:
			typeof options.providerOptions?.sessionFile === "string" ? options.providerOptions.sessionFile : undefined,
		cwd: nativeCwd,
		accountKey: account,
		reasoning: options.reasoning,
		signal: options.signal,
		credentialVersion: agyCredentialVersion(options.apiKey),
		credentialExpiresAt: parseAgyApiKey(options.apiKey).expires,
		onCancelledPrompt: options.onAntigravityCliCancelledPrompt,
	};
	const sessions = options.providerSessionState;
	const key = `antigravity-acp:${account}:${options.sessionId ?? "default"}`;
	if (sessions) {
		const existing = sessions.get(key);
		const host = existing instanceof AgyHost ? existing : new AgyHost(directory);
		if (host !== existing) sessions.set(key, host);
		if (activeAgyHosts.get(sessions)?.key !== key) activeAgyHosts.set(sessions, { sessionId: options.sessionId, key });
		await host.step(model, providerContext, stepOptions, writer);
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the
	// host; otherwise the native conversation recorded on the last assistant
	// step identifies the parked turn. This never requires a caller-visible key.
	const latest = context.messages.findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? key : undefined;
	if (!implicitKey && payload?.type === "antigravityCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.account === account && entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `${account}:request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	clearTimeout(retained?.idle);
	const host = retained?.host ?? new AgyHost(directory);
	const entry = retained ?? { host, account };
	// Register before publishing any terminal event: callers can immediately
	// start the next stream when toolUse resolves, before our finally runs.
	implicitSessions.set(implicitKey, entry);
	try {
		await host.step(model, providerContext, stepOptions, writer);
	} finally {
		if (host.hasPendingTurn || options.sessionId) {
			retireWhenIdle(implicitKey, entry);
		} else {
			implicitSessions.delete(implicitKey);
			await host.dispose();
		}
	}
}

function retireWhenIdle(key: string, entry: RetainedHost): void {
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		if (entry.host.hasPendingTurn) {
			retireWhenIdle(key, entry);
			return;
		}
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}

/**
 * Minimal HTTP client for the Anthropic Messages API.
 *
 * pi-ai builds every request header itself (`buildAnthropicHeaders`), serializes
 * the body itself (`buildParams`), and parses SSE frames itself
 * (`iterateAnthropicEvents`), so the only `@anthropic-ai/sdk` surface this
 * package ever exercised was URL assembly, auth-header injection, bounded
 * retries, the pre-response timeout, and HTTP-error-to-status mapping. This
 * module implements exactly that surface and nothing else.
 *
 * Behavioral contract (kept compatible with the SDK so downstream error
 * classification keeps working):
 * - Non-2xx responses throw {@link AnthropicApiError} whose `status` property
 *   carries the HTTP status and whose message is `"<status> <body>"`.
 * - Pre-response timeouts throw {@link AnthropicConnectionTimeoutError}
 *   ("Request timed out.").
 * - Caller aborts throw an `Error` with message "Request was aborted.".
 * - Retries: connection errors and 408/409/429/5xx (or `x-should-retry: true`)
 *   are retried up to `maxRetries` times, honoring `retry-after-ms` /
 *   `retry-after`, otherwise exponential backoff (0.5s * 2^n, capped at 8s,
 *   with up to 25% jitter).
 */
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { scheduler } from "node:timers/promises";
import * as AIError from "../error";
import { AnthropicApiError, AnthropicConnectionError, AnthropicConnectionTimeoutError } from "../error";

export { AnthropicApiError, AnthropicConnectionError, AnthropicConnectionTimeoutError };

import type { FetchImpl } from "../types";
import { getShouldRetryFromHeaders } from "../utils/retry-after";
import type { MessageCreateParams } from "./anthropic-wire";

/** Default pre-response timeout, matching the SDK's 10-minute default. */
const DEFAULT_TIMEOUT_MS = 600_000;
/** Default retry budget, matching the SDK's default. */
const DEFAULT_MAX_RETRIES = 2;
/** Endpoint every request targets when the caller supplies no `baseURL`. */
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const INITIAL_RETRY_DELAY_S = 0.5;
const MAX_RETRY_DELAY_S = 8;

/** Per-request options accepted by {@link AnthropicMessages.create}. */
export interface AnthropicRequestOptions {
	signal?: AbortSignal;
	/** Pre-response timeout in milliseconds. */
	timeout?: number;
	/** Per-request retry budget override. */
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a server-directed retry. If the
	 * server's `retry-after` hint exceeds this value, the retry is declined and
	 * the original error is surfaced. Non-positive values disable the cap. Defaults to 60000.
	 */
	maxRetryDelayMs?: number;
	/** Per-request headers merged after client defaults. */
	headers?: Record<string, string>;
	/** Local dispatch guard; deliberately outside the transport retry catch. */
	onRequestSnapshot?: (
		body: string,
		headers: Readonly<Record<string, string>>,
		requestId: string,
		transport: Readonly<{ contentEncoding: "identity" | "gzip"; bodySha256: string; bodyBytes: number }>,
	) => void | Promise<void>;
	/** Called only for the accepted HTTP response, never for a rejected attempt. */
	onAcceptedRequest?: (requestId: string) => void;
}

/**
 * Extra `RequestInit` fields merged into every fetch call. Bun extends
 * `RequestInit` with a `tls` option used for the Claude Code TLS profile and
 * Foundry mTLS. Core request fields (`method`, `headers`, `body`, `signal`)
 * are owned by the client and cannot be overridden from here — the timeout
 * controller's signal in particular must always win.
 */
export type AnthropicFetchOptions = RequestInit & {
	tls?: {
		rejectUnauthorized?: boolean;
		serverName?: string;
		ciphers?: string;
		ca?: string | string[];
		cert?: string;
		key?: string;
	};
	/** Bun extension: see {@link FetchWithRetryOptions.timeout} — `false` disables Bun's native fetch TTFT timeout (issue #2422). */
	timeout?: number | false;
};

export interface AnthropicClientOptions {
	/** Sent as `X-Api-Key` unless the header is already present in `defaultHeaders`. */
	apiKey?: string | null;
	/** Sent as `Authorization: Bearer <token>` unless the header is already present in `defaultHeaders`. */
	authToken?: string | null;
	baseURL?: string | null;
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a server-directed retry. If the
	 * server's `retry-after` hint exceeds this value, the retry is declined and
	 * the original error is surfaced. Non-positive values disable the cap. Defaults to 60000.
	 */
	maxRetryDelayMs?: number;
	/** Pre-response timeout in milliseconds. Defaults to 10 minutes. */
	timeout?: number;
	defaultHeaders?: Record<string, string>;
	fetch?: FetchImpl;
	/** Rebuild the same native middleware with an awaited observer below all content transforms. */
	fetchWithRequestObserver?: (observe: (init: RequestInit | undefined) => Promise<void>) => FetchImpl;
	fetchOptions?: AnthropicFetchOptions;
}

/** Decode and attest actual native transport bytes without parsing or reserializing JSON. */
export function getAnthropicRequestBodySnapshot(init: RequestInit | undefined) {
	const headers = new Headers(init?.headers);
	const encoding = headers.get("content-encoding")?.trim().toLowerCase() ?? "identity";
	if (encoding !== "identity" && encoding !== "gzip") throw new Error("Unsupported Anthropic snapshot encoding");
	const raw = init?.body;
	const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
	if (!(bytes instanceof Uint8Array)) throw new Error("Unsupported Anthropic snapshot body");
	const body = new TextDecoder("utf-8", { fatal: true }).decode(encoding === "gzip" ? gunzipSync(bytes) : bytes);
	return {
		body,
		headers: Object.freeze(Object.fromEntries(headers.entries())),
		transport: Object.freeze({
			contentEncoding: encoding,
			bodySha256: createHash("sha256").update(bytes).digest("hex"),
			bodyBytes: bytes.byteLength,
		}),
	};
}

function createAbortError(): Error {
	return new AIError.AbortError("Request was aborted.");
}

/** `x-should-retry` override, then 408/409/429/5xx. */
function shouldRetryResponse(response: Response): boolean {
	const verdict = getShouldRetryFromHeaders(response.headers);
	if (verdict !== undefined) return verdict;
	const status = response.status;
	// Canonical transient set (408/429/5xx) plus 409, which Anthropic's client
	// also retries.
	return AIError.isTransientStatus(status) || status === 409;
}

/** Server-suggested delay (`retry-after-ms`, then `retry-after` seconds or HTTP date). */
export function retryDelayFromHeaders(headers: Pick<Headers, "get"> | undefined): number | undefined {
	if (!headers) return undefined;
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs) {
		const ms = Number.parseFloat(retryAfterMs);
		if (Number.isFinite(ms) && ms >= 0) return ms;
	}
	const retryAfter = headers.get("retry-after");
	if (retryAfter) {
		const seconds = Number.parseFloat(retryAfter);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
		const dateMs = Date.parse(retryAfter) - Date.now();
		if (Number.isFinite(dateMs) && dateMs >= 0) return dateMs;
	}
	return undefined;
}

export function calculateAnthropicRetryDelayMs(attempt: number): number {
	const sleepSeconds = Math.min(INITIAL_RETRY_DELAY_S * 2 ** attempt, MAX_RETRY_DELAY_S);
	const jitter = 1 - Math.random() * 0.25;
	return sleepSeconds * jitter * 1000;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, lowerName: string): boolean {
	for (const key in headers) {
		if (key.toLowerCase() === lowerName) return true;
	}
	return false;
}

/**
 * Lazy in-flight request handle. The HTTP request starts on the first
 * `asResponse()` call; subsequent calls return the same promise.
 *
 * Shape-compatible with the SDK's `APIPromise.asResponse()` so
 * `getAnthropicStreamResponse` treats internal and injected clients uniformly.
 */
export class AnthropicApiRequest {
	#start: () => Promise<Response>;
	#response: Promise<Response> | undefined;

	constructor(start: () => Promise<Response>) {
		this.#start = start;
	}

	asResponse(): Promise<Response> {
		this.#response ??= this.#start();
		return this.#response;
	}
}

/**
 * `messages` resource. `create` lives on the prototype so tests can intercept
 * every outgoing request with `vi.spyOn(AnthropicMessages.prototype, "create")`.
 */
export class AnthropicMessages {
	#client: AnthropicMessagesClient;
	#path: string;

	constructor(client: AnthropicMessagesClient, path: string) {
		this.#client = client;
		this.#path = path;
	}

	create(params: MessageCreateParams, options?: AnthropicRequestOptions): AnthropicApiRequest {
		return this.#client.request(this.#path, params, options);
	}
}

/**
 * Structural interface satisfied by both {@link AnthropicMessagesClient} and
 * SDK-style clients (e.g. `AnthropicVertex`), so callers can inject an
 * alternative Messages-API client via `AnthropicOptions.client`.
 */
export interface AnthropicMessagesClientLike {
	messages: { create(params: MessageCreateParams, options?: AnthropicRequestOptions): unknown };
	beta?: { messages: { create(params: MessageCreateParams, options?: AnthropicRequestOptions): unknown } };
	/**
	 * Endpoint the client targets, when it exposes one. SDK-style clients
	 * (`Anthropic`, `AnthropicVertex`) and {@link AnthropicMessagesClient}
	 * publish it; a client that exposes none keeps its transport opaque, and the
	 * provider must not assume the model's own routing on its behalf.
	 */
	baseURL?: string;
}

export class AnthropicMessagesClient implements AnthropicMessagesClientLike {
	readonly messages: AnthropicMessages;
	readonly beta: { readonly messages: AnthropicMessages };
	#http: AnthropicHttpClient;
	/** Endpoint shared with the HTTP transport. */
	get baseURL(): string {
		return this.#http.baseURL;
	}

	constructor(options: AnthropicClientOptions) {
		this.#http = new AnthropicHttpClient(options);
		this.messages = new AnthropicMessages(this, "/v1/messages");
		this.beta = { messages: new AnthropicMessages(this, "/v1/messages?beta=true") };
	}

	request(path: string, params: MessageCreateParams, options?: AnthropicRequestOptions): AnthropicApiRequest {
		return new AnthropicApiRequest(() => this.#http.request("POST", path, params, options));
	}
}

/** Shared Anthropic HTTP transport for Messages and resource APIs. */
export class AnthropicHttpClient {
	#options: AnthropicClientOptions;
	readonly baseURL: string;

	constructor(options: AnthropicClientOptions) {
		this.#options = options;
		this.baseURL = options.baseURL ?? DEFAULT_BASE_URL;
	}

	#buildHeaders(requestHeaders?: Record<string, string>): Record<string, string> {
		const opts = this.#options;
		const defaults = opts.defaultHeaders ?? {};
		const headers: Record<string, string> = {};
		if (opts.apiKey != null && !hasHeaderCaseInsensitive(defaults, "x-api-key")) {
			headers["X-Api-Key"] = opts.apiKey;
		}
		if (opts.authToken != null && !hasHeaderCaseInsensitive(defaults, "authorization")) {
			headers.Authorization = `Bearer ${opts.authToken}`;
		}
		Object.assign(headers, defaults);
		if (requestHeaders) {
			for (const key in requestHeaders) {
				for (const existing in headers) {
					if (existing !== key && existing.toLowerCase() === key.toLowerCase()) delete headers[existing];
				}
				headers[key] = requestHeaders[key];
			}
		}
		return headers;
	}

	async request(
		method: "GET" | "POST",
		path: string,
		params?: unknown,
		options?: AnthropicRequestOptions,
	): Promise<Response> {
		const opts = this.#options;
		const fetchFn: FetchImpl = opts.fetch ?? fetch;
		const callerSignal = options?.signal;
		const timeoutMs = options?.timeout ?? opts.timeout ?? DEFAULT_TIMEOUT_MS;
		const maxRetries = Math.max(0, options?.maxRetries ?? opts.maxRetries ?? DEFAULT_MAX_RETRIES);
		const maxRetryDelayMs = options?.maxRetryDelayMs ?? opts.maxRetryDelayMs ?? 60_000;
		const url = `${this.baseURL}${path}`;
		const headers = Object.fromEntries(new Headers(this.#buildHeaders(options?.headers)).entries());
		const body = params === undefined ? undefined : JSON.stringify(params);

		for (let attempt = 0; ; attempt++) {
			if (callerSignal?.aborted) throw createAbortError();
			const requestId = randomUUID();
			let snapshotFailed = false;
			const observe = async (init: RequestInit | undefined): Promise<void> => {
				try {
					const snapshot = getAnthropicRequestBodySnapshot(init);
					await options?.onRequestSnapshot?.(snapshot.body, snapshot.headers, requestId, snapshot.transport);
					callerSignal?.throwIfAborted();
					init?.signal?.throwIfAborted();
				} catch (error) {
					snapshotFailed = true;
					throw error;
				}
			};
			const observedFetch: FetchImpl =
				options?.onRequestSnapshot && body !== undefined
					? (opts.fetchWithRequestObserver?.(observe) ??
						(async (input, init) => {
							await observe(init);
							return fetchFn(input, init);
						}))
					: fetchFn;

			let response: Response;
			try {
				response = await this.#fetchOnce(observedFetch, url, method, headers, body, timeoutMs, callerSignal);
			} catch (error) {
				if (snapshotFailed) throw error;
				if (callerSignal?.aborted) throw createAbortError();
				if (attempt < maxRetries) {
					await this.#backoff(attempt, undefined, callerSignal);
					continue;
				}
				if (error instanceof AIError.AnthropicConnectionTimeoutError) throw error;
				throw new AIError.AnthropicConnectionError(error, url);
			}

			if (response.ok) {
				options?.onAcceptedRequest?.(requestId);
				return response;
			}

			if (attempt < maxRetries && shouldRetryResponse(response)) {
				// Bound the server-directed wait: an over-cap `retry-after` declines
				// the retry and surfaces the original error (status/body/headers
				// intact) so higher-level recovery can run. A non-positive cap disables enforcement.
				// Checked before draining the body so `fromResponse` can still read it.
				const headerDelayMs = retryDelayFromHeaders(response.headers);
				if (headerDelayMs !== undefined && maxRetryDelayMs > 0 && headerDelayMs > maxRetryDelayMs) {
					throw await AIError.AnthropicApiError.fromResponse(response, callerSignal);
				}
				await response.body?.cancel().catch(() => {});
				await this.#backoff(attempt, response.headers, callerSignal);
				continue;
			}

			throw await AIError.AnthropicApiError.fromResponse(response, callerSignal);
		}
	}

	async #fetchOnce(
		fetchFn: FetchImpl,
		url: string,
		method: "GET" | "POST",
		headers: Record<string, string>,
		body: string | undefined,
		timeoutMs: number,
		callerSignal: AbortSignal | undefined,
	): Promise<Response> {
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, timeoutMs);
		const onAbort = () => controller.abort();
		callerSignal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await fetchFn(url, {
				...this.#options.fetchOptions,
				method,
				headers,
				body,
				signal: controller.signal,
			});
		} catch (error) {
			if (timedOut && !callerSignal?.aborted) throw new AIError.AnthropicConnectionTimeoutError();
			throw error;
		} finally {
			clearTimeout(timer);
			callerSignal?.removeEventListener("abort", onAbort);
		}
	}

	async #backoff(
		attempt: number,
		responseHeaders: Headers | undefined,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const delayMs = retryDelayFromHeaders(responseHeaders) ?? calculateAnthropicRetryDelayMs(attempt);
		try {
			await scheduler.wait(delayMs, { signal });
		} catch {
			throw createAbortError();
		}
	}
}

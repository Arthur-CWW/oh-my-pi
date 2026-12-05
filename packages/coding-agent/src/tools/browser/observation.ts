import type { EvalPreludeContext } from "../../eval/preludes";
import type { ToolSession } from "../index";
import { getTab, listTabs } from "./tab-supervisor";

/** Exact native managed page; neither URL/title heuristics nor a new browser connection. */
export interface BrowserObservedSurface {
	name: string;
	endpoint: string;
	targetId: string;
}
export interface BrowserInvocationObservation<T = unknown> {
	version: 1;
	parameters: unknown;
	toolCallId?: string;
	/** Actual acquired endpoint, before page adoption, recycling or navigation. */
	openingEndpoint?: string;
	/** Source-incarnation fields from the invoking ToolSession, never an ambient extension callback. */
	owner: {
		sessionId: string | null;
		agentId: string | null;
		sessionFile: string | null;
		kernelOwnerId: string | null;
	};
	/** Before dispatch this returns the existing page; after open it returns the actual acquired page. */
	surfaces(): BrowserObservedSurface[];
	/** Register synchronously during browser:invocation. The interceptor is awaited after native approval. */
	intercept(callback: (execute: () => Promise<T>) => Promise<T>): void;
}

/** Eval JS, Python and aliased handles all reach this host boundary after the prelude approval gate. */
export async function observeBrowserInvocation<T>(
	session: ToolSession,
	parameters: unknown,
	context: Pick<EvalPreludeContext, "signal"> & Partial<Pick<EvalPreludeContext, "toolCallId">>,
	execute: () => Promise<T>,
	openingEndpoint?: string,
): Promise<T> {
	const input =
		typeof parameters === "object" && parameters !== null && !Array.isArray(parameters)
			? (parameters as Record<string, unknown>)
			: undefined;
	const interceptors: Array<(execute: () => Promise<T>) => Promise<T>> = [];
	let registering = true;
	const observation: BrowserInvocationObservation<T> = {
		version: 1,
		parameters,
		toolCallId: context.toolCallId,
		openingEndpoint,
		owner: {
			sessionId: session.getSessionId?.() ?? null,
			agentId: session.getAgentId?.() ?? null,
			sessionFile: session.getSessionFile(),
			kernelOwnerId: session.getEvalKernelOwnerId?.() ?? null,
		},
		surfaces() {
			if (!input || input.action === "tabs" || input.action === "targets") return [];
			const owner = session.getEvalKernelOwnerId?.() ?? undefined;
			const names =
				input.action === "close" && input.all === true
					? listTabs()
							.map(tab => tab.name)
							.filter(name => !owner || getTab(name)?.ownerSessionId === owner)
					: [typeof input.name === "string" ? input.name : "main"];
			const surfaces: BrowserObservedSurface[] = [];
			for (const name of names) {
				const tab = getTab(name);
				if (tab?.backend !== "worker" || tab.state !== "alive") continue;
				const endpoint = tab.browser.cdpUrl ?? tab.browser.browser.wsEndpoint();
				if (endpoint) surfaces.push({ name, endpoint, targetId: tab.targetId });
			}
			return surfaces;
		},
		intercept(callback) {
			if (!registering) throw new Error("Browser interceptors must register synchronously");
			if (interceptors.length >= 32) throw new Error("Browser interceptor capacity reached");
			interceptors.push(callback);
		},
	};
	// EventBus.on calls the listener synchronously up to its first await. Only registration
	// happens in that callback: admission failures belong to the awaited interceptor below,
	// never to EventBus's fire-and-forget error logger.
	try {
		session.eventBus?.emit("browser:invocation", observation);
	} finally {
		registering = false;
	}
	let invoked = false;
	let dispatch = () => {
		context.signal?.throwIfAborted();
		if (invoked) throw new Error("Native browser invocation was already dispatched");
		invoked = true;
		return execute();
	};
	for (const interceptor of interceptors.reverse()) {
		const next = dispatch;
		let entered = false;
		dispatch = () => {
			context.signal?.throwIfAborted();
			if (entered) throw new Error("Browser interceptor was already dispatched");
			entered = true;
			return interceptor(next);
		};
	}
	return dispatch();
}

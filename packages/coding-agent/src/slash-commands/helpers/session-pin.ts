import { BorderedLoader } from "@oh-my-pi/pi-tui/overlays/bordered-loader";
import type { SessionPinAccount } from "@oh-my-pi/pi-tui/overlays/session-account-selector";
import { theme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext } from "../../modes/types";
import type { AgentSession } from "../../session/agent-session";
import type { OAuthAccountSummary } from "../../session/auth-storage";
import { formatActiveAccountLabel } from "./active-oauth-account";
import { errorMessage } from "./parse";
import { oneLine } from "./reset-usage";

type SessionPinOutcome = { status: "pinned" | "kept" | "unavailable"; message: string };

type SessionPinTarget = {
	provider: string;
	providerName: string;
	accounts: readonly SessionPinAccount[];
	account: SessionPinAccount;
};

/** Validate the exact account before committing affinity. Providers without a hook pin synchronously. */
export function pinSessionAccount(
	session: AgentSession,
	{ provider, providerName, accounts, account }: SessionPinTarget,
	signal?: AbortSignal,
): SessionPinOutcome | Promise<SessionPinOutcome> {
	const model = session.model;
	const canPin = model?.provider === provider && !session.isStreaming && !session.isDisposed;
	const pin = (): SessionPinOutcome => {
		if (!canPin || !session.pinCurrentProviderOAuthAccount(account.credentialId)) {
			return { status: "unavailable", message: `${account.label} is no longer available to pin.` };
		}
		return { status: "pinned", message: `Pinned ${account.label} to this session for ${providerName}.` };
	};
	const sessionId = session.sessionId;
	const check = canPin ? session.checkCurrentProviderOAuthAccount(account.credentialId, signal) : undefined;
	if (!check) return pin();

	const kept = (reason: string): SessionPinOutcome => {
		const previous = accounts.find(account => account.active)?.label ?? "automatic account selection";
		return { status: "kept", message: oneLine(`Kept ${previous}: ${reason.trim() || "Account validation failed."}`) };
	};
	return check.then(
		reason => {
			if (reason !== undefined) return kept(reason);
			if (signal?.aborted) return kept(errorMessage(signal.reason));
			if (session.isDisposed || session.sessionId !== sessionId || session.model !== model) {
				return kept("The session or model changed while checking the account.");
			}
			return pin();
		},
		error => kept(errorMessage(error)),
	);
}

/** Give both TUI pin entry points an Escape-cancellable wait, only when the provider has a hook. */
export async function pinSessionAccountTui(
	ctx: InteractiveModeContext,
	session: AgentSession,
	target: SessionPinTarget,
): Promise<SessionPinOutcome> {
	const abort = new AbortController();
	const result = pinSessionAccount(session, target, abort.signal);
	if (!(result instanceof Promise)) return result;

	const loader = new BorderedLoader(ctx.ui, theme, "Checking provider account…");
	loader.onAbort = () => abort.abort(new Error("Account check cancelled."));
	const overlay = ctx.ui.showOverlay(loader, { anchor: "center", width: "80%" });
	try {
		return await result;
	} finally {
		overlay.hide();
		loader.dispose();
	}
}

/** Add stable user-facing labels to provider account summaries. */
export function toSessionPinAccounts(accounts: readonly OAuthAccountSummary[]): SessionPinAccount[] {
	return accounts.map(account => {
		const enterpriseUrl = account.enterpriseUrl?.trim();
		return {
			...account,
			label: (formatActiveAccountLabel(account) ?? enterpriseUrl) || `OAuth credential #${account.credentialId}`,
		};
	});
}

/** Match a `/session pin` selector by 1-based position or exact account identity. */
export function matchSessionPinAccounts(accounts: readonly SessionPinAccount[], selector: string): SessionPinAccount[] {
	const wanted = selector.trim().toLowerCase();
	if (!wanted) return [];
	if (wanted === "active") return accounts.filter(account => account.active);

	if (/^\d+$/.test(wanted)) {
		const position = Number(wanted) - 1;
		const positioned = accounts.find(account => account.position === position);
		if (positioned) return [positioned];
	}

	return accounts.filter(account =>
		[
			account.label,
			account.email,
			account.accountId,
			account.projectId,
			account.enterpriseUrl,
			account.orgId,
			account.orgName,
			`OAuth credential #${account.credentialId}`,
		].some(value => value?.trim().toLowerCase() === wanted),
	);
}

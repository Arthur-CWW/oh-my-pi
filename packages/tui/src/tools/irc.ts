/** Peer-message types and roster constants shared by messaging, `wait`, and child prompts. */

/** Maximum live peer rows embedded in child prompts. */
export const DEFAULT_PEER_ROSTER_LIMIT = 32;

/** Presentation-only sender identities; never used for addressing or model text. */
export interface IrcSenderLink {
	label: string;
	href: string;
}

/** Read untrusted persisted presentation metadata without touching routing fields. */
export function readIrcSenderLinks(value: unknown): IrcSenderLink[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const links: IrcSenderLink[] = [];
	for (const entry of value) {
		if (
			!entry ||
			typeof entry !== "object" ||
			typeof entry.label !== "string" ||
			!entry.label.trim() ||
			typeof entry.href !== "string" ||
			!entry.href.startsWith("arthur://tern/session/") ||
			entry.href.length === "arthur://tern/session/".length ||
			/[\x00-\x1f\x7f]/.test(entry.label + entry.href)
		)
			return undefined;
		links.push({ label: entry.label, href: entry.href });
	}
	return links;
}

/** Serializable peer message retained in coordination result snapshots. */
export interface IrcMessage {
	id: string;
	/** Sender agent id. */
	from: string;
	/** Display-only links, separate from the routing sender and model-facing body. */
	senderLinks?: IrcSenderLink[];
	/** Recipient agent id (resolved; "all" is expanded by the tool, not stored). */
	to: string;
	body: string;
	ts: number;
	/** Message id being answered. */
	replyTo?: string;
	/**
	 * Automated wake-turn relay of a woken subagent's stop output (task executor
	 * `relayWakeTurnOutput`). Relays are answers, never wake sources: the
	 * recipient's own wake-turn relay must skip them or two idle peers
	 * ping-pong forever.
	 */
	wakeRelay?: boolean;
	/**
	 * One leg of an `all` broadcast. Like relays, broadcasts never draw an
	 * automatic wake-turn reply: every woken idle peer would otherwise answer
	 * the broadcaster, mostly to say the message was not for it.
	 */
	broadcast?: boolean;
	/**
	 * Interim acknowledgement or progress on something the recipient asked
	 * (`agent://<id>?progress`): it neither answers that request nor asks one,
	 * so the recipient's `wait` keeps waiting for the actual reply.
	 */
	progress?: boolean;
}

/** Delivery outcome for one peer recipient. */
export interface IrcDeliveryReceipt {
	to: string;
	outcome: "injected" | "woken" | "revived" | "failed";
	error?: string;
}
/** Status ordering for peer rosters in child prompts. */
export const LIST_STATUS_ORDER: Record<string, number> = { running: 0, idle: 1, parked: 2 };

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import { resolveRecipient } from "../internal-urls/agent-protocol";
import { IrcBus } from "../irc/bus";
import { executeSend, isIrcEnabled } from "../irc/messaging";
import type { ToolSession } from ".";

const ircSchema = type({
	to: type("string").describe("Exact recipient peer agent id (from `# IRC Peers` or `Main`)"),
	message: type("string").describe("Concise message to deliver to the peer"),
	"progress?": type("boolean").describe("Set true for interim progress notes that do not settle a reply wait"),
	"+": "delete",
});

export type IrcToolParams = typeof ircSchema.infer;

/**
 * Read-only peer coordination tool for forked subagents: delivers messages over
 * OMP's `IrcBus` without granting filesystem or state write capabilities.
 */
export class IrcTool implements AgentTool<typeof ircSchema, CoordinationDetails> {
	readonly name = "irc";
	readonly approval = "read" as const;
	readonly label = "IRC";
	readonly summary = "Message a peer subagent or parent over IRC";
	readonly description =
		"Send a direct peer message to another live agent (for example a forked sibling or `Main`) over OMP's IRC bus. Never modifies files or workspace state.";
	readonly parameters = ircSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: IrcToolParams): Promise<AgentToolResult<CoordinationDetails>> {
		const registry = this.session.agentRegistry;
		const senderId = this.session.getAgentId?.();
		if (
			!registry ||
			!senderId ||
			this.session.enableIrc === false ||
			!isIrcEnabled(this.session.settings, this.session.taskDepth ?? 0)
		) {
			return {
				content: [{ type: "text", text: "Peer messaging is unavailable in this session." }],
				details: { op: "send", from: senderId ?? "" },
				isError: true,
			};
		}
		const rawTo = params.to.trim().replace(/^agent:\/\//i, "");
		const message = params.message;
		if (!rawTo) {
			return {
				content: [{ type: "text", text: "A recipient agent id is required." }],
				details: { op: "send", from: senderId },
				isError: true,
			};
		}
		if (!message.trim()) {
			return {
				content: [{ type: "text", text: "A non-empty message is required." }],
				details: { op: "send", from: senderId, to: rawTo },
				isError: true,
			};
		}
		const allowedRecipients = this.session.forkAllowedIrcRecipients;
		if (allowedRecipients !== undefined) {
			if (rawTo.toLowerCase() === "all" || rawTo.includes("/") || rawTo.includes(":")) {
				return {
					content: [
						{
							type: "text",
							text: `Cannot message "${rawTo}": forked read-only subagents may only message siblings in the same fork batch or their spawning parent.`,
						},
					],
					details: { op: "send", from: senderId, to: rawTo },
					isError: true,
				};
			}
		}
		const to = resolveRecipient(registry, senderId, rawTo);
		if (allowedRecipients !== undefined && (to === senderId || !allowedRecipients.has(to))) {
			return {
				content: [
					{
						type: "text",
						text: `Cannot message "${rawTo}": forked read-only subagents may only message siblings in the same fork batch or their spawning parent.`,
					},
				],
				details: { op: "send", from: senderId, to },
				isError: true,
			};
		}
		const progress = params.progress === true;
		const recipient = registry.get(to);
		if (allowedRecipients !== undefined) {
			// Forked children bind startup parking strictly to the exact fork batch's
			// still-pending sibling spawns (never parking for already-settled siblings
			// or arbitrary unattached registry entries).
			if (recipient?.session) {
				return executeSend(
					{ registry, senderId, sessionFileHint: this.session.getSessionFile?.() },
					{ to, message, progress },
				);
			}
			const siblingState = this.session.forkSiblingLifecycle?.getState(to);
			const isPendingForkSibling =
				siblingState === "pending" ||
				(siblingState === undefined &&
					((recipient !== undefined && !recipient.session && recipient.status === "running") ||
						(!recipient && this.session.forkSiblingIds?.has(to) === true)));
			if (isPendingForkSibling) {
				IrcBus.global().park({ from: senderId, to, body: message, ...(progress ? { progress: true } : {}) });
				return {
					content: [{ type: "text", text: `Queued for ${to} (not started yet; delivered when it starts).` }],
					details: { op: "send", from: senderId, to },
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `Cannot message "${rawTo}": sibling is not running or has already terminated without attaching.`,
					},
				],
				details: { op: "send", from: senderId, to },
				isError: true,
			};
		}
		const startingJob =
			recipient?.session || (recipient && recipient.status !== "running")
				? undefined
				: this.session.asyncJobManager?.getJob(to);
		const isStartingSibling =
			(startingJob?.agentId === to && startingJob.status === "running") ||
			(recipient !== undefined && !recipient.session && recipient.status === "running") ||
			(!recipient && this.session.forkSiblingIds?.has(to) === true);
		if (isStartingSibling) {
			IrcBus.global().park({ from: senderId, to, body: message, ...(progress ? { progress: true } : {}) });
			return {
				content: [{ type: "text", text: `Queued for ${to} (not started yet; delivered when it starts).` }],
				details: { op: "send", from: senderId, to },
			};
		}
		return executeSend(
			{ registry, senderId, sessionFileHint: this.session.getSessionFile?.() },
			{ to, message, progress },
		);
	}
}

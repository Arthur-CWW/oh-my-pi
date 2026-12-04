import type { IrcSenderLink } from "@oh-my-pi/pi-tui/tools/irc";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";

/** Capture the known process-local root namespace before the record becomes historical. */
export function localIrcSenderLinks(
	from: string,
	registry: AgentRegistryApi = AgentRegistry.global(),
): IrcSenderLink[] | undefined {
	if (!registry.get(from)) return undefined;
	// A child's own journal ID is not its root namespace. Only the registered
	// main session supplies the authoritative root; never resolve a displayed Main.
	const main = registry.get(MAIN_AGENT_ID);
	if (main?.kind !== "main") return undefined;
	const root = main.session?.sessionManager.getSessionId();
	if (!root) return undefined;
	const reference = from === MAIN_AGENT_ID ? root : `${root}.${from}`;
	return [{ label: from, href: `arthur://tern/session/${encodeURIComponent(reference)}` }];
}

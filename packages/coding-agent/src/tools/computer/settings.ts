import { register, type ScopeLike } from "../../config/registry";

export const cfgComputerRemoteHost = register({
	id: "computer.remoteHost",
	type: "string",
	default: "",
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Remote Host",
		description:
			"Opt-in SSH host alias for a Mac desktop; empty uses this host. Foreground confirmation stays on the Mac.",
	},
});

export const cfgComputerRemoteCommand = register({
	id: "computer.remoteCommand",
	type: "array",
	default: ["omp"],
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Remote Command",
		description:
			"Remote executable and arguments (not shell syntax); the hidden stdio helper selector is appended automatically.",
	},
});

export const cfgComputerRemoteSocket = register({
	id: "computer.remoteSocket",
	type: "string",
	default: "",
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Remote Socket",
		description:
			"Private Unix socket served by a GUI-launched satellite (OMP Mac Bridge). With a remote host, SSH transports bytes only; without one, this host connects directly so macOS grants belong to the satellite's app. Empty with a remote host starts the helper directly under SSH.",
	},
});

/** Human label for the configured backend; empty for the in-process local worker. */
export function computerBackendLabel(scope: ScopeLike): string {
	const host = cfgComputerRemoteHost.get(scope).trim();
	if (host) return `SSH ${host}`;
	const socket = cfgComputerRemoteSocket.get(scope).trim();
	return socket ? `satellite ${socket}` : "";
}

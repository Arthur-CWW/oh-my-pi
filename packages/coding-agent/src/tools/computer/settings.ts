import { register } from "../../config/registry";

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
			"Mac-local private Unix socket served from the GUI user's lineage; SSH transports bytes only. Empty starts the helper directly under SSH.",
	},
});

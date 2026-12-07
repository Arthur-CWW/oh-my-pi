import { ptree } from "@oh-my-pi/pi-utils";
import type { TernPane } from "../../tools/browser/tern/kind";
import type { TerminalLaunchCliRunner, TerminalLaunchPlacement } from "./types";

const TERN_FORK_TIMEOUT_MS = 10_000;

export const runTernCli: TerminalLaunchCliRunner = async (argv, cwd, env) => {
	const result = await ptree.exec([...argv], { cwd, env, allowNonZero: true, timeout: TERN_FORK_TIMEOUT_MS });
	return { stdout: result.stdout, exitCode: result.exitCode };
};

/** Launch OMP's own fork argv instead of asking Tern to reconstruct it from shell history. */
export async function launchTernFork(
	tern: TernPane,
	placement: TerminalLaunchPlacement,
	command: readonly string[],
	cwd: string,
	environment: NodeJS.ProcessEnv,
	runCli: TerminalLaunchCliRunner,
): Promise<void> {
	const exe = environment.TERN_EXE || "tern";
	const env = { ...environment, TERN_DAEMON_SOCKET: tern.socketPath };
	const run = async (args: readonly string[]): Promise<string> => {
		const result = await runCli([exe, ...args], cwd, env);
		if (result.exitCode !== 0) throw new Error(`Tern ${args[0]} was not confirmed (exit ${result.exitCode}).`);
		return result.stdout;
	};
	const launch = ["--cwd", cwd, "--", ...command];
	if (placement === "pane") {
		await run(["split", String(tern.pane), "right", ...launch]);
		return;
	}

	// `new tab` otherwise targets the session currently shown, which need not own the parent pane.
	const listing: {
		sessions?: { id: number; tabs: { blocks: { id: number }[] }[] }[];
	} = JSON.parse(await run(["ls", "--json"]));
	const session = listing.sessions?.find(candidate =>
		candidate.tabs.some(tab => tab.blocks.some(block => block.id === tern.pane)),
	);
	if (!session || !Number.isSafeInteger(session.id)) throw new Error("Tern could not locate this pane's session.");
	await run(["new", "tab", String(session.id), ...launch]);
}

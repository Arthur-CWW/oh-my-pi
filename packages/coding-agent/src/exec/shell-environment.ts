import { AsyncLocalStorage } from "node:async_hooks";

/** Trusted extension overlay, evaluated after direnv without rewriting shell source. */
export type ShellEnvironmentHook = (context: {
	command: string;
	cwd: string;
	env: Readonly<Record<string, string | undefined>>;
}) => Record<string, string> | undefined;

const environmentScope = new AsyncLocalStorage<ShellEnvironmentHook>();

/** Scope follows background continuations, but never leaks into concurrent calls. */
export function withShellEnvironment<T>(hook: ShellEnvironmentHook | undefined, run: () => T): T {
	return hook ? environmentScope.run(hook, run) : run();
}

export function applyShellEnvironment(
	command: string,
	cwd: string,
	env: Record<string, string> | undefined,
	unset: readonly string[] = [],
): Record<string, string> | undefined {
	const hook = environmentScope.getStore();
	if (!hook) return env;
	const resolved = { ...process.env, ...env };
	for (const name of unset) delete resolved[name];
	const overlay = hook({ command, cwd, env: resolved });
	return overlay ? { ...env, ...overlay } : env;
}

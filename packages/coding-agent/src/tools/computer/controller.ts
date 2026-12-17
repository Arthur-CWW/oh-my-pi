import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { DesktopCapabilities } from "@oh-my-pi/pi-natives";
import type { ToolSession } from "../index";
import { cfgComputerEnabled } from "../settings";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import type { ComputerRunOk, ComputerSessionSnapshot } from "./protocol";
import { spawnRemoteComputerWorker } from "./remote";
import { cfgComputerRemoteCommand, cfgComputerRemoteHost, cfgComputerRemoteSocket } from "./settings";
import { ComputerSupervisor } from "./supervisor";
import type { ComputerController, ComputerSessionToolCaller } from "./supervisor";

/** Keeps a cached prelude safe when watched opt-in settings change during its lifetime. */
export function createComputerController(
	session: ToolSession,
	callSessionTool: ComputerSessionToolCaller,
): ComputerController {
	let active: { key: string; controller: ComputerController } | undefined;
	let closing = Promise.resolve();
	let closed = false;
	let closeFailure: unknown;
	const configuration = () => ({
		enabled: cfgComputerEnabled.get(session.settings),
		host: cfgComputerRemoteHost.get(session.settings).trim(),
		command: cfgComputerRemoteCommand.get(session.settings),
		socket: cfgComputerRemoteSocket.get(session.settings).trim(),
	});
	const key = (): string => JSON.stringify(configuration());
	const invalidate = (): void => {
		if (!active || active.key === key()) return;
		const previous = active.controller;
		active = undefined;
		// Detach immediately; no subsequent operation can use a revoked backend.
		// close() cancels pending runs/prompts and revokes native task control.
		const cleanup = previous.close();
		closing = Promise.all([closing, cleanup]).then(
			() => {},
			error => {
				closeFailure = error;
			},
		);
	};
	const unsubscribe = [
		cfgComputerRemoteHost.listen(session.settings, invalidate),
		cfgComputerRemoteCommand.listen(session.settings, invalidate),
		cfgComputerEnabled.listen(session.settings, invalidate),
		cfgComputerRemoteSocket.listen(session.settings, invalidate),
	];
	const current = async (): Promise<ComputerController> => {
		for (;;) {
			if (closed) throw new ToolError("Computer session is closed");
			invalidate();
			const barrier = closing;
			await barrier;
			if (barrier !== closing) continue;
			if (closed) throw new ToolError("Computer session is closed");
			if (closeFailure)
				throw new ToolError("Cannot switch computer backend: previous worker failed to close", {
					cause: closeFailure,
				});
			const config = configuration();
			if (!config.enabled) throw new ToolError("Computer is disabled");
			const nextKey = JSON.stringify(config);
			if (active?.key === nextKey) return active.controller;
			if (active) {
				invalidate();
				continue;
			}
			const command = [...config.command];
			const controller = new ComputerSupervisor(
				session,
				// A host-less socket is a same-host satellite; only neither setting runs the worker in-process.
				config.host || config.socket
					? () => spawnRemoteComputerWorker(config.host, command, config.socket)
					: undefined,
				undefined,
				callSessionTool,
			);
			active = { key: nextKey, controller };
			return controller;
		}
	};
	return {
		async run(
			code: string,
			timeoutMs: number,
			snapshot: ComputerSessionSnapshot,
			signal?: AbortSignal,
			context?: AgentToolContext,
		): Promise<ComputerRunOk> {
			return (await current()).run(code, timeoutMs, snapshot, signal, context);
		},
		async capabilities(
			snapshot: ComputerSessionSnapshot,
			signal?: AbortSignal,
		): Promise<DesktopCapabilities | undefined> {
			return (await current()).capabilities(snapshot, signal);
		},
		async revokeControl() {
			await active?.controller.revokeControl?.();
		},
		resumeAfterEscape() {
			active?.controller.resumeAfterEscape?.();
		},
		async reset() {
			await active?.controller.reset();
		},
		releaseDisplay(turn) {
			active?.controller.releaseDisplay?.(turn);
		},
		resumeDisplay(from, turn) {
			active?.controller.resumeDisplay?.(from, turn);
		},
		async close() {
			if (closed) {
				await closing;
				return;
			}
			closed = true;
			for (const stop of unsubscribe) stop();
			const previous = active;
			active = undefined;
			const cleanup = previous?.controller.close();
			await Promise.all([closing, cleanup]);
		},
	};
}

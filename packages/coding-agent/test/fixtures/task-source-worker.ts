import { AgentRegistry } from "../../src/registry/agent-registry";
import type { TaskDetachSource } from "../../src/extensibility/extensions/types";
import { isLocalAgentSession } from "../../src/session/agent-session-handle";
import type { ThreadService } from "../../src/thread/services";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { type ExecutorOptions, runSubprocess } from "../../src/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

export interface TaskSourceProbeGlobals {
	ready(
		probe: (id: string) => Promise<TaskDetachSource>,
		spawn: (parentId: string, options: ExecutorOptions) => Promise<SingleResult>,
	): void;
}

// Test-only observation/entry points; sessions, pool and all authority checks are production code.
const probeService: ThreadService = {
	name: "task-source-probe",
	boot(value) {
		const globals = value as TaskSourceProbeGlobals;
		globals.ready(
			async id => {
				const session = AgentRegistry.global().get(id)?.session;
				if (!session || !isLocalAgentSession(session) || session.isDisposed) {
					throw new Error(`No live local session ${id}`);
				}
				return { ...session.getTaskDetachSource() };
			},
			async (parentId, options) => {
				const parent = AgentRegistry.global().get(parentId)?.session;
				if (!parent || !isLocalAgentSession(parent)) throw new Error(`No local parent ${parentId}`);
				return runSubprocess({
					...options,
					sessionFile: parent.sessionManager.getSessionFile(),
					getParentTaskDetachSource: () => parent.getTaskDetachSource(),
					getParentTaskWorkspaceLifetime: () => parent.getTaskWorkspaceLifetime(),
				});
			},
		);
	},
};
(THREAD_SERVICES as ThreadService[]).push(probeService);
// Test module-loading boundary: register the probe before the real entry captures its boot services.
await import("../../src/thread/subagent-worker-entry");

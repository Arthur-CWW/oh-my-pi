import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("extension recovery veto", () => {
	for (const cancel of [true, false]) {
		it(`preserves recovery ${cancel ? "cancellation" : "observation"} alongside shutdown admission`, async () => {
			using temp = TempDir.createSync("@omp-recovery-veto-");
			const trace = temp.join("deliveries.txt");
			const extension = temp.join("recovery.ts");
			fs.writeFileSync(
				extension,
				`
				import { appendFileSync } from "node:fs";
				export default function(pi) {
					pi.on("session_before_recovery", () => {
						appendFileSync(${JSON.stringify(trace)}, "recovery\\n");
						return ${cancel ? "{ cancel: true }" : "undefined"};
					});
					pi.on("session_before_recovery", () => {
						appendFileSync(${JSON.stringify(trace)}, "after\\n");
					});
					pi.on("session_before_shutdown", () => ({ cancel: true }));
				}
			`,
			);
			const auth = createInMemoryAuthStorage();
			const manager = SessionManager.inMemory(temp.path());
			const loaded = await loadExtensions([extension], temp.path());
			expect(loaded.errors).toEqual([]);
			const runner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				temp.path(),
				manager,
				new ModelRegistry(auth),
			);
			try {
				const result = await runner.emit({
					type: "session_before_recovery",
					message: createAssistantMessage("terminal response"),
				});
				expect(result?.cancel).toBe(cancel ? true : undefined);
				expect(fs.readFileSync(trace, "utf8")).toBe(cancel ? "recovery\n" : "recovery\nafter\n");
				expect(
					await runner.emit({ type: "session_before_shutdown", signal: new AbortController().signal }),
				).toEqual({ cancel: true });
			} finally {
				runner.clearManagedTimers();
				runner.disposeFileFallbacks();
				await manager.close();
				auth.close();
			}
		});
	}
});

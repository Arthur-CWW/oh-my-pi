import { dlopen, FFIType } from "bun:ffi";

const REPLY_FLUSH_DELAY_MS = 250;

function prepareShutdown(): (() => void) | undefined {
	if (process.platform !== "linux") return undefined;

	// Resolve native code and capture tty handles during startup, not admission.
	// Never fall back to process.exit: its handlers can invoke durable cleanup.
	for (const soname of ["libc.so.6", "libc.so"]) {
		try {
			const libc = dlopen(soname, {
				_exit: { args: [FFIType.i32], returns: FFIType.void },
			});
			const stdin = process.stdin;
			const restoreRawMode = stdin.isTTY ? stdin.setRawMode.bind(stdin, false) : undefined;
			const writeTerminal = process.stdout.isTTY ? process.stdout.write.bind(process.stdout) : undefined;
			let scheduled = false;
			return (): void => {
				if (scheduled) return;
				// This is a transport response grace, not a persistence flush or idle
				// wait. Keep the timer referenced so an otherwise idle host still exits.
				setTimeout(() => {
					try {
						// Tty-only best effort: no UI/controller stop, extension hooks,
						// worktree planning/removal, session disposal, or postmortem hooks.
						// Do not write these bytes when stdout is a durable file or pipe.
						restoreRawMode?.();
						writeTerminal?.(
							"\x1b[?2026l\x1b[?7h\x1b[?1l\x1b>\x1b[?2004l\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?2031l" +
								"\x1b[<u\x1b[>4;0m\x1b[0 q\x1b[?25h\x1b[0m",
						);
					} finally {
						// Retaining libc in this closure keeps the preloaded symbol valid.
						// _exit skips JS exit handlers, flushing and durable discovery.
						libc.symbols._exit(0);
					}
				}, REPLY_FLUSH_DELAY_MS);
				scheduled = true;
			};
		} catch {
			// Unsupported libc/FFI: omit this capability rather than use cleanup.
		}
	}
	return undefined;
}

/**
 * Host-only prepared idle exit. Admission must already have closed submissions.
 * All worktrees are preserved, including ones ordinary shutdown would remove.
 * Shutdown hooks, durable cleanup and draft saving are deferred; any transcript
 * tail not mirrored before admission is lost. Callers must disclose those effects.
 * This is not the force/emergency path and must never interrupt active work.
 */
export const preparedShutdown: (() => void) | undefined = prepareShutdown();

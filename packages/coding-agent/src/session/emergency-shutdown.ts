import { dlopen, FFIType } from "bun:ffi";

const REPLY_FLUSH_DELAY_MS = 250;

function prepareEmergencyShutdown(): (() => void) | undefined {
	if (process.platform !== "linux") return undefined;

	// Match the libc sonames used by pi-utils/stderr-guard. Resolve the symbol
	// during module startup, never while servicing an emergency request.
	for (const soname of ["libc.so.6", "libc.so"]) {
		try {
			const libc = dlopen(soname, {
				_exit: { args: [FFIType.i32], returns: FFIType.void },
			});
			let scheduled = false;
			// Retain the loaded library for the lifetime of the capability.
			const exitImmediately = (): void => {
				// libc _exit terminates all process threads without JS exit handlers,
				// postmortem hooks, stdio flushing, or active-compute cleanup.
				libc.symbols._exit(0);
			};
			return (): void => {
				if (scheduled) return;
				// This is only a fixed reply-flush grace period, not an idle wait or
				// a log-flush request. Keep the timer referenced until termination.
				setTimeout(exitImmediately, REPLY_FLUSH_DELAY_MS);
				scheduled = true;
			};
		} catch {
			// Unsupported libc/FFI: try the next soname without logging details.
		}
	}
	return undefined;
}

/** Omit the native distress capability unless its no-cleanup primitive is ready. */
export const emergencyShutdown: (() => void) | undefined = prepareEmergencyShutdown();

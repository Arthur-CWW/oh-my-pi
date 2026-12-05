import { diagnosticEnabled, diagnosticEnter, diagnosticExit } from "@oh-my-pi/pi-utils/diagnostics";
import { logger } from "@oh-my-pi/pi-utils";
import { PowerAssertion, type PowerAssertionOptions } from "@oh-my-pi/pi-natives";

/** A held sleep-prevention assertion; the session only needs to release it. */
export interface PowerAssertionHandle {
	stop(): void;
}

/**
 * Code prefix `PowerAssertion.start` puts on its error message on Linux when the
 * system D-Bus socket does not exist (crates/natives/src/power.rs,
 * `start_login1`), the "platform backend not present" case headless containers
 * hit by design. Refused or rejected connections do not carry it.
 */
const POWER_BACKEND_UNAVAILABLE_CODE = "PowerBackendUnavailable:";

/** Set once the backend is known absent; the socket does not appear mid-process, so stop retrying. */
let powerBackendUnavailable = false;
let failedAcquisitions = 0;

/**
 * Start a power assertion. A missing platform backend (headless container with
 * no D-Bus) is logged at debug once and never retried; any other failure still warns.
 */
export function startPowerAssertion(
	options: PowerAssertionOptions,
	start: (options: PowerAssertionOptions) => PowerAssertionHandle = options => PowerAssertion.start(options),
): PowerAssertionHandle | undefined {
	if (powerBackendUnavailable) return undefined;
	const retryCount = failedAcquisitions;
	const started = diagnosticEnter(
		"omp.power.assert",
		diagnosticEnabled ? { operation: "acquire", retryCount } : undefined,
	);
	let errorCode: string | number | null = null;
	try {
		const assertion = start(options);
		failedAcquisitions = 0;
		return assertion;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		failedAcquisitions++;
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		errorCode =
			typeof code === "string" || typeof code === "number"
				? code
				: message.startsWith(POWER_BACKEND_UNAVAILABLE_CODE)
					? "PowerBackendUnavailable"
					: "unknown";
		if (message.startsWith(POWER_BACKEND_UNAVAILABLE_CODE)) {
			powerBackendUnavailable = true;
			logger.debug("Power assertion backend unavailable; sleep prevention disabled", { error: message });
			return undefined;
		}
		logger.warn("Failed to acquire power assertion", { error: String(error) });
		return undefined;
	} finally {
		diagnosticExit(
			"omp.power.assert",
			started,
			diagnosticEnabled ? { operation: "acquire", retryCount, errorCode } : undefined,
		);
	}
}

/** Test hook: forget that the backend was found unavailable. */
export function resetPowerBackendUnavailableForTests(): void {
	powerBackendUnavailable = false;
	failedAcquisitions = 0;
}

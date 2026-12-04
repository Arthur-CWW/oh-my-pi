import { homedir } from "node:os";
import * as path from "node:path";
import { acquireFileLock, type FileLockHandle } from "@oh-my-pi/pi-utils";

/** Host-wide admission for opted-in credentials; release automatically on process death. */
export async function acquireAgyAccountPermit(
	accountKey: string,
	signal?: AbortSignal,
	root = path.join(homedir(), "state", "agy", "account-queue"),
): Promise<FileLockHandle | undefined> {
	if (!/^[a-f0-9]{64}$/.test(accountKey)) throw new Error("Invalid Antigravity account queue key");
	const file = path.join(root, accountKey);
	if (!await Bun.file(`${file}.enabled`).exists()) return undefined;
	// A parked caller waits abortably; no ACP generation has started and its network deadline
	// does not run. One native OS lease covers all processes and profiles for this key.
	return acquireFileLock(file, {
		retries: Number.MAX_SAFE_INTEGER,
		signal,
	});
}

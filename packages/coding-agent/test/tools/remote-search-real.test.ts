import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { GlobTool } from "../../src/tools/glob";
import { GrepTool, grepSearchFailure } from "../../src/tools/grep";
import { ReadTool } from "../../src/tools/read";
import { quotePosixArgument } from "../../src/utils/shell-quote";
import { wrapInPosixShell } from "../../src/ssh/utils";

// Real OpenSSH only, with isolated local OMP state and private remote /tmp data.
// Set OMP_SEARCH_TEST_SSH_HOST to an already-authorized host and all four roots
// below to fresh directories under os.tmpdir() before starting Bun.
const host = process.env.OMP_SEARCH_TEST_SSH_HOST ?? "localhost";
const isolated = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR"].every(key =>
	process.env[key]?.startsWith(`${os.tmpdir()}${path.sep}`),
);
const ssh = Bun.which("ssh");
const probe =
	isolated && ssh ? Bun.spawnSync([ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", host, "true"]) : undefined;
const unavailable = probe?.exitCode !== 0;
const remote = async (script: string): Promise<string> => {
	const child = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", host, "sh -s"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	child.stdin.write(`set -eu\n${script}\n`);
	child.stdin.end();
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`SSH fixture failed (${code}): ${stderr}`);
	return stdout;
};
const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
	result.content
		.filter(part => part.type === "text")
		.map(part => part.text ?? "")
		.join("\n");

describe.skipIf(unavailable)(
	`real search tools via ssh://${host} (skip: isolated OMP roots or authorized SSH unavailable)`,
	() => {
		let local: string;
		let remoteDir: string;
		let root: string;
		let session: ToolSession;
		beforeAll(async () => {
			local = await fs.mkdtemp(path.join(os.tmpdir(), "omp-search-local-"));
			remoteDir = (await remote("mktemp -d /tmp/omp-search-remote-XXXXXXXX")).trim();
			expect(remoteDir).toMatch(/^\/tmp\/omp-search-remote-[A-Za-z0-9]+$/);
			root = `ssh://${host}${remoteDir}`;
			await remote(
				`mkdir -p ${quotePosixArgument(`${remoteDir}/one/sub`)} ${quotePosixArgument(`${remoteDir}/two`)}; printf 'NEEDLE remote\\n' > ${quotePosixArgument(`${remoteDir}/one/remote.txt`)}; printf 'NEEDLE nested\\n' > ${quotePosixArgument(`${remoteDir}/one/sub/nested.txt`)}; printf 'NEEDLE second\\n' > ${quotePosixArgument(`${remoteDir}/two/second.txt`)}`,
			);
			await Bun.write(path.join(local, "local.txt"), "NEEDLE local\n");
			session = {
				cwd: local,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
			};
		});
		afterAll(async () => {
			try {
				if (remoteDir) await remote(`rm -rf -- ${quotePosixArgument(remoteDir)}`);
			} finally {
				if (local) await fs.rm(local, { recursive: true, force: true });
			}
		});

		it("reads and traverses remote directories without a native local scan, preserving missing-root evidence", async () => {
			expect(textOf(await new ReadTool(session).execute("remote-read", { path: `${root}/one` }))).toContain(
				"remote.txt",
			);
			const grep = await new GrepTool(session).execute("remote-grep", {
				pattern: "NEEDLE",
				path: `${root}/one;${root}/two;${root}/missing`,
			});
			expect(grep.details?.files?.toSorted()).toEqual(
				[`${root}/one/remote.txt`, `${root}/one/sub/nested.txt`, `${root}/two/second.txt`].toSorted(),
			);
			expect(textOf(grep)).toContain(`${root}/missing`);
			// Real SSH traversals need transport headroom on pressured hosts; this
			// scenario tests routing/coverage, not the default five-second glob budget.
			const glob = await new GlobTool(session, { timeoutMs: 30_000 }).execute("remote-glob", {
				path: `${root}/one/**/*.txt;${root}/two/*.txt;${root}/missing/*.txt`,
			});
			expect(glob.details?.timedOut).not.toBe(true);
			expect(glob.details?.files?.toSorted()).toEqual(
				[`${root}/one/remote.txt`, `${root}/one/sub/nested.txt`, `${root}/two/second.txt`].toSorted(),
			);
			expect(glob.details?.missingPaths).toEqual([`${root}/missing/*.txt`]);
		}, 60_000);

		it("searches mixed remote and local semicolon roots instead of treating them as one remote filename", async () => {
			const grep = await new GrepTool(session).execute("mixed-grep", {
				pattern: "NEEDLE",
				path: `${root}/two;local.txt;${root}/missing`,
			});
			expect(grep.details?.files).toContain(`${root}/two/second.txt`);
			expect(grep.details?.files).toContain("local.txt");
			expect(textOf(grep)).toContain(`${root}/missing`);
			const glob = await new GlobTool(session).execute("mixed-glob", { path: `${root}/two/*.txt;*.txt` });
			expect(glob.details?.files?.toSorted()).toEqual(["local.txt", `${root}/two/second.txt`].toSorted());
		}, 30_000);

		it("retains an SSH peer when listed local roots are missing, while encoded semicolons remain literal", async () => {
			const missingAbsolute = path.join(local, "missing-absolute");
			const grep = await new GrepTool(session).execute("mixed-missing-grep", {
				pattern: "NEEDLE",
				path: `${root}/two;${missingAbsolute};missing-relative`,
			});
			expect(grep.details?.files).toEqual([`${root}/two/second.txt`]);
			expect(textOf(grep)).toContain("missing-absolute");
			expect(textOf(grep)).toContain("missing-relative");
			const glob = await new GlobTool(session, { timeoutMs: 30_000 }).execute("mixed-missing-glob", {
				path: `${root}/two/*.txt;${missingAbsolute}/*.txt;missing-relative/*.txt`,
			});
			expect(glob.details?.timedOut).not.toBe(true);
			expect(glob.details?.files).toEqual([`${root}/two/second.txt`]);
			expect(glob.details?.missingPaths).toEqual([`${missingAbsolute}/*.txt`, "missing-relative/*.txt"]);
			await remote(`printf 'NEEDLE literal\\n' > ${quotePosixArgument(`${remoteDir}/two/report;draft.txt`)}`);
			const literal = `${root}/two/report%3Bdraft.txt`;
			expect(
				textOf(await new GrepTool(session).execute("literal-semicolon", { pattern: "NEEDLE", path: literal })),
			).toContain("NEEDLE literal");
			expect(
				textOf(
					await new ReadTool(session).execute("literal-semicolon-read", { path: `${root}/two/report;draft.txt` }),
				),
			).toContain("NEEDLE literal");
		}, 60_000);

		it("does not confuse unreadable remote roots with missing roots or silently return peers as complete", async () => {
			await remote(
				`mkdir ${quotePosixArgument(`${remoteDir}/denied`)}; chmod 000 ${quotePosixArgument(`${remoteDir}/denied`)}`,
			);
			try {
				await expect(
					new GrepTool(session).execute("denied-grep", {
						pattern: "NEEDLE",
						path: `${root}/two;${root}/denied`,
					}),
				).rejects.toMatchObject({
					context: { code: "directory_scan_failed", path: `${root}/denied`, completedRoots: 1 },
				});
			} finally {
				await remote(`chmod 700 ${quotePosixArgument(`${remoteDir}/denied`)}`);
			}
		}, 30_000);

		it("preserves quote and backslash bytes in remote paths through the login shell", async () => {
			const name = "quoted'\\ directory";
			await remote(
				`mkdir ${quotePosixArgument(`${remoteDir}/${name}`)}; printf 'NEEDLE quoted\\n' > ${quotePosixArgument(`${remoteDir}/${name}/quoted.txt`)}`,
			);
			const url = `${root}/${encodeURIComponent(name)}`;
			expect(textOf(await new ReadTool(session).execute("quoted-read", { path: url }))).toContain("quoted.txt");
			expect(textOf(await new GrepTool(session).execute("quoted-grep", { pattern: "NEEDLE", path: url }))).toContain(
				"NEEDLE quoted",
			);
		}, 30_000);

		it("keeps script basenames beneath their directory heading in combined root and recursive glob output", async () => {
			await Bun.write(path.join(local, "README.txt"), "root\n");
			await Bun.write(path.join(local, "scripts", "land"), "script\n");
			const result = await new GlobTool(session).execute("grouped-glob", { path: "*;**/land" });
			expect(result.details?.files).toContain("scripts/land");
			expect(textOf(result)).toMatch(/# scripts\/\nland(?:\n|$)/);
		});
	},
);

it("retains the timed-out root and completed-root count without claiming empty results are absence", () => {
	const failure = grepSearchFailure(new Error("Aborted: Timeout"), "/bounded/notes", 2);
	expect(failure?.context).toMatchObject({ code: "grep_timeout", path: "/bounded/notes", completedRoots: 2 });
	expect(failure?.message).toContain("/bounded/notes");
	expect(failure?.message).toMatch(/incomplete.*NOT proof of absence/);
	expect(failure?.message).toContain("no results returned");
});

it("preserves the captured native EINVAL diagnosis instead of turning a process directory failure into no matches", () => {
	const cause = "Native directory scan failed for /proc/3948390/net: Invalid argument (os error 22)";
	const failure = grepSearchFailure(new Error(cause), "/proc/3948390/net", 0);
	expect(failure?.context).toMatchObject({ code: "directory_scan_failed", cause });
	expect(failure?.message).toContain(cause);
	expect(failure?.message).toContain("incomplete");
});

for (const shell of ["sh", "bash", "zsh", "fish"]) {
	it.skipIf(!Bun.which(shell))(
		`passes literal shell-sensitive bytes through a real ${shell} login shell (skip: shell unavailable)`,
		() => {
			for (const input of ["a'\\b", "$HOME `id` $(id)", "one\n二\ttwo", "\\'\\\\", ""]) {
				const command = wrapInPosixShell("sh", `printf '%s' ${quotePosixArgument(input)}`);
				const result = Bun.spawnSync([shell, "-c", command]);
				expect(result.exitCode).toBe(0);
				expect(result.stdout.toString()).toBe(input);
			}
		},
	);
}

it.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
	"reports a real unreaped process net-directory EINVAL as incomplete without scanning proc siblings",
	async () => {
		const child = Bun.spawn(
			[
				"python3",
				"-c",
				"import os,sys\np=os.fork()\nif p==0: os._exit(0)\nos.waitid(os.P_PID,p,os.WEXITED|os.WNOWAIT)\nprint(p,flush=True)\nsys.stdin.readline()\nos.waitpid(p,0)\n",
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		try {
			const reader = child.stdout.getReader();
			const { value } = await reader.read();
			reader.releaseLock();
			const pid = new TextDecoder().decode(value).trim();
			expect(pid).toMatch(/^\d+$/);
			const session: ToolSession = {
				cwd: os.tmpdir(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({}),
			};
			await expect(
				new GrepTool(session).execute("proc-net", { pattern: "NEEDLE", path: `/proc/${pid}/net` }),
			).rejects.toMatchObject({ context: { code: "directory_scan_failed", path: `/proc/${pid}/net` } });
		} finally {
			child.stdin.write("\n");
			child.stdin.end();
			await child.exited;
		}
	},
	10_000,
);

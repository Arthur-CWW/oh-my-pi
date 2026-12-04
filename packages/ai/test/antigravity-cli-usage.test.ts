import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageFetchParams } from "../src/usage";
import {
	antigravityCliUsageProvider,
	fetchAntigravityCliUsage,
	parseAgyResetTimestamp,
	parseAgyUsageOutput,
} from "../src/usage/antigravity-cli";
import { DEFAULT_USAGE_PROVIDERS, defaultRankingStrategy, defaultUsageProvider } from "../src/usage/registry";

const SAMPLE_OUTPUT = `Quota:
Gemini Models          Weekly Limit Remaining     69%   2026-12-01 07:04 AEDT
Gemini Models          Five Hour Limit Remaining  94%   2026-11-25 23:04 AEDT
Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 10:00 AEST
Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 10:00 AEST
`;

const BASE_PARAMS: UsageFetchParams = {
	provider: "antigravity-cli",
	credential: {
		type: "oauth",
		accessToken: "test-token",
		expiresAt: Date.now() + 3600_000,
		email: "alice@example.com",
		accountId: "sub-123",
	},
};

describe("antigravity-cli usage provider", () => {
	it("is registered in DEFAULT_USAGE_PROVIDERS and DEFAULT_RANKING_STRATEGIES", () => {
		expect(defaultUsageProvider("antigravity-cli")).toBe(antigravityCliUsageProvider);
		expect(DEFAULT_USAGE_PROVIDERS).toContain(antigravityCliUsageProvider);
		expect(defaultRankingStrategy("antigravity-cli")).toBeDefined();
		expect(antigravityCliUsageProvider.supports?.(BASE_PARAMS)).toBe(true);
	});

	it("parses agy -p '/usage' output and ignores epoch-0 placeholder reset timestamps", () => {
		const nowMs = Date.parse("2026-11-25T10:00:00Z");
		const report = parseAgyUsageOutput(SAMPLE_OUTPUT, BASE_PARAMS, nowMs);
		expect(report).not.toBeNull();
		expect(report?.provider).toBe("antigravity-cli");
		expect(report?.fetchedAt).toBe(nowMs);
		expect(report?.metadata).toEqual({
			source: "agy-cli",
			email: "alice@example.com",
			accountId: "sub-123",
		});
		expect(report?.limits).toHaveLength(4);

		// Sorted ascending by remainingFraction (most pressured first)
		expect(report?.limits[0]).toMatchObject({
			id: "antigravity-cli:google:default:7d",
			label: "Usage (Google)",
			status: "ok",
			amount: {
				remainingFraction: 0.69,
				usedFraction: 0.31,
				remaining: 69,
				used: 31,
				limit: 100,
				unit: "percent",
			},
			window: {
				id: "7d",
				label: "Weekly",
				resetsAt: Date.parse("2026-12-01T07:04:00+11:00"),
			},
		});

		expect(report?.limits[1]).toMatchObject({
			id: "antigravity-cli:google:default:5h",
			label: "Usage (Google)",
			status: "ok",
			amount: {
				remainingFraction: 0.94,
				remaining: 94,
			},
			window: {
				id: "5h",
				label: "5 Hour",
				resetsAt: Date.parse("2026-11-25T23:04:00+11:00"),
			},
		});

		// Epoch-0 placeholder (1970-01-01 10:00 AEST) must be omitted
		const claudeWeekly = report?.limits.find(l => l.id === "antigravity-cli:anthropic:default:7d");
		expect(claudeWeekly).toMatchObject({
			label: "Usage (Anthropic)",
			status: "ok",
			amount: { remainingFraction: 1, usedFraction: 0 },
		});
		expect(claudeWeekly?.window?.resetsAt).toBeUndefined();
	});

	it("parses the exact tab-delimited stdout format from agy 1.5.19 and 1.5.20", async () => {
		// Two isolated Eli-only captures matched byte-for-byte after replacing percentages
		// and reset dates. Keep the tabs, header omission, and final newline verbatim.
		const fixture = new URL("fixtures/agy-usage-1.5.19-1.5.20.stdout", import.meta.url);
		const output = await Bun.file(fixture).text();
		const reset = Date.parse("2030-01-02T12:34:56Z");
		const report = parseAgyUsageOutput(output, BASE_PARAMS, 1_700_000_000_000);
		expect(report.limits.map(limit => [limit.id, limit.amount.remaining, limit.window?.resetsAt])).toEqual([
			["antigravity-cli:google:default:7d", 69, reset],
			["antigravity-cli:anthropic:default:7d", 86, reset],
			["antigravity-cli:google:default:5h", 100, reset],
			["antigravity-cli:anthropic:default:5h", 100, undefined],
		]);
		expect(report.metadata?.availability).toBeUndefined();
		expect(parseAgyUsageOutput(`\x1b[1m${output}\x1b[0m`, BASE_PARAMS, report.fetchedAt)).toEqual(report);
	});

	it("marks exhausted (0%) and warning (<=10%) limits accurately", () => {
		const output = `Quota:
Gemini Models          Five Hour Limit Remaining  0%    2026-11-25 23:04 UTC
Claude and GPT models  Weekly Limit Remaining     8%    2026-12-01 07:04 UTC
`;
		const report = parseAgyUsageOutput(output, BASE_PARAMS, 1_700_000_000_000);
		expect(report?.limits[0]?.status).toBe("exhausted");
		expect(report?.limits[1]?.status).toBe("warning");
	});

	it("returns an explicit unparsed report without private output or partial limits", () => {
		const now = 1_700_000_000_000;
		const unparsed = {
			provider: "antigravity-cli",
			fetchedAt: now,
			limits: [],
			notes: ["Antigravity CLI /usage output was not recognized."],
			metadata: {
				source: "agy-cli",
				accountId: "sub-123",
				email: "alice@example.com",
				availability: "unparsed",
				reason: "unrecognized_output",
			},
		};
		for (const output of ["", "Quota:\n", "Not signed in", "500 bytes of output", `${SAMPLE_OUTPUT}private output\n`]) {
			expect(parseAgyUsageOutput(output, BASE_PARAMS, now)).toEqual(unparsed);
		}
	});

	it("retains an upstream HTTP 500 as unavailable with no fabricated limits", () => {
		const now = Date.parse("2026-11-25T10:00:00Z");
		const report = parseAgyUsageOutput("Failed to fetch quota: 500 Internal Server Error\n", BASE_PARAMS, now);
		expect(report).toEqual({
			provider: "antigravity-cli",
			fetchedAt: now,
			limits: [],
			notes: ["Antigravity CLI quota unavailable (upstream HTTP 500)."],
			metadata: {
				source: "agy-cli",
				accountId: "sub-123",
				email: "alice@example.com",
				availability: "unavailable",
				reason: "upstream_http_500",
				httpStatus: 500,
			},
		});
	});

	it("rejects epoch-0 timestamps in parseAgyResetTimestamp", () => {
		expect(parseAgyResetTimestamp("1970-01-01 10:00 AEST")).toBeUndefined();
		expect(parseAgyResetTimestamp("1970-01-01 00:00 UTC")).toBeUndefined();
		expect(parseAgyResetTimestamp("2026-12-01 07:04 AEDT")).toBe(Date.parse("2026-12-01T07:04:00+11:00"));
	});

	it("returns null without spawning agy when expiresAt is missing or expired", async () => {
		let spawned = false;
		const resolveBinary = async () => {
			spawned = true;
			return "/nonexistent/agy";
		};
		const ctx = { fetch };
		expect(
			await fetchAntigravityCliUsage(
				{ provider: "antigravity-cli", credential: { type: "oauth", accessToken: "tok" } },
				ctx,
				resolveBinary,
			),
		).toBeNull();
		expect(
			await fetchAntigravityCliUsage(
				{
					provider: "antigravity-cli",
					credential: { type: "oauth", accessToken: "tok", expiresAt: Date.now() - 1000 },
				},
				ctx,
				resolveBinary,
			),
		).toBeNull();
		expect(spawned).toBe(false);
	});

	it("stages credentials in a disposable HOME/.gemini without touching live dirs", async () => {
		const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-usage-test-"));
		const liveDir = path.join(tmpRoot, "live-gemini");
		const liveTokenFile = path.join(liveDir, "antigravity-cli", "antigravity-oauth-token");
		await fs.mkdir(path.dirname(liveTokenFile), { recursive: true });
		await fs.writeFile(liveTokenFile, "LIVE-SENTINEL", "utf8");

		const observedPath = path.join(tmpRoot, "observed.json");
		const fakeAgy = path.join(tmpRoot, "fake-agy.sh");
		await fs.writeFile(
			fakeAgy,
			`#!/bin/sh
set -e
printf '{"home":"%s","sshTty":"%s","hasToken":%s,"isSymlink":%s}' \\
  "$HOME" "$SSH_TTY" \\
  "$(test -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" && echo true || echo false)" \\
  "$(test -L "$HOME/.gemini" && echo true || echo false)" > "${observedPath}"
cat <<'EOF'
${SAMPLE_OUTPUT}EOF
`,
			{ mode: 0o755 },
		);

		try {
			const report = await fetchAntigravityCliUsage(BASE_PARAMS, { fetch }, async () => fakeAgy);
			expect(report).not.toBeNull();
			expect(report?.limits).toHaveLength(4);

			const observed = JSON.parse(await fs.readFile(observedPath, "utf8")) as {
				home: string;
				sshTty: string;
				hasToken: boolean;
				isSymlink: boolean;
			};
			expect(observed.sshTty).toBe("omp-agy-file-auth");
			expect(observed.hasToken).toBe(true);
			expect(observed.isSymlink).toBe(false);
			expect(observed.home).not.toBe(process.env.HOME);
			// Temp HOME must be cleaned up after fetch
			expect(await fs.stat(observed.home).catch(() => null)).toBeNull();
			// Live token file must be completely untouched
			expect(await fs.readFile(liveTokenFile, "utf8")).toBe("LIVE-SENTINEL");
		} finally {
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});
});

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveAgyBinary } from "../providers/antigravity-cli/binary";
import { agyCredentialEnv, stageAgyCredentials } from "../providers/antigravity-cli/credentials";
import type {
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
	UsageWindow,
} from "../usage";
import { REMOTE_REFRESH_SENTINEL } from "../auth/types";
import { DAY_MS, HOUR_MS, WEEK_MS } from "./shared";

const AGY_USAGE_TIMEOUT_MS = 15_000;
const EPOCH_PLACEHOLDER_THRESHOLD_MS = DAY_MS;

const TZ_OFFSETS: Record<string, string> = {
	UTC: "Z",
	GMT: "Z",
	AEST: "+10:00",
	AEDT: "+11:00",
	ACST: "+09:30",
	ACDT: "+10:30",
	AWST: "+08:00",
	PST: "-08:00",
	PDT: "-07:00",
	MST: "-07:00",
	MDT: "-06:00",
	CST: "-06:00",
	CDT: "-05:00",
	EST: "-05:00",
	EDT: "-04:00",
	BST: "+01:00",
	CET: "+01:00",
	CEST: "+02:00",
	JST: "+09:00",
	KST: "+09:00",
	IST: "+05:30",
	SGT: "+08:00",
	NZST: "+12:00",
	NZDT: "+13:00",
};

const QUOTA_LINE_RE = /^(.+?)\s{2,}(.+?)\s+(\d+(?:\.\d+)?)%(?:\s+(.+))?$/;
const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?(?:\s+([A-Za-z]+|[+-]\d{2}:?\d{2}))?$/;

function getUsageStatus(remainingFraction: number): UsageStatus {
	if (remainingFraction <= 0) return "exhausted";
	if (remainingFraction <= 0.1) return "warning";
	return "ok";
}

function classifyCounter(group: string): { key: string; name: string } {
	const lower = group.trim().toLowerCase();
	if (lower.includes("argon")) return { key: "google-argon", name: "Google Argon" };
	if (lower.includes("gemini") || lower.includes("google")) return { key: "google", name: "Google" };
	if (lower.includes("claude") || lower.includes("anthropic")) return { key: "anthropic", name: "Anthropic" };
	if (lower.includes("gpt") || lower.includes("openai")) return { key: "openai", name: "OpenAI" };
	const slug = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
	return { key: slug, name: group.trim() };
}

function classifyWindow(label: string): { id: string; label: string; durationMs?: number } {
	const lower = label.trim().toLowerCase();
	if (lower.includes("five hour") || lower.includes("5 hour") || lower.includes("5h")) {
		return { id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS };
	}
	if (lower.includes("weekly") || lower.includes("7 day") || lower.includes("7d")) {
		return { id: "7d", label: "Weekly", durationMs: WEEK_MS };
	}
	if (lower.includes("daily") || lower.includes("24 hour") || lower.includes("24h")) {
		return { id: "24h", label: "Daily", durationMs: DAY_MS };
	}
	const slug = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
	return { id: slug, label: label.trim() };
}

/**
 * Parses `agy -p "/usage"` reset timestamps such as `2026-12-01 07:04 AEDT`.
 * Ignores Unix epoch-0 placeholders (e.g. `1970-01-01 10:00 AEST`).
 */
export function parseAgyResetTimestamp(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	let parsed = Number.NaN;
	const match = DATE_TIME_RE.exec(trimmed);
	if (match) {
		const [, date, time, seconds, tz] = match;
		const sec = seconds ?? "00";
		if (tz) {
			const offset = TZ_OFFSETS[tz.toUpperCase()] ?? (tz.startsWith("+") || tz.startsWith("-") ? tz : undefined);
			if (offset) {
				parsed = Date.parse(`${date}T${time}:${sec}${offset}`);
			}
		}
		if (!Number.isFinite(parsed)) {
			parsed = Date.parse(`${date}T${time}:${sec}`);
		}
	}
	if (!Number.isFinite(parsed)) {
		parsed = Date.parse(trimmed);
	}
	if (!Number.isFinite(parsed) || parsed <= EPOCH_PLACEHOLDER_THRESHOLD_MS) {
		return undefined;
	}
	return parsed;
}

/** Parses stdout from `agy -p "/usage"` into a normalized {@link UsageReport}. */
export function parseAgyUsageOutput(
	output: string,
	params: UsageFetchParams,
	nowMs: number = Date.now(),
): UsageReport | null {
	const limits: UsageLimit[] = [];
	const seen = new Set<string>();

	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line === "Quota:") continue;
		const match = QUOTA_LINE_RE.exec(line);
		if (!match) continue;

		const [, groupRaw, windowRaw, pctRaw, resetRaw] = match;
		const pct = Number.parseFloat(pctRaw);
		if (!Number.isFinite(pct)) continue;

		const counter = classifyCounter(groupRaw);
		const win = classifyWindow(windowRaw);
		const remainingFraction = Math.round(Math.max(0, Math.min(1, pct / 100)) * 10_000) / 10_000;
		const usedFraction = Math.round(Math.max(0, Math.min(1, 1 - remainingFraction)) * 10_000) / 10_000;
		const resetsAt = parseAgyResetTimestamp(resetRaw);

		const id = `${params.provider}:${counter.key}:default:${win.id}`;
		if (seen.has(id)) continue;
		seen.add(id);

		const amount: UsageAmount = {
			used: Math.round(usedFraction * 1000) / 10,
			limit: 100,
			remaining: Math.round(remainingFraction * 1000) / 10,
			usedFraction,
			remainingFraction,
			unit: "percent",
		};
		const window: UsageWindow = {
			id: win.id,
			label: win.label,
			durationMs: win.durationMs,
			resetsAt,
		};

		limits.push({
			id,
			label: `Usage (${counter.name})`,
			scope: {
				provider: params.provider,
				accountId: params.credential.accountId,
				windowId: win.id,
			},
			window,
			amount,
			status: getUsageStatus(remainingFraction),
		});
	}

	if (limits.length === 0) return null;

	limits.sort((a, b) => (a.amount.remainingFraction ?? 1) - (b.amount.remainingFraction ?? 1));

	const metadata: UsageReport["metadata"] = {
		source: "agy-cli",
	};
	if (params.credential.email) metadata.email = params.credential.email;
	if (params.credential.accountId) metadata.accountId = params.credential.accountId;

	return {
		provider: params.provider,
		fetchedAt: nowMs,
		limits,
		metadata,
	};
}

function buildAgyApiKey(params: UsageFetchParams): string | undefined {
	const { credential } = params;
	if (!credential.accessToken) return undefined;
	if (credential.expiresAt === undefined || credential.expiresAt <= Date.now()) {
		return undefined;
	}
	return JSON.stringify({
		token: credential.accessToken,
		refreshToken: credential.refreshToken ?? REMOTE_REFRESH_SENTINEL,
		expiresAt: credential.expiresAt,
		email: credential.email,
		accountId: credential.accountId,
	});
}

function runAgyUsageCommand(
	binary: string,
	isolatedHome: string,
	signal?: AbortSignal,
): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = execFile(
		binary,
		["-p", "/usage"],
		{
			encoding: "utf8",
			timeout: AGY_USAGE_TIMEOUT_MS,
			maxBuffer: 256 * 1024,
			signal,
			env: {
				...process.env,
				...agyCredentialEnv(),
				HOME: isolatedHome,
			},
		},
		(error: Error | null, stdout: string) => {
			if (error) reject(error);
			else resolve(stdout);
		},
	);
	child.stdin?.end();
	return promise;
}

export async function fetchAntigravityCliUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	resolveBinary: (fetchImpl: UsageFetchContext["fetch"]) => Promise<string> = resolveAgyBinary,
): Promise<UsageReport | null> {
	const apiKey = buildAgyApiKey(params);
	if (!apiKey) return null;

	let isolatedHome: string | undefined;
	try {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-usage-"));
		isolatedHome = home;
		const isolatedGeminiDir = path.join(home, ".gemini");
		await stageAgyCredentials(apiKey, isolatedGeminiDir);

		const binary = await resolveBinary(ctx.fetch);
		const stdout = await runAgyUsageCommand(binary, home, params.signal);
		return parseAgyUsageOutput(stdout, params, Date.now());
	} catch (error) {
		ctx.logger?.warn("Antigravity CLI usage fetch failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	} finally {
		if (isolatedHome) {
			await fs.rm(isolatedHome, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export const antigravityCliUsageProvider: UsageProvider = {
	id: "antigravity-cli",
	cacheVersion: 1,
	fetchUsage: fetchAntigravityCliUsage,
	supports: params => params.provider === "antigravity-cli",
};

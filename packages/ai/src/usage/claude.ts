import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type } from "@oh-my-pi/omptype";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { isAnthropicOAuthToken, toNumber } from "@oh-my-pi/pi-catalog/utils";
import { slugify } from "@oh-my-pi/pi-utils";
import {
	type CredentialRankingContext,
	type CredentialRankingStrategy,
	resolveUsedFraction,
	type UsageAmount,
	type UsageCredential,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageProvider,
	type UsageReport,
	type UsageWindow,
	usageReportSchema,
} from "../usage";
import { isRecord } from "../utils";
import { HOUR_MS, parseIsoTimestamp, usageStatus, WEEK_MS } from "./shared";

const SNAPSHOT_TTL_MS = 300_000;
/**
 * Shared windows that gate every Claude request, whatever the model, with the
 * legacy bucket field and the `limits[]` kind that report each one.
 */
const CLAUDE_SHARED_GATES = {
	"5h": { field: "five_hour", kind: "session" },
	"7d": { field: "seven_day", kind: "weekly_all" },
} as const;
const CLAUDE_SHARED_GATE_WINDOW_IDS = Object.keys(CLAUDE_SHARED_GATES) as (keyof typeof CLAUDE_SHARED_GATES)[];
/** Report metadata key listing shared gates the live payload declared inactive. */
const INACTIVE_SHARED_GATES_KEY = "inactiveSharedGates";

/**
 * Shared gates the payload positively declares inactive: the bucket field is
 * present and `null`, and the authoritative `limits[]` list carries no row of
 * that kind. Anthropic answers `five_hour: null` with no `session` row while an
 * account has no running 5-hour window, so that gate cannot be what blocks it.
 * A missing field or a payload without `limits[]` proves nothing.
 */
function declaredInactiveSharedGates(payload: Record<string, unknown>): string[] {
	const listed = payload.limits;
	if (!Array.isArray(listed)) return [];
	return CLAUDE_SHARED_GATE_WINDOW_IDS.filter(windowId => {
		const { field, kind } = CLAUDE_SHARED_GATES[windowId];
		return (
			Object.hasOwn(payload, field) &&
			payload[field] === null &&
			!listed.some(entry => isRecord(entry) && entry.kind === kind)
		);
	});
}

/**
 * Whether a report accounts for every shared gate: each one either reported a
 * window or was declared inactive by the live payload. Healing and reset
 * clearing judge account-wide blocks only from such complete reports.
 */
export function claudeReportCoversSharedGates(report: UsageReport): boolean {
	const inactive = report.metadata?.[INACTIVE_SHARED_GATES_KEY];
	return CLAUDE_SHARED_GATE_WINDOW_IDS.every(
		windowId =>
			report.limits.some(
				limit =>
					limit.scope.shared === true && (limit.scope.windowId === windowId || limit.window?.id === windowId),
			) ||
			(Array.isArray(inactive) && inactive.includes(windowId)),
	);
}

interface ClaudeUsageBucket {
	utilization?: number;
	resets_at?: string;
}

interface ParsedUsageBucket {
	utilization?: number;
	resetsAt?: number;
}

interface ClaudeExtraUsage {
	is_enabled?: boolean;
	monthly_limit?: number | null;
	used_credits?: number;
	decimal_places?: number;
	currency?: string;
}

interface ClaudeMoneyAmount {
	amount_minor?: number;
	currency?: string;
	exponent?: number;
}

interface ClaudeSpend {
	used?: ClaudeMoneyAmount | null;
	limit?: ClaudeMoneyAmount | null;
	enabled?: boolean;
}

interface ParsedClaudeExtraUsage {
	used: number;
	limit?: number;
}
type ClaudeUnifiedWindow = "5h" | "7d" | "7d_oi";
type ClaudeModelKind = "opus" | "sonnet" | "fable" | "mythos";

interface ClaudeUsageResponse {
	five_hour?: ClaudeUsageBucket | null;
	seven_day?: ClaudeUsageBucket | null;
	seven_day_opus?: ClaudeUsageBucket | null;
	seven_day_sonnet?: ClaudeUsageBucket | null;
	limits?: unknown;
	extra_usage?: ClaudeExtraUsage | null;
	spend?: ClaudeSpend | null;
}

interface ClaudeApiLimitModelScope {
	display_name?: string | null;
}

interface ClaudeApiLimitScope {
	model?: ClaudeApiLimitModelScope | null;
}

interface ClaudeApiLimitEntry {
	kind?: string;
	percent?: unknown;
	resets_at?: string | null;
	scope?: ClaudeApiLimitScope | null;
	is_active?: boolean;
}

interface ParsedApiLimitEntry {
	kind: string;
	bucket: ParsedUsageBucket;
	displayName?: string;
}

function parseBucket(bucket: unknown): ParsedUsageBucket | undefined {
	if (!isRecord(bucket)) return undefined;
	const utilization = toNumber(bucket.utilization);
	const resetsAt = parseIsoTimestamp(typeof bucket.resets_at === "string" ? bucket.resets_at : undefined);
	if (utilization === undefined && resetsAt === undefined) {
		return undefined;
	}
	return { utilization, resetsAt };
}

function getApiLimitDisplayName(scope: unknown): string | undefined {
	if (!isRecord(scope)) return undefined;
	const model = scope.model;
	if (!isRecord(model)) return undefined;
	const displayName = model.display_name;
	return typeof displayName === "string" && displayName.trim() ? displayName.trim() : undefined;
}

/**
 * Anthropic kept the legacy account-wide buckets populated, but as of
 * 2026-07-02 the legacy per-model weekly buckets (`seven_day_opus` /
 * `seven_day_sonnet`) are permanently null. Model-scoped weekly caps now arrive
 * only through generic `limits[]` entries (`kind: "weekly_scoped"`) with the
 * model family named by `scope.model.display_name`.
 *
 * `is_active` is deliberately ignored: live payloads mark only the currently
 * binding limit active (an account pinned at a 100% Fable cap reports its 77%
 * shared weekly row as `is_active: false`), so it signals severity ranking,
 * not bucket existence. Filtering on it hid real utilization — a scoped row
 * at 5% with a live reset rendered as `not reported` in `omp usage`.
 */
function parseApiLimitEntries(raw: unknown): ParsedApiLimitEntry[] {
	if (!Array.isArray(raw)) return [];
	const entries: ParsedApiLimitEntry[] = [];
	for (const rawEntry of raw) {
		if (!isRecord(rawEntry)) continue;
		const entry = rawEntry as ClaudeApiLimitEntry;
		if (typeof entry.kind !== "string") continue;
		const utilization = toNumber(entry.percent);
		const resetsAt = parseIsoTimestamp(typeof entry.resets_at === "string" ? entry.resets_at : undefined);
		if (utilization === undefined && resetsAt === undefined) continue;
		const displayName = getApiLimitDisplayName(entry.scope);
		entries.push({
			kind: entry.kind,
			bucket: { utilization, resetsAt },
			...(displayName ? { displayName } : {}),
		});
	}
	return entries;
}

function parseUnifiedWindow(
	headers: Record<string, string>,
	window: ClaudeUnifiedWindow,
): ParsedUsageBucket | undefined {
	const prefix = `anthropic-ratelimit-unified-${window}-`;
	const utilizationFraction = toNumber(headers[`${prefix}utilization`]);
	const resetSeconds = toNumber(headers[`${prefix}reset`]);
	const utilization = utilizationFraction === undefined ? undefined : utilizationFraction * 100;
	const resetsAt = resetSeconds !== undefined && resetSeconds > 0 ? resetSeconds * 1000 : undefined;
	if (utilization === undefined && resetsAt === undefined) {
		return undefined;
	}
	return { utilization, resetsAt };
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | undefined {
	const value = payload[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getNestedPayloadString(payload: Record<string, unknown>, key: string, nestedKey: string): string | undefined {
	const nested = payload[key];
	return isRecord(nested) ? getPayloadString(nested, nestedKey) : undefined;
}

function extractUsageIdentity(payload: ClaudeUsageResponse): { accountId?: string; email?: string } {
	if (!isRecord(payload)) return {};
	const accountId =
		getPayloadString(payload, "account_id") ??
		getPayloadString(payload, "accountId") ??
		getPayloadString(payload, "user_id") ??
		getPayloadString(payload, "userId") ??
		getNestedPayloadString(payload, "account", "uuid") ??
		getNestedPayloadString(payload, "account", "id") ??
		getNestedPayloadString(payload, "user", "uuid") ??
		getNestedPayloadString(payload, "user", "id");
	const email =
		getPayloadString(payload, "email") ??
		getPayloadString(payload, "user_email") ??
		getPayloadString(payload, "userEmail") ??
		getNestedPayloadString(payload, "account", "email") ??
		getNestedPayloadString(payload, "user", "email");
	return { accountId, email };
}

const CLAUDE_ORGANIZATION_PLANS: Readonly<Record<string, string>> = {
	claude_max: "Max",
	claude_pro: "Pro",
	claude_team: "Team",
	claude_enterprise: "Enterprise",
};

/**
 * Subscription plan label for a `/profile` response: "Max 5x" / "Max 20x" from
 * the rate-limit tier (the $100 and $200 Max plans), else the organization
 * type ("Max", "Pro", "Team", "Enterprise"). Undefined when the profile names
 * no recognised plan.
 */
export function claudeProfilePlan(profile: unknown): string | undefined {
	if (!isRecord(profile) || !isRecord(profile.organization)) return undefined;
	const { rate_limit_tier: tier, organization_type: type } = profile.organization;
	const maxMultiplier = typeof tier === "string" ? /max_(\d+x)/i.exec(tier)?.[1] : undefined;
	if (maxMultiplier) return `Max ${maxMultiplier.toLowerCase()}`;
	return typeof type === "string" ? CLAUDE_ORGANIZATION_PLANS[type.toLowerCase()] : undefined;
}

function buildUsageAmount(utilization: number | undefined): UsageAmount | undefined {
	if (utilization === undefined) return undefined;
	const clamped = Math.min(Math.max(utilization, 0), 100);
	const usedFraction = clamped / 100;
	return {
		used: clamped,
		limit: 100,
		remaining: Math.max(0, 100 - clamped),
		usedFraction,
		remainingFraction: Math.max(0, 1 - usedFraction),
		unit: "percent",
	};
}

function parseDollarAmount(
	amountMinor: unknown,
	exponent: unknown,
	currency: unknown,
	currencyRequired: boolean,
): number | undefined {
	if (
		typeof amountMinor !== "number" ||
		!Number.isSafeInteger(amountMinor) ||
		amountMinor < 0 ||
		typeof exponent !== "number" ||
		!Number.isSafeInteger(exponent) ||
		exponent < 0
	) {
		return undefined;
	}
	if (currency === undefined) {
		if (currencyRequired) return undefined;
	} else if (typeof currency !== "string" || currency.toUpperCase() !== "USD") {
		return undefined;
	}
	const divisor = 10 ** exponent;
	if (!Number.isFinite(divisor)) return undefined;
	const dollars = amountMinor / divisor;
	return Number.isFinite(dollars) ? dollars : undefined;
}

function parseSpendExtraUsage(value: unknown): ParsedClaudeExtraUsage | null {
	if (!isRecord(value) || value.enabled !== true || !Object.hasOwn(value, "limit") || !isRecord(value.used)) {
		return null;
	}
	const used = parseDollarAmount(value.used.amount_minor, value.used.exponent, value.used.currency, true);
	if (used === undefined) return null;
	if (value.limit === null) return { used };
	if (!isRecord(value.limit)) return null;
	const limit = parseDollarAmount(value.limit.amount_minor, value.limit.exponent, value.limit.currency, true);
	// Reject non-positive caps rather than normalizing them into contradictory zero fractions.
	return limit === undefined || limit <= 0 ? null : { used, limit };
}

function parseLegacyExtraUsage(value: unknown): ParsedClaudeExtraUsage | null {
	if (!isRecord(value) || value.is_enabled !== true || !Object.hasOwn(value, "monthly_limit")) return null;
	const decimalPlaces = value.decimal_places === undefined ? 2 : value.decimal_places;
	const used = parseDollarAmount(value.used_credits, decimalPlaces, value.currency, false);
	if (used === undefined) return null;
	if (value.monthly_limit === null || value.monthly_limit === undefined) return { used };
	const limit = parseDollarAmount(value.monthly_limit, decimalPlaces, value.currency, false);
	return limit === undefined || limit <= 0 ? null : { used, limit };
}

function buildExtraUsageAmount(used: number, limit: number | undefined): UsageAmount | undefined {
	if (limit === undefined) return { used, unit: "usd" };
	const remaining = Math.max(0, limit - used);
	const usedFraction = used / limit;
	const remainingFraction = remaining / limit;
	if (!Number.isFinite(remaining) || !Number.isFinite(usedFraction) || !Number.isFinite(remainingFraction)) {
		return undefined;
	}
	return {
		used,
		unit: "usd",
		limit,
		remaining,
		usedFraction,
		remainingFraction,
	};
}

function buildClaudeExtraUsageLimit(payload: ClaudeUsageResponse): UsageLimit | null {
	const parsed =
		payload.spend === null || payload.spend === undefined
			? parseLegacyExtraUsage(payload.extra_usage)
			: parseSpendExtraUsage(payload.spend);
	if (!parsed) return null;

	const amount = buildExtraUsageAmount(parsed.used, parsed.limit);
	if (!amount) return null;
	// A defined limit makes `buildExtraUsageAmount` set `usedFraction`.
	const status =
		parsed.limit === undefined
			? undefined
			: parsed.used >= parsed.limit
				? "exhausted"
				: usageStatus(amount.usedFraction);
	return {
		id: "anthropic:extra",
		label: "Claude Extra Usage",
		scope: {
			provider: "anthropic",
			windowId: "extra",
		},
		amount,
		...(status !== undefined ? { status } : {}),
	};
}

function buildUsageLimit(args: {
	id: string;
	label: string;
	windowId: string;
	windowLabel: string;
	durationMs: number;
	bucket: ParsedUsageBucket | undefined;
	provider: "anthropic";
	tier?: string;
	shared?: boolean;
}): UsageLimit | null {
	if (!args.bucket) return null;
	const amount = buildUsageAmount(args.bucket.utilization);
	if (!amount) return null;
	const window: UsageWindow = {
		id: args.windowId,
		label: args.windowLabel,
		durationMs: args.durationMs,
		...(args.bucket.resetsAt !== undefined ? { resetsAt: args.bucket.resetsAt } : {}),
	};
	return {
		id: args.id,
		label: args.label,
		scope: {
			provider: args.provider,
			windowId: args.windowId,
			...(args.tier !== undefined ? { tier: args.tier } : {}),
			...(args.shared !== undefined ? { shared: args.shared } : {}),
		},
		window,
		amount,
		status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
	};
}

/**
 * Scoped weekly rows are not account-wide windows. They deliberately leave
 * `scope.shared` unset so credential-wide exhaustion gating only considers the
 * shared umbrella windows; a scoped cap must not block Opus or Sonnet requests
 * on the same credential. Fable and Mythos are the exception: one such row
 * meters both families (see `isScopedWeeklyRow`), so their requests judge
 * themselves by it.
 */
function buildScopedWeeklyUsageLimits(entries: readonly ParsedApiLimitEntry[]): UsageLimit[] {
	const seenSlugs = new Set<string>();
	const limits: UsageLimit[] = [];
	for (const entry of entries) {
		if (entry.kind !== "weekly_scoped" || !entry.displayName) continue;
		const slug = slugify(entry.displayName);
		if (!slug || seenSlugs.has(slug)) continue;
		seenSlugs.add(slug);
		const limit = buildUsageLimit({
			id: `anthropic:7d:${slug}`,
			label: `Claude 7 Day (${entry.displayName})`,
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: entry.bucket,
			provider: "anthropic",
			tier: slug,
		});
		if (limit) limits.push(limit);
	}
	return limits;
}

export function parseClaudeRateLimitHeaders(headers: Record<string, string>, now = Date.now()): UsageReport | null {
	const fiveHour = parseUnifiedWindow(headers, "5h");
	const sevenDay = parseUnifiedWindow(headers, "7d");
	const modelScopedSevenDay = parseUnifiedWindow(headers, "7d_oi");
	const limits = [
		buildUsageLimit({
			id: "anthropic:5h",
			label: "Claude 5 Hour",
			windowId: "5h",
			windowLabel: "5 Hour",
			durationMs: 5 * HOUR_MS,
			bucket: fiveHour,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d",
			label: "Claude 7 Day",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: sevenDay,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d:fable",
			label: "Claude 7 Day (Fable)",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: modelScopedSevenDay,
			provider: "anthropic",
			tier: "fable",
		}),
	].filter((limit): limit is UsageLimit => limit !== null);

	if (limits.length === 0) return null;
	return {
		provider: "anthropic",
		fetchedAt: now,
		limits,
		metadata: { source: "ratelimit-headers" },
	};
}

function claudeUsageToken(credential: UsageCredential): string | undefined {
	if (credential.type === "oauth") return credential.accessToken;
	const apiKey = credential.apiKey;
	return apiKey && isAnthropicOAuthToken(apiKey) ? apiKey : undefined;
}

const daemonStateSchema = type({
	accounts: type({
		key: "string",
		email: "string",
		credentialHealth: "string",
		error: "string",
		"usageReport?": usageReportSchema,
		"fetchedAt?": "number",
		"nextAllowedAt?": "number",
		"lastFailure?": "unknown",
	}).array(),
});

async function fetchClaudeUsage(params: UsageFetchParams, _ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "anthropic" || !claudeUsageToken(params.credential)) return null;
	const now = Date.now();
	let fetchedAt = 0;
	let nextAllowedAt: number | undefined;
	let lastFailure: unknown;
	const unavailable = (reason: string): UsageReport => ({
		provider: "anthropic",
		fetchedAt,
		limits: [],
		notes: [
			`Anthropic usage unavailable (${reason}); owner snapshot ${fetchedAt ? `${Math.max(0, now - fetchedAt)}ms old` : "missing"}.`,
		],
		metadata: {
			source: "daemon-snapshot",
			availability: "unavailable",
			reason,
			snapshotFetchedAt: fetchedAt || null,
			snapshotAgeMs: fetchedAt ? Math.max(0, now - fetchedAt) : null,
			snapshotTtlMs: SNAPSHOT_TTL_MS,
			nextAllowedAt,
			lastFailure,
		},
	});
	try {
		params.signal?.throwIfAborted();
		// Reading this file never refreshes the daemon or contacts Anthropic.
		const path =
			process.env.OMP_ANTHROPIC_USAGE_SNAPSHOT ?? join(homedir(), "state/codex-reset-daemon/claude-state.json");
		const state = daemonStateSchema.assert(JSON.parse(await readFile(path, "utf8")));
		const { accountId, email, orgId } = params.credential;
		const matches = state.accounts.filter(account =>
			accountId
				? account.key === accountId || account.usageReport?.metadata?.accountId === accountId
				: email !== undefined && account.email.toLowerCase() === email.toLowerCase(),
		);
		if (matches.length !== 1) return unavailable("identity_not_reported");
		const account = matches[0]!;
		const report = account.usageReport;
		fetchedAt = account.fetchedAt ?? report?.fetchedAt ?? 0;
		nextAllowedAt = account.nextAllowedAt;
		lastFailure = account.lastFailure;
		if (account.credentialHealth !== "healthy" || account.error || lastFailure) return unavailable("source_failed");
		if (!report || report.provider !== "anthropic" || report.fetchedAt !== fetchedAt)
			return unavailable("missing_report");
		if (orgId !== undefined && report.metadata?.orgId !== orgId) return unavailable("organization_not_reported");
		if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || fetchedAt > now || now - fetchedAt > SNAPSHOT_TTL_MS)
			return unavailable("stale");
		return {
			...report,
			metadata: {
				...report.metadata,
				source: "daemon-snapshot",
				availability: "available",
				snapshotFetchedAt: fetchedAt,
				snapshotAgeMs: now - fetchedAt,
				snapshotTtlMs: SNAPSHOT_TTL_MS,
				nextAllowedAt,
			},
		};
	} catch {
		return unavailable("snapshot_unreadable");
	}
}

/** Parse the quota evidence in one live usage response, without any additional requests. */
export function parseClaudeUsagePayload(
	raw: unknown,
	identity: { accountId?: string; email?: string; orgId?: string } = {},
	endpoint?: string,
	fetchedAt = Date.now(),
): UsageReport | null {
	if (!isRecord(raw)) return null;
	const payload: ClaudeUsageResponse = raw;
	const apiLimitEntries = parseApiLimitEntries(payload.limits);
	const fiveHour = parseBucket(payload.five_hour) ?? apiLimitEntries.find(entry => entry.kind === "session")?.bucket;
	const sevenDay =
		parseBucket(payload.seven_day) ?? apiLimitEntries.find(entry => entry.kind === "weekly_all")?.bucket;
	const sevenDayOpus = parseBucket(payload.seven_day_opus);
	const sevenDaySonnet = parseBucket(payload.seven_day_sonnet);

	const limits = [
		buildUsageLimit({
			id: "anthropic:5h",
			label: "Claude 5 Hour",
			windowId: "5h",
			windowLabel: "5 Hour",
			durationMs: 5 * HOUR_MS,
			bucket: fiveHour,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d",
			label: "Claude 7 Day",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: sevenDay,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d:opus",
			label: "Claude 7 Day (Opus)",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: sevenDayOpus,
			provider: "anthropic",
			tier: "opus",
		}),
		buildUsageLimit({
			id: "anthropic:7d:sonnet",
			label: "Claude 7 Day (Sonnet)",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: sevenDaySonnet,
			provider: "anthropic",
			tier: "sonnet",
		}),
		...buildScopedWeeklyUsageLimits(apiLimitEntries),
		buildClaudeExtraUsageLimit(payload),
	].filter((limit): limit is UsageLimit => limit !== null);

	if (limits.length === 0) return null;
	// The response speaks for the token that fetched it; stored metadata may be stale.
	const payloadIdentity = extractUsageIdentity(payload);
	const accountId = payloadIdentity.accountId ?? identity.accountId;
	const email = payloadIdentity.email ?? identity.email;
	const inactiveSharedGates = declaredInactiveSharedGates(raw);
	return {
		provider: "anthropic",
		fetchedAt,
		limits,
		metadata: {
			...(endpoint ? { endpoint } : {}),
			...(accountId ? { accountId } : {}),
			...(email ? { email } : {}),
			...(identity.orgId ? { orgId: identity.orgId } : {}),
			...(inactiveSharedGates.length > 0 ? { [INACTIVE_SHARED_GATES_KEY]: inactiveSharedGates } : {}),
		},
		raw: payload,
	};
}

export const claudeUsageProvider: UsageProvider = {
	id: "anthropic",
	// v4 retires reports fetched independently before the daemon-only cutover.
	cacheVersion: 4,
	validatesCredentials: false,
	retainLastGoodOnFailure: false,
	fetchUsage: fetchClaudeUsage,
	parseRateLimitHeaders: parseClaudeRateLimitHeaders,
	supports: params => params.provider === "anthropic" && !!claudeUsageToken(params.credential),
};

function getClaudeModelKind(context: CredentialRankingContext | undefined): ClaudeModelKind | undefined {
	const modelId = context?.modelId;
	if (!modelId) return undefined;
	const family = classifyModel("anthropic", modelId).family;
	return family === "opus" || family === "sonnet" || family === "fable" || family === "mythos" ? family : undefined;
}

/**
 * Whether a row is the model-scoped weekly counter that meters Fable and
 * Mythos. Anthropic reports it as one `weekly_scoped` row
 * (`anthropic:7d:<slug>`), labelled with whichever of those families the plan
 * meters: live payloads say `Fable`, months of samples carry no
 * `anthropic:7d:mythos` row, and every recorded Mythos 429 returns that row's
 * reset as its `retry-after` (to the second, on both accounts of a
 * two-account pool). Opus and Sonnet rows are separate counters and stay out.
 */
function isScopedWeeklyRow(limit: UsageLimit): boolean {
	if (limit.scope.shared === true || !isScopedWeeklyKind(limit.scope.tier)) return false;
	const windowId = limit.scope.windowId ?? limit.window?.id;
	return windowId === undefined || windowId === "7d";
}

/** Claude families metered by the shared model-scoped weekly counter. */
const SCOPED_WEEKLY_TIER_KINDS = ["fable", "mythos"] as const;

/** Whether a model kind is metered by the shared model-scoped weekly counter. */
function isScopedWeeklyKind(kind: string | undefined): kind is (typeof SCOPED_WEEKLY_TIER_KINDS)[number] {
	return kind !== undefined && (SCOPED_WEEKLY_TIER_KINDS as readonly string[]).includes(kind);
}

/**
 * The model-scoped weekly rows that gate a request for this model kind. A row
 * labelled with the request's own family gates it; when the payload carries no
 * such row, every scoped weekly row does, because the label belongs to the
 * plan's metering rather than to the model that will be requested.
 */
function scopedWeeklyGates(report: UsageReport, kind: ClaudeModelKind | undefined): UsageLimit[] {
	const scoped = report.limits.filter(isScopedWeeklyRow);
	if (scoped.length === 0 || !isScopedWeeklyKind(kind)) return [];
	const labelled = scoped.filter(limit => limit.scope.tier === kind);
	return labelled.length > 0 ? labelled : scoped;
}

/**
 * Claude model-scoped rows gate the families their counter meters. Fable and
 * Mythos requests read the shared scoped weekly counter (see
 * {@link scopedWeeklyGates}), which is why a Fable-labelled row caps Mythos
 * turns too. Opus and Sonnet keep exact match, so their own caps stay
 * independent. Credential-wide exhaustion checks stay on shared umbrella
 * windows unless the request model parses to a concrete Anthropic kind,
 * preventing a scoped cap from suppressing unrelated traffic. Feeds ranking
 * pressure and the opt-in reserve-health scope (`scopeLimitsForReserve`);
 * credential-wide hard blocks use {@link scopeClaudeLimitsForModelHardBlock}.
 */
function scopeClaudeLimitsForModel(report: UsageReport, context: CredentialRankingContext | undefined): UsageLimit[] {
	const kind = getClaudeModelKind(context);
	if (!isScopedWeeklyKind(kind)) {
		return report.limits.filter(
			limit => limit.scope.shared === true || (kind !== undefined && limit.scope.tier === kind),
		);
	}
	const gates = new Set(scopedWeeklyGates(report, kind));
	return report.limits.filter(limit => limit.scope.shared === true || gates.has(limit));
}

/**
 * A Fable/Mythos weekly row is trusted for gating only at full exhaustion
 * (server `exhausted` status or used fraction >= 1) with a live reset
 * timestamp. Anything below that stays untrusted: the counters are
 * notoriously unreliable short of the cap (they report high utilization
 * while the account can still serve requests).
 */
function isConfirmedExhaustedTierRow(limit: UsageLimit, nowMs: number): boolean {
	const resetsAt = limit.window?.resetsAt;
	if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= nowMs) return false;
	if (limit.status === "exhausted") return true;
	const fraction = resolveUsedFraction(limit);
	return typeof fraction === "number" && fraction >= 1;
}

/**
 * Scope limits for proactive hard-blocking (gating). Fable and Mythos scoped
 * weekly caps participate only when {@link isConfirmedExhaustedTierRow}
 * confirms them, so a confirmed-dead account is skipped up front and a
 * reactive 429 block extends to the tier reset in markUsageLimitReached,
 * while unconfirmed rows remain ranking pressure and opt-in reserve health via
 * scopeClaudeLimitsForModel. Both families are metered by the shared scoped
 * counter, so an account at 100% of it is skipped for a Mythos turn instead of
 * eating a 429 first.
 */
function scopeClaudeLimitsForModelHardBlock(
	report: UsageReport,
	context: CredentialRankingContext | undefined,
): UsageLimit[] {
	const kind = getClaudeModelKind(context);
	if (!isScopedWeeklyKind(kind)) {
		return report.limits.filter(
			limit => limit.scope.shared === true || (kind !== undefined && limit.scope.tier === kind),
		);
	}
	const nowMs = Date.now();
	const gates = new Set(scopedWeeklyGates(report, kind).filter(limit => isConfirmedExhaustedTierRow(limit, nowMs)));
	return report.limits.filter(limit => limit.scope.shared === true || gates.has(limit));
}

function rankingUsedFraction(limit: UsageLimit): number {
	const fraction = resolveUsedFraction(limit);
	if (typeof fraction !== "number" || !Number.isFinite(fraction)) return 0.5;
	return Math.min(Math.max(fraction, 0), 1);
}

function rankingDrainRate(limit: UsageLimit, nowMs: number): number {
	const usedFraction = rankingUsedFraction(limit);
	const durationMs = limit.window?.durationMs ?? WEEK_MS;
	if (!Number.isFinite(durationMs) || durationMs <= 0) return usedFraction;
	const resetAt = limit.window?.resetsAt;
	if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return usedFraction;
	const remainingWindowMs = resetAt - nowMs;
	const clampedRemainingWindowMs = Math.min(Math.max(remainingWindowMs, 0), durationMs);
	const elapsedMs = durationMs - clampedRemainingWindowMs;
	if (elapsedMs <= 0) return usedFraction;
	const elapsedHours = elapsedMs / (60 * 60 * 1000);
	if (!Number.isFinite(elapsedHours) || elapsedHours <= 0) return usedFraction;
	return usedFraction / elapsedHours;
}

function morePressuredLimit(
	left: UsageLimit | undefined,
	right: UsageLimit | undefined,
	nowMs: number,
): UsageLimit | undefined {
	if (!left) return right;
	if (!right) return left;
	const leftDrainRate = rankingDrainRate(left, nowMs);
	const rightDrainRate = rankingDrainRate(right, nowMs);
	if (rightDrainRate !== leftDrainRate) return rightDrainRate > leftDrainRate ? right : left;
	return rankingUsedFraction(right) > rankingUsedFraction(left) ? right : left;
}

function findClaudeSecondaryLimit(
	report: UsageReport,
	context: CredentialRankingContext | undefined,
): UsageLimit | undefined {
	const nowMs = Date.now();
	return scopeClaudeLimitsForModel(report, context)
		.filter(limit => limit.scope.windowId === "7d" || limit.window?.id === "7d")
		.reduce<UsageLimit | undefined>((selected, limit) => morePressuredLimit(selected, limit, nowMs), undefined);
}

export const claudeRankingStrategy: CredentialRankingStrategy = {
	healsGlobalBlocks: true,
	/**
	 * Anthropic-only idle window after which a session's pinned credential no
	 * longer suppresses usage-based re-ranking. Anthropic caps OAuth prompt-cache
	 * retention at `ttl: "1h"` (ephemeral ~5min otherwise), so after this long
	 * without an Anthropic resolve the conversation-prefix cache is no longer
	 * guaranteed warm. Other providers retain indefinite stickiness until their
	 * own cache lifetimes are verified.
	 */
	stickyWarmMs: 60 * 60_000,
	findWindowLimits(report, context) {
		const primary = report.limits.find(limit => limit.id === "anthropic:5h");
		const secondary = findClaudeSecondaryLimit(report, context);
		return { primary, secondary };
	},
	scopeLimits: scopeClaudeLimitsForModelHardBlock,
	// Reserve health is a non-destructive fallback, not a credential hard
	// block, so it trusts the mapped tier row before confirmed exhaustion: a
	// Fable/Mythos weekly cap inside the reserve margin should move the turn to
	// a healthy candidate rather than serve until 100%.
	scopeLimitsForReserve: scopeClaudeLimitsForModel,
	/**
	 * Fable/Mythos usage-limit errors map to a per-family tier scope, mirroring
	 * the per-counter precedent in packages/ai/src/usage/google-antigravity.ts:466-497.
	 * The two scopes address one metered counter, which is why healing judges
	 * both by the same scoped weekly row.
	 */
	blockScope(context) {
		const kind = getClaudeModelKind(context);
		return isScopedWeeklyKind(kind) ? `tier:${kind}` : undefined;
	},
	/**
	 * A reactive Fable/Mythos block carries the reset the 429 reported, but
	 * Anthropic can restore the tier earlier (plan change, corrected counter),
	 * and the block then idles a usable account for days. Judge each tier scope
	 * against the limits that actually gate a request of that kind — its own
	 * weekly row plus the shared umbrella windows — so a healthy report lifts
	 * the block while a spent shared 5-hour wall keeps it.
	 *
	 * Both blocking families are metered by that same scoped counter, which the
	 * payload labels with whichever family the plan meters: a Mythos block is
	 * judged by a row headed Fable, and a block whose counter the report omits
	 * stays put rather than being lifted on partial evidence.
	 *
	 * Legacy and shared quota errors also leave account-wide blocks. A
	 * complete report with every reported quota healthy can heal that scope; a
	 * report with a single shared window can heal it, and a tier block a spent
	 * shared wall caused, only when that window's reset matches the stored
	 * block deadline.
	 */
	healableBlockScopes(report) {
		const sharedLimits = report.limits.filter(limit => limit.scope.shared === true);
		// Model-family rows still gate the account-wide scope alongside shared windows.
		const globalScope = {
			blockScope: "",
			limits: report.limits.filter(limit => limit.scope.shared === true || limit.scope.tier !== undefined),
			healthy: report.metadata?.source === "ratelimit-headers" ? false : undefined,
		};
		// A tier block is judged by the scoped weekly rows that gate its family
		// (see `scopedWeeklyGates`), plus the shared walls. A payload with no
		// scoped row leaves nothing this report can judge, so no tier scope is
		// offered and the block stands until its own clock expires.
		const scopedWeeklyLimits = report.limits.filter(isScopedWeeklyRow);
		const tierScopes: { blockScope: string; limits: UsageLimit[] }[] = [];
		for (const tier of SCOPED_WEEKLY_TIER_KINDS) {
			const labelled = scopedWeeklyLimits.filter(limit => limit.scope.tier === tier);
			const gates = labelled.length > 0 ? labelled : scopedWeeklyLimits;
			if (gates.length === 0) continue;
			tierScopes.push({ blockScope: `tier:${tier}`, limits: [...sharedLimits, ...gates] });
		}
		// The endpoint returns a report as soon as one window parses, and a tier
		// 429 can be caused by a shared wall. A payload missing a shared gate
		// leaves the block's cause unknown. One exception: a report exposing a
		// single shared window may heal a block only when that window's reset is
		// the exact deadline that created the block; without that match, the
		// missing window could still be the cap behind the 429. A tier 429 behind
		// that shared wall stores the same deadline, so its tier scope heals by
		// the same match once its own weekly row has room. If both windows were
		// spent, the stored deadline is the later reset, so an early recovery of
		// that window can still lift a block the other window holds; the next
		// 429 restores it.
		if (!claudeReportCoversSharedGates(report)) {
			if (sharedLimits.length !== 1) return [];
			// Only shared windows are matched against the block deadline.
			return [globalScope, ...tierScopes].map(scope => ({
				...scope,
				healthy: globalScope.healthy,
				resetMatchRequired: true,
			}));
		}
		return [globalScope, ...tierScopes];
	},
	windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
};

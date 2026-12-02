import { computeCacheHitRate } from "../shared/format";
import { PROVIDERS, type ProviderCounts } from "../shared/schema";
import { UsageRequestLogSchema } from "../shared/usage-schema";
import type {
  TokenBreakdown, UsageBreakdownRow, UsageOutput, UsageQuery, UsageRequestLog, UsageSummary,
} from "../shared/usage-schema";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const tokenFields = ["input", "cacheRead", "cacheWrite", "output", "reasoning", "total"] as const;
const providerCounts = (): ProviderCounts => ({ claude: 0, codex: 0, antigravity: 0 });

type UsageMetrics = Pick<UsageRequestLog, "tokens" | "costUsd" | "isError" | "speedTokPerSec" | "ttftMs">;
export function summarizeUsage(rows: readonly UsageMetrics[]): UsageSummary {
  const tokens: TokenBreakdown = {
    input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null, total: null, cacheSplitKnown: rows.length > 0,
  };
  let costUsd: number | null = null;
  let pricedRequests = 0;
  let errorRequests = 0;
  let cacheRead = 0;
  let totalInput = 0;
  let speedSum = 0;
  let speeds = 0;
  let ttftSum = 0;
  let ttfts = 0;
  for (const row of rows) {
    if (row.costUsd !== null) {
      costUsd = (costUsd ?? 0) + row.costUsd;
      pricedRequests += 1;
    }
    if (row.isError) errorRequests += 1;
    if (row.speedTokPerSec !== null) {
      speedSum += row.speedTokPerSec;
      speeds += 1;
    }
    if (row.ttftMs !== null) {
      ttftSum += row.ttftMs;
      ttfts += 1;
    }
    for (const key of tokenFields) {
      const value = row.tokens[key];
      if (value !== null) tokens[key] = (tokens[key] ?? 0) + value;
    }
    const parts = row.tokens;
    if (parts.cacheSplitKnown && parts.input !== null && parts.cacheRead !== null) {
      cacheRead += parts.cacheRead;
      totalInput += parts.input + parts.cacheRead + (parts.cacheWrite ?? 0);
    } else {
      tokens.cacheSplitKnown = false;
    }
  }
  return {
    requests: rows.length, errorRequests, pricedRequests, tokens, costUsd,
    pricingCoverage: !pricedRequests ? "none" : pricedRequests === rows.length ? "full" : "partial",
    cacheHitRate: totalInput > 0 ? cacheRead / totalInput * 100 : null,
    avgSpeedTokPerSec: speeds ? speedSum / speeds : null,
    avgTtftMs: ttfts ? ttftSum / ttfts : null,
  };
}

export interface CatalogUsageRequest extends UsageRequestLog {
  projectKey: string;
  archived: boolean;
}

function usageCalendar(timeZone: string | null, tzOffsetMinutes: number) {
  const fixedOffset = -tzOffsetMinutes * 60_000;
  let formatter: Intl.DateTimeFormat | undefined;
  try {
    if (timeZone && !/^[+-]/.test(timeZone)) {
      formatter = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  const offsetAt = (ms: number): number => {
    if (!formatter) return fixedOffset;
    const name = formatter.formatToParts(ms).find((part) => part.type === "timeZoneName")?.value;
    const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name ?? "");
    if (!match) return 0;
    const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0);
    return (match[1] === "+" ? 1 : -1) * seconds * 1000;
  };
  const localTime = (ms: number) => ms + offsetAt(ms);
  const midnight = (wallTime: number): number => {
    if (!formatter) return wallTime - fixedOffset;
    const first = wallTime - offsetAt(wallTime - DAY);
    const second = wallTime - offsetAt(wallTime + DAY);
    // Use the earlier instant for a repeated midnight and advance through a skipped midnight.
    if (localTime(Math.min(first, second)) === wallTime) return Math.min(first, second);
    return Math.max(first, second);
  };
  const transition = (before: number, after: number, initialOffset: number): number => {
    while (after - before > 1) {
      const mid = Math.floor((after + before) / 2);
      if (offsetAt(mid) === initialOffset) before = mid;
      else after = mid;
    }
    return after;
  };
  const buckets = (granularity: UsageOutput["resolvedGranularity"]) => {
    const width = granularity === "hour" ? HOUR : granularity === "day" ? DAY : WEEK;
    const origin = granularity === "week" ? 4 * DAY : 0; // Monday, 5 January 1970.
    const floor = (wallTime: number) => Math.floor((wallTime - origin) / width) * width + origin;
    const boundary = (ms: number) => {
      if (granularity !== "hour") return midnight(floor(localTime(ms)));
      const offset = offsetAt(ms);
      const start = floor(ms + offset) - offset;
      const startOffset = offsetAt(start);
      // Retain both repeated hours and split the hour at a sub-hour clock change.
      return startOffset === offset ? start : transition(start, ms, startOffset);
    };
    const next = (ms: number) => {
      if (granularity !== "hour") return midnight(floor(localTime(ms)) + width);
      const offset = offsetAt(ms);
      const end = floor(ms + offset) + HOUR - offset;
      return offsetAt(end) === offset ? end : transition(ms, end, offset);
    };
    return { boundary, next };
  };
  return { localTime, midnight, buckets };
}

function requestRange(query: UsageQuery, now: number, calendar: ReturnType<typeof usageCalendar>): { start: number | null; end: number } {
  const wallTime = calendar.localTime(now);
  const localDay = Math.floor(wallTime / DAY) * DAY;
  switch (query.range) {
    case "today": return { start: calendar.midnight(localDay), end: now };
    case "24h": return { start: now - DAY, end: now };
    case "7d": return { start: calendar.midnight(localDay - 6 * DAY), end: now };
    case "14d": return { start: calendar.midnight(localDay - 13 * DAY), end: now };
    case "30d": return { start: calendar.midnight(localDay - 29 * DAY), end: now };
    case "month": {
      const local = new Date(localDay);
      local.setUTCDate(1);
      return { start: calendar.midnight(local.getTime()), end: now };
    }
    case "custom": {
      const start = Date.parse(query.startIso!);
      const end = query.endIso !== null ? Date.parse(query.endIso) : now;
      return { start, end: Math.max(start, end) };
    }
    default: return { start: null, end: now };
  }
}

function resolveAutoGranularity(range: UsageQuery["range"], start: number | null, end: number): UsageOutput["resolvedGranularity"] {
  if (range === "today" || range === "24h") return "hour";
  if (range === "custom") {
    if (start !== null && end - start <= DAY) return "hour";
    if (start !== null && end - start > 995 * DAY) return "week";
    return "day";
  }
  return "day";
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function breakdown(
  rows: readonly CatalogUsageRequest[], total: number | null, key: (row: CatalogUsageRequest) => string,
  label: (row: CatalogUsageRequest) => string, sublabel?: (row: CatalogUsageRequest) => string | null,
): UsageBreakdownRow[] {
  const results: UsageBreakdownRow[] = [];
  for (const [id, group] of groupBy(rows, key)) {
    const { requests, errorRequests, tokens, costUsd, pricingCoverage, cacheHitRate, avgSpeedTokPerSec, avgTtftMs } = summarizeUsage(group);
    const row = group[0];
    results.push({
      id, label: label(row), sublabel: sublabel?.(row) ?? null,
      provider: group.every((item) => item.provider === row.provider) ? row.provider : null,
      requests, errorRequests, tokens, costUsd, pricingCoverage, cacheHitRate, avgSpeedTokPerSec, avgTtftMs,
      sharePercent: total ? (tokens.total ?? 0) / total * 100 : 0,
    });
  }
  return results.sort((a, b) => (b.tokens.total ?? -1) - (a.tokens.total ?? -1) || b.requests - a.requests || a.id.localeCompare(b.id));
}

function providerTotals(rows: readonly UsageRequestLog[]) {
  const requests = providerCounts();
  const tokens = providerCounts();
  const cost = providerCounts();
  for (const row of rows) {
    requests[row.provider] += 1;
    tokens[row.provider] += row.tokens.total ?? 0;
    if (row.costUsd !== null && Number.isFinite(row.costUsd) && row.costUsd > 0) {
      cost[row.provider] += row.costUsd;
    }
  }
  return { requests, tokens, cost };
}

const iso = (value: number) => new Date(value).toISOString();

function bucketResults(
  rows: readonly { row: CatalogUsageRequest; ms: number }[], start: number | null, end: number,
  granularity: UsageOutput["resolvedGranularity"], calendar: ReturnType<typeof usageCalendar>,
): UsageOutput["buckets"] {
  if (start !== null && start >= end) return [];
  const { boundary, next } = calendar.buckets(granularity);
  const groups = new Map<number, CatalogUsageRequest[]>();
  let earliest = end;
  for (const { row, ms } of rows) {
    earliest = Math.min(earliest, ms);
    const key = boundary(ms);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const first = boundary(start ?? earliest);
  // For large explicit ranges, keep the requested resolution and return only occupied buckets.
  if (start !== null || groups.size > 0) {
    const emptyKeys: number[] = [];
    let cursor = first;
    for (let i = 0; cursor < end && i < 1_000; i += 1, cursor = next(cursor)) {
      if (!groups.has(cursor)) emptyKeys.push(cursor);
    }
    if (cursor >= end) for (const key of emptyKeys) groups.set(key, []);
  }
  return [...groups].sort(([a], [b]) => a - b).map(([key, group]) => {
    const { requests, tokens, costUsd, pricedRequests, cacheHitRate } = summarizeUsage(group);
    const counts = providerTotals(group);
    const local = iso(calendar.localTime(key));
    return {
      key: iso(key), label: granularity === "hour" ? local.slice(0, 16).replace("T", " ") : local.slice(0, 10),
      startIso: iso(start === null ? key : Math.max(key, start)), endIso: iso(Math.min(next(key), end)),
      requests, tokens, costUsd, pricedRequests, cacheHitRate,
      byProvider: counts.requests, tokensByProvider: counts.tokens, costByProvider: counts.cost,
    };
  });
}

function sortValue(row: UsageRequestLog, key: UsageQuery["sort"]): string | number | null {
  switch (key) {
    case "tokens": return row.tokens.total;
    case "cost": return row.costUsd;
    case "speed": return row.speedTokPerSec;
    case "ttft": return row.ttftMs;
    case "cacheHit": return row.cacheHitRate ?? computeCacheHitRate(row.tokens);
    case "time": return row.timestamp;
  }
}

function facets(rows: readonly CatalogUsageRequest[], key: (row: CatalogUsageRequest) => string | null, label: (row: CatalogUsageRequest) => string) {
  return [...groupBy(rows, (row) => key(row) ?? "").entries()]
    .filter(([id]) => id)
    .map(([id, group]) => ({ id, label: label(group[0]), requests: group.length }))
    .sort((a, b) => b.requests - a.requests || a.id.localeCompare(b.id));
}

export function aggregateUsage(
  input: readonly CatalogUsageRequest[], query: UsageQuery, now: number,
  scannedAt: UsageOutput["scannedAt"], scanning: UsageOutput["scanning"],
): UsageOutput {
  const calendar = usageCalendar(query.timeZone, query.tzOffsetMinutes);
  const { start, end } = requestRange(query, now, calendar);
  const terms = query.search.toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 12);
  const unique = new Map<string, CatalogUsageRequest>();
  for (const row of input) {
    if (query.sessionKey && query.sessionKey !== row.sessionKey) continue;
    const prior = unique.get(row.id);
    if (!prior || (prior.tokens.total === null && row.tokens.total !== null) ||
        (prior.isSubagent && !row.isSubagent) ||
        (prior.archived && !row.archived && prior.isSubagent === row.isSubagent && row.tokens.total !== null)) {
      unique.set(row.id, row);
    }
  }
  const inRange: { row: CatalogUsageRequest; ms: number }[] = [];
  for (const row of unique.values()) {
    const ms = Date.parse(row.timestamp ?? "");
    if (!Number.isFinite(ms) || (start !== null && ms < start) || ms >= end) continue;
    if (query.statusFilter !== "all" && (query.statusFilter === "error") !== row.isError) continue;
    if (terms.length) {
      const haystack = [row.id, row.sessionTitle, row.sessionKey, row.projectPath, row.model, row.normalizedModel, row.provider, row.vendor, row.statusCode]
        .join("\n").toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }
    inRange.push({ row, ms });
  }
  const providerScope = inRange.filter(({ row }) => query.provider === "all" || query.provider === row.provider);
  const matched = providerScope.filter(({ row }) =>
    (!query.vendor || query.vendor === row.vendor) &&
    (!query.model || (row.normalizedModel ?? "unknown") === query.model || row.model === query.model) &&
    (!query.projectKey || query.projectKey === row.projectKey),
  );
  const rows = matched.map(({ row }) => row);
  const summary = summarizeUsage(rows);
  const earliest = matched.reduce((first, { ms }) => Math.min(first, ms), end);
  const resolvedGranularity = query.granularity !== "auto"
    ? query.granularity
    : resolveAutoGranularity(query.range, start, end);
  const compare = query.direction === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = sortValue(a, query.sort);
    const y = sortValue(b, query.sort);
    if (x === y) return a.id.localeCompare(b.id);
    if (x === null) return 1;
    if (y === null) return -1;
    return (x < y ? -1 : 1) * compare;
  });
  const page = Math.min(query.page, Math.max(0, Math.ceil(rows.length / query.pageSize) - 1));
  const requests = rows.slice(page * query.pageSize, (page + 1) * query.pageSize)
    .map((row) => UsageRequestLogSchema.parse({
      ...row,
      cacheHitRate: row.cacheHitRate ?? computeCacheHitRate(row.tokens),
    }));
  const available = providerScope.map(({ row }) => row);
  const byApp = breakdown(rows, summary.tokens.total, (row) => row.provider, (row) => row.provider);
  return {
    summary, resolvedGranularity, rangeStartIso: start === null ? (earliest === end ? null : iso(earliest)) : iso(start), rangeEndIso: iso(end),
    buckets: bucketResults(matched, start, end, resolvedGranularity, calendar),
    byApp: PROVIDERS.flatMap((provider) => byApp.filter((row) => row.id === provider)),
    byVendor: breakdown(rows, summary.tokens.total, (row) => row.vendor, (row) => row.vendor),
    byModel: breakdown(rows, summary.tokens.total, (row) => row.normalizedModel ?? "unknown", (row) => row.normalizedModel ?? "unknown"),
    byProject: breakdown(rows, summary.tokens.total, (row) => row.projectKey, (row) => row.projectPath),
    requests, totalRequests: summary.requests, page, pageSize: query.pageSize, scannedAt, scanning,
    facets: {
      byProvider: providerTotals(inRange.map(({ row }) => row)).requests,
      vendors: facets(available, (row) => row.vendor, (row) => row.vendor),
      models: facets(available, (row) => row.normalizedModel ?? "unknown", (row) => row.normalizedModel ?? "unknown"),
      projects: facets(available, (row) => row.projectKey, (row) => row.projectPath),
    },
  };
}

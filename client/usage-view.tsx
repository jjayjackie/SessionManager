import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { computeCacheHitRate, formatSpeed, formatUsd } from "../shared/format";
import { PROVIDERS, type ProviderFilter, type ProviderId } from "../shared/schema";
import type { UsageBreakdownRow, UsageInput, UsageQuery, UsageRequestLog } from "../shared/usage-schema";
import {
  BarTrendChart,
  DistributionBars,
  ProgressMeter,
  UsageHeatmap,
  type DistributionItem,
  type HeatmapDayItem,
  type TrendBarItem,
} from "./charts";
import { DateRangePicker, type DateRangeValue } from "./date-range-picker";
import {
  defaultCustomRangeStrings,
  errorText,
  formatCompactCount,
  formatDurationHuman,
  formatInteger,
  formatPercentValue,
  formatRequestLogTime,
  formatTime,
  migrateLegacyTimedEnd,
  parseLocalBoundaryIso,
} from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  ProviderBar,
  ProviderLogo,
  SearchBox,
  Select,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
  activeAccentColor,
  activeAccentForeground,
  providerBrandColor,
  type SelectOption,
} from "./ui";
import { useUsageQuery } from "./usage-data";
import {
  focusElement,
  readStoredJson,
  webTabPanelProps,
  webTabProps,
  writeStoredJson,
  type WebKeyEvent,
} from "./web";

type RangeValue = UsageQuery["range"];
type StatusFilter = UsageQuery["statusFilter"];
type SortKey = UsageQuery["sort"];
type KpiMetric = "cost" | "requests" | "tokens" | "cacheHit";
type AllChartView = "heatmap" | "trend";
type DrillTab = "requests" | "vendors" | "models" | "projects";

const USAGE_PAGE_SIZE = 50;
const USAGE_STORAGE_PREFIX = "sm.usage.v1:";
const USAGE_CUSTOM_END_VERSION = 2;

const REQ_TABLE_GAP = 10;
const REQ_TABLE_PAD_X = 14;
const REQ_COL_COUNT = 12;

const REQ_COL_MIN = {
  timeSingle: 74,
  timeMulti: 118,
  app: 112,
  vendor: 86,
  model: 152,
  session: 156,
  cost: 82,
  newInput: 78,
  output: 70,
  cacheRead: 76,
  cacheHit: 68,
  speed: 94,
  ttft: 76,
} as const;

interface RequestColWidths {
  table: number;
  time: number;
  app: number;
  vendor: number;
  model: number;
  session: number;
  cost: number;
  newInput: number;
  output: number;
  cacheRead: number;
  cacheHit: number;
  speed: number;
  ttft: number;
}

/**
 * Distributes viewport width across all 12 Request Logs columns with soft per-column growth caps
 * so numeric metrics stay crisp and readable while Model and Session scale gracefully without
 * creating large empty voids on wide displays or clipping on narrow viewports.
 */
function computeRequestColWidths(multiDay: boolean, viewportW: number): RequestColWidths {
  const time = multiDay ? REQ_COL_MIN.timeMulti : REQ_COL_MIN.timeSingle;
  const app = REQ_COL_MIN.app;
  const chrome = (REQ_COL_COUNT - 1) * REQ_TABLE_GAP + 2 * REQ_TABLE_PAD_X;
  const minTable =
    time +
    app +
    REQ_COL_MIN.vendor +
    REQ_COL_MIN.model +
    REQ_COL_MIN.session +
    REQ_COL_MIN.cost +
    REQ_COL_MIN.newInput +
    REQ_COL_MIN.output +
    REQ_COL_MIN.cacheRead +
    REQ_COL_MIN.cacheHit +
    REQ_COL_MIN.speed +
    REQ_COL_MIN.ttft +
    chrome;

  const table = viewportW > 0 ? Math.max(minTable, Math.floor(viewportW)) : minTable;
  const extra = Math.max(0, table - minTable);

  const grow = (weight: number, cap: number) => Math.min(cap, Math.floor(extra * weight));
  const vendorGrow = grow(0.06, 34);
  const modelGrow = grow(0.24, 108);
  const costGrow = grow(0.06, 22);
  const newInputGrow = grow(0.05, 20);
  const outputGrow = grow(0.05, 20);
  const cacheReadGrow = grow(0.05, 20);
  const cacheHitGrow = grow(0.05, 18);
  const speedGrow = grow(0.06, 22);
  const ttftGrow = grow(0.06, 20);

  const nonSessionGrow =
    vendorGrow +
    modelGrow +
    costGrow +
    newInputGrow +
    outputGrow +
    cacheReadGrow +
    cacheHitGrow +
    speedGrow +
    ttftGrow;
  // Session absorbs the remaining width so column sum + chrome always matches `table` to the pixel.
  const sessionGrow = extra - nonSessionGrow;

  return {
    table,
    time,
    app,
    vendor: REQ_COL_MIN.vendor + vendorGrow,
    model: REQ_COL_MIN.model + modelGrow,
    session: REQ_COL_MIN.session + sessionGrow,
    cost: REQ_COL_MIN.cost + costGrow,
    newInput: REQ_COL_MIN.newInput + newInputGrow,
    output: REQ_COL_MIN.output + outputGrow,
    cacheRead: REQ_COL_MIN.cacheRead + cacheReadGrow,
    cacheHit: REQ_COL_MIN.cacheHit + cacheHitGrow,
    speed: REQ_COL_MIN.speed + speedGrow,
    ttft: REQ_COL_MIN.ttft + ttftGrow,
  };
}
const VALID_RANGES = new Set<string>(["today", "24h", "7d", "14d", "30d", "month", "all", "custom"]);
const VALID_PROVIDERS = new Set<string>(["all", ...PROVIDERS]);
const VALID_METRICS = new Set<string>(["cost", "requests", "tokens", "cacheHit"]);
const VALID_DRILL_TABS = new Set<string>(["requests", "vendors", "models", "projects"]);

interface RememberedUsageState {
  range: RangeValue;
  customStart: string;
  customEnd: string;
  customEndVersion: number;
  followNow: boolean;
  provider: ProviderFilter;
  metric: KpiMetric;
  drillTab: DrillTab;
}

function defaultUsageState(): RememberedUsageState {
  const custom = defaultCustomRangeStrings();
  return {
    range: "today",
    customStart: custom.start,
    customEnd: custom.end,
    customEndVersion: USAGE_CUSTOM_END_VERSION,
    followNow: false,
    provider: "all",
    metric: "tokens",
    drillTab: "requests",
  };
}

const rememberedUsage = new Map<string, RememberedUsageState>();

function loadRememberedUsage(hostId: string): RememberedUsageState {
  const mem = rememberedUsage.get(hostId);
  if (mem) return mem;
  const fallback = defaultUsageState();
  const rawStored = readStoredJson<Partial<RememberedUsageState>>(`${USAGE_STORAGE_PREFIX}${hostId}`);
  const stored = rawStored && typeof rawStored === "object" && !Array.isArray(rawStored) ? rawStored : null;
  const needsEndMigration = Boolean(stored && stored.customEndVersion !== USAGE_CUSTOM_END_VERSION);
  const storedFollowNow = Boolean(stored && typeof stored.followNow === "boolean" && stored.followNow);
  const storedStart = stored && typeof stored.customStart === "string" ? stored.customStart.trim() : "";
  const rawStoredEnd = stored && typeof stored.customEnd === "string" ? stored.customEnd.trim() : "";
  const storedEnd = needsEndMigration && rawStoredEnd ? migrateLegacyTimedEnd(rawStoredEnd) : rawStoredEnd;
  const storedStartIso = storedStart ? parseLocalBoundaryIso(storedStart, "start") : null;
  const storedEndIso = storedEnd ? parseLocalBoundaryIso(storedEnd, "end") : null;
  const storedEndParseable = Boolean(storedEndIso);
  const storedFixedValid = Boolean(storedStartIso && storedEndIso && Date.parse(storedStartIso) < Date.parse(storedEndIso));
  const storedFollowValid = Boolean(storedFollowNow && storedStartIso && Date.parse(storedStartIso) <= Date.now());
  const storedCustomValid = storedFollowNow ? storedFollowValid : storedFixedValid;
  const storedRange =
    stored && typeof stored.range === "string" && VALID_RANGES.has(stored.range) ? (stored.range as RangeValue) : fallback.range;
  const state: RememberedUsageState = {
    range: storedRange === "custom" && !storedCustomValid ? fallback.range : storedRange,
    customStart: storedCustomValid ? storedStart : fallback.customStart,
    customEnd:
      storedFollowNow && storedCustomValid
        ? storedEndParseable
          ? storedEnd
          : rawStoredEnd === ""
            ? ""
            : fallback.customEnd
        : storedFixedValid
          ? storedEnd
          : fallback.customEnd,
    customEndVersion: USAGE_CUSTOM_END_VERSION,
    followNow: storedCustomValid ? storedFollowNow : false,
    provider:
      stored && typeof stored.provider === "string" && VALID_PROVIDERS.has(stored.provider)
        ? (stored.provider as ProviderFilter)
        : fallback.provider,
    metric: stored && typeof stored.metric === "string" && VALID_METRICS.has(stored.metric) ? (stored.metric as KpiMetric) : fallback.metric,
    drillTab:
      stored && typeof stored.drillTab === "string" && VALID_DRILL_TABS.has(stored.drillTab)
        ? (stored.drillTab as DrillTab)
        : fallback.drillTab,
  };
  rememberedUsage.set(hostId, state);
  if (needsEndMigration) {
    writeStoredJson(`${USAGE_STORAGE_PREFIX}${hostId}`, state);
  }
  return state;
}

function saveRememberedUsage(hostId: string, state: RememberedUsageState) {
  rememberedUsage.set(hostId, state);
  writeStoredJson(`${USAGE_STORAGE_PREFIX}${hostId}`, state);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function normalizeSingleLine(text: string | null | undefined): string {
  return text ? text.replace(/\s+/g, " ").trim() : "";
}

function safeEndIsoAfter(startIso: string, candidateEndIso: string | null): string {
  if (candidateEndIso && Date.parse(startIso) < Date.parse(candidateEndIso)) {
    return candidateEndIso;
  }
  return new Date(Date.parse(startIso) + 60_000).toISOString();
}

interface ActiveDateRange {
  range: RangeValue;
  start: string;
  end: string;
  startIso: string;
  endIso: string;
  followNow: boolean;
}

function buildActiveDateRange(saved: RememberedUsageState, overrideRange?: RangeValue): ActiveDateRange {
  const def = defaultCustomRangeStrings();
  const defStartIso = parseLocalBoundaryIso(def.start, "start")!;
  const defEndIso = parseLocalBoundaryIso(def.end, "end")!;
  const s = parseLocalBoundaryIso(saved.customStart, "start");
  const trimmedEnd = saved.customEnd.trim();
  const e = trimmedEnd ? parseLocalBoundaryIso(trimmedEnd, "end") : null;
  const range = overrideRange ?? saved.range;
  if (saved.followNow) {
    if (s && Date.parse(s) <= Date.now()) {
      const dormantEnd = e ? trimmedEnd : trimmedEnd === "" ? "" : def.end;
      return {
        range,
        start: saved.customStart.trim(),
        end: dormantEnd,
        startIso: s,
        endIso: safeEndIsoAfter(s, e ?? defEndIso),
        followNow: true,
      };
    }
    return {
      range: range === "custom" ? "today" : range,
      start: def.start,
      end: def.end,
      startIso: defStartIso,
      endIso: defEndIso,
      followNow: false,
    };
  }
  if (s && e && Date.parse(s) < Date.parse(e)) {
    return {
      range,
      start: saved.customStart.trim(),
      end: trimmedEnd,
      startIso: s,
      endIso: e,
      followNow: false,
    };
  }
  return {
    range: range === "custom" ? "today" : range,
    start: def.start,
    end: def.end,
    startIso: defStartIso,
    endIso: defEndIso,
    followNow: false,
  };
}

function formatVendorLabel(vendor: string, sessionLogLabel: string): string {
  return vendor === "session_log" ? sessionLogLabel : vendor;
}

function formatModelLabel(model: string | null, unknownLabel: string): string {
  return !model || model === "unknown" ? unknownLabel : model;
}

/** Shared precision-preserving USD formatter for bucket totals and per-provider breakdowns. */
function formatDetailedUsd(val: number, locale: string): string {
  if (val > 0 && val < 0.000001) return `<${formatUsd(0.000001, locale)}`;
  const clean = Math.round(val * 1_000_000_000) / 1_000_000_000;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 9,
  }).format(clean);
}

/** Compact step-aware currency tick formatter guaranteed to fit the 50px Y-axis without duplicates. */
function formatCostAxisTick(val: number, step: number | undefined, locale: string): string {
  if (val <= 0) return "$0";
  if (val >= 1000) {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(val);
  }
  const effStep = step && step > 0 ? step : val;
  if (effStep < 0.001) {
    return `$${val.toExponential(1)}`;
  }
  const digits = effStep >= 1 ? 0 : Math.min(4, Math.max(2, Math.ceil(-Math.log10(effStep))));
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  }).format(val);
}

export function UsageView({
  theme,
  hostId,
  mode,
  sessionFilterKey,
  sessionFilterTitle,
  sessionFilterProvider,
  onClearSessionFilter,
  onOpenSession,
}: {
  theme: PluginTheme;
  hostId: string;
  mode: "compact" | "medium" | "wide";
  sessionFilterKey: string | null;
  sessionFilterTitle?: string | null;
  sessionFilterProvider?: ProviderId | null;
  onClearSessionFilter(): void;
  onOpenSession(sessionKey: string): void;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const saved = useMemo(() => loadRememberedUsage(hostId), [hostId]);
  const tzOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);
  const timeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch {
      return null;
    }
  }, []);

  const [dateRange, setDateRange] = useState<ActiveDateRange>(() =>
    buildActiveDateRange(saved, sessionFilterKey ? "all" : undefined),
  );
  const range = dateRange.range;
  const [provider, setProvider] = useState<ProviderFilter>(() =>
    sessionFilterKey ? (sessionFilterProvider ?? "all") : saved.provider,
  );
  const [vendor, setVendor] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [sort, setSort] = useState<SortKey>("time");
  const [direction, setDirection] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(0);
  const [metric, setMetric] = useState<KpiMetric>(saved.metric);
  const [allChartView, setAllChartView] = useState<AllChartView>("heatmap");
  const [drillTab, setDrillTab] = useState<DrillTab>(saved.drillTab);
  const [kpiExpanded, setKpiExpanded] = useState(false);
  const [reqTableViewportW, setReqTableViewportW] = useState(0);
  const [syncedSessionKey, setSyncedSessionKey] = useState<string | null>(sessionFilterKey);
  const sessionTransitionPending = sessionFilterKey !== syncedSessionKey;
  const chartTabsId = useId();
  const heatmapTabId = `${chartTabsId}-heatmap`;
  const trendTabId = `${chartTabsId}-trend`;
  const chartPanelId = `${chartTabsId}-panel`;
  const heatmapTabRef = useRef<View | null>(null);
  const trendTabRef = useRef<View | null>(null);
  const handleChartTabKeyDown = useCallback((current: AllChartView, event: WebKeyEvent) => {
    const key = event.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    event.preventDefault?.();
    const next: AllChartView =
      key === "Home" ? "heatmap" : key === "End" ? "trend" : current === "heatmap" ? "trend" : "heatmap";
    setAllChartView(next);
    focusElement(next === "heatmap" ? heatmapTabRef.current : trendTabRef.current);
  }, []);

  // Synchronize external sessionFilterKey changes (entering a session from DetailPane or clearing
  // from host tabs) atomically while `sessionTransitionPending` suspends querying & rendering so
  // no intermediate wrong-scope query ever fires or flashes cached data.
  useEffect(() => {
    if (sessionFilterKey === syncedSessionKey) return;
    if (sessionFilterKey) {
      setDateRange((cur) => ({ ...cur, range: "all", followNow: false }));
      setProvider(sessionFilterProvider ?? "all");
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setPage(0);
    } else {
      const latestSaved = loadRememberedUsage(hostId);
      setDateRange(buildActiveDateRange(latestSaved));
      setProvider(latestSaved.provider);
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setStatusFilter("all");
      setSearch("");
      setSearchResetToken((token) => token + 1);
      setPage(0);
    }
    setSyncedSessionKey(sessionFilterKey);
  }, [hostId, sessionFilterKey, sessionFilterProvider, syncedSessionKey]);

  useEffect(() => {
    if (!sessionFilterKey && !sessionTransitionPending) {
      saveRememberedUsage(hostId, {
        range: dateRange.range,
        customStart: dateRange.start,
        customEnd: dateRange.end,
        customEndVersion: USAGE_CUSTOM_END_VERSION,
        followNow: dateRange.followNow,
        provider,
        metric,
        drillTab,
      });
    }
  }, [hostId, dateRange.range, dateRange.start, dateRange.end, dateRange.followNow, provider, metric, drillTab, sessionFilterKey, sessionTransitionPending]);

  const queryInput: UsageInput = useMemo(
    () => ({
      range: dateRange.range,
      startIso: dateRange.range === "custom" ? dateRange.startIso : null,
      endIso: dateRange.range === "custom" ? (dateRange.followNow ? null : dateRange.endIso) : null,
      granularity: "auto",
      tzOffsetMinutes,
      timeZone,
      provider,
      vendor,
      model,
      projectKey,
      sessionKey: sessionFilterKey,
      statusFilter,
      search,
      sort,
      direction,
      page,
      pageSize: USAGE_PAGE_SIZE,
    }),
    [
      dateRange.range,
      dateRange.startIso,
      dateRange.endIso,
      dateRange.followNow,
      tzOffsetMinutes,
      timeZone,
      provider,
      vendor,
      model,
      projectKey,
      sessionFilterKey,
      statusFilter,
      search,
      sort,
      direction,
      page,
    ],
  );

  const query = useUsageQuery(hostId, queryInput, !sessionTransitionPending);
  const data = query.data;
  const inRangeScope = useMemo(
    () =>
      JSON.stringify([
        hostId,
        sessionFilterKey ?? null,
        range,
        range === "custom" ? dateRange.startIso : null,
        range === "custom" ? (dateRange.followNow ? null : dateRange.endIso) : null,
        statusFilter,
        search,
      ]),
    [dateRange.endIso, dateRange.followNow, dateRange.startIso, hostId, range, search, sessionFilterKey, statusFilter],
  );
  const providerScope = useMemo(() => JSON.stringify([inRangeScope, provider]), [inRangeScope, provider]);
  const filterScope = useMemo(
    () => JSON.stringify([providerScope, vendor, model, projectKey]),
    [model, projectKey, providerScope, vendor],
  );
  const [settledScopes, setSettledScopes] = useState<{
    filter: string;
    provider: string;
    inRange: string;
  } | null>(null);
  useEffect(() => {
    if (!sessionTransitionPending && !query.isPlaceholderData && data) {
      setSettledScopes({ filter: filterScope, provider: providerScope, inRange: inRangeScope });
    }
  }, [data, filterScope, inRangeScope, providerScope, query.isPlaceholderData, sessionTransitionPending]);
  const isScopePending = sessionTransitionPending || Boolean(query.isPlaceholderData && settledScopes?.filter !== filterScope);
  const isFacetScopePending = sessionTransitionPending || Boolean(query.isPlaceholderData && settledScopes?.provider !== providerScope);
  const isProviderBarPending = sessionTransitionPending || Boolean(query.isPlaceholderData && settledScopes?.inRange !== inRangeScope);
  const scopedData = isScopePending ? undefined : data;
  const facetData = isFacetScopePending ? undefined : data;
  const providerFacetCounts = isProviderBarPending ? undefined : data?.facets.byProvider;

  const compact = mode === "compact";
  const wide = mode === "wide";
  const px = compact ? 12 : 16;
  const inferredSessionProvider = sessionFilterKey
    ? (sessionFilterProvider ?? scopedData?.byApp[0]?.provider ?? scopedData?.requests[0]?.provider ?? null)
    : null;
  const accentProvider: ProviderFilter =
    provider !== "all" ? provider : (inferredSessionProvider ?? "all");
  const accentColor = activeAccentColor(theme, accentProvider);
  const accentForeground = activeAccentForeground(theme, accentProvider);

  const commitSearch = useCallback((value: string) => {
    setSearch((cur) => {
      if (cur === value) return cur;
      setPage(0);
      return value;
    });
  }, []);

  const exitSessionScope = useCallback(
    (overrideProvider?: ProviderFilter) => {
      const latestSaved = loadRememberedUsage(hostId);
      setDateRange(buildActiveDateRange(latestSaved));
      setProvider(overrideProvider ?? latestSaved.provider);
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setStatusFilter("all");
      setSearch("");
      setSearchResetToken((token) => token + 1);
      setPage(0);
      setSyncedSessionKey(null);
      onClearSessionFilter();
    },
    [hostId, onClearSessionFilter],
  );

  const changeProvider = useCallback(
    (next: ProviderFilter) => {
      if (sessionFilterKey) {
        if (next === provider) return;
        if (inferredSessionProvider && next === inferredSessionProvider) {
          setProvider(next);
          setVendor(null);
          setModel(null);
          setProjectKey(null);
          setPage(0);
          return;
        }
        exitSessionScope(next);
        return;
      }
      setProvider(next);
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setPage(0);
    },
    [exitSessionScope, inferredSessionProvider, provider, sessionFilterKey],
  );

  const handleDateRangeChange = useCallback((next: DateRangeValue) => {
    if (next.range !== "custom") {
      setDateRange((cur) => ({
        ...cur,
        range: next.range,
        followNow: false,
      }));
      setPage(0);
      return;
    }
    const sIso = parseLocalBoundaryIso(next.customStart, "start");
    const trimmedEnd = next.customEnd.trim();
    const eIso = trimmedEnd ? parseLocalBoundaryIso(trimmedEnd, "end") : null;
    if (next.followNow) {
      if (sIso && Date.parse(sIso) <= Date.now()) {
        setDateRange((cur) => {
          const preservedEnd = eIso || trimmedEnd === "" ? trimmedEnd : cur.end;
          return {
            range: "custom",
            start: next.customStart.trim(),
            end: preservedEnd,
            startIso: sIso,
            endIso: safeEndIsoAfter(sIso, eIso ?? cur.endIso),
            followNow: true,
          };
        });
        setPage(0);
      }
      return;
    }
    if (sIso && eIso && Date.parse(sIso) < Date.parse(eIso)) {
      setDateRange({
        range: "custom",
        start: next.customStart.trim(),
        end: trimmedEnd,
        startIso: sIso,
        endIso: eIso,
        followNow: false,
      });
      setPage(0);
    }
  }, []);

  const resetFilters = useCallback(() => {
    const defCustom = defaultCustomRangeStrings();
    const defStartIso = parseLocalBoundaryIso(defCustom.start, "start")!;
    const defEndIso = parseLocalBoundaryIso(defCustom.end, "end")!;
    setDateRange({
      range: "today",
      start: defCustom.start,
      end: defCustom.end,
      startIso: defStartIso,
      endIso: defEndIso,
      followNow: false,
    });
    setAllChartView("heatmap");
    setProvider("all");
    setVendor(null);
    setModel(null);
    setProjectKey(null);
    setStatusFilter("all");
    setSearch("");
    setSearchResetToken((token) => token + 1);
    setSort("time");
    setDirection("desc");
    setPage(0);
    if (sessionFilterKey) {
      setSyncedSessionKey(null);
      onClearSessionFilter();
    }
  }, [onClearSessionFilter, sessionFilterKey]);

  const hasActiveFilters =
    range !== "today" ||
    provider !== "all" ||
    Boolean(vendor) ||
    Boolean(model) ||
    Boolean(projectKey) ||
    Boolean(sessionFilterKey) ||
    statusFilter !== "all" ||
    Boolean(search);

  const providerLabels = useMemo<Record<ProviderFilter, string>>(
    () => ({
      all: t("provider.all"),
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  const engineLabels = useMemo<Record<ProviderId, string>>(
    () => ({
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  const dateRangeValue = useMemo<DateRangeValue>(
    () => ({
      range: dateRange.range,
      customStart: dateRange.start,
      customEnd: dateRange.end,
      followNow: dateRange.followNow,
    }),
    [dateRange.range, dateRange.start, dateRange.end, dateRange.followNow],
  );

  const sessionLogLabel = t("usage.vendorSessionLog");
  const unknownModelLabel = t("usage.unknownModel");

  const vendorOptions = useMemo<SelectOption<string>[]>(() => {
    const facets = facetData?.facets.vendors ?? [];
    const options: SelectOption<string>[] = [
      { value: "", label: t("usage.filterAll") },
      ...facets.map((item) => ({
        value: item.id,
        label: `${formatVendorLabel(item.label, sessionLogLabel)} (${item.requests})`,
      })),
    ];
    if (vendor && !facets.some((item) => item.id === vendor)) {
      options.push({ value: vendor, label: formatVendorLabel(vendor, sessionLogLabel) });
    }
    return options;
  }, [facetData?.facets.vendors, sessionLogLabel, t, vendor]);

  const modelOptions = useMemo<SelectOption<string>[]>(() => {
    const facets = facetData?.facets.models ?? [];
    const options: SelectOption<string>[] = [
      { value: "", label: t("usage.filterAll") },
      ...facets.map((item) => ({
        value: item.id,
        label: `${formatModelLabel(item.label, unknownModelLabel)} (${item.requests})`,
      })),
    ];
    if (model && !facets.some((item) => item.id === model)) {
      options.push({ value: model, label: formatModelLabel(model, unknownModelLabel) });
    }
    return options;
  }, [facetData?.facets.models, model, t, unknownModelLabel]);

  const projectOptions = useMemo<SelectOption<string>[]>(() => {
    const facets = facetData?.facets.projects ?? [];
    const options: SelectOption<string>[] = [
      { value: "", label: t("usage.filterAll") },
      ...facets.map((item) => ({
        value: item.id,
        label: `${baseName(item.label)} (${item.requests})`,
        hint: item.label,
      })),
    ];
    if (projectKey && !facets.some((item) => item.id === projectKey)) {
      const cleanLabel = projectKey.replace(/^cwd:/, "");
      options.push({ value: projectKey, label: baseName(cleanLabel), hint: cleanLabel });
    }
    return options;
  }, [facetData?.facets.projects, projectKey, t]);

  const statusOptions = useMemo<SelectOption<StatusFilter>[]>(
    () => [
      { value: "all", label: t("usage.statusAll") },
      { value: "ok", label: t("usage.statusOk") },
      { value: "error", label: t("usage.statusError") },
    ],
    [t],
  );

  const sortOptions = useMemo<SelectOption<SortKey>[]>(
    () => [
      { value: "time", label: t("usage.sort.time") },
      { value: "tokens", label: t("usage.sort.tokens") },
      { value: "cost", label: t("usage.sort.cost") },
      { value: "cacheHit", label: t("usage.sort.cacheHit") },
      { value: "speed", label: t("usage.sort.speed") },
      { value: "ttft", label: t("usage.sort.ttft") },
    ],
    [t],
  );

  const facetProviderTotal = useMemo(() => {
    if (!providerFacetCounts) return 0;
    return providerFacetCounts.claude + providerFacetCounts.codex + providerFacetCounts.antigravity;
  }, [providerFacetCounts]);

  const customSpanMs =
    range === "custom"
      ? (dateRange.followNow ? Date.now() : Date.parse(dateRange.endIso)) - Date.parse(dateRange.startIso)
      : Number.NaN;
  const fallbackGranularity: "hour" | "day" | "week" =
    range === "today" || range === "24h"
      ? "hour"
      : range === "custom" && Number.isFinite(customSpanMs) && customSpanMs <= 86_400_000
        ? "hour"
        : range === "custom" && Number.isFinite(customSpanMs) && customSpanMs > 995 * 86_400_000
          ? "week"
          : "day";
  const resolvedGranularity = scopedData?.resolvedGranularity ?? fallbackGranularity;
  const isMultiProviderScope = provider === "all" && !sessionFilterKey;
  const canStackMetric = metric === "cost" || metric === "requests" || metric === "tokens";
  const effectiveStacked = isMultiProviderScope && canStackMetric;
  const showHeatmap = range === "all" && allChartView === "heatmap" && (!scopedData || resolvedGranularity === "day");

  const multiDayWindow = useMemo(() => {
    if (range === "today") return false;
    if (range !== "24h" && range !== "custom") return true;
    const startIso = scopedData?.rangeStartIso;
    const endIso = scopedData?.rangeEndIso;
    if (startIso && endIso) {
      const s = new Date(startIso);
      const e = new Date(Date.parse(endIso) - 1);
      if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime())) {
        if (s.getFullYear() !== e.getFullYear() || s.getMonth() !== e.getMonth() || s.getDate() !== e.getDate()) return true;
      }
    }
    return false;
  }, [range, scopedData?.rangeEndIso, scopedData?.rangeStartIso]);

  const trendItems = useMemo<TrendBarItem[]>(() => {
    const buckets = scopedData?.buckets;
    if (!buckets?.length) return [];
    const shortHour = resolvedGranularity === "hour" && (range === "today" || range === "24h" || (range === "custom" && !multiDayWindow));
    const spansMultipleYears =
      resolvedGranularity !== "hour" &&
      buckets.length > 1 &&
      buckets[0].label.slice(0, 4) !== buckets[buckets.length - 1].label.slice(0, 4);
    const rangeStartMs = scopedData?.rangeStartIso ? Date.parse(scopedData.rangeStartIso) : Number.NaN;
    const rangeEndMs = scopedData?.rangeEndIso ? Date.parse(scopedData.rangeEndIso) : Number.NaN;
    let prevYear = "";
    return buckets.map((b, idx) => {
      const year = b.label.slice(0, 4);
      const isYearBoundary = spansMultipleYears && (idx === 0 || idx === buckets.length - 1 || (prevYear !== "" && year !== prevYear));
      prevYear = year;
      const prevEndMs = idx > 0 ? Date.parse(buckets[idx - 1].endIso) : Number.NaN;
      const curStartMs = Date.parse(b.startIso);
      const curEndMs = Date.parse(b.endIso);
      const gapBefore =
        idx === 0
          ? Number.isFinite(rangeStartMs) && Number.isFinite(curStartMs) && curStartMs - rangeStartMs > 60_000
          : Number.isFinite(prevEndMs) && Number.isFinite(curStartMs) && curStartMs - prevEndMs > 60_000;
      const gapAfter =
        idx === buckets.length - 1 && Number.isFinite(rangeEndMs) && Number.isFinite(curEndMs) && rangeEndMs - curEndMs > 60_000;
      const axisLabel = shortHour ? b.label.slice(11, 16) : isYearBoundary ? b.label.slice(0, 10) : b.label.slice(5);
      let value = 0;
      let valueText = "—";
      let hasData = false;
      let providerValues: Record<ProviderId, number> | undefined;
      let partialCoverageLabel: string | undefined;
      if (metric === "tokens") {
        value = b.tokens.total ?? 0;
        valueText = b.requests > 0 && b.tokens.total === null ? "—" : formatCompactCount(b.tokens.total ?? 0, locale);
        hasData = b.requests > 0 && b.tokens.total !== null;
        providerValues = b.tokensByProvider;
      } else if (metric === "cost") {
        value = b.costUsd ?? 0;
        valueText = b.requests === 0 ? "—" : b.costUsd != null ? formatDetailedUsd(b.costUsd, locale) : t("usage.unpriced");
        hasData = b.requests > 0 && b.costUsd !== null;
        providerValues = b.costByProvider;
        if (b.pricedRequests > 0 && b.pricedRequests < b.requests) {
          partialCoverageLabel = t("usage.kpi.partialCost", { priced: b.pricedRequests, total: b.requests });
        }
      } else if (metric === "requests") {
        value = b.requests;
        valueText = formatInteger(b.requests, locale);
        hasData = b.requests > 0;
        providerValues = b.byProvider;
      } else {
        value = b.cacheHitRate ?? 0;
        valueText = formatPercentValue(b.cacheHitRate, 1);
        hasData = b.requests > 0 && b.cacheHitRate !== null;
      }
      const detailParts = [
        `${formatInteger(b.requests, locale)} ${t("usage.reqUnit")}`,
        b.tokens.total != null ? formatCompactCount(b.tokens.total, locale) : null,
        b.costUsd != null ? formatDetailedUsd(b.costUsd, locale) : null,
        b.cacheHitRate != null ? `${t("usage.cacheShort")} ${formatPercentValue(b.cacheHitRate, 1)}` : null,
      ].filter(Boolean);

      return {
        key: b.key,
        axisLabel,
        fullLabel: b.label,
        value,
        valueText,
        detailText: detailParts.join(" · "),
        hasData,
        providerValues,
        partialCoverageLabel,
        gapBefore,
        gapAfter,
      };
    });
  }, [locale, metric, multiDayWindow, range, resolvedGranularity, scopedData?.buckets, scopedData?.rangeEndIso, scopedData?.rangeStartIso, t]);

  const heatmapItems = useMemo<HeatmapDayItem[]>(() => {
    const buckets = scopedData?.buckets;
    if (!showHeatmap || !buckets?.length) return [];
    const items: HeatmapDayItem[] = [];
    for (let i = 0; i < trendItems.length && i < buckets.length; i += 1) {
      const item = trendItems[i];
      const bucket = buckets[i];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.fullLabel)) continue;
      items.push({
        date: item.fullLabel,
        fullLabel: item.fullLabel,
        value: item.value,
        valueText: item.valueText,
        detailText: item.detailText,
        hasData: item.hasData,
        hasActivity: bucket.requests > 0,
        providerValues: effectiveStacked ? item.providerValues : undefined,
        partialCoverageLabel: item.partialCoverageLabel,
      });
    }
    return items;
  }, [effectiveStacked, scopedData?.buckets, showHeatmap, trendItems]);

  const formatActiveHeatmapDays = useCallback(
    (count: number) => (count > 0 ? t("usage.heatmap.activeDays", { count }) : ""),
    [t],
  );

  const formatChartAxis = useCallback(
    (val: number, step?: number) => {
      if (metric === "cost") return formatCostAxisTick(val, step, locale);
      if (metric === "cacheHit") {
        if (val <= 0) return "0%";
        if (step !== undefined && step > 0 && step < 0.001) {
          return `${val.toExponential(1)}%`;
        }
        const digits =
          step !== undefined && step > 0 && step < 1
            ? Math.min(3, Math.max(1, Math.ceil(-Math.log10(step))))
            : 0;
        return formatPercentValue(val, digits);
      }
      return formatCompactCount(val, locale);
    },
    [locale, metric],
  );

  const formatProviderValue = useCallback(
    (val: number) => {
      if (metric === "cost") return formatDetailedUsd(val, locale);
      if (metric === "requests" || metric === "tokens") return formatInteger(Math.round(val), locale);
      return formatPercentValue(val, 1);
    },
    [locale, metric],
  );

  const modelDistItems = useMemo<DistributionItem[]>(() => {
    return (scopedData?.byModel ?? []).slice(0, 8).map((row) => ({
      id: row.id,
      label: formatModelLabel(row.label, unknownModelLabel),
      valueText: formatCompactCount(row.tokens.total, locale),
      secondaryText: [
        `${formatInteger(row.requests, locale)} ${t("usage.reqUnit")}`,
        row.costUsd != null ? formatUsd(row.costUsd, locale) : t("usage.unpriced"),
        row.cacheHitRate != null ? `${t("usage.cacheShort")} ${formatPercentValue(row.cacheHitRate, 1)}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      sharePercent: row.sharePercent,
      provider: row.provider,
      active: model === row.id,
    }));
  }, [locale, model, scopedData?.byModel, t, unknownModelLabel]);

  const appDistItems = useMemo<DistributionItem[]>(() => {
    return (scopedData?.byApp ?? []).map((row) => {
      const prov = row.provider;
      return {
        id: row.id,
        label: prov ? providerLabels[prov] : row.label,
        valueText: formatCompactCount(row.tokens.total, locale),
        secondaryText: [
          `${formatInteger(row.requests, locale)} ${t("usage.reqUnit")}`,
          row.costUsd != null ? formatUsd(row.costUsd, locale) : t("usage.unpriced"),
          row.cacheHitRate != null ? `${t("usage.cacheShort")} ${formatPercentValue(row.cacheHitRate, 1)}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        sharePercent: row.sharePercent,
        provider: prov,
        active: provider === row.id,
      };
    });
  }, [locale, provider, providerLabels, scopedData?.byApp, t]);

  const summary = scopedData?.summary;
  const totalPages = Math.max(1, Math.ceil((scopedData?.totalRequests ?? 0) / USAGE_PAGE_SIZE));
  const requestedPage = Math.min(page, totalPages - 1);
  const displayedPage = Math.min(scopedData?.page ?? requestedPage, totalPages - 1);
  const isPagePending = Boolean(query.isPlaceholderData && !isScopePending && displayedPage !== requestedPage);
  const requests = useMemo(() => scopedData?.requests ?? [], [scopedData?.requests]);

  const pager =
    totalPages > 1 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button
          theme={theme}
          compact
          iconOnly
          icon="ChevronLeft"
          label={t("list.previous")}
          disabled={isPagePending || displayedPage <= 0}
          onPress={() => setPage(Math.max(0, displayedPage - 1))}
        />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: displayedPage + 1, pages: totalPages })}
        </Text>
        {isPagePending ? <ActivityIndicator size="small" color={c.foregroundMuted} /> : null}
        <Button
          theme={theme}
          compact
          iconOnly
          icon="ChevronRight"
          label={t("list.next")}
          disabled={isPagePending || displayedPage >= totalPages - 1}
          onPress={() => setPage(Math.min(totalPages - 1, displayedPage + 1))}
        />
      </View>
    ) : null;

  const costDisplay =
    !summary || summary.requests === 0
      ? "—"
      : summary.costUsd != null
        ? formatUsd(summary.costUsd, locale)
        : t("usage.unpriced");

  const tokensDisplay =
    !summary
      ? "—"
      : summary.requests === 0
        ? "0"
        : summary.tokens.total != null
          ? formatCompactCount(summary.tokens.total, locale)
          : "—";

  const kpiCards: Array<{ key: KpiMetric; label: string; value: string; sub: string }> = [
    {
      key: "cost",
      label: t("usage.kpi.cost"),
      value: costDisplay,
      sub:
        !summary || summary.requests === 0
          ? "—"
          : summary.pricingCoverage === "partial"
            ? t("usage.kpi.partialCost", { priced: summary.pricedRequests, total: summary.requests })
            : summary.pricingCoverage === "none"
              ? t("usage.unpriced")
              : t("usage.kpi.estimatedRef"),
    },
    {
      key: "requests",
      label: t("usage.kpi.requests"),
      value: summary ? formatInteger(summary.requests, locale) : "—",
      sub: summary && summary.errorRequests > 0 ? t("usage.kpi.errors", { count: summary.errorRequests }) : t("usage.kpi.deduped"),
    },
    {
      key: "tokens",
      label: t("usage.kpi.tokens"),
      value: tokensDisplay,
      sub:
        summary?.tokens.input != null || summary?.tokens.output != null
          ? `${t("ctx.inShort")} ${formatCompactCount(summary.tokens.input, locale)} · ${t("ctx.outShort")} ${formatCompactCount(summary.tokens.output, locale)}`
          : "—",
    },
    {
      key: "cacheHit",
      label: t("usage.kpi.cacheHit"),
      value: formatPercentValue(summary?.cacheHitRate, 1),
      sub:
        summary?.tokens.cacheRead != null
          ? `${t("usage.kpi.cacheRead")} ${formatCompactCount(summary.tokens.cacheRead, locale)}`
          : "—",
    },
  ];

  const multiDayRequests = useMemo(() => {
    if (multiDayWindow) return true;
    if (range === "today") return false;
    let firstDay: string | null = null;
    for (const req of requests) {
      if (!req.timestamp) continue;
      const d = new Date(req.timestamp);
      if (Number.isNaN(d.getTime())) continue;
      const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (firstDay === null) firstDay = dayKey;
      else if (firstDay !== dayKey) return true;
    }
    return false;
  }, [multiDayWindow, range, requests]);

  const handleReqTableLayout = useCallback((event: { nativeEvent: { layout: { width: number } } }) => {
    const next = Math.floor(event.nativeEvent.layout.width);
    if (next > 0) setReqTableViewportW((cur) => (cur === next ? cur : next));
  }, []);

  const handleColumnSort = useCallback(
    (nextSort: SortKey) => {
      if (sort === nextSort) {
        setDirection((dir) => (dir === "desc" ? "asc" : "desc"));
      } else {
        setSort(nextSort);
        setDirection("desc");
      }
      setPage(0);
    },
    [sort],
  );

  const reqCols = useMemo(
    () => computeRequestColWidths(multiDayRequests, reqTableViewportW),
    [multiDayRequests, reqTableViewportW],
  );

  return (
    <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
      {/* Band 2: Pure-Text Telemetry Strip (exact same 34px geometry as Sessions / Extensions / Trash) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem theme={theme} label={t("usage.kpi.requests")} value={summary ? formatInteger(summary.requests, locale) : "—"} mono />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("usage.kpi.tokensShort")} value={tokensDisplay} mono />
        <TelemetryDivider theme={theme} />
        <TelemetryItem
          theme={theme}
          label={t("usage.kpi.cost")}
          value={costDisplay}
          mono
        />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("usage.kpi.cacheHit")} value={formatPercentValue(summary?.cacheHitRate, 1)} valueColor={c.statusSuccess} mono />
        <View style={{ flex: 1 }} />
        {data?.scanning ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <ActivityIndicator size="small" color={c.accent} />
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {t("status.scanning", { done: data.scanning.done, total: data.scanning.total || "…" })}
            </Text>
          </View>
        ) : data?.scannedAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("status.updated", { time: formatTime(data.scannedAt, locale) })}
          </Text>
        ) : null}
      </TelemetryStrip>

      {/* Band 3: 2-Row Unified Filter Toolbar (aligned with Sessions / Extensions / Trash) */}
      <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0, minWidth: 0 }}>
        {/* Row 1: Provider Segmented Bar + Search (identical alignment across all 4 main tabs) */}
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8, minWidth: 0 }}>
          <ProviderBar
            theme={theme}
            value={provider}
            total={facetProviderTotal}
            counts={providerFacetCounts}
            onChange={changeProvider}
            labels={providerLabels}
          />
          <SearchBox
            theme={theme}
            compact={compact}
            placeholder={t("usage.searchPlaceholder")}
            clearLabel={t("toolbar.clearSearch")}
            resetToken={searchResetToken}
            onCommit={commitSearch}
            accentColor={accentColor}
          />
        </View>

        {/* Row 2: Time Controls | Dimension Filters (clean wrapping layout with anchored dropdowns) */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <DateRangePicker
            theme={theme}
            compact
            label={t("usage.timeLabel")}
            value={dateRangeValue}
            highlighted={range !== "today"}
            accentColor={accentColor}
            accentForeground={accentForeground}
            onChange={handleDateRangeChange}
          />
          {!compact ? <TelemetryDivider theme={theme} /> : null}
          <Select<string>
            theme={theme}
            compact
            label={t("usage.vendorLabel")}
            value={vendor ?? ""}
            options={vendorOptions}
            highlighted={Boolean(vendor)}
            accentColor={accentColor}
            onChange={(val) => {
              setVendor(val || null);
              setPage(0);
            }}
          />
          <Select<string>
            theme={theme}
            compact
            label={t("usage.modelLabel")}
            value={model ?? ""}
            options={modelOptions}
            highlighted={Boolean(model)}
            accentColor={accentColor}
            onChange={(val) => {
              setModel(val || null);
              setPage(0);
            }}
          />
          <Select<string>
            theme={theme}
            compact
            label={t("filter.project")}
            value={projectKey ?? ""}
            options={projectOptions}
            highlighted={Boolean(projectKey)}
            accentColor={accentColor}
            onChange={(val) => {
              setProjectKey(val || null);
              setPage(0);
            }}
          />
          <Select<StatusFilter>
            theme={theme}
            compact
            label={t("usage.statusLabel")}
            value={statusFilter}
            options={statusOptions}
            highlighted={statusFilter !== "all"}
            accentColor={accentColor}
            onChange={(next) => {
              setStatusFilter(next);
              setPage(0);
            }}
          />
          {hasActiveFilters ? <Button theme={theme} compact variant="ghost" icon="X" label={t("filter.reset")} onPress={resetFilters} /> : null}
        </View>

        {sessionFilterKey ? (
          <Banner
            theme={theme}
            tone="accent"
            numberOfLines={1}
            text={t("usage.sessionBanner", {
              session:
                normalizeSingleLine(sessionFilterTitle) ||
                normalizeSingleLine(scopedData?.requests[0]?.sessionTitle) ||
                sessionFilterKey,
            })}
            action={
              <Button
                theme={theme}
                compact
                icon="X"
                label={t("usage.clearSessionFilter")}
                onPress={() => exitSessionScope()}
              />
            }
          />
        ) : null}

        {query.isError && scopedData ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("usage.loadError", { message: errorText(query.error) })}
            action={<Button theme={theme} compact label={t("status.retry")} onPress={() => void query.refetch()} />}
          />
        ) : null}
      </View>

      {/* Band 4: Scrollable Graphical Analytics & Drill-down Workspace */}
      {sessionTransitionPending || (query.isPending && !data) ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : query.isError && !scopedData ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <View
            style={{
              maxWidth: 420,
              width: "100%",
              padding: 18,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: c.statusDanger,
              backgroundColor: c.surface1,
              alignItems: "center",
              gap: 10,
            }}
          >
            <Icon name="AlertTriangle" size={20} color={c.statusDanger} />
            <Text style={{ color: c.foreground, fontSize: 13, textAlign: "center", lineHeight: 19 }}>
              {t("usage.loadError", { message: errorText(query.error) })}
            </Text>
            <Button theme={theme} compact label={t("status.retry")} onPress={() => void query.refetch()} />
          </View>
        </View>
      ) : (
        <ScrollView style={{ flex: 1, minWidth: 0 }} contentContainerStyle={{ padding: px, gap: 14 }}>
          {/* Section 1: 4 Interactive KPI Cards + Expandable Breakdown (modeled after 3.png) */}
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden", minWidth: 0 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {kpiCards.map((card, idx) => {
                const active = metric === card.key;
                return (
                  <Pressable
                    key={card.key}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => setMetric(card.key)}
                    style={({ pressed }) => ({
                      width: compact ? "50%" : "25%",
                      paddingHorizontal: 14,
                      paddingVertical: 12,
                      gap: 4,
                      overflow: "hidden",
                      backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                      borderRightWidth: (!compact && idx < 3) || (compact && idx % 2 === 0) ? 1 : 0,
                      borderBottomWidth: active ? 2.5 : compact && idx < 2 ? 1 : 1,
                      borderRightColor: c.border,
                      borderBottomColor: active ? accentColor : c.border,
                    })}
                  >
                    <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      {card.label}
                    </Text>
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={{ color: c.foreground, fontSize: compact ? 18 : 22, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
                    >
                      {card.value}
                    </Text>
                    <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                      {card.sub}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Expandable 6-Metric Token & Latency Strip */}
            <Pressable
              accessibilityRole="button"
              onPress={() => setKpiExpanded((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                paddingVertical: 6,
                backgroundColor: pressed ? c.surface2 : c.surface0,
              })}
            >
              <Icon name={kpiExpanded ? "ChevronUp" : "ChevronDown"} size={13} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                {kpiExpanded ? t("usage.hideBreakdown") : t("usage.showBreakdown")}
              </Text>
            </Pressable>

            {kpiExpanded && summary ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 12,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderTopWidth: 1,
                  borderTopColor: c.border,
                  backgroundColor: c.surface0,
                }}
              >
                <MiniMetric theme={theme} label={t("usage.col.newInput")} value={formatCompactCount(summary.tokens.input, locale)} />
                <MiniMetric theme={theme} label={t("usage.col.output")} value={formatCompactCount(summary.tokens.output, locale)} />
                <MiniMetric theme={theme} label={t("usage.col.cacheRead")} value={formatCompactCount(summary.tokens.cacheRead, locale)} />
                <MiniMetric theme={theme} label={t("usage.col.cacheWrite")} value={formatCompactCount(summary.tokens.cacheWrite, locale)} />
                <MiniMetric theme={theme} label={t("ctx.avgSpeed")} value={formatSpeed(summary.avgSpeedTokPerSec, locale)} />
                <MiniMetric theme={theme} label={t("ctx.ttft")} value={formatDurationHuman(summary.avgTtftMs, locale)} />
              </View>
            ) : null}
          </View>

          {/* Section 2: Graphical Trend Chart / Activity Heatmap Card */}
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 14, gap: 10, minWidth: 0, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
                <Icon name={showHeatmap ? "Calendar" : "BarChart3"} size={14} color={accentColor} />
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {showHeatmap
                    ? `${t(`usage.metricTitle.${metric}`)} · ${t("usage.heatmap.title")}`
                    : scopedData
                      ? `${t(`usage.metricTitle.${metric}`)} · ${t(`usage.byGranularity.${resolvedGranularity}`)}`
                      : t(`usage.metricTitle.${metric}`)}
                </Text>
              </View>

              {range === "all" ? (
                <View
                  accessibilityRole="tablist"
                  style={{
                    flexDirection: "row",
                    padding: 2,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface0,
                    gap: 2,
                  }}
                >
                  <Pressable
                    ref={heatmapTabRef}
                    key="heatmap"
                    accessibilityRole="tab"
                    accessibilityState={{ selected: allChartView === "heatmap" }}
                    onPress={() => setAllChartView("heatmap")}
                    {...webTabProps({
                      id: heatmapTabId,
                      controls: chartPanelId,
                      selected: allChartView === "heatmap",
                      onKeyDown: (event) => handleChartTabKeyDown("heatmap", event),
                    })}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 4,
                      backgroundColor: allChartView === "heatmap" ? c.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: allChartView === "heatmap" ? c.foreground : c.foregroundMuted,
                        fontSize: 11,
                        fontWeight: allChartView === "heatmap" ? "700" : "500",
                      }}
                    >
                      {t("usage.chartMode.heatmap")}
                    </Text>
                  </Pressable>
                  <Pressable
                    ref={trendTabRef}
                    key="trend"
                    accessibilityRole="tab"
                    accessibilityState={{ selected: allChartView === "trend" }}
                    onPress={() => setAllChartView("trend")}
                    {...webTabProps({
                      id: trendTabId,
                      controls: chartPanelId,
                      selected: allChartView === "trend",
                      onKeyDown: (event) => handleChartTabKeyDown("trend", event),
                    })}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 4,
                      backgroundColor: allChartView === "trend" ? c.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: allChartView === "trend" ? c.foreground : c.foregroundMuted,
                        fontSize: 11,
                        fontWeight: allChartView === "trend" ? "700" : "500",
                      }}
                    >
                      {effectiveStacked ? t("usage.chartMode.stacked") : t("usage.chartMode.bar")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>

            <View
              {...(range === "all"
                ? webTabPanelProps({
                    id: chartPanelId,
                    labelledBy: allChartView === "heatmap" ? heatmapTabId : trendTabId,
                  })
                : undefined)}
            >
              {isScopePending ? (
                <View
                  style={{
                    height: 164,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface0,
                  }}
                >
                  <ActivityIndicator color={c.foregroundMuted} />
                </View>
              ) : showHeatmap ? (
                <UsageHeatmap
                  theme={theme}
                  items={heatmapItems}
                  locale={locale}
                  emptyLabel={metric === "cost" && (scopedData?.summary.requests ?? 0) > 0 ? t("usage.unpriced") : t("usage.emptyChart")}
                  lessLabel={t("usage.heatmap.less")}
                  moreLabel={t("usage.heatmap.more")}
                  noActivityLabel={t("usage.heatmap.noActivity")}
                  formatActiveDays={formatActiveHeatmapDays}
                  compact={compact}
                  accentColor={accentColor}
                  providerLabels={effectiveStacked ? engineLabels : undefined}
                />
              ) : (
                <BarTrendChart
                  key={
                    range === "custom"
                      ? `custom:${dateRange.startIso}:${dateRange.followNow ? "now" : dateRange.endIso}`
                      : range
                  }
                  theme={theme}
                  items={trendItems}
                  stacked={effectiveStacked}
                  formatAxis={formatChartAxis}
                  formatProviderValue={formatProviderValue}
                  emptyLabel={metric === "cost" && (scopedData?.summary.requests ?? 0) > 0 ? t("usage.unpriced") : t("usage.emptyChart")}
                  compact={compact}
                  providerLabels={effectiveStacked ? engineLabels : undefined}
                  accentColor={accentColor}
                  scrollLabel={
                    scopedData
                      ? `${t(`usage.metricTitle.${metric}`)} · ${t(`usage.byGranularity.${resolvedGranularity}`)}`
                      : t(`usage.metricTitle.${metric}`)
                  }
                  prevLabel={t("usage.chart.prevBucket")}
                  nextLabel={t("usage.chart.nextBucket")}
                  gapNoticeLabel={t("usage.chart.omittedGaps")}
                  gapBeforeLabel={t("usage.chart.gapBefore")}
                  gapAfterLabel={t("usage.chart.gapAfter")}
                />
              )}
            </View>
          </View>

          {/* Section 3: Graphical Model & Engine Distribution Cards */}
          <View style={{ flexDirection: wide ? "row" : "column", gap: 12, minWidth: 0 }}>
            <View style={{ flex: 1, minWidth: 0, overflow: "hidden", borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {t("usage.distModels")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                  {scopedData ? scopedData.byModel.length : "—"}
                </Text>
              </View>
              {isScopePending ? (
                <View style={{ paddingVertical: 24, alignItems: "center" }}>
                  <ActivityIndicator size="small" color={c.foregroundMuted} />
                </View>
              ) : (
                <DistributionBars
                  theme={theme}
                  items={modelDistItems}
                  emptyLabel={t("usage.emptyRange")}
                  onSelect={(id) => {
                    setModel((cur) => (cur === id ? null : id));
                    setPage(0);
                  }}
                />
              )}
            </View>

            <View style={{ flex: 1, minWidth: 0, overflow: "hidden", borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {t("usage.distApps")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                  {scopedData ? scopedData.byApp.length : "—"}
                </Text>
              </View>
              {isScopePending ? (
                <View style={{ paddingVertical: 24, alignItems: "center" }}>
                  <ActivityIndicator size="small" color={c.foregroundMuted} />
                </View>
              ) : (
                <DistributionBars
                  theme={theme}
                  items={appDistItems}
                  emptyLabel={t("usage.emptyRange")}
                  onSelect={(id) => {
                    if (id === "claude" || id === "codex" || id === "antigravity") {
                      changeProvider(provider === id ? "all" : id);
                    }
                  }}
                />
              )}
            </View>
          </View>

          {/* Section 4: Multi-Tab Drill-down Panel (modeled after 3.png bottom panel) */}
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden", minWidth: 0 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderBottomWidth: 1,
                borderBottomColor: c.border,
                backgroundColor: c.surface0,
              }}
            >
              {/* Drill-down tabs */}
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1, minWidth: 0 }} contentContainerStyle={{ gap: 4, alignItems: "center" }}>
                {(
                  [
                    { key: "requests" as const, label: t("usage.tab.requests"), count: scopedData ? String(scopedData.totalRequests) : "—" },
                    { key: "vendors" as const, label: t("usage.tab.vendors"), count: scopedData ? String(scopedData.byVendor.length) : "—" },
                    { key: "models" as const, label: t("usage.tab.models"), count: scopedData ? String(scopedData.byModel.length) : "—" },
                    { key: "projects" as const, label: t("usage.tab.projects"), count: scopedData ? String(scopedData.byProject.length) : "—" },
                  ] as const
                ).map((tab) => {
                  const active = drillTab === tab.key;
                  return (
                    <Pressable
                      key={tab.key}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      onPress={() => setDrillTab(tab.key)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 9,
                        paddingVertical: 5,
                        borderRadius: 4,
                        backgroundColor: active ? c.surface2 : "transparent",
                        borderWidth: 1,
                        borderColor: active ? c.border : "transparent",
                        borderBottomWidth: active ? 2 : 1,
                        borderBottomColor: active ? accentColor : "transparent",
                      }}
                    >
                      <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: active ? "700" : "500" }}>
                        {tab.label}
                      </Text>
                      <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                        {tab.count}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              {/* Sort & Pagination for Requests Tab */}
              {drillTab === "requests" ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Select<SortKey>
                    theme={theme}
                    compact
                    label={t("filter.sort")}
                    value={sort}
                    options={sortOptions}
                    accentColor={accentColor}
                    onChange={(next) => {
                      setSort(next);
                      setPage(0);
                    }}
                  />
                  <Button
                    theme={theme}
                    compact
                    iconOnly
                    icon={direction === "desc" ? "ArrowDownWideNarrow" : "ArrowUpNarrowWide"}
                    label={direction === "desc" ? t("filter.descending") : t("filter.ascending")}
                    onPress={() => {
                      setDirection((cur) => (cur === "desc" ? "asc" : "desc"));
                      setPage(0);
                    }}
                  />
                  {pager}
                </View>
              ) : null}
            </View>

            {/* Tab Content: Request Logs Table (modeled after 3.png) */}
            {isScopePending ? (
              <View style={{ padding: 36, alignItems: "center" }}>
                <ActivityIndicator color={c.foregroundMuted} />
              </View>
            ) : drillTab === "requests" ? (
              requests.length === 0 ? (
                <View style={{ padding: 32, alignItems: "center", gap: 8 }}>
                  <Icon name="BarChart3" size={22} color={c.foregroundMuted} />
                  <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center" }}>
                    {hasActiveFilters ? t("usage.emptyFiltered") : t("usage.emptyRange")}
                  </Text>
                </View>
              ) : (
                <View style={{ minWidth: 0, overflow: "hidden" }} onLayout={handleReqTableLayout}>
                  <ScrollView horizontal showsHorizontalScrollIndicator style={{ width: "100%" }}>
                    <View style={{ width: reqCols.table, maxWidth: reqCols.table, overflow: "hidden" }}>
                      {/* Table Header */}
                      <View
                        style={{
                          width: reqCols.table,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: REQ_TABLE_GAP,
                          paddingHorizontal: REQ_TABLE_PAD_X,
                          paddingVertical: 9,
                          borderBottomWidth: 1,
                          borderBottomColor: c.border,
                          backgroundColor: c.surface0,
                          overflow: "hidden",
                        }}
                      >
                        <ColHeader
                          theme={theme}
                          label={t("usage.col.time")}
                          width={reqCols.time}
                          sortKey="time"
                          activeSort={sort}
                          direction={direction}
                          accentColor={accentColor}
                          onSort={handleColumnSort}
                        />
                        <ColHeader theme={theme} label={t("usage.col.app")} width={reqCols.app} />
                        <ColHeader theme={theme} label={t("usage.col.vendor")} width={reqCols.vendor} />
                        <ColHeader theme={theme} label={t("usage.col.model")} width={reqCols.model} />
                        <ColHeader theme={theme} label={t("usage.col.session")} width={reqCols.session} />
                        <ColHeader
                          theme={theme}
                          label={t("usage.col.cost")}
                          width={reqCols.cost}
                          align="right"
                          sortKey="cost"
                          activeSort={sort}
                          direction={direction}
                          accentColor={accentColor}
                          onSort={handleColumnSort}
                        />
                        <ColHeader theme={theme} label={t("usage.col.newInput")} width={reqCols.newInput} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.output")} width={reqCols.output} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.cacheRead")} width={reqCols.cacheRead} align="right" />
                        <ColHeader
                          theme={theme}
                          label={t("usage.col.cacheHit")}
                          width={reqCols.cacheHit}
                          align="right"
                          sortKey="cacheHit"
                          activeSort={sort}
                          direction={direction}
                          accentColor={accentColor}
                          onSort={handleColumnSort}
                        />
                        <ColHeader
                          theme={theme}
                          label={t("usage.col.speed")}
                          width={reqCols.speed}
                          align="right"
                          sortKey="speed"
                          activeSort={sort}
                          direction={direction}
                          accentColor={accentColor}
                          onSort={handleColumnSort}
                        />
                        <ColHeader
                          theme={theme}
                          label={t("usage.col.ttft")}
                          width={reqCols.ttft}
                          align="right"
                          sortKey="ttft"
                          activeSort={sort}
                          direction={direction}
                          accentColor={accentColor}
                          onSort={handleColumnSort}
                        />
                      </View>

                      {requests.map((req, idx) => {
                        const cleanTitle = normalizeSingleLine(req.sessionTitle);
                        const cleanProject = normalizeSingleLine(req.projectPath ? baseName(req.projectPath) : "");
                        const sessionLabel = cleanTitle || cleanProject || t("list.untitled");
                        const sessionSublabel = cleanTitle && cleanProject && cleanProject !== cleanTitle ? cleanProject : null;
                        return (
                          <RequestLogRow
                            key={req.id}
                            theme={theme}
                            req={req}
                            locale={locale}
                            multiDay={multiDayRequests}
                            cols={reqCols}
                            isLast={idx === requests.length - 1}
                            providerLabel={providerLabels[req.provider]}
                            vendorLabel={formatVendorLabel(req.vendor, sessionLogLabel)}
                            modelLabel={formatModelLabel(req.model ?? req.normalizedModel, unknownModelLabel)}
                            sessionLabel={sessionLabel}
                            sessionSublabel={sessionSublabel}
                            unpricedLabel={t("usage.unpriced")}
                            subagentLabel={t("usage.subagentTag")}
                            onOpenSession={onOpenSession}
                          />
                        );
                      })}
                    </View>
                  </ScrollView>

                  {totalPages > 1 ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderTopWidth: 1,
                        borderTopColor: c.border,
                        backgroundColor: c.surface0,
                      }}
                    >
                      <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                        {t("list.showing", { shown: requests.length, total: scopedData?.totalRequests ?? 0 })}
                      </Text>
                      {pager}
                    </View>
                  ) : null}
                </View>
              )
            ) : null}

            {/* Tab Content: Vendors Breakdown */}
            {!isScopePending && drillTab === "vendors" ? (
              <BreakdownTable
                theme={theme}
                rows={scopedData?.byVendor ?? []}
                locale={locale}
                emptyLabel={t("usage.emptyRange")}
                formatName={(row) => formatVendorLabel(row.label, sessionLogLabel)}
                selectedId={vendor}
                onSelect={(id) => {
                  setVendor((cur) => (cur === id ? null : id));
                  setPage(0);
                }}
              />
            ) : null}

            {/* Tab Content: Models Breakdown */}
            {!isScopePending && drillTab === "models" ? (
              <BreakdownTable
                theme={theme}
                rows={scopedData?.byModel ?? []}
                locale={locale}
                emptyLabel={t("usage.emptyRange")}
                formatName={(row) => formatModelLabel(row.label, unknownModelLabel)}
                selectedId={model}
                onSelect={(id) => {
                  setModel((cur) => (cur === id ? null : id));
                  setPage(0);
                }}
              />
            ) : null}

            {/* Tab Content: Projects Breakdown */}
            {!isScopePending && drillTab === "projects" ? (
              <BreakdownTable
                theme={theme}
                rows={scopedData?.byProject ?? []}
                locale={locale}
                emptyLabel={t("usage.emptyRange")}
                formatName={(row) => baseName(row.label)}
                formatSub={(row) => row.label}
                selectedId={projectKey}
                onSelect={(id) => {
                  setProjectKey((cur) => (cur === id ? null : id));
                  setPage(0);
                }}
              />
            ) : null}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function MiniMetric({ theme, label, value }: { theme: PluginTheme; label: string; value: string }) {
  const c = theme.colors;
  return (
    <View style={{ minWidth: 105, gap: 2 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" }}>{label}</Text>
      <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{value}</Text>
    </View>
  );
}

function ColHeader({
  theme,
  label,
  width,
  align = "left",
  sortKey,
  activeSort,
  direction,
  accentColor,
  onSort,
}: {
  theme: PluginTheme;
  label: string;
  width: number;
  align?: "left" | "right";
  sortKey?: SortKey;
  activeSort?: SortKey;
  direction?: "asc" | "desc";
  accentColor?: string;
  onSort?: (key: SortKey) => void;
}) {
  const c = theme.colors;
  const active = Boolean(sortKey && activeSort === sortKey);
  const textColor = active ? (accentColor ?? c.foreground) : c.foregroundMuted;
  const sortIcon = active ? (
    <Icon name={direction === "asc" ? "ChevronUp" : "ChevronDown"} size={11} color={textColor} />
  ) : null;

  const content = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: align === "right" ? "flex-end" : "flex-start",
        gap: 2,
        minWidth: 0,
      }}
    >
      {align === "right" ? sortIcon : null}
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          textAlign: align,
          color: textColor,
          fontSize: 11,
          fontWeight: "700",
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {label}
      </Text>
      {align === "left" ? sortIcon : null}
    </View>
  );

  if (sortKey && onSort) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        onPress={() => onSort(sortKey)}
        style={({ pressed }) => ({
          width,
          flexShrink: 0,
          overflow: "hidden",
          opacity: pressed ? 0.72 : 1,
        })}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View style={{ width, flexShrink: 0, overflow: "hidden" }}>
      {content}
    </View>
  );
}

const RequestLogRow = memo(function RequestLogRow({
  theme,
  req,
  locale,
  multiDay,
  cols,
  isLast,
  providerLabel,
  vendorLabel,
  modelLabel,
  sessionLabel,
  sessionSublabel,
  unpricedLabel,
  subagentLabel,
  onOpenSession,
}: {
  theme: PluginTheme;
  req: UsageRequestLog;
  locale: string;
  multiDay: boolean;
  cols: RequestColWidths;
  isLast: boolean;
  providerLabel: string;
  vendorLabel: string;
  modelLabel: string;
  sessionLabel: string;
  sessionSublabel: string | null;
  unpricedLabel: string;
  subagentLabel: string;
  onOpenSession(sessionKey: string): void;
}) {
  const c = theme.colors;
  const timeText = formatRequestLogTime(req.timestamp, multiDay);
  const hitRate = req.cacheHitRate ?? computeCacheHitRate(req.tokens);
  const hitRateText = formatPercentValue(hitRate, 1);
  const hitRateColor =
    hitRate == null ? c.foregroundMuted : hitRate >= 70 ? c.statusSuccess : hitRate >= 30 ? c.foreground : c.foregroundMuted;
  const speedText = req.speedTokPerSec != null ? `≈${Math.round(req.speedTokPerSec)} tok/s` : "—";
  const ttftText = req.ttftMs != null ? `≈${formatDurationHuman(req.ttftMs, locale)}` : "—";

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onOpenSession(req.sessionKey)}
      style={({ pressed }) => ({
        width: cols.table,
        flexDirection: "row",
        alignItems: "center",
        gap: REQ_TABLE_GAP,
        paddingHorizontal: REQ_TABLE_PAD_X,
        paddingVertical: 9,
        borderBottomWidth: isLast ? 0 : 1,
        borderBottomColor: c.border,
        backgroundColor: pressed ? c.surface2 : "transparent",
        overflow: "hidden",
      })}
    >
      <View style={{ width: cols.time, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {timeText}
        </Text>
      </View>

      <View style={{ width: cols.app, flexShrink: 0, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 6 }}>
        <ProviderLogo provider={req.provider} size={13} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1, minWidth: 0 }}>
          {providerLabel}
        </Text>
      </View>

      <View style={{ width: cols.vendor, flexShrink: 0, overflow: "hidden" }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {vendorLabel}
        </Text>
      </View>

      <View style={{ width: cols.model, flexShrink: 0, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
          {modelLabel}
        </Text>
        {req.isSubagent ? <Badge theme={theme} label={subagentLabel} tone="neutral" /> : null}
        {req.isError ? (
          <Badge theme={theme} label={req.statusCode != null ? `HTTP ${req.statusCode}` : "ERR"} tone="danger" />
        ) : null}
      </View>

      <View style={{ width: cols.session, flexShrink: 0, overflow: "hidden", gap: 1 }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 11.5, fontWeight: "500" }}>
          {sessionLabel}
        </Text>
        {sessionSublabel ? (
          <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
            {sessionSublabel}
          </Text>
        ) : null}
      </View>

      <View style={{ width: cols.cost, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.costUsd != null ? c.foreground : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {req.costUsd != null ? formatUsd(req.costUsd, locale) : unpricedLabel}
        </Text>
      </View>

      <View style={{ width: cols.newInput, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.tokens.input != null ? c.foreground : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatInteger(req.tokens.input, locale)}
        </Text>
      </View>

      <View style={{ width: cols.output, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.tokens.output != null ? c.foreground : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatInteger(req.tokens.output, locale)}
        </Text>
      </View>

      <View style={{ width: cols.cacheRead, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.tokens.cacheRead != null && req.tokens.cacheRead > 0 ? c.foreground : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatCompactCount(req.tokens.cacheRead, locale)}
        </Text>
      </View>

      <View style={{ width: cols.cacheHit, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: hitRateColor,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {hitRateText}
        </Text>
      </View>

      <View style={{ width: cols.speed, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.speedTokPerSec != null ? c.statusSuccess : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {speedText}
        </Text>
      </View>

      <View style={{ width: cols.ttft, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: req.ttftMs != null ? c.foreground : c.foregroundMuted,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {ttftText}
        </Text>
      </View>
    </Pressable>
  );
});

const BreakdownTable = memo(function BreakdownTable({
  theme,
  rows,
  locale,
  emptyLabel,
  formatName,
  formatSub,
  selectedId,
  onSelect,
}: {
  theme: PluginTheme;
  rows: readonly UsageBreakdownRow[];
  locale: string;
  emptyLabel: string;
  formatName(row: UsageBreakdownRow): string;
  formatSub?: (row: UsageBreakdownRow) => string | null;
  selectedId: string | null;
  onSelect(id: string): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  if (rows.length === 0) {
    return (
      <View style={{ padding: 28, alignItems: "center" }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5 }}>{emptyLabel}</Text>
      </View>
    );
  }
  return (
    <View>
      {rows.map((row, idx) => {
        const active = selectedId === row.id;
        const sub = formatSub ? formatSub(row) : row.sublabel;
        const barColor = row.provider ? providerBrandColor(row.provider) : c.foregroundMuted;
        const activeBorderColor = row.provider ? barColor : c.foreground;
        return (
          <Pressable
            key={row.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(row.id)}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 10,
              gap: 6,
              minWidth: 0,
              overflow: "hidden",
              borderBottomWidth: idx === rows.length - 1 ? 0 : 1,
              borderBottomColor: c.border,
              borderLeftWidth: 2.5,
              borderLeftColor: active ? activeBorderColor : "transparent",
              backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0, overflow: "hidden" }}>
                {row.provider ? <ProviderLogo provider={row.provider} size={13} /> : null}
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {formatName(row)}
                </Text>
                {row.errorRequests > 0 ? (
                  <Badge theme={theme} label={t("usage.kpi.errors", { count: row.errorRequests })} tone="danger" />
                ) : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 0 }}>
                <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {formatCompactCount(row.tokens.total, locale)}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {formatPercentValue(row.sharePercent, 1)}
                </Text>
              </View>
            </View>

            <ProgressMeter theme={theme} percent={row.sharePercent} color={barColor} height={5} />

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`${formatInteger(row.requests, locale)} ${t("usage.reqUnit")}`}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`${t("usage.col.cost")}: ${row.costUsd != null ? formatUsd(row.costUsd, locale) : t("usage.unpriced")}`}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`${t("usage.col.newInput")}: ${formatCompactCount(row.tokens.input, locale)}`}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`${t("usage.col.output")}: ${formatCompactCount(row.tokens.output, locale)}`}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`${t("usage.kpi.cacheHit")}: ${formatPercentValue(row.cacheHitRate, 1)}`}
              </Text>
              {row.avgSpeedTokPerSec != null ? (
                <Text style={{ color: c.statusSuccess, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {formatSpeed(row.avgSpeedTokPerSec, locale)}
                </Text>
              ) : null}
              {row.avgTtftMs != null ? (
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {`TTFT ${formatDurationHuman(row.avgTtftMs, locale)}`}
                </Text>
              ) : null}
            </View>
            {sub && sub !== formatName(row) ? (
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", minWidth: 0 }}>
                {sub}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});

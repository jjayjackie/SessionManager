import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatSpeed, formatUsd } from "../shared/format";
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
  providerBrandColor,
  type SelectOption,
} from "./ui";
import { useUsageQuery } from "./usage-data";
import { readStoredJson, writeStoredJson } from "./web";

type RangeValue = UsageQuery["range"];
type StatusFilter = UsageQuery["statusFilter"];
type SortKey = UsageQuery["sort"];
type KpiMetric = "cost" | "requests" | "tokens" | "cacheHit";
type ChartMode = "bar" | "stacked";
type AllChartView = "heatmap" | "bar";
type DrillTab = "requests" | "vendors" | "models" | "projects";

const USAGE_PAGE_SIZE = 50;
const USAGE_STORAGE_PREFIX = "sm.usage.v1:";
const USAGE_CUSTOM_END_VERSION = 2;

const REQ_COLS = {
  timeMulti: 114,
  timeSingle: 70,
  app: 108,
  vendor: 86,
  modelMin: 156,
  sessionMin: 156,
  cost: 78,
  newInput: 72,
  output: 66,
  cacheRead: 74,
  speed: 86,
  ttft: 68,
  gap: 8,
  padX: 12,
} as const;

function requestTableMinWidth(multiDay: boolean): number {
  const timeW = multiDay ? REQ_COLS.timeMulti : REQ_COLS.timeSingle;
  const colsSum =
    timeW +
    REQ_COLS.app +
    REQ_COLS.vendor +
    REQ_COLS.modelMin +
    REQ_COLS.sessionMin +
    REQ_COLS.cost +
    REQ_COLS.newInput +
    REQ_COLS.output +
    REQ_COLS.cacheRead +
    REQ_COLS.speed +
    REQ_COLS.ttft;
  return colsSum + 10 * REQ_COLS.gap + 2 * REQ_COLS.padX;
}
const VALID_RANGES = new Set<string>(["today", "24h", "7d", "14d", "30d", "month", "all", "custom"]);
const VALID_PROVIDERS = new Set<string>(["all", ...PROVIDERS]);
const VALID_METRICS = new Set<string>(["cost", "requests", "tokens", "cacheHit"]);
const VALID_CHART_MODES = new Set<string>(["bar", "stacked"]);
const VALID_DRILL_TABS = new Set<string>(["requests", "vendors", "models", "projects"]);

interface RememberedUsageState {
  range: RangeValue;
  customStart: string;
  customEnd: string;
  customEndVersion: number;
  followNow: boolean;
  provider: ProviderFilter;
  metric: KpiMetric;
  chartMode: ChartMode;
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
    chartMode: "bar",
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
    chartMode:
      stored && typeof stored.chartMode === "string" && VALID_CHART_MODES.has(stored.chartMode)
        ? (stored.chartMode as ChartMode)
        : fallback.chartMode,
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

export function UsageView({
  theme,
  hostId,
  mode,
  sessionFilterKey,
  sessionFilterTitle,
  onClearSessionFilter,
  onOpenSession,
}: {
  theme: PluginTheme;
  hostId: string;
  mode: "compact" | "medium" | "wide";
  sessionFilterKey: string | null;
  sessionFilterTitle?: string | null;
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
  const [provider, setProvider] = useState<ProviderFilter>(saved.provider);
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
  const [chartMode, setChartMode] = useState<ChartMode>(saved.chartMode);
  const [allChartView, setAllChartView] = useState<AllChartView>("heatmap");
  const [drillTab, setDrillTab] = useState<DrillTab>(saved.drillTab);
  const [kpiExpanded, setKpiExpanded] = useState(false);
  const [reqTableViewportW, setReqTableViewportW] = useState(0);
  const prevSessionRef = useRef<string | null>(sessionFilterKey);

  // When deep-linked to a specific session, default to "all" range so historical sessions show data immediately;
  // when exiting single-session scope, restore remembered general range, custom dates, and provider cleanly.
  useEffect(() => {
    if (sessionFilterKey) {
      setDateRange((cur) => ({ ...cur, range: "all", followNow: false }));
      setProvider("all");
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setPage(0);
    } else if (prevSessionRef.current) {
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
    prevSessionRef.current = sessionFilterKey;
  }, [hostId, sessionFilterKey]);

  useEffect(() => {
    if (!sessionFilterKey) {
      saveRememberedUsage(hostId, {
        range: dateRange.range,
        customStart: dateRange.start,
        customEnd: dateRange.end,
        customEndVersion: USAGE_CUSTOM_END_VERSION,
        followNow: dateRange.followNow,
        provider,
        metric,
        chartMode,
        drillTab,
      });
    }
  }, [hostId, dateRange.range, dateRange.start, dateRange.end, dateRange.followNow, provider, metric, chartMode, drillTab, sessionFilterKey]);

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

  const query = useUsageQuery(hostId, queryInput, true);
  const data = query.data;
  const compact = mode === "compact";
  const wide = mode === "wide";
  const px = compact ? 12 : 16;
  const accentColor = activeAccentColor(theme, provider);

  const commitSearch = useCallback((value: string) => {
    setSearch((cur) => {
      if (cur === value) return cur;
      setPage(0);
      return value;
    });
  }, []);

  const changeProvider = useCallback((next: ProviderFilter) => {
    setProvider(next);
    setVendor(null);
    setModel(null);
    setProjectKey(null);
    setPage(0);
  }, []);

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
      prevSessionRef.current = null;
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
    const facets = data?.facets.vendors ?? [];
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
  }, [data?.facets.vendors, sessionLogLabel, t, vendor]);

  const modelOptions = useMemo<SelectOption<string>[]>(() => {
    const facets = data?.facets.models ?? [];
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
  }, [data?.facets.models, model, t, unknownModelLabel]);

  const projectOptions = useMemo<SelectOption<string>[]>(() => {
    const facets = data?.facets.projects ?? [];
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
  }, [data?.facets.projects, projectKey, t]);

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
      { value: "speed", label: t("usage.sort.speed") },
      { value: "ttft", label: t("usage.sort.ttft") },
    ],
    [t],
  );

  const facetProviderTotal = useMemo(() => {
    const counts = data?.facets.byProvider;
    if (!counts) return 0;
    return counts.claude + counts.codex + counts.antigravity;
  }, [data?.facets.byProvider]);

  const resolvedGranularity = data?.resolvedGranularity ?? "hour";
  const canStackMetric = metric === "tokens" || metric === "requests";
  const effectiveStacked = chartMode === "stacked" && canStackMetric;
  const showHeatmap = range === "all" && allChartView === "heatmap" && (!data || resolvedGranularity === "day");

  const multiDayWindow = useMemo(() => {
    if (range === "today") return false;
    if (range !== "24h" && range !== "custom") return true;
    const startIso = data?.rangeStartIso;
    const endIso = data?.rangeEndIso;
    if (startIso && endIso) {
      const s = new Date(startIso);
      const e = new Date(Date.parse(endIso) - 1);
      if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime())) {
        if (s.getFullYear() !== e.getFullYear() || s.getMonth() !== e.getMonth() || s.getDate() !== e.getDate()) return true;
      }
    }
    return false;
  }, [data?.rangeEndIso, data?.rangeStartIso, range]);

  const trendItems = useMemo<TrendBarItem[]>(() => {
    if (!data?.buckets.length) return [];
    const shortHour = resolvedGranularity === "hour" && (range === "today" || range === "24h" || (range === "custom" && !multiDayWindow));
    return data.buckets.map((b) => {
      const axisLabel = shortHour ? b.label.slice(11, 16) : b.label.slice(5);
      let value = 0;
      let valueText = "—";
      let hasData = false;
      let providerValues: Record<ProviderId, number> | undefined;
      if (metric === "tokens") {
        value = b.tokens.total ?? 0;
        valueText = b.requests > 0 && b.tokens.total === null ? "—" : formatCompactCount(b.tokens.total ?? 0, locale);
        hasData = b.requests > 0 && b.tokens.total !== null;
        providerValues = b.tokensByProvider;
      } else if (metric === "cost") {
        value = b.costUsd ?? 0;
        valueText = b.requests === 0 ? "—" : b.costUsd != null ? formatUsd(b.costUsd, locale) : t("usage.unpriced");
        hasData = b.requests > 0 && b.costUsd !== null;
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
        b.costUsd != null ? formatUsd(b.costUsd, locale) : null,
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
      };
    });
  }, [data?.buckets, locale, metric, multiDayWindow, range, resolvedGranularity, t]);

  const heatmapItems = useMemo<HeatmapDayItem[]>(() => {
    const buckets = data?.buckets;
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
      });
    }
    return items;
  }, [data?.buckets, showHeatmap, trendItems]);

  const formatActiveHeatmapDays = useCallback(
    (count: number) => (count > 0 ? t("usage.heatmap.activeDays", { count }) : ""),
    [t],
  );

  const formatChartAxis = useCallback(
    (val: number) => {
      if (metric === "cost") return formatUsd(val, locale);
      if (metric === "cacheHit") return formatPercentValue(val, 0);
      return formatCompactCount(val, locale);
    },
    [locale, metric],
  );

  const modelDistItems = useMemo<DistributionItem[]>(() => {
    return (data?.byModel ?? []).slice(0, 8).map((row) => ({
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
  }, [data?.byModel, locale, model, t, unknownModelLabel]);

  const appDistItems = useMemo<DistributionItem[]>(() => {
    return (data?.byApp ?? []).map((row) => {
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
  }, [data?.byApp, locale, provider, providerLabels, t]);

  const summary = data?.summary;
  const totalPages = Math.max(1, Math.ceil((data?.totalRequests ?? 0) / USAGE_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const requests = useMemo(() => data?.requests ?? [], [data?.requests]);

  const pager =
    totalPages > 1 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button theme={theme} compact iconOnly icon="ChevronLeft" label={t("list.previous")} disabled={safePage <= 0} onPress={() => setPage(safePage - 1)} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: safePage + 1, pages: totalPages })}
        </Text>
        <Button theme={theme} compact iconOnly icon="ChevronRight" label={t("list.next")} disabled={safePage >= totalPages - 1} onPress={() => setPage(safePage + 1)} />
      </View>
    ) : null;

  const costDisplay =
    !summary || summary.requests === 0
      ? "—"
      : summary.costUsd != null
        ? formatUsd(summary.costUsd, locale)
        : t("usage.unpriced");

  const tokensDisplay =
    !summary || summary.requests === 0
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
      value: formatInteger(summary?.requests ?? 0, locale),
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

  const reqTableMinW = requestTableMinWidth(multiDayRequests);
  const reqTableW = reqTableViewportW > 0 ? Math.max(reqTableMinW, reqTableViewportW) : reqTableMinW;
  const reqTableExtraW = Math.max(0, reqTableW - reqTableMinW);
  const reqModelColW = REQ_COLS.modelMin + Math.floor(reqTableExtraW * 0.44);
  const reqSessionColW = REQ_COLS.sessionMin + (reqTableExtraW - Math.floor(reqTableExtraW * 0.44));

  return (
    <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
      {/* Band 2: Pure-Text Telemetry Strip (exact same 34px geometry as Sessions / Extensions / Trash) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem theme={theme} label={t("usage.kpi.requests")} value={formatInteger(summary?.requests ?? 0, locale)} mono />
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
            counts={data?.facets.byProvider}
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
                normalizeSingleLine(data?.requests[0]?.sessionTitle) ||
                sessionFilterKey,
            })}
            action={
              <Button
                theme={theme}
                compact
                icon="X"
                label={t("usage.clearSessionFilter")}
                onPress={onClearSessionFilter}
              />
            }
          />
        ) : null}

        {query.isError ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("usage.loadError", { message: errorText(query.error) })}
            action={<Button theme={theme} compact label={t("status.retry")} onPress={() => void query.refetch()} />}
          />
        ) : null}
      </View>

      {/* Band 4: Scrollable Graphical Analytics & Drill-down Workspace */}
      {query.isPending && !data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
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
                    : `${t(`usage.metricTitle.${metric}`)} · ${t(`usage.byGranularity.${resolvedGranularity}`)}`}
                </Text>
              </View>

              {range === "all" || canStackMetric ? (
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
                  {range === "all" ? (
                    <Pressable
                      key="heatmap"
                      accessibilityRole="tab"
                      accessibilityState={{ selected: allChartView === "heatmap" }}
                      onPress={() => setAllChartView("heatmap")}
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
                  ) : null}
                  {range === "all" && !canStackMetric ? (
                    <Pressable
                      key="bar"
                      accessibilityRole="tab"
                      accessibilityState={{ selected: allChartView === "bar" }}
                      onPress={() => setAllChartView("bar")}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 4,
                        backgroundColor: allChartView === "bar" ? c.surface2 : "transparent",
                      }}
                    >
                      <Text
                        style={{
                          color: allChartView === "bar" ? c.foreground : c.foregroundMuted,
                          fontSize: 11,
                          fontWeight: allChartView === "bar" ? "700" : "500",
                        }}
                      >
                        {t("usage.chartMode.bar")}
                      </Text>
                    </Pressable>
                  ) : null}
                  {canStackMetric
                    ? (["bar", "stacked"] as const).map((m) => {
                        const active = (range !== "all" || allChartView === "bar") && chartMode === m;
                        return (
                          <Pressable
                            key={m}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: active }}
                            onPress={() => {
                              if (range === "all") setAllChartView("bar");
                              setChartMode(m);
                            }}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 4,
                              borderRadius: 4,
                              backgroundColor: active ? c.surface2 : "transparent",
                            }}
                          >
                            <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11, fontWeight: active ? "700" : "500" }}>
                              {t(`usage.chartMode.${m}`)}
                            </Text>
                          </Pressable>
                        );
                      })
                    : null}
                </View>
              ) : null}
            </View>

            {showHeatmap ? (
              <UsageHeatmap
                theme={theme}
                items={heatmapItems}
                locale={locale}
                emptyLabel={metric === "cost" && (data?.summary.requests ?? 0) > 0 ? t("usage.unpriced") : t("usage.emptyChart")}
                lessLabel={t("usage.heatmap.less")}
                moreLabel={t("usage.heatmap.more")}
                noActivityLabel={t("usage.heatmap.noActivity")}
                formatActiveDays={formatActiveHeatmapDays}
                compact={compact}
                accentColor={accentColor}
              />
            ) : (
              <BarTrendChart
                theme={theme}
                items={trendItems}
                stacked={effectiveStacked}
                formatAxis={formatChartAxis}
                emptyLabel={metric === "cost" && (data?.summary.requests ?? 0) > 0 ? t("usage.unpriced") : t("usage.emptyChart")}
                compact={compact}
                providerLabels={engineLabels}
                accentColor={accentColor}
              />
            )}
          </View>

          {/* Section 3: Graphical Model & Engine Distribution Cards */}
          <View style={{ flexDirection: wide ? "row" : "column", gap: 12, minWidth: 0 }}>
            <View style={{ flex: 1, minWidth: 0, overflow: "hidden", borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {t("usage.distModels")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                  {data?.byModel.length ?? 0}
                </Text>
              </View>
              <DistributionBars
                theme={theme}
                items={modelDistItems}
                emptyLabel={t("usage.emptyRange")}
                onSelect={(id) => {
                  setModel((cur) => (cur === id ? null : id));
                  setPage(0);
                }}
              />
            </View>

            <View style={{ flex: 1, minWidth: 0, overflow: "hidden", borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", flexShrink: 1, minWidth: 0 }}>
                  {t("usage.distApps")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                  {data?.byApp.length ?? 0}
                </Text>
              </View>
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
                    { key: "requests" as const, label: t("usage.tab.requests"), count: data?.totalRequests ?? 0 },
                    { key: "vendors" as const, label: t("usage.tab.vendors"), count: data?.byVendor.length ?? 0 },
                    { key: "models" as const, label: t("usage.tab.models"), count: data?.byModel.length ?? 0 },
                    { key: "projects" as const, label: t("usage.tab.projects"), count: data?.byProject.length ?? 0 },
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
            {drillTab === "requests" ? (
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
                    <View style={{ width: reqTableW, maxWidth: reqTableW, overflow: "hidden" }}>
                      {/* Table Header */}
                      <View
                        style={{
                          width: reqTableW,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: REQ_COLS.gap,
                          paddingHorizontal: REQ_COLS.padX,
                          paddingVertical: 8,
                          borderBottomWidth: 1,
                          borderBottomColor: c.border,
                          backgroundColor: c.surface0,
                          overflow: "hidden",
                        }}
                      >
                        <ColHeader theme={theme} label={t("usage.col.time")} width={multiDayRequests ? REQ_COLS.timeMulti : REQ_COLS.timeSingle} />
                        <ColHeader theme={theme} label={t("usage.col.app")} width={REQ_COLS.app} />
                        <ColHeader theme={theme} label={t("usage.col.vendor")} width={REQ_COLS.vendor} />
                        <ColHeader theme={theme} label={t("usage.col.model")} width={reqModelColW} />
                        <ColHeader theme={theme} label={t("usage.col.session")} width={reqSessionColW} />
                        <ColHeader theme={theme} label={t("usage.col.cost")} width={REQ_COLS.cost} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.newInput")} width={REQ_COLS.newInput} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.output")} width={REQ_COLS.output} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.cacheRead")} width={REQ_COLS.cacheRead} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.speed")} width={REQ_COLS.speed} align="right" />
                        <ColHeader theme={theme} label={t("usage.col.ttft")} width={REQ_COLS.ttft} align="right" />
                      </View>

                      {requests.map((req) => (
                        <RequestLogRow
                          key={req.id}
                          theme={theme}
                          req={req}
                          locale={locale}
                          multiDay={multiDayRequests}
                          rowWidth={reqTableW}
                          modelWidth={reqModelColW}
                          sessionWidth={reqSessionColW}
                          providerLabel={providerLabels[req.provider]}
                          vendorLabel={formatVendorLabel(req.vendor, sessionLogLabel)}
                          modelLabel={formatModelLabel(req.model ?? req.normalizedModel, unknownModelLabel)}
                          sessionLabel={normalizeSingleLine(req.sessionTitle) || normalizeSingleLine(baseName(req.projectPath)) || t("list.untitled")}
                          unpricedLabel={t("usage.unpriced")}
                          subagentLabel={t("usage.subagentTag")}
                          onOpenSession={onOpenSession}
                        />
                      ))}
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
                        {t("list.showing", { shown: requests.length, total: data?.totalRequests ?? 0 })}
                      </Text>
                      {pager}
                    </View>
                  ) : null}
                </View>
              )
            ) : null}

            {/* Tab Content: Vendors Breakdown */}
            {drillTab === "vendors" ? (
              <BreakdownTable
                theme={theme}
                rows={data?.byVendor ?? []}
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
            {drillTab === "models" ? (
              <BreakdownTable
                theme={theme}
                rows={data?.byModel ?? []}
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
            {drillTab === "projects" ? (
              <BreakdownTable
                theme={theme}
                rows={data?.byProject ?? []}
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
}: {
  theme: PluginTheme;
  label: string;
  width: number;
  align?: "left" | "right";
}) {
  return (
    <View style={{ width, flexShrink: 0, overflow: "hidden" }}>
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          textAlign: align,
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        }}
      >
        {label}
      </Text>
    </View>
  );
}

const RequestLogRow = memo(function RequestLogRow({
  theme,
  req,
  locale,
  multiDay,
  rowWidth,
  modelWidth,
  sessionWidth,
  providerLabel,
  vendorLabel,
  modelLabel,
  sessionLabel,
  unpricedLabel,
  subagentLabel,
  onOpenSession,
}: {
  theme: PluginTheme;
  req: UsageRequestLog;
  locale: string;
  multiDay: boolean;
  rowWidth: number;
  modelWidth: number;
  sessionWidth: number;
  providerLabel: string;
  vendorLabel: string;
  modelLabel: string;
  sessionLabel: string;
  unpricedLabel: string;
  subagentLabel: string;
  onOpenSession(sessionKey: string): void;
}) {
  const c = theme.colors;
  const timeText = formatRequestLogTime(req.timestamp, multiDay);
  const speedText = req.speedTokPerSec != null ? `≈${Math.round(req.speedTokPerSec)} tok/s` : "—";
  const ttftText = req.ttftMs != null ? `≈${formatDurationHuman(req.ttftMs, locale)}` : "—";

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onOpenSession(req.sessionKey)}
      style={({ pressed }) => ({
        width: rowWidth,
        flexDirection: "row",
        alignItems: "center",
        gap: REQ_COLS.gap,
        paddingHorizontal: REQ_COLS.padX,
        paddingVertical: 9,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        backgroundColor: pressed ? c.surface2 : "transparent",
        overflow: "hidden",
      })}
    >
      <View style={{ width: multiDay ? REQ_COLS.timeMulti : REQ_COLS.timeSingle, flexShrink: 0, overflow: "hidden" }}>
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

      <View style={{ width: REQ_COLS.app, flexShrink: 0, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 6 }}>
        <ProviderLogo provider={req.provider} size={13} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1, minWidth: 0 }}>
          {providerLabel}
        </Text>
      </View>

      <View style={{ width: REQ_COLS.vendor, flexShrink: 0, overflow: "hidden" }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {vendorLabel}
        </Text>
      </View>

      <View style={{ width: modelWidth, flexShrink: 0, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
          {modelLabel}
        </Text>
        {req.isSubagent ? <Badge theme={theme} label={subagentLabel} tone="neutral" /> : null}
        {req.isError ? (
          <Badge theme={theme} label={req.statusCode != null ? `HTTP ${req.statusCode}` : "ERR"} tone="danger" />
        ) : null}
      </View>

      <View style={{ width: sessionWidth, flexShrink: 0, overflow: "hidden" }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11.5 }}>
          {sessionLabel}
        </Text>
      </View>

      <View style={{ width: REQ_COLS.cost, flexShrink: 0, overflow: "hidden" }}>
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

      <View style={{ width: REQ_COLS.newInput, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ textAlign: "right", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
        >
          {formatInteger(req.tokens.input, locale)}
        </Text>
      </View>

      <View style={{ width: REQ_COLS.output, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ textAlign: "right", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
        >
          {formatInteger(req.tokens.output, locale)}
        </Text>
      </View>

      <View style={{ width: REQ_COLS.cacheRead, flexShrink: 0, overflow: "hidden" }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            textAlign: "right",
            color: c.foreground,
            fontSize: 11.5,
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatCompactCount(req.tokens.cacheRead, locale)}
        </Text>
      </View>

      <View style={{ width: REQ_COLS.speed, flexShrink: 0, overflow: "hidden" }}>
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

      <View style={{ width: REQ_COLS.ttft, flexShrink: 0, overflow: "hidden" }}>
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
        const barColor = row.provider ? providerBrandColor(row.provider) : activeAccentColor(theme, "all");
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
              borderLeftColor: active ? barColor : "transparent",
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

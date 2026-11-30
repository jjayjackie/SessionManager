import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatSpeed, formatUsd } from "../shared/format";
import { PROVIDERS, type ProviderFilter, type ProviderId } from "../shared/schema";
import type { UsageBreakdownRow, UsageInput, UsageQuery, UsageRequestLog } from "../shared/usage-schema";
import { BarTrendChart, DistributionBars, ProgressMeter, type DistributionItem, type TrendBarItem } from "./charts";
import {
  defaultCustomRangeStrings,
  errorText,
  formatCompactCount,
  formatDurationHuman,
  formatInteger,
  formatPercentValue,
  formatRequestLogTime,
  formatTime,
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
type Granularity = UsageQuery["granularity"];
type StatusFilter = UsageQuery["statusFilter"];
type SortKey = UsageQuery["sort"];
type KpiMetric = "cost" | "requests" | "tokens" | "cacheHit";
type ChartMode = "bar" | "stacked";
type DrillTab = "requests" | "vendors" | "models" | "projects";

const USAGE_PAGE_SIZE = 50;
const USAGE_STORAGE_PREFIX = "sm.usage.v1:";

const REQ_COLS = {
  timeMulti: 118,
  timeSingle: 76,
  app: 116,
  vendor: 96,
  modelMin: 170,
  sessionMin: 136,
  cost: 84,
  newInput: 78,
  output: 72,
  cacheRead: 80,
  speed: 92,
  ttft: 74,
  gap: 8,
  padX: 14,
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
const VALID_RANGES = new Set<string>(["today", "24h", "7d", "30d", "month", "all", "custom"]);
const VALID_GRANULARITIES = new Set<string>(["auto", "hour", "day", "week"]);
const VALID_PROVIDERS = new Set<string>(["all", ...PROVIDERS]);
const VALID_METRICS = new Set<string>(["cost", "requests", "tokens", "cacheHit"]);
const VALID_CHART_MODES = new Set<string>(["bar", "stacked"]);
const VALID_DRILL_TABS = new Set<string>(["requests", "vendors", "models", "projects"]);

interface RememberedUsageState {
  range: RangeValue;
  customStart: string;
  customEnd: string;
  granularity: Granularity;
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
    granularity: "auto",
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
  const stored = readStoredJson<Partial<RememberedUsageState>>(`${USAGE_STORAGE_PREFIX}${hostId}`);
  const storedStart = stored && typeof stored.customStart === "string" ? stored.customStart.trim() : "";
  const storedEnd = stored && typeof stored.customEnd === "string" ? stored.customEnd.trim() : "";
  const storedStartIso = storedStart ? parseLocalBoundaryIso(storedStart, "start") : null;
  const storedEndIso = storedEnd ? parseLocalBoundaryIso(storedEnd, "end") : null;
  const storedCustomValid = Boolean(storedStartIso && storedEndIso && Date.parse(storedStartIso) < Date.parse(storedEndIso));
  const state: RememberedUsageState = {
    range: stored && typeof stored.range === "string" && VALID_RANGES.has(stored.range) ? (stored.range as RangeValue) : fallback.range,
    customStart: storedCustomValid ? storedStart : fallback.customStart,
    customEnd: storedCustomValid ? storedEnd : fallback.customEnd,
    granularity:
      stored && typeof stored.granularity === "string" && VALID_GRANULARITIES.has(stored.granularity)
        ? (stored.granularity as Granularity)
        : fallback.granularity,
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

  const [range, setRange] = useState<RangeValue>(sessionFilterKey ? "all" : saved.range);
  const [customStart, setCustomStart] = useState<string>(saved.customStart);
  const [customEnd, setCustomEnd] = useState<string>(saved.customEnd);
  const [committedCustom, setCommittedCustom] = useState<{ start: string; end: string; startIso: string; endIso: string }>(() => {
    const s = parseLocalBoundaryIso(saved.customStart, "start");
    const e = parseLocalBoundaryIso(saved.customEnd, "end");
    if (s && e && Date.parse(s) < Date.parse(e)) {
      return { start: saved.customStart.trim(), end: saved.customEnd.trim(), startIso: s, endIso: e };
    }
    const def = defaultCustomRangeStrings();
    return {
      start: def.start,
      end: def.end,
      startIso: parseLocalBoundaryIso(def.start, "start")!,
      endIso: parseLocalBoundaryIso(def.end, "end")!,
    };
  });
  const [granularity, setGranularity] = useState<Granularity>(saved.granularity);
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
  const [drillTab, setDrillTab] = useState<DrillTab>(saved.drillTab);
  const [kpiExpanded, setKpiExpanded] = useState(false);
  const prevSessionRef = useRef<string | null>(sessionFilterKey);

  const customValidation = useMemo(() => {
    const startIso = parseLocalBoundaryIso(customStart, "start");
    const endIso = parseLocalBoundaryIso(customEnd, "end");
    const valid = Boolean(startIso && endIso && Date.parse(startIso) < Date.parse(endIso));
    return { valid, startIso, endIso };
  }, [customStart, customEnd]);

  useEffect(() => {
    if (customValidation.valid && customValidation.startIso && customValidation.endIso) {
      setCommittedCustom({
        start: customStart.trim(),
        end: customEnd.trim(),
        startIso: customValidation.startIso,
        endIso: customValidation.endIso,
      });
    }
  }, [customEnd, customStart, customValidation.valid, customValidation.startIso, customValidation.endIso]);

  // When deep-linked to a specific session, default to "all" range so historical sessions show data immediately;
  // when exiting single-session scope, restore remembered general range, custom dates, and provider cleanly.
  useEffect(() => {
    if (sessionFilterKey) {
      setRange("all");
      setProvider("all");
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setPage(0);
    } else if (prevSessionRef.current) {
      const latestSaved = loadRememberedUsage(hostId);
      const sIso = parseLocalBoundaryIso(latestSaved.customStart, "start");
      const eIso = parseLocalBoundaryIso(latestSaved.customEnd, "end");
      setRange(latestSaved.range);
      setProvider(latestSaved.provider);
      setVendor(null);
      setModel(null);
      setProjectKey(null);
      setStatusFilter("all");
      setSearch("");
      setSearchResetToken((token) => token + 1);
      setCustomStart(latestSaved.customStart);
      setCustomEnd(latestSaved.customEnd);
      if (sIso && eIso && Date.parse(sIso) < Date.parse(eIso)) {
        setCommittedCustom({ start: latestSaved.customStart, end: latestSaved.customEnd, startIso: sIso, endIso: eIso });
      }
      setPage(0);
    }
    prevSessionRef.current = sessionFilterKey;
  }, [hostId, sessionFilterKey]);

  useEffect(() => {
    if (!sessionFilterKey) {
      saveRememberedUsage(hostId, {
        range,
        customStart: committedCustom.start,
        customEnd: committedCustom.end,
        granularity,
        provider,
        metric,
        chartMode,
        drillTab,
      });
    }
  }, [hostId, range, committedCustom.start, committedCustom.end, granularity, provider, metric, chartMode, drillTab, sessionFilterKey]);

  const queryInput: UsageInput = useMemo(
    () => ({
      range,
      startIso: range === "custom" ? committedCustom.startIso : null,
      endIso: range === "custom" ? committedCustom.endIso : null,
      granularity,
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
      range,
      committedCustom.startIso,
      committedCustom.endIso,
      granularity,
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

  const resetFilters = useCallback(() => {
    const defCustom = defaultCustomRangeStrings();
    const defStartIso = parseLocalBoundaryIso(defCustom.start, "start")!;
    const defEndIso = parseLocalBoundaryIso(defCustom.end, "end")!;
    setRange("today");
    setCustomStart(defCustom.start);
    setCustomEnd(defCustom.end);
    setCommittedCustom({ start: defCustom.start, end: defCustom.end, startIso: defStartIso, endIso: defEndIso });
    setGranularity("auto");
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
    granularity !== "auto" ||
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

  const rangeOptions = useMemo<SelectOption<RangeValue>[]>(
    () => [
      { value: "today", label: t("usage.range.today") },
      { value: "24h", label: t("usage.range.24h") },
      { value: "7d", label: t("usage.range.7d") },
      { value: "30d", label: t("usage.range.30d") },
      { value: "month", label: t("usage.range.month") },
      { value: "all", label: t("usage.range.all") },
      { value: "custom", label: t("usage.range.custom") },
    ],
    [t],
  );

  const customRangeButtonLabel = useMemo(() => {
    if (range !== "custom") return undefined;
    const s = committedCustom.start.replace(/^\d{4}-/, "");
    const e = committedCustom.end.replace(/^\d{4}-/, "");
    return s && e ? `${s} ~ ${e}` : t("usage.range.custom");
  }, [committedCustom.end, committedCustom.start, range, t]);

  const granularityOptions = useMemo<SelectOption<Granularity>[]>(
    () => [
      { value: "auto", label: t("usage.granularity.auto") },
      { value: "hour", label: t("usage.granularity.hour") },
      { value: "day", label: t("usage.granularity.day") },
      { value: "week", label: t("usage.granularity.week") },
    ],
    [t],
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

  const trendItems = useMemo<TrendBarItem[]>(() => {
    if (!data?.buckets.length) return [];
    const shortHour = resolvedGranularity === "hour" && (range === "today" || range === "24h");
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
  }, [data?.buckets, locale, metric, range, resolvedGranularity, t]);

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
  const requests = data?.requests ?? [];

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
    if (range !== "today" && range !== "24h") return true;
    if (range === "today") return false;
    // Last 24h usually crosses local midnight; show dates whenever the returned window or rows span >1 local calendar day.
    const startIso = data?.rangeStartIso;
    const endIso = data?.rangeEndIso;
    if (startIso && endIso) {
      const s = new Date(startIso);
      const e = new Date(Date.parse(endIso) - 1);
      if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime())) {
        if (s.getFullYear() !== e.getFullYear() || s.getMonth() !== e.getMonth() || s.getDate() !== e.getDate()) return true;
      }
    }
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
  }, [data?.rangeEndIso, data?.rangeStartIso, range, requests]);

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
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
      <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0 }}>
        {/* Row 1: Provider Segmented Bar + Search (identical alignment across all 4 main tabs) */}
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8 }}>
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
          <Select<RangeValue>
            theme={theme}
            compact
            label={t("usage.timeLabel")}
            value={range}
            displayValue={customRangeButtonLabel}
            options={rangeOptions}
            highlighted={range !== "today"}
            accentColor={accentColor}
            onChange={(next) => {
              setRange(next);
              setPage(0);
            }}
          />
          {range === "custom" ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: 28,
                paddingHorizontal: 7,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: customValidation.valid ? accentColor : c.statusWarning,
                backgroundColor: c.surface1,
              }}
            >
              <Icon name="Calendar" size={12} color={customValidation.valid ? accentColor : c.statusWarning} />
              <TextInput
                value={customStart}
                onChangeText={(val) => {
                  setCustomStart(val);
                  setPage(0);
                }}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={c.foregroundMuted}
                accessibilityLabel={t("usage.customStart")}
                autoCapitalize="none"
                autoCorrect={false}
                style={{ width: 92, color: c.foreground, fontSize: 11.5, fontFamily: "monospace", paddingVertical: 2 }}
              />
              <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>~</Text>
              <TextInput
                value={customEnd}
                onChangeText={(val) => {
                  setCustomEnd(val);
                  setPage(0);
                }}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={c.foregroundMuted}
                accessibilityLabel={t("usage.customEnd")}
                autoCapitalize="none"
                autoCorrect={false}
                style={{ width: 92, color: c.foreground, fontSize: 11.5, fontFamily: "monospace", paddingVertical: 2 }}
              />
            </View>
          ) : null}
          {range === "custom" && !customValidation.valid ? (
            <Text style={{ color: c.statusWarning, fontSize: 11 }}>
              {t("usage.customInvalidHint", { active: `${committedCustom.start} ~ ${committedCustom.end}` })}
            </Text>
          ) : null}
          <Select<Granularity>
            theme={theme}
            compact
            label={t("usage.granularityLabel")}
            value={granularity}
            options={granularityOptions}
            highlighted={granularity !== "auto"}
            accentColor={accentColor}
            onChange={(next) => {
              setGranularity(next);
              setPage(0);
            }}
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
            text={t("usage.sessionBanner", {
              session: sessionFilterTitle || data?.requests[0]?.sessionTitle || sessionFilterKey,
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
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: px, gap: 14 }}>
          {/* Section 1: 4 Interactive KPI Cards + Expandable Breakdown (modeled after 3.png) */}
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden" }}>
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
                      backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                      borderRightWidth: (!compact && idx < 3) || (compact && idx % 2 === 0) ? 1 : 0,
                      borderBottomWidth: active ? 2.5 : compact && idx < 2 ? 1 : 1,
                      borderRightColor: c.border,
                      borderBottomColor: active ? accentColor : c.border,
                    })}
                  >
                    <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      {card.label}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: c.foreground, fontSize: compact ? 18 : 22, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
                    >
                      {card.value}
                    </Text>
                    <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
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

          {/* Section 2: Graphical Trend Chart Card */}
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 14, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="BarChart3" size={14} color={accentColor} />
                <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "700" }}>
                  {`${t(`usage.metricTitle.${metric}`)} · ${t(`usage.byGranularity.${resolvedGranularity}`)}`}
                </Text>
              </View>

              {canStackMetric ? (
                <View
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
                  {(["bar", "stacked"] as const).map((m) => {
                    const active = chartMode === m;
                    return (
                      <Pressable
                        key={m}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: active }}
                        onPress={() => setChartMode(m)}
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
                  })}
                </View>
              ) : null}
            </View>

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
          </View>

          {/* Section 3: Graphical Model & Engine Distribution Cards */}
          <View style={{ flexDirection: wide ? "row" : "column", gap: 12 }}>
            <View style={{ flex: 1, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>{t("usage.distModels")}</Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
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

            <View style={{ flex: 1, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>{t("usage.distApps")}</Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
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
          <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden" }}>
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
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 4, alignItems: "center" }}>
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
                <View>
                  <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
                    <View style={{ flex: 1, minWidth: requestTableMinWidth(multiDayRequests) }}>
                      {/* Table Header */}
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: REQ_COLS.gap,
                          paddingHorizontal: REQ_COLS.padX,
                          paddingVertical: 8,
                          borderBottomWidth: 1,
                          borderBottomColor: c.border,
                          backgroundColor: c.surface0,
                        }}
                      >
                        <ColHeader theme={theme} label={t("usage.col.time")} width={multiDayRequests ? REQ_COLS.timeMulti : REQ_COLS.timeSingle} />
                        <ColHeader theme={theme} label={t("usage.col.app")} width={REQ_COLS.app} />
                        <ColHeader theme={theme} label={t("usage.col.vendor")} width={REQ_COLS.vendor} />
                        <ColHeader theme={theme} label={t("usage.col.model")} flex={1.3} minWidth={REQ_COLS.modelMin} />
                        <ColHeader theme={theme} label={t("usage.col.session")} flex={1.1} minWidth={REQ_COLS.sessionMin} />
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
                          providerLabel={providerLabels[req.provider]}
                          vendorLabel={formatVendorLabel(req.vendor, sessionLogLabel)}
                          modelLabel={formatModelLabel(req.model ?? req.normalizedModel, unknownModelLabel)}
                          sessionLabel={req.sessionTitle || baseName(req.projectPath) || t("list.untitled")}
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
  flex,
  minWidth,
  align = "left",
}: {
  theme: PluginTheme;
  label: string;
  width?: number;
  flex?: number;
  minWidth?: number;
  align?: "left" | "right";
}) {
  return (
    <Text
      numberOfLines={1}
      style={{
        width,
        flex,
        minWidth,
        textAlign: align,
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700",
      }}
    >
      {label}
    </Text>
  );
}

const RequestLogRow = memo(function RequestLogRow({
  theme,
  req,
  locale,
  multiDay,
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
        flexDirection: "row",
        alignItems: "center",
        gap: REQ_COLS.gap,
        paddingHorizontal: REQ_COLS.padX,
        paddingVertical: 9,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        backgroundColor: pressed ? c.surface2 : "transparent",
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          width: multiDay ? REQ_COLS.timeMulti : REQ_COLS.timeSingle,
          color: c.foregroundMuted,
          fontSize: 11.5,
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {timeText}
      </Text>

      <View style={{ width: REQ_COLS.app, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <ProviderLogo provider={req.provider} size={13} />
        <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
          {providerLabel}
        </Text>
      </View>

      <Text numberOfLines={1} style={{ width: REQ_COLS.vendor, color: c.foregroundMuted, fontSize: 12 }}>
        {vendorLabel}
      </Text>

      <View style={{ flex: 1.3, minWidth: REQ_COLS.modelMin, flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12, fontFamily: "monospace", flexShrink: 1 }}>
          {modelLabel}
        </Text>
        {req.isSubagent ? <Badge theme={theme} label={subagentLabel} tone="neutral" /> : null}
        {req.isError ? (
          <Badge theme={theme} label={req.statusCode != null ? `HTTP ${req.statusCode}` : "ERR"} tone="danger" />
        ) : null}
      </View>

      <Text numberOfLines={1} style={{ flex: 1.1, minWidth: REQ_COLS.sessionMin, color: c.foregroundMuted, fontSize: 11.5 }}>
        {sessionLabel}
      </Text>

      <Text
        numberOfLines={1}
        style={{
          width: REQ_COLS.cost,
          textAlign: "right",
          color: req.costUsd != null ? c.foreground : c.foregroundMuted,
          fontSize: 11.5,
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {req.costUsd != null ? formatUsd(req.costUsd, locale) : unpricedLabel}
      </Text>

      <Text
        numberOfLines={1}
        style={{ width: REQ_COLS.newInput, textAlign: "right", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
      >
        {formatInteger(req.tokens.input, locale)}
      </Text>

      <Text
        numberOfLines={1}
        style={{ width: REQ_COLS.output, textAlign: "right", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
      >
        {formatInteger(req.tokens.output, locale)}
      </Text>

      <Text
        numberOfLines={1}
        style={{
          width: REQ_COLS.cacheRead,
          textAlign: "right",
          color: c.foreground,
          fontSize: 11.5,
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {formatCompactCount(req.tokens.cacheRead, locale)}
      </Text>

      <Text
        numberOfLines={1}
        style={{
          width: REQ_COLS.speed,
          textAlign: "right",
          color: req.speedTokPerSec != null ? c.statusSuccess : c.foregroundMuted,
          fontSize: 11.5,
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {speedText}
      </Text>

      <Text
        numberOfLines={1}
        style={{
          width: REQ_COLS.ttft,
          textAlign: "right",
          color: req.ttftMs != null ? c.foreground : c.foregroundMuted,
          fontSize: 11.5,
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {ttftText}
      </Text>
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
        const barColor = row.provider ? providerBrandColor(row.provider) : c.accent;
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
              borderBottomWidth: idx === rows.length - 1 ? 0 : 1,
              borderBottomColor: c.border,
              borderLeftWidth: 2.5,
              borderLeftColor: active ? barColor : "transparent",
              backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 160 }}>
                {row.provider ? <ProviderLogo provider={row.provider} size={13} /> : null}
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1 }}>
                  {formatName(row)}
                </Text>
                {row.errorRequests > 0 ? (
                  <Badge theme={theme} label={t("usage.kpi.errors", { count: row.errorRequests })} tone="danger" />
                ) : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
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
              <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                {sub}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});

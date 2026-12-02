import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  View,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  PASEO_AGENT_BUCKETS,
  type PaseoAgentBucket,
  type PaseoAgentControlAction,
  type PaseoAgentItem,
} from "../shared/agents-schema";
import { PROVIDERS, type ProviderCounts, type ProviderFilter, type ProviderId } from "../shared/schema";
import {
  type DeleteAgentsProgress,
  useControlPaseoAgent,
  useDeletePaseoAgents,
  usePaseoAgents,
  usePreviewDeletePaseoAgents,
} from "./agent-telemetry-data";
import { ProgressMeter } from "./charts";
import { errorText, formatAge, formatDateTime, formatTime } from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  Divider,
  Field,
  ProviderBar,
  ProviderLogo,
  ProviderTag,
  SearchBox,
  SectionHeader,
  Select,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
  activeAccentColor,
  type SelectOption,
  type Tone,
} from "./ui";

type BucketFilter = "all" | PaseoAgentBucket;
type AgentSortKey = "updated" | "created" | "name" | "state";
type SortDirection = "asc" | "desc";

const AGENT_PAGE_SIZES = [25, 50, 100, 200] as const;
const DEFAULT_SORT_KEY: AgentSortKey = "updated";
const DEFAULT_SORT_DIRECTION: SortDirection = "desc";
const DEFAULT_PAGE_SIZE = 50;
const NO_PROJECT_KEY = "__no_project__";

interface FrozenDeleteTarget {
  id: string;
  title: string | null;
  cwd: string;
  resolvedProvider: PaseoAgentItem["resolvedProvider"];
  archivedAt: string;
  sessionKey: string | null;
  previewRootKey?: string | null;
  linkedSessionCount: number;
  linkedSubagentCount: number;
  hasSwarm: boolean;
}

interface AgentProjectSummary {
  key: string;
  path: string;
  name: string;
  total: number;
  matching: number;
  providers: ProviderId[];
  latestMs: number;
}

function snapshotArchivedItem(item: PaseoAgentItem): FrozenDeleteTarget | null {
  const archivedAt = typeof item.archivedAt === "string" ? item.archivedAt.trim() : "";
  if (!archivedAt) return null;
  return {
    id: item.id,
    title: item.title,
    cwd: item.cwd,
    resolvedProvider: item.resolvedProvider,
    archivedAt,
    sessionKey: item.sessionKey ?? null,
    linkedSessionCount: item.linkedSessionCount ?? 0,
    linkedSubagentCount: item.linkedSubagentCount ?? 0,
    hasSwarm: Boolean(item.hasSwarm),
  };
}

const BUCKET_ORDER: Record<PaseoAgentBucket, number> = {
  needs_input: 0,
  running: 1,
  attention: 2,
  done: 3,
  archived: 4,
};

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function normalizeProjectPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "/" || /^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return trimmed === "/" ? "/" : `${trimmed.slice(0, 2)}${trimmed[2]}`;
  }
  return trimmed.replace(/[\\/]+$/, "");
}

function projectKeyForItem(item: PaseoAgentItem): string {
  const normalized = normalizeProjectPath(item.cwd);
  return normalized || NO_PROJECT_KEY;
}

function activityTimestamp(item: PaseoAgentItem): number {
  return Date.parse(item.bucket === "archived" ? (item.archivedAt ?? item.updatedAt) : item.updatedAt) || 0;
}

function createdTimestamp(item: PaseoAgentItem): number {
  return Date.parse(item.createdAt) || 0;
}

function agentBadgeSpec(item: PaseoAgentItem): {
  labelKey:
    | "paseoAgents.state.needs_input"
    | "paseoAgents.state.running"
    | "paseoAgents.state.attention"
    | "paseoAgents.state.attentionError"
    | "paseoAgents.state.done"
    | "paseoAgents.state.doneError"
    | "paseoAgents.state.archived";
  tone: Tone;
  icon: string;
} {
  switch (item.bucket) {
    case "needs_input":
      return {
        labelKey: "paseoAgents.state.needs_input",
        tone: "warning",
        icon: "CircleAlert",
      };
    case "running":
      return {
        labelKey: "paseoAgents.state.running",
        tone: "success",
        icon: "Play",
      };
    case "attention":
      if (item.attentionReason === "error" || item.status === "error") {
        return {
          labelKey: "paseoAgents.state.attentionError",
          tone: "danger",
          icon: "CircleAlert",
        };
      }
      return {
        labelKey: "paseoAgents.state.attention",
        tone: "accent",
        icon: "Bell",
      };
    case "done":
      if (item.status === "error") {
        return {
          labelKey: "paseoAgents.state.doneError",
          tone: "danger",
          icon: "CircleAlert",
        };
      }
      return {
        labelKey: "paseoAgents.state.done",
        tone: "neutral",
        icon: "CheckCircle2",
      };
    case "archived":
      return {
        labelKey: "paseoAgents.state.archived",
        tone: "neutral",
        icon: "Archive",
      };
  }
}

function rowRailColor(theme: PluginTheme, item: PaseoAgentItem, selected: boolean): string {
  const c = theme.colors;
  if (selected) return c.accent;
  switch (item.bucket) {
    case "needs_input":
      return c.statusWarning;
    case "running":
      return c.statusSuccess;
    case "attention":
      return item.attentionReason === "error" || item.status === "error" ? c.statusDanger : c.accent;
    default:
      return "transparent";
  }
}

export interface PaseoAgentsViewProps {
  theme: PluginTheme;
  hostId: string;
  mode: "compact" | "medium" | "wide";
  extraWide?: boolean;
  openAgent?: (agentId: string) => void;
  onOpenSession?: (sessionKey: string) => void;
}

export function PaseoAgentsView({
  theme,
  hostId,
  mode,
  extraWide = false,
  openAgent,
  onOpenSession,
}: PaseoAgentsViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;
  const compact = mode === "compact";
  const wide = mode === "wide";
  const sidebarWidth = wide ? (extraWide ? 248 : 216) : 204;
  const px = compact ? 12 : 16;

  const agentsQuery = usePaseoAgents(hostId, true);
  const controlMutation = useControlPaseoAgent(hostId);
  const deleteMutation = useDeletePaseoAgents(hostId);

  const [bucketFilter, setBucketFilter] = useState<BucketFilter>("all");
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>("all");
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<AgentSortKey>(DEFAULT_SORT_KEY);
  const [sortDirection, setSortDirection] = useState<SortDirection>(DEFAULT_SORT_DIRECTION);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [page, setPage] = useState(0);
  const [selectedArchived, setSelectedArchived] = useState<ReadonlySet<string>>(new Set());
  const [activeAgentId, setActiveAgentId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<{ agentId: string; action: PaseoAgentControlAction } | null>(null);
  const [deleteSnapshot, setDeleteSnapshot] = useState<readonly FrozenDeleteTarget[] | null>(null);
  const [deleteSessions, setDeleteSessions] = useState(true);
  const [deletePreviewRev, setDeletePreviewRev] = useState(0);
  const [deleteProgress, setDeleteProgress] = useState<DeleteAgentsProgress | null>(null);
  const scrollRef = useRef<NativeScrollView | null>(null);

  const allItems = useMemo(() => agentsQuery.data?.items ?? [], [agentsQuery.data?.items]);
  const counts = agentsQuery.data?.counts ?? {
    total: 0,
    needs_input: 0,
    running: 0,
    attention: 0,
    done: 0,
    archived: 0,
  };
  const accentColor = activeAccentColor(theme, providerFilter);

  const allArchivedItems = useMemo(
    () => allItems.filter((item) => item.bucket === "archived"),
    [allItems],
  );
  const allArchivedIdSet = useMemo(
    () => new Set(allArchivedItems.map((item) => item.id)),
    [allArchivedItems],
  );

  // Intersect selection with currently existing archived agents so counts never drift.
  const effectiveSelected = useMemo(() => {
    const valid = new Set<string>();
    for (const id of selectedArchived) {
      if (allArchivedIdSet.has(id)) valid.add(id);
    }
    return valid;
  }, [allArchivedIdSet, selectedArchived]);

  const byProvider = useMemo<ProviderCounts>(() => {
    const next: ProviderCounts = { claude: 0, codex: 0, antigravity: 0 };
    for (const item of allItems) {
      if (item.resolvedProvider) next[item.resolvedProvider] += 1;
    }
    return next;
  }, [allItems]);

  const searchTerms = useMemo(
    () =>
      search
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [search],
  );

  const searchMatches = useCallback(
    (item: PaseoAgentItem, terms: readonly string[]) => {
      if (terms.length === 0) return true;
      const haystack = `${item.title ?? ""}\n${item.cwd}\n${item.model ?? ""}\n${item.provider}\n${item.resolvedProvider ?? ""}\n${item.id}\n${item.sessionId ?? ""}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    },
    [],
  );

  const providerScopedItems = useMemo(
    () =>
      providerFilter === "all"
        ? allItems
        : allItems.filter((item) => item.resolvedProvider === providerFilter),
    [allItems, providerFilter],
  );

  // Group agents by normalized cwd for the Sessions-style left sidebar and compact project Select.
  const projects = useMemo<AgentProjectSummary[]>(() => {
    const byKey = new Map<
      string,
      {
        key: string;
        path: string;
        total: number;
        matching: number;
        providerSet: Set<ProviderId>;
        latestMs: number;
      }
    >();
    for (const item of providerScopedItems) {
      const normalized = normalizeProjectPath(item.cwd);
      const key = normalized || NO_PROJECT_KEY;
      let entry = byKey.get(key);
      if (!entry) {
        entry = {
          key,
          path: normalized,
          total: 0,
          matching: 0,
          providerSet: new Set<ProviderId>(),
          latestMs: 0,
        };
        byKey.set(key, entry);
      }
      entry.total += 1;
      if (item.resolvedProvider) entry.providerSet.add(item.resolvedProvider);
      const ts = activityTimestamp(item);
      if (ts > entry.latestMs) entry.latestMs = ts;
      const matchesBucket = bucketFilter === "all" || item.bucket === bucketFilter;
      if (matchesBucket && searchMatches(item, searchTerms)) {
        entry.matching += 1;
      }
    }
    const noProjectLabel = t("paseoAgents.noProject");
    return [...byKey.values()]
      .map((entry) => ({
        key: entry.key,
        path: entry.path,
        name: entry.path ? baseName(entry.path) : noProjectLabel,
        total: entry.total,
        matching: entry.matching,
        providers: PROVIDERS.filter((provider) => entry.providerSet.has(provider)),
        latestMs: entry.latestMs,
      }))
      .sort((a, b) => {
        if (a.key === NO_PROJECT_KEY && b.key !== NO_PROJECT_KEY) return 1;
        if (b.key === NO_PROJECT_KEY && a.key !== NO_PROJECT_KEY) return -1;
        if (b.latestMs !== a.latestMs) return b.latestMs - a.latestMs;
        if (b.total !== a.total) return b.total - a.total;
        return a.path.localeCompare(b.path);
      });
  }, [bucketFilter, providerScopedItems, searchMatches, searchTerms, t]);

  const effectiveProjectKey = useMemo(
    () => (projectKey && projects.some((project) => project.key === projectKey) ? projectKey : null),
    [projectKey, projects],
  );

  // Scoped items ignoring bucket filter: drives live per-state dropdown counts and matching archived selection.
  const itemsIgnoringBucket = useMemo(
    () =>
      providerScopedItems.filter((item) => {
        if (effectiveProjectKey && projectKeyForItem(item) !== effectiveProjectKey) return false;
        return searchMatches(item, searchTerms);
      }),
    [effectiveProjectKey, providerScopedItems, searchMatches, searchTerms],
  );

  const scopedBucketCounts = useMemo(() => {
    const next: Record<BucketFilter, number> = {
      all: 0,
      needs_input: 0,
      running: 0,
      attention: 0,
      done: 0,
      archived: 0,
    };
    for (const item of itemsIgnoringBucket) {
      next.all += 1;
      next[item.bucket] += 1;
    }
    return next;
  }, [itemsIgnoringBucket]);

  const filteredItems = useMemo(() => {
    const untitledLabel = t("paseoAgents.untitled");
    const dir = sortDirection === "asc" ? 1 : -1;
    const list =
      bucketFilter === "all"
        ? [...itemsIgnoringBucket]
        : itemsIgnoringBucket.filter((item) => item.bucket === bucketFilter);

    return list.sort((a, b) => {
      let diff = 0;
      switch (sortKey) {
        case "updated":
          diff = (activityTimestamp(a) - activityTimestamp(b)) * dir;
          break;
        case "created":
          diff = (createdTimestamp(a) - createdTimestamp(b)) * dir;
          break;
        case "name": {
          const nameA = a.title?.trim() || untitledLabel;
          const nameB = b.title?.trim() || untitledLabel;
          diff = nameA.localeCompare(nameB, locale, { numeric: true, sensitivity: "base" }) * dir;
          break;
        }
        case "state": {
          const orderDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
          diff = sortDirection === "desc" ? orderDiff : -orderDiff;
          break;
        }
      }
      if (diff !== 0) return diff;
      const tsDiff = activityTimestamp(b) - activityTimestamp(a);
      if (tsDiff !== 0) return tsDiff;
      const bucketDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
      if (bucketDiff !== 0) return bucketDiff;
      return a.id.localeCompare(b.id);
    });
  }, [bucketFilter, itemsIgnoringBucket, locale, sortDirection, sortKey, t]);

  const visibleArchivedItems = useMemo(
    () => itemsIgnoringBucket.filter((item) => item.bucket === "archived"),
    [itemsIgnoringBucket],
  );

  const allVisibleArchivedSelected = useMemo(() => {
    if (visibleArchivedItems.length === 0) return false;
    return visibleArchivedItems.every((item) => effectiveSelected.has(item.id));
  }, [effectiveSelected, visibleArchivedItems]);

  const pages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const safePage = Math.min(page, pages - 1);
  const pageItems = useMemo(
    () => filteredItems.slice(safePage * pageSize, (safePage + 1) * pageSize),
    [filteredItems, pageSize, safePage],
  );

  const pageArchivedItems = useMemo(
    () => pageItems.filter((item) => item.bucket === "archived"),
    [pageItems],
  );
  const selectedOnPageCount = useMemo(
    () => pageArchivedItems.filter((item) => effectiveSelected.has(item.id)).length,
    [effectiveSelected, pageArchivedItems],
  );
  const allPageArchivedSelected =
    pageArchivedItems.length > 0 && selectedOnPageCount === pageArchivedItems.length;
  const somePageArchivedSelected = selectedOnPageCount > 0 && !allPageArchivedSelected;

  const listRenderKey = `${hostId}:${providerFilter}:${effectiveProjectKey ?? ""}:${bucketFilter}:${sortKey}:${sortDirection}:${pageSize}:${safePage}`;

  useEffect(() => {
    if (listRenderKey || search) {
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }
  }, [listRenderKey, search]);

  const providerLabels = useMemo<Record<ProviderFilter, string>>(
    () => ({
      all: t("provider.all"),
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  const projectOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "", label: t("projects.all") },
      ...projects.map((project) => ({
        value: project.key,
        label: project.name,
        hint: project.path || undefined,
      })),
    ],
    [projects, t],
  );

  const stateOptions = useMemo<SelectOption<BucketFilter>[]>(
    () =>
      (["all", ...PASEO_AGENT_BUCKETS] as readonly BucketFilter[]).map((bucket) => {
        const baseLabel = bucket === "all" ? t("paseoAgents.filterAll") : t(`paseoAgents.state.${bucket}`);
        return {
          value: bucket,
          label: `${baseLabel} (${scopedBucketCounts[bucket]})`,
        };
      }),
    [scopedBucketCounts, t],
  );

  const stateDisplayValue =
    bucketFilter === "all"
      ? t("paseoAgents.filterAll")
      : `${t(`paseoAgents.state.${bucketFilter}`)} (${scopedBucketCounts[bucketFilter]})`;

  const sortOptions = useMemo<SelectOption<AgentSortKey>[]>(
    () => [
      { value: "updated", label: t("paseoAgents.sort.updated") },
      { value: "created", label: t("paseoAgents.sort.created") },
      { value: "name", label: t("paseoAgents.sort.name") },
      { value: "state", label: t("paseoAgents.sort.state") },
    ],
    [t],
  );

  const pageSizeOptions = useMemo<SelectOption<string>[]>(
    () => AGENT_PAGE_SIZES.map((size) => ({ value: String(size), label: t("filter.pageSize", { count: size }) })),
    [t],
  );

  const commitSearch = useCallback((value: string) => {
    setSearch((current) => {
      if (current === value) return current;
      setPage(0);
      return value;
    });
  }, []);

  const changeBucket = useCallback((next: BucketFilter) => {
    setBucketFilter(next);
    setPage(0);
  }, []);

  const changeProvider = useCallback((next: ProviderFilter) => {
    setProviderFilter(next);
    setProjectKey(null);
    setPage(0);
  }, []);

  const changeProject = useCallback((next: string | null) => {
    setProjectKey(next);
    setPage(0);
  }, []);

  const changeSortKey = useCallback((next: AgentSortKey) => {
    setSortKey(next);
    setPage(0);
  }, []);

  const toggleSortDirection = useCallback(() => {
    setSortDirection((current) => (current === "desc" ? "asc" : "desc"));
    setPage(0);
  }, []);

  const changePageSize = useCallback((raw: string) => {
    const parsed = Number(raw);
    if ((AGENT_PAGE_SIZES as readonly number[]).includes(parsed)) {
      setPageSize(parsed);
      setPage(0);
    }
  }, []);

  const resetFilters = useCallback(() => {
    setBucketFilter("all");
    setProviderFilter("all");
    setProjectKey(null);
    setSortKey(DEFAULT_SORT_KEY);
    setSortDirection(DEFAULT_SORT_DIRECTION);
    setPageSize(DEFAULT_PAGE_SIZE);
    setSearch("");
    setSearchResetToken((token) => token + 1);
    setPage(0);
  }, []);

  const hasActiveFilters =
    bucketFilter !== "all" ||
    providerFilter !== "all" ||
    Boolean(effectiveProjectKey) ||
    Boolean(search.trim()) ||
    sortKey !== DEFAULT_SORT_KEY ||
    sortDirection !== DEFAULT_SORT_DIRECTION ||
    pageSize !== DEFAULT_PAGE_SIZE;

  const toggleArchivedSelect = useCallback((agentId: string) => {
    setSelectedArchived((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

  const toggleSelectPageArchived = useCallback(() => {
    if (pageArchivedItems.length === 0) return;
    setSelectedArchived((current) => {
      const next = new Set(current);
      const allSelected = pageArchivedItems.every((item) => next.has(item.id));
      for (const item of pageArchivedItems) {
        if (allSelected) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  }, [pageArchivedItems]);

  const toggleSelectAllArchived = useCallback(() => {
    if (visibleArchivedItems.length === 0) return;
    if (!allVisibleArchivedSelected && bucketFilter !== "all" && bucketFilter !== "archived") {
      setBucketFilter("archived");
      setPage(0);
    }
    setSelectedArchived((current) => {
      const next = new Set(current);
      for (const item of visibleArchivedItems) {
        if (allVisibleArchivedSelected) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  }, [allVisibleArchivedSelected, bucketFilter, visibleArchivedItems]);

  const clearArchivedSelection = useCallback(() => {
    setSelectedArchived(new Set());
  }, []);

  const runControl = useCallback(
    async (agentId: string, action: PaseoAgentControlAction) => {
      setBusyAction({ agentId, action });
      try {
        const res = await controlMutation.mutateAsync({ agentId, action });
        if (res.ok) {
          toast.show(t(`paseoAgents.toast.${action}`), { variant: "success" });
          if (action === "unarchive") {
            setSelectedArchived((current) => {
              if (!current.has(agentId)) return current;
              const next = new Set(current);
              next.delete(agentId);
              return next;
            });
          }
        } else {
          toast.error(res.error || t("paseoAgents.toast.actionFailed"));
        }
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        setBusyAction(null);
      }
    },
    [controlMutation, t, toast],
  );

  const liveItemsById = useMemo(() => {
    const map = new Map<string, PaseoAgentItem>();
    for (const item of allItems) map.set(item.id, item);
    return map;
  }, [allItems]);

  const activeItem = useMemo(
    () => (activeAgentId ? (liveItemsById.get(activeAgentId) ?? null) : null),
    [activeAgentId, liveItemsById],
  );

  useEffect(() => {
    if (activeAgentId && agentsQuery.data && !liveItemsById.has(activeAgentId)) {
      setActiveAgentId(null);
    }
  }, [activeAgentId, agentsQuery.data, liveItemsById]);

  const selectAgent = useCallback((agentId: string) => {
    setActiveAgentId(agentId);
  }, []);

  const toggleDeleteSessions = useCallback(() => {
    setDeleteSessions((current) => {
      const next = !current;
      if (next) setDeletePreviewRev((rev) => rev + 1);
      return next;
    });
  }, []);

  const requestDeleteSingle = useCallback(
    (agentId: string) => {
      const match = allArchivedItems.find((item) => item.id === agentId);
      const snap = match ? snapshotArchivedItem(match) : null;
      if (!snap) return;
      if (!wide) setActiveAgentId(null);
      setDeleteSessions(true);
      setDeletePreviewRev((rev) => rev + 1);
      setDeleteSnapshot([snap]);
    },
    [allArchivedItems, wide],
  );

  const requestDeleteSelected = useCallback(() => {
    const targets = allArchivedItems
      .filter((item) => effectiveSelected.has(item.id))
      .map(snapshotArchivedItem)
      .filter((item): item is FrozenDeleteTarget => item !== null);
    if (targets.length === 0) return;
    if (!wide) setActiveAgentId(null);
    setDeleteSessions(true);
    setDeletePreviewRev((rev) => rev + 1);
    setDeleteSnapshot(targets);
  }, [allArchivedItems, effectiveSelected, wide]);

  // Freeze target set at dialog open: on 5s refreshes ONLY prune ineligible targets, NEVER add newly archived agents.
  const { confirmTargets, prunedCount } = useMemo(() => {
    if (!deleteSnapshot) return { confirmTargets: [] as FrozenDeleteTarget[], prunedCount: 0 };
    const eligible: FrozenDeleteTarget[] = [];
    let pruned = 0;
    for (const snap of deleteSnapshot) {
      const live = liveItemsById.get(snap.id);
      const liveArchivedAt = typeof live?.archivedAt === "string" ? live.archivedAt.trim() : "";
      if (
        live &&
        live.bucket === "archived" &&
        liveArchivedAt.length > 0 &&
        liveArchivedAt === snap.archivedAt
      ) {
        eligible.push(snap);
      } else {
        pruned += 1;
      }
    }
    return { confirmTargets: eligible, prunedCount: pruned };
  }, [deleteSnapshot, liveItemsById]);

  const confirmTargetIds = useMemo(
    () => confirmTargets.map((item) => item.id),
    [confirmTargets],
  );

  const previewEnabled =
    Boolean(deleteSnapshot) &&
    deleteSessions &&
    confirmTargetIds.length > 0 &&
    !deleteMutation.isPending;

  const previewQuery = usePreviewDeletePaseoAgents(
    hostId,
    confirmTargetIds,
    previewEnabled,
    deletePreviewRev,
  );

  const deleteTreeSummary = useMemo(() => {
    if (previewQuery.data) {
      let ambiguousCount = 0;
      for (const entry of Object.values(previewQuery.data.byAgent)) {
        if (entry.ambiguousRoot) ambiguousCount += 1;
      }
      return {
        sessions: previewQuery.data.uniqueSessionsCount,
        subagents: previewQuery.data.uniqueSubagentCount,
        swarms: previewQuery.data.swarmCount,
        ambiguousCount,
        fromServer: true,
      };
    }
    let sessions = 0;
    let subagents = 0;
    let swarms = 0;
    for (const target of confirmTargets) {
      sessions += target.linkedSessionCount;
      subagents += target.linkedSubagentCount;
      if (target.hasSwarm) swarms += 1;
    }
    return { sessions, subagents, swarms, ambiguousCount: 0, fromServer: false };
  }, [confirmTargets, previewQuery.data]);

  const runPermanentDelete = useCallback(async () => {
    if (confirmTargets.length === 0) {
      setDeleteSnapshot(null);
      return;
    }
    if (
      deleteSessions &&
      (previewQuery.isPending || previewQuery.isFetching || previewQuery.isError || !previewQuery.data)
    ) {
      return;
    }
    const previewData = deleteSessions ? (previewQuery.data ?? null) : null;
    const previewByAgent = previewData?.byAgent ?? null;
    const frozenRunTargets: FrozenDeleteTarget[] = confirmTargets.map((item) => ({
      ...item,
      previewRootKey: previewByAgent
        ? (Object.prototype.hasOwnProperty.call(previewByAgent, item.id)
            ? (previewByAgent[item.id]?.rootSessionKey ?? null)
            : null)
        : item.sessionKey,
    }));
    const previewTokens =
      previewData && previewData.previewTokens.length > 0 ? previewData.previewTokens : undefined;
    const expectedRootKeysByAgent: Record<string, string | null> | undefined =
      previewData && !previewTokens
        ? Object.fromEntries(
            frozenRunTargets.map((item) => [item.id, item.previewRootKey ?? null]),
          )
        : undefined;
    setDeleteProgress({
      total: frozenRunTargets.length,
      completed: 0,
      deleted: 0,
      skipped: 0,
      deferred: 0,
      failed: 0,
      batchIndex: 1,
      totalBatches: Math.max(1, Math.ceil(frozenRunTargets.length / 8)),
    });
    try {
      const res = await deleteMutation.mutateAsync({
        targets: frozenRunTargets.map((item) => ({
          id: item.id,
          expectedArchivedAt: item.archivedAt,
        })),
        deleteSessions,
        ...(previewTokens
          ? { previewTokens }
          : previewData
            ? {
                expectedSessionKeys: previewData.sessionKeys,
                treesByRootKey: previewData.treesByRootKey,
                expectedRootKeysByAgent,
              }
            : {}),
        onProgress: setDeleteProgress,
      });
      const deletedSet = new Set(
        res.results.filter((entry) => entry.ok).map((entry) => entry.agentId),
      );
      if (deletedSet.size > 0) {
        setSelectedArchived((current) => {
          const next = new Set(current);
          for (const id of deletedSet) next.delete(id);
          return next;
        });
        setActiveAgentId((current) => (current && deletedSet.has(current) ? null : current));
      }
      // Exact partition invariant: deletedCount + skippedCount + deferredCount + failedCount === results.length
      const deleted = res.deletedCount;
      const skipped = res.skippedCount;
      const deferred = res.deferredCount;
      const hardFailed = res.failedCount;
      const deletedSessions = res.deletedSessionsCount;
      const blockedSessions = res.blockedSessionsCount;
      const failedSessions = res.failedSessionsCount;
      const targetById = new Map(frozenRunTargets.map((target) => [target.id, target]));
      const outcomesMap = res.sessionOutcomes ?? null;
      const outcomeEntries = outcomesMap ? Object.values(outcomesMap) : null;
      let partialTrashCount = 0;
      let timedOutCount = 0;
      let unkeyedPlanChanged = 0;
      let ambiguousRootSessions = 0;
      let notFoundSessions = 0;
      let invalidSessionIds = 0;
      if (deleteSessions) {
        for (const entry of res.results) {
          if (!(entry.ok || entry.outcome === "deleted")) continue;
          const sc = entry.sessionCleanup;
          if (!sc) continue;
          const reason = sc.skippedReason;
          const target = targetById.get(entry.agentId);
          const previewEntry =
            previewByAgent && Object.prototype.hasOwnProperty.call(previewByAgent, entry.agentId)
              ? previewByAgent[entry.agentId]
              : undefined;
          // Exact per-agent root key for cross-batch not_found suppression:
          // never suppress not_found when a different root sharing the same sessionId was deleted.
          const exactRootKey =
            previewEntry !== undefined
              ? (target?.previewRootKey ??
                (previewEntry.linkedSessionCount > 0 && !previewEntry.ambiguousRoot
                  ? (sc.resolvedSessionKey ?? null)
                  : null))
              : (sc.resolvedSessionKey ?? target?.previewRootKey ?? null);

          const alreadyCleanedInMerged =
            outcomesMap !== null &&
            exactRootKey !== null &&
            Object.prototype.hasOwnProperty.call(outcomesMap, exactRootKey) &&
            (outcomesMap[exactRootKey] === "deleted" ||
              outcomesMap[exactRootKey] === "embedded");

          const agentKeys = new Set<string>();
          if (sc.resolvedSessionKey) agentKeys.add(sc.resolvedSessionKey);
          for (const key of sc.resolvedSessionKeys ?? []) {
            if (key) agentKeys.add(key);
          }
          if (exactRootKey) agentKeys.add(exactRootKey);
          const anyKeyTrackedInOutcomes =
            outcomesMap !== null &&
            [...agentKeys].some((key) => Object.prototype.hasOwnProperty.call(outcomesMap, key));

          if (sc.partialTrash || reason === "partial_trash") {
            partialTrashCount += 1;
          }
          if (sc.timedOut || reason === "timeout_budget") {
            timedOutCount += 1;
          }
          if (!anyKeyTrackedInOutcomes) {
            if (sc.planChangedCount > 0) {
              unkeyedPlanChanged += sc.planChangedCount;
            } else if (reason === "plan_changed") {
              unkeyedPlanChanged += 1;
            }
          }
          if (sc.ambiguousRoot || reason === "ambiguous_root") {
            ambiguousRootSessions += 1;
          }
          if ((sc.notFound || reason === "not_found") && !alreadyCleanedInMerged) {
            notFoundSessions += 1;
          }
          if (sc.invalidSessionId || reason === "invalid_session_id") {
            invalidSessionIds += 1;
          }
        }
      }
      const dedupedPlanChanged = outcomeEntries
        ? outcomeEntries.filter((outcome) => outcome === "plan_changed").length
        : 0;
      const effectivePlanChanged = dedupedPlanChanged + unkeyedPlanChanged;
      const hasPartialTrash =
        deleteSessions &&
        (partialTrashCount > 0 ||
          Boolean(outcomeEntries?.some((outcome) => outcome === "partial_trash")) ||
          (deletedSessions === 0 &&
            res.results.some(
              (entry) =>
                (entry.ok || entry.outcome === "deleted") && Boolean(entry.sessionCleanup?.trashedAny),
            )));
      const hasSessionTimeout =
        deleteSessions &&
        (timedOutCount > 0 || Boolean(outcomeEntries?.some((outcome) => outcome === "timed_out")));
      const firstIssue = res.results.find((entry) => !entry.ok);
      const reasonHint = firstIssue?.reason
        ? ` (${t(`paseoAgents.deleteReason.${firstIssue.reason}`)})`
        : "";

      const activeBlockedFromOutcomes = outcomeEntries
        ? outcomeEntries.filter((outcome) => outcome === "blocked").length
        : 0;
      const activeBlockedSessions = outcomeEntries
        ? Math.max(activeBlockedFromOutcomes, blockedSessions - effectivePlanChanged)
        : Math.max(0, blockedSessions - effectivePlanChanged);

      const sessionParts: string[] = [];
      if (deletedSessions > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsTrashed", { count: deletedSessions }));
      }
      if (hasPartialTrash) {
        sessionParts.push(t("paseoAgents.toast.sessionsPartialTrash"));
      }
      if (activeBlockedSessions > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsBlocked", { count: activeBlockedSessions }));
      }
      if (effectivePlanChanged > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsPlanChanged", { count: effectivePlanChanged }));
      }
      if (ambiguousRootSessions > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsAmbiguousRoot", { count: ambiguousRootSessions }));
      }
      if (notFoundSessions > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsNotFound", { count: notFoundSessions }));
      }
      if (invalidSessionIds > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsInvalidId", { count: invalidSessionIds }));
      }
      if (failedSessions > 0) {
        sessionParts.push(t("paseoAgents.toast.sessionsFailed", { count: failedSessions }));
      }
      if (hasSessionTimeout) {
        sessionParts.push(t("paseoAgents.toast.sessionsTimeout"));
      }
      const sessionNote =
        sessionParts.length > 0
          ? ` ${t("paseoAgents.toast.sessionSummary", { summary: sessionParts.join(" · ") })}`
          : "";
      const hasSessionIssues =
        activeBlockedSessions > 0 ||
        failedSessions > 0 ||
        hasPartialTrash ||
        effectivePlanChanged > 0 ||
        ambiguousRootSessions > 0 ||
        notFoundSessions > 0 ||
        invalidSessionIds > 0 ||
        hasSessionTimeout;

      if (deleted > 0 && skipped === 0 && deferred === 0 && hardFailed === 0) {
        toast.show(`${t("paseoAgents.toast.deleted", { count: deleted })}${sessionNote}`, {
          variant: hasSessionIssues ? "warning" : "success",
          durationMs: hasSessionIssues ? 6500 : undefined,
        });
      } else if (deferred > 0) {
        if (deleted === 0 && skipped === 0 && hardFailed === 0) {
          toast.show(t("paseoAgents.toast.deleteAllDeferred", { count: deferred }), {
            variant: "warning",
            durationMs: 7000,
          });
        } else {
          const parts: string[] = [];
          if (deleted > 0) parts.push(t("paseoAgents.toast.partDeleted", { count: deleted }));
          if (skipped > 0) parts.push(t("paseoAgents.toast.partSkipped", { count: skipped }));
          parts.push(t("paseoAgents.toast.partDeferred", { count: deferred }));
          if (hardFailed > 0) parts.push(t("paseoAgents.toast.partFailed", { count: hardFailed }));
          toast.show(
            `${t("paseoAgents.toast.deleteWithDeferred", { summary: parts.join(" · ") })}${reasonHint}${sessionNote}`,
            { variant: "warning", durationMs: 7000 },
          );
        }
      } else if (deleted > 0) {
        const message =
          skipped > 0 && hardFailed > 0
            ? t("paseoAgents.toast.deletePartialMixed", {
                ok: deleted,
                skipped,
                failed: hardFailed,
              })
            : skipped > 0
              ? t("paseoAgents.toast.deletePartialSkipped", {
                  ok: deleted,
                  skipped,
                })
              : t("paseoAgents.toast.deletePartial", {
                  ok: deleted,
                  failed: hardFailed,
                });
        toast.show(`${message}${reasonHint}${sessionNote}`, { variant: "warning", durationMs: 6500 });
      } else if (skipped > 0 && hardFailed === 0) {
        toast.show(
          `${t("paseoAgents.toast.deleteAllSkipped", { skipped })}${reasonHint}`,
          { variant: "warning", durationMs: 6000 },
        );
      } else {
        const reasonMsg = firstIssue?.reason
          ? t(`paseoAgents.deleteReason.${firstIssue.reason}`)
          : firstIssue?.error || t("paseoAgents.toast.deleteFailed");
        toast.error(reasonMsg);
      }
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setDeleteProgress(null);
      setDeleteSnapshot(null);
    }
  }, [
    confirmTargets,
    deleteMutation,
    deleteSessions,
    previewQuery.data,
    previewQuery.isError,
    previewQuery.isFetching,
    previewQuery.isPending,
    t,
    toast,
  ]);

  const pager =
    pages > 1 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button
          theme={theme}
          compact
          iconOnly
          icon="ChevronLeft"
          label={t("list.previous")}
          disabled={safePage <= 0}
          onPress={() => setPage(safePage - 1)}
        />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: safePage + 1, pages })}
        </Text>
        <Button
          theme={theme}
          compact
          iconOnly
          icon="ChevronRight"
          label={t("list.next")}
          disabled={safePage >= pages - 1}
          onPress={() => setPage(safePage + 1)}
        />
      </View>
    ) : null;

  const pageIndicator =
    filteredItems.length > 0 ? (
      pages > 1 ? (
        pager
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: 1, pages: 1 })}
        </Text>
      )
    ) : null;

  const globalBusy = deleteMutation.isPending;
  const previewBusy =
    deleteSessions &&
    !globalBusy &&
    confirmTargets.length > 0 &&
    (previewQuery.isPending || previewQuery.isFetching);
  const previewFailed =
    deleteSessions &&
    !globalBusy &&
    confirmTargets.length > 0 &&
    previewQuery.isError;
  const confirmDeleteDisabled =
    confirmTargets.length === 0 ||
    previewBusy ||
    previewFailed ||
    (deleteSessions && !globalBusy && !previewQuery.data);
  const reserveCheckboxSlot = !compact || pageArchivedItems.length > 0;

  const handleOpenSession = useMemo(
    () =>
      onOpenSession
        ? (sessionKey: string) => {
            if (!wide) setActiveAgentId(null);
            onOpenSession(sessionKey);
          }
        : undefined,
    [onOpenSession, wide],
  );

  const detailPane = (
    <AgentDetailPane
      theme={theme}
      item={activeItem}
      locale={locale}
      busyAction={activeItem && busyAction?.agentId === activeItem.id ? busyAction.action : null}
      deleting={globalBusy}
      openAgent={openAgent}
      onOpenSession={handleOpenSession}
      onControl={runControl}
      onDeletePermanent={requestDeleteSingle}
    />
  );

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      {/* Band 1: 5-State Industrial Telemetry Strip (matching Sessions) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem
          theme={theme}
          label={t("paseoAgents.state.needs_input")}
          value={String(counts.needs_input)}
          valueColor={counts.needs_input > 0 ? c.statusWarning : undefined}
        />
        <TelemetryDivider theme={theme} />
        <TelemetryItem
          theme={theme}
          label={t("paseoAgents.state.running")}
          value={String(counts.running)}
          valueColor={counts.running > 0 ? c.statusSuccess : undefined}
        />
        <TelemetryDivider theme={theme} />
        <TelemetryItem
          theme={theme}
          label={t("paseoAgents.state.attention")}
          value={String(counts.attention)}
          valueColor={counts.attention > 0 ? c.accent : undefined}
        />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("paseoAgents.state.done")} value={String(counts.done)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem
          theme={theme}
          label={t("paseoAgents.state.archived")}
          value={String(counts.archived)}
          valueColor={counts.archived > 0 ? c.foregroundMuted : undefined}
        />
        <View style={{ flex: 1 }} />
        {agentsQuery.data?.fetchedAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("status.updated", { time: formatTime(agentsQuery.data.fetchedAt, locale) })}
          </Text>
        ) : null}
      </TelemetryStrip>

      {/* Band 2: Provider Switcher + Search & Compact Filter / Archived-Ops Bar (matching Sessions) */}
      <View
        style={{
          gap: 8,
          paddingHorizontal: px,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface0,
        }}
      >
        {/* Row 1: Provider Bar + Search Box */}
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "center",
            gap: 8,
          }}
        >
          <ProviderBar
            theme={theme}
            value={providerFilter}
            total={allItems.length}
            counts={byProvider}
            onChange={changeProvider}
            labels={providerLabels}
          />
          <SearchBox
            theme={theme}
            compact={compact}
            placeholder={t("paseoAgents.searchPlaceholder")}
            clearLabel={t("toolbar.clearSearch")}
            resetToken={searchResetToken}
            onCommit={commitSearch}
            accentColor={accentColor}
          />
        </View>

        {/* Row 2: Compact Horizontal Filter Dropdowns & Archived Bulk Actions */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 6, alignItems: "center" }}
          style={{ flexGrow: 0 }}
        >
          {compact ? (
            <Select
              theme={theme}
              compact
              label={t("filter.project")}
              value={effectiveProjectKey ?? ""}
              options={projectOptions}
              highlighted={Boolean(effectiveProjectKey)}
              accentColor={accentColor}
              onChange={(value) => changeProject(value || null)}
            />
          ) : null}
          <Select
            theme={theme}
            compact
            label={t("filter.state")}
            value={bucketFilter}
            displayValue={stateDisplayValue}
            options={stateOptions}
            highlighted={bucketFilter !== "all"}
            accentColor={accentColor}
            onChange={changeBucket}
          />
          <Select
            theme={theme}
            compact
            label={t("filter.sort")}
            value={sortKey}
            options={sortOptions}
            accentColor={accentColor}
            onChange={changeSortKey}
          />
          <Button
            theme={theme}
            compact
            iconOnly
            icon={sortDirection === "desc" ? "ArrowDownWideNarrow" : "ArrowUpNarrowWide"}
            label={sortDirection === "desc" ? t("filter.descending") : t("filter.ascending")}
            onPress={toggleSortDirection}
          />
          <Select
            theme={theme}
            compact
            label={t("filter.perPage")}
            value={String(pageSize)}
            options={pageSizeOptions}
            accentColor={accentColor}
            onChange={changePageSize}
          />
          {counts.archived > 0 ? (
            <>
              <View style={{ width: 1, height: 16, backgroundColor: c.border, marginHorizontal: 2 }} />
              {visibleArchivedItems.length > 0 ? (
                <Button
                  theme={theme}
                  compact
                  icon={allVisibleArchivedSelected ? "X" : "Check"}
                  label={
                    allVisibleArchivedSelected
                      ? t("paseoAgents.deselectAllArchived")
                      : t("paseoAgents.selectAllArchived")
                  }
                  disabled={globalBusy}
                  onPress={toggleSelectAllArchived}
                />
              ) : null}
              <Button
                theme={theme}
                compact
                variant={effectiveSelected.size > 0 ? "danger" : "secondary"}
                icon="Trash2"
                label={
                  effectiveSelected.size > 0
                    ? t("paseoAgents.deleteSelectedCount", { count: effectiveSelected.size })
                    : t("paseoAgents.deleteSelected")
                }
                disabled={effectiveSelected.size === 0 || globalBusy}
                onPress={requestDeleteSelected}
              />
            </>
          ) : null}
          {hasActiveFilters ? (
            <Button
              theme={theme}
              compact
              variant="ghost"
              icon="X"
              label={t("filter.reset")}
              onPress={resetFilters}
            />
          ) : null}
        </ScrollView>
      </View>

      {agentsQuery.isError ? (
        <View style={{ paddingHorizontal: px, paddingVertical: 8 }}>
          <Banner
            theme={theme}
            tone="danger"
            text={t("paseoAgents.loadError", { message: errorText(agentsQuery.error) })}
            action={
              <Button
                theme={theme}
                compact
                label={t("status.retry")}
                onPress={() => void agentsQuery.refetch()}
              />
            }
          />
        </View>
      ) : null}

      {/* Band 3: 3-Pane Master-Detail Layout (Left Project Sidebar + Center List + Right Detail Pane) */}
      {agentsQuery.isPending && !agentsQuery.data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0, minWidth: 0 }}>
          {!compact ? (
            <AgentProjectNav
              theme={theme}
              width={sidebarWidth}
              projects={projects}
              total={providerScopedItems.length}
              active={effectiveProjectKey}
              onSelect={changeProject}
            />
          ) : null}

          <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
            {/* Sticky List Header Bar (matching SessionList) */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: compact ? 10 : 14,
                paddingVertical: 7,
                borderBottomWidth: 1,
                borderBottomColor: c.border,
                backgroundColor: c.surface1,
                flexWrap: "wrap",
              }}
            >
              <Checkbox
                theme={theme}
                checked={allPageArchivedSelected}
                mixed={somePageArchivedSelected}
                label={t("paseoAgents.selectPageArchived")}
                disabled={pageArchivedItems.length === 0 || globalBusy}
                onToggle={toggleSelectPageArchived}
              />
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {t("list.showing", { shown: pageItems.length, total: filteredItems.length })}
              </Text>
              {effectiveSelected.size > 0 ? (
                <>
                  <Badge
                    theme={theme}
                    tone="accent"
                    label={t("paseoAgents.selectedArchived", { count: effectiveSelected.size })}
                  />
                  <Button
                    theme={theme}
                    compact
                    variant="ghost"
                    label={t("list.clear")}
                    disabled={globalBusy}
                    onPress={clearArchivedSelection}
                  />
                </>
              ) : null}
              <View style={{ flex: 1 }} />
              {pageIndicator}
            </View>

            <ScrollView key={listRenderKey} ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
              {pageItems.length > 0 ? (
                <View key={`${listRenderKey}:${search}`} style={{ minWidth: 0 }}>
                  {pageItems.map((item) => (
                    <PaseoAgentRow
                      key={item.id}
                      theme={theme}
                      compact={compact}
                      item={item}
                      locale={locale}
                      showProject={!effectiveProjectKey}
                      reserveCheckboxSlot={reserveCheckboxSlot}
                      selected={item.bucket === "archived" && effectiveSelected.has(item.id)}
                      active={item.id === activeAgentId}
                      checkboxDisabled={globalBusy}
                      onToggleSelect={toggleArchivedSelect}
                      onSelect={selectAgent}
                    />
                  ))}
                </View>
              ) : (
                <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 44, gap: 10 }}>
                  <Icon name="Bot" size={26} color={c.foregroundMuted} />
                  <Text style={{ color: c.foregroundMuted, fontSize: 13, textAlign: "center" }}>
                    {allItems.length > 0 ? t("paseoAgents.emptyFiltered") : t("paseoAgents.emptyHost")}
                  </Text>
                </View>
              )}
            </ScrollView>

            {pages > 1 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                  paddingHorizontal: compact ? 10 : 14,
                  paddingVertical: 7,
                  borderTopWidth: 1,
                  borderTopColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {t("list.showing", { shown: pageItems.length, total: filteredItems.length })}
                </Text>
                {pager}
              </View>
            ) : null}
          </View>

          {wide ? (
            <View
              style={{
                width: extraWide ? 480 : 416,
                flexShrink: 0,
                minWidth: 0,
                overflow: "hidden",
                borderLeftWidth: 1,
                borderLeftColor: c.border,
                backgroundColor: c.surface0,
              }}
            >
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
                {detailPane}
              </ScrollView>
            </View>
          ) : null}
        </View>
      )}

      {!wide ? (
        <Modal
          title={t("paseoAgents.detail.title")}
          open={Boolean(activeItem)}
          onOpenChange={(open) => {
            if (!open) setActiveAgentId(null);
          }}
        >
          <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>
            {detailPane}
          </Modal.Content>
        </Modal>
      ) : null}

      {/* Permanent Deletion Confirmation Modal */}
      <Modal
        title={t("paseoAgents.deleteModal.title")}
        icon={<Icon name="TriangleAlert" size={18} color={c.statusDanger} />}
        open={Boolean(deleteSnapshot)}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteSnapshot(null);
        }}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            {confirmTargets.length > 0 || deleteMutation.isPending ? (
              <Text style={{ color: c.foreground, fontSize: 13.5, fontWeight: "600" }}>
                {t("paseoAgents.deleteModal.summary", {
                  count: confirmTargets.length || (deleteSnapshot?.length ?? 0),
                })}
              </Text>
            ) : (
              <Banner
                theme={theme}
                tone="warning"
                text={t("paseoAgents.deleteModal.allPruned")}
              />
            )}
            {!deleteMutation.isPending && prunedCount > 0 && confirmTargets.length > 0 ? (
              <Banner
                theme={theme}
                tone="warning"
                text={t("paseoAgents.deleteModal.prunedNotice", { count: prunedCount })}
              />
            ) : null}
            <View
              style={{
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 9,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: deleteSessions ? c.accent : c.border,
                backgroundColor: c.surface1,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                <View style={{ paddingTop: 1, flexShrink: 0 }}>
                  <Checkbox
                    theme={theme}
                    checked={deleteSessions}
                    disabled={deleteMutation.isPending}
                    label={t("paseoAgents.deleteModal.deleteSessionsLabel")}
                    onToggle={toggleDeleteSessions}
                  />
                </View>
                <Pressable
                  accessibilityRole="button"
                  disabled={deleteMutation.isPending}
                  onPress={toggleDeleteSessions}
                  style={{ flex: 1, minWidth: 0, gap: 4 }}
                >
                  <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "600", lineHeight: 17 }}>
                    {t("paseoAgents.deleteModal.deleteSessionsLabel")}
                  </Text>
                  {previewBusy ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 1 }}>
                      <ActivityIndicator size="small" color={c.foregroundMuted} />
                      <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                        {t("paseoAgents.deleteModal.previewLoading")}
                      </Text>
                    </View>
                  ) : deleteSessions && deleteTreeSummary.fromServer ? (
                    <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                      {deleteTreeSummary.sessions > 0
                        ? deleteTreeSummary.subagents > 0
                          ? t("paseoAgents.deleteModal.linkedTreeSummary", {
                              sessions: deleteTreeSummary.sessions,
                              subagents: deleteTreeSummary.subagents,
                            })
                          : t("paseoAgents.deleteModal.linkedSessionsSummary", {
                              count: deleteTreeSummary.sessions,
                            })
                        : t("paseoAgents.deleteModal.noLinkedSessions")}
                    </Text>
                  ) : (
                    <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                      {t("paseoAgents.deleteModal.deleteSessionsHint")}
                    </Text>
                  )}
                  {deleteSessions && !previewBusy && deleteTreeSummary.swarms > 0 ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
                      <Badge
                        theme={theme}
                        icon="Network"
                        tone="accent"
                        label={t("paseoAgents.deleteModal.linkedSwarms", { count: deleteTreeSummary.swarms })}
                      />
                    </View>
                  ) : null}
                </Pressable>
              </View>
            </View>
            {previewFailed ? (
              <Banner
                theme={theme}
                tone="warning"
                text={t("paseoAgents.deleteModal.previewError", {
                  message: errorText(previewQuery.error),
                })}
                action={
                  <Button
                    theme={theme}
                    compact
                    label={t("status.retry")}
                    onPress={() => void previewQuery.refetch()}
                  />
                }
              />
            ) : null}
            {deleteSessions && !previewBusy && deleteTreeSummary.ambiguousCount > 0 ? (
              <Banner
                theme={theme}
                tone="warning"
                text={t("paseoAgents.deleteModal.ambiguousRootNotice", {
                  count: deleteTreeSummary.ambiguousCount,
                })}
              />
            ) : null}
            <Banner
              theme={theme}
              tone={deleteSessions ? "accent" : "warning"}
              text={
                deleteSessions
                  ? t("paseoAgents.deleteModal.cascadeNote")
                  : t("paseoAgents.deleteModal.transcriptNote")
              }
            />
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
              {t("paseoAgents.deleteModal.concurrencyNote")}
            </Text>
            {deleteMutation.isPending && deleteProgress ? (
              <View
                style={{
                  gap: 6,
                  padding: 10,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600" }}>
                    {t("paseoAgents.deleteModal.progress", {
                      completed: deleteProgress.completed,
                      total: deleteProgress.total,
                      batch: deleteProgress.batchIndex,
                      batches: deleteProgress.totalBatches,
                    })}
                  </Text>
                  <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {Math.round((deleteProgress.completed / Math.max(1, deleteProgress.total)) * 100)}%
                  </Text>
                </View>
                <ProgressMeter
                  theme={theme}
                  percent={(deleteProgress.completed / Math.max(1, deleteProgress.total)) * 100}
                  color={c.statusDanger}
                  height={5}
                />
              </View>
            ) : null}
            {confirmTargets.length > 0 && confirmTargets.length <= 8 ? (
              <View
                style={{
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                  overflow: "hidden",
                }}
              >
                {confirmTargets.map((item, idx) => {
                  const previewEntry = previewQuery.data?.byAgent[item.id];
                  const itemHasSwarm = previewEntry ? previewEntry.hasSwarm : item.hasSwarm;
                  const itemSubagents = previewEntry
                    ? previewEntry.linkedSubagentCount
                    : item.linkedSubagentCount;
                  const itemAmbiguous = Boolean(previewEntry?.ambiguousRoot);
                  return (
                    <View
                      key={item.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderBottomWidth: idx === confirmTargets.length - 1 ? 0 : 1,
                        borderBottomColor: c.border,
                      }}
                    >
                      {item.resolvedProvider ? (
                        <ProviderTag theme={theme} provider={item.resolvedProvider} />
                      ) : (
                        <Icon name="Bot" size={13} color={c.foregroundMuted} />
                      )}
                      <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12 }}>
                        {item.title || t("paseoAgents.untitled")}
                      </Text>
                      {deleteSessions && itemAmbiguous ? (
                        <Badge
                          theme={theme}
                          icon="TriangleAlert"
                          label={t("paseoAgents.deleteModal.ambiguousBadge")}
                          tone="warning"
                        />
                      ) : null}
                      {deleteSessions && itemHasSwarm ? (
                        <Badge theme={theme} icon="Network" label={t("badge.swarm")} tone="accent" />
                      ) : null}
                      {deleteSessions && itemSubagents > 0 ? (
                        <Badge
                          theme={theme}
                          icon="GitFork"
                          label={t("paseoAgents.linkedSubagents", { count: itemSubagents })}
                          tone="neutral"
                        />
                      ) : null}
                      <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                        {baseName(item.cwd)}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
              <Button
                theme={theme}
                label={t("delete.cancel")}
                disabled={deleteMutation.isPending}
                onPress={() => setDeleteSnapshot(null)}
              />
              <Button
                theme={theme}
                variant="danger"
                icon="Trash2"
                label={t("paseoAgents.deleteModal.confirm", { count: confirmTargets.length })}
                busy={deleteMutation.isPending}
                disabled={confirmDeleteDisabled}
                onPress={() => void runPermanentDelete()}
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const AgentProjectNav = memo(function AgentProjectNav({
  theme,
  width,
  projects,
  total,
  active,
  onSelect,
}: {
  theme: PluginTheme;
  width: number;
  projects: readonly AgentProjectSummary[];
  total: number;
  active: string | null;
  onSelect(key: string | null): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const row = (
    key: string | null,
    title: string,
    subtitle: string | null,
    count: string,
    providers?: readonly ProviderId[],
  ) => {
    const selected = active === key;
    return (
      <Pressable
        key={key ?? "all"}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${title}, ${count}`}
        onPress={() => onSelect(key)}
        style={({ pressed }) => ({
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 4,
          borderLeftWidth: 2,
          borderLeftColor: selected ? c.accent : "transparent",
          gap: 3,
          backgroundColor: selected ? c.surface2 : pressed ? c.surface1 : "transparent",
          minWidth: 0,
          overflow: "hidden",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
          <Icon name={key ? (selected ? "FolderOpen" : "Folder") : "Layers"} size={13} color={selected ? c.accent : c.foregroundMuted} />
          <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foreground, fontSize: 12.5, fontWeight: selected ? "700" : "500" }}>
            {title}
          </Text>
          <Text style={{ color: selected ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
            {count}
          </Text>
        </View>
        {subtitle || (providers && providers.length > 0) ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 20, minWidth: 0 }}>
            {subtitle ? (
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                {subtitle}
              </Text>
            ) : (
              <View style={{ flex: 1 }} />
            )}
            {providers && providers.length > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                {providers.map((provider) => (
                  <ProviderLogo key={provider} provider={provider} size={11} />
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </Pressable>
    );
  };

  return (
    <View style={{ width, flexShrink: 0, overflow: "hidden", borderRightWidth: 1, borderRightColor: c.border, backgroundColor: c.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingTop: 10, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.7, textTransform: "uppercase" }}>
          {t("projects.title")}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {projects.length}
        </Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 6, gap: 2 }}>
        {row(null, t("projects.all"), null, String(total))}
        {projects.map((project) =>
          row(
            project.key,
            project.name,
            project.path || null,
            project.matching === project.total
              ? String(project.total)
              : t("projects.count", { matching: project.matching, total: project.total }),
            project.providers,
          ),
        )}
      </ScrollView>
    </View>
  );
});

const PaseoAgentRow = memo(function PaseoAgentRow({
  theme,
  compact,
  item,
  locale,
  showProject,
  reserveCheckboxSlot,
  selected,
  active,
  checkboxDisabled,
  onToggleSelect,
  onSelect,
}: {
  theme: PluginTheme;
  compact: boolean;
  item: PaseoAgentItem;
  locale: string;
  showProject: boolean;
  reserveCheckboxSlot: boolean;
  selected: boolean;
  active: boolean;
  checkboxDisabled: boolean;
  onToggleSelect: (agentId: string) => void;
  onSelect: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const archived = item.bucket === "archived";
  const title = item.title || t("paseoAgents.untitled");
  const badge = agentBadgeSpec(item);
  const customProfile = Boolean(item.provider && item.provider !== item.resolvedProvider);
  const timeIso = archived ? (item.archivedAt ?? item.updatedAt) : item.updatedAt;
  const railColor = active ? c.accent : rowRailColor(theme, item, selected);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 10,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: 11,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        borderLeftWidth: 2,
        borderLeftColor: railColor,
        backgroundColor: active ? c.surface2 : selected ? c.surface1 : "transparent",
        minWidth: 0,
      }}
    >
      {archived ? (
        <View style={{ paddingTop: 3, flexShrink: 0 }}>
          <Checkbox
            theme={theme}
            checked={selected}
            disabled={checkboxDisabled}
            label={t("list.select", { title })}
            onToggle={() => onToggleSelect(item.id)}
          />
        </View>
      ) : reserveCheckboxSlot ? (
        <View style={{ width: 16, flexShrink: 0 }} />
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ selected: active }}
        onPress={() => onSelect(item.id)}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          gap: 5,
          opacity: pressed ? 0.78 : 1,
        })}
      >
        {/* Line 1: Provider mark + bold single-line Title + relative timestamp + subtle ChevronRight */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          {item.resolvedProvider ? (
            <ProviderTag theme={theme} provider={item.resolvedProvider} />
          ) : (
            <View
              style={{
                width: 22,
                height: 22,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Icon name="Bot" size={13} color={c.foregroundMuted} />
            </View>
          )}
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              flex: 1,
              minWidth: 0,
              flexShrink: 1,
              color: archived && !active ? c.foregroundMuted : c.foreground,
              fontSize: 13.5,
              fontWeight: "600",
            }}
          >
            {title}
          </Text>
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: 11.5,
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
              flexShrink: 0,
            }}
          >
            {formatAge(timeIso, locale)}
          </Text>
          <Icon name="ChevronRight" size={13} color={active ? c.foreground : c.foregroundMuted} />
        </View>

        {/* Line 2: Status pill, Project folder, Model, Swarm / subagents & live badges */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Badge theme={theme} icon={badge.icon} label={t(badge.labelKey)} tone={badge.tone} />
          {showProject && item.cwd ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: compact ? 150 : 210, minWidth: 0, overflow: "hidden" }}>
              <Icon name="Folder" size={11} color={c.foregroundMuted} />
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                {baseName(item.cwd)}
              </Text>
            </View>
          ) : null}
          {item.model ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: 180, minWidth: 0, overflow: "hidden" }}>
              <Icon name="Cpu" size={11} color={c.foregroundMuted} />
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                {item.model}
              </Text>
            </View>
          ) : null}
          {customProfile ? (
            <Badge theme={theme} label={item.provider} tone="neutral" />
          ) : null}
          {item.hasSwarm ? (
            <Badge theme={theme} icon="Network" label={t("badge.swarm")} tone="accent" />
          ) : null}
          {item.linkedSubagentCount > 0 ? (
            <Badge
              theme={theme}
              icon="GitFork"
              label={t("paseoAgents.linkedSubagents", { count: item.linkedSubagentCount })}
              tone="neutral"
            />
          ) : null}
          {item.pendingPermissionCount > 0 ? (
            <Badge
              theme={theme}
              label={t("paseoAgents.pendingPermissions", { count: item.pendingPermissionCount })}
              tone="warning"
            />
          ) : null}
          {item.backgroundRunningCount > 0 ? (
            <Badge
              theme={theme}
              label={t("paseoAgents.backgroundTasks", { count: item.backgroundRunningCount })}
              tone="accent"
            />
          ) : null}
        </View>

        {item.lastError ? (
          <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.statusDanger, fontSize: 11, fontFamily: "monospace" }}>
            {item.lastError}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
});

const AgentDetailPane = memo(function AgentDetailPane({
  theme,
  item,
  locale,
  busyAction,
  deleting,
  openAgent,
  onOpenSession,
  onControl,
  onDeletePermanent,
}: {
  theme: PluginTheme;
  item: PaseoAgentItem | null;
  locale: string;
  busyAction: PaseoAgentControlAction | null;
  deleting: boolean;
  openAgent?: (agentId: string) => void;
  onOpenSession?: (sessionKey: string) => void;
  onControl: (agentId: string, action: PaseoAgentControlAction) => void;
  onDeletePermanent: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;

  const copyValue = useCallback(
    async (value: string) => {
      try {
        await copyText(value);
        toast.show(t("detail.copied"), { variant: "success" });
      } catch {
        toast.error(t("detail.copyFailed"));
      }
    },
    [t, toast],
  );

  if (!item) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 28, gap: 10 }}>
        <View
          style={{
            width: 42,
            height: 42,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface1,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="Bot" size={20} color={c.foregroundMuted} />
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center" }}>
          {t("paseoAgents.detail.placeholder")}
        </Text>
      </View>
    );
  }

  const archived = item.bucket === "archived";
  const title = item.title || t("paseoAgents.untitled");
  const badge = agentBadgeSpec(item);
  const actionDisabled = Boolean(busyAction) || deleting;
  const customProfile = Boolean(item.provider && item.provider !== item.resolvedProvider);
  const providerDisplay = item.resolvedProvider
    ? customProfile
      ? `${t(`provider.${item.resolvedProvider}`)} (${item.provider})`
      : t(`provider.${item.resolvedProvider}`)
    : item.provider;
  const sessionId = item.sessionId;
  const sessionKey = item.sessionKey;
  const hasLinkedSection = Boolean(
    sessionId ||
      sessionKey ||
      item.linkedSessionCount > 0 ||
      item.linkedSubagentCount > 0 ||
      item.hasSwarm,
  );

  return (
    <View style={{ padding: 14, gap: 14, minWidth: 0 }}>
      {/* Header block */}
      <View style={{ gap: 8, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {item.resolvedProvider ? (
            <ProviderTag
              theme={theme}
              provider={item.resolvedProvider}
              label={t(`provider.${item.resolvedProvider}`)}
            />
          ) : (
            <Badge theme={theme} icon="Bot" label={item.provider} tone="neutral" />
          )}
          <Badge theme={theme} icon={badge.icon} label={t(badge.labelKey)} tone={badge.tone} />
          {customProfile ? <Badge theme={theme} label={item.provider} tone="neutral" /> : null}
          {item.hasSwarm ? <Badge theme={theme} icon="Network" label={t("badge.swarm")} tone="accent" /> : null}
          {item.linkedSubagentCount > 0 ? (
            <Badge
              theme={theme}
              icon="GitFork"
              label={t("paseoAgents.linkedSubagents", { count: item.linkedSubagentCount })}
              tone="neutral"
            />
          ) : null}
          {item.pendingPermissionCount > 0 ? (
            <Badge
              theme={theme}
              label={t("paseoAgents.pendingPermissions", { count: item.pendingPermissionCount })}
              tone="warning"
            />
          ) : null}
          {item.backgroundRunningCount > 0 ? (
            <Badge
              theme={theme}
              label={t("paseoAgents.backgroundTasks", { count: item.backgroundRunningCount })}
              tone="accent"
            />
          ) : null}
        </View>

        <Text selectable style={{ color: c.foreground, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>
          {title}
        </Text>

        {item.lastError ? <Banner theme={theme} tone="danger" text={item.lastError} /> : null}
      </View>

      {/* Single clean Action Strip */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {!archived ? (
          <>
            {openAgent ? (
              <Button
                theme={theme}
                compact
                variant="primary"
                icon="ExternalLink"
                label={t("paseoAgents.action.open")}
                disabled={actionDisabled}
                onPress={() => openAgent(item.id)}
              />
            ) : null}
            {sessionKey && onOpenSession ? (
              <Button
                theme={theme}
                compact
                icon="FileText"
                label={t("paseoAgents.action.viewSession")}
                disabled={actionDisabled}
                onPress={() => onOpenSession(sessionKey)}
              />
            ) : null}
            {item.requiresAttention || item.bucket === "attention" ? (
              <Button
                theme={theme}
                compact
                icon="Check"
                label={t("paseoAgents.action.markRead")}
                disabled={actionDisabled}
                busy={busyAction === "markRead"}
                onPress={() => onControl(item.id, "markRead")}
              />
            ) : null}
            {item.status === "running" || item.bucket === "running" ? (
              <Button
                theme={theme}
                compact
                variant="danger"
                icon="Square"
                label={t("paseoAgents.action.stop")}
                disabled={actionDisabled}
                busy={busyAction === "stop"}
                onPress={() => onControl(item.id, "stop")}
              />
            ) : null}
            <Button
              theme={theme}
              compact
              icon="Archive"
              label={t("paseoAgents.action.archive")}
              disabled={actionDisabled}
              busy={busyAction === "archive"}
              onPress={() => onControl(item.id, "archive")}
            />
          </>
        ) : (
          <>
            <Button
              theme={theme}
              compact
              variant="primary"
              icon="ArchiveRestore"
              label={t("paseoAgents.action.unarchive")}
              disabled={actionDisabled}
              busy={busyAction === "unarchive"}
              onPress={() => onControl(item.id, "unarchive")}
            />
            {sessionKey && onOpenSession ? (
              <Button
                theme={theme}
                compact
                icon="FileText"
                label={t("paseoAgents.action.viewSession")}
                disabled={actionDisabled}
                onPress={() => onOpenSession(sessionKey)}
              />
            ) : null}
            <Button
              theme={theme}
              compact
              variant="danger"
              icon="Trash2"
              label={t("paseoAgents.action.deletePermanent")}
              disabled={actionDisabled}
              onPress={() => onDeletePermanent(item.id)}
            />
          </>
        )}
      </View>

      {/* Structured Metadata Card */}
      <View
        style={{
          backgroundColor: c.surface1,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          padding: 12,
          gap: 12,
          minWidth: 0,
        }}
      >
        <SectionHeader theme={theme} title={t("paseoAgents.detail.metaTitle")} />

        <Field theme={theme} label={t("paseoAgents.detail.agentId")}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2, minWidth: 0 }}>
            <Text selectable style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
              {item.id}
            </Text>
            <Button
              theme={theme}
              compact
              iconOnly
              icon="Copy"
              label={t("detail.copyId")}
              onPress={() => void copyValue(item.id)}
            />
          </View>
        </Field>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
          <Field theme={theme} label={t("paseoAgents.detail.provider")} value={providerDisplay} />
          <Field theme={theme} label={t("paseoAgents.detail.model")} value={item.model || "—"} mono />
        </View>

        <Field theme={theme} label={t("detail.project")}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2, minWidth: 0 }}>
            <Text selectable style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
              {item.cwd || "—"}
            </Text>
            {item.cwd ? (
              <Button
                theme={theme}
                compact
                iconOnly
                icon="Copy"
                label={t("trash.copyPath")}
                onPress={() => void copyValue(item.cwd)}
              />
            ) : null}
          </View>
        </Field>

        <Divider theme={theme} />

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
          <Field theme={theme} label={t("detail.updated")} value={formatDateTime(item.updatedAt, locale)} />
          {item.createdAt ? (
            <Field theme={theme} label={t("paseoAgents.detail.createdAt")} value={formatDateTime(item.createdAt, locale)} />
          ) : null}
          {item.archivedAt ? (
            <Field theme={theme} label={t("paseoAgents.detail.archivedAt")} value={formatDateTime(item.archivedAt, locale)} />
          ) : null}
        </View>

        {hasLinkedSection ? (
          <>
            <Divider theme={theme} />
            <SectionHeader theme={theme} title={t("paseoAgents.detail.linkedSessionTitle")} />

            {sessionId ? (
              <Field theme={theme} label={t("detail.sessionId")}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2, minWidth: 0 }}>
                  <Text selectable style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
                    {sessionId}
                  </Text>
                  <Button
                    theme={theme}
                    compact
                    iconOnly
                    icon="Copy"
                    label={t("detail.copyId")}
                    onPress={() => void copyValue(sessionId)}
                  />
                </View>
              </Field>
            ) : null}

            {item.linkedSessionCount > 0 || item.linkedSubagentCount > 0 || item.hasSwarm ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {item.linkedSessionCount > 0 ? (
                  <Badge
                    theme={theme}
                    icon="FileText"
                    tone="neutral"
                    label={t("paseoAgents.detail.linkedTreeCount", { count: item.linkedSessionCount })}
                  />
                ) : null}
                {item.linkedSubagentCount > 0 ? (
                  <Badge
                    theme={theme}
                    icon="GitFork"
                    tone="neutral"
                    label={t("paseoAgents.linkedSubagents", { count: item.linkedSubagentCount })}
                  />
                ) : null}
                {item.hasSwarm ? (
                  <Badge theme={theme} icon="Network" tone="accent" label={t("badge.swarm")} />
                ) : null}
              </View>
            ) : null}

            {sessionKey && onOpenSession ? (
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <Button
                  theme={theme}
                  compact
                  variant="ghost"
                  icon="ExternalLink"
                  label={t("paseoAgents.action.viewSession")}
                  disabled={actionDisabled}
                  onPress={() => onOpenSession(sessionKey)}
                />
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
});

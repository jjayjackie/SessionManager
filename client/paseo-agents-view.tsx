import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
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
import type { ProviderCounts, ProviderFilter } from "../shared/schema";
import { preferencesSettings } from "../shared/settings";
import {
  type DeleteAgentsProgress,
  useControlPaseoAgent,
  useDeletePaseoAgents,
  usePaseoAgents,
} from "./agent-telemetry-data";
import { ProgressMeter } from "./charts";
import { errorText, formatAge } from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  ProviderBar,
  ProviderTag,
  SearchBox,
  Switch,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
  activeAccentColor,
  type Tone,
} from "./ui";

type BucketFilter = "all" | PaseoAgentBucket;

interface FrozenDeleteTarget {
  id: string;
  title: string | null;
  cwd: string;
  resolvedProvider: PaseoAgentItem["resolvedProvider"];
  archivedAt: string;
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
  };
}

const AGENTS_PAGE_SIZE = 50;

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

function bucketDotColor(theme: PluginTheme, bucket: PaseoAgentBucket): string {
  const c = theme.colors;
  switch (bucket) {
    case "needs_input":
      return c.statusWarning;
    case "running":
      return c.statusSuccess;
    case "attention":
      return c.accent;
    case "done":
      return c.foreground;
    case "archived":
      return c.foregroundMuted;
  }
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

export interface PaseoAgentsViewProps {
  theme: PluginTheme;
  hostId: string;
  compact: boolean;
  openAgent?: (agentId: string) => void;
  onOpenSession?: (sessionKey: string) => void;
}

export function PaseoAgentsView({
  theme,
  hostId,
  compact,
  openAgent,
  onOpenSession,
}: PaseoAgentsViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;
  const px = compact ? 12 : 16;

  const agentsQuery = usePaseoAgents(hostId, true);
  const controlMutation = useControlPaseoAgent(hostId);
  const deleteMutation = useDeletePaseoAgents(hostId);
  const settings = useSettings(preferencesSettings);

  const [bucketFilter, setBucketFilter] = useState<BucketFilter>("all");
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>("all");
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [page, setPage] = useState(0);
  const [selectedArchived, setSelectedArchived] = useState<ReadonlySet<string>>(new Set());
  const [busyAction, setBusyAction] = useState<{ agentId: string; action: PaseoAgentControlAction } | null>(null);
  const [deleteSnapshot, setDeleteSnapshot] = useState<readonly FrozenDeleteTarget[] | null>(null);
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

  const searchMatches = useCallback(
    (item: PaseoAgentItem, terms: readonly string[]) => {
      if (terms.length === 0) return true;
      const haystack = `${item.title ?? ""}\n${item.cwd}\n${item.model ?? ""}\n${item.provider}\n${item.resolvedProvider ?? ""}\n${item.id}\n${item.sessionId ?? ""}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    },
    [],
  );

  const filteredItems = useMemo(() => {
    const terms = search
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    return allItems
      .filter((item) => {
        if (bucketFilter !== "all" && item.bucket !== bucketFilter) return false;
        if (providerFilter !== "all" && item.resolvedProvider !== providerFilter) return false;
        return searchMatches(item, terms);
      })
      .sort((a, b) => {
        const bucketDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
        if (bucketDiff !== 0) return bucketDiff;
        const tsA = Date.parse(a.archivedAt ?? a.updatedAt) || 0;
        const tsB = Date.parse(b.archivedAt ?? b.updatedAt) || 0;
        return tsB - tsA;
      });
  }, [allItems, bucketFilter, providerFilter, search, searchMatches]);

  const visibleArchivedItems = useMemo(() => {
    const terms = search
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    return allArchivedItems.filter((item) => {
      if (providerFilter !== "all" && item.resolvedProvider !== providerFilter) return false;
      return searchMatches(item, terms);
    });
  }, [allArchivedItems, providerFilter, search, searchMatches]);

  const allVisibleArchivedSelected = useMemo(() => {
    if (visibleArchivedItems.length === 0) return false;
    return visibleArchivedItems.every((item) => effectiveSelected.has(item.id));
  }, [effectiveSelected, visibleArchivedItems]);

  const someVisibleArchivedSelected = useMemo(() => {
    if (visibleArchivedItems.length === 0) return false;
    return visibleArchivedItems.some((item) => effectiveSelected.has(item.id));
  }, [effectiveSelected, visibleArchivedItems]);

  const pages = Math.max(1, Math.ceil(filteredItems.length / AGENTS_PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const pageItems = useMemo(
    () => filteredItems.slice(safePage * AGENTS_PAGE_SIZE, (safePage + 1) * AGENTS_PAGE_SIZE),
    [filteredItems, safePage],
  );
  const listRenderKey = `${hostId}:${bucketFilter}:${providerFilter}:${safePage}`;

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
    setPage(0);
  }, []);

  const resetFilters = useCallback(() => {
    setBucketFilter("all");
    setProviderFilter("all");
    setSearch("");
    setSearchResetToken((token) => token + 1);
    setPage(0);
  }, []);

  const hasActiveFilters = bucketFilter !== "all" || providerFilter !== "all" || Boolean(search);

  const toggleArchivedSelect = useCallback((agentId: string) => {
    setSelectedArchived((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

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

  const requestDeleteSingle = useCallback(
    (agentId: string) => {
      const match = allArchivedItems.find((item) => item.id === agentId);
      const snap = match ? snapshotArchivedItem(match) : null;
      if (!snap) return;
      setDeleteSnapshot([snap]);
    },
    [allArchivedItems],
  );

  const requestDeleteSelected = useCallback(() => {
    const targets = allArchivedItems
      .filter((item) => effectiveSelected.has(item.id))
      .map(snapshotArchivedItem)
      .filter((item): item is FrozenDeleteTarget => item !== null);
    if (targets.length === 0) return;
    setDeleteSnapshot(targets);
  }, [allArchivedItems, effectiveSelected]);

  const requestPurgeAllArchived = useCallback(() => {
    const targets = allArchivedItems
      .map(snapshotArchivedItem)
      .filter((item): item is FrozenDeleteTarget => item !== null);
    if (targets.length === 0) return;
    setDeleteSnapshot(targets);
  }, [allArchivedItems]);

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

  const runPermanentDelete = useCallback(async () => {
    if (confirmTargets.length === 0) {
      setDeleteSnapshot(null);
      return;
    }
    setDeleteProgress({
      total: confirmTargets.length,
      completed: 0,
      deleted: 0,
      skipped: 0,
      deferred: 0,
      failed: 0,
      batchIndex: 1,
      totalBatches: Math.max(1, Math.ceil(confirmTargets.length / 8)),
    });
    try {
      const res = await deleteMutation.mutateAsync({
        targets: confirmTargets.map((item) => ({
          id: item.id,
          expectedArchivedAt: item.archivedAt,
        })),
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
      }
      // Exact partition invariant: deletedCount + skippedCount + deferredCount + failedCount === results.length
      const deleted = res.deletedCount;
      const skipped = res.skippedCount;
      const deferred = res.deferredCount;
      const hardFailed = res.failedCount;
      const firstIssue = res.results.find((entry) => !entry.ok);
      const reasonHint = firstIssue?.reason
        ? ` (${t(`paseoAgents.deleteReason.${firstIssue.reason}`)})`
        : "";

      if (deleted > 0 && skipped === 0 && deferred === 0 && hardFailed === 0) {
        toast.show(t("paseoAgents.toast.deleted", { count: deleted }), {
          variant: "success",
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
            `${t("paseoAgents.toast.deleteWithDeferred", { summary: parts.join(" · ") })}${reasonHint}`,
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
        toast.show(`${message}${reasonHint}`, { variant: "warning", durationMs: 6000 });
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
  }, [confirmTargets, deleteMutation, t, toast]);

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

  const contextBarEnabled = settings.status === "ready" ? settings.values.showAgentContextBar : true;
  const globalBusy = deleteMutation.isPending;

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      {/* Band 2: 5-State Telemetry Strip + Inline Composer Context Bar Toggle */}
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {t("paseoAgents.contextBarToggle")}
          </Text>
          <Switch
            theme={theme}
            value={contextBarEnabled}
            disabled={settings.status !== "ready" || settings.saving}
            busy={settings.saving}
            label={t("paseoAgents.contextBarToggle")}
            onValueChange={(next) => {
              if (settings.status !== "ready") return;
              void settings.save(
                { ...settings.values, showAgentContextBar: next },
                settings.revision,
              );
            }}
          />
        </View>
      </TelemetryStrip>

      {/* Band 3: Interactive 5-State Filter Bar + Provider Filter + Search + Archived Danger Bar */}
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
        {/* Row 1: 5-State Filter Tabs */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ alignItems: "center", gap: 6 }}
        >
          <View
            accessibilityRole="tablist"
            style={{
              flexDirection: "row",
              padding: 2,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              gap: 2,
            }}
          >
            {(["all", ...PASEO_AGENT_BUCKETS] as readonly BucketFilter[]).map((bucket) => {
              const selected = bucketFilter === bucket;
              const bucketCount = bucket === "all" ? counts.total : counts[bucket];
              const dot = bucket === "all" ? null : bucketDotColor(theme, bucket);
              return (
                <Pressable
                  key={bucket}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => changeBucket(bucket)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    borderRadius: 4,
                    backgroundColor: selected ? c.surface2 : pressed ? c.surface0 : "transparent",
                    borderWidth: 1,
                    borderColor: selected ? c.border : "transparent",
                    borderBottomWidth: selected ? 2 : 1,
                    borderBottomColor: selected ? (dot ?? c.foreground) : "transparent",
                    opacity: !selected && bucketCount === 0 && bucket !== "all" ? 0.55 : 1,
                  })}
                >
                  {dot ? (
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: dot,
                      }}
                    />
                  ) : null}
                  <Text
                    style={{
                      color: selected ? c.foreground : c.foregroundMuted,
                      fontSize: 12,
                      fontWeight: selected ? "700" : "500",
                    }}
                  >
                    {bucket === "all" ? t("paseoAgents.filterAll") : t(`paseoAgents.state.${bucket}`)}
                  </Text>
                  <Text
                    style={{
                      color: selected ? c.foreground : c.foregroundMuted,
                      fontSize: 11,
                      fontFamily: "monospace",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {bucketCount}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        {/* Row 2: Provider Switcher + Search Box + Reset */}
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
            accentColor={activeAccentColor(theme, providerFilter)}
          />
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
        </View>

        {/* Row 3: Prominent Archived Permanent-Deletion Danger Action Bar */}
        {counts.archived > 0 ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: c.border,
              borderLeftWidth: 3,
              borderLeftColor: c.statusDanger,
              backgroundColor: c.surface1,
            }}
          >
            <Checkbox
              theme={theme}
              checked={allVisibleArchivedSelected}
              mixed={someVisibleArchivedSelected && !allVisibleArchivedSelected}
              label={t("paseoAgents.selectAllArchived")}
              disabled={visibleArchivedItems.length === 0 || globalBusy}
              onToggle={toggleSelectAllArchived}
            />
            <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {effectiveSelected.size > 0
                ? t("list.selected", { count: effectiveSelected.size })
                : t("paseoAgents.archivedBarSummary", { count: counts.archived })}
            </Text>
            <View style={{ flex: 1 }} />
            <Button
              theme={theme}
              compact
              icon="Check"
              label={t("paseoAgents.selectAllArchived")}
              disabled={visibleArchivedItems.length === 0 || globalBusy}
              onPress={toggleSelectAllArchived}
            />
            <Button
              theme={theme}
              compact
              variant="danger"
              icon="Trash2"
              label={
                effectiveSelected.size > 0
                  ? t("paseoAgents.deleteSelectedCount", { count: effectiveSelected.size })
                  : t("paseoAgents.deleteSelected")
              }
              disabled={effectiveSelected.size === 0 || globalBusy}
              onPress={requestDeleteSelected}
            />
            <Button
              theme={theme}
              compact
              variant="danger"
              icon="Flame"
              label={t("paseoAgents.purgeAllArchived", { count: counts.archived })}
              disabled={allArchivedItems.length === 0 || globalBusy}
              onPress={requestPurgeAllArchived}
            />
          </View>
        ) : null}

        {agentsQuery.isError ? (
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
        ) : null}
      </View>

      {/* Band 4: Paginated Agent List */}
      {agentsQuery.isPending && !agentsQuery.data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: compact ? 10 : 14,
              paddingVertical: 7,
              borderBottomWidth: 1,
              borderBottomColor: c.border,
              backgroundColor: c.surface1,
            }}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {t("list.showing", { shown: pageItems.length, total: filteredItems.length })}
            </Text>
            {pager}
          </View>

          <ScrollView key={listRenderKey} ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
            {pageItems.length > 0 ? (
              <View key={`${listRenderKey}:${search}`}>
                {pageItems.map((item) => (
                  <PaseoAgentRow
                    key={item.id}
                    theme={theme}
                    compact={compact}
                    item={item}
                    locale={locale}
                    selected={item.bucket === "archived" && effectiveSelected.has(item.id)}
                    busyAction={busyAction?.agentId === item.id ? busyAction.action : null}
                    deleting={deleteMutation.isPending}
                    openAgent={openAgent}
                    onOpenSession={onOpenSession}
                    onToggleSelect={toggleArchivedSelect}
                    onControl={runControl}
                    onDeletePermanent={requestDeleteSingle}
                  />
                ))}
              </View>
            ) : (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 44, gap: 10 }}>
                <Icon name="Bot" size={26} color={c.foregroundMuted} />
                <Text style={{ color: c.foregroundMuted, fontSize: 13, textAlign: "center" }}>
                  {hasActiveFilters ? t("paseoAgents.emptyFiltered") : t("paseoAgents.emptyHost")}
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
      )}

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
            <Banner
              theme={theme}
              tone="warning"
              text={t("paseoAgents.deleteModal.transcriptNote")}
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
                {confirmTargets.map((item, idx) => (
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
                    <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                      {baseName(item.cwd)}
                    </Text>
                  </View>
                ))}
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
                disabled={confirmTargets.length === 0}
                onPress={() => void runPermanentDelete()}
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const PaseoAgentRow = memo(function PaseoAgentRow({
  theme,
  compact,
  item,
  locale,
  selected,
  busyAction,
  deleting,
  openAgent,
  onOpenSession,
  onToggleSelect,
  onControl,
  onDeletePermanent,
}: {
  theme: PluginTheme;
  compact: boolean;
  item: PaseoAgentItem;
  locale: string;
  selected: boolean;
  busyAction: PaseoAgentControlAction | null;
  deleting: boolean;
  openAgent?: (agentId: string) => void;
  onOpenSession?: (sessionKey: string) => void;
  onToggleSelect: (agentId: string) => void;
  onControl: (agentId: string, action: PaseoAgentControlAction) => void;
  onDeletePermanent: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const archived = item.bucket === "archived";
  const title = item.title || t("paseoAgents.untitled");
  const badge = agentBadgeSpec(item);
  const rowDisabled = Boolean(busyAction) || deleting;
  const customProfile = Boolean(item.provider && item.provider !== item.resolvedProvider);
  const timeIso = archived ? (item.archivedAt ?? item.updatedAt) : item.updatedAt;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        flexWrap: "wrap",
        gap: 10,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: 11,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        backgroundColor: selected ? c.surface1 : "transparent",
      }}
    >
      {archived ? (
        <View style={{ paddingTop: 3 }}>
          <Checkbox
            theme={theme}
            checked={selected}
            disabled={rowDisabled}
            label={t("list.select", { title })}
            onToggle={() => onToggleSelect(item.id)}
          />
        </View>
      ) : null}

      <View style={{ flex: 1, minWidth: 220, gap: 4 }}>
        {/* Row 1: Provider mark + Title + 5-State Badge */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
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
              minWidth: 120,
              color: archived ? c.foregroundMuted : c.foreground,
              fontSize: 13.5,
              fontWeight: "600",
            }}
          >
            {title}
          </Text>
          <Badge theme={theme} icon={badge.icon} label={t(badge.labelKey)} tone={badge.tone} />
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

        {/* Row 2: Model badge, custom profile badge, workspace basename, timestamp */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {item.model ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 1.5,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                maxWidth: 220,
              }}
            >
              <Icon name="Cpu" size={10} color={c.foregroundMuted} />
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 10.5, fontFamily: "monospace", flexShrink: 1 }}>
                {item.model}
              </Text>
            </View>
          ) : null}
          {customProfile ? (
            <Badge theme={theme} label={item.provider} tone="neutral" />
          ) : null}
          {item.cwd ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: compact ? 180 : 280 }}>
              <Icon name="Folder" size={11} color={c.foregroundMuted} />
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", flexShrink: 1 }}>
                {baseName(item.cwd)}
              </Text>
            </View>
          ) : null}
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {formatAge(timeIso, locale)}
          </Text>
        </View>

        {item.lastError ? (
          <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.statusDanger, fontSize: 11, fontFamily: "monospace" }}>
            {item.lastError}
          </Text>
        ) : null}
      </View>

      {/* Contextual Actions per State */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {item.sessionKey && onOpenSession ? (
          <Button
            theme={theme}
            compact
            iconOnly
            variant="ghost"
            icon="FileText"
            label={t("paseoAgents.action.inspectSession")}
            disabled={rowDisabled}
            onPress={() => onOpenSession(item.sessionKey!)}
          />
        ) : null}

        {!archived ? (
          <>
            {openAgent ? (
              <Button
                theme={theme}
                compact
                variant="primary"
                icon="ExternalLink"
                label={t("paseoAgents.action.open")}
                disabled={rowDisabled}
                onPress={() => openAgent(item.id)}
              />
            ) : null}
            {item.bucket === "running" ? (
              <Button
                theme={theme}
                compact
                variant="danger"
                icon="Square"
                label={t("paseoAgents.action.stop")}
                disabled={rowDisabled}
                busy={busyAction === "stop"}
                onPress={() => onControl(item.id, "stop")}
              />
            ) : null}
            {item.bucket === "attention" ? (
              <Button
                theme={theme}
                compact
                icon="Check"
                label={t("paseoAgents.action.markRead")}
                disabled={rowDisabled}
                busy={busyAction === "markRead"}
                onPress={() => onControl(item.id, "markRead")}
              />
            ) : null}
            <Button
              theme={theme}
              compact
              icon="Archive"
              label={t("paseoAgents.action.archive")}
              disabled={rowDisabled}
              busy={busyAction === "archive"}
              onPress={() => onControl(item.id, "archive")}
            />
          </>
        ) : (
          <>
            <Button
              theme={theme}
              compact
              icon="ArchiveRestore"
              label={t("paseoAgents.action.unarchive")}
              disabled={rowDisabled}
              busy={busyAction === "unarchive"}
              onPress={() => onControl(item.id, "unarchive")}
            />
            <Button
              theme={theme}
              compact
              variant="danger"
              icon="Trash2"
              label={t("paseoAgents.action.deletePermanent")}
              disabled={rowDisabled}
              onPress={() => onDeletePermanent(item.id)}
            />
          </>
        )}
      </View>
    </View>
  );
});

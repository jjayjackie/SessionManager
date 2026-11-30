import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  compareExtensionItems,
  EXTENSION_KINDS,
  extensionSearchTerms,
  matchesExtensionSearch,
  type ExtensionItem,
  type ExtensionKindFilter,
  type ExtensionStatusFilter,
} from "../shared/extensions-schema";
import { PROVIDERS, type ProviderCounts, type ProviderFilter } from "../shared/schema";
import { BackupModal } from "./backup-modal";
import { ExtensionDetail } from "./extension-detail";
import { useExtensionsList, useToggleExtension } from "./extensions-data";
import { errorText, formatTime } from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  ProviderBar,
  ProviderTag,
  SearchBox,
  Select,
  Switch,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
  activeAccentColor,
  providerBrandColor,
  type SelectOption,
} from "./ui";
import { readStoredJson, writeStoredJson } from "./web";

const EXT_PAGE_SIZE = 50;
const EXT_STORAGE_PREFIX = "sm.ext.v1:";
const VALID_PROVIDERS = new Set<string>(["all", ...PROVIDERS]);
const VALID_KINDS = new Set<string>(["all", ...EXTENSION_KINDS]);
const VALID_STATUSES = new Set<string>(["all", "enabled", "disabled"]);

interface RememberedExtState {
  provider: ProviderFilter;
  kind: ExtensionKindFilter;
  projectPath: string | null;
  status: ExtensionStatusFilter;
}

const DEFAULT_EXT_STATE: RememberedExtState = {
  provider: "all",
  kind: "all",
  projectPath: null,
  status: "all",
};

const rememberedExt = new Map<string, RememberedExtState>();

function loadRememberedExt(hostId: string): RememberedExtState {
  const mem = rememberedExt.get(hostId);
  if (mem) return mem;
  const stored = readStoredJson<Partial<RememberedExtState>>(`${EXT_STORAGE_PREFIX}${hostId}`);
  const state: RememberedExtState = {
    provider: stored && typeof stored.provider === "string" && VALID_PROVIDERS.has(stored.provider) ? (stored.provider as ProviderFilter) : DEFAULT_EXT_STATE.provider,
    kind: stored && typeof stored.kind === "string" && VALID_KINDS.has(stored.kind) ? (stored.kind as ExtensionKindFilter) : DEFAULT_EXT_STATE.kind,
    projectPath: stored && typeof stored.projectPath === "string" && stored.projectPath ? stored.projectPath : null,
    status: stored && typeof stored.status === "string" && VALID_STATUSES.has(stored.status) ? (stored.status as ExtensionStatusFilter) : DEFAULT_EXT_STATE.status,
  };
  rememberedExt.set(hostId, state);
  return state;
}

function saveRememberedExt(hostId: string, state: RememberedExtState) {
  rememberedExt.set(hostId, state);
  writeStoredJson(`${EXT_STORAGE_PREFIX}${hostId}`, state);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function ExtensionsView({
  theme,
  hostId,
  mode,
  extraWide,
  initialKind,
}: {
  theme: PluginTheme;
  hostId: string;
  mode: "compact" | "medium" | "wide";
  extraWide: boolean;
  initialKind?: ExtensionKindFilter;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;
  const saved = useMemo(() => loadRememberedExt(hostId), [hostId]);

  const [provider, setProvider] = useState<ProviderFilter>(saved.provider);
  const [kind, setKind] = useState<ExtensionKindFilter>(initialKind ?? saved.kind);
  const [projectPath, setProjectPath] = useState<string | null>(saved.projectPath);
  const [status, setStatus] = useState<ExtensionStatusFilter>(saved.status);
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [page, setPage] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pendingRevealId, setPendingRevealId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const scrollRef = useRef<NativeScrollView | null>(null);

  useEffect(() => {
    if (initialKind) setKind(initialKind);
  }, [initialKind]);

  useEffect(() => {
    saveRememberedExt(hostId, { provider, kind, projectPath, status });
  }, [hostId, provider, kind, projectPath, status]);

  const query = useExtensionsList(hostId, projectPath, true);
  const toggle = useToggleExtension(hostId);

  const data = query.data;
  // Defensively deduplicate by item.id so no duplicate rows can ever accumulate in UI state or counts.
  const allItems = useMemo(() => {
    const raw = data?.items ?? [];
    const seen = new Set<string>();
    const unique: ExtensionItem[] = [];
    for (const item of raw) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      unique.push(item);
    }
    return unique;
  }, [data?.items]);
  const wide = mode === "wide";
  const compact = mode === "compact";
  const px = compact ? 12 : 16;
  const accentColor = activeAccentColor(theme, provider);

  // Global per-provider counts for Row 1 ProviderBar ("All" always equals sum across all agents).
  const { byProvider, allTotal } = useMemo(() => {
    const counts: ProviderCounts = { claude: 0, codex: 0, antigravity: 0 };
    for (const item of allItems) counts[item.provider] += 1;
    return { byProvider: counts, allTotal: allItems.length };
  }, [allItems]);

  // Agent-scoped slice & stats for Band 2 TelemetryStrip + Band 3 Row 2 KindBar.
  const providerScoped = useMemo(
    () => (provider === "all" ? allItems : allItems.filter((item) => item.provider === provider)),
    [allItems, provider],
  );

  const scopedStats = useMemo(() => {
    const byKind = { skill: 0, mcp: 0, plugin: 0 };
    let enabled = 0;
    let disabled = 0;
    for (const item of providerScoped) {
      byKind[item.kind] += 1;
      if (item.enabled) enabled += 1;
      else disabled += 1;
    }
    return {
      total: providerScoped.length,
      enabled,
      disabled,
      byKind,
      backupCount: data?.stats.backupCount ?? 0,
    };
  }, [providerScoped, data?.stats.backupCount]);

  // Instant 0ms client-side filtering + unified tiered sorting.
  const filteredItems = useMemo(() => {
    const terms = extensionSearchTerms(search);
    return providerScoped
      .filter((item) => {
        if (kind !== "all" && item.kind !== kind) return false;
        if (status === "enabled" && !item.enabled) return false;
        if (status === "disabled" && item.enabled) return false;
        return matchesExtensionSearch(item, terms);
      })
      .sort(compareExtensionItems);
  }, [providerScoped, kind, status, search]);

  const pages = Math.max(1, Math.ceil(filteredItems.length / EXT_PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const pageItems = useMemo(
    () => filteredItems.slice(safePage * EXT_PAGE_SIZE, (safePage + 1) * EXT_PAGE_SIZE),
    [filteredItems, safePage],
  );
  const listRenderKey = `${hostId}:${provider}:${kind}:${status}:${projectPath ?? ""}:${safePage}`;

  useEffect(() => {
    if (listRenderKey || search) {
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }
  }, [listRenderKey, search]);

  // After jumping to a parent plugin, jump pagination directly to the page containing it.
  useEffect(() => {
    if (!pendingRevealId) return;
    const idx = filteredItems.findIndex((item) => item.id === pendingRevealId);
    if (idx >= 0) {
      setPage(Math.floor(idx / EXT_PAGE_SIZE));
      scrollRef.current?.scrollTo({ y: 0, animated: false });
      setPendingRevealId(null);
    }
  }, [filteredItems, pendingRevealId]);

  const activeItem = useMemo(
    () => (activeId ? allItems.find((item) => item.id === activeId) ?? null : null),
    [activeId, allItems],
  );

  const changeProvider = useCallback(
    (next: ProviderFilter) => {
      setProvider(next);
      setPage(0);
      setActiveId((cur) => {
        if (!cur || next === "all") return cur;
        const found = allItems.find((item) => item.id === cur);
        return found && found.provider !== next ? null : cur;
      });
    },
    [allItems],
  );

  const changeKind = useCallback((next: ExtensionKindFilter) => {
    setKind(next);
    setPage(0);
  }, []);

  const changeStatus = useCallback((next: ExtensionStatusFilter) => {
    setStatus(next);
    setPage(0);
  }, []);

  const changeProjectPath = useCallback((next: string | null) => {
    setProjectPath(next);
    setPage(0);
  }, []);

  const commitSearch = useCallback((value: string) => {
    setSearch((current) => {
      if (current === value) return current;
      setPage(0);
      return value;
    });
  }, []);

  const resetFilters = useCallback(() => {
    setProvider("all");
    setKind("all");
    setProjectPath(null);
    setStatus("all");
    setSearch("");
    setSearchResetToken((token) => token + 1);
    setPage(0);
  }, []);

  // Jumps cleanly to a linked extension (e.g., "Inspect plugin" from a plugin-bundled skill/MCP),
  // relaxing any conflicting filter so the target is immediately visible and highlighted.
  const handleSelectExtension = useCallback(
    (targetId: string) => {
      const target = allItems.find((candidate) => candidate.id === targetId);
      if (!target) {
        setActiveId(targetId);
        return;
      }
      if (provider !== "all" && provider !== target.provider) {
        setProvider(target.provider);
      }
      if (kind !== "all" && kind !== target.kind) {
        setKind(target.kind);
      }
      if ((status === "enabled" && !target.enabled) || (status === "disabled" && target.enabled)) {
        setStatus("all");
      }
      if (search) {
        const terms = extensionSearchTerms(search);
        if (!matchesExtensionSearch(target, terms)) {
          setSearch("");
          setSearchResetToken((token) => token + 1);
        }
      }
      setPendingRevealId(target.id);
      setActiveId(target.id);
    },
    [allItems, kind, provider, search, status],
  );

  const hasActiveFilters = provider !== "all" || kind !== "all" || Boolean(projectPath) || status !== "all" || Boolean(search);

  const handleToggle = useCallback(
    async (item: ExtensionItem, nextEnabled: boolean) => {
      if (!item.canToggle) return;
      setBusyId(item.id);
      try {
        const res = await toggle.mutateAsync({
          id: item.id,
          enabled: nextEnabled,
          revision: item.revision,
          projectPath,
        });
        if (res.ok) {
          const hint = res.restartHint ? t(`ext.restart.${res.restartHint}`) : "";
          toast.show(
            nextEnabled ? t("ext.toggledOn", { name: item.displayName, hint }) : t("ext.toggledOff", { name: item.displayName, hint }),
            { variant: "success" },
          );
        } else {
          const reason = res.reason ? t(`extReason.${res.reason}`) : t("ext.toggleFailed");
          toast.error(reason);
        }
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setBusyId((cur) => (cur === item.id ? null : cur));
      }
    },
    [projectPath, t, toast, toggle],
  );

  const providerLabels = useMemo<Record<ProviderFilter, string>>(
    () => ({
      all: t("provider.all"),
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  const scopeOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "", label: t("ext.scopeGlobalOnly") },
      ...(data?.projects ?? []).map((p) => ({ value: p, label: baseName(p), hint: p })),
    ],
    [data?.projects, t],
  );

  const statusOptions = useMemo<SelectOption<ExtensionStatusFilter>[]>(
    () => [
      { value: "all", label: t("ext.statusAll") },
      { value: "enabled", label: t("ext.enabled") },
      { value: "disabled", label: t("ext.disabled") },
    ],
    [t],
  );

  const pager =
    pages > 1 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button theme={theme} compact iconOnly icon="ChevronLeft" label={t("list.previous")} disabled={safePage <= 0} onPress={() => setPage(safePage - 1)} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: safePage + 1, pages })}
        </Text>
        <Button theme={theme} compact iconOnly icon="ChevronRight" label={t("list.next")} disabled={safePage >= pages - 1} onPress={() => setPage(safePage + 1)} />
      </View>
    ) : null;

  const detail = (
    <ExtensionDetail
      theme={theme}
      item={activeItem}
      busy={Boolean(activeItem && busyId === activeItem.id)}
      onToggle={handleToggle}
      onSelectId={handleSelectExtension}
    />
  );

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      {/* Band 2: Pure-Text Telemetry Strip (scoped to selected agent; exact same 34px geometry) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem theme={theme} label={t("ext.telemetryEnabled")} value={`${scopedStats.enabled}/${scopedStats.total}`} valueColor={c.statusSuccess} mono />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.skill")} value={String(scopedStats.byKind.skill)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.mcp")} value={String(scopedStats.byKind.mcp)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.plugin")} value={String(scopedStats.byKind.plugin)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.snapshotsCount")} value={String(scopedStats.backupCount)} mono />
        <View style={{ flex: 1 }} />
        {data?.scannedAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("status.updated", { time: formatTime(data.scannedAt, locale) })}
          </Text>
        ) : null}
      </TelemetryStrip>

      {/* Band 3: 2-Row Filter Toolbar (exact same coordinates as Sessions & Trash) */}
      <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0 }}>
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8 }}>
          <ProviderBar
            theme={theme}
            value={provider}
            total={allTotal}
            counts={byProvider}
            onChange={changeProvider}
            labels={providerLabels}
          />
          <SearchBox
            theme={theme}
            compact={compact}
            accentColor={accentColor}
            placeholder={t("ext.searchPlaceholder")}
            clearLabel={t("toolbar.clearSearch")}
            resetToken={searchResetToken}
            onCommit={commitSearch}
          />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6, alignItems: "center" }}>
          <KindBar
            theme={theme}
            value={kind}
            stats={scopedStats}
            accentColor={accentColor}
            onChange={changeKind}
            labels={{
              all: t("ext.kindAll"),
              skill: t("ext.kind.skill"),
              mcp: t("ext.kind.mcp"),
              plugin: t("ext.kind.plugin"),
            }}
          />
          <Select
            theme={theme}
            compact
            label={t("ext.scopeLabel")}
            value={projectPath ?? ""}
            options={scopeOptions}
            highlighted={Boolean(projectPath)}
            accentColor={accentColor}
            onChange={(val) => changeProjectPath(val || null)}
          />
          <Select<ExtensionStatusFilter>
            theme={theme}
            compact
            label={t("ext.statusLabel")}
            value={status}
            options={statusOptions}
            highlighted={status !== "all"}
            accentColor={accentColor}
            onChange={changeStatus}
          />
          <Button
            theme={theme}
            compact
            icon="History"
            label={t("ext.backupsButton", { count: scopedStats.backupCount })}
            onPress={() => setBackupsOpen(true)}
          />
          {hasActiveFilters ? <Button theme={theme} compact variant="ghost" icon="X" label={t("filter.reset")} onPress={resetFilters} /> : null}
        </ScrollView>

        {query.isError ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("ext.loadError", { message: errorText(query.error) })}
            action={<Button theme={theme} compact label={t("status.retry")} onPress={() => void query.refetch()} />}
          />
        ) : null}

        {data?.warnings.length ? (
          <Banner
            theme={theme}
            tone="warning"
            text={data.warnings
              .slice(0, 3)
              .map((w) => t(`extWarning.${w.code}`, { provider: t(`provider.${w.provider}`), path: w.path }))
              .join("\n")}
          />
        ) : null}
      </View>

      {/* Band 4: Main Content Workspace */}
      {query.isPending && !data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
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
                {t("ext.showing", { shown: pageItems.length, total: filteredItems.length })}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                {projectPath ? (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", maxWidth: compact ? 140 : 240 }}>
                    {projectPath}
                  </Text>
                ) : null}
                {pager}
              </View>
            </View>
            <ScrollView key={listRenderKey} ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
              {pageItems.length === 0 ? (
                <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 36, gap: 8 }}>
                  <Icon name="Blocks" size={24} color={c.foregroundMuted} />
                  <Text style={{ color: c.foregroundMuted, fontSize: 13, textAlign: "center" }}>
                    {hasActiveFilters ? t("ext.emptyFiltered") : t("ext.emptyHost")}
                  </Text>
                </View>
              ) : (
                <View key={`${listRenderKey}:${search}`}>
                  {pageItems.map((item) => (
                    <ExtensionRow
                      key={`${item.provider}:${item.id}`}
                      theme={theme}
                      compact={compact}
                      item={item}
                      active={activeId === item.id}
                      busy={busyId === item.id}
                      onOpen={setActiveId}
                      onToggle={handleToggle}
                    />
                  ))}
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
                  paddingHorizontal: compact ? 10 : 14,
                  paddingVertical: 7,
                  borderTopWidth: 1,
                  borderTopColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {t("ext.showing", { shown: pageItems.length, total: filteredItems.length })}
                </Text>
                {pager}
              </View>
            ) : null}
          </View>

          {wide ? (
            <View style={{ width: extraWide ? 428 : 376, borderLeftWidth: 1, borderLeftColor: c.border, backgroundColor: c.surface0 }}>
              <ScrollView style={{ flex: 1 }}>{detail}</ScrollView>
            </View>
          ) : null}
        </View>
      )}

      {!wide ? (
        <Modal title={t("ext.detailTitle")} open={Boolean(activeItem)} onOpenChange={(open) => (open ? undefined : setActiveId(null))}>
          <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>{detail}</Modal.Content>
        </Modal>
      ) : null}

      <BackupModal theme={theme} hostId={hostId} open={backupsOpen} onClose={() => setBackupsOpen(false)} />
    </View>
  );
}

const KindBar = memo(function KindBar({
  theme,
  value,
  stats,
  accentColor,
  onChange,
  labels,
}: {
  theme: PluginTheme;
  value: ExtensionKindFilter;
  stats?: { total: number; byKind: { skill: number; mcp: number; plugin: number } };
  accentColor?: string;
  onChange(next: ExtensionKindFilter): void;
  labels: Record<ExtensionKindFilter, string>;
}) {
  const c = theme.colors;
  const accent = accentColor ?? c.accent;
  const options: Array<{ key: ExtensionKindFilter; count: number; icon: string }> = [
    { key: "all", count: stats?.total ?? 0, icon: "LayoutGrid" },
    ...EXTENSION_KINDS.map((k) => ({
      key: k as ExtensionKindFilter,
      count: stats?.byKind[k] ?? 0,
      icon: k === "skill" ? "Sparkles" : k === "mcp" ? "Plug" : "Puzzle",
    })),
  ];

  return (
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
      {options.map((opt) => {
        const active = value === opt.key;
        return (
          <Pressable
            key={opt.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.key)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 4,
              backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
              borderWidth: 1,
              borderColor: active ? c.border : "transparent",
            })}
          >
            <Icon name={opt.icon} size={12} color={active ? accent : c.foregroundMuted} />
            <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: active ? "700" : "500" }}>
              {labels[opt.key]}
            </Text>
            <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {opt.count}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

const ExtensionRow = memo(function ExtensionRow({
  theme,
  compact,
  item,
  active,
  busy,
  onOpen,
  onToggle,
}: {
  theme: PluginTheme;
  compact: boolean;
  item: ExtensionItem;
  active: boolean;
  busy: boolean;
  onOpen(id: string): void;
  onToggle(item: ExtensionItem, next: boolean): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  const subtitle =
    item.meta.description ||
    (item.kind === "mcp"
      ? [item.meta.transport ? item.meta.transport.toUpperCase() : "", item.meta.command || item.meta.endpoint].filter(Boolean).join(" · ")
      : item.kind === "plugin"
        ? [
            item.meta.version ? `v${item.meta.version}` : "",
            item.meta.marketplace,
            item.meta.bundledSkills.length ? t("ext.bundledSkillsCount", { count: item.meta.bundledSkills.length }) : "",
            item.meta.bundledMcps.length ? t("ext.bundledMcpsCount", { count: item.meta.bundledMcps.length }) : "",
          ]
            .filter(Boolean)
            .join(" · ")
        : item.configPath);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={() => onOpen(item.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: 11,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        borderLeftWidth: 2.5,
        borderLeftColor: active ? providerBrandColor(item.provider) : "transparent",
        backgroundColor: active ? c.surface2 : pressed ? c.surface1 : "transparent",
        opacity: item.enabled ? 1 : 0.74,
      })}
    >
      <ProviderTag theme={theme} provider={item.provider} />

      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13.5, fontWeight: "600", flexShrink: 1 }}>
            {item.displayName}
          </Text>
          <Badge theme={theme} label={t(`ext.kind.${item.kind}`)} tone="neutral" />
          <Badge
            theme={theme}
            label={item.meta.managedByPluginName ? t("ext.viaPlugin", { name: item.meta.managedByPluginName }) : t(`ext.scope.${item.scope}`)}
            tone={item.scope === "project" || item.scope === "local" ? "accent" : "neutral"}
          />
          {!item.enabled ? <Badge theme={theme} label={t("ext.disabled")} tone="warning" /> : null}
        </View>
        {subtitle ? (
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>

      {item.canToggle ? (
        <Switch
          theme={theme}
          value={item.enabled}
          busy={busy}
          label={item.displayName}
          onValueChange={(next) => onToggle(item, next)}
        />
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6 }}>
          <Icon name="Lock" size={13} color={c.foregroundMuted} />
        </View>
      )}
    </Pressable>
  );
});

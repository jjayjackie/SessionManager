import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { ExtensionKindFilter } from "../shared/extensions-schema";
import { formatBytes } from "../shared/format";
import {
  PAGE_SIZES,
  PROVIDERS,
  SORT_KEYS,
  type HealthFilter,
  type ListInput,
  type OperationOutput,
  type OriginFilter,
  type ProjectSummary,
  type ProviderFilter,
  type ProviderId,
  type SortKey,
  type StateFilter,
} from "../shared/schema";
import { usePaseoAgents, usePaseoAgentsFetchState } from "./agent-telemetry-data";
import { useMatchingSessionKeys, useRefresh, useSessionList, useTabFetchState } from "./data";
import { DeleteDialog } from "./delete-dialog";
import { DetailPane } from "./detail-pane";
import { ExtensionsView } from "./extensions-view";
import { errorText, formatTime } from "./format";
import { SESSION_MANAGER_ICON } from "./icons/brands";
import { messages } from "./messages";
import { PaseoAgentsView } from "./paseo-agents-view";
import { collectPageActionableKeys, SessionList } from "./session-list";
import { TrashView } from "./trash-view";
import { UsageView } from "./usage-view";
import { readStoredJson, writeStoredJson } from "./web";
import {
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
  type SelectOption,
} from "./ui";

type MainTab = "sessions" | "paseoAgents" | "usage" | "extensions" | "trash";

interface Filters {
  provider: ProviderFilter;
  state: StateFilter;
  health: HealthFilter;
  origin: OriginFilter;
  sort: SortKey;
  direction: "asc" | "desc";
  pageSize: number;
  includeShells: boolean;
}
const DEFAULT_FILTERS: Filters = {
  provider: "all",
  state: "all",
  health: "all",
  origin: "all",
  sort: "updated",
  direction: "desc",
  pageSize: 50,
  includeShells: false,
};

/** View preferences (including active tab) survive leaving the screen and reloads, per host. */
interface RememberedHostState {
  tab: MainTab;
  filters: Filters;
  projectKey: string | null;
}

const MAX_REMEMBERED_HOSTS = 32;
const VIEW_STORAGE_PREFIX = "sm.view.v1:";
const remembered = new Map<string, RememberedHostState>();
const VALID_PROVIDERS = new Set<string>(["all", ...PROVIDERS]);
const VALID_STATES = new Set<string>(["all", "active", "idle"]);
const VALID_HEALTH = new Set<string>(["all", "ok", "damaged", "empty"]);
const VALID_ORIGIN = new Set<string>(["all", "paseo", "native"]);
const VALID_SORT = new Set<string>(SORT_KEYS);
const VALID_PAGE_SIZES = new Set<number>(PAGE_SIZES);

function parseFilters(raw: unknown): Filters {
  if (!raw || typeof raw !== "object") return DEFAULT_FILTERS;
  const f = raw as Partial<Filters>;
  return {
    provider: typeof f.provider === "string" && VALID_PROVIDERS.has(f.provider) ? (f.provider as ProviderFilter) : DEFAULT_FILTERS.provider,
    state: typeof f.state === "string" && VALID_STATES.has(f.state) ? (f.state as StateFilter) : DEFAULT_FILTERS.state,
    health: typeof f.health === "string" && VALID_HEALTH.has(f.health) ? (f.health as HealthFilter) : DEFAULT_FILTERS.health,
    origin: typeof f.origin === "string" && VALID_ORIGIN.has(f.origin) ? (f.origin as OriginFilter) : DEFAULT_FILTERS.origin,
    sort: typeof f.sort === "string" && VALID_SORT.has(f.sort) ? (f.sort as SortKey) : DEFAULT_FILTERS.sort,
    direction: f.direction === "asc" || f.direction === "desc" ? f.direction : DEFAULT_FILTERS.direction,
    pageSize: typeof f.pageSize === "number" && VALID_PAGE_SIZES.has(f.pageSize) ? f.pageSize : DEFAULT_FILTERS.pageSize,
    includeShells: typeof f.includeShells === "boolean" ? f.includeShells : DEFAULT_FILTERS.includeShells,
  };
}

function loadRememberedHost(hostId: string): RememberedHostState | null {
  const inMemory = remembered.get(hostId);
  if (inMemory) return inMemory;
  const stored = readStoredJson<Partial<RememberedHostState>>(`${VIEW_STORAGE_PREFIX}${hostId}`);
  if (!stored || typeof stored !== "object") return null;
  const state: RememberedHostState = {
    tab: parseTabParam(typeof stored.tab === "string" ? stored.tab : undefined) ?? "sessions",
    filters: parseFilters(stored.filters),
    projectKey: typeof stored.projectKey === "string" && stored.projectKey ? stored.projectKey : null,
  };
  remembered.set(hostId, state);
  return state;
}

function saveRememberedHost(hostId: string, state: RememberedHostState) {
  remembered.delete(hostId);
  remembered.set(hostId, state);
  if (remembered.size > MAX_REMEMBERED_HOSTS) {
    const oldest = remembered.keys().next().value;
    if (oldest !== undefined) remembered.delete(oldest);
  }
  writeStoredJson(`${VIEW_STORAGE_PREFIX}${hostId}`, state);
}

const XL = 1280;
const WIDE = 1080;
const MEDIUM = 720;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function parseTabParam(raw?: string): MainTab | null {
  if (raw === "sessions" || raw === "paseoAgents" || raw === "usage" || raw === "extensions" || raw === "trash") return raw;
  if (raw === "agents") return "paseoAgents";
  return null;
}

function parseKindParam(raw?: string): ExtensionKindFilter | undefined {
  if (raw === "all" || raw === "skill" || raw === "mcp" || raw === "plugin") return raw;
  return undefined;
}

export function SessionManagerScreen(props: PluginScreenProps) {
  // Keyed by host: switching hosts in the header resets selection and never shows another host's data.
  return <ManagerView key={props.host.id} {...props} />;
}

function ManagerView({ theme, layout, host, navigation, params }: PluginScreenProps) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const saved = useMemo(() => loadRememberedHost(host.id), [host.id]);
  const paramTab = parseTabParam(params?.tab);
  const paramKind = parseKindParam(params?.kind);
  const paramSessionKey = params?.sessionKey;

  const [tab, setTab] = useState<MainTab>(paramSessionKey ? "sessions" : paramTab ?? saved?.tab ?? "sessions");
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [filters, setFilters] = useState<Filters>(saved?.filters ?? DEFAULT_FILTERS);
  const [projectKey, setProjectKey] = useState<string | null>(saved?.projectKey ?? null);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [allSelectedScope, setAllSelectedScope] = useState<{
    scope: string;
    revision: string;
    keys: readonly string[];
    truncated: boolean;
  } | null>(null);
  const selectionGenRef = useRef(0);
  const [activeKey, setActiveKey] = useState<string | null>(paramSessionKey ?? null);
  const [usageSessionKey, setUsageSessionKey] = useState<string | null>(null);
  const [usageSessionTitle, setUsageSessionTitle] = useState<string | null>(null);
  const [usageSessionProvider, setUsageSessionProvider] = useState<ProviderId | null>(null);
  const [deleteKeys, setDeleteKeys] = useState<string[] | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (paramSessionKey) {
      setActiveKey(paramSessionKey);
      setTab("sessions");
      return;
    }
    if (paramTab) {
      if (paramTab === "usage") {
        setUsageSessionKey(null);
        setUsageSessionTitle(null);
        setUsageSessionProvider(null);
      }
      setTab(paramTab);
    }
  }, [paramSessionKey, paramTab]);

  useEffect(() => {
    saveRememberedHost(host.id, { tab, filters, projectKey });
  }, [host.id, tab, filters, projectKey]);

  const commitSearch = useCallback((value: string) => {
    setSearch((current) => {
      if (current === value) return current;
      setPage(0);
      return value;
    });
  }, []);

  const input: ListInput = useMemo(
    () => ({
      provider: filters.provider,
      search,
      projectKey,
      state: filters.state,
      health: filters.health,
      origin: filters.origin,
      sort: filters.sort,
      direction: filters.direction,
      page,
      pageSize: filters.pageSize,
      includeShells: filters.includeShells,
    }),
    [search, projectKey, filters, page],
  );
  const list = useSessionList(host.id, input, tab === "sessions");
  const matchingKeys = useMatchingSessionKeys(host.id);
  const refresh = useRefresh(host.id, input);
  const tabFetch = useTabFetchState(host.id);
  const paseoAgents = usePaseoAgents(host.id, tab === "paseoAgents");
  const agentsFetch = usePaseoAgentsFetchState(host.id);
  const archivedAgentsCount = paseoAgents.data?.counts.archived ?? 0;
  const hosts = useHosts();
  const hostStatus = hosts.find((candidate) => candidate.serverId === host.id)?.status;
  const data = list.data;

  const refreshBusy =
    tab === "sessions"
      ? refresh.isPending
      : tab === "paseoAgents"
        ? agentsFetch.agentsFetching
        : tab === "usage"
          ? tabFetch.usageFetching
          : tab === "extensions"
            ? tabFetch.extFetching
            : tabFetch.trashFetching;
  const onRefreshActiveTab = useCallback(() => {
    if (tab === "sessions") refresh.mutate();
    else if (tab === "paseoAgents") agentsFetch.refreshAgents();
    else if (tab === "usage") tabFetch.refreshUsage();
    else if (tab === "extensions") tabFetch.refreshExtensions();
    else tabFetch.refreshTrash();
  }, [agentsFetch, refresh, tab, tabFetch]);

  const mode = layout.compact || (width > 0 && width < MEDIUM) ? "compact" : width >= WIDE ? "wide" : "medium";
  const wide = mode === "wide";
  const extraWide = width >= XL;

  const changeFilters = useCallback((patch: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(0);
  }, []);
  const changeProvider = useCallback((provider: ProviderFilter) => {
    setFilters((current) => ({ ...current, provider }));
    setProjectKey(null);
    setPage(0);
  }, []);
  const changeProject = useCallback((key: string | null) => {
    setProjectKey(key);
    setPage(0);
  }, []);
  const resetFilters = useCallback(() => {
    setSearchResetToken((token) => token + 1);
    setSearch("");
    setFilters(DEFAULT_FILTERS);
    setProjectKey(null);
    setPage(0);
  }, []);

  const hasMatchFilter =
    Boolean(search.trim()) ||
    Boolean(projectKey) ||
    filters.state !== "all" ||
    filters.health !== "all" ||
    filters.origin !== "all";
  const hasActiveFilters = hasMatchFilter || filters.provider !== "all" || filters.includeShells;

  const toggle = useCallback((key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const open = useCallback((key: string) => setActiveKey(key), []);
  const handleSelectTab = useCallback((next: MainTab) => {
    if (next === "usage") {
      setUsageSessionKey(null);
      setUsageSessionTitle(null);
      setUsageSessionProvider(null);
    }
    setTab(next);
  }, []);
  const openUsageForSession = useCallback((sessionKey: string, sessionTitle?: string, sessionProvider?: ProviderId) => {
    setUsageSessionKey(sessionKey);
    setUsageSessionTitle(sessionTitle?.trim() || null);
    setUsageSessionProvider(sessionProvider ?? null);
    setTab("usage");
  }, []);
  const clearUsageSession = useCallback(() => {
    setUsageSessionKey(null);
    setUsageSessionTitle(null);
    setUsageSessionProvider(null);
  }, []);
  const openSessionFromUsage = useCallback((sessionKey: string) => {
    setActiveKey(sessionKey);
    setTab("sessions");
  }, []);
  const listStale = list.isPlaceholderData;
  const matchScopeKey = `${host.id}:${filters.provider}:${projectKey ?? ""}:${filters.state}:${filters.health}:${filters.origin}:${filters.includeShells ? 1 : 0}:${search.trim()}`;
  const matchRevision = data?.matchRevision ?? "";
  useEffect(() => {
    // Invalidate any in-flight selectAllMatching response from a previous filter/search scope or matching-set revision.
    selectionGenRef.current += 1;
  }, [matchScopeKey, matchRevision]);
  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const childrenByParent = useMemo(() => data?.childrenByParent ?? {}, [data?.childrenByParent]);
  const matchedChildKeys = useMemo(() => new Set(data?.matchedChildKeys ?? []), [data?.matchedChildKeys]);
  const { allMatchingSelected, selectionCap } = useMemo(() => {
    if (
      !allSelectedScope ||
      allSelectedScope.scope !== matchScopeKey ||
      !matchRevision ||
      allSelectedScope.revision !== matchRevision
    ) {
      return { allMatchingSelected: false, selectionCap: null };
    }
    const expected = data?.actionableTotal ?? 0;
    if (expected === 0 || allSelectedScope.keys.length === 0) {
      return { allMatchingSelected: false, selectionCap: null };
    }
    if (!allSelectedScope.keys.every((key) => selected.has(key))) {
      return { allMatchingSelected: false, selectionCap: null };
    }
    if (allSelectedScope.truncated) {
      const selectedCount = allSelectedScope.keys.length;
      const remaining = Math.max(0, expected - selectedCount);
      return {
        allMatchingSelected: remaining > 0 ? true : selectedCount === expected,
        selectionCap: remaining > 0 ? { selected: selectedCount, remaining, total: expected } : null,
      };
    }
    return {
      allMatchingSelected: allSelectedScope.keys.length === expected,
      selectionCap: null,
    };
  }, [allSelectedScope, matchScopeKey, matchRevision, data?.actionableTotal, selected]);
  const togglePage = useCallback(() => {
    if (listStale) return;
    const actionable = collectPageActionableKeys(items, childrenByParent, hasMatchFilter);
    if (actionable.length === 0) return;
    setSelected((current) => {
      const next = new Set(current);
      const all = actionable.every((key) => next.has(key));
      for (const key of actionable) {
        if (all) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, [listStale, items, childrenByParent, hasMatchFilter]);
  const clearSelection = useCallback(() => {
    selectionGenRef.current += 1;
    setSelected(new Set());
    setAllSelectedScope(null);
  }, []);
  const refetchList = list.refetch;
  const selectAllMatching = useCallback(async () => {
    const requestedScope = matchScopeKey;
    const expectedRevision = matchRevision;
    const gen = ++selectionGenRef.current;
    try {
      const res = await matchingKeys.mutateAsync(input);
      if (selectionGenRef.current !== gen) return;
      if (!expectedRevision || res.matchRevision !== expectedRevision) {
        // Server catalog changed before client polled: avoid applying mismatched keys and refresh list instead.
        setAllSelectedScope(null);
        void refetchList();
        return;
      }
      setSelected((current) => {
        const next = new Set(current);
        for (const key of res.keys) next.add(key);
        return next;
      });
      setAllSelectedScope({
        scope: requestedScope,
        revision: res.matchRevision,
        keys: res.keys,
        truncated: res.truncated,
      });
    } catch {
      // Handled via list error state on next refresh if host is unavailable.
    }
  }, [input, matchRevision, matchScopeKey, matchingKeys, refetchList]);
  const handleSelectAllMatching = useCallback(() => {
    void selectAllMatching();
  }, [selectAllMatching]);
  const closeDeleteDialog = useCallback(() => setDeleteKeys(null), []);
  const requestDelete = useCallback(
    (keys: string[]) => {
      if (!wide) setActiveKey(null);
      setDeleteKeys(keys);
    },
    [wide],
  );
  const deleteSelected = useCallback(() => requestDelete([...selected]), [requestDelete, selected]);
  const deleteSingle = useCallback((key: string) => requestDelete([key]), [requestDelete]);
  const onDeleted = useCallback(
    (result: OperationOutput, nextKeys: string[] | null = null) => {
      const removed = new Set(
        result.results.filter((item) => item.ok || Boolean(item.trashId)).map((item) => item.id),
      );
      if (removed.size > 0) {
        selectionGenRef.current += 1;
        setSelected((current) => new Set([...current].filter((key) => !removed.has(key))));
        setAllSelectedScope(null);
        const activeEmbeddedDeleted =
          activeKey !== null &&
          [...removed].some((parentKey) =>
            (childrenByParent[parentKey] ?? []).some((child) => child.key === activeKey && child.embedded),
          );
        if (activeKey && (removed.has(activeKey) || activeEmbeddedDeleted)) setActiveKey(null);
      }
      setDeleteKeys(nextKeys);
    },
    [activeKey, childrenByParent],
  );

  const stats = data?.stats;
  const scanning = data?.scanning;
  const offline = hostStatus !== undefined && hostStatus !== "online";
  const accentColor = activeAccentColor(theme, filters.provider);

  const stateOptions = useMemo<SelectOption<StateFilter>[]>(
    () => [
      { value: "all", label: t("filter.stateAll") },
      { value: "active", label: t("filter.stateActive") },
      { value: "idle", label: t("filter.stateIdle") },
    ],
    [t],
  );
  const healthOptions = useMemo<SelectOption<HealthFilter>[]>(
    () => [
      { value: "all", label: t("filter.healthAll") },
      { value: "ok", label: t("filter.healthOk") },
      { value: "damaged", label: t("filter.healthDamaged") },
      { value: "empty", label: t("filter.healthEmpty") },
    ],
    [t],
  );
  const originOptions = useMemo<SelectOption<OriginFilter>[]>(
    () => [
      { value: "all", label: t("filter.originAll") },
      { value: "paseo", label: t("filter.originPaseo") },
      { value: "native", label: t("filter.originNative") },
    ],
    [t],
  );
  const sortOptions = useMemo<SelectOption<SortKey>[]>(
    () => [
      { value: "updated", label: t("filter.sortUpdated") },
      { value: "started", label: t("filter.sortStarted") },
      { value: "size", label: t("filter.sortSize") },
      { value: "messages", label: t("filter.sortMessages") },
      { value: "title", label: t("filter.sortTitle") },
    ],
    [t],
  );
  const pageSizeOptions = useMemo<SelectOption<string>[]>(
    () => PAGE_SIZES.map((size) => ({ value: String(size), label: t("filter.pageSize", { count: size }) })),
    [t],
  );
  const projects = useMemo(() => data?.projects ?? [], [data?.projects]);
  const projectOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "", label: t("projects.all") },
      ...projects.map((project) => ({ value: project.key, label: baseName(project.path), hint: project.path })),
    ],
    [projects, t],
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

  const px = mode === "compact" ? 12 : 16;

  const header = (
    <View style={{ backgroundColor: c.surface0 }}>
      {/* Band 1: Unified Top Command Bar (identical across Sessions, Extensions, and Trash) */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          flexWrap: "wrap",
          paddingHorizontal: px,
          paddingVertical: mode === "compact" ? 10 : 12,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon icon={SESSION_MANAGER_ICON} size={16} color={c.accent} />
          </View>
          <Text style={{ color: c.foreground, fontSize: mode === "compact" ? 16 : 17, fontWeight: "700", letterSpacing: -0.2 }}>{t("app.title")}</Text>
        </View>
        <HostChip theme={theme} label={host.label} status={hostStatus} statusLabel={hostStatus ? t(`host.${hostStatus}`) : ""} />
        <View style={{ flex: 1 }} />
        <Tabs
          theme={theme}
          tab={tab}
          onTab={handleSelectTab}
          sessionsLabel={t("toolbar.sessions")}
          agentsLabel={t("toolbar.agents")}
          archivedAgentsCount={archivedAgentsCount}
          usageLabel={t("toolbar.usage")}
          extensionsLabel={t("toolbar.extensions")}
          trashLabel={t("toolbar.trash", { count: stats?.trashEntries ?? 0 })}
        />
        <Button
          theme={theme}
          compact
          iconOnly={mode === "compact"}
          icon="RefreshCw"
          label={t("toolbar.refresh")}
          busy={refreshBusy}
          onPress={onRefreshActiveTab}
        />
      </View>

      {/* Band 2: Sessions Industrial Telemetry Strip */}
      {tab === "sessions" ? (
        <TelemetryStrip theme={theme} compact={mode === "compact"}>
          <TelemetryItem theme={theme} label={t("telemetry.sessions")} value={String(stats?.sessions ?? 0)} />
          <TelemetryDivider theme={theme} />
          <TelemetryItem theme={theme} label={t("telemetry.projects")} value={String(stats?.projects ?? 0)} />
          <TelemetryDivider theme={theme} />
          <TelemetryItem theme={theme} label={t("telemetry.storage")} value={formatBytes(stats?.bytes ?? 0)} mono />
          {stats && stats.active > 0 ? (
            <>
              <TelemetryDivider theme={theme} />
              <TelemetryItem theme={theme} label={t("telemetry.active")} value={String(stats.active)} valueColor={c.statusSuccess} />
            </>
          ) : null}
          {stats && stats.damaged > 0 ? (
            <>
              <TelemetryDivider theme={theme} />
              <TelemetryItem theme={theme} label={t("telemetry.damaged")} value={String(stats.damaged)} valueColor={c.statusDanger} />
            </>
          ) : null}
          {stats && stats.shells > 0 ? (
            <>
              <TelemetryDivider theme={theme} />
              <TelemetryItem theme={theme} label={t("telemetry.shells")} value={`${stats.shells} (${formatBytes(stats.shellBytes)})`} mono />
            </>
          ) : null}
          <View style={{ flex: 1 }} />
          {scanning ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <ActivityIndicator size="small" color={c.accent} />
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {t("status.scanning", { done: scanning.done, total: scanning.total || "…" })}
              </Text>
            </View>
          ) : data?.scannedAt ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {t("status.updated", { time: formatTime(data.scannedAt, locale) })}
            </Text>
          ) : null}
        </TelemetryStrip>
      ) : null}

      {/* Band 3: Sessions Provider Switcher + Search & Filter Bar */}
      {tab === "sessions" ? (
        <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border }}>
          <View style={{ flexDirection: mode === "compact" ? "column" : "row", alignItems: mode === "compact" ? "stretch" : "center", gap: 8 }}>
            <ProviderBar
              theme={theme}
              value={filters.provider}
              total={stats?.sessions ?? 0}
              counts={stats?.byProvider}
              onChange={changeProvider}
              labels={providerLabels}
            />
            <SearchBox
              theme={theme}
              compact={mode === "compact"}
              placeholder={t("toolbar.search")}
              clearLabel={t("toolbar.clearSearch")}
              resetToken={searchResetToken}
              onCommit={commitSearch}
              accentColor={accentColor}
            />
          </View>

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, alignItems: "center" }} style={{ flexGrow: 0 }}>
            {mode !== "wide" ? (
              <Select
                theme={theme}
                compact
                label={t("filter.project")}
                value={projectKey ?? ""}
                options={projectOptions}
                highlighted={Boolean(projectKey)}
                accentColor={accentColor}
                onChange={(value) => changeProject(value || null)}
              />
            ) : null}
            <Select theme={theme} compact label={t("filter.state")} value={filters.state} options={stateOptions} highlighted={filters.state !== "all"} accentColor={accentColor} onChange={(state) => changeFilters({ state })} />
            <Select theme={theme} compact label={t("filter.health")} value={filters.health} options={healthOptions} highlighted={filters.health !== "all"} accentColor={accentColor} onChange={(health) => changeFilters({ health })} />
            <Select theme={theme} compact label={t("filter.origin")} value={filters.origin} options={originOptions} highlighted={filters.origin !== "all"} accentColor={accentColor} onChange={(origin) => changeFilters({ origin })} />
            <Select theme={theme} compact label={t("filter.sort")} value={filters.sort} options={sortOptions} accentColor={accentColor} onChange={(sort) => changeFilters({ sort })} />
            <Button
              theme={theme}
              compact
              iconOnly
              icon={filters.direction === "desc" ? "ArrowDownWideNarrow" : "ArrowUpNarrowWide"}
              label={filters.direction === "desc" ? t("filter.descending") : t("filter.ascending")}
              onPress={() => changeFilters({ direction: filters.direction === "desc" ? "asc" : "desc" })}
            />
            <Select theme={theme} compact label={t("filter.perPage")} value={String(filters.pageSize)} options={pageSizeOptions} accentColor={accentColor} onChange={(value) => changeFilters({ pageSize: Number(value) })} />
            {(stats?.shells ?? 0) > 0 || filters.includeShells ? (
              <Button
                theme={theme}
                compact
                variant={filters.includeShells ? "primary" : "secondary"}
                icon="PackageOpen"
                label={t("filter.shells", { count: stats?.shells ?? 0 })}
                onPress={() => changeFilters({ includeShells: !filters.includeShells })}
              />
            ) : null}
            {hasActiveFilters ? <Button theme={theme} compact variant="ghost" icon="X" label={t("filter.reset")} onPress={resetFilters} /> : null}
          </ScrollView>
        </View>
      ) : null}

      {offline && data ? (
        <View style={{ paddingHorizontal: px, paddingTop: 10, paddingBottom: tab === "sessions" ? 10 : 0 }}>
          <Banner theme={theme} tone="warning" text={t("status.offline")} />
        </View>
      ) : null}
      {tab === "sessions" && list.isError ? (
        <View style={{ paddingHorizontal: px, paddingVertical: 8 }}>
          <Banner theme={theme} tone="danger" text={t("status.error", { message: errorText(list.error) })} action={<Button theme={theme} compact label={t("status.retry")} onPress={() => void list.refetch()} />} />
        </View>
      ) : null}
      {tab === "sessions" && data?.warnings.length ? (
        <View style={{ paddingHorizontal: px, paddingVertical: 8 }}>
          <Banner
            theme={theme}
            tone="warning"
            text={data.warnings
              .slice(0, 3)
              .map((warning) => t(`warning.${warning.code}`, { path: warning.path }))
              .join("\n")}
          />
        </View>
      ) : null}
    </View>
  );

  const openAgent = useMemo(() => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined), [navigation]);
  const detail = (
    <DetailPane
      theme={theme}
      hostId={host.id}
      sessionKey={activeKey}
      active={tab === "sessions"}
      onDelete={deleteSingle}
      onDeleteMany={requestDelete}
      onOpenSession={open}
      onOpenUsage={openUsageForSession}
      openAgent={openAgent}
    />
  );
  const providerTotal = filters.provider === "all" ? (stats?.sessions ?? 0) : (stats?.byProvider[filters.provider] ?? 0);
  const sessionListKey = `${host.id}:${filters.provider}:${projectKey ?? ""}:${filters.state}:${filters.health}:${filters.origin}:${filters.includeShells ? 1 : 0}:${filters.sort}:${filters.direction}:${page}:${search}`;

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {header}
      {tab === "paseoAgents" ? (
        <PaseoAgentsView
          theme={theme}
          hostId={host.id}
          compact={mode === "compact"}
          openAgent={openAgent}
          onOpenSession={openSessionFromUsage}
        />
      ) : tab === "usage" ? (
        <UsageView
          theme={theme}
          hostId={host.id}
          mode={mode}
          sessionFilterKey={usageSessionKey}
          sessionFilterTitle={usageSessionTitle}
          sessionFilterProvider={usageSessionProvider}
          onClearSessionFilter={clearUsageSession}
          onOpenSession={openSessionFromUsage}
        />
      ) : tab === "extensions" ? (
        <ExtensionsView theme={theme} hostId={host.id} mode={mode} extraWide={extraWide} initialKind={paramKind} />
      ) : tab === "trash" ? (
        <TrashView theme={theme} hostId={host.id} compact={mode === "compact"} />
      ) : list.isPending && !data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0, minWidth: 0 }}>
          {mode !== "compact" ? (
            <ProjectNav theme={theme} width={wide ? (extraWide ? 248 : 216) : 204} projects={projects} total={providerTotal} active={projectKey} onSelect={changeProject} />
          ) : null}
          <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
            <SessionList
              theme={theme}
              compact={mode === "compact"}
              listKey={sessionListKey}
              items={items}
              childrenByParent={childrenByParent}
              matchedChildKeys={matchedChildKeys}
              actionableTotal={data?.actionableTotal ?? 0}
              includeMatchedChildren={hasMatchFilter}
              allMatchingSelected={allMatchingSelected}
              selectionCap={selectionCap}
              stale={listStale}
              total={data?.total ?? 0}
              page={data?.page ?? page}
              pageSize={data?.pageSize ?? filters.pageSize}
              selected={selected}
              activeKey={activeKey}
              showProject={!projectKey}
              emptyHost={Boolean(data && data.stats.sessions === 0)}
              onToggle={toggle}
              onTogglePage={togglePage}
              onSelectAllMatching={handleSelectAllMatching}
              selectingAll={matchingKeys.isPending}
              onClearSelection={clearSelection}
              onDeleteSelected={deleteSelected}
              onOpen={open}
              onPage={setPage}
            />
          </View>
          {wide ? (
            <View style={{ width: extraWide ? 480 : 416, flexShrink: 0, minWidth: 0, overflow: "hidden", borderLeftWidth: 1, borderLeftColor: c.border, backgroundColor: c.surface0 }}>
              <ScrollView style={{ flex: 1 }}>{detail}</ScrollView>
            </View>
          ) : null}
        </View>
      )}
      {tab === "sessions" && !wide ? (
        <Modal title={t("detail.title")} open={Boolean(activeKey)} onOpenChange={(value) => (value ? undefined : setActiveKey(null))}>
          <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>{detail}</Modal.Content>
        </Modal>
      ) : null}
      <DeleteDialog theme={theme} hostId={host.id} keys={deleteKeys} onClose={closeDeleteDialog} onDeleted={onDeleted} />
    </View>
  );
}

function HostChip({ theme, label, status, statusLabel }: { theme: PluginTheme; label: string; status?: string; statusLabel: string }) {
  const c = theme.colors;
  const dot = status === "online" ? c.statusSuccess : status === "connecting" || status === "idle" ? c.statusWarning : status ? c.statusDanger : c.foregroundMuted;
  return (
    <View
      accessible
      accessibilityLabel={statusLabel ? `${label}, ${statusLabel}` : label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        maxWidth: 240,
      }}
    >
      <Icon name="Server" size={12} color={c.foregroundMuted} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600", fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
        {label}
      </Text>
      {status ? <View style={{ width: 6, height: 6, borderRadius: 2, backgroundColor: dot }} /> : null}
      {statusLabel && status !== "online" ? <Text style={{ color: c.foregroundMuted, fontSize: 10.5 }}>{statusLabel}</Text> : null}
    </View>
  );
}

function Tabs({
  theme,
  tab,
  onTab,
  sessionsLabel,
  agentsLabel,
  archivedAgentsCount,
  usageLabel,
  extensionsLabel,
  trashLabel,
}: {
  theme: PluginTheme;
  tab: MainTab;
  onTab(tab: MainTab): void;
  sessionsLabel: string;
  agentsLabel: string;
  archivedAgentsCount: number;
  usageLabel: string;
  extensionsLabel: string;
  trashLabel: string;
}) {
  const c = theme.colors;
  const item = (value: MainTab, label: string, icon: string, badgeCount?: number) => (
    <Pressable
      key={value}
      accessibilityRole="tab"
      accessibilityState={{ selected: tab === value }}
      accessibilityLabel={badgeCount && badgeCount > 0 ? `${label} (${badgeCount})` : label}
      onPress={() => onTab(value)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 4,
        backgroundColor: tab === value ? c.surface2 : "transparent",
        borderWidth: 1,
        borderColor: tab === value ? c.border : "transparent",
      }}
    >
      <Icon name={icon} size={13} color={tab === value ? c.foreground : c.foregroundMuted} />
      <Text style={{ color: tab === value ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{label}</Text>
      {badgeCount && badgeCount > 0 ? (
        <View
          style={{
            paddingHorizontal: 5,
            paddingVertical: 0.5,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface0,
          }}
        >
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: 10,
              fontWeight: "700",
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
            }}
          >
            {badgeCount}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 2, borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, gap: 2 }}>
      {item("sessions", sessionsLabel, "MessagesSquare")}
      {item("paseoAgents", agentsLabel, "Bot", archivedAgentsCount)}
      {item("usage", usageLabel, "BarChart3")}
      {item("extensions", extensionsLabel, "Blocks")}
      {item("trash", trashLabel, "Trash2")}
    </View>
  );
}

const ProjectNav = memo(function ProjectNav({
  theme,
  width,
  projects,
  total,
  active,
  onSelect,
}: {
  theme: PluginTheme;
  width: number;
  projects: ProjectSummary[];
  total: number;
  active: string | null;
  onSelect(key: string | null): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const row = (key: string | null, title: string, subtitle: string | null, count: string, providers?: ProjectSummary["providers"]) => {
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
          <Text style={{ color: selected ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>{count}</Text>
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
        <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.7, textTransform: "uppercase" }}>{t("projects.title")}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{projects.length}</Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 6, gap: 2 }}>
        {row(null, t("projects.all"), null, String(total))}
        {projects.map((project) =>
          row(
            project.key,
            baseName(project.path),
            project.path,
            project.matching === project.sessions ? String(project.sessions) : t("projects.count", { matching: project.matching, total: project.sessions }),
            project.providers,
          ),
        )}
      </ScrollView>
    </View>
  );
});

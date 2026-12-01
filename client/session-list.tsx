import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { formatBytes } from "../shared/format";
import type { SessionSummary } from "../shared/schema";
import { formatAge, formatCompactCount, formatPercentValue } from "./format";
import { messages } from "./messages";
import { ChildSessionBranch, RoleChip, SubSessionToggle, relationBadgeKey, relationIcon } from "./session-tree";
import { Badge, Button, Checkbox, ProviderTag, providerBrandColor, type Tone } from "./ui";

export interface SessionBadge {
  key: string;
  label: string;
  tone: Tone;
  icon?: string;
}

export function buildSessionBadges(session: SessionSummary, t: (key: string) => string): SessionBadge[] {
  const badges: SessionBadge[] = [];
  if (session.state === "running") badges.push({ key: "running", label: t("badge.running"), tone: "success", icon: "Activity" });
  else if (session.state === "recent") badges.push({ key: "recent", label: t("badge.recent"), tone: "warning", icon: "Activity" });
  if (session.relation) {
    badges.push({
      key: `relation-${session.relation}`,
      label: t(relationBadgeKey(session.relation)),
      tone: session.relation === "swarm" ? "accent" : "neutral",
      icon: relationIcon(session.relation),
    });
  }
  if (!session.parentKey && session.parentSessionId) {
    badges.push({ key: "orphan", label: t("badge.orphan"), tone: "warning", icon: "Unlink" });
  }
  if (session.health === "damaged") badges.push({ key: "damaged", label: t("badge.damaged"), tone: "danger", icon: "TriangleAlert" });
  if (session.isShell) badges.push({ key: "shell", label: t("badge.shell"), tone: "warning", icon: "PackageOpen" });
  else if (session.health === "empty") badges.push({ key: "empty", label: t("badge.empty"), tone: "neutral" });
  if (session.duplicateId) badges.push({ key: "duplicate", label: t("badge.duplicate"), tone: "warning", icon: "Copy" });
  if (session.paseo) badges.push({ key: "paseo", label: session.paseo.archived ? t("badge.archived") : t("badge.paseo"), tone: "accent" });
  return badges;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

interface RowProps {
  theme: PluginTheme;
  session: SessionSummary;
  selected: boolean;
  active: boolean;
  compact: boolean;
  showProject: boolean;
  hasChildren: boolean;
  expanded: boolean;
  hasMatchedChild: boolean;
  childrenByParent: Readonly<Record<string, readonly SessionSummary[]>>;
  expandedKeys: ReadonlySet<string>;
  matchedChildKeys: ReadonlySet<string>;
  matchedAncestors: ReadonlySet<string>;
  selectedSet: ReadonlySet<string>;
  activeKey: string | null;
  onToggle(key: string): void;
  onToggleExpand(key: string): void;
  onOpen(key: string): void;
}

const SessionRow = memo(function SessionRow({
  theme,
  session,
  selected,
  active,
  compact,
  showProject,
  hasChildren,
  expanded,
  hasMatchedChild,
  childrenByParent,
  expandedKeys,
  matchedChildKeys,
  matchedAncestors,
  selectedSet,
  activeKey,
  onToggle,
  onToggleExpand,
  onOpen,
}: RowProps) {
  const { t, locale } = useTranslation(messages);
  const badges = useMemo(() => buildSessionBadges(session, (key) => t(key as never)), [session, t]);
  const c = theme.colors;
  const brand = providerBrandColor(session.provider);
  const title = session.title || t("list.untitled");
  const messagesCount = session.userMessages + session.assistantMessages;
  const tele = session.telemetry;
  const ctxPct = tele?.contextUsedPercent ?? null;
  const ctxTone: Tone = ctxPct != null && ctxPct >= 90 ? "danger" : ctxPct != null && ctxPct >= 75 ? "warning" : "neutral";
  return (
    <View style={{ minWidth: 0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingHorizontal: compact ? 10 : 14,
          paddingVertical: 11,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: active ? c.surface2 : selected ? c.surface1 : "transparent",
          borderLeftWidth: 2.5,
          borderLeftColor: active ? brand : selected ? c.border : "transparent",
          minWidth: 0,
        }}
      >
        <View style={{ paddingTop: 3, flexShrink: 0 }}>
          <Checkbox theme={theme} checked={selected} label={t("list.select", { title })} onToggle={() => onToggle(session.key)} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityState={{ selected: active }}
            onPress={() => onOpen(session.key)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, gap: 5, opacity: pressed ? 0.78 : 1 })}
          >
            {/* Row 1: Provider brand emblem + optional orphan role + Title + Relative age */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
              <ProviderTag theme={theme} provider={session.provider} />
              {session.agentRole ? <RoleChip theme={theme} role={session.agentRole} relation={session.relation} accentColor={brand} /> : null}
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foreground, fontSize: 13.5, fontWeight: "600" }}>
                {title}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                {formatAge(session.updatedAt, locale)}
              </Text>
            </View>

            {/* Row 2: Search snippet or first prompt */}
            {session.snippet ? (
              <View style={{ borderLeftWidth: 2, borderLeftColor: c.accent, paddingLeft: 8, minWidth: 0 }}>
                <Text numberOfLines={2} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  {session.snippet}
                </Text>
              </View>
            ) : session.firstPrompt && session.firstPrompt !== session.title ? (
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
                {session.firstPrompt}
              </Text>
            ) : null}

            {/* Row 3: Structured technical metadata + status badges */}
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
              {showProject && session.cwd ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: compact ? 150 : 210, minWidth: 0, overflow: "hidden" }}>
                  <Icon name="Folder" size={11} color={c.foregroundMuted} />
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                    {baseName(session.cwd)}
                  </Text>
                </View>
              ) : null}
              {session.gitBranch ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: 140, minWidth: 0, overflow: "hidden" }}>
                  <Icon name="GitBranch" size={11} color={c.foregroundMuted} />
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                    {session.gitBranch}
                  </Text>
                </View>
              ) : null}
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontVariant: ["tabular-nums"] }}>{t("list.messages", { count: messagesCount })}</Text>
              {!hasChildren && session.subagentCount ? (
                <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontVariant: ["tabular-nums"] }}>{t("list.subagents", { count: session.subagentCount })}</Text>
              ) : null}
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{formatBytes(session.bytes)}</Text>
              {tele?.latestModel ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: 150, minWidth: 0, overflow: "hidden" }}>
                  <Icon name="Cpu" size={11} color={c.foregroundMuted} />
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                    {tele.latestModel}
                  </Text>
                </View>
              ) : null}
              {ctxPct != null ? (
                <Badge theme={theme} label={formatPercentValue(ctxPct, 0)} tone={ctxTone} icon="Gauge" />
              ) : null}
              {tele?.totalTokens != null && tele.totalTokens > 0 ? (
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {formatCompactCount(tele.totalTokens, locale)}
                </Text>
              ) : null}
              {tele && tele.compactionCount > 0 ? (
                <Badge theme={theme} label={t("ctx.compactedShort", { count: tele.compactionCount })} tone="warning" />
              ) : null}
              {badges.map((badge) => (
                <Badge key={badge.key} theme={theme} label={badge.label} tone={badge.tone} icon={badge.icon} />
              ))}
            </View>
          </Pressable>

          {hasChildren ? (
            <SubSessionToggle
              theme={theme}
              count={session.childCount}
              activeCount={session.activeChildCount}
              expanded={expanded}
              hasMatchedChild={hasMatchedChild}
              accentColor={brand}
              onToggle={() => onToggleExpand(session.key)}
            />
          ) : null}
        </View>
      </View>

      {hasChildren && expanded ? (
        <ChildSessionBranch
          theme={theme}
          parentKey={session.key}
          depth={1}
          compact={compact}
          childrenByParent={childrenByParent}
          expandedKeys={expandedKeys}
          matchedChildKeys={matchedChildKeys}
          matchedAncestors={matchedAncestors}
          selected={selectedSet}
          activeKey={activeKey}
          onToggleSelect={onToggle}
          onToggleExpand={onToggleExpand}
          onOpen={onOpen}
        />
      ) : null}
    </View>
  );
});

interface ListProps {
  theme: PluginTheme;
  compact: boolean;
  listKey: string;
  items: SessionSummary[];
  childrenByParent: Readonly<Record<string, readonly SessionSummary[]>>;
  matchedChildKeys: ReadonlySet<string>;
  actionableTotal: number;
  includeMatchedChildren: boolean;
  allMatchingSelected?: boolean;
  selectionCap?: { selected: number; remaining: number; total: number } | null;
  stale?: boolean;
  total: number;
  page: number;
  pageSize: number;
  selected: ReadonlySet<string>;
  activeKey: string | null;
  showProject: boolean;
  emptyHost: boolean;
  onToggle(key: string): void;
  onTogglePage(): void;
  onSelectAllMatching(): void;
  selectingAll?: boolean;
  onClearSelection(): void;
  onDeleteSelected(): void;
  onOpen(key: string): void;
  onPage(page: number): void;
}

const EMPTY_EXPAND_OVERRIDES: Readonly<Record<string, boolean>> = {};

export function collectPageActionableKeys(
  items: readonly SessionSummary[],
  childrenByParent: Readonly<Record<string, readonly SessionSummary[]>>,
  includeMatchedChildren = false,
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const collectMatchingChildren = (parentKey: string, visited: Set<string>) => {
    for (const child of childrenByParent[parentKey] ?? []) {
      if (visited.has(child.key)) continue;
      visited.add(child.key);
      if (child.directMatch !== false && !child.embedded && !seen.has(child.key)) {
        seen.add(child.key);
        keys.push(child.key);
      }
      collectMatchingChildren(child.key, visited);
    }
  };
  for (const item of items) {
    const rootMatches = item.directMatch !== false;
    if (rootMatches && !item.embedded && !seen.has(item.key)) {
      seen.add(item.key);
      keys.push(item.key);
    }
    if (includeMatchedChildren || !rootMatches) {
      collectMatchingChildren(item.key, new Set([item.key]));
    }
  }
  return keys;
}

export const SessionList = memo(function SessionList(props: ListProps) {
  const {
    theme,
    compact,
    listKey,
    items,
    childrenByParent,
    matchedChildKeys,
    actionableTotal,
    includeMatchedChildren,
    total,
    page,
    pageSize,
    selected,
    activeKey,
    showProject,
  } = props;
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const scrollRef = useRef<NativeScrollView | null>(null);
  // Scope manual expand/collapse overrides to the active filter/search/page key so new searches never stay hidden behind stale collapses.
  const [expandState, setExpandState] = useState<{ scope: string; overrides: Readonly<Record<string, boolean>> }>({
    scope: listKey,
    overrides: EMPTY_EXPAND_OVERRIDES,
  });
  const manualExpanded = expandState.scope === listKey ? expandState.overrides : EMPTY_EXPAND_OVERRIDES;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pageActionable = useMemo(
    () => collectPageActionableKeys(items, childrenByParent, includeMatchedChildren),
    [items, childrenByParent, includeMatchedChildren],
  );
  const onPage = pageActionable.filter((key) => selected.has(key)).length;
  const allOnPage = pageActionable.length > 0 && onPage === pageActionable.length;
  const stale = Boolean(props.stale);
  const canSelectAllMatching = actionableTotal > pageActionable.length && !props.allMatchingSelected;

  // Compute ancestor sets for search-matched children and the currently inspected child session.
  const { matchedAncestors, autoExpandedKeys } = useMemo(() => {
    const parentOf = new Map<string, string>();
    for (const [parentKey, children] of Object.entries(childrenByParent)) {
      for (const child of children) parentOf.set(child.key, parentKey);
    }
    const matched = new Set<string>();
    const auto = new Set<string>();
    const markAncestors = (start: string, target: Set<string>, alsoAuto: boolean) => {
      let curr = parentOf.get(start);
      let hops = 0;
      while (curr && hops < 16) {
        target.add(curr);
        if (alsoAuto) auto.add(curr);
        curr = parentOf.get(curr);
        hops += 1;
      }
    };
    for (const childKey of matchedChildKeys) markAncestors(childKey, matched, true);
    if (activeKey && parentOf.has(activeKey)) markAncestors(activeKey, auto, false);
    return { matchedAncestors: matched, autoExpandedKeys: auto };
  }, [childrenByParent, matchedChildKeys, activeKey]);

  const expandedKeys = useMemo(() => {
    const result = new Set<string>(autoExpandedKeys);
    for (const [key, isOpen] of Object.entries(manualExpanded)) {
      if (isOpen) result.add(key);
      else result.delete(key);
    }
    return result;
  }, [autoExpandedKeys, manualExpanded]);

  const toggleExpand = useCallback(
    (key: string) => {
      setExpandState((current) => {
        const base = current.scope === listKey ? current.overrides : EMPTY_EXPAND_OVERRIDES;
        const currentlyOpen = key in base ? base[key] : autoExpandedKeys.has(key);
        return { scope: listKey, overrides: { ...base, [key]: !currentlyOpen } };
      });
    },
    [autoExpandedKeys, listKey],
  );

  useEffect(() => {
    if (listKey || page >= 0) {
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }
  }, [listKey, page]);

  const pager =
    pages > 1 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button theme={theme} compact iconOnly icon="ChevronLeft" label={t("list.previous")} disabled={stale || page <= 0} onPress={() => props.onPage(page - 1)} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {t("list.page", { page: page + 1, pages })}
        </Text>
        <Button theme={theme} compact iconOnly icon="ChevronRight" label={t("list.next")} disabled={stale || page >= pages - 1} onPress={() => props.onPage(page + 1)} />
      </View>
    ) : null;

  return (
    <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
      {/* Sticky Top Action & Inline Pagination Bar (never scrolls away) */}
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
        <Checkbox theme={theme} checked={allOnPage} mixed={onPage > 0 && !allOnPage} label={t("list.selectPage")} onToggle={props.onTogglePage} disabled={stale || !pageActionable.length} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {selected.size ? t("list.selected", { count: selected.size }) : t("list.showing", { shown: items.length, total })}
        </Text>
        {canSelectAllMatching ? (
          <Button
            theme={theme}
            compact
            variant="secondary"
            label={t("list.selectAllMatching", { count: actionableTotal })}
            disabled={stale}
            busy={props.selectingAll}
            onPress={props.onSelectAllMatching}
          />
        ) : !stale && props.selectionCap ? (
          <Badge
            theme={theme}
            tone="warning"
            label={t("list.selectAllCapped", {
              selected: props.selectionCap.selected,
              remaining: props.selectionCap.remaining,
              total: props.selectionCap.total,
            })}
          />
        ) : null}
        <View style={{ flex: 1 }} />
        {selected.size ? (
          <>
            <Button theme={theme} compact label={t("list.clear")} variant="ghost" onPress={props.onClearSelection} />
            <Button theme={theme} compact label={t("list.deleteSelected")} icon="Trash2" variant="danger" onPress={props.onDeleteSelected} />
          </>
        ) : null}
        {pager}
      </View>

      {/* Scrollable Rows Only (re-keyed on scope switches to prevent stale view retention) */}
      <ScrollView key={listKey} ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
        {items.length ? (
          <View style={{ minWidth: 0 }}>
            {items.map((session) => {
              const directChildren = childrenByParent[session.key];
              const hasChildren = Boolean(directChildren && directChildren.length > 0);
              return (
                <SessionRow
                  key={`${session.provider}:${session.key}`}
                  theme={theme}
                  session={session}
                  selected={selected.has(session.key)}
                  active={session.key === activeKey}
                  compact={compact}
                  showProject={showProject}
                  hasChildren={hasChildren}
                  expanded={expandedKeys.has(session.key)}
                  hasMatchedChild={matchedAncestors.has(session.key)}
                  childrenByParent={childrenByParent}
                  expandedKeys={expandedKeys}
                  matchedChildKeys={matchedChildKeys}
                  matchedAncestors={matchedAncestors}
                  selectedSet={selected}
                  activeKey={activeKey}
                  onToggle={props.onToggle}
                  onToggleExpand={toggleExpand}
                  onOpen={props.onOpen}
                />
              );
            })}
          </View>
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 44, gap: 10 }}>
            <Icon name="Inbox" size={26} color={c.foregroundMuted} />
            <Text style={{ color: c.foregroundMuted, fontSize: 13, textAlign: "center" }}>{props.emptyHost ? t("list.emptyHost") : t("list.empty")}</Text>
          </View>
        )}
      </ScrollView>

      {/* Sticky Bottom Pagination & Quick Action Footer */}
      {pages > 1 || selected.size > 0 ? (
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {selected.size ? t("list.selected", { count: selected.size }) : t("list.showing", { shown: items.length, total })}
            </Text>
            {selected.size ? (
              <>
                <Button theme={theme} compact label={t("list.clear")} variant="ghost" onPress={props.onClearSelection} />
                <Button theme={theme} compact label={t("list.deleteSelected")} icon="Trash2" variant="danger" onPress={props.onDeleteSelected} />
              </>
            ) : null}
          </View>
          {pager}
        </View>
      ) : null}
    </View>
  );
});

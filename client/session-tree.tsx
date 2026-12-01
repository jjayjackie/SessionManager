import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatBytes } from "../shared/format";
import type { SessionRelation, SessionSummary } from "../shared/schema";
import { formatAge, formatCompactCount, formatPercentValue } from "./format";
import { messages } from "./messages";
import { Badge, Button, Checkbox, SectionHeader, providerBrandColor, type Tone } from "./ui";

export function relationIcon(relation: SessionRelation | null): string {
  if (relation === "swarm") return "Network";
  if (relation === "fork") return "GitFork";
  return "Bot";
}

export function relationBadgeKey(relation: SessionRelation): "badge.swarm" | "badge.subagent" | "badge.fork" {
  if (relation === "swarm") return "badge.swarm";
  if (relation === "fork") return "badge.fork";
  return "badge.subagent";
}

function stateDotColor(theme: PluginTheme, state: SessionSummary["state"]): string | null {
  if (state === "running") return theme.colors.statusSuccess;
  if (state === "recent") return theme.colors.statusWarning;
  return null;
}

/** Compact role/nickname chip displayed on swarm worker and subagent rows. */
export function RoleChip({
  theme,
  role,
  relation,
  accentColor,
  compact,
}: {
  theme: PluginTheme;
  role: string;
  relation: SessionRelation | null;
  accentColor?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const label = role || (relation ? t(relationBadgeKey(relation)) : "");
  if (!label) return null;
  const iconColor = accentColor ?? c.foregroundMuted;
  return (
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
        backgroundColor: c.surface2,
        maxWidth: compact ? 110 : 132,
        flexShrink: 1,
        minWidth: 0,
        overflow: "hidden",
      }}
    >
      <Icon name={relationIcon(relation)} size={10.5} color={iconColor} />
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{ color: c.foreground, fontSize: 10.5, fontWeight: "600", fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}
      >
        {label}
      </Text>
    </View>
  );
}

/**
 * Interactive expand/collapse trigger rendered as a sibling (never nested inside another Pressable)
 * below a parent session row's main body.
 */
export const SubSessionToggle = memo(function SubSessionToggle({
  theme,
  count,
  activeCount,
  expanded,
  hasMatchedChild,
  accentColor,
  onToggle,
}: {
  theme: PluginTheme;
  count: number;
  activeCount: number;
  expanded: boolean;
  hasMatchedChild: boolean;
  accentColor: string;
  onToggle(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingTop: 2 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={expanded ? t("list.collapseSubSessions") : t("list.expandSubSessions", { count })}
        onPress={onToggle}
        hitSlop={4}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: expanded || hasMatchedChild ? accentColor : c.border,
          backgroundColor: expanded ? c.surface2 : c.surface1,
          opacity: pressed ? 0.78 : 1,
          maxWidth: "100%",
          overflow: "hidden",
        })}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={expanded || hasMatchedChild ? accentColor : c.foregroundMuted} />
        <Icon name="GitBranch" size={11} color={expanded || hasMatchedChild ? accentColor : c.foregroundMuted} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ color: c.foreground, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"], flexShrink: 1, minWidth: 0 }}
        >
          {t("list.subSessions", { count })}
        </Text>
        {activeCount > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
            <View style={{ width: 5.5, height: 5.5, borderRadius: 3, backgroundColor: c.statusSuccess }} />
            <Text style={{ color: c.statusSuccess, fontSize: 10.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {t("list.subSessionsActive", { active: activeCount })}
            </Text>
          </View>
        ) : null}
        {hasMatchedChild && !expanded ? (
          <Badge theme={theme} label={t("list.matchedChild")} tone="accent" />
        ) : null}
      </Pressable>
    </View>
  );
});

interface BranchProps {
  theme: PluginTheme;
  parentKey: string;
  depth: number;
  compact: boolean;
  childrenByParent: Readonly<Record<string, readonly SessionSummary[]>>;
  expandedKeys: ReadonlySet<string>;
  matchedChildKeys: ReadonlySet<string>;
  matchedAncestors: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  activeKey: string | null;
  onToggleSelect(key: string): void;
  onToggleExpand(key: string): void;
  onOpen(key: string): void;
}

/** Recursively renders indented child / swarm / subagent rows under an expanded parent row. */
export const ChildSessionBranch = memo(function ChildSessionBranch({
  theme,
  parentKey,
  depth,
  compact,
  childrenByParent,
  expandedKeys,
  matchedChildKeys,
  matchedAncestors,
  selected,
  activeKey,
  onToggleSelect,
  onToggleExpand,
  onOpen,
}: BranchProps) {
  const children = childrenByParent[parentKey];
  if (!children || children.length === 0) return null;
  return (
    <View style={{ minWidth: 0 }}>
      {children.map((child) => (
        <ChildSessionRow
          key={`${child.provider}:${child.key}`}
          theme={theme}
          session={child}
          depth={depth}
          compact={compact}
          childrenByParent={childrenByParent}
          expandedKeys={expandedKeys}
          matchedChildKeys={matchedChildKeys}
          matchedAncestors={matchedAncestors}
          selected={selected}
          activeKey={activeKey}
          onToggleSelect={onToggleSelect}
          onToggleExpand={onToggleExpand}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
});

const ChildSessionRow = memo(function ChildSessionRow({
  theme,
  session,
  depth,
  compact,
  childrenByParent,
  expandedKeys,
  matchedChildKeys,
  matchedAncestors,
  selected,
  activeKey,
  onToggleSelect,
  onToggleExpand,
  onOpen,
}: {
  theme: PluginTheme;
  session: SessionSummary;
  depth: number;
  compact: boolean;
  childrenByParent: Readonly<Record<string, readonly SessionSummary[]>>;
  expandedKeys: ReadonlySet<string>;
  matchedChildKeys: ReadonlySet<string>;
  matchedAncestors: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  activeKey: string | null;
  onToggleSelect(key: string): void;
  onToggleExpand(key: string): void;
  onOpen(key: string): void;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const brand = providerBrandColor(session.provider);
  const isSelected = selected.has(session.key);
  const isActive = session.key === activeKey;
  const isMatched = matchedChildKeys.has(session.key);
  const title = session.title || t("list.untitled");
  const messagesCount = session.userMessages + session.assistantMessages;
  const tele = session.telemetry;
  const ctxPct = tele?.contextUsedPercent ?? null;
  const ctxTone: Tone = ctxPct != null && ctxPct >= 90 ? "danger" : ctxPct != null && ctxPct >= 75 ? "warning" : "neutral";
  const dot = stateDotColor(theme, session.state);
  const nestedChildren = childrenByParent[session.key];
  const hasNested = Boolean(nestedChildren && nestedChildren.length > 0);
  const nestedExpanded = expandedKeys.has(session.key);
  const hasNestedMatch = matchedAncestors.has(session.key);
  const indent = (compact ? 18 : 28) + Math.min(depth - 1, 3) * (compact ? 12 : 16);

  return (
    <View style={{ minWidth: 0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          paddingLeft: indent,
          paddingRight: compact ? 10 : 14,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: isActive ? c.surface2 : isSelected ? c.surface2 : c.surface1,
          borderLeftWidth: 2.5,
          borderLeftColor: isActive ? brand : isMatched ? c.accent : c.border,
          minWidth: 0,
        }}
      >
        <View style={{ paddingTop: 2, width: 18, alignItems: "center", flexShrink: 0 }}>
          {session.embedded ? (
            <Icon name="CornerDownRight" size={13} color={isActive ? brand : c.foregroundMuted} />
          ) : (
            <Checkbox theme={theme} checked={isSelected} label={t("list.select", { title })} onToggle={() => onToggleSelect(session.key)} />
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityState={{ selected: isActive }}
            onPress={() => onOpen(session.key)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, gap: 4, opacity: pressed ? 0.78 : 1 })}
          >
            {compact || depth >= 2 ? (
              <View style={{ gap: 3, minWidth: 0 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <RoleChip theme={theme} role={session.agentRole} relation={session.relation} accentColor={brand} compact={compact} />
                  <View style={{ flex: 1 }} />
                  {dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot, flexShrink: 0 }} /> : null}
                  <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                    {formatAge(session.updatedAt, locale)}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ minWidth: 0, color: c.foreground, fontSize: 12.5, fontWeight: isActive ? "700" : "500" }}
                >
                  {title}
                </Text>
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                <RoleChip theme={theme} role={session.agentRole} relation={session.relation} accentColor={brand} />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ flex: 1, minWidth: 72, flexShrink: 1, color: c.foreground, fontSize: 12.5, fontWeight: isActive ? "700" : "500" }}
                >
                  {title}
                </Text>
                {dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot, flexShrink: 0 }} /> : null}
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                  {formatAge(session.updatedAt, locale)}
                </Text>
              </View>
            )}

            {session.snippet ? (
              <View style={{ borderLeftWidth: 2, borderLeftColor: c.accent, paddingLeft: 7, minWidth: 0 }}>
                <Text numberOfLines={2} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 11.5 }}>
                  {session.snippet}
                </Text>
              </View>
            ) : null}

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7, minWidth: 0 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {t("list.messages", { count: messagesCount })}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {formatBytes(session.bytes)}
              </Text>
              {tele?.latestModel ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: 145, minWidth: 0, overflow: "hidden" }}>
                  <Icon name="Cpu" size={10.5} color={c.foregroundMuted} />
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", flexShrink: 1, minWidth: 0 }}>
                    {tele.latestModel}
                  </Text>
                </View>
              ) : null}
              {ctxPct != null ? <Badge theme={theme} label={formatPercentValue(ctxPct, 0)} tone={ctxTone} icon="Gauge" /> : null}
              {tele?.totalTokens != null && tele.totalTokens > 0 ? (
                <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {formatCompactCount(tele.totalTokens, locale)}
                </Text>
              ) : null}
              {session.state === "running" ? <Badge theme={theme} label={t("badge.running")} tone="success" icon="Activity" /> : null}
              {session.health === "damaged" ? <Badge theme={theme} label={t("badge.damaged")} tone="danger" icon="TriangleAlert" /> : null}
              {session.health === "empty" && !session.isShell ? <Badge theme={theme} label={t("badge.empty")} tone="neutral" /> : null}
              {isMatched ? <Badge theme={theme} label={t("list.matchedChild")} tone="accent" /> : null}
            </View>
          </Pressable>

          {hasNested ? (
            <SubSessionToggle
              theme={theme}
              count={session.childCount}
              activeCount={session.activeChildCount}
              expanded={nestedExpanded}
              hasMatchedChild={hasNestedMatch}
              accentColor={brand}
              onToggle={() => onToggleExpand(session.key)}
            />
          ) : null}
        </View>
      </View>

      {hasNested && nestedExpanded ? (
        <ChildSessionBranch
          theme={theme}
          parentKey={session.key}
          depth={depth + 1}
          compact={compact}
          childrenByParent={childrenByParent}
          expandedKeys={expandedKeys}
          matchedChildKeys={matchedChildKeys}
          matchedAncestors={matchedAncestors}
          selected={selected}
          activeKey={activeKey}
          onToggleSelect={onToggleSelect}
          onToggleExpand={onToggleExpand}
          onOpen={onOpen}
        />
      ) : null}
    </View>
  );
});

/** Clickable parent breadcrumb shown in DetailPane when inspecting a child or orphan sub-session. */
export function DetailParentBanner({
  theme,
  parent,
  parentSessionId,
  onOpenSession,
}: {
  theme: PluginTheme;
  parent: SessionSummary | null;
  parentSessionId: string | null;
  onOpenSession(key: string): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  if (!parent && !parentSessionId) return null;
  if (!parent) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        <Icon name="Unlink" size={13} color={c.foregroundMuted} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, color: c.foregroundMuted, fontSize: 11.5 }}>
          {t("detail.parentMissing", { id: parentSessionId ?? "" })}
        </Text>
      </View>
    );
  }
  const brand = providerBrandColor(parent.provider);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${t("detail.parentSession")}: ${parent.title || t("list.untitled")}`}
      onPress={() => onOpenSession(parent.key)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: c.border,
        borderLeftWidth: 2.5,
        borderLeftColor: brand,
        backgroundColor: pressed ? c.surface2 : c.surface1,
        minWidth: 0,
        overflow: "hidden",
      })}
    >
      <Icon name="CornerLeftUp" size={13} color={brand} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.4, textTransform: "uppercase" }}>
          {t("detail.parentSession")}
        </Text>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>
          {parent.title || t("list.untitled")}
        </Text>
      </View>
      <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
    </Pressable>
  );
}

const INITIAL_VISIBLE_CHILDREN = 4;

/** Interactive "Sub-sessions & Swarm Workers" section inside DetailPane for parent sessions. */
export function DetailSubSessionsCard({
  theme,
  childrenList,
  locale,
  onOpenSession,
}: {
  theme: PluginTheme;
  childrenList: readonly SessionSummary[];
  locale: string;
  onOpenSession(key: string): void;
}) {
  const { t } = useTranslation(messages);
  const [showAll, setShowAll] = useState(false);
  const c = theme.colors;
  const visible = useMemo(
    () => (showAll ? childrenList : childrenList.slice(0, INITIAL_VISIBLE_CHILDREN)),
    [childrenList, showAll],
  );
  if (childrenList.length === 0) return null;

  return (
    <View style={{ gap: 6, minWidth: 0 }}>
      <SectionHeader theme={theme} title={t("detail.subSessionsTitle")} right={String(childrenList.length)} />
      <View style={{ borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden", minWidth: 0 }}>
        {visible.map((child, index) => {
          const brand = providerBrandColor(child.provider);
          const dot = stateDotColor(theme, child.state);
          const title = child.title || t("list.untitled");
          const msgCount = child.userMessages + child.assistantMessages;
          const tele = child.telemetry;
          const ctxPct = tele?.contextUsedPercent ?? null;
          return (
            <Pressable
              key={child.key}
              accessibilityRole="button"
              accessibilityLabel={title}
              onPress={() => onOpenSession(child.key)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderBottomWidth: index === visible.length - 1 ? 0 : 1,
                borderBottomColor: c.border,
                backgroundColor: pressed ? c.surface2 : "transparent",
                minWidth: 0,
              })}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <RoleChip theme={theme} role={child.agentRole} relation={child.relation} accentColor={brand} />
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foreground, fontSize: 12, fontWeight: "600" }}>
                    {title}
                  </Text>
                  {dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot, flexShrink: 0 }} /> : null}
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7, minWidth: 0 }}>
                  <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontVariant: ["tabular-nums"] }}>
                    {t("list.messages", { count: msgCount })}
                  </Text>
                  <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {formatBytes(child.bytes)}
                  </Text>
                  {tele?.latestModel ? (
                    <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", maxWidth: 130, flexShrink: 1 }}>
                      {tele.latestModel}
                    </Text>
                  ) : null}
                  {ctxPct != null ? (
                    <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                      {formatPercentValue(ctxPct, 0)}
                    </Text>
                  ) : null}
                  {child.childCount > 0 ? (
                    <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontVariant: ["tabular-nums"] }}>
                      {t("list.subSessions", { count: child.childCount })}
                    </Text>
                  ) : null}
                  <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {formatAge(child.updatedAt, locale)}
                  </Text>
                </View>
              </View>
              <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
            </Pressable>
          );
        })}
      </View>
      {childrenList.length > INITIAL_VISIBLE_CHILDREN ? (
        <Button
          theme={theme}
          compact
          variant="ghost"
          icon={showAll ? "ChevronUp" : "ChevronDown"}
          label={showAll ? t("detail.showFewerSubSessions") : t("detail.showAllSubSessions", { count: childrenList.length })}
          onPress={() => setShowAll((current) => !current)}
          style={{ alignSelf: "flex-start" }}
        />
      ) : null}
    </View>
  );
}

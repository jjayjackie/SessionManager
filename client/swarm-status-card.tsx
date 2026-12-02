import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  SwarmMember,
  SwarmMemberState,
  SwarmPost,
  SwarmStatusOutput,
} from "../shared/swarm-schema";
import { formatAge } from "./format";
import { messages } from "./messages";
import { Badge, Button, Divider, ProviderLogo, providerBrandColor, type Tone } from "./ui";
import { withAlpha } from "./web";

export interface SwarmStatusCardProps {
  theme: PluginTheme;
  swarm: SwarmStatusOutput | null;
  locale: string;
  compact?: boolean;
  hideHeader?: boolean;
  onInspectSession?: (sessionKey: string) => void;
}

const STATE_ORDER: Record<SwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
};

function stateTone(state: SwarmMemberState): Tone {
  switch (state) {
    case "working":
      return "success";
    case "stopped":
      return "warning";
    case "waiting":
    case "killed":
    default:
      return "neutral";
  }
}

function stateDotColor(theme: PluginTheme, state: SwarmMemberState): string {
  const c = theme.colors;
  switch (state) {
    case "working":
      return c.statusSuccess;
    case "stopped":
      return c.statusWarning;
    case "killed":
      return c.border;
    case "waiting":
    default:
      return c.foregroundMuted;
  }
}

function stateIcon(state: SwarmMemberState): string {
  switch (state) {
    case "working":
      return "Zap";
    case "waiting":
      return "Clock";
    case "stopped":
      return "Pause";
    case "killed":
      return "CircleSlash";
  }
}

function sortMembers(members: readonly SwarmMember[]): SwarmMember[] {
  return [...members].sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    const stateDiff = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (stateDiff !== 0) return stateDiff;
    return a.name.localeCompare(b.name);
  });
}

function compactModelName(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
}

export const SwarmStatusCard = memo(function SwarmStatusCard({
  theme,
  swarm,
  locale,
  compact = false,
  hideHeader = false,
  onInspectSession,
}: SwarmStatusCardProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const agyAccent = providerBrandColor("antigravity");
  const [boardOpen, setBoardOpen] = useState(true);
  const [showAllPosts, setShowAllPosts] = useState(false);
  const [expandedPostSeqs, setExpandedPostSeqs] = useState<ReadonlySet<number>>(new Set());

  const { memberByName, sortedMembers, threadGroups, unthreadedMembers } = useMemo(() => {
    const rawMembers = swarm?.members ?? [];
    const byName = new Map<string, SwarmMember>();
    for (const member of rawMembers) {
      byName.set(member.name, member);
    }
    const sorted = sortMembers(rawMembers);
    const threads = swarm?.plan?.threads ?? [];
    if (threads.length === 0) {
      return {
        memberByName: byName,
        sortedMembers: sorted,
        threadGroups: [] as Array<{ id: string; title: string; goal: string; members: SwarmMember[] }>,
        unthreadedMembers: sorted,
      };
    }
    const assigned = new Set<string>();
    const groups: Array<{ id: string; title: string; goal: string; members: SwarmMember[] }> = [];
    for (const thread of threads) {
      const members: SwarmMember[] = [];
      for (const taskName of thread.tasks) {
        const match = byName.get(taskName);
        if (match && !assigned.has(match.name)) {
          assigned.add(match.name);
          members.push(match);
        }
      }
      if (members.length > 0 || thread.title) {
        groups.push({
          id: thread.id,
          title: thread.title,
          goal: thread.goal,
          members: sortMembers(members),
        });
      }
    }
    const remaining = sorted.filter((member) => !assigned.has(member.name));
    return {
      memberByName: byName,
      sortedMembers: sorted,
      threadGroups: groups,
      unthreadedMembers: remaining,
    };
  }, [swarm]);

  const newestPosts = useMemo(() => {
    if (!swarm || swarm.recentPosts.length === 0) return [];
    return [...swarm.recentPosts].reverse();
  }, [swarm]);

  const togglePostExpand = (seq: number) => {
    setExpandedPostSeqs((current) => {
      const next = new Set(current);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  if (!swarm || !swarm.active) {
    return (
      <View
        style={{
          padding: compact ? 18 : 22,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: withAlpha(c.border, 0.85),
          backgroundColor: c.surface1,
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="Users" size={compact ? 18 : 20} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: compact ? 12 : 12.5, textAlign: "center", lineHeight: 18 }}>
          {t("swarm.inactive")}
        </Text>
      </View>
    );
  }

  const cardPad = compact ? 12 : 14;
  const cardGap = compact ? 10 : 12;
  const cardBorder = withAlpha(c.border, 0.85);
  const hairline = withAlpha(c.border, 0.65);
  const collapsedPostLimit = compact ? 4 : 8;
  const visiblePosts = showAllPosts ? newestPosts : newestPosts.slice(0, collapsedPostLimit);
  const tasksMap = swarm.plan?.tasks ?? {};

  const countItems: Array<{ state: SwarmMemberState; count: number; color: string }> = [
    { state: "working", count: swarm.counts.working, color: c.statusSuccess },
    { state: "waiting", count: swarm.counts.waiting, color: c.foregroundMuted },
    { state: "stopped", count: swarm.counts.stopped, color: c.statusWarning },
    { state: "killed", count: swarm.counts.killed, color: c.border },
  ];

  const renderMember = (member: SwarmMember) => (
    <SwarmMemberRow
      key={member.name}
      theme={theme}
      member={member}
      taskText={member.task ?? tasksMap[member.name] ?? null}
      isViewer={Boolean(swarm.viewerMemberName && swarm.viewerMemberName === member.name)}
      agyAccent={agyAccent}
      locale={locale}
      compact={compact}
      onInspectSession={onInspectSession}
    />
  );

  return (
    <View style={{ gap: compact ? 10 : 12 }}>
      {/* Header & Goal + Status Counts */}
      <View
        style={{
          borderRadius: 10,
          borderWidth: 1,
          borderColor: cardBorder,
          backgroundColor: c.surface1,
          padding: cardPad,
          gap: cardGap,
        }}
      >
        {!hideHeader ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
              <ProviderLogo provider="antigravity" size={14} />
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{ color: c.foreground, fontSize: compact ? 12.5 : 13.5, fontWeight: "700", flexShrink: 1, minWidth: 0 }}
              >
                {swarm.title || t("swarm.title")}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <Badge
                theme={theme}
                label={t("swarm.headSeq", {
                  seq: swarm.headSeqUnknown || swarm.headSeq == null ? "—" : swarm.headSeq,
                })}
                tone={swarm.headSeqUnknown || swarm.headSeq == null ? "neutral" : "accent"}
                icon="Activity"
              />
            </View>
          </View>
        ) : null}

        {swarm.plan?.goal ? (
          <View
            style={{
              paddingHorizontal: 11,
              paddingVertical: compact ? 8 : 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: withAlpha(agyAccent, 0.24),
              borderLeftWidth: 3,
              borderLeftColor: agyAccent,
              backgroundColor: withAlpha(agyAccent, 0.08),
              gap: 3,
            }}
          >
            <Text style={{ color: agyAccent, fontSize: 9.5, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
              {t("swarm.goalLabel")}
            </Text>
            {swarm.plan.goal.title ? (
              <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "700", lineHeight: 17 }}>
                {swarm.plan.goal.title}
              </Text>
            ) : null}
            {swarm.plan.goal.line ? (
              <Text
                numberOfLines={compact ? 3 : undefined}
                style={{ color: c.foregroundMuted, fontSize: compact ? 11.5 : 12, lineHeight: 17 }}
              >
                {swarm.plan.goal.line}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Compact Live Member State Count Strip */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: compact ? 8 : 10,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: hairline,
            backgroundColor: c.surface0,
          }}
        >
          {countItems.map((item) => (
            <View key={item.state} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: item.color,
                  borderWidth: item.state === "killed" ? 1 : 0,
                  borderColor: c.foregroundMuted,
                }}
              />
              <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{t(`swarm.state.${item.state}`)}</Text>
              <Text
                style={{
                  color: item.count > 0 && item.state === "working" ? c.statusSuccess : item.count > 0 && item.state === "stopped" ? c.statusWarning : c.foreground,
                  fontSize: 11.5,
                  fontWeight: "700",
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {item.count}
              </Text>
            </View>
          ))}
        </View>
      </View>

      {/* Member Roster (grouped by plan threads when present) */}
      <View
        style={{
          borderRadius: 10,
          borderWidth: 1,
          borderColor: cardBorder,
          backgroundColor: c.surface1,
          padding: cardPad,
          gap: cardGap,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Users" size={13} color={agyAccent} />
            <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600" }}>
              {t("swarm.rosterTitle")}
            </Text>
          </View>
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {sortedMembers.length}
          </Text>
        </View>

        {threadGroups.length > 0 ? (
          <View style={{ gap: compact ? 8 : 10 }}>
            {unthreadedMembers.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
                  {t("swarm.unassignedGroup")}
                </Text>
                <View style={{ gap: 6 }}>{unthreadedMembers.map(renderMember)}</View>
              </View>
            ) : null}

            {threadGroups.map((group) => (
              <View
                key={group.id}
                style={{
                  gap: 6,
                  paddingTop: 7,
                  borderTopWidth: 1,
                  borderTopColor: hairline,
                }}
              >
                <View style={{ gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 11.5, fontWeight: "700", flex: 1, minWidth: 0 }}>
                      {group.title}
                    </Text>
                    <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                      {group.members.length}
                    </Text>
                  </View>
                  {group.goal ? (
                    <Text numberOfLines={compact ? 1 : 2} style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
                      {group.goal}
                    </Text>
                  ) : null}
                </View>
                <View style={{ gap: 6 }}>{group.members.map(renderMember)}</View>
              </View>
            ))}
          </View>
        ) : (
          <View style={{ gap: 6 }}>{sortedMembers.map(renderMember)}</View>
        )}
      </View>

      {/* Collapsible Recent Board Posts */}
      <View
        style={{
          borderRadius: 10,
          borderWidth: 1,
          borderColor: cardBorder,
          backgroundColor: c.surface1,
          padding: cardPad,
          gap: cardGap,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: boardOpen }}
          onPress={() => setBoardOpen((open) => !open)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            opacity: pressed ? 0.75 : 1,
          })}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="MessageSquare" size={13} color={agyAccent} />
            <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600" }}>
              {t("swarm.boardTitle")}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {newestPosts.length}
            </Text>
            <Icon name={boardOpen ? "ChevronUp" : "ChevronDown"} size={14} color={c.foregroundMuted} />
          </View>
        </Pressable>

        {boardOpen ? (
          newestPosts.length === 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>
              {swarm.headSeqUnknown ? t("swarm.boardOversized") : t("swarm.boardEmpty")}
            </Text>
          ) : (
            <View style={{ gap: 0 }}>
              <Divider theme={theme} />
              {visiblePosts.map((post, idx) => (
                <SwarmBoardPostRow
                  key={post.seq}
                  theme={theme}
                  post={post}
                  isViewer={Boolean(swarm.viewerMemberName && post.agent === swarm.viewerMemberName)}
                  memberRole={memberByName.get(post.agent)?.role ?? null}
                  agyAccent={agyAccent}
                  compact={compact}
                  expanded={expandedPostSeqs.has(post.seq)}
                  isLast={idx === visiblePosts.length - 1}
                  onToggleExpand={togglePostExpand}
                />
              ))}
              {newestPosts.length > collapsedPostLimit ? (
                <View style={{ paddingTop: 6 }}>
                  <Button
                    theme={theme}
                    compact
                    variant="ghost"
                    icon={showAllPosts ? "ChevronUp" : "ChevronDown"}
                    label={showAllPosts ? t("swarm.showFewerPosts") : t("swarm.showMorePosts", { count: newestPosts.length })}
                    onPress={() => setShowAllPosts((v) => !v)}
                  />
                </View>
              ) : null}
            </View>
          )
        ) : null}
      </View>
    </View>
  );
});

const SwarmMemberRow = memo(function SwarmMemberRow({
  theme,
  member,
  taskText,
  isViewer,
  agyAccent,
  locale,
  compact,
  onInspectSession,
}: {
  theme: PluginTheme;
  member: SwarmMember;
  taskText: string | null;
  isViewer: boolean;
  agyAccent: string;
  locale: string;
  compact: boolean;
  onInspectSession?: (sessionKey: string) => void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const killed = member.state === "killed";
  const modelLabel = compactModelName(member.model);
  const dotColor = stateDotColor(theme, member.state);

  return (
    <View
      style={{
        paddingHorizontal: compact ? 9 : 11,
        paddingVertical: compact ? 8 : 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: isViewer ? withAlpha(agyAccent, 0.5) : withAlpha(c.border, 0.72),
        borderLeftWidth: isViewer ? 3 : 2.5,
        borderLeftColor: isViewer ? agyAccent : dotColor,
        backgroundColor: isViewer ? withAlpha(agyAccent, 0.06) : c.surface0,
        gap: 5,
        opacity: killed ? 0.62 : 1,
      }}
    >
      {/* Row 1: State dot, name, role/you/model badges, live state pill */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 3.5,
            backgroundColor: dotColor,
            borderWidth: killed ? 1 : 0,
            borderColor: c.foregroundMuted,
            flexShrink: 0,
          }}
        />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: c.foreground,
            fontSize: compact ? 11.5 : 12,
            fontWeight: "700",
            fontFamily: "monospace",
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          @{member.name}
        </Text>
        <Badge
          theme={theme}
          label={t(`swarm.role.${member.role}`)}
          tone={member.role === "coordinator" ? "accent" : "neutral"}
        />
        {isViewer ? <Badge theme={theme} label={t("swarm.you")} tone="accent" /> : null}
        {member.workspaceMode === "share" || member.workspaceMode === "branch" ? (
          <Badge theme={theme} label={t(`swarm.workspace.${member.workspaceMode}`)} tone="neutral" />
        ) : null}
        <View style={{ flex: 1 }} />
        <Badge
          theme={theme}
          icon={stateIcon(member.state)}
          label={t(`swarm.state.${member.state}`)}
          tone={stateTone(member.state)}
        />
      </View>

      {/* Row 2: Task description */}
      {taskText ? (
        <Text
          numberOfLines={compact ? 1 : 2}
          ellipsizeMode="tail"
          style={{ color: c.foregroundMuted, fontSize: compact ? 11 : 11.5, lineHeight: 16 }}
        >
          {taskText}
        </Text>
      ) : null}

      {/* Row 3: Model, steps, unread count, activity timestamp, inspect session action */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {modelLabel ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 3,
              backgroundColor: c.surface1,
              borderWidth: 1,
              borderColor: c.border,
              maxWidth: 170,
            }}
          >
            <Icon name="Cpu" size={10} color={c.foregroundMuted} />
            <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", flexShrink: 1 }}>
              {modelLabel}
            </Text>
          </View>
        ) : null}
        {member.stepCount != null ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("swarm.steps", { count: member.stepCount })}
          </Text>
        ) : null}
        {!killed ? (
          member.unreadCount == null ? (
            <Badge theme={theme} label={t("swarm.unreadUnknown")} tone="neutral" />
          ) : member.unreadCount > 0 ? (
            <Badge theme={theme} label={t("swarm.unread", { count: member.unreadCount })} tone="warning" />
          ) : null
        ) : null}
        {member.lastPostSeq != null ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("swarm.lastPost", { seq: member.lastPostSeq })}
          </Text>
        ) : null}
        {member.lastActiveAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
            {formatAge(member.lastActiveAt, locale)}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {member.sessionKey && onInspectSession ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("swarm.inspectSession")}
            onPress={() => onInspectSession(member.sessionKey!)}
            hitSlop={6}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 4,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Icon name="ExternalLink" size={10} color={agyAccent} />
            <Text style={{ color: agyAccent, fontSize: 10.5, fontWeight: "600" }}>
              {t("swarm.inspectSession")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

const SwarmBoardPostRow = memo(function SwarmBoardPostRow({
  theme,
  post,
  isViewer,
  memberRole,
  agyAccent,
  compact,
  expanded,
  isLast,
  onToggleExpand,
}: {
  theme: PluginTheme;
  post: SwarmPost;
  isViewer: boolean;
  memberRole: "coordinator" | "worker" | null;
  agyAccent: string;
  compact: boolean;
  expanded: boolean;
  isLast: boolean;
  onToggleExpand: (seq: number) => void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onToggleExpand(post.seq)}
      style={({ pressed }) => ({
        paddingVertical: compact ? 8 : 9,
        gap: 4,
        borderBottomWidth: isLast ? 0 : 1,
        borderBottomColor: withAlpha(c.border, 0.6),
        opacity: pressed ? 0.82 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Text
          style={{
            color: agyAccent,
            fontSize: 10.5,
            fontWeight: "700",
            fontFamily: "monospace",
            fontVariant: ["tabular-nums"],
          }}
        >
          #{post.seq}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            color: isViewer ? agyAccent : c.foreground,
            fontSize: 11.5,
            fontWeight: "700",
            fontFamily: "monospace",
          }}
        >
          @{post.agent}
        </Text>
        {post.kind === "brief" ? (
          <Badge theme={theme} label={t("swarm.postKind.brief")} tone="accent" />
        ) : memberRole === "coordinator" ? (
          <Badge theme={theme} label={t("swarm.role.coordinator")} tone="neutral" />
        ) : null}
        <View style={{ flex: 1 }} />
        <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {post.time}
        </Text>
      </View>
      <Text
        selectable
        numberOfLines={expanded ? undefined : compact ? 3 : 5}
        style={{ color: c.foreground, fontSize: compact ? 11.5 : 12, lineHeight: 17 }}
      >
        {post.text}
      </Text>
      {post.truncated ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 10, fontStyle: "italic" }}>
          {t("swarm.truncated")}
        </Text>
      ) : null}
    </Pressable>
  );
});

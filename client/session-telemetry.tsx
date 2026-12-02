import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatSpeed, formatUsd } from "../shared/format";
import type { ProviderId } from "../shared/schema";
import type { ContextCategoryKey, QuotaWindow, SessionContextStatus, StatusEvent } from "../shared/usage-schema";
import { ProgressMeter, SegmentedBar, SpeedSparkline, type BarSegment } from "./charts";
import {
  formatCompactCount,
  formatDateTime,
  formatDurationHuman,
  formatInteger,
  formatPercentValue,
  formatResetCountdown,
  formatTimeSeconds,
} from "./format";
import { messages } from "./messages";
import { Badge, Button, Divider, providerBrandColor, type Tone } from "./ui";
import { withAlpha } from "./web";

function contextTone(percent: number | null): Tone {
  if (percent == null) return "neutral";
  if (percent >= 80) return "danger";
  if (percent >= 60) return "warning";
  return "accent";
}

export function contextUsageColor(theme: PluginTheme, percent: number | null, baseAccent?: string): string {
  const c = theme.colors;
  if (percent == null || !Number.isFinite(percent)) return baseAccent ?? c.accent;
  if (percent >= 80) return c.statusDanger;
  if (percent >= 60) return c.statusWarning;
  return baseAccent ?? c.accent;
}

function quotaBarColor(theme: PluginTheme, remaining: number | null): string {
  const c = theme.colors;
  if (remaining == null) return c.accent;
  if (remaining <= 15) return c.statusDanger;
  if (remaining <= 35) return c.statusWarning;
  return c.statusSuccess;
}

function eventTone(kind: StatusEvent["kind"]): Tone {
  switch (kind) {
    case "error":
      return "danger";
    case "turn_aborted":
    case "compacted":
      return "warning";
    case "turn_complete":
      return "success";
    case "started":
      return "accent";
    default:
      return "neutral";
  }
}

function eventIcon(kind: StatusEvent["kind"]): string {
  switch (kind) {
    case "error":
      return "CircleAlert";
    case "turn_aborted":
      return "CircleSlash";
    case "compacted":
      return "Minimize2";
    case "turn_complete":
      return "CheckCircle2";
    case "started":
      return "Play";
    default:
      return "Activity";
  }
}

/** Compact inline `/context` & `/status` pill strip inspired by the composer bar in 1.png. */
export const SessionStatusPillBar = memo(function SessionStatusPillBar({
  theme,
  telemetry,
  fallbackModel,
  locale,
}: {
  theme: PluginTheme;
  telemetry: SessionContextStatus | null;
  fallbackModel?: string;
  locale: string;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const model = telemetry?.context.latestModel || fallbackModel || null;
  const pct = telemetry?.context.usedPercent ?? null;
  const totalTokens = telemetry?.stats.tokens.total ?? null;
  const speed = telemetry?.stats.latestSpeedTokPerSec ?? telemetry?.stats.avgSpeedTokPerSec ?? null;

  if (!telemetry && !model) return null;

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: withAlpha(c.border, 0.85),
        backgroundColor: c.surface1,
      }}
    >
      {model ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "60%" }}>
          <Icon name="Cpu" size={12} color={c.foregroundMuted} />
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600", fontFamily: "monospace", flexShrink: 1 }}>
            {model}
          </Text>
        </View>
      ) : null}

      {pct != null ? (
        <Badge theme={theme} icon="Gauge" label={formatPercentValue(pct, 1)} tone={contextTone(pct)} />
      ) : null}

      {totalTokens != null ? (
        <Badge theme={theme} icon="Coins" label={formatCompactCount(totalTokens, locale)} tone="neutral" />
      ) : null}

      {speed != null ? (
        <Badge theme={theme} icon="Zap" label={formatSpeed(speed, locale)} tone="success" />
      ) : null}

      {telemetry ? (
        <Badge
          theme={theme}
          label={telemetry.source === "live" ? t("ctx.sourceLive") : t("ctx.sourceHistory")}
          tone={telemetry.source === "live" ? "success" : "neutral"}
        />
      ) : null}
    </View>
  );
});

export type TelemetrySection = "context" | "stats" | "status";

/** Full `/context` and `/status` cards for live & historical sessions (modeled after 1.png). */
export const SessionTelemetryCards = memo(function SessionTelemetryCards({
  theme,
  provider,
  sessionKey,
  telemetry,
  locale,
  onOpenUsage,
  sections,
  compact = false,
}: {
  theme: PluginTheme;
  provider: ProviderId | null;
  sessionKey?: string | null;
  telemetry: SessionContextStatus | null;
  locale: string;
  onOpenUsage?: (sessionKey: string) => void;
  sections?: readonly TelemetrySection[];
  compact?: boolean;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const brandAccent = provider ? providerBrandColor(provider) : c.accent;
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [showAllCategories, setShowAllCategories] = useState(false);
  const showContext = !sections || sections.includes("context");
  const showStats = !sections || sections.includes("stats");
  const showStatus = !sections || sections.includes("status");

  const categoryColor = useMemo<Record<ContextCategoryKey, string>>(
    () => ({
      user_messages: providerBrandColor("antigravity"),
      agent_responses: providerBrandColor("codex"),
      tool_calls: c.statusWarning,
      system_prompt: providerBrandColor("claude"),
      system_tools: c.accent,
      rules: c.foregroundMuted,
      skills: providerBrandColor("codex"),
      subagents: providerBrandColor("antigravity"),
      mcp_tools: providerBrandColor("claude"),
      system_messages: c.statusDanger,
    }),
    [c.accent, c.foregroundMuted, c.statusDanger, c.statusWarning],
  );

  const contextSegments = useMemo<BarSegment[]>(() => {
    if (!telemetry) return [];
    const ctx = telemetry.context;
    const windowTokens = ctx.windowTokens;
    const usedTokens = ctx.usedTokens;
    const denom = windowTokens && windowTokens > 0 ? windowTokens : usedTokens && usedTokens > 0 ? usedTokens : 0;
    if (denom <= 0) return [];

    if (ctx.categories && ctx.categories.length > 0) {
      const segs: BarSegment[] = [];
      if (showAllCategories) {
        for (const cat of ctx.categories) {
          if (cat.tokens <= 0) continue;
          segs.push({
            key: cat.key,
            label: t(`ctx.cat.${cat.key}` as never),
            valueText: formatCompactCount(cat.tokens, locale),
            percent: Math.min(100, cat.percentOfWindow ?? (cat.tokens / denom) * 100),
            color: categoryColor[cat.key],
          });
        }
      } else {
        const byKey = new Map<ContextCategoryKey, number>();
        for (const cat of ctx.categories) byKey.set(cat.key, (byKey.get(cat.key) ?? 0) + cat.tokens);
        const groups: Array<{ key: string; labelKey: string; tokens: number; color: string }> = [
          {
            key: "messages",
            labelKey: "ctx.groupMessages",
            tokens: (byKey.get("user_messages") ?? 0) + (byKey.get("agent_responses") ?? 0) + (byKey.get("tool_calls") ?? 0),
            color: providerBrandColor("antigravity"),
          },
          {
            key: "systemPrompt",
            labelKey: "ctx.groupSystem",
            tokens: (byKey.get("system_prompt") ?? 0) + (byKey.get("rules") ?? 0) + (byKey.get("system_messages") ?? 0),
            color: providerBrandColor("claude"),
          },
          {
            key: "systemTools",
            labelKey: "ctx.groupTools",
            tokens: (byKey.get("system_tools") ?? 0) + (byKey.get("mcp_tools") ?? 0),
            color: providerBrandColor("codex"),
          },
          {
            key: "skills",
            labelKey: "ctx.groupSkills",
            tokens: (byKey.get("skills") ?? 0) + (byKey.get("subagents") ?? 0),
            color: c.statusWarning,
          },
        ];
        for (const group of groups) {
          if (group.tokens <= 0) continue;
          segs.push({
            key: group.key,
            label: t(group.labelKey as never),
            valueText: formatCompactCount(group.tokens, locale),
            percent: Math.min(100, (group.tokens / denom) * 100),
            color: group.color,
          });
        }
      }
      if (windowTokens && windowTokens > 0 && ctx.remainingTokens != null) {
        segs.push({
          key: "remaining",
          label: t("ctx.remaining"),
          valueText: formatCompactCount(ctx.remainingTokens, locale),
          percent: Math.max(0, Math.min(100, (ctx.remainingTokens / windowTokens) * 100)),
          color: c.surface2,
          subdued: true,
        });
      }
      return segs;
    }

    if (windowTokens && windowTokens > 0 && usedTokens != null) {
      const segs: BarSegment[] = [];
      const hasSplit = ctx.cacheReadTokens != null && ctx.newInputTokens != null;
      if (hasSplit) {
        const cacheRead = ctx.cacheReadTokens ?? 0;
        const cacheWrite = ctx.cacheWriteTokens ?? 0;
        const newInput = ctx.newInputTokens ?? 0;
        if (cacheRead > 0) {
          segs.push({
            key: "cacheRead",
            label: t("ctx.cacheReuse"),
            valueText: formatCompactCount(cacheRead, locale),
            percent: Math.min(100, (cacheRead / windowTokens) * 100),
            color: brandAccent,
          });
        }
        if (cacheWrite > 0) {
          segs.push({
            key: "cacheWrite",
            label: t("ctx.cacheWrite"),
            valueText: formatCompactCount(cacheWrite, locale),
            percent: Math.min(100, (cacheWrite / windowTokens) * 100),
            color: c.statusWarning,
          });
        }
        segs.push({
          key: "newInput",
          label: t("ctx.newInput"),
          valueText: formatCompactCount(newInput, locale),
          percent: Math.min(100, (newInput / windowTokens) * 100),
          color: c.accent,
        });
      } else {
        segs.push({
          key: "used",
          label: t("ctx.usedContext"),
          valueText: formatCompactCount(usedTokens, locale),
          percent: Math.min(100, (usedTokens / windowTokens) * 100),
          color: brandAccent,
        });
      }
      if (ctx.remainingTokens != null) {
        segs.push({
          key: "remaining",
          label: t("ctx.remaining"),
          valueText: formatCompactCount(ctx.remainingTokens, locale),
          percent: Math.max(0, Math.min(100, (ctx.remainingTokens / windowTokens) * 100)),
          color: c.surface2,
          subdued: true,
        });
      }
      return segs;
    }
    return [];
  }, [brandAccent, c.accent, c.statusWarning, c.surface2, categoryColor, locale, showAllCategories, t, telemetry]);

  const cacheSegments = useMemo<BarSegment[]>(() => {
    if (!telemetry) return [];
    const ctx = telemetry.context;
    if (ctx.cacheReadTokens == null || ctx.newInputTokens == null) return [];
    const cacheRead = ctx.cacheReadTokens;
    const cacheWrite = ctx.cacheWriteTokens ?? 0;
    const newInput = ctx.newInputTokens;
    const denom = cacheRead + cacheWrite + newInput;
    if (denom <= 0) return [];
    const segs: BarSegment[] = [
      {
        key: "cached",
        label: t("ctx.cacheReuse"),
        valueText: formatCompactCount(cacheRead, locale),
        percent: (cacheRead / denom) * 100,
        color: brandAccent,
      },
    ];
    if (cacheWrite > 0) {
      segs.push({
        key: "cacheWrite",
        label: t("ctx.cacheWrite"),
        valueText: formatCompactCount(cacheWrite, locale),
        percent: (cacheWrite / denom) * 100,
        color: c.statusWarning,
      });
    }
    segs.push({
      key: "fresh",
      label: t("ctx.newInput"),
      valueText: formatCompactCount(newInput, locale),
      percent: (newInput / denom) * 100,
      color: c.foregroundMuted,
    });
    return segs;
  }, [brandAccent, c.foregroundMuted, c.statusWarning, locale, t, telemetry]);

  const reversedTimeline = useMemo(() => {
    if (!telemetry) return [];
    return [...telemetry.status.timeline].reverse();
  }, [telemetry]);

  if (!telemetry) {
    return (
      <View
        style={{
          padding: compact ? 18 : 22,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: withAlpha(c.border, 0.85),
          backgroundColor: c.surface1,
          alignItems: "center",
          gap: compact ? 6 : 8,
        }}
      >
        <Icon name="Activity" size={compact ? 18 : 20} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: compact ? 12 : 12.5, textAlign: "center", lineHeight: 18 }}>
          {t("ctx.noTelemetry")}
        </Text>
      </View>
    );
  }

  const { context, stats, status } = telemetry;
  const timelineCollapsedCount = compact ? 5 : 8;
  const visibleTimeline = timelineExpanded ? reversedTimeline.slice(0, 40) : reversedTimeline.slice(0, timelineCollapsedCount);
  const cardPad = compact ? 12 : 14;
  const cardGap = compact ? 10 : 12;
  const rowGap = compact ? 5 : 6;
  const cardBorder = withAlpha(c.border, 0.85);
  const hairline = withAlpha(c.border, 0.6);
  const ctxAccent = contextUsageColor(theme, context.usedPercent, brandAccent);
  const primarySpeed = stats.latestSpeedTokPerSec ?? stats.avgSpeedTokPerSec ?? null;
  const turnsStepsValue =
    stats.turns != null && stats.steps != null
      ? `${formatInteger(stats.turns, locale)} / ${formatInteger(stats.steps, locale)}`
      : stats.turns != null
        ? formatInteger(stats.turns, locale)
        : stats.steps != null
          ? formatInteger(stats.steps, locale)
          : "—";

  const costText =
    stats.estimatedCostUsd != null
      ? formatUsd(stats.estimatedCostUsd, locale)
      : t("usage.unpriced");

  const tokenSplitSubtext =
    stats.tokens.input != null || stats.tokens.output != null
      ? `${t("ctx.inShort")} ${formatCompactCount(stats.tokens.input, locale)} · ${t("ctx.outShort")} ${formatCompactCount(stats.tokens.output, locale)}`
      : undefined;

  return (
    <View style={{ gap: compact ? 10 : 12 }}>
      {/* Card 1: Context Window */}
      {showContext ? (
      <View style={{ borderRadius: 10, borderWidth: 1, borderColor: cardBorder, backgroundColor: c.surface1, padding: cardPad, gap: cardGap }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Layers" size={13} color={ctxAccent} />
            <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600" }}>{t("ctx.windowTitle")}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            {context.compactionCount > 0 ? (
              <Badge theme={theme} label={t("ctx.compacted", { count: context.compactionCount })} tone="warning" icon="Minimize2" />
            ) : null}
            {context.windowEstimated ? <Badge theme={theme} label={t("ctx.estimatedWindow")} tone="neutral" /> : null}
          </View>
        </View>

        {/* Hero Context Usage Display */}
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5, flexShrink: 1, minWidth: 0 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: c.foreground,
                  fontSize: compact ? 19 : 22,
                  fontWeight: "700",
                  letterSpacing: -0.4,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {context.usedTokens != null
                  ? formatCompactCount(context.usedTokens, locale)
                  : context.usedPercent != null
                    ? formatPercentValue(context.usedPercent, 1)
                    : t("ctx.unknown")}
              </Text>
              {context.usedTokens != null && context.windowTokens != null ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: c.foregroundMuted,
                    fontSize: compact ? 12 : 13,
                    fontFamily: "monospace",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {`/ ${formatCompactCount(context.windowTokens, locale)}`}
                </Text>
              ) : null}
            </View>
            {context.usedPercent != null ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 999,
                  backgroundColor: withAlpha(ctxAccent, 0.14),
                  borderWidth: 1,
                  borderColor: withAlpha(ctxAccent, 0.32),
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    color: ctxAccent,
                    fontSize: compact ? 11 : 11.5,
                    fontWeight: "700",
                    fontFamily: "monospace",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {formatPercentValue(context.usedPercent, 1)}
                </Text>
              </View>
            ) : null}
          </View>
          {context.autoCompactTokens != null ? (
            <Text style={{ color: c.foregroundMuted, fontSize: compact ? 10.5 : 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {t("ctx.autoCompactAt", { tokens: formatCompactCount(context.autoCompactTokens, locale) })}
            </Text>
          ) : null}
        </View>

        {contextSegments.length > 0 ? (
          <View style={{ gap: compact ? 5 : 7 }}>
            <SegmentedBar theme={theme} segments={contextSegments} height={6} />
            {context.categories.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowAllCategories((v) => !v)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  alignSelf: "flex-start",
                  gap: 4,
                  paddingVertical: 2,
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <Icon name={showAllCategories ? "ChevronUp" : "ChevronDown"} size={12} color={brandAccent} />
                <Text style={{ color: brandAccent, fontSize: 11, fontWeight: "600" }}>
                  {showAllCategories ? t("ctx.collapseCategories") : t("ctx.expandCategories", { count: context.categories.length })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : context.usedPercent != null ? (
          <ProgressMeter theme={theme} percent={context.usedPercent} color={ctxAccent} height={6} />
        ) : null}

        {cacheSegments.length > 0 ? (
          <>
            <Divider theme={theme} />
            <SegmentedBar theme={theme} segments={cacheSegments} height={5} />
          </>
        ) : null}

        {!compact && !context.categoryBreakdownSupported ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 16 }}>{t("ctx.categoryUnavailable")}</Text>
        ) : null}

        {/* Compaction records */}
        {context.compactions.length > 0 ? (
          <View style={{ gap: 5, paddingTop: 2 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
              {t("ctx.compactionHistory")}
            </Text>
            {context.compactions.slice(compact ? -2 : -3).reverse().map((cmp, idx) => (
              <View
                key={`${cmp.timestamp ?? "c"}-${idx}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 9,
                  paddingVertical: compact ? 5 : 6,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: hairline,
                  backgroundColor: c.surface0,
                }}
              >
                <Text style={{ color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {cmp.preTokens != null || cmp.postTokens != null
                    ? `${formatCompactCount(cmp.preTokens, locale)} → ${formatCompactCount(cmp.postTokens, locale)}`
                    : t("ctx.compactionRecorded")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                  {cmp.timestamp ? formatDateTime(cmp.timestamp, locale) : "—"}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {/* Orchestrator / Multi-Role Context */}
        {context.roles.length > 0 ? (
          <>
            <Divider theme={theme} />
            <View style={{ gap: compact ? 7 : 8 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
                {t("ctx.orchestratorTitle")}
              </Text>
              {context.roles.map((roleSnap, idx) => {
                const roleTag = t(`ctx.role.${roleSnap.roleKind}` as never);
                const modelText = roleSnap.model || roleSnap.role;
                const tierTag =
                  roleSnap.displayLabel && roleSnap.displayLabel !== modelText ? roleSnap.displayLabel : null;
                return (
                  <View
                    key={`${roleSnap.role}-${roleSnap.model ?? idx}`}
                    style={{
                      gap: 5,
                      paddingHorizontal: 9,
                      paddingVertical: 7,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: roleSnap.active ? withAlpha(brandAccent, 0.35) : hairline,
                      backgroundColor: c.surface0,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: roleSnap.active ? brandAccent : c.foregroundMuted,
                        }}
                      />
                      <Badge theme={theme} label={roleTag} tone={roleSnap.active ? "accent" : "neutral"} />
                      <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 11.5, fontWeight: roleSnap.active ? "700" : "500" }}>
                        {modelText}
                      </Text>
                      {tierTag ? <Badge theme={theme} label={tierTag} tone="neutral" /> : null}
                      {roleSnap.active ? <Badge theme={theme} label={t("ctx.current")} tone="accent" /> : null}
                      <Text style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                        {roleSnap.usedPercent != null
                          ? formatPercentValue(roleSnap.usedPercent, 1)
                          : formatCompactCount(roleSnap.usedTokens, locale)}
                      </Text>
                    </View>
                    {roleSnap.windowTokens != null ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <ProgressMeter theme={theme} percent={roleSnap.usedPercent} color={roleSnap.active ? brandAccent : c.foregroundMuted} height={5} />
                        </View>
                        <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                          {`${formatCompactCount(roleSnap.usedTokens, locale)} / ${formatCompactCount(roleSnap.windowTokens, locale)}`}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </>
        ) : null}
      </View>
      ) : null}

      {/* Card 2: Session Statistics */}
      {showStats ? (
      <View style={{ borderRadius: 10, borderWidth: 1, borderColor: cardBorder, backgroundColor: c.surface1, padding: cardPad, gap: cardGap }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="BarChart3" size={13} color={brandAccent} />
            <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600" }}>{t("ctx.statsTitle")}</Text>
          </View>
          {stats.speedGranularity ? (
            <Badge
              theme={theme}
              label={stats.speedGranularity === "generation" ? t("ctx.granularityGeneration") : t("ctx.granularityTurn")}
              tone="neutral"
            />
          ) : null}
        </View>

        {/* Sleek 2x2 KPI Highlight Grid */}
        <View style={{ gap: 7 }}>
          <View style={{ flexDirection: "row", gap: 7 }}>
            <KpiTile
              theme={theme}
              compact={compact}
              label={t("usage.col.speed")}
              value={formatSpeed(primarySpeed, locale)}
              valueColor={primarySpeed != null ? c.statusSuccess : undefined}
              subvalue={
                stats.peakSpeedTokPerSec != null && stats.peakSpeedTokPerSec !== primarySpeed
                  ? `${t("ctx.peakSpeed")} ${formatSpeed(stats.peakSpeedTokPerSec, locale)}`
                  : undefined
              }
            />
            <KpiTile
              theme={theme}
              compact={compact}
              label={t("ctx.cacheHitRate")}
              value={formatPercentValue(stats.cacheHitRate, 1)}
              subvalue={
                stats.tokens.cacheRead != null && stats.tokens.cacheRead > 0
                  ? `${t("ctx.cacheShort")} ${formatCompactCount(stats.tokens.cacheRead, locale)}`
                  : undefined
              }
            />
          </View>
          <View style={{ flexDirection: "row", gap: 7 }}>
            <KpiTile
              theme={theme}
              compact={compact}
              label={t("ctx.totalTokens")}
              value={formatCompactCount(stats.tokens.total, locale)}
              subvalue={tokenSplitSubtext}
            />
            <KpiTile
              theme={theme}
              compact={compact}
              label={t("usage.col.cost")}
              value={costText}
              badge={stats.pricingCoverage === "partial" ? t("usage.partialPricing") : undefined}
            />
          </View>
        </View>

        <SpeedSparkline theme={theme} points={stats.speedSeries} locale={locale} emptyLabel={t("ctx.noSpeedData")} accentColor={brandAccent} />

        <View style={{ gap: rowGap }}>
          <StatRow theme={theme} compact={compact} label={t("ctx.turnsSteps")} value={turnsStepsValue} />
          <StatRow theme={theme} compact={compact} label={t("ctx.requests")} value={formatInteger(stats.requests, locale)} />
          <StatRow theme={theme} compact={compact} label={t("ctx.avgSpeed")} value={formatSpeed(stats.avgSpeedTokPerSec, locale)} />
          <StatRow theme={theme} compact={compact} label={t("ctx.peakSpeed")} value={formatSpeed(stats.peakSpeedTokPerSec, locale)} />
          <StatRow theme={theme} compact={compact} label={t("ctx.latestSpeed")} value={formatSpeed(stats.latestSpeedTokPerSec, locale)} />
        </View>

        <Divider theme={theme} />

        <View style={{ gap: rowGap }}>
          <StatRow theme={theme} compact={compact} label={t("ctx.modelTime")} value={formatDurationHuman(stats.modelTimeMs, locale)} />
          <StatRow theme={theme} compact={compact} label={t("ctx.toolTime")} value={formatDurationHuman(stats.toolTimeMs, locale)} />
          <StatRow theme={theme} compact={compact} label={t("ctx.ttft")} value={formatDurationHuman(stats.avgTtftMs ?? stats.latestTtftMs, locale)} />
        </View>

        {onOpenUsage && sessionKey ? (
          <>
            <Divider theme={theme} />
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenUsage(sessionKey)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingVertical: 2,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Text style={{ color: brandAccent, fontSize: 11.5, fontWeight: "600" }}>{t("ctx.moreStats")}</Text>
              <Icon name="ChevronRight" size={13} color={brandAccent} />
            </Pressable>
          </>
        ) : null}
      </View>
      ) : null}

      {/* Card 3: Status, Local Quota & Historical Timeline */}
      {showStatus ? (
      <View style={{ borderRadius: 10, borderWidth: 1, borderColor: cardBorder, backgroundColor: c.surface1, padding: cardPad, gap: cardGap }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="ShieldCheck" size={13} color={brandAccent} />
            <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600" }}>{t("ctx.statusQuotaTitle")}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Badge
              theme={theme}
              label={t(`ctx.outcome.${status.lastOutcome}`)}
              tone={
                status.lastOutcome === "running" || status.lastOutcome === "completed"
                  ? "success"
                  : status.lastOutcome === "error"
                    ? "danger"
                    : status.lastOutcome === "aborted"
                      ? "warning"
                      : "neutral"
              }
            />
            {stats.errorCount > 0 ? (
              <Badge theme={theme} label={t("ctx.errorsCount", { count: stats.errorCount })} tone="danger" icon="CircleAlert" />
            ) : null}
          </View>
        </View>

        {telemetry.observedAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
            {t("ctx.observedAt", { time: formatDateTime(telemetry.observedAt, locale) })}
          </Text>
        ) : null}

        {/* Local Quota Windows */}
        {status.quotas.length > 0 ? (
          <View style={{ gap: compact ? 8 : 10 }}>
            {status.quotas.map((group, gIdx) => (
              <View key={`${group.label}-${gIdx}`} style={{ gap: 7, padding: 10, borderRadius: 8, backgroundColor: c.surface0, borderWidth: 1, borderColor: hairline }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>{group.label}</Text>
                  {group.current ? <Badge theme={theme} label={t("ctx.currentModel")} tone="accent" /> : null}
                </View>
                {group.fiveHour ? (
                  <QuotaRow theme={theme} label={t("ctx.fiveHourQuota")} quota={group.fiveHour} locale={locale} />
                ) : null}
                {group.weekly ? (
                  <QuotaRow theme={theme} label={t("ctx.weeklyQuota")} quota={group.weekly} locale={locale} />
                ) : null}
              </View>
            ))}
          </View>
        ) : (
          <View style={{ padding: 10, borderRadius: 8, backgroundColor: c.surface0, borderWidth: 1, borderColor: hairline, gap: 3 }}>
            <Text style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600" }}>{t("ctx.quotaTitle")}</Text>
            <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 16 }}>{t("ctx.quotaUnavailable")}</Text>
          </View>
        )}

        {/* Historical Status Timeline */}
        {reversedTimeline.length > 0 ? (
          <>
            <Divider theme={theme} />
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
                  {t("ctx.timelineTitle")}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {reversedTimeline.length}
                </Text>
              </View>

              {visibleTimeline.map((ev, idx) => {
                const tone = eventTone(ev.kind);
                const iconColor =
                  tone === "danger"
                    ? c.statusDanger
                    : tone === "warning"
                      ? c.statusWarning
                      : tone === "success"
                        ? c.statusSuccess
                        : tone === "accent"
                          ? c.accent
                          : c.foregroundMuted;
                const extraParts = [
                  ev.model,
                  ev.errorStatus != null ? `HTTP ${ev.errorStatus}` : null,
                  ev.durationMs != null ? formatDurationHuman(ev.durationMs, locale) : null,
                  ev.ttftMs != null ? `TTFT ${formatDurationHuman(ev.ttftMs, locale)}` : null,
                  ev.detail && ev.detail !== "generation" ? ev.detail : null,
                ].filter(Boolean);

                return (
                  <View
                    key={`${ev.kind}-${ev.timestamp ?? idx}-${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 7,
                      paddingVertical: 5,
                      borderBottomWidth: idx === visibleTimeline.length - 1 ? 0 : 1,
                      borderBottomColor: hairline,
                    }}
                  >
                    <View style={{ paddingTop: 2 }}>
                      <Icon name={eventIcon(ev.kind)} size={12} color={iconColor} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600", flexShrink: 1 }}>
                          {t(`ctx.event.${ev.kind}`)}
                        </Text>
                        <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                          {ev.timestamp ? formatTimeSeconds(ev.timestamp, locale) : "—"}
                        </Text>
                      </View>
                      {extraParts.length > 0 ? (
                        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                          {extraParts.join(" · ")}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}

              {reversedTimeline.length > timelineCollapsedCount ? (
                <Button
                  theme={theme}
                  compact
                  variant="ghost"
                  icon={timelineExpanded ? "ChevronUp" : "ChevronDown"}
                  label={timelineExpanded ? t("ctx.showLess") : t("ctx.showMore", { count: Math.min(40, reversedTimeline.length) })}
                  onPress={() => setTimelineExpanded((v) => !v)}
                />
              ) : null}
            </View>
          </>
        ) : null}
      </View>
      ) : null}
    </View>
  );
});

function KpiTile({
  theme,
  compact,
  label,
  value,
  valueColor,
  subvalue,
  badge,
}: {
  theme: PluginTheme;
  compact?: boolean;
  label: string;
  value: string;
  valueColor?: string;
  subvalue?: string;
  badge?: string;
}) {
  const c = theme.colors;
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        paddingHorizontal: compact ? 9 : 10,
        paddingVertical: compact ? 7 : 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: withAlpha(c.border, 0.72),
        backgroundColor: c.surface0,
        gap: 3,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontWeight: "600", flexShrink: 1 }}>
          {label}
        </Text>
        {badge ? <Badge theme={theme} label={badge} tone="warning" /> : null}
      </View>
      <Text
        numberOfLines={1}
        style={{
          color: valueColor ?? c.foreground,
          fontSize: compact ? 13.5 : 14.5,
          fontWeight: "700",
          fontFamily: "monospace",
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
      {subvalue ? (
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {subvalue}
        </Text>
      ) : null}
    </View>
  );
}

function StatRow({
  theme,
  compact,
  label,
  value,
  subvalue,
  badge,
}: {
  theme: PluginTheme;
  compact?: boolean;
  label: string;
  value: string;
  subvalue?: string;
  badge?: string;
}) {
  const c = theme.colors;
  return (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: compact ? 11.5 : 12 }}>
            {label}
          </Text>
          {badge ? <Badge theme={theme} label={badge} tone="warning" /> : null}
        </View>
        <Text style={{ color: c.foreground, fontSize: compact ? 12 : 12.5, fontWeight: "600", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
          {value}
        </Text>
      </View>
      {subvalue ? (
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", textAlign: "right", fontVariant: ["tabular-nums"] }}>
          {subvalue}
        </Text>
      ) : null}
    </View>
  );
}

function QuotaRow({
  theme,
  label,
  quota,
  locale,
}: {
  theme: PluginTheme;
  label: string;
  quota: QuotaWindow;
  locale: string;
}) {
  const c = theme.colors;
  const remaining = quota.remainingPercent ?? (quota.usedPercent != null ? Math.max(0, 100 - quota.usedPercent) : null);
  const reset = formatResetCountdown(quota.resetsAt, locale);
  const barColor = quotaBarColor(theme, remaining);
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{label}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ color: barColor, fontSize: 11.5, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {formatPercentValue(remaining, 0)}
          </Text>
          {reset ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>{reset}</Text>
          ) : null}
        </View>
      </View>
      <ProgressMeter theme={theme} percent={remaining} color={barColor} height={5} />
    </View>
  );
}

import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatSpeed, formatUsd } from "../shared/format";
import type { ProviderId } from "../shared/schema";
import type { QuotaWindow, SessionContextStatus, StatusEvent } from "../shared/usage-schema";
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

function contextTone(percent: number | null): Tone {
  if (percent == null) return "neutral";
  if (percent >= 90) return "danger";
  if (percent >= 75) return "warning";
  return "accent";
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
        borderRadius: 5,
        borderWidth: 1,
        borderColor: c.border,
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

/** Full `/context` and `/status` cards for live & historical sessions (modeled after 1.png). */
export const SessionTelemetryCards = memo(function SessionTelemetryCards({
  theme,
  provider,
  sessionKey,
  telemetry,
  locale,
  onOpenUsage,
}: {
  theme: PluginTheme;
  provider: ProviderId;
  sessionKey: string;
  telemetry: SessionContextStatus | null;
  locale: string;
  onOpenUsage?: (sessionKey: string) => void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const [timelineExpanded, setTimelineExpanded] = useState(false);

  const contextSegments = useMemo<BarSegment[]>(() => {
    if (!telemetry) return [];
    const ctx = telemetry.context;
    const windowTokens = ctx.windowTokens;
    const usedTokens = ctx.usedTokens;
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
            color: c.accent,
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
          color: providerBrandColor(provider),
        });
      } else {
        segs.push({
          key: "used",
          label: t("ctx.usedContext"),
          valueText: formatCompactCount(usedTokens, locale),
          percent: Math.min(100, (usedTokens / windowTokens) * 100),
          color: c.accent,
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
  }, [c.accent, c.statusWarning, c.surface2, locale, provider, t, telemetry]);

  const cacheSegments = useMemo<BarSegment[]>(() => {
    if (!telemetry) return [];
    const ctx = telemetry.context;
    if (ctx.cacheReadTokens == null || ctx.newInputTokens == null) return [];
    const cacheRead = ctx.cacheReadTokens;
    const fresh = ctx.newInputTokens + (ctx.cacheWriteTokens ?? 0);
    const denom = cacheRead + fresh;
    if (denom <= 0) return [];
    return [
      {
        key: "cached",
        label: t("ctx.cacheReuse"),
        valueText: formatCompactCount(cacheRead, locale),
        percent: (cacheRead / denom) * 100,
        color: c.accent,
      },
      {
        key: "fresh",
        label: t("ctx.newInput"),
        valueText: formatCompactCount(fresh, locale),
        percent: (fresh / denom) * 100,
        color: providerBrandColor(provider),
      },
    ];
  }, [c.accent, locale, provider, t, telemetry]);

  const reversedTimeline = useMemo(() => {
    if (!telemetry) return [];
    return [...telemetry.status.timeline].reverse();
  }, [telemetry]);

  if (!telemetry) {
    return (
      <View
        style={{
          padding: 20,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="Activity" size={20} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center", lineHeight: 18 }}>
          {t("ctx.noTelemetry")}
        </Text>
      </View>
    );
  }

  const { context, stats, status } = telemetry;
  const visibleTimeline = timelineExpanded ? reversedTimeline.slice(0, 40) : reversedTimeline.slice(0, 8);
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

  return (
    <View style={{ gap: 12 }}>
      {/* Card 1: Context Window (modeled after 1.png left card) */}
      <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Layers" size={13} color={c.accent} />
            <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>{t("ctx.windowTitle")}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            {context.compactionCount > 0 ? (
              <Badge theme={theme} label={t("ctx.compacted", { count: context.compactionCount })} tone="warning" icon="Minimize2" />
            ) : null}
            {context.windowEstimated ? <Badge theme={theme} label={t("ctx.estimatedWindow")} tone="neutral" /> : null}
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <Text style={{ color: c.foreground, fontSize: 18, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
            {context.usedPercent != null
              ? t("ctx.usedPercent", { percent: formatPercentValue(context.usedPercent, 1) })
              : context.usedTokens != null
                ? formatCompactCount(context.usedTokens, locale)
                : t("ctx.unknown")}
          </Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 12, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {context.usedTokens != null && context.windowTokens != null
              ? `${formatCompactCount(context.usedTokens, locale)} / ${formatCompactCount(context.windowTokens, locale)}`
              : context.usedTokens != null
                ? formatCompactCount(context.usedTokens, locale)
                : "—"}
          </Text>
        </View>

        {contextSegments.length > 0 ? (
          <SegmentedBar theme={theme} segments={contextSegments} />
        ) : context.usedPercent != null ? (
          <ProgressMeter theme={theme} percent={context.usedPercent} />
        ) : null}

        {cacheSegments.length > 0 ? (
          <>
            <Divider theme={theme} />
            <SegmentedBar theme={theme} segments={cacheSegments} height={6} />
          </>
        ) : null}

        {!context.categoryBreakdownSupported ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 16 }}>{t("ctx.categoryUnavailable")}</Text>
        ) : null}

        {/* Compaction records */}
        {context.compactions.length > 0 ? (
          <View style={{ gap: 5, paddingTop: 2 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
              {t("ctx.compactionHistory")}
            </Text>
            {context.compactions.slice(-3).reverse().map((cmp, idx) => (
              <View
                key={`${cmp.timestamp ?? "c"}-${idx}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 4,
                  backgroundColor: c.surface2,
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

        {/* Orchestrator / Multi-Role Context (modeled after 1.png left bottom) */}
        {context.roles.length > 0 ? (
          <>
            <Divider theme={theme} />
            <View style={{ gap: 8 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
                {t("ctx.orchestratorTitle")}
              </Text>
              {context.roles.map((roleSnap, idx) => (
                <View key={`${roleSnap.role}-${roleSnap.model ?? idx}`} style={{ gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: roleSnap.active ? c.accent : c.foregroundMuted,
                      }}
                    />
                    <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 12, fontWeight: roleSnap.active ? "700" : "500" }}>
                      {[roleSnap.role, roleSnap.model && roleSnap.model !== roleSnap.role ? roleSnap.model : ""].filter(Boolean).join(" · ")}
                    </Text>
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
                        <ProgressMeter theme={theme} percent={roleSnap.usedPercent} height={5} />
                      </View>
                      <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                        {`${formatCompactCount(roleSnap.usedTokens, locale)} / ${formatCompactCount(roleSnap.windowTokens, locale)}`}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ))}
            </View>
          </>
        ) : null}
      </View>

      {/* Card 2: Session Statistics (modeled after 1.png middle card) */}
      <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="BarChart3" size={13} color={c.accent} />
            <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>{t("ctx.statsTitle")}</Text>
          </View>
          {stats.speedGranularity ? (
            <Badge
              theme={theme}
              label={stats.speedGranularity === "generation" ? t("ctx.granularityGeneration") : t("ctx.granularityTurn")}
              tone="neutral"
            />
          ) : null}
        </View>

        <View style={{ gap: 6 }}>
          <StatRow theme={theme} label={t("ctx.turnsSteps")} value={turnsStepsValue} />
          <StatRow theme={theme} label={t("ctx.requests")} value={formatInteger(stats.requests, locale)} />
          <StatRow
            theme={theme}
            label={t("ctx.totalTokens")}
            value={formatCompactCount(stats.tokens.total, locale)}
            subvalue={
              stats.tokens.input != null || stats.tokens.output != null
                ? `${t("ctx.inShort")} ${formatCompactCount(stats.tokens.input, locale)} · ${t("ctx.outShort")} ${formatCompactCount(stats.tokens.output, locale)}${stats.tokens.cacheRead ? ` · ${t("ctx.cacheShort")} ${formatCompactCount(stats.tokens.cacheRead, locale)}` : ""}`
                : undefined
            }
          />
          <StatRow
            theme={theme}
            label={t("ctx.estimatedCost")}
            value={costText}
            badge={stats.pricingCoverage === "partial" ? t("usage.partialPricing") : undefined}
          />
          <StatRow theme={theme} label={t("ctx.avgSpeed")} value={formatSpeed(stats.avgSpeedTokPerSec, locale)} />
          <StatRow theme={theme} label={t("ctx.peakSpeed")} value={formatSpeed(stats.peakSpeedTokPerSec, locale)} />
          <StatRow theme={theme} label={t("ctx.latestSpeed")} value={formatSpeed(stats.latestSpeedTokPerSec, locale)} />
        </View>

        <SpeedSparkline theme={theme} points={stats.speedSeries} locale={locale} emptyLabel={t("ctx.noSpeedData")} />

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ gap: 2 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("ctx.cacheHitRate")}</Text>
            {onOpenUsage ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpenUsage(sessionKey)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.7 : 1 })}
              >
                <Text style={{ color: c.accent, fontSize: 11.5, fontWeight: "600" }}>{t("ctx.moreStats")}</Text>
                <Icon name="ChevronRight" size={12} color={c.accent} />
              </Pressable>
            ) : null}
          </View>
          <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {formatPercentValue(stats.cacheHitRate, 1)}
          </Text>
        </View>

        <Divider theme={theme} />

        <View style={{ gap: 6 }}>
          <StatRow theme={theme} label={t("ctx.modelTime")} value={formatDurationHuman(stats.modelTimeMs, locale)} />
          <StatRow theme={theme} label={t("ctx.toolTime")} value={formatDurationHuman(stats.toolTimeMs, locale)} />
          <StatRow theme={theme} label={t("ctx.ttft")} value={formatDurationHuman(stats.avgTtftMs ?? stats.latestTtftMs, locale)} />
        </View>
      </View>

      {/* Card 3: Status, Local Quota & Historical Timeline (modeled after 1.png right card) */}
      <View style={{ borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="ShieldCheck" size={13} color={c.accent} />
            <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>{t("ctx.statusQuotaTitle")}</Text>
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
          <View style={{ gap: 10 }}>
            {status.quotas.map((group, gIdx) => (
              <View key={`${group.label}-${gIdx}`} style={{ gap: 7, padding: 9, borderRadius: 5, backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "700" }}>{group.label}</Text>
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
          <View style={{ padding: 9, borderRadius: 5, backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border, gap: 3 }}>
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
                      paddingVertical: 4,
                      borderBottomWidth: idx === visibleTimeline.length - 1 ? 0 : 1,
                      borderBottomColor: c.border,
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

              {reversedTimeline.length > 8 ? (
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
    </View>
  );
});

function StatRow({
  theme,
  label,
  value,
  subvalue,
  badge,
}: {
  theme: PluginTheme;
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
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>
            {label}
          </Text>
          {badge ? <Badge theme={theme} label={badge} tone="warning" /> : null}
        </View>
        <Text style={{ color: c.foreground, fontSize: 12.5, fontWeight: "600", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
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

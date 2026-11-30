import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { PROVIDERS, type ProviderId } from "../shared/schema";
import type { SpeedPoint } from "../shared/usage-schema";
import { formatPercentValue, formatTimeSeconds } from "./format";
import { ProviderLogo, providerBrandColor } from "./ui";

/**
 * Zero-dependency cross-platform React Native visualization primitives styled strictly with
 * Paseo `theme.colors` and official `providerBrandColor` accents.
 */

function pctDimension(pct: number): `${number}%` {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return `${clamped}%`;
}

export interface BarSegment {
  key: string;
  label: string;
  valueText: string;
  percent: number;
  color: string;
  subdued?: boolean;
}

/** Crisp horizontal progress meter used for context windows, Orchestrator roles, and quotas. */
export const ProgressMeter = memo(function ProgressMeter({
  theme,
  percent,
  color,
  height = 6,
}: {
  theme: PluginTheme;
  percent: number | null;
  color?: string;
  height?: number;
}) {
  const c = theme.colors;
  const clamped = percent != null && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  const fill = color ?? (clamped >= 90 ? c.statusDanger : clamped >= 75 ? c.statusWarning : c.accent);
  return (
    <View
      style={{
        height,
        borderRadius: height / 2,
        backgroundColor: c.surface2,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: c.border,
      }}
    >
      {clamped > 0 ? (
        <View
          style={{
            height: "100%",
            width: pctDimension(clamped),
            minWidth: 3,
            borderRadius: height / 2,
            backgroundColor: fill,
          }}
        />
      ) : null}
    </View>
  );
});

/** Multi-segment horizontal proportion bar with aligned tabular legend rows (inspired by 1.png). */
export const SegmentedBar = memo(function SegmentedBar({
  theme,
  segments,
  height = 7,
  showLegend = true,
}: {
  theme: PluginTheme;
  segments: readonly BarSegment[];
  height?: number;
  showLegend?: boolean;
}) {
  const c = theme.colors;
  const activeSegments = segments.filter((seg) => seg.percent > 0 && !seg.subdued);
  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          height,
          borderRadius: height / 2,
          backgroundColor: c.surface2,
          borderWidth: 1,
          borderColor: c.border,
          flexDirection: "row",
          overflow: "hidden",
        }}
      >
        {activeSegments.map((seg) => (
          <View
            key={seg.key}
            style={{
              height: "100%",
              width: pctDimension(seg.percent),
              minWidth: seg.percent > 0 ? 2 : 0,
              backgroundColor: seg.color,
            }}
          />
        ))}
      </View>

      {showLegend ? (
        <View style={{ gap: 5 }}>
          {segments.map((seg) => (
            <View key={seg.key} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 2,
                  backgroundColor: seg.subdued ? c.surface2 : seg.color,
                  borderWidth: seg.subdued ? 1 : 0,
                  borderColor: c.border,
                }}
              />
              <Text numberOfLines={1} style={{ flex: 1, color: seg.subdued ? c.foregroundMuted : c.foreground, fontSize: 12 }}>
                {seg.label}
              </Text>
              <Text style={{ color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {seg.valueText}
              </Text>
              <Text
                style={{
                  width: 44,
                  textAlign: "right",
                  color: c.foregroundMuted,
                  fontSize: 11.5,
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatPercentValue(seg.percent, 1)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

/** Interactive mini speed chart (inspired by 1.png middle card) allowing click/tap inspection of each turn or generation. */
export const SpeedSparkline = memo(function SpeedSparkline({
  theme,
  points,
  locale,
  emptyLabel,
  accentColor,
}: {
  theme: PluginTheme;
  points: readonly SpeedPoint[];
  locale: string;
  emptyLabel: string;
  accentColor?: string;
}) {
  const c = theme.colors;
  const sparkAccent = accentColor ?? c.accent;
  const visible = useMemo(() => points.slice(-36), [points]);
  const defaultIdx = useMemo(() => {
    if (visible.length === 0) return -1;
    let peakIdx = 0;
    for (let i = 1; i < visible.length; i += 1) {
      if (visible[i].tokensPerSec >= visible[peakIdx].tokensPerSec) peakIdx = i;
    }
    return peakIdx;
  }, [visible]);

  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const activeIdx = selectedIdx !== null && selectedIdx >= 0 && selectedIdx < visible.length ? selectedIdx : defaultIdx;
  const activePoint = activeIdx >= 0 ? visible[activeIdx] : null;
  const maxVal = useMemo(() => {
    let best = 0;
    for (const pt of visible) if (pt.tokensPerSec > best) best = pt.tokensPerSec;
    return best || 1;
  }, [visible]);

  if (visible.length === 0) {
    return (
      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 14,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
          alignItems: "center",
        }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{emptyLabel}</Text>
      </View>
    );
  }

  const plotHeight = 52;

  return (
    <View
      style={{
        padding: 10,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface2,
        gap: 8,
      }}
    >
      {activePoint ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text
            numberOfLines={1}
            style={{ color: sparkAccent, fontSize: 11.5, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
          >
            {`#${activePoint.index} ${activePoint.tokensPerSec.toFixed(1)} tok/s`}
          </Text>
          <Text
            numberOfLines={1}
            style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", flexShrink: 1, fontVariant: ["tabular-nums"] }}
          >
            {[activePoint.model, activePoint.timestamp ? formatTimeSeconds(activePoint.timestamp, locale) : ""].filter(Boolean).join(" · ")}
          </Text>
        </View>
      ) : null}

      <View
        style={{
          height: plotHeight + 10,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: visible.length > 24 ? 2 : 3,
          paddingTop: 6,
          overflow: "hidden",
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        {visible.map((pt, idx) => {
          const isSelected = idx === activeIdx;
          const barH = Math.max(4, Math.min(plotHeight - 8, Math.round((pt.tokensPerSec / maxVal) * (plotHeight - 8))));
          return (
            <Pressable
              key={`${pt.index}-${pt.timestamp ?? idx}`}
              accessibilityRole="button"
              accessibilityLabel={`#${pt.index} ${pt.tokensPerSec.toFixed(1)} tok/s`}
              onPress={() => setSelectedIdx(idx)}
              style={{
                flex: 1,
                minWidth: 4,
                height: plotHeight + 4,
              }}
            >
              <View
                style={{
                  width: "100%",
                  height: plotHeight + 4,
                  justifyContent: "flex-end",
                  alignItems: "center",
                  overflow: "hidden",
                }}
              >
                {isSelected ? (
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: sparkAccent,
                      marginBottom: 2,
                    }}
                  />
                ) : null}
                <View
                  style={{
                    width: "100%",
                    maxWidth: 14,
                    height: barH,
                    borderTopLeftRadius: 2,
                    borderTopRightRadius: 2,
                    backgroundColor: isSelected ? sparkAccent : c.foregroundMuted,
                    opacity: isSelected ? 1 : 0.42,
                  }}
                />
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

export interface TrendBarItem {
  key: string;
  axisLabel: string;
  fullLabel: string;
  value: number;
  valueText: string;
  detailText: string;
  hasData?: boolean;
  providerValues?: Record<ProviderId, number>;
}

/** Interactive vertical column/stacked bar chart (inspired by 3.png) with Y-axis ticks and click-to-inspect callout. */
export const BarTrendChart = memo(function BarTrendChart({
  theme,
  items,
  stacked,
  formatAxis,
  emptyLabel,
  compact,
  providerLabels,
  accentColor,
}: {
  theme: PluginTheme;
  items: readonly TrendBarItem[];
  stacked: boolean;
  formatAxis(value: number): string;
  emptyLabel: string;
  compact: boolean;
  providerLabels?: Record<ProviderId, string>;
  accentColor?: string;
}) {
  const c = theme.colors;
  const barAccent = accentColor ?? c.accent;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const { maxVal, hasAnyData } = useMemo(() => {
    let best = 0;
    let occupied = false;
    for (const item of items) {
      if (item.value > best) best = item.value;
      if (item.hasData ?? item.value > 0) occupied = true;
    }
    return { maxVal: best, hasAnyData: occupied };
  }, [items]);

  const activeItem = useMemo(() => {
    if (items.length === 0) return null;
    if (selectedKey) {
      const found = items.find((item) => item.key === selectedKey);
      if (found) return found;
    }
    let peak: TrendBarItem | null = null;
    let firstOccupied: TrendBarItem | null = null;
    for (const item of items) {
      if (!firstOccupied && (item.hasData ?? item.value > 0)) firstOccupied = item;
      if (!peak || item.value > peak.value) peak = item;
    }
    if (peak && peak.value > 0) return peak;
    return firstOccupied;
  }, [items, selectedKey]);

  if (items.length === 0 || !hasAnyData) {
    return (
      <View
        style={{
          height: 164,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          padding: 16,
        }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center" }}>{emptyLabel}</Text>
      </View>
    );
  }

  const plotHeight = compact ? 136 : 164;
  const scaleMax = maxVal > 0 ? maxVal : 1;
  const yTicks = maxVal > 0 ? [maxVal, maxVal / 2, 0] : [0];
  const labelStride = items.length <= 10 ? 1 : items.length <= 20 ? 2 : items.length <= 36 ? 3 : Math.ceil(items.length / 10);
  const needsHorizontalScroll = items.length > (compact ? 14 : 32);
  const slotWidth = compact ? 22 : 28;

  const barsRow = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        height: plotHeight,
        gap: items.length > 24 ? 3 : 5,
        paddingHorizontal: 4,
        overflow: "hidden",
        minWidth: needsHorizontalScroll ? items.length * slotWidth : undefined,
        flex: needsHorizontalScroll ? undefined : 1,
      }}
    >
      {items.map((item) => {
        const active = activeItem?.key === item.key;
        const maxBarH = plotHeight - 6;
        const totalH = item.value > 0 ? Math.max(3, Math.min(maxBarH, Math.round((item.value / scaleMax) * maxBarH))) : 0;
        const showStacked = stacked && item.providerValues && item.value > 0;
        const occupied = item.hasData ?? item.value > 0;
        const stackedParts = showStacked
          ? PROVIDERS.map((prov) => ({ prov, part: item.providerValues?.[prov] ?? 0 })).filter((entry) => entry.part > 0)
          : [];
        const stackedSum = stackedParts.reduce((sum, entry) => sum + entry.part, 0) || item.value;
        return (
          <Pressable
            key={item.key}
            accessibilityRole="button"
            accessibilityLabel={`${item.fullLabel}: ${item.valueText}`}
            onPress={() => setSelectedKey(item.key)}
            style={{
              flex: needsHorizontalScroll ? undefined : 1,
              width: needsHorizontalScroll ? slotWidth - 4 : undefined,
              height: plotHeight,
            }}
          >
            <View
              style={{
                width: "100%",
                height: plotHeight,
                justifyContent: "flex-end",
                alignItems: "center",
                overflow: "hidden",
              }}
            >
              {totalH > 0 ? (
                showStacked && stackedParts.length > 0 ? (
                  <View
                    style={{
                      width: "82%",
                      maxWidth: 32,
                      minWidth: 6,
                      borderTopLeftRadius: 3,
                      borderTopRightRadius: 3,
                      borderWidth: active ? 1 : 0,
                      borderColor: c.foreground,
                      opacity: selectedKey && !active ? 0.6 : 1,
                      overflow: "hidden",
                    }}
                  >
                    <View
                      style={{
                        width: "100%",
                        height: Math.min(maxBarH - (active ? 2 : 0), Math.max(totalH, stackedParts.length)),
                        justifyContent: "flex-end",
                      }}
                    >
                      {stackedParts.map(({ prov, part }) => (
                        <View
                          key={prov}
                          style={{
                            width: "100%",
                            flexGrow: part / stackedSum,
                            minHeight: 1,
                            backgroundColor: providerBrandColor(prov),
                          }}
                        />
                      ))}
                    </View>
                  </View>
                ) : (
                  <View
                    style={{
                      width: "82%",
                      maxWidth: 32,
                      minWidth: 6,
                      height: totalH,
                      borderTopLeftRadius: 3,
                      borderTopRightRadius: 3,
                      backgroundColor: barAccent,
                      opacity: selectedKey && !active ? 0.5 : 1,
                      borderWidth: active ? 1 : 0,
                      borderColor: c.foreground,
                    }}
                  />
                )
              ) : occupied ? (
                <View
                  style={{
                    width: "82%",
                    maxWidth: 32,
                    minWidth: 6,
                    height: 3,
                    borderRadius: 1.5,
                    backgroundColor: active ? barAccent : c.foregroundMuted,
                    opacity: active ? 1 : 0.45,
                  }}
                />
              ) : (
                <View style={{ width: "60%", maxWidth: 20, height: 1, backgroundColor: c.border }} />
              )}
            </View>
          </Pressable>
        );
      })}
    </View>
  );

  const axisRow = (
    <View
      style={{
        flexDirection: "row",
        gap: items.length > 24 ? 3 : 5,
        paddingHorizontal: 4,
        paddingTop: 5,
        minWidth: needsHorizontalScroll ? items.length * slotWidth : undefined,
        flex: needsHorizontalScroll ? undefined : 1,
      }}
    >
      {items.map((item, idx) => {
        const showLabel = idx % labelStride === 0 || idx === items.length - 1;
        const active = activeItem?.key === item.key;
        return (
          <View
            key={item.key}
            style={{
              flex: needsHorizontalScroll ? undefined : 1,
              width: needsHorizontalScroll ? slotWidth - 4 : undefined,
              alignItems: "center",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: active ? c.foreground : c.foregroundMuted,
                fontSize: 10,
                fontWeight: active ? "700" : "400",
                fontFamily: "monospace",
                fontVariant: ["tabular-nums"],
              }}
            >
              {showLabel ? item.axisLabel : ""}
            </Text>
          </View>
        );
      })}
    </View>
  );

  return (
    <View style={{ gap: 8 }}>
      {/* Selected / Peak Bucket Readout */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        {activeItem ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {activeItem.fullLabel}
            </Text>
            <Text style={{ color: barAccent, fontSize: 12, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {activeItem.valueText}
            </Text>
            {activeItem.detailText ? (
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {activeItem.detailText}
              </Text>
            ) : null}
          </View>
        ) : (
          <View />
        )}

        {stacked && providerLabels ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            {PROVIDERS.map((prov) => (
              <View key={prov} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: providerBrandColor(prov) }} />
                <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{providerLabels[prov]}</Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {/* Plot Area with Y-Axis + Gridlines */}
      <View style={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
        <View style={{ width: 50, height: plotHeight, justifyContent: maxVal > 0 ? "space-between" : "flex-end", alignItems: "flex-end", paddingBottom: 2 }}>
          {yTicks.map((tick, idx) => (
            <Text
              key={idx}
              numberOfLines={1}
              style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
            >
              {formatAxis(tick)}
            </Text>
          ))}
        </View>

        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ position: "relative" }}>
            {/* Horizontal hairline gridlines */}
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                height: plotHeight,
                justifyContent: "space-between",
              }}
            >
              <View style={{ height: 1, backgroundColor: c.border, opacity: 0.45 }} />
              <View style={{ height: 1, backgroundColor: c.border, opacity: 0.45 }} />
              <View style={{ height: 1, backgroundColor: c.border }} />
            </View>

            {needsHorizontalScroll ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View>
                  {barsRow}
                  {axisRow}
                </View>
              </ScrollView>
            ) : (
              <View>
                {barsRow}
                {axisRow}
              </View>
            )}
          </View>
        </View>
      </View>
    </View>
  );
});

export interface DistributionItem {
  id: string;
  label: string;
  sublabel?: string;
  valueText: string;
  secondaryText?: string;
  sharePercent: number;
  provider?: ProviderId | null;
  active?: boolean;
}

/** Proportional horizontal bar list for Model / Vendor / App / Project distribution cards. */
export const DistributionBars = memo(function DistributionBars({
  theme,
  items,
  emptyLabel,
  onSelect,
}: {
  theme: PluginTheme;
  items: readonly DistributionItem[];
  emptyLabel: string;
  onSelect?: (id: string) => void;
}) {
  const c = theme.colors;
  if (items.length === 0) {
    return (
      <View style={{ paddingVertical: 18, alignItems: "center" }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{emptyLabel}</Text>
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      {items.map((item) => {
        const barColor = item.provider ? providerBrandColor(item.provider) : c.accent;
        const inner = (
          <View
            style={{
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: item.active ? barColor : c.border,
              backgroundColor: item.active ? c.surface2 : c.surface1,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {item.provider ? <ProviderLogo provider={item.provider} size={12} /> : null}
              <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 12, fontWeight: item.active ? "700" : "600" }}>
                {item.label}
              </Text>
              <Text style={{ color: c.foreground, fontSize: 11.5, fontWeight: "600", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {item.valueText}
              </Text>
              <Text
                style={{
                  width: 42,
                  textAlign: "right",
                  color: c.foregroundMuted,
                  fontSize: 11,
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatPercentValue(item.sharePercent, 1)}
              </Text>
            </View>
            <ProgressMeter theme={theme} percent={item.sharePercent} color={barColor} height={5} />
            {item.secondaryText || item.sublabel ? (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ flex: 1, color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                  {item.sublabel ?? ""}
                </Text>
                {item.secondaryText ? (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {item.secondaryText}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        );
        if (!onSelect) return <View key={item.id}>{inner}</View>;
        return (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityState={{ selected: Boolean(item.active) }}
            onPress={() => onSelect(item.id)}
            style={({ pressed }) => ({ opacity: pressed ? 0.78 : 1 })}
          >
            {inner}
          </Pressable>
        );
      })}
    </View>
  );
});

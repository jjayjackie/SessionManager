import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { PROVIDERS, type ProviderId } from "../shared/schema";
import type { SpeedPoint } from "../shared/usage-schema";
import { formatPercentValue, formatTimeSeconds } from "./format";
import { ProviderLogo, activeAccentColor, providerBrandColor } from "./ui";
import {
  announcePoliteNative,
  webHiddenHorizontalOverflowStyle,
  webHorizontalScrollStyle,
  webLiveRegionProps,
  webScrollRegionProps,
} from "./web";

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
  const visible = useMemo(() => {
    const slice = points.slice(-36);
    const seenIds = new Map<string, number>();
    const seenTimestamps = new Map<string, number>();
    return slice.map((pt) => {
      const explicitId = pt.id?.trim();
      if (explicitId) {
        const occ = seenIds.get(explicitId) ?? 0;
        seenIds.set(explicitId, occ + 1);
        return { pt, stableKey: occ === 0 ? `id:${explicitId}` : `id:${explicitId}#${occ}` };
      }
      const ts = pt.timestamp ?? "";
      const occ = seenTimestamps.get(ts) ?? 0;
      seenTimestamps.set(ts, occ + 1);
      return { pt, stableKey: `ts:${ts}#${occ}` };
    });
  }, [points]);

  const defaultKey = useMemo(() => {
    if (visible.length === 0) return null;
    let peak = visible[0];
    for (let i = 1; i < visible.length; i += 1) {
      if (visible[i].pt.tokensPerSec >= peak.pt.tokensPerSec) peak = visible[i];
    }
    return peak.stableKey;
  }, [visible]);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);

  const activeEntry = useMemo(() => {
    if (visible.length === 0) return null;
    if (inspectedKey) {
      const inspected = visible.find((entry) => entry.stableKey === inspectedKey);
      if (inspected) return inspected;
    }
    if (selectedKey) {
      const pinned = visible.find((entry) => entry.stableKey === selectedKey);
      if (pinned) return pinned;
    }
    return visible.find((entry) => entry.stableKey === defaultKey) ?? visible[0];
  }, [defaultKey, inspectedKey, selectedKey, visible]);

  const activeKey = activeEntry?.stableKey ?? null;
  const activePoint = activeEntry?.pt ?? null;
  const maxVal = useMemo(() => {
    let best = 0;
    for (const { pt } of visible) if (pt.tokensPerSec > best) best = pt.tokensPerSec;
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
  const maxBarHeight = plotHeight - 8;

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
          height: plotHeight + 7,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: visible.length > 24 ? 2 : 3,
          paddingTop: 6,
          overflow: "hidden",
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        {visible.map(({ pt, stableKey }) => {
          const isSelected = stableKey === activeKey;
          const barH = Math.max(4, Math.min(maxBarHeight, Math.round((pt.tokensPerSec / maxVal) * maxBarHeight)));
          return (
            <Pressable
              key={stableKey}
              accessibilityRole="button"
              accessibilityLabel={`#${pt.index} ${pt.tokensPerSec.toFixed(1)} tok/s`}
              onPress={() => setSelectedKey(stableKey)}
              onHoverIn={() => setInspectedKey(stableKey)}
              onHoverOut={() => setInspectedKey((cur) => (cur === stableKey ? null : cur))}
              onFocus={() => setInspectedKey(stableKey)}
              onBlur={() => setInspectedKey((cur) => (cur === stableKey ? null : cur))}
              style={{
                flex: 1,
                minWidth: 4,
                height: plotHeight,
                justifyContent: "flex-end",
                alignItems: "center",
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
  /** Optional partial-pricing coverage note (e.g. "1/2 priced") shown alongside cost breakdowns. */
  partialCoverageLabel?: string;
  /** True when one or more inactive intervals were omitted before this bucket (e.g. >1000-bucket cap). */
  gapBefore?: boolean;
  /** True when one or more inactive intervals were omitted after this bucket (trailing range cap). */
  gapAfter?: boolean;
}

/** Interactive vertical column/stacked bar chart (inspired by 3.png) with Y-axis ticks and click-to-inspect callout. */
export const BarTrendChart = memo(function BarTrendChart({
  theme,
  items,
  stacked,
  formatAxis,
  formatProviderValue,
  emptyLabel,
  compact,
  providerLabels,
  accentColor,
  scrollLabel,
  prevLabel,
  nextLabel,
  gapNoticeLabel,
  gapBeforeLabel,
  gapAfterLabel,
}: {
  theme: PluginTheme;
  items: readonly TrendBarItem[];
  stacked: boolean;
  formatAxis(value: number, step?: number): string;
  formatProviderValue?: (value: number) => string;
  emptyLabel: string;
  compact: boolean;
  providerLabels?: Record<ProviderId, string>;
  accentColor?: string;
  scrollLabel?: string;
  prevLabel?: string;
  nextLabel?: string;
  gapNoticeLabel?: string;
  gapBeforeLabel?: string;
  gapAfterLabel?: string;
}) {
  const c = theme.colors;
  const barAccent = accentColor ?? activeAccentColor(theme, "all");
  const isMonochromeBar = barAccent === c.foreground;
  const formatPart = formatProviderValue ?? formatAxis;
  const count = items.length;
  const lastIdx = count - 1;
  const firstKey = items[0]?.key ?? "";
  const lastKey = lastIdx >= 0 ? (items[lastIdx]?.key ?? "") : "";
  const scrollSig = `${firstKey}:${lastKey}:${count}`;

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [plotViewportW, setPlotViewportW] = useState(0);
  const plotScrollRef = useRef<NativeScrollView | null>(null);
  const plotScrollXRef = useRef(0);
  const scrolledSigRef = useRef("");
  const prevDefaultKeyRef = useRef("");
  const prevPinnedKeyRef = useRef("");
  const prevFocusedKeyRef = useRef("");
  const awaitingContentWRef = useRef(0);
  const hasObservedScrollRef = useRef(false);
  const prevNeedsScrollRef = useRef(false);
  const prevLayoutRef = useRef({ viewportW: 0, slotStep: 0, contentW: 0 });
  const [measuredContent, setMeasuredContent] = useState<{ expectedW: number; width: number } | null>(null);

  const { maxVal, hasAnyData, hasTimelineGaps } = useMemo(() => {
    let best = 0;
    let occupied = false;
    let gaps = false;
    for (const item of items) {
      if (item.value > best) best = item.value;
      if (item.hasData ?? item.value > 0) occupied = true;
      if (item.gapBefore || item.gapAfter) gaps = true;
    }
    return { maxVal: best, hasAnyData: occupied, hasTimelineGaps: gaps };
  }, [items]);

  const { maxLabelChars, typicalLabelChars } = useMemo(() => {
    let maxChars = 4;
    let minInteriorChars = Infinity;
    for (let i = 0; i < items.length; i += 1) {
      const len = items[i].axisLabel.length;
      if (len > maxChars) maxChars = len;
      if (i > 0 && i < items.length - 1 && len > 0 && len < minInteriorChars) {
        minInteriorChars = len;
      }
    }
    return {
      maxLabelChars: maxChars,
      typicalLabelChars: Number.isFinite(minInteriorChars) ? minInteriorChars : maxChars,
    };
  }, [items]);

  const { activeItem, defaultItem, defaultIndex, pinnedIndex, focusedIndex, hasExplicitSelection } = useMemo(() => {
    if (items.length === 0) {
      return {
        activeItem: null,
        defaultItem: null,
        defaultIndex: 0,
        pinnedIndex: -1,
        focusedIndex: -1,
        hasExplicitSelection: false,
      };
    }
    const hoveredIdx = hoveredKey ? items.findIndex((item) => item.key === hoveredKey) : -1;
    const focusedIdx = focusedKey ? items.findIndex((item) => item.key === focusedKey) : -1;
    const pinnedIdx = selectedKey ? items.findIndex((item) => item.key === selectedKey) : -1;
    let peakIdx = -1;
    let firstOccupiedIdx = -1;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (firstOccupiedIdx < 0 && (item.hasData ?? item.value > 0)) firstOccupiedIdx = i;
      if (peakIdx < 0 || item.value > items[peakIdx].value) peakIdx = i;
    }
    const hasPeak = peakIdx >= 0 && items[peakIdx].value > 0;
    const resolvedDefaultIdx = hasPeak ? peakIdx : firstOccupiedIdx >= 0 ? firstOccupiedIdx : 0;
    const resolvedDefault = hasPeak ? items[peakIdx] : firstOccupiedIdx >= 0 ? items[firstOccupiedIdx] : null;
    const explicitIdx = hoveredIdx >= 0 ? hoveredIdx : focusedIdx >= 0 ? focusedIdx : pinnedIdx;
    return {
      activeItem: explicitIdx >= 0 ? items[explicitIdx] : resolvedDefault,
      defaultItem: resolvedDefault,
      defaultIndex: resolvedDefaultIdx,
      pinnedIndex: pinnedIdx,
      focusedIndex: focusedIdx,
      hasExplicitSelection: explicitIdx >= 0,
    };
  }, [focusedKey, hoveredKey, items, selectedKey]);

  const padX = 4;
  const minSlotWidth = compact ? 8 : 5;
  const minSlotGap = 1;
  const fallbackPlotW = compact ? 280 : 640;
  const measuredPlotW = plotViewportW > 0 ? plotViewportW : fallbackPlotW;
  const minContentW = count > 0 ? count * minSlotWidth + Math.max(0, count - 1) * minSlotGap + padX * 2 : 0;
  const needsHorizontalScroll = count > 0 && minContentW > measuredPlotW;
  const scrollSlotWidth = compact ? 14 : 12;
  const scrollSlotGap = 2;
  const availW = Math.max(1, measuredPlotW - padX * 2);
  const fitApproxStep = count > 0 ? availW / count : availW;
  const slotGap = needsHorizontalScroll
    ? scrollSlotGap
    : fitApproxStep >= 28
      ? 5
      : fitApproxStep >= 16
        ? 3
        : fitApproxStep >= 10
          ? 2
          : minSlotGap;
  const scrollContentW = count > 0 ? count * scrollSlotWidth + Math.max(0, count - 1) * scrollSlotGap + padX * 2 : 0;
  const estimatedSlotW = needsHorizontalScroll
    ? scrollSlotWidth
    : count > 0
      ? Math.max(minSlotWidth, (availW - Math.max(0, count - 1) * slotGap) / count)
      : availW;
  const effectiveSlotStep = Math.max(
    1,
    needsHorizontalScroll ? scrollSlotWidth + scrollSlotGap : (availW + slotGap) / Math.max(1, count),
  );
  const innerRowW = needsHorizontalScroll ? Math.max(1, scrollContentW - padX * 2) : availW;
  const minLabelGap = 10;
  const maxTextW = Math.ceil(maxLabelChars * 6.6);
  const typicalTextW = Math.ceil(typicalLabelChars * 6.6);
  const pinEdge = lastIdx > 0 && Math.ceil((maxTextW + minLabelGap) / effectiveSlotStep) > 1;
  const interiorStride = Math.max(1, Math.ceil((typicalTextW + minLabelGap) / effectiveSlotStep));
  const barMinWidth = Math.max(2, Math.min(6, Math.floor(estimatedSlotW * 0.72)));
  const barWidthPct: `${number}%` = estimatedSlotW < 10 ? "84%" : "82%";
  const barRadius = estimatedSlotW >= 10 ? 3 : 2;
  const showInactiveOutline = estimatedSlotW >= 10;

  const defaultKey = defaultItem?.key ?? "";
  const hasValidPinned = pinnedIndex >= 0;
  const hasValidFocused = focusedIndex >= 0;
  const measuredContentW = measuredContent && measuredContent.expectedW === scrollContentW ? measuredContent.width : 0;

  const visibleLabelIndices = useMemo(() => {
    const shown = new Set<number>();
    if (count <= 0) return shown;
    if (!pinEdge) {
      for (let i = 0; i < count; i += 1) shown.add(i);
      return shown;
    }
    const textWAt = (idx: number) => Math.ceil(Math.max(4, items[idx]?.axisLabel.length ?? 4) * 6.6);
    const boxFor = (idx: number): [number, number] => {
      const w = textWAt(idx);
      if (idx === 0) return [0, w];
      if (idx === lastIdx) return [innerRowW - w, innerRowW];
      const center = estimatedSlotW / 2 + idx * effectiveSlotStep;
      return [center - w / 2, center + w / 2];
    };
    const reserved: Array<[number, number]> = [];
    const canPlace = (box: [number, number]) =>
      box[0] >= 0 &&
      box[1] <= innerRowW &&
      reserved.every(([a, b]) => box[1] + minLabelGap <= a || box[0] >= b + minLabelGap);

    const firstBox = boxFor(0);
    shown.add(0);
    reserved.push(firstBox);

    const lastBox = boxFor(lastIdx);
    if (canPlace(lastBox)) {
      shown.add(lastIdx);
      reserved.push(lastBox);
    }

    // Reserve interior year-rollover markers (e.g. "2026-01-01") first so cross-year transitions stay explicit.
    if (maxLabelChars > typicalLabelChars) {
      for (let idx = 1; idx < lastIdx; idx += 1) {
        if (items[idx].axisLabel.length <= typicalLabelChars) continue;
        const box = boxFor(idx);
        if (canPlace(box)) {
          shown.add(idx);
          reserved.push(box);
        }
      }
    }

    let idx = 1;
    while (idx < lastIdx) {
      if (shown.has(idx)) {
        idx += interiorStride;
        continue;
      }
      const box = boxFor(idx);
      if (canPlace(box)) {
        shown.add(idx);
        reserved.push(box);
        idx += interiorStride;
      } else {
        idx += 1;
      }
    }
    return shown;
  }, [
    count,
    effectiveSlotStep,
    estimatedSlotW,
    innerRowW,
    interiorStride,
    items,
    lastIdx,
    maxLabelChars,
    minLabelGap,
    pinEdge,
    typicalLabelChars,
  ]);

  // Prune interaction keys only if their bucket disappeared during a live refresh; preserve existing
  // pins and keyboard focus while the same range stays mounted.
  useEffect(() => {
    setSelectedKey((cur) => (cur && items.some((item) => item.key === cur) ? cur : null));
    setHoveredKey((cur) => (cur && items.some((item) => item.key === cur) ? cur : null));
    setFocusedKey((cur) => (cur && items.some((item) => item.key === cur) ? cur : null));
  }, [items]);

  useEffect(() => {
    if (count === 0 || !hasAnyData) {
      scrolledSigRef.current = "";
      prevDefaultKeyRef.current = "";
      prevPinnedKeyRef.current = "";
      prevFocusedKeyRef.current = "";
      awaitingContentWRef.current = 0;
      hasObservedScrollRef.current = false;
      prevNeedsScrollRef.current = false;
      prevLayoutRef.current = { viewportW: 0, slotStep: 0, contentW: 0 };
      plotScrollXRef.current = 0;
      setMeasuredContent((cur) => (cur === null ? cur : null));
      return;
    }
    if (plotViewportW <= 0) return;

    const scrollStep = scrollSlotWidth + scrollSlotGap;
    const effectiveContentW = measuredContentW > 0 ? Math.max(scrollContentW, measuredContentW) : scrollContentW;
    const maxScrollX = Math.max(0, effectiveContentW - plotViewportW);
    const targetXForIndex = (idx: number) => {
      const centerX = padX + idx * scrollStep + scrollSlotWidth / 2;
      return Math.max(0, Math.min(maxScrollX, Math.round(centerX - plotViewportW * 0.8)));
    };
    const ensureIndexVisible = (idx: number) => {
      const slotLeft = padX + idx * scrollStep;
      const slotRight = slotLeft + scrollSlotWidth;
      const visibleLeft = Math.max(0, Math.min(maxScrollX, plotScrollXRef.current));
      const visibleRight = visibleLeft + plotViewportW;
      if (slotLeft < visibleLeft || slotRight > visibleRight) {
        const nextX = targetXForIndex(idx);
        plotScrollXRef.current = nextX;
        plotScrollRef.current?.scrollTo({ x: nextX, animated: false });
      }
    };

    const wasInitialized = scrolledSigRef.current !== "";
    const sigChanged = scrolledSigRef.current !== scrollSig;
    const defaultKeyChanged = prevDefaultKeyRef.current !== "" && prevDefaultKeyRef.current !== defaultKey;
    prevDefaultKeyRef.current = defaultKey;
    const currentPinnedKey = selectedKey ?? "";
    const pinnedKeyChanged = prevPinnedKeyRef.current !== currentPinnedKey;
    prevPinnedKeyRef.current = currentPinnedKey;
    const currentFocusedKey = focusedKey ?? "";
    const focusedKeyChanged = prevFocusedKeyRef.current !== currentFocusedKey;
    prevFocusedKeyRef.current = currentFocusedKey;
    const enteredScrollMode = !prevNeedsScrollRef.current && needsHorizontalScroll;
    prevNeedsScrollRef.current = needsHorizontalScroll;
    const layoutChanged =
      prevLayoutRef.current.viewportW !== plotViewportW ||
      prevLayoutRef.current.slotStep !== scrollStep ||
      prevLayoutRef.current.contentW !== measuredContentW;
    prevLayoutRef.current = { viewportW: plotViewportW, slotStep: scrollStep, contentW: measuredContentW };

    if (!needsHorizontalScroll) {
      scrolledSigRef.current = scrollSig;
      awaitingContentWRef.current = 0;
      hasObservedScrollRef.current = false;
      setMeasuredContent((cur) => (cur === null ? cur : null));
      if (plotScrollXRef.current !== 0) {
        plotScrollXRef.current = 0;
        plotScrollRef.current?.scrollTo({ x: 0, animated: false });
      }
      return;
    }

    const activeTargetIdx = hasValidFocused ? focusedIndex : hasValidPinned ? pinnedIndex : defaultIndex;

    if (sigChanged || enteredScrollMode) {
      scrolledSigRef.current = scrollSig;
      if (wasInitialized && !enteredScrollMode) {
        if (hasValidFocused) {
          ensureIndexVisible(focusedIndex);
          return;
        }
        if (hasValidPinned) {
          ensureIndexVisible(pinnedIndex);
          return;
        }
        if (hasObservedScrollRef.current) {
          plotScrollXRef.current = Math.max(0, Math.min(maxScrollX, plotScrollXRef.current));
          return;
        }
      }
      const nextX = targetXForIndex(activeTargetIdx);
      hasObservedScrollRef.current = false;
      awaitingContentWRef.current = measuredContentW > 0 ? 0 : scrollContentW;
      plotScrollXRef.current = nextX;
      plotScrollRef.current?.scrollTo({ x: nextX, animated: false });
      return;
    }

    if (awaitingContentWRef.current === scrollContentW && measuredContentW > 0) {
      awaitingContentWRef.current = 0;
      if (!hasObservedScrollRef.current) {
        const nextX = targetXForIndex(activeTargetIdx);
        plotScrollXRef.current = nextX;
        plotScrollRef.current?.scrollTo({ x: nextX, animated: false });
        return;
      }
    }

    if (focusedKeyChanged && hasValidFocused) {
      ensureIndexVisible(focusedIndex);
      return;
    }

    if (pinnedKeyChanged && hasValidPinned) {
      ensureIndexVisible(pinnedIndex);
      return;
    }

    if (layoutChanged) {
      if (hasValidFocused) {
        ensureIndexVisible(focusedIndex);
      } else if (hasValidPinned) {
        ensureIndexVisible(pinnedIndex);
      } else if (!hasObservedScrollRef.current) {
        ensureIndexVisible(defaultIndex);
      } else {
        plotScrollXRef.current = Math.max(0, Math.min(maxScrollX, plotScrollXRef.current));
      }
      return;
    }

    if (!hasValidPinned && !hasValidFocused && defaultKeyChanged) {
      ensureIndexVisible(defaultIndex);
    }
  }, [
    count,
    defaultIndex,
    defaultKey,
    focusedIndex,
    focusedKey,
    hasAnyData,
    hasValidFocused,
    hasValidPinned,
    measuredContentW,
    needsHorizontalScroll,
    padX,
    pinnedIndex,
    plotViewportW,
    scrollContentW,
    scrollSig,
    scrollSlotGap,
    scrollSlotWidth,
    selectedKey,
  ]);

  if (count === 0 || !hasAnyData) {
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
  const innerPlotHeight = plotHeight - 2;
  const scaleMax = maxVal > 0 ? maxVal : 1;
  const yTicks = maxVal > 0 ? [maxVal, maxVal / 2, 0] : [0];

  const barsRow = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        height: plotHeight,
        flexShrink: 0,
        paddingTop: 1,
        paddingBottom: 1,
        gap: slotGap,
        paddingHorizontal: padX,
        overflow: "hidden",
        width: needsHorizontalScroll ? scrollContentW : "100%",
      }}
    >
      {items.map((item) => {
        const active = activeItem?.key === item.key;
        const maxBarH = innerPlotHeight;
        const totalH = item.value > 0 ? Math.max(3, Math.min(maxBarH, Math.round((item.value / scaleMax) * maxBarH))) : 0;
        const showStacked = stacked && item.providerValues && item.value > 0;
        const occupied = item.hasData ?? item.value > 0;
        const stackedParts = showStacked
          ? PROVIDERS.map((prov) => ({ prov, part: item.providerValues?.[prov] ?? 0 })).filter((entry) => entry.part > 0)
          : [];
        const stackedTotal = stackedParts.reduce((sum, entry) => sum + entry.part, 0);
        const stackedA11y =
          showStacked && providerLabels && stackedParts.length > 0
            ? ` (${stackedParts.map(({ prov, part }) => `${providerLabels[prov]} ${formatPart(part)}`).join(", ")}${item.partialCoverageLabel ? `; ${item.partialCoverageLabel}` : ""})`
            : item.partialCoverageLabel
              ? ` (${item.partialCoverageLabel})`
              : "";
        const gapNotes = [
          item.gapBefore && gapBeforeLabel ? gapBeforeLabel : null,
          item.gapAfter && gapAfterLabel ? gapAfterLabel : null,
        ].filter(Boolean);
        const gapA11y = gapNotes.length > 0 ? `, ${gapNotes.join(", ")}` : "";
        return (
          <Pressable
            key={item.key}
            accessibilityRole="button"
            accessibilityLabel={`${item.fullLabel}: ${item.valueText}${stackedA11y}${gapA11y}`}
            onPress={() => {
              setSelectedKey(item.key);
              setLiveAnnouncement("");
            }}
            onHoverIn={() => setHoveredKey(item.key)}
            onHoverOut={() => setHoveredKey((cur) => (cur === item.key ? null : cur))}
            onFocus={() => setFocusedKey(item.key)}
            onBlur={() => setFocusedKey((cur) => (cur === item.key ? null : cur))}
            style={{
              flex: needsHorizontalScroll ? undefined : 1,
              minWidth: needsHorizontalScroll ? undefined : 0,
              width: needsHorizontalScroll ? scrollSlotWidth : undefined,
              flexShrink: needsHorizontalScroll ? 0 : undefined,
              height: innerPlotHeight,
              justifyContent: "flex-end",
              alignItems: "center",
              position: "relative",
              zIndex: active ? 2 : 0,
            }}
          >
            {item.gapBefore ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: -Math.max(1, Math.ceil(slotGap / 2)),
                  top: 4,
                  bottom: 2,
                  width: 1,
                  borderLeftWidth: 1,
                  borderStyle: "dashed",
                  borderColor: c.foregroundMuted,
                  opacity: 0.65,
                }}
              />
            ) : null}
            {item.gapAfter ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  right: -Math.max(1, Math.ceil(slotGap / 2)),
                  top: 4,
                  bottom: 2,
                  width: 1,
                  borderRightWidth: 1,
                  borderStyle: "dashed",
                  borderColor: c.foregroundMuted,
                  opacity: 0.65,
                }}
              />
            ) : null}
            <View
              style={{
                width: "100%",
                height: innerPlotHeight,
                justifyContent: "flex-end",
                alignItems: "center",
              }}
            >
              {totalH > 0 ? (
                showStacked && stackedParts.length > 0 ? (
                  <View
                    style={{
                      width: barWidthPct,
                      maxWidth: 32,
                      minWidth: barMinWidth,
                      height: totalH,
                      position: "relative",
                    }}
                  >
                    <View
                      style={{
                        width: "100%",
                        height: "100%",
                        borderTopLeftRadius: barRadius,
                        borderTopRightRadius: barRadius,
                        overflow: "hidden",
                        justifyContent: "flex-end",
                      }}
                    >
                      {stackedParts.map(({ prov, part }) => (
                        <View
                          key={prov}
                          style={{
                            width: "100%",
                            flexGrow: stackedTotal > 0 ? (part / stackedTotal) * 1000 : 1,
                            flexBasis: 0,
                            backgroundColor: providerBrandColor(prov),
                          }}
                        />
                      ))}
                    </View>
                    {active || showInactiveOutline ? (
                      <View
                        pointerEvents="none"
                        style={
                          active
                            ? {
                                position: "absolute",
                                top: -1.5,
                                right: -1.5,
                                bottom: -1,
                                left: -1.5,
                                borderWidth: 1.5,
                                borderColor: c.foreground,
                                borderTopLeftRadius: barRadius + 1,
                                borderTopRightRadius: barRadius + 1,
                              }
                            : {
                                position: "absolute",
                                top: -1,
                                right: -1,
                                bottom: 0,
                                left: -1,
                                borderWidth: 1,
                                borderBottomWidth: 0,
                                borderColor: c.foregroundMuted,
                                borderTopLeftRadius: barRadius + 1,
                                borderTopRightRadius: barRadius + 1,
                              }
                        }
                      />
                    ) : null}
                  </View>
                ) : (
                  <View
                    style={{
                      width: barWidthPct,
                      maxWidth: 32,
                      minWidth: barMinWidth,
                      height: totalH,
                      position: "relative",
                    }}
                  >
                    <View
                      style={{
                        width: "100%",
                        height: "100%",
                        borderTopLeftRadius: barRadius,
                        borderTopRightRadius: barRadius,
                        backgroundColor: barAccent,
                        opacity: isMonochromeBar
                          ? hasExplicitSelection
                            ? active
                              ? 0.96
                              : 0.56
                            : 0.78
                          : 1,
                      }}
                    />
                    {active || (!isMonochromeBar && showInactiveOutline) ? (
                      <View
                        pointerEvents="none"
                        style={
                          active
                            ? {
                                position: "absolute",
                                top: -1.5,
                                right: -1.5,
                                bottom: -1,
                                left: -1.5,
                                borderWidth: 1.5,
                                borderColor: c.foreground,
                                borderTopLeftRadius: barRadius + 1,
                                borderTopRightRadius: barRadius + 1,
                              }
                            : {
                                position: "absolute",
                                top: -1,
                                right: -1,
                                bottom: 0,
                                left: -1,
                                borderWidth: 1,
                                borderBottomWidth: 0,
                                borderColor: c.foregroundMuted,
                                borderTopLeftRadius: barRadius + 1,
                                borderTopRightRadius: barRadius + 1,
                              }
                        }
                      />
                    ) : null}
                  </View>
                )
              ) : occupied ? (
                <View
                  style={{
                    width: barWidthPct,
                    maxWidth: 32,
                    minWidth: barMinWidth,
                    height: 3,
                    position: "relative",
                  }}
                >
                  <View
                    style={{
                      width: "100%",
                      height: "100%",
                      borderRadius: 1.5,
                      backgroundColor: active ? c.foreground : c.foregroundMuted,
                    }}
                  />
                  {active ? (
                    <View
                      pointerEvents="none"
                      style={{
                        position: "absolute",
                        top: -1.5,
                        right: -1.5,
                        bottom: -1.5,
                        left: -1.5,
                        borderWidth: 1.5,
                        borderColor: c.foreground,
                        borderRadius: 3,
                      }}
                    />
                  ) : null}
                </View>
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
        flexShrink: 0,
        gap: slotGap,
        paddingHorizontal: padX,
        paddingTop: 6,
        width: needsHorizontalScroll ? scrollContentW : "100%",
      }}
    >
      {items.map((item, idx) => {
        const showLabel = visibleLabelIndices.has(idx);
        const active = activeItem?.key === item.key;
        const itemLabelW = Math.min(innerRowW, Math.ceil(Math.max(4, item.axisLabel.length) * 6.6) + 18);
        const itemHalfSpread = Math.ceil(itemLabelW / 2);
        const textStyle = {
          color: active ? c.foreground : c.foregroundMuted,
          fontSize: 10,
          lineHeight: 14,
          fontWeight: active ? ("700" as const) : ("400" as const),
          fontFamily: "monospace",
          fontVariant: ["tabular-nums" as const],
        };
        return (
          <View
            key={item.key}
            style={{
              flex: needsHorizontalScroll ? undefined : 1,
              minWidth: needsHorizontalScroll ? undefined : 0,
              width: needsHorizontalScroll ? scrollSlotWidth : undefined,
              flexShrink: needsHorizontalScroll ? 0 : undefined,
              height: 15,
              position: "relative",
              overflow: "visible",
              alignItems: "center",
            }}
          >
            {showLabel ? (
              pinEdge && idx === 0 ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: itemLabelW,
                    alignItems: "flex-start",
                  }}
                >
                  <Text numberOfLines={1} style={textStyle}>
                    {item.axisLabel}
                  </Text>
                </View>
              ) : pinEdge && idx === lastIdx ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    right: 0,
                    top: 0,
                    width: itemLabelW,
                    alignItems: "flex-end",
                  }}
                >
                  <Text numberOfLines={1} style={textStyle}>
                    {item.axisLabel}
                  </Text>
                </View>
              ) : (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: -itemHalfSpread,
                    right: -itemHalfSpread,
                    top: 0,
                    alignItems: "center",
                  }}
                >
                  <Text numberOfLines={1} style={textStyle}>
                    {item.axisLabel}
                  </Text>
                </View>
              )
            ) : null}
          </View>
        );
      })}
    </View>
  );

  const navIndex = hasValidPinned ? pinnedIndex : hasValidFocused ? focusedIndex : defaultIndex;
  const canStepPrev = count > 1 && navIndex > 0;
  const canStepNext = count > 1 && navIndex < lastIdx;
  const stepSelectedBucket = (delta: -1 | 1) => {
    const nextIdx = Math.max(0, Math.min(lastIdx, navIndex + delta));
    const target = items[nextIdx];
    if (!target) return;
    setSelectedKey(target.key);
    setHoveredKey(null);
    const stackedBreakdown =
      stacked && target.providerValues && providerLabels
        ? PROVIDERS.map((prov) => ({ prov, part: target.providerValues?.[prov] ?? 0 }))
            .filter((entry) => entry.part > 0)
            .map(({ prov, part }) => `${providerLabels[prov]} ${formatPart(part)}`)
            .join(", ")
        : "";
    const extraParts = [
      target.detailText || null,
      stackedBreakdown || null,
      target.partialCoverageLabel || null,
      target.gapBefore && gapBeforeLabel ? gapBeforeLabel : null,
      target.gapAfter && gapAfterLabel ? gapAfterLabel : null,
    ].filter(Boolean);
    const announcement =
      extraParts.length > 0
        ? `${target.fullLabel}: ${target.valueText}, ${extraParts.join("; ")}`
        : `${target.fullLabel}: ${target.valueText}`;
    setLiveAnnouncement(announcement);
    announcePoliteNative(announcement);
  };

  return (
    <View style={{ gap: 8 }}>
      {/* Polite screen-reader live region updated only on explicit Prev/Next navigation (never on hover) */}
      <View
        pointerEvents="none"
        style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", opacity: 0 }}
        {...webLiveRegionProps()}
      >
        <Text>{liveAnnouncement}</Text>
      </View>
      {/* Selected / Peak Bucket Readout (single-line scaled rows so hovering never shifts the plot or clips scaled text) */}
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator
            style={[{ flex: 1, minWidth: 0, flexGrow: 1 }, webHorizontalScrollStyle]}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            {...webScrollRegionProps(scrollLabel)}
          >
            {activeItem ? (
              <>
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {activeItem.fullLabel}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  {!stacked && !isMonochromeBar ? (
                    <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: barAccent }} />
                  ) : null}
                  <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {activeItem.valueText}
                  </Text>
                </View>
                {activeItem.detailText ? (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {activeItem.detailText}
                  </Text>
                ) : null}
                {!stacked && activeItem.partialCoverageLabel ? (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {`(${activeItem.partialCoverageLabel})`}
                  </Text>
                ) : null}
              </>
            ) : (
              <Text
                numberOfLines={1}
                aria-hidden
                importantForAccessibility="no-hide-descendants"
                style={{ color: c.foreground, fontSize: 12, fontFamily: "monospace", opacity: 0 }}
              >
                {"\u00A0"}
              </Text>
            )}
          </ScrollView>

          {count > 1 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={prevLabel ?? "Previous"}
                disabled={!canStepPrev}
                accessibilityState={{ disabled: !canStepPrev }}
                hitSlop={4}
                onPress={() => stepSelectedBucket(-1)}
                style={({ pressed }) => ({
                  width: 28,
                  height: 28,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: pressed ? c.surface2 : c.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: canStepPrev ? 1 : 0.35,
                })}
              >
                <Icon name="ChevronLeft" size={14} color={c.foreground} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={nextLabel ?? "Next"}
                disabled={!canStepNext}
                accessibilityState={{ disabled: !canStepNext }}
                hitSlop={4}
                onPress={() => stepSelectedBucket(1)}
                style={({ pressed }) => ({
                  width: 28,
                  height: 28,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: pressed ? c.surface2 : c.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: canStepNext ? 1 : 0.35,
                })}
              >
                <Icon name="ChevronRight" size={14} color={c.foreground} />
              </Pressable>
            </View>
          ) : null}
        </View>

        {stacked && providerLabels ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator
            style={[{ flexGrow: 0 }, webHorizontalScrollStyle]}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 12 }}
            {...webScrollRegionProps(scrollLabel)}
          >
            {PROVIDERS.map((prov) => {
              const part = activeItem?.providerValues?.[prov] ?? 0;
              return (
                <View key={prov} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: providerBrandColor(prov) }} />
                  <Text numberOfLines={1} style={{ color: part > 0 ? c.foreground : c.foregroundMuted, fontSize: 11 }}>
                    {providerLabels[prov]}
                  </Text>
                  {part > 0 ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        color: c.foreground,
                        fontSize: 11,
                        fontWeight: "600",
                        fontFamily: "monospace",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {formatPart(part)}
                    </Text>
                  ) : null}
                </View>
              );
            })}
            {activeItem?.partialCoverageLabel ? (
              <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {`· ${activeItem.partialCoverageLabel}`}
              </Text>
            ) : null}
          </ScrollView>
        ) : null}
      </View>

      {/* Plot Area with Y-Axis + Gridlines */}
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View style={{ width: 50, height: plotHeight, justifyContent: maxVal > 0 ? "space-between" : "flex-end", alignItems: "flex-end" }}>
          {yTicks.map((tick, idx) => (
            <Text
              key={idx}
              numberOfLines={1}
              style={{ color: c.foregroundMuted, fontSize: 10, lineHeight: 12, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
            >
              {formatAxis(tick, maxVal > 0 ? maxVal / 2 : undefined)}
            </Text>
          ))}
        </View>

        <View
          style={{ flex: 1, minWidth: 0 }}
          onLayout={(event) => {
            const width = Math.floor(event.nativeEvent.layout.width);
            if (width > 0 && width !== plotViewportW) setPlotViewportW(width);
          }}
        >
          <View style={{ position: "relative" }}>
            {/* Horizontal hairline gridlines aligned 1:1 with plotHeight (100% / 50% / 0% baseline) */}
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

            <ScrollView
              ref={plotScrollRef}
              horizontal
              scrollEnabled={needsHorizontalScroll}
              showsHorizontalScrollIndicator={needsHorizontalScroll}
              scrollEventThrottle={16}
              style={
                needsHorizontalScroll
                  ? { width: "100%" }
                  : [{ width: "100%", overflow: "hidden" }, webHiddenHorizontalOverflowStyle]
              }
              contentContainerStyle={needsHorizontalScroll ? { paddingBottom: 6 } : { width: "100%" }}
              onScroll={(event) => {
                if (!needsHorizontalScroll) return;
                const nextX = event.nativeEvent.contentOffset.x;
                plotScrollXRef.current = nextX;
                if (awaitingContentWRef.current === scrollContentW && measuredContentW === 0) {
                  return;
                }
                hasObservedScrollRef.current = true;
                awaitingContentWRef.current = 0;
              }}
              onContentSizeChange={(width) => {
                if (!needsHorizontalScroll) return;
                const contentW = Math.floor(width);
                if (contentW >= scrollContentW - 2 && contentW <= scrollContentW + 16) {
                  setMeasuredContent((cur) =>
                    cur && cur.expectedW === scrollContentW && cur.width === contentW
                      ? cur
                      : { expectedW: scrollContentW, width: contentW },
                  );
                }
              }}
              {...(needsHorizontalScroll ? webScrollRegionProps(scrollLabel) : undefined)}
            >
              <View style={{ width: needsHorizontalScroll ? scrollContentW : "100%" }}>
                {barsRow}
                {axisRow}
              </View>
            </ScrollView>
          </View>
        </View>
      </View>

      {hasTimelineGaps && gapNoticeLabel ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 58 }}>
          <View
            style={{
              width: 10,
              height: 0,
              borderTopWidth: 1,
              borderStyle: "dashed",
              borderColor: c.foregroundMuted,
              opacity: 0.75,
            }}
          />
          <Text style={{ color: c.foregroundMuted, fontSize: 10.5 }}>{gapNoticeLabel}</Text>
        </View>
      ) : null}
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
        const barColor = item.provider ? providerBrandColor(item.provider) : c.foregroundMuted;
        const activeBorderColor = item.provider ? barColor : c.foreground;
        const inner = (
          <View
            style={{
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: item.active ? activeBorderColor : c.border,
              backgroundColor: item.active ? c.surface2 : c.surface1,
              minWidth: 0,
              overflow: "hidden",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              {item.provider ? <ProviderLogo provider={item.provider} size={12} /> : null}
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, fontWeight: item.active ? "700" : "600" }}
              >
                {item.label}
              </Text>
              <Text
                numberOfLines={1}
                style={{ flexShrink: 0, color: c.foreground, fontSize: 11.5, fontWeight: "600", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
              >
                {item.valueText}
              </Text>
              <Text
                numberOfLines={1}
                style={{
                  width: 42,
                  flexShrink: 0,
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
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ flex: 1, minWidth: 0, color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}
                >
                  {item.sublabel ?? ""}
                </Text>
                {item.secondaryText ? (
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={{ flexShrink: 1, minWidth: 0, color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}
                  >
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

export interface HeatmapDayItem {
  /** Local calendar date key in `YYYY-MM-DD` format (matches daily `UsageBucket.label`). */
  date: string;
  /** Display label for the selected-day readout (defaults to `date`). */
  fullLabel?: string;
  /** Numeric intensity value for the currently active KPI metric. */
  value: number;
  /** Formatted primary metric value (e.g. "12.4M", "$4.20", "93.6%"). */
  valueText: string;
  /** Formatted secondary breakdown (requests · tokens · cost · cache hit). */
  detailText: string;
  /** True when the active KPI metric has a concrete measurement for this day (used for intensity scaling). */
  hasData?: boolean;
  /** True when the day has any recorded requests, even if the active KPI metric is unavailable/unpriced. */
  hasActivity?: boolean;
  /** Optional per-provider breakdown for the active stackable metric, surfaced in the day readout bar. */
  providerValues?: Record<ProviderId, number>;
  /** Optional partial-pricing coverage note (e.g. "1/2 priced") shown alongside cost attribution shares. */
  partialCoverageLabel?: string;
}

export interface UsageHeatmapProps {
  theme: PluginTheme;
  items: readonly HeatmapDayItem[];
  locale: string;
  emptyLabel: string;
  lessLabel: string;
  moreLabel: string;
  noActivityLabel: string;
  /** Optional static fallback active-days label; prefer `formatActiveDays` so multi-year views stay exact. */
  activeDaysLabel?: string;
  /** Formats the active-day count for the currently displayed heatmap window/year. */
  formatActiveDays?: (count: number) => string;
  compact: boolean;
  accentColor?: string;
  /** Optional provider display labels for the inline multi-provider readout breakdown in "All" mode. */
  providerLabels?: Record<ProviderId, string>;
  /** Optional inclusive local end date (`YYYY-MM-DD`) anchoring the right edge (defaults to local today). */
  endDate?: string;
}

const HEATMAP_DAY_MS = 86_400_000;
const HEATMAP_TIERS = [0, 1, 2, 3, 4] as const;
const HEATMAP_TIER_OPACITY: Record<0 | 1 | 2 | 3 | 4, number> = {
  0: 0,
  1: 0.34,
  2: 0.56,
  3: 0.78,
  4: 1,
};
/** Monochrome luminance ramp for "All" heatmaps calibrated so even tier 1 exceeds 3:1 contrast against empty cells. */
const HEATMAP_MONO_OPACITY: Record<0 | 1 | 2 | 3 | 4, number> = {
  0: 0,
  1: 0.5,
  2: 0.66,
  3: 0.82,
  4: 0.96,
};

function parseIsoDateKey(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return utc;
}

function formatUtcDateKey(utcMs: number): string {
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localTodayUtcMs(): number {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

function formatUtcMonthShort(year: number, monthIndex: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(year, monthIndex, 15)));
  } catch {
    return locale.toLowerCase().startsWith("zh") ? `${monthIndex + 1}月` : String(monthIndex + 1);
  }
}

/** Shared share formatter reserving `100%` strictly for sole contributors (e.g., 99.6% / 0.4% -> `>99%` / `<1%`). */
function formatProviderShare(val: number, total: number, contributorCount: number): string {
  const pct = (val / total) * 100;
  if (pct > 0 && pct < 1) return "<1%";
  if (contributorCount > 1 && pct > 99) return ">99%";
  return `${Math.round(pct)}%`;
}

interface HeatmapCell {
  dateKey: string;
  item: HeatmapDayItem | null;
  level: 0 | 1 | 2 | 3 | 4;
  hasActivity: boolean;
  hasMetric: boolean;
  isOutsideWindow: boolean;
}

interface HeatmapWeek {
  key: string;
  days: HeatmapCell[];
}

/** GitHub-contribution-style daily activity heatmap using pure Paseo theme tokens and accent opacity tiers. */
export const UsageHeatmap = memo(function UsageHeatmap({
  theme,
  items,
  locale,
  emptyLabel,
  lessLabel,
  moreLabel,
  noActivityLabel,
  activeDaysLabel,
  formatActiveDays,
  compact,
  accentColor,
  providerLabels,
  endDate,
}: UsageHeatmapProps) {
  const c = theme.colors;
  const heatAccent = accentColor ?? activeAccentColor(theme, "all");
  const isMonochrome = heatAccent === c.foreground;
  const tierOpacities = isMonochrome ? HEATMAP_MONO_OPACITY : HEATMAP_TIER_OPACITY;
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [scrollViewportW, setScrollViewportW] = useState(0);
  const [measuredContent, setMeasuredContent] = useState<{ gridKey: string; width: number } | null>(null);
  const scrollRef = useRef<NativeScrollView | null>(null);
  const scrollXRef = useRef<number>(0);
  const hasObservedScrollRef = useRef<boolean>(false);
  const awaitingContentForGridKeyRef = useRef<string>("");
  const prevLayoutRef = useRef<{ viewportW: number; colStep: number; contentW: number }>({
    viewportW: 0,
    colStep: 0,
    contentW: 0,
  });
  const scrolledSigRef = useRef<string>("");
  const prevDefaultDateRef = useRef<string>("");

  const parsed = useMemo(() => {
    const byDate = new Map<string, HeatmapDayItem>();
    const activeYearsSet = new Set<number>();
    let hasAnyActivity = false;
    let earliestActiveUtc: number | null = null;
    let latestItemUtc: number | null = null;

    for (const item of items) {
      const utc = parseIsoDateKey(item.date);
      if (utc === null) continue;
      const dateKey = formatUtcDateKey(utc);
      byDate.set(dateKey, item);
      if (latestItemUtc === null || utc > latestItemUtc) latestItemUtc = utc;
      const isActive = item.hasActivity ?? item.hasData ?? item.value > 0;
      if (isActive) {
        hasAnyActivity = true;
        activeYearsSet.add(new Date(utc).getUTCFullYear());
        if (earliestActiveUtc === null || utc < earliestActiveUtc) earliestActiveUtc = utc;
      }
    }

    const parsedEnd = endDate ? parseIsoDateKey(endDate) : null;
    let endUtc = parsedEnd ?? localTodayUtcMs();
    if (latestItemUtc !== null && latestItemUtc > endUtc) endUtc = latestItemUtc;

    const endDow = new Date(endUtc).getUTCDay();
    const endWeekSunday = endUtc - endDow * HEATMAP_DAY_MS;
    const trailing52Start = endWeekSunday - 51 * 7 * HEATMAP_DAY_MS;
    const needsYearTabs = earliestActiveUtc !== null && earliestActiveUtc < trailing52Start;
    const availableYears = [...activeYearsSet].sort((a, b) => b - a);

    return {
      byDate,
      hasAnyActivity,
      endUtc,
      endWeekSunday,
      trailing52Start,
      needsYearTabs,
      availableYears,
    };
  }, [endDate, items]);

  const activeYear = parsed.needsYearTabs
    ? selectedYear !== null && parsed.availableYears.includes(selectedYear)
      ? selectedYear
      : (parsed.availableYears[0] ?? new Date(parsed.endUtc).getUTCFullYear())
    : null;

  const grid = useMemo(() => {
    const endYear = new Date(parsed.endUtc).getUTCFullYear();
    const windowStartUtc = activeYear !== null ? Date.UTC(activeYear, 0, 1) : parsed.trailing52Start;
    const windowEndUtc =
      activeYear !== null
        ? activeYear === endYear
          ? Math.min(Date.UTC(activeYear, 11, 31), parsed.endUtc)
          : Date.UTC(activeYear, 11, 31)
        : parsed.endUtc;
    const gridStartUtc = windowStartUtc - new Date(windowStartUtc).getUTCDay() * HEATMAP_DAY_MS;
    const gridEndWeekSunday = windowEndUtc - new Date(windowEndUtc).getUTCDay() * HEATMAP_DAY_MS;

    // Compute scale from metric-bearing days only, while deriving activity counts and default selection from request presence.
    let windowMaxVal = 0;
    let activeDayCount = 0;
    let latestMetricKey: string | null = null;
    let latestMetricUtc = -Infinity;
    let latestActiveKey: string | null = null;
    let latestActiveUtc = -Infinity;

    for (let dayUtc = windowStartUtc; dayUtc <= windowEndUtc; dayUtc += HEATMAP_DAY_MS) {
      const dateKey = formatUtcDateKey(dayUtc);
      const item = parsed.byDate.get(dateKey);
      if (!item) continue;
      const isActive = item.hasActivity ?? item.hasData ?? item.value > 0;
      const hasMetric = item.hasData ?? item.value > 0;
      if (isActive) {
        activeDayCount += 1;
        if (dayUtc >= latestActiveUtc) {
          latestActiveUtc = dayUtc;
          latestActiveKey = dateKey;
        }
      }
      if (hasMetric) {
        if (item.value > windowMaxVal) windowMaxVal = item.value;
        if (dayUtc >= latestMetricUtc) {
          latestMetricUtc = dayUtc;
          latestMetricKey = dateKey;
        }
      }
    }

    const weeks: HeatmapWeek[] = [];
    const monthLabels: Array<{ weekIdx: number; label: string }> = [];
    let lastLabeledWeek = -10;
    let prevMonthKey = "";

    for (let weekSunday = gridStartUtc, weekIdx = 0; weekSunday <= gridEndWeekSunday; weekSunday += 7 * HEATMAP_DAY_MS, weekIdx += 1) {
      const days: HeatmapCell[] = [];
      let firstOfMonth: { year: number; month: number } | null = null;
      let firstInWindowDate: Date | null = null;
      for (let dow = 0; dow < 7; dow += 1) {
        const dayUtc = weekSunday + dow * HEATMAP_DAY_MS;
        const isOutsideWindow = dayUtc < windowStartUtc || dayUtc > windowEndUtc;
        const dateKey = formatUtcDateKey(dayUtc);
        const item = isOutsideWindow ? null : (parsed.byDate.get(dateKey) ?? null);
        const hasActivity = item ? (item.hasActivity ?? item.hasData ?? item.value > 0) : false;
        const hasMetric = item ? (item.hasData ?? item.value > 0) : false;
        let level: 0 | 1 | 2 | 3 | 4 = 0;
        if (hasMetric && item) {
          if (item.value <= 0 || windowMaxVal <= 0) {
            level = 1;
          } else {
            const ratio = Math.sqrt(Math.max(0, item.value) / windowMaxVal);
            level = ratio <= 0.28 ? 1 : ratio <= 0.55 ? 2 : ratio <= 0.8 ? 3 : 4;
          }
        }
        days.push({ dateKey, item, level, hasActivity, hasMetric, isOutsideWindow });
        if (!isOutsideWindow) {
          const d = new Date(dayUtc);
          if (!firstInWindowDate) firstInWindowDate = d;
          if (!firstOfMonth && d.getUTCDate() === 1) {
            firstOfMonth = { year: d.getUTCFullYear(), month: d.getUTCMonth() };
          }
        }
      }
      const monthMarker =
        firstOfMonth ??
        (weekIdx === 0 && firstInWindowDate && firstInWindowDate.getUTCDate() <= 15
          ? { year: firstInWindowDate.getUTCFullYear(), month: firstInWindowDate.getUTCMonth() }
          : null);
      if (monthMarker) {
        const mk = `${monthMarker.year}-${monthMarker.month}`;
        if (mk !== prevMonthKey && weekIdx - lastLabeledWeek >= 2) {
          monthLabels.push({ weekIdx, label: formatUtcMonthShort(monthMarker.year, monthMarker.month, locale) });
          lastLabeledWeek = weekIdx;
          prevMonthKey = mk;
        }
      }
      weeks.push({ key: formatUtcDateKey(weekSunday), days });
    }

    const firstDateKey = formatUtcDateKey(windowStartUtc);
    const endDateKey = formatUtcDateKey(windowEndUtc);
    const defaultDate = latestMetricKey ?? latestActiveKey ?? endDateKey;
    const defaultWeekIdx = Math.max(
      0,
      weeks.findIndex((week) => week.days.some((cell) => !cell.isOutsideWindow && cell.dateKey === defaultDate)),
    );
    return {
      weeks,
      monthLabels,
      firstDateKey,
      endDateKey,
      activeDayCount,
      defaultDate,
      defaultWeekIdx,
    };
  }, [activeYear, locale, parsed]);

  const weekdayLabels = useMemo(() => {
    const zh = locale.toLowerCase().startsWith("zh");
    const baseSunday = Date.UTC(2026, 0, 4); // Sunday, 2026-01-04
    const fallback = zh ? ["日", "一", "二", "三", "四", "五", "六"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return [0, 1, 2, 3, 4, 5, 6].map((dow) => {
      if (dow !== 1 && dow !== 3 && dow !== 5) return "";
      try {
        return new Intl.DateTimeFormat(locale, { weekday: zh ? "narrow" : "short", timeZone: "UTC" }).format(
          new Date(baseSunday + dow * HEATMAP_DAY_MS),
        );
      } catch {
        return fallback[dow];
      }
    });
  }, [locale]);

  const hasValidSelection = Boolean(selectedDate && selectedDate >= grid.firstDateKey && selectedDate <= grid.endDateKey);
  const hasValidHover = Boolean(hoveredDate && hoveredDate >= grid.firstDateKey && hoveredDate <= grid.endDateKey);
  const activeDate = hasValidSelection && selectedDate ? selectedDate : grid.defaultDate;
  const displayedDate = hasValidHover && hoveredDate ? hoveredDate : activeDate;
  const activeWeekIdx = useMemo(() => {
    const idx = grid.weeks.findIndex((week) => week.days.some((cell) => !cell.isOutsideWindow && cell.dateKey === activeDate));
    return idx >= 0 ? idx : grid.defaultWeekIdx;
  }, [activeDate, grid.defaultWeekIdx, grid.weeks]);

  const weekCount = Math.max(1, grid.weeks.length);
  const minCell = compact ? 11 : 13;
  const maxCell = compact ? 16 : 26;
  const targetStep = scrollViewportW > 0 ? Math.floor((scrollViewportW - 2) / weekCount) : compact ? 14 : 18;
  const cellGap = targetStep >= 22 ? 4 : targetStep >= 16 ? 3 : compact ? 2 : 3;
  const cellSize = Math.max(minCell, Math.min(maxCell, targetStep - cellGap));
  const colStep = cellSize + cellGap;
  const cellRadius = cellSize >= 20 ? 4 : cellSize >= 14 ? 3 : 2.5;
  const monthHeaderHeight = cellSize >= 18 ? 20 : 17;
  const monthGridGap = 6;
  const labelFontSize = cellSize >= 18 ? 11 : 10;
  const legendCellSize = Math.max(11, Math.min(14, Math.round(cellSize * 0.68)));
  const unavailableDotSize = Math.max(4, Math.min(6, Math.round(cellSize * 0.28)));
  const gridWidth = Math.max(cellSize, weekCount * colStep - cellGap);
  const needsHorizontalScroll = scrollViewportW > 0 && gridWidth > scrollViewportW + 1;
  const gridKey = `${activeYear ?? "recent"}:${grid.firstDateKey}:${grid.endDateKey}:${grid.weeks.length}:${colStep}`;
  const scrollSig = `${activeYear ?? "recent"}:${grid.firstDateKey}:${grid.endDateKey}:${grid.weeks.length}`;
  const measuredContentW = measuredContent && measuredContent.gridKey === gridKey ? measuredContent.width : 0;

  const visibleMonthLabels = useMemo(() => {
    const placed: { weekIdx: number; label: string; left: number }[] = [];
    const charW = cellSize >= 18 ? 8 : 7;
    let lastRight = -Infinity;
    for (const entry of grid.monthLabels) {
      const estW = Math.max(24, entry.label.length * charW);
      const left = Math.min(entry.weekIdx * colStep, Math.max(0, gridWidth - estW));
      if (left < lastRight + 6) continue;
      placed.push({ weekIdx: entry.weekIdx, label: entry.label, left });
      lastRight = left + estW;
    }
    return placed;
  }, [cellSize, colStep, grid.monthLabels, gridWidth]);

  // Unified scroll decision: key initial/year-switch scrolling strictly by year/grid span (not defaultDate);
  // keep explicit selections stationary across refreshes/metric switches, reveal changed defaultDate when
  // no explicit selection is active, and on resizes keep the active/selected day visible.
  useEffect(() => {
    if (items.length === 0 || !parsed.hasAnyActivity) {
      scrolledSigRef.current = "";
      prevDefaultDateRef.current = "";
      awaitingContentForGridKeyRef.current = "";
      hasObservedScrollRef.current = false;
      prevLayoutRef.current = { viewportW: 0, colStep: 0, contentW: 0 };
      scrollXRef.current = 0;
      return;
    }
    if (scrollViewportW <= 0) return;

    const effectiveContentW = measuredContentW > 0 ? Math.max(gridWidth, measuredContentW) : gridWidth;
    const maxScrollX = Math.max(0, effectiveContentW - scrollViewportW);
    const targetXForWeek = (weekIdx: number) => {
      const targetCenterX = weekIdx * colStep + cellSize / 2;
      return Math.max(0, Math.min(maxScrollX, Math.round(targetCenterX - scrollViewportW * 0.8)));
    };
    const ensureWeekVisible = (weekIdx: number) => {
      const cellLeft = weekIdx * colStep;
      const cellRight = cellLeft + cellSize;
      const visibleLeft = Math.max(0, Math.min(maxScrollX, scrollXRef.current));
      const visibleRight = visibleLeft + scrollViewportW;
      if (cellLeft < visibleLeft || cellRight > visibleRight) {
        const nextX = targetXForWeek(weekIdx);
        scrollXRef.current = nextX;
        scrollRef.current?.scrollTo({ x: nextX, animated: false });
      }
    };

    const sigChanged = scrolledSigRef.current !== scrollSig;
    const defaultDateChanged = prevDefaultDateRef.current !== "" && prevDefaultDateRef.current !== grid.defaultDate;
    prevDefaultDateRef.current = grid.defaultDate;
    const layoutChanged =
      prevLayoutRef.current.viewportW !== scrollViewportW ||
      prevLayoutRef.current.colStep !== colStep ||
      prevLayoutRef.current.contentW !== measuredContentW;
    prevLayoutRef.current = { viewportW: scrollViewportW, colStep, contentW: measuredContentW };

    if (!needsHorizontalScroll) {
      scrolledSigRef.current = scrollSig;
      awaitingContentForGridKeyRef.current = "";
      if (scrollXRef.current !== 0) {
        scrollXRef.current = 0;
        scrollRef.current?.scrollTo({ x: 0, animated: false });
      }
      return;
    }

    if (sigChanged) {
      const wasInitialized = scrolledSigRef.current !== "";
      scrolledSigRef.current = scrollSig;
      if (wasInitialized && hasValidSelection) {
        ensureWeekVisible(activeWeekIdx);
        return;
      }
      const defaultX = targetXForWeek(grid.defaultWeekIdx);
      hasObservedScrollRef.current = false;
      awaitingContentForGridKeyRef.current = measuredContentW > 0 ? "" : gridKey;
      scrollXRef.current = defaultX;
      scrollRef.current?.scrollTo({ x: defaultX, animated: false });
      return;
    }

    if (awaitingContentForGridKeyRef.current === gridKey && measuredContentW > 0) {
      awaitingContentForGridKeyRef.current = "";
      if (!hasObservedScrollRef.current) {
        const nextX = targetXForWeek(activeWeekIdx);
        scrollXRef.current = nextX;
        scrollRef.current?.scrollTo({ x: nextX, animated: false });
        return;
      }
    }

    if (layoutChanged || (!hasValidSelection && defaultDateChanged)) {
      ensureWeekVisible(hasValidSelection ? activeWeekIdx : grid.defaultWeekIdx);
    }
  }, [
    activeWeekIdx,
    cellSize,
    colStep,
    grid.defaultDate,
    grid.defaultWeekIdx,
    gridKey,
    gridWidth,
    hasValidSelection,
    items.length,
    measuredContentW,
    needsHorizontalScroll,
    parsed.hasAnyActivity,
    scrollSig,
    scrollViewportW,
  ]);

  const activeItem = parsed.byDate.get(displayedDate) ?? null;
  const activeHasActivity = Boolean(activeItem && (activeItem.hasActivity ?? activeItem.hasData ?? activeItem.value > 0));
  const activeHasMetric = Boolean(activeItem && (activeItem.hasData ?? activeItem.value > 0));
  const activeBreakdown =
    activeHasActivity && activeItem?.providerValues && providerLabels
      ? PROVIDERS.map((prov) => ({ prov, val: activeItem.providerValues?.[prov] ?? 0 })).filter((entry) => entry.val > 0)
      : [];
  const activeBreakdownTotal = activeBreakdown.reduce((sum, entry) => sum + entry.val, 0);
  const resolvedActiveDaysLabel = formatActiveDays ? formatActiveDays(grid.activeDayCount) : activeDaysLabel;

  if (items.length === 0 || !parsed.hasAnyActivity) {
    return (
      <View
        style={{
          height: 152,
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

  return (
    <View style={{ gap: 10 }}>
      {/* Optional Multi-Year Switcher on its own row so the day readout always gets 100% width without shifting the grid */}
      {parsed.needsYearTabs && parsed.availableYears.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          style={{ flexGrow: 0, maxWidth: "100%" }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          {...webScrollRegionProps()}
        >
          {parsed.availableYears.map((yr) => {
            const active = yr === activeYear;
            return (
              <Pressable
                key={yr}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  setSelectedYear(yr);
                  setSelectedDate(null);
                  setHoveredDate(null);
                }}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: active ? heatAccent : c.border,
                  backgroundColor: active ? c.surface2 : c.surface0,
                }}
              >
                <Text
                  style={{
                    color: active ? c.foreground : c.foregroundMuted,
                    fontSize: 11.5,
                    fontWeight: active ? "700" : "500",
                    fontFamily: "monospace",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {yr}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Selected / Hovered Day Summary Readout (full-width single-line rows with keyboard-accessible scroll) */}
      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          gap: providerLabels ? 4 : 0,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          style={[{ flexGrow: 0 }, webHorizontalScrollStyle]}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
          {...webScrollRegionProps()}
        >
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {activeItem?.fullLabel ?? displayedDate}
          </Text>
          {activeHasActivity && activeItem ? (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                {activeHasMetric && !isMonochrome ? (
                  <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: heatAccent }} />
                ) : null}
                <Text
                  numberOfLines={1}
                  style={{
                    color: activeHasMetric ? c.foreground : c.foregroundMuted,
                    fontSize: 12.5,
                    fontWeight: "700",
                    fontFamily: "monospace",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {activeItem.valueText}
                </Text>
              </View>
              {activeItem.detailText ? (
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {activeItem.detailText}
                </Text>
              ) : null}
              {!providerLabels && activeItem.partialCoverageLabel ? (
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {`(${activeItem.partialCoverageLabel})`}
                </Text>
              ) : null}
            </>
          ) : (
            <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>
              {noActivityLabel}
            </Text>
          )}
        </ScrollView>

        {providerLabels ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator
            style={[{ flexGrow: 0 }, webHorizontalScrollStyle]}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            {...webScrollRegionProps()}
          >
            {activeBreakdownTotal > 0 || activeItem?.partialCoverageLabel ? (
              <>
                {activeBreakdownTotal > 0 ? (
                  <>
                    <View
                      style={{
                        width: 42,
                        height: 6,
                        borderRadius: 3,
                        overflow: "hidden",
                        flexDirection: "row",
                        backgroundColor: c.surface2,
                      }}
                    >
                      {activeBreakdown.map(({ prov, val }) => (
                        <View
                          key={prov}
                          style={{
                            flexGrow: (val / activeBreakdownTotal) * 1000,
                            flexBasis: 0,
                            height: "100%",
                            backgroundColor: providerBrandColor(prov),
                          }}
                        />
                      ))}
                    </View>
                    {activeBreakdown.map(({ prov, val }) => {
                      const shareText = formatProviderShare(val, activeBreakdownTotal, activeBreakdown.length);
                      return (
                        <View key={prov} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                          <View style={{ width: 6, height: 6, borderRadius: 2, backgroundColor: providerBrandColor(prov) }} />
                          <Text
                            numberOfLines={1}
                            style={{
                              color: c.foregroundMuted,
                              fontSize: 11,
                              fontFamily: "monospace",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {`${providerLabels[prov]} ${shareText}`}
                          </Text>
                        </View>
                      );
                    })}
                  </>
                ) : null}
                {activeItem?.partialCoverageLabel ? (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                    {activeBreakdownTotal > 0 ? `· ${activeItem.partialCoverageLabel}` : activeItem.partialCoverageLabel}
                  </Text>
                ) : null}
              </>
            ) : (
              <Text
                numberOfLines={1}
                aria-hidden
                importantForAccessibility="no-hide-descendants"
                style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", opacity: 0 }}
              >
                {"\u00A0"}
              </Text>
            )}
          </ScrollView>
        ) : null}
      </View>

      {/* Recessed Heatmap Surface: Weekday Axis + Responsive Full-Width 7xN Contribution Grid */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: compact ? 6 : 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          paddingHorizontal: compact ? 10 : 14,
          paddingVertical: compact ? 10 : 12,
          minWidth: 0,
        }}
      >
        <View style={{ paddingTop: monthHeaderHeight + monthGridGap, gap: cellGap, width: compact ? 22 : 28, alignItems: "flex-end" }}>
          {weekdayLabels.map((lbl, dow) => (
            <View key={dow} style={{ height: cellSize, justifyContent: "center", alignItems: "flex-end" }}>
              {lbl ? (
                <Text
                  numberOfLines={1}
                  style={{ color: c.foregroundMuted, fontSize: labelFontSize, lineHeight: cellSize, fontFamily: "monospace" }}
                >
                  {lbl}
                </Text>
              ) : null}
            </View>
          ))}
        </View>

        <ScrollView
          ref={scrollRef}
          horizontal
          scrollEnabled={needsHorizontalScroll}
          showsHorizontalScrollIndicator={false}
          scrollEventThrottle={16}
          style={{ flex: 1, minWidth: 0 }}
          contentContainerStyle={
            needsHorizontalScroll
              ? undefined
              : { flexGrow: 1, alignItems: "center", justifyContent: "center" }
          }
          onScroll={(event) => {
            scrollXRef.current = event.nativeEvent.contentOffset.x;
            hasObservedScrollRef.current = true;
            awaitingContentForGridKeyRef.current = "";
          }}
          onLayout={(event) => {
            const width = Math.floor(event.nativeEvent.layout.width);
            if (width > 0 && width !== scrollViewportW) setScrollViewportW(width);
          }}
          onContentSizeChange={(width) => {
            const contentW = Math.floor(width);
            if (contentW >= gridWidth - 2) {
              setMeasuredContent((cur) =>
                cur && cur.gridKey === gridKey && cur.width === contentW ? cur : { gridKey, width: contentW },
              );
            }
          }}
        >
          <View style={{ width: gridWidth, gap: monthGridGap, paddingBottom: 2 }}>
            {/* Month Labels */}
            <View style={{ position: "relative", height: monthHeaderHeight, width: gridWidth }}>
              {visibleMonthLabels.map((entry) => (
                <Text
                  key={`${entry.weekIdx}-${entry.label}`}
                  numberOfLines={1}
                  style={{
                    position: "absolute",
                    left: entry.left,
                    top: 0,
                    color: c.foregroundMuted,
                    fontSize: labelFontSize,
                    lineHeight: monthHeaderHeight,
                    fontFamily: "monospace",
                  }}
                >
                  {entry.label}
                </Text>
              ))}
            </View>

            {/* 7-Row Week Columns */}
            <View style={{ flexDirection: "row", gap: cellGap }}>
              {grid.weeks.map((week) => (
                <View key={week.key} style={{ gap: cellGap }}>
                  {week.days.map((cell) => {
                    if (cell.isOutsideWindow) {
                      return <View key={cell.dateKey} style={{ width: cellSize, height: cellSize }} />;
                    }
                    const isSelected = cell.dateKey === activeDate;
                    const isHovered = hasValidHover && cell.dateKey === hoveredDate;
                    const tierOpacity = tierOpacities[cell.level];
                    const insetSelectedMono = isSelected && isMonochrome && cell.level >= 1;
                    const showUnavailableDot = cell.hasActivity && !cell.hasMetric;
                    const cellParts =
                      cell.item?.providerValues && providerLabels
                        ? PROVIDERS.map((prov) => ({ prov, val: cell.item?.providerValues?.[prov] ?? 0 })).filter((entry) => entry.val > 0)
                        : [];
                    const cellPartsTotal = cellParts.reduce((sum, entry) => sum + entry.val, 0);
                    const cellBreakdownA11y =
                      cellPartsTotal > 0 && providerLabels
                        ? ` (${cellParts
                            .map(({ prov, val }) => {
                              const shareText = formatProviderShare(val, cellPartsTotal, cellParts.length);
                              return `${providerLabels[prov]} ${shareText}`;
                            })
                            .join(", ")}${cell.item?.partialCoverageLabel ? `; ${cell.item.partialCoverageLabel}` : ""})`
                        : cell.item?.partialCoverageLabel
                          ? ` (${cell.item.partialCoverageLabel})`
                          : "";
                    return (
                      <Pressable
                        key={cell.dateKey}
                        accessibilityRole="button"
                        accessibilityState={{ selected: isSelected }}
                        accessibilityLabel={
                          cell.item && cell.hasActivity
                            ? `${cell.dateKey}: ${cell.item.valueText}${cellBreakdownA11y}`
                            : `${cell.dateKey}: ${noActivityLabel}`
                        }
                        onPress={() => setSelectedDate(cell.dateKey)}
                        onHoverIn={() => setHoveredDate(cell.dateKey)}
                        onHoverOut={() => setHoveredDate((cur) => (cur === cell.dateKey ? null : cur))}
                        style={{
                          width: cellSize,
                          height: cellSize,
                          borderRadius: cellRadius,
                          backgroundColor: insetSelectedMono ? c.surface0 : c.surface2,
                          borderWidth: isSelected || isHovered ? 1.5 : 1,
                          borderColor: isSelected
                            ? c.foreground
                            : isHovered
                              ? c.foreground
                              : cell.level > 0
                                ? c.foregroundMuted
                                : c.border,
                          alignItems: "center",
                          justifyContent: "center",
                          overflow: "hidden",
                        }}
                      >
                        {tierOpacity > 0 ? (
                          <View
                            pointerEvents="none"
                            style={{
                              position: "absolute",
                              top: insetSelectedMono ? 1.5 : 0,
                              right: insetSelectedMono ? 1.5 : 0,
                              bottom: insetSelectedMono ? 1.5 : 0,
                              left: insetSelectedMono ? 1.5 : 0,
                              borderRadius: insetSelectedMono ? Math.max(1, cellRadius - 1.5) : 0,
                              backgroundColor: heatAccent,
                              opacity: tierOpacity,
                            }}
                          />
                        ) : showUnavailableDot ? (
                          <View
                            pointerEvents="none"
                            style={{
                              width: unavailableDotSize,
                              height: unavailableDotSize,
                              borderRadius: unavailableDotSize / 2,
                              backgroundColor: c.foregroundMuted,
                              opacity: 0.72,
                            }}
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              ))}
            </View>
          </View>
        </ScrollView>
      </View>

      {/* Footer Legend (Active Days + Less □□□□□ More) */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        {resolvedActiveDaysLabel ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {resolvedActiveDaysLabel}
          </Text>
        ) : (
          <View />
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{lessLabel}</Text>
          {HEATMAP_TIERS.map((tier) => {
            const tierOpacity = tierOpacities[tier];
            return (
              <View
                key={tier}
                style={{
                  width: legendCellSize,
                  height: legendCellSize,
                  borderRadius: cellRadius >= 4 ? 3 : 2,
                  backgroundColor: c.surface2,
                  borderWidth: 1,
                  borderColor: tier > 0 ? c.foregroundMuted : c.border,
                  overflow: "hidden",
                }}
              >
                {tierOpacity > 0 ? (
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      backgroundColor: heatAccent,
                      opacity: tierOpacity,
                    }}
                  />
                ) : null}
              </View>
            );
          })}
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{moreLabel}</Text>
        </View>
      </View>
    </View>
  );
});

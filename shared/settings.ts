import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PILL_METRIC_KEYS = [
  "pillShowContextSize",
  "pillShowSpeed",
  "pillShowContextPercent",
  "pillShowCacheHit",
  "pillShowCost",
  "pillShowTotalTokens",
] as const;

export type PillMetricKey = (typeof PILL_METRIC_KEYS)[number];

/**
 * Conservative proportional text-width budget (px) per Paseo composer pill.
 * Paseo caps each `addComposerPill` button to `maxWidth: 160px` (minus ~20px horizontal padding,
 * 14px leading icon, 12px trailing chevron, and ~12px inner gaps ≈ ~102px inner text width).
 * Keeping every pill label `<= 88px` guarantees zero `...` ellipsis across platforms & fonts.
 */
export const SAFE_SINGLE_PILL_TEXT_PX = 88;

const MAX_CONTEXT_PILLS = 3;

export type ContextPillSlot = "context" | "stats" | "cost";
export type ContextPillIconKind = "ring" | "Zap" | "Activity" | "Coins";

export const CONTEXT_PILL_SLOTS: readonly ContextPillSlot[] = ["context", "stats", "cost"];

export interface ContextPillEntry {
  slot: ContextPillSlot;
  icon: ContextPillIconKind;
  label: string;
}

export interface ContextPillPlan {
  pills: readonly ContextPillEntry[];
  /** Full spacious human-readable summary joined with `" · "` for hover tooltips & accessibility. */
  fullLabel: string | null;
  /** True when metrics were split across 2–3 companion composer pills to avoid 160px clipping. */
  split: boolean;
  usingFallback: boolean;
}

export const FullPanelModeSchema = z.enum(["modal", "explorer"]);
export type FullPanelMode = z.infer<typeof FullPanelModeSchema>;

export const PreferencesSchema = z.object({
  showAgentContextBar: z.boolean().default(true),
  showAgentSwarmBadge: z.boolean().default(true),
  fullPanelMode: FullPanelModeSchema.default("modal"),
  pillShowContextSize: z.boolean().default(true),
  pillShowSpeed: z.boolean().default(true),
  pillShowContextPercent: z.boolean().default(false),
  pillShowCacheHit: z.boolean().default(false),
  pillShowCost: z.boolean().default(false),
  pillShowTotalTokens: z.boolean().default(false),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = {
  showAgentContextBar: true,
  showAgentSwarmBadge: true,
  fullPanelMode: "modal",
  pillShowContextSize: true,
  pillShowSpeed: true,
  pillShowContextPercent: false,
  pillShowCacheHit: false,
  pillShowCost: false,
  pillShowTotalTokens: false,
};

export function hasAnyPillMetricEnabled(prefs: Pick<Preferences, PillMetricKey>): boolean {
  return PILL_METRIC_KEYS.some((key) => prefs[key]);
}

export interface ContextPillMetrics {
  usedTokens?: number | null;
  windowTokens?: number | null;
  usedPercent?: number | null;
  speedTokPerSec?: number | null;
  cacheHitRate?: number | null;
  costUsd?: number | null;
  totalTokens?: number | null;
  locale?: string;
}

type PillDensityTier = 0 | 1 | 2 | 3;
type PartitionTier = 0 | 1 | 2;
type MetricItemKind = "context" | "speed" | "cache" | "cost" | "total";

interface MetricToken {
  kind: MetricItemKind;
  spacious: string;
  medium: string;
  compact: string;
  ultra: string;
}

interface FormattedGroup {
  label: string;
  width: number;
  densityRank: number;
}

interface PartitionScore {
  maxRank: number;
  sumRank: number;
  maxWidth: number;
}

/**
 * Pure proportional text-width estimator (conservative upper bound for 12–13px UI sans / tabular-nums)
 * used to bin-pack composer pill metrics within Paseo's `160px` single-pill cap.
 * Accumulates in integer tenths of a pixel to avoid IEEE-754 rounding drift at the 88.0px boundary.
 */
export function estimatePillTextWidthPx(text: string): number {
  let tenths = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      code === 37 || // %
      code === 36 || // $
      code === 931 // Σ
    ) {
      tenths += 76;
    } else if (code >= 97 && code <= 122) {
      // a-z
      tenths += 64;
    } else if (
      code === 32 || // space
      code === 183 || // ·
      code === 46 || // .
      code === 47 || // /
      code === 40 || // (
      code === 41 // )
    ) {
      tenths += 36;
    } else {
      tenths += 80;
    }
  }
  return tenths / 10;
}

function positiveFinite(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeFinite(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampPillLabelToBudget(label: string, maxPx = SAFE_SINGLE_PILL_TEXT_PX): string {
  if (estimatePillTextWidthPx(label) <= maxPx) return label;
  let result = "";
  for (const ch of label) {
    const next = result + ch;
    if (estimatePillTextWidthPx(next) > maxPx) break;
    result = next;
  }
  return result;
}

function formatPillPercent(pct: number): string {
  const rounded = Math.round(pct);
  return rounded >= 1_000 ? ">999%" : `${rounded}%`;
}

function formatPillTokens(value: number, ultra = false): string {
  const rounded = Math.round(value);
  if (rounded >= 999_500_000_000_000) return "1P+";
  if (rounded < 1_000) return String(rounded);
  if (rounded < 999_500) {
    if (rounded >= 100_000 || (ultra && rounded >= 9_950)) return `${Math.round(rounded / 1_000)}k`;
    const formatted = (rounded / 1_000).toFixed(1);
    return formatted.endsWith(".0") ? `${formatted.slice(0, -2)}k` : `${formatted}k`;
  }
  if (rounded < 999_500_000) {
    if (rounded >= 100_000_000 || (ultra && rounded >= 9_950_000)) {
      return `${Math.round(rounded / 1_000_000)}M`;
    }
    const formatted = (rounded / 1_000_000).toFixed(1);
    return formatted.endsWith(".0") ? `${formatted.slice(0, -2)}M` : `${formatted}M`;
  }
  if (rounded < 999_500_000_000) {
    if (rounded >= 100_000_000_000 || (ultra && rounded >= 9_950_000_000)) {
      return `${Math.round(rounded / 1_000_000_000)}B`;
    }
    const formatted = (rounded / 1_000_000_000).toFixed(1);
    return formatted.endsWith(".0") ? `${formatted.slice(0, -2)}B` : `${formatted}B`;
  }
  if (rounded >= 100_000_000_000_000 || (ultra && rounded >= 9_950_000_000_000)) {
    return `${Math.round(rounded / 1_000_000_000_000)}T`;
  }
  const formatted = (rounded / 1_000_000_000_000).toFixed(1);
  return formatted.endsWith(".0") ? `${formatted.slice(0, -2)}T` : `${formatted}T`;
}

function formatPillUsd(usd: number, tier: PillDensityTier): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  if (tier === 0) {
    return usd >= 99.995 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
  }
  if (tier === 1) {
    if (usd >= 999.5) return `$${formatPillTokens(usd, false)}`;
    if (usd >= 99.95) return `$${Math.round(usd)}`;
    if (usd >= 9.995) return `$${usd.toFixed(1)}`;
    return `$${usd.toFixed(2)}`;
  }
  if (usd >= 999.5) return `$${formatPillTokens(usd, true)}`;
  if (usd >= 9.95) return `$${Math.round(usd)}`;
  if (usd < 0.095) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(1)}`;
}

function formatPillSpeed(speed: number, tier: PillDensityTier): string {
  const num = speed >= 9.95 ? String(Math.round(speed)) : speed.toFixed(1).replace(/\.0$/, "");
  if (tier === 0) return `${num} tok/s`;
  if (tier === 1) {
    return speed >= 999.5 ? `${formatPillTokens(speed, false)} t/s` : `${num} t/s`;
  }
  if (tier === 2) {
    return speed >= 999.5 ? `${formatPillTokens(speed, false)}t/s` : `${num}t/s`;
  }
  return speed >= 999.5
    ? `${formatPillTokens(speed, true)}/s`
    : `${Math.max(1, Math.round(speed))}t/s`;
}

function formatGroupWithinBudget(
  group: readonly MetricToken[],
  maxTier: PartitionTier,
): FormattedGroup | null {
  if (group.length === 0) return null;
  const candidates: Array<{ label: string; densityRank: number }> =
    group.length === 1
      ? [
          { label: group[0].spacious, densityRank: 0 },
          { label: group[0].medium, densityRank: 1 },
          ...(maxTier >= 1 ? [{ label: group[0].compact, densityRank: 2 }] : []),
          ...(maxTier >= 2 ? [{ label: group[0].ultra, densityRank: 4 }] : []),
        ]
      : [
          { label: group.map((t) => t.spacious).join(" · "), densityRank: 0 },
          { label: group.map((t) => t.medium).join(" · "), densityRank: 1 },
          ...(maxTier >= 1
            ? [
                { label: group.map((t) => t.compact).join(" · "), densityRank: 2 },
                { label: group.map((t) => t.compact).join("·"), densityRank: 3 },
              ]
            : []),
          ...(maxTier >= 2
            ? [
                { label: group.map((t) => t.ultra).join(" · "), densityRank: 4 },
                { label: group.map((t) => t.ultra).join("·"), densityRank: 5 },
              ]
            : []),
        ];

  for (const candidate of candidates) {
    const width = estimatePillTextWidthPx(candidate.label);
    if (width <= SAFE_SINGLE_PILL_TEXT_PX) {
      return { label: candidate.label, width, densityRank: candidate.densityRank };
    }
  }
  return null;
}

function buildContiguousPartitions(
  tokens: readonly MetricToken[],
  pillCount: number,
): MetricToken[][][] {
  const n = tokens.length;
  const partitions: MetricToken[][][] = [];
  if (pillCount === 1) {
    partitions.push([[...tokens]]);
  } else if (pillCount === 2) {
    for (let i = n - 1; i >= 1; i -= 1) {
      partitions.push([tokens.slice(0, i), tokens.slice(i)]);
    }
  } else if (pillCount === 3) {
    for (let i = 1; i <= n - 2; i += 1) {
      for (let j = i + 1; j <= n - 1; j += 1) {
        partitions.push([tokens.slice(0, i), tokens.slice(i, j), tokens.slice(j)]);
      }
    }
  }
  return partitions;
}

function isBetterScore(next: PartitionScore, current: PartitionScore | null): boolean {
  if (!current) return true;
  if (next.maxRank !== current.maxRank) return next.maxRank < current.maxRank;
  if (next.sumRank !== current.sumRank) return next.sumRank < current.sumRank;
  return next.maxWidth < current.maxWidth;
}

function resolveCompanionPillIcon(
  slotIndex: number,
  tokens: readonly MetricToken[],
): ContextPillIconKind {
  if (slotIndex === 0) return "ring";
  if (tokens.some((t) => t.kind === "speed")) return "Zap";
  if (tokens.some((t) => t.kind === "cost" || t.kind === "total")) return "Coins";
  return "Activity";
}

/**
 * Pure, runtime-agnostic composer pill planner shared by the live agent composer pills
 * and the Settings live preview.
 *
 * Uses bounded contiguous partition search across 1–3 companion composer pills
 * (`slot: "context" | "stats" | "cost"`) escalating Spacious → Compact → Ultra-Compact,
 * strictly guaranteeing EVERY emitted pill satisfies `estimatePillTextWidthPx(label) <= 88px`
 * with zero `...` truncation and zero silently dropped metrics.
 */
export function formatContextPillPlan(
  metrics: ContextPillMetrics,
  prefs: Pick<Preferences, PillMetricKey> = DEFAULT_PREFERENCES,
): ContextPillPlan {
  const usedTokens = positiveFinite(metrics.usedTokens);
  const windowTokens = positiveFinite(metrics.windowTokens);
  const pct = nonNegativeFinite(metrics.usedPercent);
  const speed = positiveFinite(metrics.speedTokPerSec);
  const cacheHit = nonNegativeFinite(metrics.cacheHitRate);
  const costUsd = positiveFinite(metrics.costUsd);
  const totalTokens = positiveFinite(metrics.totalTokens);

  const buildFallbackPlan = (): ContextPillPlan => {
    let fullLabel: string | null = null;
    let displayLabel: string | null = null;
    if (usedTokens != null) {
      const usedStd = formatPillTokens(usedTokens, false);
      const usedUltra = formatPillTokens(usedTokens, true);
      if (windowTokens != null) {
        const winStd = formatPillTokens(windowTokens, false);
        const winUltra = formatPillTokens(windowTokens, true);
        const ratio = `${usedStd} / ${winStd}`;
        const ratioCompact = `${usedUltra}/${winUltra}`;
        fullLabel = ratio;
        if (estimatePillTextWidthPx(ratio) <= SAFE_SINGLE_PILL_TEXT_PX) {
          displayLabel = ratio;
        } else if (estimatePillTextWidthPx(ratioCompact) <= SAFE_SINGLE_PILL_TEXT_PX) {
          displayLabel = ratioCompact;
        } else {
          displayLabel = clampPillLabelToBudget(usedUltra);
        }
      } else {
        fullLabel = usedStd;
        displayLabel =
          estimatePillTextWidthPx(usedStd) <= SAFE_SINGLE_PILL_TEXT_PX
            ? usedStd
            : clampPillLabelToBudget(usedUltra);
      }
    } else if (pct != null) {
      const pctText = formatPillPercent(pct);
      fullLabel = pctText;
      displayLabel = clampPillLabelToBudget(pctText);
    } else if (totalTokens != null) {
      const totalStd = formatPillTokens(totalTokens, false);
      const totalUltra = formatPillTokens(totalTokens, true);
      fullLabel = totalStd;
      displayLabel =
        estimatePillTextWidthPx(totalStd) <= SAFE_SINGLE_PILL_TEXT_PX
          ? totalStd
          : clampPillLabelToBudget(totalUltra);
    }
    return {
      pills: displayLabel ? [{ slot: "context", icon: "ring", label: displayLabel }] : [],
      fullLabel,
      split: false,
      usingFallback: true,
    };
  };

  if (!hasAnyPillMetricEnabled(prefs)) {
    return buildFallbackPlan();
  }

  const showSize = prefs.pillShowContextSize && usedTokens != null;
  const showPercent = prefs.pillShowContextPercent && pct != null;
  const showSpeed = prefs.pillShowSpeed && speed != null;
  const showCache = prefs.pillShowCacheHit && cacheHit != null;
  const showCost = prefs.pillShowCost && costUsd != null;
  const showTotal = prefs.pillShowTotalTokens && totalTokens != null;

  if (!showSize && !showPercent && !showSpeed && !showCache && !showCost && !showTotal) {
    return buildFallbackPlan();
  }

  const hasNonSizeMetrics = showPercent || showSpeed || showCache || showCost || showTotal;
  const tokens: MetricToken[] = [];

  if (showSize && showPercent) {
    const usedStd = formatPillTokens(usedTokens, false);
    const usedUltra = formatPillTokens(usedTokens, true);
    const pctText = formatPillPercent(pct);
    tokens.push({
      kind: "context",
      spacious: `${usedStd} (${pctText})`,
      medium: `${usedStd} (${pctText})`,
      compact: `${usedStd}(${pctText})`,
      ultra: `${usedUltra}(${pctText})`,
    });
  } else if (showSize) {
    const usedStd = formatPillTokens(usedTokens, false);
    const usedUltra = formatPillTokens(usedTokens, true);
    if (!hasNonSizeMetrics && windowTokens != null) {
      const winStd = formatPillTokens(windowTokens, false);
      const winUltra = formatPillTokens(windowTokens, true);
      const ratio = `${usedStd} / ${winStd}`;
      tokens.push({
        kind: "context",
        spacious: ratio,
        medium: ratio,
        compact: `${usedUltra}/${winUltra}`,
        ultra: usedUltra,
      });
    } else {
      tokens.push({
        kind: "context",
        spacious: usedStd,
        medium: usedStd,
        compact: usedStd,
        ultra: usedUltra,
      });
    }
  } else if (showPercent) {
    const pctText = formatPillPercent(pct);
    tokens.push({
      kind: "context",
      spacious: pctText,
      medium: pctText,
      compact: pctText,
      ultra: pctText,
    });
  }

  if (showSpeed) {
    tokens.push({
      kind: "speed",
      spacious: formatPillSpeed(speed, 0),
      medium: formatPillSpeed(speed, 1),
      compact: formatPillSpeed(speed, 2),
      ultra: formatPillSpeed(speed, 3),
    });
  }

  if (showCache) {
    const hitRounded = Math.min(100, Math.round(cacheHit));
    tokens.push({
      kind: "cache",
      spacious: `Hit ${hitRounded}%`,
      medium: `Hit ${hitRounded}%`,
      compact: `H${hitRounded}%`,
      ultra: `H${hitRounded}%`,
    });
  }

  if (showCost) {
    tokens.push({
      kind: "cost",
      spacious: formatPillUsd(costUsd, 0),
      medium: formatPillUsd(costUsd, 1),
      compact: formatPillUsd(costUsd, 2),
      ultra: formatPillUsd(costUsd, 3),
    });
  }

  if (showTotal) {
    const totalStd = `Σ${formatPillTokens(totalTokens, false)}`;
    const totalUltra = `Σ${formatPillTokens(totalTokens, true)}`;
    tokens.push({
      kind: "total",
      spacious: totalStd,
      medium: totalStd,
      compact: totalStd,
      ultra: totalUltra,
    });
  }

  const fullLabel = tokens.map((t) => t.spacious).join(" · ");
  const maxPills = Math.min(MAX_CONTEXT_PILLS, tokens.length);
  const tiers: readonly PartitionTier[] = [0, 1, 2];

  for (const tier of tiers) {
    for (let pillCount = 1; pillCount <= maxPills; pillCount += 1) {
      let bestPills: ContextPillEntry[] | null = null;
      let bestScore: PartitionScore | null = null;

      for (const partition of buildContiguousPartitions(tokens, pillCount)) {
        const formatted: FormattedGroup[] = [];
        let valid = true;
        for (const group of partition) {
          const result = formatGroupWithinBudget(group, tier);
          if (!result) {
            valid = false;
            break;
          }
          formatted.push(result);
        }
        if (!valid) continue;

        let maxRank = 0;
        let sumRank = 0;
        let maxWidth = 0;
        for (const item of formatted) {
          if (item.densityRank > maxRank) maxRank = item.densityRank;
          sumRank += item.densityRank;
          if (item.width > maxWidth) maxWidth = item.width;
        }
        const score: PartitionScore = { maxRank, sumRank, maxWidth };
        if (isBetterScore(score, bestScore)) {
          bestScore = score;
          bestPills = partition.map((group, idx) => ({
            slot: CONTEXT_PILL_SLOTS[idx],
            icon: resolveCompanionPillIcon(idx, group),
            label: formatted[idx].label,
          }));
        }
      }

      if (bestPills) {
        return {
          pills: bestPills,
          fullLabel,
          split: bestPills.length > 1,
          usingFallback: false,
        };
      }
    }
  }

  // Defensive fallback (mathematically unreachable given bounded ultra-compact token widths <= 42px).
  const fallbackGroups = buildContiguousPartitions(tokens, maxPills)[0] ?? [tokens];
  const fallbackPills: ContextPillEntry[] = fallbackGroups.map((group, idx) => ({
    slot: CONTEXT_PILL_SLOTS[idx],
    icon: resolveCompanionPillIcon(idx, group),
    label: clampPillLabelToBudget(group.map((t) => t.ultra).join("·")),
  }));
  return {
    pills: fallbackPills,
    fullLabel,
    split: fallbackPills.length > 1,
    usingFallback: false,
  };
}

export const preferencesSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: PreferencesSchema,
});

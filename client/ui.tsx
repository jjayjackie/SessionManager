import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Modal as NativeModal, Pressable, Text, View, useWindowDimensions, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { PROVIDERS, type ProviderCounts, type ProviderFilter, type ProviderId } from "../shared/schema";
import { PROVIDER_BRAND } from "./icons/brands";
import { webFocuslessInputStyle } from "./web";

/**
 * Clean industrial React Native primitives styled with Paseo theme tokens and official provider
 * SVG brand marks. Tight radii (4-6px), hairline borders, tracked micro-labels, tabular numbers.
 */

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

export function toneColor(theme: PluginTheme, tone: Tone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function providerBrandColor(provider: ProviderId): string {
  return PROVIDER_BRAND[provider].color;
}

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseRgbaColor(color: string): RgbaColor | null {
  const trimmed = color.trim();
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed);
  if (hex) {
    const raw = hex[1];
    if (raw.length === 3 || raw.length === 4) {
      const a = raw.length === 4 ? parseInt(raw[3] + raw[3], 16) / 255 : 1;
      return {
        r: parseInt(raw[0] + raw[0], 16),
        g: parseInt(raw[1] + raw[1], 16),
        b: parseInt(raw[2] + raw[2], 16),
        a,
      };
    }
    const a = raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1;
    return {
      r: parseInt(raw.slice(0, 2), 16),
      g: parseInt(raw.slice(2, 4), 16),
      b: parseInt(raw.slice(4, 6), 16),
      a,
    };
  }
  const rgb =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*(?:\.\d+)?)(%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    let a = 1;
    if (rgb[4] !== undefined && rgb[4] !== "") {
      const rawA = Number(rgb[4]);
      if (!Number.isFinite(rawA)) return null;
      a = rgb[5] === "%" ? rawA / 100 : rawA;
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
    return {
      r: Math.max(0, Math.min(255, r)),
      g: Math.max(0, Math.min(255, g)),
      b: Math.max(0, Math.min(255, b)),
      a: Math.max(0, Math.min(1, a)),
    };
  }
  return null;
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): [number, number, number] {
  const alpha = Math.max(0, Math.min(1, fg.a));
  return [
    fg.r * alpha + bg.r * (1 - alpha),
    fg.g * alpha + bg.g * (1 - alpha),
    fg.b * alpha + bg.b * (1 - alpha),
  ];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const lin = (channel: number) => {
    const s = Math.max(0, Math.min(255, channel)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const WCAG_AA_TEXT_RATIO = 4.5;

function bestInkForOpaqueFill(theme: PluginTheme, fill: string): { color: string; ratio: number } | null {
  const fillRgba = parseRgbaColor(fill);
  if (!fillRgba || fillRgba.a < 0.999) return null;
  const fillRgb: [number, number, number] = [fillRgba.r, fillRgba.g, fillRgba.b];
  const c = theme.colors;
  const candidates = [c.surface0, c.foreground, c.accentForeground];
  let bestColor: string | null = null;
  let bestRatio = -1;
  for (const candidate of candidates) {
    const parsed = parseRgbaColor(candidate);
    if (!parsed) continue;
    const effectiveRgb = parsed.a < 0.999 ? compositeOver(parsed, fillRgba) : ([parsed.r, parsed.g, parsed.b] as [number, number, number]);
    const score = contrastRatio(fillRgb, effectiveRgb);
    if (score > bestRatio) {
      bestRatio = score;
      bestColor = candidate;
    }
  }
  return bestColor ? { color: bestColor, ratio: bestRatio } : null;
}

/**
 * Resolves a WCAG AA (>= 4.5:1) solid fill + foreground ink pair for buttons, checkboxes, and
 * selected calendar endpoints. When a theme preset cannot achieve 4.5:1 on a brand fill (e.g.,
 * mid-dark surface0 presets), falls back to a passing high-contrast theme fill while preserving
 * `preferredFill` as `borderColor`.
 */
export function accessibleFillPair(
  theme: PluginTheme,
  preferredFill: string,
): { backgroundColor: string; inkColor: string; borderColor: string } {
  const c = theme.colors;
  const primary = bestInkForOpaqueFill(theme, preferredFill);
  if (primary && primary.ratio >= WCAG_AA_TEXT_RATIO) {
    return { backgroundColor: preferredFill, inkColor: primary.color, borderColor: preferredFill };
  }
  for (const fallbackFill of [c.foreground, c.accent, c.surface2]) {
    const res = bestInkForOpaqueFill(theme, fallbackFill);
    if (res && res.ratio >= WCAG_AA_TEXT_RATIO) {
      return { backgroundColor: fallbackFill, inkColor: res.color, borderColor: preferredFill };
    }
  }
  return {
    backgroundColor: preferredFill,
    inkColor: primary?.color ?? (preferredFill === c.foreground ? c.surface0 : c.accentForeground),
    borderColor: preferredFill,
  };
}

/** Picks the highest-contrast Paseo theme ink against `fill`. */
export function contrastInkForFill(theme: PluginTheme, fill: string): string {
  return accessibleFillPair(theme, fill).inkColor;
}

/**
 * Returns the active provider's official brand color when scoped to one agent, or calm
 * architectural monochrome (`theme.colors.foreground`) in the unified "All" view so multi-agent
 * chrome never collides with a provider hue or introduces a competing fourth accent color.
 */
export function activeAccentColor(theme: PluginTheme, provider: ProviderFilter): string {
  return provider === "all" ? theme.colors.foreground : providerBrandColor(provider);
}

/** High-contrast ink color paired with filled controls colored by `activeAccentColor`. */
export function activeAccentForeground(theme: PluginTheme, provider: ProviderFilter): string {
  return accessibleFillPair(theme, activeAccentColor(theme, provider)).inkColor;
}

/** Renders the official SVG brand logo for Claude Code, Codex, or Antigravity. */
export function ProviderLogo({ provider, size = 14 }: { provider: ProviderId; size?: number }) {
  return <Icon icon={PROVIDER_BRAND[provider].icon} size={size} color={PROVIDER_BRAND[provider].color} />;
}

/**
 * Compact framed industrial brand emblem. By default shows only the official SVG logo (clean &
 * uncluttered for session rows, trash rows, and dialogs); pass `label` for inspector headers.
 */
export function ProviderTag({ theme, provider, label, size = 13 }: { theme: PluginTheme; provider: ProviderId; label?: string; size?: number }) {
  const brand = PROVIDER_BRAND[provider];
  const c = theme.colors;
  if (!label) {
    return (
      <View
        style={{
          width: 22,
          height: 22,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          borderLeftWidth: 2,
          borderLeftColor: brand.color,
          backgroundColor: c.surface1,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon icon={brand.icon} size={size} color={brand.color} />
      </View>
    );
  }
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        borderWidth: 1,
        borderColor: c.border,
        borderLeftWidth: 2.5,
        borderLeftColor: brand.color,
        borderRadius: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        backgroundColor: c.surface1,
        maxWidth: 180,
        overflow: "hidden",
      }}
    >
      <Icon icon={brand.icon} size={size} color={brand.color} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 11, fontWeight: "700", letterSpacing: 0.2, flexShrink: 1, minWidth: 0 }}>
        {label}
      </Text>
    </View>
  );
}

export function useText(theme: PluginTheme) {
  return useMemo(
    () => ({
      title: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
      body: { color: theme.colors.foreground, fontSize: 13 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      label: { color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700" as const, letterSpacing: 0.7, textTransform: "uppercase" as const },
      mono: { color: theme.colors.foreground, fontSize: 12, fontFamily: "monospace" },
    }),
    [theme],
  );
}

interface ButtonProps {
  theme: PluginTheme;
  label: string;
  icon?: string;
  onPress(): void;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  compact?: boolean;
  iconOnly?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function Button({ theme, label, icon, onPress, variant = "secondary", disabled, busy, accessibilityLabel, compact, iconOnly, style }: ButtonProps) {
  const c = theme.colors;
  const foreground = variant === "primary" ? c.accentForeground : variant === "danger" ? c.statusDanger : c.foreground;
  const inactive = Boolean(disabled || busy);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy: Boolean(busy) }}
      disabled={inactive}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        {
          minHeight: compact ? 28 : 34,
          paddingHorizontal: iconOnly ? (compact ? 6 : 8) : compact ? 10 : 12,
          borderRadius: 5,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          borderWidth: variant === "ghost" ? 0 : 1,
          borderColor: variant === "primary" ? c.accent : variant === "danger" ? c.statusDanger : c.border,
          backgroundColor: variant === "primary" ? c.accent : variant === "ghost" ? "transparent" : c.surface1,
          opacity: inactive ? 0.45 : pressed ? 0.75 : 1,
          maxWidth: "100%",
          overflow: "hidden",
        },
        style,
      ]}
    >
      {busy ? <ActivityIndicator size="small" color={foreground} /> : icon ? <Icon name={icon} size={compact ? 13 : 15} color={foreground} /> : null}
      {iconOnly ? null : (
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: foreground, fontSize: compact ? 12 : 13, fontWeight: "600", flexShrink: 1, minWidth: 0 }}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function Checkbox({ theme, checked, mixed, label, onToggle, disabled }: { theme: PluginTheme; checked: boolean; mixed?: boolean; label: string; onToggle(): void; disabled?: boolean }) {
  const c = theme.colors;
  const on = checked || Boolean(mixed);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: mixed && !checked ? "mixed" : checked, disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onToggle}
      hitSlop={10}
      style={{
        width: 16,
        height: 16,
        borderRadius: 3,
        borderWidth: 1.5,
        borderColor: on ? c.accent : c.foregroundMuted,
        backgroundColor: on ? c.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : 1,
      }}
    >
      {on ? <Icon name={checked ? "Check" : "Minus"} size={11} color={c.accentForeground} /> : null}
    </Pressable>
  );
}

export function Badge({ theme, label, tone = "neutral", icon }: { theme: PluginTheme; label: string; tone?: Tone; icon?: string }) {
  const color = toneColor(theme, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        borderWidth: 1,
        borderColor: color,
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 1,
        backgroundColor: theme.colors.surface1,
        flexShrink: 0,
        maxWidth: 180,
        overflow: "hidden",
      }}
    >
      {icon ? <Icon name={icon} size={10} color={color} /> : null}
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color, fontSize: 10, fontWeight: "700", letterSpacing: 0.3, flexShrink: 1, minWidth: 0 }}>
        {label}
      </Text>
    </View>
  );
}

export function Banner({
  theme,
  tone,
  text,
  action,
  numberOfLines,
}: {
  theme: PluginTheme;
  tone: Tone;
  text: string;
  action?: ReactNode;
  numberOfLines?: number;
}) {
  const color = toneColor(theme, tone);
  return (
    <View
      accessibilityRole="alert"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderLeftWidth: 3,
        borderLeftColor: color,
        backgroundColor: theme.colors.surface1,
        minWidth: 0,
        overflow: "hidden",
      }}
    >
      <Icon name={tone === "danger" ? "CircleAlert" : tone === "warning" ? "TriangleAlert" : "Info"} size={15} color={color} />
      <Text
        numberOfLines={numberOfLines}
        ellipsizeMode={numberOfLines ? "tail" : undefined}
        style={{ color: theme.colors.foreground, fontSize: 12, flex: 1, minWidth: 0 }}
      >
        {text}
      </Text>
      {action ? <View style={{ flexShrink: 0 }}>{action}</View> : null}
    </View>
  );
}

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  hint?: string;
}

/** A labelled industrial selector that opens an anchored dropdown menu directly under its button. */
export function Select<V extends string>({
  theme,
  label,
  value,
  displayValue,
  options,
  onChange,
  compact,
  highlighted,
  accentColor,
}: {
  theme: PluginTheme;
  label: string;
  value: V;
  displayValue?: string;
  options: readonly SelectOption<V>[];
  onChange(value: V): void;
  compact?: boolean;
  highlighted?: boolean;
  accentColor?: string;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [filterFocused, setFilterFocused] = useState(false);
  const [anchor, setAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const triggerRef = useRef<View | null>(null);
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const c = theme.colors;
  const accent = accentColor ?? c.accent;
  const current = options.find((option) => option.value === value);
  const shownText = displayValue ?? current?.label ?? "";

  const filteredOptions = useMemo(() => {
    const term = filter.trim().toLowerCase();
    if (!term) return options;
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(term) ||
        option.value.toLowerCase().includes(term) ||
        (option.hint ? option.hint.toLowerCase().includes(term) : false),
    );
  }, [filter, options]);

  const openMenu = () => {
    setFilter("");
    setFilterFocused(false);
    const node = triggerRef.current;
    if (node && typeof node.measureInWindow === "function") {
      node.measureInWindow((x, y, width, height) => {
        if (Number.isFinite(x) && Number.isFinite(y) && (width > 0 || height > 0)) {
          setAnchor({ x, y, width, height });
        } else {
          setAnchor(null);
        }
        setOpen(true);
      });
    } else {
      setAnchor(null);
      setOpen(true);
    }
  };

  const maxAllowedWidth = Math.min(340, Math.max(180, winWidth - 16));
  const menuWidth = Math.min(maxAllowedWidth, Math.max(anchor?.width ?? 0, 220));
  const menuLeft = anchor
    ? Math.max(8, Math.min(anchor.x, Math.max(8, winWidth - menuWidth - 8)))
    : Math.max(8, Math.round((winWidth - menuWidth) / 2));
  const viewportMaxHeight = Math.max(80, winHeight - 16);
  const spaceBelow = anchor ? Math.max(0, winHeight - (anchor.y + anchor.height) - 12) : viewportMaxHeight;
  const spaceAbove = anchor ? Math.max(0, anchor.y - 12) : 0;
  const tightViewport = Boolean(anchor && Math.max(spaceBelow, spaceAbove) < 120);
  const flipAbove = Boolean(anchor && !tightViewport && spaceBelow < 200 && spaceAbove > spaceBelow);
  const availableSpace = !anchor || tightViewport ? viewportMaxHeight : flipAbove ? spaceAbove : spaceBelow;
  const menuMaxHeight = Math.min(320, availableSpace);
  const menuTop = !anchor
    ? Math.max(8, Math.round((winHeight - menuMaxHeight) / 2))
    : tightViewport
      ? 8
      : flipAbove
        ? undefined
        : anchor.y + anchor.height + 4;
  const menuBottom = anchor && !tightViewport && flipAbove ? Math.max(8, winHeight - anchor.y + 4) : undefined;

  const triggerMaxWidth = Math.min(260, Math.max(140, winWidth - 24));

  return (
    <View ref={triggerRef} collapsable={false} style={{ maxWidth: "100%" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${shownText}`}
        accessibilityState={{ expanded: open }}
        onPress={openMenu}
        style={({ pressed }) => ({
          minHeight: compact ? 28 : 32,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: open || highlighted ? accent : c.border,
          backgroundColor: open || highlighted ? c.surface2 : c.surface1,
          opacity: pressed ? 0.75 : 1,
          maxWidth: triggerMaxWidth,
          overflow: "hidden",
        })}
      >
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600", flexShrink: 0 }}>
          {label}
        </Text>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1, minWidth: 0 }}>
          {shownText}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={13} color={open || highlighted ? c.foreground : c.foregroundMuted} />
      </Pressable>
      <NativeModal visible={open} transparent animationType="none" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={label}
            onPress={() => setOpen(false)}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          />
          <View
            style={{
              position: "absolute",
              left: menuLeft,
              top: menuTop,
              bottom: menuBottom,
              width: menuWidth,
              maxHeight: menuMaxHeight,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              overflow: "hidden",
              elevation: 8,
            }}
          >
            {options.length > 8 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderBottomWidth: 1,
                  borderBottomColor: filterFocused || filter ? accent : c.border,
                  backgroundColor: c.surface0,
                }}
              >
                <Icon name="Search" size={12} color={c.foregroundMuted} />
                <TextInput
                  value={filter}
                  onChangeText={setFilter}
                  onFocus={() => setFilterFocused(true)}
                  onBlur={() => setFilterFocused(false)}
                  placeholder={label}
                  placeholderTextColor={c.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    { flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, paddingVertical: 2 },
                    webFocuslessInputStyle(),
                  ]}
                />
                {filter ? (
                  <Pressable accessibilityRole="button" onPress={() => setFilter("")} hitSlop={6}>
                    <Icon name="X" size={12} color={c.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            <ScrollView
              keyboardShouldPersistTaps="handled"
              style={{ maxHeight: Math.max(44, options.length > 8 ? menuMaxHeight - 38 : menuMaxHeight) }}
              contentContainerStyle={{ padding: 4, gap: 2 }}
            >
              {filteredOptions.map((option) => {
                const active = option.value === value;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      onChange(option.value);
                      setOpen(false);
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 9,
                      paddingVertical: 7,
                      borderRadius: 4,
                      borderLeftWidth: 2.5,
                      borderLeftColor: active ? accent : "transparent",
                      backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                      minWidth: 0,
                      overflow: "hidden",
                    })}
                  >
                    <View style={{ flex: 1, minWidth: 0, overflow: "hidden", gap: 1 }}>
                      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: active ? "700" : "400" }}>
                        {option.label}
                      </Text>
                      {option.hint ? (
                        <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
                          {option.hint}
                        </Text>
                      ) : null}
                    </View>
                    {active ? <Icon name="Check" size={14} color={c.foreground} /> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </NativeModal>
    </View>
  );
}

export function SectionHeader({ theme, title, right }: { theme: PluginTheme; title: string; right?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.7, textTransform: "uppercase", flexShrink: 1, minWidth: 0 }}
      >
        {title}
      </Text>
      {right ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>{right}</Text>
      ) : null}
    </View>
  );
}

export function MetricCard({ theme, label, value, tone }: { theme: PluginTheme; label: string; value: string; tone?: Tone }) {
  const c = theme.colors;
  return (
    <View
      style={{
        flex: 1,
        minWidth: 120,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        gap: 3,
        overflow: "hidden",
      }}
    >
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>
        {label}
      </Text>
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: tone ? toneColor(theme, tone) : c.foreground, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
        {value}
      </Text>
    </View>
  );
}

export function Field({ theme, label, children, value, mono }: { theme: PluginTheme; label: string; value?: string; mono?: boolean; children?: ReactNode }) {
  return (
    <View style={{ gap: 2, minWidth: 0 }}>
      <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" }}>
        {label}
      </Text>
      {value !== undefined ? (
        <Text selectable style={[{ color: theme.colors.foreground, fontSize: 12.5, flexShrink: 1 }, mono ? ({ fontFamily: "monospace", fontSize: 11.5 } as TextStyle) : null]}>
          {value || "—"}
        </Text>
      ) : null}
      {children}
    </View>
  );
}

export function Divider({ theme }: { theme: PluginTheme }) {
  return <View style={{ height: 1, backgroundColor: theme.colors.border }} />;
}

/** Compact industrial toggle switch compatible with Paseo >=0.13.0 using theme tokens only. */
export function Switch({
  theme,
  value,
  onValueChange,
  disabled,
  busy,
  label,
}: {
  theme: PluginTheme;
  value: boolean;
  onValueChange(next: boolean): void;
  disabled?: boolean;
  busy?: boolean;
  label: string;
}) {
  const c = theme.colors;
  const inactive = Boolean(disabled || busy);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: inactive, busy: Boolean(busy) }}
      disabled={inactive}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => ({
        width: 38,
        height: 20,
        borderRadius: 10,
        padding: 2,
        borderWidth: 1,
        borderColor: value ? c.accent : c.border,
        backgroundColor: value ? c.accent : c.surface2,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: busy ? "center" : value ? "flex-end" : "flex-start",
        opacity: inactive ? 0.5 : pressed ? 0.8 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={value ? c.accentForeground : c.foregroundMuted} />
      ) : (
        <View
          style={{
            width: 14,
            height: 14,
            borderRadius: 7,
            backgroundColor: value ? c.accentForeground : c.foregroundMuted,
          }}
        />
      )}
    </Pressable>
  );
}

export function TelemetryItem({ theme, label, value, mono, valueColor }: { theme: PluginTheme; label: string; value: string; mono?: boolean; valueColor?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" }}>{label}</Text>
      <Text
        style={{
          color: valueColor ?? theme.colors.foreground,
          fontSize: 12,
          fontWeight: "700",
          fontFamily: mono ? "monospace" : undefined,
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function TelemetryDivider({ theme }: { theme: PluginTheme }) {
  return <View style={{ width: 1, height: 12, backgroundColor: theme.colors.border }} />;
}

/** Shared industrial telemetry strip rendered directly below the top command bar on every tab. */
export function TelemetryStrip({ theme, compact, children }: { theme: PluginTheme; compact: boolean; children: ReactNode }) {
  const c = theme.colors;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: compact ? 10 : 16,
        minHeight: 34,
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 7,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        backgroundColor: c.surface1,
      }}
    >
      {children}
    </View>
  );
}

/** Isolated debounced search input that avoids parent re-renders while typing. */
export const SearchBox = memo(function SearchBox({
  theme,
  compact,
  placeholder,
  clearLabel,
  resetToken,
  onCommit,
  accentColor,
}: {
  theme: PluginTheme;
  compact: boolean;
  placeholder: string;
  clearLabel: string;
  resetToken: number;
  onCommit(value: string): void;
  accentColor?: string;
}) {
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const c = theme.colors;
  const accent = accentColor ?? c.accent;

  useEffect(() => {
    if (resetToken > 0) setDraft("");
  }, [resetToken]);

  useEffect(() => {
    const timer = setTimeout(() => {
      onCommit(draft.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [draft, onCommit]);

  return (
    <View
      style={{
        flex: compact ? undefined : 1,
        minWidth: compact ? 0 : 180,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 32,
        paddingHorizontal: 10,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: focused || draft ? accent : c.border,
        backgroundColor: c.surface1,
        overflow: "hidden",
      }}
    >
      <Icon name="Search" size={14} color={c.foregroundMuted} />
      <TextInput
        value={draft}
        onChangeText={setDraft}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        style={[
          { flex: 1, minWidth: 0, color: c.foreground, fontSize: 13, paddingVertical: 6 },
          webFocuslessInputStyle(),
        ]}
      />
      {draft ? (
        <Pressable accessibilityRole="button" accessibilityLabel={clearLabel} hitSlop={8} onPress={() => setDraft("")}>
          <Icon name="X" size={14} color={c.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const ProviderBar = memo(function ProviderBar({
  theme,
  value,
  total,
  counts,
  onChange,
  labels,
}: {
  theme: PluginTheme;
  value: ProviderFilter;
  total: number;
  counts?: ProviderCounts;
  onChange(value: ProviderFilter): void;
  labels: Record<ProviderFilter, string>;
}) {
  const c = theme.colors;
  const allActive = value === "all";
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1, minWidth: 0 }} contentContainerStyle={{ alignItems: "center" }}>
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
        <Pressable
          key="all"
          accessibilityRole="tab"
          accessibilityLabel={`${labels.all}, ${total}`}
          accessibilityState={{ selected: allActive }}
          onPress={() => onChange("all")}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 9,
            paddingVertical: 5,
            borderRadius: 4,
            backgroundColor: allActive ? c.surface2 : pressed ? c.surface0 : "transparent",
            borderWidth: 1,
            borderColor: allActive ? c.border : "transparent",
            borderBottomWidth: allActive ? 2 : 1,
            borderBottomColor: allActive ? c.foreground : "transparent",
          })}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 2.5,
              opacity: allActive ? 1 : 0.72,
            }}
          >
            {PROVIDERS.map((p) => (
              <View
                key={p}
                style={{
                  width: 4.5,
                  height: 4.5,
                  borderRadius: 2.25,
                  backgroundColor: providerBrandColor(p),
                }}
              />
            ))}
          </View>
          <Text style={{ color: allActive ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: allActive ? "700" : "500" }}>{labels.all}</Text>
          <Text style={{ color: allActive ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{total}</Text>
        </Pressable>
        {PROVIDERS.map((provider) => {
          const active = value === provider;
          const count = counts?.[provider] ?? 0;
          const brandColor = providerBrandColor(provider);
          return (
            <Pressable
              key={provider}
              accessibilityRole="tab"
              accessibilityLabel={`${labels[provider]}, ${count}`}
              accessibilityState={{ selected: active }}
              onPress={() => onChange(provider)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: 4,
                backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                borderWidth: 1,
                borderColor: active ? c.border : "transparent",
                borderBottomWidth: active ? 2 : 1,
                borderBottomColor: active ? brandColor : "transparent",
                opacity: !active && count === 0 ? 0.55 : 1,
              })}
            >
              <ProviderLogo provider={provider} size={14} />
              <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11.5, fontWeight: active ? "700" : "500", fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {count}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
});

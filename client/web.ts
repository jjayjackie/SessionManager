import {
  AccessibilityInfo,
  Platform,
  type PressableProps,
  type TextInputProps,
  type TextStyle,
  type ViewProps,
  type ViewStyle,
} from "react-native";

/**
 * Guarded browser-storage and WAI-ARIA web-accessibility adapters for web and desktop Paseo
 * clients. On React Native mobile where browser globals or web ARIA props are absent, every
 * helper degrades cleanly without runtime warnings.
 */

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WebKeyEvent {
  key?: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
}

interface WebInputLike {
  value?: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  select?: () => void;
}

interface WebMouseInputEvent {
  button?: number;
  currentTarget?: WebInputLike | null;
  preventDefault?: () => void;
}

interface WebGlobalEventsLike {
  document?: { activeElement?: unknown };
  addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

const pendingSelectCleanups = new WeakMap<object, () => void>();

function clearPendingSelect(el: object): void {
  const cleanup = pendingSelectCleanups.get(el);
  if (cleanup) {
    pendingSelectCleanups.delete(el);
    cleanup();
  }
}

export function webTextInputProps(opts: {
  onKeyDown?: (event: WebKeyEvent) => void;
  selectAllOnInitialClick?: boolean;
}): Partial<TextInputProps> {
  if (Platform.OS !== "web") {
    return {};
  }
  const props: Record<string, unknown> = {};
  if (opts.onKeyDown) {
    props.onKeyDown = opts.onKeyDown;
  }
  if (opts.selectAllOnInitialClick) {
    props.onMouseDown = (event: WebMouseInputEvent) => {
      const el = event.currentTarget;
      if (!el || typeof el !== "object") return;
      clearPendingSelect(el);
      if (typeof event.button === "number" && event.button !== 0) return;
      const webGlobal = globalThis as unknown as WebGlobalEventsLike;
      const activeEl = webGlobal.document?.activeElement ?? null;
      if (activeEl === (el as unknown)) return;
      const finishGesture = () => {
        clearPendingSelect(el);
      };
      const cleanup = () => {
        webGlobal.removeEventListener?.("mouseup", finishGesture);
        webGlobal.removeEventListener?.("pointercancel", finishGesture);
        webGlobal.removeEventListener?.("blur", finishGesture);
      };
      pendingSelectCleanups.set(el, cleanup);
      webGlobal.addEventListener?.("mouseup", finishGesture, { once: true });
      webGlobal.addEventListener?.("pointercancel", finishGesture, { once: true });
      webGlobal.addEventListener?.("blur", finishGesture, { once: true });
    };
    props.onMouseUp = (event: WebMouseInputEvent) => {
      const el = event.currentTarget;
      if (!el || typeof el !== "object" || !pendingSelectCleanups.has(el)) return;
      clearPendingSelect(el);
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const len = typeof el.value === "string" ? el.value.length : 0;
      if (typeof start === "number" && typeof end === "number" && start !== end) {
        if (start === 0 && end === len) {
          event.preventDefault?.();
        }
        return;
      }
      event.preventDefault?.();
      if (typeof el.select === "function") {
        el.select();
      }
    };
  }
  return props as unknown as Partial<TextInputProps>;
}

export function webLiveRegionProps(): Partial<ViewProps> {
  if (Platform.OS !== "web") {
    return { accessibilityLiveRegion: "polite" };
  }
  return {
    role: "status",
    "aria-live": "polite",
    "aria-atomic": true,
  } as unknown as Partial<ViewProps>;
}

/** Announces explicit navigation updates on native iOS VoiceOver (Web & Android use the polite live region). */
export function announcePoliteNative(message: string): void {
  if (Platform.OS !== "ios" || !message) return;
  const info = AccessibilityInfo as unknown as {
    announceForAccessibilityWithOptions?: (announcement: string, options?: { queue?: boolean }) => void;
    announceForAccessibility?: (announcement: string) => void;
  };
  if (typeof info.announceForAccessibilityWithOptions === "function") {
    info.announceForAccessibilityWithOptions(message, { queue: false });
  } else if (typeof info.announceForAccessibility === "function") {
    info.announceForAccessibility(message);
  }
}

export function webTabProps(opts: {
  id: string;
  controls: string;
  selected: boolean;
  onKeyDown: (event: WebKeyEvent) => void;
}): Partial<PressableProps> {
  if (Platform.OS !== "web") {
    return { id: opts.id };
  }
  return {
    id: opts.id,
    tabIndex: opts.selected ? 0 : -1,
    "aria-selected": opts.selected,
    "aria-controls": opts.controls,
    onKeyDown: opts.onKeyDown,
  } as unknown as Partial<PressableProps>;
}

export function webTabPanelProps(opts: { id: string; labelledBy: string }): Partial<ViewProps> {
  if (Platform.OS !== "web") {
    return { id: opts.id };
  }
  return {
    id: opts.id,
    role: "tabpanel",
    "aria-labelledby": opts.labelledBy,
    tabIndex: 0,
  } as unknown as Partial<ViewProps>;
}

export function webScrollRegionProps(label?: string): Partial<ViewProps> {
  if (Platform.OS !== "web") {
    return {};
  }
  return {
    tabIndex: 0,
    ...(label ? { role: "region", "aria-label": label } : {}),
  } as unknown as Partial<ViewProps>;
}

/** Reserves a stable horizontal scrollbar gutter on Web/Desktop so hover readout changes never shift plots. */
export const webHorizontalScrollStyle: ViewStyle =
  Platform.OS === "web" ? ({ overflowX: "scroll" } as unknown as ViewStyle) : {};

/** Suppresses horizontal scrollbars on Web/Desktop when a persistent ScrollView fits its viewport. */
export const webHiddenHorizontalOverflowStyle: ViewStyle =
  Platform.OS === "web" ? ({ overflowX: "hidden" } as unknown as ViewStyle) : {};

interface ParsedColorChannels {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColorChannels(color: string): ParsedColorChannels | null {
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
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      return null;
    }
    return {
      r: Math.max(0, Math.min(255, r)),
      g: Math.max(0, Math.min(255, g)),
      b: Math.max(0, Math.min(255, b)),
      a: Math.max(0, Math.min(1, a)),
    };
  }
  return null;
}

/** Derives a translucent color dynamically from any Paseo `theme.colors` token without hardcoded hex/rgb values. */
export function withAlpha(color: string, alpha: number): string {
  const parsed = parseColorChannels(color);
  if (!parsed) return color;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  const roundedAlpha = Number(clamped.toFixed(3));
  return `rgba(${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ${Math.round(parsed.b)}, ${roundedAlpha})`;
}

/** Returns true when a Paseo theme surface color is perceptually dark (sRGB luminance < 0.5). */
export function isDarkColor(color: string): boolean {
  const parsed = parseColorChannels(color);
  if (!parsed) return true;
  const lin = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin(parsed.r) + 0.7152 * lin(parsed.g) + 0.0722 * lin(parsed.b);
  return lum < 0.5;
}

/** Guarded frosted liquid-glass styling for floating action buttons on Web/Desktop with graceful native fallback. */
export function webLiquidGlassFabStyle(opts: {
  bg: string;
  border: string;
  shadow: string;
  specular?: string;
  hovered?: boolean;
  pressed?: boolean;
}): ViewStyle {
  if (Platform.OS !== "web") {
    return {
      backgroundColor: opts.bg,
      borderColor: opts.border,
      shadowColor: opts.shadow,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.24,
      shadowRadius: 10,
      elevation: 6,
      ...(opts.pressed ? { transform: [{ scale: 0.94 }] } : {}),
    };
  }
  const specular = opts.specular ?? opts.border;
  const boxShadow = opts.hovered
    ? `0 10px 26px -4px ${opts.shadow}, 0 2px 8px -1px ${opts.shadow}, inset 0 1px 0 ${specular}, inset 0 -1px 0 ${opts.border}`
    : `0 6px 18px -4px ${opts.shadow}, 0 1px 4px -1px ${opts.shadow}, inset 0 1px 0 ${specular}, inset 0 -1px 0 ${opts.border}`;
  return {
    backgroundColor: opts.bg,
    borderColor: opts.border,
    backdropFilter: "blur(16px) saturate(180%)",
    WebkitBackdropFilter: "blur(16px) saturate(180%)",
    boxShadow,
    transition:
      "transform 160ms cubic-bezier(0.22, 1, 0.36, 1), background-color 160ms ease, border-color 160ms ease, box-shadow 160ms ease, opacity 140ms ease",
    transform: opts.pressed ? [{ scale: 0.94 }] : opts.hovered ? [{ scale: 1.05 }] : [{ scale: 1 }],
    cursor: "pointer",
  } as unknown as ViewStyle;
}

/**
 * True when CSS `position: "sticky"` can pin a floating bottom-right expand FAB inside Paseo's
 * outer scrollable popover container (Web/Desktop). On native mobile where `position: "sticky"`
 * is unavailable, popovers pin the liquid-glass `+` button in the top header bar so it remains
 * reachable in one tap without scrolling to the bottom of long content.
 */
export const supportsStickyFloatingFab = Platform.OS === "web";

/**
 * Keeps the circular floating expand FAB pinned at the bottom-right corner of Paseo's single
 * scrollable popover viewport on Web/Desktop without introducing an inner ScrollView, and uses
 * absolute bottom-right positioning on native mobile.
 */
export function webStickyFabContainerStyle(): ViewStyle {
  if (Platform.OS !== "web") {
    return {
      position: "absolute",
      right: 12,
      bottom: 12,
      zIndex: 20,
      pointerEvents: "box-none",
    };
  }
  return {
    position: "sticky",
    bottom: 12,
    alignSelf: "flex-end",
    marginRight: 12,
    marginTop: -50,
    marginBottom: 12,
    zIndex: 20,
    pointerEvents: "box-none",
  } as unknown as ViewStyle;
}

/** Adds a native browser hover tooltip on Web/Desktop while staying a no-op on native mobile. */
export function webTitleProps(title: string): Partial<PressableProps> {
  if (Platform.OS !== "web" || !title) return {};
  return { title } as unknown as Partial<PressableProps>;
}

/**
 * Suppresses the browser's default focus outline on `<TextInput>` inside custom-framed containers
 * on Web/Desktop so `overflow: "hidden"` never clips it into a vertical bar over the text caret.
 * Callers render clean, accessible focus feedback on the outer container border instead.
 */
export function webFocuslessInputStyle(): TextStyle | undefined {
  if (Platform.OS !== "web") return undefined;
  return {
    outlineStyle: "none",
    outlineWidth: 0,
    boxShadow: "none",
  } as unknown as TextStyle;
}

export function focusElement(node: unknown): void {
  if (node && typeof (node as { focus?: () => void }).focus === "function") {
    (node as { focus: () => void }).focus();
  }
}

function getStorage(): WebStorageLike | null {
  try {
    const store = (globalThis as { localStorage?: WebStorageLike }).localStorage;
    return store && typeof store.getItem === "function" && typeof store.setItem === "function" ? store : null;
  } catch {
    return null;
  }
}

export function readStoredJson<T>(key: string): T | null {
  const store = getStorage();
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeStoredJson(key: string, value: unknown): void {
  const store = getStorage();
  if (!store) return;
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // Quota exceeded or restricted storage mode — in-memory state still works.
  }
}

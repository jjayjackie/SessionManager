import { AccessibilityInfo, Platform, type PressableProps, type TextInputProps, type ViewProps, type ViewStyle } from "react-native";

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

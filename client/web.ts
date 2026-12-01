import { Platform, type PressableProps, type ViewProps, type ViewStyle } from "react-native";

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
  preventDefault?: () => void;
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

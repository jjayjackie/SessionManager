import { ReasonCodeSchema, type ReasonCode } from "../shared/schema";

/** Locale-aware date formatting; falls back to ISO text where Intl is unavailable. */
export function formatDateTime(iso: string | null, locale: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
  } catch {
    return date.toISOString().replace("T", " ").slice(0, 16);
  }
}

export function formatTime(iso: string | null, locale: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

export function formatTimeSeconds(iso: string | null, locale: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

export function formatInteger(value: number | null | undefined, locale: string): string {
  if (value == null || !Number.isFinite(value)) return "—";
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(value));
  } catch {
    return String(Math.round(value));
  }
}

export function formatCompactCount(value: number | null | undefined, locale: string): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000) return formatInteger(value, locale);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : 1)}M`;
  return `${(value / 1_000_000_000).toFixed(1)}B`;
}

export function formatPercentValue(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  return `${value.toFixed(digits)}%`;
}

export function formatDurationHuman(ms: number | null | undefined, locale: string): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const zh = locale.toLowerCase().startsWith("zh");
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1_000;
  if (totalSec < 60) {
    const sec = totalSec < 10 ? totalSec.toFixed(1) : String(Math.round(totalSec));
    return zh ? `${sec}秒` : `${sec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (mins < 60) {
    const secPad = String(remSec).padStart(2, "0");
    return zh ? `${mins}分${secPad}秒` : `${mins}m ${remSec}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return zh ? `${hours}小时${remMin}分` : `${hours}h ${remMin}m`;
}

export function formatResetCountdown(iso: string | null, locale: string, now = Date.now()): string {
  if (!iso) return "";
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return "";
  const diffSec = Math.max(0, Math.round((target - now) / 1_000));
  if (diffSec <= 0) return "";
  try {
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "short" });
    if (diffSec < 3_600) return relative.format(Math.max(1, Math.round(diffSec / 60)), "minute");
    if (diffSec < 86_400) return relative.format(Math.max(1, Math.round(diffSec / 3_600)), "hour");
    return relative.format(Math.max(1, Math.round(diffSec / 86_400)), "day");
  } catch {
    return "";
  }
}

/** Compact relative age such as "5m", "3h", "2d"; dates older than a week use the short date. */
export function formatAge(iso: string | null, locale: string, now = Date.now()): string {
  if (!iso) return "—";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  try {
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });
    if (seconds < 60) return relative.format(-seconds, "second");
    if (seconds < 3600) return relative.format(-Math.round(seconds / 60), "minute");
    if (seconds < 86_400) return relative.format(-Math.round(seconds / 3600), "hour");
    if (seconds < 7 * 86_400) return relative.format(-Math.round(seconds / 86_400), "day");
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(time));
  } catch {
    return new Date(time).toISOString().slice(0, 10);
  }
}

/** Finds a known reason code in an RPC error, so the message can be translated. */
export function reasonFromError(error: unknown): ReasonCode | null {
  const message = error instanceof Error ? error.message : String(error ?? "");
  for (const code of ReasonCodeSchema.options) {
    if (new RegExp(`(^|[^a-z_])${code}([^a-z_]|$)`).test(message)) return code;
  }
  return null;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

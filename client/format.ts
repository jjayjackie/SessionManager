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

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Fixed-width tabular timestamp for Request Logs so columns never wrap or collide across locales. */
export function formatRequestLogTime(iso: string | null, multiDay: boolean): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  if (!multiDay) return `${hh}:${mm}:${ss}`;
  const nowYear = new Date().getFullYear();
  const y = date.getFullYear();
  const m = pad2(date.getMonth() + 1);
  const d = pad2(date.getDate());
  return y === nowYear ? `${m}-${d} ${hh}:${mm}:${ss}` : `${y}-${m}-${d} ${hh}:${mm}`;
}

export function formatLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function defaultCustomRangeStrings(now = new Date()): { start: string; end: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  return { start: formatLocalDateInput(start), end: formatLocalDateInput(now) };
}

/**
 * Parses `YYYY-MM-DD` or `YYYY-MM-DD HH:mm` (local time) into an ISO-8601 datetime with offset.
 * For `bound === "end"`, produces an exclusive upper bound (next local midnight for date-only input,
 * or start of the next minute when time is provided) matching server half-open `[start, end)` filtering.
 */
export function parseLocalBoundaryIso(raw: string, bound: "start" | "end"): string | null {
  const text = raw.trim();
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const base = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    base.getFullYear() !== year ||
    base.getMonth() !== month - 1 ||
    base.getDate() !== day ||
    (hasTime && (base.getHours() !== hour || base.getMinutes() !== minute))
  ) {
    return null;
  }
  const d =
    bound === "start"
      ? base
      : hasTime
        ? new Date(base.getTime() + 60_000)
        : new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const offH = pad2(Math.floor(absOffset / 60));
  const offM = pad2(absOffset % 60);
  const msStr = String(d.getMilliseconds()).padStart(3, "0");
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${msStr}${sign}${offH}:${offM}`;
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

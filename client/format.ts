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

export function formatLocalDateSlash(date: Date): string {
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

export function formatLocalTimeHm(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatLocalDateTimeSlash(date: Date): string {
  return `${formatLocalDateSlash(date)} ${formatLocalTimeHm(date)}`;
}

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  hasTime: boolean;
  /** Optional explicit UTC offset (`±HH:MM`) used to disambiguate repeated fall-back DST hours. */
  offset: string | null;
}

export interface LocalDateTimeCandidate {
  offsetMin: number;
  offset: string;
  ms: number;
  iso: string;
}

function formatOffsetMinutes(offsetMin: number): string {
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function parseOffsetMinutes(raw: string): number | null {
  if (raw === "Z") return 0;
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(raw);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  if (total > 14 * 60) return null;
  return match[1] === "+" ? total : -total;
}

function formatDateWithOffset(d: Date, offsetMin: number): string {
  const wall = new Date(d.getTime() + offsetMin * 60_000);
  const msStr = String(wall.getUTCMilliseconds()).padStart(3, "0");
  return `${wall.getUTCFullYear()}-${pad2(wall.getUTCMonth() + 1)}-${pad2(wall.getUTCDate())}T${pad2(wall.getUTCHours())}:${pad2(wall.getUTCMinutes())}:${pad2(wall.getUTCSeconds())}.${msStr}${formatOffsetMinutes(offsetMin)}`;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

/**
 * Resolves all local instants matching a wall-clock `dateStr` + `timeStr` in the current timezone.
 * Returns 0 items for DST-skipped gaps, 1 item for normal times, and 2 items (sorted earliest-first)
 * for repeated fall-back DST hours.
 */
export function resolveLocalDateTimeCandidates(dateStr: string, timeStr: string): LocalDateTimeCandidate[] {
  const dateMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) return [];
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (!isValidCalendarDate(year, month, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return [];

  const utcWall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const baseLocal = new Date(year, month - 1, day, hour, minute, 0, 0);
  const probeMs = [
    utcWall - 12 * 3_600_000,
    utcWall - 3 * 3_600_000,
    utcWall - 2 * 3_600_000,
    utcWall - 3_600_000,
    utcWall,
    utcWall + 3_600_000,
    utcWall + 2 * 3_600_000,
    utcWall + 3 * 3_600_000,
    utcWall + 12 * 3_600_000,
    baseLocal.getTime() - 3_600_000,
    baseLocal.getTime(),
    baseLocal.getTime() + 3_600_000,
  ];
  const probeOffsets = new Set<number>();
  for (const ms of probeMs) {
    probeOffsets.add(-new Date(ms).getTimezoneOffset());
  }

  const found = new Map<number, LocalDateTimeCandidate>();
  for (const offsetMin of probeOffsets) {
    const candidateMs = utcWall - offsetMin * 60_000;
    const d = new Date(candidateMs);
    if (
      d.getFullYear() === year &&
      d.getMonth() === month - 1 &&
      d.getDate() === day &&
      d.getHours() === hour &&
      d.getMinutes() === minute &&
      -d.getTimezoneOffset() === offsetMin
    ) {
      found.set(candidateMs, {
        offsetMin,
        offset: formatOffsetMinutes(offsetMin),
        ms: candidateMs,
        iso: formatDateWithOffset(d, offsetMin),
      });
    }
  }
  return [...found.values()].sort((a, b) => a.ms - b.ms);
}

/**
 * Validates and parses local `YYYY/MM/DD [HH:MM [±HH:MM]]` or `YYYY-MM-DD [HH:MM [±HH:MM]]` strings,
 * rejecting invalid calendar dates and DST-skipped times while preserving explicit DST offsets.
 */
export function parseLocalDateTimeParts(raw: string): LocalDateTimeParts | null {
  const text = raw.trim();
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?:\s*([+-]\d{2}:\d{2}|Z))?)?$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  if (!isValidCalendarDate(year, month, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  if (!hasTime) {
    return { year, month, day, hour: 0, minute: 0, hasTime: false, offset: null };
  }
  const rawOffset = match[6];
  if (rawOffset !== undefined) {
    const offsetMin = parseOffsetMinutes(rawOffset);
    if (offsetMin === null) return null;
    return { year, month, day, hour, minute, hasTime: true, offset: formatOffsetMinutes(offsetMin) };
  }
  const candidates = resolveLocalDateTimeCandidates(
    `${year}/${pad2(month)}/${pad2(day)}`,
    `${pad2(hour)}:${pad2(minute)}`,
  );
  if (candidates.length === 0) return null;
  return { year, month, day, hour, minute, hasTime: true, offset: null };
}

export function defaultCustomRangeStrings(now = new Date()): { start: string; end: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  return { start: formatLocalDateInput(start), end: formatLocalDateInput(now) };
}

/**
 * Parses `YYYY-MM-DD`, `YYYY/MM/DD`, or `YYYY/MM/DD HH:MM [±HH:MM]` into an ISO-8601 datetime with offset.
 * Explicit times resolve to the exact entered instant (`+0ms`, half-open `[start, end)`), while date-only
 * `bound === "end"` resolves to the next local midnight so the entire end day is included.
 */
export function parseLocalBoundaryIso(raw: string, bound: "start" | "end"): string | null {
  const parts = parseLocalDateTimeParts(raw);
  if (!parts) return null;
  const { year, month, day, hour, minute, hasTime, offset } = parts;
  if (hasTime) {
    if (offset !== null) {
      const offsetMin = parseOffsetMinutes(offset);
      if (offsetMin === null) return null;
      const ms = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - offsetMin * 60_000;
      return formatDateWithOffset(new Date(ms), offsetMin);
    }
    const candidates = resolveLocalDateTimeCandidates(
      `${year}/${pad2(month)}/${pad2(day)}`,
      `${pad2(hour)}:${pad2(minute)}`,
    );
    return candidates[0]?.iso ?? null;
  }
  const d =
    bound === "start"
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  return formatDateWithOffset(d, -d.getTimezoneOffset());
}

/**
 * Normalizes and validates separate local date (`YYYY/MM/DD`), optional time (`HH:MM`), and optional
 * DST offset (`±HH:MM`) into a single canonical string + offset ISO boundary. Blank time remains
 * date-only so midnight DST gaps stay valid; ambiguous fall-back DST times embed their chosen offset.
 */
export function normalizeLocalDateTimeValue(
  dateStr: string,
  timeStr: string,
  bound: "start" | "end",
  preferredOffset?: string | null,
): { text: string; iso: string; offset: string | null } | null {
  const cleanDate = dateStr.trim();
  const cleanTime = timeStr.trim();
  if (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(cleanDate)) return null;
  if (!cleanTime) {
    const dateParts = parseLocalDateTimeParts(cleanDate);
    if (!dateParts) return null;
    const text = `${dateParts.year}/${pad2(dateParts.month)}/${pad2(dateParts.day)}`;
    const iso = parseLocalBoundaryIso(text, bound);
    return iso ? { text, iso, offset: null } : null;
  }
  if (!/^\d{1,2}:\d{2}$/.test(cleanTime)) return null;
  const candidates = resolveLocalDateTimeCandidates(cleanDate, cleanTime);
  if (candidates.length === 0) return null;
  const chosen = (preferredOffset ? candidates.find((c) => c.offset === preferredOffset) : null) ?? candidates[0];
  const dateParts = parseLocalDateTimeParts(cleanDate);
  const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(cleanTime);
  if (!dateParts || !timeMatch) return null;
  const baseText = `${dateParts.year}/${pad2(dateParts.month)}/${pad2(dateParts.day)} ${pad2(Number(timeMatch[1]))}:${pad2(Number(timeMatch[2]))}`;
  const text = candidates.length > 1 ? `${baseText} ${chosen.offset}` : baseText;
  return { text, iso: chosen.iso, offset: candidates.length > 1 ? chosen.offset : null };
}

/** Combines separate local date (`YYYY/MM/DD`) and time (`HH:MM`) inputs into an offset ISO boundary string. */
export function parseLocalDateTimeIso(dateStr: string, timeStr: string, bound: "start" | "end"): string | null {
  return normalizeLocalDateTimeValue(dateStr, timeStr, bound)?.iso ?? null;
}

/**
 * Migrates a legacy v1 inclusive-minute custom end (`YYYY-MM-DD HH:MM` / `YYYY/MM/DD HH:MM`)
 * to an exclusive v2 upper bound by adding +1 elapsed minute to the original end instant.
 * Date-only bounds, bounds already carrying an explicit UTC offset, and invalid strings are
 * returned unchanged so existing ranges (including `10:00`–`10:00`) stay valid after upgrade.
 */
export function migrateLegacyTimedEnd(raw: string): string {
  const trimmed = raw.trim();
  const parts = parseLocalDateTimeParts(trimmed);
  if (!parts || !parts.hasTime || parts.offset !== null) return trimmed;
  const datePart = `${parts.year}/${pad2(parts.month)}/${pad2(parts.day)}`;
  const timePart = `${pad2(parts.hour)}:${pad2(parts.minute)}`;
  const candidates = resolveLocalDateTimeCandidates(datePart, timePart);
  if (candidates.length === 0) return trimmed;
  const nextDate = new Date(candidates[0].ms + 60_000);
  const nextDateStr = formatLocalDateSlash(nextDate);
  const nextTimeStr = formatLocalTimeHm(nextDate);
  const nextCandidates = resolveLocalDateTimeCandidates(nextDateStr, nextTimeStr);
  if (nextCandidates.length > 1) {
    return `${nextDateStr} ${nextTimeStr} ${formatOffsetMinutes(-nextDate.getTimezoneOffset())}`;
  }
  return `${nextDateStr} ${nextTimeStr}`;
}

/** Compact toolbar display text for a custom date-time range (omits current year and default full-day times). */
export function formatCompactRangeSummary(
  startStr: string,
  endStr: string,
  followNow: boolean,
  nowLabel: string,
  now = new Date(),
): string {
  const s = parseLocalDateTimeParts(startStr);
  const e = parseLocalDateTimeParts(endStr);
  const nowYear = now.getFullYear();
  const fmt = (p: LocalDateTimeParts, includeYear: boolean, includeTime: boolean) => {
    const datePart = includeYear ? `${p.year}/${pad2(p.month)}/${pad2(p.day)}` : `${pad2(p.month)}/${pad2(p.day)}`;
    if (!includeTime || !p.hasTime) return datePart;
    const timePart = `${pad2(p.hour)}:${pad2(p.minute)}`;
    return p.offset ? `${datePart} ${timePart} ${p.offset}` : `${datePart} ${timePart}`;
  };
  if (followNow) {
    if (!s) return `${startStr.trim()} ~ ${nowLabel}`;
    const includeYear = s.year !== nowYear;
    const includeTime = s.hasTime && (Boolean(s.offset) || s.hour !== 0 || s.minute !== 0);
    return `${fmt(s, includeYear, includeTime)} ~ ${nowLabel}`;
  }
  if (!s || !e) return `${startStr.trim()} ~ ${endStr.trim()}`;
  const includeYear = s.year !== nowYear || e.year !== nowYear;
  const hasExplicitOffset = Boolean(s.offset || e.offset);
  const fullDayPair =
    !hasExplicitOffset &&
    (!s.hasTime || (s.hour === 0 && s.minute === 0)) &&
    (!e.hasTime || (e.hour === 23 && e.minute === 59));
  const includeTime = hasExplicitOffset || (!fullDayPair && (s.hasTime || e.hasTime));
  return `${fmt(s, includeYear, includeTime)} ~ ${fmt(e, includeYear, includeTime)}`;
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

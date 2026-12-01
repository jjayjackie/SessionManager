import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal as NativeModal, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import type { UsageRange } from "../shared/usage-schema";
import {
  formatCompactRangeSummary,
  formatLocalDateSlash,
  formatLocalTimeHm,
  normalizeLocalDateTimeValue,
  parseLocalBoundaryIso,
  parseLocalDateTimeParts,
  resolveLocalDateTimeCandidates,
  type LocalDateTimeCandidate,
} from "./format";
import { messages } from "./messages";
import { accessibleFillPair } from "./ui";

export interface DateRangeValue {
  range: UsageRange;
  /** Local start date-time string (`YYYY/MM/DD HH:MM` or `YYYY-MM-DD`), used when `range === "custom"`. */
  customStart: string;
  /** Local end date-time string (`YYYY/MM/DD HH:MM` or `YYYY-MM-DD`), used when `range === "custom"` and `!followNow`. */
  customEnd: string;
  /** When true and `range === "custom"`, end tracks the live current time (`endIso: null`). */
  followNow: boolean;
}

export interface DateRangePickerProps {
  theme: PluginTheme;
  /** Toolbar field label, e.g. `t("usage.timeLabel")`. */
  label: string;
  value: DateRangeValue;
  onChange(next: DateRangeValue): void;
  compact?: boolean;
  highlighted?: boolean;
  accentColor?: string;
  accentForeground?: string;
}

type PresetRange = "today" | "24h" | "7d" | "14d" | "30d" | "all";
const PRESET_RANGES: readonly PresetRange[] = ["today", "24h", "7d", "14d", "30d", "all"];
const QUICK_TIMES = ["00:00", "09:00", "12:00", "18:00", "23:59"] as const;
const CALENDAR_DAY_MS = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateKeySlash(year: number, month: number, day: number): string {
  return `${year}/${pad2(month)}/${pad2(day)}`;
}

function dateOrdinal(dateStr: string): number | null {
  const parts = parseLocalDateTimeParts(dateStr);
  if (!parts) return null;
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function parseTimeHm(raw: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function stepTimeHm(raw: string, deltaHours: number, deltaMinutes: number, fallbackHour: number, fallbackMinute: number): string {
  const current = parseTimeHm(raw) ?? { hour: fallbackHour, minute: fallbackMinute };
  const total = ((current.hour * 60 + current.minute + deltaHours * 60 + deltaMinutes) % 1440 + 1440) % 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

function formatLocalOffsetString(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function computePresetDates(range: Exclude<UsageRange, "custom">, now: Date): {
  startDate: string;
  startTime: string;
  startOffset: string | null;
  endDate: string;
  endTime: string;
  endOffset: string | null;
} {
  if (range === "all") {
    return { startDate: "", startTime: "", startOffset: null, endDate: "", endTime: "", endOffset: null };
  }
  const endDate = formatLocalDateSlash(now);
  const endTime = formatLocalTimeHm(now);
  const endOffset = formatLocalOffsetString(now);
  if (range === "24h") {
    const start = new Date(now.getTime() - CALENDAR_DAY_MS);
    return {
      startDate: formatLocalDateSlash(start),
      startTime: formatLocalTimeHm(start),
      startOffset: formatLocalOffsetString(start),
      endDate,
      endTime,
      endOffset,
    };
  }
  let start: Date;
  if (range === "today") {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  } else if (range === "7d") {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0);
  } else if (range === "14d") {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13, 0, 0, 0, 0);
  } else if (range === "30d") {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0);
  } else {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  }
  return {
    startDate: formatLocalDateSlash(start),
    startTime: formatLocalTimeHm(start),
    startOffset: formatLocalOffsetString(start),
    endDate,
    endTime,
    endOffset,
  };
}

function splitStoredBound(
  raw: string,
  bound: "start" | "end",
): { date: string; time: string; offset: string | null; preservedRaw: string | null } {
  const trimmed = raw.trim();
  const parts = parseLocalDateTimeParts(trimmed);
  if (!parts) return { date: trimmed, time: "", offset: null, preservedRaw: null };
  // Project explicit-offset instants into the current local zone's wall date/time + offset for editing,
  // while keeping `preservedRaw` so untouched Apply never drops an explicit fixed-instant offset across zones.
  if (parts.hasTime && parts.offset !== null) {
    const iso = parseLocalBoundaryIso(trimmed, bound);
    if (iso) {
      const instant = new Date(Date.parse(iso));
      if (!Number.isNaN(instant.getTime())) {
        return {
          date: formatLocalDateSlash(instant),
          time: formatLocalTimeHm(instant),
          offset: formatLocalOffsetString(instant),
          preservedRaw: trimmed,
        };
      }
    }
  }
  return {
    date: formatDateKeySlash(parts.year, parts.month, parts.day),
    time: parts.hasTime ? `${pad2(parts.hour)}:${pad2(parts.minute)}` : "",
    offset: parts.offset,
    preservedRaw: null,
  };
}

function formatCalendarMonthTitle(year: number, monthIndex: number, locale: string): string {
  if (locale.toLowerCase().startsWith("zh")) {
    return `${year}年${monthIndex + 1}月`;
  }
  try {
    return new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" }).format(
      new Date(Date.UTC(year, monthIndex, 15)),
    );
  } catch {
    return `${year}/${pad2(monthIndex + 1)}`;
  }
}

interface CalendarCell {
  key: string;
  dateSlash: string;
  ordinal: number;
  day: number;
  inCurrentMonth: boolean;
}

function buildCalendarRows(viewYear: number, viewMonth: number): CalendarCell[][] {
  const firstDow = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const gridStartUtc = Date.UTC(viewYear, viewMonth, 1 - firstDow);
  const rows: CalendarCell[][] = [];
  for (let row = 0; row < 6; row += 1) {
    const week: CalendarCell[] = [];
    for (let col = 0; col < 7; col += 1) {
      const utc = gridStartUtc + (row * 7 + col) * CALENDAR_DAY_MS;
      const d = new Date(utc);
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth() + 1;
      const day = d.getUTCDate();
      const dateSlash = formatDateKeySlash(year, month, day);
      week.push({
        key: dateSlash,
        dateSlash,
        ordinal: utc,
        day,
        inCurrentMonth: year === viewYear && month === viewMonth + 1,
      });
    }
    rows.push(week);
  }
  return rows;
}

/**
 * Interactive cross-platform Date-Time Range Picker with preset pills, editable date/time cards,
 * live "follow current time" end mode, and a 6-week interactive calendar popover.
 */
export function DateRangePicker({
  theme,
  label,
  value,
  onChange,
  compact,
  highlighted,
  accentColor,
  accentForeground,
}: DateRangePickerProps) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const accent = accentColor ?? c.accent;
  const isMonochromeAccent = accent === c.foreground;
  const fillPair = accessibleFillPair(theme, accent);
  const fillBg = fillPair.backgroundColor;
  const fillBorder = fillPair.borderColor;
  const onAccent = accentForeground && fillBg === accent ? accentForeground : fillPair.inkColor;
  const { width: winWidth, height: winHeight } = useWindowDimensions();

  const triggerRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  const [draftRange, setDraftRange] = useState<UsageRange>(value.range);
  const [draftStartDate, setDraftStartDate] = useState("");
  const [draftStartTime, setDraftStartTime] = useState("");
  const [draftStartOffset, setDraftStartOffset] = useState<string | null>(null);
  const [startPreservedRaw, setStartPreservedRaw] = useState<string | null>(null);
  const [draftEndDate, setDraftEndDate] = useState("");
  const [draftEndTime, setDraftEndTime] = useState("");
  const [draftEndOffset, setDraftEndOffset] = useState<string | null>(null);
  const [endPreservedRaw, setEndPreservedRaw] = useState<string | null>(null);
  const [draftFollowNow, setDraftFollowNow] = useState(value.followNow);
  const [activeField, setActiveField] = useState<"start" | "end">("start");
  const [timeStepperField, setTimeStepperField] = useState<"start" | "end" | null>(null);
  const [timeEdited, setTimeEdited] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [viewYear, setViewYear] = useState(() => new Date().getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date().getMonth());

  // Refresh the live "now" timestamp while the popover is open and following current time.
  useEffect(() => {
    if (!open || !draftFollowNow) return;
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 15_000);
    return () => clearInterval(timer);
  }, [draftFollowNow, open]);

  const liveNow = useMemo(() => new Date(nowTick), [nowTick]);
  const liveEndDate = formatLocalDateSlash(liveNow);
  const liveEndTime = formatLocalTimeHm(liveNow);

  const initializeDraft = () => {
    const now = new Date();
    setNowTick(now.getTime());
    setDraftRange(value.range);
    setActiveField("start");
    setTimeStepperField(null);

    if (value.range === "custom") {
      const startParts = splitStoredBound(value.customStart, "start");
      const endParts = splitStoredBound(value.customEnd, "end");
      setDraftStartDate(startParts.date);
      setDraftStartTime(startParts.time);
      setDraftStartOffset(startParts.offset);
      setStartPreservedRaw(startParts.preservedRaw);
      setDraftEndDate(endParts.date);
      setDraftEndTime(endParts.time);
      setDraftEndOffset(endParts.offset);
      setEndPreservedRaw(endParts.preservedRaw);
      setDraftFollowNow(value.followNow);
      const parsedStart = parseLocalDateTimeParts(startParts.date);
      const parsedEnd = value.followNow ? null : parseLocalDateTimeParts(endParts.date);
      const focus = parsedStart ?? parsedEnd;
      setViewYear(focus ? focus.year : now.getFullYear());
      setViewMonth(focus ? focus.month - 1 : now.getMonth());
      setTimeEdited(startParts.time !== "" || (!value.followNow && endParts.time !== ""));
    } else {
      const preview = computePresetDates(value.range, now);
      setDraftStartDate(preview.startDate);
      setDraftStartTime(preview.startTime);
      setDraftStartOffset(preview.startOffset);
      setStartPreservedRaw(null);
      setDraftEndDate(preview.endDate);
      setDraftEndTime(preview.endTime);
      setDraftEndOffset(preview.endOffset);
      setEndPreservedRaw(null);
      setDraftFollowNow(false);
      const focus = parseLocalDateTimeParts(preview.startDate);
      setViewYear(focus ? focus.year : now.getFullYear());
      setViewMonth(focus ? focus.month - 1 : now.getMonth());
      setTimeEdited(false);
    }
  };

  const openPopover = () => {
    initializeDraft();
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

  const selectPreset = (preset: PresetRange) => {
    const now = new Date();
    setNowTick(now.getTime());
    setDraftRange(preset);
    setDraftFollowNow(false);
    setActiveField("start");
    setTimeStepperField(null);
    setTimeEdited(false);
    const preview = computePresetDates(preset, now);
    setDraftStartDate(preview.startDate);
    setDraftStartTime(preview.startTime);
    setDraftStartOffset(preview.startOffset);
    setStartPreservedRaw(null);
    setDraftEndDate(preview.endDate);
    setDraftEndTime(preview.endTime);
    setDraftEndOffset(preview.endOffset);
    setEndPreservedRaw(null);
    const focus = parseLocalDateTimeParts(preview.startDate);
    if (focus) {
      setViewYear(focus.year);
      setViewMonth(focus.month - 1);
    } else {
      setViewYear(now.getFullYear());
      setViewMonth(now.getMonth());
    }
  };

  const toggleFollowNow = () => {
    const now = new Date();
    setNowTick(now.getTime());
    const nextFollow = !draftFollowNow;
    setDraftFollowNow(nextFollow);
    setDraftRange("custom");
    setTimeStepperField((cur) => (nextFollow && cur === "end" ? null : cur));
    if (nextFollow) {
      setActiveField("start");
      // Keep the fixed-end draft (`draftEndDate`/`draftEndTime`/`draftEndOffset`/`endPreservedRaw`)
      // untouched while showing live end readout so toggling Follow Now back off restores it verbatim.
      if (!parseLocalDateTimeParts(draftStartDate)) {
        const yesterday = new Date(now.getTime() - CALENDAR_DAY_MS);
        setDraftStartDate(formatLocalDateSlash(yesterday));
        setDraftStartTime(formatLocalTimeHm(yesterday));
        setDraftStartOffset(formatLocalOffsetString(yesterday));
        setStartPreservedRaw(null);
        setTimeEdited(true);
      } else {
        setTimeEdited(draftStartTime.trim() !== "");
      }
    } else if (!endPreservedRaw && !parseLocalDateTimeParts(draftEndDate)) {
      // Only seed end with current time if there was no existing fixed-end draft (e.g. toggled from "all").
      setDraftEndDate(formatLocalDateSlash(now));
      setDraftEndTime(formatLocalTimeHm(now));
      setDraftEndOffset(formatLocalOffsetString(now));
      setTimeEdited(true);
    } else {
      setTimeEdited(draftStartTime.trim() !== "" || draftEndTime.trim() !== "");
    }
  };

  const handleCalendarDayPress = (cell: CalendarCell) => {
    const now = new Date();
    const todayOrd = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const fromPreset = draftRange !== "custom";
    setDraftRange("custom");

    if (draftFollowNow) {
      if (cell.ordinal > todayOrd) {
        // Clicking a future day automatically switches off followNow so the user can pick freely.
        setDraftFollowNow(false);
        setDraftStartDate(cell.dateSlash);
        setDraftEndDate(cell.dateSlash);
        setDraftStartOffset(null);
        setDraftEndOffset(null);
        setStartPreservedRaw(null);
        setEndPreservedRaw(null);
        if (!timeEdited) {
          setDraftStartTime("");
          setDraftEndTime("");
        }
        setActiveField("end");
      } else {
        setDraftStartDate(cell.dateSlash);
        setDraftStartOffset(null);
        setStartPreservedRaw(null);
        if (fromPreset || !timeEdited) setDraftStartTime("");
        setNowTick(now.getTime());
      }
      return;
    }

    const curStartOrd = dateOrdinal(draftStartDate);
    const curEndOrd = dateOrdinal(draftEndDate);
    const useFullDayTimes = fromPreset || !timeEdited;

    if (activeField === "start" || curStartOrd === null) {
      setDraftStartDate(cell.dateSlash);
      setDraftStartOffset(null);
      setStartPreservedRaw(null);
      if (useFullDayTimes) setDraftStartTime("");
      if (curEndOrd === null || cell.ordinal > curEndOrd || fromPreset) {
        setDraftEndDate(cell.dateSlash);
        setDraftEndOffset(null);
        setEndPreservedRaw(null);
        if (useFullDayTimes) {
          setDraftEndTime("");
        } else {
          const sp = parseTimeHm(draftStartTime);
          const ep = parseTimeHm(draftEndTime);
          if (sp && ep && sp.hour * 60 + sp.minute >= ep.hour * 60 + ep.minute) {
            setDraftEndTime("");
          }
        }
      }
      setActiveField("end");
    } else {
      if (cell.ordinal < curStartOrd) {
        // Auto-swap when end date is tapped earlier than start date.
        setDraftEndDate(draftStartDate);
        setDraftStartDate(cell.dateSlash);
        setDraftStartOffset(null);
        setDraftEndOffset(null);
        setStartPreservedRaw(null);
        setEndPreservedRaw(null);
        if (useFullDayTimes) {
          setDraftStartTime("");
          setDraftEndTime("");
        }
      } else {
        setDraftEndDate(cell.dateSlash);
        setDraftEndOffset(null);
        setEndPreservedRaw(null);
        if (useFullDayTimes) setDraftEndTime("");
      }
      setActiveField("start");
    }
  };

  const handleDateChange = (field: "start" | "end", text: string) => {
    setDraftRange("custom");
    if (draftFollowNow) setNowTick(Date.now());
    if (field === "start") {
      setDraftStartDate(text);
      setDraftStartOffset(null);
      setStartPreservedRaw(null);
    } else {
      setDraftEndDate(text);
      setDraftEndOffset(null);
      setEndPreservedRaw(null);
    }
    const parsed = parseLocalDateTimeParts(text);
    if (parsed) {
      setViewYear(parsed.year);
      setViewMonth(parsed.month - 1);
    }
  };

  const handleTimeChange = (field: "start" | "end", text: string) => {
    setDraftRange("custom");
    setTimeEdited(text.trim() !== "" || (field === "start" ? draftEndTime.trim() !== "" : draftStartTime.trim() !== ""));
    if (draftFollowNow) setNowTick(Date.now());
    if (field === "start") {
      setDraftStartTime(text);
      setDraftStartOffset(null);
      setStartPreservedRaw(null);
    } else {
      setDraftEndTime(text);
      setDraftEndOffset(null);
      setEndPreservedRaw(null);
    }
  };

  const stepMonth = (delta: -1 | 1) => {
    const next = new Date(Date.UTC(viewYear, viewMonth + delta, 1));
    setViewYear(next.getUTCFullYear());
    setViewMonth(next.getUTCMonth());
  };

  const startCandidates = useMemo<LocalDateTimeCandidate[]>(
    () => (draftRange !== "all" && draftStartTime.trim() ? resolveLocalDateTimeCandidates(draftStartDate, draftStartTime) : []),
    [draftRange, draftStartDate, draftStartTime],
  );
  const endCandidates = useMemo<LocalDateTimeCandidate[]>(
    () =>
      draftRange !== "all" && draftEndTime.trim()
        ? resolveLocalDateTimeCandidates(draftEndDate, draftEndTime)
        : [],
    [draftEndDate, draftEndTime, draftRange],
  );

  // Single-source normalization & validation so validation and submission always use identical canonical values,
  // including explicit UTC offset disambiguation for repeated fall-back DST hours.
  const resolvedDraft = useMemo<{
    valid: boolean;
    customStart: string;
    customEnd: string;
    startOffset: string | null;
    endOffset: string | null;
  }>(() => {
    const pickedStartOffset =
      startCandidates.length > 1
        ? draftStartOffset && startCandidates.some((cand) => cand.offset === draftStartOffset)
          ? draftStartOffset
          : startCandidates[0].offset
        : null;

    if (draftRange !== "custom") {
      const pickedEndOffset =
        endCandidates.length > 1
          ? draftEndOffset && endCandidates.some((cand) => cand.offset === draftEndOffset)
            ? draftEndOffset
            : endCandidates[0].offset
          : null;
      return {
        valid: true,
        customStart: value.customStart,
        customEnd: value.customEnd,
        startOffset: pickedStartOffset,
        endOffset: pickedEndOffset,
      };
    }

    const startPreservedIso = startPreservedRaw ? parseLocalBoundaryIso(startPreservedRaw, "start") : null;
    const startNorm =
      startPreservedRaw && startPreservedIso
        ? { text: startPreservedRaw, iso: startPreservedIso, offset: pickedStartOffset }
        : normalizeLocalDateTimeValue(draftStartDate, draftStartTime, "start", pickedStartOffset);
    if (!startNorm) {
      return { valid: false, customStart: "", customEnd: "", startOffset: pickedStartOffset, endOffset: null };
    }
    const startMs = Date.parse(startNorm.iso);

    if (draftFollowNow) {
      if (startMs > nowTick) {
        return { valid: false, customStart: "", customEnd: "", startOffset: pickedStartOffset, endOffset: null };
      }
      // Preserve the dormant fixed customEnd untouched when applying followNow: true so toggling
      // Follow Now off later (even after reopening or reload) restores the exact prior fixed end & offset.
      let dormantEnd = value.customEnd;
      let dormantEndOffset: string | null = null;
      if (endPreservedRaw && parseLocalBoundaryIso(endPreservedRaw, "end")) {
        dormantEnd = endPreservedRaw;
        dormantEndOffset = draftEndOffset;
      } else {
        const pickedDormantOffset =
          endCandidates.length > 1
            ? draftEndOffset && endCandidates.some((cand) => cand.offset === draftEndOffset)
              ? draftEndOffset
              : endCandidates[0].offset
            : null;
        const fixedEndNorm = normalizeLocalDateTimeValue(draftEndDate, draftEndTime, "end", pickedDormantOffset);
        if (fixedEndNorm) {
          dormantEnd = fixedEndNorm.text;
          dormantEndOffset = fixedEndNorm.offset;
        }
      }
      return {
        valid: true,
        customStart: startNorm.text,
        customEnd: dormantEnd,
        startOffset: pickedStartOffset,
        endOffset: dormantEndOffset,
      };
    }

    let pickedEndOffset: string | null = null;
    if (endCandidates.length > 1) {
      if (draftEndOffset && endCandidates.some((cand) => cand.offset === draftEndOffset)) {
        pickedEndOffset = draftEndOffset;
      } else {
        const afterStart = endCandidates.find((cand) => cand.ms > startMs);
        pickedEndOffset = (afterStart ?? endCandidates[0]).offset;
      }
    }

    const endPreservedIso = endPreservedRaw ? parseLocalBoundaryIso(endPreservedRaw, "end") : null;
    const endNorm =
      endPreservedRaw && endPreservedIso
        ? { text: endPreservedRaw, iso: endPreservedIso, offset: pickedEndOffset }
        : normalizeLocalDateTimeValue(draftEndDate, draftEndTime, "end", pickedEndOffset);
    if (!endNorm) {
      return { valid: false, customStart: "", customEnd: "", startOffset: pickedStartOffset, endOffset: pickedEndOffset };
    }
    if (startMs >= Date.parse(endNorm.iso)) {
      return { valid: false, customStart: "", customEnd: "", startOffset: pickedStartOffset, endOffset: pickedEndOffset };
    }
    return {
      valid: true,
      customStart: startNorm.text,
      customEnd: endNorm.text,
      startOffset: pickedStartOffset,
      endOffset: pickedEndOffset,
    };
  }, [
    draftEndDate,
    draftEndOffset,
    draftEndTime,
    draftFollowNow,
    draftRange,
    draftStartDate,
    draftStartOffset,
    draftStartTime,
    endCandidates,
    endPreservedRaw,
    nowTick,
    startCandidates,
    startPreservedRaw,
    value.customEnd,
    value.customStart,
  ]);

  const handleConfirm = () => {
    if (!resolvedDraft.valid) return;
    if (draftRange !== "custom") {
      onChange({
        range: draftRange,
        customStart: value.customStart,
        customEnd: value.customEnd,
        followNow: false,
      });
      setOpen(false);
      return;
    }
    onChange({
      range: "custom",
      customStart: resolvedDraft.customStart,
      customEnd: resolvedDraft.customEnd,
      followNow: draftFollowNow,
    });
    setOpen(false);
  };

  const weekdayHeaders = useMemo(() => {
    const zh = locale.toLowerCase().startsWith("zh");
    if (zh) return ["日", "一", "二", "三", "四", "五", "六"];
    const fallback = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
    const baseSunday = Date.UTC(2026, 0, 4);
    return [0, 1, 2, 3, 4, 5, 6].map((dow) => {
      try {
        const s = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
          new Date(baseSunday + dow * CALENDAR_DAY_MS),
        );
        return s.slice(0, 2);
      } catch {
        return fallback[dow];
      }
    });
  }, [locale]);

  const calendarRows = useMemo(() => buildCalendarRows(viewYear, viewMonth), [viewMonth, viewYear]);
  const monthTitle = useMemo(() => formatCalendarMonthTitle(viewYear, viewMonth, locale), [locale, viewMonth, viewYear]);

  const startOrd = draftRange === "all" ? null : dateOrdinal(draftStartDate);
  const endOrd = draftRange === "all" ? null : dateOrdinal(draftFollowNow ? liveEndDate : draftEndDate);
  const todayOrd = useMemo(() => {
    const d = new Date(nowTick);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  }, [nowTick]);

  const triggerText = useMemo(() => {
    if (value.range !== "custom") {
      return t(`usage.range.${value.range}`);
    }
    return formatCompactRangeSummary(value.customStart, value.customEnd, value.followNow, t("usage.picker.now"));
  }, [t, value.customEnd, value.customStart, value.followNow, value.range]);

  const insetX = winWidth < 360 ? 6 : 8;
  const insetY = winHeight < 360 ? 6 : 12;
  const maxAvailWidth = Math.max(0, winWidth - insetX * 2);
  const maxAvailHeight = Math.max(0, winHeight - insetY * 2);
  const isCompactPopover = winWidth < 600;
  const popoverWidth = Math.min(isCompactPopover ? 368 : 584, maxAvailWidth);
  const popoverLeft = anchor
    ? Math.max(insetX, Math.min(anchor.x, Math.max(insetX, winWidth - popoverWidth - insetX)))
    : Math.max(insetX, Math.round((winWidth - popoverWidth) / 2));
  const spaceBelow = anchor ? Math.max(0, winHeight - (anchor.y + anchor.height) - insetY - 4) : maxAvailHeight;
  const spaceAbove = anchor ? Math.max(0, anchor.y - insetY - 4) : 0;
  const desiredHeight = isCompactPopover ? 520 : 390;
  const tightViewport = Boolean(!anchor || Math.max(spaceBelow, spaceAbove) < 240 || maxAvailHeight < 380);
  const flipAbove = Boolean(anchor && !tightViewport && spaceBelow < desiredHeight && spaceAbove > spaceBelow);
  const popoverMaxHeight = tightViewport
    ? maxAvailHeight
    : Math.min(maxAvailHeight, flipAbove ? spaceAbove : spaceBelow);
  const popoverTop = !anchor || tightViewport
    ? insetY
    : flipAbove
      ? undefined
      : anchor.y + anchor.height + 4;
  const popoverBottom = anchor && !tightViewport && flipAbove ? Math.max(insetY, winHeight - anchor.y + 4) : undefined;
  const pinFooter = isCompactPopover || tightViewport || popoverMaxHeight < 380;

  const shownEndDate = draftFollowNow ? liveEndDate : draftEndDate;
  const shownEndTime = draftFollowNow ? liveEndTime : draftEndTime;

  const exitAllToToday = (field: "start" | "end") => {
    const now = new Date();
    const todaySlash = formatLocalDateSlash(now);
    setActiveField(field);
    setDraftRange("custom");
    setDraftStartDate(todaySlash);
    setDraftStartTime("");
    setDraftStartOffset(null);
    setStartPreservedRaw(null);
    setDraftEndDate(todaySlash);
    setDraftEndTime("");
    setDraftEndOffset(null);
    setEndPreservedRaw(null);
  };

  const renderDstOffsetSelector = (
    field: "start" | "end",
    candidates: readonly LocalDateTimeCandidate[],
    activeOffset: string | null,
  ) => {
    if (candidates.length <= 1) return null;
    return (
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 10.5 }}>{t("usage.picker.dstOffset")}</Text>
        {candidates.map((cand) => {
          const selected = cand.offset === activeOffset;
          return (
            <Pressable
              key={cand.offset}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => {
                setDraftRange("custom");
                if (draftFollowNow) setNowTick(Date.now());
                if (field === "start") {
                  setDraftStartOffset(cand.offset);
                  setStartPreservedRaw(null);
                } else {
                  setDraftEndOffset(cand.offset);
                  setEndPreservedRaw(null);
                }
              }}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: selected ? accent : c.border,
                backgroundColor: selected ? c.surface2 : c.surface1,
              }}
            >
              <Text
                style={{
                  color: selected ? c.foreground : c.foregroundMuted,
                  fontSize: 10.5,
                  fontWeight: selected ? "700" : "500",
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`UTC${cand.offset}`}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const footerActions = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen(false)}
        style={({ pressed }) => ({
          flex: 1,
          minHeight: 36,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: pressed ? c.surface2 : "transparent",
        })}
      >
        <Text style={{ color: c.foreground, fontSize: 13.5, fontWeight: "600" }}>
          {t("usage.picker.cancel")}
        </Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        disabled={!resolvedDraft.valid}
        accessibilityState={{ disabled: !resolvedDraft.valid }}
        onPress={handleConfirm}
        style={({ pressed }) => ({
          flex: 1.3,
          minHeight: 36,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: fillBg,
          borderWidth: 1.5,
          borderColor: pressed ? onAccent : fillBorder,
          transform: pressed ? [{ scale: 0.985 }] : undefined,
          opacity: !resolvedDraft.valid ? 0.4 : 1,
        })}
      >
        <Text style={{ color: onAccent, fontSize: 13.5, fontWeight: "700" }}>
          {t("usage.picker.confirm")}
        </Text>
      </Pressable>
    </View>
  );

  const renderTimeStepper = (field: "start" | "end", currentTime: string) => {
    const fallbackH = field === "start" ? 0 : 23;
    const fallbackM = field === "start" ? 0 : 59;
    const parsed = parseTimeHm(currentTime) ?? { hour: fallbackH, minute: fallbackM };
    return (
      <View
        style={{
          marginTop: 8,
          paddingTop: 8,
          borderTopWidth: 1,
          borderTopColor: c.border,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5 }}>{t("usage.picker.hour")}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("usage.picker.hour")} -1`}
              onPress={() => handleTimeChange(field, stepTimeHm(currentTime, -1, 0, fallbackH, fallbackM))}
              style={{
                width: 22,
                height: 22,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Minus" size={11} color={c.foreground} />
            </Pressable>
            <Text style={{ width: 22, textAlign: "center", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {pad2(parsed.hour)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("usage.picker.hour")} +1`}
              onPress={() => handleTimeChange(field, stepTimeHm(currentTime, 1, 0, fallbackH, fallbackM))}
              style={{
                width: 22,
                height: 22,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Plus" size={11} color={c.foreground} />
            </Pressable>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5 }}>{t("usage.picker.minute")}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("usage.picker.minute")} -1`}
              onPress={() => handleTimeChange(field, stepTimeHm(currentTime, 0, -1, fallbackH, fallbackM))}
              style={{
                width: 22,
                height: 22,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Minus" size={11} color={c.foreground} />
            </Pressable>
            <Text style={{ width: 22, textAlign: "center", color: c.foreground, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {pad2(parsed.minute)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("usage.picker.minute")} +1`}
              onPress={() => handleTimeChange(field, stepTimeHm(currentTime, 0, 1, fallbackH, fallbackM))}
              style={{
                width: 22,
                height: 22,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Plus" size={11} color={c.foreground} />
            </Pressable>
          </View>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {QUICK_TIMES.map((qt) => {
            const active = currentTime.trim() === qt;
            return (
              <Pressable
                key={qt}
                accessibilityRole="button"
                onPress={() => handleTimeChange(field, qt)}
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: active ? accent : c.border,
                  backgroundColor: active ? c.surface2 : c.surface1,
                }}
              >
                <Text
                  style={{
                    color: active ? c.foreground : c.foregroundMuted,
                    fontSize: 10.5,
                    fontWeight: active ? "700" : "400",
                    fontFamily: "monospace",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {qt}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  };

  return (
    <View ref={triggerRef} collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${triggerText}`}
        accessibilityState={{ expanded: open }}
        onPress={openPopover}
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
          maxWidth: 320,
        })}
      >
        <Icon name="Calendar" size={12} color={open || highlighted ? c.foreground : c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{label}</Text>
        <Text
          numberOfLines={1}
          style={{
            color: c.foreground,
            fontSize: 12,
            fontWeight: "600",
            flexShrink: 1,
            fontFamily: value.range === "custom" ? "monospace" : undefined,
            fontVariant: ["tabular-nums"],
          }}
        >
          {triggerText}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={13} color={open || highlighted ? c.foreground : c.foregroundMuted} />
      </Pressable>

      <NativeModal visible={open} transparent animationType="none" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("usage.picker.cancel")}
            onPress={() => setOpen(false)}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          />

          <KeyboardAvoidingView
            behavior={Platform.OS === "ios" ? "padding" : undefined}
            pointerEvents="box-none"
            style={
              tightViewport
                ? {
                    flex: 1,
                    justifyContent: "center",
                    alignItems: "center",
                    paddingHorizontal: insetX,
                    paddingVertical: insetY,
                  }
                : { flex: 1 }
            }
          >
            <View
              style={
                tightViewport
                  ? {
                      width: popoverWidth,
                      maxWidth: "100%",
                      maxHeight: "100%",
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface1,
                      overflow: "hidden",
                      elevation: 10,
                    }
                  : {
                      position: "absolute",
                      left: popoverLeft,
                      top: popoverTop,
                      bottom: popoverBottom,
                      width: popoverWidth,
                      maxHeight: popoverMaxHeight,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface1,
                      overflow: "hidden",
                      elevation: 10,
                    }
              }
            >
              <ScrollView
                keyboardShouldPersistTaps="handled"
                style={{ flexShrink: 1, maxHeight: Math.max(0, popoverMaxHeight - (pinFooter ? 58 : 0)) }}
              >
                {/* Top Preset Pills Row */}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 14,
                    paddingVertical: 11,
                    borderBottomWidth: 1,
                    borderBottomColor: c.border,
                    backgroundColor: c.surface1,
                  }}
                >
                  {PRESET_RANGES.map((preset) => {
                    const active = draftRange === preset;
                    return (
                      <Pressable
                        key={preset}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => selectPreset(preset)}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: active ? c.foreground : c.border,
                          backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                        })}
                      >
                        <Text
                          style={{
                            color: active ? c.foreground : c.foregroundMuted,
                            fontSize: 12,
                            fontWeight: active ? "700" : "500",
                          }}
                        >
                          {t(`usage.range.${preset}`)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Main Two-Column Body (stacks vertically on compact screens) */}
                <View
                  style={{
                    flexDirection: isCompactPopover ? "column" : "row",
                    padding: 14,
                    gap: 14,
                    alignItems: "stretch",
                  }}
                >
                  {/* Left Column: Caption, Start/End Date-Time Cards, Follow-Now Checkbox, Inline Desktop Footer */}
                  <View style={{ flex: isCompactPopover ? undefined : 1, minWidth: 0, justifyContent: "space-between", gap: 10 }}>
                    <View style={{ gap: 10 }}>
                      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("usage.picker.supportsDateTime")}</Text>

                      {/* Start Time Card */}
                      <View
                        style={{
                          borderRadius: 8,
                          borderWidth: 1.5,
                          borderColor: activeField === "start" && draftRange !== "all" ? accent : c.border,
                          backgroundColor: c.surface0,
                          paddingHorizontal: 12,
                          paddingVertical: 9,
                          gap: 6,
                        }}
                      >
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            if (draftRange === "all") exitAllToToday("start");
                            else setActiveField("start");
                          }}
                          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}
                        >
                          <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t("usage.picker.startTime")}</Text>
                        </Pressable>
                        {draftRange === "all" ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => exitAllToToday("start")}
                          >
                            <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("usage.picker.allTimeHint")}</Text>
                          </Pressable>
                        ) : (
                          <>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4, minWidth: 104 }}>
                                <TextInput
                                  value={draftStartDate}
                                  onFocus={() => setActiveField("start")}
                                  onChangeText={(text) => handleDateChange("start", text)}
                                  placeholder="YYYY/MM/DD"
                                  placeholderTextColor={c.foregroundMuted}
                                  accessibilityLabel={t("usage.picker.startTime")}
                                  autoCapitalize="none"
                                  autoCorrect={false}
                                  maxLength={10}
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    color: c.foreground,
                                    fontSize: 13.5,
                                    fontWeight: "600",
                                    fontFamily: "monospace",
                                    fontVariant: ["tabular-nums"],
                                    paddingVertical: 1,
                                  }}
                                />
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t("usage.picker.startTime")}
                                  hitSlop={6}
                                  onPress={() => setActiveField("start")}
                                >
                                  <Icon name="Calendar" size={14} color={activeField === "start" ? c.foreground : c.foregroundMuted} />
                                </Pressable>
                              </View>

                              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                <TextInput
                                  value={draftStartTime}
                                  onFocus={() => setActiveField("start")}
                                  onChangeText={(text) => handleTimeChange("start", text)}
                                  placeholder="00:00"
                                  placeholderTextColor={c.foregroundMuted}
                                  accessibilityLabel={`${t("usage.picker.startTime")} HH:MM`}
                                  autoCapitalize="none"
                                  autoCorrect={false}
                                  maxLength={5}
                                  style={{
                                    width: 48,
                                    color: c.foreground,
                                    fontSize: 13.5,
                                    fontWeight: "600",
                                    fontFamily: "monospace",
                                    fontVariant: ["tabular-nums"],
                                    paddingVertical: 1,
                                  }}
                                />
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t("usage.picker.adjustTime")}
                                  hitSlop={6}
                                  onPress={() => {
                                    setActiveField("start");
                                    setTimeStepperField((cur) => (cur === "start" ? null : "start"));
                                  }}
                                >
                                  <Icon
                                    name="Clock"
                                    size={14}
                                    color={timeStepperField === "start" ? c.foreground : c.foregroundMuted}
                                  />
                                </Pressable>
                              </View>
                            </View>
                            {renderDstOffsetSelector("start", startCandidates, resolvedDraft.startOffset)}
                            {timeStepperField === "start" ? renderTimeStepper("start", draftStartTime) : null}
                          </>
                        )}
                      </View>

                      {/* End Time Card */}
                      <View
                        style={{
                          borderRadius: 8,
                          borderWidth: 1.5,
                          borderColor: !draftFollowNow && activeField === "end" && draftRange !== "all" ? accent : c.border,
                          backgroundColor: c.surface0,
                          paddingHorizontal: 12,
                          paddingVertical: 9,
                          gap: 6,
                          opacity: draftFollowNow ? 0.65 : 1,
                        }}
                      >
                        <Pressable
                          accessibilityRole="button"
                          disabled={draftFollowNow}
                          onPress={() => {
                            if (draftFollowNow) return;
                            if (draftRange === "all") exitAllToToday("end");
                            else setActiveField("end");
                          }}
                          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}
                        >
                          <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t("usage.picker.endTime")}</Text>
                          {draftFollowNow ? (
                            <Text style={{ color: c.foreground, fontSize: 10.5, fontWeight: "700" }}>{t("usage.picker.now")}</Text>
                          ) : null}
                        </Pressable>

                        {draftRange === "all" ? (
                          <Pressable
                            accessibilityRole="button"
                            disabled={draftFollowNow}
                            onPress={() => {
                              if (!draftFollowNow) exitAllToToday("end");
                            }}
                          >
                            <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("usage.picker.allTimeHint")}</Text>
                          </Pressable>
                        ) : (
                          <>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4, minWidth: 104 }}>
                                <TextInput
                                  value={shownEndDate}
                                  editable={!draftFollowNow}
                                  onFocus={() => {
                                    if (!draftFollowNow) setActiveField("end");
                                  }}
                                  onChangeText={(text) => handleDateChange("end", text)}
                                  placeholder="YYYY/MM/DD"
                                  placeholderTextColor={c.foregroundMuted}
                                  accessibilityLabel={t("usage.picker.endTime")}
                                  autoCapitalize="none"
                                  autoCorrect={false}
                                  maxLength={10}
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    color: c.foreground,
                                    fontSize: 13.5,
                                    fontWeight: "600",
                                    fontFamily: "monospace",
                                    fontVariant: ["tabular-nums"],
                                    paddingVertical: 1,
                                  }}
                                />
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t("usage.picker.endTime")}
                                  disabled={draftFollowNow}
                                  hitSlop={6}
                                  onPress={() => {
                                    if (!draftFollowNow) setActiveField("end");
                                  }}
                                >
                                  <Icon
                                    name="Calendar"
                                    size={14}
                                    color={!draftFollowNow && activeField === "end" ? c.foreground : c.foregroundMuted}
                                  />
                                </Pressable>
                              </View>

                              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                <TextInput
                                  value={shownEndTime}
                                  editable={!draftFollowNow}
                                  onFocus={() => {
                                    if (!draftFollowNow) setActiveField("end");
                                  }}
                                  onChangeText={(text) => handleTimeChange("end", text)}
                                  placeholder="23:59"
                                  placeholderTextColor={c.foregroundMuted}
                                  accessibilityLabel={`${t("usage.picker.endTime")} HH:MM`}
                                  autoCapitalize="none"
                                  autoCorrect={false}
                                  maxLength={5}
                                  style={{
                                    width: 48,
                                    color: c.foreground,
                                    fontSize: 13.5,
                                    fontWeight: "600",
                                    fontFamily: "monospace",
                                    fontVariant: ["tabular-nums"],
                                    paddingVertical: 1,
                                  }}
                                />
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t("usage.picker.adjustTime")}
                                  disabled={draftFollowNow}
                                  hitSlop={6}
                                  onPress={() => {
                                    if (draftFollowNow) return;
                                    setActiveField("end");
                                    setTimeStepperField((cur) => (cur === "end" ? null : "end"));
                                  }}
                                >
                                  <Icon
                                    name="Clock"
                                    size={14}
                                    color={!draftFollowNow && timeStepperField === "end" ? c.foreground : c.foregroundMuted}
                                  />
                                </Pressable>
                              </View>
                            </View>
                            {!draftFollowNow ? renderDstOffsetSelector("end", endCandidates, resolvedDraft.endOffset) : null}
                            {!draftFollowNow && timeStepperField === "end" ? renderTimeStepper("end", draftEndTime) : null}
                          </>
                        )}
                      </View>

                      {/* Checkbox: End Time Follows Current Moment */}
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityLabel={t("usage.picker.followNow")}
                        accessibilityState={{ checked: draftFollowNow }}
                        onPress={toggleFollowNow}
                        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 }}
                      >
                        <View
                          style={{
                            width: 16,
                            height: 16,
                            borderRadius: 4,
                            borderWidth: 1.5,
                            borderColor: draftFollowNow ? fillBorder : c.border,
                            backgroundColor: draftFollowNow ? fillBg : "transparent",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          {draftFollowNow ? <Icon name="Check" size={11} color={onAccent} /> : null}
                        </View>
                        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, flexShrink: 1 }}>
                          {t("usage.picker.followNow")}
                        </Text>
                      </Pressable>

                      {!resolvedDraft.valid ? (
                        <Text style={{ color: c.statusWarning, fontSize: 11 }}>{t("usage.picker.invalidRange")}</Text>
                      ) : null}
                    </View>

                    {!pinFooter ? <View style={{ paddingTop: 4 }}>{footerActions}</View> : null}
                  </View>

                  {/* Right Column: Interactive Monthly Calendar */}
                  <View
                    style={{
                      width: isCompactPopover ? "100%" : 284,
                      minWidth: 0,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface0,
                      padding: 12,
                      gap: 8,
                    }}
                  >
                  {/* Month Navigation Header */}
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("usage.picker.prevMonth")}
                      hitSlop={8}
                      onPress={() => stepMonth(-1)}
                      style={({ pressed }) => ({
                        width: 26,
                        height: 26,
                        borderRadius: 5,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? c.surface2 : "transparent",
                      })}
                    >
                      <Icon name="ChevronLeft" size={15} color={c.foregroundMuted} />
                    </Pressable>

                    <Text style={{ color: c.foreground, fontSize: 13.5, fontWeight: "700" }}>{monthTitle}</Text>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("usage.picker.nextMonth")}
                      hitSlop={8}
                      onPress={() => stepMonth(1)}
                      style={({ pressed }) => ({
                        width: 26,
                        height: 26,
                        borderRadius: 5,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? c.surface2 : "transparent",
                      })}
                    >
                      <Icon name="ChevronRight" size={15} color={c.foregroundMuted} />
                    </Pressable>
                  </View>

                  {/* Weekday Header Row */}
                  <View style={{ flexDirection: "row" }}>
                    {weekdayHeaders.map((dayName, idx) => (
                      <View key={idx} style={{ flex: 1, alignItems: "center", paddingVertical: 3 }}>
                        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>{dayName}</Text>
                      </View>
                    ))}
                  </View>

                  {/* 6-Week Day Grid */}
                  <View style={{ gap: 2 }}>
                    {calendarRows.map((week, rowIdx) => (
                      <View key={rowIdx} style={{ flexDirection: "row" }}>
                        {week.map((cell) => {
                          const isStart = startOrd !== null && cell.ordinal === startOrd;
                          const isEnd = endOrd !== null && cell.ordinal === endOrd;
                          const isEndpoint = isStart || isEnd;
                          const rangeLow = startOrd !== null && endOrd !== null ? Math.min(startOrd, endOrd) : null;
                          const rangeHigh = startOrd !== null && endOrd !== null ? Math.max(startOrd, endOrd) : null;
                          const isInRange =
                            !isEndpoint &&
                            rangeLow !== null &&
                            rangeHigh !== null &&
                            cell.ordinal > rangeLow &&
                            cell.ordinal < rangeHigh;
                          const isToday = cell.ordinal === todayOrd;

                          return (
                            <Pressable
                              key={cell.key}
                              accessibilityRole="button"
                              accessibilityLabel={cell.dateSlash}
                              accessibilityState={{ selected: isEndpoint }}
                              onPress={() => handleCalendarDayPress(cell)}
                              style={({ pressed }) => ({
                                flex: 1,
                                height: 32,
                                marginHorizontal: isEndpoint ? 1 : 0,
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: isEndpoint || isToday ? 6 : 0,
                                backgroundColor: isEndpoint ? fillBg : pressed ? c.surface2 : "transparent",
                                borderWidth: isEndpoint && fillBg !== fillBorder ? 1.5 : !isEndpoint && isToday ? 1 : 0,
                                borderColor: isEndpoint && fillBg !== fillBorder ? fillBorder : !isEndpoint && isToday ? accent : "transparent",
                                overflow: "hidden",
                              })}
                            >
                              {isInRange ? (
                                <View
                                  pointerEvents="none"
                                  style={{
                                    position: "absolute",
                                    top: 2,
                                    right: 0,
                                    bottom: 2,
                                    left: 0,
                                    backgroundColor: accent,
                                    opacity: isMonochromeAccent ? 0.14 : 0.18,
                                  }}
                                />
                              ) : null}
                              <Text
                                style={{
                                  color: isEndpoint
                                    ? onAccent
                                    : cell.inCurrentMonth || isInRange
                                      ? c.foreground
                                      : c.foregroundMuted,
                                  fontSize: 12.5,
                                  fontWeight: isEndpoint ? "700" : cell.inCurrentMonth ? "600" : "400",
                                  fontVariant: ["tabular-nums"],
                                }}
                              >
                                {cell.day}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ))}
                  </View>
                </View>
              </View>
            </ScrollView>

            {pinFooter ? (
              <View
                style={{
                  flexShrink: 0,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderTopWidth: 1,
                  borderTopColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                {footerActions}
              </View>
            ) : null}
          </View>
          </KeyboardAvoidingView>
        </View>
      </NativeModal>
    </View>
  );
}

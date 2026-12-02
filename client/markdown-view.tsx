import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Pressable, Text, View, type TextStyle } from "react-native";
import { messages } from "./messages";

/**
 * Pure zero-dependency React Native Markdown renderer designed for AI coding agent transcripts.
 * Supports headings (H1-H4), fenced code blocks (language badge, line count, copy with feedback,
 * horizontal scroll, collapsible long blocks), blockquotes, nested ordered/unordered/task lists,
 * GFM tables (horizontal scroll with aligned columns), horizontal rules, paragraphs, and inline
 * formatting (code spans, bold, italic, bold+italic, strikethrough, links, bare URLs).
 * Styled strictly with Paseo theme tokens (`theme.colors.*`).
 */

export type TableAlign = "left" | "center" | "right";

export interface ListItemNode {
  ordered: boolean;
  marker: string;
  depth: number;
  checked?: boolean;
  text: string;
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "code"; lang: string; code: string; lineCount: number; closed: boolean }
  | { type: "hr" }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "list"; items: ListItemNode[] }
  | { type: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { type: "paragraph"; text: string };

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "boldItalic"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "link"; label: InlineToken[]; url: string; rawLabel: string };

const MAX_QUOTE_DEPTH = 3;
const MAX_INLINE_DEPTH = 4;
const MAX_LIST_DEPTH = 4;
const MAX_TABLE_COLS = 32;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_CELLS = 2_000;
const MIN_INLINE_LOOKAHEAD_BUDGET = 4_096;
const MAX_INLINE_LOOKAHEAD_BUDGET = 65_536;
const MAX_LINK_LABEL_CHARS = 2_048;
const MAX_LINK_URL_LENGTH = 4_096;

const SAFE_URL_RE = /^https?:\/\/[^\s<>]+$/i;

function isInlineSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isAsciiDigit(ch: string | undefined): boolean {
  return Boolean(ch && ch >= "0" && ch <= "9");
}

/** Linear O(N) blockquote line parser (`> text`), zero regexes. */
function parseBlockquoteLine(line: string): string | null {
  let i = 0;
  let lead = 0;
  while (i < line.length && lead < 3 && isInlineSpace(line[i])) {
    i += 1;
    lead += 1;
  }
  if (i >= line.length || line[i] !== ">") return null;
  i += 1;
  if (i < line.length && isInlineSpace(line[i])) i += 1;
  return line.slice(i);
}

/** Linear O(N) task checkbox prefix (`[ ] `, `[x] `, `[X] `), zero regexes. */
function parseTaskPrefix(rest: string): { checked: boolean; text: string } | null {
  if (rest.length < 4 || rest[0] !== "[" || rest[2] !== "]" || !isInlineSpace(rest[3])) return null;
  const mark = rest[1];
  if (mark !== " " && mark !== "x" && mark !== "X") return null;
  let i = 3;
  while (i < rest.length && isInlineSpace(rest[i])) i += 1;
  return { checked: mark !== " ", text: rest.slice(i) };
}

/** Linear O(N) unordered list item parser (`- `, `* `, `+ `), zero regexes. */
function parseUnorderedListLine(line: string): ListItemNode | null {
  let i = 0;
  let indent = 0;
  while (i < line.length && isInlineSpace(line[i])) {
    indent += line[i] === "\t" ? 2 : 1;
    i += 1;
  }
  if (i >= line.length) return null;
  const marker = line[i];
  if (marker !== "-" && marker !== "*" && marker !== "+") return null;
  i += 1;
  if (i >= line.length || !isInlineSpace(line[i])) return null;
  while (i < line.length && isInlineSpace(line[i])) i += 1;

  const depth = Math.min(MAX_LIST_DEPTH, Math.floor(indent / 2));
  const rest = line.slice(i);
  const task = parseTaskPrefix(rest);
  if (task) {
    return {
      ordered: false,
      marker: "•",
      depth,
      checked: task.checked,
      text: task.text,
    };
  }
  return { ordered: false, marker: "•", depth, text: rest };
}

/** Linear O(N) ordered list item parser (`1. `, `2) `), zero regexes. */
function parseOrderedListLine(line: string): ListItemNode | null {
  let i = 0;
  let indent = 0;
  while (i < line.length && isInlineSpace(line[i])) {
    indent += line[i] === "\t" ? 2 : 1;
    i += 1;
  }
  const digitStart = i;
  while (i < line.length && i - digitStart < 5 && isAsciiDigit(line[i])) i += 1;
  const digitCount = i - digitStart;
  if (digitCount < 1 || digitCount > 4) return null;
  if (i >= line.length || (line[i] !== "." && line[i] !== ")")) return null;
  const digits = line.slice(digitStart, i);
  i += 1;
  if (i >= line.length || !isInlineSpace(line[i])) return null;
  while (i < line.length && isInlineSpace(line[i])) i += 1;

  return {
    ordered: true,
    marker: `${digits}.`,
    depth: Math.min(MAX_LIST_DEPTH, Math.floor(indent / 2)),
    text: line.slice(i),
  };
}

/** Linear O(N) check for indented list-item continuation lines (>= 2 spaces + non-space), zero regexes. */
function isIndentedContinuation(line: string): boolean {
  let i = 0;
  let indent = 0;
  while (i < line.length && isInlineSpace(line[i])) {
    indent += line[i] === "\t" ? 2 : 1;
    i += 1;
  }
  return indent >= 2 && i < line.length;
}

/**
 * Linear O(N) ATX heading parser (`#`–`######`, clamped to levels 1–4).
 * Replaces backtracking regexes so long whitespace runs stay strictly linear.
 */
function parseAtxHeading(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  let i = 0;
  let lead = 0;
  while (i < line.length && lead < 3 && isInlineSpace(line[i])) {
    i += 1;
    lead += 1;
  }
  const hashStart = i;
  while (i < line.length && line[i] === "#") i += 1;
  const hashCount = i - hashStart;
  if (hashCount < 1 || hashCount > 6) return null;
  if (i >= line.length || !isInlineSpace(line[i])) return null;
  while (i < line.length && isInlineSpace(line[i])) i += 1;
  if (i >= line.length) return null;

  const contentStart = i;
  let end = line.length;
  while (end > contentStart && isInlineSpace(line[end - 1])) end -= 1;

  // Strip optional CommonMark closing `#` sequence preceded by whitespace.
  let hashEnd = end;
  while (hashEnd > contentStart && line[hashEnd - 1] === "#") hashEnd -= 1;
  if (hashEnd < end && (hashEnd === contentStart || isInlineSpace(line[hashEnd - 1]))) {
    end = hashEnd;
    while (end > contentStart && isInlineSpace(line[end - 1])) end -= 1;
  }

  if (end <= contentStart) return null;
  const level = (hashCount > 4 ? 4 : hashCount) as 1 | 2 | 3 | 4;
  return { level, text: line.slice(contentStart, end) };
}

/** Linear O(N) thematic break (`---`, `___`, `***`) matcher without regex backtracking. */
function isHorizontalRule(line: string): boolean {
  let i = 0;
  let lead = 0;
  while (i < line.length && lead < 3 && isInlineSpace(line[i])) {
    i += 1;
    lead += 1;
  }
  if (i >= line.length) return false;
  const marker = line[i];
  if (marker !== "-" && marker !== "_" && marker !== "*") return false;
  let count = 0;
  for (; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === marker) count += 1;
    else if (!isInlineSpace(ch)) return false;
  }
  return count >= 3;
}

/** Linear O(N) stripping of Markdown hard-break suffixes (2+ trailing spaces or trailing `\`). */
function stripTrailingHardBreak(line: string): string {
  if (line.length === 0) return line;
  const last = line[line.length - 1];
  if (last === " ") {
    let end = line.length;
    while (end > 0 && line[end - 1] === " ") end -= 1;
    if (line.length - end >= 2) {
      const trimmed = line.slice(0, end);
      return trimmed.endsWith("\\") ? trimmed.slice(0, -1) : trimmed;
    }
    return line;
  }
  if (last === "\\") {
    return line.slice(0, -1);
  }
  return line;
}

/** Linear O(N) fenced code block opener (` ``` ` or `~~~`). */
function isFenceOpen(line: string): { char: string; len: number; lang: string } | null {
  let i = 0;
  let lead = 0;
  while (i < line.length && lead < 3 && isInlineSpace(line[i])) {
    i += 1;
    lead += 1;
  }
  if (i >= line.length) return null;
  const char = line[i];
  if (char !== "`" && char !== "~") return null;
  const fenceStart = i;
  while (i < line.length && line[i] === char) i += 1;
  const len = i - fenceStart;
  if (len < 3) return null;

  const rest = line.slice(i);
  // CommonMark: backtick info strings cannot contain backticks.
  if (char === "`" && rest.includes("`")) return null;

  let langStart = 0;
  while (langStart < rest.length && isInlineSpace(rest[langStart])) langStart += 1;
  let langEnd = langStart;
  while (langEnd < rest.length && !isInlineSpace(rest[langEnd]) && rest[langEnd] !== "`" && rest[langEnd] !== "~") {
    langEnd += 1;
  }
  return { char, len, lang: rest.slice(langStart, langEnd) };
}

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < minLen) return false;
  let leadSpaces = 0;
  while (leadSpaces < line.length && line[leadSpaces] === " ") leadSpaces += 1;
  if (leadSpaces > 3) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

/**
 * Splits a GFM table row on unescaped `|` outside backtick code spans.
 * Aborts immediately and returns `null` if column count exceeds `maxCols` before allocating excess cells.
 */
function splitTableRow(raw: string, maxCols = MAX_TABLE_COLS): string[] | null {
  let line = raw.trim();
  if (line.startsWith("|")) line = line.slice(1);
  if (line.endsWith("|") && !line.endsWith("\\|")) line = line.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  let codeTicks = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && !inCode && i + 1 < line.length && line[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let count = 1;
      while (i + count < line.length && line[i + count] === "`") count += 1;
      current += line.slice(i, i + count);
      if (!inCode) {
        inCode = true;
        codeTicks = count;
      } else if (count === codeTicks) {
        inCode = false;
        codeTicks = 0;
      }
      i += count - 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      if (cells.length >= maxCols) return null;
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells.length <= maxCols ? cells : null;
}

type TableStartMatch =
  | { kind: "table"; headers: string[]; alignments: TableAlign[] }
  | { kind: "oversized" };

function looksLikeTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let hasDash = false;
  let hasPipe = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "-") hasDash = true;
    else if (ch === "|") hasPipe = true;
    else if (ch !== ":" && !isInlineSpace(ch)) return false;
  }
  return hasDash && hasPipe;
}

function parseTableSeparatorCell(cell: string): TableAlign | null {
  const c = cell.trim();
  if (c.length === 0) return null;
  const left = c[0] === ":";
  const right = c[c.length - 1] === ":";
  const dashStart = left ? 1 : 0;
  const dashEnd = right ? c.length - 1 : c.length;
  if (dashEnd <= dashStart) return null;
  for (let i = dashStart; i < dashEnd; i += 1) {
    if (c[i] !== "-") return null;
  }
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

function parseTableSeparator(line: string): { alignments: TableAlign[] } | "oversized" | null {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return null;
  const cells = splitTableRow(trimmed, MAX_TABLE_COLS);
  if (cells === null) {
    return looksLikeTableSeparator(trimmed) ? "oversized" : null;
  }
  if (cells.length === 0) return null;
  // Require at least 2 columns OR explicit leading+trailing pipe so `---` is never a table.
  if (cells.length === 1 && !(trimmed.startsWith("|") && trimmed.endsWith("|"))) return null;

  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    const align = parseTableSeparatorCell(cell);
    if (!align) return null;
    alignments.push(align);
  }
  return { alignments };
}

function matchTableStart(lines: readonly string[], index: number): TableStartMatch | null {
  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index];
  const sepLine = lines[index + 1];
  if (!headerLine.includes("|")) return null;
  const sep = parseTableSeparator(sepLine);
  if (!sep) return null;
  if (sep === "oversized") return { kind: "oversized" };
  const headers = splitTableRow(headerLine, MAX_TABLE_COLS);
  if (headers === null) return { kind: "oversized" };
  if (headers.length === 0) return null;
  const colCount = Math.max(headers.length, sep.alignments.length);
  if (colCount > MAX_TABLE_COLS || colCount > MAX_TABLE_CELLS) return { kind: "oversized" };
  return { kind: "table", headers, alignments: sep.alignments };
}

function isTableBodyLine(line: string): boolean {
  if (!line.trim() || !line.includes("|")) return false;
  if (isFenceOpen(line) || parseAtxHeading(line) || parseBlockquoteLine(line) !== null) return false;
  return true;
}

function parseListLine(line: string): ListItemNode | null {
  return parseUnorderedListLine(line) ?? parseOrderedListLine(line);
}

function startsSpecialBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  if (!line.trim()) return true;
  if (isFenceOpen(line)) return true;
  if (parseAtxHeading(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (parseBlockquoteLine(line) !== null) return true;
  if (parseListLine(line)) return true;
  if (matchTableStart(lines, index)) return true;
  return false;
}

export function parseMarkdownBlocks(source: string, depth = 0): MarkdownBlock[] {
  if (!source) return [];
  // Normalize CR/CRLF and Unicode line/paragraph separators (`\u2028`, `\u2029`) in one linear pass.
  const normalized = source.replace(/\r\n?|[\u2028\u2029]/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fence = isFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (isFenceClose(lines[i], fence.char, fence.len)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const code = codeLines.join("\n");
      blocks.push({
        type: "code",
        lang: fence.lang,
        code,
        lineCount: Math.max(1, codeLines.length),
        closed,
      });
      continue;
    }

    // 2. Heading (# - ######, clamped to level 1..4)
    const heading = parseAtxHeading(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (parseBlockquoteLine(line) !== null) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const quoted = parseBlockquoteLine(lines[i]);
        if (quoted === null) break;
        quoteLines.push(quoted);
        i += 1;
      }
      const inner = quoteLines.join("\n");
      const innerBlocks: MarkdownBlock[] =
        depth < MAX_QUOTE_DEPTH
          ? parseMarkdownBlocks(inner, depth + 1)
          : inner.trim()
            ? [{ type: "paragraph", text: inner.trim() }]
            : [];
      blocks.push({ type: "blockquote", blocks: innerBlocks });
      continue;
    }

    // 5. GFM Table (strictly bounded by MAX_TABLE_COLS, MAX_TABLE_ROWS, MAX_TABLE_CELLS before allocation)
    const tableMatch = matchTableStart(lines, i);
    if (tableMatch) {
      const tableStart = i;
      if (tableMatch.kind === "oversized") {
        let end = i + 2;
        while (end < lines.length && isTableBodyLine(lines[end])) end += 1;
        const rawTable = lines.slice(tableStart, end).join("\n");
        blocks.push({
          type: "code",
          lang: "",
          code: rawTable,
          lineCount: Math.max(1, end - tableStart),
          closed: true,
        });
        i = end;
        continue;
      }

      const rawHeaders = tableMatch.headers;
      const tableAligns = tableMatch.alignments;
      const colCount = Math.max(rawHeaders.length, tableAligns.length);
      const rows: string[][] = [];
      let end = i + 2;
      let exceeded = colCount > MAX_TABLE_COLS || colCount > MAX_TABLE_CELLS;

      while (!exceeded && end < lines.length && isTableBodyLine(lines[end])) {
        const nextRowCount = rows.length + 1;
        if (nextRowCount > MAX_TABLE_ROWS || colCount * (nextRowCount + 1) > MAX_TABLE_CELLS) {
          exceeded = true;
          break;
        }
        const cells = splitTableRow(lines[end], MAX_TABLE_COLS);
        if (cells === null) {
          exceeded = true;
          break;
        }
        rows.push(Array.from({ length: colCount }, (_, idx) => cells[idx] ?? ""));
        end += 1;
      }

      if (exceeded) {
        while (end < lines.length && isTableBodyLine(lines[end])) end += 1;
        const rawTable = lines.slice(tableStart, end).join("\n");
        blocks.push({
          type: "code",
          lang: "",
          code: rawTable,
          lineCount: Math.max(1, end - tableStart),
          closed: true,
        });
        i = end;
        continue;
      }

      const headers = Array.from({ length: colCount }, (_, idx) => rawHeaders[idx] ?? "");
      const alignments: TableAlign[] = Array.from({ length: colCount }, (_, idx) => tableAligns[idx] ?? "left");
      blocks.push({ type: "table", headers, alignments, rows });
      i = end;
      continue;
    }

    // 6. Ordered / Unordered / Task List
    const firstItem = parseListLine(line);
    if (firstItem) {
      const items: ListItemNode[] = [firstItem];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) {
          // Peek ahead: if next non-blank line continues the list at same/indented level, stay in list
          if (i + 1 < lines.length && parseListLine(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        const nextItem = parseListLine(cur);
        if (nextItem) {
          items.push(nextItem);
          i += 1;
          continue;
        }
        // Indented continuation line belongs to previous list item
        if (isIndentedContinuation(cur) && !isFenceOpen(cur) && !isHorizontalRule(cur) && parseBlockquoteLine(cur) === null) {
          const prev = items[items.length - 1];
          prev.text = `${prev.text}\n${cur.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", items });
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [stripTrailingHardBreak(line)];
    i += 1;
    while (i < lines.length && !startsSpecialBlock(lines, i)) {
      paraLines.push(stripTrailingHardBreak(lines[i]));
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function isWhitespace(ch: string | undefined): boolean {
  return !ch || /\s/.test(ch);
}

interface InlineScanBudget {
  remaining: number;
  exhausted: boolean;
}

function createInlineBudget(textLength: number): InlineScanBudget {
  return {
    remaining: Math.min(Math.max(textLength * 4, MIN_INLINE_LOOKAHEAD_BUDGET), MAX_INLINE_LOOKAHEAD_BUDGET),
    exhausted: false,
  };
}

function consumeBudget(budget: InlineScanBudget, steps = 1): boolean {
  budget.remaining -= steps;
  if (budget.remaining <= 0) {
    budget.remaining = 0;
    budget.exhausted = true;
    return false;
  }
  return true;
}

/**
 * Finds closing backtick run of exact length `ticks` within `[start, maxLimit)`, bounded by
 * `budget` and memoizing unclosed tick lengths per string when EOF is reached so repeated
 * unmatched backticks stay strictly O(N).
 */
function findCodeSpanClose(
  text: string,
  start: number,
  ticks: number,
  budget: InlineScanBudget,
  noCodeCloseAfter: Map<number, number>,
  maxLimit = text.length,
): number {
  const failedAt = noCodeCloseAfter.get(ticks);
  if (failedAt !== undefined && start >= failedAt) return -1;
  if (budget.exhausted) return -1;

  const effectiveMax = Math.min(text.length, maxLimit);
  if (start >= effectiveMax) return -1;
  const limit = Math.min(effectiveMax, start + budget.remaining);
  const runCap = Math.min(text.length, limit + 1);
  let i = start;
  while (i < limit) {
    if (text[i] === "`") {
      let run = 1;
      while (i + run < runCap && text[i + run] === "`") run += 1;
      if (run === ticks && i + run <= limit) {
        consumeBudget(budget, i + run - start);
        return i;
      }
      i += run;
      continue;
    }
    i += 1;
  }

  consumeBudget(budget, Math.min(i, limit) - start);
  if (limit === text.length) {
    noCodeCloseAfter.set(ticks, start);
  }
  return -1;
}

/**
 * On-demand bounded closing-bracket scanner (`]` for `[` at `start - 1`).
 * Scans at most `MAX_LINK_LABEL_CHARS` chars under the shared `budget`, skipping escaped chars
 * and inline code spans (also bounded to `maxEnd`), and memoizes `noBracketCloseAfter` when EOF
 * is reached with zero `]`. Prevents a 70 KB trailing suffix from exhausting the inline budget
 * for links near the start — including labels containing an unmatched literal backtick.
 */
function findClosingBracketBounded(
  text: string,
  start: number,
  budget: InlineScanBudget,
  noCodeCloseAfter: Map<number, number>,
  noBracketCloseAfter: { value: number },
): number {
  if (start >= noBracketCloseAfter.value || budget.exhausted) return -1;
  const maxEnd = Math.min(text.length, start + MAX_LINK_LABEL_CHARS);
  let depth = 1;
  let sawAnyClose = false;
  let i = start;

  while (i < maxEnd) {
    if (!consumeBudget(budget)) return -1;
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      const tickCap = Math.min(text.length, maxEnd + 1);
      while (i + ticks < tickCap && text[i + ticks] === "`") ticks += 1;
      if (i + ticks >= maxEnd) {
        if (maxEnd - i > 1) consumeBudget(budget, maxEnd - i - 1);
        i = maxEnd;
        break;
      }
      const close = findCodeSpanClose(text, i + ticks, ticks, budget, noCodeCloseAfter, maxEnd);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      if (budget.exhausted) return -1;
      i += ticks;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      sawAnyClose = true;
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }

  if (maxEnd === text.length && !sawAnyClose && start < noBracketCloseAfter.value) {
    noBracketCloseAfter.value = start;
  }
  return -1;
}

/** Finds closing delimiter not escaped by backslash, not inside inline code, and not preceded by whitespace. */
function findClosingDelimiter(
  text: string,
  start: number,
  delim: string,
  requireBoundary: boolean,
  budget: InlineScanBudget,
  noDelimCloseAfter: Map<string, number>,
  noCodeCloseAfter: Map<number, number>,
): number {
  const cacheKey = `${delim}:${requireBoundary ? "1" : "0"}`;
  const failedAt = noDelimCloseAfter.get(cacheKey);
  if (failedAt !== undefined && start >= failedAt) return -1;
  if (budget.exhausted) return -1;

  let i = start;
  while (i < text.length) {
    if (!consumeBudget(budget)) return -1;
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = findCodeSpanClose(text, i + ticks, ticks, budget, noCodeCloseAfter);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      if (budget.exhausted) return -1;
      i += ticks;
      continue;
    }
    if (text.startsWith(delim, i)) {
      if (i > start && !isWhitespace(text[i - 1])) {
        const after = text[i + delim.length];
        if (!requireBoundary || !isWordChar(after)) {
          return i;
        }
      }
    }
    i += 1;
  }
  noDelimCloseAfter.set(cacheKey, start);
  return -1;
}

/** Parses `(url)` supporting balanced parentheses inside the URL, bounded by `budget` and max URL length. */
function findClosingParen(text: string, start: number, budget: InlineScanBudget): number {
  let depth = 1;
  const maxEnd = Math.min(text.length, start + MAX_LINK_URL_LENGTH);
  for (let i = start; i < maxEnd; i += 1) {
    if (!consumeBudget(budget)) return -1;
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\n") return -1;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInlineWithBudget(text: string, depth: number, budget: InlineScanBudget): InlineToken[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH || budget.exhausted) return [{ type: "text", text }];

  const tokens: InlineToken[] = [];
  const noCodeCloseAfter = new Map<number, number>();
  const noDelimCloseAfter = new Map<string, number>();
  const noBracketCloseAfter = { value: Number.POSITIVE_INFINITY };
  let plain = "";
  let i = 0;

  const flushPlain = () => {
    if (plain) {
      tokens.push({ type: "text", text: plain });
      plain = "";
    }
  };

  while (i < text.length) {
    if (budget.exhausted) {
      plain += text.slice(i);
      break;
    }
    // Charge nested inline recursion visits to the same shared budget.
    if (depth > 0 && !consumeBudget(budget)) {
      plain += text.slice(i);
      break;
    }

    const ch = text[i];

    // 1. Backslash escape
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // 2. Inline code span (`...` or ``...``)
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = findCodeSpanClose(text, i + ticks, ticks, budget, noCodeCloseAfter);
      if (close !== -1) {
        flushPlain();
        let content = text.slice(i + ticks, close);
        if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && content.trim().length > 0) {
          content = content.slice(1, -1);
        }
        tokens.push({ type: "code", text: content });
        i = close + ticks;
        continue;
      }
      plain += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    // 3. Markdown link [label](url) — bounded on-demand bracket scan (O(N) worst case, never burns budget on trailing suffix)
    if (ch === "[") {
      const closeBracket = findClosingBracketBounded(text, i + 1, budget, noCodeCloseAfter, noBracketCloseAfter);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 2, budget);
        if (closeParen !== -1) {
          const rawLabel = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).trim();
          const url = rawUrl.startsWith("<") && rawUrl.endsWith(">") ? rawUrl.slice(1, -1).trim() : rawUrl.split(/\s+/)[0] ?? "";
          if (url) {
            flushPlain();
            tokens.push({
              type: "link",
              label: parseInlineWithBudget(rawLabel || url, depth + 1, budget),
              url,
              rawLabel: rawLabel || url,
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
      plain += ch;
      i += 1;
      continue;
    }

    // 4. Bare http(s):// URL
    if ((ch === "h" || ch === "H") && /^https?:\/\//i.test(text.slice(i, i + 8)) && !isWordChar(text[i - 1])) {
      let end = i;
      const maxEnd = Math.min(text.length, i + MAX_LINK_URL_LENGTH);
      while (end < maxEnd && !/[\s<>[\]"'`]/.test(text[end])) {
        if (!consumeBudget(budget)) break;
        end += 1;
      }
      let url = text.slice(i, end);
      while (url.length > 8 && /[.,;:!?]$/.test(url)) {
        url = url.slice(0, -1);
        end -= 1;
      }
      // Trim unmatched trailing `)` in O(url.length)
      let opens = 0;
      let closes = 0;
      for (let k = 0; k < url.length; k += 1) {
        if (url[k] === "(") opens += 1;
        else if (url[k] === ")") closes += 1;
      }
      while (url.endsWith(")") && closes > opens) {
        url = url.slice(0, -1);
        end -= 1;
        closes -= 1;
      }
      if (url.length > 8) {
        flushPlain();
        tokens.push({ type: "link", label: [{ type: "text", text: url }], url, rawLabel: url });
        i = end;
        continue;
      }
    }

    // 5. Strikethrough ~~text~~
    if (ch === "~" && text[i + 1] === "~" && !isWhitespace(text[i + 2])) {
      const close = findClosingDelimiter(text, i + 2, "~~", false, budget, noDelimCloseAfter, noCodeCloseAfter);
      if (close !== -1) {
        flushPlain();
        tokens.push({ type: "strike", children: parseInlineWithBudget(text.slice(i + 2, close), depth + 1, budget) });
        i = close + 2;
        continue;
      }
    }

    // 6. Bold + Italic ***text***
    if (ch === "*" && text[i + 1] === "*" && text[i + 2] === "*" && !isWhitespace(text[i + 3])) {
      const close = findClosingDelimiter(text, i + 3, "***", false, budget, noDelimCloseAfter, noCodeCloseAfter);
      if (close !== -1) {
        flushPlain();
        tokens.push({ type: "boldItalic", children: parseInlineWithBudget(text.slice(i + 3, close), depth + 1, budget) });
        i = close + 3;
        continue;
      }
    }

    // 7. Bold **text** or __text__
    if ((ch === "*" && text[i + 1] === "*") || (ch === "_" && text[i + 1] === "_" && !isWordChar(text[i - 1]))) {
      const delim = ch === "*" ? "**" : "__";
      if (!isWhitespace(text[i + 2])) {
        const close = findClosingDelimiter(text, i + 2, delim, ch === "_", budget, noDelimCloseAfter, noCodeCloseAfter);
        if (close !== -1) {
          flushPlain();
          tokens.push({ type: "bold", children: parseInlineWithBudget(text.slice(i + 2, close), depth + 1, budget) });
          i = close + 2;
          continue;
        }
      }
    }

    // 8. Italic *text* or _text_
    if ((ch === "*" && text[i + 1] !== "*") || (ch === "_" && text[i + 1] !== "_" && !isWordChar(text[i - 1]))) {
      if (!isWhitespace(text[i + 1])) {
        const close = findClosingDelimiter(text, i + 1, ch, ch === "_", budget, noDelimCloseAfter, noCodeCloseAfter);
        if (close !== -1) {
          flushPlain();
          tokens.push({ type: "italic", children: parseInlineWithBudget(text.slice(i + 1, close), depth + 1, budget) });
          i = close + 1;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return tokens;
}

export function parseInlineTokens(text: string, depth = 0): InlineToken[] {
  if (!text) return [];
  return parseInlineWithBudget(text, depth, createInlineBudget(text.length));
}

function openSafeUrl(url: string): void {
  if (!SAFE_URL_RE.test(url)) return;
  if (typeof Linking?.openURL === "function") {
    void Linking.openURL(url).catch(() => undefined);
  }
}

function renderInlineNodes(
  tokens: readonly InlineToken[],
  theme: PluginTheme,
  accent: string,
  baseFontSize: number,
  keyPrefix: string,
): ReactNode {
  const c = theme.colors;
  const codeSize = Math.max(10.5, baseFontSize - 1);
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case "text":
        return <Text key={key}>{token.text}</Text>;
      case "code":
        return (
          <Text
            key={key}
            style={{
              fontFamily: "monospace",
              fontSize: codeSize,
              color: c.foreground,
              backgroundColor: c.surface2,
            }}
          >
            {`\u00A0${token.text}\u00A0`}
          </Text>
        );
      case "bold":
        return (
          <Text key={key} style={{ fontWeight: "700" }}>
            {renderInlineNodes(token.children, theme, accent, baseFontSize, key)}
          </Text>
        );
      case "italic":
        return (
          <Text key={key} style={{ fontStyle: "italic" }}>
            {renderInlineNodes(token.children, theme, accent, baseFontSize, key)}
          </Text>
        );
      case "boldItalic":
        return (
          <Text key={key} style={{ fontWeight: "700", fontStyle: "italic" }}>
            {renderInlineNodes(token.children, theme, accent, baseFontSize, key)}
          </Text>
        );
      case "strike":
        return (
          <Text key={key} style={{ textDecorationLine: "line-through", color: c.foregroundMuted }}>
            {renderInlineNodes(token.children, theme, accent, baseFontSize, key)}
          </Text>
        );
      case "link": {
        const isSafeWeb = SAFE_URL_RE.test(token.url);
        const showUrlHint = token.rawLabel !== token.url && token.url.length <= 80;
        return (
          <Text
            key={key}
            accessibilityRole={isSafeWeb ? "link" : undefined}
            onPress={isSafeWeb ? () => openSafeUrl(token.url) : undefined}
            style={{ color: accent, textDecorationLine: "underline" }}
          >
            {renderInlineNodes(token.label, theme, accent, baseFontSize, key)}
            {showUrlHint ? (
              <Text style={{ color: c.foregroundMuted, fontFamily: "monospace", fontSize: codeSize, textDecorationLine: "none" }}>
                {` (${token.url})`}
              </Text>
            ) : null}
          </Text>
        );
      }
    }
  });
}

function InlineText({
  theme,
  text,
  accent,
  style,
  baseFontSize,
}: {
  theme: PluginTheme;
  text: string;
  accent: string;
  style: TextStyle;
  baseFontSize: number;
}) {
  const tokens = useMemo(() => parseInlineTokens(text), [text]);
  return (
    <Text selectable style={style}>
      {renderInlineNodes(tokens, theme, accent, baseFontSize, "in")}
    </Text>
  );
}

const CodeBlockView = memo(function CodeBlockView({
  theme,
  lang,
  code,
  lineCount,
  compact,
}: {
  theme: PluginTheme;
  lang: string;
  code: string;
  lineCount: number;
  compact: boolean;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const c = theme.colors;

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const collapseThreshold = compact ? 40 : 75;
  const collapsedPreviewLines = compact ? 24 : 45;
  const isCollapsible = lineCount > collapseThreshold;

  const displayedCode = useMemo(() => {
    if (!isCollapsible || expanded) return code;
    return code.split("\n").slice(0, collapsedPreviewLines).join("\n");
  }, [code, collapsedPreviewLines, expanded, isCollapsible]);

  async function handleCopy() {
    try {
      await copyText(code);
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error(t("detail.copyFailed"));
    }
  }

  return (
    <View
      style={{
        borderRadius: 5,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 9,
          paddingVertical: 5,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface2,
          minWidth: 0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
          <Icon name="Terminal" size={11} color={c.foregroundMuted} />
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 3,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              maxWidth: 140,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: c.foreground,
                fontSize: 10,
                fontWeight: "700",
                fontFamily: "monospace",
                letterSpacing: 0.3,
              }}
            >
              {lang || t("conv.codeFallback")}
            </Text>
          </View>
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: 10,
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
            }}
          >
            {t("conv.linesCount", { count: lineCount })}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? t("detail.copied") : t("detail.copy")}
          hitSlop={6}
          onPress={() => void handleCopy()}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: copied ? c.statusSuccess : c.border,
            backgroundColor: c.surface1,
            opacity: pressed ? 0.72 : 1,
            flexShrink: 0,
          })}
        >
          <Icon name={copied ? "Check" : "Copy"} size={11} color={copied ? c.statusSuccess : c.foregroundMuted} />
          <Text style={{ color: copied ? c.statusSuccess : c.foregroundMuted, fontSize: 10.5, fontWeight: "600" }}>
            {copied ? t("detail.copied") : t("detail.copy")}
          </Text>
        </Pressable>
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8 }}>
        <Text
          selectable
          style={{
            color: c.foreground,
            fontFamily: "monospace",
            fontSize: compact ? 11 : 11.5,
            lineHeight: compact ? 16.5 : 17.5,
            fontVariant: ["tabular-nums"],
          }}
        >
          {displayedCode}
        </Text>
      </ScrollView>

      {isCollapsible ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded((prev) => !prev)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            paddingVertical: 5,
            borderTopWidth: 1,
            borderTopColor: c.border,
            backgroundColor: pressed ? c.surface2 : c.surface1,
          })}
        >
          <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={12} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {expanded ? t("conv.collapseCode") : t("conv.expandCode", { count: lineCount })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const MarkdownTableView = memo(function MarkdownTableView({
  theme,
  headers,
  alignments,
  rows,
  accent,
  compact,
}: {
  theme: PluginTheme;
  headers: readonly string[];
  alignments: readonly TableAlign[];
  rows: readonly (readonly string[])[];
  accent: string;
  compact: boolean;
}) {
  const c = theme.colors;
  const fontSize = compact ? 11.5 : 12;

  const colWidths = useMemo(() => {
    const minW = compact ? 76 : 92;
    const maxW = compact ? 210 : 280;
    const charPx = compact ? 7.2 : 7.8;
    return headers.map((header, colIdx) => {
      let maxLen = header.length;
      for (let r = 0; r < rows.length; r += 1) {
        const cellLen = (rows[r][colIdx] ?? "").length;
        if (cellLen > maxLen) maxLen = cellLen;
      }
      return Math.max(minW, Math.min(maxW, Math.round(maxLen * charPx + 22)));
    });
  }, [compact, headers, rows]);

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator style={{ minWidth: 0 }}>
      <View
        style={{
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 5,
          overflow: "hidden",
          backgroundColor: c.surface0,
        }}
      >
        {/* Header row */}
        <View
          style={{
            flexDirection: "row",
            backgroundColor: c.surface2,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          {headers.map((header, colIdx) => (
            <View
              key={`h-${colIdx}`}
              style={{
                width: colWidths[colIdx],
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRightWidth: colIdx === headers.length - 1 ? 0 : 1,
                borderRightColor: c.border,
              }}
            >
              <InlineText
                theme={theme}
                text={header}
                accent={accent}
                baseFontSize={fontSize}
                style={{
                  color: c.foreground,
                  fontSize,
                  lineHeight: fontSize + 5,
                  fontWeight: "700",
                  textAlign: alignments[colIdx] ?? "left",
                }}
              />
            </View>
          ))}
        </View>

        {/* Body rows */}
        {rows.map((row, rowIdx) => (
          <View
            key={`r-${rowIdx}`}
            style={{
              flexDirection: "row",
              backgroundColor: rowIdx % 2 === 1 ? c.surface1 : c.surface0,
              borderBottomWidth: rowIdx === rows.length - 1 ? 0 : 1,
              borderBottomColor: c.border,
            }}
          >
            {headers.map((_, colIdx) => (
              <View
                key={`c-${rowIdx}-${colIdx}`}
                style={{
                  width: colWidths[colIdx],
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRightWidth: colIdx === headers.length - 1 ? 0 : 1,
                  borderRightColor: c.border,
                }}
              >
                <InlineText
                  theme={theme}
                  text={row[colIdx] ?? ""}
                  accent={accent}
                  baseFontSize={fontSize}
                  style={{
                    color: c.foreground,
                    fontSize,
                    lineHeight: fontSize + 5,
                    textAlign: alignments[colIdx] ?? "left",
                  }}
                />
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
});

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  theme: PluginTheme,
  accent: string,
  compact: boolean,
  keyPrefix: string,
): ReactNode {
  const c = theme.colors;
  const bodySize = compact ? 12 : 13;
  const bodyLineHeight = compact ? 18 : 20.5;

  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case "heading": {
        const sizes: Record<1 | 2 | 3 | 4, { fontSize: number; lineHeight: number; marginTop: number }> = {
          1: { fontSize: compact ? 15.5 : 17.5, lineHeight: compact ? 21 : 24, marginTop: index === 0 ? 0 : 6 },
          2: { fontSize: compact ? 14 : 15.5, lineHeight: compact ? 19.5 : 22, marginTop: index === 0 ? 0 : 5 },
          3: { fontSize: compact ? 13 : 14, lineHeight: compact ? 18.5 : 20, marginTop: index === 0 ? 0 : 4 },
          4: { fontSize: compact ? 12 : 13, lineHeight: compact ? 17.5 : 19, marginTop: index === 0 ? 0 : 3 },
        };
        const spec = sizes[block.level];
        return (
          <View
            key={key}
            style={{
              marginTop: spec.marginTop,
              paddingBottom: block.level === 1 ? 4 : 0,
              borderBottomWidth: block.level === 1 ? 1 : 0,
              borderBottomColor: c.border,
            }}
          >
            <InlineText
              theme={theme}
              text={block.text}
              accent={accent}
              baseFontSize={spec.fontSize}
              style={{
                color: block.level === 4 ? c.foregroundMuted : c.foreground,
                fontSize: spec.fontSize,
                lineHeight: spec.lineHeight,
                fontWeight: "700",
                letterSpacing: block.level === 4 ? 0.2 : 0,
              }}
            />
          </View>
        );
      }

      case "code":
        return (
          <CodeBlockView
            key={key}
            theme={theme}
            lang={block.lang}
            code={block.code}
            lineCount={block.lineCount}
            compact={compact}
          />
        );

      case "hr":
        return <View key={key} style={{ height: 1, backgroundColor: c.border, marginVertical: 4 }} />;

      case "blockquote":
        return (
          <View
            key={key}
            style={{
              borderLeftWidth: 2.5,
              borderLeftColor: accent,
              backgroundColor: c.surface2,
              borderRadius: 4,
              paddingLeft: 10,
              paddingRight: 8,
              paddingVertical: 6,
              gap: compact ? 4 : 6,
              minWidth: 0,
            }}
          >
            {renderBlocks(block.blocks, theme, accent, compact, `${key}-q`)}
          </View>
        );

      case "list":
        return (
          <View key={key} style={{ gap: compact ? 3 : 4.5, minWidth: 0 }}>
            {block.items.map((item, itemIdx) => (
              <View
                key={`${key}-li-${itemIdx}`}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 6,
                  paddingLeft: item.depth * (compact ? 12 : 16),
                  minWidth: 0,
                }}
              >
                {item.checked !== undefined ? (
                  <View
                    style={{
                      width: 13,
                      height: 13,
                      marginTop: Math.max(2, Math.round((bodyLineHeight - 13) / 2)),
                      borderRadius: 3,
                      borderWidth: 1,
                      borderColor: item.checked ? c.statusSuccess : c.border,
                      backgroundColor: item.checked ? c.surface2 : c.surface0,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {item.checked ? <Icon name="Check" size={9} color={c.statusSuccess} /> : null}
                  </View>
                ) : (
                  <Text
                    style={{
                      color: c.foregroundMuted,
                      fontSize: item.ordered ? Math.max(11, bodySize - 0.5) : bodySize,
                      lineHeight: bodyLineHeight,
                      fontFamily: item.ordered ? "monospace" : undefined,
                      fontVariant: item.ordered ? ["tabular-nums"] : undefined,
                      fontWeight: "600",
                      minWidth: item.ordered ? 18 : 10,
                      textAlign: item.ordered ? "right" : "center",
                      flexShrink: 0,
                    }}
                  >
                    {item.marker}
                  </Text>
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <InlineText
                    theme={theme}
                    text={item.text}
                    accent={accent}
                    baseFontSize={bodySize}
                    style={{
                      color: item.checked ? c.foregroundMuted : c.foreground,
                      fontSize: bodySize,
                      lineHeight: bodyLineHeight,
                      textDecorationLine: item.checked ? "line-through" : "none",
                      flexShrink: 1,
                    }}
                  />
                </View>
              </View>
            ))}
          </View>
        );

      case "table":
        return (
          <MarkdownTableView
            key={key}
            theme={theme}
            headers={block.headers}
            alignments={block.alignments}
            rows={block.rows}
            accent={accent}
            compact={compact}
          />
        );

      case "paragraph":
        return (
          <InlineText
            key={key}
            theme={theme}
            text={block.text}
            accent={accent}
            baseFontSize={bodySize}
            style={{
              color: c.foreground,
              fontSize: bodySize,
              lineHeight: bodyLineHeight,
              flexShrink: 1,
            }}
          />
        );
    }
  });
}

export interface MarkdownViewProps {
  theme: PluginTheme;
  text: string;
  accentColor?: string;
  compact?: boolean;
}

export const MarkdownView = memo(function MarkdownView({ theme, text, accentColor, compact = false }: MarkdownViewProps) {
  const accent = accentColor ?? theme.colors.accent;
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);

  if (blocks.length === 0) return null;

  return (
    <View style={{ gap: compact ? 6 : 8, minWidth: 0 }}>
      {renderBlocks(blocks, theme, accent, compact, "md")}
    </View>
  );
});

import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  ConversationContentOutput,
  ConversationContentQuery,
  ConversationOutput,
  ConversationQuery,
  ConversationRole,
  ConversationSourceFile,
  ConversationStep,
  ConversationStepKind,
  ConversationStepStats,
  ConversationStepStatus,
  ConversationStepsOutput,
  ConversationStepsQuery,
  ConversationTurn,
} from "../shared/conversation-schema";
import { clip } from "../shared/format";
import type { ProviderId } from "../shared/schema";
import type { TokenBreakdown } from "../shared/usage-schema";
import {
  extractAntigravityUserText,
  normalizeAntigravityTokens,
  parseAntigravitySystemMessage,
} from "./antigravity-parser";
import { isSyntheticPrompt, messageText } from "./parser";
import { assertContained } from "./safety";
import type { CatalogSession } from "./scanner";

/**
 * Full-fidelity incremental streaming conversation reader for Claude Code, Codex, and Antigravity.
 *
 * - Cache-independent SHA-256 content `revision` (`v2:<source>:<ino>:<size>:<digest16>`),
 *   append-stable `generation` (`g1:<source>:<ino>:<firstLineDigest16>`), cumulative per-turn
 *   `turnChainHash` cursor anchors, and per-turn `turnRevision` so ordinary EOF appends never
 *   invalidate open content, loaded step pages, or cursor pagination while detecting any
 *   same-inode edits before a cursor.
 * - Adaptive prefix verification on the opened `FileHandle` before advancing incremental state:
 *   exact streaming SHA-256 over a reusable 64 KiB buffer for prefixes <= 8 MiB, switching to
 *   O(1) 6-point 4 KiB checkpoints (head + 4 interior + tail = 24 KiB I/O) above 8 MiB.
 * - Incremental turn finalization (re-finalizing only dirty/new turns), O(1) copy-on-write
 *   trailing-line snapshots, single LRU entry per canonical source, in-flight dedup, and strict
 *   32 MiB total / 16 MiB single-entry cache caps.
 * - Strict untrusted-metadata ingest clamping + exact UTF-8 serialized-byte budgets on BOTH
 *   `sm.sessions.conversation` (512 KiB) and `sm.sessions.conversation-steps` (256 KiB).
 * - Strictly enforces `assertContained` and `O_RDONLY | O_NOFOLLOW` on every disk read.
 */

const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_KNOWN_PREFIX_REVISIONS = 64;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_STEPS_PAGE_BYTES = 256 * 1024;
const MAX_TURN_TEXT_CHARS = 64 * 1024;
const MAX_STEP_PREVIEW_CHARS = 4 * 1024;
const MAX_EXPAND_BYTES = 256 * 1024;
const MAX_LINE_PARSE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const SUMMARY_MAX_CHARS = 160;
const HEAD_CHECKPOINT_BYTES = 4096;
/** Exact streaming SHA-256 prefix check threshold; above 8 MiB switches to O(1) 6x4 KiB checkpoints (24 KiB I/O). */
const EXACT_PREFIX_VERIFY_MAX_BYTES = 8 * 1024 * 1024;
const MULTI_CHECKPOINT_WINDOW_BYTES = 4096;
const MAX_MODEL_CHARS = 256;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_STEP_NAME_CHARS = 256;
const MAX_ID_CHARS = 128;
const MAX_KEY_CHARS = 256;
/** Default number of recent full turns retained in RAM when compacting a conversation exceeding 16 MiB. */
const COMPACT_RETAIN_TAIL_TURNS = 80;
/** Default number of recent full steps retained in RAM when compacting steps inside a single huge open/retained turn. */
const COMPACT_RETAIN_TAIL_STEPS = 40;
const COMPACTED_ARGS_BIT = 1;
const COMPACTED_OUTPUT_BIT = 2;
const MAX_COMPACTED_PENDING_CALL_IDS = 4096;
const MAX_CROSS_TURN_EVENTS = 4096;
const MAX_IGNORED_CALL_IDS_PER_TURN = 1024;
const SPAN_COALESCE_GAP_BYTES = 32 * 1024;
const MAX_TURN_BYTE_SPANS = 16;
const MAX_SEARCH_CACHE_ENTRIES = 8;
const MAX_HYDRATED_TURN_CACHE_ENTRIES = 16;
const MAX_HYDRATED_TURN_CACHE_BYTES = 256 * 1024;
const HYDRATE_CLUSTER_GAP_BYTES = 64 * 1024;
const HYDRATE_MAX_CLUSTER_BYTES = 8 * 1024 * 1024;
const HYDRATE_MAX_CLUSTER_TURNS = 64;
const MAX_HYDRATE_LINE_CACHE_ENTRIES = 8;
const MAX_HYDRATE_LINE_CACHE_BYTES = 8 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

interface LineSlice {
  byteOffset: number;
  byteLength: number;
  extract: (record: JsonRecord) => string;
}

interface ContentLocator {
  filePath: string;
  provider: ProviderId;
  slices: LineSlice[];
  separator: string;
  /** Expected 16-hex SHA-256 of extracted raw text so in-place same-length rewrites are strictly rejected. */
  expectedContentHash?: string;
}

interface TurnByteSpan {
  byteStart: number;
  byteEnd: number;
  firstLineNumber: number;
  /** True when appended after the turn was already committed (late cross-turn result). */
  postCommit?: boolean;
}

interface MultiPointCheckpoints {
  prefixLen: number;
  points: ReadonlyArray<{ offset: number; length: number; digestHex: string }>;
}

/** Tracks cross-turn tool-result byte spans so isolated hydration of a later turn skips earlier turns' results. */
interface CrossTurnCallEvent {
  callId: string;
  ownerTurnIndex: number;
  byteOffset: number;
  byteEnd: number;
}

/** Tracks cross-turn AGY step_index-addressed tool results for isolated hydration parity. */
interface CrossTurnStepEvent {
  stepIndex: number;
  ownerTurnIndex: number;
  byteOffset: number;
  byteEnd: number;
}

/** Lightweight (~220 B) metadata retained for older compacted turns so large live sessions stay cached under 16 MiB. */
interface CompactedTurnMeta {
  turnIndex: number;
  id: string;
  turnRevision: string;
  role: ConversationRole;
  timestamp: string | null;
  endTimestamp: string | null;
  model: string | null;
  durationMs: number | null;
  tokens: TokenBreakdown | null;
  totalStepCount: number;
  stepStats: ConversationStepStats;
  hasTools: boolean;
  hasErrors: boolean;
  hasErrorsNoThinking: boolean;
  byteStart: number;
  byteEnd: number;
  firstLineNumber: number;
  /** Coalesced disjoint `[byteStart, byteEnd)` spans (<= 16) so distant late results avoid replaying intervening MBs. */
  byteSpans: readonly TurnByteSpan[];
  /** Inherited model active before this turn began (used for Codex byte-range hydration). */
  priorModel: string | null;
  /** Whether a `response_item.message` was already seen before this turn began (Codex dedup parity). */
  priorSawResponseItemMessage: boolean;
  /** Tool call IDs belonging to earlier turns (`A < turnIndex`) whose result lines fall inside `byteSpans`. */
  ignoredCrossTurnCallIds?: readonly string[];
  /** AGY `step_index` values belonging to earlier turns (`A < turnIndex`) whose `GENERIC` result lines fall inside `byteSpans`. */
  ignoredCrossTurnStepIndices?: readonly number[];
  /** True if ignored cross-turn IDs exceeded the per-turn cap (triggers clean full-prefix hydration instead of blank fallback). */
  ignoredCrossTurnOverflow?: boolean;
}

interface HydrationSourceInfo {
  filePath: string;
  provider: ProviderId;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  sourceFile: ConversationSourceFile;
  isChild: boolean;
  includeSidechain: boolean;
}

interface ParsedConversation {
  revision: string;
  generation: string;
  baseTurns: readonly (ConversationTurn | null)[];
  compactedCount: number;
  baseCompactedMeta: readonly (CompactedTurnMeta | null)[];
  baseCompactedStepMasks: ReadonlyMap<number, Uint8Array>;
  compactedStepMaskOverrides: ReadonlyMap<number, Uint8Array | null> | null;
  compactedStepCount: number;
  turnCount: number;
  turnOverrides: ReadonlyMap<number, ConversationTurn> | null;
  baseChainHashes: readonly string[];
  chainHashOverrides: ReadonlyMap<number, string> | null;
  baseLocators: ReadonlyMap<string, ContentLocator>;
  locatorOverrides: ReadonlyMap<string, ContentLocator | null> | null;
  sourceFile: ConversationSourceFile;
  totalSteps: number;
  totalCommands: number;
  totalErrors: number;
  knownPrefixRevisions: ReadonlySet<string>;
  hydrationSource: HydrationSourceInfo | null;
  sourceKey: string | null;
  /** Active async reader refcount; if > 0 during an append, the finalizer detaches containers before mutating. */
  activeReaders: number;
}

interface SourceCandidate {
  filePath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sourceFile: ConversationSourceFile;
}

interface TrailingLineInfo {
  record: JsonRecord;
  byteOffset: number;
  byteLength: number;
  lineNumber: number;
}

interface IncrementalParser {
  feed(record: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number): void;
  snapshot(
    revision: string,
    generation: string,
    knownPrefixRevisions: ReadonlySet<string>,
    trailingLine?: TrailingLineInfo | null,
  ): { parsed: ParsedConversation; estimatedBytes: number };
  compactOlderTurns(keepTailCount: number, trailingRecord?: JsonRecord | null): number;
  compactRetainedSteps(keepTailSteps: number): number;
  needsFullReparse(): boolean;
  recordTouchesCompacted(record: JsonRecord): boolean;
  computeRevisionForId(localTurnIndex: number, targetId: string): string | null;
  detachSnapshot(): void;
  flushOpenTurn(): void;
}

interface CachedSourceEntry {
  sourceKey: string;
  filePath: string;
  ino: number;
  fileSize: number;
  mtimeMs: number;
  ctimeMs: number;
  completeByteOffset: number;
  completeLineNumber: number;
  runningHash: Hash;
  prefixDigestHex: string;
  multiCheckpoints: MultiPointCheckpoints | null;
  firstLineDigest16: string;
  knownPrefixRevisions: Set<string>;
  parser: IncrementalParser;
  parsed: ParsedConversation;
  baseRetainedBytes: number;
  extraCacheBytes: number;
  retainedBytes: number;
  searchCache: Map<string, { indices: Int32Array; bytes: number }>;
  hydratedTurnCache: Map<number, { turn: ConversationTurn; bytes: number }>;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function obj(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function nonNegNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function sliceCharsSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function clampMeta(value: string | null | undefined, maxChars: number): string | null {
  if (!value) return null;
  return value.length <= maxChars ? value : sliceCharsSafe(value, maxChars);
}

function clampMetaStr(value: string, maxChars: number, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length <= maxChars ? trimmed : sliceCharsSafe(trimmed, maxChars);
}

function clampLookupKey(value: string): string {
  if (value.length <= MAX_KEY_CHARS) return value;
  return `${sliceCharsSafe(value, 128)}:${sha256Hex16(value)}`;
}

function truncateUtf8Bytes(text: string, maxBytes: number): { content: string; truncated: boolean; totalBytes: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return { content: text, truncated: false, totalBytes };
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = sliceCharsSafe(text, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return { content: sliceCharsSafe(text, low), truncated: true, totalBytes };
}

function previewText(raw: string, maxChars: number): { preview: string; truncated: boolean; lines: number; length: number } {
  const lines = countLines(raw);
  if (raw.length <= maxChars) {
    return { preview: raw, truncated: false, lines, length: raw.length };
  }
  return {
    preview: sliceCharsSafe(raw, maxChars),
    truncated: true,
    lines,
    length: raw.length,
  };
}

function formatStructured(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function classifyToolKind(name: string): ConversationStepKind {
  const lower = name.trim().toLowerCase();
  if (
    lower === "bash" ||
    lower === "shell" ||
    lower === "shell_command" ||
    lower === "run_command" ||
    lower === "exec_command" ||
    lower === "command_execution" ||
    lower.endsWith("_shell") ||
    lower.endsWith("_command")
  ) {
    return "command";
  }
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "write" ||
    lower === "notebookedit" ||
    lower === "apply_patch" ||
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "write_to_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "file_change"
  ) {
    return "file_change";
  }
  return "tool";
}

function summarizeToolArgs(name: string, input: unknown): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        return summarizeToolArgs(name, JSON.parse(trimmed));
      } catch {
        // Fall through to plain string summary.
      }
    }
    return clip(trimmed, SUMMARY_MAX_CHARS);
  }
  const rec = obj(input);
  const cmd =
    str(rec.command) ||
    str(rec.CommandLine) ||
    str(rec.cmd) ||
    (Array.isArray(rec.command) ? rec.command.filter((x) => typeof x === "string").join(" ") : "");
  if (cmd) return clip(cmd, SUMMARY_MAX_CHARS);
  const target =
    str(rec.file_path) ||
    str(rec.filePath) ||
    str(rec.path) ||
    str(rec.Path) ||
    str(rec.TargetFile) ||
    str(rec.AbsolutePath) ||
    str(rec.SearchPath) ||
    str(rec.DirectoryPath);
  const detail = str(rec.pattern) || str(rec.query) || str(rec.Query) || str(rec.description) || str(rec.toolSummary);
  if (target && detail) return clip(`${target} — ${detail}`, SUMMARY_MAX_CHARS);
  if (target) return clip(target, SUMMARY_MAX_CHARS);
  if (detail) return clip(detail, SUMMARY_MAX_CHARS);
  const text = str(rec.text) || str(rec.message) || str(rec.prompt) || str(rec.Prompt);
  if (text) return clip(text, SUMMARY_MAX_CHARS);
  const keys = Object.keys(rec);
  if (keys.length === 0) return name;
  return clip(formatStructured(rec), SUMMARY_MAX_CHARS);
}

function formatToolArgs(input: unknown): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return input;
      }
    }
    return input;
  }
  const rec = obj(input);
  if (Object.keys(rec).length === 1) {
    const single = rec.command ?? rec.CommandLine ?? rec.cmd;
    if (typeof single === "string") return single;
  }
  return formatStructured(input);
}

function extractExitCodeFromText(text: string): number | null {
  if (!text) return null;
  const patterns = [
    /Command exited with code\s+(-?\d+)/i,
    /Process exited with code\s+(-?\d+)/i,
    /Exit code:\s*(-?\d+)/i,
    /exited with status\s+(-?\d+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      const code = Number(match[1]);
      if (Number.isInteger(code)) return code;
    }
  }
  return null;
}

function parseAgyCommandDurationMs(text: string): number | null {
  if (!text) return null;
  const createdMatch = /Created At:\s*([^\r\n]+)/i.exec(text);
  const completedMatch = /Completed At:\s*([^\r\n]+)/i.exec(text);
  if (!createdMatch || !completedMatch) return null;
  const start = parseTimestampMs(createdMatch[1]);
  const end = parseTimestampMs(completedMatch[1]);
  if (start === null || end === null || end < start) return null;
  return end - start;
}

function sumTokenBreakdowns(list: readonly TokenBreakdown[]): TokenBreakdown | null {
  if (list.length === 0) return null;
  const acc: TokenBreakdown = {
    input: null,
    cacheWrite: null,
    cacheRead: null,
    output: null,
    reasoning: null,
    total: null,
    cacheSplitKnown: true,
  };
  const keys = ["input", "cacheWrite", "cacheRead", "output", "reasoning", "total"] as const;
  for (const item of list) {
    for (const key of keys) {
      const val = item[key];
      if (val !== null) acc[key] = (acc[key] ?? 0) + val;
    }
    if (!item.cacheSplitKnown) acc.cacheSplitKnown = false;
  }
  if (acc.input === null && acc.output === null && acc.total === null && acc.cacheRead === null) return null;
  return acc;
}

function claudeUsageToTokens(rawUsage: unknown): TokenBreakdown | null {
  const u = obj(rawUsage);
  const input = nonNegInt(u.input_tokens);
  const cacheRead = nonNegInt(u.cache_read_input_tokens);
  const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
  const output = nonNegInt(u.output_tokens);
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return null;
  const cacheSplitKnown = input !== null && cacheRead !== null;
  const total =
    input !== null && output !== null
      ? input + (cacheRead ?? 0) + (cacheWrite ?? 0) + output
      : null;
  return { input, cacheWrite, cacheRead, output, reasoning: null, total, cacheSplitKnown };
}

function codexUsageToTokens(rawUsage: unknown): TokenBreakdown | null {
  const u = obj(rawUsage);
  const rawInput = nonNegInt(u.input_tokens);
  const cached = nonNegInt(u.cached_input_tokens ?? u.cache_read_input_tokens);
  const cacheWrite = nonNegInt(u.cache_creation_input_tokens ?? u.cache_write_input_tokens);
  const output = nonNegInt(u.output_tokens);
  const reasoning = nonNegInt(u.reasoning_output_tokens);
  const total = nonNegInt(u.total_tokens);
  if (rawInput === null && output === null && total === null) return null;
  const input = rawInput !== null ? Math.max(0, rawInput - (cached ?? 0) - (cacheWrite ?? 0)) : null;
  const cacheSplitKnown = input !== null && cached !== null;
  const computedTotal =
    total ??
    (rawInput !== null && output !== null ? rawInput + output : null);
  return { input, cacheWrite, cacheRead: cached, output, reasoning, total: computedTotal, cacheSplitKnown };
}

function computeStepStats(
  steps: readonly Pick<ConversationStep, "kind" | "status" | "durationMs">[],
): ConversationStepStats {
  let thinkingCount = 0;
  let toolCount = 0;
  let commandCount = 0;
  let errorCount = 0;
  let durationSum = 0;
  let hasDuration = false;
  for (const step of steps) {
    if (step.kind === "thinking") thinkingCount += 1;
    if (step.kind === "command") commandCount += 1;
    if (step.kind === "tool" || step.kind === "command" || step.kind === "file_change") toolCount += 1;
    if (step.status === "error" || step.kind === "error") errorCount += 1;
    if (step.durationMs !== null) {
      durationSum += step.durationMs;
      hasDuration = true;
    }
  }
  return {
    totalSteps: steps.length,
    thinkingCount,
    toolCount,
    commandCount,
    errorCount,
    totalDurationMs: hasDuration ? durationSum : null,
  };
}

function locatorKey(turnId: string, stepId: string | undefined, field: "text" | "args" | "output"): string {
  return stepId ? `${turnId}::${stepId}::${field}` : `${turnId}::${field}`;
}

function sha256Hex16(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function computeTurnChainHash(prevChainHash: string, turnIndex: number, turnRevision: string): string {
  return sha256Hex16(`${prevChainHash}:${turnIndex}:${turnRevision}`);
}

function getTurnAt(parsed: ParsedConversation, index: number): ConversationTurn | undefined {
  if (index < 0 || index >= parsed.turnCount) return undefined;
  return parsed.turnOverrides?.get(index) ?? parsed.baseTurns[index] ?? undefined;
}

function getCompactedMetaAt(parsed: ParsedConversation, index: number): CompactedTurnMeta | undefined {
  if (index < 0 || index >= parsed.turnCount) return undefined;
  return parsed.baseCompactedMeta[index] ?? undefined;
}

function getTurnChainHashAt(parsed: ParsedConversation, index: number): string | undefined {
  if (index < 0 || index >= parsed.turnCount) return undefined;
  return parsed.chainHashOverrides?.get(index) ?? parsed.baseChainHashes[index];
}

function getTurnRefById(
  parsed: ParsedConversation,
  turnId: string,
): { turnIndex: number; turn: ConversationTurn | null; meta: CompactedTurnMeta | null } | undefined {
  if (turnId.startsWith("turn-")) {
    const idx = Number(turnId.slice(5));
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < parsed.turnCount) {
      const turn = getTurnAt(parsed, idx) ?? null;
      if (turn && turn.id === turnId) return { turnIndex: idx, turn, meta: null };
      const meta = getCompactedMetaAt(parsed, idx) ?? null;
      if (meta && meta.id === turnId) return { turnIndex: idx, turn: null, meta };
    }
  }
  for (let i = 0; i < parsed.turnCount; i += 1) {
    const turn = getTurnAt(parsed, i) ?? null;
    if (turn && turn.id === turnId) return { turnIndex: i, turn, meta: null };
    const meta = getCompactedMetaAt(parsed, i) ?? null;
    if (meta && meta.id === turnId) return { turnIndex: i, turn: null, meta };
  }
  return undefined;
}

function getLocator(parsed: ParsedConversation, key: string): ContentLocator | undefined {
  if (parsed.locatorOverrides?.has(key)) {
    return parsed.locatorOverrides.get(key) ?? undefined;
  }
  return parsed.baseLocators.get(key);
}

function getCompactedStepMask(parsed: ParsedConversation, turnIndex: number): Uint8Array | null {
  if (parsed.compactedStepMaskOverrides?.has(turnIndex)) {
    return parsed.compactedStepMaskOverrides.get(turnIndex) ?? null;
  }
  return parsed.baseCompactedStepMasks.get(turnIndex) ?? null;
}

function formatContentRevision(sourceFile: ConversationSourceFile, ino: number, size: number, digestHex16: string): string {
  return `v2:${sourceFile}:${ino}:${size}:${digestHex16}`;
}

/** Cache-independent generation key stable across pure EOF appends even after cache eviction. */
function formatGeneration(sourceFile: ConversationSourceFile, ino: number, firstLineDigest16: string): string {
  return `g1:${sourceFile}:${ino}:${firstLineDigest16}`;
}

function isConversationRequestStale(
  query: ConversationQuery,
  current: ParsedConversation,
  usingCursor: boolean,
): boolean {
  if (query.generation && query.generation !== current.generation) return true;
  if (usingCursor) {
    const cursorIndex = query.order === "desc" ? query.beforeTurnIndex : query.afterTurnIndex;
    if (query.cursorAnchorHash !== undefined) {
      const currentAnchor = cursorIndex !== undefined ? getTurnChainHashAt(current, cursorIndex) : undefined;
      if (!currentAnchor || currentAnchor !== query.cursorAnchorHash) {
        return true;
      }
      // Eviction-safe cursor pagination: both generation and cumulative turnChainHash[cursorIndex] matched.
      if (query.generation) return false;
    } else if (query.generation) {
      // Backwards-compatible cursor call supplying generation without cursorAnchorHash.
      return false;
    }
  }
  if (query.revision && query.revision !== current.revision) {
    if (!current.knownPrefixRevisions.has(query.revision)) return true;
  }
  return false;
}

function isTurnRequestStale(
  clientRevision: string | undefined,
  clientGeneration: string | undefined,
  current: ParsedConversation,
  clientTurnRevision: string | undefined,
  targetTurnRevision: string | undefined,
): boolean {
  if (clientGeneration && clientGeneration !== current.generation) return true;
  if (!targetTurnRevision) {
    if (clientTurnRevision) return true;
    if (clientRevision && clientRevision !== current.revision && !current.knownPrefixRevisions.has(clientRevision)) {
      return true;
    }
    return false;
  }
  if (clientTurnRevision && targetTurnRevision !== clientTurnRevision) return true;
  if (clientRevision && clientRevision !== current.revision) {
    // Accept eviction-safe turn requests when generation matches AND caller verified the exact turnRevision,
    // or when the revision is a known append prefix in the live generation.
    const verifiedByGenerationAndTurn =
      Boolean(clientGeneration) &&
      clientGeneration === current.generation &&
      Boolean(clientTurnRevision) &&
      targetTurnRevision === clientTurnRevision;
    if (!verifiedByGenerationAndTurn && !current.knownPrefixRevisions.has(clientRevision)) {
      return true;
    }
  }
  return false;
}

function computeDraftDurationMs(draft: TurnDraft, stepStats: ConversationStepStats): number | null {
  if (draft.explicitDurationMs !== null) return draft.explicitDurationMs;
  const startMs = parseTimestampMs(draft.timestamp);
  const endMs = parseTimestampMs(draft.endTimestamp);
  if (startMs !== null && endMs !== null && endMs > startMs) {
    return endMs - startMs;
  }
  return stepStats.totalDurationMs;
}

function computeTurnRevision(
  draft: TurnDraft,
  tokens: TokenBreakdown | null,
  durationMs: number | null,
  overrideTurnId?: string,
): string {
  const effectiveTurnId = overrideTurnId ?? draft.id;
  const hash = createHash("sha256");
  hash.update(effectiveTurnId);
  hash.update("\0");
  hash.update(draft.role);
  hash.update("\0");
  hash.update(draft.model ?? "");
  hash.update("\0");
  hash.update(String(draft.textLength));
  hash.update("\0");
  hash.update(draft.textContentHash);
  hash.update("\0");
  hash.update(draft.timestamp ?? "");
  hash.update("\0");
  hash.update(draft.endTimestamp ?? "");
  hash.update("\0");
  hash.update(String(durationMs ?? ""));
  hash.update("\0");
  hash.update(String(tokens?.input ?? ""));
  hash.update(":");
  hash.update(String(tokens?.output ?? ""));
  hash.update(":");
  hash.update(String(tokens?.cacheRead ?? ""));
  hash.update(":");
  hash.update(String(tokens?.cacheWrite ?? ""));
  hash.update(":");
  hash.update(String(tokens?.reasoning ?? ""));
  hash.update(":");
  hash.update(String(tokens?.total ?? ""));
  hash.update(":");
  hash.update(tokens?.cacheSplitKnown ? "1" : "0");
  hash.update("\0");
  hash.update(String(draft.steps.length));
  for (let i = 0; i < draft.steps.length; i += 1) {
    const step = draft.steps[i];
    const effectiveStepId = overrideTurnId
      ? sliceCharsSafe(`${overrideTurnId}-step-${i}`, MAX_ID_CHARS)
      : step.id;
    hash.update("\0");
    hash.update(effectiveStepId);
    hash.update(":");
    hash.update(step.kind);
    hash.update(":");
    hash.update(step.name);
    hash.update(":");
    hash.update(step.summary);
    hash.update(":");
    hash.update(step.status);
    hash.update(":");
    hash.update(String(step.exitCode ?? ""));
    hash.update(":");
    hash.update(String(step.durationMs ?? ""));
    hash.update(":");
    hash.update(step.timestamp ?? "");
    hash.update(":");
    hash.update(String(step.argsLines));
    hash.update(":");
    hash.update(step.argsContentHash);
    hash.update(":");
    hash.update(String(step.outputLines));
    hash.update(":");
    hash.update(step.outputContentHash);
  }
  return `t-${hash.digest("hex").slice(0, 12)}`;
}

function computeDraftRevisionForId(draft: TurnDraft, targetId: string): string {
  const stepStats = computeStepStats(draft.steps);
  const tokens = sumTokenBreakdowns([...draft.tokenMap.values()]);
  const durationMs = computeDraftDurationMs(draft, stepStats);
  return computeTurnRevision(draft, tokens, durationMs, targetId);
}

interface StepDraft {
  turnIndex: number;
  id: string;
  kind: ConversationStepKind;
  name: string;
  summary: string;
  status: ConversationStepStatus;
  exitCode: number | null;
  durationMs: number | null;
  timestamp: string | null;
  timestampMs: number | null;
  argsPreview: string | null;
  argsTruncated: boolean;
  argsCompacted: boolean;
  argsLines: number;
  argsContentHash: string;
  argsLocator: ContentLocator | null;
  outputPreview: string | null;
  outputTruncated: boolean;
  outputCompacted: boolean;
  outputPreviewLen: number;
  outputPreviewHash: string;
  outputLines: number;
  outputContentHash: string;
  outputLocator: ContentLocator | null;
  resultReceived: boolean;
}

interface TurnDraft {
  turnIndex: number;
  id: string;
  role: ConversationRole;
  timestamp: string | null;
  endTimestamp: string | null;
  model: string | null;
  text: string;
  textTruncated: boolean;
  textLength: number;
  textContentHash: string;
  textLocator: ContentLocator | null;
  tokenMap: Map<string, TokenBreakdown>;
  explicitDurationMs: number | null;
  steps: StepDraft[];
  lastTextMsgKey: string | null;
  byteStart: number;
  byteEnd: number;
  firstLineNumber: number;
  byteSpans: TurnByteSpan[];
  priorModel: string | null;
  priorSawResponseItemMessage: boolean;
}

function makeTurnDraft(
  turnIndex: number,
  role: ConversationRole,
  timestamp: string | null,
  priorModel: string | null = null,
  priorSawResponseItemMessage = false,
): TurnDraft {
  const safeTs = clampMeta(timestamp, MAX_TIMESTAMP_CHARS);
  return {
    turnIndex,
    id: sliceCharsSafe(`turn-${turnIndex}`, MAX_ID_CHARS),
    role,
    timestamp: safeTs,
    endTimestamp: safeTs,
    model: null,
    text: "",
    textTruncated: false,
    textLength: 0,
    textContentHash: "",
    textLocator: null,
    tokenMap: new Map(),
    explicitDurationMs: null,
    steps: [],
    lastTextMsgKey: null,
    byteStart: -1,
    byteEnd: -1,
    firstLineNumber: 0,
    byteSpans: [],
    priorModel,
    priorSawResponseItemMessage,
  };
}

function recordTurnByteSpan(
  turn: TurnDraft,
  byteOffset: number,
  byteLength: number,
  lineNumber: number,
  postCommit = false,
): void {
  if (byteOffset < 0 || byteLength < 0) return;
  const lineEnd = byteOffset + byteLength;
  if (turn.byteStart < 0 || byteOffset < turn.byteStart) turn.byteStart = byteOffset;
  if (lineEnd > turn.byteEnd) turn.byteEnd = lineEnd;
  if (turn.firstLineNumber <= 0 || (lineNumber > 0 && lineNumber < turn.firstLineNumber)) {
    turn.firstLineNumber = lineNumber;
  }
  const spans = turn.byteSpans;
  if (spans.length === 0) {
    spans.push({
      byteStart: byteOffset,
      byteEnd: lineEnd,
      firstLineNumber: lineNumber,
      ...(postCommit ? { postCommit: true } : {}),
    });
    return;
  }
  const last = spans[spans.length - 1];
  const lastPostCommit = Boolean(last.postCommit);
  if (
    byteOffset >= last.byteStart &&
    byteOffset - last.byteEnd <= SPAN_COALESCE_GAP_BYTES &&
    lastPostCommit === postCommit
  ) {
    if (lineEnd > last.byteEnd) last.byteEnd = lineEnd;
    return;
  }
  if (byteOffset > last.byteEnd) {
    spans.push({
      byteStart: byteOffset,
      byteEnd: lineEnd,
      firstLineNumber: lineNumber,
      ...(postCommit ? { postCommit: true } : {}),
    });
  } else {
    let merged = false;
    for (const s of spans) {
      if (
        Boolean(s.postCommit) === postCommit &&
        byteOffset <= s.byteEnd + SPAN_COALESCE_GAP_BYTES &&
        lineEnd + SPAN_COALESCE_GAP_BYTES >= s.byteStart
      ) {
        if (byteOffset < s.byteStart) {
          s.byteStart = byteOffset;
          if (lineNumber > 0) s.firstLineNumber = lineNumber;
        }
        if (lineEnd > s.byteEnd) s.byteEnd = lineEnd;
        merged = true;
        break;
      }
    }
    if (!merged) {
      spans.push({
        byteStart: byteOffset,
        byteEnd: lineEnd,
        firstLineNumber: lineNumber,
        ...(postCommit ? { postCommit: true } : {}),
      });
      spans.sort((a, b) => a.byteStart - b.byteStart);
    }
  }
  while (spans.length > MAX_TURN_BYTE_SPANS) {
    let bestIdx = 0;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i + 1 < spans.length; i += 1) {
      const gap = spans[i + 1].byteStart - spans[i].byteEnd;
      if (gap < bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    spans[bestIdx].byteEnd = Math.max(spans[bestIdx].byteEnd, spans[bestIdx + 1].byteEnd);
    if (!spans[bestIdx].postCommit || !spans[bestIdx + 1].postCommit) {
      delete spans[bestIdx].postCommit;
    }
    spans.splice(bestIdx + 1, 1);
  }
}

function makeStepDraft(
  turn: TurnDraft,
  kind: ConversationStepKind,
  name: string,
  summary: string,
  timestamp: string | null,
  status: ConversationStepStatus = "ok",
): StepDraft {
  const stepIndex = turn.steps.length;
  const safeName = clampMetaStr(name, MAX_STEP_NAME_CHARS, "Step");
  const safeTs = clampMeta(timestamp, MAX_TIMESTAMP_CHARS);
  const draft: StepDraft = {
    turnIndex: turn.turnIndex,
    id: sliceCharsSafe(`${turn.id}-step-${stepIndex}`, MAX_ID_CHARS),
    kind,
    name: safeName,
    summary: clip(summary || safeName, SUMMARY_MAX_CHARS),
    status,
    exitCode: null,
    durationMs: null,
    timestamp: safeTs,
    timestampMs: parseTimestampMs(safeTs),
    argsPreview: null,
    argsTruncated: false,
    argsCompacted: false,
    argsLines: 0,
    argsContentHash: "",
    argsLocator: null,
    outputPreview: null,
    outputTruncated: false,
    outputCompacted: false,
    outputPreviewLen: 0,
    outputPreviewHash: "",
    outputLines: 0,
    outputContentHash: "",
    outputLocator: null,
    resultReceived: false,
  };
  turn.steps.push(draft);
  return draft;
}

function setStepArgs(step: StepDraft, raw: string, locator: ContentLocator | null): void {
  if (!raw) return;
  const p = previewText(raw, MAX_STEP_PREVIEW_CHARS);
  const contentHash = sha256Hex16(raw);
  step.argsPreview = p.preview;
  step.argsTruncated = p.truncated;
  step.argsCompacted = false;
  step.argsLines = p.lines;
  step.argsContentHash = contentHash;
  step.argsLocator = locator ? { ...locator, expectedContentHash: contentHash } : null;
}

function setStepOutput(step: StepDraft, raw: string, locator: ContentLocator | null): void {
  if (!raw) return;
  const p = previewText(raw, MAX_STEP_PREVIEW_CHARS);
  const contentHash = sha256Hex16(raw);
  step.outputPreview = p.preview;
  step.outputTruncated = p.truncated;
  step.outputCompacted = false;
  step.outputPreviewLen = p.preview.length;
  step.outputPreviewHash = sha256Hex16(p.preview);
  step.outputLines = p.lines;
  step.outputContentHash = contentHash;
  step.outputLocator = locator ? { ...locator, expectedContentHash: contentHash } : null;
}

function setTurnText(turn: TurnDraft, raw: string, locator: ContentLocator | null): void {
  const p = previewText(raw, MAX_TURN_TEXT_CHARS);
  const contentHash = raw ? sha256Hex16(raw) : "";
  turn.text = p.preview;
  turn.textTruncated = p.truncated;
  turn.textLength = p.length;
  turn.textContentHash = contentHash;
  turn.textLocator = locator ? { ...locator, expectedContentHash: contentHash } : null;
}

function demoteTurnTextToCommentary(turn: TurnDraft, timestamp: string | null): void {
  if (!turn.text.trim()) return;
  const step = makeStepDraft(turn, "commentary", "Commentary", turn.text, timestamp ?? turn.endTimestamp ?? turn.timestamp);
  const p = previewText(turn.text, MAX_STEP_PREVIEW_CHARS);
  const contentHash = turn.textContentHash || sha256Hex16(turn.text);
  step.outputPreview = p.preview;
  step.outputTruncated = p.truncated || turn.textTruncated;
  step.outputCompacted = false;
  step.outputPreviewLen = p.preview.length;
  step.outputPreviewHash = sha256Hex16(p.preview);
  step.outputLines = p.lines;
  step.outputContentHash = contentHash;
  step.outputLocator = turn.textLocator ? { ...turn.textLocator, expectedContentHash: contentHash } : null;
  turn.text = "";
  turn.textTruncated = false;
  turn.textLength = 0;
  turn.textContentHash = "";
  turn.textLocator = null;
}

/**
 * Compacts heavy `argsPreview`/`outputPreview` strings on older steps inside a single huge retained/open turn
 * while preserving their disk line locators, content hashes, summaries, and the latest `keepTailSteps` full previews
 * (plus the first 6 inline steps when `keepTailSteps >= 16` so default `read()` pages hit 0 disk I/O).
 */
function compactTurnDraftSteps(draft: TurnDraft, keepTailSteps: number): number {
  const total = draft.steps.length;
  const keepTail = Math.max(0, keepTailSteps);
  if (total <= keepTail) return 0;
  const keepHead = keepTail >= 16 ? Math.min(6, total - keepTail) : 0;
  const compactEnd = Math.max(keepHead, total - keepTail);
  let compacted = 0;
  for (let i = keepHead; i < compactEnd; i += 1) {
    const step = draft.steps[i];
    let changed = false;
    if (!step.argsCompacted && step.argsPreview !== null && step.argsLocator !== null) {
      step.argsPreview = null;
      step.argsCompacted = true;
      changed = true;
    }
    if (!step.outputCompacted && step.outputPreview !== null && step.outputLocator !== null) {
      step.outputPreview = null;
      step.outputCompacted = true;
      changed = true;
    }
    if (changed) compacted += 1;
  }
  return compacted;
}

function recordCrossTurnEvent(
  events: CrossTurnCallEvent[],
  callId: string,
  ownerTurnIndex: number,
  byteOffset: number,
  byteLength: number,
): { byteOffset: number; byteEnd: number } | null {
  if (!callId || byteOffset < 0 || byteLength <= 0) return null;
  let evictedSpan: { byteOffset: number; byteEnd: number } | null = null;
  if (events.length >= MAX_CROSS_TURN_EVENTS) {
    const evicted = events.shift();
    if (evicted) evictedSpan = { byteOffset: evicted.byteOffset, byteEnd: evicted.byteEnd };
  }
  events.push({ callId, ownerTurnIndex, byteOffset, byteEnd: byteOffset + byteLength });
  return evictedSpan;
}

function recordCrossTurnStepEvent(
  events: CrossTurnStepEvent[],
  stepIndex: number,
  ownerTurnIndex: number,
  byteOffset: number,
  byteLength: number,
): { byteOffset: number; byteEnd: number } | null {
  if (stepIndex < 0 || byteOffset < 0 || byteLength <= 0) return null;
  let evictedSpan: { byteOffset: number; byteEnd: number } | null = null;
  if (events.length >= MAX_CROSS_TURN_EVENTS) {
    const evicted = events.shift();
    if (evicted) evictedSpan = { byteOffset: evicted.byteOffset, byteEnd: evicted.byteEnd };
  }
  events.push({ stepIndex, ownerTurnIndex, byteOffset, byteEnd: byteOffset + byteLength });
  return evictedSpan;
}

function eventOverlapsSpans(byteOffset: number, byteEnd: number, spans: readonly TurnByteSpan[]): boolean {
  for (const s of spans) {
    if (byteOffset >= s.byteStart && byteEnd <= s.byteEnd) return true;
  }
  return false;
}

function collectIgnoredCrossTurnCallIds(
  events: readonly CrossTurnCallEvent[],
  turnIndex: number,
  byteSpans: readonly TurnByteSpan[],
  minEvictedByteStart: number,
  maxEvictedByteEnd: number,
): { ids?: string[]; overflow: boolean } {
  if (byteSpans.length === 0) return { overflow: false };
  let overflow =
    maxEvictedByteEnd > minEvictedByteStart &&
    byteSpans.some((s) => s.byteStart < maxEvictedByteEnd && s.byteEnd > minEvictedByteStart);
  if (events.length === 0) return { overflow };
  let result: string[] | undefined;
  let seen: Set<string> | undefined;
  for (const ev of events) {
    if (ev.ownerTurnIndex >= turnIndex) continue;
    if (!eventOverlapsSpans(ev.byteOffset, ev.byteEnd, byteSpans)) continue;
    if (!result || !seen) {
      result = [];
      seen = new Set();
    }
    if (seen.has(ev.callId)) continue;
    if (result.length < MAX_IGNORED_CALL_IDS_PER_TURN) {
      seen.add(ev.callId);
      result.push(ev.callId);
    } else {
      overflow = true;
    }
  }
  return { ids: result, overflow };
}

function collectIgnoredCrossTurnStepIndices(
  events: readonly CrossTurnStepEvent[],
  turnIndex: number,
  byteSpans: readonly TurnByteSpan[],
  minEvictedByteStart: number,
  maxEvictedByteEnd: number,
): { ids?: number[]; overflow: boolean } {
  if (byteSpans.length === 0) return { overflow: false };
  let overflow =
    maxEvictedByteEnd > minEvictedByteStart &&
    byteSpans.some((s) => s.byteStart < maxEvictedByteEnd && s.byteEnd > minEvictedByteStart);
  if (events.length === 0) return { overflow };
  let result: number[] | undefined;
  let seen: Set<number> | undefined;
  for (const ev of events) {
    if (ev.ownerTurnIndex >= turnIndex) continue;
    if (!eventOverlapsSpans(ev.byteOffset, ev.byteEnd, byteSpans)) continue;
    if (!result || !seen) {
      result = [];
      seen = new Set();
    }
    if (seen.has(ev.stepIndex)) continue;
    if (result.length < MAX_IGNORED_CALL_IDS_PER_TURN) {
      seen.add(ev.stepIndex);
      result.push(ev.stepIndex);
    } else {
      overflow = true;
    }
  }
  return { ids: result, overflow };
}

function pruneCrossTurnCallEvents<T extends { byteOffset: number }>(
  events: T[],
  committedDrafts: readonly (TurnDraft | null)[],
  compactedCount: number,
  openTurn: TurnDraft | null,
): void {
  if (events.length === 0) return;
  let minActiveByteStart = Number.POSITIVE_INFINITY;
  for (let i = compactedCount; i < committedDrafts.length; i += 1) {
    const d = committedDrafts[i];
    if (d && d.byteStart >= 0 && d.byteStart < minActiveByteStart) {
      minActiveByteStart = d.byteStart;
    }
  }
  if (openTurn && openTurn.byteStart >= 0 && openTurn.byteStart < minActiveByteStart) {
    minActiveByteStart = openTurn.byteStart;
  }
  if (!Number.isFinite(minActiveByteStart)) {
    events.length = 0;
    return;
  }
  let write = 0;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].byteOffset >= minActiveByteStart) {
      events[write] = events[i];
      write += 1;
    }
  }
  events.length = write;
}

function touchTimestamp(turn: TurnDraft, ts: string | null): void {
  const safeTs = clampMeta(ts, MAX_TIMESTAMP_CHARS);
  if (!safeTs) return;
  if (!turn.timestamp) turn.timestamp = safeTs;
  if (!turn.endTimestamp || safeTs > turn.endTimestamp) turn.endTimestamp = safeTs;
}

function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function clampStringToJsonBytes(value: string, maxJsonBytes: number): { value: string; truncated: boolean } {
  const safeMax = Math.max(2, maxJsonBytes);
  if (jsonUtf8Bytes(value) <= safeMax) return { value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = sliceCharsSafe(value, mid);
    if (jsonUtf8Bytes(candidate) <= safeMax) low = mid;
    else high = mid - 1;
  }
  return { value: sliceCharsSafe(value, low), truncated: true };
}

function clampStepToWireBudget(step: ConversationStep, maxBytes: number): ConversationStep {
  if (jsonUtf8Bytes(step) <= maxBytes) return step;
  const fitted: ConversationStep = {
    ...step,
    id: sliceCharsSafe(step.id, MAX_ID_CHARS),
    name: sliceCharsSafe(step.name, MAX_STEP_NAME_CHARS),
    timestamp: clampMeta(step.timestamp, MAX_TIMESTAMP_CHARS),
  };
  if (jsonUtf8Bytes(fitted) <= maxBytes) return fitted;

  if (fitted.outputPreview !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutOutput = jsonUtf8Bytes({ ...fitted, outputPreview: "", outputTruncated: true });
    const allow = Math.max(2, maxBytes - baseWithoutOutput + 2);
    const clamped = clampStringToJsonBytes(fitted.outputPreview, allow);
    fitted.outputPreview = clamped.value;
    fitted.outputTruncated = true;
  }
  if (fitted.argsPreview !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutArgs = jsonUtf8Bytes({ ...fitted, argsPreview: "", argsTruncated: true });
    const allow = Math.max(2, maxBytes - baseWithoutArgs + 2);
    const clamped = clampStringToJsonBytes(fitted.argsPreview, allow);
    fitted.argsPreview = clamped.value;
    fitted.argsTruncated = true;
  }
  if (jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutSummary = jsonUtf8Bytes({ ...fitted, summary: "" });
    const allow = Math.max(2, maxBytes - baseWithoutSummary + 2);
    fitted.summary = clampStringToJsonBytes(fitted.summary, allow).value;
  }
  if (jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutName = jsonUtf8Bytes({ ...fitted, name: "" });
    const allow = Math.max(2, maxBytes - baseWithoutName + 2);
    fitted.name = clampStringToJsonBytes(fitted.name, allow).value;
  }
  if (fitted.timestamp !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutTs = jsonUtf8Bytes({ ...fitted, timestamp: "" });
    const allow = Math.max(2, maxBytes - baseWithoutTs + 2);
    const clamped = clampStringToJsonBytes(fitted.timestamp, allow).value;
    fitted.timestamp = clamped || null;
  }
  if (jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutId = jsonUtf8Bytes({ ...fitted, id: "" });
    const allow = Math.max(2, maxBytes - baseWithoutId + 2);
    fitted.id = clampStringToJsonBytes(fitted.id, allow).value;
  }
  return fitted;
}

function clampTurnHeaderToWireBudget(turn: ConversationTurn, maxBytes: number): ConversationTurn {
  if (jsonUtf8Bytes(turn) <= maxBytes) return turn;
  const fitted: ConversationTurn = {
    ...turn,
    id: sliceCharsSafe(turn.id, MAX_ID_CHARS),
    model: clampMeta(turn.model, MAX_MODEL_CHARS),
    timestamp: clampMeta(turn.timestamp, MAX_TIMESTAMP_CHARS),
    endTimestamp: clampMeta(turn.endTimestamp, MAX_TIMESTAMP_CHARS),
    steps: [],
    stepsTruncated: turn.totalStepCount > 0,
  };
  if (jsonUtf8Bytes(fitted) <= maxBytes) return fitted;

  const baseWithoutText = jsonUtf8Bytes({ ...fitted, text: "", textTruncated: true });
  const allowText = Math.max(2, maxBytes - baseWithoutText + 2);
  const clampedText = clampStringToJsonBytes(fitted.text, allowText);
  fitted.text = clampedText.value;
  fitted.textTruncated = true;

  if (fitted.model !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutModel = jsonUtf8Bytes({ ...fitted, model: "" });
    const allow = Math.max(2, maxBytes - baseWithoutModel + 2);
    const clamped = clampStringToJsonBytes(fitted.model, allow).value;
    fitted.model = clamped || null;
  }
  if (fitted.timestamp !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutTs = jsonUtf8Bytes({ ...fitted, timestamp: "" });
    const allow = Math.max(2, maxBytes - baseWithoutTs + 2);
    const clamped = clampStringToJsonBytes(fitted.timestamp, allow).value;
    fitted.timestamp = clamped || null;
  }
  if (fitted.endTimestamp !== null && jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutEndTs = jsonUtf8Bytes({ ...fitted, endTimestamp: "" });
    const allow = Math.max(2, maxBytes - baseWithoutEndTs + 2);
    const clamped = clampStringToJsonBytes(fitted.endTimestamp, allow).value;
    fitted.endTimestamp = clamped || null;
  }
  if (jsonUtf8Bytes(fitted) > maxBytes) {
    const baseWithoutId = jsonUtf8Bytes({ ...fitted, id: "" });
    const allow = Math.max(2, maxBytes - baseWithoutId + 2);
    fitted.id = clampStringToJsonBytes(fitted.id, allow).value;
  }
  return fitted;
}

function estimateStepMemoryBytes(step: ConversationStep): number {
  return (
    260 +
    step.id.length * 2 +
    step.kind.length * 2 +
    step.name.length * 2 +
    step.summary.length * 2 +
    step.status.length * 2 +
    (step.timestamp?.length ?? 0) * 2 +
    (step.argsPreview?.length ?? 0) * 2 +
    (step.outputPreview?.length ?? 0) * 2
  );
}

function estimateTurnMemoryBytes(turn: ConversationTurn): number {
  let total =
    320 +
    turn.id.length * 2 +
    turn.turnRevision.length * 2 +
    turn.role.length * 2 +
    (turn.timestamp?.length ?? 0) * 2 +
    (turn.endTimestamp?.length ?? 0) * 2 +
    (turn.model?.length ?? 0) * 2 +
    turn.text.length * 2;
  for (const step of turn.steps) total += estimateStepMemoryBytes(step);
  return total;
}

function estimateCompactedMetaBytes(meta: CompactedTurnMeta): number {
  let bytes =
    180 +
    meta.id.length * 2 +
    meta.turnRevision.length * 2 +
    meta.role.length * 2 +
    (meta.timestamp?.length ?? 0) * 2 +
    (meta.endTimestamp?.length ?? 0) * 2 +
    (meta.model?.length ?? 0) * 2 +
    (meta.priorModel?.length ?? 0) * 2 +
    meta.byteSpans.length * 48;
  if (meta.ignoredCrossTurnCallIds) {
    for (const cid of meta.ignoredCrossTurnCallIds) {
      bytes += 32 + cid.length * 2;
    }
  }
  if (meta.ignoredCrossTurnStepIndices) {
    bytes += meta.ignoredCrossTurnStepIndices.length * 16 + 32;
  }
  return bytes;
}

function finalizeSingleTurn(draft: TurnDraft): {
  turn: ConversationTurn;
  locators: Array<[string, ContentLocator]>;
  bytes: number;
  compactedStepMask: Uint8Array | null;
  compactedStepCount: number;
} {
  const locators: Array<[string, ContentLocator]> = [];
  if (draft.textTruncated && draft.textLocator) {
    locators.push([locatorKey(draft.id, undefined, "text"), draft.textLocator]);
  }
  let compactedStepMask: Uint8Array | null = null;
  let compactedStepCount = 0;
  const steps: ConversationStep[] = draft.steps.map((s, stepIndex) => {
    let bit = 0;
    if (s.argsCompacted && s.argsLocator) bit |= COMPACTED_ARGS_BIT;
    if (s.outputCompacted && s.outputLocator) bit |= COMPACTED_OUTPUT_BIT;
    if (bit !== 0) {
      if (!compactedStepMask) compactedStepMask = new Uint8Array(draft.steps.length);
      compactedStepMask[stepIndex] = bit;
      compactedStepCount += 1;
    }
    if (s.argsLocator && (s.argsTruncated || s.argsCompacted)) {
      locators.push([locatorKey(draft.id, s.id, "args"), s.argsLocator]);
    }
    if (s.outputLocator && (s.outputTruncated || s.outputCompacted)) {
      locators.push([locatorKey(draft.id, s.id, "output"), s.outputLocator]);
    }
    return {
      id: s.id,
      index: stepIndex,
      kind: s.kind,
      name: s.name,
      summary: s.summary,
      status: s.status,
      exitCode: s.exitCode,
      durationMs: s.durationMs,
      timestamp: s.timestamp,
      argsPreview: s.argsPreview,
      argsTruncated: s.argsTruncated,
      argsLines: s.argsLines,
      outputPreview: s.outputPreview,
      outputTruncated: s.outputTruncated,
      outputLines: s.outputLines,
    };
  });
  const stepStats = computeStepStats(steps);
  const tokens = sumTokenBreakdowns([...draft.tokenMap.values()]);
  const durationMs = computeDraftDurationMs(draft, stepStats);
  const turn: ConversationTurn = {
    id: draft.id,
    index: draft.turnIndex,
    turnIndex: draft.turnIndex,
    turnRevision: computeTurnRevision(draft, tokens, durationMs),
    role: draft.role,
    timestamp: draft.timestamp,
    endTimestamp: draft.endTimestamp,
    model: draft.model,
    text: draft.text,
    textTruncated: draft.textTruncated,
    textLength: draft.textLength,
    tokens,
    durationMs,
    steps,
    totalStepCount: steps.length,
    stepsTruncated: false,
    stepStats,
  };
  return {
    turn,
    locators,
    bytes: estimateTurnMemoryBytes(turn) + draft.tokenMap.size * 128,
    compactedStepMask,
    compactedStepCount,
  };
}

/**
 * Incremental turn finalizer that caches finalized turns, cumulative `chainHashes`, locator keys
 * per turn, and running totals/bytes so append-only updates re-finalize ONLY dirty/newly added
 * turns in O(dirty). Supports in-place compaction of older turns into lightweight `compactedMeta`
 * entries (~220 B/turn), step-preview compaction inside huge open/retained turns, and O(1) trailing-line overlays.
 */
class IncrementalFinalizer {
  finalizedTurns: Array<ConversationTurn | null> = [];
  compactedMeta: Array<CompactedTurnMeta | null> = [];
  compactedStepMasks = new Map<number, Uint8Array>();
  chainHashes: string[] = [];
  locatorMap = new Map<string, ContentLocator>();
  compactedCount = 0;
  private readonly compactedStepCounts = new Map<number, number>();
  private readonly locatorKeysByTurn = new Map<number, string[]>();
  private readonly turnBytesByIndex: number[] = [];
  private totalSteps = 0;
  private totalCommands = 0;
  private totalErrors = 0;
  private totalCompactedSteps = 0;
  private fullTurnsBytes = 0;
  private compactedMetaBytes = 0;

  /**
   * Copy-on-write container detach called before mutating when an async reader holds an earlier
   * `ParsedConversation` snapshot across `await`, ensuring old snapshots never see newer locators/turns.
   */
  detachForMutation(): void {
    this.finalizedTurns = this.finalizedTurns.slice();
    this.compactedMeta = this.compactedMeta.slice();
    this.compactedStepMasks = new Map(this.compactedStepMasks);
    this.chainHashes = this.chainHashes.slice();
    this.locatorMap = new Map(this.locatorMap);
  }

  syncDirty(
    committed: readonly (TurnDraft | null)[],
    openTurn: TurnDraft | null,
    dirtyIndices: ReadonlySet<number>,
  ): void {
    const totalCount = committed.length + (openTurn ? 1 : 0);
    // Shrink if open turn disappeared (never shrinks below compactedCount).
    while (this.finalizedTurns.length > totalCount && this.finalizedTurns.length > this.compactedCount) {
      const idx = this.finalizedTurns.length - 1;
      const removed = this.finalizedTurns.pop();
      this.compactedMeta.pop();
      const removedBytes = this.turnBytesByIndex.pop() ?? 0;
      if (removed) {
        this.totalSteps -= removed.stepStats.totalSteps;
        this.totalCommands -= removed.stepStats.commandCount;
        this.totalErrors -= removed.stepStats.errorCount;
        this.fullTurnsBytes = Math.max(0, this.fullTurnsBytes - removedBytes);
        const prevCompactedSteps = this.compactedStepCounts.get(removed.turnIndex) ?? 0;
        if (prevCompactedSteps > 0) {
          this.totalCompactedSteps = Math.max(0, this.totalCompactedSteps - prevCompactedSteps);
          this.compactedStepCounts.delete(removed.turnIndex);
        }
        this.compactedStepMasks.delete(removed.turnIndex);
      }
      const keys = this.locatorKeysByTurn.get(idx);
      if (keys) {
        for (const k of keys) this.locatorMap.delete(k);
        this.locatorKeysByTurn.delete(idx);
      }
    }
    if (this.chainHashes.length > totalCount) {
      this.chainHashes.length = totalCount;
    }

    const toUpdate = new Set<number>();
    for (const idx of dirtyIndices) {
      if (idx >= this.compactedCount && idx < totalCount) toUpdate.add(idx);
    }
    for (let i = Math.max(this.compactedCount, this.finalizedTurns.length); i < totalCount; i += 1) {
      toUpdate.add(i);
    }

    let minChainDirty = totalCount;
    const sorted = [...toUpdate].sort((a, b) => a - b);
    for (const idx of sorted) {
      const draft = idx < committed.length ? committed[idx] : openTurn;
      if (!draft) continue;
      const prev = this.finalizedTurns[idx];
      if (prev) {
        this.totalSteps -= prev.stepStats.totalSteps;
        this.totalCommands -= prev.stepStats.commandCount;
        this.totalErrors -= prev.stepStats.errorCount;
        this.fullTurnsBytes = Math.max(0, this.fullTurnsBytes - (this.turnBytesByIndex[idx] ?? 0));
        const prevCompactedSteps = this.compactedStepCounts.get(prev.turnIndex) ?? 0;
        if (prevCompactedSteps > 0) {
          this.totalCompactedSteps = Math.max(0, this.totalCompactedSteps - prevCompactedSteps);
          this.compactedStepCounts.delete(prev.turnIndex);
        }
        this.compactedStepMasks.delete(prev.turnIndex);
        const oldKeys = this.locatorKeysByTurn.get(idx);
        if (oldKeys) {
          for (const k of oldKeys) this.locatorMap.delete(k);
        }
      }
      const { turn, locators, bytes, compactedStepMask, compactedStepCount } = finalizeSingleTurn(draft);
      if (!prev || prev.turnRevision !== turn.turnRevision || idx >= this.chainHashes.length) {
        if (idx < minChainDirty) minChainDirty = idx;
      }
      this.finalizedTurns[idx] = turn;
      this.compactedMeta[idx] = null;
      this.turnBytesByIndex[idx] = bytes;
      this.totalSteps += turn.stepStats.totalSteps;
      this.totalCommands += turn.stepStats.commandCount;
      this.totalErrors += turn.stepStats.errorCount;
      this.fullTurnsBytes += bytes;
      if (compactedStepMask && compactedStepCount > 0) {
        this.compactedStepMasks.set(turn.turnIndex, compactedStepMask);
        this.compactedStepCounts.set(turn.turnIndex, compactedStepCount);
        this.totalCompactedSteps += compactedStepCount;
      }
      const newKeys: string[] = [];
      for (const [k, loc] of locators) {
        this.locatorMap.set(k, loc);
        newKeys.push(k);
      }
      if (newKeys.length > 0) this.locatorKeysByTurn.set(idx, newKeys);
      else this.locatorKeysByTurn.delete(idx);
    }

    const chainStart = Math.max(this.compactedCount, Math.min(minChainDirty, this.chainHashes.length));
    for (let i = chainStart; i < totalCount; i += 1) {
      const prevHash = i > 0 ? this.chainHashes[i - 1] : "";
      const turn = this.finalizedTurns[i];
      if (turn) {
        this.chainHashes[i] = computeTurnChainHash(prevHash, turn.turnIndex, turn.turnRevision);
      }
    }
  }

  /**
   * Compacts turns `[compactedCount, targetCount)` into lightweight `CompactedTurnMeta` entries,
   * dropping their heavy preview strings & disk locators from RAM while preserving totals and `chainHashes`.
   */
  compactUpTo(
    targetCount: number,
    getDraftSpan: (idx: number) => {
      byteStart: number;
      byteEnd: number;
      firstLineNumber: number;
      byteSpans: readonly TurnByteSpan[];
      priorModel: string | null;
      priorSawResponseItemMessage: boolean;
      ignoredCrossTurnCallIds?: readonly string[];
      ignoredCrossTurnStepIndices?: readonly number[];
      ignoredCrossTurnOverflow?: boolean;
    } | null,
  ): number {
    const limit = Math.min(targetCount, this.finalizedTurns.length);
    if (limit <= this.compactedCount) return 0;
    let compacted = 0;
    for (let i = this.compactedCount; i < limit; i += 1) {
      const turn = this.finalizedTurns[i];
      if (!turn) continue;
      const span = getDraftSpan(i);
      const hasTools = turn.steps.some((s) => s.kind === "tool" || s.kind === "command" || s.kind === "file_change");
      const hasErrors = turn.stepStats.errorCount > 0 || turn.steps.some((s) => s.status === "error" || s.kind === "error");
      const hasErrorsNoThinking = turn.steps.some(
        (s) => s.kind !== "thinking" && (s.status === "error" || s.kind === "error"),
      );
      const meta: CompactedTurnMeta = {
        turnIndex: turn.turnIndex,
        id: turn.id,
        turnRevision: turn.turnRevision,
        role: turn.role,
        timestamp: turn.timestamp,
        endTimestamp: turn.endTimestamp,
        model: turn.model,
        durationMs: turn.durationMs,
        tokens: turn.tokens,
        totalStepCount: turn.totalStepCount,
        stepStats: turn.stepStats,
        hasTools,
        hasErrors,
        hasErrorsNoThinking,
        byteStart: span?.byteStart ?? -1,
        byteEnd: span?.byteEnd ?? -1,
        firstLineNumber: span?.firstLineNumber ?? 0,
        byteSpans: span?.byteSpans ?? [],
        priorModel: span?.priorModel ?? null,
        priorSawResponseItemMessage: span?.priorSawResponseItemMessage ?? false,
        ...(span?.ignoredCrossTurnCallIds && span.ignoredCrossTurnCallIds.length > 0
          ? { ignoredCrossTurnCallIds: span.ignoredCrossTurnCallIds }
          : {}),
        ...(span?.ignoredCrossTurnStepIndices && span.ignoredCrossTurnStepIndices.length > 0
          ? { ignoredCrossTurnStepIndices: span.ignoredCrossTurnStepIndices }
          : {}),
        ...(span?.ignoredCrossTurnOverflow ? { ignoredCrossTurnOverflow: true } : {}),
      };
      const oldBytes = this.turnBytesByIndex[i] ?? 0;
      const metaBytes = estimateCompactedMetaBytes(meta);
      this.fullTurnsBytes = Math.max(0, this.fullTurnsBytes - oldBytes);
      this.compactedMetaBytes += metaBytes;
      this.turnBytesByIndex[i] = metaBytes;
      this.finalizedTurns[i] = null;
      this.compactedMeta[i] = meta;
      const prevCompactedSteps = this.compactedStepCounts.get(turn.turnIndex) ?? 0;
      if (prevCompactedSteps > 0) {
        this.totalCompactedSteps = Math.max(0, this.totalCompactedSteps - prevCompactedSteps);
        this.compactedStepCounts.delete(turn.turnIndex);
      }
      this.compactedStepMasks.delete(turn.turnIndex);
      const oldKeys = this.locatorKeysByTurn.get(i);
      if (oldKeys) {
        for (const k of oldKeys) this.locatorMap.delete(k);
        this.locatorKeysByTurn.delete(i);
      }
      compacted += 1;
    }
    this.compactedCount = limit;
    return compacted;
  }

  buildSnapshot(
    sourceFile: ConversationSourceFile,
    revision: string,
    generation: string,
    knownPrefixRevisions: ReadonlySet<string>,
    extraStateBytes = 0,
    overlay?: {
      totalCount: number;
      replacedTurns: Map<number, TurnDraft>;
    },
  ): { parsed: ParsedConversation; estimatedBytes: number } {
    let stepMaskBytes = 0;
    for (const mask of this.compactedStepMasks.values()) stepMaskBytes += mask.byteLength + 64;
    const baseOverhead =
      this.locatorMap.size * 220 +
      this.locatorKeysByTurn.size * 96 +
      this.turnBytesByIndex.length * 8 +
      this.chainHashes.length * 48 +
      stepMaskBytes +
      extraStateBytes +
      1024;

    if (!overlay) {
      return {
        parsed: {
          revision,
          generation,
          baseTurns: this.finalizedTurns,
          compactedCount: this.compactedCount,
          baseCompactedMeta: this.compactedMeta,
          baseCompactedStepMasks: this.compactedStepMasks,
          compactedStepMaskOverrides: null,
          compactedStepCount: this.totalCompactedSteps,
          turnCount: this.finalizedTurns.length,
          turnOverrides: null,
          baseChainHashes: this.chainHashes,
          chainHashOverrides: null,
          baseLocators: this.locatorMap,
          locatorOverrides: null,
          sourceFile,
          totalSteps: this.totalSteps,
          totalCommands: this.totalCommands,
          totalErrors: this.totalErrors,
          knownPrefixRevisions,
          hydrationSource: null,
          sourceKey: null,
          activeReaders: 0,
        },
        // Uncompacted turns exist in both drafts and finalizedTurns (* 2); compacted turns exist once as lightweight meta.
        estimatedBytes: this.fullTurnsBytes * 2 + this.compactedMetaBytes + baseOverhead,
      };
    }

    // Strictly O(1) overlay for rare unterminated trailing line: zero copying of finalizedTurns or locatorMap!
    const turnOverrides = new Map<number, ConversationTurn>();
    const locatorOverrides = new Map<string, ContentLocator | null>();
    const compactedStepMaskOverrides = new Map<number, Uint8Array | null>();
    let totalSteps = this.totalSteps;
    let totalCommands = this.totalCommands;
    let totalErrors = this.totalErrors;
    let totalCompactedSteps = this.totalCompactedSteps;
    let fullBytes = this.fullTurnsBytes;
    let minOverlayIdx = overlay.totalCount;

    for (let i = Math.max(this.compactedCount, overlay.totalCount); i < this.finalizedTurns.length; i += 1) {
      const removed = this.finalizedTurns[i];
      if (!removed) continue;
      totalSteps -= removed.stepStats.totalSteps;
      totalCommands -= removed.stepStats.commandCount;
      totalErrors -= removed.stepStats.errorCount;
      fullBytes -= this.turnBytesByIndex[i] ?? 0;
      const prevCompacted = this.compactedStepCounts.get(removed.turnIndex) ?? 0;
      if (prevCompacted > 0) {
        totalCompactedSteps = Math.max(0, totalCompactedSteps - prevCompacted);
        compactedStepMaskOverrides.set(removed.turnIndex, null);
      }
      const oldKeys = this.locatorKeysByTurn.get(i);
      if (oldKeys) {
        for (const k of oldKeys) locatorOverrides.set(k, null);
      }
    }

    for (const [idx, draft] of overlay.replacedTurns) {
      if (idx < this.compactedCount || idx >= overlay.totalCount) continue;
      if (idx < minOverlayIdx) minOverlayIdx = idx;
      const prev = idx < this.finalizedTurns.length ? this.finalizedTurns[idx] : null;
      if (prev) {
        totalSteps -= prev.stepStats.totalSteps;
        totalCommands -= prev.stepStats.commandCount;
        totalErrors -= prev.stepStats.errorCount;
        fullBytes -= this.turnBytesByIndex[idx] ?? 0;
        const prevCompacted = this.compactedStepCounts.get(prev.turnIndex) ?? 0;
        if (prevCompacted > 0) {
          totalCompactedSteps = Math.max(0, totalCompactedSteps - prevCompacted);
        }
        const oldKeys = this.locatorKeysByTurn.get(idx);
        if (oldKeys) {
          for (const k of oldKeys) locatorOverrides.set(k, null);
        }
      }
      const fin = finalizeSingleTurn(draft);
      turnOverrides.set(idx, fin.turn);
      totalSteps += fin.turn.stepStats.totalSteps;
      totalCommands += fin.turn.stepStats.commandCount;
      totalErrors += fin.turn.stepStats.errorCount;
      totalCompactedSteps += fin.compactedStepCount;
      if (fin.compactedStepMask) {
        compactedStepMaskOverrides.set(fin.turn.turnIndex, fin.compactedStepMask);
      } else if (prev && this.compactedStepMasks.has(prev.turnIndex)) {
        compactedStepMaskOverrides.set(prev.turnIndex, null);
      }
      fullBytes += fin.bytes;
      for (const [k, loc] of fin.locators) locatorOverrides.set(k, loc);
    }

    const chainHashOverrides = new Map<number, string>();
    const chainOverlayStart = Math.max(this.compactedCount, Math.min(minOverlayIdx, this.chainHashes.length));
    for (let i = chainOverlayStart; i < overlay.totalCount; i += 1) {
      const prevHash = i > 0 ? (chainHashOverrides.get(i - 1) ?? this.chainHashes[i - 1] ?? "") : "";
      const turn = turnOverrides.get(i) ?? this.finalizedTurns[i];
      if (turn) {
        chainHashOverrides.set(i, computeTurnChainHash(prevHash, turn.turnIndex, turn.turnRevision));
      }
    }

    return {
      parsed: {
        revision,
        generation,
        baseTurns: this.finalizedTurns,
        compactedCount: this.compactedCount,
        baseCompactedMeta: this.compactedMeta,
        baseCompactedStepMasks: this.compactedStepMasks,
        compactedStepMaskOverrides: compactedStepMaskOverrides.size > 0 ? compactedStepMaskOverrides : null,
        compactedStepCount: totalCompactedSteps,
        turnCount: overlay.totalCount,
        turnOverrides,
        baseChainHashes: this.chainHashes,
        chainHashOverrides,
        baseLocators: this.locatorMap,
        locatorOverrides,
        sourceFile,
        totalSteps,
        totalCommands,
        totalErrors,
        knownPrefixRevisions,
        hydrationSource: null,
        sourceKey: null,
        activeReaders: 0,
      },
      estimatedBytes:
        Math.max(0, fullBytes) * 2 +
        this.compactedMetaBytes +
        baseOverhead +
        locatorOverrides.size * 220 +
        chainHashOverrides.size * 64,
    };
  }
}

async function readExactSlice(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

interface ParsedLineCache {
  entries: Map<string, { rec: JsonRecord; bytes: number }>;
  totalBytes: number;
}

function createParsedLineCache(): ParsedLineCache {
  return { entries: new Map(), totalBytes: 0 };
}

async function readLocatorTextFromHandle(
  handle: FileHandle,
  fileSize: number,
  locator: ContentLocator,
  lineCache?: ParsedLineCache,
  onDiskRead?: () => void,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const parts: string[] = [];
  for (const slice of locator.slices) {
    if (slice.byteLength <= 0 || slice.byteLength > MAX_LINE_PARSE_BYTES) continue;
    if (slice.byteOffset + slice.byteLength > fileSize) return { ok: false };
    const cacheKey = lineCache ? `${slice.byteOffset}:${slice.byteLength}` : "";
    let recObj: JsonRecord | null = null;
    if (lineCache) {
      const hit = lineCache.entries.get(cacheKey);
      if (hit) {
        lineCache.entries.delete(cacheKey);
        lineCache.entries.set(cacheKey, hit);
        recObj = hit.rec;
      }
    }
    if (!recObj) {
      const buf = await readExactSlice(handle, slice.byteOffset, slice.byteLength);
      onDiskRead?.();
      if (buf.length <= 0) continue;
      try {
        const rec: unknown = JSON.parse(buf.toString("utf8"));
        if (rec && typeof rec === "object" && !Array.isArray(rec)) {
          recObj = rec as JsonRecord;
          if (lineCache && slice.byteLength <= MAX_HYDRATE_LINE_CACHE_BYTES) {
            while (
              lineCache.entries.size > 0 &&
              (lineCache.entries.size >= MAX_HYDRATE_LINE_CACHE_ENTRIES ||
                lineCache.totalBytes + slice.byteLength > MAX_HYDRATE_LINE_CACHE_BYTES)
            ) {
              const oldestKey = lineCache.entries.keys().next().value;
              if (oldestKey === undefined) break;
              const evicted = lineCache.entries.get(oldestKey);
              lineCache.entries.delete(oldestKey);
              if (evicted) lineCache.totalBytes = Math.max(0, lineCache.totalBytes - evicted.bytes);
            }
            lineCache.entries.set(cacheKey, { rec: recObj, bytes: slice.byteLength });
            lineCache.totalBytes += slice.byteLength;
          }
        }
      } catch {
        return { ok: false };
      }
    }
    if (recObj) {
      const extracted = slice.extract(recObj);
      if (extracted) parts.push(extracted);
    }
  }
  return { ok: true, text: parts.join(locator.separator) };
}

/**
 * Cryptographically verifies the exact committed prefix `[0, prefixLen)` via streaming native SHA-256
 * over a single reusable 64 KiB `Buffer` so warm appends can NEVER diverge from a cold read.
 */
async function verifyExactPrefixHash(
  handle: FileHandle,
  fileSize: number,
  prefixLen: number,
  expectedDigestHex: string,
  chunkBuf: Buffer,
): Promise<boolean> {
  if (fileSize < prefixLen) return false;
  const hash = createHash("sha256");
  let pos = 0;
  while (pos < prefixLen) {
    const toRead = Math.min(chunkBuf.length, prefixLen - pos);
    const { bytesRead } = await handle.read(chunkBuf, 0, toRead, pos);
    if (bytesRead <= 0) return false;
    hash.update(chunkBuf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest("hex") === expectedDigestHex;
}

/**
 * Computes up to 6 evenly spaced 4 KiB checkpoint offsets covering `[0, prefixLen)`:
 * head 4 KiB + 4 evenly spaced interior 4 KiB windows + tail 4 KiB (<= 24 KiB total I/O).
 */
function computeCheckpointOffsets(prefixLen: number, windowBytes = MULTI_CHECKPOINT_WINDOW_BYTES): number[] {
  if (prefixLen <= 0) return [];
  if (prefixLen <= windowBytes) return [0];
  const tailOffset = prefixLen - windowBytes;
  const raw = [
    0,
    Math.floor((tailOffset * 1) / 5),
    Math.floor((tailOffset * 2) / 5),
    Math.floor((tailOffset * 3) / 5),
    Math.floor((tailOffset * 4) / 5),
    tailOffset,
  ];
  const unique: number[] = [];
  for (const offset of raw) {
    if (unique.length === 0 || unique[unique.length - 1] !== offset) unique.push(offset);
  }
  return unique;
}

async function captureMultiPointCheckpoints(handle: FileHandle, prefixLen: number): Promise<MultiPointCheckpoints> {
  const offsets = computeCheckpointOffsets(prefixLen);
  const points: Array<{ offset: number; length: number; digestHex: string }> = [];
  for (const offset of offsets) {
    const length = Math.min(MULTI_CHECKPOINT_WINDOW_BYTES, prefixLen - offset);
    if (length <= 0) continue;
    const sample = await readExactSlice(handle, offset, length);
    points.push({
      offset,
      length: sample.length,
      digestHex: createHash("sha256").update(sample).digest("hex"),
    });
  }
  return { prefixLen, points };
}

async function verifyMultiPointCheckpoints(
  handle: FileHandle,
  fileSize: number,
  expected: MultiPointCheckpoints,
): Promise<boolean> {
  if (fileSize < expected.prefixLen || expected.points.length === 0) return false;
  for (const pt of expected.points) {
    if (pt.offset + pt.length > fileSize) return false;
    const sample = await readExactSlice(handle, pt.offset, pt.length);
    if (sample.length !== pt.length) return false;
    if (createHash("sha256").update(sample).digest("hex") !== pt.digestHex) return false;
  }
  return true;
}

async function captureFirstLineDigest16(handle: FileHandle, completeByteOffset: number, fileSize: number): Promise<string> {
  const effectiveEnd = completeByteOffset > 0 ? completeByteOffset : fileSize;
  const headLen = Math.min(HEAD_CHECKPOINT_BYTES, effectiveEnd);
  if (headLen <= 0) return "0000000000000000";
  const headSample = await readExactSlice(handle, 0, headLen);
  const firstNl = headSample.indexOf(10);
  const firstLineBytes = firstNl >= 0 ? headSample.subarray(0, firstNl + 1) : headSample;
  return createHash("sha256").update(firstLineBytes).digest("hex").slice(0, 16);
}

interface StreamRangeResult {
  checkpointMismatch: boolean;
  ino: number;
  fileSize: number;
  mtimeMs: number;
  ctimeMs: number;
  completeByteOffset: number;
  completeLineNumber: number;
  digestHex16: string;
  prefixDigestHex: string;
  multiCheckpoints: MultiPointCheckpoints | null;
  firstLineDigest16: string;
  runningHash: Hash;
  trailingLine: TrailingLineInfo | null;
}

/**
 * Opens `filePath` with `O_RDONLY | O_NOFOLLOW`, validates `fh.stat()` + adaptive prefix
 * verification (exact streaming SHA-256 <= `exactPrefixVerifyMaxBytes`, O(1) 6x4 KiB checkpoints
 * above) on the open handle BEFORE consuming appended bytes, updates the incremental SHA-256
 * `runningHash` across complete bytes `[startOffset, completeByteOffset)` bounded at `statInfo.size`,
 * and streams complete JSONL records without buffering oversized lines.
 */
async function streamJsonlWithCheckpoints(
  filePath: string,
  startOffset: number,
  initialLineNumber: number,
  runningHash: Hash,
  onCompleteLine: (record: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number) => void,
  verifyPrefix?: {
    ino: number;
    prefixDigestHex: string;
    multiCheckpoints: MultiPointCheckpoints | null;
    firstLineDigest16: string;
  } | null,
  exactPrefixVerifyMaxBytes = EXACT_PREFIX_VERIFY_MAX_BYTES,
): Promise<StreamRangeResult> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const statInfo = await handle.stat();
    if (!statInfo.isFile()) {
      return {
        checkpointMismatch: false,
        ino: statInfo.ino,
        fileSize: 0,
        mtimeMs: statInfo.mtimeMs,
        ctimeMs: statInfo.ctimeMs,
        completeByteOffset: startOffset,
        completeLineNumber: initialLineNumber,
        digestHex16: runningHash.copy().digest("hex").slice(0, 16),
        prefixDigestHex: runningHash.copy().digest("hex"),
        multiCheckpoints: null,
        firstLineDigest16: "0000000000000000",
        runningHash,
        trailingLine: null,
      };
    }

    const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

    if (verifyPrefix && startOffset > 0) {
      let prefixOk = statInfo.ino === verifyPrefix.ino;
      if (prefixOk) {
        if (startOffset <= exactPrefixVerifyMaxBytes || !verifyPrefix.multiCheckpoints) {
          prefixOk = await verifyExactPrefixHash(handle, statInfo.size, startOffset, verifyPrefix.prefixDigestHex, chunkBuf);
        } else {
          // Adaptive O(1) 24 KiB verification for prefixes above the 8 MiB exact-SHA threshold.
          prefixOk = await verifyMultiPointCheckpoints(handle, statInfo.size, verifyPrefix.multiCheckpoints);
        }
      }
      if (!prefixOk) {
        return {
          checkpointMismatch: true,
          ino: statInfo.ino,
          fileSize: statInfo.size,
          mtimeMs: statInfo.mtimeMs,
          ctimeMs: statInfo.ctimeMs,
          completeByteOffset: 0,
          completeLineNumber: 0,
          digestHex16: "",
          prefixDigestHex: "",
          multiCheckpoints: null,
          firstLineDigest16: "",
          runningHash,
          trailingLine: null,
        };
      }
    }

    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let lineStartOffset = startOffset;
    let completeByteOffset = startOffset;
    let filePos = startOffset;
    let lineNumber = initialLineNumber;
    let oversized = false;
    let committedHash = runningHash;
    let lineHash = committedHash.copy();

    const decodePending = (totalBytes: number): { record: JsonRecord; byteOffset: number; byteLength: number } | null => {
      if (oversized || totalBytes === 0) {
        pendingChunks = [];
        pendingBytes = 0;
        oversized = false;
        return null;
      }
      const joined = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      let effectiveLen = joined.length;
      if (effectiveLen > 0 && joined[effectiveLen - 1] === 13) effectiveLen -= 1;
      if (effectiveLen === 0) return null;
      const lineStr = joined.toString("utf8", 0, effectiveLen);
      if (!lineStr.trim()) return null;
      try {
        const parsed: unknown = JSON.parse(lineStr);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { record: parsed as JsonRecord, byteOffset: lineStartOffset, byteLength: effectiveLen };
        }
      } catch {
        // Skip malformed lines without aborting the conversation stream.
      }
      return null;
    };

    while (filePos < statInfo.size) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, statInfo.size - filePos);
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, filePos);
      if (bytesRead <= 0) break;
      let cursor = 0;
      while (cursor < bytesRead) {
        const nl = chunkBuf.subarray(0, bytesRead).indexOf(10, cursor);
        const end = nl === -1 ? bytesRead : nl;
        const segLen = end - cursor;
        if (segLen > 0) {
          const seg = chunkBuf.subarray(cursor, end);
          lineHash.update(seg);
          if (!oversized) {
            if (pendingBytes + segLen > MAX_LINE_PARSE_BYTES) {
              oversized = true;
              pendingChunks = [];
              pendingBytes = 0;
            } else {
              pendingChunks.push(Buffer.from(seg));
              pendingBytes += segLen;
            }
          }
        }
        if (nl !== -1) {
          // Promote lineHash (including '\n') to committedHash so oversized lines never buffer in RAM.
          lineHash.update("\n");
          committedHash = lineHash;
          lineHash = committedHash.copy();

          lineNumber += 1;
          const decoded = decodePending(pendingBytes);
          if (decoded) onCompleteLine(decoded.record, decoded.byteOffset, decoded.byteLength, lineNumber);
          completeByteOffset = filePos + nl + 1;
          lineStartOffset = completeByteOffset;
          cursor = nl + 1;
        } else {
          cursor = bytesRead;
        }
      }
      filePos += bytesRead;
    }

    // Finalize snapshot digest from lineHash (including any unterminated trailing bytes) without touching committedHash.
    const digestHex16 = lineHash.digest("hex").slice(0, 16);
    const prefixDigestHex = committedHash.copy().digest("hex");
    const multiCheckpoints =
      completeByteOffset > exactPrefixVerifyMaxBytes
        ? await captureMultiPointCheckpoints(handle, completeByteOffset)
        : null;

    let trailingLine: TrailingLineInfo | null = null;
    if (pendingBytes > 0 && !oversized) {
      const decoded = decodePending(pendingBytes);
      if (decoded) {
        trailingLine = { ...decoded, lineNumber: lineNumber + 1 };
      }
    }

    const firstLineDigest16 =
      verifyPrefix && startOffset > 0 && verifyPrefix.firstLineDigest16
        ? verifyPrefix.firstLineDigest16
        : await captureFirstLineDigest16(handle, completeByteOffset, statInfo.size);

    return {
      checkpointMismatch: false,
      ino: statInfo.ino,
      fileSize: statInfo.size,
      mtimeMs: statInfo.mtimeMs,
      ctimeMs: statInfo.ctimeMs,
      completeByteOffset,
      completeLineNumber: lineNumber,
      digestHex16,
      prefixDigestHex,
      multiCheckpoints,
      firstLineDigest16,
      runningHash: committedHash,
      trailingLine,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Streams ONLY bytes `[startOffset, endOffset)` from an already-opened `FileHandle` (without touching
 * bytes outside that slice) to hydrate older compacted turns on demand, preserving exact file-absolute
 * `byteOffset` and `byteLength` for every `ContentLocator`.
 */
async function streamJsonlSliceForHydration(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  initialLineNumber: number,
  onRecord: (record: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number) => void,
): Promise<void> {
  if (startOffset < 0 || endOffset <= startOffset) return;
  const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let filePos = startOffset;
  let lineStartOffset = startOffset;
  let lineNumber = Math.max(0, initialLineNumber);
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let oversized = false;

  const flushPending = (): void => {
    if (oversized || pendingBytes === 0) {
      pendingChunks = [];
      pendingBytes = 0;
      oversized = false;
      return;
    }
    const joined = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
    pendingChunks = [];
    pendingBytes = 0;
    let effectiveLen = joined.length;
    if (effectiveLen > 0 && joined[effectiveLen - 1] === 13) effectiveLen -= 1;
    if (effectiveLen === 0) return;
    const lineStr = joined.toString("utf8", 0, effectiveLen);
    if (!lineStr.trim()) return;
    try {
      const parsed: unknown = JSON.parse(lineStr);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        onRecord(parsed as JsonRecord, lineStartOffset, effectiveLen, lineNumber);
      }
    } catch {
      // Skip malformed lines cleanly during hydration.
    }
  };

  while (filePos < endOffset) {
    const toRead = Math.min(STREAM_CHUNK_BYTES, endOffset - filePos);
    const { bytesRead } = await handle.read(chunkBuf, 0, toRead, filePos);
    if (bytesRead <= 0) break;
    let cursor = 0;
    while (cursor < bytesRead) {
      const nl = chunkBuf.subarray(0, bytesRead).indexOf(10, cursor);
      const end = nl === -1 ? bytesRead : nl;
      const segLen = end - cursor;
      if (segLen > 0 && !oversized) {
        if (pendingBytes + segLen > MAX_LINE_PARSE_BYTES) {
          oversized = true;
          pendingChunks = [];
          pendingBytes = 0;
        } else {
          pendingChunks.push(Buffer.from(chunkBuf.subarray(cursor, end)));
          pendingBytes += segLen;
        }
      }
      if (nl !== -1) {
        lineNumber += 1;
        flushPending();
        lineStartOffset = filePos + nl + 1;
        cursor = nl + 1;
      } else {
        cursor = bytesRead;
      }
    }
    filePos += bytesRead;
  }

  if (pendingBytes > 0 && !oversized) {
    lineNumber += 1;
    flushPending();
  }
}

function extractClaudeToolResultText(block: JsonRecord, record: JsonRecord): { text: string; exitCode: number | null; interrupted: boolean } {
  const parts: string[] = [];
  const rawContent = block.content;
  if (typeof rawContent === "string") {
    if (rawContent) parts.push(rawContent);
  } else if (Array.isArray(rawContent)) {
    for (const item of rawContent) {
      const b = obj(item);
      if (b.type === "text" && typeof b.text === "string" && b.text) parts.push(b.text);
    }
  }
  const tr = record.toolUseResult;
  let exitCode: number | null = null;
  let interrupted = false;
  if (typeof tr === "string" && tr && parts.length === 0) {
    parts.push(tr);
  } else if (tr && typeof tr === "object" && !Array.isArray(tr)) {
    const trObj = tr as JsonRecord;
    interrupted = trObj.interrupted === true;
    const rawCode = trObj.exitCode ?? trObj.exit_code;
    if (typeof rawCode === "number" && Number.isInteger(rawCode)) exitCode = rawCode;
    const stdout = str(trObj.stdout);
    const stderr = str(trObj.stderr);
    const errText = str(trObj.error);
    if (parts.length === 0) {
      if (stdout) parts.push(stdout);
      if (stderr) parts.push(stdout ? `[stderr]\n${stderr}` : stderr);
      if (errText && !stderr.includes(errText)) parts.push(errText);
    } else if (stderr && !parts[0].includes(stderr)) {
      parts.push(`[stderr]\n${stderr}`);
    }
  }
  const text = parts.join("\n").trimEnd();
  if (exitCode === null) exitCode = extractExitCodeFromText(text);
  return { text, exitCode, interrupted };
}

function extractClaudeAssistantText(content: unknown): string {
  if (typeof content === "string") return content.trim() ? content : "";
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const b = obj(item);
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) parts.push(b.text);
  }
  return parts.join("\n\n");
}

function isSyntheticCodexMessage(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed === "" ||
    /^<(environment_context|INSTRUCTIONS|user_instructions|permissions instructions|collaboration_mode|skills_instructions|turn_aborted|system-reminder)>/i.test(
      trimmed,
    ) ||
    trimmed.startsWith("# AGENTS.md instructions")
  );
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const b = obj(item);
    if ((b.type === "input_text" || b.type === "output_text" || b.type === "text") && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n");
}

function parseCodexDurationMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  const o = obj(raw);
  const secs = nonNegNum(o.secs);
  const nanos = nonNegNum(o.nanos);
  if (secs !== null || nanos !== null) {
    return Math.round((secs ?? 0) * 1000 + (nanos ?? 0) / 1_000_000);
  }
  return null;
}

function formatCodexCommandExecutionArgs(item: JsonRecord): string {
  const rawCmd = Array.isArray(item.command)
    ? item.command.filter((x) => typeof x === "string").join(" ")
    : str(item.command);
  if (!rawCmd) return "";
  const cwd = str(item.cwd);
  return cwd ? `cwd: ${cwd}\n$ ${rawCmd}` : rawCmd;
}

function extractCodexOutputMeta(rawOutput: unknown): { text: string; exitCode: number | null; durationMs: number | null } {
  if (typeof rawOutput !== "string") {
    const text = formatStructured(rawOutput);
    return { text, exitCode: extractExitCodeFromText(text), durationMs: null };
  }
  const trimmed = rawOutput.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = obj(JSON.parse(trimmed));
      const meta = obj(parsed.metadata);
      const output = typeof parsed.output === "string" ? parsed.output : rawOutput;
      const code = typeof meta.exit_code === "number" && Number.isInteger(meta.exit_code) ? meta.exit_code : extractExitCodeFromText(output);
      const durSec = nonNegNum(meta.duration_seconds);
      return { text: output, exitCode: code, durationMs: durSec !== null ? Math.round(durSec * 1000) : null };
    } catch {
      // Plain text output.
    }
  }
  return { text: rawOutput, exitCode: extractExitCodeFromText(rawOutput), durationMs: null };
}

function extractAgyBoardReply(toolCalls: readonly unknown[]): string {
  const replies: string[] = [];
  for (const call of toolCalls) {
    const rec = obj(call);
    const name = str(rec.name);
    if (name !== "post_message" && name !== "send_message") continue;
    const args = obj(rec.args);
    const raw = args.text ?? args.message ?? args.content;
    if (typeof raw === "string" && raw.trim()) {
      let text = raw.trim();
      if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
        try {
          const unquoted: unknown = JSON.parse(text);
          if (typeof unquoted === "string") text = unquoted.trim();
        } catch {
          // keep original
        }
      }
      if (text) replies.push(text);
    }
  }
  return replies.join("\n\n");
}

function singleLineLocator(
  filePath: string,
  provider: ProviderId,
  byteOffset: number,
  byteLength: number,
  extract: (record: JsonRecord) => string,
): ContentLocator {
  return {
    filePath,
    provider,
    slices: [{ byteOffset, byteLength, extract }],
    separator: "\n",
  };
}

/** Clones ONLY one TurnDraft while recording original->copy step mappings (O(steps in 1 turn)). */
function cloneSingleTurnWithStepMap(d: TurnDraft, stepMap: Map<StepDraft, StepDraft>): TurnDraft {
  return {
    ...d,
    tokenMap: new Map(d.tokenMap),
    byteSpans: d.byteSpans.map((s) => ({ ...s })),
    steps: d.steps.map((s) => {
      const copy: StepDraft = { ...s };
      stepMap.set(s, copy);
      return copy;
    }),
  };
}

function createClaudeParser(
  filePath: string,
  includeSidechain: boolean,
  options: {
    baseTurnIndex?: number;
    ignoredCallIds?: ReadonlySet<string>;
  } = {},
): IncrementalParser {
  const baseTurnIndex = options.baseTurnIndex ?? 0;
  const ignoredCallIds = options.ignoredCallIds;
  const committedDrafts: Array<TurnDraft | null> = [];
  let currentAssistant: TurnDraft | null = null;
  const pendingTools = new Map<string, StepDraft>();
  const seenToolIds = new Set<string>();
  const toolIdsByTurn = new Map<number, string[]>();
  const thinkingByKey = new Map<string, StepDraft>();
  const compactedPendingCallIds = new Set<string>();
  let compactedPendingOverflow = false;
  let compactedMutationDetected = false;
  const crossTurnCallEvents: CrossTurnCallEvent[] = [];
  let minEvictedCrossTurnByteStart = Number.POSITIVE_INFINITY;
  let maxEvictedCrossTurnByteEnd = -1;
  const finalizer = new IncrementalFinalizer();
  const dirtyTurns = new Set<number>();

  const trackCrossTurnCall = (callId: string, ownerTurnIndex: number, byteOffset: number, byteLength: number) => {
    const evicted = recordCrossTurnEvent(crossTurnCallEvents, callId, ownerTurnIndex, byteOffset, byteLength);
    if (evicted) {
      if (evicted.byteOffset < minEvictedCrossTurnByteStart) minEvictedCrossTurnByteStart = evicted.byteOffset;
      if (evicted.byteEnd > maxEvictedCrossTurnByteEnd) maxEvictedCrossTurnByteEnd = evicted.byteEnd;
    }
  };

  const recordCompactedPendingCallId = (callId: string) => {
    if (!callId) return;
    if (compactedPendingCallIds.size < MAX_COMPACTED_PENDING_CALL_IDS) {
      compactedPendingCallIds.add(callId);
    } else {
      compactedPendingOverflow = true;
    }
  };

  const markDirty = (turnIndex: number) => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx >= finalizer.compactedCount) dirtyTurns.add(localIdx);
  };

  const getDraftByTurnIndex = (turnIndex: number): TurnDraft | null => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx < 0) return null;
    if (localIdx < committedDrafts.length) return committedDrafts[localIdx];
    if (currentAssistant && currentAssistant.turnIndex === turnIndex) return currentAssistant;
    return null;
  };

  const flushAssistant = () => {
    if (currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0)) {
      markDirty(currentAssistant.turnIndex);
      committedDrafts.push(currentAssistant);
    }
    currentAssistant = null;
  };

  const ensureAssistant = (ts: string | null): TurnDraft => {
    if (!currentAssistant) {
      currentAssistant = makeTurnDraft(baseTurnIndex + committedDrafts.length, "assistant", ts);
    } else {
      touchTimestamp(currentAssistant, ts);
    }
    markDirty(currentAssistant.turnIndex);
    return currentAssistant;
  };

  const feed = (o: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number) => {
    if (!includeSidechain && o.isSidechain === true) return;
    const type = str(o.type);
    const ts = clampMeta(str(o.timestamp), MAX_TIMESTAMP_CHARS);

    if (type === "user") {
      const msg = obj(o.message);
      const content = msg.content;
      const resolvedCallsOnLine: Array<{ callId: string; ownerTurnIndex: number }> = [];
      if (Array.isArray(content)) {
        const resultMs = parseTimestampMs(ts);
        for (let bi = 0; bi < content.length; bi += 1) {
          const block = obj(content[bi]);
          if (block.type !== "tool_result") continue;
          const rawToolUseId = str(block.tool_use_id);
          const toolUseId = rawToolUseId ? clampLookupKey(rawToolUseId) : "";
          const targetStep = toolUseId ? pendingTools.get(toolUseId) : undefined;
          const { text, exitCode, interrupted } = extractClaudeToolResultText(block, o);
          const isError = block.is_error === true || (exitCode !== null && exitCode !== 0);
          const blockIndex = bi;
          const locator = singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) => {
            const arr = obj(rec.message).content;
            const blk = Array.isArray(arr) ? obj(arr[blockIndex]) : {};
            return extractClaudeToolResultText(blk, rec).text;
          });
          if (targetStep) {
            if (text) setStepOutput(targetStep, text, locator);
            targetStep.status = interrupted ? "aborted" : isError ? "error" : "ok";
            targetStep.resultReceived = true;
            if (exitCode !== null) targetStep.exitCode = exitCode;
            if (resultMs !== null && targetStep.timestampMs !== null && resultMs >= targetStep.timestampMs) {
              targetStep.durationMs = resultMs - targetStep.timestampMs;
            }
            markDirty(targetStep.turnIndex);
            const ownerDraft = getDraftByTurnIndex(targetStep.turnIndex);
            if (ownerDraft) {
              recordTurnByteSpan(ownerDraft, byteOffset, byteLength, lineNumber, ownerDraft !== currentAssistant);
            }
            if (toolUseId) {
              resolvedCallsOnLine.push({ callId: toolUseId, ownerTurnIndex: targetStep.turnIndex });
              if (targetStep.turnIndex < baseTurnIndex + committedDrafts.length) {
                trackCrossTurnCall(toolUseId, targetStep.turnIndex, byteOffset, byteLength);
              }
            }
            if (currentAssistant) {
              const prevEndTs = currentAssistant.endTimestamp;
              touchTimestamp(currentAssistant, ts);
              if (currentAssistant.turnIndex !== targetStep.turnIndex) {
                recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
                if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
              }
            }
          } else if (toolUseId && (compactedPendingCallIds.has(toolUseId) || compactedPendingOverflow)) {
            compactedMutationDetected = true;
          } else if (toolUseId && ignoredCallIds?.has(toolUseId)) {
            // Cross-turn tool_result belonging to an earlier turn outside this hydration cluster: skip cleanly.
            if (currentAssistant) {
              const prevEndTs = currentAssistant.endTimestamp;
              touchTimestamp(currentAssistant, ts);
              if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
            }
          } else if (text || isError) {
            const turn = ensureAssistant(ts);
            recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
            const orphan = makeStepDraft(
              turn,
              "tool",
              "Tool Result",
              text || "Tool result",
              ts,
              interrupted ? "aborted" : isError ? "error" : "ok",
            );
            if (exitCode !== null) orphan.exitCode = exitCode;
            if (text) setStepOutput(orphan, text, locator);
          }
        }
      }

      const rawUserText = messageText(content);
      if (rawUserText && !isSyntheticPrompt(rawUserText)) {
        flushAssistant();
        const userTurn = makeTurnDraft(baseTurnIndex + committedDrafts.length, "user", ts);
        recordTurnByteSpan(userTurn, byteOffset, byteLength, lineNumber);
        for (const rc of resolvedCallsOnLine) {
          if (rc.ownerTurnIndex < userTurn.turnIndex) {
            trackCrossTurnCall(rc.callId, rc.ownerTurnIndex, byteOffset, byteLength);
          }
        }
        const locator = singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) =>
          messageText(obj(rec.message).content),
        );
        setTurnText(userTurn, rawUserText, locator);
        committedDrafts.push(userTurn);
        markDirty(userTurn.turnIndex);
      }
      return;
    }

    if (type === "assistant") {
      const msg = obj(o.message);
      const msgKey = clampLookupKey(str(msg.id) || str(o.requestId) || `line-${lineNumber}`);
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const model = clampMeta(str(msg.model), MAX_MODEL_CHARS);
      if (model && model !== "<synthetic>") turn.model = model;
      const tokens = claudeUsageToTokens(msg.usage);
      if (tokens) turn.tokenMap.set(msgKey, tokens);

      const apiErr = nonNegInt(o.apiErrorStatus);
      if (apiErr !== null) {
        const errStep = makeStepDraft(turn, "error", "API Error", `HTTP ${apiErr}`, ts, "error");
        const errBody = messageText(msg.content);
        if (errBody) {
          setStepOutput(
            errStep,
            errBody,
            singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) => messageText(obj(rec.message).content)),
          );
        }
        return;
      }

      const content = msg.content;
      const textParts: string[] = [];
      if (typeof content === "string") {
        if (content.trim()) textParts.push(content);
      } else if (Array.isArray(content)) {
        for (let bi = 0; bi < content.length; bi += 1) {
          const block = obj(content[bi]);
          const bType = str(block.type);
          const blockIndex = bi;
          if (bType === "thinking") {
            const thinkingText = str(block.thinking) || str(block.text);
            if (!thinkingText.trim()) continue;
            const tKey = `${msgKey}:${bi}`;
            let step = thinkingByKey.get(tKey);
            if (!step) {
              step = makeStepDraft(turn, "thinking", "Thinking", thinkingText, ts);
              thinkingByKey.set(tKey, step);
            } else {
              step.summary = clip(thinkingText, SUMMARY_MAX_CHARS);
              markDirty(step.turnIndex);
              const ownerDraft = getDraftByTurnIndex(step.turnIndex);
              if (ownerDraft) {
                recordTurnByteSpan(ownerDraft, byteOffset, byteLength, lineNumber, ownerDraft !== currentAssistant);
              }
            }
            const thinkMs = nonNegNum(o.thinkingDurationMs);
            if (thinkMs !== null) step.durationMs = thinkMs;
            setStepOutput(
              step,
              thinkingText,
              singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) => {
                const arr = obj(rec.message).content;
                const blk = Array.isArray(arr) ? obj(arr[blockIndex]) : {};
                return str(blk.thinking) || str(blk.text);
              }),
            );
          } else if (bType === "tool_use") {
            const rawToolId = str(block.id);
            const toolId = rawToolId ? clampLookupKey(rawToolId) : "";
            if (toolId && (seenToolIds.has(toolId) || compactedPendingCallIds.has(toolId))) continue;
            if (toolId) {
              seenToolIds.add(toolId);
              const list = toolIdsByTurn.get(turn.turnIndex);
              if (list) list.push(toolId);
              else toolIdsByTurn.set(turn.turnIndex, [toolId]);
            }
            if (turn.text.trim() && turn.lastTextMsgKey && turn.lastTextMsgKey !== msgKey) {
              demoteTurnTextToCommentary(turn, ts);
            }
            const name = str(block.name) || "Tool";
            const kind = classifyToolKind(name);
            const summary = summarizeToolArgs(name, block.input);
            const step = makeStepDraft(turn, kind, name, summary, ts);
            const formattedArgs = formatToolArgs(block.input);
            setStepArgs(
              step,
              formattedArgs,
              singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) => {
                const arr = obj(rec.message).content;
                const blk = Array.isArray(arr) ? obj(arr[blockIndex]) : {};
                return formatToolArgs(blk.input);
              }),
            );
            if (toolId) pendingTools.set(toolId, step);
          } else if (bType === "text" && typeof block.text === "string" && block.text.trim()) {
            textParts.push(block.text);
          }
        }
      }

      if (textParts.length > 0) {
        const joined = textParts.join("\n\n");
        if (turn.text.trim() && turn.lastTextMsgKey && turn.lastTextMsgKey !== msgKey) {
          demoteTurnTextToCommentary(turn, ts);
        }
        const locator = singleLineLocator(filePath, "claude", byteOffset, byteLength, (rec) =>
          extractClaudeAssistantText(obj(rec.message).content),
        );
        setTurnText(turn, joined, locator);
        turn.lastTextMsgKey = msgKey;
      }
      return;
    }

    if (type === "system") {
      const subtype = str(o.subtype);
      if (subtype === "compact_boundary") {
        const meta = obj(o.compactMetadata);
        const pre = nonNegInt(meta.preTokens);
        const post = nonNegInt(meta.postTokens);
        const summary =
          pre !== null && post !== null
            ? `Compacted context: ${pre.toLocaleString("en-US")} -> ${post.toLocaleString("en-US")} tokens`
            : "Context compacted";
        if (currentAssistant) {
          recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
          makeStepDraft(currentAssistant, "compaction", "Compaction", summary, ts);
          markDirty(currentAssistant.turnIndex);
        } else {
          const sysTurn = makeTurnDraft(baseTurnIndex + committedDrafts.length, "system", ts);
          recordTurnByteSpan(sysTurn, byteOffset, byteLength, lineNumber);
          setTurnText(sysTurn, summary, null);
          makeStepDraft(sysTurn, "compaction", "Compaction", summary, ts);
          committedDrafts.push(sysTurn);
          markDirty(sysTurn.turnIndex);
        }
      } else if (subtype === "turn_duration") {
        const dur = nonNegNum(o.durationMs);
        if (dur !== null && currentAssistant) {
          recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
          currentAssistant.explicitDurationMs = (currentAssistant.explicitDurationMs ?? 0) + dur;
          markDirty(currentAssistant.turnIndex);
        }
      }
    }
  };

  const compactOlderTurns = (keepTailCount: number, trailingRecord?: JsonRecord | null): number => {
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    const totalCount = committedDrafts.length + (openCommitted ? 1 : 0);
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== totalCount) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    let maxSafeCompacted = committedDrafts.length;
    if (trailingRecord && (includeSidechain || trailingRecord.isSidechain !== true)) {
      const recType = str(trailingRecord.type);
      const recContent = obj(trailingRecord.message).content;
      if (recType === "user" && Array.isArray(recContent)) {
        for (const item of recContent) {
          const b = obj(item);
          if (b.type !== "tool_result") continue;
          const rawTid = str(b.tool_use_id);
          const tid = rawTid ? clampLookupKey(rawTid) : "";
          const step = tid ? pendingTools.get(tid) : undefined;
          if (step) {
            const localIdx = step.turnIndex - baseTurnIndex;
            if (localIdx >= 0 && localIdx < maxSafeCompacted) maxSafeCompacted = localIdx;
          }
        }
      } else if (recType === "assistant" && Array.isArray(recContent)) {
        const msgKey = clampLookupKey(str(obj(trailingRecord.message).id) || str(trailingRecord.requestId));
        if (msgKey) {
          for (let bi = 0; bi < recContent.length; bi += 1) {
            if (str(obj(recContent[bi]).type) !== "thinking") continue;
            const existing = thinkingByKey.get(`${msgKey}:${bi}`);
            if (existing) {
              const localIdx = existing.turnIndex - baseTurnIndex;
              if (localIdx >= 0 && localIdx < maxSafeCompacted) maxSafeCompacted = localIdx;
            }
          }
        }
      }
    }
    const targetCompacted = Math.min(
      committedDrafts.length,
      maxSafeCompacted,
      Math.max(finalizer.compactedCount, totalCount - Math.max(0, keepTailCount)),
    );
    if (targetCompacted <= finalizer.compactedCount) return 0;
    const prevCompacted = finalizer.compactedCount;
    const newlyCompacted = finalizer.compactUpTo(targetCompacted, (i) => {
      const d = committedDrafts[i];
      if (!d) return null;
      const spans = d.byteSpans.map((s) => ({ ...s }));
      const ignored = collectIgnoredCrossTurnCallIds(
        crossTurnCallEvents,
        d.turnIndex,
        spans,
        minEvictedCrossTurnByteStart,
        maxEvictedCrossTurnByteEnd,
      );
      return {
        byteStart: d.byteStart,
        byteEnd: d.byteEnd,
        firstLineNumber: d.firstLineNumber,
        byteSpans: spans,
        priorModel: d.priorModel,
        priorSawResponseItemMessage: d.priorSawResponseItemMessage,
        ignoredCrossTurnCallIds: ignored.ids,
        ignoredCrossTurnOverflow: ignored.overflow,
      };
    });
    for (let i = prevCompacted; i < finalizer.compactedCount; i += 1) {
      committedDrafts[i] = null;
      const turnIdx = baseTurnIndex + i;
      const tids = toolIdsByTurn.get(turnIdx);
      if (tids) {
        for (const tid of tids) {
          recordCompactedPendingCallId(tid);
          seenToolIds.delete(tid);
          pendingTools.delete(tid);
        }
        toolIdsByTurn.delete(turnIdx);
      }
    }
    const cutoffTurnIdx = baseTurnIndex + finalizer.compactedCount;
    for (const [k, step] of pendingTools) {
      if (step.turnIndex < cutoffTurnIdx) {
        recordCompactedPendingCallId(k);
        pendingTools.delete(k);
      }
    }
    for (const [k, step] of thinkingByKey) {
      if (step.turnIndex < cutoffTurnIdx) thinkingByKey.delete(k);
    }
    pruneCrossTurnCallEvents(crossTurnCallEvents, committedDrafts, finalizer.compactedCount, currentAssistant);
    return newlyCompacted;
  };

  const compactRetainedSteps = (keepTailSteps: number): number => {
    let compacted = 0;
    for (let i = finalizer.compactedCount; i < committedDrafts.length; i += 1) {
      const d = committedDrafts[i];
      if (!d) continue;
      const c = compactTurnDraftSteps(d, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(d.turnIndex);
      }
    }
    if (currentAssistant) {
      const c = compactTurnDraftSteps(currentAssistant, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(currentAssistant.turnIndex);
      }
    }
    if (compacted > 0) {
      const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    return compacted;
  };

  const needsFullReparse = (): boolean => compactedMutationDetected;

  const recordTouchesCompacted = (rec: JsonRecord): boolean => {
    if (compactedPendingCallIds.size === 0 && !compactedPendingOverflow) return false;
    if (!includeSidechain && rec.isSidechain === true) return false;
    if (str(rec.type) !== "user") return false;
    const content = obj(rec.message).content;
    if (!Array.isArray(content)) return false;
    for (const item of content) {
      const b = obj(item);
      if (b.type !== "tool_result") continue;
      const rawTid = str(b.tool_use_id);
      const tid = rawTid ? clampLookupKey(rawTid) : "";
      if (tid && !pendingTools.has(tid) && (compactedPendingCallIds.has(tid) || compactedPendingOverflow)) {
        return true;
      }
    }
    return false;
  };

  const computeRevisionForId = (localTurnIndex: number, targetId: string): string | null => {
    if (localTurnIndex < 0) return null;
    if (localTurnIndex < committedDrafts.length) {
      const d = committedDrafts[localTurnIndex];
      return d ? computeDraftRevisionForId(d, targetId) : null;
    }
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    if (openCommitted && localTurnIndex === committedDrafts.length) {
      return computeDraftRevisionForId(openCommitted, targetId);
    }
    return null;
  };

  const snapshot = (
    revision: string,
    generation: string,
    knownPrefixRevisions: ReadonlySet<string>,
    trailingLine?: TrailingLineInfo | null,
  ) => {
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== committedDrafts.length + (openCommitted ? 1 : 0)) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    const uncompactedDrafts = Math.max(0, committedDrafts.length - finalizer.compactedCount);
    const extraStateBytes =
      pendingTools.size * 128 +
      thinkingByKey.size * 128 +
      seenToolIds.size * 64 +
      compactedPendingCallIds.size * 64 +
      crossTurnCallEvents.length * 64 +
      uncompactedDrafts * 160 +
      finalizer.compactedCount * 16;
    if (!trailingLine) {
      return finalizer.buildSnapshot("full", revision, generation, knownPrefixRevisions, extraStateBytes);
    }

    // O(1) copy-on-write snapshot: clone ONLY currentAssistant + any earlier uncompacted turn referenced by this single trailing line.
    const rec = trailingLine.record;
    const recType = str(rec.type);
    const recContent = obj(rec.message).content;
    const maxCrossTurnWrites = Array.isArray(recContent) ? Math.max(64, recContent.length * 2) : 64;
    const savedCommittedLen = committedDrafts.length;
    const savedAssistant = currentAssistant;
    const savedCrossTurnLen = crossTurnCallEvents.length;
    const savedCrossTurnEvents =
      crossTurnCallEvents.length + maxCrossTurnWrites >= MAX_CROSS_TURN_EVENTS ? crossTurnCallEvents.slice() : null;
    const savedMinEvictedCrossTurnByteStart = minEvictedCrossTurnByteStart;
    const savedMaxEvictedCrossTurnByteEnd = maxEvictedCrossTurnByteEnd;
    const savedMutationDetected = compactedMutationDetected;
    const savedCommittedSlots = new Map<number, TurnDraft>();
    const savedPending = new Map<string, StepDraft | undefined>();
    const savedThinking = new Map<string, StepDraft | undefined>();
    const addedSeenIds: Array<{ turnIndex: number; tid: string }> = [];
    const stepMap = new Map<StepDraft, StepDraft>();

    const cloneTurnForTrailing = (localIdx: number, draft: TurnDraft): TurnDraft => {
      const copy = cloneSingleTurnWithStepMap(draft, stepMap);
      if (localIdx < savedCommittedLen && !savedCommittedSlots.has(localIdx)) {
        savedCommittedSlots.set(localIdx, draft);
        committedDrafts[localIdx] = copy;
      }
      return copy;
    };

    if (currentAssistant) {
      currentAssistant = cloneSingleTurnWithStepMap(currentAssistant, stepMap);
    }

    // Inspect ONLY the single trailing record for referenced pending tool_use_id / thinking keys.
    if (recType === "user" && Array.isArray(recContent)) {
      for (const item of recContent) {
        const b = obj(item);
        if (b.type !== "tool_result") continue;
        const rawTid = str(b.tool_use_id);
        const tid = rawTid ? clampLookupKey(rawTid) : "";
        const step = tid ? pendingTools.get(tid) : undefined;
        if (!step) continue;
        const localIdx = step.turnIndex - baseTurnIndex;
        if (!stepMap.has(step) && localIdx >= finalizer.compactedCount && localIdx < savedCommittedLen) {
          const orig = committedDrafts[localIdx];
          if (orig) cloneTurnForTrailing(localIdx, orig);
        }
        const mapped = stepMap.get(step);
        if (mapped) {
          if (!savedPending.has(tid)) savedPending.set(tid, step);
          pendingTools.set(tid, mapped);
        }
      }
    } else if (recType === "assistant" && Array.isArray(recContent)) {
      const msgKey = clampLookupKey(str(obj(rec.message).id) || str(rec.requestId) || `line-${trailingLine.lineNumber}`);
      for (let bi = 0; bi < recContent.length; bi += 1) {
        const b = obj(recContent[bi]);
        if (b.type === "thinking") {
          const tKey = `${msgKey}:${bi}`;
          const existing = thinkingByKey.get(tKey);
          if (existing) {
            const localIdx = existing.turnIndex - baseTurnIndex;
            if (!stepMap.has(existing) && localIdx >= finalizer.compactedCount && localIdx < savedCommittedLen) {
              const orig = committedDrafts[localIdx];
              if (orig) cloneTurnForTrailing(localIdx, orig);
            }
            const mapped = stepMap.get(existing);
            if (mapped) {
              if (!savedThinking.has(tKey)) savedThinking.set(tKey, existing);
              thinkingByKey.set(tKey, mapped);
            }
          } else {
            savedThinking.set(tKey, undefined);
          }
        } else if (b.type === "tool_use") {
          const rawTid = str(b.id);
          const tid = rawTid ? clampLookupKey(rawTid) : "";
          if (tid && !seenToolIds.has(tid)) {
            const expectedTurnIdx = currentAssistant ? currentAssistant.turnIndex : baseTurnIndex + committedDrafts.length;
            addedSeenIds.push({ turnIndex: expectedTurnIdx, tid });
            if (!savedPending.has(tid)) savedPending.set(tid, pendingTools.get(tid));
          }
        }
      }
    }

    try {
      feed(trailingLine.record, trailingLine.byteOffset, trailingLine.byteLength, trailingLine.lineNumber);
      const openNow = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
      const replacedTurns = new Map<number, TurnDraft>();
      for (const localIdx of dirtyTurns) {
        if (localIdx < committedDrafts.length) {
          const draft = committedDrafts[localIdx];
          if (draft) replacedTurns.set(localIdx, draft);
        } else if (openNow && localIdx === openNow.turnIndex - baseTurnIndex) {
          replacedTurns.set(localIdx, openNow);
        }
      }
      return finalizer.buildSnapshot("full", revision, generation, knownPrefixRevisions, extraStateBytes, {
        totalCount: committedDrafts.length + (openNow ? 1 : 0),
        replacedTurns,
      });
    } finally {
      dirtyTurns.clear();
      committedDrafts.length = savedCommittedLen;
      for (const [idx, orig] of savedCommittedSlots) committedDrafts[idx] = orig;
      currentAssistant = savedAssistant;
      if (savedCrossTurnEvents !== null) {
        crossTurnCallEvents.splice(0, crossTurnCallEvents.length, ...savedCrossTurnEvents);
      } else {
        crossTurnCallEvents.length = savedCrossTurnLen;
      }
      minEvictedCrossTurnByteStart = savedMinEvictedCrossTurnByteStart;
      maxEvictedCrossTurnByteEnd = savedMaxEvictedCrossTurnByteEnd;
      compactedMutationDetected = savedMutationDetected;
      for (const [k, orig] of savedPending) {
        if (orig === undefined) pendingTools.delete(k);
        else pendingTools.set(k, orig);
      }
      for (const [k, orig] of savedThinking) {
        if (orig === undefined) thinkingByKey.delete(k);
        else thinkingByKey.set(k, orig);
      }
      for (const { turnIndex, tid } of addedSeenIds) {
        seenToolIds.delete(tid);
        const list = toolIdsByTurn.get(turnIndex);
        if (list) {
          const pos = list.lastIndexOf(tid);
          if (pos >= 0) list.splice(pos, 1);
          if (list.length === 0) toolIdsByTurn.delete(turnIndex);
        }
      }
    }
  };

  const detachSnapshot = (): void => {
    finalizer.detachForMutation();
  };

  return {
    feed,
    snapshot,
    compactOlderTurns,
    compactRetainedSteps,
    needsFullReparse,
    recordTouchesCompacted,
    computeRevisionForId,
    detachSnapshot,
    flushOpenTurn: flushAssistant,
  };
}

function createCodexParser(
  filePath: string,
  options: {
    baseTurnIndex?: number;
    initialModel?: string | null;
    initialSawResponseItemMessage?: boolean;
    ignoredCallIds?: ReadonlySet<string>;
  } = {},
): IncrementalParser {
  const baseTurnIndex = options.baseTurnIndex ?? 0;
  const ignoredCallIds = options.ignoredCallIds;
  const committedDrafts: Array<TurnDraft | null> = [];
  let currentAssistant: TurnDraft | null = null;
  let currentModel: string | null = options.initialModel ?? null;
  const pendingCalls = new Map<string, StepDraft>();
  let recentCommandSteps: StepDraft[] = [];
  let lastUserTextHash = "";
  let sawResponseItemMessage = options.initialSawResponseItemMessage ?? false;
  const compactedPendingCallIds = new Set<string>();
  let compactedPendingOverflow = false;
  let compactedMutationDetected = false;
  const crossTurnCallEvents: CrossTurnCallEvent[] = [];
  let minEvictedCrossTurnByteStart = Number.POSITIVE_INFINITY;
  let maxEvictedCrossTurnByteEnd = -1;
  const finalizer = new IncrementalFinalizer();
  const dirtyTurns = new Set<number>();

  const recordCompactedPendingCallId = (callId: string) => {
    if (!callId) return;
    if (compactedPendingCallIds.size < MAX_COMPACTED_PENDING_CALL_IDS) {
      compactedPendingCallIds.add(callId);
    } else {
      compactedPendingOverflow = true;
    }
  };

  const trackCrossTurnCall = (callId: string, ownerTurnIndex: number, byteOffset: number, byteLength: number) => {
    const evicted = recordCrossTurnEvent(crossTurnCallEvents, callId, ownerTurnIndex, byteOffset, byteLength);
    if (evicted) {
      if (evicted.byteOffset < minEvictedCrossTurnByteStart) minEvictedCrossTurnByteStart = evicted.byteOffset;
      if (evicted.byteEnd > maxEvictedCrossTurnByteEnd) maxEvictedCrossTurnByteEnd = evicted.byteEnd;
    }
  };

  const markDirty = (turnIndex: number) => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx >= finalizer.compactedCount) dirtyTurns.add(localIdx);
  };

  const getDraftByTurnIndex = (turnIndex: number): TurnDraft | null => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx < 0) return null;
    if (localIdx < committedDrafts.length) return committedDrafts[localIdx];
    if (currentAssistant && currentAssistant.turnIndex === turnIndex) return currentAssistant;
    return null;
  };

  const flushAssistant = () => {
    if (currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0)) {
      markDirty(currentAssistant.turnIndex);
      committedDrafts.push(currentAssistant);
    }
    currentAssistant = null;
    recentCommandSteps = [];
  };

  const ensureAssistant = (ts: string | null, priorSawResp = sawResponseItemMessage): TurnDraft => {
    if (!currentAssistant) {
      currentAssistant = makeTurnDraft(
        baseTurnIndex + committedDrafts.length,
        "assistant",
        ts,
        currentModel,
        priorSawResp,
      );
      if (currentModel) currentAssistant.model = currentModel;
    } else {
      touchTimestamp(currentAssistant, ts);
      if (currentModel && !currentAssistant.model) currentAssistant.model = currentModel;
    }
    markDirty(currentAssistant.turnIndex);
    return currentAssistant;
  };

  const handleItemCompleted = (
    payload: JsonRecord,
    ts: string | null,
    byteOffset: number,
    byteLength: number,
    lineNumber: number,
  ) => {
    const item = obj(payload.item);
    const itemType = str(item.type);
    const startedMs = nonNegNum(payload.started_at_ms);
    const completedMs = nonNegNum(payload.completed_at_ms);
    const computedMs =
      startedMs !== null && completedMs !== null && completedMs >= startedMs
        ? completedMs - startedMs
        : parseCodexDurationMs(item.duration_ms ?? payload.duration_ms ?? item.duration ?? payload.duration);

    if (itemType === "CommandExecution") {
      const rawCmd = Array.isArray(item.command)
        ? item.command.filter((x) => typeof x === "string").join(" ")
        : str(item.command);
      const rawCallId = str(item.call_id) || str(item.id);
      const callId = rawCallId ? clampLookupKey(rawCallId) : "";
      const byCallId = callId ? pendingCalls.get(callId) : undefined;
      if (!byCallId && callId && (compactedPendingCallIds.has(callId) || compactedPendingOverflow)) {
        compactedMutationDetected = true;
        return;
      }
      if (!byCallId && callId && ignoredCallIds?.has(callId)) {
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
        }
        return;
      }
      const existing =
        byCallId ??
        recentCommandSteps.find((s) => s.kind === "command" && s.exitCode === null && rawCmd && s.summary.includes(rawCmd.slice(0, 40)));
      let step: StepDraft;
      if (existing) {
        step = existing;
      } else {
        const turn = ensureAssistant(ts);
        recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
        step = makeStepDraft(turn, "command", "Command", rawCmd || "Command", ts);
        if (rawCmd) {
          const cwdPrefix = formatCodexCommandExecutionArgs(item);
          setStepArgs(
            step,
            cwdPrefix,
            singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
              const p = obj(rec.payload);
              const it = obj(p.item);
              const inner = Object.keys(it).length > 0 ? it : obj(obj(p.payload).item);
              return formatCodexCommandExecutionArgs(inner);
            }),
          );
        }
      }
      const exitCode = typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : null;
      if (exitCode !== null) step.exitCode = exitCode;
      if (computedMs !== null) step.durationMs = computedMs;
      const itemStatus = str(item.status).toLowerCase();
      step.status =
        itemStatus === "aborted" || itemStatus === "canceled"
          ? "aborted"
          : (exitCode !== null && exitCode !== 0) || itemStatus === "failed" || itemStatus === "error"
            ? "error"
            : "ok";
      const agg = str(item.aggregated_output);
      if (agg && ((!step.outputPreview && !step.outputCompacted) || agg.length > step.outputPreviewLen)) {
        setStepOutput(
          step,
          agg,
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
            const p = obj(rec.payload);
            const inner = obj(p.item).aggregated_output ?? obj(obj(p.payload).item).aggregated_output;
            return str(inner);
          }),
        );
      }
      markDirty(step.turnIndex);
      const ownerDraft = getDraftByTurnIndex(step.turnIndex);
      if (ownerDraft) {
        recordTurnByteSpan(ownerDraft, byteOffset, byteLength, lineNumber, ownerDraft !== currentAssistant);
      }
      if (existing && currentAssistant) {
        const prevEndTs = currentAssistant.endTimestamp;
        touchTimestamp(currentAssistant, ts);
        if (currentAssistant.turnIndex !== step.turnIndex) {
          recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
          if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
        }
      }
      if (byCallId && callId && byCallId.turnIndex < baseTurnIndex + committedDrafts.length) {
        trackCrossTurnCall(callId, byCallId.turnIndex, byteOffset, byteLength);
      }
      return;
    }

    if (itemType === "FileChange") {
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const changes = item.changes;
      const summaryText = Array.isArray(changes)
        ? changes
            .map((c) => {
              const co = obj(c);
              return str(co.path) || str(co.file) || str(co.kind);
            })
            .filter(Boolean)
            .join(", ")
        : formatStructured(changes);
      const step = makeStepDraft(turn, "file_change", "File Change", summaryText || "File change", ts);
      const statusLower = str(item.status).toLowerCase();
      step.status = statusLower === "failed" || statusLower === "error" ? "error" : "ok";
      if (computedMs !== null) step.durationMs = computedMs;
      if (changes) {
        setStepArgs(
          step,
          formatStructured(changes),
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
            const p = obj(rec.payload);
            const it = obj(p.item).changes ?? obj(obj(p.payload).item).changes;
            return formatStructured(it);
          }),
        );
      }
      const out = [str(item.stdout), str(item.stderr) ? `[stderr]\n${str(item.stderr)}` : ""].filter(Boolean).join("\n");
      if (out) {
        setStepOutput(
          step,
          out,
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
            const p = obj(rec.payload);
            const it = obj(p.item);
            return [str(it.stdout), str(it.stderr) ? `[stderr]\n${str(it.stderr)}` : ""].filter(Boolean).join("\n");
          }),
        );
      }
      return;
    }

    if (itemType === "Reasoning") {
      const parts = Array.isArray(item.summary_text)
        ? item.summary_text.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
      const text = parts.join("\n\n").trim();
      if (!text) return;
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const previewStr = previewText(text, MAX_STEP_PREVIEW_CHARS).preview;
      const previewHash = sha256Hex16(previewStr);
      const dup = turn.steps.some(
        (s) => s.kind === "thinking" && (s.outputCompacted ? s.outputPreviewHash === previewHash : s.outputPreview === previewStr),
      );
      if (dup) return;
      const step = makeStepDraft(turn, "thinking", "Reasoning", text, ts);
      if (computedMs !== null) step.durationMs = computedMs;
      setStepOutput(
        step,
        text,
        singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
          const it = obj(obj(rec.payload).item);
          const arr = Array.isArray(it.summary_text)
            ? it.summary_text.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            : [];
          return arr.join("\n\n").trim();
        }),
      );
      return;
    }

    if (itemType === "AgentMessage") {
      const text = extractCodexMessageText(item.content) || str(item.text);
      if (!text.trim()) return;
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const phase = str(item.phase);
      const locator = singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
        const it = obj(obj(rec.payload).item);
        return extractCodexMessageText(it.content) || str(it.text);
      });
      if (phase === "commentary") {
        const previewStr = previewText(text, MAX_STEP_PREVIEW_CHARS).preview;
        const previewHash = sha256Hex16(previewStr);
        const dup = turn.steps.some(
          (s) => s.kind === "commentary" && (s.outputCompacted ? s.outputPreviewHash === previewHash : s.outputPreview === previewStr),
        );
        if (!dup) {
          const step = makeStepDraft(turn, "commentary", "Commentary", text, ts);
          setStepOutput(step, text, locator);
        }
      } else if (turn.text !== previewText(text, MAX_TURN_TEXT_CHARS).preview) {
        if (turn.text.trim()) demoteTurnTextToCommentary(turn, ts);
        setTurnText(turn, text, locator);
      }
      return;
    }

    if (itemType === "ContextCompaction") {
      const summary = str(item.summary) || "Context compacted";
      if (currentAssistant) {
        recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
        makeStepDraft(currentAssistant, "compaction", "Compaction", summary, ts);
        markDirty(currentAssistant.turnIndex);
      } else {
        const sysTurn = makeTurnDraft(
          baseTurnIndex + committedDrafts.length,
          "system",
          ts,
          currentModel,
          sawResponseItemMessage,
        );
        recordTurnByteSpan(sysTurn, byteOffset, byteLength, lineNumber);
        setTurnText(sysTurn, summary, null);
        makeStepDraft(sysTurn, "compaction", "Compaction", summary, ts);
        committedDrafts.push(sysTurn);
        markDirty(sysTurn.turnIndex);
      }
    }
  };

  const feed = (o: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number) => {
    const rawType = str(o.type);
    const ts = clampMeta(str(o.timestamp), MAX_TIMESTAMP_CHARS);
    const payload = obj(o.payload);
    const eventType = rawType === "event_msg" ? str(payload.type) : rawType;

    if (eventType === "turn_context") {
      const model = clampMeta(str(payload.model), MAX_MODEL_CHARS);
      if (model) {
        currentModel = model;
        if (currentAssistant) {
          recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
          currentAssistant.model = model;
          markDirty(currentAssistant.turnIndex);
        }
      }
      return;
    }

    if (eventType === "token_usage_record") {
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const tokens = codexUsageToTokens(payload.usage);
      const respId = clampLookupKey(str(payload.response_id) || `line-${lineNumber}`);
      if (tokens) turn.tokenMap.set(respId, tokens);
      return;
    }

    if (eventType === "item_completed") {
      handleItemCompleted(payload, ts, byteOffset, byteLength, lineNumber);
      return;
    }

    if (rawType === "event_msg") {
      if (eventType === "user_message") {
        const text = str(payload.message) || str(payload.text);
        if (!text || isSyntheticCodexMessage(text)) return;
        const textHash = sha256Hex16(text);
        if (sawResponseItemMessage && textHash === lastUserTextHash) return;
        flushAssistant();
        lastUserTextHash = textHash;
        const userTurn = makeTurnDraft(
          baseTurnIndex + committedDrafts.length,
          "user",
          ts,
          currentModel,
          sawResponseItemMessage,
        );
        recordTurnByteSpan(userTurn, byteOffset, byteLength, lineNumber);
        setTurnText(
          userTurn,
          text,
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
            const p = obj(rec.payload);
            return str(p.message) || str(p.text);
          }),
        );
        committedDrafts.push(userTurn);
        markDirty(userTurn.turnIndex);
        return;
      }
      if (eventType === "agent_message") {
        const text = str(payload.message) || str(payload.text);
        if (!text.trim()) return;
        const turn = ensureAssistant(ts);
        recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
        if (turn.text === previewText(text, MAX_TURN_TEXT_CHARS).preview) return;
        if (turn.text.trim()) demoteTurnTextToCommentary(turn, ts);
        setTurnText(
          turn,
          text,
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
            const p = obj(rec.payload);
            return str(p.message) || str(p.text);
          }),
        );
        return;
      }
      return;
    }

    if (rawType !== "response_item") return;
    const pType = str(payload.type);

    if (pType === "message") {
      const role = str(payload.role);
      const text = extractCodexMessageText(payload.content);
      if (role === "user") {
        if (!text || isSyntheticCodexMessage(text)) return;
        const prevSawResp = sawResponseItemMessage;
        sawResponseItemMessage = true;
        flushAssistant();
        lastUserTextHash = sha256Hex16(text);
        const userTurn = makeTurnDraft(
          baseTurnIndex + committedDrafts.length,
          "user",
          ts,
          currentModel,
          prevSawResp,
        );
        recordTurnByteSpan(userTurn, byteOffset, byteLength, lineNumber);
        setTurnText(
          userTurn,
          text,
          singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) =>
            extractCodexMessageText(obj(rec.payload).content),
          ),
        );
        committedDrafts.push(userTurn);
        markDirty(userTurn.turnIndex);
      } else if (role === "assistant") {
        if (!text.trim()) return;
        const prevSawResp = sawResponseItemMessage;
        sawResponseItemMessage = true;
        const turn = ensureAssistant(ts, prevSawResp);
        recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
        const phase = str(payload.phase);
        const locator = singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) =>
          extractCodexMessageText(obj(rec.payload).content),
        );
        if (phase === "commentary") {
          const step = makeStepDraft(turn, "commentary", "Commentary", text, ts);
          setStepOutput(step, text, locator);
        } else {
          if (turn.text.trim()) demoteTurnTextToCommentary(turn, ts);
          setTurnText(turn, text, locator);
        }
      }
      return;
    }

    if (pType === "reasoning") {
      const summaryArr = Array.isArray(payload.summary) ? payload.summary : [];
      const contentArr = Array.isArray(payload.content) ? payload.content : [];
      const texts: string[] = [];
      for (const item of [...summaryArr, ...contentArr]) {
        const t = str(obj(item).text);
        if (t.trim()) texts.push(t.trim());
      }
      const joined = texts.join("\n\n");
      if (!joined) return;
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const step = makeStepDraft(turn, "thinking", "Reasoning", joined, ts);
      setStepOutput(
        step,
        joined,
        singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
          const p = obj(rec.payload);
          const all = [
            ...(Array.isArray(p.summary) ? p.summary : []),
            ...(Array.isArray(p.content) ? p.content : []),
          ];
          return all.map((x) => str(obj(x).text).trim()).filter(Boolean).join("\n\n");
        }),
      );
      return;
    }

    if (pType === "function_call" || pType === "custom_tool_call" || pType === "mcp_tool_call") {
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const name = str(payload.name) || pType;
      const rawCallId = str(payload.call_id) || str(payload.id);
      const callId = rawCallId ? clampLookupKey(rawCallId) : "";
      const rawArgs = payload.arguments ?? payload.input ?? "";
      const kind = classifyToolKind(name);
      const summary = summarizeToolArgs(name, rawArgs);
      const step = makeStepDraft(turn, kind, name, summary, ts);
      const formattedArgs = formatToolArgs(rawArgs);
      setStepArgs(
        step,
        formattedArgs,
        singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) => {
          const p = obj(rec.payload);
          return formatToolArgs(p.arguments ?? p.input ?? "");
        }),
      );
      if (callId) pendingCalls.set(callId, step);
      if (kind === "command") recentCommandSteps.push(step);
      return;
    }

    if (pType === "function_call_output" || pType === "custom_tool_call_output" || pType === "mcp_tool_call_output") {
      const rawCallId = str(payload.call_id) || str(payload.id);
      const callId = rawCallId ? clampLookupKey(rawCallId) : "";
      const target = callId ? pendingCalls.get(callId) : undefined;
      const { text, exitCode, durationMs } = extractCodexOutputMeta(payload.output);
      const outMs = parseTimestampMs(ts);
      const locator = singleLineLocator(filePath, "codex", byteOffset, byteLength, (rec) =>
        extractCodexOutputMeta(obj(rec.payload).output).text,
      );
      const isError = exitCode !== null && exitCode !== 0;
      if (target) {
        if (text) setStepOutput(target, text, locator);
        if (exitCode !== null) target.exitCode = exitCode;
        target.status = isError ? "error" : "ok";
        target.resultReceived = true;
        if (durationMs !== null) {
          target.durationMs = durationMs;
        } else if (outMs !== null && target.timestampMs !== null && outMs >= target.timestampMs) {
          target.durationMs = outMs - target.timestampMs;
        }
        markDirty(target.turnIndex);
        const ownerDraft = getDraftByTurnIndex(target.turnIndex);
        if (ownerDraft) {
          recordTurnByteSpan(ownerDraft, byteOffset, byteLength, lineNumber, ownerDraft !== currentAssistant);
        }
        if (callId && target.turnIndex < baseTurnIndex + committedDrafts.length) {
          trackCrossTurnCall(callId, target.turnIndex, byteOffset, byteLength);
        }
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.turnIndex !== target.turnIndex) {
            recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
            if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
          }
        }
      } else if (callId && (compactedPendingCallIds.has(callId) || compactedPendingOverflow)) {
        compactedMutationDetected = true;
      } else if (callId && ignoredCallIds?.has(callId)) {
        // Cross-turn tool output belonging to an earlier turn outside this hydration cluster: skip cleanly.
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
        }
      } else if (text) {
        const turn = ensureAssistant(ts);
        recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
        const step = makeStepDraft(turn, "tool", "Tool Output", text, ts, isError ? "error" : "ok");
        if (exitCode !== null) step.exitCode = exitCode;
        setStepOutput(step, text, locator);
      }
    }
  };

  const compactOlderTurns = (keepTailCount: number, trailingRecord?: JsonRecord | null): number => {
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    const totalCount = committedDrafts.length + (openCommitted ? 1 : 0);
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== totalCount) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    let maxSafeCompacted = committedDrafts.length;
    if (trailingRecord) {
      const rawType = str(trailingRecord.type);
      const payload = obj(trailingRecord.payload);
      const eventType = rawType === "event_msg" ? str(payload.type) : rawType;
      let rawCallId = "";
      if (eventType === "item_completed" && str(obj(payload.item).type) === "CommandExecution") {
        const it = obj(payload.item);
        rawCallId = str(it.call_id) || str(it.id);
      } else if (rawType === "response_item") {
        const pType = str(payload.type);
        if (pType === "function_call_output" || pType === "custom_tool_call_output" || pType === "mcp_tool_call_output") {
          rawCallId = str(payload.call_id) || str(payload.id);
        }
      }
      const callId = rawCallId ? clampLookupKey(rawCallId) : "";
      const step = callId ? pendingCalls.get(callId) : undefined;
      if (step) {
        const localIdx = step.turnIndex - baseTurnIndex;
        if (localIdx >= 0 && localIdx < maxSafeCompacted) maxSafeCompacted = localIdx;
      }
    }
    const targetCompacted = Math.min(
      committedDrafts.length,
      maxSafeCompacted,
      Math.max(finalizer.compactedCount, totalCount - Math.max(0, keepTailCount)),
    );
    if (targetCompacted <= finalizer.compactedCount) return 0;
    const prevCompacted = finalizer.compactedCount;
    const newlyCompacted = finalizer.compactUpTo(targetCompacted, (i) => {
      const d = committedDrafts[i];
      if (!d) return null;
      const spans = d.byteSpans.map((s) => ({ ...s }));
      const ignored = collectIgnoredCrossTurnCallIds(
        crossTurnCallEvents,
        d.turnIndex,
        spans,
        minEvictedCrossTurnByteStart,
        maxEvictedCrossTurnByteEnd,
      );
      return {
        byteStart: d.byteStart,
        byteEnd: d.byteEnd,
        firstLineNumber: d.firstLineNumber,
        byteSpans: spans,
        priorModel: d.priorModel,
        priorSawResponseItemMessage: d.priorSawResponseItemMessage,
        ignoredCrossTurnCallIds: ignored.ids,
        ignoredCrossTurnOverflow: ignored.overflow,
      };
    });
    for (let i = prevCompacted; i < finalizer.compactedCount; i += 1) {
      committedDrafts[i] = null;
    }
    const cutoffTurnIdx = baseTurnIndex + finalizer.compactedCount;
    for (const [k, step] of pendingCalls) {
      if (step.turnIndex < cutoffTurnIdx) {
        recordCompactedPendingCallId(k);
        pendingCalls.delete(k);
      }
    }
    pruneCrossTurnCallEvents(crossTurnCallEvents, committedDrafts, finalizer.compactedCount, currentAssistant);
    return newlyCompacted;
  };

  const compactRetainedSteps = (keepTailSteps: number): number => {
    let compacted = 0;
    for (let i = finalizer.compactedCount; i < committedDrafts.length; i += 1) {
      const d = committedDrafts[i];
      if (!d) continue;
      const c = compactTurnDraftSteps(d, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(d.turnIndex);
      }
    }
    if (currentAssistant) {
      const c = compactTurnDraftSteps(currentAssistant, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(currentAssistant.turnIndex);
      }
    }
    if (compacted > 0) {
      const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    return compacted;
  };

  const needsFullReparse = (): boolean => compactedMutationDetected;

  const recordTouchesCompacted = (rec: JsonRecord): boolean => {
    if (compactedPendingCallIds.size === 0 && !compactedPendingOverflow) return false;
    const rawType = str(rec.type);
    const payload = obj(rec.payload);
    const eventType = rawType === "event_msg" ? str(payload.type) : rawType;
    if (eventType === "item_completed") {
      const item = obj(payload.item);
      if (str(item.type) === "CommandExecution") {
        const rawCallId = str(item.call_id) || str(item.id);
        const callId = rawCallId ? clampLookupKey(rawCallId) : "";
        return Boolean(
          callId && !pendingCalls.has(callId) && (compactedPendingCallIds.has(callId) || compactedPendingOverflow),
        );
      }
      return false;
    }
    if (rawType === "response_item") {
      const pType = str(payload.type);
      if (pType === "function_call_output" || pType === "custom_tool_call_output" || pType === "mcp_tool_call_output") {
        const rawCallId = str(payload.call_id) || str(payload.id);
        const callId = rawCallId ? clampLookupKey(rawCallId) : "";
        return Boolean(
          callId && !pendingCalls.has(callId) && (compactedPendingCallIds.has(callId) || compactedPendingOverflow),
        );
      }
    }
    return false;
  };

  const computeRevisionForId = (localTurnIndex: number, targetId: string): string | null => {
    if (localTurnIndex < 0) return null;
    if (localTurnIndex < committedDrafts.length) {
      const d = committedDrafts[localTurnIndex];
      return d ? computeDraftRevisionForId(d, targetId) : null;
    }
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    if (openCommitted && localTurnIndex === committedDrafts.length) {
      return computeDraftRevisionForId(openCommitted, targetId);
    }
    return null;
  };

  const detachSnapshot = (): void => {
    finalizer.detachForMutation();
  };

  const snapshot = (
    revision: string,
    generation: string,
    knownPrefixRevisions: ReadonlySet<string>,
    trailingLine?: TrailingLineInfo | null,
  ) => {
    const openCommitted = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== committedDrafts.length + (openCommitted ? 1 : 0)) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    const uncompactedDrafts = Math.max(0, committedDrafts.length - finalizer.compactedCount);
    const extraStateBytes =
      pendingCalls.size * 128 +
      recentCommandSteps.length * 64 +
      compactedPendingCallIds.size * 64 +
      crossTurnCallEvents.length * 64 +
      uncompactedDrafts * 160 +
      finalizer.compactedCount * 16;
    if (!trailingLine) {
      return finalizer.buildSnapshot("full", revision, generation, knownPrefixRevisions, extraStateBytes);
    }

    // O(1) copy-on-write snapshot for single trailing line.
    const savedCommittedLen = committedDrafts.length;
    const savedAssistant = currentAssistant;
    const savedModel = currentModel;
    const savedLastUserHash = lastUserTextHash;
    const savedSawResp = sawResponseItemMessage;
    const savedCommands = recentCommandSteps;
    const savedCrossTurnLen = crossTurnCallEvents.length;
    const savedCrossTurnEvents =
      crossTurnCallEvents.length + 64 >= MAX_CROSS_TURN_EVENTS ? crossTurnCallEvents.slice() : null;
    const savedMinEvictedCrossTurnByteStart = minEvictedCrossTurnByteStart;
    const savedMaxEvictedCrossTurnByteEnd = maxEvictedCrossTurnByteEnd;
    const savedMutationDetected = compactedMutationDetected;
    const savedCommittedSlots = new Map<number, TurnDraft>();
    const savedPending = new Map<string, StepDraft | undefined>();
    const stepMap = new Map<StepDraft, StepDraft>();

    if (currentAssistant) {
      currentAssistant = cloneSingleTurnWithStepMap(currentAssistant, stepMap);
    }
    recentCommandSteps = savedCommands.map((s) => stepMap.get(s) ?? s);

    const payload = obj(trailingLine.record.payload);
    const rawCallId = str(payload.call_id) || str(payload.id) || str(obj(payload.item).call_id) || str(obj(payload.item).id);
    const callId = rawCallId ? clampLookupKey(rawCallId) : "";
    if (callId) {
      const existing = pendingCalls.get(callId);
      if (existing) {
        const localIdx = existing.turnIndex - baseTurnIndex;
        if (!stepMap.has(existing) && localIdx >= finalizer.compactedCount && localIdx < savedCommittedLen) {
          const orig = committedDrafts[localIdx];
          if (orig) {
            savedCommittedSlots.set(localIdx, orig);
            committedDrafts[localIdx] = cloneSingleTurnWithStepMap(orig, stepMap);
          }
        }
        const mapped = stepMap.get(existing);
        if (mapped) {
          savedPending.set(callId, existing);
          pendingCalls.set(callId, mapped);
        }
      } else {
        savedPending.set(callId, undefined);
      }
    }

    try {
      feed(trailingLine.record, trailingLine.byteOffset, trailingLine.byteLength, trailingLine.lineNumber);
      const openNow = currentAssistant && (currentAssistant.text || currentAssistant.steps.length > 0) ? currentAssistant : null;
      const replacedTurns = new Map<number, TurnDraft>();
      for (const localIdx of dirtyTurns) {
        if (localIdx < committedDrafts.length) {
          const draft = committedDrafts[localIdx];
          if (draft) replacedTurns.set(localIdx, draft);
        } else if (openNow && localIdx === openNow.turnIndex - baseTurnIndex) {
          replacedTurns.set(localIdx, openNow);
        }
      }
      return finalizer.buildSnapshot("full", revision, generation, knownPrefixRevisions, extraStateBytes, {
        totalCount: committedDrafts.length + (openNow ? 1 : 0),
        replacedTurns,
      });
    } finally {
      dirtyTurns.clear();
      committedDrafts.length = savedCommittedLen;
      for (const [idx, orig] of savedCommittedSlots) committedDrafts[idx] = orig;
      currentAssistant = savedAssistant;
      currentModel = savedModel;
      lastUserTextHash = savedLastUserHash;
      sawResponseItemMessage = savedSawResp;
      recentCommandSteps = savedCommands;
      if (savedCrossTurnEvents !== null) {
        crossTurnCallEvents.splice(0, crossTurnCallEvents.length, ...savedCrossTurnEvents);
      } else {
        crossTurnCallEvents.length = savedCrossTurnLen;
      }
      minEvictedCrossTurnByteStart = savedMinEvictedCrossTurnByteStart;
      maxEvictedCrossTurnByteEnd = savedMaxEvictedCrossTurnByteEnd;
      compactedMutationDetected = savedMutationDetected;
      for (const [k, orig] of savedPending) {
        if (orig === undefined) pendingCalls.delete(k);
        else pendingCalls.set(k, orig);
      }
    }
  };

  return {
    feed,
    snapshot,
    compactOlderTurns,
    compactRetainedSteps,
    needsFullReparse,
    recordTouchesCompacted,
    computeRevisionForId,
    detachSnapshot,
    flushOpenTurn: flushAssistant,
  };
}

interface PendingAgyTool {
  callId: string | null;
  expectedStepIndex: number | null;
  step: StepDraft;
}

const AGY_NON_TERMINAL_STATUSES = new Set([
  "RUNNING",
  "PENDING",
  "IN_PROGRESS",
  "QUEUED",
  "WAITING",
  "STARTED",
  "STREAMING",
]);

function isAgyNonTerminalStatus(statusRaw: string): boolean {
  return Boolean(statusRaw) && AGY_NON_TERMINAL_STATUSES.has(statusRaw);
}

function createAntigravityParser(
  filePath: string,
  sourceFile: ConversationSourceFile,
  isChild: boolean,
  options: {
    baseTurnIndex?: number;
    initialSawConversational?: boolean;
    ignoredCallIds?: ReadonlySet<string>;
    ignoredStepIndices?: ReadonlySet<number>;
  } = {},
): IncrementalParser {
  const baseTurnIndex = options.baseTurnIndex ?? 0;
  const ignoredCallIds = options.ignoredCallIds;
  const ignoredStepIndices = options.ignoredStepIndices;
  const committedDrafts: Array<TurnDraft | null> = [];
  let currentAssistant: TurnDraft | null = null;
  let pendingTools: PendingAgyTool[] = [];
  let pendingBoardReply = "";
  let sawConversational = options.initialSawConversational ?? false;
  const compactedPendingCallIds = new Set<string>();
  let compactedPendingOverflow = false;
  const compactedPendingStepIndices = new Set<number>();
  let compactedPendingStepOverflow = false;
  let compactedMutationDetected = false;
  const crossTurnCallEvents: CrossTurnCallEvent[] = [];
  let minEvictedCrossTurnCallByteStart = Number.POSITIVE_INFINITY;
  let maxEvictedCrossTurnCallByteEnd = -1;
  const crossTurnStepEvents: CrossTurnStepEvent[] = [];
  let minEvictedCrossTurnStepByteStart = Number.POSITIVE_INFINITY;
  let maxEvictedCrossTurnStepByteEnd = -1;
  const finalizer = new IncrementalFinalizer();
  const dirtyTurns = new Set<number>();

  const trackCrossTurnCall = (callId: string, ownerTurnIndex: number, byteOffset: number, byteLength: number) => {
    const evicted = recordCrossTurnEvent(crossTurnCallEvents, callId, ownerTurnIndex, byteOffset, byteLength);
    if (evicted) {
      if (evicted.byteOffset < minEvictedCrossTurnCallByteStart) minEvictedCrossTurnCallByteStart = evicted.byteOffset;
      if (evicted.byteEnd > maxEvictedCrossTurnCallByteEnd) maxEvictedCrossTurnCallByteEnd = evicted.byteEnd;
    }
  };

  const trackCrossTurnStep = (stepIndex: number, ownerTurnIndex: number, byteOffset: number, byteLength: number) => {
    const evicted = recordCrossTurnStepEvent(crossTurnStepEvents, stepIndex, ownerTurnIndex, byteOffset, byteLength);
    if (evicted) {
      if (evicted.byteOffset < minEvictedCrossTurnStepByteStart) minEvictedCrossTurnStepByteStart = evicted.byteOffset;
      if (evicted.byteEnd > maxEvictedCrossTurnStepByteEnd) maxEvictedCrossTurnStepByteEnd = evicted.byteEnd;
    }
  };

  const recordCompactedPendingCallId = (callId: string) => {
    if (!callId) return;
    if (compactedPendingCallIds.size < MAX_COMPACTED_PENDING_CALL_IDS) {
      compactedPendingCallIds.add(callId);
    } else {
      compactedPendingOverflow = true;
    }
  };

  const recordCompactedPendingStepIndex = (stepIndex: number) => {
    if (stepIndex < 0) return;
    if (compactedPendingStepIndices.size < MAX_COMPACTED_PENDING_CALL_IDS) {
      compactedPendingStepIndices.add(stepIndex);
    } else {
      compactedPendingStepOverflow = true;
    }
  };

  const markDirty = (turnIndex: number) => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx >= finalizer.compactedCount) dirtyTurns.add(localIdx);
  };

  const getDraftByTurnIndex = (turnIndex: number): TurnDraft | null => {
    const localIdx = turnIndex - baseTurnIndex;
    if (localIdx < 0) return null;
    if (localIdx < committedDrafts.length) return committedDrafts[localIdx];
    if (currentAssistant && currentAssistant.turnIndex === turnIndex) return currentAssistant;
    return null;
  };

  const flushAssistant = () => {
    if (currentAssistant) {
      if (!currentAssistant.text && pendingBoardReply) {
        setTurnText(currentAssistant, pendingBoardReply, null);
      }
      if (currentAssistant.text || currentAssistant.steps.length > 0) {
        markDirty(currentAssistant.turnIndex);
        committedDrafts.push(currentAssistant);
      }
    }
    currentAssistant = null;
    // Drop only unaddressable FIFO-only pending tools on turn boundary; preserve explicit `callId` / `expectedStepIndex`
    // tools so late cross-turn AGY results attach cleanly to their originating turn.
    pendingTools = pendingTools.filter((item) => item.callId !== null || item.expectedStepIndex !== null);
    pendingBoardReply = "";
  };

  const ensureAssistant = (ts: string | null): TurnDraft => {
    if (!currentAssistant) {
      currentAssistant = makeTurnDraft(baseTurnIndex + committedDrafts.length, "assistant", ts);
    } else {
      touchTimestamp(currentAssistant, ts);
    }
    markDirty(currentAssistant.turnIndex);
    return currentAssistant;
  };

  const feed = (o: JsonRecord, byteOffset: number, byteLength: number, lineNumber: number) => {
    const type = str(o.type);
    const ts = clampMeta(str(o.created_at) || str(o.timestamp), MAX_TIMESTAMP_CHARS);
    const stepIdx = typeof o.step_index === "number" && Number.isInteger(o.step_index) ? o.step_index : -1;

    if (type === "USER_INPUT") {
      sawConversational = true;
      const rawContent = str(o.content);
      const text = extractAntigravityUserText(rawContent);
      if (!text) return;
      flushAssistant();
      const userTurn = makeTurnDraft(baseTurnIndex + committedDrafts.length, "user", ts);
      recordTurnByteSpan(userTurn, byteOffset, byteLength, lineNumber);
      setTurnText(
        userTurn,
        text,
        singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) =>
          extractAntigravityUserText(str(rec.content)),
        ),
      );
      committedDrafts.push(userTurn);
      markDirty(userTurn.turnIndex);
      return;
    }

    if (type === "SYSTEM_MESSAGE") {
      const parsedSys = parseAntigravitySystemMessage(str(o.content));
      const isInitialDelegation =
        !sawConversational &&
        stepIdx === 0 &&
        Boolean(parsedSys?.hasEnvelope) &&
        (Boolean(parsedSys?.isDelegation) || isChild);
      if (parsedSys && parsedSys.sender !== "system" && parsedSys.body && (parsedSys.isAssignment || isInitialDelegation)) {
        flushAssistant();
        const userTurn = makeTurnDraft(baseTurnIndex + committedDrafts.length, "user", ts);
        recordTurnByteSpan(userTurn, byteOffset, byteLength, lineNumber);
        setTurnText(
          userTurn,
          parsedSys.body,
          singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) =>
            parseAntigravitySystemMessage(str(rec.content))?.body ?? str(rec.content),
          ),
        );
        committedDrafts.push(userTurn);
        markDirty(userTurn.turnIndex);
      }
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      sawConversational = true;
      const turn = ensureAssistant(ts);
      recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
      const model = clampMeta(str(o.model), MAX_MODEL_CHARS);
      if (model) turn.model = model;
      const tokens = normalizeAntigravityTokens(o);
      if (tokens.input !== null || tokens.output !== null || tokens.total !== null) {
        const reqKey = clampLookupKey(str(o.request_id) || str(o.generation_id) || `step-${stepIdx}-${lineNumber}`);
        turn.tokenMap.set(reqKey, tokens);
      }

      const thinking = str(o.thinking).trim();
      if (thinking) {
        const thinkStep = makeStepDraft(turn, "thinking", "Thinking", thinking, ts);
        setStepOutput(
          thinkStep,
          thinking,
          singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) => str(rec.thinking).trim()),
        );
      }

      const statusRaw = str(o.status).toUpperCase();
      const statusCode = nonNegInt(o.status_code);
      if (statusRaw === "ERROR" || (statusCode !== null && statusCode >= 400)) {
        const errDetail = str(o.error) || str(o.content) || (statusCode !== null ? `HTTP ${statusCode}` : "Planner error");
        const errStep = makeStepDraft(turn, "error", "Model Error", errDetail, ts, "error");
        setStepOutput(
          errStep,
          errDetail,
          singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) => {
            const code = nonNegInt(rec.status_code);
            return str(rec.error) || str(rec.content) || (code !== null ? `HTTP ${code}` : "Planner error");
          }),
        );
      }

      const toolCalls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      if (toolCalls.length > 0 && turn.text.trim()) {
        demoteTurnTextToCommentary(turn, ts);
      }
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = obj(toolCalls[i]);
        const name = str(call.name) || "Tool";
        const rawCallId = str(call.call_id).trim() || str(call.id).trim();
        const callId = rawCallId ? clampLookupKey(rawCallId) : null;
        const kind = classifyToolKind(name);
        const callIndex = i;
        const summary = summarizeToolArgs(name, call.args);
        const step = makeStepDraft(turn, kind, name, summary, ts);
        const formattedArgs = formatToolArgs(call.args);
        if (formattedArgs) {
          setStepArgs(
            step,
            formattedArgs,
            singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) => {
              const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
              return formatToolArgs(obj(calls[callIndex]).args);
            }),
          );
        }
        pendingTools.push({
          callId,
          expectedStepIndex: stepIdx >= 0 ? stepIdx + 1 + i : null,
          step,
        });
      }

      const replyText = str(o.content).trim();
      if (replyText) {
        const locator = singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) => str(rec.content).trim());
        if (toolCalls.length > 0) {
          const commStep = makeStepDraft(turn, "commentary", "Commentary", replyText, ts);
          setStepOutput(commStep, replyText, locator);
        } else {
          if (turn.text.trim()) demoteTurnTextToCommentary(turn, ts);
          setTurnText(turn, replyText, locator);
        }
      } else if (toolCalls.length > 0) {
        const boardReply = extractAgyBoardReply(toolCalls);
        if (boardReply) pendingBoardReply = boardReply;
      }
      return;
    }

    if (type === "GENERIC") {
      const statusRaw = str(o.status).toUpperCase();
      const nonTerminal = isAgyNonTerminalStatus(statusRaw);
      const rawCallId = str(o.call_id).trim() || str(o.tool_call_id).trim();
      const callId = rawCallId ? clampLookupKey(rawCallId) : null;
      const errText = str(o.error).trim();
      const bodyText = str(o.content);
      const combined = errText && bodyText ? `${errText}\n\n${bodyText}` : errText || bodyText;
      const exitCode = extractExitCodeFromText(combined);
      const durationMs = parseAgyCommandDurationMs(combined);
      const status: ConversationStepStatus = nonTerminal
        ? "running"
        : statusRaw === "ABORTED" || statusRaw === "CANCELED" || statusRaw === "CANCELLED"
          ? "aborted"
          : statusRaw === "ERROR" || statusRaw === "FAILED" || statusRaw === "INVALID" || Boolean(errText) || (exitCode !== null && exitCode !== 0)
            ? "error"
            : "ok";
      const locator = singleLineLocator(filePath, "antigravity", byteOffset, byteLength, (rec) => {
        const e = str(rec.error).trim();
        const c = str(rec.content);
        return e && c ? `${e}\n\n${c}` : e || c;
      });

      // Strict attribution rules:
      // 1. Explicit `callId` is authoritative — NEVER fall through to `step_index` or FIFO.
      // 2. Explicit `step_index` (with no `callId`) matches ONLY by `expectedStepIndex` — NEVER falls through to FIFO.
      // 3. FIFO is reserved strictly for records lacking BOTH `callId` and `step_index` within the active `currentAssistant` turn.
      let matchedIndex = -1;
      if (callId) {
        matchedIndex = pendingTools.findIndex((item) => item.callId === callId);
      } else if (stepIdx >= 0) {
        matchedIndex = pendingTools.findIndex((item) => item.expectedStepIndex === stepIdx);
      } else if (currentAssistant && pendingTools.length > 0) {
        const curTurnIdx = currentAssistant.turnIndex;
        matchedIndex = pendingTools.findIndex(
          (item) => item.step.turnIndex === curTurnIdx && item.callId === null && item.expectedStepIndex === null,
        );
        if (matchedIndex === -1) {
          matchedIndex = pendingTools.findIndex((item) => item.step.turnIndex === curTurnIdx);
        }
      }

      if (matchedIndex >= 0) {
        const entry = pendingTools[matchedIndex];
        if (!nonTerminal) {
          pendingTools.splice(matchedIndex, 1);
          entry.step.resultReceived = true;
        }
        const { step } = entry;
        step.status = status;
        if (exitCode !== null) step.exitCode = exitCode;
        if (durationMs !== null) {
          step.durationMs = durationMs;
        } else {
          const genMs = parseTimestampMs(ts);
          if (genMs !== null && step.timestampMs !== null && genMs >= step.timestampMs) {
            step.durationMs = genMs - step.timestampMs;
          }
        }
        if (combined) setStepOutput(step, combined, locator);
        markDirty(step.turnIndex);
        const ownerDraft = getDraftByTurnIndex(step.turnIndex);
        if (ownerDraft) {
          recordTurnByteSpan(ownerDraft, byteOffset, byteLength, lineNumber, ownerDraft !== currentAssistant);
        }
        if (step.turnIndex < baseTurnIndex + committedDrafts.length) {
          if (callId) {
            trackCrossTurnCall(callId, step.turnIndex, byteOffset, byteLength);
          } else if (stepIdx >= 0) {
            trackCrossTurnStep(stepIdx, step.turnIndex, byteOffset, byteLength);
          }
        }
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.turnIndex !== step.turnIndex) {
            recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
            if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
          }
        }
      } else if (callId && (compactedPendingCallIds.has(callId) || compactedPendingOverflow)) {
        compactedMutationDetected = true;
      } else if (!callId && stepIdx >= 0 && (compactedPendingStepIndices.has(stepIdx) || compactedPendingStepOverflow)) {
        compactedMutationDetected = true;
      } else if (callId && ignoredCallIds?.has(callId)) {
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
        }
      } else if (!callId && stepIdx >= 0 && ignoredStepIndices?.has(stepIdx)) {
        if (currentAssistant) {
          const prevEndTs = currentAssistant.endTimestamp;
          touchTimestamp(currentAssistant, ts);
          if (currentAssistant.endTimestamp !== prevEndTs) markDirty(currentAssistant.turnIndex);
        }
      } else if (combined) {
        const turn = ensureAssistant(ts);
        recordTurnByteSpan(turn, byteOffset, byteLength, lineNumber);
        const step = makeStepDraft(turn, "tool", str(o.name) || "Tool Output", combined, ts, status);
        if (exitCode !== null) step.exitCode = exitCode;
        if (durationMs !== null) step.durationMs = durationMs;
        setStepOutput(step, combined, locator);
      }
      return;
    }

    if (type === "CHECKPOINT") {
      const summary = str(o.content).trim() || "Checkpoint / Context compaction";
      if (currentAssistant) {
        recordTurnByteSpan(currentAssistant, byteOffset, byteLength, lineNumber);
        makeStepDraft(currentAssistant, "compaction", "Checkpoint", summary, ts);
        markDirty(currentAssistant.turnIndex);
      } else {
        const sysTurn = makeTurnDraft(baseTurnIndex + committedDrafts.length, "system", ts);
        recordTurnByteSpan(sysTurn, byteOffset, byteLength, lineNumber);
        setTurnText(sysTurn, clip(summary, SUMMARY_MAX_CHARS), null);
        makeStepDraft(sysTurn, "compaction", "Checkpoint", summary, ts);
        committedDrafts.push(sysTurn);
        markDirty(sysTurn.turnIndex);
      }
    }
  };

  const materializeOpen = (openTurn: TurnDraft | null, boardReply: string): TurnDraft | null => {
    if (!openTurn) return null;
    if (!openTurn.text && boardReply) {
      const copy: TurnDraft = {
        ...openTurn,
        tokenMap: new Map(openTurn.tokenMap),
        byteSpans: openTurn.byteSpans.map((s) => ({ ...s })),
        steps: openTurn.steps.map((s) => ({ ...s })),
      };
      setTurnText(copy, boardReply, null);
      return copy;
    }
    return openTurn.text || openTurn.steps.length > 0 ? openTurn : null;
  };

  const compactOlderTurns = (keepTailCount: number, trailingRecord?: JsonRecord | null): number => {
    const openCommitted = materializeOpen(currentAssistant, pendingBoardReply);
    const totalCount = committedDrafts.length + (openCommitted ? 1 : 0);
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== totalCount) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    let maxSafeCompacted = committedDrafts.length;
    if (trailingRecord && str(trailingRecord.type) === "GENERIC") {
      const rawCid = str(trailingRecord.call_id).trim() || str(trailingRecord.tool_call_id).trim();
      const cid = rawCid ? clampLookupKey(rawCid) : "";
      const sIdx =
        typeof trailingRecord.step_index === "number" && Number.isInteger(trailingRecord.step_index)
          ? trailingRecord.step_index
          : -1;
      const targetItem = cid
        ? pendingTools.find((item) => item.callId === cid)
        : sIdx >= 0
          ? pendingTools.find((item) => item.expectedStepIndex === sIdx)
          : undefined;
      if (targetItem) {
        const localIdx = targetItem.step.turnIndex - baseTurnIndex;
        if (localIdx >= 0 && localIdx < maxSafeCompacted) maxSafeCompacted = localIdx;
      }
    }
    const targetCompacted = Math.min(
      committedDrafts.length,
      maxSafeCompacted,
      Math.max(finalizer.compactedCount, totalCount - Math.max(0, keepTailCount)),
    );
    if (targetCompacted <= finalizer.compactedCount) return 0;
    const prevCompacted = finalizer.compactedCount;
    const newlyCompacted = finalizer.compactUpTo(targetCompacted, (i) => {
      const d = committedDrafts[i];
      if (!d) return null;
      const spans = d.byteSpans.map((s) => ({ ...s }));
      const ignoredCalls = collectIgnoredCrossTurnCallIds(
        crossTurnCallEvents,
        d.turnIndex,
        spans,
        minEvictedCrossTurnCallByteStart,
        maxEvictedCrossTurnCallByteEnd,
      );
      const ignoredSteps = collectIgnoredCrossTurnStepIndices(
        crossTurnStepEvents,
        d.turnIndex,
        spans,
        minEvictedCrossTurnStepByteStart,
        maxEvictedCrossTurnStepByteEnd,
      );
      return {
        byteStart: d.byteStart,
        byteEnd: d.byteEnd,
        firstLineNumber: d.firstLineNumber,
        byteSpans: spans,
        priorModel: d.priorModel,
        priorSawResponseItemMessage: d.priorSawResponseItemMessage,
        ignoredCrossTurnCallIds: ignoredCalls.ids,
        ignoredCrossTurnStepIndices: ignoredSteps.ids,
        ignoredCrossTurnOverflow: ignoredCalls.overflow || ignoredSteps.overflow,
      };
    });
    for (let i = prevCompacted; i < finalizer.compactedCount; i += 1) {
      committedDrafts[i] = null;
    }
    const cutoffTurnIdx = baseTurnIndex + finalizer.compactedCount;
    const keptPending: PendingAgyTool[] = [];
    for (const item of pendingTools) {
      if (item.step.turnIndex < cutoffTurnIdx) {
        if (!item.step.resultReceived) {
          if (item.callId) recordCompactedPendingCallId(item.callId);
          if (item.expectedStepIndex !== null) recordCompactedPendingStepIndex(item.expectedStepIndex);
        }
      } else {
        keptPending.push(item);
      }
    }
    pendingTools = keptPending;
    pruneCrossTurnCallEvents(crossTurnCallEvents, committedDrafts, finalizer.compactedCount, currentAssistant);
    pruneCrossTurnCallEvents(crossTurnStepEvents, committedDrafts, finalizer.compactedCount, currentAssistant);
    return newlyCompacted;
  };

  const compactRetainedSteps = (keepTailSteps: number): number => {
    let compacted = 0;
    for (let i = finalizer.compactedCount; i < committedDrafts.length; i += 1) {
      const d = committedDrafts[i];
      if (!d) continue;
      const c = compactTurnDraftSteps(d, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(d.turnIndex);
      }
    }
    if (currentAssistant) {
      const c = compactTurnDraftSteps(currentAssistant, keepTailSteps);
      if (c > 0) {
        compacted += c;
        markDirty(currentAssistant.turnIndex);
      }
    }
    if (compacted > 0) {
      const openCommitted = materializeOpen(currentAssistant, pendingBoardReply);
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    return compacted;
  };

  const needsFullReparse = (): boolean => compactedMutationDetected;

  const recordTouchesCompacted = (rec: JsonRecord): boolean => {
    if (
      compactedPendingCallIds.size === 0 &&
      !compactedPendingOverflow &&
      compactedPendingStepIndices.size === 0 &&
      !compactedPendingStepOverflow
    ) {
      return false;
    }
    if (str(rec.type) !== "GENERIC") return false;
    const rawCallId = str(rec.call_id).trim() || str(rec.tool_call_id).trim();
    const callId = rawCallId ? clampLookupKey(rawCallId) : "";
    if (callId) {
      if (pendingTools.some((item) => item.callId === callId)) return false;
      return compactedPendingCallIds.has(callId) || compactedPendingOverflow;
    }
    const stepIdx = typeof rec.step_index === "number" && Number.isInteger(rec.step_index) ? rec.step_index : -1;
    if (stepIdx >= 0) {
      if (pendingTools.some((item) => item.expectedStepIndex === stepIdx)) return false;
      return compactedPendingStepIndices.has(stepIdx) || compactedPendingStepOverflow;
    }
    return false;
  };

  const computeRevisionForId = (localTurnIndex: number, targetId: string): string | null => {
    if (localTurnIndex < 0) return null;
    if (localTurnIndex < committedDrafts.length) {
      const d = committedDrafts[localTurnIndex];
      return d ? computeDraftRevisionForId(d, targetId) : null;
    }
    const openCommitted = materializeOpen(currentAssistant, pendingBoardReply);
    if (openCommitted && localTurnIndex === committedDrafts.length) {
      return computeDraftRevisionForId(openCommitted, targetId);
    }
    return null;
  };

  const detachSnapshot = (): void => {
    finalizer.detachForMutation();
  };

  const snapshot = (
    revision: string,
    generation: string,
    knownPrefixRevisions: ReadonlySet<string>,
    trailingLine?: TrailingLineInfo | null,
  ) => {
    const openCommitted = materializeOpen(currentAssistant, pendingBoardReply);
    if (dirtyTurns.size > 0 || finalizer.finalizedTurns.length !== committedDrafts.length + (openCommitted ? 1 : 0)) {
      finalizer.syncDirty(committedDrafts, openCommitted, dirtyTurns);
      dirtyTurns.clear();
    }
    const uncompactedDrafts = Math.max(0, committedDrafts.length - finalizer.compactedCount);
    const extraStateBytes =
      pendingTools.length * 128 +
      pendingBoardReply.length * 2 +
      (compactedPendingCallIds.size + compactedPendingStepIndices.size) * 64 +
      (crossTurnCallEvents.length + crossTurnStepEvents.length) * 64 +
      uncompactedDrafts * 160 +
      finalizer.compactedCount * 16;
    if (!trailingLine) {
      return finalizer.buildSnapshot(sourceFile, revision, generation, knownPrefixRevisions, extraStateBytes);
    }

    // O(1) copy-on-write snapshot for single trailing line: clone currentAssistant + any earlier committed turn referenced by trailing GENERIC.
    const savedCommittedLen = committedDrafts.length;
    const savedAssistant = currentAssistant;
    const savedPending = pendingTools;
    const savedBoardReply = pendingBoardReply;
    const savedSawConv = sawConversational;
    const savedCrossTurnLen = crossTurnCallEvents.length;
    const savedCrossTurnCallEvents =
      crossTurnCallEvents.length + 64 >= MAX_CROSS_TURN_EVENTS ? crossTurnCallEvents.slice() : null;
    const savedMinEvictedCrossTurnCallByteStart = minEvictedCrossTurnCallByteStart;
    const savedMaxEvictedCrossTurnCallByteEnd = maxEvictedCrossTurnCallByteEnd;
    const savedCrossStepLen = crossTurnStepEvents.length;
    const savedCrossTurnStepEvents =
      crossTurnStepEvents.length + 64 >= MAX_CROSS_TURN_EVENTS ? crossTurnStepEvents.slice() : null;
    const savedMinEvictedCrossTurnStepByteStart = minEvictedCrossTurnStepByteStart;
    const savedMaxEvictedCrossTurnStepByteEnd = maxEvictedCrossTurnStepByteEnd;
    const savedMutationDetected = compactedMutationDetected;
    const savedCommittedSlots = new Map<number, TurnDraft>();
    const stepMap = new Map<StepDraft, StepDraft>();
    if (currentAssistant) {
      currentAssistant = cloneSingleTurnWithStepMap(currentAssistant, stepMap);
    }
    const rec = trailingLine.record;
    if (str(rec.type) === "GENERIC") {
      const rawCid = str(rec.call_id).trim() || str(rec.tool_call_id).trim();
      const cid = rawCid ? clampLookupKey(rawCid) : "";
      const sIdx = typeof rec.step_index === "number" && Number.isInteger(rec.step_index) ? rec.step_index : -1;
      const targetItem = cid
        ? savedPending.find((item) => item.callId === cid)
        : sIdx >= 0
          ? savedPending.find((item) => item.expectedStepIndex === sIdx)
          : undefined;
      if (targetItem && !stepMap.has(targetItem.step)) {
        const localIdx = targetItem.step.turnIndex - baseTurnIndex;
        if (localIdx >= finalizer.compactedCount && localIdx < savedCommittedLen) {
          const orig = committedDrafts[localIdx];
          if (orig) {
            savedCommittedSlots.set(localIdx, orig);
            committedDrafts[localIdx] = cloneSingleTurnWithStepMap(orig, stepMap);
          }
        }
      }
    }
    pendingTools = savedPending.map((p) => ({ ...p, step: stepMap.get(p.step) ?? p.step }));

    try {
      feed(trailingLine.record, trailingLine.byteOffset, trailingLine.byteLength, trailingLine.lineNumber);
      const openNow = materializeOpen(currentAssistant, pendingBoardReply);
      const replacedTurns = new Map<number, TurnDraft>();
      for (const localIdx of dirtyTurns) {
        if (localIdx < committedDrafts.length) {
          const draft = committedDrafts[localIdx];
          if (draft) replacedTurns.set(localIdx, draft);
        } else if (openNow && localIdx === openNow.turnIndex - baseTurnIndex) {
          replacedTurns.set(localIdx, openNow);
        }
      }
      return finalizer.buildSnapshot(sourceFile, revision, generation, knownPrefixRevisions, extraStateBytes, {
        totalCount: committedDrafts.length + (openNow ? 1 : 0),
        replacedTurns,
      });
    } finally {
      dirtyTurns.clear();
      committedDrafts.length = savedCommittedLen;
      for (const [idx, orig] of savedCommittedSlots) committedDrafts[idx] = orig;
      currentAssistant = savedAssistant;
      pendingTools = savedPending;
      pendingBoardReply = savedBoardReply;
      sawConversational = savedSawConv;
      if (savedCrossTurnCallEvents !== null) {
        crossTurnCallEvents.splice(0, crossTurnCallEvents.length, ...savedCrossTurnCallEvents);
      } else {
        crossTurnCallEvents.length = savedCrossTurnLen;
      }
      minEvictedCrossTurnCallByteStart = savedMinEvictedCrossTurnCallByteStart;
      maxEvictedCrossTurnCallByteEnd = savedMaxEvictedCrossTurnCallByteEnd;
      if (savedCrossTurnStepEvents !== null) {
        crossTurnStepEvents.splice(0, crossTurnStepEvents.length, ...savedCrossTurnStepEvents);
      } else {
        crossTurnStepEvents.length = savedCrossStepLen;
      }
      minEvictedCrossTurnStepByteStart = savedMinEvictedCrossTurnStepByteStart;
      maxEvictedCrossTurnStepByteEnd = savedMaxEvictedCrossTurnStepByteEnd;
      compactedMutationDetected = savedMutationDetected;
    }
  };

  return {
    feed,
    snapshot,
    compactOlderTurns,
    compactRetainedSteps,
    needsFullReparse,
    recordTouchesCompacted,
    computeRevisionForId,
    detachSnapshot,
    flushOpenTurn: flushAssistant,
  };
}

function buildFallbackConversation(session: CatalogSession): ParsedConversation {
  const messages = session.antigravityFallbackPreview ?? [];
  const hash = createHash("sha256");
  const finalizer = new IncrementalFinalizer();
  const drafts: TurnDraft[] = [];
  const dirty = new Set<number>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    hash.update(msg.role).update("\0").update(msg.text).update("\0").update(msg.timestamp ?? "").update("\n");
    const turn = makeTurnDraft(i, msg.role, msg.timestamp);
    setTurnText(turn, msg.text, null);
    drafts.push(turn);
    dirty.add(i);
  }
  const digest16 = hash.digest("hex").slice(0, 16);
  const revision = formatContentRevision("fallback", 0, messages.length, digest16);
  const generation = formatGeneration("fallback", 0, digest16);
  finalizer.syncDirty(drafts, null, dirty);
  return finalizer.buildSnapshot("fallback", revision, generation, new Set([revision])).parsed;
}

async function resolveConversationCandidates(session: CatalogSession): Promise<SourceCandidate[]> {
  const probe = async (path: string, sourceFile: ConversationSourceFile): Promise<SourceCandidate | null> => {
    try {
      await assertContained(session.root.real, path, session.provider);
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) return null;
      return { filePath: path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, sourceFile };
    } catch {
      return null;
    }
  };

  if (session.provider === "claude" || session.provider === "codex") {
    const hit = await probe(session.transcript.path, "full");
    return hit ? [hit] : [];
  }

  // Antigravity: prefer `transcript_full.jsonl`, falling through to `transcript.jsonl` if full yields 0 turns.
  const rawCandidates: Array<{ path: string; sourceFile: ConversationSourceFile }> = [];
  const brainLogsDir = join(session.sessionDir ?? join(session.root.real, "brain", session.sessionId), ".system_generated", "logs");
  rawCandidates.push({ path: join(brainLogsDir, "transcript_full.jsonl"), sourceFile: "full" });
  if (session.antigravityPreviewPath) {
    rawCandidates.push({
      path: session.antigravityPreviewPath,
      sourceFile: basename(session.antigravityPreviewPath) === "transcript_full.jsonl" ? "full" : "compact",
    });
  }
  if (session.antigravityTranscriptPath) {
    const siblingFull = join(dirname(session.antigravityTranscriptPath), "transcript_full.jsonl");
    rawCandidates.push({ path: siblingFull, sourceFile: "full" });
    rawCandidates.push({
      path: session.antigravityTranscriptPath,
      sourceFile: basename(session.antigravityTranscriptPath) === "transcript_full.jsonl" ? "full" : "compact",
    });
  }
  rawCandidates.push({ path: join(brainLogsDir, "transcript.jsonl"), sourceFile: "compact" });

  const seen = new Set<string>();
  const resolved: SourceCandidate[] = [];
  for (const candidate of rawCandidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    const hit = await probe(candidate.path, candidate.sourceFile);
    if (hit) resolved.push(hit);
  }
  return resolved;
}

function matchesConversationSearch(turn: ConversationTurn, terms: readonly string[], includeThinking: boolean): boolean {
  if (terms.length === 0) return true;
  const parts: string[] = [turn.text, turn.model ?? ""];
  for (const step of turn.steps) {
    if (!includeThinking && step.kind === "thinking") continue;
    parts.push(step.name, step.summary, step.argsPreview ?? "", step.outputPreview ?? "");
  }
  const haystack = parts.join("\n").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function matchesRoleFilter(turn: ConversationTurn, filter: ConversationQuery["roleFilter"], includeThinking: boolean): boolean {
  switch (filter) {
    case "all":
      return true;
    case "user":
      return turn.role === "user";
    case "assistant":
      return turn.role === "assistant";
    case "tools":
      return turn.steps.some((s) => s.kind === "tool" || s.kind === "command" || s.kind === "file_change");
    case "errors":
      if (includeThinking) {
        return turn.stepStats.errorCount > 0 || turn.steps.some((s) => s.status === "error" || s.kind === "error");
      }
      return turn.steps.some((s) => s.kind !== "thinking" && (s.status === "error" || s.kind === "error"));
  }
}

function matchesMetaRoleFilter(
  meta: CompactedTurnMeta,
  filter: ConversationQuery["roleFilter"],
  includeThinking: boolean,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "user":
      return meta.role === "user";
    case "assistant":
      return meta.role === "assistant";
    case "tools":
      return meta.hasTools;
    case "errors":
      return includeThinking ? meta.hasErrors : meta.hasErrorsNoThinking;
  }
}

function turnFromCompactedMeta(meta: CompactedTurnMeta): ConversationTurn {
  return {
    id: meta.id,
    index: meta.turnIndex,
    turnIndex: meta.turnIndex,
    turnRevision: meta.turnRevision,
    role: meta.role,
    timestamp: meta.timestamp,
    endTimestamp: meta.endTimestamp,
    model: meta.model,
    text: "",
    textTruncated: false,
    textLength: 0,
    tokens: meta.tokens,
    durationMs: meta.durationMs,
    steps: [],
    totalStepCount: meta.totalStepCount,
    stepsTruncated: meta.totalStepCount > 0,
    stepStats: meta.stepStats,
  };
}

function projectTurnThinking(turn: ConversationTurn, includeThinking: boolean): ConversationTurn {
  if (includeThinking) return turn;
  if (turn.steps.length === 0 && turn.totalStepCount > 0) {
    // Compacted metadata fallback (no inline steps loaded): preserve non-thinking step count cleanly.
    const nonThinkingCount = Math.max(0, turn.totalStepCount - turn.stepStats.thinkingCount);
    if (nonThinkingCount === turn.totalStepCount && turn.stepStats.thinkingCount === 0) return turn;
    return {
      ...turn,
      totalStepCount: nonThinkingCount,
      stepsTruncated: nonThinkingCount > 0,
      stepStats: {
        ...turn.stepStats,
        totalSteps: nonThinkingCount,
        thinkingCount: 0,
      },
    };
  }
  const steps = turn.steps.filter((s) => s.kind !== "thinking");
  if (steps.length === turn.steps.length) return turn;
  return {
    ...turn,
    steps,
    totalStepCount: steps.length,
    stepsTruncated: false,
    stepStats: computeStepStats(steps),
  };
}

function emptyParsedConversation(): ParsedConversation {
  const emptyRev = formatContentRevision("full", 0, 0, "0000000000000000");
  const emptyGen = formatGeneration("full", 0, "0000000000000000");
  return {
    revision: emptyRev,
    generation: emptyGen,
    baseTurns: [],
    compactedCount: 0,
    baseCompactedMeta: [],
    baseCompactedStepMasks: new Map(),
    compactedStepMaskOverrides: null,
    compactedStepCount: 0,
    turnCount: 0,
    turnOverrides: null,
    baseChainHashes: [],
    chainHashOverrides: null,
    baseLocators: new Map(),
    locatorOverrides: null,
    sourceFile: "full",
    totalSteps: 0,
    totalCommands: 0,
    totalErrors: 0,
    knownPrefixRevisions: new Set([emptyRev]),
    hydrationSource: null,
    sourceKey: null,
    activeReaders: 0,
  };
}

function recordPrefixRevision(set: Set<string>, rev: string): void {
  if (set.has(rev)) return;
  if (set.size >= MAX_KNOWN_PREFIX_REVISIONS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(rev);
}

export interface ConversationReaderOptions {
  exactPrefixVerifyMaxBytes?: number;
  maxSingleEntryBytes?: number;
  maxCacheBytes?: number;
  compactRetainTailTurns?: number;
  compactRetainTailSteps?: number;
}

export interface ConversationReaderStats {
  fullParses: number;
  incrementalAppends: number;
  cacheHits: number;
  rangeHydrations: number;
  hydrationBytesRead: number;
  stepHydrations: number;
  stepHydrationDiskReads: number;
  searchCacheHits: number;
  cachedEntries: number;
  totalCachedBytes: number;
  compactedEntries: number;
}

export class ConversationReader {
  private readonly cache = new Map<string, CachedSourceEntry>();
  private readonly inFlightBySource = new Map<string, { promise: Promise<ParsedConversation>; state: { waiters: number } }>();
  private readonly exactPrefixVerifyMaxBytes: number;
  private readonly maxSingleEntryBytes: number;
  private readonly maxCacheBytes: number;
  private readonly compactRetainTailTurns: number;
  private readonly compactRetainTailSteps: number;
  private totalCachedBytes = 0;
  private fullParses = 0;
  private incrementalAppends = 0;
  private cacheHits = 0;
  private rangeHydrations = 0;
  private hydrationBytesRead = 0;
  private stepHydrations = 0;
  private stepHydrationDiskReads = 0;
  private searchCacheHits = 0;

  constructor(options: ConversationReaderOptions = {}) {
    this.exactPrefixVerifyMaxBytes = Math.max(
      0,
      options.exactPrefixVerifyMaxBytes ?? EXACT_PREFIX_VERIFY_MAX_BYTES,
    );
    this.maxCacheBytes = Math.max(4096, options.maxCacheBytes ?? MAX_CACHE_BYTES);
    this.maxSingleEntryBytes = Math.max(
      4096,
      Math.min(this.maxCacheBytes, options.maxSingleEntryBytes ?? MAX_SINGLE_ENTRY_BYTES),
    );
    this.compactRetainTailTurns = Math.max(0, options.compactRetainTailTurns ?? COMPACT_RETAIN_TAIL_TURNS);
    this.compactRetainTailSteps = Math.max(0, options.compactRetainTailSteps ?? COMPACT_RETAIN_TAIL_STEPS);
  }

  getStats(): ConversationReaderStats {
    let compactedEntries = 0;
    for (const entry of this.cache.values()) {
      if (entry.parsed.compactedCount > 0 || entry.parsed.compactedStepCount > 0) compactedEntries += 1;
    }
    return {
      fullParses: this.fullParses,
      incrementalAppends: this.incrementalAppends,
      cacheHits: this.cacheHits,
      rangeHydrations: this.rangeHydrations,
      hydrationBytesRead: this.hydrationBytesRead,
      stepHydrations: this.stepHydrations,
      stepHydrationDiskReads: this.stepHydrationDiskReads,
      searchCacheHits: this.searchCacheHits,
      cachedEntries: this.cache.size,
      totalCachedBytes: this.totalCachedBytes,
      compactedEntries,
    };
  }

  private getCachedEntry(parsed: ParsedConversation): CachedSourceEntry | undefined {
    if (!parsed.sourceKey) return undefined;
    const entry = this.cache.get(parsed.sourceKey);
    return entry && entry.parsed === parsed ? entry : undefined;
  }

  private adjustEntryExtraBytes(entry: CachedSourceEntry, delta: number): void {
    if (delta === 0) return;
    entry.extraCacheBytes = Math.max(0, entry.extraCacheBytes + delta);
    entry.retainedBytes = entry.baseRetainedBytes + entry.extraCacheBytes;
    if (this.cache.get(entry.sourceKey) === entry) {
      this.totalCachedBytes = Math.max(0, this.totalCachedBytes + delta);
      if (delta > 0) this.evictIfNeeded();
    }
  }

  private putSearchCache(entry: CachedSourceEntry, key: string, indices: Int32Array): void {
    const prev = entry.searchCache.get(key);
    if (prev) {
      entry.searchCache.delete(key);
      this.adjustEntryExtraBytes(entry, -prev.bytes);
    }
    const bytes = indices.byteLength + key.length * 2 + 128;
    const maxEntryBudget = Math.min(this.maxSingleEntryBytes, this.maxCacheBytes);
    while (entry.searchCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
      const oldestKey = entry.searchCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = entry.searchCache.get(oldestKey);
      entry.searchCache.delete(oldestKey);
      if (evicted) this.adjustEntryExtraBytes(entry, -evicted.bytes);
    }
    while (
      entry.baseRetainedBytes + entry.extraCacheBytes + bytes > maxEntryBudget &&
      entry.hydratedTurnCache.size > 0
    ) {
      const oldestTurn = entry.hydratedTurnCache.keys().next().value;
      if (oldestTurn === undefined) break;
      const evicted = entry.hydratedTurnCache.get(oldestTurn);
      entry.hydratedTurnCache.delete(oldestTurn);
      if (evicted) this.adjustEntryExtraBytes(entry, -evicted.bytes);
    }
    if (entry.baseRetainedBytes + entry.extraCacheBytes + bytes > maxEntryBudget) return;
    entry.searchCache.set(key, { indices, bytes });
    this.adjustEntryExtraBytes(entry, bytes);
  }

  private getHydratedTurnCached(entry: CachedSourceEntry | undefined, turnIndex: number): ConversationTurn | undefined {
    if (!entry) return undefined;
    const hit = entry.hydratedTurnCache.get(turnIndex);
    if (!hit) return undefined;
    entry.hydratedTurnCache.delete(turnIndex);
    entry.hydratedTurnCache.set(turnIndex, hit);
    return hit.turn;
  }

  private putHydratedTurnCache(entry: CachedSourceEntry | undefined, turn: ConversationTurn): void {
    if (!entry) return;
    const prev = entry.hydratedTurnCache.get(turn.turnIndex);
    if (prev) {
      entry.hydratedTurnCache.delete(turn.turnIndex);
      this.adjustEntryExtraBytes(entry, -prev.bytes);
    }
    const bytes = estimateTurnMemoryBytes(turn) + 96;
    const maxEntryBudget = Math.min(this.maxSingleEntryBytes, this.maxCacheBytes);
    const maxHydratedBudget = Math.min(
      MAX_HYDRATED_TURN_CACHE_BYTES,
      Math.max(0, maxEntryBudget - entry.baseRetainedBytes),
    );
    if (bytes > maxHydratedBudget) return;
    let currentHydratedBytes = 0;
    for (const item of entry.hydratedTurnCache.values()) currentHydratedBytes += item.bytes;
    while (
      entry.hydratedTurnCache.size > 0 &&
      (entry.hydratedTurnCache.size >= MAX_HYDRATED_TURN_CACHE_ENTRIES ||
        currentHydratedBytes + bytes > maxHydratedBudget ||
        entry.baseRetainedBytes + entry.extraCacheBytes + bytes > maxEntryBudget)
    ) {
      const oldestIdx = entry.hydratedTurnCache.keys().next().value;
      if (oldestIdx === undefined) break;
      const evicted = entry.hydratedTurnCache.get(oldestIdx);
      entry.hydratedTurnCache.delete(oldestIdx);
      if (evicted) {
        currentHydratedBytes = Math.max(0, currentHydratedBytes - evicted.bytes);
        this.adjustEntryExtraBytes(entry, -evicted.bytes);
      }
    }
    if (entry.baseRetainedBytes + entry.extraCacheBytes + bytes > maxEntryBudget) return;
    entry.hydratedTurnCache.set(turn.turnIndex, { turn, bytes });
    this.adjustEntryExtraBytes(entry, bytes);
  }

  private deleteCacheEntry(sourceKey: string): void {
    const prior = this.cache.get(sourceKey);
    if (!prior) return;
    this.cache.delete(sourceKey);
    this.totalCachedBytes = Math.max(0, this.totalCachedBytes - prior.retainedBytes);
  }

  private invalidateParsedEntry(parsed: ParsedConversation): void {
    if (parsed.sourceKey && this.cache.get(parsed.sourceKey)?.parsed === parsed) {
      this.deleteCacheEntry(parsed.sourceKey);
    }
  }

  private evictIfNeeded(): void {
    while (this.cache.size > MAX_CACHE_ENTRIES || this.totalCachedBytes > this.maxCacheBytes) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteCacheEntry(oldestKey);
    }
  }

  private putCache(entry: CachedSourceEntry): void {
    this.deleteCacheEntry(entry.sourceKey);
    // Strict byte budget: never retain an entry exceeding the single-entry or total cache budget even after compaction.
    if (entry.retainedBytes > this.maxSingleEntryBytes || entry.retainedBytes > this.maxCacheBytes) {
      return;
    }
    this.cache.set(entry.sourceKey, entry);
    this.totalCachedBytes += entry.retainedBytes;
    this.evictIfNeeded();
  }

  private createParser(
    provider: ProviderId,
    filePath: string,
    sourceFile: ConversationSourceFile,
    isChild: boolean,
    includeSidechain: boolean,
    hydrationOpts?: {
      baseTurnIndex: number;
      initialModel: string | null;
      initialSawResponseItemMessage: boolean;
      initialSawConversational: boolean;
      ignoredCallIds?: ReadonlySet<string>;
      ignoredStepIndices?: ReadonlySet<number>;
    },
  ): IncrementalParser {
    if (provider === "claude") {
      return createClaudeParser(filePath, includeSidechain, {
        baseTurnIndex: hydrationOpts?.baseTurnIndex ?? 0,
        ignoredCallIds: hydrationOpts?.ignoredCallIds,
      });
    }
    if (provider === "codex") {
      return createCodexParser(filePath, {
        baseTurnIndex: hydrationOpts?.baseTurnIndex ?? 0,
        initialModel: hydrationOpts?.initialModel ?? null,
        initialSawResponseItemMessage: hydrationOpts?.initialSawResponseItemMessage ?? false,
        ignoredCallIds: hydrationOpts?.ignoredCallIds,
      });
    }
    return createAntigravityParser(filePath, sourceFile, isChild, {
      baseTurnIndex: hydrationOpts?.baseTurnIndex ?? 0,
      initialSawConversational: hydrationOpts?.initialSawConversational ?? false,
      ignoredCallIds: hydrationOpts?.ignoredCallIds,
      ignoredStepIndices: hydrationOpts?.ignoredStepIndices,
    });
  }

  /**
   * Hydrates compacted `argsPreview`/`outputPreview` strings for ONLY the requested `steps` slice
   * inside a retained/open turn whose older steps were compacted under the 16 MiB RAM budget.
   * Snapshots required `ContentLocator` objects synchronously BEFORE any `await` so concurrent appends
   * can never swap a newer locator under an in-flight older revision.
   */
  private async hydrateStepsWithStatus(
    session: CatalogSession,
    parsed: ParsedConversation,
    turn: ConversationTurn,
    steps: readonly ConversationStep[],
    maxWireBytes?: number,
  ): Promise<{ steps: ConversationStep[]; complete: boolean; stale: boolean }> {
    const mask = getCompactedStepMask(parsed, turn.turnIndex);
    if (!mask || steps.length === 0) return { steps: steps as ConversationStep[], complete: true, stale: false };
    const source = parsed.hydrationSource;
    if (!source) return { steps: steps as ConversationStep[], complete: false, stale: false };

    interface StepHydrationJob {
      needArgs: boolean;
      needOutput: boolean;
      argsLoc: ContentLocator | null;
      outputLoc: ContentLocator | null;
    }

    const jobsByPos = new Map<number, StepHydrationJob>();
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const bit = mask[step.index] ?? 0;
      if (bit === 0) continue;
      const needArgs = (bit & COMPACTED_ARGS_BIT) !== 0;
      const needOutput = (bit & COMPACTED_OUTPUT_BIT) !== 0;
      const rawArgsLoc = needArgs ? getLocator(parsed, locatorKey(turn.id, step.id, "args")) : undefined;
      const rawOutLoc = needOutput ? getLocator(parsed, locatorKey(turn.id, step.id, "output")) : undefined;
      jobsByPos.set(i, {
        needArgs,
        needOutput,
        argsLoc: rawArgsLoc ? { ...rawArgsLoc, slices: rawArgsLoc.slices.slice() } : null,
        outputLoc: rawOutLoc ? { ...rawOutLoc, slices: rawOutLoc.slices.slice() } : null,
      });
    }
    if (jobsByPos.size === 0) return { steps: steps as ConversationStep[], complete: true, stale: false };

    await assertContained(session.root.real, source.filePath, source.provider);
    const handle = await open(source.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.ino !== source.ino) {
        this.invalidateParsedEntry(parsed);
        return { steps: [], complete: false, stale: true };
      }
      this.stepHydrations += 1;
      const lineCache = createParsedLineCache();
      const onDiskRead = () => {
        this.stepHydrationDiskReads += 1;
      };
      const out = steps.slice();
      let accWireBytes = 0;
      let endPos = out.length;
      for (let i = 0; i < out.length; i += 1) {
        const job = jobsByPos.get(i);
        if (job) {
          const step = out[i];
          let argsPreview = step.argsPreview;
          let outputPreview = step.outputPreview;
          if (job.needArgs) {
            if (!job.argsLoc) {
              this.invalidateParsedEntry(parsed);
              return { steps: [], complete: false, stale: true };
            }
            const res = await readLocatorTextFromHandle(handle, info.size, job.argsLoc, lineCache, onDiskRead);
            if (
              !res.ok ||
              (job.argsLoc.expectedContentHash !== undefined &&
                sha256Hex16(res.text) !== job.argsLoc.expectedContentHash)
            ) {
              this.invalidateParsedEntry(parsed);
              return { steps: [], complete: false, stale: true };
            }
            argsPreview = previewText(res.text, MAX_STEP_PREVIEW_CHARS).preview;
          }
          if (job.needOutput) {
            if (!job.outputLoc) {
              this.invalidateParsedEntry(parsed);
              return { steps: [], complete: false, stale: true };
            }
            const res = await readLocatorTextFromHandle(handle, info.size, job.outputLoc, lineCache, onDiskRead);
            if (
              !res.ok ||
              (job.outputLoc.expectedContentHash !== undefined &&
                sha256Hex16(res.text) !== job.outputLoc.expectedContentHash)
            ) {
              this.invalidateParsedEntry(parsed);
              return { steps: [], complete: false, stale: true };
            }
            outputPreview = previewText(res.text, MAX_STEP_PREVIEW_CHARS).preview;
          }
          if (argsPreview !== step.argsPreview || outputPreview !== step.outputPreview) {
            out[i] = { ...step, argsPreview, outputPreview };
          }
        }
        if (maxWireBytes !== undefined) {
          const sb = jsonUtf8Bytes(out[i]) + (i > 0 ? 1 : 0);
          if (i === 0) {
            accWireBytes = sb;
            if (accWireBytes >= maxWireBytes) {
              endPos = 1;
              break;
            }
          } else if (accWireBytes + sb > maxWireBytes) {
            endPos = i;
            break;
          } else {
            accWireBytes += sb;
          }
        }
      }
      return { steps: endPos < out.length ? out.slice(0, endPos) : out, complete: true, stale: false };
    } finally {
      await handle.close();
    }
  }

  private async hydrateSteps(
    session: CatalogSession,
    parsed: ParsedConversation,
    turn: ConversationTurn,
    steps: readonly ConversationStep[],
    maxWireBytes?: number,
  ): Promise<ConversationStep[]> {
    return (await this.hydrateStepsWithStatus(session, parsed, turn, steps, maxWireBytes)).steps;
  }

  private async matchesTurnSearchAsync(
    session: CatalogSession,
    parsed: ParsedConversation,
    turn: ConversationTurn,
    terms: readonly string[],
    includeThinking: boolean,
  ): Promise<{ matched: boolean; verified: boolean }> {
    if (terms.length === 0) return { matched: true, verified: true };
    const baseParts: string[] = [turn.text, turn.model ?? ""];
    for (const step of turn.steps) {
      if (!includeThinking && step.kind === "thinking") continue;
      baseParts.push(step.name, step.summary, step.argsPreview ?? "", step.outputPreview ?? "");
    }
    const baseHaystack = baseParts.join("\n").toLowerCase();
    let missing = terms.filter((term) => !baseHaystack.includes(term));
    if (missing.length === 0) return { matched: true, verified: true };

    const mask = getCompactedStepMask(parsed, turn.turnIndex);
    if (!mask) return { matched: false, verified: true };

    const compactedSteps: ConversationStep[] = [];
    for (const step of turn.steps) {
      if (!includeThinking && step.kind === "thinking") continue;
      if ((mask[step.index] ?? 0) !== 0) compactedSteps.push(step);
    }
    if (compactedSteps.length === 0) return { matched: false, verified: true };

    let verified = true;
    const STEP_SEARCH_BATCH = 64;
    for (let i = 0; i < compactedSteps.length; i += STEP_SEARCH_BATCH) {
      const hydratedBatch = await this.hydrateStepsWithStatus(
        session,
        parsed,
        turn,
        compactedSteps.slice(i, i + STEP_SEARCH_BATCH),
      );
      if (!hydratedBatch.complete) verified = false;
      const chunkParts: string[] = [];
      for (const s of hydratedBatch.steps) {
        chunkParts.push(s.argsPreview ?? "", s.outputPreview ?? "");
      }
      const chunkHaystack = chunkParts.join("\n").toLowerCase();
      missing = missing.filter((term) => !chunkHaystack.includes(term));
      if (missing.length === 0) return { matched: true, verified: true };
    }
    return { matched: false, verified };
  }

  /**
   * Hydrates ONLY the requested older compacted turn indices by reading their coalesced disjoint
   * `byteSpans` clusters from disk (skipping unrelated intervening MBs when a turn receives a distant
   * late tool result, and cleanly falling back to verified full-prefix hydration if ignored cross-turn
   * IDs overflow or slice alignment fails verification).
   */
  private async hydrateCompactedIndices(
    session: CatalogSession,
    parsed: ParsedConversation,
    indices: readonly number[],
  ): Promise<{
    turns: Map<number, ConversationTurn>;
    locators: Map<string, ContentLocator>;
    verified: Set<number>;
  }> {
    const turns = new Map<number, ConversationTurn>();
    const locators = new Map<string, ContentLocator>();
    const verified = new Set<number>();
    const source = parsed.hydrationSource;
    const uniqueSorted = [...new Set(indices.filter((i) => i >= 0 && i < parsed.compactedCount))].sort((a, b) => a - b);
    if (uniqueSorted.length === 0) return { turns, locators, verified };

    if (!source) {
      for (const idx of uniqueSorted) {
        const meta = getCompactedMetaAt(parsed, idx);
        if (meta) turns.set(idx, turnFromCompactedMeta(meta));
      }
      return { turns, locators, verified };
    }

    const getMetaSpans = (meta: CompactedTurnMeta): readonly TurnByteSpan[] =>
      meta.byteSpans.length > 0
        ? meta.byteSpans
        : meta.byteStart >= 0 && meta.byteEnd > meta.byteStart
          ? [{ byteStart: meta.byteStart, byteEnd: meta.byteEnd, firstLineNumber: meta.firstLineNumber }]
          : [];

    interface HydrationCluster {
      startIdx: number;
      endIdx: number;
      byteStart: number;
      byteEnd: number;
      firstLineNumber: number;
      priorModel: string | null;
      priorSawResponseItemMessage: boolean;
      requested: number[];
      multiSpan: boolean;
      hasOverflow: boolean;
    }

    const clusters: HydrationCluster[] = [];
    for (const idx of uniqueSorted) {
      const meta = getCompactedMetaAt(parsed, idx);
      if (!meta) continue;
      const metaSpans = getMetaSpans(meta);
      if (metaSpans.length === 0) {
        turns.set(idx, turnFromCompactedMeta(meta));
        continue;
      }
      const isMultiSpan = metaSpans.length > 1;
      const isOverflow = Boolean(meta.ignoredCrossTurnOverflow);
      const prev = clusters.length > 0 ? clusters[clusters.length - 1] : null;
      let canMerge =
        prev !== null &&
        !prev.multiSpan &&
        !isMultiSpan &&
        !prev.hasOverflow &&
        !isOverflow &&
        idx - prev.startIdx < HYDRATE_MAX_CLUSTER_TURNS &&
        meta.byteStart - prev.byteEnd <= HYDRATE_CLUSTER_GAP_BYTES &&
        Math.max(prev.byteEnd, meta.byteEnd) - Math.min(prev.byteStart, meta.byteStart) <= HYDRATE_MAX_CLUSTER_BYTES;
      if (canMerge && prev) {
        for (let mid = prev.endIdx + 1; mid < idx; mid += 1) {
          const midMeta = getCompactedMetaAt(parsed, mid);
          if (midMeta && (midMeta.byteSpans.length > 1 || midMeta.ignoredCrossTurnOverflow)) {
            canMerge = false;
            break;
          }
        }
      }
      if (canMerge && prev) {
        prev.endIdx = idx;
        if (meta.byteStart < prev.byteStart) {
          prev.byteStart = meta.byteStart;
          prev.firstLineNumber = meta.firstLineNumber;
          prev.priorModel = meta.priorModel;
          prev.priorSawResponseItemMessage = meta.priorSawResponseItemMessage;
        }
        prev.byteEnd = Math.max(prev.byteEnd, meta.byteEnd);
        prev.requested.push(idx);
      } else {
        clusters.push({
          startIdx: idx,
          endIdx: idx,
          byteStart: meta.byteStart,
          byteEnd: meta.byteEnd,
          firstLineNumber: meta.firstLineNumber,
          priorModel: meta.priorModel,
          priorSawResponseItemMessage: meta.priorSawResponseItemMessage,
          requested: [idx],
          multiSpan: isMultiSpan,
          hasOverflow: isOverflow,
        });
      }
    }

    if (clusters.length === 0) return { turns, locators, verified };

    const copyTurnLocators = (
      sourceTurnId: string,
      targetTurnId: string,
      stepIdMap: ReadonlyMap<string, string> | null,
      sourceLocators: ReadonlyMap<string, ContentLocator>,
    ): void => {
      const sourcePrefix = `${sourceTurnId}::`;
      for (const [k, loc] of sourceLocators) {
        if (!k.startsWith(sourcePrefix)) continue;
        if (sourceTurnId === targetTurnId && !stepIdMap) {
          locators.set(k, loc);
          continue;
        }
        const rest = k.slice(sourcePrefix.length);
        const sepIdx = rest.lastIndexOf("::");
        if (sepIdx >= 0) {
          const oldStepId = rest.slice(0, sepIdx);
          const field = rest.slice(sepIdx + 2);
          const newStepId = stepIdMap?.get(oldStepId) ?? oldStepId;
          locators.set(`${targetTurnId}::${newStepId}::${field}`, loc);
        } else {
          locators.set(`${targetTurnId}::${rest}`, loc);
        }
      }
    };

    await assertContained(session.root.real, source.filePath, source.provider);
    const handle = await open(source.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.ino !== source.ino) {
        this.invalidateParsedEntry(parsed);
        for (const cluster of clusters) {
          for (const idx of cluster.requested) {
            const meta = getCompactedMetaAt(parsed, idx);
            if (meta) turns.set(idx, turnFromCompactedMeta(meta));
          }
        }
        return { turns, locators, verified };
      }

      this.rangeHydrations += 1;
      const allMissingRequested: number[] = [];
      for (const cluster of clusters) {
        // Collect coalesced disjoint spans and ignored cross-turn call IDs / step indices across [startIdx, endIdx].
        const clusterIgnoredCallIds = new Set<string>();
        const clusterIgnoredStepIndices = new Set<number>();
        const rawSpans: TurnByteSpan[] = [];
        let clusterHasOverflow = cluster.hasOverflow;
        for (let k = cluster.startIdx; k <= cluster.endIdx; k += 1) {
          const m = getCompactedMetaAt(parsed, k);
          if (!m) continue;
          if (m.ignoredCrossTurnOverflow) clusterHasOverflow = true;
          if (m.byteStart >= 0 && m.byteEnd > m.byteStart) {
            if (m.byteStart < cluster.byteStart) {
              cluster.byteStart = m.byteStart;
              cluster.firstLineNumber = m.firstLineNumber;
              cluster.priorModel = m.priorModel;
              cluster.priorSawResponseItemMessage = m.priorSawResponseItemMessage;
            }
            cluster.byteEnd = Math.max(cluster.byteEnd, m.byteEnd);
          }
          for (const s of getMetaSpans(m)) rawSpans.push({ ...s });
          if (m.ignoredCrossTurnCallIds) {
            for (const cid of m.ignoredCrossTurnCallIds) clusterIgnoredCallIds.add(cid);
          }
          if (m.ignoredCrossTurnStepIndices) {
            for (const sIdx of m.ignoredCrossTurnStepIndices) clusterIgnoredStepIndices.add(sIdx);
          }
        }
        rawSpans.sort((a, b) => a.byteStart - b.byteStart || a.byteEnd - b.byteEnd);
        const mergedSpans: TurnByteSpan[] = [];
        for (const s of rawSpans) {
          if (s.byteStart < 0 || s.byteEnd <= s.byteStart) continue;
          if (mergedSpans.length === 0) {
            mergedSpans.push({ ...s });
            continue;
          }
          const last = mergedSpans[mergedSpans.length - 1];
          const lastPost = Boolean(last.postCommit);
          const curPost = Boolean(s.postCommit);
          if (s.byteStart < last.byteEnd) {
            last.byteEnd = Math.max(last.byteEnd, s.byteEnd);
            if (!lastPost || !curPost) delete last.postCommit;
          } else if (
            lastPost === curPost &&
            s.byteStart - last.byteEnd <= (lastPost ? SPAN_COALESCE_GAP_BYTES : HYDRATE_CLUSTER_GAP_BYTES)
          ) {
            last.byteEnd = Math.max(last.byteEnd, s.byteEnd);
          } else {
            mergedSpans.push({ ...s });
          }
        }

        if (mergedSpans.length === 0 || mergedSpans.some((s) => s.byteEnd > info.size)) {
          for (const idx of cluster.requested) {
            const meta = getCompactedMetaAt(parsed, idx);
            if (meta) turns.set(idx, turnFromCompactedMeta(meta));
          }
          continue;
        }

        interface AlignedHydratedTurn {
          turn: ConversationTurn;
          sourceTurnId: string;
          stepIdMap: Map<string, string> | null;
        }

        const byTurnIndex = new Map<number, AlignedHydratedTurn>();
        if (!clusterHasOverflow) {
          const miniParser = this.createParser(
            source.provider,
            source.filePath,
            source.sourceFile,
            source.isChild,
            source.includeSidechain,
            {
              baseTurnIndex: cluster.startIdx,
              initialModel: cluster.priorModel,
              initialSawResponseItemMessage: cluster.priorSawResponseItemMessage,
              initialSawConversational: cluster.startIdx > 0,
              ignoredCallIds: clusterIgnoredCallIds.size > 0 ? clusterIgnoredCallIds : undefined,
              ignoredStepIndices: clusterIgnoredStepIndices.size > 0 ? clusterIgnoredStepIndices : undefined,
            },
          );
          for (let si = 0; si < mergedSpans.length; si += 1) {
            const span = mergedSpans[si];
            if (si > 0 && span.postCommit) {
              miniParser.flushOpenTurn();
            }
            this.hydrationBytesRead += span.byteEnd - span.byteStart;
            await streamJsonlSliceForHydration(
              handle,
              span.byteStart,
              span.byteEnd,
              Math.max(0, span.firstLineNumber - 1),
              (rec, off, len, lineNo) => {
                miniParser.feed(rec, off, len, lineNo);
              },
            );
          }
          const { parsed: miniParsed } = miniParser.snapshot(parsed.revision, parsed.generation, parsed.knownPrefixRevisions, null);
          const hydratedList: ConversationTurn[] = [];
          for (let j = 0; j < miniParsed.turnCount; j += 1) {
            const t = getTurnAt(miniParsed, j);
            if (t) hydratedList.push(t);
          }

          const remapTurnToMeta = (
            candidate: ConversationTurn,
            candidateLocalIdx: number,
            meta: CompactedTurnMeta,
          ): AlignedHydratedTurn | null => {
            const needsIdRemap = candidate.id !== meta.id || candidate.turnIndex !== meta.turnIndex;
            if (!needsIdRemap) {
              if (candidate.turnRevision !== meta.turnRevision) return null;
              return { turn: candidate, sourceTurnId: candidate.id, stepIdMap: null };
            }
            // Strictly verify that remapping IDs produces the EXACT stored `meta.turnRevision`
            // so isolated hydration can NEVER silently return an altered turn under `meta.turnRevision`.
            const verifiedRevision = miniParser.computeRevisionForId(candidateLocalIdx, meta.id);
            if (verifiedRevision !== meta.turnRevision) return null;
            const stepIdMap = new Map<string, string>();
            const remappedSteps = candidate.steps.map((s) => {
              const newStepId = sliceCharsSafe(`${meta.id}-step-${s.index}`, MAX_ID_CHARS);
              stepIdMap.set(s.id, newStepId);
              return { ...s, id: newStepId };
            });
            return {
              turn: {
                ...candidate,
                id: meta.id,
                index: meta.turnIndex,
                turnIndex: meta.turnIndex,
                turnRevision: verifiedRevision,
                steps: remappedSteps,
              },
              sourceTurnId: candidate.id,
              stepIdMap,
            };
          };

          const expectedCount = cluster.endIdx - cluster.startIdx + 1;
          if (hydratedList.length === expectedCount) {
            for (let j = 0; j < hydratedList.length; j += 1) {
              const idx = cluster.startIdx + j;
              const meta = getCompactedMetaAt(parsed, idx);
              const candidate = hydratedList[j];
              const aligned = meta
                ? remapTurnToMeta(candidate, j, meta)
                : { turn: candidate, sourceTurnId: candidate.id, stepIdMap: null };
              if (aligned) byTurnIndex.set(idx, aligned);
            }
          } else {
            const byRev = new Map<string, { turn: ConversationTurn; localIdx: number }>();
            for (let j = 0; j < hydratedList.length; j += 1) {
              byRev.set(hydratedList[j].turnRevision, { turn: hydratedList[j], localIdx: j });
            }
            for (let k = cluster.startIdx; k <= cluster.endIdx; k += 1) {
              const meta = getCompactedMetaAt(parsed, k);
              if (!meta) continue;
              const exact = byRev.get(meta.turnRevision);
              if (exact) {
                const aligned = remapTurnToMeta(exact.turn, exact.localIdx, meta);
                if (aligned) {
                  byTurnIndex.set(k, aligned);
                  continue;
                }
              }
              const offsetFromEnd = cluster.endIdx - k;
              const tailIdx = hydratedList.length - 1 - offsetFromEnd;
              if (tailIdx >= 0 && tailIdx < hydratedList.length && hydratedList[tailIdx].role === meta.role) {
                const aligned = remapTurnToMeta(hydratedList[tailIdx], tailIdx, meta);
                if (aligned) {
                  byTurnIndex.set(k, aligned);
                  continue;
                }
              }
              // Secondary alignment when an extra orphan or boundary turn shifted indices:
              // require cryptographic `turnRevision` match after remapping IDs.
              for (let j = 0; j < hydratedList.length; j += 1) {
                const ht = hydratedList[j];
                if (ht.role !== meta.role || ht.totalStepCount !== meta.totalStepCount) continue;
                const aligned = remapTurnToMeta(ht, j, meta);
                if (aligned) {
                  byTurnIndex.set(k, aligned);
                  break;
                }
              }
            }
          }

          for (const idx of cluster.requested) {
            const aligned = byTurnIndex.get(idx);
            if (!aligned) continue;
            turns.set(idx, aligned.turn);
            verified.add(idx);
            copyTurnLocators(aligned.sourceTurnId, aligned.turn.id, aligned.stepIdMap, miniParsed.baseLocators);
          }
        }

        for (const idx of cluster.requested) {
          if (!verified.has(idx)) allMissingRequested.push(idx);
        }
      }

      // Single shared full-prefix fallback pass across all clusters whenever ignored cross-turn IDs
      // overflowed OR any requested turn failed cryptographic `turnRevision` verification on its slice.
      if (allMissingRequested.length > 0) {
        let maxPrefixByteEnd = 0;
        for (const idx of allMissingRequested) {
          const meta = getCompactedMetaAt(parsed, idx);
          if (meta && meta.byteEnd > maxPrefixByteEnd && meta.byteEnd <= info.size) {
            maxPrefixByteEnd = meta.byteEnd;
          }
        }
        if (maxPrefixByteEnd > 0) {
          const fullParser = this.createParser(
            source.provider,
            source.filePath,
            source.sourceFile,
            source.isChild,
            source.includeSidechain,
            {
              baseTurnIndex: 0,
              initialModel: null,
              initialSawResponseItemMessage: false,
              initialSawConversational: false,
            },
          );
          this.hydrationBytesRead += maxPrefixByteEnd;
          await streamJsonlSliceForHydration(handle, 0, maxPrefixByteEnd, 0, (rec, off, len, lineNo) => {
            fullParser.feed(rec, off, len, lineNo);
          });
          const { parsed: fullParsed } = fullParser.snapshot(
            parsed.revision,
            parsed.generation,
            parsed.knownPrefixRevisions,
            null,
          );
          for (const idx of allMissingRequested) {
            const meta = getCompactedMetaAt(parsed, idx);
            if (!meta) continue;
            const direct = getTurnAt(fullParsed, idx);
            if (direct && direct.turnRevision === meta.turnRevision) {
              turns.set(idx, direct);
              verified.add(idx);
              copyTurnLocators(direct.id, direct.id, null, fullParsed.baseLocators);
            }
          }
        }
        for (const idx of allMissingRequested) {
          if (!verified.has(idx)) {
            this.invalidateParsedEntry(parsed);
            const meta = getCompactedMetaAt(parsed, idx);
            if (meta) turns.set(idx, turnFromCompactedMeta(meta));
          }
        }
      }
      return { turns, locators, verified };
    } finally {
      await handle.close();
    }
  }

  private async loadCandidate(
    session: CatalogSession,
    source: SourceCandidate,
    isChild: boolean,
    includeSidechain: boolean,
  ): Promise<ParsedConversation> {
    const sourceKey = `${source.filePath}:${isChild ? 1 : 0}:${includeSidechain ? 1 : 0}`;
    const existing = this.cache.get(sourceKey);

    if (
      existing &&
      existing.ino === source.ino &&
      existing.fileSize === source.size &&
      existing.mtimeMs === source.mtimeMs &&
      existing.ctimeMs === source.ctimeMs
    ) {
      this.cacheHits += 1;
      this.cache.delete(sourceKey);
      this.cache.set(sourceKey, existing);
      existing.parsed.activeReaders += 1;
      return existing.parsed;
    }

    const inFlight = this.inFlightBySource.get(sourceKey);
    if (inFlight) {
      inFlight.state.waiters += 1;
      return inFlight.promise;
    }

    const inFlightState = { waiters: 1 };
    const promise = (async (): Promise<ParsedConversation> => {
      const canTryAppend =
        existing !== undefined &&
        existing.ino === source.ino &&
        existing.completeByteOffset > 0 &&
        source.size >= existing.completeByteOffset &&
        source.size > existing.fileSize;

      let parser = canTryAppend
        ? existing.parser
        : this.createParser(session.provider, source.filePath, source.sourceFile, isChild, includeSidechain);
      let runningHash = canTryAppend ? existing.runningHash.copy() : createHash("sha256");
      const startOffset = canTryAppend ? existing.completeByteOffset : 0;
      const startLine = canTryAppend ? existing.completeLineNumber : 0;

      let range: StreamRangeResult;
      try {
        range = await streamJsonlWithCheckpoints(
          source.filePath,
          startOffset,
          startLine,
          runningHash,
          (rec, off, len, lineNo) => {
            parser.feed(rec, off, len, lineNo);
          },
          canTryAppend
            ? {
                ino: existing.ino,
                prefixDigestHex: existing.prefixDigestHex,
                multiCheckpoints: existing.multiCheckpoints,
                firstLineDigest16: existing.firstLineDigest16,
              }
            : null,
          this.exactPrefixVerifyMaxBytes,
        );
      } catch (error) {
        if (canTryAppend) this.deleteCacheEntry(sourceKey);
        throw error;
      }

      let isPureAppend = canTryAppend && !range.checkpointMismatch;
      const touchedCompacted =
        isPureAppend &&
        (parser.needsFullReparse() ||
          (range.trailingLine !== null && parser.recordTouchesCompacted(range.trailingLine.record)));
      if (range.checkpointMismatch || touchedCompacted) {
        // Prefix verification mismatch OR late tool result targeting a compacted turn:
        // drop mutated incremental entry and rebuild cleanly from byte 0 so warm & cold reads are 100% identical.
        if (canTryAppend) this.deleteCacheEntry(sourceKey);
        parser = this.createParser(session.provider, source.filePath, source.sourceFile, isChild, includeSidechain);
        runningHash = createHash("sha256");
        isPureAppend = false;
        range = await streamJsonlWithCheckpoints(
          source.filePath,
          0,
          0,
          runningHash,
          (rec, off, len, lineNo) => {
            parser.feed(rec, off, len, lineNo);
          },
          null,
          this.exactPrefixVerifyMaxBytes,
        );
      }

      if (isPureAppend) this.incrementalAppends += 1;
      else this.fullParses += 1;

      const generation = formatGeneration(source.sourceFile, range.ino, range.firstLineDigest16);
      const revision = formatContentRevision(source.sourceFile, range.ino, range.fileSize, range.digestHex16);

      // Runs synchronously AFTER all `await`s and right before `parser.snapshot`/`compactOlderTurns`/`compactRetainedSteps`
      // mutate `finalizer` containers, catching any reader that hit the cache while `streamJsonlWithCheckpoints` was in flight!
      if (isPureAppend && existing && existing.parsed.activeReaders > 0) {
        parser.detachSnapshot();
      }

      const knownPrefixRevisions =
        isPureAppend && existing && existing.parsed.generation === generation
          ? existing.parsed.activeReaders > 0
            ? new Set(existing.knownPrefixRevisions)
            : existing.knownPrefixRevisions
          : new Set<string>();
      recordPrefixRevision(knownPrefixRevisions, revision);

      const checkpointsBytes = range.multiCheckpoints ? range.multiCheckpoints.points.length * 96 + 64 : 0;
      const calcRetained = (estimatedBytes: number) =>
        estimatedBytes + knownPrefixRevisions.size * 96 + checkpointsBytes + 512;

      let snap = parser.snapshot(revision, generation, knownPrefixRevisions, range.trailingLine);
      let retainedBytes = calcRetained(snap.estimatedBytes);

      if (retainedBytes > this.maxSingleEntryBytes) {
        // Compact older turns in-place (retaining recent full turns + lightweight ~220 B metadata index for older turns)
        // so huge live conversations stay cached without reparsing from byte 0 on every poll!
        const tailTargets = [this.compactRetainTailTurns, 40, 16, 4, 0].filter(
          (val, idx, arr) => val <= this.compactRetainTailTurns && arr.indexOf(val) === idx,
        );
        for (const keepTail of tailTargets) {
          if (retainedBytes <= this.maxSingleEntryBytes) break;
          if (parser.compactOlderTurns(keepTail, range.trailingLine?.record) > 0) {
            snap = parser.snapshot(revision, generation, knownPrefixRevisions, range.trailingLine);
            retainedBytes = calcRetained(snap.estimatedBytes);
          }
        }
      }

      if (retainedBytes > this.maxSingleEntryBytes) {
        // Still over budget (e.g. a single huge open/retained turn with 2,000+ tool steps):
        // compact older step previews inside retained/open turns while keeping their disk locators & latest ~40 steps full!
        const stepTailTargets = [this.compactRetainTailSteps, 40, 16, 4, 0].filter(
          (val, idx, arr) => val <= this.compactRetainTailSteps && arr.indexOf(val) === idx,
        );
        for (const keepTailSteps of stepTailTargets) {
          if (retainedBytes <= this.maxSingleEntryBytes) break;
          if (parser.compactRetainedSteps(keepTailSteps) > 0) {
            snap = parser.snapshot(revision, generation, knownPrefixRevisions, range.trailingLine);
            retainedBytes = calcRetained(snap.estimatedBytes);
          }
        }
      }

      const parsed = snap.parsed;
      parsed.hydrationSource = {
        filePath: source.filePath,
        provider: session.provider,
        ino: range.ino,
        mtimeMs: range.mtimeMs,
        ctimeMs: range.ctimeMs,
        sourceFile: source.sourceFile,
        isChild,
        includeSidechain,
      };
      parsed.sourceKey = sourceKey;

      // Atomically close the in-flight entry and claim `activeReaders` for all waiting callers
      // in this synchronous turn before installing in cache / returning!
      const currentInFlight = this.inFlightBySource.get(sourceKey);
      if (currentInFlight?.state === inFlightState) {
        this.inFlightBySource.delete(sourceKey);
      }
      parsed.activeReaders += inFlightState.waiters;

      const entry: CachedSourceEntry = {
        sourceKey,
        filePath: source.filePath,
        ino: range.ino,
        fileSize: range.fileSize,
        mtimeMs: range.mtimeMs,
        ctimeMs: range.ctimeMs,
        completeByteOffset: range.completeByteOffset,
        completeLineNumber: range.completeLineNumber,
        runningHash: range.runningHash,
        prefixDigestHex: range.prefixDigestHex,
        multiCheckpoints: range.multiCheckpoints,
        firstLineDigest16: range.firstLineDigest16,
        knownPrefixRevisions,
        parser,
        parsed,
        baseRetainedBytes: retainedBytes,
        extraCacheBytes: 0,
        retainedBytes,
        searchCache: new Map(),
        hydratedTurnCache: new Map(),
      };
      this.putCache(entry);
      return parsed;
    })();

    const inFlightEntry = { promise, state: inFlightState };
    this.inFlightBySource.set(sourceKey, inFlightEntry);
    try {
      return await promise;
    } finally {
      if (this.inFlightBySource.get(sourceKey) === inFlightEntry) {
        this.inFlightBySource.delete(sourceKey);
      }
    }
  }

  private async load(session: CatalogSession): Promise<ParsedConversation> {
    const candidates = await resolveConversationCandidates(session);
    if (candidates.length === 0) {
      const fallback =
        session.provider === "antigravity" ? buildFallbackConversation(session) : emptyParsedConversation();
      fallback.activeReaders += 1;
      return fallback;
    }
    const isChild = Boolean(session.parsed.parentSessionId);
    const includeSidechain =
      session.embedded || session.parsed.relation === "subagent" || session.parsed.sidechainOnly;

    let lastParsed: ParsedConversation | null = null;
    try {
      for (const candidate of candidates) {
        const parsed = await this.loadCandidate(session, candidate, isChild, includeSidechain);
        if (parsed.turnCount > 0) {
          if (lastParsed) lastParsed.activeReaders = Math.max(0, lastParsed.activeReaders - 1);
          return parsed;
        }
        if (lastParsed) lastParsed.activeReaders = Math.max(0, lastParsed.activeReaders - 1);
        lastParsed = parsed;
      }

      if (session.provider === "antigravity" && session.antigravityFallbackPreview?.length) {
        if (lastParsed) lastParsed.activeReaders = Math.max(0, lastParsed.activeReaders - 1);
        const fallback = buildFallbackConversation(session);
        fallback.activeReaders += 1;
        return fallback;
      }
      if (lastParsed) return lastParsed;
      const empty = emptyParsedConversation();
      empty.activeReaders += 1;
      return empty;
    } catch (error) {
      if (lastParsed) lastParsed.activeReaders = Math.max(0, lastParsed.activeReaders - 1);
      throw error;
    }
  }

  async read(session: CatalogSession, query: ConversationQuery): Promise<ConversationOutput> {
    const parsed = await this.load(session);
    try {
      const cachedEntry = this.getCachedEntry(parsed);
      const usingCursor =
        (query.order === "desc" && query.beforeTurnIndex !== undefined) ||
        (query.order === "asc" && query.afterTurnIndex !== undefined);
      const staleRevision = isConversationRequestStale(query, parsed, usingCursor);
      const terms = query.search.toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 12);
      const isUnfiltered = terms.length === 0 && query.roleFilter === "all";

      // Slice-before-project: collect ONLY the `<= query.limit` candidate turns for this page (+1 peek for `hasMore`),
      // hydrating ONLY compacted older turns that actually fall inside the requested page!
      let matchedTurns = 0;
      let effectiveOffset = 0;
      const windowCandidates: ConversationTurn[] = [];
      let hasMoreCandidate = false;

      const materializeWindowIndices = async (indices: readonly number[]): Promise<void> => {
        const resolved = new Map<number, ConversationTurn>();
        const compactedNeeded: number[] = [];
        for (const idx of indices) {
          const direct = getTurnAt(parsed, idx) ?? this.getHydratedTurnCached(cachedEntry, idx);
          if (direct) resolved.set(idx, direct);
          else compactedNeeded.push(idx);
        }
        if (compactedNeeded.length > 0) {
          const hydrated = await this.hydrateCompactedIndices(session, parsed, compactedNeeded);
          for (const [idx, turn] of hydrated.turns) {
            resolved.set(idx, turn);
            if (hydrated.verified.has(idx)) this.putHydratedTurnCache(cachedEntry, turn);
          }
        }
        for (const idx of indices) {
          const raw = resolved.get(idx);
          if (raw) windowCandidates.push(projectTurnThinking(raw, query.includeThinking));
        }
      };

      if (isUnfiltered) {
        matchedTurns = parsed.turnCount;
        const targetIndices: number[] = [];
        if (query.order === "asc") {
          let start = 0;
          if (query.afterTurnIndex !== undefined) {
            start = Math.min(parsed.turnCount, query.afterTurnIndex + 1);
          } else {
            effectiveOffset = Math.min(query.offset, matchedTurns);
            start = effectiveOffset;
          }
          const stop = Math.min(parsed.turnCount, start + query.limit);
          for (let i = start; i < stop; i += 1) targetIndices.push(i);
          hasMoreCandidate = stop < parsed.turnCount;
        } else {
          let start = parsed.turnCount - 1;
          if (query.beforeTurnIndex !== undefined) {
            start = Math.min(parsed.turnCount - 1, query.beforeTurnIndex - 1);
          } else {
            effectiveOffset = Math.min(query.offset, matchedTurns);
            start = parsed.turnCount - 1 - effectiveOffset;
          }
          for (let i = start; i >= 0 && targetIndices.length < query.limit; i -= 1) targetIndices.push(i);
          const lowestVisited = start - targetIndices.length;
          hasMoreCandidate = lowestVisited >= 0;
        }
        await materializeWindowIndices(targetIndices);
      } else if (terms.length === 0) {
        // Role-filtered pass: evaluate from RAM metadata for compacted turns; hydrate ONLY winning page indices!
        let windowSkipped = 0;
        const targetIndices: number[] = [];
        const start = query.order === "desc" ? parsed.turnCount - 1 : 0;
        const step = query.order === "desc" ? -1 : 1;
        for (let i = start; i >= 0 && i < parsed.turnCount; i += step) {
          const rawTurn = getTurnAt(parsed, i);
          if (rawTurn) {
            if (!matchesRoleFilter(rawTurn, query.roleFilter, query.includeThinking)) continue;
          } else {
            const meta = getCompactedMetaAt(parsed, i);
            if (!meta || !matchesMetaRoleFilter(meta, query.roleFilter, query.includeThinking)) continue;
          }
          matchedTurns += 1;

          if (query.order === "desc" && query.beforeTurnIndex !== undefined) {
            if (i >= query.beforeTurnIndex) continue;
          } else if (query.order === "asc" && query.afterTurnIndex !== undefined) {
            if (i <= query.afterTurnIndex) continue;
          } else {
            if (windowSkipped < query.offset) {
              windowSkipped += 1;
              continue;
            }
          }

          if (targetIndices.length < query.limit) {
            targetIndices.push(i);
          } else {
            hasMoreCandidate = true;
          }
        }
        effectiveOffset = usingCursor ? 0 : Math.min(query.offset, matchedTurns);
        await materializeWindowIndices(targetIndices);
      } else {
        // Search pass: check per-entry revision-bound `searchCache` (LRU of up to 8 `(role, includeThinking, terms)` queries)
        // so repeated 8s polls on an unchanged compacted transcript return `matchedTurns` & pages in O(1) with 0 extra hydrations.
        // During misses, scan compacted history in O(batch) memory — retaining ONLY matched integer indices, never full turns!
        const searchKey = `${query.roleFilter}|${query.includeThinking ? 1 : 0}|${terms.join("\0")}`;
        const cachedSearch = cachedEntry?.searchCache.get(searchKey);
        let matchedIndices: Int32Array;

        if (cachedSearch && cachedEntry) {
          cachedEntry.searchCache.delete(searchKey);
          cachedEntry.searchCache.set(searchKey, cachedSearch);
          this.searchCacheHits += 1;
          matchedIndices = cachedSearch.indices;
        } else {
          // Compute ascending `matchedIndices` once for this revision (reusable across asc/desc/offset/cursor pages).
          const roleMatchingIndices: number[] = [];
          for (let i = 0; i < parsed.turnCount; i += 1) {
            const rawTurn = getTurnAt(parsed, i);
            if (rawTurn) {
              if (!matchesRoleFilter(rawTurn, query.roleFilter, query.includeThinking)) continue;
            } else {
              const meta = getCompactedMetaAt(parsed, i);
              if (!meta || !matchesMetaRoleFilter(meta, query.roleFilter, query.includeThinking)) continue;
            }
            roleMatchingIndices.push(i);
          }

          const matchedList: number[] = [];
          let allSearchTurnsVerified = true;
          const SEARCH_HYDRATE_BATCH = 32;
          for (let b = 0; b < roleMatchingIndices.length; b += SEARCH_HYDRATE_BATCH) {
            const slice = roleMatchingIndices.slice(b, b + SEARCH_HYDRATE_BATCH);
            const preResolved = new Map<number, { turn: ConversationTurn; inRam: boolean }>();
            const compactedSlice: number[] = [];
            for (const idx of slice) {
              const inRamTurn = getTurnAt(parsed, idx);
              if (inRamTurn) {
                preResolved.set(idx, { turn: inRamTurn, inRam: true });
              } else {
                const cachedTurn = this.getHydratedTurnCached(cachedEntry, idx);
                if (cachedTurn) preResolved.set(idx, { turn: cachedTurn, inRam: false });
                else compactedSlice.push(idx);
              }
            }
            const hydratedRes =
              compactedSlice.length > 0
                ? await this.hydrateCompactedIndices(session, parsed, compactedSlice)
                : null;
            if (hydratedRes) {
              for (const idx of compactedSlice) {
                if (!hydratedRes.verified.has(idx)) {
                  allSearchTurnsVerified = false;
                  break;
                }
              }
            }
            for (const idx of slice) {
              const pre = preResolved.get(idx);
              const rawTurn = pre?.turn ?? hydratedRes?.turns.get(idx);
              if (!rawTurn) {
                allSearchTurnsVerified = false;
                continue;
              }
              let matched: boolean;
              if (pre?.inRam) {
                const stepSearchRes = await this.matchesTurnSearchAsync(session, parsed, rawTurn, terms, query.includeThinking);
                matched = stepSearchRes.matched;
                if (!stepSearchRes.verified) allSearchTurnsVerified = false;
              } else {
                matched = matchesConversationSearch(rawTurn, terms, query.includeThinking);
              }
              if (!matched) continue;
              matchedList.push(idx);
              if (
                !pre?.inRam &&
                matchedList.length <= MAX_HYDRATED_TURN_CACHE_ENTRIES &&
                hydratedRes?.verified.has(idx)
              ) {
                this.putHydratedTurnCache(cachedEntry, rawTurn);
              }
            }
          }
          matchedIndices = Int32Array.from(matchedList);
          if (cachedEntry && allSearchTurnsVerified) {
            this.putSearchCache(cachedEntry, searchKey, matchedIndices);
          }
        }

        matchedTurns = matchedIndices.length;
        const targetIndices: number[] = [];
        let windowSkipped = 0;
        if (query.order === "desc") {
          for (let k = matchedIndices.length - 1; k >= 0; k -= 1) {
            const idx = matchedIndices[k];
            if (query.beforeTurnIndex !== undefined) {
              if (idx >= query.beforeTurnIndex) continue;
            } else if (windowSkipped < query.offset) {
              windowSkipped += 1;
              continue;
            }
            if (targetIndices.length < query.limit) {
              targetIndices.push(idx);
            } else {
              hasMoreCandidate = true;
              break;
            }
          }
        } else {
          for (let k = 0; k < matchedIndices.length; k += 1) {
            const idx = matchedIndices[k];
            if (query.afterTurnIndex !== undefined) {
              if (idx <= query.afterTurnIndex) continue;
            } else if (windowSkipped < query.offset) {
              windowSkipped += 1;
              continue;
            }
            if (targetIndices.length < query.limit) {
              targetIndices.push(idx);
            } else {
              hasMoreCandidate = true;
              break;
            }
          }
        }
        effectiveOffset = usingCursor ? 0 : Math.min(query.offset, matchedTurns);
        await materializeWindowIndices(targetIndices);
      }

      // Measure exact serialized UTF-8 wire envelope bytes so final JSON strictly obeys MAX_PAGE_BYTES (512 KiB).
      const envelopeBytes =
        jsonUtf8Bytes({
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision,
          turns: [],
          totalTurns: parsed.turnCount,
          matchedTurns,
          offset: usingCursor ? 0 : effectiveOffset,
          limit: query.limit,
          hasMore: true,
          nextBeforeTurnIndex: parsed.turnCount,
          nextAfterTurnIndex: parsed.turnCount,
          nextBeforeAnchorHash: "0000000000000000",
          nextAfterAnchorHash: "0000000000000000",
          totalSteps: parsed.totalSteps,
          totalCommands: parsed.totalCommands,
          totalErrors: parsed.totalErrors,
          sourceFile: parsed.sourceFile,
        }) + 32;
      const turnsBudget = Math.max(512, MAX_PAGE_BYTES - envelopeBytes);

      const maxInlineSteps = query.maxInlineSteps;
      const pageTurns: ConversationTurn[] = [];
      let pageWireBytes = 0;
      let stoppedByBudget = false;

      for (let i = 0; i < windowCandidates.length; i += 1) {
        const baseTurn = windowCandidates[i];
        const totalStepCount = Math.max(baseTurn.steps.length, baseTurn.totalStepCount);
        const commaBytes = pageTurns.length > 0 ? 1 : 0;

        let headerTurn: ConversationTurn = {
          ...baseTurn,
          steps: [],
          totalStepCount,
          stepsTruncated: totalStepCount > 0,
        };
        let headerWireBytes = jsonUtf8Bytes(headerTurn);

        if (pageTurns.length > 0) {
          if (pageWireBytes + commaBytes + headerWireBytes > turnsBudget) {
            stoppedByBudget = true;
            break;
          }
        } else if (headerWireBytes > turnsBudget) {
          // Turn 1 alone exceeds 512 KiB (e.g. heavy CJK/escaped text): clamp text with textTruncated=true!
          headerTurn = clampTurnHeaderToWireBudget(headerTurn, turnsBudget);
          headerWireBytes = jsonUtf8Bytes(headerTurn);
        }

        // Reserve 2 bytes in case `stepsTruncated` flips from `true` (4B) to `false` (5B).
        const remainingForSteps = turnsBudget - pageWireBytes - commaBytes - headerWireBytes - 2;
        const stepCap = Math.min(baseTurn.steps.length, maxInlineSteps);
        const candidateSteps =
          remainingForSteps > 0 && stepCap > 0
            ? await this.hydrateSteps(session, parsed, baseTurn, baseTurn.steps.slice(0, stepCap), remainingForSteps)
            : [];
        const inlineSteps: ConversationStep[] = [];
        let stepsWireBytes = 0;
        for (let si = 0; si < candidateSteps.length; si += 1) {
          const step = candidateSteps[si];
          const sb = jsonUtf8Bytes(step) + (inlineSteps.length > 0 ? 1 : 0);
          if (stepsWireBytes + sb > remainingForSteps) break;
          inlineSteps.push(step);
          stepsWireBytes += sb;
        }

        const boundedTurn: ConversationTurn = {
          ...headerTurn,
          steps: inlineSteps,
          totalStepCount,
          stepsTruncated: inlineSteps.length < totalStepCount,
        };
        const turnWireBytes = jsonUtf8Bytes(boundedTurn);
        if (pageTurns.length > 0 && pageWireBytes + commaBytes + turnWireBytes > turnsBudget) {
          stoppedByBudget = true;
          break;
        }
        pageTurns.push(boundedTurn);
        pageWireBytes += commaBytes + turnWireBytes;
      }

      const hasMore = hasMoreCandidate || stoppedByBudget || pageTurns.length < windowCandidates.length;
      const lastTurn = pageTurns.length > 0 ? pageTurns[pageTurns.length - 1] : null;
      const nextBeforeTurnIndex = query.order === "desc" && hasMore && lastTurn ? lastTurn.turnIndex : null;
      const nextAfterTurnIndex = query.order === "asc" && hasMore && lastTurn ? lastTurn.turnIndex : null;
      const nextBeforeAnchorHash =
        nextBeforeTurnIndex !== null ? (getTurnChainHashAt(parsed, nextBeforeTurnIndex) ?? null) : null;
      const nextAfterAnchorHash =
        nextAfterTurnIndex !== null ? (getTurnChainHashAt(parsed, nextAfterTurnIndex) ?? null) : null;

      return {
        revision: parsed.revision,
        generation: parsed.generation,
        staleRevision,
        turns: pageTurns,
        totalTurns: parsed.turnCount,
        matchedTurns,
        offset: usingCursor ? 0 : effectiveOffset,
        limit: query.limit,
        hasMore,
        nextBeforeTurnIndex,
        nextAfterTurnIndex,
        nextBeforeAnchorHash,
        nextAfterAnchorHash,
        totalSteps: parsed.totalSteps,
        totalCommands: parsed.totalCommands,
        totalErrors: parsed.totalErrors,
        sourceFile: parsed.sourceFile,
      };
    } finally {
      parsed.activeReaders = Math.max(0, parsed.activeReaders - 1);
    }
  }

  async readSteps(session: CatalogSession, query: ConversationStepsQuery): Promise<ConversationStepsOutput> {
    const parsed = await this.load(session);
    try {
      const cachedEntry = this.getCachedEntry(parsed);
      const turnRef = getTurnRefById(parsed, query.turnId);
      const targetRev = turnRef?.turn?.turnRevision ?? turnRef?.meta?.turnRevision;
      if (isTurnRequestStale(query.revision, query.generation, parsed, query.turnRevision, targetRev)) {
        return {
          turnId: query.turnId,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: true,
          steps: [],
          totalStepCount: 0,
          offset: query.offset,
          nextOffset: query.offset,
          hasMore: false,
        };
      }

      if (!turnRef) {
        return {
          turnId: query.turnId,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: Boolean(query.revision && query.revision !== parsed.revision),
          steps: [],
          totalStepCount: 0,
          offset: query.offset,
          nextOffset: query.offset,
          hasMore: false,
        };
      }

      let turn = turnRef.turn ?? this.getHydratedTurnCached(cachedEntry, turnRef.turnIndex) ?? null;
      if (!turn) {
        const hydrated = await this.hydrateCompactedIndices(session, parsed, [turnRef.turnIndex]);
        if (hydrated.verified.has(turnRef.turnIndex)) {
          turn = hydrated.turns.get(turnRef.turnIndex) ?? null;
          if (turn) this.putHydratedTurnCache(cachedEntry, turn);
        }
      }
      if (!turn) {
        return {
          turnId: query.turnId,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: true,
          steps: [],
          totalStepCount: 0,
          offset: query.offset,
          nextOffset: query.offset,
          hasMore: false,
        };
      }

      const allSteps = query.includeThinking
        ? turn.steps
        : turn.steps.filter((step) => step.kind !== "thinking");
      const totalStepCount = allSteps.length;
      const offset = Math.min(query.offset, totalStepCount);

      // Measure exact serialized UTF-8 wire bytes strictly <= MAX_STEPS_PAGE_BYTES (256 KiB), including step 1!
      const envelopeBytes =
        jsonUtf8Bytes({
          turnId: turn.id,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: false,
          steps: [],
          totalStepCount,
          offset,
          nextOffset: totalStepCount,
          hasMore: true,
        }) + 32;
      const stepsBudget = Math.max(256, MAX_STEPS_PAGE_BYTES - envelopeBytes);

      const steps: ConversationStep[] = [];
      let pageWireBytes = 0;
      const maxEnd = Math.min(totalStepCount, offset + query.limit);
      const hydratedRes = await this.hydrateStepsWithStatus(
        session,
        parsed,
        turn,
        allSteps.slice(offset, maxEnd),
        stepsBudget,
      );
      if (hydratedRes.stale) {
        return {
          turnId: turn.id,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: true,
          steps: [],
          totalStepCount: 0,
          offset,
          nextOffset: offset,
          hasMore: false,
        };
      }
      const hydratedSlice = hydratedRes.steps;
      for (let i = 0; i < hydratedSlice.length; i += 1) {
        const step = hydratedSlice[i];
        if (steps.length === 0) {
          const fitted = clampStepToWireBudget(step, stepsBudget);
          steps.push(fitted);
          pageWireBytes += jsonUtf8Bytes(fitted);
        } else {
          const sb = jsonUtf8Bytes(step) + 1;
          if (pageWireBytes + sb > stepsBudget) break;
          steps.push(step);
          pageWireBytes += sb;
        }
      }

      const nextOffset = offset + steps.length;
      return {
        turnId: turn.id,
        revision: parsed.revision,
        generation: parsed.generation,
        staleRevision: false,
        steps,
        totalStepCount,
        offset,
        nextOffset,
        hasMore: nextOffset < totalStepCount,
      };
    } finally {
      parsed.activeReaders = Math.max(0, parsed.activeReaders - 1);
    }
  }

  async readContent(session: CatalogSession, query: ConversationContentQuery): Promise<ConversationContentOutput> {
    const parsed = await this.load(session);
    try {
      const turnRef = getTurnRefById(parsed, query.turnId);
      const targetRev = turnRef?.turn?.turnRevision ?? turnRef?.meta?.turnRevision;
      if (isTurnRequestStale(query.revision, query.generation, parsed, query.turnRevision, targetRev)) {
        return {
          content: "",
          truncated: false,
          totalBytes: 0,
          totalLines: 0,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: true,
        };
      }

      const key = locatorKey(query.turnId, query.stepId, query.field);
      let locator = getLocator(parsed, key);
      if (!locator && query.stepId && query.field === "text") {
        locator = getLocator(parsed, locatorKey(query.turnId, query.stepId, "output"));
      }
      let turn: ConversationTurn | undefined = turnRef?.turn ?? undefined;
      if (!locator && turnRef && !turnRef.turn) {
        // Hydrate ONLY this single compacted turn's byte slice to recover its disk locator & previews!
        const hydrated = await this.hydrateCompactedIndices(session, parsed, [turnRef.turnIndex]);
        locator =
          hydrated.locators.get(key) ??
          (query.stepId && query.field === "text"
            ? hydrated.locators.get(locatorKey(query.turnId, query.stepId, "output"))
            : undefined);
        turn = hydrated.turns.get(turnRef.turnIndex);
      }
      if (locator) {
        const snapLocator: ContentLocator = { ...locator, slices: locator.slices.slice() };
        const source = parsed.hydrationSource;
        await assertContained(session.root.real, snapLocator.filePath, snapLocator.provider);
        const handle = await open(snapLocator.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await handle.stat();
          const revParts = parsed.revision.split(":");
          const expectedIno = revParts.length >= 5 ? Number(revParts[2]) : Number.NaN;
          const expectedSize = revParts.length >= 5 ? Number(revParts[3]) : Number.NaN;
          if (
            !info.isFile() ||
            (Number.isSafeInteger(expectedIno) && info.ino !== expectedIno) ||
            (Number.isSafeInteger(expectedSize) && info.size !== expectedSize) ||
            (source !== null && (info.mtimeMs !== source.mtimeMs || info.ctimeMs !== source.ctimeMs))
          ) {
            this.invalidateParsedEntry(parsed);
            return {
              content: "",
              truncated: false,
              totalBytes: 0,
              totalLines: 0,
              revision: parsed.revision,
              generation: parsed.generation,
              staleRevision: true,
            };
          }
          const readRes = await readLocatorTextFromHandle(handle, info.size, snapLocator);
          if (
            !readRes.ok ||
            (snapLocator.expectedContentHash !== undefined &&
              sha256Hex16(readRes.text) !== snapLocator.expectedContentHash)
          ) {
            this.invalidateParsedEntry(parsed);
            return {
              content: "",
              truncated: false,
              totalBytes: 0,
              totalLines: 0,
              revision: parsed.revision,
              generation: parsed.generation,
              staleRevision: true,
            };
          }
          const fullText = readRes.text;
          const totalLines = countLines(fullText);
          const { content, truncated, totalBytes } = truncateUtf8Bytes(fullText, MAX_EXPAND_BYTES);
          return {
            content,
            truncated,
            totalBytes,
            totalLines,
            revision: parsed.revision,
            generation: parsed.generation,
            staleRevision: false,
          };
        } finally {
          await handle.close();
        }
      }

      // Inline fallback when the requested content was already small enough to keep in memory.
      if (!turn) {
        return {
          content: "",
          truncated: false,
          totalBytes: 0,
          totalLines: 0,
          revision: parsed.revision,
          generation: parsed.generation,
          staleRevision: Boolean(query.revision && query.revision !== parsed.revision),
        };
      }
      let inline = "";
      if (!query.stepId) {
        inline = query.field === "text" ? turn.text : "";
      } else {
        const step = turn.steps.find((item) => item.id === query.stepId);
        if (step) {
          if (query.field === "args") inline = step.argsPreview ?? "";
          else if (query.field === "output") inline = step.outputPreview ?? "";
          else inline = step.outputPreview ?? step.summary;
        }
      }
      const totalLines = countLines(inline);
      const { content, truncated, totalBytes } = truncateUtf8Bytes(inline, MAX_EXPAND_BYTES);
      return {
        content,
        truncated,
        totalBytes,
        totalLines,
        revision: parsed.revision,
        generation: parsed.generation,
        staleRevision: false,
      };
    } finally {
      parsed.activeReaders = Math.max(0, parsed.activeReaders - 1);
    }
  }
}

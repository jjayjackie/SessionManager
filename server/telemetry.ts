import { createHash, type Hash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProviderId, SessionState } from "../shared/schema";
import {
  CONTEXT_CATEGORY_KEYS,
  type CompactionEvent,
  type ContextCategoryItem,
  type ContextCategoryKey,
  type ContextRoleKind,
  type ContextRoleSnapshot,
  type QuotaGroupSnapshot,
  type QuotaWindow,
  type SessionContextStatus,
  type SessionTelemetrySummary,
  type SpeedPoint,
  type StatusEvent,
  type TokenBreakdown,
  type UsageRequestLog,
} from "../shared/usage-schema";
import { antigravityExactModelRequestKey, normalizeAntigravityTokens } from "./antigravity-parser";
import {
  allocateLargestRemainder,
  readAntigravityContextBreakdown,
  readAntigravityDbTelemetry,
  type AntigravityContextBreakdown,
  type AntigravityGeneration,
} from "./antigravity-protobuf";
import { estimateCostUsd, normalizeModelId, referenceContextWindow } from "./pricing";
import { assertContained, mapConcurrent } from "./safety";
import type { CatalogSession, FileInfo } from "./scanner";
import { summarizeUsage } from "./usage";

type RecordValue = Record<string, unknown>;
type Request = Omit<UsageRequestLog, "provider" | "sessionKey" | "sessionTitle" | "projectPath" | "cacheHitRate"> & {
  role: string;
  rawModel: string | null;
  displayLabel?: string | null;
  roleKind?: ContextRoleKind;
  contextWindow?: number | null;
  contextUsedOverride?: number | null;
  /** Stable generation timing ID preserved even if a late `requestId` frame rekeys `requests`. */
  timingId?: string;
};
interface Timing {
  id: string;
  timestamp: string | null;
  model: string | null;
  output: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  granularity: SpeedPoint["granularity"];
}
export interface ParsedTelemetry {
  requests: Request[];
  timeline: StatusEvent[];
  compactions: CompactionEvent[];
  quotas: QuotaGroupSnapshot[];
  timings: Timing[];
  /** True when `timeline` is already sorted by `timeOrder` (enables O(1) tail slice without copying/sorting). */
  timelineChronological?: boolean;
  /** True when `timings` is already sorted by `timeOrder` (skips copying/sorting in `buildTelemetry`). */
  timingsChronological?: boolean;
  turns: number | null;
  steps: number | null;
  toolTimeMs: number | null;
  context: { request: Request | null; model: string | null; window: number | null; postTokens: number | null };
  contextCategories: { weights: Partial<Record<ContextCategoryKey, number>>; exact: boolean; nativeTokens?: boolean } | null;
}

const MAX_META_STRING_CHARS = 256;

const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const str = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const clampedStr = (value: unknown, max = MAX_META_STRING_CHARS): string => {
  const raw = str(value);
  return raw.length <= max ? raw : raw.slice(0, max);
};
const clampedId = (value: unknown, max = MAX_META_STRING_CHARS): string => {
  const raw = str(value);
  if (raw.length <= max) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${raw.slice(0, Math.max(0, max - 17))}:${digest}`;
};
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const positive = (value: unknown): number | null => count(value) || null;

function timestamp(value: unknown): string | null {
  const epoch = number(value);
  if (epoch === null) {
    const raw = str(value);
    if (!raw || raw.length > 64) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
  }
  const ms = epoch < 1e12 ? epoch * 1000 : epoch;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function strBytes(value: string | null | undefined): number {
  return value ? value.length * 2 : 0;
}

function estimateRequestBytes(row: Request): number {
  return (
    320 +
    strBytes(row.id) +
    strBytes(row.timestamp) +
    strBytes(row.vendor) +
    strBytes(row.model) +
    strBytes(row.normalizedModel) +
    strBytes(row.role) +
    strBytes(row.rawModel) +
    strBytes(row.displayLabel) +
    strBytes(row.timingId)
  );
}

function estimateTimelineEventBytes(ev: StatusEvent): number {
  return 112 + strBytes(ev.kind) + strBytes(ev.timestamp) + strBytes(ev.model) + strBytes(ev.detail);
}

function estimateTimingBytes(t: Timing): number {
  return 128 + strBytes(t.id) + strBytes(t.timestamp) + strBytes(t.model);
}

function estimateCompactionBytes(c: CompactionEvent): number {
  return 96 + strBytes(c.timestamp) + strBytes(c.model);
}

function estimateQuotaBytes(q: QuotaGroupSnapshot): number {
  return (
    160 +
    strBytes(q.label) +
    strBytes(q.observedAt) +
    strBytes(q.fiveHour?.resetsAt) +
    strBytes(q.weekly?.resetsAt)
  );
}

function empty(): ParsedTelemetry {
  return {
    requests: [], timeline: [], compactions: [], quotas: [], timings: [], turns: null, steps: null,
    toolTimeMs: null, context: { request: null, model: null, window: null, postTokens: null },
    contextCategories: null,
  };
}

function addWeight(weights: Partial<Record<ContextCategoryKey, number>>, key: ContextCategoryKey, amount: number): void {
  if (amount > 0 && Number.isFinite(amount)) {
    weights[key] = (weights[key] ?? 0) + amount;
  }
}

function textLen(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += textLen(item);
    return sum;
  }
  if (value && typeof value === "object") {
    const o = value as RecordValue;
    if (typeof o.text === "string") return o.text.length;
    if (typeof o.thinking === "string") return o.thinking.length;
    if (typeof o.content === "string") return o.content.length;
    try {
      return JSON.stringify(value).length;
    } catch {
      return 0;
    }
  }
  return 0;
}

function parseCodexDurationMs(raw: unknown): number | null {
  const valid = (v: number): number | null => (Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : null);
  if (typeof raw === "number") return valid(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    const msMatch = /^(\d+(?:\.\d+)?)\s*ms$/.exec(trimmed);
    if (msMatch) return valid(Number(msMatch[1]));
    const sMatch = /^(\d+(?:\.\d+)?)\s*s(?:ec(?:s)?)?$/.exec(trimmed);
    if (sMatch) return valid(Number(sMatch[1]) * 1_000);
    return null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as RecordValue;
    const secs = number(obj.secs ?? obj.seconds);
    const nanos = number(obj.nanos ?? obj.nanoseconds);
    if (secs !== null || nanos !== null) {
      return valid((secs ?? 0) * 1_000 + (nanos ?? 0) / 1e6);
    }
    const ms = number(obj.ms ?? obj.millis ?? obj.milliseconds);
    if (ms !== null) return valid(ms);
  }
  return null;
}

function computeSpeed(outputTokens: number | null, durationMs: number | null): number | null {
  if (outputTokens === null || durationMs === null || !Number.isFinite(durationMs) || durationMs < 25) return null;
  const speed = (outputTokens * 1_000) / durationMs;
  if (!Number.isFinite(speed) || speed < 0) return null;
  if (speed > 2_000 && durationMs < 1_000) return null;
  return speed;
}

function tokensFor(provider: ProviderId, rawUsage: Partial<Record<string, unknown>>): TokenBreakdown {
  const usage = object(rawUsage);
  if (provider === "antigravity") return normalizeAntigravityTokens(usage);
  const nativeInput = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const reasoning = count(usage.reasoning_output_tokens ?? usage.thinking_tokens);
  let cacheRead = count(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_input_tokens);
  let cacheWrite = count(usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cache_write_tokens);
  const input = provider !== "codex" ? nativeInput :
    nativeInput !== null && cacheRead !== null && cacheRead + (cacheWrite ?? 0) <= nativeInput
      ? nativeInput - cacheRead - (cacheWrite ?? 0) : null;
  if (provider === "codex" && nativeInput !== null && cacheRead !== null && cacheRead + (cacheWrite ?? 0) > nativeInput) {
    cacheRead = null;
    cacheWrite = null;
  }
  const cacheSplitKnown = input !== null && cacheRead !== null;
  const inputTotal = provider === "codex" ? nativeInput :
    nativeInput !== null ? nativeInput + (cacheRead ?? 0) + (cacheWrite ?? 0) : null;
  const total = inputTotal !== null && output !== null ? count(inputTotal + output) : count(usage.total_tokens);
  return { input, cacheRead, cacheWrite, output, reasoning, total, cacheSplitKnown };
}

function totalInput(tokens: TokenBreakdown): number | null {
  if (tokens.input !== null) {
    return tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  }
  return tokens.total !== null && tokens.output !== null && tokens.total >= tokens.output ? tokens.total - tokens.output : null;
}

function request(
  provider: ProviderId, id: string, at: string | null, model: string | null, tokens: TokenBreakdown,
  options: {
    vendor?: string;
    isSubagent?: boolean;
    statusCode?: number | null;
    isError?: boolean;
    role?: string;
    rawModel?: string | null;
    displayLabel?: string | null;
    roleKind?: ContextRoleKind;
    contextWindow?: number | null;
    contextUsedOverride?: number | null;
    generation?: AntigravityGeneration;
    durationMs?: number | null;
    ttftMs?: number | null;
    timingId?: string;
  } = {},
): Request {
  const safeId = clampedId(id);
  const vendor = clampedStr(options.vendor) || "session_log";
  const safeModel = model ? clampedStr(model) : null;
  const normalizedModel = safeModel ? clampedStr(normalizeModelId(safeModel)) : null;
  const safeRawModel = options.rawModel !== undefined ? (options.rawModel ? clampedStr(options.rawModel) : null) : safeModel;
  const durationMs = options.durationMs ?? options.generation?.durationMs ?? null;
  const ttftMs = options.ttftMs ?? options.generation?.ttftMs ?? null;
  const statusCode = options.statusCode ?? null;
  const isError = options.isError ?? (statusCode !== null && statusCode >= 400);
  const speedTokPerSec = isError ? null : computeSpeed(tokens.output, durationMs);
  const rawDisplayLabel = options.displayLabel ?? options.generation?.tier ?? null;
  return {
    id: safeId, timestamp: at, vendor, model: safeModel, normalizedModel, tokens, costUsd: estimateCostUsd(provider, vendor, normalizedModel, tokens),
    isSubagent: options.isSubagent ?? false, statusCode, isError,
    speedTokPerSec,
    speedGranularity: !isError && (durationMs !== null || ttftMs !== null) ? "generation" : null,
    durationMs: isError ? null : durationMs,
    ttftMs: isError ? null : ttftMs,
    role: clampedStr(options.role) || "main",
    rawModel: safeRawModel,
    displayLabel: rawDisplayLabel ? clampedStr(rawDisplayLabel) : null,
    roleKind: options.roleKind,
    contextWindow: options.contextWindow ?? null,
    contextUsedOverride: options.contextUsedOverride ?? null,
    timingId: options.timingId ? clampedId(options.timingId) : undefined,
  };
}

function event(
  kind: StatusEvent["kind"], at: string | null, model: string | null,
  detail: string | null = null, durationMs: number | null = null, ttftMs: number | null = null, errorStatus: number | null = null,
): StatusEvent {
  return {
    kind,
    timestamp: at,
    model: model ? clampedStr(model) : null,
    detail: detail ? clampedStr(detail) : null,
    durationMs,
    ttftMs,
    errorStatus,
  };
}

function timeOrder<T extends { timestamp: string | null }>(a: T, b: T): number {
  return (a.timestamp ?? "").localeCompare(b.timestamp ?? "");
}

type ReadRecords = (record: (value: RecordValue, line: number) => void) => Promise<void>;

interface TelemetryAccumulator {
  readonly feed: (o: RecordValue, line: number) => void;
  finalize(): ParsedTelemetry;
  estimateBytes(): number;
}

interface ClaudeTimingTracker {
  startMs: number | null;
  firstFrameMs: number | null;
  firstStreamMs: number;
  lastFrameMs: number | null;
}

function createClaudeAccumulator(
  sessionId: string,
  subagent: boolean,
  source: string,
  treatSidechainAsMain = false,
  appendErrorEvents = false,
): TelemetryAccumulator {
  const safeSessionId = clampedId(sessionId);
  const safeSource = clampedStr(source);
  const requests = new Map<string, Request>();
  const materializedRequests = new Map<string, Request>();
  const materializedGenTimings = new Map<string, Timing>();
  const materializedErrorEvents = new Map<string, StatusEvent>();
  const dirtyRequestIds = new Set<string>();
  const byMessage = new Map<string, string>();
  const tools = new Map<string, number>();
  const turnRequests = new Set<string>();
  const boundaryIds = new Set<string>();
  const apiRequests = new Map<string, number>();
  const apiRequestSnapshots = new Map<string, Partial<Record<ContextCategoryKey, number>>>();
  const reqTimings = new Map<string, ClaudeTimingTracker>();
  const turnTimings: Timing[] = [];
  const timeline: StatusEvent[] = [];
  const compactions: CompactionEvent[] = [];
  let turns: number | null = null;
  let toolTimeMs: number | null = null;
  let contextRequest: Request | null = null;
  let contextRequestId: string | null = null;
  let contextModel: string | null = null;
  let contextPostTokens: number | null = null;
  let lastMainPromptMs: number | null = null;
  let lastSidePromptMs: number | null = null;

  // O(1) chronological order flags & exact retained string-byte accounting.
  let timelineChronological = true;
  let lastTimelineTs = "";
  let turnTimingsChronological = true;
  let lastTurnTimingTs = "";
  let genTimingsChronological = true;
  let lastGenTimingTs = "";
  let requestsBytes = 0;
  let materializedRequestsBytes = 0;
  let genTimingsBytes = 0;
  let turnTimingsBytes = 0;
  let timelineBytes = 0;
  let compactionsBytes = 0;

  const pushTimelineEvent = (ev: StatusEvent): void => {
    const ts = ev.timestamp ?? "";
    if (timelineChronological && lastTimelineTs.localeCompare(ts) > 0) {
      timelineChronological = false;
    } else if (timelineChronological) {
      lastTimelineTs = ts;
    }
    timeline.push(ev);
    timelineBytes += estimateTimelineEventBytes(ev);
  };

  const pushTurnTiming = (t: Timing): void => {
    const ts = t.timestamp ?? "";
    if (turnTimingsChronological && lastTurnTimingTs.localeCompare(ts) > 0) {
      turnTimingsChronological = false;
    } else if (turnTimingsChronological) {
      lastTurnTimingTs = ts;
    }
    turnTimings.push(t);
    turnTimingsBytes += estimateTimingBytes(t);
  };

  // Context window category weights (system/tools from latest api-request-shape + post-compaction messages).
  let shapeWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let msgWeights: Partial<Record<ContextCategoryKey, number>> = {};
  const assistantMsgWeights = new Map<string, { agent: number; tool: number; seen: Set<string> }>();
  let assistantSeenCount = 0;
  let assistantAgentTotal = 0;
  let assistantToolTotal = 0;
  const promptSnapshots = new Map<string, Partial<Record<ContextCategoryKey, number>>>();
  let frozenContextWeights: Partial<Record<ContextCategoryKey, number>> | null = null;

  // O(1) snapshot using rolling assistant totals minus the selected request's own contribution.
  const snapshotClaudeConversationWeights = (excludeReqId: string | null): Partial<Record<ContextCategoryKey, number>> => {
    const conv: Partial<Record<ContextCategoryKey, number>> = {};
    for (const [k, v] of Object.entries(msgWeights) as Array<[ContextCategoryKey, number]>) addWeight(conv, k, v);
    const excluded = excludeReqId ? assistantMsgWeights.get(excludeReqId) : undefined;
    addWeight(conv, "agent_responses", Math.max(0, assistantAgentTotal - (excluded?.agent ?? 0)));
    addWeight(conv, "tool_calls", Math.max(0, assistantToolTotal - (excluded?.tool ?? 0)));
    return conv;
  };
  const mergeClaudeShapeAndConv = (conv: Partial<Record<ContextCategoryKey, number>>): Partial<Record<ContextCategoryKey, number>> => {
    const combined: Partial<Record<ContextCategoryKey, number>> = { ...shapeWeights };
    for (const [k, v] of Object.entries(conv) as Array<[ContextCategoryKey, number]>) addWeight(combined, k, v);
    return combined;
  };
  const snapshotClaudePromptWeights = (excludeReqId: string | null): Partial<Record<ContextCategoryKey, number>> =>
    mergeClaudeShapeAndConv(snapshotClaudeConversationWeights(excludeReqId));

  const feed = (o: RecordValue, line: number): void => {
    const at = timestamp(o.timestamp);
    const atMs = at ? Date.parse(at) : null;
    if (o.type === "api-request") {
      const apiId = clampedId(o.id);
      if (apiId) {
        if (atMs !== null) apiRequests.set(apiId, atMs);
        // Freeze conversation weights at dispatch time; merge api-request-shape when the assistant frame arrives.
        apiRequestSnapshots.set(apiId, snapshotClaudeConversationWeights(null));
      }
      return;
    }
    if (o.type === "api-request-shape") {
      const shape = object(o.shape);
      const nextShape: Partial<Record<ContextCategoryKey, number>> = {};
      if (Array.isArray(shape.system)) {
        for (const item of shape.system) {
          const text = typeof item === "string" ? item : str(object(item).text);
          if (!text) continue;
          const lower = text.toLowerCase();
          if (lower.includes("claude.md") || lower.includes("agents.md") || lower.includes("# claudemd") || lower.includes("<user_rules>")) {
            addWeight(nextShape, "rules", text.length);
          } else if (lower.includes("available skills") || lower.includes("skill.md") || lower.includes("<skills>")) {
            addWeight(nextShape, "skills", text.length);
          } else if (lower.includes("subagents") || lower.includes("available subagents")) {
            addWeight(nextShape, "subagents", text.length);
          } else {
            addWeight(nextShape, "system_prompt", text.length);
          }
        }
      }
      if (Array.isArray(shape.tools)) {
        for (const tool of shape.tools) {
          const tObj = object(tool);
          const tName = str(tObj.name).toLowerCase();
          const len = textLen(tool);
          if (tName.startsWith("mcp__") || tName.startsWith("mcp_")) addWeight(nextShape, "mcp_tools", len);
          else addWeight(nextShape, "system_tools", len);
        }
      }
      if (Object.keys(nextShape).length > 0) shapeWeights = nextShape;
      return;
    }
    const message = object(o.message);
    const rawModel = clampedStr(message.model);
    const model = rawModel === "<synthetic>" ? null : rawModel || null;
    const isSubagentRecord = subagent || o.isSidechain === true;
    const sidechain = treatSidechainAsMain ? false : isSubagentRecord;
    const uuid = clampedId(o.uuid);

    if (o.type === "user" && atMs !== null) {
      if (sidechain) lastSidePromptMs = atMs;
      else lastMainPromptMs = atMs;
    }

    if (Array.isArray(message.content)) {
      for (const item of message.content) {
        const block = object(item);
        if (atMs !== null) {
          if (o.type === "assistant" && block.type === "tool_use") {
            const toolId = clampedId(block.id);
            if (toolId && !tools.has(toolId)) tools.set(toolId, atMs);
          }
          if (o.type === "user" && block.type === "tool_result") {
            const id = clampedId(block.tool_use_id);
            const start = tools.get(id);
            if (start !== undefined && atMs >= start) {
              toolTimeMs = (toolTimeMs ?? 0) + atMs - start;
              tools.delete(id);
            }
          }
        }
        if (!sidechain && o.type === "user") {
          if (block.type === "tool_result") {
            addWeight(msgWeights, "tool_calls", textLen(block.content ?? block));
          } else if (block.type === "text") {
            const txt = str(block.text);
            if (txt.includes("<system-reminder>") || txt.includes("<command-message>")) {
              addWeight(msgWeights, "system_messages", txt.length);
            } else {
              addWeight(msgWeights, "user_messages", txt.length);
            }
          }
        }
      }
    } else if (!sidechain && o.type === "user" && typeof message.content === "string") {
      const txt = message.content;
      if (txt.includes("<system-reminder>") || txt.includes("<command-message>")) {
        addWeight(msgWeights, "system_messages", txt.length);
      } else {
        addWeight(msgWeights, "user_messages", txt.length);
      }
    }

    if (o.type === "assistant") {
      const statusCode = count(o.apiErrorStatus);
      if (rawModel === "<synthetic>" && (statusCode === null || statusCode < 400)) return;
      const tokens = tokensFor("claude", rawModel === "<synthetic>" ? {} : object(message.usage));
      const requestId = clampedId(o.requestId);
      const messageId = clampedId(message.id);
      if (tokens.total === null && tokens.input === null && tokens.output === null && statusCode === null) return;
      const recSessionId = clampedId(o.sessionId) || safeSessionId;
      const id = clampedId(JSON.stringify([recSessionId, requestId || messageId || uuid || [safeSource, line]]));
      const priorId = messageId ? byMessage.get(messageId) : undefined;
      const prior = requests.get(id) ?? (priorId ? requests.get(priorId) : undefined);
      const currentId = requestId ? id : priorId ?? id;
      // Preserve a stable generation timing ID derived from message.id (or first-seen ID) across late requestId rekeying.
      const stableTimingId =
        prior?.timingId ??
        (messageId ? clampedId(JSON.stringify([recSessionId, "msg", messageId])) : currentId);
      const next = request("claude", currentId, prior?.timestamp ?? at, model ?? prior?.model ?? null,
        tokens.total === null && prior?.tokens.total != null ? prior.tokens : tokens, {
          isSubagent: isSubagentRecord,
          statusCode: statusCode ?? prior?.statusCode,
          role: isSubagentRecord ? "subagent" : "main",
          roleKind: isSubagentRecord ? "subagent" : "main",
          timingId: stableTimingId,
        });
      if (prior && prior.id !== currentId) {
        requests.delete(prior.id);
        requestsBytes = Math.max(0, requestsBytes - estimateRequestBytes(prior));
        const prevMat = materializedRequests.get(prior.id);
        if (prevMat) {
          materializedRequests.delete(prior.id);
          materializedRequestsBytes = Math.max(0, materializedRequestsBytes - estimateRequestBytes(prevMat));
        }
        const prevGt = materializedGenTimings.get(prior.id);
        if (prevGt) {
          materializedGenTimings.delete(prior.id);
          genTimingsBytes = Math.max(0, genTimingsBytes - estimateTimingBytes(prevGt));
        }
        materializedErrorEvents.delete(prior.id);
        dirtyRequestIds.delete(prior.id);
        if (turnRequests.delete(prior.id)) turnRequests.add(currentId);
        const oldTiming = reqTimings.get(prior.id);
        if (oldTiming) {
          reqTimings.delete(prior.id);
          reqTimings.set(currentId, oldTiming);
        }
        const oldW = assistantMsgWeights.get(prior.id);
        if (oldW) {
          assistantMsgWeights.delete(prior.id);
          assistantMsgWeights.set(currentId, oldW);
        }
        const oldSnap = promptSnapshots.get(prior.id);
        if (oldSnap) {
          promptSnapshots.delete(prior.id);
          promptSnapshots.set(currentId, oldSnap);
        }
      }
      if (messageId) byMessage.set(messageId, currentId);
      const replaced = requests.get(currentId);
      if (replaced) requestsBytes = Math.max(0, requestsBytes - estimateRequestBytes(replaced));
      requests.set(currentId, next);
      requestsBytes += estimateRequestBytes(next);
      dirtyRequestIds.add(currentId);

      // Track per-request timing from api-request / requestRef + thinkingDurationMs / toolInputStreamMs.
      const refRaw = o.requestRef;
      const refId = clampedId(typeof refRaw === "string" ? refRaw : object(refRaw).id);
      const apiStart = refId ? apiRequests.get(refId) ?? null : null;
      const existingTiming = reqTimings.get(currentId);
      const streamHint = number(o.thinkingDurationMs) ?? number(o.toolInputStreamMs) ?? 0;
      if (!existingTiming) {
        const promptMs = sidechain ? lastSidePromptMs : lastMainPromptMs;
        const fallbackStart =
          atMs !== null && promptMs !== null && atMs > promptMs && atMs - promptMs <= 600_000 ? promptMs : null;
        // Consume the preceding prompt as soon as the next assistant request starts, even when api-request supplied startMs.
        if (sidechain) lastSidePromptMs = null;
        else lastMainPromptMs = null;
        reqTimings.set(currentId, {
          startMs: apiStart ?? fallbackStart,
          firstFrameMs: atMs,
          firstStreamMs: streamHint,
          lastFrameMs: atMs,
        });
      } else {
        if (existingTiming.startMs === null && apiStart !== null) existingTiming.startMs = apiStart;
        if (atMs !== null && (existingTiming.lastFrameMs === null || atMs >= existingTiming.lastFrameMs)) {
          existingTiming.lastFrameMs = atMs;
        }
      }

      if (!sidechain && !promptSnapshots.has(currentId)) {
        // Merge dispatch-time conversation weights with current api-request-shape when linked by requestRef.
        const dispatchConv = refId ? apiRequestSnapshots.get(refId) : undefined;
        promptSnapshots.set(currentId, dispatchConv ? mergeClaudeShapeAndConv(dispatchConv) : snapshotClaudePromptWeights(currentId));
      }

      if (!sidechain && Array.isArray(message.content)) {
        let entry = assistantMsgWeights.get(currentId);
        if (!entry) {
          entry = { agent: 0, tool: 0, seen: new Set<string>() };
          assistantMsgWeights.set(currentId, entry);
        }
        for (const item of message.content) {
          const block = object(item);
          const isTool = block.type === "tool_use";
          const blockLen = isTool ? textLen(block) : textLen(block.text ?? block.thinking ?? block);
          if (blockLen <= 0) continue;
          const preview =
            typeof block.text === "string"
              ? block.text
              : typeof block.thinking === "string"
                ? block.thinking
                : "";
          const sig = JSON.stringify([
            clampedStr(block.type, 64),
            clampedId(block.id, 128),
            clampedStr(block.name, 128),
            blockLen,
            preview.slice(0, 64),
            preview.slice(-32),
          ]);
          if (entry.seen.has(sig)) continue;
          entry.seen.add(sig);
          assistantSeenCount += 1;
          if (isTool) {
            entry.tool += blockLen;
            assistantToolTotal += blockLen;
          } else {
            entry.agent += blockLen;
            assistantAgentTotal += blockLen;
          }
        }
      }

      if (!sidechain && totalInput(next.tokens) !== null) {
        contextRequest = next;
        contextRequestId = currentId;
        contextModel = next.model;
        contextPostTokens = null;
        frozenContextWeights = promptSnapshots.get(currentId) ?? snapshotClaudePromptWeights(currentId);
        turnRequests.add(currentId);
      }
      return;
    }
    if (sidechain || (uuid && boundaryIds.has(uuid))) return;
    if (o.subtype === "compact_boundary") {
      if (uuid) boundaryIds.add(uuid);
      const metadata = object(o.compactMetadata);
      const preTokens = count(metadata.preTokens ?? o.preTokens);
      const postTokens = count(metadata.postTokens ?? o.postTokens);
      const compEv: CompactionEvent = { timestamp: at, model: contextModel, preTokens, postTokens };
      compactions.push(compEv);
      compactionsBytes += estimateCompactionBytes(compEv);
      pushTimelineEvent(event("compacted", at, contextModel));
      contextRequest = null;
      contextRequestId = null;
      contextPostTokens = postTokens;
      msgWeights = {};
      assistantMsgWeights.clear();
      assistantSeenCount = 0;
      assistantAgentTotal = 0;
      assistantToolTotal = 0;
      promptSnapshots.clear();
      apiRequestSnapshots.clear();
      frozenContextWeights = null;
    } else if (o.subtype === "turn_duration") {
      if (uuid) boundaryIds.add(uuid);
      const duration = number(o.durationMs);
      const rows = [...turnRequests].map((id) => requests.get(id));
      const output = rows.length && rows.every((row) => row?.tokens.output != null)
        ? rows.reduce((sum, row) => sum + (row?.tokens.output ?? 0), 0) : null;
      const models = new Set(rows.map((row) => row?.model ?? null));
      const turnModel = models.size === 1 ? rows[0]?.model ?? null : null;
      turns = (turns ?? 0) + 1;
      pushTurnTiming({
        id: uuid ? `claude-turn:${uuid}` : `claude-turn:${safeSessionId}:${line}`,
        timestamp: at,
        model: turnModel,
        output,
        durationMs: duration,
        ttftMs: null,
        granularity: "turn",
      });
      pushTimelineEvent(event("turn_complete", at, turnModel, null, duration));
      turnRequests.clear();
    }
  };

  const setGenTiming = (id: string, timing: Timing): void => {
    const prev = materializedGenTimings.get(id);
    if (prev) {
      genTimingsBytes = Math.max(0, genTimingsBytes - estimateTimingBytes(prev));
      if (prev.timestamp !== timing.timestamp) genTimingsChronological = false;
    } else if (genTimingsChronological) {
      const ts = timing.timestamp ?? "";
      if (lastGenTimingTs.localeCompare(ts) > 0) genTimingsChronological = false;
      else lastGenTimingTs = ts;
    }
    materializedGenTimings.set(id, timing);
    genTimingsBytes += estimateTimingBytes(timing);
  };

  const deleteGenTiming = (id: string): void => {
    const prev = materializedGenTimings.get(id);
    if (!prev) return;
    materializedGenTimings.delete(id);
    genTimingsBytes = Math.max(0, genTimingsBytes - estimateTimingBytes(prev));
  };

  const finalize = (): ParsedTelemetry => {
    for (const id of dirtyRequestIds) {
      const rawRow = requests.get(id);
      if (!rawRow) {
        const prevMat = materializedRequests.get(id);
        if (prevMat) {
          materializedRequests.delete(id);
          materializedRequestsBytes = Math.max(0, materializedRequestsBytes - estimateRequestBytes(prevMat));
        }
        deleteGenTiming(id);
        materializedErrorEvents.delete(id);
        continue;
      }
      const row: Request = { ...rawRow };
      const tr = reqTimings.get(id);
      if (tr && !row.isError) {
        let ttftMs: number | null = null;
        if (tr.startMs !== null && tr.firstFrameMs !== null && tr.firstFrameMs >= tr.startMs) {
          ttftMs = Math.max(0, tr.firstFrameMs - tr.firstStreamMs - tr.startMs);
        }
        let durationMs: number | null = null;
        if (tr.startMs !== null && tr.lastFrameMs !== null && tr.lastFrameMs > tr.startMs) {
          durationMs = tr.lastFrameMs - tr.startMs;
        } else if (tr.firstFrameMs !== null && tr.lastFrameMs !== null && tr.lastFrameMs > tr.firstFrameMs) {
          durationMs = tr.lastFrameMs - tr.firstFrameMs + tr.firstStreamMs;
        }
        if (durationMs !== null && durationMs >= 25) {
          row.durationMs = durationMs;
          row.ttftMs = ttftMs;
          row.speedTokPerSec = computeSpeed(row.tokens.output, durationMs);
          row.speedGranularity = "generation";
          if (treatSidechainAsMain || !row.isSubagent) {
            setGenTiming(id, {
              id: `claude-gen:${row.timingId ?? row.id}`,
              timestamp: row.timestamp,
              model: row.model,
              output: row.tokens.output,
              durationMs,
              ttftMs,
              granularity: "generation",
            });
          } else {
            deleteGenTiming(id);
          }
        } else {
          if (ttftMs !== null) row.ttftMs = ttftMs;
          deleteGenTiming(id);
        }
      } else {
        deleteGenTiming(id);
      }
      const prevMat = materializedRequests.get(id);
      if (prevMat) materializedRequestsBytes = Math.max(0, materializedRequestsBytes - estimateRequestBytes(prevMat));
      materializedRequests.set(id, row);
      materializedRequestsBytes += estimateRequestBytes(row);
      if (appendErrorEvents && row.isError) {
        materializedErrorEvents.set(id, event("error", row.timestamp, row.model, null, null, null, row.statusCode));
      } else {
        materializedErrorEvents.delete(id);
      }
    }
    dirtyRequestIds.clear();

    const data = empty();
    data.toolTimeMs = toolTimeMs;
    data.turns = turns;
    data.compactions = compactions.map((item) => ({ ...item }));
    if (materializedGenTimings.size > 0) {
      data.timings = [...materializedGenTimings.values()];
      data.timingsChronological = genTimingsChronological;
    } else {
      data.timings = [...turnTimings];
      data.timingsChronological = turnTimingsChronological;
    }
    data.requests = [...materializedRequests.values()];
    const resolvedContextReq =
      contextRequestId !== null
        ? (materializedRequests.get(contextRequestId) ?? (contextRequest ? { ...contextRequest } : null))
        : null;
    data.context = {
      request: resolvedContextReq,
      model: contextModel,
      window: null,
      postTokens: contextPostTokens,
    };
    if (appendErrorEvents && materializedErrorEvents.size > 0) {
      data.timeline = [...timeline, ...materializedErrorEvents.values()];
      data.timelineChronological = false;
    } else {
      data.timeline = [...timeline];
      data.timelineChronological = timelineChronological;
    }
    if ((treatSidechainAsMain || !subagent) && frozenContextWeights && Object.keys(frozenContextWeights).length > 0) {
      data.contextCategories = { weights: { ...frozenContextWeights }, exact: false };
    }
    return data;
  };

  const estimateBytes = (): number =>
    1024 +
    requestsBytes +
    materializedRequestsBytes +
    genTimingsBytes +
    turnTimingsBytes +
    timelineBytes +
    compactionsBytes +
    materializedErrorEvents.size * 160 +
    byMessage.size * 128 +
    tools.size * 96 +
    apiRequests.size * 96 +
    apiRequestSnapshots.size * 256 +
    promptSnapshots.size * 256 +
    assistantMsgWeights.size * 384 +
    assistantSeenCount * 224 +
    boundaryIds.size * 96;

  return { feed, finalize, estimateBytes };
}

const CODEX_COUNTERS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;
type CodexCounterKey = (typeof CODEX_COUNTERS)[number];
type CodexUsageCounters = Record<CodexCounterKey, number | null>;

function extractCodexUsageCounters(raw: unknown): CodexUsageCounters {
  const u = object(raw);
  return {
    input_tokens: count(u.input_tokens),
    cached_input_tokens: count(u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens),
    cache_write_input_tokens: count(u.cache_write_input_tokens ?? u.cache_creation_input_tokens ?? u.cache_write_tokens),
    output_tokens: count(u.output_tokens),
    reasoning_output_tokens: count(u.reasoning_output_tokens ?? u.thinking_tokens),
    total_tokens: count(u.total_tokens),
  };
}

function hasAnyCodexCounter(usage: CodexUsageCounters): boolean {
  return (
    usage.input_tokens !== null ||
    usage.cached_input_tokens !== null ||
    usage.cache_write_input_tokens !== null ||
    usage.output_tokens !== null ||
    usage.reasoning_output_tokens !== null ||
    usage.total_tokens !== null
  );
}

const usageSignature = (usage: CodexUsageCounters) => JSON.stringify(CODEX_COUNTERS.map((key) => usage[key]));

function cumulativeDelta(previous: CodexUsageCounters, next: CodexUsageCounters): CodexUsageCounters | null {
  const delta: CodexUsageCounters = {
    input_tokens: null,
    cached_input_tokens: null,
    cache_write_input_tokens: null,
    output_tokens: null,
    reasoning_output_tokens: null,
    total_tokens: null,
  };
  for (const key of CODEX_COUNTERS) {
    const before = previous[key];
    const after = next[key];
    if (before === null || after === null) continue;
    if (after < before) return null;
    delta[key] = after - before;
  }
  return delta.total_tokens ? delta : null;
}

/** Finds the queued responses covered by a single cumulative snapshot. */
function coveredPrimary(pending: readonly CodexCandidate[], delta: CodexUsageCounters): CodexCandidate[] {
  const target = delta.total_tokens;
  if (!target) return [];
  const sums = CODEX_COUNTERS.map((): number | null => 0);
  for (const [index, entry] of pending.entries()) {
    for (const [i, key] of CODEX_COUNTERS.entries()) {
      const value = entry.usage[key];
      const sum = sums[i];
      sums[i] = sum === null || value === null ? null : sum + value;
    }
    const total = sums.at(-1);
    if (total == null || total > target) break;
    if (total === target && CODEX_COUNTERS.every((key, i) => {
      const value = delta[key];
      return sums[i] === null || value === null || sums[i] === value;
    })) return pending.slice(0, index + 1);
  }
  return [];
}

function quota(raw: unknown): QuotaWindow | null {
  const value = object(raw);
  const used = number(value.used_percent);
  const usedPercent = used !== null && used <= 100 ? used : null;
  const windowMinutes = positive(value.window_minutes ?? value.window_duration_mins);
  const resetsAt = timestamp(value.resets_at);
  if (usedPercent === null && windowMinutes === null && resetsAt === null) return null;
  return { windowMinutes, usedPercent, remainingPercent: usedPercent === null ? null : 100 - usedPercent, resetsAt };
}

interface CodexCandidate {
  orderIndex: number;
  thread: string;
  turn: string;
  rootTurn: string;
  id: string;
  at: string | null;
  usage: CodexUsageCounters;
  model: string | null;
  window: number | null;
  epoch: number;
  line: number;
  durationMs: number | null;
  ttftMs: number | null;
  stepStartMs: number | null;
  contextWeights: Partial<Record<ContextCategoryKey, number>> | null;
}

function estimateCodexCandidateBytes(c: CodexCandidate): number {
  return (
    260 +
    strBytes(c.thread) +
    strBytes(c.turn) +
    strBytes(c.rootTurn) +
    strBytes(c.id) +
    strBytes(c.at) +
    strBytes(c.model) +
    (c.contextWeights ? 128 : 0)
  );
}

function createCodexAccumulator(
  sessionId: string,
  configuredVendor: string,
  onFullRebuild?: () => void,
): TelemetryAccumulator {
  const safeSessionId = clampedId(sessionId);
  const models = new Map<string, string>();
  const primaryIds = new Set<string>();
  const orderedCandidates: CodexCandidate[] = [];
  const candidatesByTurnId = new Map<string, number[]>();
  const pendingPrimary = new Map<string, CodexCandidate[]>();
  const quotas = new Map<string, QuotaGroupSnapshot>();
  const turnEvents = new Map<string, { turn: string; rootTurn: string; event: StatusEvent; isMainThread: boolean }>();
  const turnEventKeysByTurnId = new Map<string, string[]>();
  const turnStartMsByTurn = new Map<string, number>();
  const compactions = new Set<string>();
  const compactionsByExplicitKey = new Map<string, { event: CompactionEvent; retainedLen: number }>();
  const baseCompactions: CompactionEvent[] = [];
  const baseTimeline: StatusEvent[] = [];
  let toolTimeMs: number | null = null;
  let baseContext: ParsedTelemetry["context"] = { request: null, model: null, window: null, postTokens: null };
  let latestCompactionRetainedLen = 0;
  let seenUsageSinceCompaction = false;
  let vendor = clampedStr(configuredVendor);
  let model: string | null = null;
  let turn = "";
  let window: number | null = null;
  let windowEpoch = 0;
  let sequence = 0;
  let baseline: CodexUsageCounters | null = null;
  let lastCount: CodexUsageCounters | null = null;
  let latestResponse: CodexCandidate | null = null;
  let latestLegacySignature: string | null = null;
  let currentModelPending = false;
  let baselineAfterCompaction = false;
  let compactedCopySignature: string | null = null;
  let previousCompaction: { line: number; type: string; explicitKey: string } | null = null;

  // Incremental finalization state so appending 1 line updates aggregates/context/timings in O(1).
  const materializedRequests: Request[] = [];
  const candidateToReqIndex: number[] = [];
  const outputByTurn = new Map<string, { tokens: number; complete: boolean; models: Set<string | null> }>();
  const turnFirstReqIndex = new Map<string, { reqIndex: number; stepStartMs: number | null }>();
  const genTimings: Timing[] = [];
  const reqIndexToGenTimingIndex = new Map<number, number>();
  const rootTurnsWithGenTtft = new Set<string>();
  const turnToRoot = new Map<string, string>();
  const turnTimelineEvents: StatusEvent[] = [];
  const turnTimelineIdxByKey = new Map<string, number>();
  const mainRootTurns = new Set<string>();
  const timedTurns = new Set<string>();
  const turnTimings: Timing[] = [];
  const turnTimingIdxByKey = new Map<string, number>();
  const fallbackTtftByRoot = new Map<string, Timing>();
  const turnFallbackKeyByEventKey = new Map<string, string>();
  const dirtyCandidateIndices = new Set<number>();
  const dirtyTurnEventKeys = new Set<string>();
  let latestContextEntry: {
    candidateIndex: number;
    reqIndex: number;
    row: Request;
    model: string | null;
    itemWindow: number | null;
    epoch: number;
    contextWeights: Partial<Record<ContextCategoryKey, number>> | null;
  } | null = null;
  let needsFullRebuild = false;

  // O(1) chronological order flags & exact retained string-byte accounting.
  let baseTimelineChronological = true;
  let lastBaseTimelineTs = "";
  let turnTimelineChronological = true;
  let lastTurnTimelineTs = "";
  let genTimingsChronological = true;
  let lastGenTimingTs = "";
  let turnTimingsChronological = true;
  let lastTurnTimingTs = "";
  let candidatesBytes = 0;
  let materializedReqBytes = 0;
  let baseTimelineBytes = 0;
  let turnTimelineBytes = 0;
  let genTimingsBytes = 0;
  let turnTimingsBytes = 0;
  let compactionsBytes = 0;
  let quotasBytes = 0;

  const pushBaseTimeline = (ev: StatusEvent): void => {
    const ts = ev.timestamp ?? "";
    if (baseTimelineChronological && lastBaseTimelineTs.localeCompare(ts) > 0) {
      baseTimelineChronological = false;
    } else if (baseTimelineChronological) {
      lastBaseTimelineTs = ts;
    }
    baseTimeline.push(ev);
    baseTimelineBytes += estimateTimelineEventBytes(ev);
  };

  // Per-step wall-clock timing tracker for Codex main-thread requests (only populated when timestamps strictly advance).
  let stepStartMs: number | null = null;
  let firstOutputMs: number | null = null;
  // Context window category weights (system/developer/tools + post-compaction conversation items).
  const staticWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let msgWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let pendingStepReplyWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let frozenContextWeights: Partial<Record<ContextCategoryKey, number>> | null = null;
  let awaitingPostCompactionPrompt = false;

  const markCandidateWindowUpdated = (item: CodexCandidate, nextWindow: number | null) => {
    const resolved = nextWindow ?? item.window;
    if (resolved === item.window) return;
    item.window = resolved;
    if (timedTurns.has(item.rootTurn)) needsFullRebuild = true;
    else dirtyCandidateIndices.add(item.orderIndex);
  };

  const registerCandidate = (candidate: CodexCandidate) => {
    orderedCandidates.push(candidate);
    candidatesBytes += estimateCodexCandidateBytes(candidate);
    if (candidate.turn) {
      const list = candidatesByTurnId.get(candidate.turn);
      if (list) list.push(candidate.orderIndex);
      else candidatesByTurnId.set(candidate.turn, [candidate.orderIndex]);
    }
    if (timedTurns.has(candidate.rootTurn)) needsFullRebuild = true;
    else dirtyCandidateIndices.add(candidate.orderIndex);
  };

  const foldPendingReply = () => {
    for (const [k, v] of Object.entries(pendingStepReplyWeights) as Array<[ContextCategoryKey, number]>) {
      addWeight(msgWeights, k, v);
    }
    pendingStepReplyWeights = {};
  };

  const snapshotCodexPromptWeights = (): Partial<Record<ContextCategoryKey, number>> => {
    const combined: Partial<Record<ContextCategoryKey, number>> = { ...staticWeights };
    for (const [k, v] of Object.entries(msgWeights) as Array<[ContextCategoryKey, number]>) addWeight(combined, k, v);
    return combined;
  };

  const consumeStepTiming = (atMs: number | null): { durationMs: number | null; ttftMs: number | null; originMs: number | null } => {
    const originMs = stepStartMs;
    if (originMs === null || atMs === null || atMs <= originMs || atMs - originMs > 1_800_000) {
      if (atMs !== null) stepStartMs = atMs;
      firstOutputMs = null;
      return { durationMs: null, ttftMs: null, originMs: null };
    }
    const durationMs = atMs - originMs;
    const ttftMs = firstOutputMs !== null && firstOutputMs >= originMs && firstOutputMs <= atMs ? firstOutputMs - originMs : null;
    stepStartMs = atMs;
    firstOutputMs = null;
    return { durationMs, ttftMs, originMs };
  };

  const feed = (o: RecordValue, line: number): void => {
    const payload = object(o.payload);
    const at = timestamp(o.timestamp ?? payload.timestamp ?? payload.completed_at ?? payload.started_at);
    const atMs = at ? Date.parse(at) : null;
    const type = o.type === "event_msg" ? payload.type : o.type;
    const turnId = clampedId(payload.turn_id) || turn;
    const rootTurn = clampedId(payload.root_turn_id) || turnId;
    const turnEpoch = JSON.stringify([turnId, windowEpoch]);
    const eventThread = clampedId(payload.thread_id) || clampedId(payload.session_id);
    const isMainThread = !eventThread || eventThread === safeSessionId;
    if (type === "session_meta") {
      const nextVendor = clampedStr(payload.model_provider) || vendor;
      if (nextVendor !== vendor && orderedCandidates.length > 0) needsFullRebuild = true;
      vendor = nextVendor;
      model = clampedStr(payload.model) || model;
      window = positive(payload.model_context_window ?? payload.context_window) ?? window;
      addWeight(staticWeights, "system_prompt", textLen(payload.base_instructions));
    } else if (type === "turn_context") {
      const nextModel = clampedStr(payload.model) || null;
      if (turnId && nextModel && models.get(turnId) !== nextModel) {
        models.set(turnId, nextModel);
        // O(1) per-turn update for normal `task_started -> turn_context` flow without triggering full-history rebuilds.
        const evKeys = turnEventKeysByTurnId.get(turnId);
        if (evKeys) {
          for (const evKey of evKeys) {
            if (dirtyTurnEventKeys.has(evKey)) continue;
            const tlIdx = turnTimelineIdxByKey.get(evKey);
            if (tlIdx !== undefined) {
              const prevEv = turnTimelineEvents[tlIdx];
              const nextEv: StatusEvent = { ...prevEv, model: nextModel };
              turnTimelineBytes += estimateTimelineEventBytes(nextEv) - estimateTimelineEventBytes(prevEv);
              turnTimelineEvents[tlIdx] = nextEv;
            }
            const evRecord = turnEvents.get(evKey);
            const output = evRecord?.rootTurn ? outputByTurn.get(evRecord.rootTurn) : undefined;
            const timingModel = output?.models.size === 1 ? [...output.models][0] : nextModel;
            const ttIdx = turnTimingIdxByKey.get(evKey);
            if (ttIdx !== undefined) {
              const prevT = turnTimings[ttIdx];
              const nextT: Timing = { ...prevT, model: timingModel };
              turnTimingsBytes += estimateTimingBytes(nextT) - estimateTimingBytes(prevT);
              turnTimings[ttIdx] = nextT;
            }
            const fbKey = turnFallbackKeyByEventKey.get(evKey);
            if (fbKey !== undefined) {
              const prevFb = fallbackTtftByRoot.get(fbKey);
              if (prevFb) fallbackTtftByRoot.set(fbKey, { ...prevFb, model: timingModel });
            }
          }
        }
        const cIndices = candidatesByTurnId.get(turnId);
        if (cIndices) {
          for (const cIdx of cIndices) {
            const cand = orderedCandidates[cIdx];
            if (!cand || cand.model !== null) continue;
            if (cIdx >= candidateToReqIndex.length) continue;
            if (timedTurns.has(cand.rootTurn) || cand.rootTurn !== cand.turn) {
              needsFullRebuild = true;
              break;
            }
            dirtyCandidateIndices.add(cIdx);
          }
        }
      }
      if (isMainThread) {
        if (turnId !== turn) {
          latestLegacySignature = null;
          if (atMs !== null && stepStartMs === null) {
            stepStartMs = atMs;
            firstOutputMs = null;
          }
        }
        if (nextModel && model && nextModel !== model) {
          if (!currentModelPending) window = null;
          windowEpoch += 1;
          latestContextEntry = null;
          baseContext = { request: null, model: nextModel, window, postTokens: null };
        }
        turn = turnId;
        model = nextModel ?? model;
        window = positive(payload.model_context_window) ?? window;
        currentModelPending = false;
      }
    } else if (o.type === "response_item") {
      const pType = str(payload.type);
      const pRole = str(payload.role);
      if (pType === "additional_tools") {
        const toolsArr = Array.isArray(payload.tools) ? payload.tools : null;
        if (toolsArr) {
          for (const tool of toolsArr) {
            const tName = str(object(tool).name).toLowerCase();
            if (tName.startsWith("mcp__") || tName.startsWith("mcp_")) addWeight(staticWeights, "mcp_tools", textLen(tool));
            else addWeight(staticWeights, "system_tools", textLen(tool));
          }
        } else {
          addWeight(staticWeights, "system_tools", textLen(payload));
        }
      } else if (pType === "message" && pRole === "developer") {
        const txt = JSON.stringify(payload.content ?? "");
        const lower = txt.toLowerCase();
        if (lower.includes("skills_instructions") || lower.includes("skill.md")) addWeight(staticWeights, "skills", txt.length);
        else if (lower.includes("agents.md") || lower.includes("user_instructions")) addWeight(staticWeights, "rules", txt.length);
        else addWeight(staticWeights, "system_prompt", txt.length);
      } else if (pType === "message" && pRole === "user") {
        if (isMainThread) {
          foldPendingReply();
          addWeight(msgWeights, "user_messages", textLen(payload.content ?? payload));
          awaitingPostCompactionPrompt = false;
          if (atMs !== null) {
            stepStartMs = atMs;
            firstOutputMs = null;
          }
        }
      } else if (pType === "function_call_output" || pType === "custom_tool_call_output" || pType === "mcp_tool_call_output") {
        if (isMainThread) {
          foldPendingReply();
          addWeight(msgWeights, "tool_calls", textLen(payload.output ?? payload));
          awaitingPostCompactionPrompt = false;
          if (atMs !== null) {
            stepStartMs = atMs;
            firstOutputMs = null;
          }
        }
      } else if (pType === "function_call" || pType === "custom_tool_call" || pType === "mcp_tool_call") {
        if (isMainThread) {
          // Hold current step's output in pendingStepReplyWeights so it is excluded from its own input snapshot.
          addWeight(pendingStepReplyWeights, "tool_calls", textLen(payload));
          awaitingPostCompactionPrompt = false;
        }
      } else if (pType === "reasoning" || (pType === "message" && pRole === "assistant")) {
        if (isMainThread) {
          addWeight(pendingStepReplyWeights, "agent_responses", textLen(payload.content ?? payload.summary ?? payload));
          awaitingPostCompactionPrompt = false;
        }
      }
    } else if (type === "item_started" || type === "item_completed") {
      const item = object(payload.item);
      const itemType = str(item.type);
      const startedMs = number(payload.started_at_ms);
      const completedMs = number(payload.completed_at_ms);
      if (itemType === "UserMessage") {
        if (isMainThread) {
          const refMs = completedMs ?? startedMs ?? atMs;
          if (refMs !== null) {
            stepStartMs = refMs;
            firstOutputMs = null;
          }
        }
      } else if (itemType === "CommandExecution" && type === "item_completed") {
        const cmdMs =
          startedMs !== null && completedMs !== null && completedMs >= startedMs
            ? completedMs - startedMs
            : parseCodexDurationMs(item.duration_ms ?? payload.duration_ms ?? item.duration ?? payload.duration);
        if (cmdMs !== null) {
          const nextToolMs = (toolTimeMs ?? 0) + cmdMs;
          if (Number.isFinite(nextToolMs) && nextToolMs <= Number.MAX_SAFE_INTEGER) {
            toolTimeMs = nextToolMs;
          }
        }
      } else if (isMainThread && (itemType === "Reasoning" || itemType === "AgentMessage")) {
        // Use persisted item_completed.started_at_ms when available (since rollout drops item_started),
        // or item_started's timestamp; keep the earliest valid start even if completions arrive out of order.
        const outMs = type === "item_started" ? (startedMs ?? atMs) : startedMs;
        if (stepStartMs !== null && outMs !== null && outMs >= stepStartMs && (firstOutputMs === null || outMs < firstOutputMs)) {
          firstOutputMs = outMs;
        }
      }
    } else if (type === "token_usage_record") {
      const response = clampedId(payload.response_id);
      if (!response) return;
      const thread = clampedId(payload.thread_id) || clampedId(payload.session_id) || safeSessionId;
      const id = clampedId(JSON.stringify([thread, response]));
      if (primaryIds.has(id)) return;
      const isSub = thread !== safeSessionId;
      // Only main-thread responses share the session's step timing tracker, pending snapshot queue, and fallback response.
      const timing = isSub ? { durationMs: null, ttftMs: null, originMs: null } : consumeStepTiming(atMs);
      const candidateWeights = !isSub ? snapshotCodexPromptWeights() : null;
      const usageCounters = extractCodexUsageCounters(payload.usage);
      const candidate: CodexCandidate = {
        orderIndex: orderedCandidates.length,
        thread,
        turn: turnId,
        rootTurn,
        id,
        at,
        usage: usageCounters,
        model: models.get(turnId) ?? model,
        window: isSub ? null : window,
        epoch: windowEpoch,
        line,
        durationMs: timing.durationMs,
        ttftMs: timing.ttftMs,
        stepStartMs: timing.originMs,
        contextWeights: candidateWeights,
      };
      primaryIds.add(id);
      registerCandidate(candidate);
      if (!isSub) {
        seenUsageSinceCompaction = true;
        awaitingPostCompactionPrompt = false;
        foldPendingReply();
        latestResponse = candidate;
        const pending = pendingPrimary.get(turnEpoch) ?? [];
        pending.push(candidate);
        pendingPrimary.set(turnEpoch, pending);
        latestLegacySignature = JSON.stringify([turnId, windowEpoch, usageSignature(candidate.usage)]);
      }
    } else if (type === "token_count") {
      const observed = object(payload.rate_limits);
      const label = clampedStr(observed.limit_name) || clampedStr(observed.limit_id) || "codex";
      const limits = [quota(observed.primary), quota(observed.secondary)].filter((value): value is QuotaWindow => value !== null);
      const fiveHour = limits.find((value) => value.windowMinutes === 300) ?? null;
      const weekly = limits.find((value) => value.windowMinutes === 10080) ?? null;
      if (fiveHour || weekly) {
        const nextQuota: QuotaGroupSnapshot = { label, fiveHour, weekly, observedAt: at, current: true };
        const prevQuota = quotas.get(label);
        if (prevQuota) quotasBytes = Math.max(0, quotasBytes - estimateQuotaBytes(prevQuota));
        quotas.set(label, nextQuota);
        quotasBytes += estimateQuotaBytes(nextQuota);
      }
      if (!isMainThread) return;

      const info = object(payload.info);
      const nextWindow = positive(info.model_context_window);
      window = nextWindow ?? window;
      const totals = extractCodexUsageCounters(info.total_token_usage);
      const last = extractCodexUsageCounters(info.last_token_usage);
      const hasTotals = totals.total_tokens !== null;
      const previous = baseline;
      if (hasTotals) baseline = totals;
      const unchangedTotals = hasTotals && previous !== null && usageSignature(previous) === usageSignature(totals);
      if (unchangedTotals) {
        baselineAfterCompaction = false;
        return;
      }
      const delta = hasTotals && previous ? cumulativeDelta(previous, totals) : null;
      const lastTotal = last.total_tokens;
      const lastSignature = usageSignature(last);
      const pending = pendingPrimary.get(turnEpoch) ?? [];
      const adjacent = pending.at(-1);
      if (lastTotal === null && !hasTotals && adjacent?.line === line - 1) {
        markCandidateWindowUpdated(adjacent, nextWindow);
        // Keep the response queued for a later snapshot that actually carries usage.
        return;
      }
      const cumulative = delta ?? (!previous && hasTotals ? totals : null);
      const matched = cumulative ? coveredPrimary(pending, cumulative) : [];
      const exact = lastTotal !== null ? pending.find((item) => usageSignature(item.usage) === lastSignature) : undefined;
      if (matched.length || exact) {
        const consumed = new Set(matched.length ? matched : exact ? [exact] : []);
        for (const item of consumed) markCandidateWindowUpdated(item, nextWindow);
        const remaining = pending.filter((item) => !consumed.has(item));
        if (remaining.length) pendingPrimary.set(turnEpoch, remaining);
        else pendingPrimary.delete(turnEpoch);
        const matchedUsage = lastTotal !== null ? last : cumulative;
        if (matchedUsage) latestLegacySignature = JSON.stringify([turnId, windowEpoch, usageSignature(matchedUsage)]);
        baselineAfterCompaction = false;
        return;
      }
      const copiedUsage = baselineAfterCompaction && lastSignature === compactedCopySignature;
      if (hasTotals || lastTotal !== null || copiedUsage) baselineAfterCompaction = false;
      if (previous && hasTotals && !delta) {
        sequence += 1;
        latestLegacySignature = null;
        lastCount = null;
        return;
      }
      if (copiedUsage && !delta) return;
      let partial: CodexCandidate[] = [];
      if (cumulative && lastTotal !== null && lastTotal > 0 && pending.length) {
        const remainder = cumulativeDelta(last, cumulative);
        if (remainder) partial = coveredPrimary(pending, remainder);
      }
      if (partial.length) {
        for (const item of partial) markCandidateWindowUpdated(item, nextWindow);
        const remaining = pending.slice(partial.length);
        if (remaining.length) pendingPrimary.set(turnEpoch, remaining);
        else pendingPrimary.delete(turnEpoch);
      }
      const useLast = lastTotal !== null && lastTotal > 0 &&
        (partial.length > 0 || !delta || usageSignature(delta) === usageSignature(last) || delta.total_tokens === lastTotal);
      const usage = useLast ? last : delta;
      if (!usage) return;
      const signature = usageSignature(usage);
      const legacyKey = JSON.stringify([turnId, windowEpoch, signature]);
      if (!hasTotals && legacyKey === latestLegacySignature) return;
      lastCount = usage;
      latestLegacySignature = legacyKey;
      const timing = isMainThread ? consumeStepTiming(atMs) : { durationMs: null, ttftMs: null, originMs: null };
      const candidateWeights = isMainThread ? snapshotCodexPromptWeights() : null;
      if (isMainThread) {
        seenUsageSinceCompaction = true;
        awaitingPostCompactionPrompt = false;
        foldPendingReply();
      }
      const id = clampedId(JSON.stringify([safeSessionId, "legacy", turnId, windowEpoch, at, sequence, hasTotals ? usageSignature(totals) : signature]));
      registerCandidate({
        orderIndex: orderedCandidates.length,
        thread: safeSessionId,
        turn: turnId,
        rootTurn,
        id,
        at,
        usage,
        model: models.get(turnId) ?? model,
        window,
        epoch: windowEpoch,
        line,
        durationMs: timing.durationMs,
        ttftMs: timing.ttftMs,
        stepStartMs: timing.originMs,
        contextWeights: candidateWeights,
      });
    } else if (type === "compacted" || type === "context_compacted") {
      if (!isMainThread) return;
      const explicitKey = clampedId(payload.window_id) || clampedId(payload.compaction_response_id);
      const key = explicitKey || at || String(line);
      const retained = object(payload.retained_context);
      const retainedLen = textLen(retained.summary ?? retained.messages ?? retained.items ?? retained.content);
      const copied = extractCodexUsageCounters(object(payload.latest_token_usage_record).usage);
      const explicitPre = count(payload.pre_tokens ?? copied.input_tokens);
      const inferredPre = explicitPre ?? latestResponse?.usage.input_tokens ?? lastCount?.input_tokens ?? null;
      const post = count(payload.post_tokens ?? retained.token_count ?? retained.total_tokens);
      const idsConflict = Boolean(explicitKey && previousCompaction?.explicitKey && explicitKey !== previousCompaction.explicitKey);
      const sameBoundary =
        previousCompaction !== null &&
        previousCompaction.type !== type &&
        previousCompaction.line === line - 1 &&
        !idsConflict;
      const matchedExplicit = explicitKey ? compactionsByExplicitKey.get(explicitKey) ?? null : null;
      if (!sameBoundary && !matchedExplicit && compactions.has(key)) return;
      compactions.add(key);
      if (sameBoundary || matchedExplicit) {
        const target = matchedExplicit?.event ?? baseCompactions.at(-1);
        if (target) {
          // Only merge counts explicitly carried by the paired record; never overwrite with a later request's usage.
          target.preTokens = explicitPre ?? target.preTokens;
          target.postTokens = post ?? target.postTokens;
        }
        const isLatestCompaction = !target || target === baseCompactions.at(-1);
        if (!isLatestCompaction) {
          // Delayed merge into an older historical compaction must leave active deduplication and context state intact.
          return;
        }
        baseContext.postTokens = post ?? baseContext.postTokens;
        const priorRetained = matchedExplicit ? matchedExplicit.retainedLen : latestCompactionRetainedLen;
        if (retainedLen > priorRetained) {
          addWeight(msgWeights, "system_messages", retainedLen - priorRetained);
          if (matchedExplicit) matchedExplicit.retainedLen = retainedLen;
          latestCompactionRetainedLen = retainedLen;
          awaitingPostCompactionPrompt = false;
          if (!baseContext.request) frozenContextWeights = snapshotCodexPromptWeights();
        }
        // Register alias after merging retainedLen so a replay of the paired record sees the updated retained length.
        if (sameBoundary && explicitKey && target && !compactionsByExplicitKey.has(explicitKey)) {
          compactionsByExplicitKey.set(explicitKey, { event: target, retainedLen: latestCompactionRetainedLen });
        }
        if (!sameBoundary) {
          // Allow the still-active compaction boundary to register its copied-usage signature before any post-compaction usage arrives.
          if (!seenUsageSinceCompaction && type === "compacted") {
            baselineAfterCompaction = true;
            compactedCopySignature = hasAnyCodexCounter(copied) ? usageSignature(copied) : null;
          }
          return;
        }
      } else {
        const compEv: CompactionEvent = { timestamp: at, model, preTokens: inferredPre, postTokens: post };
        baseCompactions.push(compEv);
        compactionsBytes += estimateCompactionBytes(compEv);
        pushBaseTimeline(event("compacted", at, model));
        baseContext = { request: null, model, window: null, postTokens: post };
        if (explicitKey) {
          compactionsByExplicitKey.set(explicitKey, { event: compEv, retainedLen });
        }
        latestCompactionRetainedLen = retainedLen;
        seenUsageSinceCompaction = false;
        // Clear any previous compaction boundary's copy guard before arming this boundary's own guard.
        baselineAfterCompaction = false;
        compactedCopySignature = null;
        window = null;
        windowEpoch += 1;
        latestContextEntry = null;
        msgWeights = {};
        pendingStepReplyWeights = {};
        if (retainedLen > 0) {
          addWeight(msgWeights, "system_messages", retainedLen);
          awaitingPostCompactionPrompt = false;
          frozenContextWeights = snapshotCodexPromptWeights();
        } else {
          awaitingPostCompactionPrompt = true;
          frozenContextWeights = null;
        }
      }
      previousCompaction = { line, type, explicitKey: explicitKey || (sameBoundary ? previousCompaction?.explicitKey ?? "" : "") };
      if (type === "compacted") {
        baselineAfterCompaction = true;
        compactedCopySignature = hasAnyCodexCounter(copied) ? usageSignature(copied) : null;
      }
      latestLegacySignature = null;
    } else if (type === "task_started" || type === "task_complete" || type === "turn_aborted") {
      const kind = type === "task_started" ? "started" : type === "task_complete" ? "turn_complete" : "turn_aborted";
      const item = event(kind, at, null, null, number(payload.duration_ms), number(payload.time_to_first_token_ms));
      const eventKey = clampedId(JSON.stringify([kind, isMainThread ? "main" : eventThread, turnId || line]));
      if (isMainThread && turnId && rootTurn) {
        const prevRoot = turnToRoot.get(turnId);
        if (prevRoot !== rootTurn && turnId !== rootTurn && candidateToReqIndex.length > 0) {
          needsFullRebuild = true;
        }
        turnToRoot.set(turnId, rootTurn);
      }
      if (turnEvents.has(eventKey)) {
        needsFullRebuild = true;
      } else {
        dirtyTurnEventKeys.add(eventKey);
        if (turnId) {
          const list = turnEventKeysByTurnId.get(turnId);
          if (list) list.push(eventKey);
          else turnEventKeysByTurnId.set(turnId, [eventKey]);
        }
      }
      turnEvents.set(eventKey, {
        turn: turnId,
        rootTurn,
        event: item,
        isMainThread,
      });
      if (kind === "started" && isMainThread) {
        latestLegacySignature = null;
        turn = turnId;
        if (atMs !== null) {
          stepStartMs = atMs;
          firstOutputMs = null;
          if (turnId) turnStartMsByTurn.set(turnId, atMs);
        }
        const nextWindow = positive(payload.model_context_window);
        if (nextWindow !== null) {
          if (window !== null && window !== nextWindow) {
            windowEpoch += 1;
            latestContextEntry = null;
            baseContext = { request: null, model, window: nextWindow, postTokens: null };
          }
          window = nextWindow;
          currentModelPending = true;
        }
      }
    } else if (type === "error") {
      pushBaseTimeline(event("error", at, model, null, null, null, count(payload.status_code)));
    }
  };

  const materializeCandidate = (idx: number) => {
    const item = orderedCandidates[idx];
    if (!item) return;
    const isSub = item.thread !== safeSessionId;
    if (idx < candidateToReqIndex.length) {
      // Existing candidate had its `window` or turn-level `model` updated: update copy-on-write in O(1).
      const reqIdx = candidateToReqIndex[idx];
      if (reqIdx >= 0) {
        const prevRow = materializedRequests[reqIdx];
        const responseModel = item.model ?? models.get(item.turn) ?? null;
        let updatedRow: Request;
        if (responseModel !== prevRow.model) {
          updatedRow = request("codex", item.id, item.at, responseModel, prevRow.tokens, {
            vendor,
            isSubagent: isSub,
            role: prevRow.role,
            roleKind: prevRow.roleKind,
            contextWindow: item.window,
            durationMs: item.durationMs,
            ttftMs: item.ttftMs,
          });
          const gtIdx = reqIndexToGenTimingIndex.get(reqIdx);
          if (gtIdx !== undefined) {
            const prevGt = genTimings[gtIdx];
            const nextGt: Timing = { ...prevGt, model: updatedRow.model };
            genTimingsBytes += estimateTimingBytes(nextGt) - estimateTimingBytes(prevGt);
            genTimings[gtIdx] = nextGt;
          }
          if (!isSub && item.turn === item.rootTurn) {
            const output = outputByTurn.get(item.rootTurn);
            const cIndices = candidatesByTurnId.get(item.turn);
            if (output && cIndices) {
              output.models.clear();
              for (const ci of cIndices) {
                const ri = ci < candidateToReqIndex.length ? candidateToReqIndex[ci] : -1;
                if (ri < 0) continue;
                const cand = orderedCandidates[ci];
                if (cand && cand.thread === safeSessionId) {
                  output.models.add(ri === reqIdx ? updatedRow.model : materializedRequests[ri].model);
                }
              }
            }
          }
        } else {
          updatedRow = { ...prevRow, contextWindow: item.window };
        }
        materializedReqBytes += estimateRequestBytes(updatedRow) - estimateRequestBytes(prevRow);
        materializedRequests[reqIdx] = updatedRow;
        if (latestContextEntry && latestContextEntry.candidateIndex === idx) {
          latestContextEntry = {
            ...latestContextEntry,
            row: updatedRow,
            model: updatedRow.model,
            itemWindow: item.window,
          };
        }
      }
      return;
    }

    const tokens = tokensFor("codex", item.usage);
    if (tokens.total === null && tokens.output === null) {
      candidateToReqIndex.push(-1);
      return;
    }
    const responseModel = item.model ?? models.get(item.turn) ?? null;
    const row = request("codex", item.id, item.at, responseModel, tokens, {
      vendor,
      isSubagent: isSub,
      role: isSub ? "subagent" : "main",
      roleKind: isSub ? "subagent" : "main",
      contextWindow: item.window,
      durationMs: item.durationMs,
      ttftMs: item.ttftMs,
    });
    const reqIdx = materializedRequests.length;
    materializedRequests.push(row);
    materializedReqBytes += estimateRequestBytes(row);
    candidateToReqIndex.push(reqIdx);

    if (!isSub) {
      if (item.turn && !turnFirstReqIndex.has(item.turn)) {
        turnFirstReqIndex.set(item.turn, { reqIndex: reqIdx, stepStartMs: item.stepStartMs });
      }
      const turnKey = item.rootTurn;
      const output = outputByTurn.get(turnKey) ?? { tokens: 0, complete: true, models: new Set<string | null>() };
      output.tokens += tokens.output ?? 0;
      output.complete &&= tokens.output !== null;
      output.models.add(row.model);
      outputByTurn.set(turnKey, output);

      if (row.durationMs !== null) {
        const gtIdx = genTimings.length;
        const genTiming: Timing = {
          id: `codex-gen:${row.id}`,
          timestamp: row.timestamp,
          model: row.model,
          output: row.tokens.output,
          durationMs: row.durationMs,
          ttftMs: row.ttftMs,
          granularity: "generation",
        };
        const gtTs = genTiming.timestamp ?? "";
        if (genTimingsChronological && lastGenTimingTs.localeCompare(gtTs) > 0) {
          genTimingsChronological = false;
        } else if (genTimingsChronological) {
          lastGenTimingTs = gtTs;
        }
        genTimings.push(genTiming);
        genTimingsBytes += estimateTimingBytes(genTiming);
        reqIndexToGenTimingIndex.set(reqIdx, gtIdx);
        if (row.ttftMs !== null) {
          const resolvedRoot = (item.turn ? turnToRoot.get(item.turn) : undefined) || item.rootTurn || item.turn;
          if (resolvedRoot) {
            rootTurnsWithGenTtft.add(resolvedRoot);
            fallbackTtftByRoot.delete(resolvedRoot);
          }
          if (item.turn) {
            rootTurnsWithGenTtft.add(item.turn);
            fallbackTtftByRoot.delete(item.turn);
          }
        }
      }

      if (item.epoch === windowEpoch && totalInput(tokens) !== null) {
        latestContextEntry = {
          candidateIndex: idx,
          reqIndex: reqIdx,
          row,
          model: row.model,
          itemWindow: item.window,
          epoch: item.epoch,
          contextWeights: item.contextWeights,
        };
      }
    }
  };

  const materializeTurnEvent = (eventKey: string) => {
    const item = turnEvents.get(eventKey);
    if (!item || !item.isMainThread) return;
    const evModel = models.get(item.turn) ?? null;
    const ev: StatusEvent = { ...item.event, model: evModel };
    const evTs = ev.timestamp ?? "";
    if (turnTimelineChronological && lastTurnTimelineTs.localeCompare(evTs) > 0) {
      turnTimelineChronological = false;
    } else if (turnTimelineChronological) {
      lastTurnTimelineTs = evTs;
    }
    const tlIdx = turnTimelineEvents.length;
    turnTimelineEvents.push(ev);
    turnTimelineBytes += estimateTimelineEventBytes(ev);
    turnTimelineIdxByKey.set(eventKey, tlIdx);
    if (item.rootTurn) mainRootTurns.add(item.rootTurn);
    if (ev.kind !== "turn_complete" || timedTurns.has(item.rootTurn)) return;
    timedTurns.add(item.rootTurn);

    // Align native task_complete TTFT to the first request's timing origin before attaching it.
    const firstEntry = item.turn ? turnFirstReqIndex.get(item.turn) : undefined;
    if (firstEntry) {
      const firstRow = materializedRequests[firstEntry.reqIndex];
      if (firstRow && firstRow.durationMs !== null && ev.ttftMs !== null) {
        const turnStartMs = item.turn ? turnStartMsByTurn.get(item.turn) ?? null : null;
        const shiftedTtft =
          turnStartMs !== null && firstEntry.stepStartMs !== null
            ? ev.ttftMs - (firstEntry.stepStartMs - turnStartMs)
            : ev.ttftMs;
        if (shiftedTtft >= 0 && shiftedTtft <= firstRow.durationMs) {
          const updatedRow: Request = { ...firstRow, ttftMs: shiftedTtft };
          materializedRequests[firstEntry.reqIndex] = updatedRow;
          if (latestContextEntry && latestContextEntry.reqIndex === firstEntry.reqIndex) {
            latestContextEntry = { ...latestContextEntry, row: updatedRow };
          }
          const gtIdx = reqIndexToGenTimingIndex.get(firstEntry.reqIndex);
          if (gtIdx !== undefined) {
            genTimings[gtIdx] = { ...genTimings[gtIdx], ttftMs: shiftedTtft };
          }
          const resolvedRoot = (item.turn ? turnToRoot.get(item.turn) : undefined) || item.rootTurn || item.turn;
          if (resolvedRoot) {
            rootTurnsWithGenTtft.add(resolvedRoot);
            fallbackTtftByRoot.delete(resolvedRoot);
          }
          if (item.turn) {
            rootTurnsWithGenTtft.add(item.turn);
            fallbackTtftByRoot.delete(item.turn);
          }
        }
      }
    }

    const output = item.rootTurn ? outputByTurn.get(item.rootTurn) : undefined;
    const timingModel = output?.models.size === 1 ? [...output.models][0] : ev.model;
    const turnTiming: Timing = {
      id: `codex-turn:${eventKey}`,
      timestamp: ev.timestamp,
      model: timingModel,
      output: output?.complete ? output.tokens : null,
      durationMs: ev.durationMs,
      ttftMs: ev.ttftMs,
      granularity: "turn",
    };
    const ttTs = turnTiming.timestamp ?? "";
    if (turnTimingsChronological && lastTurnTimingTs.localeCompare(ttTs) > 0) {
      turnTimingsChronological = false;
    } else if (turnTimingsChronological) {
      lastTurnTimingTs = ttTs;
    }
    const ttIdx = turnTimings.length;
    turnTimings.push(turnTiming);
    turnTimingsBytes += estimateTimingBytes(turnTiming);
    turnTimingIdxByKey.set(eventKey, ttIdx);

    if (ev.ttftMs !== null) {
      const rk = (item.turn ? turnToRoot.get(item.turn) : undefined) || item.rootTurn || item.turn;
      const alreadyCovered =
        (rk && (rootTurnsWithGenTtft.has(rk) || fallbackTtftByRoot.has(rk))) ||
        (item.turn && rootTurnsWithGenTtft.has(item.turn));
      if (!alreadyCovered) {
        const fbKey = rk || eventKey;
        fallbackTtftByRoot.set(fbKey, {
          id: `codex-turn-ttft:${eventKey}`,
          timestamp: ev.timestamp,
          model: timingModel,
          output: null,
          durationMs: null,
          ttftMs: ev.ttftMs,
          granularity: "turn",
        });
        turnFallbackKeyByEventKey.set(eventKey, fbKey);
      }
    }
  };

  const finalize = (): ParsedTelemetry => {
    if (needsFullRebuild) {
      onFullRebuild?.();
      materializedRequests.length = 0;
      materializedReqBytes = 0;
      candidateToReqIndex.length = 0;
      outputByTurn.clear();
      turnFirstReqIndex.clear();
      genTimings.length = 0;
      genTimingsBytes = 0;
      genTimingsChronological = true;
      lastGenTimingTs = "";
      reqIndexToGenTimingIndex.clear();
      rootTurnsWithGenTtft.clear();
      turnTimelineEvents.length = 0;
      turnTimelineBytes = 0;
      turnTimelineChronological = true;
      lastTurnTimelineTs = "";
      turnTimelineIdxByKey.clear();
      mainRootTurns.clear();
      timedTurns.clear();
      turnTimings.length = 0;
      turnTimingsBytes = 0;
      turnTimingsChronological = true;
      lastTurnTimingTs = "";
      turnTimingIdxByKey.clear();
      fallbackTtftByRoot.clear();
      turnFallbackKeyByEventKey.clear();
      latestContextEntry = null;
      dirtyCandidateIndices.clear();
      dirtyTurnEventKeys.clear();
      for (let idx = 0; idx < orderedCandidates.length; idx += 1) {
        materializeCandidate(idx);
      }
      for (const eventKey of turnEvents.keys()) {
        materializeTurnEvent(eventKey);
      }
      needsFullRebuild = false;
    } else {
      if (dirtyCandidateIndices.size > 0) {
        const sortedDirty = dirtyCandidateIndices.size === 1
          ? [...dirtyCandidateIndices]
          : [...dirtyCandidateIndices].sort((a, b) => a - b);
        dirtyCandidateIndices.clear();
        for (const idx of sortedDirty) materializeCandidate(idx);
      }
      if (dirtyTurnEventKeys.size > 0) {
        const keys = [...dirtyTurnEventKeys];
        dirtyTurnEventKeys.clear();
        for (const key of keys) materializeTurnEvent(key);
      }
    }

    const data = empty();
    data.toolTimeMs = toolTimeMs;
    data.compactions = baseCompactions.map((item) => ({ ...item }));
    data.requests = materializedRequests.slice();
    if (baseTimeline.length === 0) {
      data.timeline = turnTimelineEvents.slice();
      data.timelineChronological = turnTimelineChronological;
    } else if (turnTimelineEvents.length === 0) {
      data.timeline = baseTimeline.slice();
      data.timelineChronological = baseTimelineChronological;
    } else {
      data.timeline = [...baseTimeline, ...turnTimelineEvents];
      data.timelineChronological =
        baseTimelineChronological &&
        turnTimelineChronological &&
        (baseTimeline[baseTimeline.length - 1].timestamp ?? "").localeCompare(turnTimelineEvents[0].timestamp ?? "") <= 0;
    }

    let selectedContextWeights: Partial<Record<ContextCategoryKey, number>> | null = null;
    if (latestContextEntry && latestContextEntry.epoch === windowEpoch) {
      data.context = {
        request: latestContextEntry.row,
        model: latestContextEntry.model,
        window: latestContextEntry.itemWindow ?? window,
        postTokens: null,
      };
      selectedContextWeights = latestContextEntry.contextWeights;
    } else {
      data.context = { ...baseContext, model: model ?? baseContext.model, window };
    }

    if (genTimings.length > 0) {
      if (fallbackTtftByRoot.size > 0) {
        data.timings = [...genTimings, ...fallbackTtftByRoot.values()];
        data.timingsChronological = false;
      } else {
        data.timings = genTimings.slice();
        data.timingsChronological = genTimingsChronological;
      }
    } else {
      data.timings = turnTimings.slice();
      data.timingsChronological = turnTimingsChronological;
    }
    data.turns = mainRootTurns.size || null;
    data.quotas = [...quotas.values()].map((item) => ({ ...item }));
    const latestQuota = data.quotas.slice().sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? "")).at(-1);
    for (const value of data.quotas) value.current = value === latestQuota;

    const publishedWeights = data.context.request ? selectedContextWeights : (!awaitingPostCompactionPrompt ? frozenContextWeights : null);
    if (publishedWeights && Object.keys(publishedWeights).length > 0) {
      data.contextCategories = { weights: { ...publishedWeights }, exact: false };
    }
    return data;
  };

  const estimateBytes = (): number =>
    1024 +
    candidatesBytes +
    materializedReqBytes +
    baseTimelineBytes +
    turnTimelineBytes +
    genTimingsBytes +
    turnTimingsBytes +
    compactionsBytes +
    quotasBytes +
    models.size * 128 +
    turnEvents.size * 224 +
    turnStartMsByTurn.size * 96 +
    compactions.size * 96 +
    compactionsByExplicitKey.size * 128 +
    fallbackTtftByRoot.size * 160;

  return { feed, finalize, estimateBytes };
}

/** Exact streaming SHA-256 prefix verification threshold; above 8 MiB switches to O(1) 6x4 KiB checkpoints (24 KiB I/O). */
const EXACT_PREFIX_VERIFY_MAX_BYTES = 8 * 1024 * 1024;
const MULTI_CHECKPOINT_WINDOW_BYTES = 4096;
const READ_CHUNK_BYTES = 64 * 1024;
/** Hard single-line JSONL buffer cap (4 MiB): lines above this stream zero-copy for hashing/newlines without buffering. */
const MAX_TELEMETRY_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_INCREMENTAL_FILES = 64;
const DEFAULT_MAX_INCREMENTAL_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_INCREMENTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CACHED_FILES = 64;
const DEFAULT_MAX_CACHED_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_CACHED_FILE_BYTES = 8 * 1024 * 1024;

interface FileCheckpoints {
  ino: number;
  dev: number;
  committedOffset: number;
  runningHash: Hash;
  prefixDigestHex: string;
  /** Populated ONLY when `committedOffset > exactPrefixVerifyMaxBytes` (6 x 4 KiB = 24 KiB O(1) I/O). */
  multiPoints: ReadonlyArray<{ offset: number; length: number; digestHex: string }> | null;
}

interface IncrementalTelemetryEntry {
  variantKey: string;
  checkpoints: FileCheckpoints;
  committedLine: number;
  awaitingNewline: boolean;
  accumulator: TelemetryAccumulator;
  estimatedBytes: number;
}

interface CachedFileTelemetry {
  signature: string;
  data: ParsedTelemetry;
  estimatedBytes: number;
}

export interface TelemetryReaderOptions {
  maxIncrementalFiles?: number;
  maxIncrementalBytes?: number;
  maxSingleIncrementalBytes?: number;
  maxCachedFiles?: number;
  maxCachedFileBytes?: number;
  maxSingleCachedFileBytes?: number;
  exactPrefixVerifyMaxBytes?: number;
  maxLineBytes?: number;
}

export interface TelemetryParseStats {
  fullParses: number;
  incrementalAppends: number;
  cacheHits: number;
  accumulatorRebuilds: number;
  incrementalEntries: number;
  incrementalBytes: number;
  cachedFileEntries: number;
  cachedFileBytes: number;
}

function estimateParsedTelemetryBytes(data: ParsedTelemetry): number {
  let bytes = 1024 + strBytes(data.context.model);
  for (const row of data.requests) bytes += estimateRequestBytes(row);
  for (const ev of data.timeline) bytes += estimateTimelineEventBytes(ev);
  for (const c of data.compactions) bytes += estimateCompactionBytes(c);
  for (const q of data.quotas) bytes += estimateQuotaBytes(q);
  for (const t of data.timings) bytes += estimateTimingBytes(t);
  return bytes;
}

function checkpointBytes(cp: FileCheckpoints): number {
  return 256 + (cp.multiPoints ? cp.multiPoints.length * 96 : 0);
}

async function readExactRange(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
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

/**
 * Computes up to 6 evenly spaced 4 KiB checkpoint offsets across `[0, prefixLen)`:
 * head 4 KiB + 4 interior 4 KiB windows + tail 4 KiB (<= 24 KiB total I/O).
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

/** Exact streaming SHA-256 verification of `[0, prefixLen)` over a single reusable 64 KiB buffer. */
async function verifyExactPrefixHash(
  handle: FileHandle,
  fileSize: number,
  prefixLen: number,
  expectedDigestHex: string,
): Promise<boolean> {
  if (fileSize < prefixLen) return false;
  const hash = createHash("sha256");
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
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

async function captureCheckpoints(
  handle: FileHandle,
  st: Stats,
  committedOffset: number,
  committedHash: Hash,
  exactPrefixVerifyMaxBytes: number,
): Promise<FileCheckpoints> {
  const prefixDigestHex = committedHash.copy().digest("hex");
  let multiPoints: Array<{ offset: number; length: number; digestHex: string }> | null = null;
  if (committedOffset > exactPrefixVerifyMaxBytes) {
    multiPoints = [];
    for (const offset of computeCheckpointOffsets(committedOffset)) {
      const length = Math.min(MULTI_CHECKPOINT_WINDOW_BYTES, committedOffset - offset);
      if (length <= 0) continue;
      const sample = await readExactRange(handle, offset, length);
      multiPoints.push({
        offset,
        length: sample.length,
        digestHex: createHash("sha256").update(sample).digest("hex"),
      });
    }
  }
  return {
    ino: st.ino,
    dev: st.dev,
    committedOffset,
    runningHash: committedHash,
    prefixDigestHex,
    multiPoints,
  };
}

async function verifyCheckpoints(
  handle: FileHandle,
  st: Stats,
  cp: FileCheckpoints,
  exactPrefixVerifyMaxBytes: number,
): Promise<boolean> {
  if (st.ino !== cp.ino || st.dev !== cp.dev) return false;
  if (cp.committedOffset <= 0 || st.size <= cp.committedOffset) return false;
  if (cp.committedOffset <= exactPrefixVerifyMaxBytes || !cp.multiPoints) {
    return verifyExactPrefixHash(handle, st.size, cp.committedOffset, cp.prefixDigestHex);
  }
  // Adaptive O(1) 24 KiB verification for prefixes above the 8 MiB exact-SHA threshold.
  for (const pt of cp.multiPoints) {
    if (pt.offset + pt.length > st.size) return false;
    const sample = await readExactRange(handle, pt.offset, pt.length);
    if (sample.length !== pt.length) return false;
    if (createHash("sha256").update(sample).digest("hex") !== pt.digestHex) return false;
  }
  return true;
}

interface StreamRangeResult {
  ok: boolean;
  committedOffset: number;
  committedLine: number;
  awaitingNewline: boolean;
  committedHash: Hash;
}

function isAsciiLineWhitespace(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d) return false;
  }
  return true;
}

async function streamJsonlRange(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  startLine: number,
  awaitingNewline: boolean,
  runningHash: Hash,
  onRecord: (value: RecordValue, line: number) => void,
  maxLineBytes = MAX_TELEMETRY_LINE_BYTES,
): Promise<StreamRangeResult> {
  let pos = startOffset;
  let line = startLine;
  let committedOffset = startOffset;
  let waitingNl = awaitingNewline;
  let leftoverChunks: Buffer[] = [];
  let leftoverBytes = 0;
  let leftoverStartOffset = startOffset;
  let oversized = false;
  let sawWaitingTail = false;
  let waitingTailEndOffset = startOffset;
  let committedHash = runningHash;
  let lineHash = committedHash.copy();
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

  while (pos < endOffset) {
    const toRead = Math.min(READ_CHUNK_BYTES, endOffset - pos);
    const { bytesRead } = await handle.read(chunkBuf, 0, toRead, pos);
    if (bytesRead <= 0) break;
    const slice = chunkBuf.subarray(0, bytesRead);
    const sliceStart = pos;
    pos += bytesRead;

    let cursor = 0;
    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      if (nl < 0) break;
      const segment = slice.subarray(cursor, nl);
      if (segment.length > 0) lineHash.update(segment);
      lineHash.update("\n");
      const nextOffset = sliceStart + nl + 1;
      cursor = nl + 1;

      if (waitingNl) {
        if (!isAsciiLineWhitespace(segment)) {
          return { ok: false, committedOffset: 0, committedLine: 0, awaitingNewline: false, committedHash };
        }
        waitingNl = false;
        sawWaitingTail = false;
        committedOffset = nextOffset;
        committedHash = lineHash;
        lineHash = committedHash.copy();
        continue;
      }

      const lineTooLarge = oversized || leftoverBytes + segment.length > maxLineBytes;
      let lineBuf: Buffer | null = null;
      if (!lineTooLarge) {
        lineBuf = leftoverChunks.length > 0
          ? Buffer.concat([...leftoverChunks, segment], leftoverBytes + segment.length)
          : segment;
      }
      leftoverChunks = [];
      leftoverBytes = 0;
      oversized = false;

      line += 1;
      committedOffset = nextOffset;
      committedHash = lineHash;
      lineHash = committedHash.copy();
      if (lineBuf && lineBuf.length > 0) {
        try {
          const parsed: unknown = JSON.parse(lineBuf.toString("utf8"));
          onRecord(object(parsed), line);
        } catch {
          // Ignore malformed JSONL lines, matching readRecords behavior.
        }
      }
    }

    if (cursor < slice.length) {
      const tail = slice.subarray(cursor);
      lineHash.update(tail);
      if (waitingNl) {
        if (!isAsciiLineWhitespace(tail)) {
          return { ok: false, committedOffset: 0, committedLine: 0, awaitingNewline: false, committedHash };
        }
        sawWaitingTail = true;
        waitingTailEndOffset = pos;
      } else if (!oversized) {
        if (leftoverBytes + tail.length > maxLineBytes) {
          // Drop buffered chunks immediately so >4 MiB lines stream in strictly O(1) transient memory.
          oversized = true;
          leftoverChunks = [];
          leftoverBytes = 0;
        } else {
          if (leftoverChunks.length === 0) leftoverStartOffset = sliceStart + cursor;
          leftoverChunks.push(Buffer.from(tail));
          leftoverBytes += tail.length;
        }
      }
    } else {
      leftoverStartOffset = pos;
    }
  }

  if (waitingNl && sawWaitingTail) {
    committedOffset = waitingTailEndOffset;
    committedHash = lineHash;
  } else if (!waitingNl && !oversized && leftoverChunks.length > 0) {
    const leftover = leftoverChunks.length === 1 ? leftoverChunks[0] : Buffer.concat(leftoverChunks, leftoverBytes);
    try {
      const parsed: unknown = JSON.parse(leftover.toString("utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        line += 1;
        onRecord(parsed as RecordValue, line);
        committedOffset = leftoverStartOffset + leftover.length;
        committedHash = lineHash;
        waitingNl = true;
      }
    } catch {
      // Leave committedOffset & committedHash at the end of the last complete line so the partial tail is re-read once finished.
    }
  }

  return { ok: true, committedOffset, committedLine: line, awaitingNewline: waitingNl, committedHash };
}

function readRecords(file: FileInfo, maxLineBytes = MAX_TELEMETRY_LINE_BYTES): ReadRecords {
  return async (record) => {
    if (!file.size) return;
    const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      let pos = 0;
      let line = 0;
      let leftoverChunks: Buffer[] = [];
      let leftoverBytes = 0;
      let oversized = false;
      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      while (pos < file.size) {
        const toRead = Math.min(READ_CHUNK_BYTES, file.size - pos);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        const slice = chunkBuf.subarray(0, bytesRead);
        pos += bytesRead;
        let cursor = 0;
        while (cursor < slice.length) {
          const nl = slice.indexOf(0x0a, cursor);
          if (nl < 0) break;
          const segment = slice.subarray(cursor, nl);
          cursor = nl + 1;
          const lineTooLarge = oversized || leftoverBytes + segment.length > maxLineBytes;
          let lineBuf: Buffer | null = null;
          if (!lineTooLarge) {
            lineBuf = leftoverChunks.length > 0
              ? Buffer.concat([...leftoverChunks, segment], leftoverBytes + segment.length)
              : segment;
          }
          leftoverChunks = [];
          leftoverBytes = 0;
          oversized = false;
          line += 1;
          if (lineBuf && lineBuf.length > 0) {
            try {
              record(object(JSON.parse(lineBuf.toString("utf8"))), line);
            } catch {
              // Ignore malformed JSONL lines.
            }
          }
        }
        if (cursor < slice.length && !oversized) {
          const tail = slice.subarray(cursor);
          if (leftoverBytes + tail.length > maxLineBytes) {
            oversized = true;
            leftoverChunks = [];
            leftoverBytes = 0;
          } else {
            leftoverChunks.push(Buffer.from(tail));
            leftoverBytes += tail.length;
          }
        }
      }
      if (!oversized && leftoverChunks.length > 0) {
        const lineBuf = leftoverChunks.length === 1 ? leftoverChunks[0] : Buffer.concat(leftoverChunks, leftoverBytes);
        line += 1;
        try {
          record(object(JSON.parse(lineBuf.toString("utf8"))), line);
        } catch {
          // Ignore malformed trailing JSONL line.
        }
      }
    } finally {
      await handle.close();
    }
  };
}

async function fileInfo(path: string): Promise<FileInfo | null> {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isFile()
      ? { path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }
      : null;
  } catch {
    return null;
  }
}

async function collectSubagentJsonlFiles(dir: string, depth = 0): Promise<FileInfo[]> {
  if (depth > 4) return [];
  try {
    const dirStat = await lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  } catch {
    return [];
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: FileInfo[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectSubagentJsonlFiles(full, depth + 1)));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const info = await fileInfo(full);
      if (info) out.push(info);
    }
  }
  return out;
}

function preferRequest(current: Request | undefined, candidate: Request): Request {
  if (!current || (current.isSubagent && !candidate.isSubagent) || (current.tokens.total === null && candidate.tokens.total !== null)) {
    return candidate;
  }
  return current;
}

interface TelemetryRead {
  data: ParsedTelemetry | null;
  newestMs: number;
  antigravityTranscriptPath: string | null;
}

export class TelemetryReader {
  private readonly files = new Map<string, CachedFileTelemetry>();
  private readonly incremental = new Map<string, IncrementalTelemetryEntry>();
  private readonly inFlight = new Map<string, Promise<{ data: ParsedTelemetry; mtimeMs: number }>>();
  private readonly pathLocks = new Map<string, Promise<unknown>>();
  private readonly maxIncrementalFiles: number;
  private readonly maxIncrementalBytes: number;
  private readonly maxSingleIncrementalBytes: number;
  private readonly maxCachedFiles: number;
  private readonly maxCachedFileBytes: number;
  private readonly maxSingleCachedFileBytes: number;
  private readonly exactPrefixVerifyMaxBytes: number;
  private readonly maxLineBytes: number;
  private incrementalBytes = 0;
  private cachedFileBytes = 0;
  private fullParses = 0;
  private incrementalAppends = 0;
  private cacheHits = 0;
  private accumulatorRebuilds = 0;

  constructor(options: TelemetryReaderOptions = {}) {
    this.maxIncrementalFiles = Math.max(1, options.maxIncrementalFiles ?? DEFAULT_MAX_INCREMENTAL_FILES);
    this.maxIncrementalBytes = Math.max(1024, options.maxIncrementalBytes ?? DEFAULT_MAX_INCREMENTAL_BYTES);
    this.maxSingleIncrementalBytes = Math.max(
      1024,
      Math.min(this.maxIncrementalBytes, options.maxSingleIncrementalBytes ?? DEFAULT_MAX_SINGLE_INCREMENTAL_BYTES),
    );
    this.maxCachedFiles = Math.max(1, options.maxCachedFiles ?? DEFAULT_MAX_CACHED_FILES);
    this.maxCachedFileBytes = Math.max(1024, options.maxCachedFileBytes ?? DEFAULT_MAX_CACHED_FILE_BYTES);
    this.maxSingleCachedFileBytes = Math.max(
      1024,
      Math.min(this.maxCachedFileBytes, options.maxSingleCachedFileBytes ?? DEFAULT_MAX_SINGLE_CACHED_FILE_BYTES),
    );
    this.exactPrefixVerifyMaxBytes = Math.max(
      0,
      options.exactPrefixVerifyMaxBytes ?? EXACT_PREFIX_VERIFY_MAX_BYTES,
    );
    this.maxLineBytes = Math.max(1024, options.maxLineBytes ?? MAX_TELEMETRY_LINE_BYTES);
  }

  getParseStats(): TelemetryParseStats {
    return {
      fullParses: this.fullParses,
      incrementalAppends: this.incrementalAppends,
      cacheHits: this.cacheHits,
      accumulatorRebuilds: this.accumulatorRebuilds,
      incrementalEntries: this.incremental.size,
      incrementalBytes: this.incrementalBytes,
      cachedFileEntries: this.files.size,
      cachedFileBytes: this.cachedFileBytes,
    };
  }

  private deleteFileCache(path: string): void {
    const prev = this.files.get(path);
    if (!prev) return;
    this.files.delete(path);
    this.cachedFileBytes = Math.max(0, this.cachedFileBytes - prev.estimatedBytes);
  }

  private touchFileCache(path: string): void {
    const existing = this.files.get(path);
    if (!existing) return;
    this.files.delete(path);
    this.files.set(path, existing);
  }

  private setFileCache(path: string, signature: string, data: ParsedTelemetry, precomputedBytes?: number): void {
    const estimatedBytes = precomputedBytes ?? estimateParsedTelemetryBytes(data);
    this.deleteFileCache(path);
    if (estimatedBytes > this.maxSingleCachedFileBytes || estimatedBytes > this.maxCachedFileBytes) {
      return;
    }
    while (
      this.files.size >= this.maxCachedFiles ||
      (this.files.size > 0 && this.cachedFileBytes + estimatedBytes > this.maxCachedFileBytes)
    ) {
      const oldest = this.files.keys().next().value;
      if (oldest === undefined) break;
      this.deleteFileCache(oldest);
    }
    if (this.cachedFileBytes + estimatedBytes <= this.maxCachedFileBytes) {
      this.files.set(path, { signature, data, estimatedBytes });
      this.cachedFileBytes += estimatedBytes;
    }
  }

  private deleteIncremental(path: string): void {
    const prev = this.incremental.get(path);
    if (!prev) return;
    this.incremental.delete(path);
    this.incrementalBytes = Math.max(0, this.incrementalBytes - prev.estimatedBytes);
  }

  private touchIncremental(path: string): void {
    const existing = this.incremental.get(path);
    if (!existing) return;
    this.incremental.delete(path);
    this.incremental.set(path, existing);
  }

  private setIncremental(path: string, entry: IncrementalTelemetryEntry): void {
    this.deleteIncremental(path);
    if (entry.estimatedBytes > this.maxSingleIncrementalBytes || entry.estimatedBytes > this.maxIncrementalBytes) {
      return;
    }
    while (
      this.incremental.size >= this.maxIncrementalFiles ||
      (this.incremental.size > 0 && this.incrementalBytes + entry.estimatedBytes > this.maxIncrementalBytes)
    ) {
      const oldest = this.incremental.keys().next().value;
      if (oldest === undefined) break;
      this.deleteIncremental(oldest);
    }
    if (this.incrementalBytes + entry.estimatedBytes <= this.maxIncrementalBytes) {
      this.incremental.set(path, entry);
      this.incrementalBytes += entry.estimatedBytes;
    }
  }

  private async withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pathLocks.get(path) ?? Promise.resolve();
    let release: () => void = () => {
      // Replaced synchronously by Promise executor.
    };
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(() => current);
    this.pathLocks.set(path, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(path) === tail) {
        this.pathLocks.delete(path);
      }
    }
  }

  async scan(sessions: readonly CatalogSession[], retainPaths?: ReadonlySet<string>): Promise<Map<string, ParsedTelemetry>> {
    const seen = new Set(retainPaths);
    const paths = new Map<string, Promise<string>>();
    const results = new Map<string, ParsedTelemetry>();
    await mapConcurrent(sessions, 8, async (session) => {
      if (session.embedded) return;
      const { data } = await this.readCatalogSession(session, paths, seen);
      if (data) results.set(session.key, data);
    });
    for (const path of this.files.keys()) {
      if (!seen.has(path)) {
        this.deleteFileCache(path);
        this.deleteIncremental(path);
      }
    }
    for (const path of this.incremental.keys()) {
      if (!seen.has(path)) this.deleteIncremental(path);
    }
    return results;
  }

  async readSession(session: CatalogSession): Promise<TelemetryRead> {
    return this.readCatalogSession(session, new Map());
  }

  private async readCatalogSession(
    session: CatalogSession, paths: Map<string, Promise<string>>, seen?: Set<string>,
  ): Promise<TelemetryRead> {
    let newestMs = 0;
    let antigravityTranscriptPath: string | null = null;
    if (session.isShell && seen) return { data: null, newestMs, antigravityTranscriptPath };
    const currentFile = (file: FileInfo) => seen ? Promise.resolve(file) : fileInfo(file.path);

    const read = async (
      file: FileInfo | null, variant: unknown[], parse: (records: ReadRecords) => Promise<ParsedTelemetry>,
    ): Promise<ParsedTelemetry | null> => {
      if (!file) return null;
      const canonicalPath = resolve(file.path);
      seen?.add(canonicalPath);
      const cached = this.files.get(canonicalPath);
      try {
        await assertContained(session.root.real, file.path, session.provider, paths);
        newestMs = Math.max(newestMs, file.mtimeMs);
        if (session.provider === "antigravity") antigravityTranscriptPath = file.path;
        const signature = JSON.stringify([file.size, file.mtimeMs, file.ctimeMs ?? null, session.sessionId, variant]);
        if (cached?.signature === signature) {
          this.cacheHits += 1;
          this.touchFileCache(canonicalPath);
          return cached.data;
        }
        const flightKey = `${canonicalPath}\0${signature}`;
        let pending = this.inFlight.get(flightKey);
        if (!pending) {
          pending = parse(readRecords(file, this.maxLineBytes)).then((data) => ({ data, mtimeMs: file.mtimeMs }));
          this.inFlight.set(flightKey, pending);
        }
        let result: { data: ParsedTelemetry; mtimeMs: number };
        try {
          result = await pending;
        } finally {
          if (this.inFlight.get(flightKey) === pending) this.inFlight.delete(flightKey);
        }
        if (this.files.get(canonicalPath) === cached) this.setFileCache(canonicalPath, signature, result.data);
        return result.data;
      } catch {
        if (this.files.get(canonicalPath) === cached) this.deleteFileCache(canonicalPath);
        return null;
      }
    };

    const readIncremental = async (
      file: FileInfo | null, variant: unknown[], createAccumulator: () => TelemetryAccumulator,
    ): Promise<ParsedTelemetry | null> => {
      if (!file) return null;
      const canonicalPath = resolve(file.path);
      seen?.add(canonicalPath);
      const cached = this.files.get(canonicalPath);
      try {
        await assertContained(session.root.real, file.path, session.provider, paths);
        newestMs = Math.max(newestMs, file.mtimeMs);
        const signature = JSON.stringify([file.size, file.mtimeMs, file.ctimeMs ?? null, session.sessionId, variant]);
        if (cached?.signature === signature) {
          this.cacheHits += 1;
          this.touchFileCache(canonicalPath);
          this.touchIncremental(canonicalPath);
          return cached.data;
        }
        const variantKey = JSON.stringify([session.sessionId, variant]);
        const flightKey = `${canonicalPath}\0${signature}`;
        let pending = this.inFlight.get(flightKey);
        if (!pending) {
          pending = this.withPathLock(canonicalPath, async () => {
            const lockedCached = this.files.get(canonicalPath);
            if (lockedCached?.signature === signature) {
              this.cacheHits += 1;
              this.touchFileCache(canonicalPath);
              this.touchIncremental(canonicalPath);
              return { data: lockedCached.data, mtimeMs: file.mtimeMs };
            }
            const handle = await open(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            try {
              const st = await handle.stat();
              if (!st.isFile()) throw new Error("Not a regular file");
              const actualSignature = JSON.stringify([st.size, st.mtimeMs, st.ctimeMs, session.sessionId, variant]);
              const afterStatCached = this.files.get(canonicalPath);
              if (afterStatCached?.signature === actualSignature) {
                this.cacheHits += 1;
                this.touchFileCache(canonicalPath);
                this.touchIncremental(canonicalPath);
                return { data: afterStatCached.data, mtimeMs: st.mtimeMs };
              }
              const inc = this.incremental.get(canonicalPath);
              let entry: IncrementalTelemetryEntry | null = null;
              if (
                inc &&
                inc.variantKey === variantKey &&
                (await verifyCheckpoints(handle, st, inc.checkpoints, this.exactPrefixVerifyMaxBytes))
              ) {
                // Detach before mutating so an I/O error or rollback never leaves mutated state in cache.
                this.deleteIncremental(canonicalPath);
                const appended = await streamJsonlRange(
                  handle,
                  inc.checkpoints.committedOffset,
                  st.size,
                  inc.committedLine,
                  inc.awaitingNewline,
                  inc.checkpoints.runningHash.copy(),
                  inc.accumulator.feed,
                  this.maxLineBytes,
                );
                if (appended.ok) {
                  const checkpoints = await captureCheckpoints(
                    handle,
                    st,
                    appended.committedOffset,
                    appended.committedHash,
                    this.exactPrefixVerifyMaxBytes,
                  );
                  entry = {
                    variantKey,
                    checkpoints,
                    committedLine: appended.committedLine,
                    awaitingNewline: appended.awaitingNewline,
                    accumulator: inc.accumulator,
                    estimatedBytes: 0,
                  };
                  this.incrementalAppends += 1;
                }
              }
              if (!entry) {
                this.deleteIncremental(canonicalPath);
                const acc = createAccumulator();
                const parsed = await streamJsonlRange(
                  handle,
                  0,
                  st.size,
                  0,
                  false,
                  createHash("sha256"),
                  acc.feed,
                  this.maxLineBytes,
                );
                const checkpoints = await captureCheckpoints(
                  handle,
                  st,
                  parsed.committedOffset,
                  parsed.committedHash,
                  this.exactPrefixVerifyMaxBytes,
                );
                entry = {
                  variantKey,
                  checkpoints,
                  committedLine: parsed.committedLine,
                  awaitingNewline: parsed.awaitingNewline,
                  accumulator: acc,
                  estimatedBytes: 0,
                };
                this.fullParses += 1;
              }
              // Finalize BEFORE measuring retained bytes so materializedRequests/timings/timeline are fully accounted for!
              const data = entry.accumulator.finalize();
              const finalizedBytes = estimateParsedTelemetryBytes(data);
              entry.estimatedBytes =
                entry.accumulator.estimateBytes() + checkpointBytes(entry.checkpoints) + finalizedBytes;
              if (entry.checkpoints.committedOffset > 0) {
                this.setIncremental(canonicalPath, entry);
              } else {
                this.deleteIncremental(canonicalPath);
              }
              this.setFileCache(canonicalPath, actualSignature, data, finalizedBytes);
              return { data, mtimeMs: st.mtimeMs };
            } finally {
              await handle.close();
            }
          });
          this.inFlight.set(flightKey, pending);
        }
        let result: { data: ParsedTelemetry; mtimeMs: number };
        try {
          result = await pending;
        } finally {
          if (this.inFlight.get(flightKey) === pending) this.inFlight.delete(flightKey);
        }
        newestMs = Math.max(newestMs, result.mtimeMs);
        return result.data;
      } catch {
        if (this.files.get(canonicalPath) === cached) {
          this.deleteFileCache(canonicalPath);
          this.deleteIncremental(canonicalPath);
        }
        return null;
      }
    };

    const id = session.sessionId;
    let data: ParsedTelemetry | null;
    if (session.provider === "claude") {
      if (session.embedded || session.parsed.relation === "subagent") {
        data = await readIncremental(await currentFile(session.transcript), ["embedded-subagent"], () =>
          createClaudeAccumulator(id, true, session.transcript.path, true, true),
        );
      } else {
        const main = await readIncremental(await currentFile(session.transcript), ["main"], () =>
          createClaudeAccumulator(id, false, "main"),
        );
        const legacyFiles = (await Promise.all(session.legacyAgents.map(currentFile))).filter((file): file is FileInfo => Boolean(file));
        const subDirFiles =
          seen && session.claudeSubagentFiles !== undefined
            ? session.claudeSubagentFiles
            : await collectSubagentJsonlFiles(join(session.sessionDir ?? join(session.projectPath, id), "subagents"));
        const seenSubPaths = new Set<string>();
        const files: FileInfo[] = [];
        for (const file of [...legacyFiles, ...subDirFiles]) {
          if (seenSubPaths.has(file.path)) continue;
          seenSubPaths.add(file.path);
          files.push(file);
        }
        const requests = new Map(main?.requests.map((row) => [row.id, row]));
        data = main ? { ...main } : empty();
        for (const file of files) {
          const child = await readIncremental(file, ["subagent"], () => createClaudeAccumulator(id, true, file.path));
          if (!child) continue;
          for (const row of child.requests) requests.set(row.id, preferRequest(requests.get(row.id), row));
          if (child.toolTimeMs !== null) data.toolTimeMs = (data.toolTimeMs ?? 0) + child.toolTimeMs;
        }
        data.requests = [...requests.values()];
        const errorRows = data.requests.filter((row) => row.isError);
        if (errorRows.length > 0) {
          data.timeline = [
            ...data.timeline,
            ...errorRows.map((row) => event("error", row.timestamp, row.model, null, null, null, row.statusCode)),
          ];
          data.timelineChronological = false;
        }
      }
    } else if (session.provider === "codex") {
      const vendor = session.codexVendor ?? "";
      data = await readIncremental(await currentFile(session.transcript), ["codex", vendor], () =>
        createCodexAccumulator(id, vendor, () => {
          this.accumulatorRebuilds += 1;
        }),
      );
    } else {
      let transcript: FileInfo | null = null;
      if (session.antigravityTranscriptPath) {
        transcript = await fileInfo(session.antigravityTranscriptPath);
      }
      if ((!transcript || transcript.size === 0) && !seen) {
        const logsDir = join(session.sessionDir ?? join(session.root.real, "brain", id), ".system_generated", "logs");
        const compactTx = await fileInfo(join(logsDir, "transcript.jsonl"));
        transcript = compactTx && compactTx.size > 0 ? compactTx : (await fileInfo(join(logsDir, "transcript_full.jsonl"))) ?? compactTx;
      }
      const candidateDb = session.antigravityDatabase ? await currentFile(session.antigravityDatabase) :
        seen ? null : await fileInfo(join(session.root.real, "conversations", `${id}.db`));
      const db = candidateDb && await assertContained(session.root.real, candidateDb.path, session.provider, paths)
        .then(() => candidateDb, () => null);
      const wal = db ? await fileInfo(`${db.path}-wal`) : null;
      newestMs = Math.max(db?.mtimeMs ?? 0, wal?.mtimeMs ?? 0);
      data = await read(transcript, ["antigravity", db, wal], async (records) => {
        let generations = new Map<number, AntigravityGeneration>();
        let latestGenRef: number | null = null;
        if (db) {
          try {
            const dbData = await readAntigravityDbTelemetry(db.path);
            generations = dbData.generations;
            latestGenRef = dbData.latestGenRef;
          } catch {
            // The transcript is usable without database enrichment.
          }
        }
        return parseAntigravity(records, id, generations, db?.path ?? null, latestGenRef);
      });
      if (!data && db) {
        // Database-only Antigravity session (no transcript.jsonl): load latest native context snapshot independently.
        const dbCanonicalPath = resolve(db.path);
        seen?.add(dbCanonicalPath);
        const cachedDb = this.files.get(dbCanonicalPath);
        const dbSig = JSON.stringify([
          db.size,
          db.mtimeMs,
          db.ctimeMs ?? null,
          wal?.size ?? 0,
          wal?.mtimeMs ?? 0,
          wal?.ctimeMs ?? null,
          id,
          "antigravity-db-only",
        ]);
        if (cachedDb?.signature === dbSig) {
          this.cacheHits += 1;
          this.touchFileCache(dbCanonicalPath);
          data = cachedDb.data;
        } else {
          try {
            const dbData = await readAntigravityDbTelemetry(db.path);
            const targetRef = dbData.latestGenRef;
            let latestGen: AntigravityGeneration | null = null;
            if (targetRef !== null) {
              for (const gen of dbData.generations.values()) {
                if (gen.genRef === targetRef) {
                  latestGen = gen;
                  break;
                }
              }
            }
            const breakdown = targetRef !== null ? await readAntigravityContextBreakdown(db.path, targetRef) : null;
            // Use only measured field-4 prompt counts for the headline total; attach categories independently.
            const measuredPromptTokens = latestGen?.nativePromptTokens ?? breakdown?.totalUsedTokens ?? null;
            const hasBreakdown = Boolean(breakdown && Object.keys(breakdown.tokensByCategory).length > 0);
            if (measuredPromptTokens !== null || (latestGen?.model ?? null) !== null || hasBreakdown) {
              const dbOnly = empty();
              dbOnly.context = {
                request: null,
                model: latestGen?.model ?? null,
                window: null,
                postTokens: measuredPromptTokens,
              };
              if (hasBreakdown && breakdown) {
                dbOnly.contextCategories = { weights: breakdown.tokensByCategory, exact: breakdown.exact, nativeTokens: true };
              }
              data = dbOnly;
              if (this.files.get(dbCanonicalPath) === cachedDb) this.setFileCache(dbCanonicalPath, dbSig, dbOnly);
            }
          } catch {
            // Unreadable generation DB falls back to summary metadata if available.
          }
        }
      }
      const meta = !session.isShell || transcript ? session.antigravityStatus : undefined;
      if (meta) {
        data = {
          ...(data ?? empty()),
          steps: Math.max(data?.steps ?? 0, meta.steps),
          timeline: [...(data?.timeline ?? []), event("status_snapshot", meta.updatedAt, null, meta.state)],
          timelineChronological: false,
        };
      }
    }
    if (
      data &&
      (data.requests.length ||
        data.timeline.length ||
        data.quotas.length ||
        data.context.window ||
        data.context.model ||
        data.context.postTokens !== null ||
        data.contextCategories !== null ||
        data.toolTimeMs !== null)
    ) {
      return { data, newestMs, antigravityTranscriptPath };
    }
    return { data: null, newestMs, antigravityTranscriptPath };
  }
}

function inferRoleKind(role: string, model: string | null, provider: ProviderId): ContextRoleKind {
  const lowerRole = role.toLowerCase();
  const lowerModel = (model ?? "").toLowerCase();
  if (lowerRole === "subagent") return "subagent";
  if (lowerRole === "advisor") return "advisor";
  if (lowerRole.includes("plan") || lowerModel.includes("carbon")) return "planner";
  if (lowerRole.includes("exec") || lowerModel.includes("neon") || lowerModel.includes("hydrogen")) return "executor";
  return provider === "antigravity" ? "planner" : "main";
}

function contextRole(
  role: string,
  model: string | null,
  row: Request | null,
  window: number | null,
  active: boolean,
  postTokens: number | null,
  provider: ProviderId,
): ContextRoleSnapshot {
  const windowTokens = window ?? referenceContextWindow(model);
  const usedTokens = postTokens ?? row?.contextUsedOverride ?? (row ? totalInput(row.tokens) : null);
  return {
    role,
    roleKind: row?.roleKind ?? inferRoleKind(role, model, provider),
    displayLabel: row?.displayLabel ?? null,
    model,
    active,
    windowTokens,
    usedTokens,
    windowEstimated: window === null && windowTokens !== null,
    usedPercent: windowTokens && usedTokens !== null ? (usedTokens / windowTokens) * 100 : null,
    cacheReadTokens: row?.tokens.cacheRead ?? null,
    newInputTokens: row?.tokens.input ?? null,
    updatedAt: row?.timestamp ?? null,
  };
}

function buildContextCategories(
  raw: ParsedTelemetry["contextCategories"],
  usedTokens: number | null,
  windowTokens: number | null,
): ContextCategoryItem[] {
  if (!raw) return [];
  const positiveEntries = CONTEXT_CATEGORY_KEYS.map((key) => [key, raw.weights[key] ?? 0] as const).filter(
    ([, val]) => Number.isFinite(val) && val > 0,
  );
  if (!positiveEntries.length) return [];
  const sum = positiveEntries.reduce((acc, [, val]) => acc + val, 0);
  if (sum <= 0) return [];
  // Expose decoded native token counts even when the measured headline prompt total (f4) is absent.
  if (usedTokens === null || usedTokens <= 0) {
    if (!raw.nativeTokens) return [];
    const out: ContextCategoryItem[] = [];
    for (const [key, weight] of positiveEntries) {
      const tokens = Math.round(weight);
      if (tokens <= 0) continue;
      out.push({
        key,
        tokens,
        percentOfWindow: windowTokens && windowTokens > 0 ? (tokens / windowTokens) * 100 : null,
        exact: false,
      });
    }
    return out;
  }
  const unscaled = raw.exact && sum === usedTokens;
  const allocated = unscaled ? null : allocateLargestRemainder(usedTokens, positiveEntries);
  const out: ContextCategoryItem[] = [];
  for (const [key, weight] of positiveEntries) {
    const tokens = unscaled ? Math.round(weight) : (allocated?.get(key) ?? 0);
    if (tokens <= 0) continue;
    out.push({
      key,
      tokens,
      percentOfWindow: windowTokens && windowTokens > 0 ? (tokens / windowTokens) * 100 : null,
      exact: unscaled,
    });
  }
  return out;
}

export function buildTelemetry(data: ParsedTelemetry, provider: ProviderId, state: SessionState, scannedAt: number): SessionContextStatus {
  const context = data.context;
  const main = contextRole("main", context.model, context.request, context.window, true, context.postTokens, provider);
  const roles = new Map<string, Request>();
  if (provider === "antigravity") {
    for (const row of data.requests) {
      if (row.isError || row.role === "main" || row.role === "subagent" || (row.contextUsedOverride ?? totalInput(row.tokens)) === null) continue;
      const id = JSON.stringify([row.role, row.model]);
      const prior = roles.get(id);
      if (!prior || timeOrder(row, prior) >= 0) roles.set(id, row);
    }
  } else {
    const distinct = new Map<string, Request>();
    for (const row of data.requests) {
      if (row.isError || !row.model || totalInput(row.tokens) === null) continue;
      const rKey = row.isSubagent ? "subagent" : "main";
      const id = JSON.stringify([rKey, row.model]);
      const prior = distinct.get(id);
      if (!prior || timeOrder(row, prior) >= 0) distinct.set(id, row);
    }
    if (distinct.size >= 2) {
      for (const [id, row] of distinct) roles.set(id, row);
    }
  }
  const categories = buildContextCategories(data.contextCategories, main.usedTokens, main.windowTokens);
  // Only report an auto-compact threshold when native telemetry or config provides it; never fabricate a percentage.
  const autoCompactTokens: number | null = null;
  const timeline = data.timelineChronological ? data.timeline : [...data.timeline].sort(timeOrder);
  const timings = data.timingsChronological ? data.timings : [...data.timings].sort(timeOrder);
  const usage = summarizeUsage(data.requests);
  const speedSeries: SpeedPoint[] = [];
  const ttfts: number[] = [];
  let modelTimeMs: number | null = null;
  let speedSum = 0;
  let peakSpeed: number | null = null;
  for (const timing of timings) {
    const { output, durationMs, granularity, ...rest } = timing;
    if (rest.ttftMs !== null) ttfts.push(rest.ttftMs);
    if (granularity === "generation" && durationMs !== null) modelTimeMs = (modelTimeMs ?? 0) + durationMs;
    const tokensPerSec = computeSpeed(output, durationMs);
    if (tokensPerSec === null || !durationMs || output === null) continue;
    speedSum += tokensPerSec;
    peakSpeed = Math.max(peakSpeed ?? 0, tokensPerSec);
    speedSeries.push({ ...rest, index: speedSeries.length + 1, outputTokens: output, durationMs, granularity, tokensPerSec });
  }
  const latestOutcome = timeline.findLast((item) => item.timestamp && item.kind !== "compacted");
  const lastOutcome = state === "running" ? "running" : latestOutcome?.kind === "turn_complete" ? "completed" :
    latestOutcome?.kind === "turn_aborted" ? "aborted" : latestOutcome?.kind === "error" ? "error" :
      latestOutcome?.kind === "status_snapshot" && latestOutcome.detail === "idle" ? "idle" : "unknown";
  const lastSpeed = speedSeries.at(-1);
  const latestRequest = data.requests.reduce<string | null>((latest, row) => row.timestamp && (!latest || row.timestamp > latest) ? row.timestamp : latest, null);
  const lastEventAt = timeline.at(-1)?.timestamp ?? null;
  const source = state === "idle" ? "history" : "live";
  return {
    source,
    observedAt: source === "live" ? new Date(scannedAt).toISOString() : [lastEventAt, latestRequest].sort((a, b) => (a ?? "").localeCompare(b ?? "")).at(-1) ?? null,
    context: {
      usedTokens: main.usedTokens, windowTokens: main.windowTokens, windowEstimated: main.windowEstimated,
      usedPercent: main.usedPercent, remainingTokens: main.usedTokens !== null && main.windowTokens !== null ? Math.max(0, main.windowTokens - main.usedTokens) : null,
      cacheReadTokens: main.cacheReadTokens, cacheWriteTokens: context.request?.tokens.cacheWrite ?? null, newInputTokens: main.newInputTokens,
      cacheReusePercent: main.cacheReadTokens !== null && main.usedTokens ? main.cacheReadTokens / main.usedTokens * 100 : null,
      compactionCount: data.compactions.length, compactions: data.compactions.slice(-100),
      roles: [...roles.values()].map((row) =>
        contextRole(row.role, row.model, row, row === context.request ? context.window : (row.contextWindow ?? null), row === context.request, null, provider),
      ),
      latestModel: main.model,
      categoryBreakdownSupported: categories.length > 0,
      categories,
      autoCompactTokens,
      checkpointBufferTokens: null,
    },
    stats: {
      turns: data.turns, steps: data.steps, requests: usage.requests, tokens: usage.tokens, estimatedCostUsd: usage.costUsd,
      pricingCoverage: usage.pricingCoverage, cacheHitRate: usage.cacheHitRate,
      avgSpeedTokPerSec: speedSeries.length ? speedSum / speedSeries.length : null,
      peakSpeedTokPerSec: peakSpeed, latestSpeedTokPerSec: lastSpeed?.tokensPerSec ?? null,
      speedGranularity: lastSpeed?.granularity ?? null, speedSeries: speedSeries.slice(-100),
      modelTimeMs, toolTimeMs: data.toolTimeMs, avgTtftMs: ttfts.length ? ttfts.reduce((sum, ms) => sum + ms, 0) / ttfts.length : null,
      latestTtftMs: ttfts.at(-1) ?? null,
      errorCount: provider === "antigravity" ? usage.errorRequests : timeline.filter((item) => item.kind === "error").length,
    },
    status: { currentState: state, lastOutcome, quotas: data.quotas, timeline: timeline.slice(-100) },
  };
}

export function summarizeTelemetry(telemetry: SessionContextStatus): SessionTelemetrySummary {
  return {
    latestModel: telemetry.context.latestModel, totalTokens: telemetry.stats.tokens.total, contextUsedPercent: telemetry.context.usedPercent,
    contextUsedTokens: telemetry.context.usedTokens, contextWindowTokens: telemetry.context.windowTokens,
    compactionCount: telemetry.context.compactionCount, estimatedCostUsd: telemetry.stats.estimatedCostUsd,
    cacheHitRate: telemetry.stats.cacheHitRate, avgSpeedTokPerSec: telemetry.stats.avgSpeedTokPerSec,
  };
}

async function parseAntigravity(
  read: ReadRecords,
  sessionId: string,
  generations: Map<number, AntigravityGeneration>,
  dbPath: string | null = null,
  latestGenRef: number | null = null,
): Promise<ParsedTelemetry> {
  const data = empty();
  const rows = new Map<string, { request: Request; step: number | null }>();
  const steps = new Set<number>();
  const turns = new Set<number | string>();
  const fallbackWeights: Partial<Record<ContextCategoryKey, number>> = {};
  await read((o, line) => {
    const step = count(o.step_index);
    const at = timestamp(o.created_at ?? o.timestamp);
    if (step !== null) steps.add(step);
    if (o.type === "USER_INPUT") {
      turns.add(step ?? at ?? line);
      data.timeline.push(event("started", at, null));
      addWeight(fallbackWeights, "user_messages", textLen(o.content));
    } else if (o.type === "TOOL_RESULT" || o.source === "TOOL") {
      addWeight(fallbackWeights, "tool_calls", textLen(o.content ?? o.result ?? o));
    }
    if (o.type !== "PLANNER_RESPONSE" || o.source !== "MODEL") {
      if (o.status === "ERROR") data.timeline.push(event("error", at, null, null, null, null, count(o.status_code)));
      return;
    }
    if (o.status === "DONE") {
      addWeight(fallbackWeights, "agent_responses", textLen(o.content) + textLen(o.thinking));
      if (Array.isArray(o.tool_calls) && o.tool_calls.length > 0) addWeight(fallbackWeights, "tool_calls", textLen(o.tool_calls));
    }
    const rawModel = clampedStr(o.model) || null;
    const isError = o.status === "ERROR";
    if (!isError && o.status !== "DONE") return;
    const statusCode = count(o.status_code);
    const tokens = tokensFor("antigravity", o);
    const id = clampedId(antigravityExactModelRequestKey(o, line, sessionId));
    if (rows.has(id)) return;
    const role = clampedStr(o.role) || clampedStr(o.agent_role) || rawModel || "planner";
    rows.set(id, { request: request("antigravity", id, at, rawModel, tokens, { role, rawModel, isError, statusCode }), step });
  });
  const stepCounts = new Map<number, number>();
  for (const { step } of rows.values()) if (step !== null) stepCounts.set(step, (stepCounts.get(step) ?? 0) + 1);
  let selectedGeneration: AntigravityGeneration | undefined;
  for (const { request: row, step } of rows.values()) {
    if (row.isError) {
      data.requests.push(row);
      data.timeline.push(event("error", row.timestamp, row.model, null, null, null, row.statusCode));
      continue;
    }
    // One steps row cannot establish which response to enrich when a step number was reused.
    const native = step !== null && stepCounts.get(step) === 1 ? generations.get(step) : undefined;
    const model = native?.model && !native.model.startsWith("native_model_") ? native.model : row.model ?? native?.model ?? null;
    const transcriptInput = totalInput(row.tokens);
    // When transcript omits either input_tokens or cache_read_tokens (incomplete cache split), prefer matched native prompt total for context.
    const nativeFallback = !row.tokens.cacheSplitKnown && native?.nativePromptTokens != null ? native.nativePromptTokens : null;
    const enriched = request("antigravity", row.id, row.timestamp, model, row.tokens, {
      role: row.role,
      rawModel: row.rawModel,
      generation: native,
      displayLabel: native?.tier ?? null,
      contextUsedOverride: nativeFallback,
      statusCode: row.statusCode,
      isError: false,
    });
    data.requests.push(enriched);
    data.timeline.push(event("turn_complete", row.timestamp, model, "generation", native?.durationMs, native?.ttftMs));
    if (native) {
      data.timings.push({
        id: native.genRef != null ? `agy-gen:${sessionId}:${native.genRef}` : `agy-req:${row.id}`,
        timestamp: row.timestamp,
        model,
        output: row.tokens.output,
        durationMs: native.durationMs,
        ttftMs: native.ttftMs,
        granularity: "generation",
      });
    }
    if ((transcriptInput !== null || nativeFallback !== null) && (!data.context.request || timeOrder(enriched, data.context.request) >= 0)) {
      data.context = { request: enriched, model, window: null, postTokens: nativeFallback };
      selectedGeneration = native;
    }
  }
  data.turns = turns.size || null;
  data.steps = steps.size || null;
  const targetGenRef =
    selectedGeneration?.genRef ??
    (data.context.request === null ? latestGenRef : null);
  let matchedBreakdown: AntigravityContextBreakdown | null = null;
  if (dbPath && targetGenRef !== null) {
    try {
      matchedBreakdown = await readAntigravityContextBreakdown(dbPath, targetGenRef);
    } catch {
      matchedBreakdown = null;
    }
  }
  let latestGen: AntigravityGeneration | null = null;
  if (targetGenRef !== null) {
    for (const gen of generations.values()) {
      if (gen.genRef === targetGenRef) {
        latestGen = gen;
        break;
      }
    }
  }
  if (data.context.request === null) {
    const measuredPromptTokens = latestGen?.nativePromptTokens ?? matchedBreakdown?.totalUsedTokens ?? null;
    if (measuredPromptTokens !== null || (latestGen?.model ?? null) !== null) {
      data.context = {
        request: null,
        model: latestGen?.model ?? data.context.model,
        window: null,
        postTokens: measuredPromptTokens,
      };
    }
  }
  if (matchedBreakdown && Object.keys(matchedBreakdown.tokensByCategory).length > 0) {
    data.contextCategories = { weights: matchedBreakdown.tokensByCategory, exact: matchedBreakdown.exact, nativeTokens: true };
  } else if (Object.keys(fallbackWeights).length > 0) {
    data.contextCategories = { weights: fallbackWeights, exact: false };
  }
  return data;
}

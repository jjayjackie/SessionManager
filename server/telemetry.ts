import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
type Request = Omit<UsageRequestLog, "provider" | "sessionKey" | "sessionTitle" | "projectPath"> & {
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
  turns: number | null;
  steps: number | null;
  toolTimeMs: number | null;
  context: { request: Request | null; model: string | null; window: number | null; postTokens: number | null };
  contextCategories: { weights: Partial<Record<ContextCategoryKey, number>>; exact: boolean; nativeTokens?: boolean } | null;
}

const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const str = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const positive = (value: unknown): number | null => count(value) || null;

function timestamp(value: unknown): string | null {
  const epoch = number(value);
  const ms = epoch === null ? Date.parse(str(value)) : epoch < 1e12 ? epoch * 1000 : epoch;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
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

function tokensFor(provider: ProviderId, usage: RecordValue): TokenBreakdown {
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
  const vendor = options.vendor || "session_log";
  const normalizedModel = model ? normalizeModelId(model) : null;
  const durationMs = options.durationMs ?? options.generation?.durationMs ?? null;
  const ttftMs = options.ttftMs ?? options.generation?.ttftMs ?? null;
  const statusCode = options.statusCode ?? null;
  const isError = options.isError ?? (statusCode !== null && statusCode >= 400);
  const speedTokPerSec = isError ? null : computeSpeed(tokens.output, durationMs);
  return {
    id, timestamp: at, vendor, model, normalizedModel, tokens, costUsd: estimateCostUsd(provider, vendor, normalizedModel, tokens),
    isSubagent: options.isSubagent ?? false, statusCode, isError,
    speedTokPerSec,
    speedGranularity: !isError && (durationMs !== null || ttftMs !== null) ? "generation" : null,
    durationMs: isError ? null : durationMs,
    ttftMs: isError ? null : ttftMs,
    role: options.role ?? "main",
    rawModel: options.rawModel ?? model,
    displayLabel: options.displayLabel ?? options.generation?.tier ?? null,
    roleKind: options.roleKind,
    contextWindow: options.contextWindow ?? null,
    contextUsedOverride: options.contextUsedOverride ?? null,
    timingId: options.timingId,
  };
}

function event(
  kind: StatusEvent["kind"], at: string | null, model: string | null,
  detail: string | null = null, durationMs: number | null = null, ttftMs: number | null = null, errorStatus: number | null = null,
): StatusEvent {
  return { kind, timestamp: at, model, detail, durationMs, ttftMs, errorStatus };
}

function compact(data: ParsedTelemetry, at: string | null, model: string | null, preTokens: number | null, postTokens: number | null) {
  data.compactions.push({ timestamp: at, model, preTokens, postTokens });
  data.timeline.push(event("compacted", at, model));
  data.context = { request: null, model, window: null, postTokens };
}

function timeOrder<T extends { timestamp: string | null }>(a: T, b: T): number {
  return (a.timestamp ?? "").localeCompare(b.timestamp ?? "");
}

type ReadRecords = (record: (value: RecordValue, line: number) => void) => Promise<void>;

interface ClaudeTimingTracker {
  startMs: number | null;
  firstFrameMs: number | null;
  firstStreamMs: number;
  lastFrameMs: number | null;
}

async function parseClaude(
  read: ReadRecords,
  sessionId: string,
  subagent: boolean,
  source: string,
  treatSidechainAsMain = false,
): Promise<ParsedTelemetry> {
  const data = empty();
  const requests = new Map<string, Request>();
  const byMessage = new Map<string, string>();
  const tools = new Map<string, number>();
  const turnRequests = new Set<string>();
  const boundaryIds = new Set<string>();
  const apiRequests = new Map<string, number>();
  const apiRequestSnapshots = new Map<string, Partial<Record<ContextCategoryKey, number>>>();
  const reqTimings = new Map<string, ClaudeTimingTracker>();
  const turnTimings: Timing[] = [];
  let lastMainPromptMs: number | null = null;
  let lastSidePromptMs: number | null = null;

  // Context window category weights (system/tools from latest api-request-shape + post-compaction messages).
  let shapeWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let msgWeights: Partial<Record<ContextCategoryKey, number>> = {};
  const assistantMsgWeights = new Map<string, { agent: number; tool: number; seen: Set<string> }>();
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

  await read((o, line) => {
    const at = timestamp(o.timestamp);
    const atMs = at ? Date.parse(at) : null;
    if (o.type === "api-request") {
      const apiId = str(o.id);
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
    const rawModel = str(message.model);
    const model = rawModel === "<synthetic>" ? null : rawModel || null;
    const isSubagentRecord = subagent || o.isSidechain === true;
    const sidechain = treatSidechainAsMain ? false : isSubagentRecord;
    const uuid = str(o.uuid);

    if (o.type === "user" && atMs !== null) {
      if (sidechain) lastSidePromptMs = atMs;
      else lastMainPromptMs = atMs;
    }

    if (Array.isArray(message.content)) {
      for (const item of message.content) {
        const block = object(item);
        if (atMs !== null) {
          if (o.type === "assistant" && block.type === "tool_use" && str(block.id) && !tools.has(str(block.id))) {
            tools.set(str(block.id), atMs);
          }
          if (o.type === "user" && block.type === "tool_result") {
            const id = str(block.tool_use_id);
            const start = tools.get(id);
            if (start !== undefined && atMs >= start) {
              data.toolTimeMs = (data.toolTimeMs ?? 0) + atMs - start;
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
      const requestId = str(o.requestId);
      const messageId = str(message.id);
      if (tokens.total === null && tokens.input === null && tokens.output === null && statusCode === null) return;
      const id = JSON.stringify([str(o.sessionId) || sessionId, requestId || messageId || uuid || [source, line]]);
      const priorId = messageId ? byMessage.get(messageId) : undefined;
      const prior = requests.get(id) ?? (priorId ? requests.get(priorId) : undefined);
      const currentId = requestId ? id : priorId ?? id;
      // Preserve a stable generation timing ID derived from message.id (or first-seen ID) across late requestId rekeying.
      const stableTimingId =
        prior?.timingId ??
        (messageId ? JSON.stringify([str(o.sessionId) || sessionId, "msg", messageId]) : currentId);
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
      requests.set(currentId, next);

      // Track per-request timing from api-request / requestRef + thinkingDurationMs / toolInputStreamMs.
      const refRaw = o.requestRef;
      const refId = typeof refRaw === "string" ? refRaw.trim() : str(object(refRaw).id);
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
          const sig = JSON.stringify([str(block.type), str(block.id), str(block.name), blockLen, preview.slice(0, 64), preview.slice(-32)]);
          if (entry.seen.has(sig)) continue;
          entry.seen.add(sig);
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
        data.context = { request: next, model: next.model, window: null, postTokens: null };
        frozenContextWeights = promptSnapshots.get(currentId) ?? snapshotClaudePromptWeights(currentId);
        turnRequests.add(currentId);
      }
      return;
    }
    if (sidechain || (uuid && boundaryIds.has(uuid))) return;
    if (o.subtype === "compact_boundary") {
      if (uuid) boundaryIds.add(uuid);
      const metadata = object(o.compactMetadata);
      compact(data, at, data.context.model, count(metadata.preTokens ?? o.preTokens), count(metadata.postTokens ?? o.postTokens));
      msgWeights = {};
      assistantMsgWeights.clear();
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
      data.turns = (data.turns ?? 0) + 1;
      turnTimings.push({
        id: uuid ? `claude-turn:${uuid}` : `claude-turn:${sessionId}:${line}`,
        timestamp: at,
        model: turnModel,
        output,
        durationMs: duration,
        ttftMs: null,
        granularity: "turn",
      });
      data.timeline.push(event("turn_complete", at, turnModel, null, duration));
      turnRequests.clear();
    }
  });

  // Finalize per-request TTFT and generation speed on Claude requests.
  const genTimings: Timing[] = [];
  for (const row of requests.values()) {
    const tr = reqTimings.get(row.id);
    if (!tr || row.isError) continue;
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
        genTimings.push({
          id: `claude-gen:${row.timingId ?? row.id}`,
          timestamp: row.timestamp,
          model: row.model,
          output: row.tokens.output,
          durationMs,
          ttftMs,
          granularity: "generation",
        });
      }
    } else if (ttftMs !== null) {
      row.ttftMs = ttftMs;
    }
  }
  data.timings = genTimings.length > 0 ? genTimings : turnTimings;
  data.requests = [...requests.values()];

  if ((treatSidechainAsMain || !subagent) && frozenContextWeights && Object.keys(frozenContextWeights).length > 0) {
    data.contextCategories = { weights: frozenContextWeights, exact: false };
  }
  return data;
}

const CODEX_COUNTERS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const usageSignature = (usage: RecordValue) => JSON.stringify(CODEX_COUNTERS.map((key) => count(usage[key])));

function cumulativeDelta(previous: RecordValue, next: RecordValue): RecordValue | null {
  const delta: RecordValue = {};
  for (const key of CODEX_COUNTERS) {
    const before = count(previous[key]);
    const after = count(next[key]);
    if (before === null || after === null) continue;
    if (after < before) return null;
    delta[key] = after - before;
  }
  return count(delta.total_tokens) ? delta : null;
}

/** Finds the queued responses covered by a single cumulative snapshot. */
function coveredPrimary(pending: readonly CodexCandidate[], delta: RecordValue): CodexCandidate[] {
  const target = count(delta.total_tokens);
  if (!target) return [];
  const sums = CODEX_COUNTERS.map((): number | null => 0);
  for (const [index, entry] of pending.entries()) {
    for (const [i, key] of CODEX_COUNTERS.entries()) {
      const value = count(entry.usage[key]);
      const sum = sums[i];
      sums[i] = sum === null || value === null ? null : sum + value;
    }
    const total = sums.at(-1);
    if (total == null || total > target) break;
    if (total === target && CODEX_COUNTERS.every((key, i) => {
      const value = count(delta[key]);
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
  thread: string;
  turn: string;
  rootTurn: string;
  id: string;
  at: string | null;
  usage: RecordValue;
  model: string | null;
  window: number | null;
  epoch: number;
  line: number;
  durationMs: number | null;
  ttftMs: number | null;
  stepStartMs: number | null;
  contextWeights: Partial<Record<ContextCategoryKey, number>> | null;
}

async function parseCodex(read: ReadRecords, sessionId: string, configuredVendor: string): Promise<ParsedTelemetry> {
  const data = empty();
  const models = new Map<string, string>();
  const primary = new Map<string, CodexCandidate>();
  const pendingPrimary = new Map<string, CodexCandidate[]>();
  const fallbacks: CodexCandidate[] = [];
  const quotas = new Map<string, QuotaGroupSnapshot>();
  const turnEvents = new Map<string, { turn: string; rootTurn: string; event: StatusEvent; isMainThread: boolean }>();
  const turnStartMsByTurn = new Map<string, number>();
  const compactions = new Set<string>();
  const compactionsByExplicitKey = new Map<string, { event: CompactionEvent; retainedLen: number }>();
  let latestCompactionRetainedLen = 0;
  let seenUsageSinceCompaction = false;
  let vendor = configuredVendor;
  let model: string | null = null;
  let turn = "";
  let window: number | null = null;
  let windowEpoch = 0;
  let sequence = 0;
  let baseline: RecordValue | null = null;
  let lastCount: RecordValue | null = null;
  let latestResponse: CodexCandidate | null = null;
  let latestLegacySignature: string | null = null;
  let currentModelPending = false;
  let baselineAfterCompaction = false;
  let compactedCopySignature: string | null = null;
  let previousCompaction: { line: number; type: string; explicitKey: string } | null = null;

  // Per-step wall-clock timing tracker for Codex main-thread requests (only populated when timestamps strictly advance).
  let stepStartMs: number | null = null;
  let firstOutputMs: number | null = null;
  // Context window category weights (system/developer/tools + post-compaction conversation items).
  const staticWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let msgWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let pendingStepReplyWeights: Partial<Record<ContextCategoryKey, number>> = {};
  let frozenContextWeights: Partial<Record<ContextCategoryKey, number>> | null = null;
  let awaitingPostCompactionPrompt = false;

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

  await read((o, line) => {
    const payload = object(o.payload);
    const at = timestamp(o.timestamp ?? payload.timestamp ?? payload.completed_at ?? payload.started_at);
    const atMs = at ? Date.parse(at) : null;
    const type = o.type === "event_msg" ? payload.type : o.type;
    const turnId = str(payload.turn_id) || turn;
    const rootTurn = str(payload.root_turn_id) || turnId;
    const turnEpoch = JSON.stringify([turnId, windowEpoch]);
    const eventThread = str(payload.thread_id) || str(payload.session_id);
    const isMainThread = !eventThread || eventThread === sessionId;
    if (type === "session_meta") {
      vendor = str(payload.model_provider) || vendor;
      model = str(payload.model) || model;
      window = positive(payload.model_context_window ?? payload.context_window) ?? window;
      addWeight(staticWeights, "system_prompt", textLen(payload.base_instructions));
    } else if (type === "turn_context") {
      const nextModel = str(payload.model) || null;
      if (turnId && nextModel) models.set(turnId, nextModel);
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
          data.context = { request: null, model: nextModel, window, postTokens: null };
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
          const nextToolMs = (data.toolTimeMs ?? 0) + cmdMs;
          if (Number.isFinite(nextToolMs) && nextToolMs <= Number.MAX_SAFE_INTEGER) {
            data.toolTimeMs = nextToolMs;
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
      const response = str(payload.response_id);
      if (!response) return;
      const thread = str(payload.thread_id) || str(payload.session_id) || sessionId;
      const id = JSON.stringify([thread, response]);
      if (primary.has(id)) return;
      const isSub = thread !== sessionId;
      // Only main-thread responses share the session's step timing tracker, pending snapshot queue, and fallback response.
      const timing = isSub ? { durationMs: null, ttftMs: null, originMs: null } : consumeStepTiming(atMs);
      const candidateWeights = !isSub ? snapshotCodexPromptWeights() : null;
      const candidate: CodexCandidate = {
        thread,
        turn: turnId,
        rootTurn,
        id,
        at,
        usage: object(payload.usage),
        model: models.get(turnId) ?? model,
        window: isSub ? null : window,
        epoch: windowEpoch,
        line,
        durationMs: timing.durationMs,
        ttftMs: timing.ttftMs,
        stepStartMs: timing.originMs,
        contextWeights: candidateWeights,
      };
      primary.set(id, candidate);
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
      const label = str(observed.limit_name) || str(observed.limit_id) || "codex";
      const limits = [quota(observed.primary), quota(observed.secondary)].filter((value): value is QuotaWindow => value !== null);
      const fiveHour = limits.find((value) => value.windowMinutes === 300) ?? null;
      const weekly = limits.find((value) => value.windowMinutes === 10080) ?? null;
      if (fiveHour || weekly) quotas.set(label, { label, fiveHour, weekly, observedAt: at, current: true });
      if (!isMainThread) return;

      const info = object(payload.info);
      const nextWindow = positive(info.model_context_window);
      window = nextWindow ?? window;
      const totals = object(info.total_token_usage);
      const last = object(info.last_token_usage);
      const hasTotals = count(totals.total_tokens) !== null;
      const previous = baseline;
      if (hasTotals) baseline = totals;
      const unchangedTotals = hasTotals && previous !== null && usageSignature(previous) === usageSignature(totals);
      if (unchangedTotals) {
        baselineAfterCompaction = false;
        return;
      }
      const delta = hasTotals && previous ? cumulativeDelta(previous, totals) : null;
      const lastTotal = count(last.total_tokens);
      const lastSignature = usageSignature(last);
      const pending = pendingPrimary.get(turnEpoch) ?? [];
      const adjacent = pending.at(-1);
      if (lastTotal === null && !hasTotals && adjacent?.line === line - 1) {
        adjacent.window = nextWindow ?? adjacent.window;
        // Keep the response queued for a later snapshot that actually carries usage.
        return;
      }
      const cumulative = delta ?? (!previous && hasTotals ? totals : null);
      const matched = cumulative ? coveredPrimary(pending, cumulative) : [];
      const exact = lastTotal !== null ? pending.find((item) => usageSignature(item.usage) === lastSignature) : undefined;
      if (matched.length || exact) {
        const consumed = new Set(matched.length ? matched : exact ? [exact] : []);
        for (const item of consumed) item.window = nextWindow ?? item.window;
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
        for (const item of partial) item.window = nextWindow ?? item.window;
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
      const id = JSON.stringify([sessionId, "legacy", turnId, windowEpoch, at, sequence, hasTotals ? usageSignature(totals) : signature]);
      fallbacks.push({ thread: sessionId, turn: turnId, rootTurn, id, at, usage,
        model: models.get(turnId) ?? model, window, epoch: windowEpoch, line,
        durationMs: timing.durationMs, ttftMs: timing.ttftMs, stepStartMs: timing.originMs,
        contextWeights: candidateWeights });
    } else if (type === "compacted" || type === "context_compacted") {
      if (!isMainThread) return;
      const explicitKey = str(payload.window_id) || str(payload.compaction_response_id);
      const key = explicitKey || at || String(line);
      const retained = object(payload.retained_context);
      const retainedLen = textLen(retained.summary ?? retained.messages ?? retained.items ?? retained.content);
      const copied = object(object(payload.latest_token_usage_record).usage);
      const explicitPre = count(payload.pre_tokens ?? copied.input_tokens);
      const inferredPre = explicitPre ?? count(latestResponse?.usage.input_tokens ?? lastCount?.input_tokens);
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
        const target = matchedExplicit?.event ?? data.compactions.at(-1);
        if (target) {
          // Only merge counts explicitly carried by the paired record; never overwrite with a later request's usage.
          target.preTokens = explicitPre ?? target.preTokens;
          target.postTokens = post ?? target.postTokens;
        }
        const isLatestCompaction = !target || target === data.compactions.at(-1);
        if (!isLatestCompaction) {
          // Delayed merge into an older historical compaction must leave active deduplication and context state intact.
          return;
        }
        data.context.postTokens = post ?? data.context.postTokens;
        const priorRetained = matchedExplicit ? matchedExplicit.retainedLen : latestCompactionRetainedLen;
        if (retainedLen > priorRetained) {
          addWeight(msgWeights, "system_messages", retainedLen - priorRetained);
          if (matchedExplicit) matchedExplicit.retainedLen = retainedLen;
          latestCompactionRetainedLen = retainedLen;
          awaitingPostCompactionPrompt = false;
          if (!data.context.request) frozenContextWeights = snapshotCodexPromptWeights();
        }
        // Register alias after merging retainedLen so a replay of the paired record sees the updated retained length.
        if (sameBoundary && explicitKey && target && !compactionsByExplicitKey.has(explicitKey)) {
          compactionsByExplicitKey.set(explicitKey, { event: target, retainedLen: latestCompactionRetainedLen });
        }
        if (!sameBoundary) {
          // Allow the still-active compaction boundary to register its copied-usage signature before any post-compaction usage arrives.
          if (!seenUsageSinceCompaction && type === "compacted") {
            baselineAfterCompaction = true;
            compactedCopySignature = Object.keys(copied).length ? usageSignature(copied) : null;
          }
          return;
        }
      } else {
        compact(data, at, model, inferredPre, post);
        const createdCompaction = data.compactions.at(-1);
        if (explicitKey && createdCompaction) {
          compactionsByExplicitKey.set(explicitKey, { event: createdCompaction, retainedLen });
        }
        latestCompactionRetainedLen = retainedLen;
        seenUsageSinceCompaction = false;
        // Clear any previous compaction boundary's copy guard before arming this boundary's own guard.
        baselineAfterCompaction = false;
        compactedCopySignature = null;
        window = null;
        windowEpoch += 1;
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
        compactedCopySignature = Object.keys(copied).length ? usageSignature(copied) : null;
      }
      latestLegacySignature = null;
    } else if (type === "task_started" || type === "task_complete" || type === "turn_aborted") {
      const kind = type === "task_started" ? "started" : type === "task_complete" ? "turn_complete" : "turn_aborted";
      const item = event(kind, at, null, null, number(payload.duration_ms), number(payload.time_to_first_token_ms));
      turnEvents.set(JSON.stringify([kind, isMainThread ? "main" : eventThread, turnId || line]), {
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
            data.context = { request: null, model, window: nextWindow, postTokens: null };
          }
          window = nextWindow;
          currentModelPending = true;
        }
      }
    } else if (type === "error") {
      data.timeline.push(event("error", at, model, null, null, null, count(payload.status_code)));
    }
  });
  const candidates = [...primary.values(), ...fallbacks].sort((a, b) => a.line - b.line);
  const outputByTurn = new Map<string, { tokens: number; complete: boolean; models: Set<string | null> }>();
  const turnFirstRow = new Map<string, { row: Request; stepStartMs: number | null }>();
  const rowTurnInfo = new Map<Request, { turn: string; rootTurn: string }>();
  let selectedContextWeights: Partial<Record<ContextCategoryKey, number>> | null = null;
  for (const item of candidates) {
    const tokens = tokensFor("codex", item.usage);
    if (tokens.total === null && tokens.output === null) continue;
    const responseModel = item.model ?? models.get(item.turn) ?? null;
    const isSub = item.thread !== sessionId;
    const row = request("codex", item.id, item.at, responseModel, tokens, {
      vendor,
      isSubagent: isSub,
      role: isSub ? "subagent" : "main",
      roleKind: isSub ? "subagent" : "main",
      contextWindow: item.window,
      durationMs: item.durationMs,
      ttftMs: item.ttftMs,
    });
    data.requests.push(row);
    if (!isSub) {
      rowTurnInfo.set(row, { turn: item.turn, rootTurn: item.rootTurn });
      if (item.turn && !turnFirstRow.has(item.turn)) {
        turnFirstRow.set(item.turn, { row, stepStartMs: item.stepStartMs });
      }
    }
    if (!isSub) {
      const turnKey = item.rootTurn;
      const output = outputByTurn.get(turnKey) ?? { tokens: 0, complete: true, models: new Set<string | null>() };
      output.tokens += tokens.output ?? 0;
      output.complete &&= tokens.output !== null;
      output.models.add(responseModel);
      outputByTurn.set(turnKey, output);
    }
    if (!row.isSubagent && item.epoch === windowEpoch && totalInput(tokens) !== null) {
      data.context = { request: row, model: responseModel, window: item.window ?? window, postTokens: null };
      selectedContextWeights = item.contextWeights;
    }
  }
  if (!data.context.request) data.context = { ...data.context, model: model ?? data.context.model, window };
  const turns = new Set<string>();
  const timedTurns = new Set<string>();
  const turnTimings: Timing[] = [];
  for (const [eventKey, item] of turnEvents.entries()) {
    item.event.model = models.get(item.turn) ?? null;
    // Keep session timeline and lastOutcome scoped to main-thread lifecycle events so child completions cannot override an aborted parent.
    if (!item.isMainThread) continue;
    data.timeline.push(item.event);
    if (item.rootTurn) turns.add(item.rootTurn);
    if (item.event.kind !== "turn_complete" || timedTurns.has(item.rootTurn)) continue;
    timedTurns.add(item.rootTurn);
    // Align native task_complete TTFT to the first request's timing origin before attaching it.
    const firstEntry = item.turn ? turnFirstRow.get(item.turn) : undefined;
    if (firstEntry && firstEntry.row.durationMs !== null && item.event.ttftMs !== null) {
      const turnStartMs = item.turn ? turnStartMsByTurn.get(item.turn) ?? null : null;
      const shiftedTtft =
        turnStartMs !== null && firstEntry.stepStartMs !== null
          ? item.event.ttftMs - (firstEntry.stepStartMs - turnStartMs)
          : item.event.ttftMs;
      if (shiftedTtft >= 0 && shiftedTtft <= firstEntry.row.durationMs) {
        firstEntry.row.ttftMs = shiftedTtft;
      }
    }
    const output = item.rootTurn ? outputByTurn.get(item.rootTurn) : undefined;
    const timingModel = output?.models.size === 1 ? [...output.models][0] : item.event.model;
    turnTimings.push({
      id: `codex-turn:${eventKey}`,
      timestamp: item.event.timestamp,
      model: timingModel,
      output: output?.complete ? output.tokens : null,
      durationMs: item.event.durationMs,
      ttftMs: item.event.ttftMs,
      granularity: "turn",
    });
  }
  const turnToRoot = new Map<string, string>();
  for (const item of turnEvents.values()) {
    if (item.isMainThread && item.turn && item.rootTurn) {
      turnToRoot.set(item.turn, item.rootTurn);
    }
  }
  const rootTurnsWithGenTtft = new Set<string>();
  const genTimings: Timing[] = [];
  for (const row of data.requests) {
    if (!row.isSubagent && row.durationMs !== null) {
      genTimings.push({
        id: `codex-gen:${row.id}`,
        timestamp: row.timestamp,
        model: row.model,
        output: row.tokens.output,
        durationMs: row.durationMs,
        ttftMs: row.ttftMs,
        granularity: "generation",
      });
      if (row.ttftMs !== null) {
        const info = rowTurnInfo.get(row);
        if (info) {
          const resolvedRoot = (info.turn ? turnToRoot.get(info.turn) : undefined) || info.rootTurn || info.turn;
          if (resolvedRoot) rootTurnsWithGenTtft.add(resolvedRoot);
          if (info.turn) rootTurnsWithGenTtft.add(info.turn);
        }
      }
    }
  }
  if (genTimings.length > 0) {
    // Fall back to native task_complete TTFT once per resolved root turn when that root turn has no generation-level TTFT.
    const seenFallbackRoots = new Set<string>();
    for (const [eventKey, item] of turnEvents.entries()) {
      if (!item.isMainThread || item.event.kind !== "turn_complete" || item.event.ttftMs === null) continue;
      const rk = (item.turn ? turnToRoot.get(item.turn) : undefined) || item.rootTurn || item.turn;
      if (rk && (rootTurnsWithGenTtft.has(rk) || seenFallbackRoots.has(rk))) continue;
      if (item.turn && rootTurnsWithGenTtft.has(item.turn)) continue;
      if (rk) seenFallbackRoots.add(rk);
      const output = item.rootTurn ? outputByTurn.get(item.rootTurn) : undefined;
      const timingModel = output?.models.size === 1 ? [...output.models][0] : item.event.model;
      genTimings.push({
        id: `codex-turn-ttft:${eventKey}`,
        timestamp: item.event.timestamp,
        model: timingModel,
        output: null,
        durationMs: null,
        ttftMs: item.event.ttftMs,
        granularity: "turn",
      });
    }
  }
  data.timings = genTimings.length > 0 ? genTimings : turnTimings;
  data.turns = turns.size || null;
  data.quotas = [...quotas.values()];
  const latestQuota = data.quotas.slice().sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? "")).at(-1);
  for (const value of data.quotas) value.current = value === latestQuota;

  const publishedWeights = data.context.request ? selectedContextWeights : (!awaitingPostCompactionPrompt ? frozenContextWeights : null);
  if (publishedWeights && Object.keys(publishedWeights).length > 0) {
    data.contextCategories = { weights: publishedWeights, exact: false };
  }
  return data;
}

function readRecords(file: FileInfo): ReadRecords {
  return async (record) => {
    if (!file.size) return;
    const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stream = handle.createReadStream({ encoding: "utf8", end: file.size - 1 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      let line = 0;
      for await (const raw of lines) {
        line += 1;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        record(object(parsed), line);
      }
    } finally {
      lines.close();
      stream.destroy();
      await handle.close();
    }
  };
}

async function fileInfo(path: string): Promise<FileInfo | null> {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : null;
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
  private readonly files = new Map<string, { signature: string; data: ParsedTelemetry }>();

  async scan(sessions: readonly CatalogSession[]): Promise<Map<string, ParsedTelemetry>> {
    const seen = new Set<string>();
    const paths = new Map<string, Promise<string>>();
    const results = new Map<string, ParsedTelemetry>();
    await mapConcurrent(sessions, 8, async (session) => {
      if (session.embedded) return;
      const { data } = await this.readCatalogSession(session, paths, seen);
      if (data) results.set(session.key, data);
    });
    for (const path of this.files.keys()) if (!seen.has(path)) this.files.delete(path);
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
      seen?.add(file.path);
      const cached = this.files.get(file.path);
      try {
        await assertContained(session.root.real, file.path, session.provider, paths);
        newestMs = Math.max(newestMs, file.mtimeMs);
        if (session.provider === "antigravity") antigravityTranscriptPath = file.path;
        const signature = JSON.stringify([file.size, file.mtimeMs, session.sessionId, variant]);
        if (cached?.signature === signature) return cached.data;
        const data = await parse(readRecords(file));
        if (this.files.get(file.path) === cached) this.files.set(file.path, { signature, data });
        return data;
      } catch {
        if (this.files.get(file.path) === cached) this.files.delete(file.path);
        return null;
      }
    };
    const id = session.sessionId;
    let data: ParsedTelemetry | null;
    if (session.provider === "claude") {
      if (session.embedded || session.parsed.relation === "subagent") {
        data = await read(await currentFile(session.transcript), ["embedded-subagent"], async (records) => {
          const parsed = await parseClaude(records, id, true, session.transcript.path, true);
          parsed.timeline = [
            ...parsed.timeline,
            ...parsed.requests.filter((row) => row.isError).map((row) => event("error", row.timestamp, row.model, null, null, null, row.statusCode)),
          ];
          return parsed;
        });
      } else {
        const main = await read(await currentFile(session.transcript), ["main"], (records) => parseClaude(records, id, false, "main"));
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
          const child = await read(file, ["subagent"], (records) => parseClaude(records, id, true, file.path));
          if (!child) continue;
          for (const row of child.requests) requests.set(row.id, preferRequest(requests.get(row.id), row));
          if (child.toolTimeMs !== null) data.toolTimeMs = (data.toolTimeMs ?? 0) + child.toolTimeMs;
        }
        data.requests = [...requests.values()];
        data.timeline = [...data.timeline, ...data.requests.filter((row) => row.isError)
          .map((row) => event("error", row.timestamp, row.model, null, null, null, row.statusCode))];
      }
    } else if (session.provider === "codex") {
      const vendor = session.codexVendor ?? "";
      data = await read(await currentFile(session.transcript), ["codex", vendor], (records) => parseCodex(records, id, vendor));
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
        seen?.add(db.path);
        const cachedDb = this.files.get(db.path);
        const dbSig = JSON.stringify([db.size, db.mtimeMs, wal?.size ?? 0, wal?.mtimeMs ?? 0, id, "antigravity-db-only"]);
        if (cachedDb?.signature === dbSig) {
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
              if (this.files.get(db.path) === cachedDb) this.files.set(db.path, { signature: dbSig, data: dbOnly });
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
  const timeline = [...data.timeline].sort(timeOrder);
  const timings = [...data.timings].sort(timeOrder);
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
    const rawModel = str(o.model) || null;
    const isError = o.status === "ERROR";
    if (!isError && o.status !== "DONE") return;
    const statusCode = count(o.status_code);
    const tokens = tokensFor("antigravity", o);
    const id = antigravityExactModelRequestKey(o, line, sessionId);
    if (rows.has(id)) return;
    const role = str(o.role) || str(o.agent_role) || rawModel || "planner";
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

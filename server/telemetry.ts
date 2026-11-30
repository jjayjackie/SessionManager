import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ProviderId, SessionState } from "../shared/schema";
import type {
  CompactionEvent, ContextRoleSnapshot, QuotaGroupSnapshot, QuotaWindow, SessionContextStatus,
  SessionTelemetrySummary, SpeedPoint, StatusEvent, TokenBreakdown, UsageRequestLog,
} from "../shared/usage-schema";
import { readAntigravityGenerations, type AntigravityGeneration } from "./antigravity-protobuf";
import { estimateCostUsd, normalizeModelId, referenceContextWindow } from "./pricing";
import { assertContained, mapConcurrent } from "./safety";
import type { CatalogSession, FileInfo } from "./scanner";
import { summarizeUsage } from "./usage";

type RecordValue = Record<string, unknown>;
type Request = Omit<UsageRequestLog, "provider" | "sessionKey" | "sessionTitle" | "projectPath"> & { role: string; rawModel: string | null };
interface Timing {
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
  };
}

function tokensFor(provider: ProviderId, usage: RecordValue): TokenBreakdown {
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
  options: { vendor?: string; isSubagent?: boolean; statusCode?: number | null; isError?: boolean; role?: string; rawModel?: string | null; generation?: AntigravityGeneration } = {},
): Request {
  const vendor = options.vendor || "session_log";
  const normalizedModel = model ? normalizeModelId(model) : null;
  const durationMs = options.generation?.durationMs ?? null;
  const ttftMs = options.generation?.ttftMs ?? null;
  const statusCode = options.statusCode ?? null;
  return {
    id, timestamp: at, vendor, model, normalizedModel, tokens, costUsd: estimateCostUsd(provider, vendor, normalizedModel, tokens),
    isSubagent: options.isSubagent ?? false, statusCode, isError: options.isError ?? (statusCode !== null && statusCode >= 400),
    speedTokPerSec: durationMs && tokens.output !== null ? tokens.output * 1_000 / durationMs : null,
    speedGranularity: durationMs !== null || ttftMs !== null ? "generation" : null, durationMs, ttftMs,
    role: options.role ?? "main", rawModel: options.rawModel ?? model,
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

async function parseClaude(read: ReadRecords, sessionId: string, subagent: boolean, source: string): Promise<ParsedTelemetry> {
  const data = empty();
  const requests = new Map<string, Request>();
  const byMessage = new Map<string, string>();
  const tools = new Map<string, number>();
  const turnRequests = new Set<string>();
  const boundaryIds = new Set<string>();
  await read((o, line) => {
    const at = timestamp(o.timestamp);
    const message = object(o.message);
    const rawModel = str(message.model);
    const model = rawModel === "<synthetic>" ? null : rawModel || null;
    const sidechain = subagent || o.isSidechain === true;
    const uuid = str(o.uuid);
    if (Array.isArray(message.content)) {
      for (const item of message.content) {
        const block = object(item);
        if (!at) continue;
        const ms = Date.parse(at);
        if (o.type === "assistant" && block.type === "tool_use" && str(block.id) && !tools.has(str(block.id))) {
          tools.set(str(block.id), ms);
        }
        if (o.type === "user" && block.type === "tool_result") {
          const id = str(block.tool_use_id);
          const start = tools.get(id);
          if (start !== undefined && ms >= start) {
            data.toolTimeMs = (data.toolTimeMs ?? 0) + ms - start;
            tools.delete(id);
          }
        }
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
      const next = request("claude", currentId, prior?.timestamp ?? at, model ?? prior?.model ?? null,
        tokens.total === null && prior?.tokens.total != null ? prior.tokens : tokens, {
          isSubagent: sidechain, statusCode: statusCode ?? prior?.statusCode, role: sidechain ? "subagent" : "main",
        });
      if (prior && prior.id !== currentId) {
        requests.delete(prior.id);
        if (turnRequests.delete(prior.id)) turnRequests.add(currentId);
      }
      if (messageId) byMessage.set(messageId, currentId);
      requests.set(currentId, next);
      if (!sidechain && totalInput(next.tokens) !== null) {
        data.context = { request: next, model: next.model, window: null, postTokens: null };
        turnRequests.add(currentId);
      }
      return;
    }
    if (sidechain || (uuid && boundaryIds.has(uuid))) return;
    if (o.subtype === "compact_boundary") {
      if (uuid) boundaryIds.add(uuid);
      const metadata = object(o.compactMetadata);
      compact(data, at, data.context.model, count(metadata.preTokens ?? o.preTokens), count(metadata.postTokens ?? o.postTokens));
    } else if (o.subtype === "turn_duration") {
      if (uuid) boundaryIds.add(uuid);
      const duration = number(o.durationMs);
      const rows = [...turnRequests].map((id) => requests.get(id));
      const output = rows.length && rows.every((row) => row?.tokens.output != null)
        ? rows.reduce((sum, row) => sum + (row?.tokens.output ?? 0), 0) : null;
      const models = new Set(rows.map((row) => row?.model ?? null));
      const turnModel = models.size === 1 ? rows[0]?.model ?? null : null;
      data.turns = (data.turns ?? 0) + 1;
      data.timings.push({ timestamp: at, model: turnModel, output, durationMs: duration, ttftMs: null, granularity: "turn" });
      data.timeline.push(event("turn_complete", at, turnModel, null, duration));
      turnRequests.clear();
    }
  });
  data.requests = [...requests.values()];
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
}

async function parseCodex(read: ReadRecords, sessionId: string, configuredVendor: string): Promise<ParsedTelemetry> {
  const data = empty();
  const models = new Map<string, string>();
  const primary = new Map<string, CodexCandidate>();
  const pendingPrimary = new Map<string, CodexCandidate[]>();
  const fallbacks: CodexCandidate[] = [];
  const quotas = new Map<string, QuotaGroupSnapshot>();
  const turnEvents = new Map<string, { turn: string; rootTurn: string; event: StatusEvent }>();
  const compactions = new Set<string>();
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
  let previousCompaction: { line: number; type: string } | null = null;
  await read((o, line) => {
    const payload = object(o.payload);
    const at = timestamp(o.timestamp ?? payload.timestamp ?? payload.completed_at ?? payload.started_at);
    const type = o.type === "event_msg" ? payload.type : o.type;
    const turnId = str(payload.turn_id) || turn;
    const rootTurn = str(payload.root_turn_id) || turnId;
    const turnEpoch = JSON.stringify([turnId, windowEpoch]);
    if (type === "session_meta") {
      vendor = str(payload.model_provider) || vendor;
      model = str(payload.model) || model;
      window = positive(payload.model_context_window ?? payload.context_window) ?? window;
    } else if (type === "turn_context") {
      const nextModel = str(payload.model) || null;
      if (turnId !== turn) latestLegacySignature = null;
      if (turnId && nextModel) models.set(turnId, nextModel);
      if (nextModel && model && nextModel !== model) {
        if (!currentModelPending) window = null;
        windowEpoch += 1;
        data.context = { request: null, model: nextModel, window, postTokens: null };
      }
      turn = turnId;
      model = nextModel ?? model;
      window = positive(payload.model_context_window) ?? window;
      currentModelPending = false;
    } else if (type === "token_usage_record") {
      const response = str(payload.response_id);
      if (!response) return;
      const thread = str(payload.thread_id) || str(payload.session_id) || sessionId;
      const id = JSON.stringify([thread, response]);
      if (primary.has(id)) return;
      latestResponse = { thread, turn: turnId, rootTurn, id, at, usage: object(payload.usage),
        model: models.get(turnId) ?? model, window, epoch: windowEpoch, line };
      primary.set(id, latestResponse);
      const pending = pendingPrimary.get(turnEpoch) ?? [];
      pending.push(latestResponse);
      pendingPrimary.set(turnEpoch, pending);
      latestLegacySignature = JSON.stringify([turnId, windowEpoch, usageSignature(latestResponse.usage)]);
    } else if (type === "token_count") {
      const observed = object(payload.rate_limits);
      const label = str(observed.limit_name) || str(observed.limit_id) || "codex";
      const limits = [quota(observed.primary), quota(observed.secondary)].filter((value): value is QuotaWindow => value !== null);
      const fiveHour = limits.find((value) => value.windowMinutes === 300) ?? null;
      const weekly = limits.find((value) => value.windowMinutes === 10080) ?? null;
      if (fiveHour || weekly) quotas.set(label, { label, fiveHour, weekly, observedAt: at, current: true });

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
      const id = JSON.stringify([sessionId, "legacy", turnId, windowEpoch, at, sequence, hasTotals ? usageSignature(totals) : signature]);
      fallbacks.push({ thread: sessionId, turn: turnId, rootTurn, id, at, usage,
        model: models.get(turnId) ?? model, window, epoch: windowEpoch, line });
    } else if (type === "compacted" || type === "context_compacted") {
      const key = str(payload.window_id) || str(payload.compaction_response_id) || at || String(line);
      if (compactions.has(key)) return;
      compactions.add(key);
      const retained = object(payload.retained_context);
      const copied = object(object(payload.latest_token_usage_record).usage);
      const pre = count(payload.pre_tokens ?? copied.input_tokens ?? latestResponse?.usage.input_tokens ?? lastCount?.input_tokens);
      const post = count(payload.post_tokens ?? retained.token_count ?? retained.total_tokens);
      const sameBoundary = previousCompaction !== null && previousCompaction.type !== type && previousCompaction.line === line - 1;
      if (sameBoundary) {
        const last = data.compactions.at(-1);
        if (last) {
          last.preTokens = pre ?? last.preTokens;
          last.postTokens = post ?? last.postTokens;
        }
        data.context.postTokens = post ?? data.context.postTokens;
      } else {
        compact(data, at, model, pre, post);
        window = null;
        windowEpoch += 1;
      }
      previousCompaction = { line, type };
      if (type === "compacted") {
        baselineAfterCompaction = true;
        compactedCopySignature = Object.keys(copied).length ? usageSignature(copied) : null;
      }
      latestLegacySignature = null;
    } else if (type === "task_started" || type === "task_complete" || type === "turn_aborted") {
      const kind = type === "task_started" ? "started" : type === "task_complete" ? "turn_complete" : "turn_aborted";
      const item = event(kind, at, null, null, number(payload.duration_ms), number(payload.time_to_first_token_ms));
      turnEvents.set(JSON.stringify([kind, turnId || line]), { turn: turnId, rootTurn, event: item });
      if (kind === "started") {
        latestLegacySignature = null;
        turn = turnId;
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
  for (const item of candidates) {
    const tokens = tokensFor("codex", item.usage);
    if (tokens.total === null && tokens.output === null) continue;
    const responseModel = item.model ?? models.get(item.turn) ?? null;
    const row = request("codex", item.id, item.at, responseModel, tokens, { vendor, isSubagent: item.thread !== sessionId });
    data.requests.push(row);
    const turnKey = item.rootTurn;
    const output = outputByTurn.get(turnKey) ?? { tokens: 0, complete: true, models: new Set<string | null>() };
    output.tokens += tokens.output ?? 0;
    output.complete &&= tokens.output !== null;
    output.models.add(responseModel);
    outputByTurn.set(turnKey, output);
    if (!row.isSubagent && item.epoch === windowEpoch && totalInput(tokens) !== null) {
      data.context = { request: row, model: responseModel, window: item.window ?? window, postTokens: null };
    }
  }
  if (!data.context.request) data.context = { ...data.context, model: model ?? data.context.model, window };
  const turns = new Set<string>();
  const timedTurns = new Set<string>();
  for (const item of turnEvents.values()) {
    item.event.model = models.get(item.turn) ?? null;
    data.timeline.push(item.event);
    if (item.rootTurn) turns.add(item.rootTurn);
    if (item.event.kind !== "turn_complete" || timedTurns.has(item.rootTurn)) continue;
    timedTurns.add(item.rootTurn);
    const output = item.rootTurn ? outputByTurn.get(item.rootTurn) : undefined;
    const timingModel = output?.models.size === 1 ? [...output.models][0] : item.event.model;
    data.timings.push({ timestamp: item.event.timestamp, model: timingModel, output: output?.complete ? output.tokens : null,
      durationMs: item.event.durationMs, ttftMs: item.event.ttftMs, granularity: "turn" });
  }
  data.turns = turns.size || null;
  data.quotas = [...quotas.values()];
  const latestQuota = data.quotas.slice().sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? "")).at(-1);
  for (const value of data.quotas) value.current = value === latestQuota;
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
    return info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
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
      const main = await read(await currentFile(session.transcript), ["main"], (records) => parseClaude(records, id, false, "main"));
      const dir = join(session.sessionDir ?? join(session.projectPath, id), "subagents");
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      const files = await Promise.all(session.legacyAgents.map(currentFile));
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        files.push(await fileInfo(join(dir, entry.name)));
      }
      const requests = new Map(main?.requests.map((row) => [row.id, row]));
      data = main ? { ...main } : empty();
      for (const file of files) {
        if (!file) continue;
        const child = await read(file, ["subagent"], (records) => parseClaude(records, id, true, file.path));
        if (!child) continue;
        for (const row of child.requests) requests.set(row.id, preferRequest(requests.get(row.id), row));
        if (child.toolTimeMs !== null) data.toolTimeMs = (data.toolTimeMs ?? 0) + child.toolTimeMs;
      }
      data.requests = [...requests.values()];
      data.timeline = [...data.timeline, ...data.requests.filter((row) => row.isError)
        .map((row) => event("error", row.timestamp, row.model, null, null, null, row.statusCode))];
    } else if (session.provider === "codex") {
      const vendor = session.codexVendor ?? "";
      data = await read(await currentFile(session.transcript), ["codex", vendor], (records) => parseCodex(records, id, vendor));
    } else {
      const transcriptPath = session.antigravityTranscriptPath ?? (seen ? null :
        join(session.sessionDir ?? join(session.root.real, "brain", id), ".system_generated", "logs", "transcript.jsonl"));
      const transcript = transcriptPath ? await fileInfo(transcriptPath) : null;
      const candidateDb = session.antigravityDatabase ? await currentFile(session.antigravityDatabase) :
        seen ? null : await fileInfo(join(session.root.real, "conversations", `${id}.db`));
      const db = candidateDb && await assertContained(session.root.real, candidateDb.path, session.provider, paths)
        .then(() => candidateDb, () => null);
      const wal = db ? await fileInfo(`${db.path}-wal`) : null;
      newestMs = Math.max(db?.mtimeMs ?? 0, wal?.mtimeMs ?? 0);
      data = await read(transcript, ["antigravity", db, wal], async (records) => {
        let generations = new Map<number, AntigravityGeneration>();
        if (db) {
          try {
            generations = await readAntigravityGenerations(db.path);
          } catch {
            // The transcript is usable without database enrichment.
          }
        }
        return parseAntigravity(records, id, generations);
      });
      const meta = !session.isShell || transcript ? session.antigravityStatus : undefined;
      if (meta) {
        data = {
          ...(data ?? empty()),
          steps: Math.max(data?.steps ?? 0, meta.steps),
          timeline: [...(data?.timeline ?? []), event("status_snapshot", meta.updatedAt, null, meta.state)],
        };
      }
    }
    if (data && (data.requests.length || data.timeline.length || data.quotas.length || data.context.window || data.context.model || data.toolTimeMs !== null)) {
      return { data, newestMs, antigravityTranscriptPath };
    }
    return { data: null, newestMs, antigravityTranscriptPath };
  }
}

function contextRole(role: string, model: string | null, row: Request | null, window: number | null, active: boolean, postTokens: number | null): ContextRoleSnapshot {
  const windowTokens = window ?? referenceContextWindow(model);
  const usedTokens = row ? totalInput(row.tokens) : postTokens;
  return {
    role, model, active, windowTokens, usedTokens, windowEstimated: window === null && windowTokens !== null,
    usedPercent: windowTokens && usedTokens !== null ? usedTokens / windowTokens * 100 : null,
    cacheReadTokens: row?.tokens.cacheRead ?? null, newInputTokens: row?.tokens.input ?? null, updatedAt: row?.timestamp ?? null,
  };
}

export function buildTelemetry(data: ParsedTelemetry, provider: ProviderId, state: SessionState, scannedAt: number): SessionContextStatus {
  const context = data.context;
  const main = contextRole("main", context.model, context.request, context.window, true, context.postTokens);
  const roles = new Map<string, Request>();
  for (const row of data.requests) {
    if (row.isError || row.role === "main" || row.role === "subagent" || totalInput(row.tokens) === null) continue;
    const id = JSON.stringify([row.role, row.model]);
    const prior = roles.get(id);
    if (!prior || timeOrder(row, prior) >= 0) roles.set(id, row);
  }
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
    if (output === null || !durationMs) continue;
    const tokensPerSec = output * 1_000 / durationMs;
    if (!Number.isFinite(tokensPerSec)) continue;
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
      roles: [...roles.values()].map((row) => contextRole(row.role, row.model, row, null, row === context.request, null)),
      latestModel: main.model, categoryBreakdownSupported: false,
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

async function parseAntigravity(read: ReadRecords, sessionId: string, generations: Map<number, AntigravityGeneration>): Promise<ParsedTelemetry> {
  const data = empty();
  const rows = new Map<string, { request: Request; step: number | null }>();
  const steps = new Set<number>();
  const turns = new Set<number | string>();
  await read((o, line) => {
    const step = count(o.step_index);
    const at = timestamp(o.created_at ?? o.timestamp);
    if (step !== null) steps.add(step);
    if (o.type === "USER_INPUT") {
      turns.add(step ?? at ?? line);
      data.timeline.push(event("started", at, null));
    }
    if (o.type !== "PLANNER_RESPONSE" || o.source !== "MODEL") {
      if (o.status === "ERROR") data.timeline.push(event("error", at, null, null, null, null, count(o.status_code)));
      return;
    }
    const rawModel = str(o.model) || null;
    const isError = o.status === "ERROR";
    if (!isError && o.status !== "DONE") return;
    const statusCode = count(o.status_code);
    const tokens = tokensFor("antigravity", o);
    const id = JSON.stringify([sessionId, step ?? line, at, rawModel, o.status, statusCode,
      tokens.input, tokens.cacheRead, tokens.cacheWrite, tokens.output, tokens.reasoning, tokens.total]);
    if (rows.has(id)) return;
    const role = str(o.role) || str(o.agent_role) || rawModel || "planner";
    rows.set(id, { request: request("antigravity", id, at, rawModel, tokens, { role, rawModel, isError, statusCode }), step });
  });
  const stepCounts = new Map<number, number>();
  for (const { step } of rows.values()) if (step !== null) stepCounts.set(step, (stepCounts.get(step) ?? 0) + 1);
  for (const { request: row, step } of rows.values()) {
    if (row.isError) {
      data.requests.push(row);
      data.timeline.push(event("error", row.timestamp, row.model, null, null, null, row.statusCode));
      continue;
    }
    // One steps row cannot establish which response to enrich when a step number was reused.
    const native = step !== null && stepCounts.get(step) === 1 ? generations.get(step) : undefined;
    const model = native?.model && !native.model.startsWith("native_model_") ? native.model : row.model ?? native?.model ?? null;
    const enriched = request("antigravity", row.id, row.timestamp, model, row.tokens, {
      role: row.role, rawModel: row.rawModel, generation: native, statusCode: row.statusCode, isError: false,
    });
    data.requests.push(enriched);
    data.timeline.push(event("turn_complete", row.timestamp, model, "generation", native?.durationMs, native?.ttftMs));
    if (native) data.timings.push({ timestamp: row.timestamp, model, output: row.tokens.output,
      durationMs: native.durationMs, ttftMs: native.ttftMs, granularity: "generation" });
    if (totalInput(row.tokens) !== null && (!data.context.request || timeOrder(enriched, data.context.request) >= 0)) {
      data.context = { request: enriched, model, window: null, postTokens: null };
    }
  }
  data.turns = turns.size || null;
  data.steps = steps.size || null;
  return data;
}

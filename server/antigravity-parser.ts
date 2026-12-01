import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { clip } from "../shared/format";
import { emptyTranscript, MAX_SEARCH_TEXT, type ParsedTranscript, type PreviewMessage } from "./parser";
import { SAFE_SEGMENT } from "./safety";
import { querySqliteReadOnly, querySqliteReadOnlyBatch } from "./sqlite";

/**
 * Reads Antigravity conversation metadata from `conversation_summaries.db` (including
 * `conversations_fts` user text, read-only via Node's built-in `node:sqlite`), merged with
 * `cache/conversation_metadata.json` and `history.jsonl`, and streams per-conversation logs
 * (`brain/<id>/.system_generated/logs/transcript.jsonl`).
 */

const MAX_PROMPT = 400;
const MAX_HISTORY_PROMPTS = 8;
const NAV_COMMANDS = new Set(["/resume", "/switch", "/exit", "/quit"]);

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function workspaceUriToPath(uri: string): string {
  if (!uri) return "";
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri.replace(/^file:\/\//, "");
    }
  }
  return uri;
}

/** Extracts the inner user prompt from Antigravity's `<USER_REQUEST>...</USER_REQUEST>` envelope. */
export function extractAntigravityUserText(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match) return match[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
}

export interface AntigravityMeta {
  title: string;
  preview: string;
  cwd: string;
  updatedAt: string | null;
  numSteps: number;
  projectId: string;
  agentName: string;
  parentConversationId: string;
  nestingDepth: number;
  groupId: string;
  internal: boolean;
  running: boolean;
  inSummariesDb?: boolean;
  nativeStatus?: { updatedAt: string | null; state: "running" | "idle" | "unknown" };
  ftsUserBody: string;
}

const SWARM_TOOLS = new Set(["post_message", "swarm_wait", "read_board", "swarm"]);
const BOARD_MESSAGE_TOOLS = new Set(["post_message", "send_message"]);

function unquoteToolArg(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      // Keep raw text when not valid JSON string literal.
    }
  }
  return trimmed;
}

interface ParsedSystemMessage {
  sender: string;
  body: string;
  isSwarm: boolean;
  isAssignment: boolean;
  isDelegation: boolean;
  hasEnvelope: boolean;
  agentRole: string;
}

const DELEGATION_PREFIX =
  /^(?:You have just started\b|You are a (?:subagent|worker|helper)\b|Subagent task\s*:|Delegated task\s*:|Your task\s*:|Task assignment\s*:|Assignment\s*:)/i;

/** Extracts parent sender, swarm worker role, and task brief from Antigravity `<SYSTEM_MESSAGE>` records. */
export function parseAntigravitySystemMessage(raw: string): ParsedSystemMessage | null {
  if (!raw) return null;
  const blockMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i.exec(raw);
  const hasEnvelope = Boolean(blockMatch);
  const inner = (blockMatch ? blockMatch[1] : raw).trim();
  if (!inner) return null;
  let isSwarm = /\[swarm\]|\[board\]/i.test(inner);
  const msgMatch = /\[Message\][^\n]*?\bsender=([^\s\]]+)[^\n]*?\bcontent=([\s\S]*)$/i.exec(inner);
  if (!msgMatch) {
    return isSwarm
      ? { sender: "system", body: "", isSwarm: true, isAssignment: false, isDelegation: false, hasEnvelope, agentRole: "" }
      : null;
  }
  const sender = msgMatch[1].trim();
  const rawBody = msgMatch[2].trim();
  if (/\[swarm\]|\[board\]/i.test(rawBody)) isSwarm = true;
  if (!sender || sender.toLowerCase() === "system" || !SAFE_SEGMENT.test(sender)) {
    return { sender: "system", body: "", isSwarm, isAssignment: false, isDelegation: false, hasEnvelope, agentRole: "" };
  }
  let agentRole = "";
  let body = rawBody;
  let isAssignment = false;
  const boardAssign = /^You have just started\.\s*Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([a-zA-Z0-9._-]+)\)\s*:\s*/i.exec(body);
  if (boardAssign) {
    agentRole = boardAssign[1];
    isSwarm = true;
    isAssignment = true;
    body = body.slice(boardAssign[0].length).trim();
  } else {
    const genericAssign = /^You have just started\.\s*Your assignment[^:\n]*:\s*/i.exec(body);
    if (genericAssign) {
      isSwarm = true;
      isAssignment = true;
      body = body.slice(genericAssign[0].length).trim();
    }
  }
  const isDelegation = isAssignment || DELEGATION_PREFIX.test(body);
  return { sender, body, isSwarm, isAssignment, isDelegation, hasEnvelope, agentRole };
}

function extractBoardReplyText(toolCalls: readonly unknown[]): { isSwarm: boolean; replies: string[]; invokeSubagents: number } {
  let isSwarm = false;
  let invokeSubagents = 0;
  const replies: string[] = [];
  for (const call of toolCalls) {
    const obj = object(call);
    const name = str(obj.name);
    if (name === "invoke_subagent") invokeSubagents += 1;
    if (SWARM_TOOLS.has(name)) isSwarm = true;
    if (BOARD_MESSAGE_TOOLS.has(name)) {
      const args = object(obj.args);
      const text = unquoteToolArg(args.text) || unquoteToolArg(args.message) || unquoteToolArg(args.content);
      if (text) replies.push(text);
    }
  }
  return { isSwarm, replies, invokeSubagents };
}

function safeNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Stable cross-file multiset key for an Antigravity model request (`PLANNER_RESPONSE` with
 * `source === "MODEL"` and `DONE` / `ERROR`), used strictly to verify one-to-one occurrence
 * coverage when comparing a damaged compact transcript against `transcript_full.jsonl`.
 * Includes `output_tokens` (while excluding optional cache/reasoning breakdowns) so distinct
 * reused-step responses (e.g. output=50 vs output=55) cannot be cross-covered by cache variants.
 * Telemetry itself reads a single authoritative transcript once (see `server/usage.test.ts`).
 */
export function antigravityModelRequestKey(o: Record<string, unknown>): string | null {
  if (str(o.type) !== "PLANNER_RESPONSE" || str(o.source) !== "MODEL") return null;
  const status = str(o.status);
  if (status !== "DONE" && status !== "ERROR") return null;
  const requestId = str(o.request_id) || str(o.generation_id) || null;
  const genRef = safeNonNegInt(o.generation_ref ?? o.gen_ref);
  const step = safeNonNegInt(o.step_index);
  const at = parseTimestamp(o.created_at ?? o.timestamp);
  const model = str(o.model) || null;
  const statusCode = safeNonNegInt(o.status_code);
  const outputTokens = safeNonNegInt(o.output_tokens);
  return JSON.stringify([requestId, genRef, step, at, model, status, statusCode, outputTokens]);
}

export interface NormalizedAntigravityTokens {
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
  total: number | null;
  cacheSplitKnown: boolean;
}

/** Shared Antigravity token normalization used by both transcript coverage parsing and Usage telemetry. */
export function normalizeAntigravityTokens(o: Record<string, unknown>): NormalizedAntigravityTokens {
  const input = safeNonNegInt(o.input_tokens);
  const output = safeNonNegInt(o.output_tokens);
  const reasoning = safeNonNegInt(o.reasoning_output_tokens ?? o.thinking_tokens);
  const cacheRead = safeNonNegInt(o.cache_read_input_tokens ?? o.cache_read_tokens ?? o.cached_input_tokens);
  const cacheWrite = safeNonNegInt(o.cache_creation_input_tokens ?? o.cache_write_input_tokens ?? o.cache_write_tokens);
  const cacheSplitKnown = input !== null && cacheRead !== null;
  const inputTotal = input !== null ? input + (cacheRead ?? 0) + (cacheWrite ?? 0) : null;
  const computedTotal = inputTotal !== null && output !== null ? safeNonNegInt(inputTotal + output) : null;
  const total = computedTotal ?? safeNonNegInt(o.total_tokens);
  return { input, cacheRead, cacheWrite, output, reasoning, total, cacheSplitKnown };
}

/**
 * Shared exact-frame identity for an Antigravity `PLANNER_RESPONSE` model record used by both
 * coverage parsing (`antigravity-parser.ts`) and authoritative Usage rows (`telemetry.ts`).
 * Falls back to `line` ONLY when both `step_index` and provider IDs (`request_id`/`generation_id`/`gen_ref`)
 * are absent, preserving exact-duplicate dedup and distinct reused-step output rows.
 */
export function antigravityExactModelRequestKey(
  o: Record<string, unknown>,
  line: number,
  sessionId?: string,
): string {
  const requestId = str(o.request_id) || str(o.generation_id) || null;
  const genRef = safeNonNegInt(o.generation_ref ?? o.gen_ref);
  const step = safeNonNegInt(o.step_index);
  const at = parseTimestamp(o.created_at ?? o.timestamp);
  const model = str(o.model) || null;
  const status = str(o.status);
  const statusCode = safeNonNegInt(o.status_code);
  const tokens = normalizeAntigravityTokens(o);
  const hasProviderId = requestId !== null || genRef !== null;
  const stepSlot = step ?? (hasProviderId ? null : line);
  if (sessionId !== undefined) {
    return hasProviderId
      ? JSON.stringify([
          sessionId,
          requestId,
          genRef,
          stepSlot,
          at,
          model,
          status,
          statusCode,
          tokens.input,
          tokens.cacheRead,
          tokens.cacheWrite,
          tokens.output,
          tokens.reasoning,
          tokens.total,
        ])
      : JSON.stringify([
          sessionId,
          stepSlot,
          at,
          model,
          status,
          statusCode,
          tokens.input,
          tokens.cacheRead,
          tokens.cacheWrite,
          tokens.output,
          tokens.reasoning,
          tokens.total,
        ]);
  }
  return JSON.stringify([
    requestId,
    genRef,
    stepSlot,
    at,
    model,
    status,
    statusCode,
    tokens.input,
    tokens.cacheRead,
    tokens.cacheWrite,
    tokens.output,
    tokens.reasoning,
    tokens.total,
  ]);
}

export interface AntigravityHistoryEntry {
  firstPrompt: string;
  lastPrompt: string;
  cwd: string;
  startedAt: string | null;
  endedAt: string | null;
  prompts: { text: string; timestamp: string | null }[];
}

export interface AntigravityMetadataResult {
  map: Map<string, AntigravityMeta>;
  summariesDbFailed: boolean;
}

function parseTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof raw !== "string") return null;
  if (!raw || raw.startsWith("0001-01-01")) return null;
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function parseWorkspaceUrisJson(raw: string): string {
  if (!raw) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const first = parsed.find((item): item is string => typeof item === "string" && item.length > 0);
      if (first) return workspaceUriToPath(first);
    }
  } catch {
    // Ignore malformed workspace URI JSON.
  }
  return "";
}

function isRunningStatus(status: string, notFullyIdle: unknown): boolean {
  if (notFullyIdle === 1 || notFullyIdle === true) return true;
  return /RUNNING|WAITING|ACTIVE/i.test(status);
}

function isPureNavCommand(text: string): boolean {
  const firstToken = text.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return NAV_COMMANDS.has(firstToken);
}

const MAX_CACHE_ENTRIES = 8;
const historyCache = new Map<string, { mtimeMs: number; size: number; value: Map<string, AntigravityHistoryEntry> }>();
const metadataJsonCache = new Map<string, { mtimeMs: number; size: number; conversations: Record<string, unknown> }>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/**
 * Streams `<rootReal>/history.jsonl` and aggregates per-conversation user inputs. This recovers
 * real conversations where the user sent a prompt (e.g. "hi") that failed before step 1 completed
 * (region/network/quota error), so `conversation_summaries.db` stayed at `step_count = 0`.
 */
export async function readAntigravityHistory(rootReal: string): Promise<Map<string, AntigravityHistoryEntry>> {
  const result = new Map<string, AntigravityHistoryEntry>();
  const path = join(rootReal, "history.jsonl");
  let mtimeMs = 0;
  let size = 0;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return result;
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch {
    historyCache.delete(path);
    return result;
  }

  const cached = historyCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.value;
  }

  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const raw of lines) {
      if (!raw.trim()) continue;
      let o: Record<string, unknown>;
      try {
        o = object(JSON.parse(raw));
      } catch {
        continue;
      }
      const conversationId = str(o.conversationId).trim();
      if (!conversationId || !SAFE_SEGMENT.test(conversationId)) continue;
      const display = str(o.display).trim();
      if (!display) continue;
      const cwd = str(o.workspace).trim();
      const ts = parseTimestamp(o.timestamp);
      const navOnly = isPureNavCommand(display);

      let entry = result.get(conversationId);
      if (!entry) {
        entry = { firstPrompt: "", lastPrompt: "", cwd: "", startedAt: null, endedAt: null, prompts: [] };
        result.set(conversationId, entry);
      }
      if (cwd && !entry.cwd) entry.cwd = cwd;
      if (ts) {
        if (!entry.startedAt || ts < entry.startedAt) entry.startedAt = ts;
        if (!entry.endedAt || ts > entry.endedAt) entry.endedAt = ts;
      }

      const clipped = clip(display, MAX_PROMPT);
      if (!navOnly) {
        if (!entry.firstPrompt || isPureNavCommand(entry.firstPrompt)) entry.firstPrompt = clipped;
        entry.lastPrompt = clipped;
      } else if (!entry.firstPrompt) {
        entry.firstPrompt = clipped;
        entry.lastPrompt = clipped;
      }

      if (entry.prompts.length < MAX_HISTORY_PROMPTS) {
        if (!navOnly || entry.prompts.length === 0) entry.prompts.push({ text: clipped, timestamp: ts });
      }
    }
  } catch {
    // Ignore read errors; history is supplemental.
  } finally {
    lines.close();
    stream.destroy();
  }
  setBounded(historyCache, path, { mtimeMs, size, value: result });
  return result;
}

async function readMetadataJsonCached(rootReal: string): Promise<Record<string, unknown> | null> {
  const path = join(rootReal, "cache", "conversation_metadata.json");
  let mtimeMs = 0;
  let size = 0;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return null;
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch {
    metadataJsonCache.delete(path);
    return null;
  }
  const cached = metadataJsonCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.conversations;
  }
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    const conversations = object(object(raw).conversations);
    setBounded(metadataJsonCache, path, { mtimeMs, size, conversations });
    return conversations;
  } catch {
    return null;
  }
}

async function readSummariesDb(rootReal: string): Promise<AntigravityMetadataResult> {
  const result = new Map<string, AntigravityMeta>();
  const dbPath = join(rootReal, "conversation_summaries.db");
  const ftsSql = "SELECT conversation_id, user_body FROM conversations_fts WHERE user_body IS NOT NULL AND user_body != ''";
  const parentsSql = "SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IS NOT NULL AND parent_id != ''";
  let { results, failed } = await querySqliteReadOnlyBatch(dbPath, [
    "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, project_id, agent_name, parent_conversation_id, nesting_depth, group_id FROM conversation_summaries",
    ftsSql,
    parentsSql,
  ]);
  if (failed) {
    ({ results, failed } = await querySqliteReadOnlyBatch(dbPath, [
      "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, project_id, agent_name FROM conversation_summaries",
      ftsSql,
      parentsSql,
    ]));
  }
  if (failed) {
    ({ results, failed } = await querySqliteReadOnlyBatch(dbPath, [
      "SELECT conversation_id, step_count, last_modified_time, status, not_fully_idle FROM conversation_summaries",
      ftsSql,
      parentsSql,
    ]));
  }
  const [rows, ftsRows, parentRows] = results;
  if (rows) {
    for (const row of rows) {
      const id = str(row.conversation_id);
      if (!id) continue;
      const status = str(row.status);
      const running = isRunningStatus(status, row.not_fully_idle);
      const parentId = str(row.parent_conversation_id).trim();
      const depth = typeof row.nesting_depth === "number" && Number.isInteger(row.nesting_depth) && row.nesting_depth >= 0 ? row.nesting_depth : 0;
      result.set(id, {
        title: str(row.title),
        preview: str(row.preview),
        cwd: parseWorkspaceUrisJson(str(row.workspace_uris)),
        updatedAt: parseTimestamp(str(row.last_modified_time)),
        numSteps: typeof row.step_count === "number" ? row.step_count : 0,
        projectId: str(row.project_id),
        agentName: str(row.agent_name).trim(),
        parentConversationId: SAFE_SEGMENT.test(parentId) ? parentId : "",
        nestingDepth: depth,
        groupId: str(row.group_id).trim(),
        internal: false,
        running,
        inSummariesDb: true,
        nativeStatus: {
          updatedAt: parseTimestamp(row.last_modified_time),
          state: running ? "running" : /(?:^|_)IDLE$/i.test(status) ? "idle" : "unknown",
        },
        ftsUserBody: "",
      });
    }
  }

  // Merge fallback conversation_parents edges when present.
  if (parentRows) {
    for (const row of parentRows) {
      const id = str(row.conversation_id).trim();
      const parentId = str(row.parent_id).trim();
      if (!id || !parentId || !SAFE_SEGMENT.test(parentId)) continue;
      const existing = result.get(id);
      if (existing) {
        if (!existing.parentConversationId) existing.parentConversationId = parentId;
        if (existing.nestingDepth === 0) existing.nestingDepth = 1;
      } else {
        result.set(id, {
          title: "",
          preview: "",
          cwd: "",
          updatedAt: null,
          numSteps: 0,
          projectId: "",
          agentName: "",
          parentConversationId: parentId,
          nestingDepth: 1,
          groupId: "",
          internal: false,
          running: false,
          inSummariesDb: true,
          ftsUserBody: "",
        });
      }
    }
  }

  // Pull FTS user prompt text when present so short sessions without transcript.jsonl keep real prompts.
  if (ftsRows) {
    for (const row of ftsRows) {
      const id = str(row.conversation_id);
      const body = str(row.user_body).trim();
      if (!id || !body) continue;
      const existing = result.get(id);
      if (existing) {
        if (!existing.ftsUserBody) existing.ftsUserBody = clip(body, MAX_PROMPT);
      } else {
        result.set(id, {
          title: "",
          preview: "",
          cwd: "",
          updatedAt: null,
          numSteps: 0,
          projectId: "",
          agentName: "",
          parentConversationId: "",
          nestingDepth: 0,
          groupId: "",
          internal: false,
          running: false,
          inSummariesDb: true,
          ftsUserBody: clip(body, MAX_PROMPT),
        });
      }
    }
  }

  return { map: result, summariesDbFailed: failed };
}

function applySubagentMetadata(
  result: Map<string, AntigravityMeta>,
  parentId: string,
  parentGroupId: string,
  rawSubagents: unknown,
): void {
  if (!SAFE_SEGMENT.test(parentId) || !rawSubagents) return;
  const attach = (childId: string, rawItem: Record<string, unknown>) => {
    const cleanId = childId.trim();
    if (!cleanId || cleanId === parentId || !SAFE_SEGMENT.test(cleanId)) return;
    const role = (str(rawItem.agent_name) || str(rawItem.AgentName) || str(rawItem.name) || str(rawItem.role)).trim();
    const title = (str(rawItem.title) || str(rawItem.Title)).trim();
    const groupId = (str(rawItem.group_id) || str(rawItem.GroupID) || parentGroupId).trim();
    // Keep only the worker's own recorded cwd (never copy parent's cwd; live ancestor inheritance happens in assembleCatalog()).
    const rawUris = rawItem.WorkspaceURIs ?? rawItem.workspace_uris;
    const ownUris = Array.isArray(rawUris) ? rawUris.filter((u): u is string => typeof u === "string") : [];
    const ownCwd = ownUris.length ? workspaceUriToPath(ownUris[0]) : str(rawItem.cwd).trim();
    const existing = result.get(cleanId);
    if (existing) {
      if (!existing.parentConversationId) existing.parentConversationId = parentId;
      if (existing.nestingDepth === 0) existing.nestingDepth = 1;
      if (!existing.agentName && role) existing.agentName = role;
      if (!existing.title && title) existing.title = title;
      if (!existing.cwd && ownCwd) existing.cwd = ownCwd;
      if (!existing.groupId && groupId) existing.groupId = groupId;
    } else {
      result.set(cleanId, {
        title,
        preview: "",
        cwd: ownCwd,
        updatedAt: parseTimestamp(rawItem.updated_at ?? rawItem.UpdatedAt ?? rawItem.last_modified_time),
        numSteps: typeof rawItem.num_steps === "number" ? rawItem.num_steps : typeof rawItem.NumSteps === "number" ? rawItem.NumSteps : 0,
        projectId: "",
        agentName: role,
        parentConversationId: parentId,
        nestingDepth: 1,
        groupId,
        internal: false,
        running: false,
        inSummariesDb: false,
        ftsUserBody: "",
      });
    }
  };
  if (Array.isArray(rawSubagents)) {
    for (const item of rawSubagents) {
      if (typeof item === "string") {
        attach(item, {});
        continue;
      }
      const obj = object(item);
      const childId = str(obj.conversation_id) || str(obj.conversationId) || str(obj.id) || str(obj.ID);
      if (childId) attach(childId, obj);
    }
  } else if (typeof rawSubagents === "object") {
    for (const [key, val] of Object.entries(rawSubagents as Record<string, unknown>)) {
      if (typeof val === "string") attach(key, { agent_name: val });
      else attach(key, object(val));
    }
  }
}

export async function readAntigravityMetadataDetailed(rootReal: string): Promise<AntigravityMetadataResult> {
  const [{ map: result, summariesDbFailed }, conversations] = await Promise.all([
    readSummariesDb(rootReal),
    readMetadataJsonCached(rootReal),
  ]);
  if (!conversations) return { map: result, summariesDbFailed };
  for (const [id, entry] of Object.entries(conversations)) {
    const entryObj = object(entry);
    const summary = object(entryObj.summary);
    const uris = Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs.filter((u): u is string => typeof u === "string") : [];
    const cwd = uris.length ? workspaceUriToPath(uris[0]) : "";
    const existing = result.get(id);
    const summaryParent = (str(summary.ParentConversationID) || str(summary.ParentID)).trim();
    const validSummaryParent = SAFE_SEGMENT.test(summaryParent) ? summaryParent : "";
    const summaryDepth = typeof summary.NestingDepth === "number" && Number.isInteger(summary.NestingDepth) && summary.NestingDepth >= 0 ? summary.NestingDepth : 0;
    const resolvedCwd = cwd || existing?.cwd || "";
    const resolvedGroupId = str(summary.GroupID).trim() || existing?.groupId || "";
    result.set(id, {
      title: str(summary.Title) || existing?.title || "",
      preview: str(summary.Preview) || existing?.preview || "",
      cwd: resolvedCwd,
      updatedAt: parseTimestamp(str(summary.UpdatedAt)) ?? existing?.updatedAt ?? parseTimestamp(str(entryObj.last_modified_time)) ?? null,
      numSteps: Math.max(typeof summary.NumSteps === "number" ? summary.NumSteps : 0, existing?.numSteps ?? 0),
      projectId: str(summary.ProjectID) || existing?.projectId || "",
      agentName: str(summary.AgentName).trim() || existing?.agentName || "",
      parentConversationId: validSummaryParent || existing?.parentConversationId || "",
      nestingDepth: Math.max(summaryDepth, existing?.nestingDepth ?? 0),
      groupId: resolvedGroupId,
      internal: Boolean(summary.Internal),
      running: existing?.running ?? false,
      inSummariesDb: existing?.inSummariesDb ?? false,
      nativeStatus: existing?.nativeStatus,
      ftsUserBody: existing?.ftsUserBody ?? "",
    });
    applySubagentMetadata(result, id, resolvedGroupId, entryObj.subagents ?? summary.Subagents ?? summary.subagents);
  }
  return { map: result, summariesDbFailed };
}

export async function readAntigravityMetadata(rootReal: string): Promise<Map<string, AntigravityMeta>> {
  return (await readAntigravityMetadataDetailed(rootReal)).map;
}

/** Fast read-only probe used only when summaries metadata is missing/failed for a non-shell DB file. */
export async function probeAntigravityDbSteps(dbPath: string): Promise<number> {
  const rows = await querySqliteReadOnly(dbPath, "SELECT COUNT(*) AS count FROM steps");
  const count = rows?.[0]?.count;
  return typeof count === "number" && Number.isFinite(count) ? count : 0;
}

/** Synthesizes user preview messages from `history.jsonl` / `conversations_fts` when `transcript.jsonl` is absent. */
export function fallbackAntigravityPreview(history?: AntigravityHistoryEntry, meta?: AntigravityMeta): PreviewMessage[] {
  if (history && history.prompts.length > 0) {
    return history.prompts.map((item) => ({ role: "user", text: item.text, timestamp: item.timestamp }));
  }
  const text = meta?.ftsUserBody || meta?.preview || "";
  if (text.trim()) {
    return [{ role: "user", text: clip(text.trim(), 600), timestamp: meta?.updatedAt ?? null }];
  }
  return [];
}

class SearchBuffer {
  private parts: string[] = [];
  private size = 0;
  add(text: string): void {
    if (!text || this.size >= MAX_SEARCH_TEXT) return;
    const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (!normalized) return;
    const piece = normalized.slice(0, MAX_SEARCH_TEXT - this.size);
    this.parts.push(piece);
    this.size += piece.length;
  }
  toString(): string {
    return this.parts.join("\n");
  }
}

export interface ParsedAntigravityTranscript {
  parsed: ParsedTranscript;
  subagentCount: number;
  /** Multiset (sorted, duplicates preserved) of cross-file identities for distinct model requests. */
  requestIds: string[];
  /** Multiset (sorted, duplicates preserved) of identities for non-model `status === "ERROR"` timeline records. */
  nonModelErrorIds: string[];
}

export class AntigravityTranscriptAccumulator {
  readonly result = emptyTranscript();
  private readonly models = new Set<string>();
  private readonly search = new SearchBuffer();
  private readonly seenExactModelRequests = new Set<string>();
  private readonly requestIdsMultiset: string[] = [];
  private readonly nonModelErrorIdsMultiset: string[] = [];
  private assignmentParentId = "";
  private initialSenderParentId = "";
  private inferredAgentRole = "";
  private isSwarm = false;
  private sawConversationalRecord = false;
  private delegatedUserMessages = 0;
  private delegatedFirstPrompt = "";
  private delegatedLastPrompt = "";
  private step0EnvelopeMessages = 0;
  private step0EnvelopeFirstPrompt = "";
  private step0EnvelopeLastPrompt = "";
  private boardReplyMessages = 0;
  private toolOnlyPlannerSteps = 0;
  subagentCount = 0;

  line(raw: string): void {
    if (!raw.trim()) return;
    this.result.lines += 1;
    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      record = parsed as Record<string, unknown>;
    } catch {
      this.result.badLines += 1;
      return;
    }
    this.record(record);
  }

  private bumpTime(ts: string): void {
    if (!ts || Number.isNaN(Date.parse(ts))) return;
    const r = this.result;
    if (!r.startedAt || ts < r.startedAt) r.startedAt = ts;
    if (!r.endedAt || ts > r.endedAt) r.endedAt = ts;
  }

  private record(o: Record<string, unknown>): void {
    const r = this.result;
    const type = str(o.type);
    const status = str(o.status);
    const source = str(o.source);
    this.bumpTime(str(o.created_at) || str(o.timestamp));
    const modelReqId = antigravityModelRequestKey(o);
    if (modelReqId) {
      // Deduplicate exact repeated frames (matching parseAntigravity) while keeping distinct reused-step
      // responses as separate multiset occurrences under their token-independent coverage key.
      const exactKey = antigravityExactModelRequestKey(o, this.result.lines);
      if (!this.seenExactModelRequests.has(exactKey)) {
        this.seenExactModelRequests.add(exactKey);
        this.requestIdsMultiset.push(modelReqId);
      }
    } else if (status === "ERROR" && !(type === "PLANNER_RESPONSE" && source === "MODEL")) {
      const step = safeNonNegInt(o.step_index);
      const at = parseTimestamp(o.created_at ?? o.timestamp);
      const statusCode = safeNonNegInt(o.status_code);
      this.nonModelErrorIdsMultiset.push(JSON.stringify([step, at, statusCode]));
    }

    if (type === "USER_INPUT") {
      this.sawConversationalRecord = true;
      const text = extractAntigravityUserText(str(o.content));
      if (!text) return;
      r.userMessages += 1;
      if (!r.firstPrompt) r.firstPrompt = clip(text, MAX_PROMPT);
      r.lastPrompt = clip(text, MAX_PROMPT);
      this.search.add(text);
      return;
    }

    if (type === "SYSTEM_MESSAGE") {
      const parsedSys = parseAntigravitySystemMessage(str(o.content));
      if (!parsedSys) return;
      if (parsedSys.isSwarm) this.isSwarm = true;
      const stepIdx = typeof o.step_index === "number" ? o.step_index : -1;
      const isStep0Envelope = !this.sawConversationalRecord && stepIdx === 0 && parsedSys.hasEnvelope;
      // Require recognized delegation/assignment phrasing before inferring a step-0 sender as parent,
      // so an ordinary reply in a truncated, titleless coordinator log never infers a reverse parent.
      const isInitialDelegation = isStep0Envelope && parsedSys.isDelegation;
      if (parsedSys.isAssignment && parsedSys.sender && parsedSys.sender !== "system" && !this.assignmentParentId) {
        this.assignmentParentId = parsedSys.sender;
      } else if (isInitialDelegation && parsedSys.sender && parsedSys.sender !== "system" && !this.initialSenderParentId) {
        this.initialSenderParentId = parsedSys.sender;
      }
      if (parsedSys.agentRole && !this.inferredAgentRole) {
        this.inferredAgentRole = parsedSys.agentRole;
      }
      if (parsedSys.body && (parsedSys.isAssignment || isInitialDelegation)) {
        this.delegatedUserMessages += 1;
        if (!this.delegatedFirstPrompt) this.delegatedFirstPrompt = clip(parsedSys.body, MAX_PROMPT);
        this.delegatedLastPrompt = clip(parsedSys.body, MAX_PROMPT);
        this.search.add(parsedSys.body);
      } else if (parsedSys.body && isStep0Envelope && parsedSys.sender !== "system") {
        // Defer applying plain step-0 envelope text until finish() verifies independent parent metadata.
        this.step0EnvelopeMessages += 1;
        if (!this.step0EnvelopeFirstPrompt) this.step0EnvelopeFirstPrompt = clip(parsedSys.body, MAX_PROMPT);
        this.step0EnvelopeLastPrompt = clip(parsedSys.body, MAX_PROMPT);
      }
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      this.sawConversationalRecord = true;
      const model = str(o.model);
      if (model) this.models.add(model);
      const toolCalls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      const extracted = extractBoardReplyText(toolCalls);
      this.subagentCount += extracted.invokeSubagents;
      if (extracted.isSwarm) this.isSwarm = true;
      for (const reply of extracted.replies) {
        this.boardReplyMessages += 1;
        this.search.add(reply);
      }
      const content = str(o.content).trim();
      if (content) {
        r.assistantMessages += 1;
        this.search.add(content);
      } else if (toolCalls.length > 0 || str(o.status) === "DONE") {
        this.toolOnlyPlannerSteps += 1;
      }
    }
  }

  finish(sessionId: string, meta?: AntigravityMeta, history?: AntigravityHistoryEntry): ParsedAntigravityTranscript {
    const r = this.result;
    r.sessionIds = [sessionId];
    r.models = [...this.models].sort();
    if (meta) {
      if (meta.title) r.aiTitle = meta.title;
      if (meta.cwd && !r.cwd) r.cwd = meta.cwd;
      if (meta.preview && !r.summary) r.summary = meta.preview;
      if (meta.ftsUserBody && !r.firstPrompt) r.firstPrompt = clip(meta.ftsUserBody, MAX_PROMPT);
      if (meta.updatedAt && (!r.endedAt || meta.updatedAt > r.endedAt)) r.endedAt = meta.updatedAt;
    }
    if (history) {
      if (history.firstPrompt && !r.firstPrompt) r.firstPrompt = history.firstPrompt;
      if (history.lastPrompt && !r.lastPrompt) r.lastPrompt = history.lastPrompt;
      if (history.cwd && !r.cwd) r.cwd = history.cwd;
      if (history.startedAt && (!r.startedAt || history.startedAt < r.startedAt)) r.startedAt = history.startedAt;
      if (history.endedAt && (!r.endedAt || history.endedAt > r.endedAt)) r.endedAt = history.endedAt;
    }

    const hadExplicitUserInput = r.userMessages > 0;
    const hasHistoryPrompts = Boolean(history && history.prompts.length > 0);
    const hasTopLevelMeta = Boolean(
      meta && (meta.title || meta.ftsUserBody) && !meta.agentName && !meta.parentConversationId && !meta.groupId,
    );
    const metaParent = meta?.parentConversationId && meta.parentConversationId !== sessionId ? meta.parentConversationId : "";
    const assignParent = this.assignmentParentId && this.assignmentParentId !== sessionId ? this.assignmentParentId : "";
    // Retain valid step-0 recognized delegation candidates even when a worker later delegates to grandchildren;
    // cycle checks and explicit contradictory metadata in assembleCatalog() reject reverse edges.
    const allowInitialFallback = !hadExplicitUserInput && !hasHistoryPrompts && !hasTopLevelMeta;
    const initialParent =
      allowInitialFallback && this.initialSenderParentId && this.initialSenderParentId !== sessionId ? this.initialSenderParentId : "";
    r.parentSessionId = metaParent || assignParent || initialParent;
    r.parentExplicit = Boolean(metaParent || assignParent);
    r.agentRole = meta?.agentName || this.inferredAgentRole || "";
    r.nestingDepth = Math.max(meta?.nestingDepth ?? 0, r.parentSessionId ? 1 : 0);
    const isSwarmChild = this.isSwarm || Boolean(meta?.groupId);
    r.relation = r.parentSessionId ? (isSwarmChild ? "swarm" : "subagent") : null;
    r.swarmId = meta?.groupId || (isSwarmChild && r.parentSessionId ? r.parentSessionId : "");

    // Swarm workers and subagents receive assignments via SYSTEM_MESSAGE and reply via post_message / tools.
    // Plain step-0 envelope prompts (without delegation phrasing) are only treated as prompts when independent
    // parent metadata confirmed this session is a child subagent.
    const effectiveDelegatedMessages =
      this.delegatedUserMessages > 0
        ? this.delegatedUserMessages
        : r.parentSessionId
          ? this.step0EnvelopeMessages
          : 0;
    const effectiveDelegatedFirst =
      this.delegatedFirstPrompt || (r.parentSessionId ? this.step0EnvelopeFirstPrompt : "");
    const effectiveDelegatedLast =
      this.delegatedLastPrompt || (r.parentSessionId ? this.step0EnvelopeLastPrompt : "");
    if (!hadExplicitUserInput && effectiveDelegatedMessages > 0) r.userMessages = effectiveDelegatedMessages;
    if (!r.firstPrompt && !hadExplicitUserInput && effectiveDelegatedFirst) r.firstPrompt = effectiveDelegatedFirst;
    if (!r.lastPrompt && !hadExplicitUserInput && effectiveDelegatedLast) r.lastPrompt = effectiveDelegatedLast;
    if (r.assistantMessages === 0) {
      if (this.boardReplyMessages > 0) r.assistantMessages = this.boardReplyMessages;
      else if (this.toolOnlyPlannerSteps > 0) r.assistantMessages = this.toolOnlyPlannerSteps;
    }

    this.search.add(
      [
        r.aiTitle,
        r.summary,
        r.firstPrompt,
        r.lastPrompt,
        r.agentRole,
        r.swarmId,
        meta?.ftsUserBody ?? "",
        ...(history?.prompts.map((item) => item.text) ?? []),
      ]
        .filter(Boolean)
        .join("\n"),
    );
    r.searchText = this.search.toString();
    return {
      parsed: r,
      subagentCount: this.subagentCount,
      requestIds: [...this.requestIdsMultiset].sort(),
      nonModelErrorIds: [...this.nonModelErrorIdsMultiset].sort(),
    };
  }
}

export async function parseAntigravityTranscript(
  path: string,
  sessionId: string,
  meta?: AntigravityMeta,
  history?: AntigravityHistoryEntry,
): Promise<ParsedAntigravityTranscript> {
  const accumulator = new AntigravityTranscriptAccumulator();
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) accumulator.line(line);
  } finally {
    lines.close();
    stream.destroy();
  }
  return accumulator.finish(sessionId, meta, history);
}

export function metadataOnlyTranscript(sessionId: string, meta?: AntigravityMeta, history?: AntigravityHistoryEntry): ParsedAntigravityTranscript {
  const accumulator = new AntigravityTranscriptAccumulator();
  return accumulator.finish(sessionId, meta, history);
}

export async function readAntigravityPreview(
  path: string,
  head = 4,
  tail = 4,
  max = 600,
  isChild = false,
): Promise<PreviewMessage[]> {
  const first: PreviewMessage[] = [];
  const last: PreviewMessage[] = [];
  const push = (message: PreviewMessage) => {
    if (first.length < head) first.push(message);
    else {
      last.push(message);
      if (last.length > tail) last.shift();
    }
  };
  let sawConversational = false;
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // Fast-skip large GENERIC tool-output lines before JSON.parse.
      if (!line.includes("USER_INPUT") && !line.includes("PLANNER_RESPONSE") && !line.includes("SYSTEM_MESSAGE")) continue;
      let o: Record<string, unknown>;
      try {
        o = object(JSON.parse(line));
      } catch {
        continue;
      }
      const type = str(o.type);
      const ts = str(o.created_at) || str(o.timestamp) || null;
      if (type === "USER_INPUT") {
        sawConversational = true;
        const text = extractAntigravityUserText(str(o.content));
        if (text) push({ role: "user", text: clip(text, max), timestamp: ts });
      } else if (type === "SYSTEM_MESSAGE") {
        const parsedSys = parseAntigravitySystemMessage(str(o.content));
        const stepIdx = typeof o.step_index === "number" ? o.step_index : -1;
        const isInitialDelegation =
          !sawConversational &&
          stepIdx === 0 &&
          Boolean(parsedSys?.hasEnvelope) &&
          (Boolean(parsedSys?.isDelegation) || isChild);
        if (parsedSys && parsedSys.sender !== "system" && parsedSys.body && (parsedSys.isAssignment || isInitialDelegation)) {
          push({ role: "user", text: clip(parsedSys.body, max), timestamp: ts });
        }
      } else if (type === "PLANNER_RESPONSE") {
        sawConversational = true;
        const text = str(o.content).trim();
        if (text) {
          push({ role: "assistant", text: clip(text, max), timestamp: ts });
        } else if (Array.isArray(o.tool_calls)) {
          const { replies } = extractBoardReplyText(o.tool_calls);
          for (const reply of replies) {
            push({ role: "assistant", text: clip(reply, max), timestamp: ts });
          }
        }
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return [...first, ...last];
}

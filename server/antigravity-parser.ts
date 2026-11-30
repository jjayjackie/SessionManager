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
  internal: boolean;
  running: boolean;
  inSummariesDb?: boolean;
  nativeStatus?: { updatedAt: string | null; state: "running" | "idle" | "unknown" };
  ftsUserBody: string;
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
  let { results, failed } = await querySqliteReadOnlyBatch(dbPath, [
    "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, project_id, agent_name FROM conversation_summaries",
    ftsSql,
  ]);
  if (failed) {
    ({ results, failed } = await querySqliteReadOnlyBatch(dbPath, [
      "SELECT conversation_id, step_count, last_modified_time, status, not_fully_idle FROM conversation_summaries",
      ftsSql,
    ]));
  }
  const [rows, ftsRows] = results;
  if (rows) {
    for (const row of rows) {
      const id = str(row.conversation_id);
      if (!id) continue;
      const status = str(row.status);
      const running = isRunningStatus(status, row.not_fully_idle);
      result.set(id, {
        title: str(row.title),
        preview: str(row.preview),
        cwd: parseWorkspaceUrisJson(str(row.workspace_uris)),
        updatedAt: parseTimestamp(str(row.last_modified_time)),
        numSteps: typeof row.step_count === "number" ? row.step_count : 0,
        projectId: str(row.project_id),
        agentName: str(row.agent_name),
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

export async function readAntigravityMetadataDetailed(rootReal: string): Promise<AntigravityMetadataResult> {
  const [{ map: result, summariesDbFailed }, conversations] = await Promise.all([
    readSummariesDb(rootReal),
    readMetadataJsonCached(rootReal),
  ]);
  if (!conversations) return { map: result, summariesDbFailed };
  for (const [id, entry] of Object.entries(conversations)) {
    const summary = object(object(entry).summary);
    const uris = Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs.filter((u): u is string => typeof u === "string") : [];
    const cwd = uris.length ? workspaceUriToPath(uris[0]) : "";
    const existing = result.get(id);
    result.set(id, {
      title: str(summary.Title) || existing?.title || "",
      preview: str(summary.Preview) || existing?.preview || "",
      cwd: cwd || existing?.cwd || "",
      updatedAt: parseTimestamp(str(summary.UpdatedAt)) ?? existing?.updatedAt ?? null,
      numSteps: Math.max(typeof summary.NumSteps === "number" ? summary.NumSteps : 0, existing?.numSteps ?? 0),
      projectId: str(summary.ProjectID) || existing?.projectId || "",
      agentName: str(summary.AgentName) || existing?.agentName || "",
      internal: Boolean(summary.Internal),
      running: existing?.running ?? false,
      inSummariesDb: existing?.inSummariesDb ?? false,
      nativeStatus: existing?.nativeStatus,
      ftsUserBody: existing?.ftsUserBody ?? "",
    });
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
}

export class AntigravityTranscriptAccumulator {
  readonly result = emptyTranscript();
  private readonly models = new Set<string>();
  private readonly search = new SearchBuffer();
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
    this.bumpTime(str(o.created_at) || str(o.timestamp));

    if (type === "USER_INPUT") {
      const text = extractAntigravityUserText(str(o.content));
      if (!text) return;
      r.userMessages += 1;
      if (!r.firstPrompt) r.firstPrompt = clip(text, MAX_PROMPT);
      r.lastPrompt = clip(text, MAX_PROMPT);
      this.search.add(text);
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      const model = str(o.model);
      if (model) this.models.add(model);
      const toolCalls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      for (const call of toolCalls) {
        const name = str(object(call).name);
        if (name === "invoke_subagent") this.subagentCount += 1;
      }
      const content = str(o.content).trim();
      if (content) {
        r.assistantMessages += 1;
        this.search.add(content);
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
    this.search.add(
      [
        r.aiTitle,
        r.summary,
        r.firstPrompt,
        r.lastPrompt,
        meta?.ftsUserBody ?? "",
        ...(history?.prompts.map((item) => item.text) ?? []),
      ]
        .filter(Boolean)
        .join("\n"),
    );
    r.searchText = this.search.toString();
    return { parsed: r, subagentCount: this.subagentCount };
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

export async function readAntigravityPreview(path: string, head = 4, tail = 4, max = 600): Promise<PreviewMessage[]> {
  const first: PreviewMessage[] = [];
  const last: PreviewMessage[] = [];
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // Fast-skip large GENERIC tool-output lines before JSON.parse.
      if (!line.includes("USER_INPUT") && !line.includes("PLANNER_RESPONSE")) continue;
      let o: Record<string, unknown>;
      try {
        o = object(JSON.parse(line));
      } catch {
        continue;
      }
      const type = str(o.type);
      const ts = str(o.created_at) || str(o.timestamp) || null;
      let role: PreviewMessage["role"] | null = null;
      let text = "";
      if (type === "USER_INPUT") {
        role = "user";
        text = extractAntigravityUserText(str(o.content));
      } else if (type === "PLANNER_RESPONSE") {
        role = "assistant";
        text = str(o.content).trim();
      }
      if (!role || !text) continue;
      const message: PreviewMessage = { role, text: clip(text, max), timestamp: ts };
      if (first.length < head) first.push(message);
      else {
        last.push(message);
        if (last.length > tail) last.shift();
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return [...first, ...last];
}

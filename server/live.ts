import { constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import type { ProviderId } from "../shared/schema";
import { mapConcurrent, SAFE_SEGMENT } from "./safety";
import { querySqliteReadOnly } from "./sqlite";

/**
 * Which sessions are in use. A session is protected from deletion when any of these hold:
 * - Claude Code: `<root>/sessions/<pid>.json` names it and the process is alive;
 * - Antigravity: `conversations/<id>.db-wal` or `.db-shm` exists, OR `conversation_summaries.db`
 *   marks the conversation running / not_fully_idle;
 * - Codex: its rollout or `thread-writer-locks/<id>.lock` was written within `recentMs`;
 * - Any provider: its session files were written within `recentMs`, or a Paseo agent bound to it
 *   last reported a running or initializing status.
 */

export type AliveCheck = (pid: number) => boolean;

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

function parseSummaryTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n : n * 1000) : null;
  }
  const parsed = Date.parse(trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Session IDs owned by live native processes under one provider directory. */
export async function liveSessionIds(rootPath: string, provider: ProviderId = "claude", alive: AliveCheck = processAlive): Promise<Set<string>> {
  const result = new Set<string>();
  if (provider === "claude") {
    let names: string[];
    try {
      names = (await readdir(join(rootPath, "sessions"))).filter((name) => /^\d+\.json$/.test(name));
    } catch {
      return result;
    }
    const ids = await mapConcurrent(names, 16, async (name) => {
      const record = object(await readJson(join(rootPath, "sessions", name)));
      const sessionId = record.sessionId;
      const pid = typeof record.pid === "number" ? record.pid : Number(name.slice(0, -5));
      return typeof sessionId === "string" && sessionId && alive(pid) ? sessionId : null;
    });
    for (const id of ids) if (id) result.add(id);
    return result;
  }

  if (provider === "antigravity") {
    const dbPath = join(rootPath, "conversation_summaries.db");
    const [convNames, rowsWithTime] = await Promise.all([
      readdir(join(rootPath, "conversations")).catch(() => [] as string[]),
      querySqliteReadOnly(
        dbPath,
        "SELECT conversation_id, status, not_fully_idle, last_modified_time FROM conversation_summaries WHERE not_fully_idle = 1 OR status LIKE '%RUNNING%' OR status LIKE '%WAITING%'",
      ),
    ]);
    // Fall back to legacy summary tables that omit `last_modified_time`.
    const rows =
      rowsWithTime ??
      (await querySqliteReadOnly(
        dbPath,
        "SELECT conversation_id, status, not_fully_idle FROM conversation_summaries WHERE not_fully_idle = 1 OR status LIKE '%RUNNING%' OR status LIKE '%WAITING%'",
      ));
    const walLive = new Set<string>();
    for (const name of convNames) {
      const match = /^(.+)\.db-(?:wal|shm)$/.exec(name);
      if (match) {
        walLive.add(match[1]);
        result.add(match[1]);
      }
    }
    if (rows) {
      const staleCutoff = Date.now() - 10 * 60_000;
      for (const row of rows) {
        if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
        if (walLive.has(row.conversation_id)) {
          result.add(row.conversation_id);
          continue;
        }
        const parsedMs = parseSummaryTimestampMs(row.last_modified_time);
        if (parsedMs !== null && parsedMs < staleCutoff) continue;
        result.add(row.conversation_id);
      }
    }
    return result;
  }

  // Codex relies on advisory flock files (`thread-writer-locks/*.lock`) that persist after exit,
  // so liveness is checked via recent mtime + Paseo running agents rather than stale lock presence.
  return result;
}

/** Newest lock mtime for Codex `thread-writer-locks/<id>.lock` if present. */
export async function codexLockMtime(rootPath: string, sessionId: string): Promise<number> {
  try {
    const info = await lstat(join(rootPath, "thread-writer-locks", `${sessionId}.lock`));
    return info.isFile() ? info.mtimeMs : 0;
  } catch {
    return 0;
  }
}

export interface PaseoAgent {
  agentId: string;
  provider: string;
  title: string;
  archived: boolean;
  status: string;
  createdAt: string;
  sessionId?: string;
  cwd?: string;
}

export interface PaseoAgentRecord {
  agentId: string;
  provider: string;
  sessionId: string;
  cwd: string;
  title: string;
  archived: boolean;
  status: string;
  createdAt: string;
}

export interface ProviderProfileEntry {
  extends?: string | null;
  envKeys?: readonly string[];
}

const MAX_AGENT_JSON_BYTES = 512 * 1024;

/**
 * Unwraps Antigravity plugin persistence envelopes (`plugin:{"version":1,"data":{"sessionId":"..."}}`)
 * to obtain the native conversation/session ID. Returns trimmed string or `""` when absent.
 */
export function unwrapNativeSessionId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("plugin:")) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice("plugin:".length));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const data = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
          ? (rec.data as Record<string, unknown>)
          : null;
        const unwrapped =
          (typeof data?.sessionId === "string" && data.sessionId.trim()) ||
          (typeof rec.sessionId === "string" && rec.sessionId.trim()) ||
          "";
        if (unwrapped) return unwrapped;
      }
    } catch {
      // Keep raw string when the suffix is not valid JSON.
    }
  }
  return trimmed;
}

function matchDirectProvider(name: string): ProviderId | null {
  switch (name.trim().toLowerCase()) {
    case "claude":
    case "claude-code":
    case "claudecode":
      return "claude";
    case "codex":
    case "openai-codex":
      return "codex";
    case "antigravity":
    case "agy":
    case "gemini":
      return "antigravity";
    default:
      return null;
  }
}

function providerFromEnvKeys(keys: readonly string[] | undefined): ProviderId | null {
  if (!keys?.length) return null;
  for (const key of keys) {
    if (key === "CLAUDE_CONFIG_DIR") return "claude";
    if (key === "CODEX_HOME") return "codex";
    if (key === "ANTIGRAVITY_DATA_DIR" || key === "ANTIGRAVITY_CLI_DIR") return "antigravity";
  }
  return null;
}

function providerFromSubstring(name: string): ProviderId | null {
  const lower = name.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("antigravity") || /(?:^|[-_./])agy(?:$|[-_./])/.test(lower)) return "antigravity";
  if (lower.includes("claude")) return "claude";
  if (lower.includes("codex")) return "codex";
  return null;
}

/**
 * Extracts only `extends` and directory env key names from Paseo daemon config (`config.providers`
 * or `config.agents.providers`). Secret env values are never retained.
 */
export function extractProviderProfiles(rawConfig: unknown): Record<string, ProviderProfileEntry> {
  const result: Record<string, ProviderProfileEntry> = {};
  const root = object(rawConfig);
  const sources = [object(root.providers), object(object(root.agents).providers)];
  for (const map of sources) {
    for (const [name, entry] of Object.entries(map)) {
      const rec = object(entry);
      const ext = typeof rec.extends === "string" && rec.extends.trim() ? rec.extends.trim() : null;
      const envObj = object(rec.env);
      const envKeys = Object.keys(envObj).filter(
        (key) =>
          key === "CLAUDE_CONFIG_DIR" ||
          key === "CODEX_HOME" ||
          key === "ANTIGRAVITY_DATA_DIR" ||
          key === "ANTIGRAVITY_CLI_DIR",
      );
      if (ext || envKeys.length > 0 || !result[name]) {
        result[name] = {
          extends: ext ?? result[name]?.extends ?? null,
          envKeys: envKeys.length > 0 ? envKeys : result[name]?.envKeys,
        };
      }
    }
  }
  return result;
}

/** Reads provider profile `extends` and directory env keys from `<paseoHome>/config.json`. */
export async function readPaseoProviderProfiles(paseoHomePath: string): Promise<Record<string, ProviderProfileEntry>> {
  const raw = await readJsonNoFollow(join(paseoHomePath, "config.json"), MAX_AGENT_JSON_BYTES);
  return extractProviderProfiles(raw);
}

/**
 * Resolves a Paseo provider or custom profile name (e.g. `codex-config-guard`,
 * `claude-config-guard`, `antigravity-config-guard`) to `"claude" | "codex" | "antigravity"`.
 * Order: direct match -> `extends` chain & env-key hints -> substring hints -> null.
 */
export function resolveCanonicalProvider(
  rawProvider: string | null | undefined,
  profiles?: Readonly<Record<string, ProviderProfileEntry>> | null,
): ProviderId | null {
  const initial = typeof rawProvider === "string" ? rawProvider.trim() : "";
  if (!initial) return null;
  const direct = matchDirectProvider(initial);
  if (direct) return direct;

  const visitedNames: string[] = [];
  if (profiles) {
    const seen = new Set<string>();
    let current: string | null = initial;
    for (let hops = 0; current && hops < 8; hops += 1) {
      const key = current.toLowerCase();
      if (seen.has(key)) break;
      seen.add(key);
      visitedNames.push(current);
      const exactHit = matchDirectProvider(current);
      if (exactHit) return exactHit;
      const profile: ProviderProfileEntry | undefined = profiles[current] ?? profiles[key];
      const byEnv = providerFromEnvKeys(profile?.envKeys);
      if (byEnv) return byEnv;
      current = typeof profile?.extends === "string" && profile.extends.trim() ? profile.extends.trim() : null;
    }
  } else {
    visitedNames.push(initial);
  }

  for (const name of visitedNames) {
    const hinted = providerFromSubstring(name);
    if (hinted) return hinted;
  }
  return null;
}

async function readJsonNoFollow(path: string, maxBytes = MAX_AGENT_JSON_BYTES): Promise<unknown> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const raw = await handle.readFile({ encoding: "utf8" });
    return JSON.parse(raw);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface CachedAgentFile {
  mtimeMs: number;
  size: number;
  parsed: PaseoAgentRecord | null;
}

const MAX_AGENT_FILE_CACHE = 4096;
const paseoAgentFileCache = new Map<string, CachedAgentFile>();

function parseAgentRecord(raw: unknown): PaseoAgentRecord | null {
  const a = object(raw);
  const p = object(a.persistence);
  const r = object(a.runtimeInfo);
  const agentId = typeof a.id === "string" ? a.id.trim() : "";
  if (!agentId) return null;
  const sessionId =
    unwrapNativeSessionId(p.sessionId) ||
    unwrapNativeSessionId(p.nativeHandle) ||
    unwrapNativeSessionId(r.sessionId);
  const provider =
    (typeof a.provider === "string" && a.provider.trim()) ||
    (typeof p.provider === "string" && p.provider.trim()) ||
    (typeof r.provider === "string" && r.provider.trim()) ||
    "";
  return {
    agentId,
    provider,
    sessionId,
    cwd: typeof a.cwd === "string" ? a.cwd : "",
    title: typeof a.title === "string" ? a.title.slice(0, 200) : "",
    archived: Boolean(a.archivedAt),
    status: typeof a.lastStatus === "string" ? a.lastStatus : "unknown",
    createdAt: typeof a.createdAt === "string" ? a.createdAt : "",
  };
}

async function readCachedAgentFile(fullPath: string): Promise<PaseoAgentRecord | null> {
  let mtimeMs = 0;
  let size = 0;
  try {
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch {
    paseoAgentFileCache.delete(fullPath);
    return null;
  }
  const cached = paseoAgentFileCache.get(fullPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.parsed;
  }
  const parsed = parseAgentRecord(await readJsonNoFollow(fullPath, MAX_AGENT_JSON_BYTES));
  if (paseoAgentFileCache.size >= MAX_AGENT_FILE_CACHE) {
    const oldest = paseoAgentFileCache.keys().next().value;
    if (oldest !== undefined) paseoAgentFileCache.delete(oldest);
  }
  paseoAgentFileCache.set(fullPath, { mtimeMs, size, parsed });
  return parsed;
}

/**
 * Direct O(dirs) lookup for a single Paseo agent record by `agentId` without parsing unrelated
 * agent JSON files. Only allowlisted fields are retained; `persistence.metadata` is never read.
 */
export async function paseoAgentById(paseoHomePath: string, agentId: string): Promise<PaseoAgentRecord | null> {
  const id = agentId.trim();
  if (!id || !SAFE_SEGMENT.test(id)) return null;
  const base = join(paseoHomePath, "agents");
  let directories: string[];
  try {
    directories = await readdir(base);
  } catch {
    return null;
  }
  const fileName = `${id}.json`;
  for (const directory of directories) {
    if (!SAFE_SEGMENT.test(directory)) continue;
    const candidate = join(base, directory, fileName);
    const record = await readCachedAgentFile(candidate);
    if (record && record.agentId === id) return record;
  }
  return null;
}

/**
 * Paseo agent records keyed by unwrapped provider session ID. Only an allowlist of fields is read;
 * the `persistence.metadata` object may contain credentials and is never retained.
 */
export async function paseoAgents(paseoHomePath: string): Promise<Map<string, PaseoAgent>> {
  const result = new Map<string, PaseoAgent>();
  const base = join(paseoHomePath, "agents");
  let directories: string[];
  try {
    directories = await readdir(base);
  } catch {
    return result;
  }
  const filePaths: string[] = [];
  const dirLists = await Promise.all(
    directories.map(async (directory) => {
      try {
        const files = await readdir(join(base, directory));
        return files.filter((file) => file.endsWith(".json")).map((file) => join(base, directory, file));
      } catch {
        return [] as string[];
      }
    }),
  );
  for (const list of dirLists) filePaths.push(...list);

  const seenPaths = new Set(filePaths);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  for (const cachedPath of paseoAgentFileCache.keys()) {
    if (cachedPath.startsWith(prefix) && !seenPaths.has(cachedPath)) {
      paseoAgentFileCache.delete(cachedPath);
    }
  }

  const parsedEntries = await mapConcurrent(filePaths, 24, readCachedAgentFile);

  for (const record of parsedEntries) {
    if (!record || !record.sessionId) continue;
    const agent: PaseoAgent = {
      agentId: record.agentId,
      provider: record.provider,
      title: record.title,
      archived: record.archived,
      status: record.status,
      createdAt: record.createdAt,
      sessionId: record.sessionId,
      cwd: record.cwd,
    };
    const previous = result.get(record.sessionId);
    // Several records can resume one provider session; prefer the live, then the newest one.
    if (!previous || (previous.archived && !agent.archived) || (previous.archived === agent.archived && agent.createdAt > previous.createdAt)) {
      result.set(record.sessionId, agent);
    }
  }
  return result;
}

export function paseoAgentRunning(agent: PaseoAgent | undefined): boolean {
  return Boolean(agent && !agent.archived && (agent.status === "running" || agent.status === "initializing"));
}

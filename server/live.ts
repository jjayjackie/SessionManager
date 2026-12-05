import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { dirname, join, sep, win32 } from "node:path";
import type { ProviderId } from "../shared/schema";
import { mapConcurrent, sameBigIntStat, SAFE_SEGMENT } from "./safety";
import { querySqliteReadOnly, querySqliteReadOnlyResult, statSqliteReadState, statSqliteSidecar } from "./sqlite";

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

function fsErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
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

  // Codex removes `thread-writer-locks/<id>.lock` on clean exit and holds an OS flock without
  // updating mtime while running. `liveSessionIds` stays empty so `list()`/`detail()` keep
  // fresh locks marked `"recent"`, while `codexLockSessionIds` / `codexLockExists` protect any
  // lock-holding thread during deletion regardless of mtime.
  return result;
}

/** Newest lock mtime for Codex `thread-writer-locks/<id>.lock` if present. */
export async function codexLockMtime(rootPath: string, sessionId: string): Promise<number> {
  if (!SAFE_SEGMENT.test(sessionId)) return 0;
  try {
    const info = await lstat(join(rootPath, "thread-writer-locks", `${sessionId}.lock`));
    return !info.isSymbolicLink() && info.isFile() ? info.mtimeMs : 0;
  } catch {
    return 0;
  }
}

/**
 * True when Codex `thread-writer-locks/<id>.lock` exists as a regular non-symlink file,
 * or when a non-`ENOENT`/`ENOTDIR` filesystem error (`EACCES`/`EPERM`/`EIO`) prevents confirming absence.
 */
export async function codexLockExists(rootPath: string, sessionId: string): Promise<boolean> {
  if (!SAFE_SEGMENT.test(sessionId)) return false;
  try {
    const info = await lstat(join(rootPath, "thread-writer-locks", `${sessionId}.lock`));
    return !info.isSymbolicLink() && info.isFile();
  } catch (error) {
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    // Fail closed on non-ENOENT filesystem errors so active writer locks are never bypassed!
    return true;
  }
}

/**
 * Scans `thread-writer-locks/` once per Codex root for all regular non-symlink `.lock` session IDs.
 * Returns `null` on non-`ENOENT`/`ENOTDIR` filesystem errors so callers fail closed via `codexLockExists`.
 */
export async function codexLockSessionIds(rootPath: string): Promise<Set<string> | null> {
  const result = new Set<string>();
  const lockDir = join(rootPath, "thread-writer-locks");
  let names: string[];
  try {
    const dirInfo = await lstat(lockDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return result;
    names = await readdir(lockDir);
  } catch (error) {
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return result;
    return null;
  }
  let indeterminate = false;
  const ids = await mapConcurrent(names, 24, async (name) => {
    if (!name.endsWith(".lock")) return null;
    const sessionId = name.slice(0, -5);
    if (!SAFE_SEGMENT.test(sessionId)) return null;
    try {
      const info = await lstat(join(lockDir, name));
      return !info.isSymbolicLink() && info.isFile() ? sessionId : null;
    } catch (error) {
      const code = fsErrorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") indeterminate = true;
      return null;
    }
  });
  if (indeterminate) return null;
  for (const id of ids) if (id) result.add(id);
  return result;
}

async function statAntigravityPresenceLock(
  rootPath: string,
  sessionId: string,
): Promise<{ status: "present"; mtimeMs: number } | { status: "absent" } | { status: "error" }> {
  if (!SAFE_SEGMENT.test(sessionId)) return { status: "absent" };
  try {
    const info = await lstat(join(rootPath, "presence", `${sessionId}.lock`));
    return !info.isSymbolicLink() && info.isFile() ? { status: "present", mtimeMs: info.mtimeMs } : { status: "absent" };
  } catch (error) {
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return { status: "error" };
  }
}

/** Newest lock mtime for Antigravity `presence/<id>.lock` if present. */
export async function antigravityPresenceLockMtime(rootPath: string, sessionId: string): Promise<number> {
  const res = await statAntigravityPresenceLock(rootPath, sessionId);
  return res.status === "present" ? res.mtimeMs : 0;
}

async function readAntigravitySummaryRows(dbPath: string, sessionId?: string) {
  const filter = sessionId === undefined ? "" : " WHERE conversation_id = ? LIMIT 1";
  const params = sessionId === undefined ? undefined : [sessionId];
  const strict = { allowImmutableFallback: false };
  const withTime = await querySqliteReadOnlyResult(
    dbPath,
    `SELECT conversation_id, status, not_fully_idle, last_modified_time FROM conversation_summaries${filter}`,
    params,
    strict,
  );
  if (!withTime.failed) return withTime;
  return querySqliteReadOnlyResult(
    dbPath,
    `SELECT conversation_id, status, not_fully_idle FROM conversation_summaries${filter}`,
    params,
    strict,
  );
}

type AntigravitySummary = { row?: Record<string, unknown>; failed: boolean };

async function readAntigravitySummary(dbPath: string, sessionId: string): Promise<AntigravitySummary> {
  const result = await readAntigravitySummaryRows(dbPath, sessionId);
  return { row: result.rows?.[0], failed: result.failed };
}

/** Checks per-session sidecars and presence on every call, alongside summary status. */
export async function isAntigravitySessionLive(
  rootPath: string,
  sessionId: string,
  nowMs = Date.now(),
  recentMs = 0,
  readSummary = readAntigravitySummary,
): Promise<"running" | "recent" | null> {
  if (!SAFE_SEGMENT.test(sessionId)) return null;
  const [wal, shm, presenceLock, summary] = await Promise.all([
    statSqliteSidecar(join(rootPath, "conversations", `${sessionId}.db-wal`)),
    statSqliteSidecar(join(rootPath, "conversations", `${sessionId}.db-shm`)),
    statAntigravityPresenceLock(rootPath, sessionId),
    readSummary(join(rootPath, "conversation_summaries.db"), sessionId),
  ]);
  if (wal !== "absent" || shm !== "absent" || presenceLock.status === "error" || summary.failed) return "running";
  const { row } = summary;
  if (row) {
    const statusStr = typeof row.status === "string" ? row.status.toUpperCase() : "";
    const active = row.not_fully_idle === 1 || statusStr.includes("RUNNING") || statusStr.includes("WAITING");
    if (active) {
      const parsedMs = parseSummaryTimestampMs(row.last_modified_time);
      const staleCutoff = nowMs - 10 * 60_000;
      if (parsedMs === null || parsedMs >= staleCutoff) return "running";
    }
  }
  const presenceLockMs = presenceLock.status === "present" ? presenceLock.mtimeMs : 0;
  if (presenceLockMs > 0 && recentMs > 0 && nowMs - presenceLockMs < recentMs) {
    return "recent";
  }
  return null;
}

/** Reuses successful summary reads for unchanged, sidecar-free databases within one batch. */
export function createAntigravityLiveChecker() {
  const cache = new Map<string, {
    info: BigIntStats;
    rows: Promise<Map<string, Record<string, unknown>> | null>;
  }>();
  const readSummary = async (dbPath: string, sessionId: string): Promise<AntigravitySummary> => {
    const { file, wal, shm } = await statSqliteReadState(dbPath);
    if (wal === "error" || shm === "error" || file === "error" || (wal === "present" && shm === "absent")) {
      cache.delete(dbPath);
      return { failed: true };
    }
    if (typeof file !== "string" && wal === "absent" && shm === "absent") {
      let entry = cache.get(dbPath);
      if (!entry || !sameBigIntStat(entry.info, file)) {
        const rows = (async () => {
          const result = await readAntigravitySummaryRows(dbPath);
          if (!result.rows) return null;
          const after = await statSqliteReadState(dbPath);
          if (after.wal !== "absent" || after.shm !== "absent" || typeof after.file === "string" ||
              !sameBigIntStat(file, after.file)) return null;
          const byId = new Map<string, Record<string, unknown>>();
          for (const row of result.rows) {
            const id = row.conversation_id;
            if (typeof id === "string" && !byId.has(id)) byId.set(id, row);
          }
          return byId;
        })();
        entry = { info: file, rows };
        cache.set(dbPath, entry);
      }
      const rows = await entry.rows;
      if (rows) return { row: rows.get(sessionId), failed: false };
      if (cache.get(dbPath) === entry) cache.delete(dbPath);
    } else {
      cache.delete(dbPath);
      if (file === "absent") return { failed: wal !== "absent" || shm !== "absent" };
    }
    return readAntigravitySummary(dbPath, sessionId);
  };
  return (rootPath: string, sessionId: string, nowMs: number, recentMs: number) =>
    isAntigravitySessionLive(rootPath, sessionId, nowMs, recentMs, readSummary);
}

const CLAUDE_COMMIT_LIVE_THROTTLE_MS = 1_500;

/**
 * Batch-scoped, 1.5s-throttled Claude live PID session checker (with optional `bypassCache` for
 * pre-rename checks). Caches successfully parsed `~/.claude/sessions/*.json` records by
 * `(dev, ino, mtimeMs, ctimeMs, size)` so `bypassCache: true` skips re-reading/re-parsing
 * unchanged PID files while ALWAYS running a fresh `alive(pid)` (`process.kill(pid, 0)`) check,
 * NEVER negative-caching unreadable or malformed files, and FAILING CLOSED on non-`ENOENT`
 * filesystem errors or torn PID files owned by live processes.
 */
export function createClaudeLiveChecker(
  alive: AliveCheck = processAlive,
  now: () => number = Date.now,
): (rootPath: string, sessionId: string, options?: { bypassCache?: boolean }) => Promise<boolean> {
  const rootCache = new Map<string, { ids: Set<string>; at: number }>();
  const parsedPidFiles = new Map<
    string,
    { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number; pid: number; sessionId: string }
  >();

  const scanClaudeLive = async (rootPath: string): Promise<{ ids: Set<string>; indeterminate: boolean }> => {
    const result = new Set<string>();
    const sessionsDir = join(rootPath, "sessions");
    let names: string[];
    try {
      names = (await readdir(sessionsDir)).filter((name) => /^\d+\.json$/.test(name));
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { ids: result, indeterminate: false };
      }
      return { ids: result, indeterminate: true };
    }
    let indeterminate = false;
    const present = new Set<string>();
    const ids = await mapConcurrent(names, 16, async (name) => {
      const fullPath = join(sessionsDir, name);
      present.add(fullPath);
      const pidFromName = Number(name.slice(0, -5));
      let info;
      try {
        info = await lstat(fullPath);
        if (info.isSymbolicLink() || !info.isFile()) {
          parsedPidFiles.delete(fullPath);
          return null;
        }
      } catch (error) {
        parsedPidFiles.delete(fullPath);
        const code = fsErrorCode(error);
        if (code !== "ENOENT" && code !== "ENOTDIR") indeterminate = true;
        return null;
      }
      const cached = parsedPidFiles.get(fullPath);
      let pid: number;
      let sessionId: string;
      if (
        cached &&
        cached.dev === info.dev &&
        cached.ino === info.ino &&
        cached.mtimeMs === info.mtimeMs &&
        cached.ctimeMs === info.ctimeMs &&
        cached.size === info.size
      ) {
        pid = cached.pid;
        sessionId = cached.sessionId;
      } else {
        let rawText: string;
        try {
          rawText = await readFile(fullPath, "utf8");
        } catch (error) {
          parsedPidFiles.delete(fullPath);
          const code = fsErrorCode(error);
          if (code !== "ENOENT" && code !== "ENOTDIR") indeterminate = true;
          return null;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(rawText);
        } catch {
          parsedPidFiles.delete(fullPath);
          if (Number.isFinite(pidFromName) && pidFromName > 0 && alive(pidFromName)) {
            indeterminate = true;
          }
          return null;
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          parsedPidFiles.delete(fullPath);
          if (Number.isFinite(pidFromName) && pidFromName > 0 && alive(pidFromName)) {
            indeterminate = true;
          }
          return null;
        }
        const record = raw as Record<string, unknown>;
        const parsedSessionId = typeof record.sessionId === "string" && record.sessionId ? record.sessionId : null;
        const parsedPid = typeof record.pid === "number" ? record.pid : pidFromName;
        if (!parsedSessionId || !Number.isFinite(parsedPid) || parsedPid <= 0) {
          parsedPidFiles.delete(fullPath);
          if (Number.isFinite(pidFromName) && pidFromName > 0 && alive(pidFromName)) {
            indeterminate = true;
          }
          return null;
        }
        pid = parsedPid;
        sessionId = parsedSessionId;
        parsedPidFiles.set(fullPath, {
          dev: info.dev,
          ino: info.ino,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          size: info.size,
          pid,
          sessionId,
        });
      }
      return alive(pid) ? sessionId : null;
    });
    const dirPrefix = `${sessionsDir}${sep}`;
    for (const fp of [...parsedPidFiles.keys()]) {
      if (fp.startsWith(dirPrefix) && !present.has(fp)) {
        parsedPidFiles.delete(fp);
      }
    }
    for (const id of ids) if (id) result.add(id);
    return { ids: result, indeterminate };
  };

  return async (rootPath: string, sessionId: string, options?: { bypassCache?: boolean }): Promise<boolean> => {
    const currentNow = now();
    const cached = rootCache.get(rootPath);
    if (!options?.bypassCache && cached && currentNow - cached.at < CLAUDE_COMMIT_LIVE_THROTTLE_MS) {
      return cached.ids.has(sessionId);
    }
    const scan = await scanClaudeLive(rootPath);
    if (!scan.indeterminate) {
      rootCache.set(rootPath, { ids: scan.ids, at: currentNow });
    } else {
      rootCache.delete(rootPath);
    }
    return scan.indeterminate || scan.ids.has(sessionId);
  };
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

export type ProviderDirEnvKey =
  | "CLAUDE_CONFIG_DIR"
  | "CODEX_HOME"
  | "ANTIGRAVITY_DATA_DIR"
  | "ANTIGRAVITY_CLI_DIR";

export interface ProviderProfileEntry {
  extends?: string | null;
  envKeys?: readonly string[];
  envDirs?: Partial<Record<ProviderDirEnvKey, string>>;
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

const PROVIDER_DIR_ENV_KEYS: readonly ProviderDirEnvKey[] = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "ANTIGRAVITY_DATA_DIR",
  "ANTIGRAVITY_CLI_DIR",
];

/**
 * Extracts only `extends` and allowlisted directory env keys/values from Paseo daemon config
 * (`config.providers` or `config.agents.providers`). Secret env values are never retained.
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
      const envKeys: ProviderDirEnvKey[] = [];
      const envDirs: Partial<Record<ProviderDirEnvKey, string>> = {};
      for (const key of PROVIDER_DIR_ENV_KEYS) {
        if (Object.prototype.hasOwnProperty.call(envObj, key)) {
          envKeys.push(key);
          const rawVal = envObj[key];
          if (typeof rawVal === "string" && rawVal.trim().length > 0) {
            envDirs[key] = rawVal;
          }
        }
      }
      const hasEnvDirs = Object.keys(envDirs).length > 0;
      if (ext || envKeys.length > 0 || !result[name]) {
        const mergedEnvDirs = hasEnvDirs
          ? { ...(result[name]?.envDirs ?? {}), ...envDirs }
          : result[name]?.envDirs;
        result[name] = {
          extends: ext ?? result[name]?.extends ?? null,
          envKeys: envKeys.length > 0 ? envKeys : result[name]?.envKeys,
          ...(mergedEnvDirs && Object.keys(mergedEnvDirs).length > 0 ? { envDirs: mergedEnvDirs } : {}),
        };
      }
    }
  }
  return result;
}

/**
 * Resolves the configured provider data directory (if any) for a Paseo provider profile by walking
 * its `extends` chain and inspecting only allowlisted directory env vars.
 */
export function resolveProviderProfileDir(
  providerProfile: string | null | undefined,
  resolvedProvider: ProviderId | null,
  profiles?: Readonly<Record<string, ProviderProfileEntry>> | null,
): string | null {
  const initial = typeof providerProfile === "string" ? providerProfile.trim() : "";
  if (!initial || !profiles) return null;
  const preferredKeys: readonly ProviderDirEnvKey[] =
    resolvedProvider === "claude"
      ? ["CLAUDE_CONFIG_DIR"]
      : resolvedProvider === "codex"
        ? ["CODEX_HOME"]
        : resolvedProvider === "antigravity"
          ? ["ANTIGRAVITY_CLI_DIR", "ANTIGRAVITY_DATA_DIR"]
          : PROVIDER_DIR_ENV_KEYS;

  const seen = new Set<string>();
  let current: string | null = initial;
  for (let hops = 0; current && hops < 8; hops += 1) {
    const key = current.toLowerCase();
    if (seen.has(key)) break;
    seen.add(key);
    const profile: ProviderProfileEntry | undefined = profiles[current] ?? profiles[key];
    const dirs = profile?.envDirs;
    if (dirs) {
      for (const envKey of preferredKeys) {
        const value = dirs[envKey];
        if (typeof value === "string" && value.trim().length > 0) return value;
      }
    }
    current = typeof profile?.extends === "string" && profile.extends.trim() ? profile.extends.trim() : null;
  }
  return null;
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

type ReadJsonResult =
  | { status: "ok"; value: unknown }
  | { status: "absent" }
  | { status: "unreadable" };

async function readJsonNoFollowDetailed(path: string, maxBytes = MAX_AGENT_JSON_BYTES): Promise<ReadJsonResult> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return { status: "absent" };
    if (info.size > maxBytes) return { status: "unreadable" };
    const raw = await handle.readFile({ encoding: "utf8" });
    return { status: "ok", value: JSON.parse(raw) };
  } catch (error) {
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return { status: "absent" };
    }
    return { status: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readJsonNoFollow(path: string, maxBytes = MAX_AGENT_JSON_BYTES): Promise<unknown> {
  const res = await readJsonNoFollowDetailed(path, maxBytes);
  return res.status === "ok" ? res.value : null;
}

interface CachedAgentFile {
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
  parsed: PaseoAgentRecord;
}

const MAX_AGENT_FILE_CACHE = 4096;
const paseoAgentFileCache = new Map<string, CachedAgentFile>();

type ReadAgentFileResult =
  | { status: "ok"; record: PaseoAgentRecord }
  | { status: "absent" }
  | { status: "unreadable" };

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

/**
 * Validates a single filesystem directory/file segment name, accepting spaces and Unicode
 * characters (e.g. Paseo workspace directories like `work-项目 目录`) while rejecting empty
 * strings, `.`/`..`, path separators, and NUL bytes.
 */
export function isSafeSinglePathSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

async function readCachedAgentFileDetailed(fullPath: string): Promise<ReadAgentFileResult> {
  let mtimeMs = 0;
  let ctimeMs = 0;
  let ino = 0;
  let size = 0;
  try {
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      paseoAgentFileCache.delete(fullPath);
      return { status: "absent" };
    }
    mtimeMs = info.mtimeMs;
    ctimeMs = info.ctimeMs;
    ino = info.ino;
    size = info.size;
  } catch (error) {
    paseoAgentFileCache.delete(fullPath);
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return { status: "absent" };
    }
    return { status: "unreadable" };
  }
  const cached = paseoAgentFileCache.get(fullPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && cached.ino === ino && cached.size === size) {
    return { status: "ok", record: cached.parsed };
  }
  const rawRes = await readJsonNoFollowDetailed(fullPath, MAX_AGENT_JSON_BYTES);
  if (rawRes.status !== "ok") {
    paseoAgentFileCache.delete(fullPath);
    return { status: rawRes.status };
  }
  const parsed = parseAgentRecord(rawRes.value);
  if (!parsed) {
    paseoAgentFileCache.delete(fullPath);
    return { status: "unreadable" };
  }
  if (paseoAgentFileCache.size >= MAX_AGENT_FILE_CACHE) {
    const oldest = paseoAgentFileCache.keys().next().value;
    if (oldest !== undefined) paseoAgentFileCache.delete(oldest);
  }
  paseoAgentFileCache.set(fullPath, { mtimeMs, ctimeMs, ino, size, parsed });
  return { status: "ok", record: parsed };
}

async function readCachedAgentFile(fullPath: string): Promise<PaseoAgentRecord | null> {
  const res = await readCachedAgentFileDetailed(fullPath);
  return res.status === "ok" ? res.record : null;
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
    if (!isSafeSinglePathSegment(directory)) continue;
    const dirPath = join(base, directory);
    try {
      const dirInfo = await lstat(dirPath);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
    } catch {
      continue;
    }
    const candidate = join(dirPath, fileName);
    const record = await readCachedAgentFile(candidate);
    if (record && record.agentId === id) return record;
  }
  return null;
}

export interface PaseoAgentsSnapshot {
  /** Representative Paseo agent per unwrapped session ID (prioritizing running > non-archived > newest). */
  bySession: Map<string, PaseoAgent>;
  /** All currently running/initializing (non-archived) Paseo agent IDs linked to each unwrapped session ID. */
  runningAgentIdsBySession: Map<string, Set<string>>;
}

function paseoAgentPriority(agent: PaseoAgent): number {
  if (paseoAgentRunning(agent)) return 2;
  if (!agent.archived) return 1;
  return 0;
}

/**
 * Full Paseo agent snapshot keyed by unwrapped provider session ID, preserving ALL running Paseo
 * agent IDs per session so an older running agent is never hidden by a newer idle agent.
 * Only an allowlist of fields is read; `persistence.metadata` is never retained.
 */
export async function paseoAgentsSnapshot(paseoHomePath: string): Promise<PaseoAgentsSnapshot> {
  const bySession = new Map<string, PaseoAgent>();
  const runningAgentIdsBySession = new Map<string, Set<string>>();
  const base = join(paseoHomePath, "agents");
  let directories: string[];
  try {
    directories = await readdir(base);
  } catch {
    return { bySession, runningAgentIdsBySession };
  }
  const filePaths: string[] = [];
  const dirLists = await Promise.all(
    directories.map(async (directory) => {
      if (!isSafeSinglePathSegment(directory)) return [] as string[];
      const dirPath = join(base, directory);
      try {
        const dirInfo = await lstat(dirPath);
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [] as string[];
        const files = await readdir(dirPath);
        return files.filter((file) => file.endsWith(".json")).map((file) => join(dirPath, file));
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
    if (paseoAgentRunning(agent)) {
      let runningIds = runningAgentIdsBySession.get(record.sessionId);
      if (!runningIds) {
        runningIds = new Set<string>();
        runningAgentIdsBySession.set(record.sessionId, runningIds);
      }
      runningIds.add(agent.agentId);
    }
    const previous = bySession.get(record.sessionId);
    // Several records can resume one provider session; strictly prefer running > non-archived > newest.
    if (
      !previous ||
      paseoAgentPriority(agent) > paseoAgentPriority(previous) ||
      (paseoAgentPriority(agent) === paseoAgentPriority(previous) && agent.createdAt > previous.createdAt)
    ) {
      bySession.set(record.sessionId, agent);
    }
  }
  return { bySession, runningAgentIdsBySession };
}

/**
 * Paseo agent records keyed by unwrapped provider session ID. Only an allowlist of fields is read;
 * the `persistence.metadata` object may contain credentials and is never retained.
 */
export async function paseoAgents(paseoHomePath: string): Promise<Map<string, PaseoAgent>> {
  return (await paseoAgentsSnapshot(paseoHomePath)).bySession;
}

export function paseoAgentRunning(agent: PaseoAgent | undefined): boolean {
  return Boolean(agent && !agent.archived && (agent.status === "running" || agent.status === "initializing"));
}

/**
 * Returns true if ANY non-archived running/initializing Paseo agent (other than excluded ID(s))
 * is linked to `sessionId`, regardless of whether a newer idle agent also shares that session.
 */
export function hasRunningPaseoAgentForSession(
  snapshot: PaseoAgentsSnapshot,
  sessionId: string,
  excludeAgentIds?: ReadonlySet<string> | string,
): boolean {
  const runningIds = snapshot.runningAgentIdsBySession.get(sessionId);
  if (!runningIds || runningIds.size === 0) return false;
  if (!excludeAgentIds) return true;
  if (typeof excludeAgentIds === "string") {
    for (const id of runningIds) {
      if (id !== excludeAgentIds) return true;
    }
    return false;
  }
  for (const id of runningIds) {
    if (!excludeAgentIds.has(id)) return true;
  }
  return false;
}

interface DirMtimeSig {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}

type StatDirResult =
  | { status: "dir"; sig: DirMtimeSig }
  | { status: "absent" }
  | { status: "error" };

async function statDirSig(dirPath: string): Promise<StatDirResult> {
  try {
    const info = await lstat(dirPath, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) return { status: "absent" };
    return { status: "dir", sig: { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size } };
  } catch (error) {
    const code = fsErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return { status: "error" };
  }
}

function sameDirSig(a: DirMtimeSig | null, b: DirMtimeSig | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

function normalizeLiveCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * Paseo's deterministic agent storage directory name under `~/.paseo/agents/<projectDirName>`
 * derived from a workspace `cwd`, allowing direct O(1) stat checks even before any agent in
 * that directory has been indexed.
 */
export function paseoProjectDirNameFromCwd(cwd: string): string {
  const { root } = win32.parse(cwd);
  const withoutRoot = cwd.slice(root.length).replace(/[\\/]+$/, "");
  const sanitizedRoot = root.replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = sanitizedRoot ? `${sanitizedRoot}-` : "";
  if (!withoutRoot) return sanitizedRoot || "root";
  return prefix + withoutRoot.replace(/[\\/]+/g, "-");
}

const PASEO_INDEX_DIR_SWEEP_THROTTLE_MS = 1_000;

export interface PaseoLiveIndex {
  readonly snapshot: PaseoAgentsSnapshot;
  isSessionRunningNow(
    sessionId: string,
    excludeAgentIds?: ReadonlySet<string> | string,
    options?: { directOnly?: boolean; cwd?: string },
  ): Promise<boolean>;
}

/**
 * Batch-scoped, incremental Paseo live-agent reverse index.
 * - Updates the reverse index (`filesBySession`, `bySession`, `runningAgentIdsBySession`) incrementally
 *   for ONLY the single workspace directory whose `(mtimeNs, ctimeNs, size)` changed (zero global
 *   O(workspaces) rebuilds across unrelated workspaces);
 * - Throttles full workspace-directory discovery sweeps (`>= 1000ms`);
 * - In `{ directOnly: true }` mode (at `beforeSourceRename` / claim time), stats ONLY the target
 *   session's workspace directory (and `base` for newly created workspace dirs, O(1) syscalls!),
 *   incrementally refreshing JUST that one workspace dir if its mtime changed (catching brand-new
 *   Paseo agent JSON files created mid-batch!), then directly re-stats the session's known agent JSONs.
 */
export async function createPaseoLiveIndex(
  paseoHomePath: string,
  now: () => number = Date.now,
): Promise<PaseoLiveIndex> {
  const base = join(paseoHomePath, "agents");
  let baseSig: DirMtimeSig | null = null;
  let lastDirSweepAt = now();
  const dirSigs = new Map<string, DirMtimeSig>();
  const filesByDir = new Map<string, Set<string>>();
  const unreadableFilesByDir = new Map<string, Set<string>>();
  const unlinkedFilesByDir = new Map<string, Set<string>>();
  const recordsByFile = new Map<string, PaseoAgentRecord>();
  const filesBySession = new Map<string, Set<string>>();
  const dirsByCwd = new Map<string, Set<string>>();
  const cwdsByDir = new Map<string, Set<string>>();
  const bySession = new Map<string, PaseoAgent>();
  const runningAgentIdsBySession = new Map<string, Set<string>>();
  const currentSnapshot: PaseoAgentsSnapshot = { bySession, runningAgentIdsBySession };

  const recordToAgent = (record: PaseoAgentRecord): PaseoAgent => ({
    agentId: record.agentId,
    provider: record.provider,
    title: record.title,
    archived: record.archived,
    status: record.status,
    createdAt: record.createdAt,
    sessionId: record.sessionId,
    cwd: record.cwd,
  });

  const recomputeSessionState = (sessionId: string) => {
    const filePaths = filesBySession.get(sessionId);
    if (!filePaths || filePaths.size === 0) {
      bySession.delete(sessionId);
      runningAgentIdsBySession.delete(sessionId);
      return;
    }
    let best: PaseoAgent | undefined;
    let runningIds: Set<string> | undefined;
    for (const fp of filePaths) {
      const rec = recordsByFile.get(fp);
      if (!rec || rec.sessionId !== sessionId) continue;
      const agent = recordToAgent(rec);
      if (paseoAgentRunning(agent)) {
        if (!runningIds) runningIds = new Set<string>();
        runningIds.add(agent.agentId);
      }
      if (
        !best ||
        paseoAgentPriority(agent) > paseoAgentPriority(best) ||
        (paseoAgentPriority(agent) === paseoAgentPriority(best) && agent.createdAt > best.createdAt)
      ) {
        best = agent;
      }
    }
    if (best) bySession.set(sessionId, best);
    else bySession.delete(sessionId);
    if (runningIds && runningIds.size > 0) runningAgentIdsBySession.set(sessionId, runningIds);
    else runningAgentIdsBySession.delete(sessionId);
  };

  const removeFileRecord = (filePath: string, touchedSessions: Set<string>) => {
    const prev = recordsByFile.get(filePath);
    if (!prev) return;
    recordsByFile.delete(filePath);
    const set = filesBySession.get(prev.sessionId);
    if (set) {
      set.delete(filePath);
      if (set.size === 0) filesBySession.delete(prev.sessionId);
    }
    touchedSessions.add(prev.sessionId);
  };

  const upsertFileRecord = (filePath: string, record: PaseoAgentRecord, touchedSessions: Set<string>) => {
    const prev = recordsByFile.get(filePath);
    if (prev && prev.sessionId !== record.sessionId) {
      const oldSet = filesBySession.get(prev.sessionId);
      if (oldSet) {
        oldSet.delete(filePath);
        if (oldSet.size === 0) filesBySession.delete(prev.sessionId);
      }
      touchedSessions.add(prev.sessionId);
    }
    recordsByFile.set(filePath, record);
    let nextSet = filesBySession.get(record.sessionId);
    if (!nextSet) {
      nextSet = new Set<string>();
      filesBySession.set(record.sessionId, nextSet);
    }
    nextSet.add(filePath);
    touchedSessions.add(record.sessionId);
  };

  const updateDirCwds = (dirPath: string, nextCwds: Set<string> | null) => {
    const prevCwds = cwdsByDir.get(dirPath);
    if (prevCwds) {
      for (const c of prevCwds) {
        if (!nextCwds || !nextCwds.has(c)) {
          const dirs = dirsByCwd.get(c);
          if (dirs) {
            dirs.delete(dirPath);
            if (dirs.size === 0) dirsByCwd.delete(c);
          }
        }
      }
    }
    if (!nextCwds || nextCwds.size === 0) {
      cwdsByDir.delete(dirPath);
      return;
    }
    cwdsByDir.set(dirPath, nextCwds);
    for (const c of nextCwds) {
      let dirs = dirsByCwd.get(c);
      if (!dirs) {
        dirs = new Set<string>();
        dirsByCwd.set(c, dirs);
      }
      dirs.add(dirPath);
    }
  };

  interface WorkspaceDirScan {
    entries: { filePath: string; record: PaseoAgentRecord }[];
    unreadablePaths: Set<string>;
    unlinkedPaths: Set<string>;
    dirCwds: Set<string>;
  }

  type ScanWorkspaceDirResult = ({ ok: true } & WorkspaceDirScan) | { ok: false; absent: boolean };

  const addUnreadableFile = (filePath: string) => {
    const d = dirname(filePath);
    let set = unreadableFilesByDir.get(d);
    if (!set) {
      set = new Set<string>();
      unreadableFilesByDir.set(d, set);
    }
    set.add(filePath);
  };

  const clearUnreadableFile = (filePath: string) => {
    const d = dirname(filePath);
    const set = unreadableFilesByDir.get(d);
    if (!set) return;
    set.delete(filePath);
    if (set.size === 0) unreadableFilesByDir.delete(d);
  };

  const addUnlinkedFile = (filePath: string) => {
    const d = dirname(filePath);
    let set = unlinkedFilesByDir.get(d);
    if (!set) {
      set = new Set<string>();
      unlinkedFilesByDir.set(d, set);
    }
    set.add(filePath);
  };

  const clearUnlinkedFile = (filePath: string) => {
    const d = dirname(filePath);
    const set = unlinkedFilesByDir.get(d);
    if (!set) return;
    set.delete(filePath);
    if (set.size === 0) unlinkedFilesByDir.delete(d);
  };

  const applyDirUpdate = (dirPath: string, scan: WorkspaceDirScan | null) => {
    const touchedSessions = new Set<string>();
    const prevFiles = filesByDir.get(dirPath);
    if (!scan) {
      if (prevFiles) {
        for (const fp of prevFiles) removeFileRecord(fp, touchedSessions);
        filesByDir.delete(dirPath);
      }
      unreadableFilesByDir.delete(dirPath);
      unlinkedFilesByDir.delete(dirPath);
      updateDirCwds(dirPath, null);
    } else {
      const nextSet = new Set<string>();
      const nextCwds = new Set<string>(scan.dirCwds);
      for (const { filePath, record } of scan.entries) {
        nextSet.add(filePath);
        upsertFileRecord(filePath, record, touchedSessions);
        const normCwd = normalizeLiveCwd(record.cwd);
        if (normCwd) nextCwds.add(normCwd);
      }
      for (const fp of scan.unreadablePaths) {
        // Retain unreadable file path in `filesByDir` AND NEVER call `removeFileRecord` on it so
        // any previously indexed session link stays intact and gets re-probed on subsequent checks!
        nextSet.add(fp);
        const prevRec = recordsByFile.get(fp);
        if (prevRec) {
          const normCwd = normalizeLiveCwd(prevRec.cwd);
          if (normCwd) nextCwds.add(normCwd);
        }
      }
      if (scan.unreadablePaths.size > 0) {
        unreadableFilesByDir.set(dirPath, new Set(scan.unreadablePaths));
      } else {
        unreadableFilesByDir.delete(dirPath);
      }
      if (scan.unlinkedPaths.size > 0) {
        unlinkedFilesByDir.set(dirPath, new Set(scan.unlinkedPaths));
      } else {
        unlinkedFilesByDir.delete(dirPath);
      }
      if (prevFiles) {
        for (const fp of prevFiles) {
          if (!nextSet.has(fp)) removeFileRecord(fp, touchedSessions);
        }
      }
      filesByDir.set(dirPath, nextSet);
      updateDirCwds(dirPath, nextCwds);
    }
    for (const sid of touchedSessions) recomputeSessionState(sid);
  };

  const scanWorkspaceDir = async (dirPath: string): Promise<ScanWorkspaceDirResult> => {
    let files: string[];
    try {
      files = (await readdir(dirPath)).filter((file) => file.endsWith(".json") && isSafeSinglePathSegment(file));
    } catch (error) {
      const code = fsErrorCode(error);
      return { ok: false, absent: code === "ENOENT" || code === "ENOTDIR" };
    }
    const fullPaths = files.map((file) => join(dirPath, file));
    const parsed = await mapConcurrent(fullPaths, 24, readCachedAgentFileDetailed);
    const entries: { filePath: string; record: PaseoAgentRecord }[] = [];
    const unreadablePaths = new Set<string>();
    const unlinkedPaths = new Set<string>();
    const dirCwds = new Set<string>();
    for (let i = 0; i < fullPaths.length; i += 1) {
      const res = parsed[i];
      if (res.status === "ok") {
        const normCwd = normalizeLiveCwd(res.record.cwd);
        if (normCwd) dirCwds.add(normCwd);
        if (res.record.sessionId) entries.push({ filePath: fullPaths[i], record: res.record });
        else unlinkedPaths.add(fullPaths[i]);
      } else if (res.status === "unreadable") {
        unreadablePaths.add(fullPaths[i]);
      }
    }
    return { ok: true, entries, unreadablePaths, unlinkedPaths, dirCwds };
  };

  interface RefreshRunResult {
    sig: DirMtimeSig | null;
    scanned: boolean;
    stable: boolean;
  }

  type StagedWorkspaceDirResult =
    | { ok: true; dirPath: string; sig: DirMtimeSig; scan: WorkspaceDirScan }
    | { ok: true; dirPath: string; sig: null; scan: null }
    | { ok: false; dirPath: string; sig: DirMtimeSig | null; scanned: boolean };

  const stageWorkspaceDirScan = async (
    dirPath: string,
    preStat?: StatDirResult,
  ): Promise<StagedWorkspaceDirResult> => {
    const prevSig = dirSigs.get(dirPath) ?? null;
    const latestStat = preStat ?? (await statDirSig(dirPath));
    if (latestStat.status === "error") {
      // Non-ENOENT stat failure: do NOT overwrite dirSigs or wipe indexed records!
      return { ok: false, dirPath, sig: prevSig, scanned: false };
    }
    if (latestStat.status === "absent") {
      const verifyStat = await statDirSig(dirPath);
      if (verifyStat.status === "absent") {
        return { ok: true, dirPath, sig: null, scan: null };
      }
      return { ok: false, dirPath, sig: verifyStat.status === "dir" ? verifyStat.sig : prevSig, scanned: true };
    }
    const latestSig = latestStat.sig;
    const scan = await scanWorkspaceDir(dirPath);
    if (!scan.ok) {
      if (scan.absent) {
        const verifyStat = await statDirSig(dirPath);
        if (verifyStat.status === "absent") {
          return { ok: true, dirPath, sig: null, scan: null };
        }
        return { ok: false, dirPath, sig: verifyStat.status === "dir" ? verifyStat.sig : latestSig, scanned: true };
      }
      // Non-ENOENT readdir error: do NOT overwrite dirSigs or wipe indexed records!
      return { ok: false, dirPath, sig: prevSig, scanned: false };
    }
    const verifyStat = await statDirSig(dirPath);
    if (verifyStat.status === "error") {
      return { ok: false, dirPath, sig: prevSig, scanned: false };
    }
    const verifySig = verifyStat.status === "dir" ? verifyStat.sig : null;
    if (!sameDirSig(verifySig, latestSig)) {
      // Stage rejected: directory changed mid-enumeration -> ZERO mutations to dirSigs/indexed maps!
      return { ok: false, dirPath, sig: latestSig, scanned: true };
    }
    return { ok: true, dirPath, sig: latestSig, scan };
  };

  const publishStagedWorkspaceDir = (staged: Extract<StagedWorkspaceDirResult, { ok: true }>) => {
    if (staged.sig === null) {
      dirSigs.delete(staged.dirPath);
      applyDirUpdate(staged.dirPath, null);
      return;
    }
    applyDirUpdate(staged.dirPath, staged.scan);
    dirSigs.set(staged.dirPath, staged.sig);
  };

  let inFlightBaseSync: Promise<RefreshRunResult> | null = null;
  let inFlightFullSweep: Promise<boolean> | null = null;
  const inFlightDirRefreshes = new Map<string, Promise<RefreshRunResult>>();

  const refreshSingleWorkspaceDirIfChanged = async (dirPath: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const active = inFlightDirRefreshes.get(dirPath);
      if (active) {
        const joined = await active;
        if (!joined.stable) {
          if (attempt === 0) continue;
          return false;
        }
        // Re-stat AFTER joining an in-flight refresh so a new running agent JSON written
        // mid-enumeration triggers one fresh directory scan before returning!
        const postStat = await statDirSig(dirPath);
        if (postStat.status === "error") return false;
        const postSig = postStat.status === "dir" ? postStat.sig : null;
        if (sameDirSig(postSig, joined.sig)) return true;
        continue;
      }
      const run: Promise<RefreshRunResult> = (async () => {
        const prevSig = dirSigs.get(dirPath) ?? null;
        const latestStat = await statDirSig(dirPath);
        if (latestStat.status === "error") {
          // Non-ENOENT stat failure: do NOT overwrite dirSigs or wipe indexed records!
          return { sig: prevSig, scanned: false, stable: false };
        }
        const latestSig = latestStat.status === "dir" ? latestStat.sig : null;
        if (sameDirSig(latestSig, prevSig)) return { sig: latestSig, scanned: false, stable: true };
        const staged = await stageWorkspaceDirScan(dirPath, latestStat);
        if (!staged.ok) {
          return { sig: staged.sig, scanned: staged.scanned, stable: false };
        }
        publishStagedWorkspaceDir(staged);
        return { sig: staged.sig, scanned: true, stable: true };
      })();
      inFlightDirRefreshes.set(dirPath, run);
      const result = await run.finally(() => {
        if (inFlightDirRefreshes.get(dirPath) === run) {
          inFlightDirRefreshes.delete(dirPath);
        }
      });
      if (result.stable) {
        if (!result.scanned) return true;
        const postStat = await statDirSig(dirPath);
        if (postStat.status === "error") return false;
        const postSig = postStat.status === "dir" ? postStat.sig : null;
        if (sameDirSig(postSig, result.sig)) return true;
      }
    }
    return false;
  };

  const syncNewOrRemovedBaseDirs = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (inFlightBaseSync) {
        const joined = await inFlightBaseSync;
        if (!joined.stable) {
          if (attempt === 0) continue;
          return false;
        }
        const postBaseStat = await statDirSig(base);
        if (postBaseStat.status === "error") return false;
        const postBaseSig = postBaseStat.status === "dir" ? postBaseStat.sig : null;
        if (sameDirSig(postBaseSig, joined.sig)) return true;
        continue;
      }
      const run: Promise<RefreshRunResult> = (async () => {
        const latestBaseStat = await statDirSig(base);
        if (latestBaseStat.status === "error") {
          return { sig: baseSig, scanned: false, stable: false };
        }
        if (latestBaseStat.status === "absent") {
          if (baseSig !== null) {
            const verifyBaseStat = await statDirSig(base);
            if (verifyBaseStat.status !== "absent") {
              return {
                sig: verifyBaseStat.status === "dir" ? verifyBaseStat.sig : baseSig,
                scanned: true,
                stable: false,
              };
            }
            baseSig = null;
            for (const dirPath of [...dirSigs.keys()]) {
              dirSigs.delete(dirPath);
              applyDirUpdate(dirPath, null);
            }
            return { sig: null, scanned: true, stable: true };
          }
          return { sig: null, scanned: false, stable: true };
        }
        const latestBaseSig = latestBaseStat.sig;
        if (sameDirSig(latestBaseSig, baseSig)) return { sig: latestBaseSig, scanned: false, stable: true };
        let directories: string[];
        try {
          directories = await readdir(base);
        } catch (error) {
          const code = fsErrorCode(error);
          if (code === "ENOENT" || code === "ENOTDIR") {
            const verifyBaseStat = await statDirSig(base);
            if (verifyBaseStat.status !== "absent") {
              return {
                sig: verifyBaseStat.status === "dir" ? verifyBaseStat.sig : latestBaseSig,
                scanned: true,
                stable: false,
              };
            }
            baseSig = null;
            for (const dirPath of [...dirSigs.keys()]) {
              dirSigs.delete(dirPath);
              applyDirUpdate(dirPath, null);
            }
            return { sig: null, scanned: true, stable: true };
          }
          return { sig: baseSig, scanned: false, stable: false };
        }
        const presentDirs = new Set<string>();
        for (const directory of directories) {
          if (!isSafeSinglePathSegment(directory)) continue;
          presentDirs.add(join(base, directory));
        }
        const removedDirs = [...dirSigs.keys()].filter((existingDir) => !presentDirs.has(existingDir));
        // Stage ALL newly created workspace dirs WITHOUT mutating live maps until verification passes!
        const newDirs = [...presentDirs].filter((dirPath) => !dirSigs.has(dirPath));
        const stagedNewDirs = await Promise.all(newDirs.map((dirPath) => stageWorkspaceDirScan(dirPath)));
        const allNewStable = stagedNewDirs.every((staged) => staged.ok);
        const verifyBaseStat = await statDirSig(base);
        if (verifyBaseStat.status === "error") {
          return { sig: baseSig, scanned: false, stable: false };
        }
        const verifyBaseSig = verifyBaseStat.status === "dir" ? verifyBaseStat.sig : null;
        if (!allNewStable || !sameDirSig(verifyBaseSig, latestBaseSig)) {
          // Stage rejected: ZERO mutations to newDirs, removedDirs, filesBySession, or baseSig!
          return { sig: latestBaseSig, scanned: true, stable: false };
        }
        for (const staged of stagedNewDirs) {
          if (staged.ok && !dirSigs.has(staged.dirPath)) {
            publishStagedWorkspaceDir(staged);
          }
        }
        for (const existingDir of removedDirs) {
          dirSigs.delete(existingDir);
          applyDirUpdate(existingDir, null);
        }
        baseSig = latestBaseSig;
        return { sig: latestBaseSig, scanned: true, stable: true };
      })();
      inFlightBaseSync = run;
      const result = await run.finally(() => {
        if (inFlightBaseSync === run) inFlightBaseSync = null;
      });
      if (result.stable) {
        if (!result.scanned) return true;
        const postBaseStat = await statDirSig(base);
        if (postBaseStat.status === "error") return false;
        const postBaseSig = postBaseStat.status === "dir" ? postBaseStat.sig : null;
        if (sameDirSig(postBaseSig, result.sig)) return true;
      }
    }
    return false;
  };

  const syncWorkspaceDirs = async (): Promise<boolean> => {
    if (inFlightFullSweep) return inFlightFullSweep;
    const run: Promise<boolean> = (async () => {
      const baseStable = await syncNewOrRemovedBaseDirs();
      if (!baseStable) return false;
      let dirsStable = true;
      if (dirSigs.size > 0) {
        const results = await Promise.all([...dirSigs.keys()].map((dirPath) => refreshSingleWorkspaceDirIfChanged(dirPath)));
        if (results.some((ok) => !ok)) dirsStable = false;
      }
      return dirsStable;
    })();
    inFlightFullSweep = run;
    return run.finally(() => {
      if (inFlightFullSweep === run) inFlightFullSweep = null;
    });
  };

  let initialSyncStable = await syncWorkspaceDirs();
  lastDirSweepAt = now();

  const isExcluded = (id: string, excludeAgentIds?: ReadonlySet<string> | string): boolean => {
    if (!excludeAgentIds) return false;
    return typeof excludeAgentIds === "string" ? id === excludeAgentIds : excludeAgentIds.has(id);
  };

  return {
    get snapshot() {
      return currentSnapshot;
    },
    async isSessionRunningNow(
      sessionId: string,
      excludeAgentIds?: ReadonlySet<string> | string,
      options?: { directOnly?: boolean; cwd?: string },
    ): Promise<boolean> {
      let indeterminate = false;
      // Always await any in-flight refresh before inspecting indexed maps, failing closed immediately if unstable!
      if (inFlightFullSweep && !(await inFlightFullSweep)) return true;
      if (inFlightBaseSync && !(await syncNewOrRemovedBaseDirs())) return true;

      const inspectedDirs = new Set<string>();
      if (!options?.directOnly) {
        const currentNow = now();
        if (!initialSyncStable || currentNow - lastDirSweepAt >= PASEO_INDEX_DIR_SWEEP_THROTTLE_MS) {
          lastDirSweepAt = currentNow;
          const sweepStable = await syncWorkspaceDirs();
          initialSyncStable = sweepStable;
          if (!sweepStable) return true;
        }
        for (const d of dirSigs.keys()) inspectedDirs.add(d);
        for (const d of unreadableFilesByDir.keys()) inspectedDirs.add(d);
        for (const d of unlinkedFilesByDir.keys()) inspectedDirs.add(d);
      } else {
        // O(1) targeted check: check `base` for any newly added workspace dir, and stat ONLY the target
        // session's workspace dir(s) — including Paseo's direct deterministic `paseoProjectDirNameFromCwd`
        // directory (supporting spaces & Unicode!) even when `dirsByCwd` has ZERO prior indexed entries!
        if (!(await syncNewOrRemovedBaseDirs())) return true;
        const knownForSession = filesBySession.get(sessionId);
        if (knownForSession) {
          for (const fp of knownForSession) inspectedDirs.add(dirname(fp));
        }
        const rawCwd = typeof options.cwd === "string" ? options.cwd : "";
        const normCwd = normalizeLiveCwd(rawCwd);
        if (normCwd) {
          const matchingCwdDirs = dirsByCwd.get(normCwd);
          if (matchingCwdDirs) {
            for (const dirPath of matchingCwdDirs) inspectedDirs.add(dirPath);
          }
        }
        for (const candidateCwd of new Set([rawCwd, normCwd].filter((c) => c.length > 0))) {
          const deterministicName = paseoProjectDirNameFromCwd(candidateCwd);
          if (deterministicName && isSafeSinglePathSegment(deterministicName)) {
            inspectedDirs.add(join(base, deterministicName));
          }
        }
        if (inspectedDirs.size === 0 && dirSigs.size === 1) {
          const onlyDir = dirSigs.keys().next().value;
          if (onlyDir) inspectedDirs.add(onlyDir);
        }
        if (inspectedDirs.size > 0) {
          const dirStatuses = await Promise.all([...inspectedDirs].map((dirPath) => refreshSingleWorkspaceDirIfChanged(dirPath)));
          if (dirStatuses.some((ok) => !ok)) indeterminate = true;
        }
      }

      if (inFlightDirRefreshes.size > 0) {
        const knownNow = filesBySession.get(sessionId);
        if (knownNow) {
          const dirsToReconcile = new Set<string>();
          for (const fp of knownNow) {
            const d = dirname(fp);
            if (inFlightDirRefreshes.has(d)) dirsToReconcile.add(d);
          }
          if (dirsToReconcile.size > 0) {
            const reconcileStatuses = await Promise.all(
              [...dirsToReconcile].map((d) => refreshSingleWorkspaceDirIfChanged(d)),
            );
            if (reconcileStatuses.some((ok) => !ok)) indeterminate = true;
          }
        }
      }

      // Direct O(1) stat/refresh on known agent JSON files for this session PLUS any previously
      // unreadable or unlinked (initializing without sessionId) files in the inspected workspace dir(s)!
      const pathsToProbe = new Set<string>();
      const knownSet = filesBySession.get(sessionId);
      if (knownSet) {
        for (const fp of knownSet) {
          pathsToProbe.add(fp);
          inspectedDirs.add(dirname(fp));
        }
      }
      for (const d of inspectedDirs) {
        const unread = unreadableFilesByDir.get(d);
        if (unread) {
          for (const fp of unread) pathsToProbe.add(fp);
        }
        const unlinked = unlinkedFilesByDir.get(d);
        if (unlinked) {
          for (const fp of unlinked) pathsToProbe.add(fp);
        }
      }

      if (pathsToProbe.size > 0) {
        const probePaths = [...pathsToProbe];
        const refreshed = await Promise.all(probePaths.map((p) => readCachedAgentFileDetailed(p)));
        const touched = new Set<string>();
        for (let i = 0; i < probePaths.length; i += 1) {
          const fp = probePaths[i];
          const res = refreshed[i];
          if (res.status === "absent") {
            clearUnlinkedFile(fp);
            clearUnreadableFile(fp);
            removeFileRecord(fp, touched);
          } else if (res.status === "unreadable") {
            // Retain `fp` in `filesBySession` (do NOT call `removeFileRecord`!) AND in
            // `unreadableFilesByDir`, blocking claim conservatively while unknown!
            clearUnlinkedFile(fp);
            addUnreadableFile(fp);
            indeterminate = true;
          } else {
            clearUnreadableFile(fp);
            const rec = res.record;
            const d = dirname(fp);
            const normCwd = normalizeLiveCwd(rec.cwd);
            if (normCwd) {
              let cwds = cwdsByDir.get(d);
              if (!cwds) {
                cwds = new Set<string>();
                cwdsByDir.set(d, cwds);
              }
              cwds.add(normCwd);
              let dirs = dirsByCwd.get(normCwd);
              if (!dirs) {
                dirs = new Set<string>();
                dirsByCwd.set(normCwd, dirs);
              }
              dirs.add(d);
            }
            if (!rec.sessionId) {
              // Keep tracking unlinked agent JSON so in-place `sessionId` acquisition is caught without dir mtime change.
              addUnlinkedFile(fp);
              removeFileRecord(fp, touched);
            } else {
              clearUnlinkedFile(fp);
              upsertFileRecord(fp, rec, touched);
              let dirFiles = filesByDir.get(d);
              if (!dirFiles) {
                dirFiles = new Set<string>();
                filesByDir.set(d, dirFiles);
              }
              dirFiles.add(fp);
              if (
                rec.sessionId === sessionId &&
                !isExcluded(rec.agentId, excludeAgentIds) &&
                !rec.archived &&
                (rec.status === "running" || rec.status === "initializing")
              ) {
                for (const sid of touched) recomputeSessionState(sid);
                return true;
              }
            }
          }
        }
        for (const sid of touched) recomputeSessionState(sid);
      }

      if (indeterminate) return true;
      return hasRunningPaseoAgentForSession(currentSnapshot, sessionId, excludeAgentIds);
    },
  };
}

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProviderId, ScanWarning } from "../shared/schema";
import {
  fallbackAntigravityPreview,
  metadataOnlyTranscript,
  parseAntigravityTranscript,
  probeAntigravityDbSteps,
  readAntigravityHistory,
  readAntigravityMetadataDetailed,
  type AntigravityHistoryEntry,
  type AntigravityMeta,
  type ParsedAntigravityTranscript,
} from "./antigravity-parser";
import { extractCodexSessionId, parseCodexRollout, readCodexMetadata, type CodexThreadMeta } from "./codex-parser";
import { codexLockMtime } from "./live";
import { firstSessionId, MAX_SEARCH_TEXT, parseTranscript, readClaudeSubagentMeta, type ParsedTranscript, type PreviewMessage } from "./parser";
import type { AgentRoot } from "./roots";
import { assertContained, SAFE_SEGMENT, toRelative, treeSize } from "./safety";

/**
 * Builds the unified catalog of sessions across Claude Code, Codex, and Antigravity:
 *
 * - Claude Code:
 *     <root>/projects/<project dir>/<session id>.jsonl
 *     <root>/projects/<project dir>/<session id>/subagents/*.jsonl
 *     <root>/projects/<project dir>/agent-*.jsonl
 * - Codex:
 *     <root>/sessions/YYYY/MM/DD/rollout-<ts>-<session id>.jsonl
 *     <root>/archived_sessions/rollout-<ts>-<session id>.jsonl
 *     <root>/state_*.sqlite (read-only metadata enrichment) + session_index.jsonl
 * - Antigravity:
 *     <root>/conversations/<conversation id>.db
 *     <root>/brain/<conversation id>/.system_generated/logs/transcript.jsonl
 *     <root>/conversation_summaries.db (read-only) + cache/conversation_metadata.json
 */

export const PROJECT_DIR = /^(?!\.\.?$)[A-Za-z0-9._-]{1,255}$/;
export const SESSION_FILE = /^(?!agent-)([A-Za-z0-9][A-Za-z0-9._-]{0,200})\.jsonl$/;
export const LEGACY_AGENT_FILE = /^agent-[A-Za-z0-9._-]{1,200}\.jsonl$/;
export const CODEX_ROLLOUT_FILE = /^rollout-[A-Za-z0-9._-]{1,220}\.jsonl$/;
const RESERVED_DIRS = new Set(["memory"]);

export interface FileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
}

export interface CatalogSession {
  key: string;
  provider: ProviderId;
  root: AgentRoot;
  /** Storage scope within the provider root (Claude project dir, Codex relative dir, or "conversations"). */
  projectDir: string;
  /** Unified project group key (normalized cwd when known, else provider/root/projectDir). */
  projectKey: string;
  /** Human-readable project path or folder name. */
  projectLabel: string;
  /** Absolute path of the directory containing the transcript/index (used for Claude sessions-index.json). */
  projectPath: string;
  sessionId: string;
  /** Primary file (Claude .jsonl, Codex rollout .jsonl, or Antigravity .db / transcript.jsonl). */
  transcript: FileInfo;
  /** Authoritative Antigravity brain transcript path used for telemetry streaming. */
  antigravityTranscriptPath: string | null;
  /** Optional richer Antigravity transcript path (e.g. `transcript_full.jsonl`) used only for conversation preview. */
  antigravityPreviewPath?: string | null;
  antigravityDatabase?: FileInfo;
  antigravityStatus?: { steps: number; state: "running" | "idle" | "unknown"; updatedAt: string | null };
  codexVendor?: string;
  codexArchived?: boolean;
  /** Fallback preview messages synthesized from history.jsonl or FTS when transcript.jsonl is absent. */
  antigravityFallbackPreview?: PreviewMessage[];
  /** True for unstarted 0-step pre-allocated shells (e.g. Antigravity workspace shells). */
  isShell: boolean;
  /** True for embedded child files inside a parent session folder (e.g. Claude subagents). */
  embedded: boolean;
  /** Exact parent catalog key hint for embedded child sessions (disambiguates duplicate parent IDs). */
  parentKeyHint?: string;
  /** Optional sibling metadata file (e.g. Claude `agent-*.meta.json`). */
  metaFile?: FileInfo;
  /** Claude `<project dir>/<session id>/` or Antigravity `brain/<id>/`, when present. */
  sessionDir: string | null;
  sessionDirBytes: number;
  sessionDirNewestMs: number;
  /** Additional single-file bytes counted in summary (e.g. Antigravity annotation/presence). */
  extraBytes: number;
  extraNewestMs: number;
  subagentCount: number;
  legacyAgents: FileInfo[];
  /** Validated recursive Claude subagent JSONL files under `<sessionId>/subagents/` owned by this parent session. */
  claudeSubagentFiles?: FileInfo[];
  /** Canonical physical identity keys for EVERY `.jsonl` discovered under `<sessionId>/subagents/` (independent of parsing). */
  claudeSubagentKeys?: string[];
  /** True when `<sessionId>/subagents/` had any unreadable dir, symlink, excessive depth, or unassignable entry. */
  claudeSubagentTreeIncomplete?: boolean;
  parsed: ParsedTranscript;
}

export interface ScanResult {
  roots: AgentRoot[];
  sessions: Map<string, CatalogSession>;
  /** Keyed by `${provider}:${sessionId}`. More than one catalog key means a duplicate ID. */
  bySessionId: Map<string, string[]>;
  warnings: ScanWarning[];
}

export type Progress = (done: number, total: number) => void;

const MAX_WARNINGS = 50;
const PARSE_CONCURRENCY = 8;

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

export function sessionKey(rootId: string, projectDir: string, sessionId: string, provider: ProviderId = "claude"): string {
  return provider === "claude" ? `${rootId}/${projectDir}/${sessionId}` : `${provider}/${rootId}/${projectDir}/${sessionId}`;
}

export function sessionIdLookupKey(provider: ProviderId, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

export function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/[\\/]+$/, "");
}

export interface ClaudeSubagentTreeItem {
  id: string;
  key: string;
  relSubPath: string;
  file: FileInfo;
  metaFile: FileInfo | null;
}

export interface DirBigIntSig {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}

export interface ClaudeSubagentTreeInspection {
  items: ClaudeSubagentTreeItem[];
  /** True when any directory/entry under `subagents/` could not be inspected cleanly (EACCES, symlink, depth, containment). */
  incomplete: boolean;
  /** True ONLY when `subagents/` was confirmed strictly absent (`ENOENT`). */
  subagentsAbsent?: boolean;
  /** Captured directory signatures when `collectDirSigs` is enabled. */
  dirSigs?: Map<string, DirBigIntSig>;
}

/**
 * Canonical confirmation/catalog key for a Claude embedded or orphan subagent transcript.
 * Shared identically by Scanner, Preview, Confirmation (`sessionKeys`/`subagentSessionKeys`), and Claim checks.
 */
export function computeClaudeSubagentKey(
  rootId: string,
  projectDir: string,
  parentSessionId: string,
  relSubPath: string,
  subagentKind: "subagent" | "legacy-subagent",
  subagentId: string,
): string {
  const parentSeg = parentSessionId || "orphan";
  const stem = basename(relSubPath, ".jsonl");
  const isNested = subagentKind === "subagent" && (relSubPath.includes("/") || !SAFE_SEGMENT.test(stem));
  let key: string;
  if (isNested) {
    const hash = createHash("sha256").update(relSubPath).digest("hex").slice(0, 16);
    const safeStem = stem.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "subagent";
    key = `${rootId}/${projectDir}/${parentSeg}/subagent-nested/${hash}/${safeStem}`;
  } else {
    key = `${rootId}/${projectDir}/${parentSeg}/${subagentKind}/${subagentId}`;
  }
  if (key.length <= 560) return key;
  const fullHash = createHash("sha256")
    .update(`${projectDir}\0${parentSeg}\0${subagentKind}\0${relSubPath}`)
    .digest("hex")
    .slice(0, 24);
  return `${rootId}/${projectDir.slice(0, 120)}/subagent-hash/${fullHash}`;
}

/**
 * Single unified recursive Claude subagent inspector used identically by Scanner/Preview,
 * confirmation `sessionKeys`/`subagentSessionKeys`, and claim-time verification.
 *
 * Recursively walks ALL regular non-symlink directories under `<sessionId>/subagents/`
 * (including directories with spaces like `subagents/nested name/*.jsonl`) and emits a
 * canonical key for every contained `.jsonl` transcript. Sets `incomplete: true` whenever any
 * directory or entry cannot be inspected cleanly (`EACCES`, symlink, depth > 8, containment failure)
 * so claim-time guards conservatively block directory deletion.
 */
export async function inspectClaudeSubagentsTree(options: {
  root: AgentRoot;
  projectDir: string;
  parentSessionId: string;
  subagentsDir: string;
  realpathCache?: Map<string, Promise<string>>;
  warn?: (code: ScanWarning["code"], path: string) => void;
  maxDepth?: number;
  collectDirSigs?: boolean;
}): Promise<ClaudeSubagentTreeInspection> {
  const { root, projectDir, parentSessionId, subagentsDir, realpathCache, warn, maxDepth = 8, collectDirSigs = false } = options;
  const items: ClaudeSubagentTreeItem[] = [];
  const dirSigs = collectDirSigs ? new Map<string, DirBigIntSig>() : undefined;
  let incomplete = false;

  const isContained = async (target: string): Promise<boolean> => {
    try {
      await assertContained(root.real, target, "claude", realpathCache);
      return true;
    } catch {
      return false;
    }
  };

  let rootStat;
  try {
    rootStat = await lstat(subagentsDir, { bigint: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return { items, incomplete: false, subagentsAbsent: true, ...(dirSigs ? { dirSigs } : {}) };
    }
    // Treat ENOTDIR (regular file ancestor) and any permission/IO error as incomplete!
    warn?.("unreadable_dir", subagentsDir);
    return { items, incomplete: true, ...(dirSigs ? { dirSigs } : {}) };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { items, incomplete: true, ...(dirSigs ? { dirSigs } : {}) };
  }
  if (dirSigs) {
    dirSigs.set(subagentsDir, {
      dev: rootStat.dev,
      ino: rootStat.ino,
      mtimeNs: rootStat.mtimeNs,
      ctimeNs: rootStat.ctimeNs,
      size: rootStat.size,
    });
  }

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth) {
      incomplete = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (collectDirSigs || (code !== "ENOENT" && code !== "ENOTDIR")) {
        incomplete = true;
        warn?.("unreadable_dir", dir);
      }
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === "." ||
        entry.name === ".." ||
        entry.name.includes("/") ||
        entry.name.includes("\\") ||
        entry.name.includes("\0")
      ) {
        incomplete = true;
        continue;
      }
      if (entry.isSymbolicLink()) {
        incomplete = true;
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        let dirInfo;
        try {
          dirInfo = await lstat(full, { bigint: true });
        } catch (error) {
          if (collectDirSigs || errorCode(error) !== "ENOENT") {
            incomplete = true;
            warn?.("unreadable_dir", full);
          }
          continue;
        }
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
          incomplete = true;
          continue;
        }
        if (dirSigs) {
          dirSigs.set(full, {
            dev: dirInfo.dev,
            ino: dirInfo.ino,
            mtimeNs: dirInfo.mtimeNs,
            ctimeNs: dirInfo.ctimeNs,
            size: dirInfo.size,
          });
        }
        const nextPrefix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        await walk(full, nextPrefix, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      let fileInfo: FileInfo;
      try {
        const s = await lstat(full);
        if (s.isSymbolicLink() || !s.isFile()) {
          incomplete = true;
          continue;
        }
        fileInfo = { path: full, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          incomplete = true;
          warn?.("unreadable_file", full);
        }
        continue;
      }
      if (!(await isContained(fileInfo.path))) {
        incomplete = true;
        continue;
      }
      const stem = entry.name.slice(0, -6);
      const relSubPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const safeStem = stem.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "subagent";
      const needsHash = Boolean(relPrefix) || !SAFE_SEGMENT.test(stem);
      const id = needsHash
        ? `${safeStem}-${createHash("sha256").update(relSubPath).digest("hex").slice(0, 10)}`
        : stem;
      const key = computeClaudeSubagentKey(root.id, projectDir, parentSessionId, relSubPath, "subagent", id);
      let metaFile: FileInfo | null = null;
      const metaPath = join(dir, `${stem}.meta.json`);
      try {
        const ms = await lstat(metaPath);
        if (!ms.isSymbolicLink() && ms.isFile() && (await isContained(metaPath))) {
          metaFile = { path: metaPath, size: ms.size, mtimeMs: ms.mtimeMs, ctimeMs: ms.ctimeMs };
        }
      } catch {
        // Optional metadata file.
      }
      items.push({ id, key, relSubPath, file: fileInfo, metaFile });
    }
  };

  await walk(subagentsDir, "", 0);
  return { items, incomplete, subagentsAbsent: false, ...(dirSigs ? { dirSigs } : {}) };
}

async function dirMtimeMs(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    return info.isDirectory() ? info.mtimeMs : 0;
  } catch {
    return 0;
  }
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

interface PendingClaude {
  kind: "claude";
  root: AgentRoot;
  projectDir: string;
  projectPath: string;
  sessionId: string;
  transcript: FileInfo;
  hasDir: boolean;
  legacy: FileInfo[];
  subagentFiles: FileInfo[];
  subagentKeys: string[];
  subagentTreeIncomplete: boolean;
  /** Deterministic signature of validated subagent files (path/size/mtime) for dir-size cache invalidation. */
  subagentSignature: string;
}

interface PendingClaudeSubagent {
  kind: "claude-subagent";
  root: AgentRoot;
  projectDir: string;
  projectPath: string;
  parentSessionId: string;
  parentKeyHint: string | null;
  subagentId: string;
  /** Unambiguous forward-slash path relative to `subagents/` (or basename for legacy files). */
  relSubPath: string;
  subagentKind: "subagent" | "legacy-subagent";
  transcript: FileInfo;
  metaFile: FileInfo | null;
  embedded: boolean;
}

interface PendingCodex {
  kind: "codex";
  root: AgentRoot;
  relDir: string;
  sessionId: string;
  transcript: FileInfo;
  lockMtimeMs: number;
  meta?: CodexThreadMeta;
}

interface PendingAntigravity {
  kind: "antigravity";
  root: AgentRoot;
  sessionId: string;
  dbFile: FileInfo | null;
  brainDir: string | null;
  transcriptFile: FileInfo | null;
  fullTranscriptFile: FileInfo | null;
  annotationFile: FileInfo | null;
  presenceFile: FileInfo | null;
  meta?: AntigravityMeta;
  history?: AntigravityHistoryEntry;
  isShell: boolean;
}

type PendingItem = PendingClaude | PendingClaudeSubagent | PendingCodex | PendingAntigravity;

interface DirSizeCacheEntry {
  signature: string;
  bytes: number;
  newestMs: number;
  subagentCount: number;
}

function claudeSubagentKey(item: PendingClaudeSubagent): string {
  return computeClaudeSubagentKey(
    item.root.id,
    item.projectDir,
    item.parentSessionId,
    item.relSubPath,
    item.subagentKind,
    item.subagentId,
  );
}

function coversMultiset(superset: readonly string[], subset: readonly string[]): boolean {
  if (subset.length === 0) return true;
  const counts = new Map<string, number>();
  for (const key of superset) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of subset) {
    const remaining = counts.get(key) ?? 0;
    if (remaining <= 0) return false;
    counts.set(key, remaining - 1);
  }
  return true;
}

function mergeAntigravityMissing(base: ParsedTranscript, supplemental: ParsedTranscript): ParsedTranscript {
  const preferSuppParent =
    Boolean(supplemental.parentSessionId) &&
    (!base.parentSessionId || (!base.parentExplicit && supplemental.parentExplicit));
  const nextParent = preferSuppParent ? supplemental.parentSessionId : base.parentSessionId;
  const nextParentExplicit = preferSuppParent ? supplemental.parentExplicit : base.parentExplicit;
  const nextRole = preferSuppParent
    ? supplemental.agentRole || base.agentRole
    : base.agentRole || supplemental.agentRole;
  const nextSwarmId = preferSuppParent
    ? supplemental.swarmId || base.swarmId
    : base.swarmId || supplemental.swarmId;
  const nextRelation = preferSuppParent
    ? supplemental.relation ?? (nextSwarmId ? "swarm" : "subagent")
    : base.relation ?? (nextParent ? (supplemental.relation ?? (nextSwarmId ? "swarm" : "subagent")) : null);
  const nextDepth = Math.max(base.nestingDepth, supplemental.nestingDepth, nextParent ? 1 : 0);
  const nextFirstPrompt = base.firstPrompt || supplemental.firstPrompt;
  const nextLastPrompt = base.lastPrompt || supplemental.lastPrompt;
  const nextAiTitle = base.aiTitle || supplemental.aiTitle;
  const nextSummary = base.summary || supplemental.summary;
  const nextCwd = base.cwd || supplemental.cwd;
  const nextModels = [...new Set([...base.models, ...supplemental.models])].sort();
  const nextStartedAt =
    base.startedAt && supplemental.startedAt
      ? base.startedAt < supplemental.startedAt
        ? base.startedAt
        : supplemental.startedAt
      : base.startedAt ?? supplemental.startedAt;
  const nextEndedAt =
    base.endedAt && supplemental.endedAt
      ? base.endedAt > supplemental.endedAt
        ? base.endedAt
        : supplemental.endedAt
      : base.endedAt ?? supplemental.endedAt;
  const extraSearch = [nextFirstPrompt, nextRole, nextSwarmId, nextAiTitle, nextSummary]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && !base.searchText.includes(s));
  const nextSearchText = extraSearch.length
    ? `${base.searchText}${base.searchText ? "\n" : ""}${extraSearch.join("\n")}`.slice(0, MAX_SEARCH_TEXT)
    : base.searchText;
  return {
    ...base,
    cwd: nextCwd,
    models: nextModels,
    firstPrompt: nextFirstPrompt,
    lastPrompt: nextLastPrompt,
    aiTitle: nextAiTitle,
    summary: nextSummary,
    userMessages: Math.max(base.userMessages, supplemental.userMessages),
    assistantMessages: Math.max(base.assistantMessages, supplemental.assistantMessages),
    startedAt: nextStartedAt,
    endedAt: nextEndedAt,
    parentSessionId: nextParent,
    parentExplicit: nextParentExplicit,
    agentRole: nextRole,
    swarmId: nextSwarmId,
    relation: nextRelation,
    nestingDepth: nextDepth,
    searchText: nextSearchText,
  };
}

export class Scanner {
  private parsed = new Map<
    string,
    { size: number; mtimeMs: number; metaHash: string; value: ParsedTranscript; subagentCount: number; requestIds: string[]; nonModelErrorIds: string[] }
  >();
  private legacy = new Map<string, { size: number; mtimeMs: number; sessionId: string }>();
  private dirSizes = new Map<string, DirSizeCacheEntry>();

  private async measureSessionDir(
    dirPath: string,
    anchorSignature: string,
    countSubagents: boolean,
    warn: (code: ScanWarning["code"], path: string) => void,
    knownSubagentCount = 0,
  ): Promise<{ bytes: number; newestMs: number; subagentCount: number }> {
    const rootMtime = await dirMtimeMs(dirPath);
    const subMtime = countSubagents ? await dirMtimeMs(join(dirPath, "subagents")) : await dirMtimeMs(join(dirPath, ".system_generated", "logs"));
    const signature = `${rootMtime}|${subMtime}|${anchorSignature}`;
    const cached = this.dirSizes.get(dirPath);
    if (cached && cached.signature === signature) {
      return { bytes: cached.bytes, newestMs: cached.newestMs, subagentCount: countSubagents ? knownSubagentCount : cached.subagentCount };
    }
    try {
      const size = await treeSize(dirPath);
      const subagentCount = countSubagents ? knownSubagentCount : 0;
      this.dirSizes.set(dirPath, { signature, bytes: size.bytes, newestMs: size.newestMs, subagentCount });
      return { bytes: size.bytes, newestMs: size.newestMs, subagentCount };
    } catch {
      warn("unreadable_dir", dirPath);
      return { bytes: 0, newestMs: 0, subagentCount: countSubagents ? knownSubagentCount : 0 };
    }
  }

  async scan(roots: AgentRoot[], onProgress?: Progress): Promise<ScanResult> {
    const warnings: ScanWarning[] = [];
    const warn = (code: ScanWarning["code"], path: string) => {
      if (warnings.length < MAX_WARNINGS) warnings.push({ code, path });
    };
    const list = async (path: string): Promise<Dirent[]> => {
      try {
        return await readdir(path, { withFileTypes: true });
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes(errorCode(error))) warn("unreadable_dir", path);
        return [];
      }
    };
    const info = async (path: string, reportMissing = true): Promise<FileInfo | null> => {
      try {
        const s = await lstat(path);
        return s.isFile() ? { path, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs } : null;
      } catch (error) {
        if (reportMissing && errorCode(error) !== "ENOENT") warn("unreadable_file", path);
        return null;
      }
    };

    const pending: PendingItem[] = [];
    const seenPaths = new Set<string>();
    const seenDirs = new Set<string>();
    const realpathCache = new Map<string, Promise<string>>();
    const contained = async (root: AgentRoot, target: string): Promise<boolean> => {
      try {
        await assertContained(root.real, target, root.provider, realpathCache);
        return true;
      } catch {
        return false;
      }
    };

    const walkCodexRollouts = async (root: AgentRoot, dir: string, metaMap: Map<string, CodexThreadMeta>, depth = 0): Promise<void> => {
      if (depth > 8) return;
      for (const entry of await list(dir)) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SAFE_SEGMENT.test(entry.name)) await walkCodexRollouts(root, full, metaMap, depth + 1);
          continue;
        }
        if (!entry.isFile() || !CODEX_ROLLOUT_FILE.test(entry.name)) continue;
        const file = await info(full);
        if (!file) continue;
        const sessionId = extractCodexSessionId(entry.name);
        if (!SAFE_SEGMENT.test(sessionId)) continue;
        seenPaths.add(file.path);
        const relDir = toRelative(root.real, dirname(full));
        const lockMtimeMs = await codexLockMtime(root.real, sessionId);
        pending.push({
          kind: "codex",
          root,
          relDir,
          sessionId,
          transcript: file,
          lockMtimeMs,
          meta: metaMap.get(sessionId),
        });
      }
    };

    for (const root of roots) {
      if (!root.available) continue;

      if (root.provider === "claude") {
        const projectsPath = join(root.real, "projects");
        for (const projectEntry of await list(projectsPath)) {
          if (!projectEntry.isDirectory() || !PROJECT_DIR.test(projectEntry.name)) continue;
          const projectPath = join(projectsPath, projectEntry.name);
          const transcripts = new Map<string, FileInfo>();
          const directories = new Set<string>();
          const legacyBySession = new Map<string, FileInfo[]>();
          const orphanLegacy: Array<{ sessionId: string; file: FileInfo }> = [];
          const projectEntries = await list(projectPath);
          const fileCandidates: Dirent[] = [];
          for (const entry of projectEntries) {
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
              if (!RESERVED_DIRS.has(entry.name) && SAFE_SEGMENT.test(entry.name)) directories.add(entry.name);
              continue;
            }
            if (entry.isFile()) fileCandidates.push(entry);
          }
          await mapLimit(fileCandidates, 24, async (entry) => {
            const path = join(projectPath, entry.name);
            if (LEGACY_AGENT_FILE.test(entry.name)) {
              const file = await info(path);
              if (!file || !(await contained(root, file.path))) return;
              seenPaths.add(path);
              const cached = this.legacy.get(path);
              let sessionId = cached && cached.size === file.size && cached.mtimeMs === file.mtimeMs ? cached.sessionId : null;
              if (sessionId === null) {
                try {
                  sessionId = await firstSessionId(path);
                } catch {
                  warn("unreadable_file", path);
                  sessionId = "";
                }
                this.legacy.set(path, { size: file.size, mtimeMs: file.mtimeMs, sessionId });
              }
              if (sessionId) legacyBySession.set(sessionId, [...(legacyBySession.get(sessionId) ?? []), file]);
              else orphanLegacy.push({ sessionId: "", file });
              return;
            }
            const match = SESSION_FILE.exec(entry.name);
            if (!match) return;
            const file = await info(path);
            if (file && (await contained(root, file.path))) transcripts.set(match[1], file);
          });
          for (const [sessionId, transcript] of transcripts) {
            seenPaths.add(transcript.path);
            const hasDir = directories.has(sessionId);
            const legacy = legacyBySession.get(sessionId) ?? [];
            const parentKeyHint = sessionKey(root.id, projectEntry.name, sessionId, "claude");
            const subInspection = hasDir
              ? await inspectClaudeSubagentsTree({
                  root,
                  projectDir: projectEntry.name,
                  parentSessionId: sessionId,
                  subagentsDir: join(projectPath, sessionId, "subagents"),
                  realpathCache,
                  warn,
                })
              : { items: [], incomplete: false };
            const subFiles = subInspection.items;
            const subagentSignature = subFiles
              .flatMap((sub) => [
                `${sub.relSubPath}:${sub.file.size}:${sub.file.mtimeMs}`,
                ...(sub.metaFile ? [`${sub.relSubPath}.meta:${sub.metaFile.size}:${sub.metaFile.mtimeMs}`] : []),
              ])
              .sort()
              .join("|");
            pending.push({
              kind: "claude",
              root,
              projectDir: projectEntry.name,
              projectPath,
              sessionId,
              transcript,
              hasDir,
              legacy,
              subagentFiles: subFiles.map((sub) => sub.file),
              subagentKeys: subFiles.map((sub) => sub.key),
              subagentTreeIncomplete: subInspection.incomplete,
              subagentSignature,
            });
            for (const sub of subFiles) {
              seenPaths.add(sub.file.path);
              pending.push({
                kind: "claude-subagent",
                root,
                projectDir: projectEntry.name,
                projectPath,
                parentSessionId: sessionId,
                parentKeyHint,
                subagentId: sub.id,
                relSubPath: sub.relSubPath,
                subagentKind: "subagent",
                transcript: sub.file,
                metaFile: sub.metaFile,
                embedded: true,
              });
            }
            for (const legacyFile of legacy) {
              const stem = basename(legacyFile.path, ".jsonl");
              pending.push({
                kind: "claude-subagent",
                root,
                projectDir: projectEntry.name,
                projectPath,
                parentSessionId: sessionId,
                parentKeyHint,
                subagentId: stem,
                relSubPath: basename(legacyFile.path),
                subagentKind: "legacy-subagent",
                transcript: legacyFile,
                metaFile: null,
                embedded: true,
              });
            }
          }
          // Preserve modern orphan subagents under `<sessionId>/subagents/` whose parent `<sessionId>.jsonl` is missing.
          for (const dirName of directories) {
            if (transcripts.has(dirName)) continue;
            const orphanInspection = await inspectClaudeSubagentsTree({
              root,
              projectDir: projectEntry.name,
              parentSessionId: dirName,
              subagentsDir: join(projectPath, dirName, "subagents"),
              realpathCache,
              warn,
            });
            for (const sub of orphanInspection.items) {
              seenPaths.add(sub.file.path);
              pending.push({
                kind: "claude-subagent",
                root,
                projectDir: projectEntry.name,
                projectPath,
                parentSessionId: dirName,
                parentKeyHint: null,
                subagentId: sub.id,
                relSubPath: sub.relSubPath,
                subagentKind: "subagent",
                transcript: sub.file,
                metaFile: sub.metaFile,
                embedded: false,
              });
            }
          }
          // Preserve orphan legacy agent-*.jsonl files whose parent transcript no longer exists.
          for (const [parentId, files] of legacyBySession) {
            if (transcripts.has(parentId)) continue;
            for (const file of files) orphanLegacy.push({ sessionId: parentId, file });
          }
          for (const orphan of orphanLegacy) {
            const stem = basename(orphan.file.path, ".jsonl");
            pending.push({
              kind: "claude-subagent",
              root,
              projectDir: projectEntry.name,
              projectPath,
              parentSessionId: orphan.sessionId,
              parentKeyHint: null,
              subagentId: stem,
              relSubPath: basename(orphan.file.path),
              subagentKind: "legacy-subagent",
              transcript: orphan.file,
              metaFile: null,
              embedded: false,
            });
          }
        }
        continue;
      }

      if (root.provider === "codex") {
        const metaMap = await readCodexMetadata(root.real);
        await walkCodexRollouts(root, join(root.real, "sessions"), metaMap);
        await walkCodexRollouts(root, join(root.real, "archived_sessions"), metaMap);
        continue;
      }

      // Antigravity
      const [{ map: metadata, summariesDbFailed }, historyMap, convEntries, brainEntries, annotationEntries, presenceEntries] = await Promise.all([
        readAntigravityMetadataDetailed(root.real),
        readAntigravityHistory(root.real),
        list(join(root.real, "conversations")),
        list(join(root.real, "brain")),
        list(join(root.real, "annotations")),
        list(join(root.real, "presence")),
      ]);
      if (summariesDbFailed) warn("index_invalid", join(root.real, "conversation_summaries.db"));
      const dbFiles = new Map<string, FileInfo>();
      const brainDirs = new Map<string, string>();
      const annotationFiles = new Set<string>();
      const presenceFiles = new Set<string>();
      const dbCandidates: { id: string; path: string }[] = [];
      for (const entry of convEntries) {
        if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
        const id = entry.name.slice(0, -3);
        if (!SAFE_SEGMENT.test(id)) continue;
        dbCandidates.push({ id, path: join(root.real, "conversations", entry.name) });
      }
      await mapLimit(dbCandidates, 24, async ({ id, path }) => {
        const file = await info(path);
        if (file) dbFiles.set(id, file);
      });
      for (const entry of brainEntries) {
        if (!entry.isDirectory() || !SAFE_SEGMENT.test(entry.name)) continue;
        brainDirs.set(entry.name, join(root.real, "brain", entry.name));
      }
      for (const entry of annotationEntries) {
        if (entry.isFile()) annotationFiles.add(entry.name);
      }
      for (const entry of presenceEntries) {
        if (entry.isFile()) presenceFiles.add(entry.name);
      }
      const annotationIds = [...annotationFiles]
        .filter((name) => name.endsWith(".pbtxt"))
        .map((name) => name.slice(0, -6));
      const presenceIds = [...presenceFiles]
        .filter((name) => name.endsWith(".lock"))
        .map((name) => name.slice(0, -5));
      const allIds = [...new Set([...dbFiles.keys(), ...brainDirs.keys(), ...annotationIds, ...presenceIds])].filter((id) =>
        SAFE_SEGMENT.test(id),
      );
      await mapLimit(allIds, 24, async (sessionId) => {
        const meta = metadata.get(sessionId);
        if (meta?.internal) return;
        const history = historyMap.get(sessionId);
        const dbFile = dbFiles.get(sessionId) ?? null;
        const brainDir = brainDirs.get(sessionId) ?? null;
        const annotationName = `${sessionId}.pbtxt`;
        const presenceName = `${sessionId}.lock`;
        const [rawCompactTx, rawFullTx, annotationFile, presenceFile] = await Promise.all([
          brainDir ? info(join(brainDir, ".system_generated", "logs", "transcript.jsonl"), false) : Promise.resolve(null),
          brainDir ? info(join(brainDir, ".system_generated", "logs", "transcript_full.jsonl"), false) : Promise.resolve(null),
          annotationFiles.has(annotationName) ? info(join(root.real, "annotations", annotationName), false) : Promise.resolve(null),
          presenceFiles.has(presenceName) ? info(join(root.real, "presence", presenceName), false) : Promise.resolve(null),
        ]);
        const compactTx = rawCompactTx && (await contained(root, rawCompactTx.path)) ? rawCompactTx : null;
        const fullTx = rawFullTx && (await contained(root, rawFullTx.path)) ? rawFullTx : null;
        // Prefer transcript.jsonl when non-empty; fall back to transcript_full.jsonl when absent or empty.
        const transcriptFile = compactTx && compactTx.size > 0 ? compactTx : fullTx && fullTx.size > 0 ? fullTx : compactTx ?? fullTx;
        // Treat a conversation as active when any transcript, annotation, history prompt (e.g.
        // failed/region-blocked first turn), summary/FTS metadata, parent/worker linkage, running
        // status, or non-empty steps table exists.
        let hasActivity = Boolean(
          transcriptFile ||
            annotationFile ||
            history ||
            (meta &&
              (meta.numSteps > 0 ||
                meta.title ||
                meta.preview ||
                meta.ftsUserBody ||
                meta.parentConversationId ||
                meta.agentName ||
                meta.running)),
        );
        if (!dbFile && !brainDir && !annotationFile && !presenceFile) return;
        if (!hasActivity && dbFile && dbFile.size > 400_000 && (!meta || summariesDbFailed)) {
          if ((await probeAntigravityDbSteps(dbFile.path)) > 0) hasActivity = true;
        }
        if (transcriptFile) seenPaths.add(transcriptFile.path);
        if (fullTx) seenPaths.add(fullTx.path);
        pending.push({
          kind: "antigravity",
          root,
          sessionId,
          dbFile,
          brainDir,
          transcriptFile,
          fullTranscriptFile: fullTx,
          annotationFile,
          presenceFile,
          meta,
          history,
          isShell: !hasActivity,
        });
      });
    }

    let done = 0;
    onProgress?.(0, pending.length);
    const parsedMap = new Map<
      PendingItem,
      {
        parsed: ParsedTranscript;
        extraSubagents: number;
        authoritativeTx?: FileInfo | null;
        previewTx?: FileInfo | null;
      }
    >();

    await mapLimit(pending, PARSE_CONCURRENCY, async (item) => {
      if (item.kind === "claude") {
        const { path, size, mtimeMs } = item.transcript;
        const cached = this.parsed.get(path);
        let value = cached && cached.size === size && cached.mtimeMs === mtimeMs ? cached.value : null;
        if (!value) {
          try {
            value = await parseTranscript(path);
          } catch {
            warn("unreadable_file", path);
            value = null;
          }
          if (value) this.parsed.set(path, { size, mtimeMs, metaHash: "", value, subagentCount: 0, requestIds: [], nonModelErrorIds: [] });
        }
        if (value) parsedMap.set(item, { parsed: value, extraSubagents: 0 });
      } else if (item.kind === "claude-subagent") {
        const { path, size, mtimeMs } = item.transcript;
        const metaHash = `${item.parentSessionId}|${item.relSubPath}|${item.subagentId}|${item.metaFile ? `${item.metaFile.size}:${item.metaFile.mtimeMs}` : ""}`;
        const cached = this.parsed.get(path);
        let value = cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.metaHash === metaHash ? cached.value : null;
        if (!value) {
          try {
            const meta = item.metaFile ? await readClaudeSubagentMeta(path) : null;
            value = await parseTranscript(path, {
              parentSessionId: item.parentSessionId,
              fallbackAgentId: item.subagentId,
              meta,
            });
          } catch {
            warn("unreadable_file", path);
            value = null;
          }
          if (value) this.parsed.set(path, { size, mtimeMs, metaHash, value, subagentCount: 0, requestIds: [], nonModelErrorIds: [] });
        }
        if (value) parsedMap.set(item, { parsed: value, extraSubagents: 0 });
      } else if (item.kind === "codex") {
        const { path, size, mtimeMs } = item.transcript;
        const m = item.meta;
        const metaHash = m
          ? [
              m.title,
              m.cwd,
              m.gitBranch,
              m.model,
              m.cliVersion,
              m.parentThreadId ?? "",
              m.forkedFromId ?? "",
              m.agentNickname ?? "",
              m.agentRole ?? "",
              m.agentPath ?? "",
              m.isSubagent ? "1" : "",
            ].join("|")
          : "";
        const cached = this.parsed.get(path);
        let value = cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.metaHash === metaHash ? cached.value : null;
        if (!value) {
          try {
            value = await parseCodexRollout(path, m);
          } catch {
            warn("unreadable_file", path);
            value = null;
          }
          if (value) this.parsed.set(path, { size, mtimeMs, metaHash, value, subagentCount: 0, requestIds: [], nonModelErrorIds: [] });
        }
        if (value) parsedMap.set(item, { parsed: value, extraSubagents: 0 });
      } else {
        const metaHash = [
          item.meta?.title ?? "",
          item.meta?.cwd ?? "",
          item.meta?.updatedAt ?? "",
          item.meta?.ftsUserBody ?? "",
          item.meta?.parentConversationId ?? "",
          item.meta?.agentName ?? "",
          item.meta?.groupId ?? "",
          String(item.meta?.nestingDepth ?? 0),
          item.history?.firstPrompt ?? "",
          item.history?.endedAt ?? "",
        ].join("|");
        let result: ParsedAntigravityTranscript | null = null;
        let authoritativeTx: FileInfo | null = item.transcriptFile;
        let previewTx: FileInfo | null = item.transcriptFile;
        const parseTx = async (tx: FileInfo): Promise<ParsedAntigravityTranscript | null> => {
          const { path, size, mtimeMs } = tx;
          const cached = this.parsed.get(path);
          if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.metaHash === metaHash) {
            return {
              parsed: cached.value,
              subagentCount: cached.subagentCount,
              requestIds: cached.requestIds,
              nonModelErrorIds: cached.nonModelErrorIds,
            };
          }
          try {
            const parsedTx = await parseAntigravityTranscript(path, item.sessionId, item.meta, item.history);
            this.parsed.set(path, {
              size,
              mtimeMs,
              metaHash,
              value: parsedTx.parsed,
              subagentCount: parsedTx.subagentCount,
              requestIds: parsedTx.requestIds,
              nonModelErrorIds: parsedTx.nonModelErrorIds,
            });
            return parsedTx;
          } catch {
            warn("unreadable_file", path);
            return null;
          }
        };
        if (item.transcriptFile && !item.isShell) {
          result = await parseTx(item.transcriptFile);
          // Consult & cache transcript_full.jsonl whenever compact failed, is damaged, lacks model
          // requests, lacks an explicit parent (`!p.parentExplicit`, so an inferred compact sender
          // never masks an explicit full spawn), or is missing role/conversation fields.
          let shouldCheckFull = !result;
          if (result) {
            const p = result.parsed;
            shouldCheckFull =
              p.badLines > 0 ||
              result.requestIds.length === 0 ||
              !p.parentExplicit ||
              !p.agentRole ||
              p.userMessages === 0 ||
              p.assistantMessages === 0 ||
              !p.firstPrompt;
          }
          if (
            shouldCheckFull &&
            item.fullTranscriptFile &&
            item.fullTranscriptFile.path !== item.transcriptFile.path &&
            item.fullTranscriptFile.size > 0
          ) {
            const fullResult = await parseTx(item.fullTranscriptFile);
            if (fullResult) {
              if (!result) {
                result = fullResult;
                authoritativeTx = item.fullTranscriptFile;
                previewTx = item.fullTranscriptFile;
              } else {
                const cp = result.parsed;
                const fp = fullResult.parsed;
                const compactMsgs = cp.userMessages + cp.assistantMessages;
                const fullMsgs = fp.userMessages + fp.assistantMessages;
                // Require one-to-one multiset occurrence coverage so reused-step responses cannot be
                // collapsed into a single Set entry when deciding whether full covers damaged compact.
                const fullCoversCompact =
                  coversMultiset(fullResult.requestIds, result.requestIds) &&
                  coversMultiset(fullResult.nonModelErrorIds, result.nonModelErrorIds);
                // Honor the single-authoritative-transcript telemetry contract (`server/usage.test.ts`):
                // keep `transcript.jsonl` as the sole telemetry stream whenever it parses cleanly
                // (`badLines === 0`) and already contains model requests. Switch telemetry to
                // `transcript_full.jsonl` ONLY when compact has 0 model requests (e.g. USER_INPUT-only
                // stub) or is damaged (`badLines > 0`) and full is cleaner while covering compact's
                // requests/errors. `transcript_full.jsonl` still enriches missing hierarchy/role/prompt
                // metadata and conversation preview without altering telemetry.
                const switchTelemetryToFull =
                  (result.requestIds.length === 0 && fullResult.requestIds.length > 0) ||
                  (cp.badLines > 0 && fp.badLines < cp.badLines && fullCoversCompact);
                if (switchTelemetryToFull) {
                  authoritativeTx = item.fullTranscriptFile;
                  previewTx = item.fullTranscriptFile;
                } else if (fullMsgs > compactMsgs || (cp.userMessages === 0 && fp.userMessages > 0)) {
                  previewTx = item.fullTranscriptFile;
                }
                const fullGainsHierarchy =
                  (!cp.parentSessionId && Boolean(fp.parentSessionId)) ||
                  (!cp.parentExplicit && fp.parentExplicit && Boolean(fp.parentSessionId)) ||
                  (!cp.agentRole && Boolean(fp.agentRole)) ||
                  (!cp.swarmId && Boolean(fp.swarmId));
                const fullGainsConversation =
                  fullMsgs > compactMsgs ||
                  (cp.userMessages === 0 && fp.userMessages > 0) ||
                  (cp.assistantMessages === 0 && fp.assistantMessages > 0) ||
                  (!cp.firstPrompt && Boolean(fp.firstPrompt)) ||
                  (!cp.aiTitle && Boolean(fp.aiTitle)) ||
                  (!cp.summary && Boolean(fp.summary)) ||
                  (!cp.cwd && Boolean(fp.cwd));
                if (switchTelemetryToFull) {
                  result = {
                    parsed: mergeAntigravityMissing(fp, cp),
                    subagentCount: Math.max(result.subagentCount, fullResult.subagentCount),
                    requestIds: fullResult.requestIds,
                    nonModelErrorIds: fullResult.nonModelErrorIds,
                  };
                } else if (fullGainsHierarchy || fullGainsConversation) {
                  result = {
                    parsed: mergeAntigravityMissing(cp, fp),
                    subagentCount: Math.max(result.subagentCount, fullResult.subagentCount),
                    requestIds: result.requestIds,
                    nonModelErrorIds: result.nonModelErrorIds,
                  };
                }
              }
            }
          }
          if (!result) result = metadataOnlyTranscript(item.sessionId, item.meta, item.history);
        } else {
          result = metadataOnlyTranscript(item.sessionId, item.meta, item.history);
        }
        if (result) {
          parsedMap.set(item, {
            parsed: result.parsed,
            extraSubagents: result.subagentCount,
            authoritativeTx,
            previewTx,
          });
        }
      }
      done += 1;
      onProgress?.(done, pending.length);
    });

    // Pre-measure Claude session dirs and non-shell Antigravity brain dirs in parallel.
    const dirMeasureJobs: Array<{ dir: string; anchor: string; countSubagents: boolean; knownSubagentCount: number }> = [];
    for (const item of pending) {
      if (!parsedMap.has(item)) continue;
      if (item.kind === "claude" && item.hasDir) {
        const sessionDir = join(item.projectPath, item.sessionId);
        seenDirs.add(sessionDir);
        const anchor = `${item.transcript.size}:${item.transcript.mtimeMs}|${item.subagentSignature}`;
        dirMeasureJobs.push({ dir: sessionDir, anchor, countSubagents: true, knownSubagentCount: item.subagentFiles.length });
      } else if (item.kind === "antigravity" && item.brainDir && !item.isShell) {
        seenDirs.add(item.brainDir);
        const anchor = `${item.dbFile?.size ?? 0}:${item.dbFile?.mtimeMs ?? 0}:${item.transcriptFile?.size ?? 0}:${item.transcriptFile?.mtimeMs ?? 0}:${item.fullTranscriptFile?.size ?? 0}:${item.fullTranscriptFile?.mtimeMs ?? 0}`;
        dirMeasureJobs.push({ dir: item.brainDir, anchor, countSubagents: false, knownSubagentCount: 0 });
      }
    }
    const measuredDirs = new Map<string, { bytes: number; newestMs: number; subagentCount: number }>();
    await mapLimit(dirMeasureJobs, 16, async (job) => {
      measuredDirs.set(
        job.dir,
        await this.measureSessionDir(job.dir, job.anchor, job.countSubagents, warn, job.knownSubagentCount),
      );
    });

    const sessions = new Map<string, CatalogSession>();
    const bySessionId = new Map<string, string[]>();
    const claudeDirVotes = new Map<string, Map<string, number>>();
    const claudeRaw: CatalogSession[] = [];

    for (const item of pending) {
      const entry = parsedMap.get(item);
      if (!entry) continue;
      const { parsed, extraSubagents } = entry;

      if (item.kind === "claude") {
        const key = sessionKey(item.root.id, item.projectDir, item.sessionId, "claude");
        let sessionDir: string | null = null;
        let sessionDirBytes = 0;
        let sessionDirNewestMs = 0;
        let subagentCount = 0;
        if (item.hasDir) {
          sessionDir = join(item.projectPath, item.sessionId);
          const measured = measuredDirs.get(sessionDir);
          if (measured) {
            sessionDirBytes = measured.bytes;
            sessionDirNewestMs = measured.newestMs;
            subagentCount = measured.subagentCount;
          }
        }
        const normalized = normalizeCwd(parsed.cwd);
        const dirGroupKey = `${item.root.id}/${item.projectDir}`;
        if (normalized) {
          const votes = claudeDirVotes.get(dirGroupKey) ?? new Map<string, number>();
          votes.set(normalized, (votes.get(normalized) ?? 0) + 1);
          claudeDirVotes.set(dirGroupKey, votes);
        }
        const catalogSession: CatalogSession = {
          key,
          provider: "claude",
          root: item.root,
          projectDir: item.projectDir,
          projectKey: normalized ? `cwd:${normalized}` : `dir:claude/${item.root.id}/${item.projectDir}`,
          projectLabel: normalized || item.projectDir,
          projectPath: item.projectPath,
          sessionId: item.sessionId,
          transcript: item.transcript,
          antigravityTranscriptPath: null,
          isShell: false,
          embedded: false,
          sessionDir,
          sessionDirBytes,
          sessionDirNewestMs,
          extraBytes: 0,
          extraNewestMs: 0,
          subagentCount: subagentCount + item.legacy.length,
          legacyAgents: item.legacy,
          claudeSubagentFiles: item.subagentFiles,
          claudeSubagentKeys: item.subagentKeys,
          claudeSubagentTreeIncomplete: item.subagentTreeIncomplete,
          parsed,
        };
        claudeRaw.push(catalogSession);
        sessions.set(key, catalogSession);
        const lookup = sessionIdLookupKey("claude", item.sessionId);
        bySessionId.set(lookup, [...(bySessionId.get(lookup) ?? []), key]);
      } else if (item.kind === "claude-subagent") {
        const key = claudeSubagentKey(item);
        const normalized = normalizeCwd(parsed.cwd);
        const catalogSession: CatalogSession = {
          key,
          provider: "claude",
          root: item.root,
          projectDir: item.projectDir,
          projectKey: normalized ? `cwd:${normalized}` : `dir:claude/${item.root.id}/${item.projectDir}`,
          projectLabel: normalized || item.projectDir,
          projectPath: item.projectPath,
          sessionId: item.subagentId,
          transcript: item.transcript,
          antigravityTranscriptPath: null,
          isShell: false,
          embedded: item.embedded,
          parentKeyHint: item.parentKeyHint ?? undefined,
          metaFile: item.metaFile ?? undefined,
          sessionDir: null,
          sessionDirBytes: 0,
          sessionDirNewestMs: 0,
          extraBytes: item.metaFile?.size ?? 0,
          extraNewestMs: item.metaFile?.mtimeMs ?? 0,
          subagentCount: 0,
          legacyAgents: [],
          parsed,
        };
        claudeRaw.push(catalogSession);
        sessions.set(key, catalogSession);
        if (!item.embedded) {
          const lookup = sessionIdLookupKey("claude", item.subagentId);
          bySessionId.set(lookup, [...(bySessionId.get(lookup) ?? []), key]);
        }
      } else if (item.kind === "codex") {
        const canonicalId = parsed.sessionIds[0] && SAFE_SEGMENT.test(parsed.sessionIds[0]) ? parsed.sessionIds[0] : item.sessionId;
        let key = sessionKey(item.root.id, item.relDir, canonicalId, "codex");
        if (sessions.has(key)) {
          key = sessionKey(item.root.id, item.relDir, toRelative(item.root.real, item.transcript.path).replace(/\.jsonl$/, ""), "codex");
        }
        const normalized = normalizeCwd(parsed.cwd);
        const catalogSession: CatalogSession = {
          key,
          provider: "codex",
          root: item.root,
          projectDir: item.relDir,
          projectKey: normalized ? `cwd:${normalized}` : `dir:codex/${item.root.id}/${item.relDir}`,
          projectLabel: normalized || item.relDir,
          projectPath: dirname(item.transcript.path),
          sessionId: canonicalId,
          codexVendor: item.meta?.modelProvider,
          codexArchived: item.relDir === "archived_sessions" || item.relDir.startsWith("archived_sessions/"),
          transcript: item.transcript,
          antigravityTranscriptPath: null,
          isShell: false,
          embedded: false,
          sessionDir: null,
          sessionDirBytes: 0,
          sessionDirNewestMs: 0,
          extraBytes: 0,
          extraNewestMs: item.lockMtimeMs,
          subagentCount: 0,
          legacyAgents: [],
          parsed,
        };
        sessions.set(key, catalogSession);
        const lookup = sessionIdLookupKey("codex", canonicalId);
        bySessionId.set(lookup, [...(bySessionId.get(lookup) ?? []), key]);
      } else {
        const key = sessionKey(item.root.id, "conversations", item.sessionId, "antigravity");
        let brainBytes = 0;
        let brainNewestMs = 0;
        if (item.brainDir && !item.isShell) {
          const measured = measuredDirs.get(item.brainDir);
          if (measured) {
            brainBytes = measured.bytes;
            brainNewestMs = measured.newestMs;
          }
        }
        const authoritativeTx = entry.authoritativeTx ?? item.transcriptFile;
        const previewTx = entry.previewTx ?? authoritativeTx;
        // Never double-count transcript bytes that are already measured inside brainDir (sessionDirBytes).
        const primary: FileInfo =
          item.dbFile ??
          (item.brainDir
            ? {
                path: authoritativeTx?.path ?? item.brainDir,
                size: 0,
                mtimeMs: Math.max(brainNewestMs, authoritativeTx?.mtimeMs ?? 0, previewTx?.mtimeMs ?? 0),
              }
            : { path: join(item.root.real, "conversations", `${item.sessionId}.db`), size: 0, mtimeMs: 0 });
        const extraBytes = (item.annotationFile?.size ?? 0) + (item.presenceFile?.size ?? 0);
        const extraNewestMs = Math.max(
          item.annotationFile?.mtimeMs ?? 0,
          item.presenceFile?.mtimeMs ?? 0,
          authoritativeTx?.mtimeMs ?? 0,
          previewTx?.mtimeMs ?? 0,
        );
        const normalized = normalizeCwd(parsed.cwd);
        const fallbackLabel = item.meta?.projectId || "antigravity";
        const catalogSession: CatalogSession = {
          key,
          provider: "antigravity",
          root: item.root,
          projectDir: "conversations",
          projectKey: normalized ? `cwd:${normalized}` : `dir:antigravity/${item.root.id}/${fallbackLabel}`,
          projectLabel: normalized || fallbackLabel,
          projectPath: join(item.root.real, "conversations"),
          sessionId: item.sessionId,
          transcript: primary,
          antigravityTranscriptPath: authoritativeTx?.path ?? null,
          antigravityPreviewPath: previewTx && previewTx.path !== authoritativeTx?.path ? previewTx.path : null,
          antigravityDatabase: item.dbFile ?? undefined,
          antigravityStatus: item.meta?.nativeStatus
            ? { steps: item.meta.numSteps, ...item.meta.nativeStatus }
            : undefined,
          antigravityFallbackPreview: authoritativeTx ? undefined : fallbackAntigravityPreview(item.history, item.meta),
          isShell: item.isShell,
          embedded: false,
          sessionDir: item.brainDir,
          sessionDirBytes: brainBytes,
          sessionDirNewestMs: brainNewestMs,
          extraBytes,
          extraNewestMs,
          subagentCount: extraSubagents,
          legacyAgents: [],
          parsed,
        };
        sessions.set(key, catalogSession);
        const lookup = sessionIdLookupKey("antigravity", item.sessionId);
        bySessionId.set(lookup, [...(bySessionId.get(lookup) ?? []), key]);
      }
    }

    // Drop cached entries for files and directories that no longer exist, including deleted sessions.
    for (const path of this.parsed.keys()) if (!seenPaths.has(path)) this.parsed.delete(path);
    for (const path of this.legacy.keys()) if (!seenPaths.has(path)) this.legacy.delete(path);
    for (const dir of this.dirSizes.keys()) if (!seenDirs.has(dir)) this.dirSizes.delete(dir);

    // For Claude sessions without an explicit cwd (e.g. empty summary-only transcripts), inherit
    // the majority cwd of their project directory so they stay grouped with their project.
    for (const session of claudeRaw) {
      if (session.parsed.cwd) continue;
      const votes = claudeDirVotes.get(`${session.root.id}/${session.projectDir}`);
      if (!votes) continue;
      const best = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      if (best) {
        session.projectKey = `cwd:${best[0]}`;
        session.projectLabel = best[0];
      }
    }

    return { roots, sessions, bySessionId, warnings };
  }
}

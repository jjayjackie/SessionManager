import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type {
  PaseoAgentDeletePreviewEntry,
  PaseoAgentSessionCleanup,
  PaseoAgentSessionOutcome,
  PaseoAgentsPreviewDeleteOutput,
} from "../shared/agents-schema";
import type {
  ConversationContentOutput,
  ConversationContentQuery,
  ConversationOutput,
  ConversationQuery,
  ConversationStepsOutput,
  ConversationStepsQuery,
} from "../shared/conversation-schema";
import { clip, computeCacheHitRate } from "../shared/format";
import {
  PROVIDERS,
  type DetailOutput,
  type ListOutput,
  type ListQuery,
  type MatchingKeysOutput,
  type OperationOutput,
  type OperationResult,
  type PreviewItem,
  type PreviewOutput,
  type ProjectSummary,
  type ProviderCounts,
  type ProviderId,
  type ReasonCode,
  type RootInfo,
  type SessionState,
  type SessionSummary,
  type TrashListOutput,
} from "../shared/schema";
import type { SwarmStatusOutput, SwarmStatusQuery } from "../shared/swarm-schema";
import type {
  AgentTelemetryOutput,
  AgentTelemetryQuery,
  UsageOutput,
  UsageQuery,
} from "../shared/usage-schema";
import { readAntigravityPreview } from "./antigravity-parser";
import { createPlanContext, planSession, type PlannedFile } from "./artifacts";
import { readCodexPreview } from "./codex-parser";
import { ConversationReader } from "./conversation";
import {
  antigravityPresenceLockMtime,
  codexLockExists,
  codexLockMtime,
  codexLockSessionIds,
  createAntigravityLiveChecker,
  createClaudeLiveChecker,
  createPaseoLiveIndex,
  extractProviderProfiles,
  hasRunningPaseoAgentForSession,
  isAntigravitySessionLive,
  liveSessionIds,
  paseoAgentById,
  paseoAgentsSnapshot,
  processAlive,
  readPaseoProviderProfiles,
  resolveCanonicalProvider,
  resolveProviderProfileDir,
  unwrapNativeSessionId,
  type AliveCheck,
  type PaseoAgent,
  type PaseoAgentRecord,
  type PaseoAgentsSnapshot,
  type PaseoLiveIndex,
  type ProviderProfileEntry,
} from "./live";
import { emptyTranscript, readPreview } from "./parser";
import type { PaseoAgentsApiLike } from "./paseo-agents";
import { discoverRoots, expandHome, paseoHome, rootId, type AgentRoot } from "./roots";
import { assertContained, isInside, mapConcurrent, sameBigIntStat, SAFE_SEGMENT, toRelative, treeSize, UnsafePathError } from "./safety";
import {
  inspectClaudeSubagentsTree,
  normalizeCwd,
  PROJECT_DIR,
  Scanner,
  sessionIdLookupKey,
  sessionKey,
  type CatalogSession,
  type DirBigIntSig,
  type FileInfo,
  type ScanResult,
} from "./scanner";
import { BatchIndexSession } from "./sessions-index";
import { querySqliteReadOnly } from "./sqlite";
import { emptySwarmStatus, hasSwarmForSession, SwarmReader, type SwarmCatalogHint } from "./swarm";
import { buildTelemetry, summarizeTelemetry, TelemetryReader, type ParsedTelemetry } from "./telemetry";
import {
  openRegularReadNoFollow,
  OperationError,
  PartialRestoreError,
  PartialTrashError,
  Trash,
} from "./trash";
import { aggregateUsage, type CatalogUsageRequest } from "./usage";

async function antigravityPlanSignature(session: CatalogSession): Promise<{ dir: BigIntStats; anchor: BigIntStats } | null> {
  if (session.provider !== "antigravity" || !session.sessionDir) return null;
  const anchorPath = session.antigravityTranscriptPath ?? session.transcript.path;
  try {
    const [dir, anchor] = await Promise.all([
      lstat(session.sessionDir, { bigint: true }),
      lstat(anchorPath, { bigint: true }),
    ]);
    return dir.isDirectory() && anchor.isFile() ? { dir, anchor } : null;
  } catch {
    return null;
  }
}

function computeMatchRevision(inProject: readonly { actionableKeys: readonly string[] }[]): string {
  const allKeys: string[] = [];
  for (const item of inProject) {
    for (const key of item.actionableKeys) allKeys.push(key);
  }
  allKeys.sort();
  const hash = createHash("sha256");
  hash.update(String(allKeys.length));
  for (const key of allKeys) {
    hash.update("\0");
    hash.update(key);
  }
  return hash.digest("hex").slice(0, 16);
}

export const RECENT_MS = 90_000;
const STALE_MS = 15_000;
const DETAIL_MISS_REFRESH_DEBOUNCE_MS = 1_500;
const TRASH_CACHE_MS = 15_000;
const FIRST_WAIT_MS = 4_000;
const ROOTS_CACHE_MS = 60_000;
const PROFILES_CACHE_MS = 60_000;
const DIRECT_MISS_TTL_MS = 20_000;
const DIR_LIST_CACHE_MS = 15_000;
const CLAUDE_LIVE_TTL_MS = 8_000;
const MAX_DIRECT_TARGET_CACHE = 128;
const MAX_DIRECT_MISS_CACHE = 256;
const MAX_DIR_LIST_CACHE = 64;
const MAX_CLAUDE_LIVE_CACHE = 32;
const MAX_SWARM_ROSTER_BYTES = 512 * 1024;
const CLEANUP_BATCH_GROUP_TTL_MS = 60_000;

export interface CatalogTreeStats {
  key: string | null;
  provider: ProviderId | null;
  linkedSessionCount: number;
  linkedSubagentCount: number;
  hasSwarm: boolean;
  ambiguousRoot?: boolean;
}

export interface PreviewSessionTreeInput {
  agentId: string;
  provider: ProviderId;
  providerProfile?: string;
  providerProfileDir?: string;
  sessionId: string;
  cwd?: string;
}

export interface DeleteSessionTreeInput {
  provider: ProviderId;
  providerProfile?: string;
  providerProfileDir?: string;
  sessionId: string;
  cwd?: string;
  excludePaseoAgentId?: string;
  deadlineMs?: number;
  expectedRootKey?: string | null;
}

export interface DeleteSessionTreesOptions {
  deadlineMs?: number;
  expectedSessionKeys?: readonly string[];
  cleanupBatchGroupId?: string;
}

export interface DeleteSessionTreesBatchResult {
  results: PaseoAgentSessionCleanup[];
  deletedSessionsCount: number;
  blockedSessionsCount: number;
  failedSessionsCount: number;
  sessionOutcomes: Record<string, PaseoAgentSessionOutcome>;
}

class CleanupTimeoutError extends Error {
  constructor() {
    super("Cleanup timeout budget expired before commit");
    this.name = "CleanupTimeoutError";
  }
}

class CleanupPlanChangedError extends Error {
  constructor() {
    super("Session tree changed before source claim");
    this.name = "CleanupPlanChangedError";
  }
}

function normalizeCanonicalRootPath(rootPath: string): string {
  if (!rootPath) return "";
  if (process.platform === "win32") {
    const stripped = rootPath.replace(/[\\/]+$/, "");
    return (stripped || rootPath).toLowerCase();
  }
  if (rootPath === "/") return "/";
  return rootPath.replace(/\/+$/, "");
}

function sameCanonicalRoot(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizeCanonicalRootPath(a) === normalizeCanonicalRootPath(b);
}

function sameDirBigIntSig(a: DirBigIntSig, b: DirBigIntSig): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size
  );
}

async function statRealDirBigInt(dirPath: string): Promise<DirBigIntSig | null> {
  try {
    const info = await lstat(dirPath, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    return { dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size };
  } catch {
    return null;
  }
}

async function verifyClaudeSubagentsAtClaim(
  session: CatalogSession,
  expectedKeySet?: ReadonlySet<string> | null,
  realpathCache?: Map<string, Promise<string>>,
  targetDirPath = session.sessionDir,
): Promise<void> {
  if (session.provider !== "claude" || session.embedded || !session.sessionDir || !targetDirPath) return;
  const sessionDirSig = await statRealDirBigInt(targetDirPath);
  if (!sessionDirSig) {
    throw new CleanupPlanChangedError();
  }
  const origSubagentsDir = join(session.sessionDir, "subagents");
  const subagentsDir = join(targetDirPath, "subagents");
  const scannedRelPaths = new Set((session.claudeSubagentFiles ?? []).map((f) => relative(origSubagentsDir, f.path)));
  const inspection = await inspectClaudeSubagentsTree({
    root: session.root,
    projectDir: session.projectDir,
    parentSessionId: session.sessionId,
    subagentsDir,
    realpathCache,
    collectDirSigs: true,
  });
  // Conservatively block the directory move if ANY directory or transcript under `subagents/`
  // could not be inspected cleanly (`EACCES`, symlink, non-dir file, depth, containment failure).
  if (inspection.incomplete) {
    throw new CleanupPlanChangedError();
  }
  for (const item of inspection.items) {
    const relPath = relative(subagentsDir, item.file.path);
    if (!scannedRelPaths.has(relPath)) {
      throw new CleanupPlanChangedError();
    }
    if (expectedKeySet && !expectedKeySet.has(item.key)) {
      throw new CleanupPlanChangedError();
    }
  }
  // Revalidate directory signatures immediately before returning so any concurrent mutation
  // inside `targetDirPath` or `subagents/` after live checks & tree walk fails closed!
  const postSessionDirSig = await statRealDirBigInt(targetDirPath);
  if (!postSessionDirSig || !sameDirBigIntSig(postSessionDirSig, sessionDirSig)) {
    throw new CleanupPlanChangedError();
  }
  if (inspection.subagentsAbsent) {
    try {
      await lstat(subagentsDir);
      throw new CleanupPlanChangedError();
    } catch (error) {
      if (error instanceof CleanupPlanChangedError) throw error;
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code !== "ENOENT") {
        throw new CleanupPlanChangedError();
      }
    }
  } else {
    if (!inspection.dirSigs || !inspection.dirSigs.has(subagentsDir)) {
      throw new CleanupPlanChangedError();
    }
    for (const [dirPath, expectedSig] of inspection.dirSigs) {
      const postSig = await statRealDirBigInt(dirPath);
      if (!postSig || !sameDirBigIntSig(postSig, expectedSig)) {
        throw new CleanupPlanChangedError();
      }
    }
  }
}

/**
 * Confirms `<projectDir>/<sessionId>` (and its `subagents/` child) is strictly absent (`ENOENT`)
 * whenever a Claude parent session is being deleted WITHOUT a `"session-dir"` entry in the move plan.
 * Allows transcript deletion ONLY on confirmed `ENOENT`; if `lstat` succeeds (dir/symlink exists!) OR
 * fails with any non-`ENOENT` error (`EACCES`, `EPERM`, etc.), throws `CleanupPlanChangedError` so
 * parent transcript and any subagent tree remain intact!
 */
async function assertClaudeSessionDirConfirmedAbsent(session: CatalogSession): Promise<void> {
  if (session.provider !== "claude" || session.embedded) return;
  const candidateDir = join(dirname(session.transcript.path), session.sessionId);
  try {
    await lstat(candidateDir);
    throw new CleanupPlanChangedError();
  } catch (error) {
    if (error instanceof CleanupPlanChangedError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code !== "ENOENT") {
      throw new CleanupPlanChangedError();
    }
  }
  const candidateSubDir = join(candidateDir, "subagents");
  try {
    await lstat(candidateSubDir);
    throw new CleanupPlanChangedError();
  } catch (error) {
    if (error instanceof CleanupPlanChangedError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new CleanupPlanChangedError();
    }
  }
}

type CatalogMatchResult =
  | { status: "matched"; session: CatalogSession }
  | { status: "not_found" }
  | { status: "ambiguous_root" };

interface AgentTreeCollection {
  standaloneTargets: CatalogSession[];
  embeddedCountByParent: Map<string, number>;
  embeddedKeysByParent: Map<string, string[]>;
  allSessionKeys: string[];
  hasSwarm: boolean;
}

interface CoordinatorSwarmDiscovery {
  verifiedCoordinator: boolean;
  workerIds: string[];
}

function emptySessionCleanup(
  skippedReason: string | null = null,
  resolvedSessionKey: string | null = null,
  resolvedSessionKeys: string[] = [],
): PaseoAgentSessionCleanup {
  return {
    matchedCount: 0,
    deletedCount: 0,
    embeddedCount: 0,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: false,
    partialTrash: false,
    timedOut: skippedReason === "timeout_budget",
    planChangedCount: 0,
    ambiguousRoot: skippedReason === "ambiguous_root",
    notFound: skippedReason === "not_found",
    invalidSessionId: skippedReason === "invalid_session_id",
    skippedReason,
    resolvedSessionKey,
    resolvedSessionKeys,
  };
}

function findExpectedSessionKeyHint(
  provider: ProviderId,
  sessionId: string,
  expectedKeySet: ReadonlySet<string> | null,
  resolvedProfileDirReal?: string | null,
): { resolvedSessionKey: string | null; resolvedSessionKeys: string[] } {
  if (!expectedKeySet || expectedKeySet.size === 0 || !sessionId) {
    return { resolvedSessionKey: null, resolvedSessionKeys: [] };
  }
  const suffix = `/${sessionId}`;
  const profileRootId =
    typeof resolvedProfileDirReal === "string" && resolvedProfileDirReal.trim().length > 0
      ? rootId(resolvedProfileDirReal, provider)
      : null;
  const matches: string[] = [];
  for (const key of expectedKeySet) {
    if (!key.endsWith(suffix)) continue;
    if (provider === "claude") {
      if (key.startsWith("codex/") || key.startsWith("antigravity/")) continue;
      if (
        key.includes("/subagent/") ||
        key.includes("/subagent-nested/") ||
        key.includes("/legacy-subagent/") ||
        key.includes("/subagent-hash/")
      ) {
        continue;
      }
      if (profileRootId && !key.startsWith(`${profileRootId}/`)) continue;
      matches.push(key);
    } else {
      const prefix = profileRootId ? `${provider}/${profileRootId}/` : `${provider}/`;
      if (!key.startsWith(prefix)) continue;
      matches.push(key);
    }
  }
  // Strictly unambiguous hint only: if >= 2 roots share `(provider, sessionId)`, return null/empty
  // so multi-root `not_found` never suppresses a warning using the wrong root!
  if (matches.length !== 1) {
    return { resolvedSessionKey: null, resolvedSessionKeys: [] };
  }
  return {
    resolvedSessionKey: matches[0],
    resolvedSessionKeys: [matches[0]],
  };
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

async function verifyNonSymlinkDirChain(dirs: readonly string[]): Promise<boolean> {
  for (const dirPath of dirs) {
    try {
      const info = await lstat(dirPath);
      if (info.isSymbolicLink() || !info.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const COORDINATOR_ID_KEYS = [
  "coordinator_conversation_id",
  "coordinatorConversationId",
  "coordinator_session_id",
  "coordinatorSessionId",
  "coordinator_id",
  "coordinatorId",
] as const;

function inspectCoordinatorMeta(parsed: unknown, rootSessionId: string): "match" | "conflict" | "none" {
  const rootObj = asPlainObject(parsed);
  if (!rootObj) return "none";
  let matched = false;
  for (const key of COORDINATOR_ID_KEYS) {
    const rawCoord = rootObj[key];
    if (typeof rawCoord === "string") {
      const coordId = unwrapNativeSessionId(rawCoord);
      if (coordId && coordId !== rootSessionId) return "conflict";
      if (coordId === rootSessionId) matched = true;
    }
  }
  return matched ? "match" : "none";
}

function extractCoordinatorSwarmWorkerIds(
  parsed: unknown,
  rootSessionId: string,
  externalCoordinatorProof = false,
): { verifiedCoordinator: boolean; conflict: boolean; workerIds: string[] } {
  const metaStatus = inspectCoordinatorMeta(parsed, rootSessionId);
  if (metaStatus === "conflict") {
    return { verifiedCoordinator: false, conflict: true, workerIds: [] };
  }
  let provenCoordinator = metaStatus === "match";

  const rootObj = asPlainObject(parsed);
  const entries: Record<string, unknown>[] = [];
  const collectFromContainer = (container: unknown) => {
    if (Array.isArray(container)) {
      for (const item of container) {
        const rec = asPlainObject(item);
        if (rec) entries.push(rec);
      }
    } else {
      const map = asPlainObject(container);
      if (map) {
        for (const value of Object.values(map)) {
          const rec = asPlainObject(value);
          if (rec) entries.push(rec);
        }
      }
    }
  };

  if (Array.isArray(parsed)) {
    collectFromContainer(parsed);
  } else if (rootObj) {
    if ("members" in rootObj) collectFromContainer(rootObj.members);
    if ("roster" in rootObj) collectFromContainer(rootObj.roster);
    if (!("members" in rootObj) && !("roster" in rootObj)) {
      collectFromContainer(rootObj);
    }
  }

  // Pass 1: Refuse on any conflicting coordinator/worker assignment, and require POSITIVE proof
  // identifying `rootSessionId` as the coordinator before trusting any external worker IDs.
  for (const rec of entries) {
    const cid = unwrapNativeSessionId(rec.conversation_id) || unwrapNativeSessionId(rec.conversationId) || "";
    const role = typeof rec.role === "string" ? rec.role.trim().toLowerCase() : "";
    if (role === "coordinator") {
      if (cid && cid !== rootSessionId) {
        return { verifiedCoordinator: false, conflict: true, workerIds: [] };
      }
      if (cid === rootSessionId) {
        provenCoordinator = true;
      }
    } else if (cid === rootSessionId && role) {
      return { verifiedCoordinator: false, conflict: true, workerIds: [] };
    }
  }

  if (!provenCoordinator && !externalCoordinatorProof) {
    return { verifiedCoordinator: false, conflict: false, workerIds: [] };
  }

  // Pass 2: Collect unique, safe worker conversation IDs excluding `rootSessionId` and coordinators.
  const workerIds = new Set<string>();
  for (const rec of entries) {
    const cid = unwrapNativeSessionId(rec.conversation_id) || unwrapNativeSessionId(rec.conversationId) || "";
    const role = typeof rec.role === "string" ? rec.role.trim().toLowerCase() : "";
    if (!cid || cid === rootSessionId || role === "coordinator") continue;
    if (!SAFE_SEGMENT.test(cid)) continue;
    workerIds.add(cid);
  }
  return { verifiedCoordinator: true, conflict: false, workerIds: [...workerIds] };
}

/**
 * Reads an Antigravity `.system_generated/swarm/<fileName>` JSON file with full TOCTOU & size protection:
 * - Requires both `O_NOFOLLOW` and `O_DIRECTORY`; conservatively returns `null` if unavailable on platform;
 * - Pins every ancestor directory from `rootReal` down to `swarmDir` via `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`
 *   FDs and verifies `(dev, ino)` continuity before and after opening the file;
 * - Opens file with `O_NOFOLLOW`, validates regular file & bounded size, post-open re-verifies pinned dir
 *   `(dev, ino)`, `realpath(dirname(filePath))` containment in `realpath(rootReal)`, and `lstat(filePath)`
 *   matching `(fhStat.dev, fhStat.ino)`;
 * - Reads at most `MAX_SWARM_ROSTER_BYTES + 1` bytes via a bounded `fh.read()` loop (never unbounded `readFile`).
 */
async function readSafeSwarmJsonFile(
  rootReal: string,
  dirChain: readonly string[],
  filePath: string,
): Promise<unknown | null> {
  const oNoFollow = constants.O_NOFOLLOW;
  const oDirectory = constants.O_DIRECTORY;
  if (typeof oNoFollow !== "number" || oNoFollow === 0 || typeof oDirectory !== "number" || oDirectory === 0) {
    return null;
  }

  const pinnedDirs: { path: string; handle: FileHandle; dev: number; ino: number }[] = [];
  let handle: FileHandle | undefined;
  try {
    // Open and pin every ancestor directory with O_DIRECTORY | O_NOFOLLOW and verify lstat (dev, ino).
    for (const dirPath of dirChain) {
      const preDir = await lstat(dirPath);
      if (preDir.isSymbolicLink() || !preDir.isDirectory()) return null;
      const dirHandle = await open(dirPath, constants.O_RDONLY | oDirectory | oNoFollow);
      try {
        const fdStat = await dirHandle.stat();
        if (!fdStat.isDirectory() || fdStat.dev !== preDir.dev || fdStat.ino !== preDir.ino) {
          await dirHandle.close().catch(() => undefined);
          return null;
        }
        pinnedDirs.push({ path: dirPath, handle: dirHandle, dev: fdStat.dev, ino: fdStat.ino });
      } catch (err) {
        await dirHandle.close().catch(() => undefined);
        throw err;
      }
    }

    const preInfo = await lstat(filePath);
    if (preInfo.isSymbolicLink() || !preInfo.isFile()) return null;
    await assertContained(rootReal, filePath, "antigravity");

    const opened = await openRegularReadNoFollow(filePath, { dev: preInfo.dev, ino: preInfo.ino });
    handle = opened.fh;
    const fhStat = opened.stat;
    if (!fhStat.isFile() || fhStat.size <= 0 || fhStat.size > MAX_SWARM_ROSTER_BYTES) return null;

    // Post-open TOCTOU re-verification: every pinned ancestor dir still matches (dev, ino),
    // realpath(dirname(filePath)) is contained inside realpath(rootReal), and lstat(filePath) matches FD (dev, ino).
    for (const pinned of pinnedDirs) {
      const postDir = await lstat(pinned.path);
      if (
        postDir.isSymbolicLink() ||
        !postDir.isDirectory() ||
        postDir.dev !== pinned.dev ||
        postDir.ino !== pinned.ino
      ) {
        return null;
      }
    }
    const [canonicalRoot, postDirReal, postInfo] = await Promise.all([
      realpath(rootReal),
      realpath(dirname(filePath)),
      lstat(filePath),
    ]);
    if (!isInside(canonicalRoot, postDirReal)) return null;
    if (
      postInfo.isSymbolicLink() ||
      !postInfo.isFile() ||
      postInfo.dev !== fhStat.dev ||
      postInfo.ino !== fhStat.ino
    ) {
      return null;
    }

    // Bounded read loop capping at MAX_SWARM_ROSTER_BYTES + 1 bytes to guard against post-stat file growth.
    const maxRead = MAX_SWARM_ROSTER_BYTES + 1;
    const chunkSize = Math.min(maxRead, Math.max(4096, Math.min(65_536, fhStat.size + 1)));
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxRead) {
      const remaining = maxRead - total;
      const target = remaining < buf.length ? buf.subarray(0, remaining) : buf;
      const { bytesRead } = await handle.read(target, 0, target.length, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(target.subarray(0, bytesRead)));
      total += bytesRead;
      if (total > MAX_SWARM_ROSTER_BYTES) return null;
    }
    if (total === 0 || total > MAX_SWARM_ROSTER_BYTES) return null;
    const raw = Buffer.concat(chunks, total).toString("utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
    for (let i = pinnedDirs.length - 1; i >= 0; i -= 1) {
      await pinnedDirs[i].handle.close().catch(() => undefined);
    }
  }
}

async function readCoordinatorSwarmDiscovery(
  catalog: Catalog,
  rootSession: CatalogSession,
): Promise<CoordinatorSwarmDiscovery> {
  if (rootSession.provider !== "antigravity" || !SAFE_SEGMENT.test(rootSession.sessionId)) {
    return { verifiedCoordinator: false, workerIds: [] };
  }
  // A session with a parent pointer is a worker/subagent and must NEVER seed external swarm IDs.
  const rootEntry = catalog.indexedByKey.get(rootSession.key);
  const summaryParentKey = rootEntry?.summary.parentKey ?? null;
  const summaryParentId = rootEntry?.summary.parentSessionId ?? null;
  const parsedParentId = rootSession.parsed.parentSessionId || null;
  if (
    summaryParentKey !== null ||
    (summaryParentId !== null && summaryParentId !== rootSession.sessionId) ||
    (parsedParentId !== null && parsedParentId !== rootSession.sessionId)
  ) {
    return { verifiedCoordinator: false, workerIds: [] };
  }

  const rootReal = rootSession.root.real;
  const brainRoot = join(rootReal, "brain");
  const sessionBrainDir = join(brainRoot, rootSession.sessionId);
  const sysGenDir = join(sessionBrainDir, ".system_generated");
  const swarmDir = join(sysGenDir, "swarm");
  const dirChain = [brainRoot, sessionBrainDir, sysGenDir, swarmDir] as const;
  if (!(await verifyNonSymlinkDirChain(dirChain))) {
    return { verifiedCoordinator: false, workerIds: [] };
  }

  let externalProof = false;
  for (const metaFile of ["swarm.json", "plan.json"] as const) {
    const parsedMeta = await readSafeSwarmJsonFile(rootReal, dirChain, join(swarmDir, metaFile));
    if (parsedMeta === null) continue;
    const status = inspectCoordinatorMeta(parsedMeta, rootSession.sessionId);
    if (status === "conflict") {
      return { verifiedCoordinator: false, workerIds: [] };
    }
    if (status === "match") {
      externalProof = true;
    }
  }

  let verifiedCoordinator = externalProof;
  const collected = new Set<string>();
  for (const fileName of ["members.json", "roster.json"] as const) {
    const parsed = await readSafeSwarmJsonFile(rootReal, dirChain, join(swarmDir, fileName));
    if (parsed === null) continue;
    const extracted = extractCoordinatorSwarmWorkerIds(parsed, rootSession.sessionId, externalProof);
    if (extracted.conflict) {
      return { verifiedCoordinator: false, workerIds: [] };
    }
    if (extracted.verifiedCoordinator) {
      verifiedCoordinator = true;
      for (const workerId of extracted.workerIds) {
        collected.add(workerId);
      }
    }
  }

  return {
    verifiedCoordinator,
    workerIds: verifiedCoordinator ? [...collected] : [],
  };
}

export interface ManagerOptions {
  /** Agent data directories; defaults to discovery from the daemon environment and Paseo config. */
  roots?: () => Promise<AgentRoot[]>;
  paseoHome?: string;
  trashDir?: string;
  trash?: Trash;
  now?: () => number;
  alive?: AliveCheck;
  recentMs?: number;
}

interface IndexedSession {
  session: CatalogSession;
  summary: SessionSummary;
  usage: CatalogUsageRequest[];
  telemetrySig: string | null;
  newestMs: number;
  /** Effective human-readable project label (may be inherited from an ancestor session). */
  projectLabel: string;
  /** Lowercased metadata-only haystack (kept separate from `parsed.searchText` to avoid huge concatenations). */
  metaHaystack: string;
}

interface CatalogTelemetry {
  signature: string | null;
  parsed?: ParsedTelemetry;
  previous?: IndexedSession;
}

async function statTelemetryFile(path: string): Promise<FileInfo | "invalid" | null> {
  try {
    const info = await lstat(path);
    return info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } : "invalid";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? null : "invalid";
  }
}

async function catalogTelemetryInputs(session: CatalogSession): Promise<{ signature: string; paths: string[] } | null> {
  const signatureOf = (files: readonly FileInfo[], ...variant: unknown[]) => JSON.stringify([
    session.provider,
    session.sessionId,
    session.root.real,
    files.map(fileTelemetrySignature),
    ...variant,
  ]);
  if (session.provider === "claude") {
    const subagents = session.claudeSubagentFiles;
    if (subagents === undefined) return null;
    const isSubagent = session.parsed.relation === "subagent";
    return {
      signature: signatureOf(
        [session.transcript],
        isSubagent,
        session.legacyAgents.map(fileTelemetrySignature),
        subagents.map(fileTelemetrySignature),
      ),
      paths: isSubagent
        ? [session.transcript.path]
        : [session.transcript, ...session.legacyAgents, ...subagents].map((file) => file.path),
    };
  }
  if (session.provider === "codex") {
    return {
      signature: signatureOf([session.transcript], session.codexVendor ?? ""),
      paths: [session.transcript.path],
    };
  }
  const txPath = session.antigravityTranscriptPath;
  const db = session.antigravityDatabase;
  // Brain-only sessions can have synthetic transcript stats without a ctime.
  const [transcript, wal] = await Promise.all([
    txPath && txPath === session.transcript.path && session.transcript.ctimeMs !== undefined
      ? session.transcript
      : txPath ? statTelemetryFile(txPath) : null,
    db ? statTelemetryFile(`${db.path}-wal`) : null,
  ]);
  if (transcript === "invalid" || (txPath && !transcript) || wal === "invalid") return null;
  const files: FileInfo[] = [];
  if (transcript) files.push(transcript);
  if (db) files.push(db);
  return {
    // A status snapshot can make the reader return data even when the files yield no telemetry.
    signature: signatureOf(
      files,
      Boolean(transcript),
      wal && [wal.size, wal.mtimeMs, wal.ctimeMs ?? null],
      Boolean(session.antigravityStatus),
    ),
    paths: files.map((file) => file.path),
  };
}

function fileTelemetrySignature({ path, size, mtimeMs, ctimeMs }: FileInfo) {
  return [path, size, mtimeMs, ctimeMs ?? null];
}

interface Catalog extends ScanResult {
  scannedAt: number;
  live: Map<string, Set<string>>;
  agents: Map<string, PaseoAgent>;
  agentsSnapshot: PaseoAgentsSnapshot;
  profileRootReals: Map<string, string>;
  coordinatorSwarmCache: Map<string, Promise<CoordinatorSwarmDiscovery>>;
  treeStatsCache: Map<string, Promise<CatalogTreeStats>>;
  indexed: IndexedSession[];
  indexedByKey: Map<string, IndexedSession>;
  rootEntries: IndexedSession[];
  childrenByParent: Map<string, IndexedSession[]>;
  byProvider: ProviderCounts;
  rootInfos: RootInfo[];
  totalProjects: number;
  totalBytes: number;
  damagedCount: number;
  shellCount: number;
  shellBytes: number;
  subSessionCount: number;
}

export function defaultTrashDir(home: string): string {
  return join(home, "plugin-data", "session-manager", "trash");
}

function reasonOf(error: unknown): ReasonCode {
  if (error instanceof OperationError) return error.reason;
  if (error instanceof UnsafePathError) return "unsafe_path";
  return "io_error";
}

function sortValue(session: SessionSummary, sort: ListQuery["sort"]): number | string {
  switch (sort) {
    case "started":
      return session.startedAt ?? "";
    case "size":
      return session.bytes;
    case "messages":
      return session.userMessages + session.assistantMessages;
    case "title":
      return session.title.toLocaleLowerCase();
    default:
      return session.updatedAt;
  }
}

/** Splits a query into lowercase terms; every term must match (AND). */
export function searchTerms(search: string): string[] {
  return search.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
}

function snippetFor(text: string, term: string): string | null {
  const index = text.indexOf(term);
  if (index < 0) return null;
  const start = Math.max(0, index - 60);
  return `${start > 0 ? "…" : ""}${clip(text.slice(start, index + term.length + 100), 180)}`;
}

function emptyProviderCounts(): ProviderCounts {
  return { claude: 0, codex: 0, antigravity: 0 };
}

function providerFromKey(key: string): ProviderId {
  if (key.startsWith("codex/")) return "codex";
  if (key.startsWith("antigravity/")) return "antigravity";
  return "claude";
}

function newestMtimeOf(session: CatalogSession): number {
  return Math.max(
    session.transcript.mtimeMs,
    session.sessionDirNewestMs,
    session.extraNewestMs,
    ...session.legacyAgents.map((file) => file.mtimeMs),
  );
}

/**
 * One instance per plugin installation, i.e. per daemon host. Reads run against the latest
 * pre-indexed catalog; mutations run one at a time and re-verify each session on disk before touching it.
 */
export class SessionManager {
  private readonly scanner = new Scanner();
  private readonly telemetryReader = new TelemetryReader();
  private readonly conversationReader = new ConversationReader();
  private readonly swarmReader = new SwarmReader();
  private readonly trash: Trash;
  private readonly home: string;
  private readonly now: () => number;
  private readonly alive: AliveCheck;
  private readonly recentMs: number;
  private readonly rootsSource: () => Promise<AgentRoot[]>;
  private catalog: Catalog | null = null;
  private scanPromise: Promise<void> | null = null;
  private trashCache: { count: number; bytes: number; at: number } | null = null;
  private rootsCache: { roots: AgentRoot[]; at: number } | null = null;
  private profilesCache: { profiles: Record<string, ProviderProfileEntry>; at: number } | null = null;
  private readonly directTargetCache = new Map<
    string,
    { file: FileInfo; root: AgentRoot; codexVendor?: string; codexArchived?: boolean; agyDb?: FileInfo | null }
  >();
  private readonly directMissCache = new Map<string, number>();
  private readonly dirListCache = new Map<string, { entries: string[]; at: number }>();
  private readonly claudeLiveCache = new Map<string, { ids: Set<string>; at: number }>();
  private readonly inFlightClaudeLive = new Map<string, Promise<Set<string>>>();
  private readonly inFlightTelemetry = new Map<string, Promise<AgentTelemetryOutput>>();
  private lastMissRefreshAt = Number.NEGATIVE_INFINITY;
  private lastFreshBatchGroup: { groupId: string; at: number } | null = null;
  private readonly pendingCatalogDeletions = new Set<string>();
  private pendingCatalogPartial = false;
  private epoch = 0;
  private progress = { done: 0, total: 0 };
  private lock: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private scanFailed = false;

  constructor(options: ManagerOptions = {}) {
    this.home = options.paseoHome ?? paseoHome();
    this.trash = options.trash ?? new Trash(options.trashDir ?? defaultTrashDir(this.home), options.now);
    this.now = options.now ?? Date.now;
    this.alive = options.alive ?? processAlive;
    this.recentMs = options.recentMs ?? RECENT_MS;
    this.rootsSource = options.roots ?? (() => discoverRoots({ paseoHome: this.home }));
  }

  protected onCatalogAssembled(): void {}

  protected createLiveIndex(): Promise<PaseoLiveIndex> {
    return createPaseoLiveIndex(this.home, this.now);
  }

  protected beforeCollectAgentTree(): Promise<void> {
    return Promise.resolve();
  }

  protected beforePlanSession(): Promise<void> {
    return Promise.resolve();
  }

  protected beforeBlockedNow(): Promise<void> {
    return Promise.resolve();
  }

  protected probeClaudeSessionDirAbsent(session: CatalogSession): Promise<void> {
    return assertClaudeSessionDirConfirmedAbsent(session);
  }

  dispose(): void {
    this.disposed = true;
    this.lastFreshBatchGroup = null;
    this.pendingCatalogDeletions.clear();
    this.pendingCatalogPartial = false;
  }

  get trashPath(): string {
    return this.trash.dir;
  }

  /** Distinct discovered working directory paths across non-shell sessions (for project-scoped extension management). */
  knownProjectPaths(): string[] {
    const catalog = this.materializeCatalog();
    if (!catalog) return [];
    const seen = new Set<string>();
    for (const entry of catalog.indexed) {
      if (entry.session.isShell || entry.session.embedded) continue;
      const cwd = entry.summary.cwd.trim();
      if (cwd) seen.add(cwd);
    }
    return [...seen].sort();
  }

  private async trashSummary(force = false): Promise<{ count: number; bytes: number }> {
    const currentNow = this.now();
    if (!force && this.trashCache && currentNow - this.trashCache.at < TRASH_CACHE_MS) {
      return { count: this.trashCache.count, bytes: this.trashCache.bytes };
    }
    const { entries, bytes } = await this.trash.list();
    this.trashCache = { count: entries.length, bytes, at: currentNow };
    return { count: entries.length, bytes };
  }

  private buildMetaHaystack(summary: SessionSummary, session: CatalogSession, projectLabel: string): string {
    const p = session.parsed;
    return [
      summary.title,
      summary.cwd,
      projectLabel,
      session.sessionId,
      p.gitBranch,
      session.provider,
      summary.paseo?.title ?? "",
      p.agentRole,
      summary.parentSessionId ?? "",
      summary.swarmId ?? "",
      summary.relation ?? "",
    ]
      .join("\n")
      .toLowerCase();
  }

  private buildSummary(
    session: CatalogSession,
    live: Map<string, Set<string>>,
    agentsSnapshot: PaseoAgentsSnapshot,
    bySessionId: Map<string, string[]>,
    scannedAt: number,
    catalogTelemetry?: CatalogTelemetry,
  ): IndexedSession {
    const p = session.parsed;
    const titleSource = p.customTitle ? "custom" : p.aiTitle ? "ai" : p.summary ? "summary" : p.firstPrompt ? "prompt" : "none";
    const title = clip(p.customTitle || p.aiTitle || p.summary || p.firstPrompt || p.lastPrompt || p.agentRole || "", 200);
    const agent = session.embedded ? undefined : agentsSnapshot.bySession.get(session.sessionId);
    const newestMs = newestMtimeOf(session);
    const mtime = new Date(newestMs || scannedAt).toISOString();
    const health = p.badLines > 0 ? "damaged" : p.userMessages + p.assistantMessages === 0 ? "empty" : "ok";
    const lookup = sessionIdLookupKey(session.provider, session.sessionId);
    const isRunning =
      !session.embedded &&
      Boolean(live.get(session.root.id)?.has(session.sessionId) || hasRunningPaseoAgentForSession(agentsSnapshot, session.sessionId));
    const state: SessionState = isRunning ? "running" : scannedAt - newestMs < this.recentMs ? "recent" : "idle";
    const parsedTelemetry = catalogTelemetry?.parsed;
    const previous = catalogTelemetry?.previous;
    const telemetry = parsedTelemetry ? buildTelemetry(parsedTelemetry, session.provider, state, scannedAt) : null;
    const summary: SessionSummary = {
      key: session.key,
      provider: session.provider,
      sessionId: session.sessionId,
      projectKey: session.projectKey,
      rootId: session.root.id,
      title,
      titleSource,
      firstPrompt: p.firstPrompt,
      cwd: p.cwd,
      gitBranch: p.gitBranch,
      startedAt: p.startedAt,
      updatedAt: p.endedAt && p.endedAt > mtime ? p.endedAt : mtime,
      userMessages: p.userMessages,
      assistantMessages: p.assistantMessages,
      bytes: session.transcript.size + session.sessionDirBytes + session.extraBytes + session.legacyAgents.reduce((sum, file) => sum + file.size, 0),
      subagentCount: session.subagentCount,
      state,
      health,
      badLines: p.badLines,
      duplicateId: !session.embedded && (bySessionId.get(lookup)?.length ?? 0) > 1,
      paseo: agent ? { agentId: agent.agentId, title: agent.title, archived: agent.archived } : null,
      snippet: null,
      isShell: session.isShell,
      parentSessionId: p.parentSessionId || null,
      parentKey: null,
      relation: p.relation,
      agentRole: p.agentRole,
      swarmId: p.swarmId || null,
      depth: p.nestingDepth,
      embedded: session.embedded,
      childCount: 0,
      activeChildCount: 0,
      directMatch: true,
      telemetry: previous ? previous.summary.telemetry : telemetry ? summarizeTelemetry(telemetry) : null,
    };
    const projectLabel = session.projectLabel;
    const metaHaystack = this.buildMetaHaystack(summary, session, projectLabel);
    const usage: CatalogUsageRequest[] = previous?.usage ?? (parsedTelemetry?.requests ?? []).map((row) => ({
      ...row,
      cacheHitRate: computeCacheHitRate(row.tokens),
      id: `${session.provider}:${row.id}`,
      provider: session.provider,
      sessionKey: session.key,
      sessionTitle: title,
      projectKey: session.projectKey,
      projectPath: projectLabel,
      archived: session.codexArchived ?? false,
    }));
    const telemetrySig = parsedTelemetry || previous ? catalogTelemetry?.signature ?? null : null;
    return { session, summary, usage, telemetrySig, newestMs, projectLabel, metaHaystack };
  }

  private assembleCatalog(
    base: ScanResult,
    rawIndexed: IndexedSession[],
    live: Map<string, Set<string>>,
    agentsSnapshot: PaseoAgentsSnapshot,
    profileRootReals: Map<string, string>,
    scannedAt: number,
  ): Catalog {
    this.onCatalogAssembled();
    const indexedByKey = new Map<string, IndexedSession>();
    const byRootAndId = new Map<string, string>();
    for (const entry of rawIndexed) {
      indexedByKey.set(entry.session.key, entry);
      if (entry.session.embedded) continue;
      const rootLookup = `${entry.session.provider}:${entry.session.root.id}:${entry.session.sessionId}`;
      if (!byRootAndId.has(rootLookup)) byRootAndId.set(rootLookup, entry.session.key);
    }

    const provisionalParent = new Map<string, string>();
    const explicitChildKeys = new Set<string>();
    const rejectedInferred = new Set<string>();
    // Strictly isolate parent/child linkage within the same provider data root.
    const resolveTargetKey = (entry: IndexedSession, parentSessionId: string): string | undefined => {
      const rootLookup = `${entry.session.provider}:${entry.session.root.id}:${parentSessionId}`;
      return byRootAndId.get(rootLookup);
    };
    const reachesKey = (start: string, target: string): boolean => {
      let curr: string | undefined = start;
      let hops = 0;
      const seen = new Set<string>();
      while (curr && hops < 16) {
        if (curr === target) return true;
        if (seen.has(curr)) return false;
        seen.add(curr);
        curr = provisionalParent.get(curr);
        hops += 1;
      }
      return false;
    };

    // Pass 1: Explicit metadata/assignment parent edges always take precedence over weak transcript heuristics.
    for (const entry of rawIndexed) {
      const key = entry.session.key;
      const hint = entry.session.parentKeyHint;
      if (hint && hint !== key) {
        const hintTarget = indexedByKey.get(hint);
        if (hintTarget && hintTarget.session.root.id === entry.session.root.id) {
          explicitChildKeys.add(key);
          provisionalParent.set(key, hint);
          continue;
        }
      }
      const parentSessionId = entry.session.parsed.parentSessionId;
      if (!parentSessionId || parentSessionId === entry.session.sessionId) continue;
      if (!entry.session.parsed.parentExplicit) continue;
      explicitChildKeys.add(key);
      const target = resolveTargetKey(entry, parentSessionId);
      if (target && target !== key) provisionalParent.set(key, target);
    }

    // Pass 2: Inferred fallback edges (e.g. Antigravity step-0 SYSTEM_MESSAGE without DB metadata).
    // Retain valid multi-hop grandchildren while rejecting any inferred edge that would close a cycle
    // or conflict with explicit parent evidence for the same child.
    for (const entry of rawIndexed) {
      const key = entry.session.key;
      if (provisionalParent.has(key) || explicitChildKeys.has(key)) continue;
      const parentSessionId = entry.session.parsed.parentSessionId;
      if (!parentSessionId || parentSessionId === entry.session.sessionId) continue;
      if (entry.session.parsed.parentExplicit) continue;
      const target = resolveTargetKey(entry, parentSessionId);
      if (!target || target === key) continue;
      if (reachesKey(target, key)) {
        rejectedInferred.add(key);
        continue;
      }
      provisionalParent.set(key, target);
    }

    // Break any cycle safely so cyclic parent pointers never loop or drop sessions.
    const resolvedParent = new Map<string, string | null>();
    const resolvedDepth = new Map<string, number>();
    for (const entry of rawIndexed) {
      const start = entry.session.key;
      const direct = provisionalParent.get(start) ?? null;
      if (!direct) {
        resolvedParent.set(start, null);
        resolvedDepth.set(start, 0);
        continue;
      }
      const seen = new Set<string>([start]);
      let curr: string | null = direct;
      let hops = 0;
      let cyclic = false;
      while (curr && hops < 16) {
        if (seen.has(curr)) {
          cyclic = true;
          break;
        }
        seen.add(curr);
        hops += 1;
        curr = provisionalParent.get(curr) ?? null;
      }
      if (cyclic || hops >= 16) {
        resolvedParent.set(start, null);
        resolvedDepth.set(start, 0);
      } else {
        resolvedParent.set(start, direct);
        resolvedDepth.set(start, hops);
      }
    }

    // Build direct children map and inherit nearest ancestor cwd/project BEFORE finalizing search haystacks & usage rows.
    const childrenByParent = new Map<string, IndexedSession[]>();
    const findAncestorForProject = (startKey: string): IndexedSession | undefined => {
      let curr: string | null = resolvedParent.get(startKey) ?? null;
      let fallback: IndexedSession | undefined;
      let hops = 0;
      while (curr && hops < 16) {
        const ancestor = indexedByKey.get(curr);
        if (ancestor) {
          if (!fallback) fallback = ancestor;
          if (ancestor.session.parsed.cwd) return ancestor;
        }
        curr = resolvedParent.get(curr) ?? null;
        hops += 1;
      }
      return fallback;
    };
    const indexed: IndexedSession[] = rawIndexed.map((entry) => {
      const key = entry.session.key;
      const parentKey = resolvedParent.get(key) ?? null;
      const depth = resolvedDepth.get(key) ?? 0;
      const rejected = rejectedInferred.has(key);
      const ancestor = !entry.session.parsed.cwd && parentKey ? findAncestorForProject(key) : undefined;
      // Always derive effective cwd/project strictly from immutable parsed session metadata so promoted orphans never keep stale parent cwd.
      const effectiveCwd = entry.session.parsed.cwd || ancestor?.session.parsed.cwd || "";
      const effectiveProjectKey = !entry.session.parsed.cwd && ancestor ? ancestor.session.projectKey : entry.session.projectKey;
      const effectiveProjectLabel = !entry.session.parsed.cwd && ancestor ? ancestor.session.projectLabel : entry.session.projectLabel;
      const effectiveParentSessionId = rejected ? null : entry.session.parsed.parentSessionId || null;
      const effectiveRelation = rejected ? null : entry.session.parsed.relation;
      const effectiveSwarmId = rejected ? null : entry.session.parsed.swarmId || null;
      const nextSummary: SessionSummary = {
        ...entry.summary,
        cwd: effectiveCwd,
        projectKey: effectiveProjectKey,
        parentSessionId: effectiveParentSessionId,
        relation: effectiveRelation,
        swarmId: effectiveSwarmId,
        parentKey,
        depth,
        childCount: 0,
        activeChildCount: 0,
        directMatch: true,
      };
      const metaChanged =
        effectiveCwd !== entry.summary.cwd ||
        effectiveProjectKey !== entry.summary.projectKey ||
        effectiveProjectLabel !== entry.projectLabel ||
        effectiveParentSessionId !== entry.summary.parentSessionId ||
        effectiveRelation !== entry.summary.relation ||
        effectiveSwarmId !== entry.summary.swarmId;
      const nextMetaHaystack = metaChanged
        ? this.buildMetaHaystack(nextSummary, entry.session, effectiveProjectLabel)
        : entry.metaHaystack;
      // Rows can come from the prior catalog with an inherited project.
      const firstUsage = entry.usage[0];
      const archived = entry.session.codexArchived ?? false;
      const usageMetadataChanged = firstUsage && (
        firstUsage.sessionTitle !== nextSummary.title ||
        firstUsage.projectKey !== effectiveProjectKey ||
        firstUsage.projectPath !== effectiveProjectLabel ||
        firstUsage.archived !== archived
      );
      const nextUsage = usageMetadataChanged
        ? entry.usage.map((row) => ({
            ...row,
            sessionTitle: nextSummary.title,
            projectKey: effectiveProjectKey,
            projectPath: effectiveProjectLabel,
            archived,
          }))
        : entry.usage;
      const updated: IndexedSession = {
        ...entry,
        summary: nextSummary,
        projectLabel: effectiveProjectLabel,
        metaHaystack: nextMetaHaystack,
        usage: nextUsage,
      };
      indexedByKey.set(updated.session.key, updated);
      return updated;
    });

    for (const entry of indexed) {
      const pKey = entry.summary.parentKey;
      if (!pKey) continue;
      const bucket = childrenByParent.get(pKey);
      if (bucket) bucket.push(entry);
      else childrenByParent.set(pKey, [entry]);
    }
    for (const list of childrenByParent.values()) {
      list.sort(
        (a, b) =>
          (a.summary.startedAt ?? a.summary.updatedAt).localeCompare(b.summary.startedAt ?? b.summary.updatedAt) ||
          a.summary.key.localeCompare(b.summary.key),
      );
    }

    interface SubtreeStats {
      count: number;
      nonShellCount: number;
      active: number;
      extraBytes: number;
      damaged: boolean;
      nonShellProjects: Set<string>;
    }
    const subtreeStats = new Map<string, SubtreeStats>();
    const computeSubtree = (key: string, visiting = new Set<string>()): SubtreeStats => {
      const cached = subtreeStats.get(key);
      if (cached) return cached;
      if (visiting.has(key)) return { count: 0, nonShellCount: 0, active: 0, extraBytes: 0, damaged: false, nonShellProjects: new Set() };
      visiting.add(key);
      let count = 0;
      let nonShellCount = 0;
      let active = 0;
      let extraBytes = 0;
      let damaged = false;
      const nonShellProjects = new Set<string>();
      for (const child of childrenByParent.get(key) ?? []) {
        const sub = computeSubtree(child.session.key, visiting);
        count += 1 + sub.count;
        nonShellCount += (child.session.isShell ? 0 : 1) + sub.nonShellCount;
        active += (child.summary.state !== "idle" ? 1 : 0) + sub.active;
        if (!child.session.embedded && !child.session.isShell) extraBytes += child.summary.bytes;
        extraBytes += sub.extraBytes;
        if (!child.session.isShell) nonShellProjects.add(child.summary.projectKey);
        for (const pk of sub.nonShellProjects) nonShellProjects.add(pk);
        if ((!child.session.isShell && child.summary.health === "damaged") || sub.damaged) damaged = true;
      }
      visiting.delete(key);
      const result: SubtreeStats = { count, nonShellCount, active, extraBytes, damaged, nonShellProjects };
      subtreeStats.set(key, result);
      return result;
    };

    const rootEntries: IndexedSession[] = [];
    const byProvider = emptyProviderCounts();
    const countByRoot = new Map<string, number>();
    const allProjectKeys = new Set<string>();
    let totalBytes = 0;
    let damagedCount = 0;
    let shellCount = 0;
    let shellBytes = 0;
    let subSessionCount = 0;

    for (const entry of indexed) {
      const sub = computeSubtree(entry.session.key);
      if (sub.count > 0 || sub.active > 0) {
        entry.summary = { ...entry.summary, childCount: sub.count, activeChildCount: sub.active };
      }
      if (entry.summary.parentKey !== null) {
        if (!entry.session.isShell) subSessionCount += 1;
        else {
          shellCount += 1;
          if (!entry.session.embedded) shellBytes += entry.summary.bytes;
        }
        continue;
      }
      rootEntries.push(entry);
      if (entry.session.isShell) {
        shellCount += 1;
        shellBytes += entry.summary.bytes;
        if (sub.nonShellCount === 0) continue;
        // Shell root with active non-shell descendants remains visible as context when shells are hidden.
        byProvider[entry.session.provider] += 1;
        countByRoot.set(entry.session.root.id, (countByRoot.get(entry.session.root.id) ?? 0) + 1);
        for (const pk of sub.nonShellProjects) allProjectKeys.add(pk);
        totalBytes += sub.extraBytes;
        if (sub.damaged) damagedCount += 1;
        continue;
      }
      byProvider[entry.session.provider] += 1;
      countByRoot.set(entry.session.root.id, (countByRoot.get(entry.session.root.id) ?? 0) + 1);
      allProjectKeys.add(entry.summary.projectKey);
      for (const pk of sub.nonShellProjects) allProjectKeys.add(pk);
      totalBytes += entry.summary.bytes + sub.extraBytes;
      if (entry.summary.health === "damaged" || sub.damaged) damagedCount += 1;
    }

    const rootInfos: RootInfo[] = base.roots.map((root) => ({
      id: root.id,
      provider: root.provider,
      path: root.real,
      isDefault: root.isDefault,
      source: root.source,
      available: root.available,
      sessions: countByRoot.get(root.id) ?? 0,
    }));

    return {
      ...base,
      scannedAt,
      live,
      agents: agentsSnapshot.bySession,
      agentsSnapshot,
      profileRootReals,
      coordinatorSwarmCache: new Map(),
      treeStatsCache: new Map(),
      indexed,
      indexedByKey,
      rootEntries,
      childrenByParent,
      byProvider,
      rootInfos,
      totalProjects: allProjectKeys.size,
      totalBytes,
      damagedCount,
      shellCount,
      shellBytes,
      subSessionCount,
    };
  }

  private async resolveProfileRootReals(
    profiles: Readonly<Record<string, ProviderProfileEntry>>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const profileNames = Object.keys(profiles);
    if (profileNames.length === 0) return out;
    const rawToPhysical = new Map<string, string>();
    const resolveDir = async (dir: string): Promise<string> => {
      const expanded = expandHome(dir);
      const cached = rawToPhysical.get(expanded);
      if (cached) return cached;
      let physical: string;
      try {
        physical = await realpath(expanded);
      } catch {
        physical = expanded;
      }
      rawToPhysical.set(expanded, physical);
      return physical;
    };
    for (const profileName of profileNames) {
      const lower = profileName.trim().toLowerCase();
      if (!lower) continue;
      for (const provider of PROVIDERS) {
        const dir = resolveProviderProfileDir(profileName, provider, profiles);
        if (!dir) continue;
        const physical = await resolveDir(dir);
        out.set(`${lower}:${provider}`, physical);
      }
    }
    return out;
  }

  private async scanCatalogTelemetry(sessions: Iterable<CatalogSession>): Promise<Map<string, CatalogTelemetry>> {
    const previousCatalog = this.catalog;
    const candidates = [...sessions].filter((session) => !session.embedded && !session.isShell);
    const signatures = await mapConcurrent(candidates, 16, catalogTelemetryInputs);
    const dirty: CatalogSession[] = [];
    const retainPaths = new Set<string>();
    const telemetry = new Map<string, CatalogTelemetry>();
    for (const [index, session] of candidates.entries()) {
      const inputs = signatures[index];
      const previous = this.pendingCatalogDeletions.has(session.key) ? undefined : previousCatalog?.indexedByKey.get(session.key);
      if (inputs && previous?.telemetrySig === inputs.signature) {
        for (const path of inputs.paths) retainPaths.add(resolve(path));
        telemetry.set(session.key, { signature: inputs.signature, previous });
      } else {
        dirty.push(session);
        telemetry.set(session.key, { signature: inputs?.signature ?? null });
      }
    }
    const parsed = await this.telemetryReader.scan(dirty, retainPaths);
    for (const [key, data] of parsed) {
      const entry = telemetry.get(key);
      if (entry) entry.parsed = data;
    }
    return telemetry;
  }

  /** Starts a scan unless one is running. A mutation during a scan makes it scan again. */
  private ensureScan(): Promise<void> {
    if (!this.scanPromise) {
      const run = async () => {
        for (;;) {
          const epoch = this.epoch;
          const roots = await this.rootsSource();
          const result = await this.scanner.scan(roots, (done, total) => {
            this.progress = { done, total };
          });
          const [liveEntries, agentsSnapshot, telemetry, profiles] = await Promise.all([
            Promise.all(roots.map(async (root) => [root.id, await liveSessionIds(root.real, root.provider, this.alive)] as const)),
            paseoAgentsSnapshot(this.home),
            this.scanCatalogTelemetry(result.sessions.values()),
            readPaseoProviderProfiles(this.home),
          ]);
          const profileRootReals = await this.resolveProfileRootReals(profiles);
          const live = new Map<string, Set<string>>(liveEntries);
          if (epoch === this.epoch || this.disposed) {
            const scannedAt = this.now();
            const rawIndexed: IndexedSession[] = [];
            for (const session of result.sessions.values()) {
              rawIndexed.push(this.buildSummary(session, live, agentsSnapshot, result.bySessionId, scannedAt, telemetry.get(session.key)));
            }
            this.catalog = this.assembleCatalog(result, rawIndexed, live, agentsSnapshot, profileRootReals, scannedAt);
            this.pendingCatalogDeletions.clear();
            this.pendingCatalogPartial = false;
            return;
          }
        }
      };
      this.scanPromise = run()
        .then(() => {
          this.scanFailed = false;
        })
        .catch((error: unknown) => {
          this.scanFailed = true;
          throw error;
        })
        .finally(() => {
          this.scanPromise = null;
        });
    }
    return this.scanPromise;
  }

  private async fresh(): Promise<Catalog> {
    await this.ensureScan();
    if (!this.catalog) throw new OperationError("io_error", "Scan produced no catalog");
    return this.catalog;
  }

  /**
   * Awaits a read-only preparation promise bounded by `deadlineMs`.
   * On expiry (BEFORE any Trash write begins), detaches cleanly with `.catch(() => undefined)`
   * so the caller can release the mutation mutex promptly and report `timeout_budget`.
   */
  private async awaitReadOnlyWithinDeadline<T>(
    promise: Promise<T>,
    deadlineMs: number | undefined,
  ): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
    if (this.isDeadlineExpired(deadlineMs)) {
      promise.catch(() => undefined);
      return { timedOut: true };
    }
    if (deadlineMs === undefined) {
      return { timedOut: false, value: await promise };
    }
    const remaining = Math.min(2_147_483_647, Math.max(0, Math.ceil(deadlineMs - this.now())));
    if (remaining <= 0) {
      promise.catch(() => undefined);
      return { timedOut: true };
    }
    return new Promise<{ timedOut: true } | { timedOut: false; value: T }>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        promise.catch(() => undefined);
        resolve({ timedOut: true });
      }, remaining);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /**
   * Awaits a read-only `this.fresh()` scan bounded by `deadlineMs`.
   * If `deadlineMs` expires BEFORE the read-only scan finishes (and before any Trash mutation starts),
   * returns `null` promptly so the caller releases the mutation mutex and reports `timeout_budget`.
   */
  private async freshWithinDeadline(deadlineMs: number | undefined): Promise<Catalog | null> {
    if (this.isDeadlineExpired(deadlineMs)) return null;
    if (deadlineMs === undefined) return this.fresh();
    const outcome = await this.awaitReadOnlyWithinDeadline(this.fresh(), deadlineMs);
    return outcome.timedOut ? null : outcome.value;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lock.then(task, task);
    this.lock = next.catch(() => undefined);
    return next;
  }

  /**
   * Acquires the exclusive mutation mutex within `deadlineMs`.
   * - If `deadlineMs` expires BEFORE the mutex is acquired, returns `onTimeoutBeforeAcquire()` promptly
   *   and guarantees the queued callback short-circuits with ZERO disk writes when the prior holder releases.
   * - Once the mutex IS acquired, ALWAYS awaits `task()` to full completion (no mid-write abandonment),
   *   relying on `task()`'s own `deadlineMs` checks (including `moveIn` `beforeCommit`) to stop new moves cleanly.
   */
  private async exclusiveWithDeadline<T>(
    deadlineMs: number | undefined,
    task: () => Promise<T>,
    onTimeoutBeforeAcquire: () => T,
  ): Promise<T> {
    if (this.isDeadlineExpired(deadlineMs)) {
      return onTimeoutBeforeAcquire();
    }
    if (deadlineMs === undefined) {
      return this.exclusive(task);
    }

    let cancelled = false;
    let acquired = false;
    let releaseWaiter: (() => void) | null = null;
    const acquiredOrExpired = new Promise<"acquired" | "expired">((resolve) => {
      const remaining = Math.min(2_147_483_647, Math.max(0, Math.ceil(deadlineMs - this.now())));
      const timer = setTimeout(() => {
        if (!acquired) {
          cancelled = true;
          resolve("expired");
        }
      }, remaining);
      releaseWaiter = () => {
        clearTimeout(timer);
        resolve("acquired");
      };
    });

    const runPromise = this.exclusive(async () => {
      if (cancelled || this.isDeadlineExpired(deadlineMs)) {
        return onTimeoutBeforeAcquire();
      }
      acquired = true;
      releaseWaiter?.();
      return task();
    });

    const outcome = await acquiredOrExpired;
    if (outcome === "expired") {
      void runPromise.catch(() => undefined);
      return onTimeoutBeforeAcquire();
    }
    return runPromise;
  }

  private effectiveSummary(entry: IndexedSession, currentNow: number): SessionSummary {
    if (entry.summary.state === "recent" && currentNow - entry.newestMs >= this.recentMs) {
      return { ...entry.summary, state: "idle" };
    }
    return entry.summary;
  }

  private matchesTerms(entry: IndexedSession, terms: readonly string[]): boolean {
    const text = entry.session.parsed.searchText;
    for (const term of terms) {
      if (!entry.metaHaystack.includes(term) && !text.includes(term)) return false;
    }
    return true;
  }

  private collectDescendants(catalog: Catalog, rootKey: string, includeShells: boolean): IndexedSession[] {
    const out: IndexedSession[] = [];
    const seen = new Set<string>([rootKey]);
    const rootId = catalog.indexedByKey.get(rootKey)?.session.root.id ?? null;
    const queue = [...(catalog.childrenByParent.get(rootKey) ?? [])];
    let head = 0;
    while (head < queue.length) {
      const child = queue[head++];
      if (!child || seen.has(child.session.key)) continue;
      if (rootId !== null && child.session.root.id !== rootId) continue;
      seen.add(child.session.key);
      if (includeShells || !child.session.isShell) out.push(child);
      // Always traverse through shell intermediates so non-shell descendants are never hidden.
      const nested = catalog.childrenByParent.get(child.session.key);
      if (nested) queue.push(...nested);
    }
    return out;
  }

  private matchesNonProjectPredicates(
    entry: IndexedSession,
    summary: SessionSummary,
    query: ListQuery,
    terms: readonly string[],
  ): boolean {
    if (!query.includeShells && entry.session.isShell) return false;
    if (query.provider !== "all" && summary.provider !== query.provider) return false;
    if (query.state === "active" && summary.state === "idle") return false;
    if (query.state === "idle" && summary.state !== "idle") return false;
    if (query.health !== "all" && summary.health !== query.health) return false;
    if (query.origin === "paseo" && !summary.paseo) return false;
    if (query.origin === "native" && summary.paseo) return false;
    if (terms.length && !this.matchesTerms(entry, terms)) return false;
    return true;
  }

  private selectMatching(catalog: Catalog, query: ListQuery, currentNow: number) {
    const terms = searchTerms(query.search);
    const includeShells = Boolean(query.includeShells);
    const hasFilter =
      terms.length > 0 ||
      query.state !== "all" ||
      query.health !== "all" ||
      query.origin !== "all" ||
      Boolean(query.projectKey);
    const inProvider: {
      entry: IndexedSession;
      summary: SessionSummary;
      descendants: { entry: IndexedSession; summary: SessionSummary }[];
      treeExtraBytes: number;
    }[] = [];
    const visibleByProvider = emptyProviderCounts();
    const visibleProjects = new Set<string>();
    let visibleSessions = 0;
    let visibleBytes = 0;
    let activeCount = 0;

    for (const entry of catalog.rootEntries) {
      const rawDescendants = this.collectDescendants(catalog, entry.session.key, includeShells);
      // Hide pure-shell root trees when shells are hidden, but keep shell roots that host non-shell descendants as context.
      if (!includeShells && entry.session.isShell && rawDescendants.length === 0) continue;
      const descendants = rawDescendants.map((child) => ({ entry: child, summary: this.effectiveSummary(child, currentNow) }));
      const activeChildren = descendants.reduce((acc, item) => acc + (item.summary.state !== "idle" ? 1 : 0), 0);
      const baseSummary = this.effectiveSummary(entry, currentNow);
      const summary =
        baseSummary.childCount === descendants.length && baseSummary.activeChildCount === activeChildren
          ? baseSummary
          : { ...baseSummary, childCount: descendants.length, activeChildCount: activeChildren };
      const treeExtraBytes = descendants.reduce(
        (acc, item) => acc + (!item.entry.session.embedded ? item.summary.bytes : 0),
        0,
      );
      const rootOwnBytes = !includeShells && entry.session.isShell ? 0 : summary.bytes;
      visibleSessions += 1;
      visibleBytes += rootOwnBytes + treeExtraBytes;
      visibleByProvider[summary.provider] += 1;
      if (includeShells || !entry.session.isShell) visibleProjects.add(summary.projectKey);
      for (const item of descendants) visibleProjects.add(item.summary.projectKey);
      const rootActive = (includeShells || !entry.session.isShell) && summary.state !== "idle";
      if (rootActive || activeChildren > 0) activeCount += 1;
      if (query.provider === "all" || summary.provider === query.provider) {
        inProvider.push({ entry, summary, descendants, treeExtraBytes });
      }
    }

    const inProject: {
      entry: IndexedSession;
      summary: SessionSummary;
      directMatch: boolean;
      matchedChildren: Set<string>;
      actionableKeys: string[];
    }[] = [];
    const matchingByProject = new Map<string, number>();

    for (const item of inProvider) {
      const { entry, summary, descendants } = item;
      // Evaluate ALL active non-project predicates on each individual session so predicates cannot split across different workers.
      const rootNoProj = this.matchesNonProjectPredicates(entry, summary, query, terms);
      const matchingDescNoProj = descendants.filter((d) => this.matchesNonProjectPredicates(d.entry, d.summary, query, terms));

      const projectsHit = new Set<string>();
      if (rootNoProj) projectsHit.add(summary.projectKey);
      for (const d of matchingDescNoProj) projectsHit.add(d.summary.projectKey);
      for (const pk of projectsHit) {
        matchingByProject.set(pk, (matchingByProject.get(pk) ?? 0) + 1);
      }

      const rootDirectMatch = rootNoProj && (!query.projectKey || summary.projectKey === query.projectKey);
      const matchingDesc = query.projectKey
        ? matchingDescNoProj.filter((d) => d.summary.projectKey === query.projectKey)
        : matchingDescNoProj;

      if (!rootDirectMatch && matchingDesc.length === 0) continue;

      const matchedChildren = hasFilter || !rootDirectMatch ? new Set(matchingDesc.map((d) => d.summary.key)) : new Set<string>();
      const actionableKeys: string[] = [];
      if (rootDirectMatch && !entry.session.embedded) actionableKeys.push(summary.key);
      if (hasFilter || !rootDirectMatch) {
        for (const d of matchingDesc) {
          if (!d.entry.session.embedded) actionableKeys.push(d.summary.key);
        }
      }

      inProject.push({
        entry,
        summary: rootDirectMatch ? summary : { ...summary, directMatch: false },
        directMatch: rootDirectMatch,
        matchedChildren,
        actionableKeys,
      });
    }

    const direction = query.direction === "asc" ? 1 : -1;
    inProject.sort((a, b) => {
      const x = sortValue(a.summary, query.sort);
      const y = sortValue(b.summary, query.sort);
      return (x < y ? -1 : x > y ? 1 : a.summary.key.localeCompare(b.summary.key)) * direction;
    });

    return {
      terms,
      hasFilter,
      includeShells,
      inProvider,
      visibleByProvider,
      visibleProjectsCount: visibleProjects.size,
      visibleSessions,
      visibleBytes,
      activeCount,
      matchingByProject,
      inProject,
    };
  }

  private async catalogForRead(refresh: boolean): Promise<Catalog | null> {
    this.materializeCatalog();
    if (refresh || !this.catalog || this.now() - this.catalog.scannedAt > STALE_MS) void this.ensureScan().catch(() => undefined);
    if (this.scanPromise && !this.catalog) {
      await Promise.race([this.scanPromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, FIRST_WAIT_MS).unref?.())]);
    }
    return this.materializeCatalog();
  }

  async queryUsage(query: UsageQuery): Promise<UsageOutput> {
    this.materializeCatalog();
    const catalog = await this.catalogForRead(query.refresh);
    return aggregateUsage(
      catalog?.indexed.flatMap((entry) => entry.usage) ?? [], query, this.now(),
      catalog ? new Date(catalog.scannedAt).toISOString() : null, this.scanPromise ? { ...this.progress } : null,
    );
  }

  async list(query: ListQuery): Promise<ListOutput> {
    const catalog = await this.catalogForRead(query.refresh);
    const scanning = this.scanPromise ? { ...this.progress } : null;
    const trash = await this.trashSummary(query.refresh);
    if (!catalog) {
      return {
        roots: [],
        projects: [],
        items: [],
        childrenByParent: {},
        matchedChildKeys: [],
        actionableTotal: 0,
        matchRevision: "",
        total: 0,
        page: 0,
        pageSize: query.pageSize,
        scannedAt: null,
        scanning,
        stats: {
          sessions: 0,
          projects: 0,
          bytes: 0,
          active: 0,
          damaged: 0,
          trashEntries: trash.count,
          trashBytes: trash.bytes,
          byProvider: emptyProviderCounts(),
          shells: 0,
          shellBytes: 0,
          subSessions: 0,
        },
        warnings: this.scanFailed ? [{ code: "scan_failed", path: "" }] : [],
      };
    }

    const currentNow = this.now();
    const {
      terms,
      hasFilter,
      includeShells,
      inProvider,
      visibleByProvider,
      visibleProjectsCount,
      visibleSessions,
      visibleBytes,
      activeCount,
      matchingByProject,
      inProject,
    } = this.selectMatching(catalog, query, currentNow);

    const actionableTotal = inProject.reduce((sum, item) => sum + item.actionableKeys.length, 0);
    const pages = Math.max(1, Math.ceil(inProject.length / query.pageSize));
    const page = Math.min(query.page, pages - 1);
    const pageEntries = inProject.slice(page * query.pageSize, (page + 1) * query.pageSize);
    const items = pageEntries.map(({ entry, summary, directMatch }) => {
      if (!terms.length || !directMatch) return summary;
      return { ...summary, snippet: snippetFor(entry.session.parsed.searchText, terms[0]) };
    });

    // Populate nested children only for top-level sessions on the current page.
    // Retain shell intermediates as non-actionable context bridges whenever they have non-shell descendants.
    const childrenByParent: Record<string, SessionSummary[]> = {};
    const matchedChildKeys: string[] = [];
    const seenParents = new Set<string>();
    const nonShellDescCache = new Map<string, boolean>();
    const hasNonShellDescendant = (parentKey: string, visiting = new Set<string>()): boolean => {
      const cached = nonShellDescCache.get(parentKey);
      if (cached !== undefined) return cached;
      if (visiting.has(parentKey)) return false;
      visiting.add(parentKey);
      let found = false;
      for (const child of catalog.childrenByParent.get(parentKey) ?? []) {
        if (!child.session.isShell || hasNonShellDescendant(child.session.key, visiting)) {
          found = true;
          break;
        }
      }
      visiting.delete(parentKey);
      nonShellDescCache.set(parentKey, found);
      return found;
    };
    const populateChildren = (parentKey: string, matchedSet: ReadonlySet<string>, rootDirectMatch: boolean) => {
      if (seenParents.has(parentKey)) return;
      seenParents.add(parentKey);
      const rawChildren = catalog.childrenByParent.get(parentKey);
      if (!rawChildren || rawChildren.length === 0) return;
      const visibleChildren = rawChildren.filter(
        (child) => includeShells || !child.session.isShell || hasNonShellDescendant(child.session.key),
      );
      if (visibleChildren.length === 0) return;
      childrenByParent[parentKey] = visibleChildren.map((child) => {
        const baseEff = this.effectiveSummary(child, currentNow);
        let eff = baseEff;
        if (!includeShells && baseEff.childCount > 0) {
          const visibleDesc = this.collectDescendants(catalog, child.session.key, false);
          const visibleActive = visibleDesc.reduce((acc, d) => acc + (this.effectiveSummary(d, currentNow).state !== "idle" ? 1 : 0), 0);
          if (visibleDesc.length !== baseEff.childCount || visibleActive !== baseEff.activeChildCount) {
            eff = { ...baseEff, childCount: visibleDesc.length, activeChildCount: visibleActive };
          }
        }
        if (!includeShells && child.session.isShell) {
          return { ...eff, directMatch: false };
        }
        if ((hasFilter || !rootDirectMatch) && matchedSet.has(eff.key)) {
          matchedChildKeys.push(eff.key);
          return { ...eff, directMatch: true, snippet: terms.length ? snippetFor(child.session.parsed.searchText, terms[0]) : null };
        }
        return hasFilter ? { ...eff, directMatch: false } : eff;
      });
      for (const child of visibleChildren) populateChildren(child.session.key, matchedSet, rootDirectMatch);
    };
    for (const { summary, matchedChildren, directMatch } of pageEntries) {
      populateChildren(summary.key, matchedChildren, directMatch);
    }

    // Build unified projects across the active provider slice (including any child-only distinct project).
    const projectMap = new Map<string, { path: string; providers: Set<ProviderId>; sessions: number; bytes: number; updatedAt: string | null }>();
    for (const { entry, summary, descendants } of inProvider) {
      const seenTreeProjects = new Set<string>();
      const addToProject = (projectKey: string, label: string, provider: ProviderId, bytes: number, updatedAt: string, countTree: boolean) => {
        let group = projectMap.get(projectKey);
        if (!group) {
          group = { path: label, providers: new Set(), sessions: 0, bytes: 0, updatedAt: null };
          projectMap.set(projectKey, group);
        }
        group.providers.add(provider);
        if (countTree) group.sessions += 1;
        group.bytes += bytes;
        if (!group.updatedAt || updatedAt > group.updatedAt) group.updatedAt = updatedAt;
      };
      if (includeShells || !entry.session.isShell) {
        seenTreeProjects.add(summary.projectKey);
        addToProject(summary.projectKey, entry.projectLabel, summary.provider, summary.bytes, summary.updatedAt, true);
      }
      for (const child of descendants) {
        const childBytes = child.entry.session.embedded ? 0 : child.summary.bytes;
        const firstInProject = !seenTreeProjects.has(child.summary.projectKey);
        if (firstInProject) seenTreeProjects.add(child.summary.projectKey);
        addToProject(child.summary.projectKey, child.entry.projectLabel, child.summary.provider, childBytes, child.summary.updatedAt, firstInProject);
      }
    }

    const projects: ProjectSummary[] = [...projectMap.entries()].map(([key, group]) => ({
      key,
      path: group.path,
      providers: PROVIDERS.filter((provider) => group.providers.has(provider)),
      sessions: group.sessions,
      matching: matchingByProject.get(key) ?? 0,
      bytes: group.bytes,
      updatedAt: group.updatedAt,
    }));
    projects.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.path.localeCompare(b.path));

    return {
      roots: catalog.rootInfos,
      projects,
      items,
      childrenByParent,
      matchedChildKeys,
      actionableTotal,
      matchRevision: computeMatchRevision(inProject),
      total: inProject.length,
      page,
      pageSize: query.pageSize,
      stats: {
        sessions: visibleSessions,
        projects: visibleProjectsCount,
        bytes: visibleBytes,
        active: activeCount,
        damaged: catalog.damagedCount,
        trashEntries: trash.count,
        trashBytes: trash.bytes,
        byProvider: visibleByProvider,
        shells: catalog.shellCount,
        shellBytes: catalog.shellBytes,
        subSessions: catalog.subSessionCount,
      },
      scannedAt: new Date(catalog.scannedAt).toISOString(),
      scanning,
      warnings: this.scanFailed ? [{ code: "scan_failed", path: "" }, ...catalog.warnings] : catalog.warnings,
    };
  }

  /** Returns actionable (non-embedded) session keys that directly match the current filters (capped at 10,000). */
  async listMatchingKeys(query: ListQuery): Promise<MatchingKeysOutput> {
    const materialized = query.refresh ? null : this.materializeCatalog();
    const catalog = materialized ?? (await this.fresh());
    const { inProject } = this.selectMatching(catalog, query, this.now());
    const limit = 10_000;
    const keys: string[] = [];
    let total = 0;
    for (const item of inProject) {
      for (const key of item.actionableKeys) {
        total += 1;
        if (keys.length < limit) keys.push(key);
      }
    }
    return {
      keys,
      total,
      truncated: total > limit,
      matchRevision: computeMatchRevision(inProject),
    };
  }

  /**
   * Resolves a session by key from the cached catalog, triggering a single bounded on-demand catalog
   * refresh on cache miss (debounced to 1.5s) so brand-new live sessions discovered via `agentTelemetry`
   * immediately resolve in the detail pane and conversation viewer.
   */
  private async resolveCatalogSession(key: string): Promise<{ catalog: Catalog; session: CatalogSession }> {
    const materialized = this.materializeCatalog();
    const hadCatalog = materialized !== null;
    let catalog = materialized ?? (await this.fresh());
    let session = catalog.sessions.get(key);
    if (!session && hadCatalog) {
      const currentNow = this.now();
      if (this.scanPromise) {
        catalog = await this.fresh();
        session = catalog.sessions.get(key);
      } else if (currentNow - this.lastMissRefreshAt >= DETAIL_MISS_REFRESH_DEBOUNCE_MS) {
        this.lastMissRefreshAt = currentNow;
        catalog = await this.fresh();
        session = catalog.sessions.get(key);
      }
    }
    if (!session) throw new OperationError("not_found");
    return { catalog, session };
  }

  async detail(key: string): Promise<DetailOutput> {
    this.materializeCatalog();
    const { catalog, session } = await this.resolveCatalogSession(key);
    const [plan, nativeSessions, agentsSnapshot, lockMtime, freshTelemetry] = await Promise.all([
      planSession(session, catalog),
      liveSessionIds(session.root.real, session.provider, this.alive),
      paseoAgentsSnapshot(this.home),
      session.provider === "codex"
        ? codexLockMtime(session.root.real, session.sessionId)
        : session.provider === "antigravity"
          ? antigravityPresenceLockMtime(session.root.real, session.sessionId)
          : 0,
      this.telemetryReader.readSession(session),
    ]);
    const currentNow = this.now();
    const entry = catalog.indexedByKey.get(key) ?? this.buildSummary(session, catalog.live, catalog.agentsSnapshot, catalog.bySessionId, currentNow);
    const nativeLive = !session.embedded && nativeSessions.has(session.sessionId);
    const agent = session.embedded ? undefined : agentsSnapshot.bySession.get(session.sessionId);
    const paseoLive = !session.embedded && hasRunningPaseoAgentForSession(agentsSnapshot, session.sessionId);
    const newestMs = Math.max(entry.newestMs, freshTelemetry.newestMs, lockMtime);
    const state: SessionState = nativeLive || paseoLive ? "running" : currentNow - newestMs < this.recentMs ? "recent" : "idle";
    const codexLocked = !session.embedded && session.provider === "codex" && lockMtime > 0;
    const blocked: ReasonCode | null = session.embedded
      ? "managed_by_parent"
      : nativeLive
        ? "running"
        : paseoLive
          ? "paseo_running"
          : state === "recent"
            ? "recent"
            : codexLocked
              ? "running"
              : null;
    const telemetry = freshTelemetry.data ? buildTelemetry(freshTelemetry.data, session.provider, state, currentNow) : null;
    const mtime = new Date(newestMs || currentNow).toISOString();
    const summary: SessionSummary = {
      ...entry.summary,
      state,
      updatedAt: mtime > entry.summary.updatedAt ? mtime : entry.summary.updatedAt,
      telemetry: telemetry ? summarizeTelemetry(telemetry) : null,
      paseo: agent ? { agentId: agent.agentId, title: agent.title, archived: agent.archived } : null,
    };

    const related: DetailOutput["related"] = [];
    const uuids = session.parsed.uuids;
    if (uuids.size > 0) {
      for (const otherEntry of catalog.indexed) {
        const other = otherEntry.session;
        if (other.key === key || other.embedded || other.root.id !== session.root.id || other.parsed.uuids.size === 0) continue;
        // Iterate over the smaller UUID set for fast intersection.
        const [smaller, larger] = uuids.size <= other.parsed.uuids.size ? [uuids, other.parsed.uuids] : [other.parsed.uuids, uuids];
        let shared = 0;
        for (const uuid of smaller) if (larger.has(uuid)) shared += 1;
        if (shared) related.push({ key: other.key, title: otherEntry.summary.title, shared });
      }
      related.sort((a, b) => b.shared - a.shared);
    }

    let preview: DetailOutput["preview"] = [];
    try {
      if (session.provider === "claude") {
        await assertContained(session.root.real, session.transcript.path, "claude");
        const includeSidechain = session.embedded || session.parsed.relation === "subagent" || session.parsed.sidechainOnly;
        preview = await readPreview(session.transcript.path, 4, 4, 600, includeSidechain);
      } else if (session.provider === "codex") {
        await assertContained(session.root.real, session.transcript.path, "codex");
        preview = await readCodexPreview(session.transcript.path);
      } else {
        const isChild = Boolean(entry.summary.parentSessionId);
        const previewPath = session.antigravityPreviewPath ?? freshTelemetry.antigravityTranscriptPath;
        if (previewPath) {
          await assertContained(session.root.real, previewPath, "antigravity");
          preview = await readAntigravityPreview(previewPath, 4, 4, 600, isChild);
        }
        if (
          preview.length === 0 &&
          freshTelemetry.antigravityTranscriptPath &&
          freshTelemetry.antigravityTranscriptPath !== previewPath
        ) {
          await assertContained(session.root.real, freshTelemetry.antigravityTranscriptPath, "antigravity");
          preview = await readAntigravityPreview(freshTelemetry.antigravityTranscriptPath, 4, 4, 600, isChild);
        }
      }
    } catch {
      // Shown as an empty preview.
    }
    if (session.provider === "antigravity" && preview.length === 0 && session.antigravityFallbackPreview?.length) {
      preview = session.antigravityFallbackPreview;
    }
    const parentEntry = entry.summary.parentKey ? catalog.indexedByKey.get(entry.summary.parentKey) : undefined;
    const parent = parentEntry ? this.effectiveSummary(parentEntry, currentNow) : null;
    const children = (catalog.childrenByParent.get(key) ?? []).map((child) => this.effectiveSummary(child, currentNow));
    const descendants = this.collectDescendants(catalog, key, true).map((child) => this.effectiveSummary(child, currentNow));
    const activeChildCount = descendants.reduce((acc, child) => acc + (child.state !== "idle" ? 1 : 0), 0);
    const finalSummary: SessionSummary = { ...summary, childCount: descendants.length, activeChildCount };
    const toInfo = (file: (typeof plan.files)[number]) => ({ path: file.rel, kind: file.kind, bytes: file.bytes });
    const lookup = sessionIdLookupKey(session.provider, session.sessionId);
    return {
      session: finalSummary,
      rootPath: session.root.real,
      isDefaultRoot: session.root.isDefault,
      transcriptPath: freshTelemetry.antigravityTranscriptPath ?? session.antigravityTranscriptPath ?? session.transcript.path,
      version: session.parsed.version,
      models: session.parsed.models,
      files: plan.files.map(toInfo),
      keptShared: plan.keptShared.map(toInfo),
      duplicates: session.embedded ? [] : (catalog.bySessionId.get(lookup) ?? []).filter((other) => other !== key),
      related: related.slice(0, 20),
      duplicateUuids: session.parsed.duplicateUuids,
      preview,
      blocked,
      parent,
      children,
      telemetry,
    };
  }

  /** Reads Claude live sessions, Codex writer locks, and Paseo agents once per batch. */
  protected async loadLiveBatch(
    sessions: CatalogSession[],
    existingAgentsSnapshot?: PaseoAgentsSnapshot,
  ): Promise<{
    liveByRoot: Map<string, Set<string>>;
    codexLocksByRoot: Map<string, Set<string> | null>;
    agentsSnapshot: PaseoAgentsSnapshot;
  }> {
    const uniqueRoots = new Map<string, AgentRoot>();
    for (const session of sessions) {
      if (!uniqueRoots.has(session.root.id)) uniqueRoots.set(session.root.id, session.root);
    }
    const codexRoots = [...uniqueRoots.values()].filter((root) => root.provider === "codex");
    const [liveEntries, codexLockEntries, agentsSnapshot] = await Promise.all([
      Promise.all([...uniqueRoots.values()]
        .filter((root) => root.provider === "claude")
        .map(async (root) => [root.id, await liveSessionIds(root.real, root.provider, this.alive)] as const)),
      Promise.all(codexRoots.map(async (root) => [root.id, await codexLockSessionIds(root.real)] as const)),
      existingAgentsSnapshot ? Promise.resolve(existingAgentsSnapshot) : paseoAgentsSnapshot(this.home),
    ]);
    return {
      liveByRoot: new Map(liveEntries),
      codexLocksByRoot: new Map(codexLockEntries),
      agentsSnapshot,
    };
  }

  /**
   * Checks liveness for one session using batch-cached root/lock/agent sets plus per-session Codex writer-lock
   * and Antigravity presence-lock checks. Any existing Codex `.lock` file protects the thread regardless of mtime
   * (Codex removes locks on clean exit and holds OS flock without updating mtime); writer/presence locks and
   * running Paseo checks are NEVER bypassed by `skipRecentGuardKeys`.
   */
  private async blockedNow(
    session: CatalogSession,
    liveByRoot?: Map<string, Set<string>>,
    agentsSnapshot?: PaseoAgentsSnapshot,
    codexLocksByRoot?: Map<string, Set<string> | null>,
    options: {
      excludePaseoAgentIds?: ReadonlySet<string> | string;
      isAntigravityLiveNow?: ReturnType<typeof createAntigravityLiveChecker>;
    } = {},
  ): Promise<ReasonCode | null> {
    let agyLive: "running" | "recent" | null = null;
    if (session.provider === "antigravity") {
      const checkLive = options.isAntigravityLiveNow ?? isAntigravitySessionLive;
      agyLive = await checkLive(session.root.real, session.sessionId, this.now(), this.recentMs);
      if (agyLive === "running") return "running";
    } else if (session.provider === "claude") {
      const live = liveByRoot?.get(session.root.id) ?? (await liveSessionIds(session.root.real, "claude", this.alive));
      if (live.has(session.sessionId)) return "running";
    }
    const snapshot = agentsSnapshot ?? (await paseoAgentsSnapshot(this.home));
    if (hasRunningPaseoAgentForSession(snapshot, session.sessionId, options.excludePaseoAgentIds)) {
      return "paseo_running";
    }
    if (session.provider === "codex") {
      const rootLocks = codexLocksByRoot?.get(session.root.id);
      const hasLock = rootLocks ? rootLocks.has(session.sessionId) : await codexLockExists(session.root.real, session.sessionId);
      if (hasLock) {
        const lockMs = await codexLockMtime(session.root.real, session.sessionId);
        if (lockMs > 0) return this.recentlyWritten(lockMs) ? "recent" : "running";
        if (await codexLockExists(session.root.real, session.sessionId)) return "running";
      }
    }
    return agyLive;
  }

  /**
   * Rechecks liveness in `Trash.moveIn`'s `beforeCommit` hook for sessions that became active mid-batch.
   */
  private async revalidateLiveAtCommit(
    session: CatalogSession,
    files: readonly PlannedFile[],
    bypassRecentFileGuard: boolean,
    options: {
      excludePaseoAgentIds?: ReadonlySet<string> | string;
      paseoLiveIndex?: PaseoLiveIndex;
      isClaudeSessionLiveNow?: (rootPath: string, sessionId: string, opts?: { bypassCache?: boolean }) => Promise<boolean>;
      isAntigravityLiveNow?: ReturnType<typeof createAntigravityLiveChecker>;
      planSignature?: Awaited<ReturnType<typeof antigravityPlanSignature>>;
      checkMtimeByPath?: Map<string, (mtimeMs: number) => void>;
      checkDeadline?: () => void;
    } = {},
  ): Promise<ReasonCode | null> {
    if (session.provider === "codex") {
      if (await codexLockExists(session.root.real, session.sessionId)) {
        const lockMs = await codexLockMtime(session.root.real, session.sessionId);
        return lockMs > 0 && this.recentlyWritten(lockMs) ? "recent" : "running";
      }
    } else if (session.provider === "antigravity") {
      const checkLive = options.isAntigravityLiveNow ?? isAntigravitySessionLive;
      const agyLive = await checkLive(session.root.real, session.sessionId, this.now(), this.recentMs);
      if (agyLive) return agyLive;
    } else {
      const claudeLive = options.isClaudeSessionLiveNow
        ? await options.isClaudeSessionLiveNow(session.root.real, session.sessionId)
        : (await liveSessionIds(session.root.real, "claude", this.alive)).has(session.sessionId);
      if (claudeLive) return "running";
    }

    if (options.paseoLiveIndex) {
      if (
        await options.paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
          cwd: session.parsed.cwd,
        })
      ) {
        return "paseo_running";
      }
    } else {
      const freshAgents = await paseoAgentsSnapshot(this.home);
      if (hasRunningPaseoAgentForSession(freshAgents, session.sessionId, options.excludePaseoAgentIds)) {
        return "paseo_running";
      }
    }

    if (!bypassRecentFileGuard && this.recentMs > 0) {
      const planSignature = options.planSignature;
      for (const file of files) {
        options.checkDeadline?.();
        if (file.kind === "brain-dir" && file.absolute === session.sessionDir && planSignature && options.checkMtimeByPath) {
          const current = await antigravityPlanSignature(session);
          if (current && sameBigIntStat(current.dir, planSignature.dir) && sameBigIntStat(current.anchor, planSignature.anchor)) {
            if (this.recentlyWritten(file.newestMs)) return "recent";
            // The readability walk can check for writes to descendants without another tree walk.
            options.checkMtimeByPath.set(file.absolute, (mtimeMs) => {
              if (this.recentlyWritten(mtimeMs)) throw new OperationError("recent");
            });
            continue;
          }
        }
        try {
          const info = await lstat(file.absolute);
          if (info.isSymbolicLink()) continue;
          const newestMs = info.isDirectory() ? (await treeSize(file.absolute, options.checkDeadline)).newestMs : info.mtimeMs;
          if (this.recentlyWritten(newestMs)) return "recent";
        } catch (error) {
          if (error instanceof CleanupTimeoutError) throw error;
          // Missing file is handled by Trash.moveIn.
        }
      }
    }
    return null;
  }

  private recentlyWritten(newestMs: number): boolean {
    return this.now() - newestMs < this.recentMs;
  }

  private isDeadlineExpired(deadlineMs: number | undefined): boolean {
    return deadlineMs !== undefined && this.now() >= deadlineMs;
  }

  private async catalogForKeys(keys: readonly string[]): Promise<Catalog> {
    const materialized = this.materializeCatalog();
    if (materialized && this.now() - materialized.scannedAt < STALE_MS && keys.every((key) => materialized.sessions.has(key))) {
      return materialized;
    }
    return this.fresh();
  }

  /**
   * Applies O(P + D) incremental removals directly to the live catalog maps (grouping sibling &
   * duplicate-ID removals once per parent/lookup instead of quadratic per-deletion filtering)
   * without walking `catalog.indexed` or re-assembling the entire catalog on every delete chunk.
   * Deferred deletions are coalesced into AT MOST ONE `assembleCatalog` pass on the next full-catalog read!
   */
  private applyIncrementalDeletions(catalog: Catalog, deletedKeys: ReadonlySet<string>): void {
    const removed = new Set<string>(deletedKeys);
    for (const dk of deletedKeys) {
      const directChildren = catalog.childrenByParent.get(dk);
      if (directChildren) {
        for (const child of directChildren) {
          if (child.session.embedded) {
            removed.add(child.session.key);
          }
        }
      }
    }
    const removedChildrenByParent = new Map<string, Set<string>>();
    const removedByLookup = new Map<string, Set<string>>();
    for (const rk of removed) {
      const indexedEntry = catalog.indexedByKey.get(rk);
      const parentKey = indexedEntry?.summary.parentKey ?? indexedEntry?.session.parentKeyHint ?? null;
      const session = catalog.sessions.get(rk) ?? indexedEntry?.session;
      if (session) {
        const lookup = sessionIdLookupKey(session.provider, session.sessionId);
        let lookupSet = removedByLookup.get(lookup);
        if (!lookupSet) {
          lookupSet = new Set<string>();
          removedByLookup.set(lookup, lookupSet);
        }
        lookupSet.add(rk);
      }
      if (parentKey && !removed.has(parentKey)) {
        let childSet = removedChildrenByParent.get(parentKey);
        if (!childSet) {
          childSet = new Set<string>();
          removedChildrenByParent.set(parentKey, childSet);
        }
        childSet.add(rk);
      }
      catalog.sessions.delete(rk);
      catalog.indexedByKey.delete(rk);
      catalog.childrenByParent.delete(rk);
      catalog.coordinatorSwarmCache.delete(rk);
      this.pendingCatalogDeletions.add(rk);
    }
    for (const [lookup, keysToDrop] of removedByLookup) {
      const existing = catalog.bySessionId.get(lookup);
      if (!existing) continue;
      const next = existing.filter((other) => !keysToDrop.has(other));
      if (next.length > 0) catalog.bySessionId.set(lookup, next);
      else catalog.bySessionId.delete(lookup);
    }
    for (const [parentKey, keysToDrop] of removedChildrenByParent) {
      const existing = catalog.childrenByParent.get(parentKey);
      if (!existing) continue;
      const next = existing.filter((c) => !keysToDrop.has(c.session.key));
      if (next.length > 0) catalog.childrenByParent.set(parentKey, next);
      else catalog.childrenByParent.delete(parentKey);
    }
    catalog.treeStatsCache.clear();
  }

  private materializeCatalog(): Catalog | null {
    if (!this.catalog) {
      this.pendingCatalogDeletions.clear();
      this.pendingCatalogPartial = false;
      return null;
    }
    if (this.pendingCatalogDeletions.size === 0) {
      return this.catalog;
    }
    const pending = new Set(this.pendingCatalogDeletions);
    const wasPartial = this.pendingCatalogPartial;
    const prevScannedAt = this.catalog.scannedAt;
    this.pendingCatalogDeletions.clear();
    this.pendingCatalogPartial = false;
    const rebuilt = this.rebuildCatalogFromRemaining(this.catalog, pending, wasPartial ? 0 : prevScannedAt);
    this.catalog = rebuilt;
    return rebuilt;
  }

  private rebuildCatalogFromRemaining(
    catalog: Catalog,
    deletedKeys: ReadonlySet<string>,
    scannedAt = this.now(),
  ): Catalog {
    // Embedded Claude subagents are moved to trash along with their parent directory.
    const removedKeys = new Set<string>(deletedKeys);
    for (const entry of catalog.indexed) {
      if (!entry.session.embedded) continue;
      const parentKey = entry.summary.parentKey ?? entry.session.parentKeyHint ?? null;
      if (parentKey && deletedKeys.has(parentKey)) {
        removedKeys.add(entry.session.key);
        catalog.sessions.delete(entry.session.key);
      }
    }
    const remaining: IndexedSession[] = [];
    for (const entry of catalog.indexed) {
      if (removedKeys.has(entry.session.key)) continue;
      const lookup = sessionIdLookupKey(entry.session.provider, entry.session.sessionId);
      const nextDup = !entry.session.embedded && (catalog.bySessionId.get(lookup)?.length ?? 0) > 1;
      remaining.push(entry.summary.duplicateId === nextDup ? entry : { ...entry, summary: { ...entry.summary, duplicateId: nextDup } });
    }
    return this.assembleCatalog(catalog, remaining, catalog.live, catalog.agentsSnapshot, catalog.profileRootReals, scannedAt);
  }

  async previewDelete(keys: string[]): Promise<PreviewOutput> {
    const uniqueKeys = [...new Set(keys)];
    const catalog = await this.catalogForKeys(uniqueKeys);
    const targetSessions = uniqueKeys.map((key) => catalog.sessions.get(key)).filter((s): s is CatalogSession => Boolean(s));
    const { liveByRoot, codexLocksByRoot, agentsSnapshot } = await this.loadLiveBatch(targetSessions);
    const planCtx = createPlanContext();
    const isAntigravityLiveNow = createAntigravityLiveChecker();

    const items = await mapConcurrent(uniqueKeys, 16, async (key): Promise<PreviewItem> => {
      const session = catalog.sessions.get(key);
      if (!session) {
        return { key, provider: providerFromKey(key), title: "", fingerprint: "", files: [], bytes: 0, blocked: "not_found" };
      }
      if (session.embedded) {
        return {
          key,
          provider: session.provider,
          title: catalog.indexedByKey.get(key)?.summary.title ?? "",
          fingerprint: "",
          files: [],
          bytes: 0,
          blocked: "managed_by_parent",
        };
      }
      const plan = await planSession(session, catalog, planCtx);
      if (plan.files.length === 0) {
        return { key, provider: session.provider, title: catalog.indexedByKey.get(key)?.summary.title ?? "", fingerprint: "", files: [], bytes: 0, blocked: "not_found" };
      }
      const newest = Math.max(0, ...plan.files.map((file) => file.newestMs));
      const blocked =
        (await this.blockedNow(session, liveByRoot, agentsSnapshot, codexLocksByRoot, { isAntigravityLiveNow })) ??
        (this.recentlyWritten(newest) ? "recent" : null);
      return {
        key,
        provider: session.provider,
        title: catalog.indexedByKey.get(key)?.summary.title ?? "",
        fingerprint: plan.fingerprint,
        files: plan.files.map((file) => ({ path: file.rel, kind: file.kind, bytes: file.bytes })),
        bytes: plan.files.reduce((sum, file) => sum + file.bytes, 0),
        blocked,
      };
    });
    const deletable = items.filter((item) => !item.blocked);
    return {
      items,
      deletable: deletable.length,
      files: deletable.reduce((sum, item) => sum + item.files.length, 0),
      bytes: deletable.reduce((sum, item) => sum + item.bytes, 0),
    };
  }

  private async executeDeleteTargets(
    catalog: Catalog,
    uniqueItems: readonly { key: string; fingerprint: string | null; index: number }[],
    options: {
      excludePaseoAgentIds?: ReadonlySet<string> | string;
      skipRecentGuardKeys?: ReadonlySet<string>;
      realpathCache?: Map<string, Promise<string>>;
      deadlineMs?: number;
      expectedKeySet?: ReadonlySet<string> | null;
    } = {},
  ): Promise<{
    results: OperationResult[];
    timedOutIndices: Set<number>;
    partialTrashIndices: Set<number>;
    planChangedIndices: Set<number>;
  }> {
    const results = new Array<OperationResult>(uniqueItems.length);
    const timedOutIndices = new Set<number>();
    const partialTrashIndices = new Set<number>();
    const planChangedIndices = new Set<number>();
    const markAllRemainingTimedOut = () => {
      for (const item of uniqueItems) {
        if (!results[item.index]) {
          timedOutIndices.add(item.index);
          results[item.index] = { id: item.key, ok: false, reason: "io_error", trashId: null };
        }
      }
    };

    if (this.isDeadlineExpired(options.deadlineMs)) {
      markAllRemainingTimedOut();
      return { results, timedOutIndices, partialTrashIndices, planChangedIndices };
    }

    const targetSessions = uniqueItems.map(({ key }) => catalog.sessions.get(key)).filter((s): s is CatalogSession => Boolean(s));
    const paseoLiveOutcome = await this.awaitReadOnlyWithinDeadline(this.createLiveIndex(), options.deadlineMs);
    if (paseoLiveOutcome.timedOut || this.isDeadlineExpired(options.deadlineMs)) {
      markAllRemainingTimedOut();
      return { results, timedOutIndices, partialTrashIndices, planChangedIndices };
    }
    const paseoLiveIndex = paseoLiveOutcome.value;
    const liveBatchOutcome = await this.awaitReadOnlyWithinDeadline(
      this.loadLiveBatch(targetSessions, paseoLiveIndex.snapshot),
      options.deadlineMs,
    );
    if (liveBatchOutcome.timedOut || this.isDeadlineExpired(options.deadlineMs)) {
      markAllRemainingTimedOut();
      return { results, timedOutIndices, partialTrashIndices, planChangedIndices };
    }
    const { liveByRoot, codexLocksByRoot, agentsSnapshot } = liveBatchOutcome.value;
    const isClaudeSessionLiveNow = createClaudeLiveChecker(this.alive, this.now);
    const isAntigravityLiveNow = createAntigravityLiveChecker();

    const planCtx = createPlanContext();
    const realpathCache = options.realpathCache ?? new Map<string, Promise<string>>();
    const indexBatch = new BatchIndexSession();

    // Serialize only duplicate-ID siblings (same provider:sessionId) so shared-artifact retention stays deterministic.
    const groupMap = new Map<string, { key: string; fingerprint: string | null; index: number }[]>();
    for (const item of uniqueItems) {
      const session = catalog.sessions.get(item.key);
      const groupKey = session ? sessionIdLookupKey(session.provider, session.sessionId) : `missing:${item.key}`;
      const bucket = groupMap.get(groupKey);
      if (bucket) bucket.push(item);
      else groupMap.set(groupKey, [item]);
    }

    const deletedKeys = new Set<string>();
    const partialSessions = new Map<string, CatalogSession>();
    const removeFromCatalogMaps = (targetKey: string, targetSession: CatalogSession) => {
      catalog.sessions.delete(targetKey);
      const lookup = sessionIdLookupKey(targetSession.provider, targetSession.sessionId);
      const siblings = (catalog.bySessionId.get(lookup) ?? []).filter((other) => other !== targetKey);
      if (siblings.length) catalog.bySessionId.set(lookup, siblings);
      else catalog.bySessionId.delete(lookup);
      deletedKeys.add(targetKey);
    };
    // When bounded by an RPC deadline, run sequentially so at most ONE move can be in-flight at cutoff.
    const concurrency = options.deadlineMs !== undefined ? 1 : 16;
    try {
      await mapConcurrent([...groupMap.values()], concurrency, async (group) => {
        for (const { key, fingerprint, index } of group) {
          if (this.isDeadlineExpired(options.deadlineMs)) {
            timedOutIndices.add(index);
            results[index] = { id: key, ok: false, reason: "io_error", trashId: null };
            continue;
          }
          const session = catalog.sessions.get(key);
          if (!session) {
            results[index] = { id: key, ok: false, reason: "not_found", trashId: null };
            continue;
          }
          try {
            if (session.embedded) throw new OperationError("managed_by_parent");
            const planOutcome = await this.awaitReadOnlyWithinDeadline(
              this.beforePlanSession().then(async () => {
                const planSignature = this.recentMs > 0 && !options.skipRecentGuardKeys?.has(key)
                  ? await antigravityPlanSignature(session)
                  : null;
                const plan = await planSession(session, catalog, planCtx);
                return { plan, planSignature };
              }),
              options.deadlineMs,
            );
            if (planOutcome.timedOut) {
              timedOutIndices.add(index);
              results[index] = { id: key, ok: false, reason: "io_error", trashId: null };
              continue;
            }
            const { plan, planSignature } = planOutcome.value;
            if (plan.files.length === 0) throw new OperationError("not_found");
            if (fingerprint !== null && plan.fingerprint !== fingerprint) throw new OperationError("changed");
            const blockedOutcome = await this.awaitReadOnlyWithinDeadline(
              this.beforeBlockedNow().then(() =>
                this.blockedNow(session, liveByRoot, agentsSnapshot, codexLocksByRoot, {
                  excludePaseoAgentIds: options.excludePaseoAgentIds,
                  isAntigravityLiveNow,
                }),
              ),
              options.deadlineMs,
            );
            if (blockedOutcome.timedOut) {
              timedOutIndices.add(index);
              results[index] = { id: key, ok: false, reason: "io_error", trashId: null };
              continue;
            }
            const blocked = blockedOutcome.value;
            if (blocked) throw new OperationError(blocked);
            // `skipRecentGuardKeys` is scoped strictly to the archived agent's own root session;
            // all descendants/forks/subagents/swarm workers retain `recentlyWritten` protection.
            const bypassRecentFileGuard = Boolean(options.skipRecentGuardKeys?.has(key));
            if (!bypassRecentFileGuard && this.recentlyWritten(Math.max(0, ...plan.files.map((file) => file.newestMs)))) {
              throw new OperationError("recent");
            }
            if (this.isDeadlineExpired(options.deadlineMs)) {
              timedOutIndices.add(index);
              results[index] = { id: key, ok: false, reason: "io_error", trashId: null };
              continue;
            }
            const movesClaudeSessionDir = Boolean(
              session.provider === "claude" &&
                !session.embedded &&
                session.sessionDir &&
                plan.files.some((file) => file.kind === "session-dir" && file.absolute === session.sessionDir),
            );
            const summary = catalog.indexedByKey.get(key)?.summary;
            const checkMtimeByPath = new Map<string, (mtimeMs: number) => void>();
            const checkDeadline = options.deadlineMs === undefined ? undefined : () => {
              if (this.isDeadlineExpired(options.deadlineMs)) throw new CleanupTimeoutError();
            };
            const moved = await this.trash.moveIn(
              {
                key,
                provider: session.provider,
                sessionId: session.sessionId,
                title: summary?.title ?? "",
                cwd: summary?.cwd ?? session.parsed.cwd,
                root: session.root,
                projectDir: session.projectDir,
              },
              plan.files,
              async () => {
                if (session.provider === "claude") return (await indexBatch.removeClaude(session.projectPath, session.sessionId)).removed;
                if (session.provider === "codex") return (await indexBatch.removeCodex(session.root.real, session.sessionId)).removed;
                return (await indexBatch.removeAntigravity(session.root.real, session.sessionId)).removed;
              },
              realpathCache,
              async () => {
                if (this.isDeadlineExpired(options.deadlineMs)) {
                  throw new CleanupTimeoutError();
                }
                const liveAtCommit = await this.revalidateLiveAtCommit(session, plan.files, bypassRecentFileGuard, {
                  excludePaseoAgentIds: options.excludePaseoAgentIds,
                  paseoLiveIndex,
                  isClaudeSessionLiveNow,
                  isAntigravityLiveNow,
                  planSignature,
                  checkMtimeByPath,
                  checkDeadline,
                });
                if (liveAtCommit) {
                  throw new OperationError(liveAtCommit);
                }
                if (this.isDeadlineExpired(options.deadlineMs)) {
                  throw new CleanupTimeoutError();
                }
              },
              async () => {
                if (this.isDeadlineExpired(options.deadlineMs)) {
                  throw new CleanupTimeoutError();
                }
                if (session.provider === "codex") {
                  if (await codexLockExists(session.root.real, session.sessionId)) {
                    const lockMs = await codexLockMtime(session.root.real, session.sessionId);
                    throw new OperationError(lockMs > 0 && this.recentlyWritten(lockMs) ? "recent" : "running");
                  }
                } else if (session.provider === "antigravity") {
                  const agyLive = await isAntigravityLiveNow(
                    session.root.real,
                    session.sessionId,
                    this.now(),
                    this.recentMs,
                  );
                  if (agyLive) {
                    throw new OperationError(agyLive);
                  }
                }
                if (
                  await paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
                    directOnly: true,
                    cwd: session.parsed.cwd,
                  })
                ) {
                  throw new OperationError("paseo_running");
                }
                if (this.isDeadlineExpired(options.deadlineMs)) {
                  throw new CleanupTimeoutError();
                }
              },
              async (file, fileIndex) => {
                if (session.provider === "codex" && file.kind === "rollout") {
                  if (await codexLockExists(session.root.real, session.sessionId)) {
                    const lockMs = await codexLockMtime(session.root.real, session.sessionId);
                    throw new OperationError(lockMs > 0 && this.recentlyWritten(lockMs) ? "recent" : "running");
                  }
                  if (
                    await paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
                      directOnly: true,
                      cwd: session.parsed.cwd,
                    })
                  ) {
                    throw new OperationError("paseo_running");
                  }
                } else if (session.provider === "claude") {
                  if (file.kind === "transcript") {
                    const claudeLiveNow = await isClaudeSessionLiveNow(session.root.real, session.sessionId, {
                      bypassCache: true,
                    });
                    if (claudeLiveNow) {
                      throw new OperationError("running");
                    }
                    if (
                      await paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
                        directOnly: true,
                        cwd: session.parsed.cwd,
                      })
                    ) {
                      throw new OperationError("paseo_running");
                    }
                    // Whenever the move plan omits `session-dir` (REGARDLESS of whether `session.sessionDir`
                    // was set in the catalog!), confirm strict `ENOENT` on `<projectDir>/<sessionId>` right
                    // before transcript rename (AFTER live guards) so any existing/unreadable/symlink dir fails closed!
                    if (!movesClaudeSessionDir) {
                      await assertClaudeSessionDirConfirmedAbsent(session);
                    }
                  } else if (file.kind === "session-dir" && movesClaudeSessionDir) {
                    // Run live checks FIRST (fresh uncached Claude PID & targeted workspace-dir Paseo live check),
                    // then run `verifyClaudeSubagentsAtClaim` (with pre- & post-walk directory signature revalidation)
                    // IMMEDIATELY before returning to `rename()` with zero awaits after it!
                    const claudeLiveNow = await isClaudeSessionLiveNow(session.root.real, session.sessionId, {
                      bypassCache: true,
                    });
                    if (claudeLiveNow) {
                      throw new OperationError("running");
                    }
                    if (
                      await paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
                        directOnly: true,
                        cwd: session.parsed.cwd,
                      })
                    ) {
                      throw new OperationError("paseo_running");
                    }
                    await verifyClaudeSubagentsAtClaim(session, options.expectedKeySet, realpathCache);
                  }
                } else if (session.provider === "antigravity" && fileIndex === 0) {
                  const agyLive = await isAntigravityLiveNow(
                    session.root.real,
                    session.sessionId,
                    this.now(),
                    this.recentMs,
                  );
                  if (agyLive) {
                    throw new OperationError(agyLive);
                  }
                  if (
                    await paseoLiveIndex.isSessionRunningNow(session.sessionId, options.excludePaseoAgentIds, {
                      directOnly: true,
                      cwd: session.parsed.cwd,
                    })
                  ) {
                    throw new OperationError("paseo_running");
                  }
                }
                // On the first file of a session (before ANY file of this session has moved), re-check
                // the deadline AFTER all async liveness/inventory guards complete. Once file #0 has moved
                // (`fileIndex > 0`), let the session finish moving & reconciling cleanly without mid-session abort!
                if (fileIndex === 0 && this.isDeadlineExpired(options.deadlineMs)) {
                  throw new CleanupTimeoutError();
                }
              },
              async (file, _fileIndex, claimedPath) => {
                // Re-verify Claude `session-dir` subagent inventory ON the isolated journaled `.sm-claim-...`
                // directory after rename (before moving into Trash) so any late subagent written right before
                // rename triggers clean rollback of both `session-dir` and `transcript` with zero Trash residue!
                if (session.provider === "claude" && file.kind === "session-dir" && movesClaudeSessionDir) {
                  await verifyClaudeSubagentsAtClaim(session, options.expectedKeySet, realpathCache, claimedPath);
                }
              },
              {
                checkMtimeByPath,
                checkDeadline,
                boundReadOnly: checkDeadline
                  ? async <T>(promise: Promise<T>): Promise<T> => {
                      const outcome = await this.awaitReadOnlyWithinDeadline(promise, options.deadlineMs);
                      if (outcome.timedOut) {
                        throw new CleanupTimeoutError();
                      }
                      return outcome.value;
                    }
                  : undefined,
              },
            );
            removeFromCatalogMaps(key, session);
            if (movesClaudeSessionDir && moved.complete && session.claudeSubagentKeys) {
              for (const subKey of session.claudeSubagentKeys) {
                deletedKeys.add(subKey);
              }
            }
            if (moved.complete) {
              const localChildren = catalog.childrenByParent.get(key);
              if (localChildren) {
                for (const child of localChildren) {
                  if (child.session.embedded) {
                    deletedKeys.add(child.session.key);
                  }
                }
              }
            }
            if (!moved.complete) {
              partialSessions.set(key, session);
              partialTrashIndices.add(index);
            }
            results[index] = { id: key, ok: true, reason: null, trashId: moved.trashId };
          } catch (error) {
            if (error instanceof CleanupTimeoutError) {
              timedOutIndices.add(index);
              results[index] = { id: key, ok: false, reason: "io_error", trashId: null };
              continue;
            }
            if (error instanceof CleanupPlanChangedError) {
              planChangedIndices.add(index);
              results[index] = { id: key, ok: false, reason: "changed", trashId: null };
              continue;
            }
            if (error instanceof PartialTrashError) {
              partialSessions.set(key, session);
              partialTrashIndices.add(index);
            }
            results[index] = {
              id: key,
              ok: false,
              reason: reasonOf(error),
              trashId: error instanceof PartialTrashError ? error.trashId : null,
            };
          }
        }
      });
    } finally {
      await indexBatch.flush();
    }

    // Reconcile any partial-trash failures (even single-item failures): remove sessions whose
    // primary artifact already moved into Trash and expire catalog freshness so disk state resyncs.
    for (const [pKey, pSession] of partialSessions) {
      const primaryStillPresent = await lstat(pSession.transcript.path).then(
        () => true,
        () => false,
      );
      if (!primaryStillPresent) {
        removeFromCatalogMaps(pKey, pSession);
      }
      if (pSession.provider === "claude" && pSession.sessionDir && pSession.claudeSubagentKeys?.length) {
        const sessionDirMoved = await lstat(pSession.sessionDir).then(
          () => false,
          (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT",
        );
        if (sessionDirMoved) {
          for (const subKey of pSession.claudeSubagentKeys) {
            deletedKeys.add(subKey);
          }
        }
      }
    }
    if (deletedKeys.size > 0 || partialSessions.size > 0) {
      // Commit deletions strictly against the CURRENT `this.catalog` generation — NEVER assign
      // `this.catalog = catalog`, which could overwrite a concurrent `materializeCatalog()` or scan
      // and resurrect previously deleted rows!
      const currentCatalog = this.catalog;
      if (currentCatalog) {
        if (deletedKeys.size > 0) {
          this.applyIncrementalDeletions(currentCatalog, deletedKeys);
        }
        if (partialSessions.size > 0) {
          this.pendingCatalogPartial = true;
          this.catalog = { ...currentCatalog, scannedAt: 0 };
        }
      }
      this.epoch += 1;
      this.trashCache = null;
      this.directTargetCache.clear();
      this.directMissCache.clear();
      this.dirListCache.clear();
    }
    return { results, timedOutIndices, partialTrashIndices, planChangedIndices };
  }

  async deleteSessions(items: { key: string; fingerprint: string }[]): Promise<OperationOutput> {
    return this.exclusive(async () => {
      this.lastFreshBatchGroup = null;
      const seen = new Set<string>();
      const uniqueItems: { key: string; fingerprint: string; index: number }[] = [];
      for (const item of items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        uniqueItems.push({ key: item.key, fingerprint: item.fingerprint, index: uniqueItems.length });
      }
      const catalog = await this.catalogForKeys(uniqueItems.map((item) => item.key));
      const { results } = await this.executeDeleteTargets(catalog, uniqueItems);
      return { results };
    });
  }

  private getCoordinatorSwarmDiscovery(catalog: Catalog, root: CatalogSession): Promise<CoordinatorSwarmDiscovery> {
    if (root.provider !== "antigravity") {
      return Promise.resolve({ verifiedCoordinator: false, workerIds: [] });
    }
    const cached = catalog.coordinatorSwarmCache.get(root.key);
    if (cached) return cached;
    const promise = readCoordinatorSwarmDiscovery(catalog, root).catch(() => ({
      verifiedCoordinator: false,
      workerIds: [],
    }));
    catalog.coordinatorSwarmCache.set(root.key, promise);
    return promise;
  }

  private async collectAgentTree(catalog: Catalog, root: CatalogSession): Promise<AgentTreeCollection> {
    await this.beforeCollectAgentTree();
    const rootEntry = catalog.indexedByKey.get(root.key);
    let hasSwarm =
      root.provider === "antigravity" &&
      Boolean(rootEntry?.summary.swarmId || root.parsed.swarmId || rootEntry?.summary.relation === "swarm");

    const visited = new Set<string>([root.key]);
    const queue: CatalogSession[] = [root];

    if (root.provider === "antigravity") {
      const discovery = await this.getCoordinatorSwarmDiscovery(catalog, root);
      if (discovery.verifiedCoordinator) {
        hasSwarm = true;
        for (const workerId of discovery.workerIds) {
          const workerSession = this.findSameRootSession(catalog, "antigravity", root.root.id, workerId);
          if (workerSession && workerSession.root.id === root.root.id && !visited.has(workerSession.key)) {
            visited.add(workerSession.key);
            queue.push(workerSession);
          }
        }
      }
    }

    const standaloneTargets: CatalogSession[] = [];
    const embeddedKeySetsByParent = new Map<string, Set<string>>();
    const allSessionKeySet = new Set<string>();
    const addEmbeddedKey = (parentKey: string, childKey: string) => {
      allSessionKeySet.add(childKey);
      let bucket = embeddedKeySetsByParent.get(parentKey);
      if (!bucket) {
        bucket = new Set<string>();
        embeddedKeySetsByParent.set(parentKey, bucket);
      }
      bucket.add(childKey);
    };
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (!current) continue;
      allSessionKeySet.add(current.key);
      const currentEntry = catalog.indexedByKey.get(current.key);
      if (
        root.provider === "antigravity" &&
        (currentEntry?.summary.swarmId || current.parsed.swarmId || currentEntry?.summary.relation === "swarm")
      ) {
        hasSwarm = true;
      }
      if (current.embedded) {
        const parentKey = currentEntry?.summary.parentKey ?? current.parentKeyHint ?? root.key;
        addEmbeddedKey(parentKey, current.key);
      } else {
        standaloneTargets.push(current);
        // Include canonical physical keys for EVERY `.jsonl` under `<sessionId>/subagents/`
        // (independent of transcript parsing success) so preview, confirmation, and claim match 100%.
        if (current.provider === "claude" && current.claudeSubagentKeys?.length) {
          for (const physicalKey of current.claudeSubagentKeys) {
            addEmbeddedKey(current.key, physicalKey);
          }
        }
      }
      for (const childEntry of catalog.childrenByParent.get(current.key) ?? []) {
        // Never cross provider data roots during descendant traversal.
        if (childEntry.session.root.id !== root.root.id) continue;
        if (visited.has(childEntry.session.key)) continue;
        visited.add(childEntry.session.key);
        queue.push(childEntry.session);
      }
    }

    const embeddedCountByParent = new Map<string, number>();
    const embeddedKeysByParent = new Map<string, string[]>();
    for (const [parentKey, keySet] of embeddedKeySetsByParent) {
      const keys = [...keySet];
      embeddedKeysByParent.set(parentKey, keys);
      embeddedCountByParent.set(parentKey, keys.length);
    }

    return {
      standaloneTargets,
      embeddedCountByParent,
      embeddedKeysByParent,
      allSessionKeys: [...allSessionKeySet],
      hasSwarm,
    };
  }

  private topAncestorKey(catalog: Catalog, startKey: string): string {
    let curr = startKey;
    const seen = new Set<string>([curr]);
    for (let hops = 0; hops < 16; hops += 1) {
      const parentKey = catalog.indexedByKey.get(curr)?.summary.parentKey ?? null;
      if (!parentKey || seen.has(parentKey) || !catalog.indexedByKey.has(parentKey)) break;
      seen.add(parentKey);
      curr = parentKey;
    }
    return curr;
  }

  /**
   * Runs ONE fresh scan, resolves each agent's native session tree using strict provider-profile &
   * cross-root ambiguity rules, deduplicates overlapping native session keys across all selected
   * agents, and returns an authoritative confirmation preview plan + deduplicated `treesByRootKey`.
   */
  async previewSessionTreesForAgents(
    targets: readonly PreviewSessionTreeInput[],
  ): Promise<PaseoAgentsPreviewDeleteOutput> {
    if (targets.length === 0) {
      return {
        uniqueSessionsCount: 0,
        uniqueSubagentCount: 0,
        swarmCount: 0,
        sessionKeys: [],
        rootSessionKeys: [],
        subagentSessionKeys: [],
        swarmIds: [],
        treesByRootKey: {},
        byAgent: {},
      };
    }

    if (this.scanPromise !== null) {
      this.epoch += 1;
    }
    const catalog = await this.fresh();

    const byAgent: Record<string, PaseoAgentDeletePreviewEntry> = {};
    const treesByRootKey: Record<string, string[]> = {};
    const treeByRootKey = new Map<string, AgentTreeCollection>();
    const uniqueRootKeys = new Set<string>();
    const uniqueStandaloneEmbedded = new Map<string, number>();
    const confirmedSessionKeys = new Set<string>();
    const uniqueSwarmKeys = new Set<string>();

    for (const target of targets) {
      const unwrappedId = unwrapNativeSessionId(target.sessionId);
      if (!unwrappedId || !SAFE_SEGMENT.test(unwrappedId)) {
        byAgent[target.agentId] = {
          linkedSessionCount: 0,
          linkedSubagentCount: 0,
          hasSwarm: false,
          ambiguousRoot: false,
          rootSessionKey: null,
        };
        continue;
      }

      const resolvedProfileDirReal = target.providerProfileDir
        ? await this.resolveCanonicalDir(target.providerProfileDir)
        : undefined;
      const match = this.resolveCatalogMatchIn(
        catalog,
        target.provider,
        unwrappedId,
        target.cwd ?? "",
        target.providerProfile,
        resolvedProfileDirReal,
      );
      if (match.status === "ambiguous_root") {
        byAgent[target.agentId] = {
          linkedSessionCount: 0,
          linkedSubagentCount: 0,
          hasSwarm: false,
          ambiguousRoot: true,
          rootSessionKey: null,
        };
        continue;
      }
      if (match.status !== "matched") {
        byAgent[target.agentId] = {
          linkedSessionCount: 0,
          linkedSubagentCount: 0,
          hasSwarm: false,
          ambiguousRoot: false,
          rootSessionKey: null,
        };
        continue;
      }

      const root = match.session;
      let tree = treeByRootKey.get(root.key);
      if (!tree) {
        tree = await this.collectAgentTree(catalog, root);
        treeByRootKey.set(root.key, tree);
        treesByRootKey[root.key] = [...new Set(tree.allSessionKeys)].sort();
      }

      let agentLinkedSessions = 0;
      for (const standalone of tree.standaloneTargets) {
        const tracked = tree.embeddedCountByParent.get(standalone.key) ?? 0;
        const emb = standalone.provider === "claude" ? Math.max(tracked, standalone.subagentCount) : tracked;
        agentLinkedSessions += 1 + emb;
        const prev = uniqueStandaloneEmbedded.get(standalone.key) ?? 0;
        uniqueStandaloneEmbedded.set(standalone.key, Math.max(prev, emb));
      }
      for (const key of tree.allSessionKeys) {
        confirmedSessionKeys.add(key);
      }
      uniqueRootKeys.add(root.key);
      if (tree.hasSwarm) {
        uniqueSwarmKeys.add(this.topAncestorKey(catalog, root.key));
      }

      byAgent[target.agentId] = {
        linkedSessionCount: agentLinkedSessions,
        linkedSubagentCount: Math.max(0, agentLinkedSessions - 1),
        hasSwarm: tree.hasSwarm,
        ambiguousRoot: false,
        rootSessionKey: root.key,
      };
    }

    let uniqueSessionsCount = 0;
    for (const emb of uniqueStandaloneEmbedded.values()) {
      uniqueSessionsCount += 1 + emb;
    }
    const uniqueSubagentCount = Math.max(0, uniqueSessionsCount - uniqueRootKeys.size);
    const rootSessionKeys = [...uniqueRootKeys].sort();
    const subagentSessionKeys = [...confirmedSessionKeys].filter((key) => !uniqueRootKeys.has(key)).sort();
    const swarmIds = [...uniqueSwarmKeys].sort();

    return {
      uniqueSessionsCount,
      uniqueSubagentCount,
      swarmCount: uniqueSwarmKeys.size,
      sessionKeys: [...confirmedSessionKeys].sort(),
      rootSessionKeys,
      subagentSessionKeys,
      swarmIds,
      treesByRootKey,
      byAgent,
    };
  }

  /**
   * Moves one or more archived Paseo agents' native session trees safely into Trash in a single
   * batched pass: ONE fresh scan, ONE `loadLiveBatch`, ONE `BatchIndexSession`, and ONE
   * `rebuildCatalogFromRemaining`.
   *
   * Returns BOTH truthful per-agent `sessionCleanup` entries (propagating outcomes to all
   * overlapping agents) AND deduplicated physical session totals (`deletedSessionsCount`,
   * `blockedSessionsCount`, `failedSessionsCount`, `sessionOutcomes`) where each physical session
   * is counted ONCE.
   */
  async deleteSessionTreesBatch(
    targets: readonly DeleteSessionTreeInput[],
    options: DeleteSessionTreesOptions = {},
  ): Promise<DeleteSessionTreesBatchResult> {
    if (targets.length === 0) {
      return {
        results: [],
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
        sessionOutcomes: {},
      };
    }
    const deadlineMs = options.deadlineMs;
    const expectedKeySet = options.expectedSessionKeys ? new Set<string>(options.expectedSessionKeys) : null;
    const outputs = new Array<PaseoAgentSessionCleanup | undefined>(targets.length);
    const validTargets: { index: number; input: DeleteSessionTreeInput; unwrappedId: string }[] = [];

    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      const unwrappedId = unwrapNativeSessionId(target.sessionId);
      if (!unwrappedId || !SAFE_SEGMENT.test(unwrappedId)) {
        outputs[i] = emptySessionCleanup("invalid_session_id");
      } else {
        validTargets.push({ index: i, input: target, unwrappedId });
      }
    }

    if (validTargets.length === 0) {
      return {
        results: outputs.map((o) => o ?? emptySessionCleanup("invalid_session_id")),
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
        sessionOutcomes: {},
      };
    }

    const fillRemainingTimeout = () => {
      for (const item of validTargets) {
        if (!outputs[item.index]) {
          outputs[item.index] = emptySessionCleanup("timeout_budget");
        }
      }
    };

    const makeTimeoutBatchResult = (): DeleteSessionTreesBatchResult => {
      fillRemainingTimeout();
      return {
        results: outputs.map((o) => o ?? emptySessionCleanup("timeout_budget")),
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
        sessionOutcomes: {},
      };
    };

    return this.exclusiveWithDeadline(
      deadlineMs,
      async () => {
        if (this.isDeadlineExpired(deadlineMs)) {
          return makeTimeoutBatchResult();
        }

        // Run ONE fresh scan per delete run (`cleanupBatchGroupId`), reusing the already-fresh,
        // `rebuildCatalogFromRemaining`-updated catalog across consecutive chunks of the same run
        // (within 60s) while preserving 100% of targeted per-source `beforeSourceRename` guards!
        const groupId =
          typeof options.cleanupBatchGroupId === "string" && options.cleanupBatchGroupId.trim().length > 0
            ? options.cleanupBatchGroupId.trim()
            : null;
        const canReuseGroupCatalog = Boolean(
          groupId &&
            this.catalog &&
            this.catalog.scannedAt > 0 &&
            this.scanPromise === null &&
            this.lastFreshBatchGroup &&
            this.lastFreshBatchGroup.groupId === groupId &&
            this.now() - this.lastFreshBatchGroup.at < CLEANUP_BATCH_GROUP_TTL_MS,
        );
        let catalog: Catalog;
        if (canReuseGroupCatalog && this.catalog) {
          catalog = this.catalog;
        } else {
          if (this.scanPromise !== null) {
            this.epoch += 1;
          }
          const scanned = await this.freshWithinDeadline(deadlineMs);
          if (!scanned) {
            return makeTimeoutBatchResult();
          }
          catalog = scanned;
          this.lastFreshBatchGroup = groupId ? { groupId, at: this.now() } : null;
        }
        if (this.isDeadlineExpired(deadlineMs)) {
          return makeTimeoutBatchResult();
        }

        interface TargetTreePlan {
          targetIndex: number;
          rootKey: string;
          tree: AgentTreeCollection;
          unconfirmedKeys: Set<string>;
        }

        const treeByRootKey = new Map<string, AgentTreeCollection>();
        const targetPlans: TargetTreePlan[] = [];
        const uniqueConfirmedByKey = new Map<string, CatalogSession>();
        const allBatchStandaloneMaxEmbedded = new Map<string, number>();
        const allBatchEmbeddedKeysByStandalone = new Map<string, Set<string>>();
        const unconfirmedNullRootTrees: AgentTreeCollection[] = [];
        const batchUnconfirmedKeys = new Set<string>();
        const skipRecentGuardKeys = new Set<string>();
        const excludedPaseoAgentIds = new Set<string>();

        for (const item of validTargets) {
          if (this.isDeadlineExpired(deadlineMs)) {
            fillRemainingTimeout();
            break;
          }
          const hasExpectedRootKey =
            Object.prototype.hasOwnProperty.call(item.input, "expectedRootKey") &&
            item.input.expectedRootKey !== undefined;
          const rawExpectedRootKey = hasExpectedRootKey ? item.input.expectedRootKey : undefined;
          const expectedRootKey =
            typeof rawExpectedRootKey === "string"
              ? rawExpectedRootKey.trim() || null
              : rawExpectedRootKey;

          let match: CatalogMatchResult;
          if (typeof expectedRootKey === "string") {
            // Exact per-agent `expectedRootKey` matching: look up ONLY that exact root key in the catalog.
            // Guard against mismatched/forged keys pointing at another `(provider, sessionId)`.
            // If absent (e.g. already trashed by Batch 1), return `not_found` with `resolvedSessionKey`
            // and NEVER fall back to matching a different root B sharing the same `sessionId`!
            const exactSession = catalog.sessions.get(expectedRootKey);
            if (!exactSession || exactSession.embedded) {
              outputs[item.index] = emptySessionCleanup("not_found", expectedRootKey, [expectedRootKey]);
              continue;
            }
            if (exactSession.provider !== item.input.provider || exactSession.sessionId !== item.unwrappedId) {
              outputs[item.index] = {
                ...emptySessionCleanup("plan_changed", expectedRootKey, [expectedRootKey]),
                planChangedCount: 1,
              };
              continue;
            }
            match = { status: "matched", session: exactSession };
          } else {
            let resolvedProfileDirReal: string | undefined;
            if (item.input.providerProfileDir) {
              const dirOutcome = await this.awaitReadOnlyWithinDeadline(
                this.resolveCanonicalDir(item.input.providerProfileDir),
                deadlineMs,
              );
              if (dirOutcome.timedOut) {
                fillRemainingTimeout();
                break;
              }
              resolvedProfileDirReal = dirOutcome.value;
            }
            match = this.resolveCatalogMatchIn(
              catalog,
              item.input.provider,
              item.unwrappedId,
              item.input.cwd ?? "",
              item.input.providerProfile,
              resolvedProfileDirReal,
            );
            if (match.status === "ambiguous_root") {
              outputs[item.index] = emptySessionCleanup("ambiguous_root");
              continue;
            }
            if (match.status !== "matched") {
              if (expectedRootKey === null) {
                outputs[item.index] = emptySessionCleanup("not_found");
              } else {
                const hint = findExpectedSessionKeyHint(
                  item.input.provider,
                  item.unwrappedId,
                  expectedKeySet,
                  resolvedProfileDirReal,
                );
                outputs[item.index] = emptySessionCleanup("not_found", hint.resolvedSessionKey, hint.resolvedSessionKeys);
              }
              continue;
            }
            // Preview confirmed NO root existed (`expectedRootKey === null`), yet a session now exists on disk:
            // report `plan_changed` ONLY for THIS unconfirmed agent and `continue` immediately — NEVER
            // adding its key to `batchUnconfirmedKeys` or vetoing another agent in the same batch whose
            // own `expectedRootKey` explicitly confirmed that root!
            if (expectedRootKey === null) {
              const unconfirmedRoot = match.session;
              let unconfirmedTree = treeByRootKey.get(unconfirmedRoot.key);
              if (!unconfirmedTree) {
                const unconfirmedTreeOutcome = await this.awaitReadOnlyWithinDeadline(
                  this.collectAgentTree(catalog, unconfirmedRoot),
                  deadlineMs,
                );
                if (unconfirmedTreeOutcome.timedOut) {
                  fillRemainingTimeout();
                  break;
                }
                unconfirmedTree = unconfirmedTreeOutcome.value;
                treeByRootKey.set(unconfirmedRoot.key, unconfirmedTree);
              }
              unconfirmedNullRootTrees.push(unconfirmedTree);
              let matchedCount = 0;
              for (const standalone of unconfirmedTree.standaloneTargets) {
                const tracked = unconfirmedTree.embeddedCountByParent.get(standalone.key) ?? 0;
                const emb = standalone.provider === "claude" ? Math.max(tracked, standalone.subagentCount) : tracked;
                matchedCount += 1 + emb;
              }
              outputs[item.index] = {
                matchedCount,
                deletedCount: 0,
                embeddedCount: 0,
                blockedCount: matchedCount,
                failedCount: 0,
                trashedAny: false,
                partialTrash: false,
                timedOut: false,
                planChangedCount: matchedCount,
                ambiguousRoot: false,
                notFound: false,
                invalidSessionId: false,
                skippedReason: "plan_changed",
                resolvedSessionKey: unconfirmedRoot.key,
                resolvedSessionKeys: [...unconfirmedTree.allSessionKeys].sort(),
              };
              continue;
            }
          }

          const root = match.session;
          // Reuse resolved tree plan when multiple selected agents map to the same native root session key.
          let tree = treeByRootKey.get(root.key);
          if (!tree) {
            const treeOutcome = await this.awaitReadOnlyWithinDeadline(
              this.collectAgentTree(catalog, root),
              deadlineMs,
            );
            if (treeOutcome.timedOut) {
              fillRemainingTimeout();
              break;
            }
            tree = treeOutcome.value;
            treeByRootKey.set(root.key, tree);
          }

          const unconfirmedKeys = new Set<string>();
          let planningTimedOut = false;
          for (const standalone of tree.standaloneTargets) {
            const tracked = tree.embeddedCountByParent.get(standalone.key) ?? 0;
            const emb = standalone.provider === "claude" ? Math.max(tracked, standalone.subagentCount) : tracked;
            const prevEmb = allBatchStandaloneMaxEmbedded.get(standalone.key) ?? 0;
            allBatchStandaloneMaxEmbedded.set(standalone.key, Math.max(prevEmb, emb));

            const embeddedChildKeys = tree.embeddedKeysByParent.get(standalone.key) ?? [];
            if (embeddedChildKeys.length > 0) {
              let childSet = allBatchEmbeddedKeysByStandalone.get(standalone.key);
              if (!childSet) {
                childSet = new Set<string>();
                allBatchEmbeddedKeysByStandalone.set(standalone.key, childSet);
              }
              for (const childKey of embeddedChildKeys) childSet.add(childKey);
            }

            // Probe absent-to-present `<sessionId>/` or `<sessionId>/subagents/` drift (or non-ENOENT error)
            // for Claude targets whose cached/scanned catalog entry had NO `sessionDir` (e.g. reused across batches!).
            if (standalone.provider === "claude" && !standalone.embedded && !standalone.sessionDir) {
              const probeOutcome = await this.awaitReadOnlyWithinDeadline(
                this.probeClaudeSessionDirAbsent(standalone).then(
                  () => "absent" as const,
                  (err: unknown) => {
                    if (err instanceof CleanupPlanChangedError) return "drifted" as const;
                    throw err;
                  },
                ),
                deadlineMs,
              );
              if (probeOutcome.timedOut) {
                planningTimedOut = true;
                break;
              }
              if (probeOutcome.value === "drifted") {
                unconfirmedKeys.add(standalone.key);
                batchUnconfirmedKeys.add(standalone.key);
                continue;
              }
            }

            if (expectedKeySet) {
              const hasUnconfirmedChild = embeddedChildKeys.some((childKey) => !expectedKeySet.has(childKey));
              if (!expectedKeySet.has(standalone.key) || hasUnconfirmedChild || standalone.claudeSubagentTreeIncomplete) {
                unconfirmedKeys.add(standalone.key);
                batchUnconfirmedKeys.add(standalone.key);
                continue;
              }
            }
            if (!uniqueConfirmedByKey.has(standalone.key)) {
              uniqueConfirmedByKey.set(standalone.key, standalone);
            }
          }
          if (planningTimedOut) {
            fillRemainingTimeout();
            break;
          }

          // Scope recent-file guard bypass strictly to the archived agent's own confirmed root session.
          if (!unconfirmedKeys.has(root.key)) {
            skipRecentGuardKeys.add(root.key);
          }
          if (item.input.excludePaseoAgentId) {
            excludedPaseoAgentIds.add(item.input.excludePaseoAgentId);
          }
          targetPlans.push({
            targetIndex: item.index,
            rootKey: root.key,
            tree,
            unconfirmedKeys,
          });
        }

        // Remove any key flagged unconfirmed by expectedSessionKeys from physical deletion.
        for (const key of batchUnconfirmedKeys) {
          uniqueConfirmedByKey.delete(key);
        }

        const uniqueList = [...uniqueConfirmedByKey.values()];
        const deleteItems = uniqueList.map((target, index) => ({
          key: target.key,
          fingerprint: null,
          index,
        }));

        const outcomeByKey = new Map<
          string,
          { result: OperationResult; timedOut: boolean; partialTrash: boolean; planChanged: boolean }
        >();
        if (deleteItems.length > 0) {
          const realpathCache = new Map<string, Promise<string>>();
          const { results, timedOutIndices, partialTrashIndices, planChangedIndices } = await this.executeDeleteTargets(
            catalog,
            deleteItems,
            {
              excludePaseoAgentIds: excludedPaseoAgentIds.size > 0 ? excludedPaseoAgentIds : undefined,
              skipRecentGuardKeys,
              realpathCache,
              deadlineMs,
              expectedKeySet,
            },
          );
          for (let i = 0; i < uniqueList.length; i += 1) {
            outcomeByKey.set(uniqueList[i].key, {
              result: results[i],
              timedOut: timedOutIndices.has(i),
              partialTrash: partialTrashIndices.has(i),
              planChanged: planChangedIndices.has(i),
            });
          }
        }

        // Propagate truthful per-tree status (with independent outcome flags) to EVERY affected agent.
        for (const plan of targetPlans) {
          const embeddedFor = (session: CatalogSession): number => {
            const tracked = plan.tree.embeddedCountByParent.get(session.key) ?? 0;
            return session.provider === "claude" ? Math.max(tracked, session.subagentCount) : tracked;
          };

          let matchedCount = 0;
          let deletedCount = 0;
          let embeddedCount = 0;
          let blockedCount = 0;
          let failedCount = 0;
          let planChangedCount = 0;
          let trashedAny = false;
          let anyTimedOut = false;
          let anyPartialTrash = false;

          for (const target of plan.tree.standaloneTargets) {
            const emb = embeddedFor(target);
            matchedCount += 1 + emb;
            if (plan.unconfirmedKeys.has(target.key) || batchUnconfirmedKeys.has(target.key)) {
              blockedCount += 1 + emb;
              planChangedCount += 1 + emb;
              continue;
            }
            const outcome = outcomeByKey.get(target.key);
            if (!outcome || outcome.timedOut) {
              anyTimedOut = true;
              continue;
            }
            if (outcome.planChanged) {
              blockedCount += 1 + emb;
              planChangedCount += 1 + emb;
              continue;
            }
            const res = outcome.result;
            if (outcome.partialTrash) {
              failedCount += 1 + emb;
              trashedAny = true;
              anyPartialTrash = true;
            } else if (res?.ok) {
              deletedCount += 1 + emb;
              embeddedCount += emb;
              trashedAny = true;
            } else if (res?.reason === "running" || res?.reason === "paseo_running" || res?.reason === "recent") {
              blockedCount += 1 + emb;
            } else {
              failedCount += 1 + emb;
              if (res?.trashId) {
                trashedAny = true;
                anyPartialTrash = true;
              }
            }
          }

          const skippedReason = anyTimedOut
            ? "timeout_budget"
            : anyPartialTrash
              ? "partial_trash"
              : planChangedCount > 0
                ? "plan_changed"
                : null;
          outputs[plan.targetIndex] = {
            matchedCount,
            deletedCount,
            embeddedCount,
            blockedCount,
            failedCount,
            trashedAny,
            partialTrash: anyPartialTrash,
            timedOut: anyTimedOut,
            planChangedCount,
            ambiguousRoot: false,
            notFound: false,
            invalidSessionId: false,
            skippedReason,
            resolvedSessionKey: plan.rootKey,
            resolvedSessionKeys: [...plan.tree.allSessionKeys].sort(),
          };
        }

        // Compute deduplicated physical session totals & per-session outcomes across the batch.
        const sessionOutcomes: Record<string, PaseoAgentSessionOutcome> = {};
        let deletedSessionsCount = 0;
        let blockedSessionsCount = 0;
        let failedSessionsCount = 0;
        for (const [key, emb] of allBatchStandaloneMaxEmbedded) {
          const weight = 1 + emb;
          const embeddedChildren = allBatchEmbeddedKeysByStandalone.get(key);
          const recordOutcome = (
            standaloneOutcome: PaseoAgentSessionOutcome,
            childOutcome: PaseoAgentSessionOutcome = standaloneOutcome,
          ) => {
            sessionOutcomes[key] = standaloneOutcome;
            if (embeddedChildren) {
              for (const childKey of embeddedChildren) {
                sessionOutcomes[childKey] = childOutcome;
              }
            }
          };
          if (batchUnconfirmedKeys.has(key)) {
            blockedSessionsCount += weight;
            recordOutcome("plan_changed");
            continue;
          }
          const outcome = outcomeByKey.get(key);
          if (!outcome || outcome.timedOut) {
            recordOutcome("timed_out");
            continue;
          }
          if (outcome.planChanged) {
            blockedSessionsCount += weight;
            recordOutcome("plan_changed");
            continue;
          }
          const res = outcome.result;
          if (outcome.partialTrash) {
            failedSessionsCount += weight;
            recordOutcome("partial_trash");
          } else if (res?.ok) {
            deletedSessionsCount += weight;
            recordOutcome("deleted", "embedded");
          } else if (res?.reason === "running" || res?.reason === "paseo_running" || res?.reason === "recent") {
            blockedSessionsCount += weight;
            recordOutcome("blocked");
          } else {
            failedSessionsCount += weight;
            recordOutcome(res?.trashId ? "partial_trash" : "failed");
          }
        }
        // Account for `expectedRootKey === null` unconfirmed trees ONLY when no other confirmed agent
        // in this batch claimed the same physical standalone key.
        const accountedNullRootKeys = new Set<string>();
        for (const unconfirmedTree of unconfirmedNullRootTrees) {
          for (const standalone of unconfirmedTree.standaloneTargets) {
            if (allBatchStandaloneMaxEmbedded.has(standalone.key) || accountedNullRootKeys.has(standalone.key)) {
              continue;
            }
            accountedNullRootKeys.add(standalone.key);
            const tracked = unconfirmedTree.embeddedCountByParent.get(standalone.key) ?? 0;
            const emb = standalone.provider === "claude" ? Math.max(tracked, standalone.subagentCount) : tracked;
            blockedSessionsCount += 1 + emb;
            sessionOutcomes[standalone.key] = "plan_changed";
            for (const childKey of unconfirmedTree.embeddedKeysByParent.get(standalone.key) ?? []) {
              sessionOutcomes[childKey] = "plan_changed";
            }
          }
        }

        fillRemainingTimeout();
        return {
          results: outputs.map((o) => o ?? emptySessionCleanup(null)),
          deletedSessionsCount,
          blockedSessionsCount,
          failedSessionsCount,
          sessionOutcomes,
        };
      },
      makeTimeoutBatchResult,
    );
  }

  /**
   * Moves one or more archived Paseo agents' native session trees safely into Trash in a single
   * batched pass, returning per-agent `PaseoAgentSessionCleanup` entries.
   */
  async deleteSessionTreesForAgents(
    targets: readonly DeleteSessionTreeInput[],
    options: DeleteSessionTreesOptions = {},
  ): Promise<PaseoAgentSessionCleanup[]> {
    return (await this.deleteSessionTreesBatch(targets, options)).results;
  }

  /**
   * Moves a single archived Paseo agent's native session tree safely into Trash.
   * Delegates to `deleteSessionTreesBatch` for identical safety, freshness, and deadline invariants.
   */
  async deleteSessionTreeForAgent(input: DeleteSessionTreeInput): Promise<PaseoAgentSessionCleanup> {
    const [result] = await this.deleteSessionTreesForAgents([input], { deadlineMs: input.deadlineMs });
    return result ?? emptySessionCleanup(null);
  }

  async listTrash(): Promise<TrashListOutput> {
    const { entries, bytes } = await this.trash.list();
    this.trashCache = { count: entries.length, bytes, at: this.now() };
    return { entries, bytes, path: this.trash.dir };
  }

  async restore(trashIds: string[]): Promise<OperationOutput> {
    return this.exclusive(async () => {
      this.lastFreshBatchGroup = null;
      const roots = await this.rootsSource();
      const uniqueIds = [...new Set(trashIds)];
      const groupKeys = await mapConcurrent(uniqueIds, 24, async (trashId) => {
        try {
          const manifest = await this.trash.readManifest(trashId);
          return sessionIdLookupKey(manifest.provider, manifest.sessionId);
        } catch {
          return `invalid:${trashId}`;
        }
      });

      // Serialize entries targeting the same provider:sessionId to avoid POSIX rename() races.
      const groupMap = new Map<string, { trashId: string; index: number }[]>();
      for (let index = 0; index < uniqueIds.length; index += 1) {
        const groupKey = groupKeys[index];
        const bucket = groupMap.get(groupKey);
        if (bucket) bucket.push({ trashId: uniqueIds[index], index });
        else groupMap.set(groupKey, [{ trashId: uniqueIds[index], index }]);
      }

      const indexBatch = new BatchIndexSession();
      const realpathCache = new Map<string, Promise<string>>();
      const results = new Array<OperationResult>(uniqueIds.length);
      try {
        await mapConcurrent([...groupMap.values()], 16, async (group) => {
          for (const { trashId, index } of group) {
            try {
              const { recoveredPaths } = await this.trash.restore(trashId, roots, { indexBatch, realpathCache });
              results[index] =
                recoveredPaths.length > 0
                  ? { id: trashId, ok: true, reason: null, trashId, recoveredPaths }
                  : { id: trashId, ok: true, reason: null, trashId };
            } catch (error) {
              if (
                error instanceof PartialRestoreError &&
                (error.recoveredPaths.length > 0 || error.restoredPaths.length > 0 || error.splitPaths.length > 0)
              ) {
                results[index] = {
                  id: trashId,
                  ok: false,
                  reason: error.reason,
                  trashId,
                  ...(error.recoveredPaths.length > 0 ? { recoveredPaths: error.recoveredPaths } : {}),
                  ...(error.restoredPaths.length > 0 ? { restoredPaths: error.restoredPaths } : {}),
                  ...(error.splitPaths.length > 0 ? { splitPaths: error.splitPaths } : {}),
                };
              } else {
                results[index] = { id: trashId, ok: false, reason: reasonOf(error), trashId };
              }
            }
          }
        });
      } finally {
        await indexBatch.flush();
      }
      this.epoch += 1;
      this.trashCache = null;
      this.directTargetCache.clear();
      this.directMissCache.clear();
      this.dirListCache.clear();
      await this.ensureScan();
      return { results };
    });
  }

  async purge(trashIds: string[], all: boolean): Promise<OperationOutput> {
    return this.exclusive(async () => {
      const ids = all ? await this.trash.ids() : [...new Set(trashIds)];
      const results = await mapConcurrent(ids, 24, async (trashId): Promise<OperationResult> => {
        try {
          await this.trash.purge(trashId);
          return { id: trashId, ok: true, reason: null, trashId };
        } catch (error) {
          return { id: trashId, ok: false, reason: reasonOf(error), trashId };
        }
      });
      this.trashCache = null;
      return { results };
    });
  }

  /** Fast O(1) lookup against the current in-memory catalog (never triggers a scan). */
  lookupCatalogSession(
    provider: ProviderId | null,
    sessionId: string | null,
    cwd = "",
    providerProfile?: string | null,
  ): { sessionKey: string; provider: ProviderId } | null {
    const match = this.findCatalogMatch(provider, sessionId, cwd, providerProfile);
    return match ? { sessionKey: match.key, provider: match.provider } : null;
  }

  /**
   * Memoized per-`Catalog` tree stats matching actual cascade-delete scope 100%, including
   * strict canonical provider-profile root matching, cross-root ambiguity checks, and
   * coordinator-verified Antigravity swarm roster discovery (read at most once per catalog scan).
   */
  async lookupCatalogTreeStats(
    provider: ProviderId | null,
    sessionId: string | null,
    cwd = "",
    providerProfile?: string | null,
    providerProfileDir?: string | null,
  ): Promise<CatalogTreeStats> {
    const unwrapped = unwrapNativeSessionId(sessionId);
    const catalog = this.materializeCatalog();
    if (!catalog || !unwrapped) {
      return { key: null, provider: null, linkedSessionCount: 0, linkedSubagentCount: 0, hasSwarm: false };
    }
    const resolvedProfileDirReal = providerProfileDir ? await this.resolveCanonicalDir(providerProfileDir) : undefined;
    const match = this.resolveCatalogMatchIn(
      catalog,
      provider,
      unwrapped,
      cwd,
      providerProfile,
      resolvedProfileDirReal,
    );
    if (match.status === "ambiguous_root") {
      return {
        key: null,
        provider: null,
        linkedSessionCount: 0,
        linkedSubagentCount: 0,
        hasSwarm: false,
        ambiguousRoot: true,
      };
    }
    if (match.status !== "matched") {
      return { key: null, provider: null, linkedSessionCount: 0, linkedSubagentCount: 0, hasSwarm: false };
    }
    const session = match.session;
    const cached = catalog.treeStatsCache.get(session.key);
    if (cached) return cached;
    const promise = this.computeCatalogTreeStats(catalog, session).catch((error) => {
      catalog.treeStatsCache.delete(session.key);
      throw error;
    });
    catalog.treeStatsCache.set(session.key, promise);
    return promise;
  }

  private async computeCatalogTreeStats(catalog: Catalog, match: CatalogSession): Promise<CatalogTreeStats> {
    const { standaloneTargets, embeddedCountByParent, hasSwarm } = await this.collectAgentTree(catalog, match);
    let linkedSessionCount = 0;
    for (const target of standaloneTargets) {
      const tracked = embeddedCountByParent.get(target.key) ?? 0;
      const emb = target.provider === "claude" ? Math.max(tracked, target.subagentCount) : tracked;
      linkedSessionCount += 1 + emb;
    }
    const linkedSubagentCount = Math.max(0, linkedSessionCount - 1);
    return {
      key: match.key,
      provider: match.provider,
      linkedSessionCount,
      linkedSubagentCount,
      hasSwarm,
    };
  }

  async conversation(query: ConversationQuery): Promise<ConversationOutput> {
    const { session } = await this.resolveCatalogSession(query.key);
    return this.conversationReader.read(session, query);
  }

  async conversationContent(query: ConversationContentQuery): Promise<ConversationContentOutput> {
    const { session } = await this.resolveCatalogSession(query.key);
    return this.conversationReader.readContent(session, query);
  }

  async conversationSteps(query: ConversationStepsQuery): Promise<ConversationStepsOutput> {
    const { session } = await this.resolveCatalogSession(query.key);
    return this.conversationReader.readSteps(session, query);
  }

  private async cachedRoots(): Promise<AgentRoot[]> {
    const currentNow = this.now();
    if (this.rootsCache && currentNow - this.rootsCache.at < ROOTS_CACHE_MS) {
      return this.rootsCache.roots;
    }
    const roots = await this.rootsSource();
    this.rootsCache = { roots, at: currentNow };
    return roots;
  }

  private async cachedProviderProfiles(paseo?: PaseoAgentsApiLike): Promise<Record<string, ProviderProfileEntry>> {
    const currentNow = this.now();
    if (this.profilesCache && currentNow - this.profilesCache.at < PROFILES_CACHE_MS) {
      return this.profilesCache.profiles;
    }
    let profiles: Record<string, ProviderProfileEntry> = {};
    if (paseo?.config) {
      try {
        const { config } = await paseo.config.get();
        profiles = extractProviderProfiles(config);
      } catch {
        // Fall through to local config.json read.
      }
    }
    if (Object.keys(profiles).length === 0) {
      profiles = await readPaseoProviderProfiles(this.home);
    }
    this.profilesCache = { profiles, at: currentNow };
    return profiles;
  }

  private findSameRootSession(
    catalog: Catalog,
    provider: ProviderId,
    rootId: string,
    sessionId: string,
  ): CatalogSession | null {
    const keys = catalog.bySessionId.get(sessionIdLookupKey(provider, sessionId));
    if (!keys?.length) return null;
    for (const key of keys) {
      const session = catalog.sessions.get(key);
      if (session && !session.embedded && session.root.id === rootId) return session;
    }
    return null;
  }

  protected async resolveCanonicalDir(dir: string): Promise<string> {
    const expanded = expandHome(dir);
    try {
      return await realpath(expanded);
    } catch {
      return expanded;
    }
  }

  /**
   * Resolves a native catalog session with strict provider-profile & cross-root safety:
   * 1. When an explicit profile directory is known (`resolvedProfileDirReal` taking strict precedence over
   *    cached `catalog.profileRootReals`), REQUIRES `sameCanonicalRoot(candidate.root.real, explicitRootReal)`
   *    (exact POSIX canonical comparison preserving trailing spaces and case, with ZERO lexical `root.path`
   *    fallback and ZERO cross-root fallback!).
   * 2. When NO explicit profile directory is known and multiple candidates in DIFFERENT roots share `sessionId`,
   *    ONLY matches if a single root uniquely matches normalized `cwd`; otherwise returns `{ status: "ambiguous_root" }`.
   */
  private resolveCatalogMatchIn(
    catalog: Catalog,
    provider: ProviderId | null,
    sessionId: string | null,
    cwd = "",
    providerProfile?: string | null,
    resolvedProfileDirReal?: string | null,
  ): CatalogMatchResult {
    const unwrapped = unwrapNativeSessionId(sessionId);
    if (!unwrapped) return { status: "not_found" };
    const candidates: ProviderId[] = provider ? [provider] : [...PROVIDERS];
    const targetCwd = normalizeCwd(cwd);
    const normalizedProfile = typeof providerProfile === "string" ? providerProfile.trim().toLowerCase() : "";
    const liveExplicitRootReal =
      typeof resolvedProfileDirReal === "string" && resolvedProfileDirReal.trim().length > 0
        ? resolvedProfileDirReal
        : "";

    const scoreWithinPool = (pool: readonly CatalogSession[]): CatalogSession | null => {
      let best: CatalogSession | null = null;
      let bestScore = -1;
      let bestMtime = -1;
      for (const session of pool) {
        let score = 0;
        if (targetCwd && normalizeCwd(session.parsed.cwd) === targetCwd) score += 20;
        if (!session.codexArchived) score += 4;
        if (!session.isShell) score += 1;
        const mtime = newestMtimeOf(session);
        if (score > bestScore || (score === bestScore && mtime > bestMtime)) {
          best = session;
          bestScore = score;
          bestMtime = mtime;
        }
      }
      return best;
    };

    const allMatches: CatalogSession[] = [];
    let explicitRootReal = liveExplicitRootReal;
    for (const candidateProvider of candidates) {
      if (!explicitRootReal && normalizedProfile) {
        const cachedReal = catalog.profileRootReals.get(`${normalizedProfile}:${candidateProvider}`) ?? "";
        if (cachedReal) explicitRootReal = cachedReal;
      }
      const keys = catalog.bySessionId.get(sessionIdLookupKey(candidateProvider, unwrapped));
      if (!keys?.length) continue;
      for (const key of keys) {
        const session = catalog.sessions.get(key);
        if (!session || session.embedded) continue;
        allMatches.push(session);
      }
    }

    if (allMatches.length === 0) return { status: "not_found" };

    // Rule 1: Explicit profile directory requires exact canonical root match — zero lexical/cross-root fallback!
    if (explicitRootReal) {
      const profileMatches = allMatches.filter((session) => sameCanonicalRoot(session.root.real, explicitRootReal));
      if (profileMatches.length === 0) return { status: "not_found" };
      const best = scoreWithinPool(profileMatches);
      return best ? { status: "matched", session: best } : { status: "not_found" };
    }

    // Rule 2: Without an explicit profile directory, multiple distinct roots require a unique normalized `cwd` match.
    const distinctRootIds = new Set<string>();
    for (const session of allMatches) distinctRootIds.add(session.root.id);
    if (distinctRootIds.size > 1) {
      if (!targetCwd) return { status: "ambiguous_root" };
      const cwdMatches = allMatches.filter((session) => normalizeCwd(session.parsed.cwd) === targetCwd);
      const cwdRootIds = new Set<string>();
      for (const session of cwdMatches) cwdRootIds.add(session.root.id);
      if (cwdRootIds.size !== 1) return { status: "ambiguous_root" };
      const best = scoreWithinPool(cwdMatches);
      return best ? { status: "matched", session: best } : { status: "not_found" };
    }

    const best = scoreWithinPool(allMatches);
    return best ? { status: "matched", session: best } : { status: "not_found" };
  }

  private findCatalogMatchIn(
    catalog: Catalog,
    provider: ProviderId | null,
    sessionId: string | null,
    cwd = "",
    providerProfile?: string | null,
    providerProfileDir?: string | null,
  ): CatalogSession | null {
    const expandedProfileDir =
      typeof providerProfileDir === "string" && providerProfileDir.trim()
        ? expandHome(providerProfileDir.trim())
        : undefined;
    const res = this.resolveCatalogMatchIn(catalog, provider, sessionId, cwd, providerProfile, expandedProfileDir);
    return res.status === "matched" ? res.session : null;
  }

  private findCatalogMatch(
    provider: ProviderId | null,
    sessionId: string | null,
    cwd = "",
    providerProfile?: string | null,
  ): CatalogSession | null {
    if (!this.catalog || !sessionId) return null;
    return this.findCatalogMatchIn(this.catalog, provider, sessionId, cwd, providerProfile);
  }

  private buildCatalogSwarmHint(sessionId: string): SwarmCatalogHint | null {
    if (!this.catalog) return null;
    const match = this.findCatalogMatch("antigravity", sessionId);
    const catalog = this.catalog;
    return {
      parentSessionId: match?.parsed.parentSessionId || null,
      swarmId: match?.parsed.swarmId || null,
      agentRole: match?.parsed.agentRole || null,
      sessionKeyForId: (convId: string) => {
        const keys = catalog.bySessionId.get(sessionIdLookupKey("antigravity", convId));
        return keys?.[0] ?? null;
      },
    };
  }

  private async resolveAgentTarget(
    input: { agentId?: string; provider?: string; sessionId?: string; cwd?: string },
    paseo?: PaseoAgentsApiLike,
    includeLiveStatus = false,
  ): Promise<{
    provider: ProviderId | null;
    providerProfile: string | null;
    providerProfileDir: string | null;
    sessionId: string | null;
    cwd: string;
    agentRecord: PaseoAgentRecord | null;
    agentLive: boolean;
  }> {
    let rawProvider = input.provider?.trim() ?? "";
    let rawSessionId = input.sessionId?.trim() ?? "";
    let cwd = input.cwd?.trim() ?? "";
    let agentRecord: PaseoAgentRecord | null = null;
    let agentLive = false;

    const needsMetadata = !rawSessionId || !rawProvider || !cwd;
    if (input.agentId && (includeLiveStatus || needsMetadata)) {
      // When live status is requested and Paseo daemon handle is available, prefer the live in-memory snapshot first.
      if (includeLiveStatus && paseo) {
        try {
          const refreshed = await paseo.agents.ref(input.agentId).refresh();
          const snap = refreshed?.agent;
          if (snap) {
            const snapSession =
              unwrapNativeSessionId(snap.persistence?.sessionId) ||
              unwrapNativeSessionId(snap.persistence?.nativeHandle) ||
              unwrapNativeSessionId(snap.runtimeInfo?.sessionId);
            agentRecord = {
              agentId: snap.id,
              provider: snap.provider,
              sessionId: snapSession,
              cwd: snap.cwd,
              title: snap.title ?? "",
              archived: Boolean(snap.archivedAt),
              status: snap.status,
              createdAt: snap.createdAt,
            };
            const bgRunning = snap.backgroundWork?.runningCount ?? snap.backgroundWork?.count ?? 0;
            agentLive =
              !snap.archivedAt &&
              (snap.status === "running" || snap.status === "initializing" || snap.activeTurn != null || bgRunning > 0);
          }
        } catch {
          // Fall back to disk record below.
        }
      }

      if (!agentRecord) {
        agentRecord = await paseoAgentById(this.home, input.agentId);
        if ((!agentRecord || !agentRecord.sessionId) && !includeLiveStatus && paseo) {
          try {
            const refreshed = await paseo.agents.ref(input.agentId).refresh();
            const snap = refreshed?.agent;
            if (snap) {
              const snapSession =
                unwrapNativeSessionId(snap.persistence?.sessionId) ||
                unwrapNativeSessionId(snap.persistence?.nativeHandle) ||
                unwrapNativeSessionId(snap.runtimeInfo?.sessionId);
              agentRecord = {
                agentId: snap.id,
                provider: snap.provider,
                sessionId: snapSession,
                cwd: snap.cwd,
                title: snap.title ?? "",
                archived: Boolean(snap.archivedAt),
                status: snap.status,
                createdAt: snap.createdAt,
              };
            }
          } catch {
            // Proceed with whatever disk record or input already provided.
          }
        }
        if (agentRecord) {
          agentLive = Boolean(
            !agentRecord.archived && (agentRecord.status === "running" || agentRecord.status === "initializing"),
          );
        }
      }

      if (agentRecord) {
        if (!rawProvider && agentRecord.provider) rawProvider = agentRecord.provider;
        if (!rawSessionId && agentRecord.sessionId) rawSessionId = agentRecord.sessionId;
        if (!cwd && agentRecord.cwd) cwd = agentRecord.cwd;
      }
    }

    const unwrapped = unwrapNativeSessionId(rawSessionId);
    const sessionId = unwrapped && SAFE_SEGMENT.test(unwrapped) ? unwrapped : null;
    const profiles = await this.cachedProviderProfiles(paseo);
    const provider = resolveCanonicalProvider(rawProvider, profiles);
    const providerProfile = rawProvider || null;
    const providerProfileDir = resolveProviderProfileDir(providerProfile, provider, profiles);
    return { provider, providerProfile, providerProfileDir, sessionId, cwd, agentRecord, agentLive };
  }

  private setDirectTargetCache(
    key: string,
    entry: { file: FileInfo; root: AgentRoot; codexVendor?: string; codexArchived?: boolean; agyDb?: FileInfo | null },
  ): void {
    if (this.directTargetCache.size >= MAX_DIRECT_TARGET_CACHE) {
      const oldest = this.directTargetCache.keys().next().value;
      if (oldest !== undefined) this.directTargetCache.delete(oldest);
    }
    this.directTargetCache.set(key, entry);
  }

  private hasFreshDirectMiss(key: string): boolean {
    const at = this.directMissCache.get(key);
    if (at === undefined) return false;
    if (this.now() - at < DIRECT_MISS_TTL_MS) return true;
    this.directMissCache.delete(key);
    return false;
  }

  private markDirectMiss(key: string): void {
    if (this.directMissCache.size >= MAX_DIRECT_MISS_CACHE) {
      const oldest = this.directMissCache.keys().next().value;
      if (oldest !== undefined) this.directMissCache.delete(oldest);
    }
    this.directMissCache.set(key, this.now());
  }

  private async cachedReaddir(dir: string): Promise<string[]> {
    const currentNow = this.now();
    const cached = this.dirListCache.get(dir);
    if (cached && currentNow - cached.at < DIR_LIST_CACHE_MS) {
      return cached.entries;
    }
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      entries = [];
    }
    if (this.dirListCache.size >= MAX_DIR_LIST_CACHE) {
      const oldest = this.dirListCache.keys().next().value;
      if (oldest !== undefined) this.dirListCache.delete(oldest);
    }
    this.dirListCache.set(dir, { entries, at: currentNow });
    return entries;
  }

  private async statFileInfo(path: string): Promise<FileInfo | null> {
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) return null;
      return { path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    } catch {
      return null;
    }
  }

  private makeStubSession(
    provider: ProviderId,
    root: AgentRoot,
    sessionId: string,
    transcript: FileInfo,
    cwd: string,
    extra: Partial<CatalogSession> = {},
  ): CatalogSession {
    const projectDir =
      extra.projectDir ??
      (provider === "claude"
        ? basename(dirname(transcript.path))
        : provider === "antigravity"
          ? "conversations"
          : toRelative(root.real, dirname(transcript.path)));
    const key = sessionKey(root.id, projectDir, sessionId, provider);
    const parsed = emptyTranscript();
    parsed.cwd = cwd;
    return {
      key,
      provider,
      root,
      projectDir,
      projectKey: normalizeCwd(cwd) || `${provider}/${root.id}/${projectDir}`,
      projectLabel: cwd || projectDir,
      projectPath: dirname(transcript.path),
      sessionId,
      transcript,
      antigravityTranscriptPath: null,
      isShell: false,
      embedded: false,
      sessionDir: null,
      sessionDirBytes: 0,
      sessionDirNewestMs: 0,
      extraBytes: 0,
      extraNewestMs: 0,
      subagentCount: 0,
      legacyAgents: [],
      parsed,
      ...extra,
    };
  }

  private async probeClaudeDirect(root: AgentRoot, sessionId: string, cwd: string): Promise<CatalogSession | null> {
    const cacheKey = `claude:${root.id}:${sessionId}`;
    const tryPath = async (filePath: string): Promise<CatalogSession | null> => {
      const file = await this.statFileInfo(filePath);
      if (!file) return null;
      try {
        await assertContained(root.real, file.path, "claude");
      } catch {
        return null;
      }
      this.setDirectTargetCache(cacheKey, { file, root });
      return this.makeStubSession("claude", root, sessionId, file, cwd, {
        sessionDir: join(dirname(file.path), sessionId),
      });
    };

    const cached = this.directTargetCache.get(cacheKey);
    if (cached) {
      const hit = await tryPath(cached.file.path);
      if (hit) return hit;
      this.directTargetCache.delete(cacheKey);
    }

    const projectsDir = join(root.real, "projects");
    if (cwd) {
      const encoded = cwd.replace(/[^A-Za-z0-9]/g, "-");
      if (PROJECT_DIR.test(encoded)) {
        const hit = await tryPath(join(projectsDir, encoded, `${sessionId}.jsonl`));
        if (hit) {
          this.directMissCache.delete(cacheKey);
          return hit;
        }
      }
    }

    if (this.hasFreshDirectMiss(cacheKey)) return null;
    const dirs = await this.cachedReaddir(projectsDir);
    for (const dir of dirs) {
      if (!PROJECT_DIR.test(dir)) continue;
      const hit = await tryPath(join(projectsDir, dir, `${sessionId}.jsonl`));
      if (hit) {
        this.directMissCache.delete(cacheKey);
        return hit;
      }
    }
    this.markDirectMiss(cacheKey);
    return null;
  }

  private async probeCodexDirect(root: AgentRoot, sessionId: string, cwd: string): Promise<CatalogSession | null> {
    const cacheKey = `codex:${root.id}:${sessionId}`;
    const makeFromFile = async (
      filePath: string,
      codexVendor?: string,
      codexArchived?: boolean,
    ): Promise<CatalogSession | null> => {
      const file = await this.statFileInfo(filePath);
      if (!file) return null;
      try {
        await assertContained(root.real, file.path, "codex");
      } catch {
        return null;
      }
      this.directMissCache.delete(cacheKey);
      this.setDirectTargetCache(cacheKey, { file, root, codexVendor, codexArchived });
      return this.makeStubSession("codex", root, sessionId, file, cwd, { codexVendor, codexArchived });
    };

    const cached = this.directTargetCache.get(cacheKey);
    if (cached) {
      const hit = await makeFromFile(cached.file.path, cached.codexVendor, cached.codexArchived);
      if (hit) return hit;
      this.directTargetCache.delete(cacheKey);
    }

    // Fast path: 1 indexed PK query against the newest `state_*.sqlite`.
    try {
      const names = await this.cachedReaddir(root.real);
      let bestVer = -1;
      let bestDb: string | null = null;
      for (const name of names) {
        const m = /^state_(\d+)\.sqlite$/.exec(name);
        if (m) {
          const ver = Number(m[1]);
          if (ver > bestVer) {
            bestVer = ver;
            bestDb = join(root.real, name);
          }
        }
      }
      if (bestDb) {
        const rows = await querySqliteReadOnly(
          bestDb,
          "SELECT rollout_path, model_provider, cwd FROM threads WHERE id = ? LIMIT 1",
          [sessionId],
        );
        const row = rows?.[0];
        const rolloutPath = typeof row?.rollout_path === "string" ? row.rollout_path.trim() : "";
        if (rolloutPath) {
          const vendor = typeof row?.model_provider === "string" ? row.model_provider : undefined;
          const rowCwd = typeof row?.cwd === "string" && row.cwd ? row.cwd : cwd;
          const archived = toRelative(root.real, rolloutPath).startsWith("archived_sessions/");
          const hit = await makeFromFile(rolloutPath, vendor, archived);
          if (hit) {
            if (rowCwd && !hit.parsed.cwd) hit.parsed.cwd = rowCwd;
            return hit;
          }
        }
      }
    } catch {
      // Fall through to recent rollout filename scan.
    }

    if (this.hasFreshDirectMiss(cacheKey)) return null;

    // Fallback: check newest date directories in `sessions/YYYY/MM/DD/` and `archived_sessions/` (filenames only).
    const suffix = `${sessionId}.jsonl`;
    const scanDirForSuffix = async (dir: string, archived: boolean): Promise<CatalogSession | null> => {
      const names = await this.cachedReaddir(dir);
      for (const name of names) {
        if (name.endsWith(suffix)) {
          const hit = await makeFromFile(join(dir, name), undefined, archived);
          if (hit) return hit;
        }
      }
      return null;
    };

    const sessionsDir = join(root.real, "sessions");
    const years = (await this.cachedReaddir(sessionsDir))
      .filter((y) => /^\d{4}$/.test(y))
      .sort()
      .reverse();
    let checkedDirs = 0;
    for (const year of years) {
      const months = (await this.cachedReaddir(join(sessionsDir, year)))
        .filter((m) => /^\d{2}$/.test(m))
        .sort()
        .reverse();
      for (const month of months) {
        const days = (await this.cachedReaddir(join(sessionsDir, year, month)))
          .filter((d) => /^\d{2}$/.test(d))
          .sort()
          .reverse();
        for (const day of days) {
          const hit = await scanDirForSuffix(join(sessionsDir, year, month, day), false);
          if (hit) return hit;
          checkedDirs += 1;
          if (checkedDirs >= 60) break;
        }
        if (checkedDirs >= 60) break;
      }
      if (checkedDirs >= 60) break;
    }
    const archivedHit = await scanDirForSuffix(join(root.real, "archived_sessions"), true);
    if (archivedHit) return archivedHit;
    this.markDirectMiss(cacheKey);
    return null;
  }

  private async probeAntigravityDirect(root: AgentRoot, sessionId: string, cwd: string): Promise<CatalogSession | null> {
    const brainDir = join(root.real, "brain", sessionId);
    const logsDir = join(brainDir, ".system_generated", "logs");
    const compactPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const dbPath = join(root.real, "conversations", `${sessionId}.db`);

    const [compactInfo, fullInfo, dbInfo] = await Promise.all([
      this.statFileInfo(compactPath),
      this.statFileInfo(fullPath),
      this.statFileInfo(dbPath),
    ]);

    const txFile = compactInfo && compactInfo.size > 0 ? compactInfo : fullInfo ?? compactInfo;
    if (!txFile && !dbInfo) return null;

    if (txFile) {
      try {
        await assertContained(root.real, txFile.path, "antigravity");
      } catch {
        return null;
      }
    }
    if (dbInfo) {
      try {
        await assertContained(root.real, dbInfo.path, "antigravity");
      } catch {
        return null;
      }
    }

    let antigravityStatus: CatalogSession["antigravityStatus"];
    const summaryDbPath = join(root.real, "conversation_summaries.db");
    const rows = await querySqliteReadOnly(
      summaryDbPath,
      "SELECT step_count, status, not_fully_idle, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
      [sessionId],
    );
    const row = rows?.[0];
    if (row) {
      const steps = typeof row.step_count === "number" && Number.isInteger(row.step_count) && row.step_count >= 0 ? row.step_count : 0;
      const statusStr = typeof row.status === "string" ? row.status.toUpperCase() : "";
      const running = row.not_fully_idle === 1 || statusStr.includes("RUNNING") || statusStr.includes("WAITING");
      const updatedAt = typeof row.last_modified_time === "string" ? row.last_modified_time : null;
      antigravityStatus = { steps, state: running ? "running" : "idle", updatedAt };
    }

    const primaryFile = dbInfo ?? txFile!;
    return this.makeStubSession("antigravity", root, sessionId, primaryFile, cwd, {
      projectDir: "conversations",
      sessionDir: brainDir,
      antigravityTranscriptPath: txFile?.path ?? null,
      antigravityPreviewPath: fullInfo && fullInfo.size > 0 ? fullInfo.path : null,
      antigravityDatabase: dbInfo ?? undefined,
      antigravityStatus,
    });
  }

  private async probeDirectSession(
    provider: ProviderId | null,
    sessionId: string,
    cwd: string,
    roots: readonly AgentRoot[],
  ): Promise<CatalogSession | null> {
    const candidates: ProviderId[] = provider ? [provider] : [...PROVIDERS];
    for (const candidateProvider of candidates) {
      for (const root of roots) {
        if (root.provider !== candidateProvider || !root.available) continue;
        if (candidateProvider === "claude") {
          const hit = await this.probeClaudeDirect(root, sessionId, cwd);
          if (hit) return hit;
        } else if (candidateProvider === "codex") {
          const hit = await this.probeCodexDirect(root, sessionId, cwd);
          if (hit) return hit;
        } else {
          const hit = await this.probeAntigravityDirect(root, sessionId, cwd);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  /**
   * Fast O(1) live telemetry lookup for Paseo Agent widgets and panels.
   * NEVER triggers `ensureScan()` or `fresh()`. Deduplicates concurrent calls per target key.
   */
  agentTelemetry(input: AgentTelemetryQuery, paseo?: PaseoAgentsApiLike): Promise<AgentTelemetryOutput> {
    const reqKey = JSON.stringify([
      input.agentId ?? "",
      input.provider ?? "",
      input.sessionId ?? "",
      normalizeCwd(input.cwd ?? ""),
    ]);
    const existing = this.inFlightTelemetry.get(reqKey);
    if (existing) return existing;
    const promise = this.runAgentTelemetry(input, paseo).finally(() => {
      if (this.inFlightTelemetry.get(reqKey) === promise) {
        this.inFlightTelemetry.delete(reqKey);
      }
    });
    this.inFlightTelemetry.set(reqKey, promise);
    return promise;
  }

  private cachedClaudeLiveSessions(rootReal: string): Promise<Set<string>> {
    const currentNow = this.now();
    const cached = this.claudeLiveCache.get(rootReal);
    if (cached && currentNow - cached.at < CLAUDE_LIVE_TTL_MS) {
      return Promise.resolve(cached.ids);
    }
    const existing = this.inFlightClaudeLive.get(rootReal);
    if (existing) return existing;
    const promise = liveSessionIds(rootReal, "claude", this.alive)
      .then((ids) => {
        if (this.claudeLiveCache.size >= MAX_CLAUDE_LIVE_CACHE && !this.claudeLiveCache.has(rootReal)) {
          const oldest = this.claudeLiveCache.keys().next().value;
          if (oldest !== undefined) this.claudeLiveCache.delete(oldest);
        }
        this.claudeLiveCache.set(rootReal, { ids, at: this.now() });
        return ids;
      })
      .finally(() => {
        if (this.inFlightClaudeLive.get(rootReal) === promise) {
          this.inFlightClaudeLive.delete(rootReal);
        }
      });
    this.inFlightClaudeLive.set(rootReal, promise);
    return promise;
  }

  private async runAgentTelemetry(input: AgentTelemetryQuery, paseo?: PaseoAgentsApiLike): Promise<AgentTelemetryOutput> {
    const { provider, providerProfile, providerProfileDir, sessionId, cwd, agentLive } = await this.resolveAgentTarget(
      input,
      paseo,
      true,
    );

    if (!sessionId) {
      return {
        found: false,
        sessionKey: null,
        provider,
        sessionId: null,
        state: agentLive ? "running" : "idle",
        models: [],
        telemetry: null,
        summary: null,
        hasSwarm: false,
      };
    }

    const roots = await this.cachedRoots();
    const resolvedProfileDirReal = providerProfileDir ? await this.resolveCanonicalDir(providerProfileDir) : undefined;
    const catalogMatch = this.catalog
      ? this.resolveCatalogMatchIn(this.catalog, provider, sessionId, cwd, providerProfile, resolvedProfileDirReal)
      : null;
    const target =
      (catalogMatch?.status === "matched" ? catalogMatch.session : null) ??
      (await this.probeDirectSession(provider, sessionId, cwd, roots));

    const effectiveProvider = target?.provider ?? provider;
    const swarmHint = effectiveProvider === "antigravity" ? this.buildCatalogSwarmHint(sessionId) : null;

    if (!target) {
      const hasSwarm = effectiveProvider === "antigravity"
        ? await hasSwarmForSession(roots, sessionId, swarmHint)
        : false;
      return {
        found: false,
        sessionKey: null,
        provider: effectiveProvider,
        sessionId,
        state: agentLive ? "running" : "idle",
        models: [],
        telemetry: null,
        summary: null,
        hasSwarm,
      };
    }

    const [freshTelemetry, nativeLive, lockMtime, hasSwarm] = await Promise.all([
      this.telemetryReader.readSession(target),
      target.provider === "claude"
        ? this.cachedClaudeLiveSessions(target.root.real).then((set) => set.has(target.sessionId))
        : target.provider === "antigravity"
          ? this.statFileInfo(join(target.root.real, "conversations", `${target.sessionId}.db-wal`)).then(
              (wal) => Boolean(wal) || target.antigravityStatus?.state === "running",
            )
          : Promise.resolve(false),
      target.provider === "codex" ? codexLockMtime(target.root.real, target.sessionId) : Promise.resolve(0),
      target.provider === "antigravity" ? hasSwarmForSession(roots, target.sessionId, swarmHint) : Promise.resolve(false),
    ]);

    const currentNow = this.now();
    const newestMs = Math.max(newestMtimeOf(target), freshTelemetry.newestMs, lockMtime);
    const state: SessionState =
      agentLive || nativeLive ? "running" : currentNow - newestMs < this.recentMs ? "recent" : "idle";
    const telemetry = freshTelemetry.data
      ? buildTelemetry(freshTelemetry.data, target.provider, state, currentNow)
      : null;
    const summary = telemetry ? summarizeTelemetry(telemetry) : null;

    const modelSet = new Set<string>(target.parsed.models);
    if (telemetry?.context.latestModel) modelSet.add(telemetry.context.latestModel);
    for (const row of freshTelemetry.data?.requests ?? []) {
      if (row.model) modelSet.add(row.model);
    }

    return {
      found: true,
      sessionKey: target.key,
      provider: target.provider,
      sessionId: target.sessionId,
      state,
      models: [...modelSet],
      telemetry,
      summary,
      hasSwarm,
    };
  }

  /** Fast O(1) Antigravity `/swarm` live status lookup (never triggers full catalog scan). */
  async agentSwarm(input: SwarmStatusQuery, paseo?: PaseoAgentsApiLike): Promise<SwarmStatusOutput> {
    const { provider, sessionId } = await this.resolveAgentTarget(input, paseo);
    if (!sessionId || (provider && provider !== "antigravity")) {
      return emptySwarmStatus();
    }
    const roots = await this.cachedRoots();
    return this.swarmReader.read(roots, sessionId, input.boardLimit, this.buildCatalogSwarmHint(sessionId));
  }
}

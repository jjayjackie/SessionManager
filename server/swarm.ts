import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import type {
  SwarmCounts,
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmPlan,
  SwarmPost,
  SwarmStatusOutput,
} from "../shared/swarm-schema";
import type { AgentRoot } from "./roots";
import { assertContained, SAFE_SEGMENT } from "./safety";
import { sessionKey } from "./scanner";
import { querySqliteReadOnly } from "./sqlite";

/**
 * O(1) safe Antigravity native `/swarm` reader.
 *
 * Reads `<agy-root>/brain/<coordinatorId>/.system_generated/swarm/{swarm.json,plan.json,members.json,board.jsonl}`
 * with strict containment (`assertContained`), `O_RDONLY | O_NOFOLLOW`, 512 KiB JSON caps, boundary-checked
 * tail-read on `board.jsonl` (256 KiB -> bounded 2 MiB retry -> `headSeqUnknown`), independent SQLite fallbacks
 * for older schemas missing `group_id`, and a `boardLimit`-independent stat-signature LRU cache.
 */

const MAX_JSON_BYTES = 512 * 1024;
const BOARD_TAIL_BYTES = 256 * 1024;
const BOARD_MAX_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_BOARD_POSTS = 100;
const POST_PREVIEW_CHARS = 800;
const MAX_SWARM_CACHE = 16;

type JsonRecord = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function obj(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function optionalNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 0) return new Date(n > 1e12 ? n : n * 1000).toISOString();
    return null;
  }
  const ms = Date.parse(trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T"));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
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

export function emptySwarmStatus(): SwarmStatusOutput {
  return {
    active: false,
    swarmId: null,
    title: null,
    createdAt: null,
    coordinatorSessionId: null,
    viewerMemberName: null,
    headSeq: 0,
    headSeqUnknown: false,
    counts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    plan: null,
    members: [],
    recentPosts: [],
  };
}

/**
 * Derives live member state from Antigravity `members.json` fields:
 * `killed`, `phase`, `desired_state`, and `wake_mode`.
 */
export function deriveSwarmMemberState(record: JsonRecord): SwarmMemberState {
  const killed = record.killed === true;
  const phase = str(record.phase).toUpperCase();
  const desired = str(record.desired_state).toUpperCase();
  const wakeMode = str(record.wake_mode).toLowerCase();
  if (killed || phase === "KILLED" || desired === "KILLED") return "killed";
  if (phase === "STOPPED" || desired === "STOPPED") return "stopped";
  if (phase && phase !== "RUNNING" && desired && desired !== "RUNNING") return "stopped";
  if (wakeMode === "working") return "working";
  if (wakeMode === "mentions" || wakeMode === "anything") return "waiting";
  if (phase === "RUNNING" || desired === "RUNNING") return "waiting";
  return "stopped";
}

export interface SwarmCatalogHint {
  parentSessionId?: string | null;
  swarmId?: string | null;
  agentRole?: string | null;
  sessionKeyForId?: (conversationId: string) => string | null;
}

interface SwarmLocation {
  root: AgentRoot;
  coordinatorId: string;
  swarmDir: string;
  hintedViewerName: string | null;
}

interface FileSig {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

async function statRegularFile(filePath: string): Promise<FileSig | null> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return { ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size };
  } catch {
    return null;
  }
}

async function readContainedJson(
  rootReal: string,
  filePath: string,
  realpathCache: Map<string, Promise<string>>,
): Promise<JsonRecord | null> {
  let handle;
  try {
    await assertContained(rootReal, filePath, "antigravity", realpathCache);
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_JSON_BYTES) return null;
    const raw = await handle.readFile({ encoding: "utf8" });
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonRecord) : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface ParsedBoardTail {
  headSeq: number | null;
  headSeqUnknown: boolean;
  recentPosts: SwarmPost[];
  lastPostByAgent: Map<string, { seq: number; time: string }>;
}

function parseBoardLines(text: string): {
  headSeq: number;
  newestLineValid: boolean;
  hasNonEmptyLine: boolean;
  posts: SwarmPost[];
  lastPostByAgent: Map<string, { seq: number; time: string }>;
} {
  const lines = text.split(/\r?\n/);
  const posts: SwarmPost[] = [];
  const lastPostByAgent = new Map<string, { seq: number; time: string }>();
  let headSeq = 0;
  let hasNonEmptyLine = false;
  let newestLineValid = true;

  for (const line of lines) {
    if (!line.trim()) continue;
    hasNonEmptyLine = true;
    let rec: JsonRecord;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        newestLineValid = false;
        continue;
      }
      rec = parsed as JsonRecord;
    } catch {
      newestLineValid = false;
      continue;
    }
    if (
      typeof rec.seq !== "number" ||
      !Number.isSafeInteger(rec.seq) ||
      rec.seq < 0 ||
      typeof rec.agent !== "string" ||
      rec.agent.trim().length === 0 ||
      typeof rec.text !== "string" ||
      typeof rec.time !== "string" ||
      rec.time.trim().length === 0
    ) {
      newestLineValid = false;
      continue;
    }
    newestLineValid = true;
    const seq = rec.seq;
    const agent = rec.agent.trim();
    const time = rec.time.trim();
    const rawText = rec.text;
    const kind = rec.kind === "brief" ? "brief" : "message";
    if (seq > headSeq) headSeq = seq;
    if (agent && seq > 0) {
      const prior = lastPostByAgent.get(agent);
      if (!prior || seq >= prior.seq) lastPostByAgent.set(agent, { seq, time });
    }
    const truncated = rawText.length > POST_PREVIEW_CHARS;
    const preview = truncated ? sliceCharsSafe(rawText, POST_PREVIEW_CHARS) : rawText;
    posts.push({ seq, agent, kind, time, text: preview, truncated });
  }

  return { headSeq, newestLineValid, hasNonEmptyLine, posts, lastPostByAgent };
}

async function readBoardTail(
  rootReal: string,
  filePath: string,
  realpathCache: Map<string, Promise<string>>,
): Promise<ParsedBoardTail> {
  const emptyKnown: ParsedBoardTail = {
    headSeq: 0,
    headSeqUnknown: false,
    recentPosts: [],
    lastPostByAgent: new Map(),
  };
  const emptyUnknown: ParsedBoardTail = {
    headSeq: null,
    headSeqUnknown: true,
    recentPosts: [],
    lastPostByAgent: new Map(),
  };
  let handle;
  try {
    await assertContained(rootReal, filePath, "antigravity", realpathCache);
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return emptyKnown;
    if (info.size <= 0) return emptyKnown;

    const windows = info.size <= BOARD_TAIL_BYTES
      ? [info.size]
      : [BOARD_TAIL_BYTES, Math.min(info.size, BOARD_MAX_TAIL_BYTES)];

    let sawNonEmptyContent = false;
    for (const windowBytes of windows) {
      const offset = Math.max(0, info.size - windowBytes);
      const hasPrecedingByte = offset > 0;
      const readOffset = hasPrecedingByte ? offset - 1 : 0;
      const readSize = (hasPrecedingByte ? 1 : 0) + (info.size - offset);
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await handle.read(buf, 0, readSize, readOffset);
      if (bytesRead <= 0) continue;

      let sliceStart = 0;
      if (hasPrecedingByte) {
        // Only discard the first partial line when the byte immediately preceding `offset` is NOT '\n'.
        if (buf[0] === 10) {
          sliceStart = 1;
        } else {
          const firstNl = buf.subarray(0, bytesRead).indexOf(10, 1);
          if (firstNl === -1 || firstNl + 1 >= bytesRead) {
            sawNonEmptyContent = true;
            continue;
          }
          sliceStart = firstNl + 1;
        }
      }

      const text = buf.toString("utf8", sliceStart, bytesRead);
      if (text.trim().length > 0) sawNonEmptyContent = true;
      const parsed = parseBoardLines(text);
      if (parsed.posts.length > 0) {
        const recentPosts =
          parsed.posts.length > MAX_CACHED_BOARD_POSTS
            ? parsed.posts.slice(-MAX_CACHED_BOARD_POSTS)
            : parsed.posts;
        if (!parsed.newestLineValid) {
          // Preserve earlier readable posts, but never trust headSeq/unreadCount when the newest line is malformed.
          return {
            headSeq: null,
            headSeqUnknown: true,
            recentPosts,
            lastPostByAgent: parsed.lastPostByAgent,
          };
        }
        return {
          headSeq: parsed.headSeq,
          headSeqUnknown: false,
          recentPosts,
          lastPostByAgent: parsed.lastPostByAgent,
        };
      }
      if (offset === 0) {
        // Read the entire file from byte 0; if non-empty with zero valid JSONL records, report unknown.
        return parsed.hasNonEmptyLine || sawNonEmptyContent ? emptyUnknown : emptyKnown;
      }
    }

    // Even after the bounded 2 MiB retry, no complete JSONL line fit (e.g. >2 MiB latest post).
    return emptyUnknown;
  } catch {
    return emptyUnknown;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parsePlan(raw: JsonRecord | null): SwarmPlan | null {
  if (!raw) return null;
  const rawGoal = obj(raw.goal);
  const goalTitle = str(rawGoal.title).trim();
  const goalLine = str(rawGoal.line).trim();
  const goal = goalTitle || goalLine ? { title: goalTitle, line: goalLine } : null;

  const tasks: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(raw.tasks))) {
    if (typeof v === "string") tasks[k] = v;
  }

  const threads: SwarmPlan["threads"] = [];
  if (Array.isArray(raw.threads)) {
    for (const item of raw.threads) {
      const t = obj(item);
      const id = str(t.id).trim();
      const title = str(t.title).trim();
      const tGoal = str(t.goal).trim();
      const tTasks = Array.isArray(t.tasks)
        ? t.tasks.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
        : [];
      if (id || title || tTasks.length > 0) {
        threads.push({ id: id || title || `thread-${threads.length + 1}`, title: title || id, goal: tGoal, tasks: tTasks });
      }
    }
  }

  if (!goal && Object.keys(tasks).length === 0 && threads.length === 0) return null;
  return { goal, tasks, threads };
}

async function resolveSwarmLocation(
  roots: readonly AgentRoot[],
  sessionId: string,
  catalogHint?: SwarmCatalogHint | null,
): Promise<SwarmLocation | null> {
  const id = sessionId.trim();
  if (!id || !SAFE_SEGMENT.test(id)) return null;
  const agyRoots = roots.filter((r) => r.provider === "antigravity" && r.available);
  if (agyRoots.length === 0) return null;

  const SWARM_MARKER_FILES = ["members.json", "board.jsonl", "plan.json"] as const;
  const probeSwarmDir = async (
    root: AgentRoot,
    coordinatorId: string,
    hintedViewerName: string | null,
  ): Promise<SwarmLocation | null> => {
    if (!coordinatorId || !SAFE_SEGMENT.test(coordinatorId)) return null;
    const swarmDir = join(root.real, "brain", coordinatorId, ".system_generated", "swarm");
    // Resilient discovery: accept any contained regular swarm marker (`members.json`, `board.jsonl`, or `plan.json`)
    // so a transient atomic replace/rename of `members.json` never produces a false `hasSwarm: false`.
    for (const marker of SWARM_MARKER_FILES) {
      const candidate = join(swarmDir, marker);
      const stat = await statRegularFile(candidate);
      if (!stat) continue;
      try {
        await assertContained(root.real, candidate, "antigravity");
      } catch {
        continue;
      }
      return { root, coordinatorId, swarmDir, hintedViewerName };
    }
    return null;
  };

  // Tier 1: Direct coordinator probe (<root>/brain/<sessionId>/.system_generated/swarm/{members.json,board.jsonl,plan.json}).
  for (const root of agyRoots) {
    const direct = await probeSwarmDir(root, id, null);
    if (direct) return direct;
  }

  // Tier 2: Worker -> coordinator resolution via catalog hint first (0 SQLite calls).
  const hintCandidates: string[] = [];
  if (catalogHint?.parentSessionId && SAFE_SEGMENT.test(catalogHint.parentSessionId)) {
    hintCandidates.push(catalogHint.parentSessionId);
  }
  if (catalogHint?.swarmId && SAFE_SEGMENT.test(catalogHint.swarmId) && !hintCandidates.includes(catalogHint.swarmId)) {
    hintCandidates.push(catalogHint.swarmId);
  }
  if (hintCandidates.length > 0) {
    for (const root of agyRoots) {
      for (const candidate of hintCandidates) {
        const hit = await probeSwarmDir(root, candidate, catalogHint?.agentRole || null);
        if (hit) return hit;
      }
    }
  }

  // Tier 3: Independent parameterized PK lookups in `conversation_summaries.db` (tolerating older
  // schemas missing `group_id` or `agent_name`, and always attempting `conversation_parents` separately).
  for (const root of agyRoots) {
    const dbPath = join(root.real, "conversation_summaries.db");
    const candidates: string[] = [];
    const pushCand = (raw: unknown) => {
      const val = str(raw).trim();
      if (val && SAFE_SEGMENT.test(val) && !candidates.includes(val)) candidates.push(val);
    };
    let agentName: string | null = null;

    let summaryRow: Record<string, unknown> | undefined;
    try {
      const withGroup = await querySqliteReadOnly(
        dbPath,
        "SELECT parent_conversation_id, group_id, agent_name FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        [id],
      );
      summaryRow = withGroup?.[0];
      if (!withGroup) {
        // Retry without `group_id` for older Antigravity SQLite schemas.
        const withoutGroup = await querySqliteReadOnly(
          dbPath,
          "SELECT parent_conversation_id, agent_name FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
          [id],
        );
        summaryRow = withoutGroup?.[0];
        if (!withoutGroup) {
          const parentOnly = await querySqliteReadOnly(
            dbPath,
            "SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
            [id],
          );
          summaryRow = parentOnly?.[0];
        }
      }
    } catch {
      // Continue independently to `conversation_parents`.
    }

    if (summaryRow) {
      pushCand(summaryRow.parent_conversation_id);
      pushCand(summaryRow.group_id);
      agentName = str(summaryRow.agent_name).trim() || null;
    }

    for (const candidate of candidates) {
      const hit = await probeSwarmDir(root, candidate, agentName);
      if (hit) return hit;
    }

    // Always run `conversation_parents` independently if still unresolved.
    try {
      const parentRows = await querySqliteReadOnly(
        dbPath,
        "SELECT parent_id FROM conversation_parents WHERE conversation_id = ? LIMIT 1",
        [id],
      );
      const parentId = str(parentRows?.[0]?.parent_id).trim();
      if (parentId && SAFE_SEGMENT.test(parentId) && !candidates.includes(parentId)) {
        const hit = await probeSwarmDir(root, parentId, agentName);
        if (hit) return hit;
      }
    } catch {
      // `conversation_parents` table may not exist on all schemas.
    }
  }

  return null;
}

/** Fast O(1) check used by `sm.agent.telemetry` to set `hasSwarm` without reading swarm JSON/board files. */
export async function hasSwarmForSession(
  roots: readonly AgentRoot[],
  sessionId: string,
  catalogHint?: SwarmCatalogHint | null,
): Promise<boolean> {
  return (await resolveSwarmLocation(roots, sessionId, catalogHint)) !== null;
}

interface CachedSwarmEntry {
  signature: string;
  snapshot: SwarmStatusOutput;
}

const STATE_RANK: Record<SwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
};

export class SwarmReader {
  private readonly cache = new Map<string, CachedSwarmEntry>();

  async read(
    roots: readonly AgentRoot[],
    sessionId: string,
    boardLimit = 20,
    catalogHint?: SwarmCatalogHint | null,
  ): Promise<SwarmStatusOutput> {
    const location = await resolveSwarmLocation(roots, sessionId, catalogHint);
    if (!location) return emptySwarmStatus();

    const { root, coordinatorId, swarmDir, hintedViewerName } = location;
    const swarmPath = join(swarmDir, "swarm.json");
    const planPath = join(swarmDir, "plan.json");
    const membersPath = join(swarmDir, "members.json");
    const boardPath = join(swarmDir, "board.jsonl");
    const summaryDbPath = join(root.real, "conversation_summaries.db");

    const [sSig, pSig, mSig, bSig, dbSig, walSig] = await Promise.all([
      statRegularFile(swarmPath),
      statRegularFile(planPath),
      statRegularFile(membersPath),
      statRegularFile(boardPath),
      statRegularFile(summaryDbPath),
      statRegularFile(`${summaryDbPath}-wal`),
    ]);
    if (!mSig) return emptySwarmStatus();

    const sigOf = (s: FileSig | null) => (s ? `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}` : "0:0:0:0");
    // Cache signature is independent of `boardLimit`: we cache up to 100 recent posts once per swarmDir.
    const signature = [
      sigOf(sSig),
      sigOf(pSig),
      sigOf(mSig),
      sigOf(bSig),
      sigOf(dbSig),
      sigOf(walSig),
    ].join("|");

    const limit = Math.max(1, Math.min(MAX_CACHED_BOARD_POSTS, boardLimit));
    const projectForCaller = (base: SwarmStatusOutput): SwarmStatusOutput => {
      const matched = base.members.find((m) => m.conversationId === sessionId);
      const viewerMemberName = matched?.name ?? hintedViewerName ?? (sessionId === coordinatorId ? "coordinator" : null);
      const recentPosts = base.recentPosts.length > limit ? base.recentPosts.slice(-limit) : base.recentPosts;
      if (base.viewerMemberName === viewerMemberName && recentPosts === base.recentPosts) {
        return base;
      }
      return { ...base, viewerMemberName, recentPosts };
    };

    const cached = this.cache.get(swarmDir);
    if (cached && cached.signature === signature) {
      this.cache.delete(swarmDir);
      this.cache.set(swarmDir, cached);
      return projectForCaller(cached.snapshot);
    }

    const realpathCache = new Map<string, Promise<string>>();
    const [swarmJson, planJson, membersJson, board] = await Promise.all([
      sSig ? readContainedJson(root.real, swarmPath, realpathCache) : Promise.resolve(null),
      pSig ? readContainedJson(root.real, planPath, realpathCache) : Promise.resolve(null),
      readContainedJson(root.real, membersPath, realpathCache),
      bSig
        ? readBoardTail(root.real, boardPath, realpathCache)
        : Promise.resolve<ParsedBoardTail>({
            headSeq: 0,
            headSeqUnknown: false,
            recentPosts: [],
            lastPostByAgent: new Map(),
          }),
    ]);

    if (!membersJson) return emptySwarmStatus();

    const plan = parsePlan(planJson);
    const rawMembers = obj(membersJson.members);
    const convIds: string[] = [];
    for (const rawEntry of Object.values(rawMembers)) {
      const convId = str(obj(rawEntry).conversation_id).trim();
      if (convId && SAFE_SEGMENT.test(convId) && !convIds.includes(convId)) convIds.push(convId);
    }

    const summaryMeta = new Map<string, { stepCount: number | null; lastActiveAt: string | null }>();
    if (convIds.length > 0 && dbSig) {
      const placeholders = convIds.map(() => "?").join(", ");
      const rows = await querySqliteReadOnly(
        summaryDbPath,
        `SELECT conversation_id, step_count, last_modified_time FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
        convIds,
      );
      if (rows) {
        for (const row of rows) {
          const cid = str(row.conversation_id).trim();
          if (!cid) continue;
          summaryMeta.set(cid, {
            stepCount: optionalNonNegInt(row.step_count),
            lastActiveAt: normalizeIsoTimestamp(row.last_modified_time),
          });
        }
      }
    }

    const counts: SwarmCounts = { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };
    const members: SwarmMember[] = [];
    for (const [name, rawEntry] of Object.entries(rawMembers)) {
      const rec = obj(rawEntry);
      const conversationId = str(rec.conversation_id).trim();
      const role: SwarmMemberRole = str(rec.role) === "coordinator" ? "coordinator" : "worker";
      const state = deriveSwarmMemberState(rec);
      const wakeMode = str(rec.wake_mode) || "unknown";
      const model =
        str(rec.applied_model).trim() ||
        str(rec.model).trim() ||
        str(rec.desired_model).trim() ||
        null;
      const workspaceMode = str(rec.workspace_mode) || "inherit";
      const waitSince = nonNegInt(rec.wait_since);
      const lastReadSeq = nonNegInt(rec.last_read_seq);
      const unreadCount =
        board.headSeq === null ? null : board.headSeq > lastReadSeq ? board.headSeq - lastReadSeq : 0;
      const lastPost = board.lastPostByAgent.get(name);
      const dbMeta = conversationId ? summaryMeta.get(conversationId) : undefined;
      const resolvedKey =
        conversationId && SAFE_SEGMENT.test(conversationId)
          ? (catalogHint?.sessionKeyForId?.(conversationId) ?? sessionKey(root.id, "conversations", conversationId, "antigravity"))
          : null;

      counts.total += 1;
      counts[state] += 1;
      members.push({
        name,
        conversationId,
        sessionKey: resolvedKey,
        role,
        state,
        wakeMode,
        model,
        workspaceMode,
        waitSince,
        lastReadSeq,
        unreadCount,
        task: plan?.tasks[name] ?? null,
        stepCount: dbMeta?.stepCount ?? null,
        lastActiveAt: dbMeta?.lastActiveAt ?? null,
        lastPostSeq: lastPost?.seq ?? null,
        lastPostTime: lastPost?.time ?? null,
      });
    }

    members.sort((a, b) => {
      if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
      const rankDiff = STATE_RANK[a.state] - STATE_RANK[b.state];
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name);
    });

    const snapshot: SwarmStatusOutput = {
      active: true,
      swarmId: str(swarmJson?.swarm_id).trim() || coordinatorId,
      title: str(membersJson.title).trim() || plan?.goal?.title || null,
      createdAt: normalizeIsoTimestamp(swarmJson?.created_at),
      coordinatorSessionId: coordinatorId,
      viewerMemberName: null,
      headSeq: board.headSeq,
      headSeqUnknown: board.headSeqUnknown,
      counts,
      plan,
      members,
      recentPosts: board.recentPosts,
    };

    if (this.cache.size >= MAX_SWARM_CACHE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(swarmDir, { signature, snapshot });

    return projectForCaller(snapshot);
  }
}

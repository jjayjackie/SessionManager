import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
import { createPlanContext, planSession } from "./artifacts";
import { readCodexPreview } from "./codex-parser";
import { ConversationReader } from "./conversation";
import {
  codexLockMtime,
  extractProviderProfiles,
  liveSessionIds,
  paseoAgentById,
  paseoAgentRunning,
  paseoAgents,
  processAlive,
  readPaseoProviderProfiles,
  resolveCanonicalProvider,
  unwrapNativeSessionId,
  type AliveCheck,
  type PaseoAgent,
  type PaseoAgentRecord,
  type ProviderProfileEntry,
} from "./live";
import { emptyTranscript, readPreview } from "./parser";
import type { PaseoAgentsApiLike } from "./paseo-agents";
import { discoverRoots, paseoHome, type AgentRoot } from "./roots";
import { assertContained, mapConcurrent, SAFE_SEGMENT, toRelative, UnsafePathError } from "./safety";
import {
  normalizeCwd,
  PROJECT_DIR,
  Scanner,
  sessionIdLookupKey,
  sessionKey,
  type CatalogSession,
  type FileInfo,
  type ScanResult,
} from "./scanner";
import { BatchIndexSession } from "./sessions-index";
import { querySqliteReadOnly } from "./sqlite";
import { emptySwarmStatus, hasSwarmForSession, SwarmReader, type SwarmCatalogHint } from "./swarm";
import { buildTelemetry, summarizeTelemetry, TelemetryReader, type ParsedTelemetry } from "./telemetry";
import { OperationError, PartialRestoreError, PartialTrashError, Trash } from "./trash";
import { aggregateUsage, type CatalogUsageRequest } from "./usage";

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
  newestMs: number;
  /** Effective human-readable project label (may be inherited from an ancestor session). */
  projectLabel: string;
  /** Lowercased metadata-only haystack (kept separate from `parsed.searchText` to avoid huge concatenations). */
  metaHaystack: string;
}

interface Catalog extends ScanResult {
  scannedAt: number;
  live: Map<string, Set<string>>;
  agents: Map<string, PaseoAgent>;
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

  dispose(): void {
    this.disposed = true;
  }

  get trashPath(): string {
    return this.trash.dir;
  }

  /** Distinct discovered working directory paths across non-shell sessions (for project-scoped extension management). */
  knownProjectPaths(): string[] {
    if (!this.catalog) return [];
    const seen = new Set<string>();
    for (const entry of this.catalog.indexed) {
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
    agents: Map<string, PaseoAgent>,
    bySessionId: Map<string, string[]>,
    scannedAt: number,
    parsedTelemetry?: ParsedTelemetry,
  ): IndexedSession {
    const p = session.parsed;
    const titleSource = p.customTitle ? "custom" : p.aiTitle ? "ai" : p.summary ? "summary" : p.firstPrompt ? "prompt" : "none";
    const title = clip(p.customTitle || p.aiTitle || p.summary || p.firstPrompt || p.lastPrompt || p.agentRole || "", 200);
    const agent = session.embedded ? undefined : agents.get(session.sessionId);
    const newestMs = newestMtimeOf(session);
    const mtime = new Date(newestMs || scannedAt).toISOString();
    const health = p.badLines > 0 ? "damaged" : p.userMessages + p.assistantMessages === 0 ? "empty" : "ok";
    const lookup = sessionIdLookupKey(session.provider, session.sessionId);
    const isRunning = !session.embedded && Boolean(live.get(session.root.id)?.has(session.sessionId) || paseoAgentRunning(agent));
    const state: SessionState = isRunning ? "running" : scannedAt - newestMs < this.recentMs ? "recent" : "idle";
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
      telemetry: telemetry ? summarizeTelemetry(telemetry) : null,
    };
    const projectLabel = session.projectLabel;
    const metaHaystack = this.buildMetaHaystack(summary, session, projectLabel);
    const usage: CatalogUsageRequest[] = session.embedded
      ? []
      : (parsedTelemetry?.requests ?? []).map((row) => ({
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
    return { session, summary, usage, newestMs, projectLabel, metaHaystack };
  }

  private assembleCatalog(
    base: ScanResult,
    rawIndexed: IndexedSession[],
    live: Map<string, Set<string>>,
    agents: Map<string, PaseoAgent>,
    scannedAt: number,
  ): Catalog {
    const indexedByKey = new Map<string, IndexedSession>();
    const byRootAndId = new Map<string, string>();
    const byProviderAndId = new Map<string, string>();
    for (const entry of rawIndexed) {
      indexedByKey.set(entry.session.key, entry);
      if (entry.session.embedded) continue;
      const rootLookup = `${entry.session.provider}:${entry.session.root.id}:${entry.session.sessionId}`;
      if (!byRootAndId.has(rootLookup)) byRootAndId.set(rootLookup, entry.session.key);
      const provLookup = sessionIdLookupKey(entry.session.provider, entry.session.sessionId);
      if (!byProviderAndId.has(provLookup)) byProviderAndId.set(provLookup, entry.session.key);
    }

    const provisionalParent = new Map<string, string>();
    const explicitChildKeys = new Set<string>();
    const rejectedInferred = new Set<string>();
    const resolveTargetKey = (entry: IndexedSession, parentSessionId: string): string | undefined => {
      const rootLookup = `${entry.session.provider}:${entry.session.root.id}:${parentSessionId}`;
      const provLookup = sessionIdLookupKey(entry.session.provider, parentSessionId);
      return byRootAndId.get(rootLookup) ?? byProviderAndId.get(provLookup);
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
      if (hint && hint !== key && indexedByKey.has(hint)) {
        explicitChildKeys.add(key);
        provisionalParent.set(key, hint);
        continue;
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
      const projectChanged =
        effectiveProjectKey !== entry.summary.projectKey || effectiveProjectLabel !== entry.projectLabel;
      const nextUsage =
        projectChanged && entry.usage.length > 0
          ? entry.usage.map((row) => ({ ...row, projectKey: effectiveProjectKey, projectPath: effectiveProjectLabel }))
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
      agents,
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
          const [liveEntries, agents, telemetry] = await Promise.all([
            Promise.all(roots.map(async (root) => [root.id, await liveSessionIds(root.real, root.provider, this.alive)] as const)),
            paseoAgents(this.home),
            this.telemetryReader.scan([...result.sessions.values()]),
          ]);
          const live = new Map<string, Set<string>>(liveEntries);
          if (epoch === this.epoch || this.disposed) {
            const scannedAt = this.now();
            const rawIndexed: IndexedSession[] = [];
            for (const session of result.sessions.values()) {
              rawIndexed.push(this.buildSummary(session, live, agents, result.bySessionId, scannedAt, telemetry.get(session.key)));
            }
            this.catalog = this.assembleCatalog(result, rawIndexed, live, agents, scannedAt);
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

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lock.then(task, task);
    this.lock = next.catch(() => undefined);
    return next;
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
    const queue = [...(catalog.childrenByParent.get(rootKey) ?? [])];
    while (queue.length) {
      const child = queue.shift();
      if (!child || seen.has(child.session.key)) continue;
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
    if (refresh || !this.catalog || this.now() - this.catalog.scannedAt > STALE_MS) void this.ensureScan().catch(() => undefined);
    if (this.scanPromise && !this.catalog) {
      await Promise.race([this.scanPromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, FIRST_WAIT_MS).unref?.())]);
    }
    return this.catalog;
  }

  async queryUsage(query: UsageQuery): Promise<UsageOutput> {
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
    const catalog = query.refresh || !this.catalog ? await this.fresh() : this.catalog;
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
    const hadCatalog = this.catalog !== null;
    let catalog = this.catalog ?? (await this.fresh());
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
    const { catalog, session } = await this.resolveCatalogSession(key);
    const [plan, nativeSessions, agents, lockMtime, freshTelemetry] = await Promise.all([
      planSession(session, catalog),
      liveSessionIds(session.root.real, session.provider, this.alive),
      paseoAgents(this.home),
      session.provider === "codex" ? codexLockMtime(session.root.real, session.sessionId) : 0,
      this.telemetryReader.readSession(session),
    ]);
    const currentNow = this.now();
    const entry = catalog.indexedByKey.get(key) ?? this.buildSummary(session, catalog.live, catalog.agents, catalog.bySessionId, currentNow);
    const nativeLive = !session.embedded && nativeSessions.has(session.sessionId);
    const agent = session.embedded ? undefined : agents.get(session.sessionId);
    const paseoLive = paseoAgentRunning(agent);
    const newestMs = Math.max(entry.newestMs, freshTelemetry.newestMs, lockMtime);
    const state: SessionState = nativeLive || paseoLive ? "running" : currentNow - newestMs < this.recentMs ? "recent" : "idle";
    const blocked: ReasonCode | null = session.embedded
      ? "managed_by_parent"
      : nativeLive
        ? "running"
        : paseoLive
          ? "paseo_running"
          : state === "recent"
            ? "recent"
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

  /** Reads live session sets once per unique root and Paseo agents once per batch (avoids O(N) rescans). */
  private async loadLiveBatch(sessions: CatalogSession[]): Promise<{ liveByRoot: Map<string, Set<string>>; agents: Map<string, PaseoAgent> }> {
    const uniqueRoots = new Map<string, AgentRoot>();
    for (const session of sessions) {
      if (!uniqueRoots.has(session.root.id)) uniqueRoots.set(session.root.id, session.root);
    }
    const [liveEntries, agents] = await Promise.all([
      Promise.all([...uniqueRoots.values()].map(async (root) => [root.id, await liveSessionIds(root.real, root.provider, this.alive)] as const)),
      paseoAgents(this.home),
    ]);
    return { liveByRoot: new Map(liveEntries), agents };
  }

  /** Checks liveness for one session using batch-cached root/agent sets plus per-session Codex lock freshness. */
  private async blockedNow(
    session: CatalogSession,
    liveByRoot?: Map<string, Set<string>>,
    agents?: Map<string, PaseoAgent>,
  ): Promise<ReasonCode | null> {
    const live = liveByRoot?.get(session.root.id) ?? (await liveSessionIds(session.root.real, session.provider, this.alive));
    if (live.has(session.sessionId)) return "running";
    const agentMap = agents ?? (await paseoAgents(this.home));
    if (paseoAgentRunning(agentMap.get(session.sessionId))) return "paseo_running";
    if (session.provider === "codex") {
      const lockMs = await codexLockMtime(session.root.real, session.sessionId);
      if (lockMs > 0 && this.recentlyWritten(lockMs)) return "recent";
    }
    return null;
  }

  private recentlyWritten(newestMs: number): boolean {
    return this.now() - newestMs < this.recentMs;
  }

  private async catalogForKeys(keys: readonly string[]): Promise<Catalog> {
    if (this.catalog && this.now() - this.catalog.scannedAt < STALE_MS && keys.every((key) => this.catalog!.sessions.has(key))) {
      return this.catalog;
    }
    return this.fresh();
  }

  private rebuildCatalogFromRemaining(catalog: Catalog, deletedKeys: ReadonlySet<string>): Catalog {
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
    return this.assembleCatalog(catalog, remaining, catalog.live, catalog.agents, this.now());
  }

  async previewDelete(keys: string[]): Promise<PreviewOutput> {
    const uniqueKeys = [...new Set(keys)];
    const catalog = await this.catalogForKeys(uniqueKeys);
    const targetSessions = uniqueKeys.map((key) => catalog.sessions.get(key)).filter((s): s is CatalogSession => Boolean(s));
    const { liveByRoot, agents } = await this.loadLiveBatch(targetSessions);
    const planCtx = createPlanContext();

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
      const blocked = (await this.blockedNow(session, liveByRoot, agents)) ?? (this.recentlyWritten(newest) ? "recent" : null);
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

  async deleteSessions(items: { key: string; fingerprint: string }[]): Promise<OperationOutput> {
    return this.exclusive(async () => {
      const seen = new Set<string>();
      const uniqueItems: { key: string; fingerprint: string; index: number }[] = [];
      for (const item of items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        uniqueItems.push({ key: item.key, fingerprint: item.fingerprint, index: uniqueItems.length });
      }
      const catalog = await this.catalogForKeys(uniqueItems.map((item) => item.key));
      const targetSessions = uniqueItems.map(({ key }) => catalog.sessions.get(key)).filter((s): s is CatalogSession => Boolean(s));
      const { liveByRoot, agents } = await this.loadLiveBatch(targetSessions);
      const planCtx = createPlanContext();
      const realpathCache = new Map<string, Promise<string>>();
      const indexBatch = new BatchIndexSession();

      // Serialize only duplicate-ID siblings (same provider:sessionId) so shared-artifact retention stays deterministic.
      const groupMap = new Map<string, { key: string; fingerprint: string; index: number }[]>();
      for (const item of uniqueItems) {
        const session = catalog.sessions.get(item.key);
        const groupKey = session ? sessionIdLookupKey(session.provider, session.sessionId) : `missing:${item.key}`;
        const bucket = groupMap.get(groupKey);
        if (bucket) bucket.push(item);
        else groupMap.set(groupKey, [item]);
      }

      const results = new Array<OperationResult>(uniqueItems.length);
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
      try {
        await mapConcurrent([...groupMap.values()], 16, async (group) => {
          for (const { key, fingerprint, index } of group) {
            const session = catalog.sessions.get(key);
            if (!session) {
              results[index] = { id: key, ok: false, reason: "not_found", trashId: null };
              continue;
            }
            try {
              if (session.embedded) throw new OperationError("managed_by_parent");
              const plan = await planSession(session, catalog, planCtx);
              if (plan.files.length === 0) throw new OperationError("not_found");
              if (plan.fingerprint !== fingerprint) throw new OperationError("changed");
              const blocked = await this.blockedNow(session, liveByRoot, agents);
              if (blocked) throw new OperationError(blocked);
              if (this.recentlyWritten(Math.max(0, ...plan.files.map((file) => file.newestMs)))) throw new OperationError("recent");
              const summary = catalog.indexedByKey.get(key)?.summary;
              const { trashId } = await this.trash.moveIn(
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
              );
              removeFromCatalogMaps(key, session);
              results[index] = { id: key, ok: true, reason: null, trashId };
            } catch (error) {
              if (error instanceof PartialTrashError) {
                partialSessions.set(key, session);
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
      }
      if (deletedKeys.size > 0) {
        const rebuilt = this.rebuildCatalogFromRemaining(catalog, deletedKeys);
        this.catalog = partialSessions.size > 0 ? { ...rebuilt, scannedAt: 0 } : rebuilt;
      } else if (partialSessions.size > 0) {
        this.catalog = { ...catalog, scannedAt: 0 };
      }
      this.epoch += 1;
      this.trashCache = null;
      this.directTargetCache.clear();
      this.directMissCache.clear();
      this.dirListCache.clear();
      return { results };
    });
  }

  async listTrash(): Promise<TrashListOutput> {
    const { entries, bytes } = await this.trash.list();
    this.trashCache = { count: entries.length, bytes, at: this.now() };
    return { entries, bytes, path: this.trash.dir };
  }

  async restore(trashIds: string[]): Promise<OperationOutput> {
    return this.exclusive(async () => {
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
  ): { sessionKey: string; provider: ProviderId } | null {
    const match = this.findCatalogMatch(provider, sessionId, cwd);
    return match ? { sessionKey: match.key, provider: match.provider } : null;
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

  private findCatalogMatch(provider: ProviderId | null, sessionId: string | null, cwd = ""): CatalogSession | null {
    if (!this.catalog || !sessionId) return null;
    const candidates: ProviderId[] = provider ? [provider] : [...PROVIDERS];
    const targetCwd = normalizeCwd(cwd);
    let best: CatalogSession | null = null;
    let bestScore = -1;
    for (const candidateProvider of candidates) {
      const keys = this.catalog.bySessionId.get(sessionIdLookupKey(candidateProvider, sessionId));
      if (!keys?.length) continue;
      for (const key of keys) {
        const session = this.catalog.sessions.get(key);
        if (!session || session.embedded) continue;
        let score = 0;
        if (!session.codexArchived) score += 4;
        if (targetCwd && normalizeCwd(session.parsed.cwd) === targetCwd) score += 2;
        if (!session.isShell) score += 1;
        if (score > bestScore) {
          best = session;
          bestScore = score;
        }
      }
    }
    return best;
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
    return { provider, sessionId, cwd, agentRecord, agentLive };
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
    const { provider, sessionId, cwd, agentLive } = await this.resolveAgentTarget(input, paseo, true);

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
    const target =
      this.findCatalogMatch(provider, sessionId, cwd) ??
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

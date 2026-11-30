import { join } from "node:path";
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
import type { UsageOutput, UsageQuery } from "../shared/usage-schema";
import { clip } from "../shared/format";
import { readAntigravityPreview } from "./antigravity-parser";
import { createPlanContext, planSession } from "./artifacts";
import { readCodexPreview } from "./codex-parser";
import { codexLockMtime, liveSessionIds, paseoAgentRunning, paseoAgents, processAlive, type AliveCheck, type PaseoAgent } from "./live";
import { readPreview } from "./parser";
import { discoverRoots, paseoHome, type AgentRoot } from "./roots";
import { Scanner, sessionIdLookupKey, type CatalogSession, type ScanResult } from "./scanner";
import { BatchIndexSession } from "./sessions-index";
import { buildTelemetry, summarizeTelemetry, TelemetryReader, type ParsedTelemetry } from "./telemetry";
import { OperationError, Trash } from "./trash";
import { mapConcurrent, UnsafePathError } from "./safety";
import { aggregateUsage, type CatalogUsageRequest } from "./usage";

export const RECENT_MS = 90_000;
const STALE_MS = 15_000;
const TRASH_CACHE_MS = 15_000;
const FIRST_WAIT_MS = 4_000;

export interface ManagerOptions {
  /** Agent data directories; defaults to discovery from the daemon environment and Paseo config. */
  roots?: () => Promise<AgentRoot[]>;
  paseoHome?: string;
  trashDir?: string;
  now?: () => number;
  alive?: AliveCheck;
  recentMs?: number;
}

interface IndexedSession {
  session: CatalogSession;
  summary: SessionSummary;
  usage: CatalogUsageRequest[];
  newestMs: number;
  /** Lowercased metadata-only haystack (kept separate from `parsed.searchText` to avoid huge concatenations). */
  metaHaystack: string;
}

interface Catalog extends ScanResult {
  scannedAt: number;
  live: Map<string, Set<string>>;
  agents: Map<string, PaseoAgent>;
  indexed: IndexedSession[];
  indexedByKey: Map<string, IndexedSession>;
  byProvider: ProviderCounts;
  rootInfos: RootInfo[];
  totalProjects: number;
  totalBytes: number;
  damagedCount: number;
  shellCount: number;
  shellBytes: number;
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
  private readonly trash: Trash;
  private readonly home: string;
  private readonly now: () => number;
  private readonly alive: AliveCheck;
  private readonly recentMs: number;
  private readonly rootsSource: () => Promise<AgentRoot[]>;
  private catalog: Catalog | null = null;
  private scanPromise: Promise<void> | null = null;
  private trashCache: { count: number; bytes: number; at: number } | null = null;
  private epoch = 0;
  private progress = { done: 0, total: 0 };
  private lock: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private scanFailed = false;

  constructor(options: ManagerOptions = {}) {
    this.home = options.paseoHome ?? paseoHome();
    this.trash = new Trash(options.trashDir ?? defaultTrashDir(this.home), options.now);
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
      if (entry.session.isShell) continue;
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
    const title = clip(p.customTitle || p.aiTitle || p.summary || p.firstPrompt || p.lastPrompt || "", 200);
    const agent = agents.get(session.sessionId);
    const newestMs = newestMtimeOf(session);
    const mtime = new Date(newestMs || scannedAt).toISOString();
    const health = p.badLines > 0 ? "damaged" : p.userMessages + p.assistantMessages === 0 ? "empty" : "ok";
    const lookup = sessionIdLookupKey(session.provider, session.sessionId);
    const isRunning = Boolean(live.get(session.root.id)?.has(session.sessionId) || paseoAgentRunning(agent));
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
      duplicateId: (bySessionId.get(lookup)?.length ?? 0) > 1,
      paseo: agent ? { agentId: agent.agentId, title: agent.title, archived: agent.archived } : null,
      snippet: null,
      isShell: session.isShell,
      telemetry: telemetry ? summarizeTelemetry(telemetry) : null,
    };
    const metaHaystack = `${title}\n${p.cwd}\n${session.sessionId}\n${p.gitBranch}\n${session.provider}\n${agent?.title ?? ""}`.toLowerCase();
    const usage: CatalogUsageRequest[] = (parsedTelemetry?.requests ?? []).map((row) => ({
      ...row, id: `${session.provider}:${row.id}`, provider: session.provider,
      sessionKey: session.key, sessionTitle: title, projectKey: session.projectKey, projectPath: session.projectLabel,
      archived: session.codexArchived ?? false,
    }));
    return { session, summary, usage, newestMs, metaHaystack };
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
            const indexed: IndexedSession[] = [];
            const indexedByKey = new Map<string, IndexedSession>();
            const byProvider = emptyProviderCounts();
            const countByRoot = new Map<string, number>();
            const allProjectKeys = new Set<string>();
            let totalBytes = 0;
            let damagedCount = 0;
            let shellCount = 0;
            let shellBytes = 0;
            for (const session of result.sessions.values()) {
              const entry = this.buildSummary(session, live, agents, result.bySessionId, scannedAt, telemetry.get(session.key));
              indexed.push(entry);
              indexedByKey.set(session.key, entry);
              if (session.isShell) {
                shellCount += 1;
                shellBytes += entry.summary.bytes;
                continue;
              }
              byProvider[session.provider] += 1;
              countByRoot.set(session.root.id, (countByRoot.get(session.root.id) ?? 0) + 1);
              allProjectKeys.add(session.projectKey);
              totalBytes += entry.summary.bytes;
              if (entry.summary.health === "damaged") damagedCount += 1;
            }
            const rootInfos: RootInfo[] = result.roots.map((root) => ({
              id: root.id,
              provider: root.provider,
              path: root.real,
              isDefault: root.isDefault,
              source: root.source,
              available: root.available,
              sessions: countByRoot.get(root.id) ?? 0,
            }));
            this.catalog = {
              ...result,
              scannedAt,
              live,
              agents,
              indexed,
              indexedByKey,
              byProvider,
              rootInfos,
              totalProjects: allProjectKeys.size,
              totalBytes,
              damagedCount,
              shellCount,
              shellBytes,
            };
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

  private selectMatching(catalog: Catalog, query: ListQuery, currentNow: number) {
    const terms = searchTerms(query.search);
    const includeShells = Boolean(query.includeShells);
    const inProvider: { entry: IndexedSession; summary: SessionSummary }[] = [];
    const visibleByProvider = emptyProviderCounts();
    let visibleSessions = 0;
    let visibleBytes = 0;
    let activeCount = 0;

    for (const entry of catalog.indexed) {
      if (!includeShells && entry.session.isShell) continue;
      const summary = this.effectiveSummary(entry, currentNow);
      visibleSessions += 1;
      visibleBytes += summary.bytes;
      visibleByProvider[summary.provider] += 1;
      if (summary.state !== "idle") activeCount += 1;
      if (query.provider === "all" || summary.provider === query.provider) {
        inProvider.push({ entry, summary });
      }
    }

    const filtered: { entry: IndexedSession; summary: SessionSummary }[] = [];
    const matchingByProject = new Map<string, number>();

    for (const item of inProvider) {
      const { entry, summary } = item;
      if (query.state === "active" && summary.state === "idle") continue;
      if (query.state === "idle" && summary.state !== "idle") continue;
      if (query.health !== "all" && summary.health !== query.health) continue;
      if (query.origin === "paseo" && !summary.paseo) continue;
      if (query.origin === "native" && summary.paseo) continue;
      if (terms.length) {
        const text = entry.session.parsed.searchText;
        let matchedAll = true;
        for (const term of terms) {
          if (!entry.metaHaystack.includes(term) && !text.includes(term)) {
            matchedAll = false;
            break;
          }
        }
        if (!matchedAll) continue;
      }
      filtered.push(item);
      matchingByProject.set(summary.projectKey, (matchingByProject.get(summary.projectKey) ?? 0) + 1);
    }

    const inProject = query.projectKey ? filtered.filter(({ summary }) => summary.projectKey === query.projectKey) : filtered;
    const direction = query.direction === "asc" ? 1 : -1;
    inProject.sort((a, b) => {
      const x = sortValue(a.summary, query.sort);
      const y = sortValue(b.summary, query.sort);
      return (x < y ? -1 : x > y ? 1 : a.summary.key.localeCompare(b.summary.key)) * direction;
    });

    return { terms, includeShells, inProvider, visibleByProvider, visibleSessions, visibleBytes, activeCount, matchingByProject, inProject };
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
        },
        warnings: this.scanFailed ? [{ code: "scan_failed", path: "" }] : [],
      };
    }

    const currentNow = this.now();
    const { terms, includeShells, inProvider, visibleByProvider, visibleSessions, visibleBytes, activeCount, matchingByProject, inProject } =
      this.selectMatching(catalog, query, currentNow);

    const pages = Math.max(1, Math.ceil(inProject.length / query.pageSize));
    const page = Math.min(query.page, pages - 1);
    const items = inProject.slice(page * query.pageSize, (page + 1) * query.pageSize).map(({ entry, summary }) => {
      if (!terms.length) return summary;
      return { ...summary, snippet: snippetFor(entry.session.parsed.searchText, terms[0]) };
    });

    // Build unified projects across the active provider slice.
    const projectMap = new Map<string, { path: string; providers: Set<ProviderId>; sessions: number; bytes: number; updatedAt: string | null }>();
    for (const { entry, summary } of inProvider) {
      let group = projectMap.get(summary.projectKey);
      if (!group) {
        group = { path: entry.session.projectLabel, providers: new Set(), sessions: 0, bytes: 0, updatedAt: null };
        projectMap.set(summary.projectKey, group);
      }
      group.providers.add(summary.provider);
      group.sessions += 1;
      group.bytes += summary.bytes;
      if (!group.updatedAt || summary.updatedAt > group.updatedAt) group.updatedAt = summary.updatedAt;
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
      total: inProject.length,
      page,
      pageSize: query.pageSize,
      stats: {
        sessions: includeShells ? visibleSessions : catalog.indexed.length - catalog.shellCount,
        projects: includeShells ? projectMap.size : catalog.totalProjects,
        bytes: includeShells ? visibleBytes : catalog.totalBytes,
        active: activeCount,
        damaged: catalog.damagedCount,
        trashEntries: trash.count,
        trashBytes: trash.bytes,
        byProvider: includeShells ? visibleByProvider : catalog.byProvider,
        shells: catalog.shellCount,
        shellBytes: catalog.shellBytes,
      },
      scannedAt: new Date(catalog.scannedAt).toISOString(),
      scanning,
      warnings: this.scanFailed ? [{ code: "scan_failed", path: "" }, ...catalog.warnings] : catalog.warnings,
    };
  }

  /** Returns all session keys matching the current filters (capped at 10,000) for one-click bulk selection. */
  async listMatchingKeys(query: ListQuery): Promise<MatchingKeysOutput> {
    const catalog = query.refresh || !this.catalog ? await this.fresh() : this.catalog;
    const { inProject } = this.selectMatching(catalog, query, this.now());
    const limit = 10_000;
    return {
      keys: inProject.slice(0, limit).map(({ summary }) => summary.key),
      total: inProject.length,
      truncated: inProject.length > limit,
    };
  }

  async detail(key: string): Promise<DetailOutput> {
    const catalog = this.catalog ?? (await this.fresh());
    const session = catalog.sessions.get(key);
    if (!session) throw new OperationError("not_found");
    const [plan, nativeSessions, agents, lockMtime, freshTelemetry] = await Promise.all([
      planSession(session, catalog),
      liveSessionIds(session.root.real, session.provider, this.alive),
      paseoAgents(this.home),
      session.provider === "codex" ? codexLockMtime(session.root.real, session.sessionId) : 0,
      this.telemetryReader.readSession(session),
    ]);
    const currentNow = this.now();
    const entry = catalog.indexedByKey.get(key) ?? this.buildSummary(session, catalog.live, catalog.agents, catalog.bySessionId, currentNow);
    const nativeLive = nativeSessions.has(session.sessionId);
    const agent = agents.get(session.sessionId);
    const paseoLive = paseoAgentRunning(agent);
    const newestMs = Math.max(entry.newestMs, freshTelemetry.newestMs, lockMtime);
    const state: SessionState = nativeLive || paseoLive ? "running" : currentNow - newestMs < this.recentMs ? "recent" : "idle";
    const blocked: ReasonCode | null = nativeLive ? "running" : paseoLive ? "paseo_running" : state === "recent" ? "recent" : null;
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
        if (other.key === key || other.root.id !== session.root.id || other.parsed.uuids.size === 0) continue;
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
        preview = await readPreview(session.transcript.path);
      } else if (session.provider === "codex") {
        preview = await readCodexPreview(session.transcript.path);
      } else if (freshTelemetry.antigravityTranscriptPath) {
        preview = await readAntigravityPreview(freshTelemetry.antigravityTranscriptPath);
      }
    } catch {
      // Shown as an empty preview.
    }
    if (session.provider === "antigravity" && preview.length === 0 && session.antigravityFallbackPreview?.length) {
      preview = session.antigravityFallbackPreview;
    }
    const toInfo = (file: (typeof plan.files)[number]) => ({ path: file.rel, kind: file.kind, bytes: file.bytes });
    const lookup = sessionIdLookupKey(session.provider, session.sessionId);
    return {
      session: summary,
      rootPath: session.root.real,
      isDefaultRoot: session.root.isDefault,
      transcriptPath: freshTelemetry.antigravityTranscriptPath ?? session.antigravityTranscriptPath ?? session.transcript.path,
      version: session.parsed.version,
      models: session.parsed.models,
      files: plan.files.map(toInfo),
      keptShared: plan.keptShared.map(toInfo),
      duplicates: (catalog.bySessionId.get(lookup) ?? []).filter((other) => other !== key),
      related: related.slice(0, 20),
      duplicateUuids: session.parsed.duplicateUuids,
      preview,
      blocked,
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
    const indexed: IndexedSession[] = [];
    const indexedByKey = new Map<string, IndexedSession>();
    const byProvider = emptyProviderCounts();
    const countByRoot = new Map<string, number>();
    const allProjectKeys = new Set<string>();
    let totalBytes = 0;
    let damagedCount = 0;
    let shellCount = 0;
    let shellBytes = 0;

    for (const entry of catalog.indexed) {
      if (deletedKeys.has(entry.session.key)) continue;
      const lookup = sessionIdLookupKey(entry.session.provider, entry.session.sessionId);
      const nextDup = (catalog.bySessionId.get(lookup)?.length ?? 0) > 1;
      const updated = entry.summary.duplicateId === nextDup ? entry : { ...entry, summary: { ...entry.summary, duplicateId: nextDup } };
      indexed.push(updated);
      indexedByKey.set(entry.session.key, updated);
      if (entry.session.isShell) {
        shellCount += 1;
        shellBytes += updated.summary.bytes;
        continue;
      }
      byProvider[entry.session.provider] += 1;
      countByRoot.set(entry.session.root.id, (countByRoot.get(entry.session.root.id) ?? 0) + 1);
      allProjectKeys.add(entry.session.projectKey);
      totalBytes += updated.summary.bytes;
      if (updated.summary.health === "damaged") damagedCount += 1;
    }

    const rootInfos: RootInfo[] = catalog.roots.map((root) => ({
      id: root.id,
      provider: root.provider,
      path: root.real,
      isDefault: root.isDefault,
      source: root.source,
      available: root.available,
      sessions: countByRoot.get(root.id) ?? 0,
    }));

    return {
      ...catalog,
      scannedAt: this.now(),
      indexed,
      indexedByKey,
      byProvider,
      rootInfos,
      totalProjects: allProjectKeys.size,
      totalBytes,
      damagedCount,
      shellCount,
      shellBytes,
    };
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
        return { key, provider: "claude", title: "", fingerprint: "", files: [], bytes: 0, blocked: "not_found" };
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
      try {
        await mapConcurrent([...groupMap.values()], 16, async (group) => {
          for (const { key, fingerprint, index } of group) {
            const session = catalog.sessions.get(key);
            if (!session) {
              results[index] = { id: key, ok: false, reason: "not_found", trashId: null };
              continue;
            }
            try {
              const plan = await planSession(session, catalog, planCtx);
              if (plan.files.length === 0) throw new OperationError("not_found");
              if (plan.fingerprint !== fingerprint) throw new OperationError("changed");
              const blocked = await this.blockedNow(session, liveByRoot, agents);
              if (blocked) throw new OperationError(blocked);
              if (this.recentlyWritten(Math.max(0, ...plan.files.map((file) => file.newestMs)))) throw new OperationError("recent");
              const summary = catalog.indexedByKey.get(key)?.summary;
              const trashId = await this.trash.moveIn(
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
              catalog.sessions.delete(key);
              const lookup = sessionIdLookupKey(session.provider, session.sessionId);
              const siblings = (catalog.bySessionId.get(lookup) ?? []).filter((other) => other !== key);
              if (siblings.length) catalog.bySessionId.set(lookup, siblings);
              else catalog.bySessionId.delete(lookup);
              deletedKeys.add(key);
              results[index] = { id: key, ok: true, reason: null, trashId };
            } catch (error) {
              results[index] = { id: key, ok: false, reason: reasonOf(error), trashId: null };
            }
          }
        });
      } finally {
        await indexBatch.flush();
      }

      if (deletedKeys.size > 0) {
        this.catalog = this.rebuildCatalogFromRemaining(catalog, deletedKeys);
      }
      this.epoch += 1;
      this.trashCache = null;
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
              await this.trash.restore(trashId, roots, { indexBatch, realpathCache });
              results[index] = { id: trashId, ok: true, reason: null, trashId };
            } catch (error) {
              results[index] = { id: trashId, ok: false, reason: reasonOf(error), trashId };
            }
          }
        });
      } finally {
        await indexBatch.flush();
      }
      this.epoch += 1;
      this.trashCache = null;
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
}

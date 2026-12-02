import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execCommand } from "@getpaseo/plugin/server";
import {
  EXACT_AGENT_ID_PATTERN,
  type PaseoAgentBucket,
  type PaseoAgentBucketCounts,
  type PaseoAgentControlInput,
  type PaseoAgentControlOutput,
  type PaseoAgentDeleteOutcome,
  type PaseoAgentDeleteReason,
  type PaseoAgentDeleteResult,
  type PaseoAgentDeleteTarget,
  type PaseoAgentItem,
  type PaseoAgentStatus,
  type PaseoAgentsDeleteInput,
  type PaseoAgentsDeleteOutput,
  type PaseoAgentsListOutput,
  type PaseoAgentsListQuery,
  type PaseoAttentionReason,
} from "../shared/agents-schema";
import type { ProviderId } from "../shared/schema";
import {
  extractProviderProfiles,
  readPaseoProviderProfiles,
  resolveCanonicalProvider,
  unwrapNativeSessionId,
  type ProviderProfileEntry,
} from "./live";
import { paseoHome } from "./roots";
import { SAFE_SEGMENT } from "./safety";

/**
 * Paseo 5-state Agent management service.
 *
 * CRITICAL SAFETY INVARIANT:
 * Archived agents are NEVER deleted by unlinking `~/.paseo/agents/<workspace>/<id>.json` directly.
 * `AgentStorage` in `@getpaseo/server` loads disk once into memory and does not watch disk,
 * so manual unlink leaves ghost agents and queued snapshot writes can recreate deleted files.
 * Permanent deletion ALWAYS goes through the host daemon's native `delete_agent_request`
 * (`DaemonClient.deleteAgent(id)`), with `paseo agent delete <id> --json` CLI fallback.
 *
 * NOTE ON PASEO 0.18.2 DAEMON LIMITATIONS:
 * 1. `handleDeleteAgentRequest` in Paseo 0.18.2 does not offer a daemon-side atomic archived-only
 *    compare-and-delete lock (`ifArchivedAt`). To make the race window as tight as possible, we
 *    validate exact agent IDs (`EXACT_AGENT_ID_PATTERN`), open one daemon connection up front,
 *    enforce an 18 s server-side RPC deadline (well below Paseo's 30 s plugin RPC timeout) with
 *    bounded per-command CLI timeouts so mutations never outlive the RPC, re-fetch each target's
 *    live snapshot immediately before its individual `deleteAgent(id)` call verifying exact
 *    `live.id === target.id`, `archivedAt === expectedArchivedAt`, and zero active runtime state,
 *    and re-verify post-delete absence because Paseo 0.18.2 can still emit `agent_deleted` after
 *    caught storage/state removal errors.
 * 2. Paseo 0.18.2 has no non-interrupting unarchive RPC; `refresh_agent_request` (`reload()`)
 *    is the only unarchive mechanism and interrupts active turns. We re-verify exact ID, archived,
 *    and idle state immediately before calling `reload()`.
 */

const LIST_PAGE_LIMIT = 200;
const MAX_LIST_PAGES = 50;
const DEFAULT_RPC_BUDGET_MS = 18_000;
const MIN_TARGET_BUDGET_FLOOR_MS = 1_500;
const MAX_CLI_DELETE_TIMEOUT_MS = 8_000;
const DEFAULT_CLI_TIMEOUT_MS = 10_000;
const HOST_MODULES = [
  "@getpaseo/client/internal/daemon-client",
  "@getpaseo/server/daemon-control",
  "ws",
] as const;

export interface PaseoAgentSnapshotLike {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt?: string | null;
  status: string;
  activeTurn?: { turnId?: string; startedAt?: string | null } | null;
  backgroundWork?: { count: number; runningCount?: number } | null;
  pendingPermissions?: readonly unknown[];
  persistence?: { provider?: string | null; sessionId?: string | null; nativeHandle?: string | null } | null;
  runtimeInfo?: { provider?: string | null; sessionId?: string | null; model?: string | null } | null;
  lastError?: string | null;
  title?: string | null;
  labels?: Record<string, string>;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  archivedAt?: string | null;
  background?: boolean;
}

export interface PaseoAgentHandleLike {
  refresh(requestId?: string): Promise<{ agent: PaseoAgentSnapshotLike } | null>;
  reload(options?: { requestId?: string }): Promise<{ agent: PaseoAgentSnapshotLike } | null>;
  archive(): Promise<{ archivedAt: string }>;
}

export interface PaseoAgentsApiLike {
  agents: {
    list(options?: {
      filter?: { includeArchived?: boolean; includeBackground?: boolean };
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly { agent: PaseoAgentSnapshotLike }[];
      pageInfo?: { nextCursor?: string | null; hasMore?: boolean } | null;
    }>;
    ref(agent: string): PaseoAgentHandleLike;
  };
  config?: {
    get(requestId?: string): Promise<{ config: unknown }>;
  };
}

export interface HostDaemonClient {
  fetchAgent?(agentId: string): Promise<{ agent: PaseoAgentSnapshotLike } | null>;
  deleteAgent(agentId: string): Promise<void>;
  cancelAgent(agentId: string): Promise<void>;
  clearAgentAttention(agentId: string | string[]): Promise<void>;
  close(): Promise<void>;
}

export interface CliCommandResult {
  stdout: string;
  stderr: string;
}

export type SessionLookupFn = (
  provider: ProviderId | null,
  sessionId: string | null,
  cwd: string,
) => { sessionKey: string; provider: ProviderId } | null;

export interface PaseoAgentServiceOptions {
  paseoHome?: string;
  now?: () => number;
  deleteBudgetMs?: number;
  minTargetBudgetFloorMs?: number;
  lookupSession?: SessionLookupFn;
  connectDaemon?: (connectTimeoutMs?: number) => Promise<HostDaemonClient | null>;
  runCli?: (args: string[], timeoutMs?: number) => Promise<CliCommandResult | void>;
}

export class BudgetTimeoutError extends Error {
  readonly preDispatch: boolean;
  constructor(message = "Operation exceeded server RPC timeout budget", preDispatch = false) {
    super(message);
    this.name = "BudgetTimeoutError";
    this.preDispatch = preDispatch;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label = "Operation"): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    // Suppress unhandled rejection if caller's promise later rejects after immediate budget timeout.
    promise.catch(() => undefined);
    return Promise.reject(new BudgetTimeoutError(`${label} exceeded server RPC timeout budget`));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new BudgetTimeoutError(`${label} timed out after ${Math.ceil(timeoutMs)}ms`));
    }, Math.ceil(timeoutMs));
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

const PRE_DISPATCH_SPAWN_CODES = new Set(["ENOENT", "EACCES", "ENOTDIR"]);

/**
 * Returns true ONLY when an `execCommand` failure occurred BEFORE the child process ran
 * (e.g. missing binary / permission denied on spawn), never on timeout or nonzero exit.
 */
export function isPreDispatchSpawnError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  if (err.killed === true || err.signal != null) return false;
  if (typeof err.exitCode === "number" || typeof err.status === "number") return false;
  const code = typeof err.code === "string" ? err.code : "";
  return PRE_DISPATCH_SPAWN_CODES.has(code);
}

function isCliTimeoutError(error: unknown): boolean {
  if (error instanceof BudgetTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  if (err.killed === true && (err.signal === "SIGTERM" || err.signal === "SIGKILL")) return true;
  const code = typeof err.code === "string" ? err.code : "";
  if (code === "ETIMEDOUT") return true;
  const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return msg.includes("timed out") || msg.includes("timeout");
}

const VALID_STATUSES = new Set<PaseoAgentStatus>(["initializing", "idle", "running", "error", "closed"]);
const VALID_ATTENTION_REASONS = new Set<PaseoAttentionReason>(["finished", "error", "permission"]);

const BUCKET_RANK: Record<PaseoAgentBucket, number> = {
  needs_input: 0,
  running: 1,
  attention: 2,
  done: 3,
  archived: 4,
};

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown error");
  return message.trim().slice(0, 300) || "Unknown error";
}

function normalizeStatus(raw: string): PaseoAgentStatus {
  return VALID_STATUSES.has(raw as PaseoAgentStatus) ? (raw as PaseoAgentStatus) : "idle";
}

function normalizeAttentionReason(raw: string | null | undefined): PaseoAttentionReason | null {
  return raw && VALID_ATTENTION_REASONS.has(raw as PaseoAttentionReason) ? (raw as PaseoAttentionReason) : null;
}

function isAgentRuntimeActive(agent: Pick<PaseoAgentSnapshotLike, "status" | "activeTurn" | "backgroundWork">): boolean {
  return (
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.activeTurn != null ||
    (agent.backgroundWork?.count ?? 0) > 0 ||
    (agent.backgroundWork?.runningCount ?? 0) > 0
  );
}

function checkArchivedDeleteEligibility(
  targetId: string,
  live: PaseoAgentSnapshotLike | null,
  expectedArchivedAt: string,
): { eligible: true } | { eligible: false; reason: PaseoAgentDeleteReason; error: string } {
  if (!live) {
    return { eligible: false, reason: "not_found", error: "Agent not found" };
  }
  if (live.id !== targetId) {
    return {
      eligible: false,
      reason: "id_mismatch",
      error: "Fetched agent ID did not match exact target ID",
    };
  }
  if (!live.archivedAt) {
    return { eligible: false, reason: "not_archived", error: "Only archived agents can be permanently deleted" };
  }
  const normalizedExpected = expectedArchivedAt.trim();
  if (!normalizedExpected || live.archivedAt !== normalizedExpected) {
    return {
      eligible: false,
      reason: "conflict",
      error: "Agent archive state changed since confirmation",
    };
  }
  if (isAgentRuntimeActive(live)) {
    return {
      eligible: false,
      reason: "running",
      error: "Agent is active and cannot be permanently deleted",
    };
  }
  return { eligible: true };
}

export function parseCliDeleteConfirmation(stdout: string, expectedId: string): { ok: boolean; error: string | null } {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, error: "CLI produced empty delete output" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "CLI returned non-JSON delete output" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "CLI returned malformed delete payload" };
  }
  const root = parsed as Record<string, unknown>;
  const data =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  const deletedCount = typeof data.deletedCount === "number" ? data.deletedCount : null;
  if (deletedCount !== 1) {
    return { ok: false, error: `CLI reported deletedCount=${String(deletedCount)} instead of 1` };
  }
  if (!Array.isArray(data.agentIds) || !data.agentIds.every((value): value is string => typeof value === "string")) {
    return { ok: false, error: "CLI delete output contained non-string or missing agentIds" };
  }
  if (data.agentIds.length !== 1 || data.agentIds[0] !== expectedId) {
    return { ok: false, error: "CLI delete output did not match exact target agent ID" };
  }
  return { ok: true, error: null };
}

/**
 * Exact 5-state Paseo agent bucket derivation matching `@getpaseo/protocol`:
 * 1. `archived`     (`archivedAt` present)
 * 2. `needs_input`  (`pendingPermissions.length > 0` or `attentionReason === "permission"`)
 * 3. `running`      (`status === "running" | "initializing"` or running background work)
 * 4. `attention`    (`requiresAttention === true`)
 * 5. `done`         (all remaining non-archived agents)
 */
export function derivePaseoAgentBucket(agent: Pick<
  PaseoAgentSnapshotLike,
  "archivedAt" | "pendingPermissions" | "attentionReason" | "status" | "backgroundWork" | "requiresAttention"
>): PaseoAgentBucket {
  if (agent.archivedAt) return "archived";
  const pendingCount = agent.pendingPermissions?.length ?? 0;
  if (pendingCount > 0 || agent.attentionReason === "permission") return "needs_input";
  const bgRunning = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  if (agent.status === "running" || agent.status === "initializing" || bgRunning > 0) return "running";
  if (agent.requiresAttention === true) return "attention";
  return "done";
}

/** Converts a Paseo daemon `listen` address (`127.0.0.1:6767`, `unix://...`, `pipe://...`) to a WebSocket target. */
export function daemonSocketTarget(listen: string): { url: string; socketPath?: string } | null {
  const trimmed = listen.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("unix://") || trimmed.startsWith("/")) {
    const socketPath = trimmed.replace(/^unix:\/\//, "");
    return { url: `ws+unix://${socketPath}:/ws`, socketPath };
  }
  if (trimmed.startsWith("pipe://") || trimmed.startsWith("\\\\.\\pipe\\")) {
    const socketPath = trimmed.replace(/^pipe:\/\//, "");
    return { url: "ws://localhost/ws", socketPath };
  }
  const stripped = trimmed.replace(/^tcp:\/\//, "");
  if (/^\d+$/.test(stripped)) return { url: `ws://127.0.0.1:${stripped}/ws` };
  const ipv6Wild = /^\[(::|0:0:0:0:0:0:0:0)\]:(\d+)$/.exec(stripped);
  if (ipv6Wild) return { url: `ws://[::1]:${ipv6Wild[2]}/ws` };
  const ipv4Wild = /^0\.0\.0\.0:(\d+)$/.exec(stripped);
  if (ipv4Wild) return { url: `ws://127.0.0.1:${ipv4Wild[1]}/ws` };
  if (/^[^/\s]+:\d+$/.test(stripped)) return { url: `ws://${stripped}/ws` };
  return null;
}

interface HostClientModule {
  DaemonClient: new (config: Record<string, unknown>) => HostDaemonClient & { connect(): Promise<void> };
}

interface HostControlModule {
  resolvePaseoHome(env: NodeJS.ProcessEnv): string;
  readDaemonInstance(home: string): Promise<{ listen?: string } | null>;
  readLocalCredentialForTarget(home: string, target: string): string | null;
}

interface HostWsModule {
  default?: new (url: string, protocols?: string | string[], options?: Record<string, unknown>) => unknown;
  WebSocket?: new (url: string, protocols?: string | string[], options?: Record<string, unknown>) => unknown;
}

/**
 * Connects a short-lived `DaemonClient` using the running host's own `@getpaseo/*` packages
 * resolved from `process.argv[1]` (the `@getpaseo/server` plugin runner).
 */
export async function connectHostDaemon(
  homeOverride?: string,
  clientId = "cid_session_manager_agents",
  connectTimeoutMs = 5_000,
): Promise<HostDaemonClient | null> {
  const entry = process.argv[1];
  if (!entry) return null;
  try {
    const hostRequire = createRequire(resolve(entry));
    const load = (id: string): Promise<unknown> => import(pathToFileURL(hostRequire.resolve(id)).href);
    const [rawClient, rawControl, rawWs] = await Promise.all(HOST_MODULES.map(load));
    const clientModule = rawClient as HostClientModule;
    const control = rawControl as HostControlModule;
    const ws = rawWs as HostWsModule;
    const home = homeOverride || process.env.PASEO_HOME?.trim() || control.resolvePaseoHome(process.env);
    const instance = await control.readDaemonInstance(home);
    const listen = instance?.listen;
    if (typeof listen !== "string" || !listen.trim()) return null;
    const target = daemonSocketTarget(listen);
    if (!target) return null;
    const WsCtor = ws.default ?? ws.WebSocket;
    if (!WsCtor) return null;
    const client = new clientModule.DaemonClient({
      url: target.url,
      clientId,
      clientType: "cli",
      localCredential: () => control.readLocalCredentialForTarget(home, listen) ?? undefined,
      connectTimeoutMs,
      webSocketFactory: (url: string, config?: { headers?: Record<string, string>; protocols?: string | string[] }) =>
        new WsCtor(url, config?.protocols, {
          headers: config?.headers,
          ...(target.socketPath ? { socketPath: target.socketPath } : {}),
        }),
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
    } catch {
      await client.close().catch(() => undefined);
      return null;
    }
    return client;
  } catch {
    return null;
  }
}

export interface RunPaseoCliOptions {
  homeOverride?: string;
  timeoutMs?: number;
  now?: () => number;
  resolveCliBin?: () => string | null;
  exec?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<CliCommandResult>;
}

function defaultResolveHostCliBin(): string | null {
  const entry = process.argv[1];
  if (!entry) return null;
  try {
    const hostRequire = createRequire(resolve(entry));
    const cliPkg = "@getpaseo/cli/bin/paseo";
    return hostRequire.resolve(cliPkg);
  } catch {
    return null;
  }
}

export async function runPaseoCli(
  args: string[],
  optionsOrHome?: string | RunPaseoCliOptions,
  timeoutMsArg = DEFAULT_CLI_TIMEOUT_MS,
): Promise<CliCommandResult> {
  const opts: RunPaseoCliOptions =
    typeof optionsOrHome === "string" || optionsOrHome === undefined
      ? { homeOverride: optionsOrHome, timeoutMs: timeoutMsArg }
      : optionsOrHome;
  const now = opts.now ?? Date.now;
  const exec = opts.exec ?? execCommand;
  const resolveBin = opts.resolveCliBin ?? defaultResolveHostCliBin;
  const budgetMs = opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  if (!Number.isFinite(budgetMs) || budgetMs < 1_000) {
    throw new BudgetTimeoutError("Insufficient budget to spawn Paseo CLI", true);
  }
  const deadlineMs = now() + budgetMs;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.homeOverride) env.PASEO_HOME = opts.homeOverride;

  const envCli = process.env.PASEO_CLI?.trim();
  if (envCli) {
    const envRemaining = deadlineMs - now();
    if (envRemaining < 1_000) {
      throw new BudgetTimeoutError("Insufficient budget to spawn Paseo CLI", true);
    }
    return exec(envCli, args, { env, timeout: envRemaining });
  }

  const binPath = resolveBin();
  if (binPath) {
    const firstTimeout = deadlineMs - now();
    if (firstTimeout < 1_000) {
      throw new BudgetTimeoutError("Insufficient budget to spawn Paseo CLI", true);
    }
    try {
      return await exec(process.execPath, [binPath, ...args], { env, timeout: firstTimeout });
    } catch (error) {
      // NEVER re-dispatch after subprocess launch (e.g. timeout or nonzero exit); fall back to PATH ONLY on pre-dispatch spawn error!
      if (!isPreDispatchSpawnError(error)) {
        throw error;
      }
      const remainingMs = deadlineMs - now();
      if (remainingMs < 1_000) {
        throw new BudgetTimeoutError("Insufficient budget for CLI PATH fallback after pre-dispatch spawn error", true);
      }
      return exec("paseo", args, { env, timeout: remainingMs });
    }
  }

  const fallbackRemaining = deadlineMs - now();
  if (fallbackRemaining < 1_000) {
    throw new BudgetTimeoutError("Insufficient budget to spawn Paseo CLI", true);
  }
  return exec("paseo", args, { env, timeout: fallbackRemaining });
}

async function fetchAllAgents(
  paseo: PaseoAgentsApiLike,
  includeBackground: boolean,
): Promise<PaseoAgentSnapshotLike[]> {
  const byId = new Map<string, PaseoAgentSnapshotLike>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex += 1) {
    const response = await paseo.agents.list({
      filter: { includeArchived: true, includeBackground },
      page: { limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of response.entries) {
      const agent = entry.agent;
      if (!agent?.id) continue;
      byId.set(agent.id, agent);
    }
    const nextCursor = response.pageInfo?.nextCursor ?? null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return [...byId.values()];
}

async function fetchSingleLiveAgent(
  daemon: HostDaemonClient | null,
  paseo: PaseoAgentsApiLike,
  agentId: string,
): Promise<PaseoAgentSnapshotLike | null> {
  if (daemon?.fetchAgent) {
    const fetched = await daemon.fetchAgent(agentId);
    return fetched?.agent ?? null;
  }
  const refreshed = await paseo.agents.ref(agentId).refresh();
  return refreshed?.agent ?? null;
}

function normalizeDeleteTargets(input: PaseoAgentsDeleteInput): PaseoAgentDeleteTarget[] {
  const seen = new Set<string>();
  const targets: PaseoAgentDeleteTarget[] = [];
  for (const target of input.targets ?? []) {
    if (!target.id || seen.has(target.id)) continue;
    seen.add(target.id);
    targets.push({ id: target.id, expectedArchivedAt: typeof target.expectedArchivedAt === "string" ? target.expectedArchivedAt.trim() : "" });
  }
  return targets;
}

export class PaseoAgentService {
  private readonly home: string;
  private readonly now: () => number;
  private readonly deleteBudgetMs: number;
  private readonly minTargetBudgetFloorMs: number;
  private readonly lookupSession?: SessionLookupFn;
  private readonly connectDaemon: (connectTimeoutMs?: number) => Promise<HostDaemonClient | null>;
  private readonly runCli: (args: string[], timeoutMs?: number) => Promise<CliCommandResult>;

  constructor(options: PaseoAgentServiceOptions = {}) {
    this.home = options.paseoHome ?? paseoHome();
    this.now = options.now ?? Date.now;
    this.minTargetBudgetFloorMs = Math.max(25, options.minTargetBudgetFloorMs ?? MIN_TARGET_BUDGET_FLOOR_MS);
    this.deleteBudgetMs = Math.max(this.minTargetBudgetFloorMs, options.deleteBudgetMs ?? DEFAULT_RPC_BUDGET_MS);
    this.lookupSession = options.lookupSession;
    this.connectDaemon = options.connectDaemon ?? ((timeoutMs) => connectHostDaemon(this.home, undefined, timeoutMs));
    this.runCli = options.runCli
      ? async (args, timeoutMs) => (await options.runCli!(args, timeoutMs)) ?? { stdout: "", stderr: "" }
      : (args, timeoutMs) => runPaseoCli(args, { homeOverride: this.home, timeoutMs, now: this.now });
  }

  private async loadProfiles(paseo: PaseoAgentsApiLike): Promise<Record<string, ProviderProfileEntry>> {
    if (paseo.config) {
      try {
        const { config } = await paseo.config.get();
        const extracted = extractProviderProfiles(config);
        if (Object.keys(extracted).length > 0) return extracted;
      } catch {
        // Fall back to reading config.json safely.
      }
    }
    return readPaseoProviderProfiles(this.home);
  }

  async list(paseo: PaseoAgentsApiLike, query: PaseoAgentsListQuery): Promise<PaseoAgentsListOutput> {
    const [snapshots, profiles] = await Promise.all([
      fetchAllAgents(paseo, query.includeBackground),
      this.loadProfiles(paseo),
    ]);

    const counts: PaseoAgentBucketCounts = {
      total: 0,
      needs_input: 0,
      running: 0,
      attention: 0,
      done: 0,
      archived: 0,
    };

    const items: PaseoAgentItem[] = [];
    for (const agent of snapshots) {
      if (!query.includeBackground && agent.background === true) continue;
      const sessionId =
        unwrapNativeSessionId(agent.persistence?.sessionId) ||
        unwrapNativeSessionId(agent.persistence?.nativeHandle) ||
        unwrapNativeSessionId(agent.runtimeInfo?.sessionId) ||
        null;
      let resolvedProvider = resolveCanonicalProvider(agent.provider, profiles);
      if (!resolvedProvider && agent.persistence?.provider) {
        resolvedProvider = resolveCanonicalProvider(agent.persistence.provider, profiles);
      }
      if (!resolvedProvider && agent.runtimeInfo?.provider) {
        resolvedProvider = resolveCanonicalProvider(agent.runtimeInfo.provider, profiles);
      }
      const matchedSession = sessionId ? this.lookupSession?.(resolvedProvider, sessionId, agent.cwd) ?? null : null;
      if (!resolvedProvider && matchedSession) resolvedProvider = matchedSession.provider;

      const bucket = derivePaseoAgentBucket(agent);
      counts.total += 1;
      counts[bucket] += 1;

      items.push({
        id: agent.id,
        workspaceId: agent.workspaceId ?? null,
        title: agent.title ?? null,
        provider: agent.provider,
        resolvedProvider,
        model: agent.model ?? agent.runtimeInfo?.model ?? null,
        cwd: agent.cwd,
        status: normalizeStatus(agent.status),
        bucket,
        requiresAttention: agent.requiresAttention === true,
        attentionReason: normalizeAttentionReason(agent.attentionReason),
        pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
        backgroundRunningCount: agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0,
        lastError: agent.lastError ?? null,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
        lastUserMessageAt: agent.lastUserMessageAt ?? null,
        archivedAt: agent.archivedAt ?? null,
        sessionId,
        sessionKey: matchedSession?.sessionKey ?? null,
        labels: agent.labels ? { ...agent.labels } : {},
        background: agent.background === true,
      });
    }

    items.sort((a, b) => {
      const rankDiff = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
      if (rankDiff !== 0) return rankDiff;
      return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
    });

    return {
      items,
      counts,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  async control(paseo: PaseoAgentsApiLike, input: PaseoAgentControlInput): Promise<PaseoAgentControlOutput> {
    const { agentId, action } = input;
    try {
      if (action === "archive") {
        await paseo.agents.ref(agentId).archive();
        return { agentId, action, ok: true, error: null };
      }

      if (action === "unarchive") {
        const handle = paseo.agents.ref(agentId);
        // Re-verify live state immediately before calling `.reload()` because Paseo 0.18.2's
        // `refresh_agent_request` is the only unarchive RPC and interrupts running turns.
        const current = (await handle.refresh())?.agent ?? null;
        if (!current) {
          return { agentId, action, ok: false, error: "Agent not found" };
        }
        if (current.id !== agentId) {
          return { agentId, action, ok: false, error: "Agent ID mismatch" };
        }
        if (!current.archivedAt) {
          return { agentId, action, ok: true, error: null };
        }
        if (isAgentRuntimeActive(current)) {
          return {
            agentId,
            action,
            ok: false,
            error: "Agent is currently active; skipped reload to avoid interrupting a running turn",
          };
        }
        const reloaded = await handle.reload();
        if (!reloaded?.agent || reloaded.agent.id !== agentId || reloaded.agent.archivedAt != null) {
          return {
            agentId,
            action,
            ok: false,
            error: "Daemon did not confirm agent unarchive",
          };
        }
        return { agentId, action, ok: true, error: null };
      }

      if (action === "stop") {
        const daemon = await this.connectDaemon();
        if (daemon) {
          try {
            await daemon.cancelAgent(agentId);
            return { agentId, action, ok: true, error: null };
          } finally {
            await daemon.close().catch(() => undefined);
          }
        }
        if (!SAFE_SEGMENT.test(agentId)) {
          return { agentId, action, ok: false, error: "Invalid agent ID" };
        }
        await this.runCli(["agent", "stop", agentId, "--json"], DEFAULT_CLI_TIMEOUT_MS);
        return { agentId, action, ok: true, error: null };
      }

      // action === "markRead"
      const daemon = await this.connectDaemon();
      if (!daemon) {
        return { agentId, action, ok: false, error: "Host daemon client unavailable" };
      }
      try {
        await daemon.clearAgentAttention([agentId]);
        return { agentId, action, ok: true, error: null };
      } finally {
        await daemon.close().catch(() => undefined);
      }
    } catch (error) {
      return { agentId, action, ok: false, error: sanitizeError(error) };
    }
  }

  /**
   * Permanently deletes ONLY verified archived Paseo agents via host daemon `deleteAgent(id)`
   * (with `paseo agent delete <id> --json` fallback). Never touches `~/.paseo/agents/<workspace>/<id>.json` directly.
   *
   * Enforces an 18 s server-side RPC deadline (deferring remaining targets with `outcome: "deferred"`,
   * `reason: "timeout_budget"` before Paseo's 30 s plugin RPC timeout), validates exact agent IDs,
   * re-verifies each target immediately before deleting, and verifies post-delete absence.
   */
  async deleteArchived(
    paseo: PaseoAgentsApiLike,
    input: PaseoAgentsDeleteInput,
  ): Promise<PaseoAgentsDeleteOutput> {
    const targets = normalizeDeleteTargets(input);
    const results: PaseoAgentDeleteResult[] = [];
    const deadlineMs = this.now() + this.deleteBudgetMs;

    const pushResult = (
      agentId: string,
      outcome: PaseoAgentDeleteOutcome,
      reason: PaseoAgentDeleteReason | null,
      error: string | null,
    ) => {
      results.push({ agentId, ok: outcome === "deleted", outcome, reason, error });
    };

    const deferRemaining = (startIndex: number) => {
      for (let idx = startIndex; idx < targets.length; idx += 1) {
        pushResult(
          targets[idx].id,
          "deferred",
          "timeout_budget",
          "Deferred to stay within host RPC timeout budget",
        );
      }
    };

    const remainingBudget = (): number => deadlineMs - this.now();

    const tryFastVerifyAbsent = async (agentId: string): Promise<boolean | null> => {
      const checkBudget = Math.min(750, remainingBudget());
      if (checkBudget < 100) return null;
      try {
        const after = await withTimeout(fetchSingleLiveAgent(null, paseo, agentId), checkBudget, "Post-delete reconcile");
        return after === null || after.id !== agentId;
      } catch {
        return null;
      }
    };

    // Connect FIRST with strictly bounded timeout so every per-target live re-check + delete shares one socket.
    const connectBudget = Math.min(5_000, Math.max(100, remainingBudget() - this.minTargetBudgetFloorMs));
    let daemon: HostDaemonClient | null = null;
    if (remainingBudget() >= this.minTargetBudgetFloorMs) {
      const connectPromise = this.connectDaemon(connectBudget);
      try {
        daemon = await withTimeout(connectPromise, connectBudget, "Daemon connect");
      } catch {
        // Close any socket that finishes connecting after the connect budget already elapsed.
        void connectPromise.then((late) => late?.close().catch(() => undefined), () => undefined);
        daemon = null;
      }
    }

    if (daemon) {
      try {
        for (let i = 0; i < targets.length; i += 1) {
          const target = targets[i];
          if (remainingBudget() < this.minTargetBudgetFloorMs) {
            deferRemaining(i);
            break;
          }
          if (!EXACT_AGENT_ID_PATTERN.test(target.id)) {
            pushResult(target.id, "skipped", "id_mismatch", "Exact agent ID required");
            continue;
          }
          if (!target.expectedArchivedAt) {
            pushResult(target.id, "skipped", "conflict", "Expected archive timestamp is required");
            continue;
          }
          let live: PaseoAgentSnapshotLike | null;
          try {
            live = await withTimeout(
              fetchSingleLiveAgent(daemon, paseo, target.id),
              remainingBudget(),
              "Pre-flight fetchAgent",
            );
          } catch (error) {
            if (error instanceof BudgetTimeoutError) {
              // Timed out BEFORE dispatching deleteAgent -> target is untouched, defer it and all remaining targets.
              deferRemaining(i);
              break;
            }
            pushResult(target.id, "failed", "failed", sanitizeError(error));
            continue;
          }
          const check = checkArchivedDeleteEligibility(target.id, live, target.expectedArchivedAt);
          if (!check.eligible) {
            pushResult(target.id, "skipped", check.reason, check.error);
            continue;
          }
          const beforeDeleteRemaining = remainingBudget();
          if (beforeDeleteRemaining < this.minTargetBudgetFloorMs) {
            deferRemaining(i);
            break;
          }
          // Reserve a small reconciliation slice when budget permits so a hung delete ack can still be verified via Paseo handle.
          const deleteCallTimeout =
            beforeDeleteRemaining > 1_200 ? beforeDeleteRemaining - 400 : beforeDeleteRemaining;
          try {
            await withTimeout(daemon.deleteAgent(target.id), deleteCallTimeout, "Daemon deleteAgent");
          } catch (error) {
            if (error instanceof BudgetTimeoutError) {
              // deleteAgent WAS dispatched; reconcile via handle if budget permits, otherwise report failed (not deferred).
              const confirmedAbsent = await tryFastVerifyAbsent(target.id);
              if (confirmedAbsent === true) {
                pushResult(target.id, "deleted", null, null);
              } else {
                pushResult(
                  target.id,
                  "failed",
                  "timeout_budget",
                  "Timed out waiting for daemon delete confirmation; agent state must be rechecked",
                );
              }
              deferRemaining(i + 1);
              break;
            }
            pushResult(target.id, "failed", "failed", sanitizeError(error));
            continue;
          }
          // Verify actual absence because Paseo 0.18.2 can still emit `agent_deleted` after caught removal errors.
          try {
            const verifyTimeout = remainingBudget();
            const after = await withTimeout(
              fetchSingleLiveAgent(daemon, paseo, target.id),
              verifyTimeout,
              "Post-delete verification",
            );
            if (after !== null && after.id === target.id) {
              pushResult(
                target.id,
                "failed",
                "failed",
                "Daemon acknowledged deletion, but the agent is still present",
              );
              continue;
            }
          } catch (error) {
            if (error instanceof BudgetTimeoutError) {
              pushResult(
                target.id,
                "failed",
                "timeout_budget",
                "Timed out verifying post-delete absence",
              );
              deferRemaining(i + 1);
              break;
            }
            pushResult(target.id, "failed", "failed", `Post-delete verification failed: ${sanitizeError(error)}`);
            continue;
          }
          pushResult(target.id, "deleted", null, null);
        }
      } finally {
        const closeBudget = Math.min(500, Math.max(0, remainingBudget()));
        if (closeBudget > 0) {
          await withTimeout(daemon.close().catch(() => undefined), closeBudget, "Daemon close").catch(() => undefined);
        } else {
          // Never overrun the RPC deadline waiting on a hung socket close.
          void daemon.close().catch(() => undefined);
        }
      }
    } else {
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        if (remainingBudget() < this.minTargetBudgetFloorMs) {
          deferRemaining(i);
          break;
        }
        if (!EXACT_AGENT_ID_PATTERN.test(target.id) || !SAFE_SEGMENT.test(target.id)) {
          pushResult(target.id, "skipped", "id_mismatch", "Exact agent ID required");
          continue;
        }
        if (!target.expectedArchivedAt) {
          pushResult(target.id, "skipped", "conflict", "Expected archive timestamp is required");
          continue;
        }
        let live: PaseoAgentSnapshotLike | null;
        try {
          live = await withTimeout(
            fetchSingleLiveAgent(null, paseo, target.id),
            remainingBudget(),
            "Pre-flight refresh",
          );
        } catch (error) {
          if (error instanceof BudgetTimeoutError) {
            deferRemaining(i);
            break;
          }
          pushResult(target.id, "failed", "failed", sanitizeError(error));
          continue;
        }
        const check = checkArchivedDeleteEligibility(target.id, live, target.expectedArchivedAt);
        if (!check.eligible) {
          pushResult(target.id, "skipped", check.reason, check.error);
          continue;
        }
        const remainingBeforeCli = remainingBudget();
        if (remainingBeforeCli < this.minTargetBudgetFloorMs) {
          deferRemaining(i);
          break;
        }
        // Strictly bound CLI subprocess timeout below remaining RPC deadline so it cannot mutate post-timeout.
        const cliTimeoutMs = Math.min(
          MAX_CLI_DELETE_TIMEOUT_MS,
          remainingBeforeCli > 1_500 ? remainingBeforeCli - 500 : remainingBeforeCli,
        );
        try {
          const cliOut = await withTimeout(
            this.runCli(["agent", "delete", target.id, "--json"], cliTimeoutMs),
            Math.max(1, remainingBudget()),
            "CLI delete",
          );
          const parsed = parseCliDeleteConfirmation(cliOut.stdout, target.id);
          if (!parsed.ok) {
            // Reconcile live state after CLI dispatch in case stdout had extra non-JSON output after a real deletion.
            const confirmedAbsent = await tryFastVerifyAbsent(target.id);
            if (confirmedAbsent === true) {
              pushResult(target.id, "deleted", null, null);
              continue;
            }
            pushResult(target.id, "failed", "failed", parsed.error);
            continue;
          }
          const after = await withTimeout(
            fetchSingleLiveAgent(null, paseo, target.id),
            Math.max(1, remainingBudget()),
            "Post-delete CLI verification",
          );
          if (after !== null && after.id === target.id) {
            pushResult(
              target.id,
              "failed",
              "failed",
              "CLI exited 0, but the agent is still present in daemon",
            );
            continue;
          }
          pushResult(target.id, "deleted", null, null);
        } catch (error) {
          if (error instanceof BudgetTimeoutError && error.preDispatch) {
            // Subprocess was never launched due to insufficient remaining budget -> defer untouched target and rest.
            deferRemaining(i);
            break;
          }
          const timedOut = isCliTimeoutError(error);
          const preDispatch = isPreDispatchSpawnError(error);
          if (!preDispatch) {
            // Subprocess may have run before failing/timing out -> reconcile live state within remaining budget.
            const confirmedAbsent = await tryFastVerifyAbsent(target.id);
            if (confirmedAbsent === true) {
              pushResult(target.id, "deleted", null, null);
              if (timedOut) {
                deferRemaining(i + 1);
                break;
              }
              continue;
            }
          }
          if (timedOut) {
            pushResult(target.id, "failed", "timeout_budget", sanitizeError(error));
            deferRemaining(i + 1);
            break;
          }
          pushResult(
            target.id,
            "failed",
            preDispatch ? "daemon_unavailable" : "failed",
            sanitizeError(error),
          );
        }
      }
    }

    let deletedCount = 0;
    let skippedCount = 0;
    let deferredCount = 0;
    let failedCount = 0;
    for (const r of results) {
      if (r.outcome === "deleted") deletedCount += 1;
      else if (r.outcome === "skipped") skippedCount += 1;
      else if (r.outcome === "deferred") deferredCount += 1;
      else failedCount += 1;
    }
    return {
      results,
      deletedCount,
      skippedCount,
      deferredCount,
      failedCount,
    };
  }
}

import { randomUUID } from "node:crypto";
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
  type PaseoAgentDeletePreviewEntry,
  type PaseoAgentDeleteReason,
  type PaseoAgentDeleteResult,
  type PaseoAgentDeleteTarget,
  type PaseoAgentItem,
  type PaseoAgentSessionCleanup,
  type PaseoAgentSessionOutcome,
  type PaseoAgentStatus,
  type PaseoAgentsDeleteInput,
  type PaseoAgentsDeleteOutput,
  type PaseoAgentsDeleteStatusOutput,
  type PaseoAgentsListOutput,
  type PaseoAgentsListQuery,
  type PaseoAgentsPreviewDeleteInput,
  type PaseoAgentsPreviewDeleteOutput,
  type PaseoAttentionReason,
} from "../shared/agents-schema";
import type { ProviderId } from "../shared/schema";
import {
  extractProviderProfiles,
  readPaseoProviderProfiles,
  resolveCanonicalProvider,
  resolveProviderProfileDir,
  unwrapNativeSessionId,
  type ProviderProfileEntry,
} from "./live";
import { paseoHome } from "./roots";
import { mapConcurrent, SAFE_SEGMENT } from "./safety";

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
const AGENT_DELETE_PHASE_BUDGET_MS = 6_000;
const POST_DELETE_VERIFY_SLICE_MS = 2_000;
const MIN_TARGET_BUDGET_FLOOR_MS = 1_500;
const MAX_CLI_DELETE_TIMEOUT_MS = 8_000;
const DEFAULT_CLI_TIMEOUT_MS = 10_000;
const MAX_DELETE_OPERATIONS = 64;
const DELETE_OPERATION_TTL_MS = 10 * 60_000;
const MAX_PREVIEW_TOKENS = 64;
const PREVIEW_TOKEN_TTL_MS = 15 * 60_000;
const PREVIEW_TOKEN_MAX_LIFETIME_MS = 30 * 60_000;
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

export interface SessionLookupResult {
  sessionKey: string;
  provider: ProviderId;
  linkedSessionCount?: number;
  linkedSubagentCount?: number;
  hasSwarm?: boolean;
}

export type SessionLookupFn = (
  provider: ProviderId | null,
  sessionId: string | null,
  cwd: string,
  providerProfile?: string | null,
  providerProfileDir?: string | null,
) => SessionLookupResult | null | Promise<SessionLookupResult | null>;

export interface DeleteSessionTreeRequest {
  provider: ProviderId;
  providerProfile?: string;
  providerProfileDir?: string;
  sessionId: string;
  cwd?: string;
  excludePaseoAgentId?: string;
  /** Exact catalog root key confirmed during preview (`null` = preview confirmed no root; `undefined` = legacy resolution). */
  expectedRootKey?: string | null;
  deadlineMs?: number;
}

export interface PreviewSessionTreeRequest {
  agentId: string;
  provider: ProviderId;
  providerProfile?: string;
  providerProfileDir?: string;
  sessionId: string;
  cwd?: string;
}

export type PreviewSessionTreesFn = (
  targets: readonly PreviewSessionTreeRequest[],
) => Promise<PaseoAgentsPreviewDeleteOutput>;

export interface DeleteSessionTreesBatchResult {
  results: PaseoAgentSessionCleanup[];
  deletedSessionsCount: number;
  blockedSessionsCount: number;
  failedSessionsCount: number;
  sessionOutcomes?: Record<string, PaseoAgentSessionOutcome>;
}

export type DeleteSessionTreeFn = (input: DeleteSessionTreeRequest) => Promise<PaseoAgentSessionCleanup>;

export type DeleteSessionTreesBatchFn = (
  targets: readonly DeleteSessionTreeRequest[],
  options?: { deadlineMs?: number; expectedSessionKeys?: readonly string[]; cleanupBatchGroupId?: string },
) => Promise<PaseoAgentSessionCleanup[] | DeleteSessionTreesBatchResult>;

export interface PaseoAgentServiceOptions {
  paseoHome?: string;
  now?: () => number;
  deleteBudgetMs?: number;
  minTargetBudgetFloorMs?: number;
  agentPhaseBudgetMs?: number;
  lookupSession?: SessionLookupFn;
  previewSessionTrees?: PreviewSessionTreesFn;
  deleteSessionTree?: DeleteSessionTreeFn;
  deleteSessionTrees?: DeleteSessionTreesBatchFn;
  connectDaemon?: (connectTimeoutMs?: number) => Promise<HostDaemonClient | null>;
  runCli?: (
    args: string[],
    timeoutMs?: number,
    beforePathRetry?: () => Promise<boolean>,
  ) => Promise<CliCommandResult | void>;
}

export class BudgetTimeoutError extends Error {
  readonly preDispatch: boolean;
  constructor(message = "Operation exceeded server RPC timeout budget", preDispatch = false) {
    super(message);
    this.name = "BudgetTimeoutError";
    this.preDispatch = preDispatch;
  }
}

export class CliRetryAbortedError extends Error {
  readonly reason: PaseoAgentDeleteReason;
  readonly outcome: "skipped" | "failed";
  constructor(reason: PaseoAgentDeleteReason, message: string, outcome: "skipped" | "failed" = "skipped") {
    super(message);
    this.name = "CliRetryAbortedError";
    this.reason = reason;
    this.outcome = outcome;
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
  /** Invoked ONLY after a pre-dispatch spawn error on the bundled bin, immediately before PATH retry. */
  beforePathRetry?: () => Promise<boolean>;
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
      const remainingBeforeRevalidate = deadlineMs - now();
      if (remainingBeforeRevalidate < 1_000) {
        throw new BudgetTimeoutError("Insufficient budget for CLI PATH fallback after pre-dispatch spawn error", true);
      }
      if (opts.beforePathRetry) {
        const allowed = await opts.beforePathRetry();
        if (!allowed) {
          throw new CliRetryAbortedError("conflict", "Agent eligibility changed before CLI PATH retry");
        }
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

function normalizeExpectedRootKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeDeleteOperationFingerprint(input: PaseoAgentsDeleteInput): string {
  const targets = normalizeDeleteTargets(input)
    .map((target) => `${target.id}\0${target.expectedArchivedAt}`)
    .sort();
  const expectedSessionKeys =
    input.expectedSessionKeys !== undefined ? [...new Set(input.expectedSessionKeys)].sort() : null;
  const expectedRootKeysByAgent =
    input.expectedRootKeysByAgent !== undefined
      ? Object.keys(input.expectedRootKeysByAgent)
          .sort()
          .map((agentId) => [agentId, normalizeExpectedRootKey(input.expectedRootKeysByAgent![agentId])] as const)
      : null;
  const previewTokens =
    input.previewTokens !== undefined
      ? [...new Set(input.previewTokens.map((token) => token.trim()).filter(Boolean))].sort()
      : null;
  const cleanupBatchGroupId =
    typeof input.cleanupBatchGroupId === "string" && input.cleanupBatchGroupId.trim().length > 0
      ? input.cleanupBatchGroupId.trim()
      : null;
  return JSON.stringify({
    targets,
    deleteSessions: input.deleteSessions === true,
    expectedSessionKeys,
    expectedRootKeysByAgent,
    previewTokens,
    cleanupBatchGroupId,
  });
}

function emptySessionCleanup(skippedReason: string | null = null): PaseoAgentSessionCleanup {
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
    resolvedSessionKey: null,
    resolvedSessionKeys: [],
  };
}

interface CapturedSessionTarget {
  resolvedProvider: ProviderId | null;
  providerProfile: string | null;
  providerProfileDir: string | null;
  sessionId: string | null;
  cwd: string;
}

type DeleteOperationEntry =
  | { status: "running"; fingerprint: string; promise: Promise<PaseoAgentsDeleteOutput>; startedAt: number }
  | { status: "completed"; fingerprint: string; result: PaseoAgentsDeleteOutput; completedAt: number };

interface StoredDeletePreview {
  createdAt: number;
  lastUsedAt: number;
  treesByRootKey: Map<string, readonly string[]>;
  expectedRootByAgent: Map<string, string | null>;
  allSessionKeys: readonly string[];
}

export class PaseoAgentService {
  private readonly home: string;
  private readonly now: () => number;
  private readonly deleteBudgetMs: number;
  private readonly minTargetBudgetFloorMs: number;
  private readonly agentPhaseBudgetMs?: number;
  private readonly lookupSession?: SessionLookupFn;
  private readonly previewSessionTrees?: PreviewSessionTreesFn;
  private readonly deleteSessionTree?: DeleteSessionTreeFn;
  private readonly deleteSessionTrees?: DeleteSessionTreesBatchFn;
  private readonly connectDaemon: (connectTimeoutMs?: number) => Promise<HostDaemonClient | null>;
  private readonly runCli: (
    args: string[],
    timeoutMs?: number,
    beforePathRetry?: () => Promise<boolean>,
  ) => Promise<CliCommandResult>;
  private readonly deleteOperations = new Map<string, DeleteOperationEntry>();
  private readonly activeAnonymousOps = new Set<symbol>();
  private readonly previewTokens = new Map<string, StoredDeletePreview>();

  constructor(options: PaseoAgentServiceOptions = {}) {
    this.home = options.paseoHome ?? paseoHome();
    this.now = options.now ?? Date.now;
    this.minTargetBudgetFloorMs = Math.max(25, options.minTargetBudgetFloorMs ?? MIN_TARGET_BUDGET_FLOOR_MS);
    this.deleteBudgetMs = Math.max(this.minTargetBudgetFloorMs, options.deleteBudgetMs ?? DEFAULT_RPC_BUDGET_MS);
    this.agentPhaseBudgetMs =
      options.agentPhaseBudgetMs !== undefined
        ? Math.max(this.minTargetBudgetFloorMs, options.agentPhaseBudgetMs)
        : undefined;
    this.lookupSession = options.lookupSession;
    this.previewSessionTrees = options.previewSessionTrees;
    this.deleteSessionTree = options.deleteSessionTree;
    this.deleteSessionTrees = options.deleteSessionTrees;
    this.connectDaemon = options.connectDaemon ?? ((timeoutMs) => connectHostDaemon(this.home, undefined, timeoutMs));
    this.runCli = options.runCli
      ? async (args, timeoutMs, beforePathRetry) =>
          (await options.runCli!(args, timeoutMs, beforePathRetry)) ?? { stdout: "", stderr: "" }
      : (args, timeoutMs, beforePathRetry) =>
          runPaseoCli(args, { homeOverride: this.home, timeoutMs, now: this.now, beforePathRetry });
  }

  private async resolveSnapshotSessionTarget(
    agent: PaseoAgentSnapshotLike,
    profiles: Readonly<Record<string, ProviderProfileEntry>>,
  ): Promise<CapturedSessionTarget> {
    const sessionId =
      unwrapNativeSessionId(agent.persistence?.sessionId) ||
      unwrapNativeSessionId(agent.persistence?.nativeHandle) ||
      unwrapNativeSessionId(agent.runtimeInfo?.sessionId) ||
      null;
    const providerProfile =
      (typeof agent.provider === "string" && agent.provider.trim()) ||
      (typeof agent.persistence?.provider === "string" && agent.persistence.provider.trim()) ||
      (typeof agent.runtimeInfo?.provider === "string" && agent.runtimeInfo.provider.trim()) ||
      null;
    let resolvedProvider = resolveCanonicalProvider(agent.provider, profiles);
    if (!resolvedProvider && agent.persistence?.provider) {
      resolvedProvider = resolveCanonicalProvider(agent.persistence.provider, profiles);
    }
    if (!resolvedProvider && agent.runtimeInfo?.provider) {
      resolvedProvider = resolveCanonicalProvider(agent.runtimeInfo.provider, profiles);
    }
    let providerProfileDir = resolveProviderProfileDir(providerProfile, resolvedProvider, profiles);
    if (!resolvedProvider && sessionId) {
      const matched = await this.lookupSession?.(null, sessionId, agent.cwd, providerProfile, providerProfileDir);
      resolvedProvider = matched?.provider ?? null;
      if (resolvedProvider && !providerProfileDir) {
        providerProfileDir = resolveProviderProfileDir(providerProfile, resolvedProvider, profiles);
      }
    }
    return { resolvedProvider, providerProfile, providerProfileDir, sessionId, cwd: agent.cwd };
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

    const visibleSnapshots = snapshots.filter((agent) => query.includeBackground || agent.background !== true);
    const items: PaseoAgentItem[] = await mapConcurrent(visibleSnapshots, 16, async (agent) => {
      const sessionId =
        unwrapNativeSessionId(agent.persistence?.sessionId) ||
        unwrapNativeSessionId(agent.persistence?.nativeHandle) ||
        unwrapNativeSessionId(agent.runtimeInfo?.sessionId) ||
        null;
      const providerProfile =
        (typeof agent.provider === "string" && agent.provider.trim()) ||
        (typeof agent.persistence?.provider === "string" && agent.persistence.provider.trim()) ||
        (typeof agent.runtimeInfo?.provider === "string" && agent.runtimeInfo.provider.trim()) ||
        null;
      let resolvedProvider = resolveCanonicalProvider(agent.provider, profiles);
      if (!resolvedProvider && agent.persistence?.provider) {
        resolvedProvider = resolveCanonicalProvider(agent.persistence.provider, profiles);
      }
      if (!resolvedProvider && agent.runtimeInfo?.provider) {
        resolvedProvider = resolveCanonicalProvider(agent.runtimeInfo.provider, profiles);
      }
      const providerProfileDir = resolveProviderProfileDir(providerProfile, resolvedProvider, profiles);
      const matchedSession = sessionId
        ? (await this.lookupSession?.(resolvedProvider, sessionId, agent.cwd, providerProfile, providerProfileDir)) ?? null
        : null;
      if (!resolvedProvider && matchedSession) resolvedProvider = matchedSession.provider;

      const bucket = derivePaseoAgentBucket(agent);
      counts.total += 1;
      counts[bucket] += 1;

      return {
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
        linkedSessionCount: matchedSession ? (matchedSession.linkedSessionCount ?? 1) : 0,
        linkedSubagentCount: matchedSession?.linkedSubagentCount ?? 0,
        hasSwarm: matchedSession?.hasSwarm ?? false,
        labels: agent.labels ? { ...agent.labels } : {},
        background: agent.background === true,
      };
    });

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

  private prunePreviewTokens(): void {
    const currentNow = this.now();
    for (const [token, entry] of this.previewTokens) {
      if (
        currentNow - entry.lastUsedAt > PREVIEW_TOKEN_TTL_MS ||
        currentNow - entry.createdAt > PREVIEW_TOKEN_MAX_LIFETIME_MS
      ) {
        this.previewTokens.delete(token);
      }
    }
    while (this.previewTokens.size > MAX_PREVIEW_TOKENS) {
      const oldest = this.previewTokens.keys().next().value;
      if (oldest === undefined) break;
      this.previewTokens.delete(oldest);
    }
  }

  private storePreviewToken(
    uniqueAgentIds: readonly string[],
    byAgent: Readonly<Record<string, PaseoAgentDeletePreviewEntry>>,
    treesByRootKey: Readonly<Record<string, readonly string[]>>,
    allSessionKeys: readonly string[],
  ): string {
    this.prunePreviewTokens();
    while (this.previewTokens.size >= MAX_PREVIEW_TOKENS) {
      const oldest = this.previewTokens.keys().next().value;
      if (oldest === undefined) break;
      this.previewTokens.delete(oldest);
    }
    const expectedRootByAgent = new Map<string, string | null>();
    for (const agentId of uniqueAgentIds) {
      const entry = Object.prototype.hasOwnProperty.call(byAgent, agentId) ? byAgent[agentId] : undefined;
      expectedRootByAgent.set(agentId, normalizeExpectedRootKey(entry?.rootSessionKey));
    }
    const treesMap = new Map<string, readonly string[]>();
    for (const rootKey of Object.keys(treesByRootKey)) {
      treesMap.set(rootKey, [...treesByRootKey[rootKey]]);
    }
    const currentNow = this.now();
    const token = `sm-preview-${randomUUID()}`;
    this.previewTokens.set(token, {
      createdAt: currentNow,
      lastUsedAt: currentNow,
      treesByRootKey: treesMap,
      expectedRootByAgent,
      allSessionKeys: [...allSessionKeys],
    });
    return token;
  }

  private resolvePreviewTokens(tokens: readonly string[]): {
    treesByRootKey: Map<string, readonly string[]>;
    expectedRootByAgent: Map<string, string | null>;
    missingToken: boolean;
  } {
    this.prunePreviewTokens();
    const currentNow = this.now();
    const treesByRootKey = new Map<string, readonly string[]>();
    const expectedRootByAgent = new Map<string, string | null>();
    for (const raw of tokens) {
      const token = raw.trim();
      const stored = token ? this.previewTokens.get(token) : undefined;
      if (!stored) {
        return { treesByRootKey, expectedRootByAgent, missingToken: true };
      }
      // Sliding TTL refresh + LRU recency bump on valid chunk use (capped by PREVIEW_TOKEN_MAX_LIFETIME_MS).
      stored.lastUsedAt = currentNow;
      this.previewTokens.delete(token);
      this.previewTokens.set(token, stored);
      for (const [rootKey, keys] of stored.treesByRootKey) {
        treesByRootKey.set(rootKey, keys);
      }
      for (const [agentId, rootKey] of stored.expectedRootByAgent) {
        expectedRootByAgent.set(agentId, rootKey);
      }
    }
    return { treesByRootKey, expectedRootByAgent, missingToken: false };
  }

  /**
   * Computes a fresh, server-deduplicated native session deletion preview plan for the selected
   * archived Paseo agents (`paseoAgentsPreviewDeleteRpc`), storing the plan behind an opaque
   * `previewToken` and returning deduplicated `treesByRootKey` + exact unique counts.
   */
  async previewDeleteArchived(
    paseo: PaseoAgentsApiLike,
    input: PaseoAgentsPreviewDeleteInput,
  ): Promise<PaseoAgentsPreviewDeleteOutput> {
    const uniqueAgentIds = [...new Set((input.agentIds ?? []).map((id) => id.trim()).filter(Boolean))].slice(0, 500);
    if (uniqueAgentIds.length === 0) {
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

    // Do NOT swallow daemon/refresh failures here: propagate errors so callers show a retry state
    // instead of displaying fake zero linked-session counts. Missing agents return `null` normally.
    const [profiles, snapshots] = await Promise.all([
      this.loadProfiles(paseo),
      mapConcurrent(uniqueAgentIds, 16, (agentId) => fetchSingleLiveAgent(null, paseo, agentId)),
    ]);

    const byAgent: Record<string, PaseoAgentDeletePreviewEntry> = {};
    const previewRequests: PreviewSessionTreeRequest[] = [];

    for (let i = 0; i < uniqueAgentIds.length; i += 1) {
      const agentId = uniqueAgentIds[i];
      const snapshot = snapshots[i];
      const zeroEntry: PaseoAgentDeletePreviewEntry = {
        linkedSessionCount: 0,
        linkedSubagentCount: 0,
        hasSwarm: false,
        ambiguousRoot: false,
        rootSessionKey: null,
      };
      if (!snapshot || snapshot.id !== agentId || !snapshot.archivedAt) {
        byAgent[agentId] = zeroEntry;
        continue;
      }
      const captured = await this.resolveSnapshotSessionTarget(snapshot, profiles);
      if (!captured.resolvedProvider || !captured.sessionId || !SAFE_SEGMENT.test(captured.sessionId)) {
        byAgent[agentId] = zeroEntry;
        continue;
      }
      byAgent[agentId] = zeroEntry;
      previewRequests.push({
        agentId,
        provider: captured.resolvedProvider,
        ...(captured.providerProfile ? { providerProfile: captured.providerProfile } : {}),
        ...(captured.providerProfileDir ? { providerProfileDir: captured.providerProfileDir } : {}),
        sessionId: captured.sessionId,
        cwd: captured.cwd,
      });
    }

    if (previewRequests.length === 0) {
      const previewToken = this.storePreviewToken(uniqueAgentIds, byAgent, {}, []);
      return {
        uniqueSessionsCount: 0,
        uniqueSubagentCount: 0,
        swarmCount: 0,
        sessionKeys: [],
        rootSessionKeys: [],
        subagentSessionKeys: [],
        swarmIds: [],
        treesByRootKey: {},
        previewToken,
        byAgent,
      };
    }

    if (this.previewSessionTrees) {
      const plan = await this.previewSessionTrees(previewRequests);
      const mergedByAgent = { ...byAgent, ...plan.byAgent };
      const treesByRootKey = plan.treesByRootKey ?? {};
      const previewToken = this.storePreviewToken(uniqueAgentIds, mergedByAgent, treesByRootKey, plan.sessionKeys);
      return {
        uniqueSessionsCount: plan.uniqueSessionsCount,
        uniqueSubagentCount: plan.uniqueSubagentCount,
        swarmCount: plan.swarmCount,
        sessionKeys: plan.sessionKeys,
        rootSessionKeys: plan.rootSessionKeys ?? [],
        subagentSessionKeys: plan.subagentSessionKeys ?? [],
        swarmIds: plan.swarmIds ?? [],
        treesByRootKey,
        previewToken,
        byAgent: mergedByAgent,
      };
    }

    // Fallback when only `lookupSession` is wired (e.g. legacy unit tests).
    const seenKeys = new Set<string>();
    const seenSwarmIds = new Set<string>();
    const treesByRootKey: Record<string, string[]> = {};
    let uniqueSessionsCount = 0;
    let uniqueSubagentCount = 0;
    let swarmCount = 0;
    for (const req of previewRequests) {
      const matched = await this.lookupSession?.(
        req.provider,
        req.sessionId,
        req.cwd ?? "",
        req.providerProfile,
        req.providerProfileDir,
      );
      if (!matched) continue;
      const linkedSessionCount = matched.linkedSessionCount ?? 1;
      const linkedSubagentCount = matched.linkedSubagentCount ?? Math.max(0, linkedSessionCount - 1);
      const hasSwarm = matched.hasSwarm ?? false;
      byAgent[req.agentId] = {
        linkedSessionCount,
        linkedSubagentCount,
        hasSwarm,
        ambiguousRoot: false,
        rootSessionKey: matched.sessionKey,
      };
      if (!seenKeys.has(matched.sessionKey)) {
        seenKeys.add(matched.sessionKey);
        treesByRootKey[matched.sessionKey] = [matched.sessionKey];
        uniqueSessionsCount += linkedSessionCount;
        uniqueSubagentCount += linkedSubagentCount;
        if (hasSwarm) {
          swarmCount += 1;
          seenSwarmIds.add(matched.sessionKey);
        }
      }
    }
    const sortedKeys = [...seenKeys].sort();
    const previewToken = this.storePreviewToken(uniqueAgentIds, byAgent, treesByRootKey, sortedKeys);
    return {
      uniqueSessionsCount,
      uniqueSubagentCount,
      swarmCount,
      sessionKeys: sortedKeys,
      rootSessionKeys: sortedKeys,
      subagentSessionKeys: [],
      swarmIds: [...seenSwarmIds].sort(),
      treesByRootKey,
      previewToken,
      byAgent,
    };
  }

  private activeOperationCount(): number {
    return this.deleteOperations.size + this.activeAnonymousOps.size;
  }

  private pruneDeleteOperations(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.deleteOperations) {
      if (entry.status === "completed" && currentNow - entry.completedAt > DELETE_OPERATION_TTL_MS) {
        this.deleteOperations.delete(key);
      }
    }
    if (this.activeOperationCount() <= MAX_DELETE_OPERATIONS) return;
    // Evict oldest completed operations first; retain running entries until they settle.
    for (const [key, entry] of this.deleteOperations) {
      if (this.activeOperationCount() <= MAX_DELETE_OPERATIONS) break;
      if (entry.status === "completed") {
        this.deleteOperations.delete(key);
      }
    }
  }

  private reserveOperationCapacity(): void {
    this.pruneDeleteOperations();
    if (this.activeOperationCount() < MAX_DELETE_OPERATIONS) return;
    // Evict oldest completed entries first; if all 64 slots are actively running, reject cleanly!
    for (const [key, entry] of this.deleteOperations) {
      if (this.activeOperationCount() < MAX_DELETE_OPERATIONS) break;
      if (entry.status === "completed") {
        this.deleteOperations.delete(key);
      }
    }
    if (this.activeOperationCount() >= MAX_DELETE_OPERATIONS) {
      throw new Error("Too many concurrent delete operations in progress; please retry shortly");
    }
  }

  /**
   * Returns durable recovery status (`"running" | "completed" | "not_found"`) for a prior
   * `deleteArchived` invocation keyed by client-supplied `operationId`.
   */
  getDeleteOperationStatus(operationId: string): PaseoAgentsDeleteStatusOutput {
    this.pruneDeleteOperations();
    const key = operationId.trim();
    if (!key) {
      return { operationId, status: "not_found" };
    }
    const entry = this.deleteOperations.get(key);
    if (!entry) {
      return { operationId: key, status: "not_found" };
    }
    if (entry.status === "running") {
      return { operationId: key, status: "running" };
    }
    return { operationId: key, status: "completed", result: entry.result };
  }

  /**
   * Permanently deletes ONLY verified archived Paseo agents via host daemon `deleteAgent(id)`
   * (with `paseo agent delete <id> --json` fallback). Never touches `~/.paseo/agents/<workspace>/<id>.json` directly.
   *
   * Enforces an explicit 6 s agent-phase cutoff (deferring remaining archived targets cleanly) and
   * a strict 18 s total cleanup admission cutoff (leaving 12 s headroom inside Paseo's 30 s RPC timeout),
   * routes both named `operationId` and anonymous delete calls through the exact same 64-op active
   * capacity cap (using private Symbol tokens for anonymous slots), re-verifies each target immediately
   * before dispatch with zero intervening async I/O, and verifies post-delete absence within a bounded slice.
   */
  async deleteArchived(
    paseo: PaseoAgentsApiLike,
    input: PaseoAgentsDeleteInput,
  ): Promise<PaseoAgentsDeleteOutput> {
    const operationId =
      typeof input.operationId === "string" && input.operationId.trim().length > 0
        ? input.operationId.trim()
        : undefined;
    if (!operationId) {
      // Route ID-less delete requests through the exact same 64-op concurrent capacity cap using
      // private Symbol tokens so anonymous slots never collide with public IDs like `"__anon_1"`,
      // and release the ephemeral slot immediately on settlement.
      this.reserveOperationCapacity();
      const token = Symbol("anon-delete-op");
      this.activeAnonymousOps.add(token);
      return this.executeDeleteArchived(paseo, input, undefined).finally(() => {
        this.activeAnonymousOps.delete(token);
      });
    }
    const fingerprint = computeDeleteOperationFingerprint(input);
    this.pruneDeleteOperations();
    const existing = this.deleteOperations.get(operationId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(`Operation ID "${operationId}" is already bound to a different delete request`);
      }
      return existing.status === "running" ? existing.promise : existing.result;
    }
    this.reserveOperationCapacity();
    const tracked = this.executeDeleteArchived(paseo, input, operationId).then(
      (result) => {
        this.deleteOperations.set(operationId, {
          status: "completed",
          fingerprint,
          result,
          completedAt: this.now(),
        });
        this.pruneDeleteOperations();
        return result;
      },
      (error) => {
        this.deleteOperations.delete(operationId);
        throw error;
      },
    );
    this.deleteOperations.set(operationId, {
      status: "running",
      fingerprint,
      promise: tracked,
      startedAt: this.now(),
    });
    return tracked;
  }

  private async executeDeleteArchived(
    paseo: PaseoAgentsApiLike,
    input: PaseoAgentsDeleteInput,
    operationId: string | undefined,
  ): Promise<PaseoAgentsDeleteOutput> {
    const targets = normalizeDeleteTargets(input);
    const results: PaseoAgentDeleteResult[] = [];
    const startMs = this.now();
    const deadlineMs = startMs + this.deleteBudgetMs;
    const shouldDeleteSessions = input.deleteSessions === true && Boolean(this.deleteSessionTrees || this.deleteSessionTree);
    // Explicit separate agent-phase cutoff (`startedAt + 6_000` in production) stops admitting more
    // Paseo agent deletes so already-deleted agents retain dedicated cleanup headroom strictly inside
    // `deadlineMs` (`startedAt + 18_000`, leaving 12 s headroom below Paseo's 30 s RPC timeout).
    const agentPhaseDeadlineMs = !shouldDeleteSessions
      ? deadlineMs
      : this.agentPhaseBudgetMs !== undefined
        ? startMs + Math.min(this.deleteBudgetMs, this.agentPhaseBudgetMs)
        : this.deleteBudgetMs > AGENT_DELETE_PHASE_BUDGET_MS
          ? startMs + AGENT_DELETE_PHASE_BUDGET_MS
          : deadlineMs;
    const cleanupBatchGroupId =
      typeof input.cleanupBatchGroupId === "string" && input.cleanupBatchGroupId.trim().length > 0
        ? input.cleanupBatchGroupId.trim()
        : undefined;

    // Resolve server-side `previewTokens` BEFORE touching daemon `deleteAgent` so expired/missing
    // preview tokens or uncovered targets fail closed with ZERO agents deleted!
    const normalizedPreviewTokens =
      input.previewTokens !== undefined
        ? [...new Set(input.previewTokens.map((token) => token.trim()).filter(Boolean))]
        : [];
    let resolvedPreview: {
      treesByRootKey: Map<string, readonly string[]>;
      expectedRootByAgent: Map<string, string | null>;
    } | null = null;
    const hasExplicitRootFor = (agentId: string): boolean =>
      Boolean(input.expectedRootKeysByAgent && Object.prototype.hasOwnProperty.call(input.expectedRootKeysByAgent, agentId));
    if (shouldDeleteSessions) {
      if (normalizedPreviewTokens.length > 0) {
        const tokenLookup = this.resolvePreviewTokens(normalizedPreviewTokens);
        if (tokenLookup.missingToken) {
          if (input.expectedSessionKeys === undefined || !targets.every((target) => hasExplicitRootFor(target.id))) {
            throw new Error("Delete preview expired; please reopen the delete dialog to refresh");
          }
        } else {
          resolvedPreview = {
            treesByRootKey: tokenLookup.treesByRootKey,
            expectedRootByAgent: tokenLookup.expectedRootByAgent,
          };
          for (const target of targets) {
            const coveredByToken = resolvedPreview.expectedRootByAgent.has(target.id);
            const coveredByExplicitFallback = input.expectedSessionKeys !== undefined && hasExplicitRootFor(target.id);
            if (!coveredByToken && !coveredByExplicitFallback) {
              throw new Error("Delete preview expired; please reopen the delete dialog to refresh");
            }
          }
        }
      } else {
        // Require complete explicit fallback coverage (`expectedSessionKeys` + per-agent
        // `expectedRootKeysByAgent` for every target) whenever `previewTokens` is omitted or empty!
        if (input.expectedSessionKeys === undefined || !targets.every((target) => hasExplicitRootFor(target.id))) {
          throw new Error("Delete preview expired; please reopen the delete dialog to refresh");
        }
      }
    }

    interface PendingSessionCleanup {
      resultIndex: number;
      agentId: string;
      request: DeleteSessionTreeRequest;
    }
    const pendingSessionCleanups: PendingSessionCleanup[] = [];

    const pushResult = (
      agentId: string,
      outcome: PaseoAgentDeleteOutcome,
      reason: PaseoAgentDeleteReason | null,
      error: string | null,
      sessionCleanup: PaseoAgentSessionCleanup | null = null,
    ): number => {
      const index = results.length;
      results.push({ agentId, ok: outcome === "deleted", outcome, reason, error, sessionCleanup });
      return index;
    };

    const recordDeletedWithCleanup = (agentId: string, captured: CapturedSessionTarget | null) => {
      if (!shouldDeleteSessions || !captured?.sessionId) {
        pushResult(agentId, "deleted", null, null, null);
        return;
      }
      if (!SAFE_SEGMENT.test(captured.sessionId)) {
        pushResult(agentId, "deleted", null, null, emptySessionCleanup("invalid_session_id"));
        return;
      }
      if (!captured.resolvedProvider) {
        pushResult(agentId, "deleted", null, null, null);
        return;
      }
      const hasExplicitExpectedRoot = Boolean(
        input.expectedRootKeysByAgent && Object.prototype.hasOwnProperty.call(input.expectedRootKeysByAgent, agentId),
      );
      const hasTokenExpectedRoot = Boolean(!hasExplicitExpectedRoot && resolvedPreview?.expectedRootByAgent.has(agentId));
      const hasExpectedRoot = hasExplicitExpectedRoot || hasTokenExpectedRoot;
      const expectedRootKey = hasExplicitExpectedRoot
        ? normalizeExpectedRootKey(input.expectedRootKeysByAgent![agentId])
        : hasTokenExpectedRoot
          ? resolvedPreview!.expectedRootByAgent.get(agentId) ?? null
          : undefined;
      const resultIndex = pushResult(agentId, "deleted", null, null, null);
      pendingSessionCleanups.push({
        resultIndex,
        agentId,
        request: {
          provider: captured.resolvedProvider,
          ...(captured.providerProfile ? { providerProfile: captured.providerProfile } : {}),
          ...(captured.providerProfileDir ? { providerProfileDir: captured.providerProfileDir } : {}),
          sessionId: captured.sessionId,
          cwd: captured.cwd,
          excludePaseoAgentId: agentId,
          ...(hasExpectedRoot ? { expectedRootKey } : {}),
          deadlineMs,
        },
      });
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
    const agentRemaining = (): number => agentPhaseDeadlineMs - this.now();

    let profilesLoaded = false;
    let cachedProfiles: Record<string, ProviderProfileEntry> = {};
    const captureSessionTarget = async (
      live: PaseoAgentSnapshotLike,
    ): Promise<CapturedSessionTarget | null> => {
      if (!shouldDeleteSessions) return null;
      const direct = await this.resolveSnapshotSessionTarget(live, cachedProfiles);
      if (!direct.sessionId) return direct;
      if (profilesLoaded) return direct;
      // Load profiles whenever provider is unresolved OR a custom provider profile may define a custom data root.
      const needsProfiles =
        !direct.resolvedProvider ||
        (direct.providerProfile !== null && direct.providerProfile.toLowerCase() !== direct.resolvedProvider);
      if (!needsProfiles) return direct;
      profilesLoaded = true;
      const profileBudget = Math.min(1_000, Math.max(0, agentRemaining()));
      if (profileBudget > 0) {
        try {
          cachedProfiles = await withTimeout(this.loadProfiles(paseo), profileBudget, "Load provider profiles");
        } catch {
          cachedProfiles = {};
        }
      }
      return this.resolveSnapshotSessionTarget(live, cachedProfiles);
    };

    interface BatchCleanupSummary {
      deletedSessionsCount: number;
      blockedSessionsCount: number;
      failedSessionsCount: number;
      sessionOutcomes?: Record<string, PaseoAgentSessionOutcome>;
    }

    const runBatchedSessionCleanups = async (): Promise<BatchCleanupSummary | null> => {
      if (!shouldDeleteSessions || pendingSessionCleanups.length === 0) return null;
      const cleanupBudgetMs = deadlineMs - this.now();
      if (cleanupBudgetMs <= 0) {
        for (const pending of pendingSessionCleanups) {
          results[pending.resultIndex].sessionCleanup = emptySessionCleanup("timeout_budget");
        }
        return null;
      }
      for (const pending of pendingSessionCleanups) {
        pending.request.deadlineMs = deadlineMs;
      }

      if (this.deleteSessionTrees) {
        const requests = pendingSessionCleanups.map((p) => p.request);
        let batchExpectedSessionKeys: readonly string[] | undefined = input.expectedSessionKeys;
        if (batchExpectedSessionKeys === undefined && resolvedPreview) {
          const chunkKeys = new Set<string>();
          const seenRoots = new Set<string>();
          for (const pending of pendingSessionCleanups) {
            const rootKey = pending.request.expectedRootKey;
            if (typeof rootKey !== "string" || !rootKey || seenRoots.has(rootKey)) continue;
            seenRoots.add(rootKey);
            const treeKeys = resolvedPreview.treesByRootKey.get(rootKey);
            if (treeKeys) {
              for (const k of treeKeys) chunkKeys.add(k);
            } else {
              chunkKeys.add(rootKey);
            }
          }
          batchExpectedSessionKeys = [...chunkKeys].sort();
        }
        try {
          // Await `deleteSessionTrees` to completion without an outer Promise.race so already-admitted
          // Trash moves always finish reconciliation and return truthful `deletedCount` & `trashedAny`,
          // while `deadlineMs` (`startedAt + 18_000`) stops pre-acquire mutex waits and unstarted
          // sessions right before file #0 rename.
          const batchOut = await this.deleteSessionTrees(requests, {
            deadlineMs,
            ...(batchExpectedSessionKeys !== undefined ? { expectedSessionKeys: batchExpectedSessionKeys } : {}),
            ...(cleanupBatchGroupId !== undefined ? { cleanupBatchGroupId } : {}),
          });
          const cleanups = Array.isArray(batchOut) ? batchOut : batchOut.results;
          for (let idx = 0; idx < pendingSessionCleanups.length; idx += 1) {
            const pending = pendingSessionCleanups[idx];
            results[pending.resultIndex].sessionCleanup = cleanups[idx] ?? emptySessionCleanup("not_found");
          }
          if (!Array.isArray(batchOut)) {
            return {
              deletedSessionsCount: batchOut.deletedSessionsCount,
              blockedSessionsCount: batchOut.blockedSessionsCount,
              failedSessionsCount: batchOut.failedSessionsCount,
              ...(batchOut.sessionOutcomes ? { sessionOutcomes: batchOut.sessionOutcomes } : {}),
            };
          }
          return null;
        } catch (error) {
          const fallback: PaseoAgentSessionCleanup =
            error instanceof BudgetTimeoutError
              ? emptySessionCleanup("timeout_budget")
              : { ...emptySessionCleanup(sanitizeError(error)), failedCount: 1 };
          for (const pending of pendingSessionCleanups) {
            if (!results[pending.resultIndex].sessionCleanup) {
              results[pending.resultIndex].sessionCleanup = { ...fallback };
            }
          }
          return null;
        }
      }

      if (!this.deleteSessionTree) return null;
      for (const pending of pendingSessionCleanups) {
        const itemBudget = deadlineMs - this.now();
        if (itemBudget <= 0) {
          results[pending.resultIndex].sessionCleanup = emptySessionCleanup("timeout_budget");
          continue;
        }
        try {
          results[pending.resultIndex].sessionCleanup = await this.deleteSessionTree(pending.request);
        } catch (error) {
          results[pending.resultIndex].sessionCleanup =
            error instanceof BudgetTimeoutError
              ? emptySessionCleanup("timeout_budget")
              : { ...emptySessionCleanup(sanitizeError(error)), failedCount: 1 };
        }
      }
      return null;
    };

    const tryFastVerifyAbsent = async (agentId: string): Promise<boolean | null> => {
      const checkBudget = Math.min(750, Math.max(0, Math.min(remainingBudget(), Math.max(250, agentRemaining()))));
      if (checkBudget < 100) return null;
      try {
        const after = await withTimeout(fetchSingleLiveAgent(null, paseo, agentId), checkBudget, "Post-delete reconcile");
        return after === null || after.id !== agentId;
      } catch {
        return null;
      }
    };

    // Connect FIRST with strictly bounded timeout so every per-target live re-check + delete shares one socket.
    const connectBudget = Math.min(5_000, Math.max(100, agentRemaining() - this.minTargetBudgetFloorMs));
    let daemon: HostDaemonClient | null = null;
    if (agentRemaining() >= this.minTargetBudgetFloorMs) {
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
          if (agentRemaining() < this.minTargetBudgetFloorMs) {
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
              agentRemaining(),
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
          if (!check.eligible || !live) {
            pushResult(
              target.id,
              "skipped",
              check.eligible ? "not_found" : check.reason,
              check.eligible ? "Agent not found" : check.error,
            );
            continue;
          }
          // Capture native session coordinates (all async profile config/catalog I/O) BEFORE the final
          // live archived snapshot check so ZERO async I/O runs between final eligibility check and dispatch!
          let capturedSession: CapturedSessionTarget | null = null;
          if (shouldDeleteSessions) {
            if (agentRemaining() < this.minTargetBudgetFloorMs) {
              deferRemaining(i);
              break;
            }
            try {
              capturedSession = await withTimeout(
                captureSessionTarget(live),
                Math.max(1, agentRemaining()),
                "Capture session target",
              );
            } catch (error) {
              if (error instanceof BudgetTimeoutError) {
                deferRemaining(i);
                break;
              }
              pushResult(target.id, "failed", "failed", sanitizeError(error));
              continue;
            }
            if (agentRemaining() < this.minTargetBudgetFloorMs) {
              deferRemaining(i);
              break;
            }
            let finalLive: PaseoAgentSnapshotLike | null;
            try {
              finalLive = await withTimeout(
                fetchSingleLiveAgent(daemon, paseo, target.id),
                agentRemaining(),
                "Final pre-delete fetchAgent",
              );
            } catch (error) {
              if (error instanceof BudgetTimeoutError) {
                deferRemaining(i);
                break;
              }
              pushResult(target.id, "failed", "failed", sanitizeError(error));
              continue;
            }
            const finalCheck = checkArchivedDeleteEligibility(target.id, finalLive, target.expectedArchivedAt);
            if (!finalCheck.eligible || !finalLive) {
              pushResult(
                target.id,
                "skipped",
                finalCheck.eligible ? "not_found" : finalCheck.reason,
                finalCheck.eligible ? "Agent not found" : finalCheck.error,
              );
              continue;
            }
          }
          const beforeDeleteRemaining = agentRemaining();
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
                recordDeletedWithCleanup(target.id, capturedSession);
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
          // Bound verification strictly to a short agent-phase slice (`<= 2 s`) so a hung `fetchAgent`
          // NEVER consumes the dedicated native session-cleanup budget reserved for already-deleted agents.
          try {
            const verifyTimeout = Math.min(POST_DELETE_VERIFY_SLICE_MS, remainingBudget(), Math.max(250, agentRemaining()));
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
          recordDeletedWithCleanup(target.id, capturedSession);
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
        if (agentRemaining() < this.minTargetBudgetFloorMs) {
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
            agentRemaining(),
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
        if (!check.eligible || !live) {
          pushResult(
            target.id,
            "skipped",
            check.eligible ? "not_found" : check.reason,
            check.eligible ? "Agent not found" : check.error,
          );
          continue;
        }
        let capturedSession: CapturedSessionTarget | null = null;
        if (shouldDeleteSessions) {
          if (agentRemaining() < this.minTargetBudgetFloorMs) {
            deferRemaining(i);
            break;
          }
          try {
            capturedSession = await withTimeout(
              captureSessionTarget(live),
              Math.max(1, agentRemaining()),
              "Capture session target",
            );
          } catch (error) {
            if (error instanceof BudgetTimeoutError) {
              deferRemaining(i);
              break;
            }
            pushResult(target.id, "failed", "failed", sanitizeError(error));
            continue;
          }
          if (agentRemaining() < this.minTargetBudgetFloorMs) {
            deferRemaining(i);
            break;
          }
          let finalLive: PaseoAgentSnapshotLike | null;
          try {
            finalLive = await withTimeout(
              fetchSingleLiveAgent(null, paseo, target.id),
              agentRemaining(),
              "Final pre-delete refresh",
            );
          } catch (error) {
            if (error instanceof BudgetTimeoutError) {
              deferRemaining(i);
              break;
            }
            pushResult(target.id, "failed", "failed", sanitizeError(error));
            continue;
          }
          const finalCheck = checkArchivedDeleteEligibility(target.id, finalLive, target.expectedArchivedAt);
          if (!finalCheck.eligible || !finalLive) {
            pushResult(
              target.id,
              "skipped",
              finalCheck.eligible ? "not_found" : finalCheck.reason,
              finalCheck.eligible ? "Agent not found" : finalCheck.error,
            );
            continue;
          }
        }
        const remainingBeforeCli = agentRemaining();
        if (remainingBeforeCli < this.minTargetBudgetFloorMs) {
          deferRemaining(i);
          break;
        }
        // Strictly bound CLI subprocess timeout below remaining RPC deadline so it cannot mutate post-timeout.
        const cliTimeoutMs = Math.min(
          MAX_CLI_DELETE_TIMEOUT_MS,
          remainingBeforeCli > 1_500 ? remainingBeforeCli - 500 : remainingBeforeCli,
        );
        const beforePathRetry = async (): Promise<boolean> => {
          const retryBudget = agentRemaining();
          if (retryBudget < this.minTargetBudgetFloorMs) {
            throw new BudgetTimeoutError("Insufficient agent-phase budget before CLI PATH retry", true);
          }
          let retryLive: PaseoAgentSnapshotLike | null;
          try {
            retryLive = await withTimeout(
              fetchSingleLiveAgent(null, paseo, target.id),
              retryBudget,
              "Pre-retry CLI refresh",
            );
          } catch (retryErr) {
            if (retryErr instanceof BudgetTimeoutError) {
              throw new BudgetTimeoutError(retryErr.message, true);
            }
            // Classify pre-retry refresh/transport errors as pre-dispatch failures so they NEVER
            // fall through to post-dispatch absence reconciliation or trigger native session cleanup!
            throw new CliRetryAbortedError("failed", sanitizeError(retryErr), "failed");
          }
          const retryCheck = checkArchivedDeleteEligibility(target.id, retryLive, target.expectedArchivedAt);
          if (!retryCheck.eligible || !retryLive) {
            throw new CliRetryAbortedError(
              retryCheck.eligible ? "not_found" : retryCheck.reason,
              retryCheck.eligible ? "Agent not found" : retryCheck.error,
            );
          }
          return true;
        };
        try {
          const cliOut = await withTimeout(
            this.runCli(["agent", "delete", target.id, "--json"], cliTimeoutMs, beforePathRetry),
            Math.max(1, remainingBudget()),
            "CLI delete",
          );
          const parsed = parseCliDeleteConfirmation(cliOut.stdout, target.id);
          if (!parsed.ok) {
            // Reconcile live state after CLI dispatch in case stdout had extra non-JSON output after a real deletion.
            const confirmedAbsent = await tryFastVerifyAbsent(target.id);
            if (confirmedAbsent === true) {
              recordDeletedWithCleanup(target.id, capturedSession);
              continue;
            }
            pushResult(target.id, "failed", "failed", parsed.error);
            continue;
          }
          const cliVerifyTimeout = Math.min(POST_DELETE_VERIFY_SLICE_MS, remainingBudget(), Math.max(250, agentRemaining()));
          const after = await withTimeout(
            fetchSingleLiveAgent(null, paseo, target.id),
            cliVerifyTimeout,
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
          recordDeletedWithCleanup(target.id, capturedSession);
        } catch (error) {
          if (error instanceof CliRetryAbortedError) {
            pushResult(target.id, error.outcome, error.reason, error.message);
            continue;
          }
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
              recordDeletedWithCleanup(target.id, capturedSession);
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

    // Run ONE batched cascade session cleanup across all successfully deleted agents in this RPC.
    const cleanupBatch = await runBatchedSessionCleanups();

    let deletedCount = 0;
    let skippedCount = 0;
    let deferredCount = 0;
    let failedCount = 0;
    let deletedSessionsCount = 0;
    let blockedSessionsCount = 0;
    let failedSessionsCount = 0;
    for (const r of results) {
      if (r.outcome === "deleted") deletedCount += 1;
      else if (r.outcome === "skipped") skippedCount += 1;
      else if (r.outcome === "deferred") deferredCount += 1;
      else failedCount += 1;
      if (!cleanupBatch && r.sessionCleanup) {
        deletedSessionsCount += r.sessionCleanup.deletedCount;
        blockedSessionsCount += r.sessionCleanup.blockedCount;
        failedSessionsCount += r.sessionCleanup.failedCount;
      }
    }
    if (cleanupBatch) {
      deletedSessionsCount = cleanupBatch.deletedSessionsCount;
      blockedSessionsCount = cleanupBatch.blockedSessionsCount;
      failedSessionsCount = cleanupBatch.failedSessionsCount;
    }
    return {
      results,
      deletedCount,
      skippedCount,
      deferredCount,
      failedCount,
      deletedSessionsCount,
      blockedSessionsCount,
      failedSessionsCount,
      ...(operationId ? { operationId } : {}),
      ...(cleanupBatch?.sessionOutcomes ? { sessionOutcomes: cleanupBatch.sessionOutcomes } : {}),
    };
  }
}

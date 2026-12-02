import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  EXACT_AGENT_ID_PATTERN,
  type PaseoAgentControlAction,
  type PaseoAgentDeleteResult,
  type PaseoAgentDeleteTarget,
  type PaseoAgentsDeleteOutput,
} from "../shared/agents-schema";
import {
  agentSwarm,
  agentTelemetry,
  controlPaseoAgent,
  deletePaseoAgents,
  listPaseoAgents,
} from "../shared/contracts";
import { hostKey } from "../shared/format";
import type { SwarmStatusOutput } from "../shared/swarm-schema";
import type { AgentTelemetryOutput } from "../shared/usage-schema";

const DELETE_BATCH_SIZE = 8;
const MAX_DEFERRED_ROUNDS = 4;
const MAX_ZERO_PROGRESS_DEFERRED_ROUNDS = 2;
const ZERO_PROGRESS_RETRY_DELAY_MS = 300;
const DEFAULT_SHARED_TTL_MS = 3_000;
const SURFACE_REUSE_TTL_MS = 1_500;
const MAX_HUB_CACHE_ENTRIES = 256;

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class SupersededAgentQueryError extends Error {
  constructor() {
    super("Superseded agent telemetry query");
    this.name = "SupersededAgentQueryError";
  }
}

export interface AgentTargetMeta {
  targetKey: string;
  provider?: string;
  sessionId?: string;
  cwd?: string;
}

export interface AgentTargetSnapshot {
  readonly targetKey: string;
  readonly generation: number;
  readonly provider?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
}

const EMPTY_TARGET_SNAPSHOT: AgentTargetSnapshot = {
  targetKey: "",
  generation: 0,
};

export function buildAgentTargetKey(
  provider?: string | null,
  sessionId?: string | null,
  cwd?: string | null,
): string {
  return `${(provider ?? "").trim()}|${(sessionId ?? "").trim()}|${(cwd ?? "").trim()}`;
}

interface TelemetryCacheEntry {
  targetKey: string;
  generation: number;
  data: AgentTelemetryOutput;
  fetchedAt: number;
}

interface TelemetryInFlightEntry {
  targetKey: string;
  generation: number;
  promise: Promise<AgentTelemetryOutput>;
}

interface SwarmCacheEntry {
  targetKey: string;
  generation: number;
  boardLimit: number;
  data: SwarmStatusOutput;
  fetchedAt: number;
}

interface SwarmInFlightEntry {
  targetKey: string;
  generation: number;
  boardLimit: number;
  promise: Promise<SwarmStatusOutput>;
}

type TelemetryListener = (agentId: string, data: AgentTelemetryOutput, targetKey: string, generation: number) => void;
type SwarmListener = (agentId: string, data: SwarmStatusOutput, targetKey: string, generation: number) => void;
type SurfaceLifecycleListener = (agentId: string, kind: AgentSurfaceKind) => void;

function sliceSwarmPosts(data: SwarmStatusOutput, boardLimit: number): SwarmStatusOutput {
  if (data.recentPosts.length <= boardLimit) return data;
  return {
    ...data,
    recentPosts: data.recentPosts.slice(-boardLimit),
  };
}

function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  preferKeep?: (candidate: K) => boolean,
): K[] {
  map.delete(key);
  map.set(key, value);
  const evicted: K[] = [];
  if (map.size <= maxEntries) return evicted;
  for (const candidate of [...map.keys()]) {
    if (map.size <= maxEntries) break;
    if (candidate === key || preferKeep?.(candidate)) continue;
    map.delete(candidate);
    evicted.push(candidate);
  }
  // Enforce hard cap on heavy payload caches even if all entries are preferred.
  for (const candidate of [...map.keys()]) {
    if (map.size <= maxEntries) break;
    if (candidate === key) continue;
    map.delete(candidate);
    evicted.push(candidate);
  }
  return evicted;
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K): void {
  if (!map.has(key)) return;
  const value = map.get(key) as V;
  map.delete(key);
  map.set(key, value);
}

export type AgentSurfaceKind = "telemetry" | "swarm";

export interface AgentTelemetryHub {
  /** Registers an active widget-tracked agent so its target metadata/generation cannot be evicted while tracked. */
  registerTrackedAgent(agentId: string): void;
  /** Unregisters a widget-tracked agent once removed/archived so its metadata can be pruned. */
  unregisterTrackedAgent(agentId: string): void;
  /** Tracks latest provider/sessionId/cwd for an agent; increments generation & drops stale cache on target change. */
  setAgentMeta(agentId: string, meta: AgentTargetMeta): { changed: boolean; generation: number };
  removeAgent(agentId: string): void;
  getAgentMeta(agentId: string): AgentTargetMeta | null;
  /** Referentially stable per-agent target snapshot for `useSyncExternalStore`. */
  getAgentTarget(agentId: string): AgentTargetSnapshot;
  subscribeAgentTarget(agentId: string, listener: () => void): () => void;
  getGeneration(agentId: string): number;
  /** Marks a popover or Agent Panel as actively viewing this agent so background pill polls avoid duplicate RPCs. */
  acquireSurface(agentId: string, kind: AgentSurfaceKind): () => void;
  hasActiveSurface(agentId: string, kind?: AgentSurfaceKind): boolean;
  subscribeSurfaceAcquired(listener: SurfaceLifecycleListener): () => void;
  subscribeSurfaceReleased(listener: SurfaceLifecycleListener): () => void;
  /** Clears cached responses for an agent (e.g. on manual refresh) without resetting target metadata. */
  invalidateCache(agentId: string): void;
  subscribeTelemetry(listener: TelemetryListener): () => void;
  subscribeSwarm(listener: SwarmListener): () => void;
  fetchTelemetry(
    agentId: string,
    targetKey: string,
    fetcher: () => Promise<AgentTelemetryOutput>,
    options?: { ttlMs?: number; force?: boolean; generation?: number },
  ): Promise<AgentTelemetryOutput>;
  fetchSwarm(
    agentId: string,
    targetKey: string,
    boardLimit: number,
    fetcher: () => Promise<SwarmStatusOutput>,
    options?: { ttlMs?: number; force?: boolean; generation?: number },
  ): Promise<SwarmStatusOutput>;
  clear(): void;
}

/**
 * Per-host client-side telemetry & swarm cache + in-flight request deduplicator shared across
 * composer pills, popovers, and `addAgentPanel`. Prevents duplicate concurrent polling and
 * rejects stale responses whenever an agent switches native sessions (`targetKey` / `generation`).
 */
export function createAgentTelemetryHub(): AgentTelemetryHub {
  const trackedAgentIds = new Set<string>();
  /** O(1)-maintained set of agentIds with target state that are currently unprotected (LRU order). */
  const unprotectedTargets = new Set<string>();
  const metas = new Map<string, AgentTargetMeta>();
  const generations = new Map<string, number>();
  const targetSnapshots = new Map<string, AgentTargetSnapshot>();
  const targetListeners = new Map<string, Set<() => void>>();
  const surfaceCounts = new Map<string, number>();
  const surfaceAcquiredListeners = new Set<SurfaceLifecycleListener>();
  const surfaceReleasedListeners = new Set<SurfaceLifecycleListener>();
  const telemetryCache = new Map<string, TelemetryCacheEntry>();
  const telemetryInFlight = new Map<string, TelemetryInFlightEntry>();
  const swarmCache = new Map<string, SwarmCacheEntry>();
  const swarmInFlight = new Map<string, SwarmInFlightEntry>();
  const telemetryListeners = new Set<TelemetryListener>();
  const swarmListeners = new Set<SwarmListener>();

  const MAX_TARGET_ENTRIES = MAX_HUB_CACHE_ENTRIES * 2;

  function getGeneration(agentId: string): number {
    return generations.get(agentId) ?? 0;
  }

  function hasAnyActiveSurface(agentId: string): boolean {
    return (
      (surfaceCounts.get(`telemetry:${agentId}`) ?? 0) > 0 ||
      (surfaceCounts.get(`swarm:${agentId}`) ?? 0) > 0
    );
  }

  function isProtectedTarget(agentId: string): boolean {
    return (
      trackedAgentIds.has(agentId) ||
      hasAnyActiveSurface(agentId) ||
      (targetListeners.get(agentId)?.size ?? 0) > 0
    );
  }

  function hasTargetState(agentId: string): boolean {
    return metas.has(agentId) || generations.has(agentId) || targetSnapshots.has(agentId);
  }

  function syncUnprotectedTarget(agentId: string, refreshOrder = false): void {
    if (!hasTargetState(agentId) || isProtectedTarget(agentId)) {
      unprotectedTargets.delete(agentId);
      return;
    }
    if (refreshOrder || !unprotectedTargets.has(agentId)) {
      unprotectedTargets.delete(agentId);
      unprotectedTargets.add(agentId);
    }
  }

  function notifyTargetListeners(agentId: string): void {
    const listeners = targetListeners.get(agentId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function touchAgentTarget(agentId: string): void {
    touchMapEntry(metas, agentId);
    touchMapEntry(generations, agentId);
    touchMapEntry(targetSnapshots, agentId);
  }

  /**
   * Evicts only inactive, untracked, unsubscribed agent targets in lockstep in O(1) amortized time
   * via `unprotectedTargets`, never iterating over active/protected targets even above 512 agents.
   */
  function pruneInactiveTargets(excludeId?: string): void {
    if (unprotectedTargets.size === 0) return;
    if (
      metas.size <= MAX_TARGET_ENTRIES &&
      generations.size <= MAX_TARGET_ENTRIES &&
      targetSnapshots.size <= MAX_TARGET_ENTRIES
    ) {
      return;
    }
    for (const candidate of unprotectedTargets) {
      if (
        metas.size <= MAX_TARGET_ENTRIES &&
        generations.size <= MAX_TARGET_ENTRIES &&
        targetSnapshots.size <= MAX_TARGET_ENTRIES
      ) {
        break;
      }
      if (candidate === excludeId) continue;
      unprotectedTargets.delete(candidate);
      if (isProtectedTarget(candidate)) continue;
      metas.delete(candidate);
      generations.delete(candidate);
      targetSnapshots.delete(candidate);
      telemetryCache.delete(candidate);
      swarmCache.delete(candidate);
      notifyTargetListeners(candidate);
    }
  }

  function isCurrent(agentId: string, targetKey: string, generation: number): boolean {
    if (getGeneration(agentId) !== generation) return false;
    const currentMeta = metas.get(agentId);
    if (currentMeta && currentMeta.targetKey !== targetKey) return false;
    return true;
  }

  return {
    registerTrackedAgent(agentId) {
      trackedAgentIds.add(agentId);
      unprotectedTargets.delete(agentId);
      touchAgentTarget(agentId);
    },

    unregisterTrackedAgent(agentId) {
      if (!trackedAgentIds.delete(agentId)) return;
      syncUnprotectedTarget(agentId, true);
      pruneInactiveTargets();
    },

    setAgentMeta(agentId, meta) {
      const prev = metas.get(agentId);
      const prevGen = getGeneration(agentId);
      if (prev && prev.targetKey === meta.targetKey) {
        metas.delete(agentId);
        metas.set(agentId, meta);
        touchMapEntry(generations, agentId);
        touchMapEntry(targetSnapshots, agentId);
        syncUnprotectedTarget(agentId, true);
        return { changed: false, generation: prevGen };
      }
      const nextGen = prevGen + 1;
      const snapshot: AgentTargetSnapshot = {
        targetKey: meta.targetKey,
        generation: nextGen,
        provider: meta.provider,
        sessionId: meta.sessionId,
        cwd: meta.cwd,
      };
      metas.delete(agentId);
      metas.set(agentId, meta);
      generations.delete(agentId);
      generations.set(agentId, nextGen);
      targetSnapshots.delete(agentId);
      targetSnapshots.set(agentId, snapshot);
      telemetryCache.delete(agentId);
      telemetryInFlight.delete(agentId);
      swarmCache.delete(agentId);
      swarmInFlight.delete(agentId);
      syncUnprotectedTarget(agentId, true);
      pruneInactiveTargets(agentId);
      notifyTargetListeners(agentId);
      return { changed: true, generation: nextGen };
    },

    removeAgent(agentId) {
      trackedAgentIds.delete(agentId);
      const nextGen = getGeneration(agentId) + 1;
      generations.delete(agentId);
      generations.set(agentId, nextGen);
      metas.delete(agentId);
      targetSnapshots.delete(agentId);
      telemetryCache.delete(agentId);
      telemetryInFlight.delete(agentId);
      swarmCache.delete(agentId);
      swarmInFlight.delete(agentId);
      syncUnprotectedTarget(agentId, true);
      pruneInactiveTargets(agentId);
      notifyTargetListeners(agentId);
    },

    getAgentMeta(agentId) {
      return metas.get(agentId) ?? null;
    },

    getAgentTarget(agentId) {
      return targetSnapshots.get(agentId) ?? EMPTY_TARGET_SNAPSHOT;
    },

    subscribeAgentTarget(agentId, listener) {
      let set = targetListeners.get(agentId);
      if (!set) {
        set = new Set();
        targetListeners.set(agentId, set);
      }
      set.add(listener);
      unprotectedTargets.delete(agentId);
      touchAgentTarget(agentId);
      return () => {
        const current = targetListeners.get(agentId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          targetListeners.delete(agentId);
          syncUnprotectedTarget(agentId, true);
          pruneInactiveTargets();
        }
      };
    },

    getGeneration,

    acquireSurface(agentId, kind) {
      const key = `${kind}:${agentId}`;
      const prev = surfaceCounts.get(key) ?? 0;
      surfaceCounts.set(key, prev + 1);
      unprotectedTargets.delete(agentId);
      touchAgentTarget(agentId);
      if (prev === 0) {
        // Visibility/mount refresh: drop missed or aging cached entries so newly opened popover/panel fetches fresh data.
        const now = Date.now();
        if (kind === "telemetry") {
          const cached = telemetryCache.get(agentId);
          if (
            cached &&
            (!cached.data.found ||
              (cached.data.provider === "antigravity" && !cached.data.hasSwarm) ||
              now - cached.fetchedAt >= SURFACE_REUSE_TTL_MS)
          ) {
            telemetryCache.delete(agentId);
          }
        } else {
          const cached = swarmCache.get(agentId);
          if (cached && (!cached.data.active || now - cached.fetchedAt >= SURFACE_REUSE_TTL_MS)) {
            swarmCache.delete(agentId);
          }
        }
        for (const listener of [...surfaceAcquiredListeners]) {
          listener(agentId, kind);
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (surfaceCounts.get(key) ?? 0) - 1;
        if (next <= 0) {
          surfaceCounts.delete(key);
          syncUnprotectedTarget(agentId, true);
          pruneInactiveTargets();
          for (const listener of [...surfaceReleasedListeners]) {
            listener(agentId, kind);
          }
        } else {
          surfaceCounts.set(key, next);
        }
      };
    },

    hasActiveSurface(agentId, kind) {
      if (kind) return (surfaceCounts.get(`${kind}:${agentId}`) ?? 0) > 0;
      return (
        (surfaceCounts.get(`telemetry:${agentId}`) ?? 0) > 0 ||
        (surfaceCounts.get(`swarm:${agentId}`) ?? 0) > 0
      );
    },

    subscribeSurfaceAcquired(listener) {
      surfaceAcquiredListeners.add(listener);
      return () => {
        surfaceAcquiredListeners.delete(listener);
      };
    },

    subscribeSurfaceReleased(listener) {
      surfaceReleasedListeners.add(listener);
      return () => {
        surfaceReleasedListeners.delete(listener);
      };
    },

    invalidateCache(agentId) {
      telemetryCache.delete(agentId);
      swarmCache.delete(agentId);
    },

    subscribeTelemetry(listener) {
      telemetryListeners.add(listener);
      return () => {
        telemetryListeners.delete(listener);
      };
    },

    subscribeSwarm(listener) {
      swarmListeners.add(listener);
      return () => {
        swarmListeners.delete(listener);
      };
    },

    fetchTelemetry(agentId, targetKey, fetcher, options) {
      const ttlMs = options?.ttlMs ?? DEFAULT_SHARED_TTL_MS;
      const force = Boolean(options?.force);
      const reqGen = options?.generation ?? getGeneration(agentId);
      const now = Date.now();

      if (!isCurrent(agentId, targetKey, reqGen)) {
        return Promise.reject(new SupersededAgentQueryError());
      }

      if (!force) {
        const cached = telemetryCache.get(agentId);
        if (
          cached &&
          cached.data.found &&
          cached.targetKey === targetKey &&
          cached.generation === reqGen &&
          now - cached.fetchedAt < ttlMs
        ) {
          return Promise.resolve(cached.data);
        }
        const pending = telemetryInFlight.get(agentId);
        if (pending && pending.targetKey === targetKey && pending.generation === reqGen) {
          return pending.promise;
        }
      }

      const promise = fetcher().then(
        (data) => {
          const active = telemetryInFlight.get(agentId);
          if (active?.promise === promise) telemetryInFlight.delete(agentId);
          if (!isCurrent(agentId, targetKey, reqGen)) {
            throw new SupersededAgentQueryError();
          }
          setBoundedMap(
            telemetryCache,
            agentId,
            { targetKey, generation: reqGen, data, fetchedAt: Date.now() },
            MAX_HUB_CACHE_ENTRIES,
            hasAnyActiveSurface,
          );
          for (const listener of telemetryListeners) {
            listener(agentId, data, targetKey, reqGen);
          }
          return data;
        },
        (error) => {
          const active = telemetryInFlight.get(agentId);
          if (active?.promise === promise) telemetryInFlight.delete(agentId);
          throw error;
        },
      );

      telemetryInFlight.set(agentId, { targetKey, generation: reqGen, promise });
      return promise;
    },

    fetchSwarm(agentId, targetKey, boardLimit, fetcher, options) {
      const ttlMs = options?.ttlMs ?? DEFAULT_SHARED_TTL_MS;
      const force = Boolean(options?.force);
      const reqGen = options?.generation ?? getGeneration(agentId);
      const now = Date.now();

      if (!isCurrent(agentId, targetKey, reqGen)) {
        return Promise.reject(new SupersededAgentQueryError());
      }

      if (!force) {
        const cached = swarmCache.get(agentId);
        if (
          cached &&
          cached.data.active &&
          cached.targetKey === targetKey &&
          cached.generation === reqGen &&
          cached.boardLimit >= boardLimit &&
          now - cached.fetchedAt < ttlMs
        ) {
          return Promise.resolve(sliceSwarmPosts(cached.data, boardLimit));
        }
        const pending = swarmInFlight.get(agentId);
        if (
          pending &&
          pending.targetKey === targetKey &&
          pending.generation === reqGen &&
          pending.boardLimit >= boardLimit
        ) {
          return pending.promise.then((data) => {
            if (!isCurrent(agentId, targetKey, reqGen)) {
              throw new SupersededAgentQueryError();
            }
            return sliceSwarmPosts(data, boardLimit);
          });
        }
      }

      const promise = fetcher().then(
        (data) => {
          const active = swarmInFlight.get(agentId);
          if (active?.promise === promise) swarmInFlight.delete(agentId);
          if (!isCurrent(agentId, targetKey, reqGen)) {
            throw new SupersededAgentQueryError();
          }
          const existing = swarmCache.get(agentId);
          const keepLarger =
            existing &&
            existing.targetKey === targetKey &&
            existing.generation === reqGen &&
            existing.boardLimit > boardLimit &&
            Date.now() - existing.fetchedAt < ttlMs;
          if (!keepLarger) {
            setBoundedMap(
              swarmCache,
              agentId,
              { targetKey, generation: reqGen, boardLimit, data, fetchedAt: Date.now() },
              MAX_HUB_CACHE_ENTRIES,
              hasAnyActiveSurface,
            );
          }
          for (const listener of swarmListeners) {
            listener(agentId, data, targetKey, reqGen);
          }
          return sliceSwarmPosts(data, boardLimit);
        },
        (error) => {
          const active = swarmInFlight.get(agentId);
          if (active?.promise === promise) swarmInFlight.delete(agentId);
          throw error;
        },
      );

      swarmInFlight.set(agentId, { targetKey, generation: reqGen, boardLimit, promise });
      return promise;
    },

    clear() {
      const agentIds = [...targetListeners.keys()];
      trackedAgentIds.clear();
      unprotectedTargets.clear();
      metas.clear();
      generations.clear();
      targetSnapshots.clear();
      surfaceCounts.clear();
      surfaceAcquiredListeners.clear();
      surfaceReleasedListeners.clear();
      telemetryCache.clear();
      telemetryInFlight.clear();
      swarmCache.clear();
      swarmInFlight.clear();
      telemetryListeners.clear();
      swarmListeners.clear();
      for (const agentId of agentIds) {
        notifyTargetListeners(agentId);
      }
      targetListeners.clear();
    },
  };
}

const fallbackHubs = new Map<string, AgentTelemetryHub>();

function getFallbackHub(hostId: string): AgentTelemetryHub {
  let hub = fallbackHubs.get(hostId);
  if (!hub) {
    hub = createAgentTelemetryHub();
    setBoundedMap(fallbackHubs, hostId, hub, 16);
  }
  return hub;
}

export interface AgentTelemetryOptions {
  provider?: string;
  sessionId?: string;
  cwd?: string;
  enabled?: boolean;
  /** Poll every 4s while visible/active; pause polling when hidden. */
  active?: boolean;
  hub?: AgentTelemetryHub;
}

function useHubAgentTarget(hub: AgentTelemetryHub, agentId: string | null): AgentTargetSnapshot {
  const subscribe = useCallback(
    (onStoreChange: () => void) => (agentId ? hub.subscribeAgentTarget(agentId, onStoreChange) : () => {}),
    [agentId, hub],
  );
  const getSnapshot = useCallback(
    () => (agentId ? hub.getAgentTarget(agentId) : EMPTY_TARGET_SNAPSHOT),
    [agentId, hub],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentTelemetry(
  hostId: string,
  agentId: string | null,
  options?: AgentTelemetryOptions,
) {
  const fetchTelemetryRpc = useRpc(agentTelemetry);
  const hub = options?.hub ?? getFallbackHub(hostId);
  const targetSnapshot = useHubAgentTarget(hub, agentId);
  const provider = options?.provider;
  const sessionId = options?.sessionId;
  const cwd = options?.cwd;
  const enabled = Boolean(agentId) && (options?.enabled ?? true);
  const active = options?.active ?? true;

  const effProvider = provider ?? targetSnapshot.provider;
  const effSessionId = sessionId ?? targetSnapshot.sessionId;
  const effCwd = cwd ?? targetSnapshot.cwd;
  const effTargetKey = buildAgentTargetKey(effProvider, effSessionId, effCwd);
  const effGen = targetSnapshot.generation;

  useEffect(() => {
    if (!agentId || !enabled || !active) return;
    return hub.acquireSurface(agentId, "telemetry");
  }, [active, agentId, enabled, hub]);

  return useQuery({
    queryKey: hostKey(hostId, "agent-telemetry", agentId, effTargetKey, effGen),
    queryFn: async () => {
      const id = agentId ?? "";
      const reqTargetKey = effTargetKey;
      const reqGen = effGen;
      const data = await hub.fetchTelemetry(
        id,
        reqTargetKey,
        () =>
          fetchTelemetryRpc({
            ...(id ? { agentId: id } : {}),
            ...(effProvider ? { provider: effProvider } : {}),
            ...(effSessionId ? { sessionId: effSessionId } : {}),
            ...(effCwd ? { cwd: effCwd } : {}),
          }),
        { ttlMs: DEFAULT_SHARED_TTL_MS, generation: reqGen },
      );
      if (hub.getGeneration(id) !== reqGen) {
        throw new SupersededAgentQueryError();
      }
      const liveMeta = hub.getAgentMeta(id);
      if (liveMeta && liveMeta.targetKey !== reqTargetKey) {
        throw new SupersededAgentQueryError();
      }
      return data;
    },
    enabled,
    staleTime: 2_000,
    refetchOnMount: "always",
    refetchInterval: enabled && active ? 4_000 : false,
    retry: (failureCount, error) => !(error instanceof SupersededAgentQueryError) && failureCount < 1,
  });
}

export interface AgentSwarmOptions {
  provider?: string;
  sessionId?: string;
  boardLimit?: number;
  /** Poll every 4s while visible/active; pause polling when hidden. */
  active?: boolean;
  hub?: AgentTelemetryHub;
}

export function useAgentSwarm(
  hostId: string,
  agentId: string | null,
  enabled: boolean,
  options?: AgentSwarmOptions,
) {
  const fetchSwarmRpc = useRpc(agentSwarm);
  const hub = options?.hub ?? getFallbackHub(hostId);
  const targetSnapshot = useHubAgentTarget(hub, agentId);
  const provider = options?.provider;
  const sessionId = options?.sessionId;
  const boardLimit = options?.boardLimit ?? 25;
  const active = options?.active ?? true;
  const queryEnabled = Boolean(agentId) && enabled;

  const effProvider = provider ?? targetSnapshot.provider;
  const effSessionId = sessionId ?? targetSnapshot.sessionId;
  const effCwd = targetSnapshot.cwd;
  const effTargetKey = buildAgentTargetKey(effProvider, effSessionId, effCwd);
  const effGen = targetSnapshot.generation;

  useEffect(() => {
    if (!agentId || !queryEnabled || !active) return;
    return hub.acquireSurface(agentId, "swarm");
  }, [active, agentId, hub, queryEnabled]);

  return useQuery({
    queryKey: hostKey(hostId, "agent-swarm", agentId, effTargetKey, effGen, boardLimit),
    queryFn: async () => {
      const id = agentId ?? "";
      const reqTargetKey = effTargetKey;
      const reqGen = effGen;
      const data = await hub.fetchSwarm(
        id,
        reqTargetKey,
        boardLimit,
        () =>
          fetchSwarmRpc({
            ...(id ? { agentId: id } : {}),
            ...(effProvider ? { provider: effProvider } : {}),
            ...(effSessionId ? { sessionId: effSessionId } : {}),
            boardLimit,
          }),
        { ttlMs: DEFAULT_SHARED_TTL_MS, generation: reqGen },
      );
      if (hub.getGeneration(id) !== reqGen) {
        throw new SupersededAgentQueryError();
      }
      const liveMeta = hub.getAgentMeta(id);
      if (liveMeta && liveMeta.targetKey !== reqTargetKey) {
        throw new SupersededAgentQueryError();
      }
      return data;
    },
    enabled: queryEnabled,
    staleTime: 2_000,
    refetchOnMount: "always",
    refetchInterval: queryEnabled && active ? 4_000 : false,
    retry: (failureCount, error) => !(error instanceof SupersededAgentQueryError) && failureCount < 1,
  });
}

export function usePaseoAgents(hostId: string, active = true, includeBackground = false) {
  const list = useRpc(listPaseoAgents);
  return useQuery({
    queryKey: hostKey(hostId, "paseo-agents", includeBackground),
    queryFn: () => list({ includeBackground }),
    placeholderData: keepPreviousData,
    staleTime: 3_000,
    refetchInterval: active ? 5_000 : 30_000,
    retry: 2,
  });
}

export function useControlPaseoAgent(hostId: string) {
  const control = useRpc(controlPaseoAgent);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { agentId: string; action: PaseoAgentControlAction }) => control(input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: hostKey(hostId, "paseo-agents") });
      void queryClient.invalidateQueries({ queryKey: hostKey(hostId, "list") });
    },
  });
}

export interface DeleteAgentsProgress {
  total: number;
  completed: number;
  deleted: number;
  skipped: number;
  deferred: number;
  failed: number;
  batchIndex: number;
  totalBatches: number;
}

export interface DeletePaseoAgentsRequest {
  targets: readonly PaseoAgentDeleteTarget[];
  onProgress?: (progress: DeleteAgentsProgress) => void;
}

function summarizeDeleteResults(results: readonly PaseoAgentDeleteResult[]): PaseoAgentsDeleteOutput {
  let deletedCount = 0;
  let skippedCount = 0;
  let deferredCount = 0;
  let failedCount = 0;
  for (const entry of results) {
    if (entry.outcome === "deleted" || entry.ok) deletedCount += 1;
    else if (entry.outcome === "skipped") skippedCount += 1;
    else if (entry.outcome === "deferred") deferredCount += 1;
    else failedCount += 1;
  }
  return {
    results: [...results],
    deletedCount,
    skippedCount,
    deferredCount,
    failedCount,
  };
}

export function useDeletePaseoAgents(hostId: string) {
  const remove = useRpc(deletePaseoAgents);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: DeletePaseoAgentsRequest): Promise<PaseoAgentsDeleteOutput> => {
      const { targets, onProgress } = request;
      const orderedIds: string[] = [];
      const targetById = new Map<string, PaseoAgentDeleteTarget>();
      const finalResultsById = new Map<string, PaseoAgentDeleteResult>();
      const validQueue: PaseoAgentDeleteTarget[] = [];

      for (const target of targets) {
        if (!target.id || targetById.has(target.id)) continue;
        const trimmedArchivedAt =
          typeof target.expectedArchivedAt === "string" ? target.expectedArchivedAt.trim() : "";
        const normalized: PaseoAgentDeleteTarget = {
          id: target.id,
          expectedArchivedAt: trimmedArchivedAt,
        };
        orderedIds.push(target.id);
        targetById.set(target.id, normalized);
        if (!EXACT_AGENT_ID_PATTERN.test(target.id)) {
          finalResultsById.set(target.id, {
            agentId: target.id,
            ok: false,
            outcome: "skipped",
            reason: "id_mismatch",
            error: null,
          });
        } else if (!trimmedArchivedAt) {
          finalResultsById.set(target.id, {
            agentId: target.id,
            ok: false,
            outcome: "skipped",
            reason: "not_archived",
            error: null,
          });
        } else {
          validQueue.push(normalized);
        }
      }

      if (orderedIds.length === 0) {
        return { results: [], deletedCount: 0, skippedCount: 0, deferredCount: 0, failedCount: 0 };
      }

      const emitProgress = (batchIndex: number, totalBatches: number) => {
        if (!onProgress) return;
        const partial = summarizeDeleteResults([...finalResultsById.values()]);
        onProgress({
          total: orderedIds.length,
          completed: partial.deletedCount + partial.skippedCount + partial.failedCount,
          deleted: partial.deletedCount,
          skipped: partial.skippedCount,
          deferred: partial.deferredCount,
          failed: partial.failedCount,
          batchIndex,
          totalBatches,
        });
      };

      let queue = validQueue;
      let round = 0;
      let zeroProgressRounds = 0;

      while (queue.length > 0 && round < MAX_DEFERRED_ROUNDS) {
        const totalBatches = Math.ceil(queue.length / DELETE_BATCH_SIZE);
        const nextDeferred: PaseoAgentDeleteTarget[] = [];
        let madeProgressInRound = false;

        for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
          const chunk = queue.slice(
            batchIdx * DELETE_BATCH_SIZE,
            (batchIdx + 1) * DELETE_BATCH_SIZE,
          );
          emitProgress(batchIdx + 1, totalBatches);

          let res: PaseoAgentsDeleteOutput;
          try {
            res = await remove({ targets: chunk, confirm: true });
          } catch (error) {
            if (finalResultsById.size === 0) {
              throw error;
            }
            const errMsg = error instanceof Error ? error.message : String(error);
            const remainingTargets = [
              ...queue.slice(batchIdx * DELETE_BATCH_SIZE),
              ...nextDeferred,
            ];
            for (const rem of remainingTargets) {
              if (!finalResultsById.has(rem.id) || finalResultsById.get(rem.id)?.outcome === "deferred") {
                finalResultsById.set(rem.id, {
                  agentId: rem.id,
                  ok: false,
                  outcome: "failed",
                  reason: "daemon_unavailable",
                  error: errMsg,
                });
              }
            }
            emitProgress(totalBatches, totalBatches);
            const orderedResults = orderedIds
              .map((id) => finalResultsById.get(id))
              .filter((entry): entry is PaseoAgentDeleteResult => entry !== undefined);
            return summarizeDeleteResults(orderedResults);
          }

          const returnedIds = new Set<string>();
          for (const entry of res.results) {
            returnedIds.add(entry.agentId);
            finalResultsById.set(entry.agentId, entry);
            if (entry.outcome === "deferred") {
              const original = targetById.get(entry.agentId);
              if (original) nextDeferred.push(original);
            } else {
              madeProgressInRound = true;
            }
          }
          for (const sent of chunk) {
            if (!returnedIds.has(sent.id)) {
              madeProgressInRound = true;
              finalResultsById.set(sent.id, {
                agentId: sent.id,
                ok: false,
                outcome: "failed",
                reason: "failed",
                error: null,
              });
            }
          }
          emitProgress(batchIdx + 1, totalBatches);
        }

        if (nextDeferred.length === 0) {
          break;
        }
        if (madeProgressInRound) {
          zeroProgressRounds = 0;
        } else {
          zeroProgressRounds += 1;
          if (zeroProgressRounds > MAX_ZERO_PROGRESS_DEFERRED_ROUNDS) {
            break;
          }
        }
        round += 1;
        if (round >= MAX_DEFERRED_ROUNDS) {
          break;
        }
        if (!madeProgressInRound) {
          await delayMs(ZERO_PROGRESS_RETRY_DELAY_MS);
        }
        queue = nextDeferred;
      }

      const orderedResults = orderedIds
        .map((id) => finalResultsById.get(id))
        .filter((entry): entry is PaseoAgentDeleteResult => entry !== undefined);
      return summarizeDeleteResults(orderedResults);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: hostKey(hostId, "paseo-agents") });
      void queryClient.invalidateQueries({ queryKey: hostKey(hostId, "list") });
    },
  });
}

/** Shared refresh dispatcher and busy flag for the Paseo Agents tab in the top command bar. */
export function usePaseoAgentsFetchState(hostId: string) {
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const queryFetching = useIsFetching({ queryKey: hostKey(hostId, "paseo-agents") }) > 0;

  const refreshAgents = useCallback(() => {
    setManualRefreshing(true);
    void queryClient
      .refetchQueries({ queryKey: hostKey(hostId, "paseo-agents"), type: "active" })
      .finally(() => setManualRefreshing(false));
  }, [hostId, queryClient]);

  return {
    agentsFetching: manualRefreshing || queryFetching,
    refreshAgents,
  };
}

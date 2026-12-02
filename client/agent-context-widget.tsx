import type {
  PluginAgentPanelProps,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginIcon,
  PluginText,
} from "@getpaseo/plugin/client";
import { useAgent, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { agentSwarm, agentTelemetry, watchPreferences } from "../shared/contracts";
import {
  CONTEXT_PILL_SLOTS,
  DEFAULT_PREFERENCES,
  formatContextPillPlan,
  preferencesSettings,
  type ContextPillEntry,
  type ContextPillPlan,
  type ContextPillSlot,
  type PillMetricKey,
  type Preferences,
} from "../shared/settings";
import type { SwarmStatusOutput } from "../shared/swarm-schema";
import type { AgentTelemetryOutput } from "../shared/usage-schema";
import {
  type AgentTelemetryHub,
  SupersededAgentQueryError,
  buildAgentTargetKey,
  createAgentTelemetryHub,
  useAgentSwarm,
  useAgentTelemetry,
} from "./agent-telemetry-data";
import { errorText } from "./format";
import { messages } from "./messages";
import { SessionTelemetryCards, contextUsageColor } from "./session-telemetry";
import { SwarmStatusCard } from "./swarm-status-card";
import { Badge, Banner, Button, ProviderLogo, providerBrandColor } from "./ui";
import {
  isDarkColor,
  supportsStickyFloatingFab,
  webLiquidGlassFabStyle,
  webStickyFabContainerStyle,
  webTitleProps,
  withAlpha,
} from "./web";

type PaseoAgentListResult = Awaited<ReturnType<PluginClientContext["paseo"]["agents"]["list"]>>;
type PaseoAgent = PaseoAgentListResult["entries"][number]["agent"];
type PaseoAgentSubscription = { release(): Promise<void> };

export const AGENT_PANEL_ID = "agent-telemetry";
export const AGENT_SWARM_PANEL_ID = "agent-swarm";
export const CONTEXT_PILL_ID = "session-context";
export const CONTEXT_STATS_PILL_ID = "session-context-stats";
export const CONTEXT_COST_PILL_ID = "session-context-cost";
export const SWARM_PILL_ID = "agy-swarm";

function contextPillIdForSlot(slot: ContextPillSlot): string {
  if (slot === "context") return CONTEXT_PILL_ID;
  if (slot === "stats") return CONTEXT_STATS_PILL_ID;
  return CONTEXT_COST_PILL_ID;
}

const RUNNING_POLL_MS = 3_800;
const ACTIVE_SWARM_POLL_MS = 15_000;
const IDLE_BACKOFF_DELAYS_MS = [10_000, 20_000, 45_000, 90_000, 180_000] as const;
const SWARM_DISCOVERY_PROBE_DELAYS_MS = [15_000, 45_000, 120_000] as const;
const MAX_CONCURRENT_REFRESHES = 2;
const MAX_CONSECUTIVE_HIGH_PRIORITY_POPS = 4;
const MAX_AGENT_PAGES = 20;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

const contextRingIconCache = new Map<string, { svg: string }>();

/**
 * Builds a pure geometric cross-platform circular context-usage ring SVG (`{ svg: string }`) using
 * `currentColor` (zero hardcoded colors, compliant with Paseo's `findSvgIconProblem` contract).
 */
export function buildContextRingIcon(percent: number | null): { svg: string } {
  const bucket =
    percent != null && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, Math.round(percent)))
      : null;
  const cacheKey = bucket === null ? "empty" : String(bucket);
  const cached = contextRingIconCache.get(cacheKey);
  if (cached) return cached;

  const track = '<circle cx="8" cy="8" r="5.5" stroke-opacity="0.22"/>';
  let inner: string;
  if (bucket === null) {
    inner = `${track}<circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" fill-opacity="0.5"/>`;
  } else if (bucket <= 0) {
    inner = `${track}<circle cx="8" cy="2.5" r="1" fill="currentColor" stroke="none"/>`;
  } else if (bucket >= 100) {
    inner =
      '<circle cx="8" cy="8" r="5.5"/>' +
      '<circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none"/>';
  } else {
    const angle = -Math.PI / 2 + (bucket / 100) * Math.PI * 2;
    const endX = (8 + 5.5 * Math.cos(angle)).toFixed(2);
    const endY = (8 + 5.5 * Math.sin(angle)).toFixed(2);
    const largeArc = bucket > 50 ? 1 : 0;
    const arc = `<path d="M8 2.5A5.5 5.5 0 ${largeArc} 1 ${endX} ${endY}"/>`;
    const highDot =
      bucket >= 80
        ? '<circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/>'
        : "";
    inner = `${track}${arc}${highDot}`;
  }

  const icon: { svg: string } = {
    svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      inner +
      "</svg>",
  };
  contextRingIconCache.set(cacheKey, icon);
  return icon;
}

/** Static ring emblem used for sidebar tab and Command Center registration. */
export const CONTEXT_RING_STATIC_ICON: PluginIcon = buildContextRingIcon(65);

function resolveContextRing(data: AgentTelemetryOutput | null): {
  key: string;
  icon: { svg: string };
} {
  const pct = data?.found
    ? (data.summary?.contextUsedPercent ?? data.telemetry?.context.usedPercent ?? null)
    : null;
  const bucket =
    pct != null && Number.isFinite(pct)
      ? Math.max(0, Math.min(100, Math.round(pct)))
      : null;
  return {
    key: bucket === null ? "empty" : String(bucket),
    icon: buildContextRingIcon(bucket),
  };
}

function resolvePillEntryIcon(
  entry: ContextPillEntry | null,
  data: AgentTelemetryOutput | null,
): { key: string; icon: { svg: string } | "Zap" | "Coins" | "Activity" } {
  if (!entry || entry.icon === "ring") {
    const ring = resolveContextRing(data);
    return { key: `ring:${ring.key}`, icon: ring.icon };
  }
  return { key: `lucide:${entry.icon}`, icon: entry.icon };
}

export type AgentPillKind = ContextPillSlot | "swarm";

export interface AgentWidgetActions {
  openContextSidebar(workspaceId: string, agentId: string): void;
  openSwarmSidebar(workspaceId: string, agentId: string): void;
  openScreen(params?: Record<string, string>): void;
  openSettings(): void;
  retainPillInstance(agentId: string, kind: AgentPillKind, instanceId: number): () => void;
  hub: AgentTelemetryHub;
}

function positiveFinite(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Computes the proportional-width-budgeted composer pill plan (1–3 companion pills,
 * each guaranteed `<= 88px` text width to avoid Paseo's 160px single-pill truncation).
 */
function formatContextPillPlanForTelemetry(
  data: AgentTelemetryOutput | null,
  locale: string,
  prefs: Pick<Preferences, PillMetricKey> = DEFAULT_PREFERENCES,
): ContextPillPlan {
  if (!data || !data.found) {
    return {
      pills: [],
      fullLabel: null,
      split: false,
      usingFallback: false,
    };
  }
  const speedTokPerSec =
    positiveFinite(data.telemetry?.stats.latestSpeedTokPerSec) ??
    positiveFinite(data.summary?.avgSpeedTokPerSec) ??
    positiveFinite(data.telemetry?.stats.avgSpeedTokPerSec);

  return formatContextPillPlan(
    {
      usedTokens: data.summary?.contextUsedTokens ?? data.telemetry?.context.usedTokens,
      windowTokens: data.summary?.contextWindowTokens ?? data.telemetry?.context.windowTokens,
      usedPercent: data.summary?.contextUsedPercent ?? data.telemetry?.context.usedPercent,
      speedTokPerSec,
      cacheHitRate: data.summary?.cacheHitRate ?? data.telemetry?.stats.cacheHitRate,
      costUsd: data.summary?.estimatedCostUsd ?? data.telemetry?.stats.estimatedCostUsd,
      totalTokens: data.summary?.totalTokens ?? data.telemetry?.stats.tokens.total,
      locale,
    },
    prefs,
  );
}

export function formatSwarmPillLabel(swarm: SwarmStatusOutput | null): string | null {
  if (!swarm || !swarm.active) return null;
  const liveTotal = Math.max(0, swarm.counts.total - swarm.counts.killed);
  const denom = liveTotal > 0 ? liveTotal : swarm.counts.total;
  return `Swarm ${swarm.counts.working}/${denom}`;
}

function extractSessionIdHint(agent: PaseoAgent): string | undefined {
  const raw = agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId ?? null;
  if (!raw || typeof raw !== "string") return undefined;
  let id = raw.trim();
  if (id.startsWith("plugin:")) {
    try {
      const parsed = JSON.parse(id.slice(7)) as {
        sessionId?: unknown;
        data?: { sessionId?: unknown };
      };
      const inner =
        typeof parsed?.data?.sessionId === "string"
          ? parsed.data.sessionId
          : typeof parsed?.sessionId === "string"
            ? parsed.sessionId
            : null;
      if (inner) id = inner.trim();
    } catch {
      return undefined;
    }
  }
  return id.length > 0 && id.length <= 200 ? id : undefined;
}

type QueuePriority = 0 | 1 | 2 | 3;

interface FifoQueueEntry {
  id: string;
  token: number;
}

interface FifoQueue {
  items: FifoQueueEntry[];
  head: number;
  /** Active membership -> push token for O(1) contains/delete and exact FIFO ordering. */
  present: Map<string, number>;
  nextToken: number;
}

function createFifoQueue(): FifoQueue {
  return { items: [], head: 0, present: new Map(), nextToken: 0 };
}

function fifoCompactLive(queue: FifoQueue): void {
  const compacted: FifoQueueEntry[] = [];
  for (let i = queue.head; i < queue.items.length; i += 1) {
    const entry = queue.items[i];
    if (queue.present.get(entry.id) === entry.token) {
      compacted.push(entry);
    }
  }
  queue.items = compacted;
  queue.head = 0;
}

function fifoPush(queue: FifoQueue, id: string): void {
  if (queue.present.has(id)) return;
  queue.nextToken += 1;
  const token = queue.nextToken;
  queue.present.set(id, token);
  queue.items.push({ id, token });
  if (queue.items.length > Math.max(128, queue.present.size * 4)) {
    fifoCompactLive(queue);
  }
}

function fifoDelete(queue: FifoQueue, id: string): void {
  if (!queue.present.delete(id)) return;
  if (queue.present.size === 0) {
    queue.items.length = 0;
    queue.head = 0;
  }
}

function fifoPop(queue: FifoQueue): string | undefined {
  while (queue.head < queue.items.length) {
    const entry = queue.items[queue.head];
    queue.head += 1;
    if (queue.present.get(entry.id) === entry.token) {
      queue.present.delete(entry.id);
      if (queue.present.size === 0) {
        queue.items.length = 0;
        queue.head = 0;
      } else if (queue.head >= 64 && queue.head * 2 >= queue.items.length) {
        queue.items = queue.items.slice(queue.head);
        queue.head = 0;
      }
      return entry.id;
    }
  }
  queue.items.length = 0;
  queue.head = 0;
  return undefined;
}

function fifoClear(queue: FifoQueue): void {
  queue.items.length = 0;
  queue.head = 0;
  queue.present.clear();
}

interface WakeHeapEntry {
  agentId: string;
  dueAt: number;
  version: number;
}

interface ContextPillState {
  instanceId: number;
  registration: PluginButtonRegistration<PluginText>;
  label: string | null;
  fullLabel: string | null;
  iconKey: string;
}

interface SwarmPillState {
  instanceId: number;
  registration: PluginButtonRegistration<PluginText>;
  label: string | null;
}

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
  cwd: string;
  sessionId: string | undefined;
  targetKey: string;
  generation: number;
  status: string;
  updatedAt: string;
  contextPills: Map<ContextPillSlot, ContextPillState>;
  swarmPill: SwarmPillState | null;
  lastTelemetry: AgentTelemetryOutput | null;
  lastSwarm: SwarmStatusOutput | null;
  /** Independent refresh timestamps so opening one popover never masks staleness of the other pill. */
  lastTelemetryFetchedAt: number;
  lastSwarmFetchedAt: number;
  needsRefresh: boolean;
  /** Bounded exponential backoff state for idle agents whose bootstrap poll missed or errored. */
  retryAttempt: number;
  nextRetryAt: number;
  /** Independent exponential backoff state for failed or transiently inactive Antigravity /swarm polls. */
  swarmConsecutiveErrors: number;
  swarmNextRetryAt: number;
  /** Bounded discovery probe backoff for idle Antigravity agents after initial `found: true, hasSwarm: false`. */
  swarmDiscoveryAttempt: number;
  swarmDiscoveryNextAt: number;
  /** O(1) priority-bucket queue membership (`null` when not currently queued). */
  queuedPriority: QueuePriority | null;
  /** Next scheduled wake timestamp in the min-heap (`0` when settled/not scheduled). */
  scheduledWakeAt: number;
  /** Monotonic token invalidating superseded heap entries in O(1). */
  scheduleVersion: number;
  /** Tracks which generation is currently refreshing so a target change can immediately launch a new generation. */
  inFlightGeneration: number | null;
}

function isAntigravityRecord(record: TrackedAgent): boolean {
  if (record.lastTelemetry?.provider === "antigravity") return true;
  const normalized = record.provider.trim().toLowerCase();
  return (
    normalized === "antigravity" ||
    normalized.includes("antigravity") ||
    normalized === "agy" ||
    normalized.startsWith("agy-") ||
    normalized.startsWith("agy_")
  );
}

export interface AgentWidgetController {
  ContextPopover: ComponentType<PluginButtonContentProps>;
  SwarmPopover: ComponentType<PluginButtonContentProps>;
  ContextSidebarPanel: ComponentType<PluginAgentPanelProps>;
  SwarmSidebarPanel: ComponentType<PluginAgentPanelProps>;
  dispose(): Promise<void>;
}

/**
 * Manages live Paseo composer pills (`session-context` & conditional `agy-swarm`) and creates
 * host-bound Popover & Agent Panel components sharing one `AgentTelemetryHub` per client.
 */
export function attachAgentWidgets(
  client: PluginClientContext,
  baseActions: Omit<AgentWidgetActions, "hub" | "retainPillInstance">,
): AgentWidgetController {
  let disposed = false;
  let prefs: Preferences = { ...DEFAULT_PREFERENCES };
  let activeRefreshCount = 0;
  let consecutiveHighPriorityPops = 0;
  let consecutiveBucket2Pops = 0;
  let nextFairLowBucket: 2 | 3 = 2;
  let nextPillInstanceId = 0;
  const tracked = new Map<string, TrackedAgent>();
  /** Ref-counted retention leases keyed strictly by unique pill registration `instanceId`. */
  const retainedPillInstances = new Map<number, number>();
  /** True O(1) V8-safe FIFO priority-bucket queues replacing full-map scans in `drainQueue()`. */
  const dueQueues: [FifoQueue, FifoQueue, FifoQueue, FifoQueue] = [
    createFifoQueue(),
    createFifoQueue(),
    createFifoQueue(),
    createFifoQueue(),
  ];
  /** Versioned binary min-heap + single timer driving all future polling/backoff/discovery wakes. */
  const wakeHeap: WakeHeapEntry[] = [];
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let nextScheduledWakeAt = 0;
  const hub = createAgentTelemetryHub();
  let agentSub: PaseoAgentSubscription | null = null;
  let unsubAgentObserver: (() => void) | null = null;

  function isActivePillInstance(
    record: TrackedAgent,
    kind: AgentPillKind,
    instanceId: number,
  ): boolean {
    if (kind === "swarm") {
      return record.swarmPill?.instanceId === instanceId;
    }
    return record.contextPills.get(kind)?.instanceId === instanceId;
  }

  function isPillInstanceRetained(instanceId: number): boolean {
    return (retainedPillInstances.get(instanceId) ?? 0) > 0;
  }

  function retainPillInstance(
    agentId: string,
    kind: AgentPillKind,
    instanceId: number,
  ): () => void {
    const currentRecord = tracked.get(agentId);
    if (disposed || !currentRecord || !isActivePillInstance(currentRecord, kind, instanceId)) {
      return () => undefined;
    }
    retainedPillInstances.set(instanceId, (retainedPillInstances.get(instanceId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const record = tracked.get(agentId);
      if (disposed || !record || !isActivePillInstance(record, kind, instanceId)) {
        retainedPillInstances.delete(instanceId);
        return;
      }
      const remaining = (retainedPillInstances.get(instanceId) ?? 0) - 1;
      if (remaining > 0) {
        retainedPillInstances.set(instanceId, remaining);
        return;
      }
      retainedPillInstances.delete(instanceId);
      syncPillsFor(record);
    };
  }

  const actions: AgentWidgetActions = {
    ...baseActions,
    retainPillInstance,
    hub,
  };

  const ContextPopover = createAgentContextPopover(actions, "context", 0);
  const SwarmPopover = createAgentSwarmPopover(actions, 0);
  const ContextSidebarPanel = createAgentContextSidebarPanel(actions);
  const SwarmSidebarPanel = createAgentSwarmSidebarPanel(actions);

  function removeContextPillSlot(record: TrackedAgent, slot: ContextPillSlot) {
    const existing = record.contextPills.get(slot);
    if (existing) {
      retainedPillInstances.delete(existing.instanceId);
      existing.registration.remove();
      record.contextPills.delete(slot);
    }
  }

  function removeAllContextPills(record: TrackedAgent) {
    for (const slot of CONTEXT_PILL_SLOTS) {
      removeContextPillSlot(record, slot);
    }
  }

  function removeSwarmPill(record: TrackedAgent) {
    if (record.swarmPill) {
      retainedPillInstances.delete(record.swarmPill.instanceId);
      record.swarmPill.registration.remove();
      record.swarmPill = null;
    }
  }

  function isRecordRunning(record: TrackedAgent): boolean {
    return (
      record.status === "running" ||
      record.status === "initializing" ||
      (record.lastSwarm?.counts.working ?? 0) > 0
    );
  }

  function syncPillsFor(record: TrackedAgent) {
    if (disposed) return;

    // 1. Context Window & Session Stats composer pill(s) — auto-split across 1–3 companion pills (<= 88px each)
    if (!prefs.showAgentContextBar) {
      for (const slot of CONTEXT_PILL_SLOTS) {
        const existing = record.contextPills.get(slot);
        if (existing && !isPillInstanceRetained(existing.instanceId)) {
          removeContextPillSlot(record, slot);
        }
      }
    } else {
      const plan = formatContextPillPlanForTelemetry(
        record.lastTelemetry,
        client.i18n.locale,
        prefs,
      );
      const pillTitle = plan.fullLabel
        ? messages.message("agentWidget.pillTitleWithSummary", { summary: plan.fullLabel })
        : messages.message("agentWidget.pillTitle");

      const desiredBySlot = new Map<ContextPillSlot, ContextPillEntry | null>();
      if (plan.pills.length === 0) {
        desiredBySlot.set("context", null);
      } else {
        for (const entry of plan.pills) {
          desiredBySlot.set(entry.slot, entry);
        }
      }

      for (const slot of CONTEXT_PILL_SLOTS) {
        const existing = record.contextPills.get(slot);
        if (!desiredBySlot.has(slot) && existing && !isPillInstanceRetained(existing.instanceId)) {
          removeContextPillSlot(record, slot);
        }
      }

      for (const slot of CONTEXT_PILL_SLOTS) {
        if (!desiredBySlot.has(slot)) continue;
        const entry = desiredBySlot.get(slot) ?? null;
        const label = entry ? entry.label : null;
        const { key: iconKey, icon } = resolvePillEntryIcon(entry, record.lastTelemetry);
        const existing = record.contextPills.get(slot);
        if (!existing) {
          const instanceId = ++nextPillInstanceId;
          const registration = client.addComposerPill({
            id: contextPillIdForSlot(slot),
            workspaceId: record.workspaceId,
            agentId: record.id,
            button: {
              title: pillTitle,
              icon,
              label: label ?? messages.message("agentWidget.pillFallback"),
              behavior: {
                kind: "popover",
                Content: createAgentContextPopover(actions, slot, instanceId),
              },
            },
          });
          record.contextPills.set(slot, {
            instanceId,
            registration,
            label,
            fullLabel: plan.fullLabel,
            iconKey,
          });
        } else if (
          label !== existing.label ||
          plan.fullLabel !== existing.fullLabel ||
          iconKey !== existing.iconKey
        ) {
          existing.registration.update({
            title: pillTitle,
            icon,
            label: label ?? messages.message("agentWidget.pillFallback"),
          });
          existing.label = label;
          existing.fullLabel = plan.fullLabel;
          existing.iconKey = iconKey;
        }
      }
    }

    // 2. Conditional Antigravity /swarm live status composer pill
    const swarmActive = Boolean(
      prefs.showAgentSwarmBadge &&
        (record.lastTelemetry?.hasSwarm || record.lastSwarm?.active),
    );
    if (!swarmActive || (record.lastSwarm && !record.lastSwarm.active)) {
      if (record.swarmPill && !isPillInstanceRetained(record.swarmPill.instanceId)) {
        removeSwarmPill(record);
      }
    } else {
      const swarmLabel = formatSwarmPillLabel(record.lastSwarm);
      if (!record.swarmPill) {
        const instanceId = ++nextPillInstanceId;
        const registration = client.addComposerPill({
          id: SWARM_PILL_ID,
          workspaceId: record.workspaceId,
          agentId: record.id,
          button: {
            title: messages.message("agentWidget.swarmPillTitle"),
            icon: "Users",
            label: swarmLabel ?? messages.message("agentWidget.swarmPillFallback"),
            behavior: {
              kind: "popover",
              Content: createAgentSwarmPopover(actions, instanceId),
            },
          },
        });
        record.swarmPill = {
          instanceId,
          registration,
          label: swarmLabel,
        };
      } else if (swarmLabel !== record.swarmPill.label) {
        record.swarmPill.registration.update({
          label: swarmLabel ?? messages.message("agentWidget.swarmPillFallback"),
        });
        record.swarmPill.label = swarmLabel;
      }
    }
  }

  function syncAllPills() {
    for (const record of tracked.values()) {
      syncPillsFor(record);
    }
  }

  function resetIdleBackoff(record: TrackedAgent) {
    record.retryAttempt = 0;
    record.nextRetryAt = 0;
  }

  function resetSwarmBackoff(record: TrackedAgent) {
    record.swarmConsecutiveErrors = 0;
    record.swarmNextRetryAt = 0;
  }

  function resetSwarmDiscovery(record: TrackedAgent) {
    record.swarmDiscoveryAttempt = 0;
    record.swarmDiscoveryNextAt = 0;
  }

  function scheduleSwarmDiscovery(record: TrackedAgent, now: number) {
    if (!prefs.showAgentSwarmBadge || !isAntigravityRecord(record) || isRecordRunning(record)) {
      resetSwarmDiscovery(record);
      return;
    }
    if (record.swarmDiscoveryAttempt < SWARM_DISCOVERY_PROBE_DELAYS_MS.length) {
      const delay = SWARM_DISCOVERY_PROBE_DELAYS_MS[record.swarmDiscoveryAttempt];
      record.swarmDiscoveryAttempt += 1;
      record.swarmDiscoveryNextAt = now + delay;
    } else {
      // Exhausted bounded discovery probes; pause until snapshot change, surface mount, or pref toggle.
      record.swarmDiscoveryNextAt = 0;
    }
  }

  function isSwarmDiscoveryDue(record: TrackedAgent, now: number): boolean {
    return (
      prefs.showAgentSwarmBadge &&
      isAntigravityRecord(record) &&
      Boolean(record.lastTelemetry?.found) &&
      !record.lastTelemetry?.hasSwarm &&
      !record.lastSwarm?.active &&
      record.swarmDiscoveryNextAt > 0 &&
      now >= record.swarmDiscoveryNextAt
    );
  }

  function canAttemptSwarm(record: TrackedAgent, now: number): boolean {
    if (record.swarmConsecutiveErrors === 0) return true;
    return record.swarmNextRetryAt > 0 && now >= record.swarmNextRetryAt;
  }

  function scheduleSwarmBackoff(record: TrackedAgent, now: number) {
    if (record.swarmConsecutiveErrors < IDLE_BACKOFF_DELAYS_MS.length) {
      const delay = IDLE_BACKOFF_DELAYS_MS[record.swarmConsecutiveErrors];
      record.swarmConsecutiveErrors += 1;
      record.swarmNextRetryAt = now + delay;
    } else if (isRecordRunning(record)) {
      record.swarmConsecutiveErrors += 1;
      record.swarmNextRetryAt = now + IDLE_BACKOFF_DELAYS_MS[IDLE_BACKOFF_DELAYS_MS.length - 1];
    } else {
      // Exhausted bounded retries on an idle agent; pause until snapshot change or popover/panel open.
      record.swarmNextRetryAt = 0;
    }
  }

  function scheduleIdleBackoff(record: TrackedAgent, now: number) {
    if (isRecordRunning(record)) {
      resetIdleBackoff(record);
      return;
    }
    if (record.retryAttempt < IDLE_BACKOFF_DELAYS_MS.length) {
      const delay = IDLE_BACKOFF_DELAYS_MS[record.retryAttempt];
      record.retryAttempt += 1;
      record.nextRetryAt = now + delay;
    } else {
      record.nextRetryAt = 0;
    }
  }

  function removeFromDueQueues(record: TrackedAgent) {
    if (record.queuedPriority !== null) {
      fifoDelete(dueQueues[record.queuedPriority], record.id);
      record.queuedPriority = null;
    }
  }

  function enqueueInBucket(record: TrackedAgent, priority: QueuePriority) {
    if (record.queuedPriority === priority) return;
    if (record.queuedPriority !== null) {
      fifoDelete(dueQueues[record.queuedPriority], record.id);
    }
    fifoPush(dueQueues[priority], record.id);
    record.queuedPriority = priority;
  }

  function isStaleWakeEntry(entry: WakeHeapEntry): boolean {
    const record = tracked.get(entry.agentId);
    return !record || record.scheduleVersion !== entry.version || record.scheduledWakeAt !== entry.dueAt;
  }

  function heapSiftUp(index: number) {
    let idx = index;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (wakeHeap[parent].dueAt <= wakeHeap[idx].dueAt) break;
      const tmp = wakeHeap[parent];
      wakeHeap[parent] = wakeHeap[idx];
      wakeHeap[idx] = tmp;
      idx = parent;
    }
  }

  function heapSiftDown(index: number) {
    let idx = index;
    const len = wakeHeap.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && wakeHeap[left].dueAt < wakeHeap[smallest].dueAt) smallest = left;
      if (right < len && wakeHeap[right].dueAt < wakeHeap[smallest].dueAt) smallest = right;
      if (smallest === idx) break;
      const tmp = wakeHeap[idx];
      wakeHeap[idx] = wakeHeap[smallest];
      wakeHeap[smallest] = tmp;
      idx = smallest;
    }
  }

  function heapPop(): WakeHeapEntry | undefined {
    if (wakeHeap.length === 0) return undefined;
    const top = wakeHeap[0];
    const last = wakeHeap.pop();
    if (wakeHeap.length > 0 && last) {
      wakeHeap[0] = last;
      heapSiftDown(0);
    }
    return top;
  }

  function compactWakeHeapIfNeeded() {
    const threshold = Math.max(256, tracked.size * 4);
    if (wakeHeap.length <= threshold) return;
    let write = 0;
    for (let i = 0; i < wakeHeap.length; i += 1) {
      const entry = wakeHeap[i];
      if (!isStaleWakeEntry(entry)) {
        wakeHeap[write] = entry;
        write += 1;
      }
    }
    wakeHeap.length = write;
    for (let i = Math.floor(wakeHeap.length / 2) - 1; i >= 0; i -= 1) {
      heapSiftDown(i);
    }
  }

  function clearWakeTimer() {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    nextScheduledWakeAt = 0;
  }

  function armWakeTimer(dueAt: number, now: number) {
    if (disposed) return;
    if (wakeTimer !== null && nextScheduledWakeAt > 0 && nextScheduledWakeAt <= dueAt) {
      return;
    }
    clearWakeTimer();
    nextScheduledWakeAt = dueAt;
    const delay = Math.max(1, Math.min(dueAt - now, MAX_TIMEOUT_DELAY_MS));
    wakeTimer = setTimeout(onWakeTimer, delay);
  }

  function cancelScheduledWake(record: TrackedAgent) {
    if (record.scheduledWakeAt === 0) return;
    record.scheduledWakeAt = 0;
    record.scheduleVersion += 1;
  }

  function scheduleRecordWake(record: TrackedAgent, dueAt: number, now: number) {
    if (record.scheduledWakeAt === dueAt) {
      if (wakeTimer === null || nextScheduledWakeAt === 0 || dueAt < nextScheduledWakeAt) {
        armWakeTimer(dueAt, now);
      }
      return;
    }
    record.scheduledWakeAt = dueAt;
    record.scheduleVersion += 1;
    wakeHeap.push({ agentId: record.id, dueAt, version: record.scheduleVersion });
    heapSiftUp(wakeHeap.length - 1);
    compactWakeHeapIfNeeded();
    armWakeTimer(dueAt, now);
  }

  interface ScheduleResult {
    priority: QueuePriority | null;
    nextAt: number | null;
  }

  function computeTelemetrySchedule(record: TrackedAgent, now: number): ScheduleResult {
    if (!prefs.showAgentContextBar && !prefs.showAgentSwarmBadge) {
      return { priority: null, nextAt: null };
    }
    if (hub.hasActiveSurface(record.id, "telemetry")) {
      return { priority: null, nextAt: null };
    }
    const running = isRecordRunning(record);
    if (running) {
      if (record.needsRefresh || record.lastTelemetryFetchedAt === 0) {
        return { priority: 0, nextAt: null };
      }
      const dueAt = record.lastTelemetryFetchedAt + RUNNING_POLL_MS;
      return now >= dueAt ? { priority: 1, nextAt: null } : { priority: null, nextAt: dueAt };
    }
    if (record.needsRefresh || record.lastTelemetryFetchedAt === 0) {
      return { priority: 2, nextAt: null };
    }
    if (record.nextRetryAt > 0) {
      return now >= record.nextRetryAt
        ? { priority: 3, nextAt: null }
        : { priority: null, nextAt: record.nextRetryAt };
    }
    return { priority: null, nextAt: null };
  }

  function computeSwarmSchedule(record: TrackedAgent, now: number): ScheduleResult {
    if (!prefs.showAgentSwarmBadge) {
      return { priority: null, nextAt: null };
    }
    if (hub.hasActiveSurface(record.id, "swarm")) {
      return { priority: null, nextAt: null };
    }
    const knownSwarm = Boolean(record.lastTelemetry?.hasSwarm || record.lastSwarm?.active);
    if (knownSwarm) {
      if (record.swarmConsecutiveErrors > 0) {
        if (record.swarmNextRetryAt === 0) {
          return { priority: null, nextAt: null };
        }
        if (now < record.swarmNextRetryAt) {
          return { priority: null, nextAt: record.swarmNextRetryAt };
        }
      }
      if (!record.lastSwarm || !record.lastSwarm.active) {
        return { priority: record.swarmConsecutiveErrors === 0 ? 1 : 3, nextAt: null };
      }
      const running = isRecordRunning(record);
      const interval = running ? RUNNING_POLL_MS : ACTIVE_SWARM_POLL_MS;
      const dueAt = record.lastSwarmFetchedAt + interval;
      if (now >= dueAt) {
        return { priority: running ? 1 : 3, nextAt: null };
      }
      return { priority: null, nextAt: dueAt };
    }
    if (
      isAntigravityRecord(record) &&
      record.lastTelemetry?.found &&
      record.swarmDiscoveryNextAt > 0
    ) {
      return now >= record.swarmDiscoveryNextAt
        ? { priority: 3, nextAt: null }
        : { priority: null, nextAt: record.swarmDiscoveryNextAt };
    }
    return { priority: null, nextAt: null };
  }

  function syncRecordSchedule(record: TrackedAgent, now: number) {
    if (disposed || tracked.get(record.id) !== record) {
      removeFromDueQueues(record);
      cancelScheduledWake(record);
      return;
    }
    if (record.inFlightGeneration === record.generation) {
      removeFromDueQueues(record);
      cancelScheduledWake(record);
      return;
    }
    const t = computeTelemetrySchedule(record, now);
    const s = computeSwarmSchedule(record, now);
    const immediatePriority: QueuePriority | null =
      t.priority !== null && s.priority !== null
        ? (Math.min(t.priority, s.priority) as QueuePriority)
        : t.priority !== null
          ? t.priority
          : s.priority;
    if (immediatePriority !== null) {
      enqueueInBucket(record, immediatePriority);
      cancelScheduledWake(record);
      return;
    }
    removeFromDueQueues(record);
    const nextAt =
      t.nextAt !== null && s.nextAt !== null
        ? Math.min(t.nextAt, s.nextAt)
        : t.nextAt !== null
          ? t.nextAt
          : s.nextAt;
    if (nextAt !== null) {
      scheduleRecordWake(record, nextAt, now);
    } else {
      cancelScheduledWake(record);
    }
  }

  function onWakeTimer() {
    wakeTimer = null;
    nextScheduledWakeAt = 0;
    if (disposed) return;
    const now = Date.now();
    while (wakeHeap.length > 0) {
      const top = wakeHeap[0];
      if (isStaleWakeEntry(top)) {
        heapPop();
        continue;
      }
      if (top.dueAt > now) break;
      heapPop();
      const record = tracked.get(top.agentId);
      if (!record) continue;
      record.scheduledWakeAt = 0;
      syncRecordSchedule(record, now);
    }
    while (wakeHeap.length > 0 && isStaleWakeEntry(wakeHeap[0])) {
      heapPop();
    }
    if (wakeHeap.length > 0) {
      armWakeTimer(wakeHeap[0].dueAt, now);
    }
    drainQueue();
  }

  // Synchronize pill state whenever Popover, Agent Panel, or background polling resolves fresh data
  const unsubHubTelemetry = hub.subscribeTelemetry((agentId, data, targetKey, generation) => {
    if (disposed) return;
    const record = tracked.get(agentId);
    if (!record || record.targetKey !== targetKey || record.generation !== generation) return;
    record.lastTelemetry = data;
    const now = Date.now();
    record.lastTelemetryFetchedAt = now;
    record.needsRefresh = false;
    if (data.hasSwarm) {
      resetSwarmDiscovery(record);
    } else {
      record.lastSwarm = null;
      resetSwarmBackoff(record);
      if (
        data.found &&
        prefs.showAgentSwarmBadge &&
        isAntigravityRecord(record) &&
        !isRecordRunning(record) &&
        record.swarmDiscoveryNextAt === 0 &&
        record.swarmDiscoveryAttempt < SWARM_DISCOVERY_PROBE_DELAYS_MS.length
      ) {
        scheduleSwarmDiscovery(record, now);
      } else if (!data.found || isRecordRunning(record)) {
        resetSwarmDiscovery(record);
      }
    }
    if (data.found) {
      resetIdleBackoff(record);
    } else if (!isRecordRunning(record) && record.nextRetryAt === 0 && record.retryAttempt < IDLE_BACKOFF_DELAYS_MS.length) {
      scheduleIdleBackoff(record, now);
    }
    syncPillsFor(record);
    syncRecordSchedule(record, now);
    drainQueue();
  });

  const unsubHubSwarm = hub.subscribeSwarm((agentId, data, targetKey, generation) => {
    if (disposed) return;
    const record = tracked.get(agentId);
    if (!record || record.targetKey !== targetKey || record.generation !== generation) return;
    const now = Date.now();
    record.lastSwarm = data;
    record.lastSwarmFetchedAt = now;
    if (data.active) {
      resetSwarmBackoff(record);
      resetSwarmDiscovery(record);
      if (record.lastTelemetry && !record.lastTelemetry.hasSwarm) {
        record.lastTelemetry = { ...record.lastTelemetry, hasSwarm: true };
      }
    } else if (record.lastTelemetry?.hasSwarm) {
      // Transient `active: false` (e.g. `members.json` mid-write) while telemetry reports swarm: retry with bounded backoff.
      scheduleSwarmBackoff(record, now);
    } else {
      resetSwarmBackoff(record);
      if (isAntigravityRecord(record) && record.lastTelemetry?.found && record.swarmDiscoveryNextAt === 0) {
        scheduleSwarmDiscovery(record, now);
      }
    }
    syncPillsFor(record);
    syncRecordSchedule(record, now);
    drainQueue();
  });

  const unsubSurfaceAcquired = hub.subscribeSurfaceAcquired((agentId, kind) => {
    if (disposed) return;
    const record = tracked.get(agentId);
    if (!record) return;
    // Reset backoff/discovery for the opened surface so fresh surface checks immediately recover missed/inactive Swarm.
    if (kind === "telemetry") {
      resetIdleBackoff(record);
      resetSwarmDiscovery(record);
      if (record.lastTelemetry?.hasSwarm && !record.lastSwarm?.active) {
        resetSwarmBackoff(record);
      }
    } else {
      resetSwarmBackoff(record);
      resetSwarmDiscovery(record);
    }
    syncRecordSchedule(record, Date.now());
  });

  const unsubSurfaceReleased = hub.subscribeSurfaceReleased((agentId) => {
    if (disposed) return;
    const record = tracked.get(agentId);
    if (!record) return;
    syncRecordSchedule(record, Date.now());
    drainQueue();
  });

  function removeAgent(agentId: string) {
    const existing = tracked.get(agentId);
    if (!existing) return;
    removeFromDueQueues(existing);
    cancelScheduledWake(existing);
    removeAllContextPills(existing);
    removeSwarmPill(existing);
    tracked.delete(agentId);
    hub.unregisterTrackedAgent(agentId);
    hub.removeAgent(agentId);
  }

  interface PendingWork {
    record: TrackedAgent;
    priority: QueuePriority;
    wantTelemetry: boolean;
    wantSwarm: boolean;
  }

  function popFromBucket(prio: QueuePriority, now: number): PendingWork | null {
    const bucket = dueQueues[prio];
    while (bucket.present.size > 0) {
      const agentId = fifoPop(bucket);
      if (agentId === undefined) break;
      const record = tracked.get(agentId);
      if (!record) continue;
      if (record.queuedPriority === prio) {
        record.queuedPriority = null;
      }
      if (record.inFlightGeneration === record.generation) continue;

      const t = computeTelemetrySchedule(record, now);
      const s = computeSwarmSchedule(record, now);
      if (t.priority === null && s.priority === null) {
        const nextAt =
          t.nextAt !== null && s.nextAt !== null
            ? Math.min(t.nextAt, s.nextAt)
            : t.nextAt !== null
              ? t.nextAt
              : s.nextAt;
        if (nextAt !== null) scheduleRecordWake(record, nextAt, now);
        else cancelScheduledWake(record);
        continue;
      }

      const actualPrio: QueuePriority =
        t.priority !== null && s.priority !== null
          ? (Math.min(t.priority, s.priority) as QueuePriority)
          : t.priority !== null
            ? t.priority
            : (s.priority as QueuePriority);

      if (actualPrio > prio) {
        enqueueInBucket(record, actualPrio);
        continue;
      }

      cancelScheduledWake(record);
      return {
        record,
        priority: actualPrio,
        wantTelemetry: t.priority !== null,
        wantSwarm: s.priority !== null,
      };
    }
    return null;
  }

  function popNextCandidate(now: number): PendingWork | null {
    // Anti-starvation fairness:
    // 1. After 4 consecutive high-priority (0..1) dispatches, grant 1 fair slot to lower buckets (2..3),
    //    alternating `nextFairLowBucket` between 2 and 3 so neither starves the other.
    // 2. When 0..1 are empty, after 4 consecutive bucket-2 dispatches, grant 1 fair slot to bucket 3
    //    so sustained idle bootstrap/snapshot churn can never starve Swarm discovery probes.
    const hasLow = dueQueues[2].present.size > 0 || dueQueues[3].present.size > 0;
    const preferLow =
      consecutiveHighPriorityPops >= MAX_CONSECUTIVE_HIGH_PRIORITY_POPS && hasLow;
    const preferBucket3 =
      !preferLow &&
      consecutiveBucket2Pops >= MAX_CONSECUTIVE_HIGH_PRIORITY_POPS &&
      dueQueues[3].present.size > 0;
    const otherLowBucket: 2 | 3 = nextFairLowBucket === 2 ? 3 : 2;
    const order: readonly QueuePriority[] = preferLow
      ? [nextFairLowBucket, otherLowBucket, 0, 1]
      : preferBucket3
        ? [0, 1, 3, 2]
        : [0, 1, 2, 3];

    for (const prio of order) {
      const work = popFromBucket(prio, now);
      if (!work) continue;
      if (work.priority <= 1) {
        consecutiveHighPriorityPops = Math.min(
          MAX_CONSECUTIVE_HIGH_PRIORITY_POPS,
          consecutiveHighPriorityPops + 1,
        );
      } else {
        consecutiveHighPriorityPops = 0;
        if (work.priority === 2) {
          consecutiveBucket2Pops = Math.min(
            MAX_CONSECUTIVE_HIGH_PRIORITY_POPS,
            consecutiveBucket2Pops + 1,
          );
          nextFairLowBucket = 3;
        } else {
          consecutiveBucket2Pops = 0;
          nextFairLowBucket = 2;
        }
      }
      return work;
    }
    return null;
  }

  function resyncGenerationAfterSupersede(record: TrackedAgent) {
    hub.registerTrackedAgent(record.id);
    const synced = hub.setAgentMeta(record.id, {
      targetKey: record.targetKey,
      provider: record.provider,
      sessionId: record.sessionId,
      cwd: record.cwd,
    });
    record.generation = synced.generation;
  }

  async function runRefresh(work: PendingWork) {
    const { record, wantTelemetry, wantSwarm } = work;
    const reqTargetKey = record.targetKey;
    const reqGen = record.generation;
    const reqProvider = record.provider;
    const reqSessionId = record.sessionId;
    const reqCwd = record.cwd;
    const isStillCurrent = () =>
      !disposed &&
      tracked.get(record.id) === record &&
      record.targetKey === reqTargetKey &&
      record.generation === reqGen;

    activeRefreshCount += 1;
    record.inFlightGeneration = reqGen;
    if (wantTelemetry) {
      record.needsRefresh = false;
      record.nextRetryAt = 0;
    }

    try {
      let telemetryData = record.lastTelemetry;
      let telemetryRefreshed = false;
      if (wantTelemetry && !hub.hasActiveSurface(record.id, "telemetry")) {
        telemetryData = await hub.fetchTelemetry(
          record.id,
          reqTargetKey,
          () =>
            client.rpc(agentTelemetry, {
              agentId: record.id,
              provider: reqProvider,
              ...(reqSessionId ? { sessionId: reqSessionId } : {}),
              ...(reqCwd ? { cwd: reqCwd } : {}),
            }),
          { ttlMs: RUNNING_POLL_MS - 300, generation: reqGen },
        );
        if (!isStillCurrent()) return;
        telemetryRefreshed = true;
        record.lastTelemetry = telemetryData;
        const now = Date.now();
        record.lastTelemetryFetchedAt = now;
        if (telemetryData.found) {
          resetIdleBackoff(record);
        } else if (record.nextRetryAt === 0) {
          scheduleIdleBackoff(record, now);
        }
        if (telemetryData.hasSwarm) {
          resetSwarmDiscovery(record);
        } else if (
          telemetryData.found &&
          prefs.showAgentSwarmBadge &&
          isAntigravityRecord(record) &&
          !isRecordRunning(record) &&
          record.swarmDiscoveryNextAt === 0 &&
          record.swarmDiscoveryAttempt < SWARM_DISCOVERY_PROBE_DELAYS_MS.length
        ) {
          scheduleSwarmDiscovery(record, now);
        } else if (!telemetryData.found || isRecordRunning(record)) {
          resetSwarmDiscovery(record);
        }
      }

      const nowForSwarm = Date.now();
      const knownSwarm = Boolean(telemetryData?.hasSwarm || record.lastSwarm?.active);
      const discoveryProbe = !knownSwarm && isSwarmDiscoveryDue(record, nowForSwarm);
      const swarmDueAfterTelemetry =
        wantSwarm ||
        discoveryProbe ||
        (prefs.showAgentSwarmBadge &&
          knownSwarm &&
          !hub.hasActiveSurface(record.id, "swarm") &&
          canAttemptSwarm(record, nowForSwarm) &&
          (!record.lastSwarm ||
            !record.lastSwarm.active ||
            nowForSwarm - record.lastSwarmFetchedAt >=
              (isRecordRunning(record) ? RUNNING_POLL_MS : ACTIVE_SWARM_POLL_MS)));

      if (
        swarmDueAfterTelemetry &&
        prefs.showAgentSwarmBadge &&
        !hub.hasActiveSurface(record.id, "swarm") &&
        ((knownSwarm && canAttemptSwarm(record, nowForSwarm)) || discoveryProbe)
      ) {
        const prevSwarmErrors = record.swarmConsecutiveErrors;
        const prevDiscoveryAttempt = record.swarmDiscoveryAttempt;
        record.swarmNextRetryAt = 0;
        if (discoveryProbe) {
          record.swarmDiscoveryNextAt = 0;
        }
        try {
          const swarmData = await hub.fetchSwarm(
            record.id,
            reqTargetKey,
            10,
            () =>
              client.rpc(agentSwarm, {
                agentId: record.id,
                provider: reqProvider,
                ...(reqSessionId ? { sessionId: reqSessionId } : {}),
                boardLimit: 10,
              }),
            { ttlMs: RUNNING_POLL_MS - 300, generation: reqGen },
          );
          if (!isStillCurrent()) return;
          const now = Date.now();
          record.lastSwarm = swarmData;
          record.lastSwarmFetchedAt = now;
          if (swarmData.active) {
            resetSwarmBackoff(record);
            resetSwarmDiscovery(record);
            if (record.lastTelemetry && !record.lastTelemetry.hasSwarm) {
              record.lastTelemetry = { ...record.lastTelemetry, hasSwarm: true };
            }
          } else if (record.lastTelemetry?.hasSwarm) {
            // Avoid double-advancing backoff when `unsubHubSwarm` already scheduled it on fresh resolution.
            if (record.swarmConsecutiveErrors === prevSwarmErrors && record.swarmNextRetryAt === 0) {
              scheduleSwarmBackoff(record, now);
            }
          } else {
            resetSwarmBackoff(record);
            if (
              isAntigravityRecord(record) &&
              record.lastTelemetry?.found &&
              record.swarmDiscoveryAttempt === prevDiscoveryAttempt &&
              record.swarmDiscoveryNextAt === 0
            ) {
              scheduleSwarmDiscovery(record, now);
            }
          }
        } catch (swarmError) {
          if (!isStillCurrent()) return;
          const now = Date.now();
          record.lastSwarmFetchedAt = now;
          if (swarmError instanceof SupersededAgentQueryError) {
            // Defensively resync generation + apply backoff so a supersede can never spin in a tight loop.
            resyncGenerationAfterSupersede(record);
            if (discoveryProbe) scheduleSwarmDiscovery(record, now);
            else scheduleSwarmBackoff(record, now);
            return;
          }
          if (discoveryProbe) scheduleSwarmDiscovery(record, now);
          else scheduleSwarmBackoff(record, now);
        }
      } else if (telemetryRefreshed && telemetryData && !telemetryData.hasSwarm) {
        if (!isStillCurrent()) return;
        record.lastSwarm = null;
        resetSwarmBackoff(record);
      }

      if (isStillCurrent()) {
        syncPillsFor(record);
      }
    } catch (error) {
      if (!isStillCurrent()) return;
      const now = Date.now();
      record.lastTelemetryFetchedAt = now;
      if (error instanceof SupersededAgentQueryError) {
        // Defensively resync generation + apply backoff so a supersede can never spin in a tight loop.
        resyncGenerationAfterSupersede(record);
        scheduleIdleBackoff(record, now);
        return;
      }
      scheduleIdleBackoff(record, now);
    } finally {
      activeRefreshCount = Math.max(0, activeRefreshCount - 1);
      if (record.inFlightGeneration === reqGen) {
        record.inFlightGeneration = null;
      }
      if (!disposed) {
        if (tracked.get(record.id) === record) {
          syncRecordSchedule(record, Date.now());
        }
        drainQueue();
      }
    }
  }

  function drainQueue() {
    if (disposed || (!prefs.showAgentContextBar && !prefs.showAgentSwarmBadge)) return;
    const now = Date.now();
    while (activeRefreshCount < MAX_CONCURRENT_REFRESHES) {
      const next = popNextCandidate(now);
      if (!next) break;
      void runRefresh(next);
    }
  }

  function upsertAgent(agent: PaseoAgent, deferDrain = false) {
    if (disposed) return;
    if (agent.archivedAt || agent.background || agent.internal || !agent.workspaceId) {
      removeAgent(agent.id);
      return;
    }

    const sessionId = extractSessionIdHint(agent);
    const nextTargetKey = buildAgentTargetKey(agent.provider, sessionId, agent.cwd);
    hub.registerTrackedAgent(agent.id);
    const metaResult = hub.setAgentMeta(agent.id, {
      targetKey: nextTargetKey,
      provider: agent.provider,
      sessionId,
      cwd: agent.cwd,
    });

    const now = Date.now();
    const existing = tracked.get(agent.id);
    if (existing) {
      const workspaceChanged = existing.workspaceId !== agent.workspaceId;
      const targetChanged = existing.targetKey !== nextTargetKey || metaResult.changed;
      const snapshotChanged =
        workspaceChanged ||
        existing.status !== agent.status ||
        existing.updatedAt !== agent.updatedAt;

      existing.workspaceId = agent.workspaceId;
      existing.provider = agent.provider;
      existing.cwd = agent.cwd;
      existing.sessionId = sessionId;
      existing.status = agent.status;
      existing.updatedAt = agent.updatedAt;

      if (workspaceChanged) {
        removeAllContextPills(existing);
        removeSwarmPill(existing);
      }

      if (targetChanged) {
        // Bug #5 fence: immediately advance generation, clear stale metrics, and schedule fresh fetch
        // even if an older fetch for the previous native session is still in flight.
        existing.targetKey = nextTargetKey;
        existing.generation = metaResult.generation;
        existing.lastTelemetry = null;
        existing.lastSwarm = null;
        existing.lastTelemetryFetchedAt = 0;
        existing.lastSwarmFetchedAt = 0;
        existing.needsRefresh = true;
        resetIdleBackoff(existing);
        resetSwarmBackoff(existing);
        resetSwarmDiscovery(existing);
      } else if (snapshotChanged) {
        existing.needsRefresh = true;
        resetIdleBackoff(existing);
        resetSwarmBackoff(existing);
        resetSwarmDiscovery(existing);
      }

      syncPillsFor(existing);
      if (targetChanged || snapshotChanged) {
        syncRecordSchedule(existing, now);
        if (!deferDrain) {
          drainQueue();
        }
      }
      return;
    }

    const record: TrackedAgent = {
      id: agent.id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      cwd: agent.cwd,
      sessionId,
      targetKey: nextTargetKey,
      generation: metaResult.generation,
      status: agent.status,
      updatedAt: agent.updatedAt,
      contextPills: new Map(),
      swarmPill: null,
      lastTelemetry: null,
      lastSwarm: null,
      lastTelemetryFetchedAt: 0,
      lastSwarmFetchedAt: 0,
      needsRefresh: true,
      retryAttempt: 0,
      nextRetryAt: 0,
      swarmConsecutiveErrors: 0,
      swarmNextRetryAt: 0,
      swarmDiscoveryAttempt: 0,
      swarmDiscoveryNextAt: 0,
      queuedPriority: null,
      scheduledWakeAt: 0,
      scheduleVersion: 0,
      inFlightGeneration: null,
    };
    tracked.set(agent.id, record);
    syncPillsFor(record);
    syncRecordSchedule(record, now);
    if (!deferDrain) {
      drainQueue();
    }
  }

  // Subscribe to host preferences (default ON; reacts immediately when flipped in Settings or Agents tab)
  const prefsSub = client.subscribe(
    watchPreferences,
    {},
    (next) => {
      if (disposed) return;
      const nextPrefs: Preferences = { ...DEFAULT_PREFERENCES, ...next };
      const contextTurnedOn = !prefs.showAgentContextBar && nextPrefs.showAgentContextBar;
      const swarmTurnedOn = !prefs.showAgentSwarmBadge && nextPrefs.showAgentSwarmBadge;
      const turnedOn = contextTurnedOn || swarmTurnedOn;
      prefs = nextPrefs;
      syncAllPills();
      const now = Date.now();
      if (!prefs.showAgentContextBar && !prefs.showAgentSwarmBadge) {
        clearWakeTimer();
        wakeHeap.length = 0;
        consecutiveHighPriorityPops = 0;
        consecutiveBucket2Pops = 0;
        nextFairLowBucket = 2;
        for (const bucket of dueQueues) fifoClear(bucket);
        for (const record of tracked.values()) {
          record.queuedPriority = null;
          cancelScheduledWake(record);
        }
        return;
      }
      for (const record of tracked.values()) {
        if (swarmTurnedOn) {
          resetSwarmBackoff(record);
          resetSwarmDiscovery(record);
          if (
            isAntigravityRecord(record) &&
            record.lastTelemetry?.found &&
            !record.lastTelemetry.hasSwarm &&
            !record.lastSwarm?.active &&
            !isRecordRunning(record)
          ) {
            record.swarmDiscoveryNextAt = now;
          }
        }
        if (turnedOn && (isRecordRunning(record) || record.lastTelemetryFetchedAt === 0 || !record.lastTelemetry?.found)) {
          record.needsRefresh = true;
          resetIdleBackoff(record);
        }
        syncRecordSchedule(record, now);
      }
      drainQueue();
    },
    {
      onClosed: () => {
        // Paseo auto-resubscribes on reconnect; retain last known preferences.
      },
    },
  );
  void prefsSub.ready.catch(() => undefined);

  // Initial paginated fetch + live agent_update subscription for all active non-archived agents
  void (async () => {
    try {
      const first = await client.paseo.agents.list({
        filter: { includeArchived: false },
        page: { limit: 200 },
        subscribe: {},
      });
      if (disposed) {
        await first.subscription.release().catch(() => undefined);
        return;
      }
      agentSub = first.subscription;
      for (const entry of first.entries) {
        upsertAgent(entry.agent, true);
      }
      drainQueue();
      unsubAgentObserver = first.subscription.subscribe({
        snapshot(snap) {
          if (disposed) return;
          const snapIds = new Set<string>();
          for (const entry of snap.entries) {
            snapIds.add(entry.agent.id);
            upsertAgent(entry.agent, true);
          }
          if (!snap.pageInfo.hasMore) {
            for (const existingId of [...tracked.keys()]) {
              if (!snapIds.has(existingId)) removeAgent(existingId);
            }
          }
          drainQueue();
        },
        update(message) {
          if (disposed || message.type !== "agent_update") return;
          const payload = message.payload;
          if (payload.kind === "remove") {
            removeAgent(payload.agentId);
          } else if (payload.kind === "upsert") {
            upsertAgent(payload.agent);
          }
        },
        error() {
          // Transient stream errors are recovered automatically by OwnedSubscription.
        },
      });

      let cursor = first.pageInfo.hasMore ? first.pageInfo.nextCursor : null;
      let pageCount = 1;
      while (!disposed && cursor && pageCount < MAX_AGENT_PAGES) {
        const next = await client.paseo.agents.list({
          filter: { includeArchived: false },
          page: { limit: 200, cursor },
        });
        if (disposed) return;
        for (const entry of next.entries) {
          upsertAgent(entry.agent, true);
        }
        drainQueue();
        cursor = next.pageInfo.hasMore ? next.pageInfo.nextCursor : null;
        pageCount += 1;
      }

      drainQueue();
    } catch {
      // Host unavailable or disconnected at startup; pills remain idle without crashing plugin.
    }
  })();

  return {
    ContextPopover,
    SwarmPopover,
    ContextSidebarPanel,
    SwarmSidebarPanel,
    async dispose() {
      disposed = true;
      clearWakeTimer();
      wakeHeap.length = 0;
      consecutiveHighPriorityPops = 0;
      consecutiveBucket2Pops = 0;
      nextFairLowBucket = 2;
      for (const bucket of dueQueues) fifoClear(bucket);
      unsubAgentObserver?.();
      unsubAgentObserver = null;
      unsubHubTelemetry();
      unsubHubSwarm();
      unsubSurfaceAcquired();
      unsubSurfaceReleased();
      for (const record of tracked.values()) {
        removeAllContextPills(record);
        removeSwarmPill(record);
      }
      retainedPillInstances.clear();
      tracked.clear();
      hub.clear();
      await Promise.allSettled([
        agentSub?.release() ?? Promise.resolve(),
        prefsSub.release(),
      ]);
      agentSub = null;
    },
  };
}

function LiquidGlassExpandFab({
  theme,
  label,
  compact = false,
  onPress,
}: {
  theme: PluginButtonContentProps["theme"];
  label: string;
  compact?: boolean;
  onPress(): void;
}) {
  const c = theme.colors;
  const [hovered, setHovered] = useState(false);
  const dark = isDarkColor(c.surface0);
  const size = compact ? 30 : 38;
  const radius = size / 2;

  const bg = dark
    ? withAlpha(c.surface2, hovered ? 0.84 : 0.68)
    : withAlpha(c.surface1, hovered ? 0.90 : 0.76);
  const border = dark
    ? withAlpha(c.foreground, hovered ? 0.28 : 0.16)
    : withAlpha(c.foreground, hovered ? 0.20 : 0.12);
  const specular = dark
    ? withAlpha(c.foreground, hovered ? 0.32 : 0.20)
    : withAlpha(c.surface0, 0.94);
  const shadow = dark
    ? withAlpha(c.surface0, 0.58)
    : withAlpha(c.foreground, 0.18);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      hitSlop={6}
      {...webTitleProps(label)}
      style={({ pressed }) => [
        {
          width: size,
          height: size,
          borderRadius: radius,
          borderWidth: 1,
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "auto",
        },
        webLiquidGlassFabStyle({ bg, border, shadow, specular, hovered, pressed }),
      ]}
    >
      <Icon name="Plus" size={compact ? 15 : 17} color={c.foreground} />
    </Pressable>
  );
}

function SidebarIconButton({
  theme,
  label,
  name,
  icon,
  iconColor,
  busy = false,
  disabled = false,
  onPress,
}: {
  theme: PluginButtonContentProps["theme"];
  label: string;
  name?: string;
  icon?: PluginIcon;
  iconColor?: string;
  busy?: boolean;
  disabled?: boolean;
  onPress(): void;
}) {
  const c = theme.colors;
  const [hovered, setHovered] = useState(false);
  const inactive = disabled || busy;
  const color = iconColor ?? c.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      hitSlop={4}
      {...webTitleProps(label)}
      style={({ pressed }) => ({
        width: 28,
        height: 28,
        borderRadius: 7,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered || pressed ? withAlpha(c.foreground, 0.08) : "transparent",
        opacity: inactive ? 0.45 : pressed ? 0.72 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={color} />
      ) : icon !== undefined ? (
        <Icon icon={icon} size={14} color={color} />
      ) : name ? (
        <Icon name={name} size={14} color={color} />
      ) : null}
    </Pressable>
  );
}

type FullPanelKind = "context" | "swarm";

interface AgentSidebarPanelBodyProps {
  theme: PluginAgentPanelProps["theme"];
  host: PluginAgentPanelProps["host"];
  layout: PluginAgentPanelProps["layout"];
  workspaceId?: string;
  params: { agentId?: string };
  agentId?: string;
  actions: AgentWidgetActions;
  inModal?: boolean;
  onSwitchPanel?: (next: FullPanelKind) => void;
  onBeforeNavigate?: () => void;
}

function AgentFullPanelModal({
  modalPanel,
  theme,
  host,
  layout,
  workspaceId,
  agentId,
  actions,
  onSwitchPanel,
  onCloseAll,
}: {
  modalPanel: FullPanelKind | null;
  theme: PluginButtonContentProps["theme"];
  host: PluginButtonContentProps["host"];
  layout: PluginButtonContentProps["layout"];
  workspaceId: string;
  agentId: string;
  actions: AgentWidgetActions;
  onSwitchPanel(next: FullPanelKind): void;
  onCloseAll(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const isSwarm = modalPanel === "swarm";

  return (
    <Modal
      title={isSwarm ? t("agentWidget.swarmPanelTitle") : t("agentWidget.contextPanelTitle")}
      icon={
        isSwarm ? (
          <ProviderLogo provider="antigravity" size={16} />
        ) : (
          <Icon icon={CONTEXT_RING_STATIC_ICON} size={16} color={c.accent} />
        )
      }
      open={modalPanel !== null}
      onOpenChange={(next) => {
        if (!next) onCloseAll();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>
        {modalPanel === "context" ? (
          <AgentContextSidebarPanelBody
            theme={theme}
            host={host}
            layout={layout}
            workspaceId={workspaceId}
            params={{ agentId }}
            agentId={agentId}
            actions={actions}
            inModal
            onSwitchPanel={onSwitchPanel}
            onBeforeNavigate={onCloseAll}
          />
        ) : modalPanel === "swarm" ? (
          <AgentSwarmSidebarPanelBody
            theme={theme}
            host={host}
            layout={layout}
            workspaceId={workspaceId}
            params={{ agentId }}
            agentId={agentId}
            actions={actions}
            inModal
            onSwitchPanel={onSwitchPanel}
            onBeforeNavigate={onCloseAll}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function createAgentContextPopover(
  actions: AgentWidgetActions,
  pillKind: ContextPillSlot,
  pillInstanceId: number,
): ComponentType<PluginButtonContentProps> {
  return function AgentContextPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent") return null;
    return (
      <AgentContextPopoverBody
        theme={props.theme}
        host={props.host}
        layout={props.layout}
        workspaceId={props.workspaceId}
        agentId={props.agentId}
        pillKind={pillKind}
        pillInstanceId={pillInstanceId}
        close={props.close}
        actions={actions}
      />
    );
  };
}

function AgentContextPopoverBody({
  theme,
  host,
  layout,
  workspaceId,
  agentId,
  pillKind,
  pillInstanceId,
  close,
  actions,
}: {
  theme: PluginButtonContentProps["theme"];
  host: PluginButtonContentProps["host"];
  layout: PluginButtonContentProps["layout"];
  workspaceId: string;
  agentId: string;
  pillKind: ContextPillSlot;
  pillInstanceId: number;
  close(): void;
  actions: AgentWidgetActions;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const { hub, openContextSidebar, openScreen, retainPillInstance } = actions;
  const settings = useSettings(preferencesSettings);
  const fullPanelMode = settings.status === "ready" ? settings.values.fullPanelMode : "modal";
  const [modalPanel, setModalPanel] = useState<FullPanelKind | null>(null);
  const modalOpen = modalPanel !== null;
  const agent = useAgent(agentId);

  useEffect(() => {
    if (!modalOpen) return;
    return retainPillInstance(agentId, pillKind, pillInstanceId);
  }, [agentId, modalOpen, pillInstanceId, pillKind, retainPillInstance]);

  const telemetryQuery = useAgentTelemetry(host.id, agentId, {
    provider: agent?.provider,
    cwd: agent?.cwd,
    active: !modalOpen,
    hub,
  });
  const data = telemetryQuery.data ?? null;
  const { refetch: refetchTelemetry } = telemetryQuery;

  const model = data?.telemetry?.context.latestModel ?? data?.models[0] ?? agent?.model ?? null;
  const pct = data?.telemetry?.context.usedPercent ?? data?.summary?.contextUsedPercent ?? null;
  const isLive = data?.telemetry?.source === "live";
  const expandLabel =
    fullPanelMode === "modal" ? t("agentWidget.openFullModal") : t("agentWidget.openSidebar");

  const onManualRefresh = useCallback(() => {
    hub.invalidateCache(agentId);
    void refetchTelemetry();
  }, [agentId, hub, refetchTelemetry]);

  const onExpandPanel = useCallback(() => {
    if (fullPanelMode === "explorer") {
      close();
      openContextSidebar(workspaceId, agentId);
      return;
    }
    setModalPanel("context");
  }, [agentId, close, fullPanelMode, openContextSidebar, workspaceId]);

  const onCloseModalAll = useCallback(() => {
    setModalPanel(null);
    close();
  }, [close]);

  const onOpenUsage = useCallback(() => {
    close();
    openScreen({ tab: "usage" });
  }, [close, openScreen]);

  return (
    <View
      style={{
        width: layout.compact ? undefined : 396,
        maxWidth: "100%",
        backgroundColor: c.surface0,
      }}
    >
      {/* Minimalist Top Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: 1,
          borderBottomColor: withAlpha(c.border, 0.72),
          backgroundColor: c.surface1,
        }}
      >
        {data?.provider ? (
          <ProviderLogo provider={data.provider} size={15} />
        ) : (
          <Icon
            icon={buildContextRingIcon(pct)}
            size={15}
            color={contextUsageColor(theme, pct)}
          />
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}
          >
            {agent?.title || t("agentWidget.pillTitle")}
          </Text>
          {model || data?.telemetry ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              {model ? (
                <View
                  style={{
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 4,
                    backgroundColor: c.surface0,
                    borderWidth: 1,
                    borderColor: withAlpha(c.border, 0.75),
                    maxWidth: "74%",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={{
                      color: c.foregroundMuted,
                      fontSize: 10,
                      fontFamily: "monospace",
                    }}
                  >
                    {model}
                  </Text>
                </View>
              ) : null}
              {data?.telemetry ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: isLive ? c.statusSuccess : c.foregroundMuted,
                    }}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: isLive ? c.statusSuccess : c.foregroundMuted,
                      fontSize: 10,
                      fontWeight: "600",
                    }}
                  >
                    {isLive ? t("ctx.sourceLive") : t("ctx.sourceHistory")}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <SidebarIconButton
            theme={theme}
            name="RefreshCw"
            label={t("agentWidget.refresh")}
            busy={telemetryQuery.isFetching && !telemetryQuery.isPending}
            onPress={onManualRefresh}
          />
          {!supportsStickyFloatingFab ? (
            <LiquidGlassExpandFab
              theme={theme}
              label={expandLabel}
              compact
              onPress={onExpandPanel}
            />
          ) : null}
        </View>
      </View>

      {/* Body (no inner ScrollView — Paseo's outer popover container owns vertical scrolling) */}
      <View style={{ padding: 12, paddingBottom: supportsStickyFloatingFab ? 56 : 14, gap: 10 }}>
        {telemetryQuery.isPending && !data ? (
          <View style={{ paddingVertical: 32, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : telemetryQuery.isError &&
          !data &&
          !(telemetryQuery.error instanceof SupersededAgentQueryError) ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("agentWidget.error", { message: errorText(telemetryQuery.error) })}
            action={
              <Button
                theme={theme}
                compact
                label={t("status.retry")}
                onPress={onManualRefresh}
              />
            }
          />
        ) : !data?.found || !data.telemetry ? (
          <EmptyTelemetryNotice theme={theme} text={t("agentWidget.waitingForTranscript")} />
        ) : (
          <SessionTelemetryCards
            theme={theme}
            provider={data.provider}
            sessionKey={data.sessionKey}
            telemetry={data.telemetry}
            locale={locale}
            sections={["context", "stats"]}
            compact
            onOpenUsage={data.sessionKey ? onOpenUsage : undefined}
          />
        )}
      </View>

      {/* Floating Bottom-Right Liquid-Glass Expand FAB (Web/Desktop sticky viewport pin) */}
      {supportsStickyFloatingFab ? (
        <View pointerEvents="box-none" style={webStickyFabContainerStyle()}>
          <LiquidGlassExpandFab
            theme={theme}
            label={expandLabel}
            onPress={onExpandPanel}
          />
        </View>
      ) : null}

      <AgentFullPanelModal
        modalPanel={modalPanel}
        theme={theme}
        host={host}
        layout={layout}
        workspaceId={workspaceId}
        agentId={agentId}
        actions={actions}
        onSwitchPanel={setModalPanel}
        onCloseAll={onCloseModalAll}
      />
    </View>
  );
}

function createAgentSwarmPopover(
  actions: AgentWidgetActions,
  pillInstanceId: number,
): ComponentType<PluginButtonContentProps> {
  return function AgentSwarmPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent") return null;
    return (
      <AgentSwarmPopoverBody
        theme={props.theme}
        host={props.host}
        layout={props.layout}
        workspaceId={props.workspaceId}
        agentId={props.agentId}
        pillInstanceId={pillInstanceId}
        close={props.close}
        actions={actions}
      />
    );
  };
}

function AgentSwarmPopoverBody({
  theme,
  host,
  layout,
  workspaceId,
  agentId,
  pillInstanceId,
  close,
  actions,
}: {
  theme: PluginButtonContentProps["theme"];
  host: PluginButtonContentProps["host"];
  layout: PluginButtonContentProps["layout"];
  workspaceId: string;
  agentId: string;
  pillInstanceId: number;
  close(): void;
  actions: AgentWidgetActions;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const { hub, openSwarmSidebar, openScreen, retainPillInstance } = actions;
  const settings = useSettings(preferencesSettings);
  const fullPanelMode = settings.status === "ready" ? settings.values.fullPanelMode : "modal";
  const [modalPanel, setModalPanel] = useState<FullPanelKind | null>(null);
  const modalOpen = modalPanel !== null;
  const agent = useAgent(agentId);

  useEffect(() => {
    if (!modalOpen) return;
    return retainPillInstance(agentId, "swarm", pillInstanceId);
  }, [agentId, modalOpen, pillInstanceId, retainPillInstance]);

  const swarmQuery = useAgentSwarm(host.id, agentId, true, {
    provider: agent?.provider,
    boardLimit: 20,
    active: !modalOpen,
    hub,
  });
  const swarm = swarmQuery.data ?? null;
  const { refetch: refetchSwarm } = swarmQuery;
  const expandLabel =
    fullPanelMode === "modal" ? t("agentWidget.openFullModal") : t("agentWidget.openSidebar");

  const onManualRefresh = useCallback(() => {
    hub.invalidateCache(agentId);
    void refetchSwarm();
  }, [agentId, hub, refetchSwarm]);

  const onExpandPanel = useCallback(() => {
    if (fullPanelMode === "explorer") {
      close();
      openSwarmSidebar(workspaceId, agentId);
      return;
    }
    setModalPanel("swarm");
  }, [agentId, close, fullPanelMode, openSwarmSidebar, workspaceId]);

  const onCloseModalAll = useCallback(() => {
    setModalPanel(null);
    close();
  }, [close]);

  const inspectSession = useCallback(
    (sessionKey: string) => {
      close();
      openScreen({ tab: "sessions", sessionKey });
    },
    [close, openScreen],
  );

  return (
    <View
      style={{
        width: layout.compact ? undefined : 420,
        maxWidth: "100%",
        backgroundColor: c.surface0,
      }}
    >
      {/* Minimalist Top Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: 1,
          borderBottomColor: withAlpha(c.border, 0.72),
          backgroundColor: c.surface1,
        }}
      >
        <ProviderLogo provider="antigravity" size={15} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 13, fontWeight: "600" }}
        >
          {swarm?.title || t("agentWidget.swarmPillTitle")}
        </Text>
        {swarm?.active ? (
          <Badge
            theme={theme}
            label={t("swarm.headSeq", {
              seq: swarm.headSeqUnknown || swarm.headSeq == null ? "—" : swarm.headSeq,
            })}
            tone={swarm.headSeqUnknown || swarm.headSeq == null ? "neutral" : "accent"}
            icon="Activity"
          />
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <SidebarIconButton
            theme={theme}
            name="RefreshCw"
            label={t("agentWidget.refresh")}
            busy={swarmQuery.isFetching && !swarmQuery.isPending}
            onPress={onManualRefresh}
          />
          {!supportsStickyFloatingFab ? (
            <LiquidGlassExpandFab
              theme={theme}
              label={expandLabel}
              compact
              onPress={onExpandPanel}
            />
          ) : null}
        </View>
      </View>

      {/* Body (no inner ScrollView — Paseo's outer popover container owns vertical scrolling) */}
      <View style={{ padding: 12, paddingBottom: supportsStickyFloatingFab ? 56 : 14, gap: 10 }}>
        {swarmQuery.isPending && !swarm ? (
          <View style={{ paddingVertical: 32, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : swarmQuery.isError &&
          !swarm &&
          !(swarmQuery.error instanceof SupersededAgentQueryError) ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("agentWidget.swarmError", { message: errorText(swarmQuery.error) })}
            action={
              <Button
                theme={theme}
                compact
                label={t("status.retry")}
                onPress={onManualRefresh}
              />
            }
          />
        ) : (
          <SwarmStatusCard
            theme={theme}
            swarm={swarm}
            locale={locale}
            compact
            hideHeader
            onInspectSession={inspectSession}
          />
        )}
      </View>

      {/* Floating Bottom-Right Liquid-Glass Expand FAB (Web/Desktop sticky viewport pin) */}
      {supportsStickyFloatingFab ? (
        <View pointerEvents="box-none" style={webStickyFabContainerStyle()}>
          <LiquidGlassExpandFab
            theme={theme}
            label={expandLabel}
            onPress={onExpandPanel}
          />
        </View>
      ) : null}

      <AgentFullPanelModal
        modalPanel={modalPanel}
        theme={theme}
        host={host}
        layout={layout}
        workspaceId={workspaceId}
        agentId={agentId}
        actions={actions}
        onSwitchPanel={setModalPanel}
        onCloseAll={onCloseModalAll}
      />
    </View>
  );
}

type ContextSidebarTab = "context" | "stats" | "status";

function createAgentContextSidebarPanel(
  actions: AgentWidgetActions,
): ComponentType<PluginAgentPanelProps> {
  return function AgentContextSidebarPanel(props: PluginAgentPanelProps) {
    return <AgentContextSidebarPanelBody {...props} actions={actions} />;
  };
}

function AgentContextSidebarPanelBody({
  theme,
  host,
  layout,
  workspaceId,
  params,
  agentId: deprecatedAgentId,
  actions,
  inModal = false,
  onSwitchPanel,
  onBeforeNavigate,
}: AgentSidebarPanelBodyProps) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const { hub, openSwarmSidebar, openScreen, openSettings } = actions;
  const agentId = params.agentId || deprecatedAgentId || "";
  const agent = useAgent(agentId);
  const resolvedWorkspaceId = workspaceId || agent?.workspaceId || "";
  const [width, setWidth] = useState(0);
  const [sidebarTab, setSidebarTab] = useState<ContextSidebarTab>("context");

  const telemetryQuery = useAgentTelemetry(host.id, agentId, {
    provider: agent?.provider,
    cwd: agent?.cwd,
    active: true,
    hub,
  });
  const data = telemetryQuery.data ?? null;
  const hasSwarm = Boolean(data?.hasSwarm);
  const { refetch: refetchTelemetry } = telemetryQuery;

  const onRefresh = useCallback(() => {
    hub.invalidateCache(agentId);
    void refetchTelemetry();
  }, [agentId, hub, refetchTelemetry]);

  const onOpenUsage = useCallback(() => {
    onBeforeNavigate?.();
    openScreen({ tab: "usage" });
  }, [onBeforeNavigate, openScreen]);

  const onJumpSwarm = useCallback(() => {
    if (onSwitchPanel) {
      onSwitchPanel("swarm");
      return;
    }
    if (!resolvedWorkspaceId) return;
    openSwarmSidebar(resolvedWorkspaceId, agentId);
  }, [agentId, onSwitchPanel, openSwarmSidebar, resolvedWorkspaceId]);

  const onOpenSettings = useCallback(() => {
    onBeforeNavigate?.();
    openSettings();
  }, [onBeforeNavigate, openSettings]);

  const wide = !layout.compact && width >= 820;
  const px = layout.compact ? 12 : 14;
  const agyAccent = providerBrandColor("antigravity");
  const model = data?.telemetry?.context.latestModel ?? data?.models[0] ?? agent?.model ?? null;
  const pct = data?.telemetry?.context.usedPercent ?? data?.summary?.contextUsedPercent ?? null;
  const isLive = data?.telemetry?.source === "live";

  const tabs: ReadonlyArray<{ id: ContextSidebarTab; icon: string; label: string }> = [
    { id: "context", icon: "Layers", label: t("agentWidget.tabContext") },
    { id: "stats", icon: "BarChart3", label: t("agentWidget.tabStats") },
    { id: "status", icon: "ShieldCheck", label: t("agentWidget.tabStatusShort") },
  ];

  const mainContent = (
    <>
      {telemetryQuery.isError &&
      !(telemetryQuery.error instanceof SupersededAgentQueryError) ? (
        <Banner
          theme={theme}
          tone="danger"
          text={t("agentWidget.error", { message: errorText(telemetryQuery.error) })}
          action={<Button theme={theme} compact label={t("status.retry")} onPress={onRefresh} />}
        />
      ) : null}

      {!data?.found || !data.telemetry ? (
        <EmptyTelemetryNotice theme={theme} text={t("agentWidget.waitingForTranscript")} />
      ) : wide ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 14 }}>
          <View style={{ flex: 1.15, minWidth: 0 }}>
            <SessionTelemetryCards
              theme={theme}
              provider={data.provider}
              sessionKey={data.sessionKey}
              telemetry={data.telemetry}
              locale={locale}
              sections={["context", "stats"]}
              onOpenUsage={onOpenUsage}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <SessionTelemetryCards
              theme={theme}
              provider={data.provider}
              sessionKey={data.sessionKey}
              telemetry={data.telemetry}
              locale={locale}
              sections={["status"]}
            />
          </View>
        </View>
      ) : (
        <SessionTelemetryCards
          theme={theme}
          provider={data.provider}
          sessionKey={data.sessionKey}
          telemetry={data.telemetry}
          locale={locale}
          sections={[sidebarTab]}
          onOpenUsage={onOpenUsage}
        />
      )}
    </>
  );

  return (
    <View
      style={inModal ? { backgroundColor: c.surface0 } : { flex: 1, backgroundColor: c.surface0 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {/* Minimalist Right-Drawer / In-Chat Modal Header */}
      <View
        style={{
          gap: 10,
          paddingHorizontal: px,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: withAlpha(c.border, 0.72),
          backgroundColor: c.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
          {data?.provider ? (
            <ProviderLogo provider={data.provider} size={16} />
          ) : (
            <Icon
              icon={buildContextRingIcon(pct)}
              size={16}
              color={contextUsageColor(theme, pct)}
            />
          )}
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{ color: c.foreground, fontSize: 13.5, fontWeight: "700" }}
            >
              {agent?.title || t("agentWidget.untitledAgent")}
            </Text>
            {model || data?.telemetry ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                {model ? (
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={{
                      color: c.foregroundMuted,
                      fontSize: 10.5,
                      fontFamily: "monospace",
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {model}
                  </Text>
                ) : null}
                {data?.telemetry ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: isLive ? c.statusSuccess : c.foregroundMuted,
                      }}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: isLive ? c.statusSuccess : c.foregroundMuted,
                        fontSize: 10,
                        fontWeight: "600",
                      }}
                    >
                      {isLive ? t("ctx.sourceLive") : t("ctx.sourceHistory")}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
            {hasSwarm && (onSwitchPanel || resolvedWorkspaceId) ? (
              <SidebarIconButton
                theme={theme}
                name="Users"
                iconColor={agyAccent}
                label={t("agentWidget.switchToSwarm")}
                onPress={onJumpSwarm}
              />
            ) : null}
            <SidebarIconButton
              theme={theme}
              name="RefreshCw"
              label={t("agentWidget.refresh")}
              busy={telemetryQuery.isFetching && !telemetryQuery.isPending}
              onPress={onRefresh}
            />
            <SidebarIconButton
              theme={theme}
              name="Settings"
              label={t("agentWidget.openSettings")}
              onPress={onOpenSettings}
            />
          </View>
        </View>

        {/* Sleek Segmented Pill Switcher (shown in right-drawer & modal widths < 820px) */}
        {!wide ? (
          <View
            accessibilityRole="tablist"
            style={{
              flexDirection: "row",
              padding: 3,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: withAlpha(c.border, 0.78),
              backgroundColor: c.surface0,
              gap: 3,
            }}
          >
            {tabs.map((item) => {
              const selected = sidebarTab === item.id;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => setSidebarTab(item.id)}
                  style={({ pressed }) => ({
                    flex: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: selected ? c.surface2 : "transparent",
                    borderWidth: 1,
                    borderColor: selected ? withAlpha(c.foreground, 0.12) : "transparent",
                    opacity: pressed && !selected ? 0.75 : 1,
                  })}
                >
                  <Icon
                    name={item.icon}
                    size={12}
                    color={selected ? c.foreground : c.foregroundMuted}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: selected ? c.foreground : c.foregroundMuted,
                      fontSize: 11.5,
                      fontWeight: selected ? "600" : "500",
                    }}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      {/* Main Content (single outer scroll owned by Modal.Content when inModal, or ScrollView in sidebar) */}
      {telemetryQuery.isPending && !data ? (
        <View
          style={
            inModal
              ? { paddingVertical: 40, alignItems: "center", justifyContent: "center" }
              : { flex: 1, alignItems: "center", justifyContent: "center" }
          }
        >
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : inModal ? (
        <View style={{ padding: px, paddingBottom: 20, gap: 12 }}>{mainContent}</View>
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: px, paddingBottom: 24, gap: 12 }}
        >
          {mainContent}
        </ScrollView>
      )}
    </View>
  );
}

function createAgentSwarmSidebarPanel(
  actions: AgentWidgetActions,
): ComponentType<PluginAgentPanelProps> {
  return function AgentSwarmSidebarPanel(props: PluginAgentPanelProps) {
    return <AgentSwarmSidebarPanelBody {...props} actions={actions} />;
  };
}

function AgentSwarmSidebarPanelBody({
  theme,
  host,
  layout,
  workspaceId,
  params,
  agentId: deprecatedAgentId,
  actions,
  inModal = false,
  onSwitchPanel,
  onBeforeNavigate,
}: AgentSidebarPanelBodyProps) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const { hub, openContextSidebar, openScreen } = actions;
  const agentId = params.agentId || deprecatedAgentId || "";
  const agent = useAgent(agentId);
  const resolvedWorkspaceId = workspaceId || agent?.workspaceId || "";

  const swarmQuery = useAgentSwarm(host.id, agentId, true, {
    provider: agent?.provider,
    boardLimit: 40,
    active: true,
    hub,
  });
  const swarm = swarmQuery.data ?? null;
  const { refetch: refetchSwarm } = swarmQuery;

  const onRefresh = useCallback(() => {
    hub.invalidateCache(agentId);
    void refetchSwarm();
  }, [agentId, hub, refetchSwarm]);

  const onJumpContext = useCallback(() => {
    if (onSwitchPanel) {
      onSwitchPanel("context");
      return;
    }
    if (!resolvedWorkspaceId) return;
    openContextSidebar(resolvedWorkspaceId, agentId);
  }, [agentId, onSwitchPanel, openContextSidebar, resolvedWorkspaceId]);

  const onInspectSession = useCallback(
    (sessionKey: string) => {
      onBeforeNavigate?.();
      openScreen({ tab: "sessions", sessionKey });
    },
    [onBeforeNavigate, openScreen],
  );

  const px = layout.compact ? 12 : 14;
  const titleText = swarm?.title || t("swarm.title");
  const subtitleText =
    agent?.title && agent.title !== titleText ? agent.title : null;

  const mainContent =
    swarmQuery.isError &&
    !swarm &&
    !(swarmQuery.error instanceof SupersededAgentQueryError) ? (
      <Banner
        theme={theme}
        tone="danger"
        text={t("agentWidget.swarmError", { message: errorText(swarmQuery.error) })}
        action={<Button theme={theme} compact label={t("status.retry")} onPress={onRefresh} />}
      />
    ) : (
      <SwarmStatusCard
        theme={theme}
        swarm={swarm}
        locale={locale}
        hideHeader
        onInspectSession={onInspectSession}
      />
    );

  return (
    <View style={inModal ? { backgroundColor: c.surface0 } : { flex: 1, backgroundColor: c.surface0 }}>
      {/* Minimalist Right-Drawer / In-Chat Modal Swarm Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: px,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: withAlpha(c.border, 0.72),
          backgroundColor: c.surface1,
        }}
      >
        <ProviderLogo provider="antigravity" size={16} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{ color: c.foreground, fontSize: 13.5, fontWeight: "700" }}
          >
            {titleText}
          </Text>
          {subtitleText ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{ color: c.foregroundMuted, fontSize: 10.5 }}
            >
              {subtitleText}
            </Text>
          ) : null}
        </View>
        {swarm?.active ? (
          <Badge
            theme={theme}
            label={t("swarm.headSeq", {
              seq: swarm.headSeqUnknown || swarm.headSeq == null ? "—" : swarm.headSeq,
            })}
            tone={swarm.headSeqUnknown || swarm.headSeq == null ? "neutral" : "accent"}
            icon="Activity"
          />
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onSwitchPanel || resolvedWorkspaceId ? (
            <SidebarIconButton
              theme={theme}
              icon={CONTEXT_RING_STATIC_ICON}
              label={t("agentWidget.switchToContext")}
              onPress={onJumpContext}
            />
          ) : null}
          <SidebarIconButton
            theme={theme}
            name="RefreshCw"
            label={t("agentWidget.refresh")}
            busy={swarmQuery.isFetching && !swarmQuery.isPending}
            onPress={onRefresh}
          />
        </View>
      </View>

      {/* Main Content (single outer scroll owned by Modal.Content when inModal, or ScrollView in sidebar) */}
      {swarmQuery.isPending && !swarm ? (
        <View
          style={
            inModal
              ? { paddingVertical: 40, alignItems: "center", justifyContent: "center" }
              : { flex: 1, alignItems: "center", justifyContent: "center" }
          }
        >
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : inModal ? (
        <View style={{ padding: px, paddingBottom: 20, gap: 12 }}>{mainContent}</View>
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: px, paddingBottom: 24, gap: 12 }}
        >
          {mainContent}
        </ScrollView>
      )}
    </View>
  );
}

function EmptyTelemetryNotice({ theme, text }: { theme: PluginAgentPanelProps["theme"]; text: string }) {
  const c = theme.colors;
  return (
    <View
      style={{
        padding: 22,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: withAlpha(c.border, 0.85),
        backgroundColor: c.surface1,
        alignItems: "center",
        gap: 8,
      }}
    >
      <Icon name="Activity" size={20} color={c.foregroundMuted} />
      <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center", lineHeight: 18 }}>
        {text}
      </Text>
    </View>
  );
}

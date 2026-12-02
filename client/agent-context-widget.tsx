import type {
  PluginAgentPanelProps,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { useAgent, useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useCallback, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { agentSwarm, agentTelemetry, watchPreferences } from "../shared/contracts";
import { DEFAULT_PREFERENCES, type Preferences } from "../shared/settings";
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
import { errorText, formatCompactCount } from "./format";
import { messages } from "./messages";
import { SessionStatusPillBar, SessionTelemetryCards } from "./session-telemetry";
import { SwarmStatusCard } from "./swarm-status-card";
import { Badge, Banner, Button, ProviderLogo, providerBrandColor } from "./ui";

type PaseoAgentListResult = Awaited<ReturnType<PluginClientContext["paseo"]["agents"]["list"]>>;
type PaseoAgent = PaseoAgentListResult["entries"][number]["agent"];
type PaseoAgentSubscription = { release(): Promise<void> };

export const AGENT_PANEL_ID = "agent-telemetry";
export const CONTEXT_PILL_ID = "session-context";
export const SWARM_PILL_ID = "agy-swarm";

const MAX_PILL_LABEL_CHARS = 18;
const RUNNING_POLL_MS = 3_800;
const ACTIVE_SWARM_POLL_MS = 15_000;
const IDLE_BACKOFF_DELAYS_MS = [10_000, 20_000, 45_000, 90_000, 180_000] as const;
const SWARM_DISCOVERY_PROBE_DELAYS_MS = [15_000, 45_000, 120_000] as const;
const MAX_CONCURRENT_REFRESHES = 2;
const MAX_CONSECUTIVE_HIGH_PRIORITY_POPS = 4;
const MAX_AGENT_PAGES = 20;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

export interface AgentWidgetActions {
  openPanel(workspaceId: string, agentId: string): void;
  openScreen(params?: Record<string, string>): void;
  openSettings(): void;
  hub: AgentTelemetryHub;
}

function formatShortUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd)}`;
}

/**
 * Compact live label for Paseo's composer pill (<= 18 chars so it never truncates inside
 * Paseo's `maxWidth: 160` pill container).
 */
export function formatContextPillLabel(
  data: AgentTelemetryOutput | null,
  locale: string,
): string | null {
  if (!data || !data.found) return null;
  const pct = data.summary?.contextUsedPercent ?? data.telemetry?.context.usedPercent ?? null;
  const usedTokens = data.summary?.contextUsedTokens ?? data.telemetry?.context.usedTokens ?? null;
  const totalTokens = data.summary?.totalTokens ?? data.telemetry?.stats.tokens.total ?? null;
  const costUsd = data.summary?.estimatedCostUsd ?? data.telemetry?.stats.estimatedCostUsd ?? null;

  const secondary =
    costUsd != null && Number.isFinite(costUsd) && costUsd > 0
      ? formatShortUsd(costUsd)
      : totalTokens != null && Number.isFinite(totalTokens) && totalTokens > 0
        ? formatCompactCount(totalTokens, locale)
        : null;

  if (pct != null && Number.isFinite(pct)) {
    const primary = `Ctx ${Math.round(pct)}%`;
    if (secondary) {
      const combined = `${primary} · ${secondary}`;
      if (combined.length <= MAX_PILL_LABEL_CHARS) return combined;
    }
    return primary;
  }

  if (usedTokens != null && Number.isFinite(usedTokens) && usedTokens > 0) {
    const usedText = formatCompactCount(usedTokens, locale);
    const primary = `Ctx ${usedText}`;
    if (secondary && secondary !== usedText) {
      const combined = `${primary} · ${secondary}`;
      if (combined.length <= MAX_PILL_LABEL_CHARS) return combined;
    }
    return primary.length <= MAX_PILL_LABEL_CHARS ? primary : usedText;
  }

  if (totalTokens != null && Number.isFinite(totalTokens) && totalTokens > 0) {
    const primary = formatCompactCount(totalTokens, locale);
    if (costUsd != null && Number.isFinite(costUsd) && costUsd > 0) {
      const combined = `${primary} · ${formatShortUsd(costUsd)}`;
      if (combined.length <= MAX_PILL_LABEL_CHARS) return combined;
    }
    return primary;
  }

  return null;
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
  contextPill: PluginButtonRegistration<PluginText> | null;
  swarmPill: PluginButtonRegistration<PluginText> | null;
  lastTelemetry: AgentTelemetryOutput | null;
  lastSwarm: SwarmStatusOutput | null;
  lastContextLabel: string | null;
  lastSwarmLabel: string | null;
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
  TelemetryPanel: ComponentType<PluginAgentPanelProps>;
  dispose(): Promise<void>;
}

/**
 * Manages live Paseo composer pills (`session-context` & conditional `agy-swarm`) and creates
 * host-bound Popover & Agent Panel components sharing one `AgentTelemetryHub` per client.
 */
export function attachAgentWidgets(
  client: PluginClientContext,
  baseActions: Omit<AgentWidgetActions, "hub">,
): AgentWidgetController {
  let disposed = false;
  let prefs: Preferences = { ...DEFAULT_PREFERENCES };
  let activeRefreshCount = 0;
  let consecutiveHighPriorityPops = 0;
  let consecutiveBucket2Pops = 0;
  let nextFairLowBucket: 2 | 3 = 2;
  const tracked = new Map<string, TrackedAgent>();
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

  const actions: AgentWidgetActions = {
    ...baseActions,
    hub,
  };

  const ContextPopover = createAgentContextPopover(actions);
  const SwarmPopover = createAgentSwarmPopover(actions);
  const TelemetryPanel = createAgentTelemetryPanel(actions);

  function removeContextPill(record: TrackedAgent) {
    if (record.contextPill) {
      record.contextPill.remove();
      record.contextPill = null;
      record.lastContextLabel = null;
    }
  }

  function removeSwarmPill(record: TrackedAgent) {
    if (record.swarmPill) {
      record.swarmPill.remove();
      record.swarmPill = null;
      record.lastSwarmLabel = null;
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

    // 1. Context Window & Session Stats composer pill
    if (!prefs.showAgentContextBar) {
      removeContextPill(record);
    } else {
      const label = formatContextPillLabel(record.lastTelemetry, client.i18n.locale);
      if (!record.contextPill) {
        record.contextPill = client.addComposerPill({
          id: CONTEXT_PILL_ID,
          workspaceId: record.workspaceId,
          agentId: record.id,
          button: {
            title: messages.message("agentWidget.pillTitle"),
            icon: "Gauge",
            label: label ?? messages.message("agentWidget.pillFallback"),
            behavior: { kind: "popover", Content: ContextPopover },
          },
        });
        record.lastContextLabel = label;
      } else if (label !== record.lastContextLabel) {
        record.contextPill.update({
          label: label ?? messages.message("agentWidget.pillFallback"),
        });
        record.lastContextLabel = label;
      }
    }

    // 2. Conditional Antigravity /swarm live status composer pill
    const swarmActive = Boolean(
      prefs.showAgentSwarmBadge &&
        (record.lastTelemetry?.hasSwarm || record.lastSwarm?.active),
    );
    if (!swarmActive || (record.lastSwarm && !record.lastSwarm.active)) {
      removeSwarmPill(record);
    } else {
      const swarmLabel = formatSwarmPillLabel(record.lastSwarm);
      if (!record.swarmPill) {
        record.swarmPill = client.addComposerPill({
          id: SWARM_PILL_ID,
          workspaceId: record.workspaceId,
          agentId: record.id,
          button: {
            title: messages.message("agentWidget.swarmPillTitle"),
            icon: "Users",
            label: swarmLabel ?? messages.message("agentWidget.swarmPillFallback"),
            behavior: { kind: "popover", Content: SwarmPopover },
          },
        });
        record.lastSwarmLabel = swarmLabel;
      } else if (swarmLabel !== record.lastSwarmLabel) {
        record.swarmPill.update({
          label: swarmLabel ?? messages.message("agentWidget.swarmPillFallback"),
        });
        record.lastSwarmLabel = swarmLabel;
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
    removeContextPill(existing);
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
        removeContextPill(existing);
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
      contextPill: null,
      swarmPill: null,
      lastTelemetry: null,
      lastSwarm: null,
      lastContextLabel: null,
      lastSwarmLabel: null,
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
      const contextTurnedOn = !prefs.showAgentContextBar && next.showAgentContextBar;
      const swarmTurnedOn = !prefs.showAgentSwarmBadge && next.showAgentSwarmBadge;
      const turnedOn = contextTurnedOn || swarmTurnedOn;
      prefs = next;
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
    TelemetryPanel,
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
        removeContextPill(record);
        removeSwarmPill(record);
      }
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

function createAgentContextPopover(
  actions: AgentWidgetActions,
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
  close,
  actions,
}: {
  theme: PluginButtonContentProps["theme"];
  host: PluginButtonContentProps["host"];
  layout: PluginButtonContentProps["layout"];
  workspaceId: string;
  agentId: string;
  close(): void;
  actions: AgentWidgetActions;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const agent = useAgent(agentId);
  const telemetryQuery = useAgentTelemetry(host.id, agentId, {
    provider: agent?.provider,
    cwd: agent?.cwd,
    active: true,
    hub: actions.hub,
  });
  const data = telemetryQuery.data ?? null;
  const { refetch: refetchTelemetry } = telemetryQuery;

  const model = data?.telemetry?.context.latestModel ?? data?.models[0] ?? agent?.model ?? null;
  const onManualRefresh = useCallback(() => {
    actions.hub.invalidateCache(agentId);
    void refetchTelemetry();
  }, [actions.hub, agentId, refetchTelemetry]);
  const openFullPanel = useCallback(() => {
    close();
    actions.openPanel(workspaceId, agentId);
  }, [actions, agentId, close, workspaceId]);
  const openInManager = useCallback(() => {
    close();
    actions.openScreen(
      data?.sessionKey
        ? { tab: "sessions", sessionKey: data.sessionKey }
        : { tab: "sessions" },
    );
  }, [actions, close, data?.sessionKey]);
  const openSettings = useCallback(() => {
    close();
    actions.openSettings();
  }, [actions, close]);

  return (
    <View
      style={{
        width: layout.compact ? undefined : 388,
        maxWidth: "100%",
        maxHeight: layout.compact ? 520 : 580,
        backgroundColor: c.surface0,
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        {data?.provider ? (
          <ProviderLogo provider={data.provider} size={14} />
        ) : (
          <Icon name="Gauge" size={14} color={c.accent} />
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>
            {agent?.title || t("agentWidget.pillTitle")}
          </Text>
          {model ? (
            <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>
              {model}
            </Text>
          ) : null}
        </View>
        {data?.telemetry ? (
          <Badge
            theme={theme}
            label={data.telemetry.source === "live" ? t("ctx.sourceLive") : t("ctx.sourceHistory")}
            tone={data.telemetry.source === "live" ? "success" : "neutral"}
          />
        ) : null}
        <Button
          theme={theme}
          compact
          iconOnly
          variant="ghost"
          icon="RefreshCw"
          label={t("agentWidget.refresh")}
          busy={telemetryQuery.isFetching && !telemetryQuery.isPending}
          onPress={onManualRefresh}
        />
      </View>

      {/* Body */}
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={{ padding: 10, gap: 10 }}
      >
        {telemetryQuery.isPending && !data ? (
          <View style={{ paddingVertical: 28, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : telemetryQuery.isError && !data && !(telemetryQuery.error instanceof SupersededAgentQueryError) ? (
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
          <View
            style={{
              padding: 18,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              alignItems: "center",
              gap: 8,
            }}
          >
            <Icon name="Activity" size={18} color={c.foregroundMuted} />
            <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center", lineHeight: 17 }}>
              {t("agentWidget.waitingForTranscript")}
            </Text>
          </View>
        ) : (
          <SessionTelemetryCards
            theme={theme}
            provider={data.provider}
            sessionKey={data.sessionKey}
            telemetry={data.telemetry}
            locale={locale}
            sections={["context", "stats"]}
            compact
            onOpenUsage={
              data.sessionKey
                ? () => {
                    close();
                    actions.openScreen({ tab: "usage" });
                  }
                : undefined
            }
          />
        )}
      </ScrollView>

      {/* Footer Action Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderTopWidth: 1,
          borderTopColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <Button
          theme={theme}
          compact
          variant="primary"
          icon="PanelRight"
          label={t("agentWidget.openPanel")}
          onPress={openFullPanel}
          style={{ flex: 1 }}
        />
        <Button
          theme={theme}
          compact
          icon="ExternalLink"
          label={t("agentWidget.openSessionManager")}
          onPress={openInManager}
        />
        <Button
          theme={theme}
          compact
          iconOnly
          variant="ghost"
          icon="Settings"
          label={t("agentWidget.openSettings")}
          onPress={openSettings}
        />
      </View>
    </View>
  );
}

function createAgentSwarmPopover(
  actions: AgentWidgetActions,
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
  close,
  actions,
}: {
  theme: PluginButtonContentProps["theme"];
  host: PluginButtonContentProps["host"];
  layout: PluginButtonContentProps["layout"];
  workspaceId: string;
  agentId: string;
  close(): void;
  actions: AgentWidgetActions;
}) {
  const { t, locale } = useTranslation(messages);
  const c = theme.colors;
  const agent = useAgent(agentId);
  const swarmQuery = useAgentSwarm(host.id, agentId, true, {
    provider: agent?.provider,
    boardLimit: 20,
    active: true,
    hub: actions.hub,
  });
  const swarm = swarmQuery.data ?? null;
  const { refetch: refetchSwarm } = swarmQuery;

  const onManualRefresh = useCallback(() => {
    actions.hub.invalidateCache(agentId);
    void refetchSwarm();
  }, [actions.hub, agentId, refetchSwarm]);

  const openFullPanel = useCallback(() => {
    close();
    actions.openPanel(workspaceId, agentId);
  }, [actions, agentId, close, workspaceId]);
  const inspectSession = useCallback(
    (sessionKey: string) => {
      close();
      actions.openScreen({ tab: "sessions", sessionKey });
    },
    [actions, close],
  );
  const openSettings = useCallback(() => {
    close();
    actions.openSettings();
  }, [actions, close]);

  return (
    <View
      style={{
        width: layout.compact ? undefined : 424,
        maxWidth: "100%",
        maxHeight: layout.compact ? 520 : 580,
        backgroundColor: c.surface0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <ProviderLogo provider="antigravity" size={14} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>
          {swarm?.title || t("agentWidget.swarmPillTitle")}
        </Text>
        <Button
          theme={theme}
          compact
          iconOnly
          variant="ghost"
          icon="RefreshCw"
          label={t("agentWidget.refresh")}
          busy={swarmQuery.isFetching && !swarmQuery.isPending}
          onPress={onManualRefresh}
        />
      </View>

      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={{ padding: 10, gap: 10 }}
      >
        {swarmQuery.isPending && !swarm ? (
          <View style={{ paddingVertical: 28, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : swarmQuery.isError && !swarm && !(swarmQuery.error instanceof SupersededAgentQueryError) ? (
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
            onInspectSession={inspectSession}
          />
        )}
      </ScrollView>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderTopWidth: 1,
          borderTopColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <Button
          theme={theme}
          compact
          variant="primary"
          icon="PanelRight"
          label={t("agentWidget.openPanel")}
          onPress={openFullPanel}
          style={{ flex: 1 }}
        />
        <Button
          theme={theme}
          compact
          icon="ExternalLink"
          label={t("agentWidget.openSessionManager")}
          onPress={() => {
            close();
            actions.openScreen({ tab: "sessions" });
          }}
        />
        <Button
          theme={theme}
          compact
          iconOnly
          variant="ghost"
          icon="Settings"
          label={t("agentWidget.openSettings")}
          onPress={openSettings}
        />
      </View>
    </View>
  );
}

type PanelTab = "telemetry" | "swarm" | "status";

function createAgentTelemetryPanel(
  actions: AgentWidgetActions,
): ComponentType<PluginAgentPanelProps> {
  return function AgentTelemetryPanel({
    theme,
    host,
    layout,
    params,
    agentId: deprecatedAgentId,
  }: PluginAgentPanelProps) {
    const { t, locale } = useTranslation(messages);
    const c = theme.colors;
    const agentId = params.agentId || deprecatedAgentId;
    const agent = useAgent(agentId);
    const [width, setWidth] = useState(0);
    const [panelTab, setPanelTab] = useState<PanelTab>("telemetry");

    const telemetryQuery = useAgentTelemetry(host.id, agentId, {
      provider: agent?.provider,
      cwd: agent?.cwd,
      active: true,
      hub: actions.hub,
    });
    const data = telemetryQuery.data ?? null;
    const hasSwarm = Boolean(data?.hasSwarm);
    const swarmQuery = useAgentSwarm(host.id, agentId, hasSwarm, {
      provider: agent?.provider,
      boardLimit: 40,
      active: true,
      hub: actions.hub,
    });
    const swarm = swarmQuery.data ?? null;
    const swarmVisible = hasSwarm && Boolean(swarm?.active ?? true);

    const { refetch: refetchTelemetry } = telemetryQuery;
    const { refetch: refetchSwarm } = swarmQuery;

    const onRefresh = useCallback(() => {
      actions.hub.invalidateCache(agentId);
      void refetchTelemetry();
      if (hasSwarm) void refetchSwarm();
    }, [actions.hub, agentId, hasSwarm, refetchSwarm, refetchTelemetry]);

    const onInspectSession = useCallback(
      (sessionKey: string) => {
        actions.openScreen({ tab: "sessions", sessionKey });
      },
      [actions],
    );

    const onOpenUsage = useCallback(() => {
      actions.openScreen({ tab: "usage" });
    }, [actions]);

    const wide = !layout.compact && width >= 820;
    const px = layout.compact ? 12 : 16;
    const agyAccent = providerBrandColor("antigravity");
    const resolvedTab: PanelTab = !swarmVisible && panelTab === "swarm" ? "telemetry" : panelTab;

    return (
      <View
        style={{ flex: 1, backgroundColor: c.surface0 }}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        {/* Panel Top Bar */}
        <View
          style={{
            gap: 8,
            paddingHorizontal: px,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
            backgroundColor: c.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {data?.provider ? (
              <ProviderLogo provider={data.provider} size={15} />
            ) : (
              <Icon name="Gauge" size={15} color={c.accent} />
            )}
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{ flex: 1, minWidth: 120, color: c.foreground, fontSize: 14, fontWeight: "700" }}
            >
              {agent?.title || t("agentWidget.untitledAgent")}
            </Text>
            <Button
              theme={theme}
              compact
              icon="RefreshCw"
              iconOnly={layout.compact}
              label={t("agentWidget.refresh")}
              busy={(telemetryQuery.isFetching && !telemetryQuery.isPending) || (swarmQuery.isFetching && !swarmQuery.isPending)}
              onPress={onRefresh}
            />
            <Button
              theme={theme}
              compact
              icon="ExternalLink"
              label={t("agentWidget.openSessionManager")}
              onPress={() =>
                actions.openScreen(
                  data?.sessionKey
                    ? { tab: "sessions", sessionKey: data.sessionKey }
                    : { tab: "sessions" },
                )
              }
            />
            <Button
              theme={theme}
              compact
              iconOnly
              variant="ghost"
              icon="Settings"
              label={t("agentWidget.openSettings")}
              onPress={() => actions.openSettings()}
            />
          </View>

          <SessionStatusPillBar
            theme={theme}
            telemetry={data?.telemetry ?? null}
            fallbackModel={agent?.model ?? data?.models[0]}
            locale={locale}
          />

          {/* Narrow layout tab switcher */}
          {!wide ? (
            <View
              accessibilityRole="tablist"
              style={{
                flexDirection: "row",
                padding: 2,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface0,
                gap: 2,
              }}
            >
              {(
                [
                  { id: "telemetry" as const, icon: "Layers", label: t("agentWidget.tabTelemetry") },
                  ...(swarmVisible
                    ? [
                        {
                          id: "swarm" as const,
                          icon: "Users",
                          label: swarm?.active
                            ? `${t("agentWidget.tabSwarm")} (${swarm.counts.working}/${Math.max(1, swarm.counts.total - swarm.counts.killed)})`
                            : t("agentWidget.tabSwarm"),
                        },
                      ]
                    : []),
                  { id: "status" as const, icon: "ShieldCheck", label: t("agentWidget.tabStatus") },
                ] as const
              ).map((item) => {
                const selected = resolvedTab === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    onPress={() => setPanelTab(item.id)}
                    style={{
                      flex: 1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 5,
                      paddingHorizontal: 8,
                      paddingVertical: 5,
                      borderRadius: 4,
                      backgroundColor: selected ? c.surface2 : "transparent",
                      borderWidth: 1,
                      borderColor: selected ? c.border : "transparent",
                    }}
                  >
                    <Icon
                      name={item.icon}
                      size={12}
                      color={selected ? (item.id === "swarm" ? agyAccent : c.foreground) : c.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: selected ? c.foreground : c.foregroundMuted,
                        fontSize: 11.5,
                        fontWeight: selected ? "700" : "500",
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

        {/* Main Content */}
        {telemetryQuery.isPending && !data ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: px, gap: 12 }}
          >
            {telemetryQuery.isError && !(telemetryQuery.error instanceof SupersededAgentQueryError) ? (
              <Banner
                theme={theme}
                tone="danger"
                text={t("agentWidget.error", { message: errorText(telemetryQuery.error) })}
                action={<Button theme={theme} compact label={t("status.retry")} onPress={onRefresh} />}
              />
            ) : null}

            {wide && swarmVisible ? (
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 14 }}>
                <View style={{ flex: 1.15, minWidth: 0 }}>
                  {data?.found && data.telemetry ? (
                    <SessionTelemetryCards
                      theme={theme}
                      provider={data.provider}
                      sessionKey={data.sessionKey}
                      telemetry={data.telemetry}
                      locale={locale}
                      onOpenUsage={onOpenUsage}
                    />
                  ) : (
                    <EmptyTelemetryNotice theme={theme} text={t("agentWidget.waitingForTranscript")} />
                  )}
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  {swarmQuery.isError && !swarm && !(swarmQuery.error instanceof SupersededAgentQueryError) ? (
                    <Banner
                      theme={theme}
                      tone="danger"
                      text={t("agentWidget.swarmError", { message: errorText(swarmQuery.error) })}
                    />
                  ) : (
                    <SwarmStatusCard
                      theme={theme}
                      swarm={swarm}
                      locale={locale}
                      onInspectSession={onInspectSession}
                    />
                  )}
                </View>
              </View>
            ) : !wide && resolvedTab === "swarm" && swarmVisible ? (
              swarmQuery.isError && !swarm && !(swarmQuery.error instanceof SupersededAgentQueryError) ? (
                <Banner
                  theme={theme}
                  tone="danger"
                  text={t("agentWidget.swarmError", { message: errorText(swarmQuery.error) })}
                />
              ) : (
                <SwarmStatusCard
                  theme={theme}
                  swarm={swarm}
                  locale={locale}
                  onInspectSession={onInspectSession}
                />
              )
            ) : data?.found && data.telemetry ? (
              <SessionTelemetryCards
                theme={theme}
                provider={data.provider}
                sessionKey={data.sessionKey}
                telemetry={data.telemetry}
                locale={locale}
                sections={
                  wide
                    ? undefined
                    : resolvedTab === "status"
                      ? ["status"]
                      : ["context", "stats"]
                }
                onOpenUsage={onOpenUsage}
              />
            ) : (
              <EmptyTelemetryNotice theme={theme} text={t("agentWidget.waitingForTranscript")} />
            )}
          </ScrollView>
        )}
      </View>
    );
  };
}

function EmptyTelemetryNotice({ theme, text }: { theme: PluginAgentPanelProps["theme"]; text: string }) {
  const c = theme.colors;
  return (
    <View
      style={{
        padding: 24,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: c.border,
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

import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  sessionConversation,
  sessionConversationContent,
  sessionConversationSteps,
} from "../shared/contracts";
import type {
  ConversationContentInput,
  ConversationOrder,
  ConversationRoleFilter,
  ConversationStep,
  ConversationStepsInput,
  ConversationTurn,
} from "../shared/conversation-schema";
import { hostKey } from "../shared/format";
import type { SessionState } from "../shared/schema";

/**
 * React Query hooks for single-window, revision- and generation-bound cursor-paginated session
 * conversations (`sm.sessions.conversation`), append-stable on-demand full content expansion
 * (`sm.sessions.conversation-content`), and single-window trace step pagination
 * (`sm.sessions.conversation-steps`). Only the active window is retained in cache/memory (O(1)).
 */

export const CONVERSATION_PAGE_SIZE = 40;
export const CONVERSATION_MAX_INLINE_STEPS = 40;
export const CONVERSATION_STEPS_PAGE_SIZE = 40;
const SINGLE_WINDOW_GC_TIME_MS = 5_000;
const MAX_CURSOR_STACK = 64;
const MAX_OFFSET_STACK = 64;
const DISABLED_CONVERSATION_CONTENT_KEY: readonly unknown[] = [
  "session-manager",
  "__disabled__",
  "conversation-content",
];
const DISABLED_CONVERSATION_STEPS_KEY: readonly unknown[] = [
  "session-manager",
  "__disabled__",
  "conversation-steps",
];

export interface TurnCursorEntry {
  /** Undefined for page 0; chronological turn cursor (`beforeTurnIndex` in desc, `afterTurnIndex` in asc) for deeper pages. */
  cursor: number | undefined;
  /** Cumulative turn chain hash at the cursor anchor (`nextBeforeAnchorHash` / `nextAfterAnchorHash`), verified server-side. */
  anchorHash: string | undefined;
  /** Offset fallback if the server does not emit a cursor index. */
  fallbackOffset: number;
  /** 0-based cumulative display index for accurate `start–end / total` footer ranges. */
  displayStart: number;
}

const INITIAL_CURSOR_ENTRY: TurnCursorEntry = {
  cursor: undefined,
  anchorHash: undefined,
  fallbackOffset: 0,
  displayStart: 0,
};

function isInitialCursorEntry(entry: TurnCursorEntry): boolean {
  return entry.cursor === undefined && entry.fallbackOffset === 0 && entry.displayStart === 0;
}

export interface SessionConversationParams {
  key: string | null;
  order?: ConversationOrder;
  search?: string;
  roleFilter?: ConversationRoleFilter;
  includeThinking?: boolean;
  pageSize?: number;
  maxInlineSteps?: number;
  enabled?: boolean;
  sessionState?: SessionState;
}

export function useSessionConversation(hostId: string, params: SessionConversationParams) {
  const fetchConversation = useRpc(sessionConversation);
  const queryClient = useQueryClient();
  const {
    key,
    order = "asc",
    search = "",
    roleFilter = "all",
    includeThinking = true,
    pageSize = CONVERSATION_PAGE_SIZE,
    maxInlineSteps = CONVERSATION_MAX_INLINE_STEPS,
    enabled = true,
    sessionState,
  } = params;

  const cleanSearch = search.trim().slice(0, 200);
  const clampedPageSize = Math.max(1, Math.min(100, Math.round(pageSize)));
  const clampedMaxInlineSteps = Math.max(0, Math.min(200, Math.round(maxInlineSteps)));
  const active = enabled && Boolean(key);

  const scopeKey = `${hostId}::${key ?? ""}::${order}::${cleanSearch}::${roleFilter}::${includeThinking ? "1" : "0"}::${clampedPageSize}::${clampedMaxInlineSteps}`;
  const [cursorStack, setCursorStack] = useState<readonly TurnCursorEntry[]>([INITIAL_CURSOR_ENTRY]);
  const [anchorGeneration, setAnchorGeneration] = useState("");
  const latestRevisionRef = useRef("");
  const page0TotalTurnsRef = useRef(0);
  const prevDisplayStartRef = useRef(0);
  const prevQueryKeyRef = useRef<readonly unknown[] | null>(null);
  const lastAutoReanchorRef = useRef<{ sig: string; at: number }>({ sig: "", at: 0 });
  const prevScopeRef = useRef(scopeKey);
  const prevSessionTargetRef = useRef<{ hostId: string; key: string | null }>({ hostId, key });

  const evictSessionContent = useCallback(
    (targetHostId: string, targetKey: string | null) => {
      if (!targetKey) return;
      queryClient.removeQueries({ queryKey: conversationContentPrefixKey(targetHostId, targetKey) });
    },
    [queryClient],
  );

  // Reset pagination cursor stack and release expanded ~256 KiB content payloads on session/filter/search/order changes.
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    evictSessionContent(prevSessionTargetRef.current.hostId, prevSessionTargetRef.current.key);
    if (prevSessionTargetRef.current.hostId !== hostId || prevSessionTargetRef.current.key !== key) {
      evictSessionContent(hostId, key);
    }
    prevSessionTargetRef.current = { hostId, key };
    setCursorStack([INITIAL_CURSOR_ENTRY]);
    setAnchorGeneration("");
    latestRevisionRef.current = "";
    page0TotalTurnsRef.current = 0;
    prevDisplayStartRef.current = 0;
  }, [evictSessionContent, hostId, key, scopeKey]);

  // Release expanded content payloads immediately when leaving the conversation view / switching sessions.
  useEffect(() => {
    return () => {
      evictSessionContent(hostId, key);
    };
  }, [evictSessionContent, hostId, key]);

  const currentEntry = cursorStack[cursorStack.length - 1] ?? INITIAL_CURSOR_ENTRY;
  const isFirstPage = isInitialCursorEntry(currentEntry);

  const page0QueryKey = useMemo(
    () =>
      hostKey(hostId, "conversation-page", key ?? "", {
        order,
        search: cleanSearch,
        roleFilter,
        includeThinking,
        pageSize: clampedPageSize,
        maxInlineSteps: clampedMaxInlineSteps,
        cursor: null,
        anchorHash: "",
        fallbackOffset: 0,
        anchorGeneration: "",
      }),
    [clampedMaxInlineSteps, clampedPageSize, cleanSearch, hostId, includeThinking, key, order, roleFilter],
  );

  const queryKey = useMemo(
    () =>
      hostKey(hostId, "conversation-page", key ?? "", {
        order,
        search: cleanSearch,
        roleFilter,
        includeThinking,
        pageSize: clampedPageSize,
        maxInlineSteps: clampedMaxInlineSteps,
        cursor: currentEntry.cursor ?? null,
        anchorHash: currentEntry.anchorHash ?? "",
        fallbackOffset: currentEntry.fallbackOffset,
        anchorGeneration: !isFirstPage ? anchorGeneration : "",
      }),
    [
      anchorGeneration,
      clampedMaxInlineSteps,
      clampedPageSize,
      cleanSearch,
      currentEntry.anchorHash,
      currentEntry.cursor,
      currentEntry.fallbackOffset,
      hostId,
      includeThinking,
      isFirstPage,
      key,
      order,
      roleFilter,
    ],
  );

  // Evict the previous page window from TanStack Query cache when stepping to a new page.
  useEffect(() => {
    const prevKey = prevQueryKeyRef.current;
    if (prevKey && prevKey !== queryKey) {
      queryClient.removeQueries({ queryKey: prevKey, exact: true });
    }
    prevQueryKeyRef.current = queryKey;
  }, [queryClient, queryKey]);

  const query = useQuery({
    queryKey,
    queryFn: () =>
      fetchConversation({
        key: key ?? "",
        offset: currentEntry.cursor === undefined ? currentEntry.fallbackOffset : 0,
        limit: clampedPageSize,
        order,
        search: cleanSearch,
        roleFilter,
        includeThinking,
        maxInlineSteps: clampedMaxInlineSteps,
        ...(!isFirstPage && anchorGeneration ? { generation: anchorGeneration } : {}),
        ...(!isFirstPage && latestRevisionRef.current ? { revision: latestRevisionRef.current } : {}),
        ...(currentEntry.cursor !== undefined && order === "desc" ? { beforeTurnIndex: currentEntry.cursor } : {}),
        ...(currentEntry.cursor !== undefined && order === "asc" ? { afterTurnIndex: currentEntry.cursor } : {}),
        ...(currentEntry.anchorHash ? { cursorAnchorHash: currentEntry.anchorHash } : {}),
      }),
    enabled: active,
    placeholderData: active ? keepPreviousData : undefined,
    staleTime: 10_000,
    gcTime: SINGLE_WINDOW_GC_TIME_MS,
    // Single-window polling stays active at any page depth (O(1) memory & wire cost).
    refetchInterval: () => {
      if (!active) return false;
      if (sessionState === "running") return 8_000;
      if (sessionState === "recent") return 20_000;
      return false;
    },
    retry: 1,
  });

  const rawData = query.data;
  const isPlaceholder = query.isPlaceholderData;

  const generationMismatch = Boolean(
    !isFirstPage &&
      !isPlaceholder &&
      anchorGeneration &&
      rawData?.generation &&
      rawData.generation !== anchorGeneration,
  );
  const staleRevision = Boolean(!isPlaceholder && (rawData?.staleRevision || generationMismatch));

  // Track append-stable generation, latest revision, and page-0 totalTurns on fresh non-stale responses.
  useEffect(() => {
    if (!rawData || isPlaceholder || rawData.staleRevision) return;
    if (rawData.revision) {
      latestRevisionRef.current = rawData.revision;
    }
    if (isFirstPage) {
      page0TotalTurnsRef.current = rawData.totalTurns;
      if (rawData.generation && rawData.generation !== anchorGeneration) {
        setAnchorGeneration(rawData.generation);
      }
    }
    prevDisplayStartRef.current = currentEntry.displayStart;
  }, [anchorGeneration, currentEntry.displayStart, isFirstPage, isPlaceholder, rawData]);

  const turns = useMemo<readonly ConversationTurn[]>(() => {
    if (!rawData || staleRevision || rawData.turns.length === 0) return [];
    const seen = new Set<string>();
    const result: ConversationTurn[] = [];
    for (const turn of rawData.turns) {
      if (seen.has(turn.id)) continue;
      seen.add(turn.id);
      result.push(turn);
    }
    return result;
  }, [rawData, staleRevision]);

  const revision = rawData?.revision || latestRevisionRef.current || "";
  const generation = rawData?.generation || anchorGeneration || "";
  const totalTurns = rawData?.totalTurns ?? 0;
  const matchedTurns = rawData?.matchedTurns ?? 0;
  const totalSteps = rawData?.totalSteps ?? 0;
  const totalCommands = rawData?.totalCommands ?? 0;
  const totalErrors = rawData?.totalErrors ?? 0;
  const sourceFile = rawData?.sourceFile ?? "compact";
  const displayStart = isPlaceholder ? prevDisplayStartRef.current : currentEntry.displayStart;

  const nextCursor = useMemo<{ cursor: number | null; anchorHash: string | undefined }>(() => {
    if (!rawData || staleRevision || !rawData.hasMore || rawData.turns.length === 0) {
      return { cursor: null, anchorHash: undefined };
    }
    if (order === "desc") {
      const candidate = rawData.nextBeforeTurnIndex ?? rawData.turns[rawData.turns.length - 1]?.turnIndex ?? null;
      return {
        cursor: candidate !== null && candidate > 0 ? candidate : null,
        anchorHash: rawData.nextBeforeAnchorHash ?? undefined,
      };
    }
    return {
      cursor: rawData.nextAfterTurnIndex ?? rawData.turns[rawData.turns.length - 1]?.turnIndex ?? null,
      anchorHash: rawData.nextAfterAnchorHash ?? undefined,
    };
  }, [order, rawData, staleRevision]);

  const hasPrev = !isFirstPage;
  const hasNext = Boolean(
    !staleRevision &&
      !isPlaceholder &&
      rawData &&
      rawData.hasMore &&
      rawData.turns.length > 0 &&
      !(order === "desc" && nextCursor.cursor === null),
  );
  const newerAvailable =
    order === "desc" &&
    !isFirstPage &&
    !staleRevision &&
    !isPlaceholder &&
    Boolean(rawData && page0TotalTurnsRef.current > 0 && rawData.totalTurns > page0TotalTurnsRef.current);

  const reanchor = useCallback(() => {
    const prevKey = prevQueryKeyRef.current;
    if (prevKey && prevKey !== page0QueryKey) {
      queryClient.removeQueries({ queryKey: prevKey, exact: true });
    }
    evictSessionContent(hostId, key);
    setCursorStack([INITIAL_CURSOR_ENTRY]);
    setAnchorGeneration("");
    latestRevisionRef.current = "";
    prevDisplayStartRef.current = 0;
    void queryClient.resetQueries({ queryKey: page0QueryKey, exact: true });
  }, [evictSessionContent, hostId, key, page0QueryKey, queryClient]);

  // Automatically re-anchor once on stale revision, cursor anchor mismatch, or generation rewrite (with cooldown).
  useEffect(() => {
    if (!staleRevision || !active) return;
    const sig = `${rawData?.generation ?? ""}:${rawData?.revision ?? ""}:${currentEntry.cursor ?? "p0"}:${currentEntry.anchorHash ?? ""}`;
    const now = Date.now();
    if (lastAutoReanchorRef.current.sig === sig || now - lastAutoReanchorRef.current.at < 2_000) {
      return;
    }
    lastAutoReanchorRef.current = { sig, at: now };
    reanchor();
  }, [active, currentEntry.anchorHash, currentEntry.cursor, rawData?.generation, rawData?.revision, reanchor, staleRevision]);

  const goPrev = useCallback(() => {
    if (isFirstPage) return;
    evictSessionContent(hostId, key);
    setCursorStack((prev) => {
      if (prev.length > 1) return prev.slice(0, -1);
      const top = prev[0];
      if (top && !isInitialCursorEntry(top)) return [INITIAL_CURSOR_ENTRY];
      return prev;
    });
  }, [evictSessionContent, hostId, isFirstPage, key]);

  const goNext = useCallback(() => {
    if (!hasNext || !rawData || isPlaceholder) return;
    evictSessionContent(hostId, key);
    if (isFirstPage && rawData.generation) {
      setAnchorGeneration(rawData.generation);
    }
    if (rawData.revision) {
      latestRevisionRef.current = rawData.revision;
    }
    const nextEntry: TurnCursorEntry = {
      cursor: nextCursor.cursor ?? undefined,
      anchorHash: nextCursor.anchorHash,
      fallbackOffset: rawData.offset + rawData.turns.length,
      displayStart: currentEntry.displayStart + rawData.turns.length,
    };
    setCursorStack((prev) =>
      prev.length >= MAX_CURSOR_STACK
        ? [...prev.slice(prev.length - MAX_CURSOR_STACK + 1), nextEntry]
        : [...prev, nextEntry],
    );
  }, [currentEntry.displayStart, evictSessionContent, hasNext, hostId, isFirstPage, isPlaceholder, key, nextCursor.anchorHash, nextCursor.cursor, rawData]);

  return {
    ...query,
    turns,
    displayStart,
    revision,
    generation,
    staleRevision,
    newerAvailable,
    totalTurns,
    matchedTurns,
    totalSteps,
    totalCommands,
    totalErrors,
    sourceFile,
    hasPrev,
    hasNext,
    isSwitchingPage: isPlaceholder && query.isFetching,
    goPrev,
    goNext,
    reanchor,
  };
}

export function conversationContentPrefixKey(hostId: string, key: string) {
  return hostKey(hostId, "conversation-content", key);
}

/**
 * Append-stable query key for on-demand full content expansion.
 * Scoped by `generation` (constant across pure EOF appends) + `turnId` + `turnRevision` so
 * unrelated EOF appends never invalidate or re-fetch open content.
 */
export function conversationContentQueryKey(hostId: string, input: ConversationContentInput) {
  const stableScope = input.generation || input.revision || "";
  return hostKey(
    hostId,
    "conversation-content",
    input.key,
    stableScope,
    input.turnId,
    input.turnRevision ?? "",
    input.stepId ?? "",
    input.field,
  );
}

/**
 * Lazily fetches full text, tool args, or step output for a specific turn/step when the user
 * clicks "Show all", passing `revision`, `generation`, and `turnRevision` for R3-Bug #6 parity.
 * Switches to a shared idle sentinel key when collapsed and immediately evicts the previously
 * expanded payload on collapse, scope change, or unmount so collapsed cards never pin payloads
 * in TanStack Query's cache while remaining mounted.
 */
export function useConversationContent(
  hostId: string,
  input: ConversationContentInput | null,
  enabled: boolean,
) {
  const fetchContent = useRpc(sessionConversationContent);
  const queryClient = useQueryClient();
  const active = enabled && Boolean(input?.key && input?.turnId);

  const keyStr = input?.key ?? "";
  const stableScope = input ? input.generation || input.revision || "" : "";
  const turnId = input?.turnId ?? "";
  const turnRevision = input?.turnRevision ?? "";
  const stepId = input?.stepId ?? "";
  const field = input?.field ?? ("text" as const);

  // Memoize on append-stable primitives (`stableScope = generation || revision`) so ordinary EOF
  // appends do not churn the key reference, while collapsing detaches from the real key immediately.
  const activeQueryKey = useMemo<readonly unknown[] | null>(
    () =>
      active
        ? conversationContentQueryKey(hostId, {
            key: keyStr,
            generation: stableScope || undefined,
            turnId,
            turnRevision: turnRevision || undefined,
            stepId: stepId || undefined,
            field,
          })
        : null,
    [active, field, hostId, keyStr, stableScope, stepId, turnId, turnRevision],
  );

  const query = useQuery({
    queryKey: activeQueryKey ?? DISABLED_CONVERSATION_CONTENT_KEY,
    queryFn: () => {
      if (!input) throw new Error("Missing conversation content target");
      return fetchContent(input);
    },
    enabled: active,
    staleTime: 60_000,
    gcTime: SINGLE_WINDOW_GC_TIME_MS,
    retry: 1,
  });

  // Registered AFTER `useQuery` so observer unsubscribe completes first on collapse/unmount,
  // allowing `type: "inactive"` to immediately free the payload without disturbing any active peer.
  const prevActiveKeyRef = useRef<readonly unknown[] | null>(null);
  useEffect(() => {
    const prevKey = prevActiveKeyRef.current;
    if (prevKey && prevKey !== activeQueryKey) {
      queryClient.removeQueries({ queryKey: prevKey, exact: true, type: "inactive" });
    }
    prevActiveKeyRef.current = activeQueryKey;
  }, [activeQueryKey, queryClient]);

  useEffect(
    () => () => {
      if (prevActiveKeyRef.current) {
        queryClient.removeQueries({ queryKey: prevActiveKeyRef.current, exact: true, type: "inactive" });
        prevActiveKeyRef.current = null;
      }
    },
    [queryClient],
  );

  return query;
}

/** Imperative cache-backed loader for full content when needed outside a mounted query. */
export function useConversationContentLoader(hostId: string) {
  const fetchContent = useRpc(sessionConversationContent);
  const client = useQueryClient();
  return useCallback(
    (input: ConversationContentInput) =>
      client.fetchQuery({
        queryKey: conversationContentQueryKey(hostId, input),
        queryFn: () => fetchContent(input),
        staleTime: 60_000,
        gcTime: SINGLE_WINDOW_GC_TIME_MS,
      }),
    [client, fetchContent, hostId],
  );
}

/** Append-stable query key for a single trace step window, keyed by `(generation, turnId, turnRevision, offset)`. */
export function conversationStepsQueryKey(hostId: string, input: ConversationStepsInput) {
  const stableScope = input.generation || input.revision || "";
  return hostKey(
    hostId,
    "conversation-steps",
    input.key,
    stableScope,
    input.turnId,
    input.turnRevision ?? "",
    input.includeThinking ?? true,
    input.offset ?? 0,
    input.limit ?? CONVERSATION_STEPS_PAGE_SIZE,
  );
}

export interface TurnStepsParams {
  key: string;
  turnId: string;
  revision?: string;
  generation?: string;
  turnRevision?: string;
  includeThinking: boolean;
  inlineSteps: readonly ConversationStep[];
  totalStepCount: number;
  stepsTruncated: boolean;
  enabled: boolean;
}

/**
 * Single-window step pagination hook (`sm.sessions.conversation-steps`) with O(1) retained memory
 * and immediate previous-window cache eviction. Uses a bounded `offsetStack` (`<= 64`). For
 * `windowOffset === 0`, uses `inlineSteps` ONLY when `!stepsTruncated` and
 * `inlineSteps.length >= Math.min(40, totalStepCount)`; otherwise fetches `[0, 40)` directly from
 * the server so shrinking inline steps on live refreshes can never create gaps.
 */
export function useTurnSteps(hostId: string, params: TurnStepsParams) {
  const fetchSteps = useRpc(sessionConversationSteps);
  const queryClient = useQueryClient();
  const {
    key,
    turnId,
    revision,
    generation,
    turnRevision,
    includeThinking,
    inlineSteps,
    totalStepCount,
    stepsTruncated,
    enabled,
  } = params;

  const [offsetStack, setOffsetStack] = useState<readonly number[]>([0]);
  const latestRevisionRef = useRef(revision);
  const prevOffsetRef = useRef(0);
  const prevStepsKeyRef = useRef<readonly unknown[] | null>(null);

  useEffect(() => {
    latestRevisionRef.current = revision;
  }, [revision]);

  // Reset offset stack ONLY on generation, turn identity/revision, or thinking filter change — never on EOF appends or inline-step shrink.
  const resetScope = `${hostId}::${key}::${generation ?? ""}::${turnId}::${turnRevision ?? ""}::${includeThinking ? "1" : "0"}`;
  const prevResetScopeRef = useRef(resetScope);
  useEffect(() => {
    if (prevResetScopeRef.current === resetScope) return;
    prevResetScopeRef.current = resetScope;
    setOffsetStack([0]);
    prevOffsetRef.current = 0;
  }, [resetScope]);

  const evictTurnStepContent = useCallback(() => {
    queryClient.removeQueries({
      queryKey: conversationContentPrefixKey(hostId, key),
      predicate: (q) => q.queryKey[5] === turnId && q.queryKey[7] !== "",
    });
  }, [hostId, key, queryClient, turnId]);

  // Collapse resets back to window 0 and evicts any lingering expanded step payloads from cache.
  useEffect(() => {
    if (!enabled) {
      evictTurnStepContent();
      setOffsetStack([0]);
      prevOffsetRef.current = 0;
    }
  }, [enabled, evictTurnStepContent]);

  const windowOffset = offsetStack[offsetStack.length - 1] ?? 0;
  const expectedWindow0 = Math.min(CONVERSATION_STEPS_PAGE_SIZE, totalStepCount);
  const useInlineWindow0 =
    windowOffset === 0 &&
    !stepsTruncated &&
    inlineSteps.length >= expectedWindow0 &&
    inlineSteps.length <= CONVERSATION_STEPS_PAGE_SIZE;
  const shouldFetch = enabled && !useInlineWindow0;

  const activeStepsQueryKey = useMemo<readonly unknown[] | null>(
    () =>
      shouldFetch
        ? conversationStepsQueryKey(hostId, {
            key,
            turnId,
            generation: generation || undefined,
            turnRevision: turnRevision || undefined,
            offset: windowOffset,
            limit: CONVERSATION_STEPS_PAGE_SIZE,
            includeThinking,
          })
        : null,
    [generation, hostId, includeThinking, key, shouldFetch, turnId, turnRevision, windowOffset],
  );

  const query = useQuery({
    queryKey: activeStepsQueryKey ?? DISABLED_CONVERSATION_STEPS_KEY,
    queryFn: () => {
      const currentRevision = latestRevisionRef.current;
      return fetchSteps({
        key,
        turnId,
        ...(currentRevision ? { revision: currentRevision } : {}),
        ...(generation ? { generation } : {}),
        ...(turnRevision ? { turnRevision } : {}),
        offset: windowOffset,
        limit: CONVERSATION_STEPS_PAGE_SIZE,
        includeThinking,
      });
    },
    enabled: shouldFetch,
    placeholderData: shouldFetch ? keepPreviousData : undefined,
    staleTime: 60_000,
    gcTime: SINGLE_WINDOW_GC_TIME_MS,
    retry: 1,
  });

  // Evict the previous step window from TanStack Query cache when stepping offsets, collapsing, or unmounting.
  useEffect(() => {
    const prevKey = prevStepsKeyRef.current;
    if (prevKey && prevKey !== activeStepsQueryKey) {
      queryClient.removeQueries({ queryKey: prevKey, exact: true, type: "inactive" });
    }
    prevStepsKeyRef.current = activeStepsQueryKey;
  }, [activeStepsQueryKey, queryClient]);

  useEffect(
    () => () => {
      if (prevStepsKeyRef.current) {
        queryClient.removeQueries({ queryKey: prevStepsKeyRef.current, exact: true, type: "inactive" });
        prevStepsKeyRef.current = null;
      }
      evictTurnStepContent();
    },
    [evictTurnStepContent, queryClient],
  );

  const isPlaceholder = shouldFetch && query.isPlaceholderData;
  const pageData = shouldFetch ? query.data : undefined;
  const staleRevision = Boolean(shouldFetch && !isPlaceholder && pageData?.staleRevision);

  useEffect(() => {
    if (!isPlaceholder) {
      prevOffsetRef.current = windowOffset;
    }
  }, [isPlaceholder, windowOffset]);

  const displayOffset = isPlaceholder ? prevOffsetRef.current : windowOffset;

  const steps = useMemo<readonly ConversationStep[]>(() => {
    if (useInlineWindow0) return inlineSteps;
    if (!pageData || staleRevision) return [];
    return pageData.steps;
  }, [inlineSteps, pageData, staleRevision, useInlineWindow0]);

  const nextOffset = useMemo(() => {
    if (!pageData) return windowOffset + steps.length;
    return pageData.nextOffset > pageData.offset ? pageData.nextOffset : pageData.offset + pageData.steps.length;
  }, [pageData, steps.length, windowOffset]);

  const effectiveTotalStepCount = Math.max(totalStepCount, pageData?.totalStepCount ?? 0, displayOffset + steps.length);
  const hasPrev = offsetStack.length > 1 || windowOffset > 0;
  const hasNext = useInlineWindow0
    ? false
    : Boolean(
        !staleRevision &&
          !isPlaceholder &&
          pageData &&
          pageData.hasMore &&
          nextOffset > windowOffset &&
          pageData.steps.length > 0,
      );

  const goPrev = useCallback(() => {
    if (!hasPrev) return;
    evictTurnStepContent();
    setOffsetStack((prev) => {
      if (prev.length > 1) return prev.slice(0, -1);
      if ((prev[0] ?? 0) > 0) return [0];
      return prev;
    });
  }, [evictTurnStepContent, hasPrev]);

  const goNext = useCallback(() => {
    if (!hasNext || isPlaceholder) return;
    evictTurnStepContent();
    setOffsetStack((prev) =>
      prev.length >= MAX_OFFSET_STACK
        ? [...prev.slice(prev.length - MAX_OFFSET_STACK + 1), nextOffset]
        : [...prev, nextOffset],
    );
  }, [evictTurnStepContent, hasNext, isPlaceholder, nextOffset]);

  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  return {
    steps,
    windowOffset: displayOffset,
    totalStepCount: effectiveTotalStepCount,
    hasPrev,
    hasNext,
    loading: shouldFetch && (query.isPending || (query.isFetching && isPlaceholder)),
    error: shouldFetch && query.isError ? query.error : null,
    staleRevision,
    goPrev,
    goNext,
    retry,
  };
}

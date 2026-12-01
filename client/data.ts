import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import {
  deleteSessions,
  listExtensions,
  listSessionKeys,
  listSessions,
  listTrash,
  previewDelete,
  purgeTrash,
  queryUsage,
  restoreTrash,
  sessionDetail,
} from "../shared/contracts";
import type { ExtensionListOutput } from "../shared/extensions-schema";
import { hostKey } from "../shared/format";
import type { ListInput, OperationResult, PreviewItem, PreviewOutput } from "../shared/schema";
import type { UsageInput, UsageOutput } from "../shared/usage-schema";

/**
 * Query hooks. Paseo gives each host its own query client; keys still start with the host ID so
 * data from one host can never be shown for another. Large bulk operations are automatically
 * chunked into safe RPC batches so selecting thousands of items never hits payload or batch limits.
 */

const RPC_CHUNK_SIZE = 1500;

function chunkArray<T>(items: readonly T[], size = RPC_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/** Compact deterministic key fingerprint so TanStack Query does not deep-serialize thousands of keys. */
function keysSignature(keys: readonly string[] | null): string | null {
  if (!keys || keys.length === 0) return null;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    for (let j = 0; j < key.length; j += 1) {
      const code = key.charCodeAt(j);
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ (code + j + 1), 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0xff, 0x01000193);
    h2 = Math.imul(h2 ^ i, 0xc2b2ae35);
  }
  return `${keys.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

export function useSessionList(hostId: string, input: ListInput, active = true) {
  const list = useRpc(listSessions);
  return useQuery({
    queryKey: hostKey(hostId, "list", input),
    queryFn: () => list(input),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    // Poll quickly while the first scan runs; pause periodic 30s polling when another tab is active.
    refetchInterval: (query) => (query.state.data?.scanning ? 1500 : active ? 30_000 : false),
    retry: 2,
  });
}

export function useMatchingSessionKeys(_hostId: string) {
  const fetchKeys = useRpc(listSessionKeys);
  return useMutation({
    mutationFn: (input: ListInput) => fetchKeys(input),
  });
}

export function useRefresh(hostId: string, input: ListInput) {
  const list = useRpc(listSessions);
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => list({ ...input, refresh: true }),
    onSuccess: (data) => {
      client.setQueryData(hostKey(hostId, "list", input), data);
      void client.invalidateQueries({ queryKey: hostKey(hostId) });
    },
  });
}

export function useSessionDetail(hostId: string, key: string | null, active = true) {
  const detail = useRpc(sessionDetail);
  return useQuery({
    queryKey: hostKey(hostId, "detail", key),
    queryFn: () => detail({ key: key ?? "" }),
    enabled: Boolean(key),
    staleTime: 10_000,
    refetchInterval: (query) => {
      if (!active) return false;
      const state = query.state.data?.session.state;
      if (state === "running") return 5_000;
      if (state === "recent") return 15_000;
      if (state === "idle") return 30_000;
      return false;
    },
    retry: 1,
  });
}

export function useDeletePreview(hostId: string, keys: string[] | null, enabled = true) {
  const preview = useRpc(previewDelete);
  const signature = keysSignature(keys);
  return useQuery({
    queryKey: hostKey(hostId, "preview", signature),
    queryFn: async (): Promise<PreviewOutput> => {
      const list = keys ?? [];
      if (list.length <= RPC_CHUNK_SIZE) return preview({ keys: list });
      const items: PreviewItem[] = [];
      let deletable = 0;
      let files = 0;
      let bytes = 0;
      for (const chunk of chunkArray(list)) {
        const res = await preview({ keys: chunk });
        items.push(...res.items);
        deletable += res.deletable;
        files += res.files;
        bytes += res.bytes;
      }
      return { items, deletable, files, bytes };
    },
    enabled: enabled && Boolean(keys?.length),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export class ChunkedDeleteError extends Error {
  constructor(
    readonly causeError: unknown,
    readonly committed: OperationResult[],
    readonly remainingKeys: string[],
  ) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = "ChunkedDeleteError";
  }
}

export function useDeleteSessions(hostId: string) {
  const remove = useRpc(deleteSessions);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (items: { key: string; fingerprint: string }[]) => {
      if (items.length <= RPC_CHUNK_SIZE) return remove({ items, confirm: true });
      const results: OperationResult[] = [];
      const chunks = chunkArray(items);
      for (let i = 0; i < chunks.length; i += 1) {
        try {
          const res = await remove({ items: chunks[i], confirm: true });
          results.push(...res.results);
        } catch (error) {
          if (results.length > 0) {
            const remainingKeys = chunks.slice(i).flatMap((chunk) => chunk.map((item) => item.key));
            throw new ChunkedDeleteError(error, results, remainingKeys);
          }
          throw error;
        }
      }
      return { results };
    },
    onSettled: () =>
      client.invalidateQueries({
        queryKey: hostKey(hostId),
        // Never refetch an open delete-preview dialog for keys that were just trashed.
        predicate: (query) => query.queryKey[2] !== "preview",
      }),
  });
}

export function useTrash(hostId: string, enabled: boolean) {
  const list = useRpc(listTrash);
  return useQuery({
    queryKey: hostKey(hostId, "trash"),
    queryFn: () => list({}),
    enabled,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
    retry: 2,
  });
}

export function useRestore(hostId: string) {
  const restore = useRpc(restoreTrash);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (trashIds: string[]) => {
      if (trashIds.length <= RPC_CHUNK_SIZE) return restore({ trashIds });
      const results: OperationResult[] = [];
      for (const chunk of chunkArray(trashIds)) {
        const res = await restore({ trashIds: chunk });
        results.push(...res.results);
      }
      return { results };
    },
    onSettled: () => client.invalidateQueries({ queryKey: hostKey(hostId) }),
  });
}

export function usePurge(hostId: string) {
  const purge = useRpc(purgeTrash);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { trashIds: string[]; all: boolean }) => {
      if (input.all || input.trashIds.length <= RPC_CHUNK_SIZE) return purge({ ...input, confirm: true });
      const results: OperationResult[] = [];
      for (const chunk of chunkArray(input.trashIds)) {
        const res = await purge({ trashIds: chunk, all: false, confirm: true });
        results.push(...res.results);
      }
      return { results };
    },
    onSettled: () => client.invalidateQueries({ queryKey: hostKey(hostId) }),
  });
}

/** Unified fetch status and refresh dispatchers for Usage, Extensions, and Trash tabs from the shared top bar. */
export function useTabFetchState(hostId: string) {
  const client = useQueryClient();
  const extListRpc = useRpc(listExtensions);
  const usageRpc = useRpc(queryUsage);
  const [extRefreshing, setExtRefreshing] = useState(false);
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const extQueryFetching = useIsFetching({ queryKey: hostKey(hostId, "extensions") }) > 0;
  const usageQueryFetching = useIsFetching({ queryKey: hostKey(hostId, "usage") }) > 0;
  const extFetching = extRefreshing || extQueryFetching;
  const usageFetching = usageRefreshing || usageQueryFetching;
  const trashFetching = useIsFetching({ queryKey: hostKey(hostId, "trash") }) > 0;

  const refreshExtensions = useCallback(() => {
    setExtRefreshing(true);
    void (async () => {
      try {
        const active = client.getQueriesData<ExtensionListOutput>({
          queryKey: hostKey(hostId, "extensions"),
          type: "active",
        });
        if (active.length === 0) {
          await client.refetchQueries({ queryKey: hostKey(hostId, "extensions"), type: "active" });
        } else {
          await Promise.all(
            active.map(async ([queryKey]) => {
              const rawProject = (queryKey as readonly unknown[])[3];
              const projectPath = typeof rawProject === "string" && rawProject ? rawProject : null;
              const fresh = await extListRpc({ projectPath, refresh: true });
              client.setQueryData(queryKey, fresh);
            }),
          );
        }
        await client.refetchQueries({ queryKey: hostKey(hostId, "extension-backups"), type: "active" });
      } catch {
        await client.refetchQueries({ queryKey: hostKey(hostId, "extensions"), type: "active" });
      } finally {
        setExtRefreshing(false);
      }
    })();
  }, [client, extListRpc, hostId]);

  const refreshUsage = useCallback(() => {
    setUsageRefreshing(true);
    void (async () => {
      try {
        const active = client.getQueriesData<UsageOutput>({
          queryKey: hostKey(hostId, "usage"),
          type: "active",
        });
        if (active.length === 0) {
          await client.refetchQueries({ queryKey: hostKey(hostId, "usage"), type: "active" });
        } else {
          await Promise.all(
            active.map(async ([queryKey]) => {
              const rawInput = (queryKey as readonly unknown[])[3];
              const input = rawInput && typeof rawInput === "object" ? (rawInput as UsageInput) : {};
              const fresh = await usageRpc({ ...input, refresh: true });
              client.setQueryData(queryKey, fresh);
            }),
          );
        }
      } catch {
        await client.refetchQueries({ queryKey: hostKey(hostId, "usage"), type: "active" });
      } finally {
        setUsageRefreshing(false);
      }
    })();
  }, [client, hostId, usageRpc]);

  const refreshTrash = useCallback(() => {
    void client.refetchQueries({ queryKey: hostKey(hostId, "trash"), type: "active" });
  }, [client, hostId]);

  return { extFetching, usageFetching, trashFetching, refreshExtensions, refreshUsage, refreshTrash };
}

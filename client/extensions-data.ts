import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  listExtensionBackups,
  listExtensions,
  rollbackExtensionBackup,
  toggleExtension,
} from "../shared/contracts";
import type { ExtensionListOutput, ToggleExtensionInput } from "../shared/extensions-schema";
import { hostKey } from "../shared/format";

/**
 * Fetches the full extension inventory for `(hostId, projectPath)` in a single RPC so switching
 * agent, kind, status, or search filters runs synchronously in memory with zero disk rescans.
 */
export function useExtensionsList(hostId: string, projectPath: string | null, enabled: boolean) {
  const list = useRpc(listExtensions);
  return useQuery({
    queryKey: hostKey(hostId, "extensions", projectPath ?? ""),
    queryFn: () => list({ projectPath }),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    refetchInterval: enabled ? 30_000 : false,
    retry: 2,
  });
}

export function useRefreshExtensions(hostId: string, projectPath: string | null) {
  const list = useRpc(listExtensions);
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => list({ projectPath, refresh: true }),
    onSuccess: (data) => {
      client.setQueryData(hostKey(hostId, "extensions", projectPath ?? ""), data);
      void client.invalidateQueries({ queryKey: hostKey(hostId, "extensions") });
    },
  });
}

export function useToggleExtension(hostId: string) {
  const toggle = useRpc(toggleExtension);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: ToggleExtensionInput) => toggle(input),
    onMutate: async (variables) => {
      const prefix = hostKey(hostId, "extensions");
      await client.cancelQueries({ queryKey: prefix });
      const previous = client.getQueriesData<ExtensionListOutput>({ queryKey: prefix });
      for (const [key, data] of previous) {
        if (!data) continue;
        client.setQueryData<ExtensionListOutput>(key, {
          ...data,
          items: data.items.map((item) => {
            if (item.id === variables.id) return { ...item, enabled: variables.enabled };
            if (item.meta.managedByPluginId === variables.id) return { ...item, enabled: variables.enabled };
            return item;
          }),
        });
      }
      return { previous };
    },
    onSuccess: (res, variables) => {
      if (!res.ok || !res.item) return;
      const updated = res.item;
      const prefix = hostKey(hostId, "extensions");
      const current = client.getQueriesData<ExtensionListOutput>({ queryKey: prefix });
      for (const [key, data] of current) {
        if (!data) continue;
        client.setQueryData<ExtensionListOutput>(key, {
          ...data,
          items: data.items.map((item) => {
            if (item.id === updated.id) return updated;
            if (item.meta.managedByPluginId === variables.id) return { ...item, enabled: updated.enabled };
            return item;
          }),
        });
      }
    },
    onError: (_err, _vars, context) => {
      if (!context?.previous) return;
      for (const [key, data] of context.previous) {
        client.setQueryData(key, data);
      }
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: hostKey(hostId, "extensions") });
      void client.invalidateQueries({ queryKey: hostKey(hostId, "extension-backups") });
    },
  });
}

export function useExtensionBackups(hostId: string, enabled: boolean) {
  const list = useRpc(listExtensionBackups);
  return useQuery({
    queryKey: hostKey(hostId, "extension-backups"),
    queryFn: () => list({}),
    enabled,
    staleTime: 5_000,
    retry: 1,
  });
}

export function useRollbackBackup(hostId: string) {
  const rollback = useRpc(rollbackExtensionBackup);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (backupId: string) => rollback({ backupId }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: hostKey(hostId, "extensions") });
      void client.invalidateQueries({ queryKey: hostKey(hostId, "extension-backups") });
    },
  });
}

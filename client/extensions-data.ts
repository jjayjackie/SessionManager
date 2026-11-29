import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  listExtensionBackups,
  listExtensions,
  rollbackExtensionBackup,
  toggleExtension,
} from "../shared/contracts";
import type { ExtensionListInput, ExtensionListOutput, ToggleExtensionInput } from "../shared/extensions-schema";
import { hostKey } from "../shared/format";

export function useExtensionsList(hostId: string, input: ExtensionListInput, enabled: boolean) {
  const list = useRpc(listExtensions);
  return useQuery({
    queryKey: hostKey(hostId, "extensions", input),
    queryFn: () => list(input),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    refetchInterval: enabled ? 30_000 : false,
    retry: 2,
  });
}

export function useRefreshExtensions(hostId: string, input: ExtensionListInput) {
  const list = useRpc(listExtensions);
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => list({ ...input, refresh: true }),
    onSuccess: (data) => {
      client.setQueryData(hostKey(hostId, "extensions", input), data);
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
          items: data.items.map((item) => (item.id === variables.id ? { ...item, enabled: variables.enabled } : item)),
        });
      }
      return { previous };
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

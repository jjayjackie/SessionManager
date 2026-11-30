import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { queryUsage } from "../shared/contracts";
import { hostKey } from "../shared/format";
import type { UsageInput } from "../shared/usage-schema";

/**
 * Queries per-host aggregated usage analytics (summary KPIs, time-series buckets, app/vendor/model/project
 * breakdowns, facets, and paginated request logs) via `sm.usage.query`.
 */
export function useUsageQuery(hostId: string, input: UsageInput, enabled: boolean) {
  const fetchUsage = useRpc(queryUsage);
  return useQuery({
    queryKey: hostKey(hostId, "usage", input),
    queryFn: () => fetchUsage(input),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    refetchInterval: (query) => (query.state.data?.scanning ? 2_000 : enabled ? 30_000 : false),
    retry: 2,
  });
}

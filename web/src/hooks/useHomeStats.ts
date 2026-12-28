import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getHomeStats, type HomeStatsResponse } from "../api-client/home";
import type { DashboardRange } from "../lib/dashboardRange";
import { RELAY_POLL_INTERVALS_MS } from "../lib/relayPolling";

export const HOME_STATS_QUERY_KEY = ["home", "stats"] as const;

export interface UseHomeStatsResult {
  data: HomeStatsResponse | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
}

export function useHomeStats(range: DashboardRange, runtime?: string): UseHomeStatsResult {
  const query = useQuery<HomeStatsResponse>({
    queryKey: [...HOME_STATS_QUERY_KEY, range, runtime],
    queryFn: ({ signal }) => getHomeStats(range, signal, undefined, runtime),
    placeholderData: keepPreviousData,
    staleTime: RELAY_POLL_INTERVALS_MS.dashboardMetrics,
    refetchInterval: RELAY_POLL_INTERVALS_MS.dashboardMetrics,
  });
  return {
    data: query.data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    refetch: query.refetch,
  };
}

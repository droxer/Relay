import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { RelaySession } from "../types";
import { mergeThreadDirectory, THREAD_DETAIL_GC_MS, threadDetailKey, threadHistoryKey, type ThreadHistory } from "../lib/threadDetailQuery";

/** Observe just the selected Thread. The directory remains a compact list. */
export function useThreadDetail(id: string | undefined, directory: RelaySession | undefined) {
  const { data } = useQuery<RelaySession>({
    queryKey: threadDetailKey(id),
    queryFn: () => { throw new Error("Thread details are hydrated by useSessionDetail"); }, enabled: false, gcTime: THREAD_DETAIL_GC_MS, structuralSharing: false,
  });
  return useMemo(() => mergeThreadDirectory(data, directory), [data, directory]);
}

export function useThreadHistory(id: string | undefined) {
  return useQuery<ThreadHistory>({
    queryKey: threadHistoryKey(id),
    queryFn: () => { throw new Error("Thread history is loaded by useOlderTranscript"); }, enabled: false, gcTime: THREAD_DETAIL_GC_MS, structuralSharing: false,
  }).data;
}

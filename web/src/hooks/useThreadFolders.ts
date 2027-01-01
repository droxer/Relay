import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { listSessionSummaries } from "../api-client/sessions";
import { appendOlderSessionPage, SESSIONS_QUERY_KEY } from "../lib/sessionPollMerge";
import { RELAY_POLL_INTERVALS_MS } from "../lib/relayPolling";
import type { ThreadKindFilter } from "../lib/threadKindFilter";
import type { RelaySession } from "../types";
import { useFolderPages, useFolderResult } from "./useProjectFolders";

// A complete head needs no second read. Otherwise a global cursor cannot tell
// us whether an older Project has any Threads at all.
export function useThreadFolders(sessions: RelaySession[], enabled: boolean, kind: ThreadKindFilter, search: string) {
  const scope = JSON.stringify([kind, search, enabled]);
  const folders = useFolderPages(scope);
  const active = enabled && !search.trim();
  const result = useQuery({
    queryKey: [...SESSIONS_QUERY_KEY, "folders", kind, folders.pages],
    enabled: active,
    queryFn: ({ signal }) => listSessionSummaries(signal, {
      limit: 20, includeActivity: true, preview: true, kind, folders: folders.pages,
    }),
    placeholderData: (previous, query) => query?.queryKey.at(-2) === kind ? previous : undefined,
    refetchInterval: RELAY_POLL_INTERVALS_MS.idleCollections,
    staleTime: RELAY_POLL_INTERVALS_MS.sessions,
  });
  const data = useFolderResult(scope, result.data, result.isError);
  const page = active && data?.groupTotals ? data : undefined;
  const combined = useMemo(() => page ? appendOlderSessionPage(sessions, page.sessions) : sessions, [sessions, page]);
  return {
    sessions: combined,
    controls: {
      ...folders, totals: page?.groupTotals, pending: active && result.isPending,
      busy: active && result.isPlaceholderData,
      retry: active && result.isError ? () => void result.refetch() : undefined,
    },
  };
}

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { matchingThreadGoals } from "../api-client/sessions";
import { useDebouncedValue } from "./useDebouncedValue";
import { matchesThreadQuery } from "../lib/threads";
import type { RelaySession } from "../types";

/** Search only the missing portions of long prompts after typing settles. */
export function useThreadGoalMatches(threads: RelaySession[], threadQuery: string) {
  const search = threadQuery.trim().toLowerCase();
  const settled = useDebouncedValue(search, 250);
  const ids = search && search === settled ? threads
    .filter(session => session.taskGoalTruncated && !matchesThreadQuery(session, search))
    .map(session => session.id).sort() : [];
  const { data: matches } = useQuery({
    queryKey: ["thread-goal-matches", settled, ids],
    enabled: ids.length > 0,
    queryFn: ({ signal }) => matchingThreadGoals(ids, settled, signal),
    staleTime: Infinity,
    gcTime: 60_000,
  });
  return useMemo(() => new Set(matches), [matches]);
}

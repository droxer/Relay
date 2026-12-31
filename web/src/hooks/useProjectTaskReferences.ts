import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { listTasks } from "../api-client/tasks";
import { TASKS_QUERY_KEY } from "./useRelayData";
import { projectTaskIndex } from "../lib/projectTaskReferences";

export function useProjectTaskReferences(projectId: string | null, hasReferences: boolean) {
  const [requested, setRequested] = useState<string | null>(null);
  const { data, isError } = useQuery({
    queryKey: [...TASKS_QUERY_KEY, projectId, "issues"],
    enabled: Boolean(projectId && (hasReferences || requested === projectId)),
    queryFn: async ({ signal }) => {
      if (!projectId) return [];
      return (await listTasks(signal, { projectId, scope: "issues" })).tasks;
    },
    staleTime: 15_000,
  });
  return useMemo(() => projectId ? {
    index: projectTaskIndex(projectId, data ?? []),
    request: () => setRequested(projectId),
    state: data ? "ready" as const : isError ? "error" as const : "loading" as const,
  } : null, [projectId, data, isError]);
}

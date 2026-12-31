import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listTaskArtifacts } from "../api";
import { latestThreadArtifacts } from "../lib/threadArtifacts";
import type { RelayArtifact } from "../types";

/** A task can span threads, and a thread can contain work for multiple tasks.
 * Only the task endpoint knows which runs belong to the selected task.
 * Keep historical transcript attachments selectable without listing them. */
export function useExecutionFiles(taskId: string | undefined, artifacts: RelayArtifact[]) {
  const client = useQueryClient();
  const latestId = artifacts[0]?.id;
  const query = useQuery({
    queryKey: ["task-artifacts", taskId, false],
    enabled: Boolean(taskId),
    queryFn: ({ signal }) => listTaskArtifacts(taskId!, signal),
  });
  useEffect(() => {
    if (taskId && latestId) void client.invalidateQueries({ queryKey: ["task-artifacts", taskId] });
  }, [client, taskId, latestId]);

  const files = useMemo(() => {
    if (!taskId) return { listed: latestThreadArtifacts(artifacts), selectable: artifacts };
    const listed = query.data?.taskId === taskId ? query.data.artifacts : [];
    const ids = new Set(artifacts.map(file => file.id));
    return { listed, selectable: [...artifacts, ...listed.filter(file => !ids.has(file.id))] };
  }, [artifacts, query.data, taskId]);
  return {
    ...files, taskId,
    loading: Boolean(taskId && query.isLoading),
    retry: taskId && query.isError ? () => void query.refetch() : undefined,
  };
}

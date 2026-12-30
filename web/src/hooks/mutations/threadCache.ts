import type { QueryClient } from "@tanstack/react-query";
import { reconcileSessionSnapshot, refreshSessionAfterWrite } from "../../lib/sessionSnapshotQuery";
import { readThreadDetail, removeThreadDetail, threadDetailKey } from "../../lib/threadDetailQuery";
import { THREAD_QUEUE_QUERY_KEY } from "../../lib/threadQueue";
import { taskWorkflowSessionQueryKey } from "../../lib/workflowRuns";
import type { RelaySession } from "../../types";
import { invalidateTaskState, refreshAfterThreadDeletion } from "../taskStateQueries";
import { applyProjectDiscussionDeletions, PROJECT_DISCUSSIONS_QUERY_KEY } from "../useProjectDiscussions";
import { SESSIONS_QUERY_KEY, THREAD_TASKS_QUERY_KEY } from "../useRelayData";

export const cacheSession = (queryClient: QueryClient, session: RelaySession, { refreshExecution = false } = {}) => {
  // A compact response can need history reads after the write has succeeded.
  // The detail or stream will retry if those reads fail.
  const merge = () => reconcileSessionSnapshot(queryClient, session);
  const sync = refreshExecution && !session.execution
    ? refreshSessionAfterWrite(queryClient, session.id).catch(merge)
    : merge();
  void sync.catch(() => undefined);
  if (session.projectId) void queryClient.invalidateQueries({ queryKey: [...PROJECT_DISCUSSIONS_QUERY_KEY, session.projectId] });
};

export const cacheSessionDeletions = (queryClient: QueryClient, results: ReadonlyMap<string, RelaySession["execution"]>) => {
  if (!results.size) return;
  applyProjectDiscussionDeletions(queryClient, results);
  const requestedAt = new Date().toISOString();
  const deleted = new Set<string>();
  for (const [id, execution] of results) {
    const current = readThreadDetail(queryClient, id);
    if (!execution) {
      deleted.add(id);
      removeThreadDetail(queryClient, id);
      queryClient.removeQueries({ queryKey: [...THREAD_TASKS_QUERY_KEY, id] });
      queryClient.removeQueries({ queryKey: [...THREAD_QUEUE_QUERY_KEY, id] });
      queryClient.removeQueries({ queryKey: ["transcript-history", id] });
      queryClient.removeQueries({ queryKey: taskWorkflowSessionQueryKey(id) });
    } else if (current) queryClient.setQueryData(threadDetailKey(id), {
      ...current, execution, deletionRequestedAt: current.deletionRequestedAt ?? requestedAt,
    });
  }
  queryClient.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, current => current?.flatMap(session => {
    if (!results.has(session.id)) return [session];
    const execution = results.get(session.id);
    return execution ? [{ ...session, execution, deletionRequestedAt: session.deletionRequestedAt ?? requestedAt }] : [];
  }));
  invalidateTaskState(queryClient);
  void queryClient.invalidateQueries({ queryKey: PROJECT_DISCUSSIONS_QUERY_KEY });
  refreshAfterThreadDeletion(queryClient, deleted);
};

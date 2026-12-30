import type { InfiniteData, QueryClient, QueryFilters } from "@tanstack/react-query";
import type { RelaySession, RelayTaskListItem, TaskReview, TaskRunsResponse, TasksResponse } from "../types";
import { HOME_STATS_QUERY_KEY } from "./useHomeStats";
import { SESSIONS_QUERY_KEY, TASKS_QUERY_KEY, THREAD_TASKS_QUERY_KEY } from "./useRelayData";
import { TASK_RECORD_QUERY_KEY } from "./useTaskRecord";
import { WORKSPACE_ACTIVITY_QUERY_KEY } from "./useWorkspaceActivity";

function revalidate(client: QueryClient, filters: QueryFilters) {
  // Invalidation normally replaces an older refetch. A query without data
  // would reuse its initial request, which may have started before this write.
  void client.cancelQueries({ ...filters, predicate: query => query.state.data === undefined });
  void client.invalidateQueries(filters);
}

/** Deleted Threads can also appear in a frozen review or a disabled older
 * Automation page. Invalidation alone would leave those links clickable. */
export function refreshAfterThreadDeletion(client: QueryClient, deleted: ReadonlySet<string>) {
  if (!deleted.size) return;
  for (const key of [TASK_RECORD_QUERY_KEY, "task-activity", "task-artifacts", "task-workspace-status"]) {
    revalidate(client, { queryKey: [key] });
  }
  // Select by the old data, then reset by key. A data-dependent predicate
  // would stop matching after reset and skip the active observer's refetch.
  type Ledger = TaskRunsResponse | InfiniteData<TaskRunsResponse>;
  for (const [queryKey, data] of client.getQueriesData<Ledger>({ queryKey: ["task-runs"] })) {
    const pages = data && ("pages" in data ? data.pages : [data]);
    if (!pages || pages.some(page => page.runs.some(run => run.sessionIds.some(id => deleted.has(id))))) {
      void client.resetQueries({ queryKey, exact: true });
    }
  }
  for (const [queryKey, brief] of client.getQueriesData<TaskReview>({ queryKey: ["task-review"] })) {
    if (!brief || (brief.sessionId && deleted.has(brief.sessionId))
      || (brief.sourceDiscussion && deleted.has(brief.sourceDiscussion.threadId))) {
      void client.resetQueries({ queryKey, exact: true });
    }
  }
}

/** Thread summaries also carry linked Task status and the Home attention count. */
export function invalidateTaskState(client: QueryClient, taskIds: readonly string[] = []) {
  revalidate(client, { queryKey: TASKS_QUERY_KEY });
  revalidate(client, { queryKey: SESSIONS_QUERY_KEY, exact: true });
  revalidate(client, { queryKey: HOME_STATS_QUERY_KEY });
  revalidate(client, { queryKey: WORKSPACE_ACTIVITY_QUERY_KEY });
  for (const id of new Set(taskIds)) {
    revalidate(client, { queryKey: [TASK_RECORD_QUERY_KEY, id], exact: true });
    revalidate(client, { queryKey: ["task-runs", id] });
  }
}

/** A Thread snapshot carries no Task revision. Re-read the server's Task
 * projections when a linked round changes, including its Automation ledger. */
export function invalidateThreadTaskState(
  client: QueryClient,
  session: Pick<RelaySession, "id"> & Partial<Pick<RelaySession, "activeRoundId" | "collaborationRounds" | "taskActivity">>,
  knownTaskId?: string,
) {
  const scope = session.collaborationRounds?.find(round => round.roundId === session.activeRoundId)?.workScope;
  const ids = new Set<string>();
  if (scope?.kind === "task") ids.add(scope.taskId);
  if (knownTaskId) ids.add(knownTaskId);
  if (session.taskActivity?.origin) ids.add(session.taskActivity.origin.taskId);

  const taskLists = client.getQueriesData<TasksResponse | RelayTaskListItem[]>({ queryKey: TASKS_QUERY_KEY });
  const records = client.getQueriesData<RelayTaskListItem>({ queryKey: [TASK_RECORD_QUERY_KEY] });
  const candidates = [...taskLists.flatMap<RelayTaskListItem>(([, value]) => Array.isArray(value) ? value : value?.tasks ?? []),
    ...records.flatMap(([, record]) => record ? [record] : [])];
  for (const task of candidates) {
    if (task.linkedSessionIds?.includes(session.id) || task.awaiting?.sessionId === session.id) {
      ids.add(task.id);
    }
  }
  for (const task of candidates) {
    if (ids.has(task.id) && task.sourceRoutineId) ids.add(task.sourceRoutineId);
  }
  if (ids.size) invalidateTaskState(client, [...ids]);
  else revalidate(client, { queryKey: [...THREAD_TASKS_QUERY_KEY, session.id], exact: true });
}

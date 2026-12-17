import type { QueryClient } from "@tanstack/react-query";
import { isTaskListScope } from "../../domain-types/tasks";
import { isOlderTaskRevision, mergeTaskSummaryIntoTasks, taskSummaryFromTask } from "../../lib/taskSummary";
import type { RelayTask, RelayTaskListItem, RelayTaskSummary } from "../../types";
import { invalidateTaskState } from "../taskStateQueries";
import { COMPUTER_TASKS_QUERY_KEY, TASKS_QUERY_KEY } from "../useRelayData";
import { TASK_RECORD_QUERY_KEY } from "../useTaskRecord";

export const taskLists = (queryClient: QueryClient) => queryClient.getQueriesData<RelayTaskSummary[]>({ queryKey: TASKS_QUERY_KEY })
  .filter((entry): entry is [typeof entry[0], RelayTaskSummary[]] => Array.isArray(entry[1]));

export const filterTaskLists = (queryClient: QueryClient, keep: (task: RelayTaskSummary) => boolean) => {
  for (const [key] of taskLists(queryClient)) {
    queryClient.setQueryData<RelayTaskSummary[]>(key, current => current?.filter(keep));
  }
};

export const cacheTask = (queryClient: QueryClient, task: RelayTask) => {
  const summary = taskSummaryFromTask(task);
  for (const [key] of taskLists(queryClient)) {
    const first = key[TASKS_QUERY_KEY.length];
    const computerId = first === COMPUTER_TASKS_QUERY_KEY.at(-1) ? key[COMPUTER_TASKS_QUERY_KEY.length] : undefined;
    const projectId = computerId || isTaskListScope(first) ? undefined : first;
    const scope = computerId ? key[COMPUTER_TASKS_QUERY_KEY.length + 1]
      : projectId ? key[TASKS_QUERY_KEY.length + 1] : first;
    const bound = task.workspaceBinding?.computerId || task.computerId;
    const inWorkspace = computerId ? !task.projectId && (!bound || bound === computerId)
      : !projectId || projectId === task.projectId;
    const inScope = scope === "automations"
      ? task.isRoutine || (task.sourceRoutineId && ["assigned", "queued", "running", "waiting_for_human", "review"].includes(task.status))
      : scope === "board" ? !task.isRoutine && !task.sourceRoutineId : scope !== "issues" || !task.isRoutine;
    queryClient.setQueryData<RelayTaskSummary[]>(key, current => current && (
      inScope && inWorkspace
        ? mergeTaskSummaryIntoTasks(current, summary)
        : current.filter(row => row.id !== task.id || isOlderTaskRevision(summary, row))
    ));
  }
};

export const publishTaskState = async (queryClient: QueryClient, task: RelayTask, requestedTaskId = task.id, seedRecord = false) => {
  const queryKey = [TASK_RECORD_QUERY_KEY, task.id];
  await Promise.all([
    queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY }),
    queryClient.cancelQueries({ queryKey, exact: true }),
  ]);
  const summary = taskSummaryFromTask(task);
  queryClient.setQueryData<RelayTaskListItem>(queryKey, current => {
    if (!current) return seedRecord ? summary : undefined;
    return isOlderTaskRevision(summary, current) ? current : { ...current, ...summary };
  });
  cacheTask(queryClient, task);
  invalidateTaskState(queryClient, [task.id, requestedTaskId, ...(task.sourceRoutineId ? [task.sourceRoutineId] : [])]);
};

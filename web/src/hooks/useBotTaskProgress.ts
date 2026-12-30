import { useQueries, type Query } from "@tanstack/react-query";
import { listTaskProgress, type TaskProgressRow } from "../api";
import type { DerivedMessage } from "../lib/projectMessages";
import { isSettledTaskStatus, RELAY_POLL_INTERVALS_MS } from "../lib/relayPolling";

export const BOT_TASK_PROGRESS_KEY = "bot-task-progress";

// One request per page of distinct references across the mounted transcript.
// A task can recur in many replies without acquiring a poller per message.
export function useBotTaskProgress(projectId: string | null, messages: DerivedMessage[], start: number) {
  const ids = new Set<string>();
  if (projectId) {
    for (let i = start; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.kind === "agent") msg.taskIds?.forEach(id => ids.add(id));
    }
  }
  const keys = [...ids];
  const batches: string[][] = [];
  for (let i = 0; i < keys.length; i += 100) batches.push(keys.slice(i, i + 100));
  const results = useQueries({
    queries: batches.map(batch => ({
      queryKey: [BOT_TASK_PROGRESS_KEY, projectId, batch],
      queryFn: ({ signal }: { signal: AbortSignal }) => listTaskProgress(projectId!, batch, signal),
      refetchInterval: (query: Query<{ tasks: TaskProgressRow[] }>) =>
        query.state.data?.tasks.every(task => isSettledTaskStatus(task.status))
          ? RELAY_POLL_INTERVALS_MS.settledTaskRecord : RELAY_POLL_INTERVALS_MS.tasks,
      gcTime: 120_000,
    })),
  });
  const rows = new Map<string, TaskProgressRow>();
  for (const result of results) {
    for (const task of result.data?.tasks ?? []) rows.set(task.id, task);
  }
  return rows;
}

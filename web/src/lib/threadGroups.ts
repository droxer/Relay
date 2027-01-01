import type { ThreadItem } from "./threads.js";
import { threadAwaitsHuman, threadWaitIndex, type ThreadWaitSource } from "./awaitingInput.ts";
import { shownExecutionPhase } from "./queuedRun.ts";

export type ThreadGroups = {
  needsYou: ThreadItem[];
  running: ThreadItem[];
  /** Admitted runs no computer has taken yet, the longest wait first. */
  queued: ThreadItem[];
  idle: ThreadItem[];
};

/** A queue reads front to back: the run admitted first is next in line. A
 *  record from an older backend carries no admission time and sorts after
 *  every timed one, keeping its newest-first place among the untimed. */
function byQueueOrder(a: ThreadItem, b: ThreadItem): number {
  const left = a.session.execution?.queuedAt ?? "";
  const right = b.session.execution?.queuedAt ?? "";
  if (left === right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  return left < right ? -1 : 1;
}

// Partition owner-scoped threads by the signal that matters for agent
// work: which threads await a human decision (needsYou), which have a live
// agent (running), which wait for a computer to take their run (queued), and
// which are settled (idle). A live or queued run overrides a non-running
// status. Input order (newest-first) is preserved within groups, except the
// queue, which reads in the order its runs were admitted. Given the reader's
// clock, a run still inside its queue grace counts as running.
// Waiting is read with the tasks, by the same rule as the thread's prompt: a
// thread whose task moved on is not waiting, one a waiting task names is.
export function groupThreads(
  items: readonly ThreadItem[],
  tasks: ThreadWaitSource = [],
  now?: number,
): ThreadGroups {
  // Indexed once here, not per thread: the rail regroups on every streamed frame.
  const waits = threadWaitIndex(tasks);
  const needsYou: ThreadItem[] = [];
  const running: ThreadItem[] = [];
  const queued: ThreadItem[] = [];
  const idle: ThreadItem[] = [];
  for (const item of items) {
    const phase = shownExecutionPhase(item.session, { nodeOffline: item.nodeOffline, now });
    if (phase === "queued") {
      queued.push(item);
    } else if (phase && phase !== "terminal") {
      running.push(item);
    } else if (threadAwaitsHuman(item.session, waits, item.taskAwaitsHuman)) {
      needsYou.push(item);
    } else if (!item.session.execution && (item.session.status === "running" || item.runningAgent)) {
      running.push(item);
    } else {
      idle.push(item);
    }
  }
  // Array#sort is stable, so equal admission times keep newest-first order.
  return { needsYou, running, queued: queued.sort(byQueueOrder), idle };
}

/** Group settled rows by local calendar date, preserving their recency order. */
export function groupThreadsByActivity(items: readonly ThreadItem[], now: number) {
  const date = new Date(now);
  const daysSinceMonday = (date.getDay() + 6) % 7;
  const startOfDay = (daysAgo: number) => (
    new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysAgo).getTime()
  );
  const today = startOfDay(0);
  const yesterday = startOfDay(1);
  const thisWeek = startOfDay(daysSinceMonday);
  const lastWeek = startOfDay(daysSinceMonday + 7);
  const thisMonth = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const lastMonth = new Date(date.getFullYear(), date.getMonth() - 1, 1).getTime();
  const groups = {
    today: [] as ThreadItem[],
    yesterday: [] as ThreadItem[],
    this_week: [] as ThreadItem[],
    last_week: [] as ThreadItem[],
    earlier_this_month: [] as ThreadItem[],
    last_month: [] as ThreadItem[],
    older: [] as ThreadItem[],
  };

  for (const item of items) {
    const updatedAt = Date.parse(item.session.updatedAt);
    if (updatedAt >= today) groups.today.push(item);
    else if (updatedAt >= yesterday) groups.yesterday.push(item);
    else if (updatedAt >= thisWeek) groups.this_week.push(item);
    else if (updatedAt >= lastWeek) groups.last_week.push(item);
    else if (updatedAt >= thisMonth) groups.earlier_this_month.push(item);
    else if (updatedAt >= lastMonth) groups.last_month.push(item);
    else groups.older.push(item);
  }
  return groups;
}

export type ThreadTone = "attn" | "run" | "queued" | "idle";

export function groupThreadRowsByProject(sections: readonly {
  tone: ThreadTone;
  items: readonly ThreadItem[];
}[]) {
  // First appearance in the attention-ordered window sets the project's rank.
  const groups = new Map<string | null, { item: ThreadItem; tone: ThreadTone }[]>();
  for (const { items, tone } of sections) {
    for (const item of items) {
      const id = item.session.projectId || null;
      const rows = groups.get(id);
      if (rows) rows.push({ item, tone });
      else groups.set(id, [{ item, tone }]);
    }
  }
  return groups;
}

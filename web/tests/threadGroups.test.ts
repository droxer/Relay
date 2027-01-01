import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { groupThreadRowsByProject, groupThreads, groupThreadsByActivity } from "../src/lib/threadGroups.js";
import { mergeSessionSummaries } from "../src/lib/sessionPollMerge.js";
import type { ThreadItem } from "../src/lib/threads.js";
import type { AgentName, RelaySession, RelayTaskListItem, SessionSummary } from "../src/types.js";

function item(
  id: string,
  status: RelaySession["status"],
  runningAgent?: AgentName,
): ThreadItem {
  const session = {
    id,
    workspacePath: "/workspace",
    ownerUserId: "alice",
    taskGoal: `goal ${id}`,
    participants: ["human", "claude"],
    status,
    phase: status,
    createdAt: "2026-07-01T12:00:00.000Z",
    updatedAt: "2026-07-01T12:00:00.000Z",
    agentRuns: [],
    artifacts: [],
    decisions: [],
    events: [],
  } as unknown as RelaySession;
  return { session, runningAgent };
}

describe("groupThreads", () => {
  it("routes waiting_for_human to needsYou", () => {
    const { needsYou, running, idle } = groupThreads([item("a", "waiting_for_human")]);
    assert.deepEqual(needsYou.map((c) => c.session.id), ["a"]);
    assert.equal(running.length, 0);
    assert.equal(idle.length, 0);
  });

  it("routes running status to running", () => {
    const { running } = groupThreads([item("a", "running")]);
    assert.deepEqual(running.map((c) => c.session.id), ["a"]);
  });

  it("treats a live runningAgent as running even when status is not running", () => {
    const { running } = groupThreads([item("a", "completed", "claude")]);
    assert.deepEqual(running.map((c) => c.session.id), ["a"]);
  });

  it("routes completed/failed/cancelled to idle", () => {
    const { idle } = groupThreads([
      item("a", "completed"),
      item("b", "failed"),
      item("c", "cancelled"),
    ]);
    assert.deepEqual(idle.map((c) => c.session.id), ["a", "b", "c"]);
  });

  it("preserves input order within each group", () => {
    const { needsYou } = groupThreads([
      item("x", "waiting_for_human"),
      item("y", "running"),
      item("z", "waiting_for_human"),
    ]);
    assert.deepEqual(needsYou.map((c) => c.session.id), ["x", "z"]);
  });
});

describe("groupThreadsByActivity", () => {
  function activity(id: string, updatedAt: string): ThreadItem {
    const base = item(id, "completed");
    return { ...base, session: { ...base.session, updatedAt } };
  }

  it("uses local calendar boundaries and keeps rows in newest-first order", () => {
    const groups = groupThreadsByActivity([
      activity("morning", "2026-12-03T08:00:00"),
      activity("midnight", "2026-12-03T00:00:00"),
      activity("yesterday", "2026-12-02T23:59:59"),
      activity("monday", "2026-11-30T00:00:00"),
      activity("last-sunday", "2026-11-29T23:59:59"),
      activity("last-month", "2026-11-22T23:59:59"),
      activity("older", "2026-10-31T23:59:59"),
      activity("unknown", ""),
    ], new Date(2026, 11, 3, 9).getTime());

    assert.deepEqual(Object.entries(groups).map(([key, items]) => [
      key, items.map(({ session }) => session.id),
    ]), [
      ["today", ["morning", "midnight"]],
      ["yesterday", ["yesterday"]],
      ["this_week", ["monday"]],
      ["last_week", ["last-sunday"]],
      ["earlier_this_month", []],
      ["last_month", ["last-month"]],
      ["older", ["older", "unknown"]],
    ]);
  });

  it("keeps Sunday in Yesterday on Monday and regroups after midnight", () => {
    const sunday = activity("sunday", "2026-11-29T08:00:00");
    assert.deepEqual(groupThreadsByActivity([sunday], new Date(2026, 10, 29, 23, 59).getTime()).today, [sunday]);
    const monday = groupThreadsByActivity([sunday], new Date(2026, 10, 30).getTime());
    assert.deepEqual(monday.yesterday, [sunday]);
    assert.deepEqual(monday.last_week, []);
  });

  it("uses monthly ranges for activity older than last week", () => {
    const lastWeek = activity("last-week", "2026-12-07T00:00:00");
    const thisMonth = activity("this-month", "2026-12-01T00:00:00");
    const lastMonth = activity("last-month", "2026-11-01T00:00:00");
    const groups = groupThreadsByActivity([lastWeek, thisMonth, lastMonth], new Date(2026, 11, 17).getTime());

    assert.deepEqual(groups.last_week, [lastWeek]);
    assert.deepEqual(groups.earlier_this_month, [thisMonth]);
    assert.deepEqual(groups.last_month, [lastMonth]);
  });
});

describe("groupThreads awaiting an answer", () => {
  it("does not file a completed task's summary-only thread under needsYou", () => {
    // The list omits collaboration rounds. Its old blocked result must not
    // override the linked task's current lifecycle before detail is loaded.
    const [session] = mergeSessionSummaries([], [{
      ...item("a", "completed").session,
      workOutcome: "blocked", eventCount: 10, runCount: 1, artifactCount: 0,
    } as SessionSummary]);
    const tasks = [{ id: "task_a", status: "done", isRoutine: false, linkedSessionIds: ["a"] }] as RelayTaskListItem[];
    const groups = groupThreads([{ session }], tasks);
    assert.deepEqual(groups.needsYou, []);
    assert.deepEqual(groups.idle.map((entry) => entry.session.id), ["a"]);
  });

  function settled(id: string, status: RelaySession["status"]): ThreadItem {
    const base = item(id, status);
    return { ...base, session: { ...base.session, workOutcome: "blocked" } };
  }

  it("routes a round that stopped to ask to needsYou", () => {
    // The backend closes such a session `completed` with workOutcome
    // "blocked"; it is waiting on its human, not finished.
    const { needsYou, idle } = groupThreads([settled("a", "completed")]);
    assert.deepEqual(needsYou.map((c) => c.session.id), ["a"]);
    assert.equal(idle.length, 0);
  });

  it("follows the thread's task rather than its stale blocked outcome", () => {
    const scoped = (id: string): ThreadItem => {
      const base = settled(id, "completed");
      return { ...base, session: { ...base.session, activeRoundId: "r", collaborationRounds: [{ roundId: "r", workScope: { kind: "task", taskId: `task_${id}` } }] } as RelaySession };
    };
    const tasks = [
      { id: "task_a", status: "done", isRoutine: false, linkedSessionIds: ["a"] },
      {
        id: "task_c", status: "waiting_for_human", isRoutine: false, waitingSessionId: "c", linkedSessionIds: ["c"],
        awaiting: { questionId: "q_1", kind: "question", text: "Which vault?", options: [], notes: [], sessionId: "c", resumable: true },
      },
    ] as RelayTaskListItem[];
    const answered = item("c", "completed");
    const { needsYou, idle } = groupThreads([scoped("a"), scoped("b"), answered], tasks);
    // a: its task is done. b: its task is not loaded, so its own record stands.
    // c: its last turn was a status question, but its task still waits here.
    assert.deepEqual(needsYou.map((c) => c.session.id), ["b", "c"]);
    assert.deepEqual(idle.map((c) => c.session.id), ["a"]);
  });

  it("keeps a failed thread idle even though its outcome reads blocked", () => {
    const { needsYou, idle } = groupThreads([settled("a", "failed")]);
    assert.equal(needsYou.length, 0);
    assert.deepEqual(idle.map((c) => c.session.id), ["a"]);
  });

  it("files a queued run under queued, the longest wait first", () => {
    const queued = (id: string, queuedAt: string | null, updatedAt: string): ThreadItem => {
      const base = item(id, "running");
      return { ...base, session: { ...base.session, updatedAt, execution: { phase: "queued", queuedAt } } as RelaySession };
    };
    const running = item("r", "running");
    const live = { ...running, session: { ...running.session, execution: { phase: "running" } } as RelaySession };
    const groups = groupThreads([
      queued("newer", "2026-07-01T12:05:00.000Z", "2026-07-01T12:09:00.000Z"),
      live,
      queued("older", "2026-07-01T12:01:00.000Z", "2026-07-01T12:02:00.000Z"),
      queued("unknown", null, "2026-07-01T12:03:00.000Z"),
    ]);
    assert.deepEqual(groups.queued.map((c) => c.session.id), ["older", "newer", "unknown"]);
    assert.deepEqual(groups.running.map((c) => c.session.id), ["r"]);
  });

  it("files a run inside its queue grace under running, then under queued", () => {
    const base = item("q", "running");
    const queued = { ...base, session: { ...base.session, execution: { phase: "queued", queuedAt: "2026-07-01T12:00:00.000Z", computerOnline: true } } as RelaySession };
    const admitted = Date.parse("2026-07-01T12:00:00.000Z");
    assert.deepEqual(groupThreads([queued], [], admitted + 3_000).running.map((c) => c.session.id), ["q"]);
    assert.deepEqual(groupThreads([queued], [], admitted + 10_000).queued.map((c) => c.session.id), ["q"]);
    // A computer known to be gone queues the run at once.
    assert.deepEqual(groupThreads([{ ...queued, nodeOffline: true }], [], admitted + 3_000).queued.map((c) => c.session.id), ["q"]);
    // Without the reader's clock the backend phase stands.
    assert.deepEqual(groupThreads([queued]).queued.map((c) => c.session.id), ["q"]);
  });
});

it("ranks projects by first appearance and keeps each row's tone and identity", () => {
  const projectItem = (id: string, projectId: string) => {
    const row = item(id, "completed");
    return { ...row, session: { ...row.session, projectId }, projectName: "Shared name" };
  };
  const groups = groupThreadRowsByProject([
    { tone: "attn", items: [projectItem("a", "p2")] },
    { tone: "run", items: [projectItem("b", "p1")] },
    { tone: "idle", items: [item("c", "completed"), projectItem("d", "p2")] },
  ]);
  assert.deepEqual([...groups.keys()], ["p2", "p1", null]);
  assert.deepEqual(groups.get("p2")?.map(({ item, tone }) => [item.session.id, tone]),
    [["a", "attn"], ["d", "idle"]]);
});

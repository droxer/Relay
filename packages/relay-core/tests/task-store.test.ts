import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { materializeTaskEvents, relayTaskEvent } from "../src/index.js";

describe("task team assignment events", () => {
  it("keeps an admitted execution ready until the agent starts", () => {
    const taskId = "task-stage";
    const admitted = materializeTaskEvents([
      relayTaskEvent("task.created", taskId, { title: "Wait for the daemon", description: "", priority: "normal" }),
      relayTaskEvent("task.status", taskId, { status: "assigned" }),
      relayTaskEvent("task.execution.claimed", taskId, { requestId: "request", expectedRevision: 0, revision: 1 }),
    ]);

    assert.equal(admitted.status, "assigned");
    assert.equal(admitted.workflowStage, "assigned");

    const executing = materializeTaskEvents([
      ...admitted.events,
      relayTaskEvent("task.status", taskId, { status: "running" }),
    ]);
    assert.equal(executing.workflowStage, "running");
  });

  it("replays the task execution generation after completion", () => {
    const rebuilt = materializeTaskEvents([
      relayTaskEvent("task.created", "task-owned", { title: "Owned", description: "", priority: "normal" }),
      relayTaskEvent("task.execution.claimed", "task-owned", { requestId: "first", expectedRevision: 0, revision: 1 }),
      relayTaskEvent("task.execution.claimed", "task-owned", { requestId: "second", expectedRevision: 1, revision: 2 }),
      relayTaskEvent("task.status", "task-owned", { status: "done" }),
    ]);
    assert.deepEqual(rebuilt.executionOwner, { requestId: "second", revision: 2 });
  });
  it("materializes a team-only assignment and clears a prior agent assignment", () => {
    const taskId = "task-1";

    const rebuilt = materializeTaskEvents([
      relayTaskEvent("task.created", taskId, {
        title: "Team task",
        description: "",
        priority: "normal",
      }),
      relayTaskEvent("task.assigned", taskId, { agent: "codex", agentId: "agent-1" }),
      relayTaskEvent("task.assigned", taskId, { teamId: "team-1" }),
    ]);

    assert.equal(rebuilt.assignedTeamId, "team-1");
    assert.equal(rebuilt.assignedAgent, undefined);
    assert.equal(rebuilt.assignedAgentId, undefined);
  });

  it("removes a linked session when the backend records an unlink event", () => {
    const taskId = "task-2";

    const rebuilt = materializeTaskEvents([
      relayTaskEvent("task.created", taskId, {
        title: "Session lifecycle",
        description: "",
        priority: "normal",
      }),
      relayTaskEvent("task.session_linked", taskId, { sessionId: "session-1" }),
      relayTaskEvent("task.session_unlinked", taskId, { sessionId: "session-1" }),
    ]);

    assert.deepEqual(rebuilt.linkedSessionIds, []);
  });
});

describe("blocked execution explanations", () => {
  it("replays the exact source and clears it when unblocked", () => {
    const task = materializeTaskEvents([
      relayTaskEvent("task.created", "task", { title: "Task", description: "", priority: "normal" }),
      relayTaskEvent("task.status", "task", { status: "blocked", reason: "Executor exited", attention: { code: "agent_exit_failed", source: "execution", sessionId: "actual" } }),
    ]);
    assert.equal(task.attention?.sessionId, "actual");
    assert.equal(task.attention?.summary, "Executor exited");
    assert.equal(task.attention?.evidence, "recorded");
    const detached = materializeTaskEvents([...task.events, relayTaskEvent("task.session_unlinked", "task", { sessionId: "actual" })]);
    assert.equal(detached.status, "blocked");
    assert.equal(detached.attention?.summary, "Executor exited");
    assert.equal(detached.attention?.sessionId, undefined);
    assert.equal(task.attention?.sessionId, "actual");
    const unknown = materializeTaskEvents([...task.events, relayTaskEvent("task.status", "task", { status: "blocked" })]);
    assert.equal(unknown.attention?.code, "unknown");
    assert.equal(unknown.attention?.evidence, "unknown");
    assert.equal(unknown.attention?.sessionId, undefined);
    assert.notEqual(unknown.blockerReason, "Executor exited");
    const resumed = materializeTaskEvents([...task.events, relayTaskEvent("task.status", "task", { status: "assigned" })]);
    assert.equal(resumed.attention, undefined);
  });
});


it("replays an intake issue joining a project", () => {
  const task = materializeTaskEvents([
    relayTaskEvent("task.created", "intake", { title: "Triage", description: "", priority: "normal" }),
    relayTaskEvent("task.project_set", "intake", { projectId: "project" }),
    relayTaskEvent("task.assigned", "intake", { agent: "codex", agentId: "agent" }),
  ]);
  assert.equal(task.projectId, "project");
  assert.equal(task.assignedAgentId, "agent");
});

it("replays project changes and removes the old Computer scope", () => {
  const task = materializeTaskEvents([
    relayTaskEvent("task.created", "move", { title: "Move", description: "", priority: "normal", computerId: "old-computer" }),
    relayTaskEvent("task.project_set", "move", { projectId: "first" }),
    relayTaskEvent("task.project_set", "move", { projectId: "second" }),
  ]);
  assert.equal(task.projectId, "second");
  assert.equal(task.computerId, undefined);
});

it("replays v2 automation fields and clears the pause reason on resume", () => {
  const daily = [{ kind: "schedule" as const, schedule: { timezone: "UTC", repeat: { every: "day" as const, at: "09:00" } } }];
  const paused = materializeTaskEvents([
    relayTaskEvent("task.created", "auto", {
      title: "Daily", description: "", priority: "normal", isRoutine: true, routineTriggers: daily, routineState: "active",
      routineNextRunAt: "2030-01-01T09:00:00Z",
    }),
    relayTaskEvent("task.updated", "auto", { routineState: "paused_by_relay", routinePauseReason: "rate_limited", routineNextRunAt: null }),
  ]);
  assert.deepEqual(paused.routineTriggers, daily);
  assert.equal(paused.routinePauseReason, "rate_limited");
  assert.equal(paused.routineNextRunAt, undefined);
  const resumed = materializeTaskEvents([...paused.events, relayTaskEvent("task.updated", "auto", { routineState: "active" })]);
  assert.equal(resumed.routineState, "active");
  assert.equal(resumed.routinePauseReason, undefined);
});

describe("AI acceptance", () => {
  it("replays settings and review progress and clears them for a new policy", () => {
    const settings = { agentId: "qa", maxReworks: 3, criteria: "Verify responses" };
    const progress = { phase: "reworking" as const, iteration: 2, feedback: "Test HTTP 404" };
    const created = relayTaskEvent("task.created", "ai", {
      title: "Deliver", priority: "normal", description: "", acceptancePolicy: "ai", aiAcceptance: settings,
    });
    const reviewing = materializeTaskEvents([
      created,
      relayTaskEvent("task.status", "ai", { status: "assigned", aiReview: progress }),
    ]);
    assert.deepEqual(reviewing.aiAcceptance, settings);
    assert.deepEqual(reviewing.aiReview, progress);
    const changed = materializeTaskEvents([
      created, relayTaskEvent("task.updated", "ai", { acceptancePolicy: "human" }),
    ]);
    assert.equal(changed.aiAcceptance, undefined);
  });
});

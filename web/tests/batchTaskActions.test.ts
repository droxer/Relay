import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  planBatchUpdate,
  batchAssignmentChoices,
  batchTagSummary,
  buildAssignmentBatchUpdates,
  buildDueDateBatchUpdates,
  buildPriorityBatchUpdates,
  buildRoutineStateBatchUpdates,
  buildStatusBatchUpdates,
  buildTagBatchUpdates,
} from "../src/lib/batchTaskActions.js";
import type { AgentTeam, ProjectListItem, RelayTaskListItem, UserAgent } from "../src/types.js";

function makeTask(overrides: Partial<RelayTaskListItem> = {}): RelayTaskListItem {
  return {
    id: "task_1",
    title: "Test task",
    description: "",
    status: "backlog",
    priority: "normal",
    projectId: "proj_1",
    ownerUserId: "user_1",
    assigneeUserId: "user_1",
    linkedSessionIds: [],
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  } as RelayTaskListItem;
}

function makeAgent(id: string, computerId: string): UserAgent {
  return {
    id,
    displayName: id,
    executorKind: "codex",
    enabled: true,
    availability: "ready",
    supervisorUserId: "user_1",
    placements: [{ computerId, desiredState: "active" }],
  } as unknown as UserAgent;
}

function makeProject(id: string, computerId: string, memberIds: string[]): ProjectListItem {
  return {
    id,
    name: id,
    computerId,
    enabled: true,
    members: memberIds.map((agentId) => ({ agentId, enabled: true })),
  } as unknown as ProjectListItem;
}

function makeTeam(id: string, memberAgentIds: string[]): AgentTeam {
  return {
    id,
    name: id,
    ownerUserId: "user_1",
    enabled: true,
    memberAgentIds,
    members: [],
  } as unknown as AgentTeam;
}

describe("batchTaskActions", () => {
  it("plans status updates and skips same-status or invalid transitions", () => {
    const tasks = [
      makeTask({ id: "t1", status: "backlog" }),
      makeTask({ id: "t2", status: "assigned" }),
      makeTask({ id: "t3", status: "done" }),
      makeTask({ id: "t4", status: "running" }),
    ];

    const cancelPlan = buildStatusBatchUpdates(tasks, "cancelled");
    assert.deepEqual(cancelPlan.updates, [
      { taskId: "t1", input: { status: "cancelled" } },
      { taskId: "t2", input: { status: "cancelled" } },
    ]);
    assert.equal(cancelPlan.skipped, 2);

    const assignPlan = buildStatusBatchUpdates(tasks, "assigned");
    assert.deepEqual(assignPlan.updates, [
      { taskId: "t1", input: { status: "assigned" } },
      { taskId: "t3", input: { status: "assigned" } },
    ]);
    assert.equal(assignPlan.skipped, 2);
  });

  it("plans priority updates skipping tasks already at the target priority", () => {
    const tasks = [
      makeTask({ id: "t1", priority: "low" }),
      makeTask({ id: "t2", priority: "high" }),
      makeTask({ id: "t3", priority: "normal" }),
    ];
    const plan = buildPriorityBatchUpdates(tasks, "high");
    assert.deepEqual(plan.updates, [
      { taskId: "t1", input: { priority: "high" } },
      { taskId: "t3", input: { priority: "high" } },
    ]);
    assert.equal(plan.skipped, 1);
  });

  it("plans routine enable/pause updates including paused_by_relay on enable", () => {
    const tasks = [
      makeTask({ id: "r1", isRoutine: true, routineState: "active" }),
      makeTask({ id: "r2", isRoutine: true, routineState: "paused" }),
      makeTask({ id: "r3", isRoutine: true, routineState: "paused_by_relay" }),
      makeTask({ id: "t4", isRoutine: false }),
    ];

    const enablePlan = buildRoutineStateBatchUpdates(tasks, "active");
    assert.deepEqual(enablePlan.updates, [
      { taskId: "r2", input: { routineState: "active" } },
      { taskId: "r3", input: { routineState: "active" } },
    ]);
    assert.equal(enablePlan.skipped, 2);

    const pausePlan = buildRoutineStateBatchUpdates(tasks, "paused");
    assert.deepEqual(pausePlan.updates, [
      { taskId: "r1", input: { routineState: "paused" } },
      { taskId: "r3", input: { routineState: "paused" } },
    ]);
    assert.equal(pausePlan.skipped, 2);
  });

  it("intersects valid agents across projects and fails closed when a project record is missing", () => {
    const agents = [makeAgent("a1", "c1"), makeAgent("a2", "c1"), makeAgent("a3", "c2")];
    const projects = [
      makeProject("p1", "c1", ["a1", "a2"]),
      makeProject("p2", "c1", ["a2"]),
    ];
    const teams = [makeTeam("team1", ["a1"])];

    const shared = batchAssignmentChoices({
      tasks: [makeTask({ id: "t1", projectId: "p1" }), makeTask({ id: "t2", projectId: "p2" })],
      projects,
      agents,
      teams,
      assigneeUserId: "user_1",
    });
    assert.equal(shared.assignableCount, 2);
    assert.deepEqual(shared.agents.map((a) => a.id), ["a2"]);
    assert.equal(shared.allowTeams, false);
    assert.deepEqual(shared.teams, []);

    const missingProject = batchAssignmentChoices({
      tasks: [makeTask({ id: "t1", projectId: "p_unknown" })],
      projects,
      agents,
      teams,
      assigneeUserId: "user_1",
    });
    assert.equal(missingProject.assignableCount, 1);
    assert.deepEqual(missingProject.agents, []);
    assert.equal(missingProject.allowTeams, false);
  });

  it("allows teams only when every assignable task is standalone", () => {
    const agents = [makeAgent("a1", "c1"), makeAgent("a2", "c1")];
    const teams = [makeTeam("team1", ["a1"]), makeTeam("team2", ["a2"])];
    const choices = batchAssignmentChoices({
      tasks: [
        makeTask({ id: "t1", projectId: undefined, computerId: "c1" }),
        makeTask({ id: "t2", projectId: undefined, computerId: "c1" }),
      ],
      projects: [],
      agents,
      teams,
      assigneeUserId: "user_1",
    });
    assert.equal(choices.allowTeams, true);
    assert.deepEqual(choices.teams.map((team) => team.id), ["team1", "team2"]);
  });

  it("skips uneditable or unchanged tasks when building assignment patches", () => {
    const tasks = [
      makeTask({ id: "t1", status: "assigned", assignedAgentId: "a1" }),
      makeTask({ id: "t2", status: "backlog", assignedAgentId: undefined }),
      makeTask({ id: "t3", status: "running", assignedAgentId: "a1" }),
      makeTask({ id: "t4", projectId: undefined, computerId: undefined, status: "backlog" }),
    ];

    const unassignPlan = buildAssignmentBatchUpdates(tasks, { kind: "none" });
    assert.deepEqual(unassignPlan.updates, [
      {
        taskId: "t1",
        input: {
          assignedAgentId: null,
          assignedTeamId: null,
          assignedWorkflowId: null,
          collaborationStyle: "",
          status: "backlog",
        },
      },
    ]);
    assert.equal(unassignPlan.skipped, 3);
  });

  it("summarizes tags only across non-synced editable items", () => {
    const tasks = [
      makeTask({ id: "t1", tags: ["bug", "ui"] }),
      makeTask({ id: "t2", tags: ["Bug"] }),
      makeTask({
        id: "t3",
        tags: ["github-only"],
        externalSource: { provider: "github", synced: true, ref: "r", repository: "o/r", number: 1, url: "https://github.com/o/r/issues/1" },
      }),
    ];
    const summary = batchTagSummary(tasks);
    assert.equal(summary.editableCount, 2);
    assert.deepEqual(summary.entries, [
      { tag: "bug", count: 2, all: true },
      { tag: "ui", count: 1, all: false },
    ]);
  });

  it("plans tag add/remove skipping duplicates, synced snapshots, and MAX_TAGS overflows", () => {
    const fullTags = Array.from({ length: 10 }, (_, index) => `t${index}`);
    const tasks = [
      makeTask({ id: "t1", tags: ["bug"] }),
      makeTask({ id: "t2", tags: ["alpha"] }),
      makeTask({ id: "t3", tags: fullTags }),
      makeTask({
        id: "t4",
        tags: ["bug"],
        externalSource: { provider: "github", synced: true, ref: "r", repository: "o/r", number: 2, url: "https://github.com/o/r/issues/2" },
      }),
    ];

    const addPlan = buildTagBatchUpdates(tasks, "add", "  bug ");
    assert.deepEqual(addPlan.updates, [
      { taskId: "t2", input: { tags: ["alpha", "bug"] } },
    ]);
    assert.equal(addPlan.skipped, 3);

    const removePlan = buildTagBatchUpdates(tasks, "remove", "BUG");
    assert.deepEqual(removePlan.updates, [
      { taskId: "t1", input: { tags: [] } },
    ]);
    assert.equal(removePlan.skipped, 3);

    const invalidPlan = buildTagBatchUpdates(tasks, "add", "bad,tag");
    assert.deepEqual(invalidPlan.updates, []);
    assert.equal(invalidPlan.skipped, 4);
  });

  it("plans due date set and clear while skipping unchanged tasks", () => {
    const tasks = [
      makeTask({ id: "t1", dueDate: "2026-10-10" }),
      makeTask({ id: "t2", dueDate: undefined }),
      makeTask({ id: "t3", dueDate: "2026-10-12" }),
    ];

    const setPlan = buildDueDateBatchUpdates(tasks, "2026-10-10");
    assert.deepEqual(setPlan.updates, [
      { taskId: "t2", input: { dueDate: "2026-10-10" } },
      { taskId: "t3", input: { dueDate: "2026-10-10" } },
    ]);
    assert.equal(setPlan.skipped, 1);

    const clearPlan = buildDueDateBatchUpdates(tasks, "");
    assert.deepEqual(clearPlan.updates, [
      { taskId: "t1", input: { dueDate: "" } },
      { taskId: "t3", input: { dueDate: "" } },
    ]);
    assert.equal(clearPlan.skipped, 1);
  });
});

describe("planBatchUpdate", () => {
  it("keeps task status and due dates separate from automation state", () => {
    const tasks = [makeTask({ isRoutine: true, routineState: "paused" })];
    const skipped = { updates: [], skipped: 1 };
    assert.deepEqual(planBatchUpdate(tasks, { kind: "status", status: "assigned" }, true), skipped);
    assert.deepEqual(planBatchUpdate(tasks, { kind: "dueDate", dueDate: "2026-10-01" }, true), skipped);
    assert.deepEqual(planBatchUpdate(tasks, { kind: "routineState", routineState: "active" }, false), skipped);
  });

  it("uses the same eligibility rules for shared actions on both surfaces", () => {
    const tasks = [makeTask(), makeTask({ id: "second", priority: "high" })];
    for (const routine of [false, true]) {
      assert.deepEqual(planBatchUpdate(tasks, { kind: "priority", priority: "high" }, routine), {
        updates: [{ taskId: "task_1", input: { priority: "high" } }],
        skipped: 1,
      });
    }
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { applySessionEvent, shareSessions } from "../src/lib/sessionEvents.js";
import { mergeSessionSnapshotIntoSessions } from "../src/lib/sessionPollMerge.js";
import {
  activeWorkflowRun,
  workflowBlock,
  workflowDecisionBinding,
  workflowSnapshotDue,
  workflowStepDetails,
  workflowStepStates,
} from "../src/lib/workflowRuns.js";
import type { RelaySession } from "../src/types.js";

type Expected = Pick<RelaySession, "workflowRuns" | "activeWorkflowRunId" | "status">;
type Scenario = { base: RelaySession; steps: Array<{ event: RelaySession["events"][number]; expected: Expected }> };

// Generated from the backend reducer and pinned by
// backend/tests/unit/test_workflow_client_parity.py.
const fixture = JSON.parse(
  readFileSync(resolve("web/tests/fixtures/workflow-events.json"), "utf8"),
) as Record<"progression" | "rejection" | "parallel", Scenario>;

/** Events only the backend can project; the client must refetch, not guess. */
const SNAPSHOT_ONLY = new Set(["workflow.step_finished", "workflow.recovery_decided:retry"]);

function key(event: RelaySession["events"][number]): string {
  return event.type === "workflow.recovery_decided" ? `${event.type}:${event.kind}` : event.type;
}

function projection(session: Pick<RelaySession, "workflowRuns" | "activeWorkflowRunId" | "status">) {
  return {
    workflowRuns: session.workflowRuns ?? null,
    activeWorkflowRunId: session.activeWorkflowRunId ?? null,
    status: session.status,
  };
}

function base(scenario: Scenario): RelaySession {
  return { ...scenario.base, events: [] } as RelaySession;
}

/** The authoritative snapshot the backend would serve after `index`. */
function served(scenario: Scenario, index: number): RelaySession {
  const { expected } = scenario.steps[index];
  const snapshot: RelaySession = {
    ...base(scenario),
    events: scenario.steps.slice(0, index + 1).map(step => step.event),
    status: expected.status,
  };
  if (expected.workflowRuns) snapshot.workflowRuns = expected.workflowRuns;
  if (expected.activeWorkflowRunId) snapshot.activeWorkflowRunId = expected.activeWorkflowRunId;
  return snapshot;
}

describe("workflow event projection parity", () => {
  for (const [name, scenario] of Object.entries(fixture)) {
    it(`matches the backend reducer for the ${name} scenario`, () => {
      let session = base(scenario);
      scenario.steps.forEach((step, index) => {
        session = applySessionEvent(session, step.event);
        const snapshotOnly = name === "parallel" || SNAPSHOT_ONLY.has(key(step.event));
        if (workflowSnapshotDue(session) !== undefined) {
          assert.ok(snapshotOnly, `${key(step.event)} must project locally`);
          // A refetch replaces the cached record with the served snapshot.
          session = mergeSessionSnapshotIntoSessions([session], served(scenario, index))[0];
          assert.equal(workflowSnapshotDue(session), undefined);
        } else {
          assert.ok(!snapshotOnly, `${key(step.event)} must not be guessed`);
        }
        assert.deepEqual(projection(session), projection(step.expected), `after ${key(step.event)}`);
      });
    });
  }

  it("keeps a newer streamed decision when a stale snapshot arrives", () => {
    const scenario = fixture.progression;
    const started = served(scenario, 0);
    const streamed = applySessionEvent(started, scenario.steps[1].event);
    const merged = mergeSessionSnapshotIntoSessions([streamed], started, applySessionEvent)[0];
    assert.equal(activeWorkflowRun(merged)?.status, "ready");
    assert.equal(activeWorkflowRun(merged)?.revision, 1);
  });

  it("keeps the current run goal and frozen Project context on a reused Thread", () => {
    const scenario = fixture.progression;
    const event = scenario.steps[0].event;
    assert.equal(event.type, "workflow.started");
    const projectSnapshot = { projectId: "project-1", context: "Current instructions" };
    const next = applySessionEvent(base(scenario), { ...event, projectSnapshot, taskGoal: "Check release" });
    assert.equal(activeWorkflowRun(next)?.taskGoal, "Check release");
    assert.deepEqual(activeWorkflowRun(next)?.projectSnapshot, projectSnapshot);
    assert.equal(next.taskGoal, scenario.base.taskGoal);
  });

  it("fetches the Workflow snapshot when parallel steps occur after a sequential step", () => {
    const scenario = fixture.progression;
    const event = scenario.steps[0].event;
    assert.equal(event.type, "workflow.started");
    const [first, ...remaining] = event.assignments;
    assert.notEqual(first.workflowReadOnly, true);
    const next = applySessionEvent(base(scenario), {
      ...event, assignments: [first, ...remaining.map(item => ({
        ...item, workflowReadOnly: true, workflowStageId: remaining[0].workflowStepId,
      }))],
    });
    assert.equal(workflowSnapshotDue(next), next.events.length);
    assert.equal(activeWorkflowRun(next), undefined);
  });

  it("marks a stale-revision decision as owing a snapshot instead of applying it", () => {
    const started = served(fixture.progression, 0);
    const event = { ...fixture.progression.steps[1].event, id: "evt-stale", expectedRevision: 7 } as RelaySession["events"][number];
    const next = applySessionEvent(started, event);
    assert.equal(activeWorkflowRun(next)?.status, "awaiting_approval");
    assert.equal(workflowSnapshotDue(next), next.events.length);
  });

  it("does not let structural sharing keep a session that owes a snapshot", () => {
    const scenario = fixture.progression;
    const owed = applySessionEvent(served(scenario, 3), scenario.steps[4].event);
    const fresh = served(scenario, 4);
    const shared = shareSessions([{ ...owed, updatedAt: fresh.updatedAt }], [{ ...fresh, updatedAt: fresh.updatedAt }]);
    assert.notEqual(workflowSnapshotDue(shared[0]), workflowSnapshotDue(owed));
  });

  it("derives step states and the current decision binding", () => {
    const run = activeWorkflowRun(served(fixture.progression, 5))!;
    assert.deepEqual(workflowStepStates(run), ["done", "blocked", "pending"]);
    assert.deepEqual(workflowDecisionBinding(run), {
      workflowRunId: run.workflowRunId,
      workflowStepId: "build",
      workflowAttempt: 1,
      assignmentId: run.assignments[1].assignmentId,
      expectedRevision: 3,
    });
  });

  it("keeps specific report failures and the historical fallback visible to the owner", () => {
    const run = activeWorkflowRun(served(fixture.progression, 4));
    assert.ok(run);
    const { assignmentId, workflowStepId, workflowAttempt } = run.assignments[run.currentIndex];
    for (const reason of [
      "workflow_result_missing",
      "workflow_result_invalid",
      "workflow_result_wrong_run",
      "workflow_result_not_done",
      "workflow_evidence_required",
      "workflow_result_required",
    ]) {
      assert.deepEqual(workflowBlock({
        ...run, status: "blocked",
        attemptResults: [{
          assignmentId, workflowStepId, workflowAttempt,
          runId: "blocked-run", commandId: "blocked-command", timestamp: run.startedAt,
          status: "blocked", outputs: {}, reason,
        }],
      }), { kind: "result", reason });
    }
  });
});

describe("workflowStepDetails", () => {
  it("resolves sequential dependencies, waiting targets, and owner-only actions", () => {
    const run = activeWorkflowRun(served(fixture.progression, 5))!;
    // Sequential fixture has no explicit dependsOnWorkItemIds; step 2 waits on blocked step 1.
    const details = workflowStepDetails(run);
    assert.equal(details.length, 3);
    assert.equal(details[0].state, "done");
    assert.deepEqual(details[0].waitingOn, []);
    assert.equal(details[0].waitingFor, null);
    assert.equal(details[0].action, undefined);

    assert.equal(details[1].state, "blocked");
    assert.equal(details[1].dependsOn.length, 1);
    assert.equal(details[1].dependsOn[0].workItemId, run.assignments[0].workItemId);
    assert.equal(details[1].dependsOn[0].completed, true);
    assert.deepEqual(details[1].waitingOn, []);
    assert.deepEqual(details[1].waitingFor, { kind: "owner", reason: "blocked" });
    assert.deepEqual(details[1].action, { kind: "retry", stepId: run.assignments[1].workflowStepId });

    assert.equal(details[2].state, "pending");
    assert.equal(details[2].waitingOn.length, 1);
    assert.equal(details[2].waitingOn[0].workItemId, run.assignments[1].workItemId);
    assert.equal(details[2].waitingOn[0].ownerAgentId, run.assignments[1].workOwnerAgentId);
    assert.equal(details[2].waitingOn[0].state, "blocked");
    assert.deepEqual(details[2].waitingFor?.kind, "steps");
    assert.equal(details[2].action, undefined);
  });

  it("isolates parallel branch blocks and never leaks global admissionError across branches", () => {
    const baseRun = activeWorkflowRun(served(fixture.parallel, 0))!;
    const [branchA, branchB, synthesis] = baseRun.assignments;
    const run = {
      ...baseRun,
      status: "blocked" as const,
      currentIndex: 0,
      admissionError: "stale-global-error",
      parallelSteps: {
        [branchA.workflowStepId]: "blocked" as const,
        [branchB.workflowStepId]: "blocked" as const,
        [synthesis.workflowStepId]: "pending" as const,
      },
      parallelAdmissionErrors: {
        [branchA.workflowStepId]: "branch-a-node-unavailable",
      },
      attemptResults: [
        {
          assignmentId: branchB.assignmentId,
          workflowStepId: branchB.workflowStepId,
          workflowAttempt: branchB.workflowAttempt,
          runId: "r-b",
          commandId: "c-b",
          timestamp: baseRun.startedAt,
          status: "blocked" as const,
          reason: "workflow_outputs_required",
          outputs: {},
        },
      ],
    };
    const details = workflowStepDetails(run);
    const detailA = details.find(item => item.assignment.workflowStepId === branchA.workflowStepId)!;
    const detailB = details.find(item => item.assignment.workflowStepId === branchB.workflowStepId)!;
    const detailS = details.find(item => item.assignment.workflowStepId === synthesis.workflowStepId)!;

    assert.deepEqual(detailA.block, { kind: "admission", detail: "branch-a-node-unavailable" });
    assert.deepEqual(detailA.action, { kind: "retry", stepId: branchA.workflowStepId });
    assert.deepEqual(detailB.block, { kind: "result", reason: "workflow_outputs_required" });
    assert.deepEqual(detailB.action, { kind: "retry", stepId: branchB.workflowStepId });
    assert.equal(detailS.state, "pending");
    assert.equal(detailS.block, undefined);
    assert.deepEqual(
      detailS.waitingOn.map(dep => dep.workItemId),
      [branchA.workItemId, branchB.workItemId],
    );
    assert.deepEqual(workflowBlock(run), detailA.block);
  });

  it("isolates retry attempts by assignmentId so old failures and questions do not leak", () => {
    const baseRun = activeWorkflowRun(served(fixture.progression, 4))!;
    const current = baseRun.assignments[baseRun.currentIndex];
    const oldAttemptId = current.assignmentId;
    const newAttemptId = `${current.assignmentId}-retry-2`;
    const retried = {
      ...baseRun,
      status: "ready" as const,
      admissionError: "stale-admission-error",
      assignments: baseRun.assignments.map((item, idx) =>
        idx === baseRun.currentIndex
          ? { ...item, workflowAttempt: 2, assignmentId: newAttemptId }
          : item,
      ),
      attemptResults: [
        {
          assignmentId: oldAttemptId,
          workflowStepId: current.workflowStepId,
          workflowAttempt: 1,
          runId: "r-1",
          commandId: "c-1",
          timestamp: baseRun.startedAt,
          status: "blocked" as const,
          reason: "workflow_execution_failed",
          outputs: {},
        },
      ],
      interruptions: [
        {
          workflowRunId: baseRun.workflowRunId,
          workflowStepId: current.workflowStepId,
          workflowAttempt: 1,
          assignmentId: oldAttemptId,
          expectedRevision: 1,
          timestamp: baseRun.startedAt,
        },
      ],
    };
    const runningDetail = workflowStepDetails(retried)[retried.currentIndex];
    assert.equal(runningDetail.state, "current");
    assert.equal(runningDetail.block, undefined);
    assert.equal(runningDetail.question, undefined);
    assert.equal(runningDetail.action, undefined);

    // Even if attempt 2 becomes blocked with no new result yet, attempt 1's failure must not leak.
    const blockedAttempt2 = {
      ...retried,
      status: "blocked" as const,
      admissionError: undefined,
    };
    const blockedDetail = workflowStepDetails(blockedAttempt2)[blockedAttempt2.currentIndex];
    assert.deepEqual(blockedDetail.block, { kind: "result", reason: "unknown" });
    assert.deepEqual(blockedDetail.action, { kind: "retry", stepId: current.workflowStepId });
  });

  it("exposes rework action for parallel review requesting changes and approval/input owner waits", () => {
    const baseRun = activeWorkflowRun(served(fixture.parallel, 0))!;
    const [branchA, branchB, synthesis, review] = baseRun.assignments;
    const reviewBlocked = {
      ...baseRun,
      status: "blocked" as const,
      currentIndex: 3,
      parallelSteps: {
        [branchA.workflowStepId]: "awaiting_approval" as const,
        [branchB.workflowStepId]: "awaiting_input" as const,
        [synthesis.workflowStepId]: "succeeded" as const,
        [review.workflowStepId]: "blocked" as const,
      },
      attemptResults: [
        {
          assignmentId: branchB.assignmentId,
          workflowStepId: branchB.workflowStepId,
          workflowAttempt: branchB.workflowAttempt,
          runId: "r-q",
          commandId: "c-q",
          timestamp: baseRun.startedAt,
          status: "question" as const,
          outputs: {} as Record<string, string>,
          question: "Which target?",
          options: ["alpha", "beta"],
        },
        {
          assignmentId: review.assignmentId,
          workflowStepId: review.workflowStepId,
          workflowAttempt: review.workflowAttempt,
          runId: "r-rev",
          commandId: "c-rev",
          timestamp: baseRun.startedAt,
          status: "blocked" as const,
          reason: "workflow_review_changes_requested",
          outputs: { reviewFeedback: "Fix edge case" },
        },
      ],
    };
    const details = workflowStepDetails(reviewBlocked);
    assert.deepEqual(details[0].waitingFor, { kind: "owner", reason: "approval" });
    assert.deepEqual(details[0].action, { kind: "approve", stepId: branchA.workflowStepId });
    assert.deepEqual(details[1].waitingFor, { kind: "owner", reason: "input" });
    assert.deepEqual(details[1].question, { question: "Which target?", options: ["alpha", "beta"] });
    assert.deepEqual(details[1].action, { kind: "answer", stepId: branchB.workflowStepId });
    assert.deepEqual(details[3].block, { kind: "result", reason: "workflow_review_changes_requested", note: "Fix edge case" });
    assert.deepEqual(details[3].action, { kind: "rework", stepId: review.workflowStepId });
  });
});

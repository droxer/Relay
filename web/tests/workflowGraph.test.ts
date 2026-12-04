import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkflowAssignment, WorkflowRun } from "relay-core";
import {
  buildDefinitionGraph,
  buildRunGraph,
  DEFAULT_COLLAPSE_THRESHOLD,
  formatStepDuration,
} from "../src/lib/workflowGraph.js";
import type { WorkflowStep } from "../src/types.js";

function defStep(id: string, patch: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id,
    name: `Step ${id}`,
    agentId: `agent-${id}`,
    instructions: `Run ${id}`,
    acceptanceCriteria: ["done"],
    requiresApproval: false,
    ...patch,
  };
}

function runAssignment(stepId: string, patch: Partial<WorkflowAssignment> = {}): WorkflowAssignment {
  return {
    workflowRunId: "run-1",
    workflowStepId: stepId,
    workflowAttempt: 1,
    assignmentId: `assign-${stepId}`,
    workItemId: `work-${stepId}`,
    workOwnerAgentId: `agent-${stepId}`,
    workObjective: `Do ${stepId}`,
    awaitApproval: false,
    expectedOutputs: [],
    acceptanceCriteria: ["done"],
    ...patch,
  };
}

describe("workflowGraph", () => {
  it("lays out sequential definition steps left-to-right with aligned ports", () => {
    const graph = buildDefinitionGraph([defStep("a"), defStep("b"), defStep("c")]);
    assert.equal(graph.stages.length, 3);
    assert.equal(graph.edges.length, 2);

    const [s0, s1, s2] = graph.stages;
    assert.equal(s0.kind, "single");
    assert.equal(s0.leftPort, null);
    assert.ok(s0.rightPort);
    assert.ok(s1.leftPort && s1.rightPort);
    assert.ok(s2.leftPort);
    assert.equal(s2.rightPort, null);

    // Ports align on the same horizontal axis
    assert.equal(s0.rightPort.y, s1.leftPort.y);
    assert.equal(s1.rightPort.y, s2.leftPort.y);
    assert.ok(s0.x < s1.x && s1.x < s2.x);
  });

  it("groups parallel stages and supports collapsing/expanding", () => {
    const steps = [
      defStep("prep"),
      defStep("p1"),
      defStep("p2", { executionMode: "parallel" }),
      defStep("p3", { executionMode: "parallel" }),
      defStep("review", { executionMode: "review", requiresApproval: true }),
    ];

    const expanded = buildDefinitionGraph(steps);
    assert.equal(expanded.stages.length, 3);
    const group = expanded.stages[1];
    assert.equal(group.kind, "group");
    assert.equal(group.groupNumber, 1);
    assert.equal(group.steps.length, 3);
    assert.equal(group.collapsed, false);
    assert.equal(expanded.stages[2].steps[0].isReview, true);
    assert.equal(expanded.stages[2].steps[0].requiresApproval, true);

    const collapsed = buildDefinitionGraph(steps, {
      collapsedOverrides: new Map([[group.id, true]]),
    });
    assert.equal(collapsed.stages[1].collapsed, true);
    assert.ok(collapsed.stages[1].height < group.height);
  });

  it("auto-collapses parallel stages at or above the default collapse threshold", () => {
    const steps = Array.from({ length: DEFAULT_COLLAPSE_THRESHOLD }, (_, idx) =>
      defStep(`s${idx}`, idx > 0 ? { executionMode: "parallel" } : {}),
    );
    const graph = buildDefinitionGraph(steps);
    assert.equal(graph.stages.length, 1);
    assert.equal(graph.stages[0].kind, "group");
    assert.equal(graph.stages[0].collapsed, true);
  });

  it("adds a loop return edge when repeatOnChanges is configured", () => {
    const steps = [
      defStep("draft"),
      defStep("implement"),
      defStep("review", { repeatOnChanges: { fromStepId: "implement", maxIterations: 3 } }),
    ];
    const graph = buildDefinitionGraph(steps);
    const loopEdge = graph.edges.find(edge => edge.kind === "loop");
    assert.ok(loopEdge);
    assert.equal(loopEdge.loopLabel, "≤ 3×");
    assert.ok(loopEdge.from.x > loopEdge.to.x);
    assert.ok(loopEdge.labelPoint);
  });

  it("maps parallel run stages, live states, durations, and completed edges", () => {
    const run: WorkflowRun = {
      workflowRunId: "run-1",
      teamSnapshot: {
        id: "team-1",
        name: "CI Workflow",
        workflowSteps: [
          defStep("detect"),
          defStep("web"),
          defStep("ts", { executionMode: "parallel" }),
          defStep("verify"),
        ],
      },
      assignments: [
        runAssignment("detect"),
        runAssignment("web", { workflowStageId: "stage-par-1", dependsOnWorkItemIds: ["work-detect"] }),
        runAssignment("ts", { workflowStageId: "stage-par-1", dependsOnWorkItemIds: ["work-detect"] }),
        runAssignment("verify", { dependsOnWorkItemIds: ["work-web", "work-ts"], workflowReview: true }),
      ],
      currentIndex: 1,
      revision: 3,
      status: "ready",
      gateDecisions: [],
      startedAt: "2026-12-04T12:00:00.000Z",
      parallelSteps: {
        detect: "succeeded",
        web: "succeeded",
        ts: "ready",
        verify: "pending",
      },
      parallelDelivery: {
        "assign-ts": "running",
      },
      attemptResults: [
        {
          workflowStepId: "detect",
          workflowAttempt: 1,
          assignmentId: "assign-detect",
          runId: "r1",
          commandId: "c1",
          timestamp: "2026-12-04T12:00:21.000Z",
          status: "succeeded",
          outputs: {},
        },
        {
          workflowStepId: "web",
          workflowAttempt: 1,
          assignmentId: "assign-web",
          runId: "r2",
          commandId: "c2",
          timestamp: "2026-12-04T12:01:25.000Z",
          status: "succeeded",
          outputs: {},
        },
      ],
    };

    const graph = buildRunGraph(run);
    assert.equal(graph.stages.length, 3);
    assert.equal(graph.stages[0].steps[0].state, "done");
    assert.equal(graph.stages[0].steps[0].durationLabel, "21s");

    const parallelStage = graph.stages[1];
    assert.equal(parallelStage.kind, "group");
    assert.equal(parallelStage.doneCount, 1);
    assert.equal(parallelStage.steps[0].state, "done");
    assert.equal(parallelStage.steps[0].durationLabel, "1m 4s");
    assert.equal(parallelStage.steps[1].state, "current");

    assert.equal(graph.stages[2].steps[0].state, "pending");
    assert.equal(graph.stages[2].steps[0].isReview, true);

    assert.equal(graph.edges[0].completed, true);
    assert.equal(graph.edges[1].completed, false);
  });

  it("formats durations cleanly across seconds, minutes, and hours", () => {
    assert.equal(formatStepDuration(21_000), "21s");
    assert.equal(formatStepDuration(64_000), "1m 4s");
    assert.equal(formatStepDuration(120_000), "2m");
    assert.equal(formatStepDuration(3_720_000), "1h 2m");
    assert.equal(formatStepDuration(-100), undefined);
  });
});

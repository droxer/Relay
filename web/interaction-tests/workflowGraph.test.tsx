import graphStyles from "../src/components/workflow/WorkflowGraph.module.css";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRun } from "relay-core";
import { WorkflowGraph } from "../src/components/workflow/WorkflowGraph";
import type { WorkflowStep } from "../src/types";

afterEach(cleanup);

function step(id: string, name: string, patch: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id,
    name,
    agentId: `agent-${id}`,
    instructions: `Run ${name}`,
    acceptanceCriteria: ["done"],
    requiresApproval: false,
    ...patch,
  };
}

describe("WorkflowGraph", () => {
  it("renders definition stages, selects clicked steps, and toggles parallel groups", () => {
    const onSelectStep = vi.fn();
    const steps: WorkflowStep[] = [
      step("detect", "Detect changes"),
      step("lint", "Lint"),
      step("test", "Unit tests", { executionMode: "parallel" }),
      step("review", "Final review", { executionMode: "review", requiresApproval: true }),
    ];

    render(
      <WorkflowGraph
        mode="definition"
        title="CI Pipeline"
        subtitle="3 stages · 4 steps"
        steps={steps}
        agentName={id => `Agent ${id}`}
        selectedStepId="detect"
        onSelectStep={onSelectStep}
      />,
    );

    expect(screen.getByText("CI Pipeline")).toBeTruthy();
    expect(screen.getByText("Detect changes")).toBeTruthy();
    expect(screen.getByText("Lint")).toBeTruthy();
    expect(screen.getByText("Unit tests")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Unit tests/ }));
    expect(onSelectStep).toHaveBeenCalledWith("test");

    // Collapse the parallel group into its summary card, then expand it back.
    fireEvent.click(screen.getByRole("button", { name: "workflow.graph_collapse" }));
    expect(screen.queryByText("Lint")).toBeNull();
    const expandButton = screen.getByRole("button", { name: "workflow.graph_show_all_steps" });
    fireEvent.click(expandButton);
    expect(screen.getByText("Lint")).toBeTruthy();
  });

  it("renders run states, durations, and zoom controls", () => {
    const run: WorkflowRun = {
      workflowRunId: "run-1",
      teamSnapshot: {
        id: "team-1",
        name: "Release",
        workflowSteps: [step("build", "Build"), step("deploy", "Deploy")],
      },
      assignments: [
        {
          workflowRunId: "run-1",
          workflowStepId: "build",
          workflowAttempt: 1,
          assignmentId: "a1",
          workItemId: "w1",
          workOwnerAgentId: "agent-build",
          workObjective: "Build app",
          awaitApproval: false,
          expectedOutputs: [],
          acceptanceCriteria: ["ok"],
        },
        {
          workflowRunId: "run-1",
          workflowStepId: "deploy",
          workflowAttempt: 1,
          assignmentId: "a2",
          workItemId: "w2",
          workOwnerAgentId: "agent-deploy",
          workObjective: "Deploy app",
          dependsOnWorkItemIds: ["w1"],
          awaitApproval: true,
          expectedOutputs: [],
          acceptanceCriteria: ["ok"],
        },
      ],
      currentIndex: 1,
      revision: 2,
      status: "awaiting_approval",
      gateDecisions: [],
      startedAt: "2026-12-04T12:00:00.000Z",
      attemptResults: [
        {
          workflowStepId: "build",
          workflowAttempt: 1,
          assignmentId: "a1",
          runId: "r1",
          commandId: "c1",
          timestamp: "2026-12-04T12:00:25.000Z",
          status: "succeeded",
          outputs: {},
        },
      ],
    };

    const { container } = render(
      <WorkflowGraph
        mode="run"
        title="Release"
        subtitle="Awaiting approval · 1/2"
        run={run}
        agentName={id => id}
      />,
    );

    expect(screen.getByText("25s")).toBeTruthy();

    const zoomIn = screen.getByRole("button", { name: "workflow.graph_zoom_in" });
    const zoomOut = screen.getByRole("button", { name: "workflow.graph_zoom_out" });
    const fit = screen.getByRole("button", { name: "workflow.graph_fit" });

    fireEvent.click(zoomIn);
    expect(container.querySelector(`.${graphStyles.canvas}`)?.getAttribute("style")).toContain("scale(1.15)");

    fireEvent.click(zoomOut);
    expect(container.querySelector(`.${graphStyles.canvas}`)?.getAttribute("style")).not.toContain("scale(");

    fireEvent.click(fit);
    expect(container.querySelector(`.${graphStyles.canvas}`)).toBeTruthy();
  });
});

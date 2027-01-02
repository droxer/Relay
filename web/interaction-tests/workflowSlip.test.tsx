import type { ComponentProps, PropsWithChildren, ReactElement } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { WorkflowRun } from "relay-core";
import { workflowNeedsOwner } from "../src/lib/workflowRuns";
import { WorkflowSlip } from "../src/components/composer/WorkflowSlip";
import { WorkflowProgress, WorkflowRunLedger, WorkflowRunSummary } from "../src/components/workflow/WorkflowProgress";

vi.unmock("@/components/ui/dialog");

// Floating popups do not open under jsdom; render them inline instead.
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: PropsWithChildren) => <div>{children}</div>,
  DropdownMenuTrigger: ({ render }: { render: ReactElement }) => render,
  DropdownMenuContent: ({ children }: PropsWithChildren) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ danger, ...props }: ComponentProps<"div"> & { danger?: boolean }) =>
    <div {...props} role="menuitem" data-danger={danger} />,
}));
const confirm = vi.fn().mockResolvedValue(true);
vi.mock("@/components/ui/DialogProvider", () => ({
  useDialogs: () => ({ confirm, prompt: vi.fn(), announce: vi.fn() }),
}));

function assignment(step: string, attempt = 1, gated = false) {
  return {
    workflowRunId: "run-1", workflowStepId: step, workflowAttempt: attempt,
    assignmentId: `${step}-a${attempt}`, workItemId: `${step}-w`,
    workOwnerAgentId: `agent-${step}`, workObjective: `do ${step}`,
    awaitApproval: gated, expectedOutputs: [`${step} notes`], acceptanceCriteria: ["ok"],
  };
}

function run(patch: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    workflowRunId: "run-1",
    teamSnapshot: {
      id: "team-1", name: "Ship",
      workflowSteps: [
        { id: "design", name: "Design", agentId: "agent-design", instructions: "x", expectedOutputs: ["x"], acceptanceCriteria: ["x"], kind: "work", requiresApproval: false },
        { id: "deploy", name: "Deploy to staging", agentId: "agent-deploy", instructions: "x", expectedOutputs: ["x"], acceptanceCriteria: ["x"], kind: "deployment", requiresApproval: true },
      ],
    },
    assignments: [assignment("design"), assignment("deploy", 1, true)],
    currentIndex: 1,
    revision: 4,
    status: "awaiting_approval",
    gateDecisions: [],
    attemptResults: [{
      workflowStepId: "design", workflowAttempt: 1, assignmentId: "design-a1", runId: "r", commandId: "c",
      timestamp: "2026-11-16T00:00:00Z", status: "succeeded", outputs: { "design notes": "Use the queue." },
    }],
    startedAt: "2026-11-16T00:00:00Z",
    ...patch,
  };
}

it("asks only while the owner must act", () => {
  expect(workflowNeedsOwner(run())).toBe(true);
  expect(workflowNeedsOwner(run({ status: "blocked" }))).toBe(true);
  expect(workflowNeedsOwner(run({ status: "ready" }))).toBe(false);
  expect(workflowNeedsOwner(undefined)).toBe(false);
});

it("approves exactly the attempt it shows, bound to the run revision", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  render(<WorkflowSlip run={run()} decide={decide} />);
  const slip = screen.getByRole("region", { name: "workflow.gate_title" });
  expect(document.activeElement).toBe(within(slip).getByRole("heading"));
  const rows = within(within(slip).getByRole("list")).getAllByRole("button");
  expect(rows.map((row) => row.querySelector(".awaiting-input-choice-label")?.textContent)).toEqual(["workflow.approve", "workflow.reject"]);
  fireEvent.click(rows[0]);
  await waitFor(() => expect(decide).toHaveBeenCalledOnce());
  expect(decide).toHaveBeenCalledWith("approve", {
    workflowRunId: "run-1", workflowStepId: "deploy", workflowAttempt: 1,
    assignmentId: "deploy-a1", expectedRevision: 4,
  });
});

it("offers retry with the stop's reason when a step is blocked, and cancels only after confirming", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const blocked = run({
    status: "blocked",
    currentIndex: 0,
    assignments: [assignment("design", 2), assignment("deploy", 1, true)],
    attemptResults: [{
      workflowStepId: "design", workflowAttempt: 2, assignmentId: "design-a2", runId: "r", commandId: "c",
      timestamp: "t", status: "blocked", reason: "workflow_outputs_required", outputs: {},
    }],
  });
  render(<WorkflowSlip run={blocked} decide={decide} />);
  expect(screen.getByText("workflow.reason.workflow_outputs_required")).toBeTruthy();
  expect(screen.queryByText("workflow.approve")).toBeNull();
  fireEvent.click(screen.getByText("workflow.retry").closest("button")!);
  await waitFor(() => expect(decide).toHaveBeenCalledWith("retry", expect.objectContaining({ workflowAttempt: 2, assignmentId: "design-a2" })));
  fireEvent.click(screen.getByRole("menuitem", { name: "workflow.cancel_run" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("cancel", expect.objectContaining({ workflowStepId: "design" })));
  expect(confirm).toHaveBeenCalledOnce();
});

it("reads status in words and keeps recorded outputs in the timeline", () => {
  render(<><WorkflowRunSummary run={run()} agentName={(id) => `name:${id}`} /><WorkflowRunLedger run={run()} agentName={(id) => `name:${id}`} /></>);
  expect(screen.getByText("workflow.status_awaiting_approval")).toBeTruthy();
  expect(screen.getByText("workflow.step_done")).toBeTruthy();
  expect(screen.getByText("workflow.step_waiting")).toBeTruthy();
  expect(screen.getByText("Use the queue.")).toBeTruthy();
  expect(screen.getByText("name:agent-design")).toBeTruthy();
});

it("retains a failed attempt's reason after a successful retry", () => {
  const completed = run({
    assignments: [assignment("design", 2), assignment("deploy", 1, true)],
    attemptResults: [
      { workflowStepId: "design", workflowAttempt: 1, assignmentId: "design-a1", runId: "r1", commandId: "c1",
        timestamp: "2026-11-16T00:00:00Z", status: "blocked", reason: "workflow_outputs_required", outputs: {} },
      { workflowStepId: "design", workflowAttempt: 2, assignmentId: "design-a2", runId: "r2", commandId: "c2",
        timestamp: "2026-11-16T00:01:00Z", status: "succeeded", outputs: { "design notes": "Recorded retry output" } },
    ],
  });
  render(<WorkflowRunLedger run={completed} agentName={(id) => id} />);
  expect(screen.getByText("workflow.reason.workflow_outputs_required")).toBeTruthy();
  expect(screen.getByText("Recorded retry output")).toBeTruthy();
  const attempts = screen.getAllByTestId("workflow-attempt");
  expect(attempts.map((item) => item.getAttribute("data-attempt"))).toEqual(["1", "2"]);
  expect(attempts.map((item) => item.getAttribute("data-state"))).toEqual(["blocked", "succeeded"]);
});

it("shows recorded evidence, notes, timestamps and owner decisions in the frozen timeline", () => {
  const frozen = run();
  frozen.attemptResults![0].evidence = ["Verified against saved design"];
  frozen.attemptResults![0].note = "Design accepted";
  frozen.attemptResults![0].verificationResult = {
    status: "passed",
    candidateCommit: "abc1234",
    output: "all checks ok",
  };
  frozen.attemptResults!.push({
    workflowStepId: "deploy", workflowAttempt: 1, assignmentId: "deploy-a1", runId: "r2", commandId: "c2",
    timestamp: "2026-11-16T00:30:00Z", status: "question", reason: "workflow_question", outputs: {},
    question: "Which cluster?",
  });
  frozen.gateDecisions = [
    { ...frozen.assignments[1], expectedRevision: 3, kind: "approve", timestamp: "2026-11-16T01:00:00Z" },
    { ...frozen.assignments[1], expectedRevision: 4, kind: "answer", answer: "Use staging-a", timestamp: "2026-11-16T01:05:00Z" },
  ];
  render(<WorkflowRunLedger run={frozen} agentName={id => id} />);
  expect(screen.getByText("Verified against saved design")).toBeTruthy();
  const note = screen.getByText("Design accepted");
  const question = screen.getByText("Which cluster?");
  const answer = screen.getByText("Use staging-a");
  expect(note.classList.contains("workflow-timeline-note")).toBe(true);
  expect(question.classList.contains("workflow-timeline-note")).toBe(true);
  expect(answer.classList.contains("workflow-timeline-note")).toBe(true);
  expect(note.classList.contains("workflow-timeline-reason")).toBe(false);
  expect(question.classList.contains("workflow-timeline-reason")).toBe(false);
  expect(answer.classList.contains("workflow-timeline-reason")).toBe(false);
  const verification = screen.getByText("workflow.verification_passed").closest(".workflow-timeline-verification");
  expect(verification?.getAttribute("data-status")).toBe("passed");
  expect(verification?.querySelector("code.workflow-timeline-code")?.textContent).toBe("abc1234");
  expect(verification?.querySelector("pre.workflow-timeline-pre")?.textContent).toBe("all checks ok");
  expect(screen.getByText("workflow.decision_approve")).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-11-16T00:00:00Z"]')).toBeTruthy();
});


it("shows acceptance criteria at approval without listing expected outputs", () => {
  render(<WorkflowSlip run={run()} decide={vi.fn()} />);
  expect(screen.getByText("workflow.gate_criteria")).toBeTruthy();
  expect(screen.queryByText("workflow.gate_outputs")).toBeNull();
});

it("quotes a step's question and sends the owner's picked or written answer", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const asking = run({
    status: "awaiting_input",
    currentIndex: 1,
    attemptResults: [...(run().attemptResults ?? []), {
      workflowStepId: "deploy", workflowAttempt: 1, assignmentId: "deploy-a1", runId: "r2", commandId: "c2",
      timestamp: "2026-11-16T00:01:00Z", status: "question", reason: "workflow_question", outputs: {},
      question: "Which region?", options: ["us-east", "eu-west"],
    }],
  });
  expect(workflowNeedsOwner(asking)).toBe(true);
  render(<WorkflowSlip run={asking} decide={decide} />);
  const slip = screen.getByRole("region", { name: "workflow.question_title" });
  expect(within(slip).getByText("Which region?")).toBeTruthy();
  const rows = within(within(slip).getByRole("list")).getAllByRole("button");
  expect(rows.map((row) => row.querySelector(".awaiting-input-choice-label")?.textContent)).toEqual(["us-east", "eu-west"]);
  fireEvent.click(rows[1]);
  await waitFor(() => expect(decide).toHaveBeenCalledOnce());
  const binding = { workflowRunId: "run-1", workflowStepId: "deploy", workflowAttempt: 1, assignmentId: "deploy-a1", expectedRevision: 4 };
  expect(decide).toHaveBeenLastCalledWith("answer", binding, "eu-west");
  expect(within(slip).queryByRole("textbox")).toBeNull();
  expect(within(slip).getByRole("list").getAttribute("data-layout")).toBe("inline");
  fireEvent.click(within(slip).getByRole("button", { name: "awaiting.write_own" }));
  const send = within(slip).getByRole("button", { name: "workflow.answer_send" });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  const field = within(slip).getByRole<HTMLTextAreaElement>("textbox", { name: "workflow.answer_label" });
  fireEvent.change(field, { target: { value: "  both, us first " } });
  decide.mockRejectedValueOnce(new Error("Request failed"));
  fireEvent.click(send);
  await waitFor(() => expect(decide).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(field.disabled).toBe(false));
  expect(decide).toHaveBeenLastCalledWith("answer", binding, "both, us first");
  expect(field.value).toBe("  both, us first ");
  fireEvent.click(send);
  await waitFor(() => expect(field.value).toBe(""));
  expect(decide).toHaveBeenCalledTimes(3);
  expect(decide).toHaveBeenLastCalledWith("answer", binding, "both, us first");
  expect(within(slip).queryByText("workflow.retry")).toBeNull();
});

it("submits a workflow question answer on Enter and keeps Shift+Enter for a newline", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const asking = run({
    status: "awaiting_input",
    currentIndex: 1,
    attemptResults: [...(run().attemptResults ?? []), {
      workflowStepId: "deploy", workflowAttempt: 1, assignmentId: "deploy-a1", runId: "r2", commandId: "c2",
      timestamp: "2026-11-16T00:01:00Z", status: "question", reason: "workflow_question", outputs: {},
      question: "Which region?", options: ["us-east", "eu-west"],
    }],
  });
  render(<WorkflowSlip run={asking} decide={decide} />);
  fireEvent.click(screen.getByRole("button", { name: "awaiting.write_own" }));
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "workflow.answer_label" });
  fireEvent.change(field, { target: { value: "ap-northeast" } });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(decide).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(decide).toHaveBeenCalledOnce());
  expect(decide).toHaveBeenLastCalledWith(
    "answer",
    { workflowRunId: "run-1", workflowStepId: "deploy", workflowAttempt: 1, assignmentId: "deploy-a1", expectedRevision: 4 },
    "ap-northeast",
  );
  await waitFor(() => expect(field.value).toBe(""));
});

it("shows clickable serial dependency targets and hides owner actions for non-owners", () => {
  const onSelectStep = vi.fn();
  const onOpenActionStep = vi.fn();
  const blocked = run({
    status: "blocked",
    currentIndex: 0,
    attemptResults: [{
      workflowStepId: "design", workflowAttempt: 1, assignmentId: "design-a1", runId: "r1", commandId: "c1",
      timestamp: "2026-11-16T00:00:00Z", status: "blocked", reason: "workflow_execution_failed", outputs: {},
    }],
  });

  // Owner view: retry jump button is shown for blocked step, dependency button jumps to Design.
  const { rerender } = render(
    <WorkflowRunLedger
      run={blocked}
      agentName={(id) => `name:${id}`}
      onSelectStep={onSelectStep}
      onOpenActionStep={onOpenActionStep}
    />,
  );
  const depButton = screen.getByRole("button", { name: "workflow.dependency_target" });
  fireEvent.click(depButton);
  expect(onSelectStep).toHaveBeenCalledWith("design");

  const retryJump = screen.getByRole("button", { name: "workflow.action_go_retry" });
  fireEvent.click(retryJump);
  expect(onOpenActionStep).toHaveBeenCalledWith("design");

  // Non-owner view: wait text stays visible, action button disappears.
  rerender(
    <WorkflowRunLedger
      run={blocked}
      agentName={(id) => `name:${id}`}
      onSelectStep={onSelectStep}
    />,
  );
  expect(screen.getByText("workflow.waiting_owner_blocked")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "workflow.action_go_retry" })).toBeNull();
});

it("shows independent block reasons for parallel branches and lists all unfinished synthesis dependencies", () => {
  const onSelectStep = vi.fn();
  const branchA = { ...assignment("branch-a"), workItemId: "w-a", workflowReadOnly: true, dependsOnWorkItemIds: [] };
  const branchB = { ...assignment("branch-b"), workItemId: "w-b", workflowReadOnly: true, dependsOnWorkItemIds: [] };
  const synth = { ...assignment("synth"), workItemId: "w-s", dependsOnWorkItemIds: ["w-a", "w-b"] };
  const parallelRun: WorkflowRun = {
    workflowRunId: "run-p",
    teamSnapshot: {
      id: "team-1",
      name: "Parallel",
      workflowSteps: [
        { id: "branch-a", name: "Branch A", agentId: "agent-a", instructions: "a", acceptanceCriteria: [], requiresApproval: false },
        { id: "branch-b", name: "Branch B", agentId: "agent-b", instructions: "b", acceptanceCriteria: [], requiresApproval: false },
        { id: "synth", name: "Synthesis", agentId: "agent-s", instructions: "s", acceptanceCriteria: [], requiresApproval: false },
      ],
    },
    assignments: [branchA, branchB, synth],
    currentIndex: 0,
    revision: 3,
    status: "blocked",
    admissionError: "global-should-not-leak",
    parallelSteps: { "branch-a": "blocked", "branch-b": "blocked", synth: "pending" },
    parallelAdmissionErrors: { "branch-a": "node-offline" },
    gateDecisions: [],
    attemptResults: [{
      workflowStepId: "branch-b", workflowAttempt: 1, assignmentId: "branch-b-a1", runId: "r-b", commandId: "c-b",
      timestamp: "2026-11-16T00:00:00Z", status: "blocked", reason: "workflow_outputs_required", outputs: {},
    }],
    startedAt: "2026-11-16T00:00:00Z",
  };

  render(<WorkflowRunLedger run={parallelRun} agentName={(id) => id} onSelectStep={onSelectStep} />);
  expect(screen.getByText("workflow.block_admission")).toBeTruthy();
  expect(screen.getByText("workflow.reason.workflow_outputs_required")).toBeTruthy();
  const synthRow = document.querySelector('[data-workflow-step-id="synth"]')!;
  const depButtons = within(synthRow as HTMLElement).getAllByRole("button");
  expect(depButtons.map(button => button.getAttribute("data-dependency-step-id"))).toEqual(["branch-a", "branch-b"]);
  fireEvent.click(depButtons[1]);
  expect(onSelectStep).toHaveBeenCalledWith("branch-b");
});

it("clears the current block reason after retry while keeping failed attempt history", () => {
  const retried = run({
    status: "ready",
    currentIndex: 0,
    admissionError: "old-admission-error",
    assignments: [assignment("design", 2), assignment("deploy", 1, true)],
    attemptResults: [{
      workflowStepId: "design", workflowAttempt: 1, assignmentId: "design-a1", runId: "r1", commandId: "c1",
      timestamp: "2026-11-16T00:00:00Z", status: "blocked", reason: "workflow_execution_failed", outputs: {},
    }],
  });
  render(<WorkflowRunLedger run={retried} agentName={(id) => id} />);
  const designRow = document.querySelector('[data-workflow-step-id="design"]') as HTMLElement;
  expect(within(designRow).queryByText("workflow.block_admission")).toBeNull();
  expect(within(designRow).queryByText("workflow.waiting_owner_blocked")).toBeNull();
  expect(within(designRow).getByText("workflow.reason.workflow_execution_failed")).toBeTruthy();
  expect(within(designRow).getByTestId("workflow-attempt").getAttribute("data-attempt")).toBe("1");
});

it("honors selectedStepId and focusRequestKey in WorkflowSlip for parallel runs", async () => {
  const branchA = { ...assignment("branch-a"), workItemId: "w-a", workflowReadOnly: true, dependsOnWorkItemIds: [] };
  const branchB = { ...assignment("branch-b", 1, true), workItemId: "w-b", workflowReadOnly: true, dependsOnWorkItemIds: [] };
  const parallelWait: WorkflowRun = {
    workflowRunId: "run-p",
    teamSnapshot: {
      id: "team-1",
      name: "Parallel",
      workflowSteps: [
        { id: "branch-a", name: "Branch A", agentId: "agent-a", instructions: "a", acceptanceCriteria: [], requiresApproval: false },
        { id: "branch-b", name: "Branch B", agentId: "agent-b", instructions: "b", acceptanceCriteria: ["ok"], requiresApproval: true },
      ],
    },
    assignments: [branchA, branchB],
    currentIndex: 0,
    revision: 5,
    status: "blocked",
    parallelSteps: { "branch-a": "blocked", "branch-b": "awaiting_approval" },
    parallelAdmissionErrors: { "branch-a": "node-offline" },
    gateDecisions: [],
    startedAt: "2026-11-16T00:00:00Z",
  };
  const decide = vi.fn().mockResolvedValue(undefined);
  render(
    <WorkflowSlip
      run={parallelWait}
      decide={decide}
      focusOnMount={false}
      selectedStepId="branch-b"
      focusRequestKey={1}
    />,
  );
  const slip = screen.getByRole("region", { name: "workflow.gate_title" });
  expect(document.activeElement).toBe(within(slip).getByRole("heading"));
  fireEvent.click(screen.getByText("workflow.approve").closest("button")!);
  await waitFor(() => expect(decide).toHaveBeenCalledWith("approve", {
    workflowRunId: "run-p",
    workflowStepId: "branch-b",
    workflowAttempt: 1,
    assignmentId: "branch-b-a1",
    expectedRevision: 5,
  }));
});

it("shows the latest review findings and distinguishes rework from a review-only retry", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const blocked = run({
    status: "blocked", loop: { startIndex: 0, reviewIndex: 1, iteration: 2, maxIterations: 2 },
    assignments: [assignment("design", 2), assignment("deploy", 8)],
    attemptResults: [7, 8].map(attempt => ({
      workflowStepId: "deploy", workflowAttempt: attempt, assignmentId: `deploy-a${attempt}`,
      runId: "r", commandId: "c", timestamp: "t", status: "blocked", reason: "workflow_loop_limit_reached",
      outputs: { reviewVerdict: "revise", reviewFeedback: `Fix issue ${attempt}` },
    })),
  });
  render(<WorkflowSlip run={blocked} decide={decide} />);
  expect(screen.getByText("Fix issue 8")).toBeTruthy();
  expect(screen.queryByText("Fix issue 7")).toBeNull();
  expect(screen.queryByText("workflow.retry")).toBeNull();
  const binding = { workflowRunId: "run-1", workflowStepId: "deploy", workflowAttempt: 8,
    assignmentId: "deploy-a8", expectedRevision: 4 };
  fireEvent.click(screen.getByText("workflow.send_back"));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("rework", binding, "design"));
  fireEvent.click(screen.getByText("workflow.recheck"));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("retry", binding));
});

it("confirms cancellation in the progress band and disables it until the decision settles", async () => {
  const active = run({ status: "ready" });
  const decision = Promise.withResolvers<void>();
  const decide = vi.fn(() => decision.promise);
  render(<WorkflowProgress run={active} agentName={id => id}
    cancelAction={<WorkflowSlip run={active} decide={decide} />} />);
  const band = screen.getByRole("region", { name: "workflow.timeline_title" });
  const cancel = within(band).getByRole("button", { name: "workflow.cancel_run" });
  fireEvent.click(cancel);
  await waitFor(() => expect(cancel).toHaveProperty("disabled", true));
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tone: "danger" }));
  fireEvent.click(cancel);
  expect(decide).toHaveBeenCalledExactlyOnceWith("cancel", {
    workflowRunId: "run-1", workflowStepId: "deploy", workflowAttempt: 1,
    assignmentId: "deploy-a1", expectedRevision: 4,
  });
  decision.reject(new Error("Conflict"));
  await waitFor(() => expect(cancel).toHaveProperty("disabled", false));
});

it("shows continuation progress and binds pause to the active attempt", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const current = run({
    status: "ready", currentIndex: 0, assignments: [{ ...assignment("design", 2), maxContinuations: 5 }],
    attemptResults: [{ ...run().attemptResults![0], status: "blocked", autoContinue: 1, note: "Verify pairing" }],
  });
  render(<><WorkflowRunSummary run={current} agentName={id => id} /><WorkflowSlip run={current} decide={decide} /></>);
  expect(screen.getByText("workflow.continuation_count")).toBeTruthy();
  expect(screen.getByText("Verify pairing")).toBeTruthy();
  fireEvent.click(screen.getByText("workflow.pause"));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("pause", expect.objectContaining({ assignmentId: "design-a2" })));
});

it("resumes a paused step with the owner's instructions and explicit extra budget", async () => {
  const decide = vi.fn().mockResolvedValue(undefined);
  const current = run({
    status: "blocked", currentIndex: 0, assignments: [{ ...assignment("design"), maxContinuations: 5 }],
    attemptResults: [{ ...run().attemptResults![0], status: "blocked", continuationPause: "budget", requiredBudget: { extraTokens: 42 } }],
  });
  const active = { ...current, status: "ready" as const, attemptResults: [] };
  const view = render(<WorkflowSlip run={active} decide={decide} />);
  view.rerender(<WorkflowSlip run={current} decide={decide} />);
  expect(screen.getByRole("spinbutton")).toHaveProperty("value", "42");
  expect(screen.queryByText("workflow.retry")).toBeNull();
  fireEvent.click(screen.getByText("workflow.guide"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Check the handoff" } });
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "500" } });
  fireEvent.click(screen.getByText("workflow.extend"));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("resume", expect.objectContaining({ assignmentId: "design-a1" }),
    "Check the handoff", { extraTokens: 500 }));
});

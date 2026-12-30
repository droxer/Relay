import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { WorkflowRun } from "relay-core";
import { NextSteps, type NextStepAdoption } from "../src/components/NextSteps";
import { WorkflowRunLedger } from "../src/components/workflow/WorkflowProgress";
import type { RelayTaskListItem } from "../src/types";

it("sends a suggestion immediately on click without a separate send button or hint", async () => {
  const send = vi.fn(async () => true);
  render(<NextSteps steps={["Add tests for the parser", "Ship it"]} onSelect={send} />);
  expect(screen.getByRole("region", { name: "next_steps.title" })).toBeTruthy();
  expect(document.querySelector(".next-steps-hint")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Add tests for the parser" }));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith("Add tests for the parser"));
});

it("prevents repeated or competing suggestions while a send is pending", async () => {
  let finish!: (sent: boolean) => void;
  const send = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const adopt = adoption();
  render(<NextSteps steps={["First", "Second"]} onSelect={send} adoption={adopt} />);
  const first = screen.getByRole<HTMLButtonElement>("button", { name: "First" });
  const second = screen.getByRole<HTMLButtonElement>("button", { name: "Second" });

  fireEvent.click(first);
  fireEvent.click(first);
  fireEvent.click(second);
  expect(send).toHaveBeenCalledExactlyOnceWith("First");
  expect(first.disabled).toBe(true);
  expect(second.disabled).toBe(true);
  expect(screen.getByRole("region").getAttribute("aria-busy")).toBe("true");
  expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "next_steps.adopt_label" }).every(button => button.disabled)).toBe(true);

  await act(async () => finish(true));
  expect(first.disabled).toBe(false);
  expect(second.disabled).toBe(false);
});

it.each([false, "rejected"])("allows another attempt after a send returns %s", async (result) => {
  const send = vi.fn(async () => {
    if (result === "rejected") throw new Error("offline");
    return false;
  });
  render(<NextSteps steps={["Try this"]} onSelect={send} />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Try this" });
  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
});

it("renders historical or fenced suggestions read-only with no execute or adopt buttons", () => {
  const onSelect = vi.fn();
  const adopt = adoption();
  render(
    <NextSteps
      steps={["Old step suggestion"]}
      onSelect={onSelect}
      adoption={adopt}
      readOnly
      statusNote="step_followup.advanced"
    />,
  );
  expect(screen.getByText("Old step suggestion")).toBeTruthy();
  expect(screen.getByText("step_followup.advanced")).toBeTruthy();
  expect(screen.getByText("next_steps.readonly_badge")).toBeTruthy();
  expect(screen.queryAllByRole("button")).toEqual([]);
  expect(onSelect).not.toHaveBeenCalled();
  expect(adopt.onAdopt).not.toHaveBeenCalled();
});

it("renders a truthful status cue when a step has no agent suggestions", () => {
  render(<NextSteps steps={[]} statusNote="step_followup.failed" statusTone="error" embedded />);
  const status = screen.getByTestId("step-followup-status");
  expect(status.textContent).toBe("step_followup.failed");
  expect(screen.queryAllByRole("button")).toEqual([]);
});

it("renders nothing without suggestions or status", () => {
  const { container } = render(<NextSteps steps={[]} onSelect={vi.fn()} />);
  expect(container.innerHTML).toBe("");
});

it("offers the suggestions inline, with no control to fold them away", () => {
  render(<NextSteps steps={["Ship it"]} onSelect={vi.fn()} />);
  expect(screen.getByRole("heading", { name: "next_steps.title" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "next_steps.title" })).toBeNull();
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Ship it"]);
});

function adoption(overrides: Partial<NextStepAdoption> = {}): NextStepAdoption {
  return {
    projectName: "Relay",
    adoptedTask: () => undefined,
    onAdopt: vi.fn(async (step: string) => ({ id: "task_1", number: 12, title: step }) as RelayTaskListItem),
    onOpenTask: vi.fn(),
    ...overrides,
  };
}

it("creates a task from a suggestion only after the person confirms", async () => {
  const adopt = adoption();
  render(<NextSteps steps={["Ship it"]} onSelect={vi.fn()} adoption={adopt} />);
  expect(document.querySelector(".next-steps-hint")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "next_steps.adopt_label" }));
  expect(adopt.onAdopt).not.toHaveBeenCalled();
  const confirm = screen.getByRole("group", { name: "next_steps.confirm_label" });
  expect(confirm.textContent).toContain("next_steps.confirm");
  fireEvent.click(screen.getByRole("button", { name: "next_steps.create" }));
  await waitFor(() => expect(adopt.onAdopt).toHaveBeenCalledWith("Ship it"));
  // Created: the confirm closes and the row links to the new task.
  const created = await screen.findByRole("button", { name: "next_steps.open_task" });
  expect(screen.queryByRole("group", { name: "next_steps.confirm_label" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("next_steps.adopted_announce");
  fireEvent.click(created);
  expect(adopt.onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ id: "task_1" }));
});

it("cancels the confirm without creating anything", () => {
  const adopt = adoption();
  render(<NextSteps steps={["Ship it"]} onSelect={vi.fn()} adoption={adopt} />);
  fireEvent.click(screen.getByRole("button", { name: "next_steps.adopt_label" }));
  fireEvent.click(screen.getByRole("button", { name: "next_steps.cancel" }));
  expect(screen.queryByRole("group", { name: "next_steps.confirm_label" })).toBeNull();
  expect(adopt.onAdopt).not.toHaveBeenCalled();
});

it("says so and offers a retry when the task was not created", async () => {
  const adopt = adoption({ onAdopt: vi.fn(async () => { throw new Error("offline"); }) });
  render(<NextSteps steps={["Ship it"]} onSelect={vi.fn()} adoption={adopt} />);
  fireEvent.click(screen.getByRole("button", { name: "next_steps.adopt_label" }));
  fireEvent.click(screen.getByRole("button", { name: "next_steps.create" }));
  expect(await screen.findByText("next_steps.adopt_failed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "next_steps.retry" })).toBeTruthy();
});

it("shows a suggestion that is already a task instead of offering it again", () => {
  const existing = { id: "task_9", number: 9, title: "Ship it" } as RelayTaskListItem;
  render(<NextSteps steps={["Ship it"]} onSelect={vi.fn()} adoption={adoption({ adoptedTask: () => existing })} />);
  expect(screen.queryByRole("button", { name: "next_steps.adopt_label" })).toBeNull();
  expect(screen.getByRole("button", { name: "next_steps.open_task" }).textContent).toContain("next_steps.adopted");
});

it("omits intermediate workflow follow-ups and sends the final suggestion", () => {
  const onSend = vi.fn();
  const run: WorkflowRun = {
    workflowRunId: "wf_1",
    teamSnapshot: {
      id: "team_1",
      workflowSteps: [
        { id: "build", name: "Build", agentId: "a1", instructions: "Build", acceptanceCriteria: [], requiresApproval: false },
        { id: "verify", name: "Verify", agentId: "a2", instructions: "Verify", acceptanceCriteria: [], requiresApproval: false },
      ],
    },
    assignments: [
      { workflowRunId: "wf_1", workflowStepId: "build", workflowAttempt: 1, assignmentId: "asg_1", workItemId: "wi_1", workOwnerAgentId: "a1", workObjective: "Build", awaitApproval: false, expectedOutputs: [], acceptanceCriteria: [] },
      { workflowRunId: "wf_1", workflowStepId: "verify", workflowAttempt: 1, assignmentId: "asg_2", workItemId: "wi_2", workOwnerAgentId: "a2", workObjective: "Verify", awaitApproval: false, expectedOutputs: [], acceptanceCriteria: [] },
    ],
    currentIndex: 1,
    revision: 2,
    status: "completed",
    gateDecisions: [],
    attemptResults: [
      { workflowStepId: "build", workflowAttempt: 1, assignmentId: "asg_1", runId: "r1", commandId: "c1", timestamp: "2026-10-25T00:01:00.000Z", status: "succeeded", outputs: {}, nextSteps: ["Inspect build output"] },
      { workflowStepId: "verify", workflowAttempt: 1, assignmentId: "asg_2", runId: "r2", commandId: "c2", timestamp: "2026-10-25T00:02:00.000Z", status: "succeeded", outputs: {}, nextSteps: ["Tag release"] },
    ],
    startedAt: "2026-10-25T00:00:00.000Z",
  };

  render(<WorkflowRunLedger run={run} agentName={(id) => id} canSendNextStep onSendNextStep={onSend} />);
  expect(screen.queryByText("Inspect build output")).toBeNull();
  expect(screen.queryByTestId("step-followup-status")).toBeNull();
  // The final completed step sends its suggestion immediately.
  fireEvent.click(screen.getByRole("button", { name: "Tag release" }));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenCalledWith("Tag release");
});

it("marks the selected suggestion row and moves selection on click", async () => {
  const onSelect = vi.fn();
  render(<NextSteps steps={["First follow-up", "Second follow-up"]} onSelect={onSelect} />);
  const first = screen.getByRole("button", { name: "First follow-up" });
  const second = screen.getByRole("button", { name: "Second follow-up" });

  expect(first.getAttribute("data-selected")).toBeNull();
  fireEvent.click(first);
  expect(first.getAttribute("data-selected")).toBe("true");
  expect(second.getAttribute("data-selected")).toBeNull();

  await waitFor(() => expect((second as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(second);
  expect(first.getAttribute("data-selected")).toBeNull();
  expect(second.getAttribute("data-selected")).toBe("true");
});

it("navigates interactive suggestions with ArrowDown and ArrowUp", () => {
  render(<NextSteps steps={["One", "Two", "Three"]} onSelect={vi.fn()} />);
  const [one, two, three] = ["One", "Two", "Three"].map((name) => screen.getByRole("button", { name }));

  one.focus();
  fireEvent.keyDown(one, { key: "ArrowDown" });
  expect(document.activeElement).toBe(two);
  fireEvent.keyDown(two, { key: "ArrowDown" });
  expect(document.activeElement).toBe(three);
  fireEvent.keyDown(three, { key: "ArrowDown" });
  expect(document.activeElement).toBe(one);
  fireEvent.keyDown(one, { key: "ArrowUp" });
  expect(document.activeElement).toBe(three);
});

it("keeps at most one Create task confirmation tray open at a time", () => {
  const adopt = adoption();
  render(<NextSteps steps={["First task", "Second task"]} onSelect={vi.fn()} adoption={adopt} />);
  const adoptButtons = screen.getAllByRole("button", { name: "next_steps.adopt_label" });

  fireEvent.click(adoptButtons[0]);
  expect(screen.getAllByRole("group", { name: "next_steps.confirm_label" })).toHaveLength(1);
  expect(adoptButtons[0].getAttribute("aria-expanded")).toBe("true");

  fireEvent.click(adoptButtons[1]);
  expect(screen.getAllByRole("group", { name: "next_steps.confirm_label" })).toHaveLength(1);
  expect(adoptButtons[0].getAttribute("aria-expanded")).toBe("false");
  expect(adoptButtons[1].getAttribute("aria-expanded")).toBe("true");
});

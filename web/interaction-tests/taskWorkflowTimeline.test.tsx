import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkflowRun } from "relay-core";
import { TaskWorkflowTimeline } from "../src/components/task-record/TaskWorkflowTimeline";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { decideWorkflow, getTaskWorkflowHistory, getThreadWorkflow, RelayApiError } from "../src/api";

vi.mock("../src/api", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api")>(),
  getThreadWorkflow: vi.fn(),
  getTaskWorkflowHistory: vi.fn(),
  decideWorkflow: vi.fn(),
}));

function show(ids: string[], currentUserId = "owner", onOpenThread = vi.fn()) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <DialogProvider>
      <TaskWorkflowTimeline taskId="task" currentUserId={currentUserId} sessionIds={ids} agentName={id => id} onOpenThread={onOpenThread} />
    </DialogProvider>
  </QueryClientProvider>);
}

beforeEach(() => {
  vi.mocked(getThreadWorkflow).mockReset();
  vi.mocked(getTaskWorkflowHistory).mockReset();
  vi.mocked(decideWorkflow).mockReset();
});

function session(id: string, status: "completed" | "ready" | "cancelled", startedAt: string) {
  return {
    id, status: status === "ready" ? "running" : "completed",
    workflowRuns: id === "ordinary" ? [] : [{
      workflowRunId: id, teamSnapshot: { name: `Frozen ${id}` },
      startedAt, status, currentIndex: 0, gateDecisions: [], assignments: [],
    }],
  } as Awaited<ReturnType<typeof getThreadWorkflow>>;
}

it("puts the open run before newer finished runs and keeps history folded by run", async () => {
  const records = [
    session("recent", "completed", "2026-11-18T03:00:00Z"),
    session("active", "ready", "2026-11-18T01:00:00Z"),
    session("ordinary", "completed", "2026-11-18T04:00:00Z"),
    session("older", "cancelled", "2026-11-18T02:00:00Z"),
  ];
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: records });
  const onOpenThread = vi.fn();
  show(records.map(record => record.id), "owner", onOpenThread);
  await screen.findByRole("heading", { name: "workflow.current_run" });
  const cards = screen.getAllByRole("article");
  expect(getTaskWorkflowHistory).toHaveBeenCalledOnce();
  expect(getThreadWorkflow).not.toHaveBeenCalled();
  expect(cards.map(card => card.querySelector("strong")?.textContent)).toEqual(["Frozen active", "Frozen recent", "Frozen older"]);
  expect(cards.every(card => !card.querySelector("details")?.open)).toBe(true);
  const threadLink = within(cards[0]).getByRole("link", { name: "backlog.open_thread" });
  expect(threadLink.getAttribute("href")).toBe("/threads/active");
  fireEvent.click(threadLink);
  expect(onOpenThread).toHaveBeenCalledWith("active");
});

function approvalSession(status: WorkflowRun["status"] = "awaiting_approval", revision = 4) {
  const run: WorkflowRun = {
    workflowRunId: "release-run", teamSnapshot: { id: "team", name: "Release" },
    startedAt: "2026-11-18T01:00:00Z", status, revision, currentIndex: 0, gateDecisions: [],
    assignments: [{
      workflowRunId: "release-run", workflowStepId: "deploy", workflowAttempt: 2,
      assignmentId: "deploy-a2", workItemId: "deploy-w", workOwnerAgentId: "builder",
      workObjective: "Deploy", awaitApproval: true, expectedOutputs: [], acceptanceCriteria: ["Review the release"],
    }],
  };
  return {
    ...session("release-thread", "completed", run.startedAt),
    ownerUserId: "owner", activeWorkflowRunId: run.workflowRunId, events: [], workflowRuns: [run],
  };
}

const approvalBinding = {
  workflowRunId: "release-run", workflowStepId: "deploy", workflowAttempt: 2,
  assignmentId: "deploy-a2", expectedRevision: 4,
};

it.each([
  { kind: "approve", next: "ready", label: "running" },
  { kind: "reject", next: "blocked", label: "blocked" },
] as const)("lets the owner $kind from Activities and refreshes the gate", async ({ kind, next, label }) => {
  const waiting = approvalSession();
  const refreshed = approvalSession(next, 5);
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: [waiting] });
  vi.mocked(getThreadWorkflow).mockResolvedValue(refreshed);
  vi.mocked(decideWorkflow).mockResolvedValueOnce(refreshed);
  show([waiting.id]);

  expect(await screen.findByText("workflow.status_awaiting_approval")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^workflow\.approve / })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^workflow\.reject / })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^workflow\\.${kind} `) }));

  await screen.findByText(`workflow.status_${label}`);
  expect(decideWorkflow).toHaveBeenLastCalledWith(waiting.id, kind, approvalBinding, undefined);
  expect(screen.queryByRole("button", { name: /^workflow\.(approve|reject) / })).toBeNull();
});

it("refreshes a stale approval gate after a competing decision", async () => {
  const waiting = approvalSession();
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: [waiting] });
  vi.mocked(getThreadWorkflow).mockResolvedValue(approvalSession("ready", 5));
  vi.mocked(decideWorkflow).mockRejectedValueOnce(new RelayApiError("Stale workflow revision", 409));
  show([waiting.id]);

  fireEvent.click(await screen.findByRole("button", { name: /^workflow\.approve / }));
  await screen.findByText("workflow.status_running");
  expect(screen.queryByRole("button", { name: /^workflow\.approve / })).toBeNull();
});

it("shows the gate status without decisions to a viewer who does not own the Thread", async () => {
  const waiting = approvalSession();
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: [waiting] });
  show([waiting.id], "viewer");

  expect(await screen.findByText("workflow.status_awaiting_approval")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^workflow\.(approve|reject) / })).toBeNull();
});

it("selects the latest run by start time when all runs are finished", async () => {
  const records = [
    session("latest", "cancelled", "2026-11-18T02:00:00Z"),
    session("earliest", "completed", "2026-11-18T01:00:00Z"),
  ];
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: records });
  show(records.map(record => record.id));
  await screen.findByRole("heading", { name: "workflow.latest_run" });
  expect(within(screen.getAllByRole("article")[0]).getByText("Frozen latest", { selector: "strong.workflow-run-name" })).toBeTruthy();
});

it("makes a failed timeline read visible and retryable", async () => {
  vi.mocked(getTaskWorkflowHistory).mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue({ threads: [session("retry", "completed", "2026-11-18T03:00:00Z")] });
  show(["retry"]);
  expect(await screen.findByRole("alert")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "workspace.retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("uses individual reads when the backend predates batch history", async () => {
  vi.mocked(getTaskWorkflowHistory).mockRejectedValue(new RelayApiError("Not found", 404));
  vi.mocked(getThreadWorkflow).mockResolvedValue(session("latest", "completed", "2026-11-18T03:00:00Z"));
  show(["latest"]);
  await screen.findByRole("heading", { name: "workflow.latest_run" });
  expect(getThreadWorkflow).toHaveBeenCalledOnce();
});

it("keeps task transfers visible without a Workflow and excludes other work in the same Thread", async () => {
  const thread = session("ordinary", "ready", "");
  const transfer = {
    roundId: "d", taskId: "task", kind: "delegate", from: "Ada", to: "Ben", stage: "reassigned",
    description: "Check the patch", note: "Patch reviewed", evidence: ["12 tests passed"], result: "done",
  } as const;
  thread.taskTransfers = [
    { ...transfer, role: "tester", evidence: [...transfer.evidence] },
    { ...transfer, roundId: "other", taskId: "other", description: "Another task", evidence: [] },
    { ...transfer, roundId: "h", kind: "recovery", stage: "queued", description: "Resume the patch", evidence: [], result: null, note: "" },
  ];
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: [thread] });
  const open = vi.fn();
  show([thread.id], "owner", open);
  const section = await screen.findByRole("region", { name: "transfer.title" });
  expect(within(section).getByText("transfer.recovery")).toBeTruthy();
  expect(within(section).getByText("transfer.queued")).toBeTruthy();
  expect(within(section).queryByText("Another task")).toBeNull();
  fireEvent.click(within(section).getByText("transfer.delegate"));
  expect(within(section).getByText("transfer.reassigned")).toBeTruthy();
  expect(within(section).getByText("12 tests passed")).toBeTruthy();
  const receipt = within(section).getByText("transfer.delegate").closest("details")!;
  expect(within(receipt).getByText("transfer.owner")).toBeTruthy();
  expect(within(receipt).getByText("admin.v2.agent_role.tester")).toBeTruthy();
  fireEvent.click(within(receipt).getByRole("link", { name: "backlog.open_thread" }));
  expect(open).toHaveBeenCalledWith("ordinary");
});

it("displays targeted consultations with questionId, correlation status, and correlated answer", async () => {
  const thread = session("consult-thread", "running", "");
  thread.taskTransfers = [
    {
      roundId: "c1", taskId: "task", kind: "consult", from: "Ada", to: "Ben", stage: "returned",
      questionId: "q_101", answerStatus: "answered", answer: "Use HTTP 400.",
      description: "Which status code?", note: "Checked validator", evidence: ["pytest passed"], result: "done",
    },
    {
      roundId: "c2", taskId: "task", kind: "consult", from: "Ada", to: "Cy", stage: "assigned",
      questionId: "q_102", answerStatus: "open",
      description: "Confirm migration order", note: "", evidence: [], result: null,
    },
    {
      roundId: "c3", taskId: "task", kind: "consult", from: "Ada", to: "Dee", stage: "returned",
      questionId: "q_103", answerStatus: "missing_answer",
      description: "Verify fixture name", note: "No reply id", evidence: [], result: "done",
    },
  ];
  vi.mocked(getTaskWorkflowHistory).mockResolvedValue({ threads: [thread] });
  show([thread.id], "owner");
  const section = await screen.findByRole("region", { name: "transfer.title" });
  const consultCards = section.querySelectorAll('details[data-transfer-kind="consult"]');
  expect(consultCards).toHaveLength(3);

  const missingCard = section.querySelector('details[data-answer-status="missing_answer"]') as HTMLElement;
  expect(within(missingCard.querySelector("summary")!).getByText("transfer.answer_status.missing_answer")).toBeTruthy();
  fireEvent.click(within(missingCard).getByText("transfer.consult"));
  expect(within(missingCard).getByText("transfer.question_id")).toBeTruthy();
  expect(within(missingCard).getByText("transfer.owner")).toBeTruthy();
  expect(within(missingCard).getAllByText("transfer.answer_status.missing_answer")).toHaveLength(2);

  const openCard = section.querySelector('details[data-answer-status="open"]') as HTMLElement;
  expect(within(openCard.querySelector("summary")!).getByText("transfer.answer_status.open")).toBeTruthy();

  const answeredCard = section.querySelector('details[data-answer-status="answered"]') as HTMLElement;
  expect(within(answeredCard.querySelector("summary")!).getByText("transfer.answer_status.answered")).toBeTruthy();
  fireEvent.click(within(answeredCard).getByText("transfer.consult"));
  expect(within(answeredCard).getByText("Use HTTP 400.")).toBeTruthy();
  expect(within(answeredCard).getByText("Which status code?")).toBeTruthy();
});

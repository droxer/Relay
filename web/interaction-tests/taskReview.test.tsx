import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import * as api from "../src/api";
import { discardTaskChanges, takeTaskChanges } from "../src/lib/taskReviewReply";
import { useInlineTaskEdits } from "../src/hooks/useInlineTaskEdits";
import type { RelayTaskListItem } from "../src/types";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { TaskReviewProvider } from "../src/components/task-record/TaskReviewProvider";
import { TaskReviewPanel } from "../src/components/task-record/TaskReviewPanel";

const mutateAsync = vi.fn();
const mutate = vi.fn();
vi.mock("../src/hooks/mutations/useTaskMutations", () => {
return {  useUpdateTaskMutation: () => ({ mutate, mutateAsync, isPending: false }) , useCreateTaskMutation: () => ({}), useDeleteTaskMutation: () => ({}), useDeleteTasksMutation: () => ({}), useAssignTaskMutation: () => ({}), useStartTaskMutation: () => ({}), useResumeAutomationMutation: () => ({}), useSetTaskPrerequisitesMutation: () => ({}), TASK_UPDATE_MUTATION_KEY: ["task-update"]}; });

const brief = {
  taskId: "task", revision: "a".repeat(64), status: "review", canAccept: true,
  goal: "Fix export", description: "Keep CSV compatible", sessionId: "thread", roundId: "round",
  criteria: ["CSV stays compatible"], verification: "not_recorded", missing: ["verification"],
  reports: [{ runId: "run", agent: "codex", agentId: "agent", role: "implementer", status: "completed", exitCode: 0,
    completedAt: "2026-11-02T00:00:00Z", workStatus: "done", note: "Fixed CSV escaping", evidence: ["All tests passed"], findings: [], outputTruncated: false }],
  artifacts: [{ id: "file-v1", title: "export.csv", kind: "workspace_file", sessionId: "thread", createdAt: "2026-11-02T00:00:00Z" }],
};

function show(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return { ...render(<QueryClientProvider client={client}><TaskReviewPanel taskId="task" onRequestChanges={vi.fn()} {...props} /></QueryClientProvider>), client };
}

it("presents claims separately from execution facts and accepts the displayed revision", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  mutateAsync.mockResolvedValue({ status: "done" });
  const changes = vi.fn();
  show({ onRequestChanges: changes });
  await screen.findByText("Fixed CSV escaping");
  expect(screen.getByText("All tests passed")).toBeTruthy();
  expect(screen.getByText("task_review.claims")).toBeTruthy();
  for (const key of ["task_review.agent_status_label", "task_review.owner_acceptance_label"]) {
    const label = screen.getByText(key);
    expect(label.classList.contains("meta-text")).toBe(true);
    expect(label.closest(".task-review-status-pair")?.querySelector(".task-review-badge")).toBeTruthy();
  }
  expect(screen.getByText("task_review.verification_missing")).toBeTruthy();
  expect(screen.getByRole("link", { name: "export.csv" }).getAttribute("href")).toContain("file-v1");
  expect(screen.getByRole("link", { name: "export.csv" }).getAttribute("href")).toContain("snapshot=1");
  fireEvent.click(screen.getByRole("button", { name: "thread.lifecycle.request_changes" }));
  expect(changes).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "thread.lifecycle.accept" }));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ taskId: "task", input: { status: "done", reviewRevision: brief.revision } }));
});

it("links the selected planning round separately from execution evidence", async () => {
  const sourceDiscussion = {
    threadId: "planning", roundId: "earlier", messageId: "question",
    timestamp: "2026-11-01T00:00:00Z", topic: "Require approval?",
  };
  vi.spyOn(api, "getTaskReview").mockResolvedValue({ ...brief, sourceDiscussion } as Awaited<ReturnType<typeof api.getTaskReview>>);
  show();
  await screen.findByText(/Require approval\?/);
  expect(screen.getByRole("link", { name: "project_manager.view_source" }).getAttribute("href")).toContain("planning");
  const download = screen.getByRole("link", { name: "project_manager.source_export" });
  expect(download.getAttribute("href")).toContain("/threads/planning/deliberations/earlier/export");
  expect(download.hasAttribute("download")).toBe(true);
  expect(screen.getByText("task_review.verification_missing")).toBeTruthy();
});

it("holds stale acceptance until the person explicitly refreshes the brief", async () => {
  const read = vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  mutateAsync.mockRejectedValueOnce(new api.RelayApiError("Changed", 409, "task_review_changed"));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "thread.lifecycle.accept" }));
  await screen.findByRole("alert");
  expect((screen.getByRole("button", { name: "thread.lifecycle.accept" }) as HTMLButtonElement).disabled).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue({ ...brief, revision: "b".repeat(64) } as Awaited<ReturnType<typeof api.getTaskReview>>);
  fireEvent.click(screen.getByRole("button", { name: "task_review.refresh" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "thread.lifecycle.accept" }) as HTMLButtonElement).disabled).toBe(false));
});

it("shows missing information and gives failed reads a retry without offering acceptance", async () => {
  const read = vi.spyOn(api, "getTaskReview").mockRejectedValueOnce(new Error("Offline"));
  show();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "thread.lifecycle.accept" })).toBeNull();
  read.mockResolvedValue({ ...brief, reports: [], artifacts: [], criteria: [] } as Awaited<ReturnType<typeof api.getTaskReview>>);
  fireEvent.click(screen.getByRole("button", { name: "task_review.refresh" }));
  await screen.findByText("task_review.reports_missing");
  expect(screen.getByText("task_review.artifacts_missing")).toBeTruthy();
  expect(screen.getByText("task_review.criteria_missing")).toBeTruthy();
});

it("keeps a read-only review readable without decision controls", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  show({ readOnly: true });
  await screen.findByText("Fixed CSV escaping");
  expect(screen.queryByRole("button", { name: "thread.lifecycle.accept" })).toBeNull();
});

it("does not replace a displayed review when another surface refreshes the shared cache", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  const { client } = show();
  await screen.findByText("Fixed CSV escaping");
  await act(async () => {
    client.setQueryData(["task-review", "task"], { ...brief, reports: [{ ...brief.reports[0], note: "A different result" }], revision: "b".repeat(64) });
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(screen.getByText("Fixed CSV escaping")).toBeTruthy();
  expect(screen.queryByText("A different result")).toBeNull();
});

it("keeps incomplete, failed, and truncated reports visible without implying successful validation", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue({ ...brief, artifacts: [{ ...brief.artifacts[0], snapshotSkipped: "too-large" }], reports: [{ ...brief.reports[0], agent: null, agentId: null,
    role: null, exitCode: null, completedAt: null, note: "", evidence: [], status: "failed", workStatus: "blocked",
    findings: ["CSV still loses columns"], outputTruncated: true }] } as Awaited<ReturnType<typeof api.getTaskReview>>);
  show();
  await screen.findByText("CSV still loses columns");
  expect(screen.getByText("task_review.truncated")).toBeTruthy();
  expect(screen.getByText("task_review.summary_missing")).toBeTruthy();
  expect(screen.getByText("task_review.evidence_missing")).toBeTruthy();
  expect(screen.getByText("task_review.unfinished")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "export.csv" })).toBeNull();
  expect(screen.getByText(/task_review.snapshot_missing/)).toBeTruthy();
});

it("opens the source thread and preserves agent identity in the report", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue({ ...brief, reports: [{ ...brief.reports[0], agentName: "James" }] } as Awaited<ReturnType<typeof api.getTaskReview>>);
  const open = vi.fn();
  show({ onOpenThread: open });
  await screen.findByText("James");
  fireEvent.click(screen.getByRole("link", { name: "backlog.open_thread" }));
  expect(open).toHaveBeenCalledWith("thread");
});

it("offers no acceptance or changes when the recorded work cannot be acted on", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue({ ...brief, description: "", sessionId: null, roundId: null,
    reports: [], criteria: [], artifacts: [], canAccept: false } as Awaited<ReturnType<typeof api.getTaskReview>>);
  show({ compact: true, deferPrimary: true });
  const accept = await screen.findByRole("button", { name: "thread.lifecycle.accept" });
  expect((accept as HTMLButtonElement).disabled).toBe(true);
  expect(accept.getAttribute("data-variant")).toBe("outline");
  expect((screen.getByRole("button", { name: "thread.lifecycle.request_changes" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps acceptance disabled when refreshing after a failed decision also fails", async () => {
  const read = vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  mutateAsync.mockRejectedValueOnce(new Error("Connection lost"));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "thread.lifecycle.accept" }));
  await screen.findByText("task_review.accept_failed");
  read.mockRejectedValueOnce(new Error("Still offline"));
  fireEvent.click(screen.getByRole("button", { name: "task_review.refresh" }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect((screen.getByRole("button", { name: "thread.lifecycle.accept" }) as HTMLButtonElement).disabled).toBe(true);
});

function CompletionEntry({ status = "review", readOnly = false }: { status?: string; readOnly?: boolean }) {
  const edits = useInlineTaskEdits({ readOnly });
  const task = { id: "task", title: "Fix export", status, startedAt: "2026-11-02", linkedSessionIds: ["thread"] } as RelayTaskListItem;
  return <button disabled={!edits} onClick={() => edits?.changeStatus(task, "done")}>Complete task</button>;
}

function showCompletion(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider><TaskReviewProvider><CompletionEntry {...props} /></TaskReviewProvider></DialogProvider></QueryClientProvider>);
}

it("opens explicit acceptance from the shared list, board and detail status path without committing on selection", async () => {
  mutateAsync.mockClear().mockResolvedValue({ status: "done" });
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  showCompletion();
  fireEvent.click(screen.getByText("Complete task"));
  await screen.findByText("Fixed CSV escaping");
  expect(mutateAsync).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "thread.lifecycle.accept" }));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ taskId: "task", input: { status: "done", reviewRevision: brief.revision } }));
  await waitFor(() => expect(screen.queryByText("Fixed CSV escaping")).toBeNull());
});

it("cancels completion without changing the task", async () => {
  mutateAsync.mockClear();
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  showCompletion();
  fireEvent.click(screen.getByText("Complete task"));
  await screen.findByText("Fixed CSV escaping");
  fireEvent.click(screen.getByRole("button", { name: "dialog.cancel" }));
  expect(screen.queryByText("Fixed CSV escaping")).toBeNull();
  expect(mutateAsync).not.toHaveBeenCalled();
});

it("does not offer completion while executing or on a read-only surface", () => {
  const read = vi.spyOn(api, "getTaskReview");
  const view = showCompletion({ status: "running" });
  fireEvent.click(screen.getByText("Complete task"));
  expect(read).not.toHaveBeenCalled();
  view.unmount();
  showCompletion({ readOnly: true });
  expect((screen.getByText("Complete task") as HTMLButtonElement).disabled).toBe(true);
});

it("renders the review dialog without a duplicate summary and keeps actions in one footer", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  const { container } = showCompletion();
  fireEvent.click(screen.getByText("Complete task"));
  await screen.findByText("Fixed CSV escaping");
  expect(container.querySelector("details")).toBeNull();
  expect(screen.getAllByText("task_review.title")).toHaveLength(1);
  expect(screen.getByText("task_review.verdict_not_recorded")).toBeTruthy();
  const foot = container.querySelector(".task-review-dialog-foot");
  expect(foot).toBeTruthy();
  expect(foot?.textContent).toContain("dialog.cancel");
  expect(foot?.textContent).toContain("thread.lifecycle.request_changes");
  expect(foot?.textContent).toContain("thread.lifecycle.accept");
});

it("explains why acceptance is disabled and differentiates stale-revision warnings from hard failures", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValueOnce({ ...brief, canAccept: false } as Awaited<ReturnType<typeof api.getTaskReview>>);
  const first = show();
  const accept = await screen.findByRole("button", { name: "thread.lifecycle.accept" });
  const hint = screen.getByText("task_review.cannot_accept");
  expect(accept.getAttribute("aria-describedby")).toBe(hint.id);
  first.unmount();

  vi.spyOn(api, "getTaskReview").mockResolvedValueOnce(brief as Awaited<ReturnType<typeof api.getTaskReview>>);
  mutateAsync.mockRejectedValueOnce(new api.RelayApiError("Changed", 409, "task_review_changed"));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "thread.lifecycle.accept" }));
  const alert = await screen.findByRole("alert");
  expect(alert.className).toContain("tone-warn");
});

it("displays agent completion separately from owner acceptance and renders structured handoff sections", async () => {
  vi.spyOn(api, "getTaskReview").mockResolvedValue({
    ...brief,
    expectedOutputs: ["Updated export.csv"],
    agentReportStatus: "done",
    acceptance: { state: "pending_review", policy: "human" },
    unresolvedItems: [{ kind: "question", text: "Confirm legacy header", runId: "run", agentName: "James" }],
    decisions: [
      { source: "human_decision", id: "d1", kind: "approve", text: "Keep UTF-8", createdAt: "2026-12-01T00:00:00Z" },
      { source: "agent_report", id: "d2", kind: "decision", text: "Deferred BOM change", agentName: "James" },
    ],
    supersededReports: [{
      ...brief.reports[0], runId: "run-1", status: "failed", workStatus: "continue",
      note: "First attempt failed", evidence: ["old check"], attempt: 1, totalAttempts: 2, isLatest: false,
    }],
    previousRounds: [{
      roundId: "round-0", status: "blocked", completedAt: "2026-11-01T00:00:00Z", reportCount: 1, artifactCount: 1,
      reports: [{ ...brief.reports[0], runId: "r0", note: "Earlier round note" }],
    }],
    reports: [{ ...brief.reports[0], agentName: "James", attempt: 2, totalAttempts: 2, isLatest: true }],
    artifacts: [
      { ...brief.artifacts[0], id: "file-v2", title: "export-v2.csv", isLatestAttempt: true, attempt: 2, totalAttempts: 2 },
      { ...brief.artifacts[0], id: "file-v1", title: "export-v1.csv", isLatestAttempt: false, attempt: 1, totalAttempts: 2 },
    ],
  } as Awaited<ReturnType<typeof api.getTaskReview>>);
  show();
  await screen.findByText("Updated export.csv");
  expect(screen.getByText("task_review.agent_status_done")).toBeTruthy();
  expect(screen.getByText("task_review.acceptance_pending_review")).toBeTruthy();
  expect(screen.getByText("Confirm legacy header")).toBeTruthy();
  expect(screen.getByText("task_review.decision_source_human_decision")).toBeTruthy();
  expect(screen.getByText("task_review.decision_source_agent_report")).toBeTruthy();
  expect(screen.getByText("Keep UTF-8")).toBeTruthy();
  expect(screen.getByText("Deferred BOM change")).toBeTruthy();
  expect(screen.getAllByText("task_review.attempt_latest").length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText("task_review.attempt_superseded").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("task_review.history_title")).toBeTruthy();
  expect(screen.getByText("round-0")).toBeTruthy();
});

it("prompts for missing evidence and requires confirmation before accepting without evidence", async () => {
  mutateAsync.mockClear().mockResolvedValue({ status: "done" });
  vi.spyOn(api, "getTaskReview").mockResolvedValue({
    ...brief,
    reports: [{ ...brief.reports[0], agentName: "James", evidence: [] }],
    missing: ["verification", "evidence"],
    missingEvidence: [{ kind: "report_evidence", runId: "run", agentId: "agent", agentName: "James" }],
  } as Awaited<ReturnType<typeof api.getTaskReview>>);
  const requestChanges = vi.fn();
  show({ onRequestChanges: requestChanges });
  await screen.findByText("task_review.missing_evidence_title");
  expect(screen.getByText("task_review.missing_evidence_report")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "thread.lifecycle.accept" }));
  expect(mutateAsync).not.toHaveBeenCalled();
  await screen.findByRole("region", { name: "task_review.missing_evidence_title" });
  expect(screen.queryByRole("button", { name: "thread.lifecycle.accept" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "task_review.accept_anyway" }));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({
    taskId: "task", input: { status: "done", reviewRevision: brief.revision },
  }));
});

it("allows explicit refresh of missing files and accepts only the refreshed review", async () => {
  const paths = ["output/a.csv", "output/b.csv"];
  const old = { ...brief.artifacts[0], workspaceRelativePath: paths[0], isLatestAttempt: false };
  const data = { ...brief, requiredArtifactPaths: paths, missingArtifactPaths: [paths[1]], canAccept: false,
    artifacts: [old, { ...old, id: "new", isLatestAttempt: true }] };
  const read = vi.spyOn(api, "getTaskReview").mockResolvedValue(data as Awaited<ReturnType<typeof api.getTaskReview>>);
  show();
  expect((await screen.findByRole("link", { name: paths[0] })).getAttribute("href")).toContain("new?snapshot=1");
  expect(screen.getByText(paths[1])).toBeTruthy();
  const accept = () => screen.getByRole("button", { name: "thread.lifecycle.accept" }) as HTMLButtonElement;
  expect(accept().disabled).toBe(true);
  read.mockResolvedValue({ ...data, canAccept: true, missingArtifactPaths: [], revision: "b".repeat(64) } as Awaited<ReturnType<typeof api.getTaskReview>>);
  fireEvent.click(screen.getByRole("button", { name: "task_review.refresh" }));
  await waitFor(() => expect(accept().disabled).toBe(false));
  fireEvent.click(accept());
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ taskId: "task", input: { status: "done", reviewRevision: "b".repeat(64) } }));
});

it("binds just one explicit change request to the reviewed agent and thread", async () => {
  const data = { ...brief, reworkAgentId: "agent", requiredArtifactPaths: ["output/a.csv"],
    missingArtifactPaths: ["output/a.csv"], canAccept: false };
  vi.spyOn(api, "getTaskReview").mockResolvedValue(data as Awaited<ReturnType<typeof api.getTaskReview>>);
  show();
  const button = await screen.findByRole("button", { name: "thread.lifecycle.request_changes" });
  const take = () => takeTaskChanges("thread", ["agent"], true);
  expect(take()).toBeUndefined();
  fireEvent.click(button);
  expect(takeTaskChanges("other", ["agent"], true)).toBeUndefined();
  expect(take()).toBe(brief.revision);
  expect(take()).toBeUndefined();
  fireEvent.click(button);
  expect(takeTaskChanges("thread", ["other"], true)).toBeUndefined();
  expect(take()).toBeUndefined();
  fireEvent.click(button);
  expect(takeTaskChanges("thread", ["agent"], false)).toBeUndefined();
  fireEvent.click(button);
  discardTaskChanges("thread");
  expect(take()).toBeUndefined();
});

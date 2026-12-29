import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import * as api from "../src/api";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { PersonalSpaceProvider } from "../src/components/PersonalSpaceProvider";
import { useInlineTaskEdits } from "../src/hooks/useInlineTaskEdits";
import { taskWorkflowSessionQueryKey } from "../src/lib/workflowRuns";
import { useCancelRunMutation, useDecideWorkflowMutation } from "../src/hooks/mutations/useThreadMutations";
import { useUpdateTaskMutation } from "../src/hooks/mutations/useTaskMutations";
import { TASKS_QUERY_KEY } from "../src/hooks/useRelayData";
import { TASK_RECORD_QUERY_KEY } from "../src/hooks/useTaskRecord";
import { taskSummaryFromTask } from "../src/lib/taskSummary";
import type { RelaySession, RelayTask } from "../src/types";

const task = { id: "task", title: "Export", status: "review", updatedAt: "2026-11-15T00:00:00Z", events: [], activity: [] } as unknown as RelayTask;

function setup() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client.setQueryData(TASKS_QUERY_KEY, [taskSummaryFromTask(task)]);
  client.setQueryData([TASK_RECORD_QUERY_KEY, task.id], task);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}><DialogProvider>{children}</DialogProvider></QueryClientProvider>;
  return { client, ...renderHook(() => useTestMutations(), { wrapper }) };
}

it("keeps review visible until acceptance commits, then updates both list and detail", async () => {
  let finish!: (task: RelayTask) => void;
  vi.spyOn(api, "updateTask").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { client, result } = setup();
  let decision!: Promise<RelayTask>;
  await act(async () => {
    decision = result.current.updateTaskMutation.mutateAsync({ taskId: task.id, input: { status: "done", reviewRevision: "a".repeat(64) } });
  });
  expect(client.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0].status).toBe("review");
  expect(client.getQueryData<RelayTask>([TASK_RECORD_QUERY_KEY, task.id])?.status).toBe("review");
  const accepted = { ...task, status: "done", updatedAt: "2026-11-15T00:01:00Z" } as RelayTask;
  await act(async () => { finish(accepted); await decision; });
  expect(client.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0].status).toBe("done");
  expect(client.getQueryData([TASK_RECORD_QUERY_KEY, task.id])).toMatchObject(taskSummaryFromTask(accepted));
  client.clear();
});

it("preserves review in both caches after a stale acceptance is refused", async () => {
  vi.spyOn(api, "updateTask").mockRejectedValue(new api.RelayApiError("Changed", 409, "task_review_changed"));
  const { client, result } = setup();
  await act(async () => {
    await expect(result.current.updateTaskMutation.mutateAsync({ taskId: task.id, input: { status: "done", reviewRevision: "a".repeat(64) } })).rejects.toThrow("Changed");
  });
  expect(client.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0].status).toBe("review");
  expect(client.getQueryData<RelayTask>([TASK_RECORD_QUERY_KEY, task.id])?.status).toBe("review");
  client.clear();
});

it("removes the previous Computer and assignment from caches after joining a Project", async () => {
  const { client, result } = setup();
  const before: RelayTask = { ...task, status: "backlog", computerId: "old-computer", assignedAgentId: "old-agent", assignedAgent: "codex" };
  client.setQueryData(TASKS_QUERY_KEY, [taskSummaryFromTask(before)]);
  client.setQueryData([TASK_RECORD_QUERY_KEY, task.id], before);
  const moved: RelayTask = { ...task, status: "backlog", projectId: "new-project", updatedAt: "2026-11-15T00:02:00Z" };
  vi.spyOn(api, "updateTask").mockResolvedValue(moved);
  await act(async () => { await result.current.updateTaskMutation.mutateAsync({ taskId: task.id, input: { projectId: "new-project", assignedAgentId: null } }); });
  for (const cached of [client.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0], client.getQueryData<RelayTask>([TASK_RECORD_QUERY_KEY, task.id])]) {
    expect(cached?.projectId).toBe("new-project");
    expect(cached?.computerId).toBeUndefined();
    expect(cached?.assignedAgentId).toBeUndefined();
    expect(cached?.assignedAgent).toBeUndefined();
  }
  client.clear();
});

it("refreshes the linked Task caches when a Workflow attempt resumes", async () => {
  const { client, result } = setup();
  const blocked: RelayTask = { ...task, status: "blocked", linkedSessionIds: ["thread"] };
  const unrelated = { ...task, id: "unrelated" };
  const detailOnly = { ...blocked, id: "outside-list" };
  const thread = { id: "thread", status: "running", events: [], execution: { phase: "queued" } } as unknown as RelaySession;
  client.setQueryData(TASKS_QUERY_KEY, [taskSummaryFromTask(blocked), taskSummaryFromTask(unrelated)]);
  client.setQueryData([TASK_RECORD_QUERY_KEY, blocked.id], blocked);
  client.setQueryData([TASK_RECORD_QUERY_KEY, unrelated.id], unrelated);
  client.setQueryData([TASK_RECORD_QUERY_KEY, detailOnly.id], detailOnly);
  vi.spyOn(api, "decideWorkflow").mockResolvedValue(thread);
  await act(async () => {
    await result.current.decideWorkflowMutation.mutateAsync({
      sessionId: thread.id, kind: "retry",
      binding: { workflowRunId: "run", workflowStepId: "step", workflowAttempt: 1, assignmentId: "a", expectedRevision: 2 },
    });
  });
  expect(client.getQueryState(TASKS_QUERY_KEY)?.isInvalidated).toBe(true);
  expect(client.getQueryState([TASK_RECORD_QUERY_KEY, blocked.id])?.isInvalidated).toBe(true);
  expect(client.getQueryState([TASK_RECORD_QUERY_KEY, detailOnly.id])?.isInvalidated).toBe(true);
  expect(client.getQueryState([TASK_RECORD_QUERY_KEY, unrelated.id])?.isInvalidated).toBe(false);
  client.clear();
});

it("accepts inside the account's personal cache instead of the outer auth cache", async () => {
  const outer = new QueryClient();
  outer.setQueryData(TASKS_QUERY_KEY, [taskSummaryFromTask(task)]);
  const accepted = { ...task, status: "done", updatedAt: "2026-11-15T00:01:00Z" } as RelayTask;
  vi.spyOn(api, "getTaskReview").mockResolvedValue({ taskId: task.id, revision: "a".repeat(64), canAccept: true,
    goal: "Export", criteria: [], reports: [], artifacts: [] } as unknown as Awaited<ReturnType<typeof api.getTaskReview>>);
  vi.spyOn(api, "updateTask").mockResolvedValue(accepted);
  let personal!: QueryClient;
  function Entry() {
    personal = useQueryClient();
    const edits = useInlineTaskEdits();
    return <button onClick={() => edits?.changeStatus(task, "done")}>Complete</button>;
  }
  render(<QueryClientProvider client={outer}><DialogProvider><PersonalSpaceProvider><Entry /></PersonalSpaceProvider></DialogProvider></QueryClientProvider>);
  personal.setQueryData(TASKS_QUERY_KEY, [taskSummaryFromTask(task)]);
  personal.setQueryData([TASK_RECORD_QUERY_KEY, task.id], task);
  fireEvent.click(screen.getByRole("button", { name: "Complete" }));
  fireEvent.click(await screen.findByRole("button", { name: "thread.lifecycle.accept" }));
  await waitFor(() => expect(personal.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0].status).toBe("done"));
  expect(personal.getQueryData<RelayTask>([TASK_RECORD_QUERY_KEY, task.id])?.status).toBe("done");
  expect(outer.getQueryData<RelayTask[]>(TASKS_QUERY_KEY)?.[0].status).toBe("review");
});

function useTestMutations() { return { cancelRunMutation: useCancelRunMutation(), decideWorkflowMutation: useDecideWorkflowMutation(), updateTaskMutation: useUpdateTaskMutation() }; }

it("invalidates the Task's Workflow projection after stopping a queued run", async () => {
  const { client, result } = setup();
  const thread = { id: "thread", status: "cancelled", events: [], workflowRuns: [{ status: "cancelled" }] } as unknown as RelaySession;
  const key = taskWorkflowSessionQueryKey(thread.id);
  client.setQueryData(key, { ...thread, status: "running" });
  vi.spyOn(api, "cancelRun").mockResolvedValue(thread);
  await act(async () => { await result.current.cancelRunMutation.mutateAsync({ sessionId: thread.id }); });
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  client.clear();
});

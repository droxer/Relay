import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { TaskDrawer } from "../src/components/task-board/TaskDrawer";
import { useBacklogTaskForm } from "../src/hooks/useBacklogTaskForm";
import type { CurrentUser, ProjectListItem, RelayTask } from "../src/types";

const update = vi.fn();
vi.mock("../src/hooks/mutations/useTaskMutations", () => {
return {  useUpdateTaskMutation: () => ({ mutateAsync: update }), useCreateTaskMutation: () => ({}), useDeleteTaskMutation: () => ({}) , useDeleteTasksMutation: () => ({}), useAssignTaskMutation: () => ({}), useStartTaskMutation: () => ({}), useResumeAutomationMutation: () => ({}), useSetTaskPrerequisitesMutation: () => ({}), TASK_UPDATE_MUTATION_KEY: ["task-update"]}; });
vi.mock("../src/api", async original => ({ ...await original<typeof import("../src/api")>(),
  listProjects: vi.fn(async () => ({ projects })),
}));
vi.mock("@/components/ui/Drawer", () => ({ Drawer: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) => <>{children}{footer}</> }));
vi.mock("@/components/ui/DialogProvider", () => ({ useDialogs: () => ({ confirm: vi.fn(async () => true), announce: vi.fn() }) }));
vi.mock("../src/components/assignment/AssignmentField", () => ({ AssignmentField: () => null }));
vi.mock("../src/components/connections/ConnectionGrantField", () => ({ ConnectionGrantField: () => null }));

const user: CurrentUser = { id: "u", userId: "u", username: "owner", role: "user" };
const projects: ProjectListItem[] = ["old", "new"].map(id => ({ id, name: id, enabled: true, members: [],
  ownerUserId: "u", computerId: "node:local", workspaceLayout: "project", workspaceSubpath: id,
  leadAgentId: null, version: 1, createdAt: "2026-12-11", updatedAt: "2026-12-11",
}));
const task: RelayTask = {
  id: "task", title: "Move me", description: "Keep my draft", status: "backlog", priority: "normal",
  isRoutine: false, linkedSessionIds: [], occurrenceIds: [], events: [], activity: [],
  createdAt: "2026-12-11", updatedAt: "2026-12-11", ownerUserId: "u", projectId: "old",
};

beforeEach(() => update.mockReset().mockResolvedValue(task));

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

function Editor({ initial }: { initial: RelayTask }) {
  const editor = useBacklogTaskForm({ currentUser: user, seed: { projectId: initial.projectId, computerId: initial.computerId } });
  const [started, setStarted] = useState(false);
  return <>
    {!started ? <button onClick={() => { editor.editTask(initial); setStarted(true); }}>Edit</button> : null}
    {editor.form ? <TaskDrawer open={editor.open} form={editor.form} formBaseline={editor.formBaseline}
      projectChoice={editor.projectChoice} projects={projects.slice(0, 1)} logicalAgents={[]}
      onChange={next => { if (next.variant === "backlog") editor.setForm(next); }}
      onSubmit={event => void editor.submit(event)} onClose={() => void editor.requestClose()}
      title="Edit task" subtitle="task" saving={editor.saving} /> : null}
  </>;
}

it.each(["project", "computer", "intake"])("edits %s work into another Project with the new scope and cleared assignment", async scope => {
  const initial = { ...task, projectId: scope === "project" ? "old" : undefined,
    computerId: scope === "computer" ? "node:local" : undefined, assignedAgentId: "old-agent", assignedAgent: "codex" as const };
  render(<Editor initial={initial} />, { wrapper });
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await userEvent.click(screen.getByRole("combobox", { name: "project.project" }));
  await userEvent.click(await screen.findByRole("option", { name: "new", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "backlog.save_task" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ taskId: "task", input: expect.objectContaining({
    projectId: "new", assignedAgentId: null, assignedWorkflowId: null, assignedTeamId: null,
  }) }));
  expect(update.mock.lastCall?.[0].input.computerId).toBeUndefined();
});

it("sends a changed project when saving and preserves the draft after failure", async () => {
  const { result } = renderHook(() => useBacklogTaskForm({ currentUser: user, seed: { projectId: "old" } }));
  act(() => result.current.editTask(task));
  expect(result.current.projectChoice).toBe("required");
  act(() => result.current.setForm(current => current && ({ ...current, projectId: "new" })));
  update.mockRejectedValueOnce(new Error("Conflict"));
  await act(async () => { await result.current.submit({ preventDefault() {} }); });
  expect(update.mock.lastCall?.[0].input.projectId).toBe("new");
  expect(result.current.open).toBe(true);
  expect(result.current.form?.projectId).toBe("new");
  expect(result.current.form?.description).toBe("Keep my draft");
  await act(async () => { await result.current.submit({ preventDefault() {} }); });
  expect(result.current.open).toBe(false);
});

it.each([
  { startedAt: "yesterday" }, { linkedSessionIds: ["old-thread"] },
  { sourceRoutineId: "automation" }, { workspaceBinding: { computerId: "local", layout: "task" as const } },
  { executionOwner: { requestId: "run", revision: 1 } },
])("keeps project choice locked for execution evidence %j", evidence => {
  const { result } = renderHook(() => useBacklogTaskForm({ currentUser: user }));
  act(() => result.current.editTask({ ...task, ...evidence }));
  expect(result.current.projectChoice).toBe("locked");
});

it("keeps the GitHub snapshot visible and out of the edit payload", async () => {
  const synced: RelayTask = { ...task, tags: ["bug"], externalSource: {
    provider: "github", number: 7, repository: "octo/relay", url: "https://github.com/octo/relay/issues/7",
    ref: "github:id:123#7", synced: true, labels: ["bug", "original, label"],
  } };
  render(<Editor initial={synced} />, { wrapper });
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByText("project.github_sync.read_only")).toBeTruthy();
  expect(screen.getByText("original, label")).toBeTruthy();
  expect(screen.queryByDisplayValue(task.title)).toBeNull();
  expect(screen.queryByDisplayValue(task.description)).toBeNull();
  await userEvent.click(screen.getByRole("combobox", { name: "project.project" }));
  await userEvent.click(await screen.findByRole("option", { name: "new", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "backlog.save_task" }));
  await waitFor(() => expect(update).toHaveBeenCalled());
  const { input } = update.mock.lastCall![0];
  expect(input.projectId).toBe("new");
  for (const key of ["tags", "title", "description", "externalSource"]) expect(input).not.toHaveProperty(key);
});

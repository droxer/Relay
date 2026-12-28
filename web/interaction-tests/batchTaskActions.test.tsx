import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cloneElement, createElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TaskSelectCheckbox } from "../src/components/task-board/TaskSelection";
import {
  BatchEditMenus,
  BatchDueMenu,
  BatchPriorityMenu,
  BatchRoutineStateButtons,
  BatchStatusMenu,
  BatchTagsPopover,
} from "../src/components/task-board/BatchTaskActions";
import { TaskBatchBar } from "../src/components/task-board/TaskBatchBar";
import { BatchRecovery } from "../src/components/task-board/BatchFailures";
import { IssuesTable } from "../src/components/issues/IssuesTable";
import { TAG_CATALOG_KEY } from "../src/hooks/useTagCatalog";
import type { RelayTaskListItem } from "../src/types";

const batch = vi.hoisted(() => ({
  confirm: vi.fn(), announce: vi.fn(), update: vi.fn(), remove: vi.fn(),
}));
vi.mock("@/components/ui/DialogProvider", () => ({ useDialogs: () => batch }));
vi.mock("../src/hooks/mutations/useTaskMutations", () => ({
  useBatchUpdateTasksMutation: () => ({ mutateAsync: batch.update }),
  useDeleteTasksMutation: () => ({ mutateAsync: batch.remove }),
}));

// Floating popups do not position under jsdom; mirror inlineTaskFields.test.tsx.
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  PopoverTrigger: ({ render }: { render: ReactNode }) => cloneElement(render as React.ReactElement),
  PopoverContent: ({ children }: { children: ReactNode }) => createElement("div", { role: "dialog" }, children),
  PopoverTitle: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/components/ui/calendar", () => ({
  Calendar: ({ onSelect }: { onSelect: (date: Date) => void }) =>
    createElement("button", { type: "button", onClick: () => onSelect(new Date(2026, 9, 20)) }, "pick-oct-20"),
}));

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(TAG_CATALOG_KEY, { tags: [{ name: "frontend", count: 1 }] });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function makeTask(overrides: Partial<RelayTaskListItem> = {}): RelayTaskListItem {
  return {
    id: "task_1",
    title: "Batch test",
    description: "",
    status: "backlog",
    priority: "normal",
    projectId: "proj_1",
    linkedSessionIds: [],
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  } as RelayTaskListItem;
}

it("forwards shiftKey from TaskSelectCheckbox without affecting plain clicks", () => {
  const onCheckedChange = vi.fn();
  render(<TaskSelectCheckbox checked={false} label="Select row" onCheckedChange={onCheckedChange} />);
  const box = screen.getByRole("checkbox", { name: "Select row" });
  fireEvent.click(box);
  expect(onCheckedChange).toHaveBeenLastCalledWith(false);
  fireEvent.click(box, { shiftKey: true });
  expect(onCheckedChange).toHaveBeenLastCalledWith(true);
});

it("offers enable/pause controls based on selected automation states", () => {
  const onSelect = vi.fn();
  const { rerender } = render(
    <BatchRoutineStateButtons
      tasks={[makeTask({ isRoutine: true, routineState: "paused" })]}
      disabled={false}
      onSelect={onSelect}
    />,
  );
  expect(screen.getByRole("button", { name: "routine.batch_enable" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "routine.batch_pause" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "routine.batch_enable" }));
  expect(onSelect).toHaveBeenCalledWith("active");

  rerender(
    <BatchRoutineStateButtons
      tasks={[
        makeTask({ id: "r1", isRoutine: true, routineState: "active" }),
        makeTask({ id: "r2", isRoutine: true, routineState: "paused" }),
      ]}
      disabled={false}
      onSelect={onSelect}
    />,
  );
  expect(screen.getByRole("button", { name: "routine.batch_enable" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "routine.batch_pause" })).toBeTruthy();
});

it("disables BatchStatusMenu when no selected task can transition", () => {
  render(
    <BatchStatusMenu
      tasks={[makeTask({ status: "running" })]}
      disabled={false}
      onSelect={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: "backlog.batch_status" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
});

it("renders BatchPriorityMenu and triggers update retry in BatchRecovery", () => {
  const onRetry = vi.fn();
  const task = makeTask({ id: "t_fail", title: "Retry me" });
  render(
    <>
      <BatchPriorityMenu tasks={[task]} disabled={false} onSelect={vi.fn()} />
      <BatchRecovery
        result={{ failed: [{ id: "t_fail", error: new Error("boom") }], update: { kind: "priority", priority: "high" } }}
        targets={[task]}
        busy={false}
        onRetry={onRetry}
      />
    </>,
  );
  expect(screen.getByRole("button", { name: "backlog.batch_priority" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "issues.retry_update" }));
  expect(onRetry).toHaveBeenCalledWith([task]);
});

it("hides selection checkboxes on read-only rows in IssuesTable", () => {
  const editable = makeTask({ id: "t_edit", title: "Editable task" });
  const archived = makeTask({ id: "t_ro", title: "Archived task" });
  render(
    <IssuesTable
      groups={[{ key: "all", label: "All", tasks: [editable, archived] }]}
      groupBy="none"
      groupTotals={new Map([["all", 2]])}
      sort={null}
      onSort={vi.fn()}
      selectAll={<input type="checkbox" aria-label="all" />}
      selectedIds={new Set()}
      onToggleSelect={vi.fn()}
      contextFor={(task) => ({ ready: true, readOnly: task.id === "t_ro" })}
      onOpenIssue={vi.fn()}
    />,
  );
  const checkboxes = screen.getAllByRole("checkbox");
  // Header select-all + 1 editable row checkbox; archived row has none.
  expect(checkboxes.length).toBe(2);
});

it("adds and removes tags via BatchTagsPopover and disables synced-only selections", () => {
  const onSelect = vi.fn();
  const tasks = [
    makeTask({ id: "t1", tags: ["bug", "ui"] }),
    makeTask({ id: "t2", tags: ["bug"] }),
  ];
  const { unmount } = renderWithQuery(
    <BatchTagsPopover tasks={tasks} suggestions={["backend"]} disabled={false} onSelect={onSelect} />,
  );

  // Partial tag shows count and apply-all button; clicking it adds "ui" to the rest.
  expect(screen.getByText("1/2")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "backlog.batch_tags_apply_all" }));
  expect(onSelect).toHaveBeenLastCalledWith("add", "ui");

  // Remove a tag carried by all selected tasks.
  const removeButtons = screen.getAllByRole("button", { name: "tags.remove" });
  fireEvent.click(removeButtons[0]);
  expect(onSelect).toHaveBeenLastCalledWith("remove", "bug");

  // Submit a new tag from the input.
  fireEvent.change(screen.getByRole("textbox", { name: "backlog.batch_tags_input_label" }), {
    target: { value: "urgent" },
  });
  fireEvent.click(screen.getByRole("button", { name: "backlog.batch_tags_add" }));
  expect(onSelect).toHaveBeenLastCalledWith("add", "urgent");
  unmount();

  const synced = makeTask({
    id: "t_sync",
    tags: ["github"],
    externalSource: { provider: "github", synced: true, ref: "r", repository: "o/r", number: 1, url: "https://github.com/o/r/issues/1" },
  });
  renderWithQuery(<BatchTagsPopover tasks={[synced]} disabled={false} onSelect={onSelect} />);
  const trigger = screen.getByRole("button", { name: "backlog.batch_tags" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
});

it("sets and clears due dates via BatchDueMenu", () => {
  const onSelect = vi.fn();
  render(
    <BatchDueMenu
      tasks={[makeTask({ id: "t1", dueDate: "2026-10-15" }), makeTask({ id: "t2" })]}
      disabled={false}
      onSelect={onSelect}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "backlog.batch_due" }));
  fireEvent.click(screen.getByRole("button", { name: "pick-oct-20" }));
  expect(onSelect).toHaveBeenLastCalledWith("2026-10-20");
  fireEvent.click(screen.getByRole("button", { name: "backlog.inline.clear_due" }));
  expect(onSelect).toHaveBeenLastCalledWith("");
});

it.each([false, true])("offers only the applicable batch controls (automation: %s)", routine => {
  const onUpdate = vi.fn();
  renderWithQuery(
    <BatchEditMenus tasks={[makeTask({ isRoutine: routine, routineState: "active" })]} routine={routine}
      projects={[]} agents={[]} teams={[]} assigneeUserId="u" suggestions={[]} disabled={false} onUpdate={onUpdate} />,
  );
  expect(screen.getByRole("button", { name: "backlog.batch_tags" })).toBeTruthy();
  for (const name of ["backlog.batch_status", "backlog.batch_due"]) {
    expect(Boolean(screen.queryByRole("button", { name }))).toBe(!routine);
  }
  const pause = screen.queryByRole("button", { name: "routine.batch_pause" });
  expect(Boolean(pause)).toBe(routine);
  if (pause) {
    fireEvent.click(pause);
    expect(onUpdate).toHaveBeenCalledWith({ kind: "routineState", routineState: "paused" });
  }
});

beforeEach(() => {
  for (const mock of Object.values(batch)) mock.mockReset();
});

function batchProps(tasks: RelayTaskListItem[]) {
  return {
    count: tasks.length, tasks, projects: [], agents: [], teams: [], suggestions: [],
    assigneeUserId: "user_1", dropFromSelection: vi.fn(), clearSelection: vi.fn(),
  };
}

it("confirms each delete and only retries failures still selected", async () => {
  const props = batchProps([makeTask(), makeTask({ id: "second" })]);
  batch.confirm.mockResolvedValueOnce(false).mockResolvedValue(true);
  batch.remove.mockResolvedValueOnce({ succeeded: ["task_1"], failed: [{ id: "second", error: new Error() }] })
    .mockResolvedValueOnce({ succeeded: ["second"], failed: [] });
  renderWithQuery(<TaskBatchBar {...props} />);
  const remove = screen.getByRole("button", { name: "backlog.delete_selected" });
  fireEvent.click(remove);
  await waitFor(() => expect(batch.confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "backlog.bulk_delete_title", tone: "danger",
  })));
  expect(batch.remove).not.toHaveBeenCalled();
  fireEvent.click(remove);
  fireEvent.click(await screen.findByRole("button", { name: "issues.retry_delete" }));
  await waitFor(() => expect(batch.remove).toHaveBeenLastCalledWith({ taskIds: ["second"] }));
  expect(batch.confirm).toHaveBeenCalledTimes(3);
  expect(props.dropFromSelection).toHaveBeenNthCalledWith(1, ["task_1"]);
  expect(props.dropFromSelection).toHaveBeenNthCalledWith(2, ["second"]);
});

it("replays the failed automation edit without deleting or deselecting records", async () => {
  const props = batchProps(["first", "second"].map(id => makeTask({ id, isRoutine: true, routineState: "paused" })));
  batch.update.mockResolvedValueOnce({ succeeded: ["first"], failed: [{ id: "second", error: new Error() }] })
    .mockResolvedValueOnce({ succeeded: ["second"], failed: [] });
  renderWithQuery(<TaskBatchBar routine {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "routine.batch_enable" }));
  fireEvent.click(await screen.findByRole("button", { name: "issues.retry_update" }));
  expect(batch.update).toHaveBeenLastCalledWith({ updates: [{ taskId: "second", input: { routineState: "active" } }] });
  await waitFor(() => expect(batch.announce).toHaveBeenLastCalledWith({ message: "routine.toast_bulk_enabled", tone: "success" }));
  expect(batch.remove).not.toHaveBeenCalled();
  expect(props.dropFromSelection).not.toHaveBeenCalled();
});

it("blocks mutation and confirmation on a read-only board", () => {
  const props = batchProps([makeTask({ isRoutine: true, routineState: "paused" })]);
  renderWithQuery(<TaskBatchBar routine readOnly {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "routine.batch_enable" }));
  fireEvent.click(screen.getByRole("button", { name: "routine.delete_selected" }));
  expect(batch.confirm).not.toHaveBeenCalled();
  expect(batch.update).not.toHaveBeenCalled();
});

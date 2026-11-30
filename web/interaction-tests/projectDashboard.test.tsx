import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { ProjectDashboard } from "../src/components/ProjectDashboard";
import type { RelayTaskListItem } from "../src/types";

const FLOW_POLICY_KEY = ["task-flow-policy"] as const;

const task = (overrides: Partial<RelayTaskListItem>): RelayTaskListItem => ({
  id: "t",
  title: "Task",
  status: "backlog",
  priority: "normal",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  ...overrides,
} as RelayTaskListItem);

function renderDashboard(tasks: RelayTaskListItem[], client = new QueryClient()) {
  const onOpenRecord = vi.fn();
  const onOpenBoard = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const view = render(
    <ProjectDashboard tasks={tasks} onOpenRecord={onOpenRecord} onOpenBoard={onOpenBoard} />,
    { wrapper },
  );
  return { ...view, client, onOpenRecord, onOpenBoard };
}

it("subscribes to the task flow policy cache without requiring a fetch function", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { client, onOpenBoard } = renderDashboard([task({ id: "a" })]);
  // Project activity never presents a user limit as project capacity.
  expect(screen.queryByText("project.dashboard_user_wip")).toBeNull();

  act(() => {
    client.setQueryData(FLOW_POLICY_KEY, { wipLimit: 5, scope: "user" });
    client.setQueryData(["task-flow-usage"], { userId: "alice", occupied: 5 });
  });

  await waitFor(() => {
    expect(screen.getByText("project.dashboard_user_wip")).toBeTruthy();
  });
  expect(screen.getByText("backlog.metric_active").nextElementSibling?.textContent).toBe("0");
  fireEvent.click(screen.getByRole("button", { name: "project.dashboard_view_project_tasks" }));
  expect(onOpenBoard).toHaveBeenCalledOnce();
  expect(screen.queryByRole("link", { name: "project.dashboard_view_user_tasks" })).toBeNull();
  expect(consoleError).not.toHaveBeenCalledWith(expect.stringContaining("No queryFn was passed"));
  client.clear();
});

it("shows an empty note and the way to the board when the project has no issues", () => {
  const { onOpenBoard } = renderDashboard([]);
  expect(screen.getByText("project.dashboard_empty")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "backlog.metrics" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "project.dashboard_open_board" }));
  expect(onOpenBoard).toHaveBeenCalledOnce();
});

it("emphasizes the blocked count only while something is blocked", () => {
  renderDashboard([task({ id: "a", status: "blocked" })]);
  expect(screen.getByText("backlog.metric_blocked").parentElement?.hasAttribute("data-warning")).toBe(true);
  expect(screen.getByText("backlog.metric_overdue").parentElement?.hasAttribute("data-warning")).toBe(false);
});

it("opens an issue that needs attention from the list", () => {
  const { onOpenRecord } = renderDashboard([
    task({ id: "fine", title: "Fine" }),
    task({ id: "stuck", title: "Stuck issue", status: "blocked" }),
  ]);
  expect(screen.queryByRole("button", { name: /Fine/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Stuck issue/ }));
  expect(onOpenRecord).toHaveBeenCalledWith("stuck");
});

it("skips the attention section when there is nothing to resolve", () => {
  renderDashboard([task({ id: "a" })]);
  expect(screen.queryByRole("heading", { name: "project.dashboard_attention" })).toBeNull();
  expect(screen.getByRole("group", { name: "backlog.metrics" })).toBeTruthy();
});

it("links on to the board only when it holds issues back", () => {
  const blocked = Array.from({ length: 6 }, (_, index) => task({ id: `b${index}`, title: `Blocked ${index}`, status: "blocked" }));
  const { onOpenBoard } = renderDashboard(blocked);
  expect(screen.getByText("project.dashboard_attention_more")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "project.dashboard_open_board" }));
  expect(onOpenBoard).toHaveBeenCalledOnce();
});

it("draws no footer when every issue that needs a look is shown", () => {
  renderDashboard([task({ id: "a", status: "blocked" })]);
  expect(screen.queryByRole("button", { name: "project.dashboard_open_board" })).toBeNull();
});

import { Suspense } from "react";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkRoutePage } from "../src/components/WorkRoutePage";
import type { ProjectListItem } from "../src/types";

const backlogSpy = vi.fn();
const routinesSpy = vi.fn();

vi.mock("../src/components/BacklogPage", () => ({
  BacklogPage: (props: Record<string, unknown>) => {
    backlogSpy(props);
    return <div>Computer task list</div>;
  },
}));
vi.mock("../src/components/RoutinesPage", () => ({
  RoutinesPage: (props: Record<string, unknown>) => {
    routinesSpy(props);
    return <div>Automation list</div>;
  },
}));
vi.mock("../src/components/TasksWorkspace", () => ({ TasksWorkspace: () => <div>Task list</div> }));

it.each([["routine", "Automation list"], ["backlog", "Task list"]] as const)("renders the global %s list without a Computer", async (route, label) => {
  const props = { route, user: { userId: "u" }, projects: [], tasks: [], visibleNodes: [], onOpenThread: vi.fn(), onOpenAgent: vi.fn() } as unknown as Parameters<typeof WorkRoutePage>[0];
  render(<Suspense><WorkRoutePage {...props} /></Suspense>);
  expect(await screen.findByText(label)).toBeTruthy();
});

it.each([
  ["backlog", "Computer task list", backlogSpy],
  ["routine", "Automation list", routinesSpy],
] as const)("passes projects to the Computer %s view", async (route, label, spy) => {
  spy.mockClear();
  const projects = [{ id: "proj_1", name: "Relay" }] as ProjectListItem[];
  const props = {
    route,
    computerId: "comp_1",
    computerLabel: "Laptop",
    user: { userId: "u" },
    projects,
    tasks: [],
    sessions: [],
    runtimeNodes: [],
    visibleNodes: [],
    onOpenThread: vi.fn(),
    onOpenAgent: vi.fn(),
    onOpenTaskRecord: vi.fn(),
    onOpenRoutineRecord: vi.fn(),
  } as unknown as Parameters<typeof WorkRoutePage>[0];
  render(<Suspense><WorkRoutePage {...props} /></Suspense>);
  expect(await screen.findByText(label)).toBeTruthy();
  expect(spy).toHaveBeenCalledWith(expect.objectContaining({ computerId: "comp_1", projects }));
});

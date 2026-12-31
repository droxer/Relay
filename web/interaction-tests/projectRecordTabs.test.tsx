import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TaskRecordPage } from "../src/components/task-record/TaskRecordPage";
import { canonicalBrowserUrl } from "../src/lib/appRoute";
import type { RelayTaskListItem } from "../src/types";

vi.mock("../src/hooks/useProjectLookup", () => ({ useProjectLookup: () => () => undefined }));
vi.mock("../src/hooks/useProjectWorkflows", () => ({ useWorkflowName: () => ({ data: undefined }) }));
vi.mock("../src/hooks/useTeams", () => ({ useTeams: () => ({ teams: [] }) }));
vi.mock("../src/hooks/useInlineTaskEdits", () => ({ useInlineTaskEdits: () => null }));
vi.mock("../src/hooks/useUserAgents", () => ({ useUserAgents: () => ({ agents: [] }) }));
vi.mock("../src/components/task-record/TaskWorkflowTimeline", () => ({ TaskWorkflowTimeline: () => null }));
vi.mock("../src/components/task-record/RecordHistory", () => ({ RecordHistory: () => null }));
vi.mock("../src/components/task-record/RecordResultLine", () => ({ RecordResultLine: () => null }));
vi.mock("../src/components/task-record/RecordArtifacts", () => ({ RecordArtifacts: () => null }));
vi.mock("../src/components/ExecutionRecoveryPanel", () => ({ TaskRecoveryPanel: () => null }));
vi.mock("../src/components/task-record/TaskRecordActions", () => ({ TaskRecordActions: () => null }));
vi.mock("../src/components/task-record/TaskRecordDefinition", () => ({ TaskRecordDefinition: () => null }));

it("changes a project record tab without changing the project tab or closing the record", async () => {
  window.history.replaceState({}, "", "/projects/p?task=t");
  render(<TaskRecordPage
    task={{ id: "t", title: "Task", status: "backlog", priority: "normal", createdAt: "2026-09-01", updatedAt: "2026-09-01" } as RelayTaskListItem}
    currentUser={{ id: "u-1", username: "fei", role: "user", userId: "fei" }}
    runningRoutineIds={new Set()} busyAction={null} presentation="drawer" tabSearchKey="recordTab"
    onOpenThread={vi.fn()} onOpenRun={vi.fn()} onRun={vi.fn()} onCancel={vi.fn()}
    onDone={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()}
  />);
  expect(screen.getByRole("tab", { name: "record.tab_activity" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "record.tab_definition" }));
  await waitFor(() => expect(window.location.search).toBe("?task=t&recordTab=definition"));
  expect(screen.queryByRole("tab", { name: "record.tab_workspace" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "record.tab_artifacts" }));
  await waitFor(() => expect(window.location.search).toBe("?task=t&recordTab=artifacts"));
  fireEvent.click(screen.getByRole("tab", { name: "record.tab_activity" }));
  await waitFor(() => expect(window.location.search).toBe("?task=t"));
});

it("drops drawer tabs when the project record is absent or the tab is invalid", () => {
  expect(canonicalBrowserUrl("/projects/p", "?recordTab=workspace")).toBe("/projects/p");
  expect(canonicalBrowserUrl("/projects/p", "?tab=dashboard&task=t&recordTab=workspace")).toBe("/projects/p");
  expect(canonicalBrowserUrl("/projects/p", "?task=t&recordTab=invalid")).toBe("/projects/p?task=t");
  expect(canonicalBrowserUrl("/projects/p", "?task=t&recordTab=workspace")).toBe("/projects/p?task=t&recordTab=artifacts");
});

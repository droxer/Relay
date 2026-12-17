import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { RelayApiError } from "../src/api";
import { ProjectSettingsPanel } from "../src/components/ProjectSettingsPanel";
import type { ProjectRecord } from "../src/types";

const { update, archive, unarchive, remove, getProject, getProjectGitHubIssueSync, listConnections, confirm } = vi.hoisted(() => ({
  update: vi.fn(), archive: vi.fn(), unarchive: vi.fn(), remove: vi.fn(), getProject: vi.fn(),
  getProjectGitHubIssueSync: vi.fn(), listConnections: vi.fn(), confirm: vi.fn(),
}));
vi.mock("../src/api", async (original) => ({ ...await original<typeof import("../src/api")>(), getProject, getProjectGitHubIssueSync }));
vi.mock("../src/api-client/connections", async (original) => ({ ...await original<typeof import("../src/api-client/connections")>(), listConnections }));
vi.mock("../src/hooks/mutations/useProjectMutations", () => {
return {  useUpdateProjectMutation: () => ({ isPending: false, mutateAsync: update }), useArchiveProjectMutation: () => ({ isPending: false, mutateAsync: archive }), useUnarchiveProjectMutation: () => ({ isPending: false, mutateAsync: unarchive }), useDeleteProjectMutation: () => ({ isPending: false, mutateAsync: remove }) , useCreateProjectMutation: () => ({}), useStartProjectSetupMutation: () => ({}), useApplySetupTasksMutation: () => ({}), useSetProjectBotMutation: () => ({})}; });
vi.mock("../src/hooks/useUnsavedChangesGuard", () => ({ useUnsavedChangesGuard: () => confirm }));
vi.mock("../src/components/ui/DialogProvider", () => ({ useDialogs: () => ({ confirm }) }));

const project = { id: "p", version: 1, name: "Original", computerId: "node:node", members: [], botAgentId: null, enabled: true } as ProjectRecord;
const computer = { label: "Work computer", ownership: "local" as const };
const nameInput = () => screen.getByRole("textbox", { name: "project.name" }) as HTMLInputElement;
const save = () => fireEvent.click(screen.getByRole("button", { name: "project.save" }));
const openSettingsTab = (label: "project.settings_general_tab" | "project.settings_integrations_tab" | "admin.v2.danger_zone") =>
  fireEvent.click(screen.getByRole("tab", { name: label }));

function renderPanel(record: ProjectRecord = project, onDeleted = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ProjectSettingsPanel project={record} computer={computer} onDeleted={onDeleted} />
    </QueryClientProvider>,
  );
  return { ...view, onDeleted, rerenderWith: (next: ProjectRecord) => view.rerender(
    <QueryClientProvider client={client}>
      <ProjectSettingsPanel project={next} computer={computer} onDeleted={onDeleted} />
    </QueryClientProvider>,
  ) };
}

beforeEach(() => {
  window.history.replaceState({}, "", "/projects/p?tab=settings");
  update.mockReset().mockResolvedValue({ project });
  archive.mockReset(); unarchive.mockReset(); remove.mockReset(); getProject.mockReset();
  getProjectGitHubIssueSync.mockReset().mockResolvedValue({ sync: null });
  listConnections.mockReset().mockResolvedValue({ connections: [] });
  confirm.mockReset().mockResolvedValue(true);
});

it("shows the fixed computer and keeps save idle until something changes", () => {
  renderPanel();
  expect(screen.getByText("Work computer")).toBeTruthy();
  expect(screen.getByRole("button", { name: "project.save" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(nameInput(), { target: { value: "Renamed" } });
  expect(screen.getByRole("button", { name: "project.save" }).hasAttribute("disabled")).toBe(false);
});

it("preserves the name draft and its base revision when polling advances the project", async () => {
  const view = renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Unsaved" } });
  view.rerenderWith({ ...project, name: "Concurrent rename", version: 2 });
  expect(nameInput().value).toBe("Unsaved");
  save();
  await waitFor(() => expect(update).toHaveBeenCalledWith({ projectId: "p", input: { name: "Unsaved", expectedVersion: 1 } }));
});

it("adopts a newer project while nothing is being edited", () => {
  const view = renderPanel();
  view.rerenderWith({ ...project, name: "Latest", version: 2 });
  expect(nameInput().value).toBe("Latest");
});

it("keeps the draft on cancel and restores the saved version on confirmed discard", async () => {
  confirm.mockResolvedValueOnce(false);
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Throwaway" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "unsaved.confirm" })); });
  expect(confirm).toHaveBeenCalledOnce();
  expect(nameInput().value).toBe("Throwaway");
  fireEvent.click(screen.getByRole("button", { name: "unsaved.confirm" }));
  await waitFor(() => expect(nameInput().value).toBe("Original"));
});

it("validates an empty name without saving", () => {
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "   " } });
  save();
  expect(screen.getByRole("alert").textContent).toBe("project.name_required");
  expect(update).not.toHaveBeenCalled();
});

it("saves an edited description and leaves an untouched one out of a rename", async () => {
  renderPanel({ ...project, description: "Old brief" });
  const description = screen.getByRole("textbox", { name: /^project\.description/ }) as HTMLTextAreaElement;
  expect(description.value).toBe("Old brief");
  fireEvent.change(nameInput(), { target: { value: "Renamed" } });
  save();
  await waitFor(() => expect(update).toHaveBeenCalledWith({ projectId: "p", input: { name: "Renamed", expectedVersion: 1 } }));
  update.mockClear();
  fireEvent.change(description, { target: { value: "  Ship GA.  " } });
  save();
  await waitFor(() => expect(update).toHaveBeenCalledWith({
    projectId: "p", input: { name: "Original", description: "Ship GA.", expectedVersion: 1 },
  }));
});

it("offers a confirmed retry after a stale rename", async () => {
  update.mockRejectedValueOnce(new RelayApiError("project_version_conflict", 409, "project_version_conflict"));
  getProject.mockResolvedValue({ project: { ...project, name: "Their name", version: 2 } });
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "My name" } });
  save();
  await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
  expect(confirm.mock.calls[0][0].message).toContain("Their name");
  expect(update.mock.calls[1][0].input).toEqual({ name: "My name", expectedVersion: 2 });
});

it.each(["network", "conflict", "closed"])("keeps the draft if conflict recovery fails: %s", async (failure) => {
  const conflict = new RelayApiError("project_version_conflict", 409, "project_version_conflict");
  update.mockRejectedValueOnce(conflict);
  if (failure === "network") getProject.mockRejectedValue(new Error("Network unavailable"));
  else getProject.mockResolvedValue({ project: { ...project, version: 2, enabled: failure !== "closed" } });
  if (failure === "conflict") update.mockRejectedValueOnce(conflict);
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Keep my draft" } });
  save();
  await screen.findByRole("alert");
  expect(update).toHaveBeenCalledTimes(failure === "conflict" ? 2 : 1);
  expect(nameInput().value).toBe("Keep my draft");
});

it("reports an ordinary save error without fetching or retrying", async () => {
  update.mockRejectedValue(new RelayApiError("project_name_taken", 409, "project_name_taken"));
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Taken" } });
  save();
  expect((await screen.findByRole("alert")).textContent).toBe("project_name_taken");
  expect(getProject).not.toHaveBeenCalled();
});

it("archives a project only after confirmation", async () => {
  archive.mockResolvedValue({ project: { ...project, archivedAt: "today", version: 2 } });
  renderPanel();
  openSettingsTab("admin.v2.danger_zone");
  confirm.mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole("button", { name: "project.archive" }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "project.archive" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith({ projectId: "p", expectedVersion: 1 }));
});

it("requires saving or discarding changes before archiving", async () => {
  renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Keep my edits" } });
  openSettingsTab("admin.v2.danger_zone");
  const button = screen.getByRole("button", { name: "project.archive" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(screen.getByText("project.archive_unsaved")).toBeTruthy();
  fireEvent.click(button);
  expect(archive).not.toHaveBeenCalled();
  openSettingsTab("project.settings_general_tab");
  expect(nameInput().value).toBe("Keep my edits");
  fireEvent.click(screen.getByRole("button", { name: "unsaved.confirm" }));
  await waitFor(() => expect(nameInput().value).toBe("Original"));
  openSettingsTab("admin.v2.danger_zone");
  expect((screen.getByRole("button", { name: "project.archive" }) as HTMLButtonElement).disabled).toBe(false);
});

it("preserves a draft if another client archives the project and it is unarchived here", async () => {
  const view = renderPanel();
  fireEvent.change(nameInput(), { target: { value: "Keep my edits" } });
  view.rerenderWith({ ...project, archivedAt: "today", version: 2 });
  unarchive.mockResolvedValue({ project: { ...project, version: 3 } });
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.unarchive" }));
  await waitFor(() => expect(unarchive).toHaveBeenCalled());
  await act(async () => {});
  openSettingsTab("project.settings_general_tab");
  expect(nameInput().value).toBe("Keep my edits");
});

it("locks the details of an archived project but still allows unarchiving and deleting it", () => {
  renderPanel({ ...project, archivedAt: "2026-09-01" });
  expect(screen.getByText("project.settings_archived")).toBeTruthy();
  expect(nameInput().matches(":disabled")).toBe(true);
  openSettingsTab("admin.v2.danger_zone");
  expect(screen.queryByRole("button", { name: "project.archive" })).toBeNull();
  expect(screen.getByRole("button", { name: "project.unarchive" }).hasAttribute("disabled")).toBe(false);
  expect(screen.getByRole("button", { name: "project.delete" }).hasAttribute("disabled")).toBe(false);
});

it("unarchives the current version and reopens the details for editing", async () => {
  const archived = { ...project, archivedAt: "2026-09-01", enabled: false, version: 2 };
  unarchive.mockResolvedValue({ project: { ...project, enabled: true, version: 3 } });
  renderPanel(archived);
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.unarchive" }));
  await waitFor(() => expect(unarchive).toHaveBeenCalledWith({ projectId: "p", expectedVersion: 2 }));
  expect(confirm).not.toHaveBeenCalled();
});

it("does not delete when the user cancels the destructive confirmation", async () => {
  confirm.mockResolvedValue(false);
  renderPanel();
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.delete" }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(confirm.mock.calls[0][0].message).toBe("project.delete_confirm_message");
  expect(remove).not.toHaveBeenCalled();
});

it("deletes the current version and leaves the project after confirmation", async () => {
  remove.mockResolvedValue({ deletedProjectId: "p", workspaceCleanup: "queued" });
  const { onDeleted } = renderPanel({ ...project, version: 3 });
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.delete" }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
  expect(remove).toHaveBeenCalledWith({ projectId: "p", expectedVersion: 3 });
});

it("hands the delete a way to open the thread that blocks it", async () => {
  remove.mockResolvedValue({ deletedProjectId: "p", workspaceCleanup: "queued" });
  const onOpenThread = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProjectSettingsPanel project={project} computer={computer} onDeleted={vi.fn()} onOpenThread={onOpenThread} />
    </QueryClientProvider>,
  );
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.delete" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith({ projectId: "p", expectedVersion: 1, openThread: onOpenThread }));
});

it("stays on settings when deletion fails", async () => {
  remove.mockRejectedValue(new Error("project_execution_active"));
  const { onDeleted } = renderPanel();
  openSettingsTab("admin.v2.danger_zone");
  fireEvent.click(screen.getByRole("button", { name: "project.delete" }));
  await waitFor(() => expect(remove).toHaveBeenCalledOnce());
  expect(onDeleted).not.toHaveBeenCalled();
});

it("leaves agent proposals to the Dashboard", () => {
  const suggestion = { id: "r:0", text: "Pricing lives in content/pricing.json.", threadId: "t", runId: "r" };
  renderPanel({ ...project, botAgentId: "a", contextSuggestions: [suggestion] } as ProjectRecord);
  expect(screen.queryByText(suggestion.text)).toBeNull();
  expect(screen.queryByRole("button", { name: "project.plan_start" })).toBeNull();
});

it("separates general details, integrations, and danger zone into tabs and preserves unsaved edits", async () => {
  renderPanel();
  expect(screen.getByRole("tab", { name: "project.settings_general_tab" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("heading", { name: "project.github_sync.title" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "admin.v2.danger_zone" })).toBeNull();
  expect(getProjectGitHubIssueSync).not.toHaveBeenCalled();

  fireEvent.change(nameInput(), { target: { value: "Unsaved rename" } });
  openSettingsTab("project.settings_integrations_tab");

  expect(await screen.findByRole("heading", { name: "project.github_sync.title" })).toBeTruthy();
  expect(window.location.search).toBe("?tab=settings&section=integrations");
  expect(screen.queryByRole("textbox", { name: "project.name" })).toBeNull();

  openSettingsTab("admin.v2.danger_zone");
  expect(screen.getByRole("heading", { name: "admin.v2.danger_zone" })).toBeTruthy();
  expect(window.location.search).toBe("?tab=settings&section=danger");
  expect(screen.queryByRole("heading", { name: "project.github_sync.title" })).toBeNull();

  openSettingsTab("project.settings_general_tab");
  expect(nameInput().value).toBe("Unsaved rename");
  expect(window.location.search).toBe("?tab=settings");
});

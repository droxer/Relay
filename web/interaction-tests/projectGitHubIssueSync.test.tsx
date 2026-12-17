import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api";
import * as connectionsApi from "../src/api-client/connections";
import { ProjectSettingsPanel } from "../src/components/ProjectSettingsPanel";
import type { ProjectGitHubIssueSync, ProjectRecord, ServiceConnection } from "../src/types";

vi.mock("../src/hooks/mutations/useProjectMutations", () => {
return {  useUpdateProjectMutation: () => ({ isPending: false, mutateAsync: vi.fn() }), useArchiveProjectMutation: () => ({ isPending: false, mutateAsync: vi.fn() }), useUnarchiveProjectMutation: () => ({ isPending: false, mutateAsync: vi.fn() }), useDeleteProjectMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) , useCreateProjectMutation: () => ({}), useStartProjectSetupMutation: () => ({}), useApplySetupTasksMutation: () => ({}), useSetProjectBotMutation: () => ({})}; });
vi.mock("../src/hooks/useUnsavedChangesGuard", () => ({ useUnsavedChangesGuard: () => async () => true }));
vi.mock("../src/components/ui/DialogProvider", () => ({ useDialogs: () => ({ confirm: vi.fn() }) }));

const computer = { label: "Work computer", ownership: "local" as const };

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj-a",
    ownerUserId: "user-1",
    version: 1,
    name: "Alpha",
    computerId: "node:1",
    workspaceLayout: "project",
    workspaceSubpath: "projects/alpha",
    members: [],
    botAgentId: null,
    enabled: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

const defaultConnections: ServiceConnection[] = [
  { id: "conn-1", provider: "github", identity: "octocat", label: "octocat", status: "connected", actions: ["github.list_issues"] },
  { id: "conn-expired", provider: "github", identity: "stale", label: "stale", status: "reconnect_required", actions: ["github.list_issues"] },
  { id: "conn-disconnected", provider: "github", identity: "gone", label: "gone", status: "disconnected", actions: ["github.list_issues"] },
  { id: "conn-gmail", provider: "gmail", identity: "me@example.com", label: "Gmail", status: "connected", actions: ["mail.read"] },
];

function renderSettings(project: ProjectRecord = makeProject()) {
  window.history.replaceState({}, "", `/projects/${encodeURIComponent(project.id)}?tab=settings&section=integrations`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ProjectSettingsPanel project={project} computer={computer} onDeleted={vi.fn()} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    rerenderProject: (next: ProjectRecord) => view.rerender(
      <QueryClientProvider client={client}>
        <ProjectSettingsPanel project={next} computer={computer} onDeleted={vi.fn()} />
      </QueryClientProvider>,
    ),
  };
}

async function selectConnection(label: string) {
  const trigger = await screen.findByRole("combobox", { name: "project.github_sync.connection" });
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole("option", { name: label }));
}

describe("ProjectSettingsPanel GitHub Issues sync", () => {
  let getSync: ReturnType<typeof vi.spyOn>;
  let saveSync: ReturnType<typeof vi.spyOn>;
  let deleteSync: ReturnType<typeof vi.spyOn>;
  let listConnections: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getSync = vi.spyOn(api, "getProjectGitHubIssueSync").mockResolvedValue({ sync: null });
    saveSync = vi.spyOn(api, "saveProjectGitHubIssueSync").mockResolvedValue({ sync: null });
    deleteSync = vi.spyOn(api, "deleteProjectGitHubIssueSync").mockResolvedValue({ sync: null });
    listConnections = vi.spyOn(connectionsApi, "listConnections").mockResolvedValue({ connections: defaultConnections });
  });

  it("shows the linked count and scan progress without any write-back controls", async () => {
    getSync.mockResolvedValueOnce({ sync: {
      connectionId: "conn-1", repository: "octo/relay", status: "active", linked: 37, scannedPages: 5,
      lastSyncAt: null, error: null,
    } });
    renderSettings();
    expect(await screen.findByText("project.github_sync.counts")).toBeTruthy();
    expect(screen.getByText("project.github_sync.pages")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "project.github_sync.retry" })).toBeNull();
  });

  it("renders as an independent section without nested forms and links to connection management", async () => {
    const { container } = renderSettings();
    await screen.findByRole("heading", { name: "project.github_sync.title" });
    expect(container.querySelector("form form")).toBeNull();
    expect(screen.getByText("project.github_sync.description")).toBeTruthy();

    const manageLink = await screen.findByRole("link", { name: "github_import.manage_connections" });
    expect(manageLink.getAttribute("href")).toBe("/connections");

    const trigger = screen.getByRole("combobox", { name: "project.github_sync.connection" });
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(trigger);

    expect(await screen.findByRole("option", { name: "octocat" })).toBeTruthy();
    const expired = await screen.findByRole("option", { name: "stale — github_import.reconnect" });
    expect(expired.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("option", { name: "gone" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Gmail" })).toBeNull();
    expect(screen.queryByRole("option", { name: "github_import.public_only" })).toBeNull();
  });

  it("enables sync via PUT and locks repository switching until disabled", async () => {
    const activeSync: ProjectGitHubIssueSync = {
      connectionId: "conn-1",
      repository: "octo/relay",
      status: "active",
      lastSyncAt: "2026-12-12T10:00:00Z",
      error: null,
    };
    saveSync.mockResolvedValueOnce({ sync: activeSync });

    renderSettings();
    const enableButton = await screen.findByRole("button", { name: "project.github_sync.enable" }) as HTMLButtonElement;
    expect(enableButton.disabled).toBe(true);

    await selectConnection("octocat");
    fireEvent.change(screen.getByPlaceholderText("owner/repository"), { target: { value: "  octo/relay  " } });
    expect(enableButton.disabled).toBe(false);

    fireEvent.click(enableButton);
    await waitFor(() => expect(saveSync).toHaveBeenCalledWith("proj-a", {
      connectionId: "conn-1",
      repository: "octo/relay",
    }));

    expect(await screen.findByText("octo/relay")).toBeTruthy();
    expect(screen.getByText("project.github_sync.status.active")).toBeTruthy();
    expect(screen.getByText("project.github_sync.switch_hint")).toBeTruthy();
    expect(screen.queryByPlaceholderText("owner/repository")).toBeNull();
    expect(screen.queryByRole("button", { name: "project.github_sync.retry" })).toBeNull();
  });

  it("shows paused status with error and retries via PUT with bound connection and repository", async () => {
    const pausedSync: ProjectGitHubIssueSync = {
      connectionId: "conn-1",
      repository: "octo/relay",
      status: "paused",
      lastSyncAt: null,
      error: "github_rate_limited",
    };
    const activeSync: ProjectGitHubIssueSync = {
      ...pausedSync,
      status: "active",
      lastSyncAt: "2026-12-12T12:00:00Z",
      error: null,
    };
    getSync.mockResolvedValueOnce({ sync: pausedSync });
    saveSync.mockResolvedValueOnce({ sync: activeSync });

    renderSettings();
    expect(await screen.findByText("project.github_sync.status.paused")).toBeTruthy();
    expect(screen.getByText("project.github_sync.never_synced")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("github_import.errors.github_rate_limited");

    const retryButton = screen.getByRole("button", { name: "project.github_sync.retry" });
    fireEvent.click(retryButton);

    await waitFor(() => expect(saveSync).toHaveBeenCalledWith("proj-a", {
      connectionId: "conn-1",
      repository: "octo/relay",
    }));
    expect(await screen.findByText("project.github_sync.status.active")).toBeTruthy();
  });

  it("blocks retry and points to connection management when the bound connection requires reconnecting", async () => {
    getSync.mockResolvedValueOnce({
      sync: {
        connectionId: "conn-expired",
        repository: "octo/relay",
        status: "paused",
        lastSyncAt: null,
        error: "Authorization expired",
      },
    });

    renderSettings();
    const retryButton = await screen.findByRole("button", { name: "project.github_sync.retry" }) as HTMLButtonElement;
    await waitFor(() => expect(retryButton.disabled).toBe(true));
    expect(screen.getByText("project.github_sync.reconnect_required")).toBeTruthy();
    expect(screen.getByText("Authorization expired")).toBeTruthy();
    expect(screen.getByRole("link", { name: "github_import.manage_connections" }).getAttribute("href")).toBe("/connections");
  });

  it("disables sync via DELETE and reopens the form to configure another repository", async () => {
    getSync.mockResolvedValueOnce({
      sync: {
        connectionId: "conn-1",
        repository: "octo/old-repo",
        status: "retrying",
        lastSyncAt: "2026-12-12T08:00:00Z",
        error: "Temporary failure",
      },
    });
    deleteSync.mockResolvedValueOnce({ sync: null });

    renderSettings();
    expect(await screen.findByText("project.github_sync.status.retrying")).toBeTruthy();
    expect(screen.getByText("octo/old-repo")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "project.github_sync.disable" }));
    await waitFor(() => expect(deleteSync).toHaveBeenCalledWith("proj-a"));

    expect(await screen.findByPlaceholderText("owner/repository")).toBeTruthy();
    expect(screen.getByText("project.github_sync.status.disabled")).toBeTruthy();
  });

  it("does not allow enabling or retrying sync on an archived project", async () => {
    renderSettings(makeProject({ archivedAt: "2026-11-01T00:00:00Z", enabled: false }));
    const repoInput = await screen.findByPlaceholderText("owner/repository") as HTMLInputElement;
    const enableButton = screen.getByRole("button", { name: "project.github_sync.enable" }) as HTMLButtonElement;
    expect(screen.getByText("project.github_sync.archived_hint")).toBeTruthy();
    expect(repoInput.disabled).toBe(true);
    expect(enableButton.disabled).toBe(true);
    expect(saveSync).not.toHaveBeenCalled();
  });

  it("isolates sync state and drafts per project when switching projects", async () => {
    getSync.mockImplementation(async (projectId: string) => {
      if (projectId === "proj-b") {
        return {
          sync: {
            connectionId: "conn-1",
            repository: "octo/beta",
            status: "active",
            lastSyncAt: null,
            error: null,
          },
        };
      }
      return { sync: null };
    });

    const view = renderSettings(makeProject({ id: "proj-a", name: "Alpha" }));
    const repoInput = await screen.findByPlaceholderText("owner/repository") as HTMLInputElement;
    fireEvent.change(repoInput, { target: { value: "octo/draft-alpha" } });
    expect(repoInput.value).toBe("octo/draft-alpha");

    view.rerenderProject(makeProject({ id: "proj-b", name: "Beta" }));
    expect(await screen.findByText("octo/beta")).toBeTruthy();
    expect(screen.queryByDisplayValue("octo/draft-alpha")).toBeNull();

    view.rerenderProject(makeProject({ id: "proj-a", name: "Alpha" }));
    const freshInput = await screen.findByPlaceholderText("owner/repository") as HTMLInputElement;
    expect(freshInput.value).toBe("");
    expect(listConnections).toHaveBeenCalled();
  });

  it("shows empty-connection guidance when the user has no connected GitHub accounts", async () => {
    listConnections.mockResolvedValueOnce({ connections: [] });
    renderSettings();
    expect(await screen.findByText("project.github_sync.no_connections")).toBeTruthy();
    const enableButton = screen.getByRole("button", { name: "project.github_sync.enable" }) as HTMLButtonElement;
    expect(enableButton.disabled).toBe(true);
  });
});

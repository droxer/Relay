import dashboardStyles from "../src/components/ProjectDashboard.module.css";
import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectWorkspacePage } from "../src/components/ProjectWorkspacePage";
import { MobileTopbarSlotContext, PHONE_QUERY } from "../src/components/MobileTopbarSlot";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { removeCachedProjectDiscussion, usePrefetchProjectDiscussions } from "../src/hooks/useProjectDiscussions";
import type { CurrentUser, ProjectRecord, RelayTaskListItem, SessionSummary, UserAgent } from "../src/types";

const automations = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }));
vi.mock("../src/components/RoutinesPage", () => ({ RoutinesPage: (props: Record<string, unknown>) => { automations.props = props; return <div data-testid="project-automations" />; } }));

const board = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }));
vi.mock("../src/components/BacklogPage", () => ({
  BacklogPage: (props: Record<string, unknown>) => {
    board.props = props;
    return <div data-testid="backlog-board" />;
  },
}));
vi.mock("../src/components/ProjectWorkspaceFiles", () => ({ ProjectWorkspaceFiles: () => null }));
vi.mock("../src/components/ProjectMemberEditor", () => ({ ProjectMemberEditor: () => null }));

const user: CurrentUser = { id: "u-1", username: "fei", role: "user", userId: "fei" };
const project = (overrides: Partial<ProjectRecord> = {}): ProjectRecord => ({
  id: "p", ownerUserId: "fei", name: "Launch", computerId: "device:fei:m", workspaceLayout: "project",
  workspaceSubpath: "projects/p", botAgentId: null, members: [], enabled: true, version: 1,
  createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", ...overrides,
});
const task = (id: string, projectId: string | undefined, deletedAt?: string) =>
  ({ id, title: id, projectId, deletedAt, status: "backlog" }) as unknown as RelayTaskListItem;

function renderPage(record: ProjectRecord, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const actions = {
    onOpenThread: vi.fn(), onNewThread: vi.fn(), onRenameThread: vi.fn(), onCloseThread: vi.fn(),
    onDeleteDiscussions: vi.fn().mockResolvedValue([]),
  };
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ProjectWorkspacePage
          project={record} agents={[]} currentUser={user} computers={[]}
          tasks={[
            task("mine", "p"), task("other", "q"), task("gone", "p", "2026-09-02"),
            { ...task("run", "p"), sourceRoutineId: "auto" },
          ]}
          {...actions}
          onDeleted={vi.fn()} onBack={vi.fn()}
        />
      </DialogProvider>
    </QueryClientProvider>,
  );
  return actions;
}

beforeEach(() => {
  board.props = null;
  automations.props = null;
  window.history.replaceState({}, "", "/projects/p");
});

it("opens on the Dashboard, listed first", () => {
  renderPage(project());
  const tabs = screen.getAllByRole("tab");
  expect(document.querySelector(".project-workspace-page .page-header-subtitle")).toBeNull();
  expect(tabs[0].closest("[data-strip]")).not.toBeNull();
  expect(tabs[0].textContent).toBe("project.dashboard_tab");
  expect(screen.getByRole("tab", { name: "project.dashboard_tab", selected: true })).toBeTruthy();
  expect(document.querySelector(`.${dashboardStyles.dashboard}`)).not.toBeNull();
});

it("offers no second way to the board when nothing needs attention", () => {
  // The Tasks tab sits one row above the dashboard; the card links on only
  // when it held some issues back (projectDashboard.test.tsx).
  renderPage(project());
  expect(screen.queryByRole("button", { name: /project\.dashboard_open_board/ })).toBeNull();
  expect(screen.getByRole("tab", { name: "project.tasks_tab" })).toBeTruthy();
});

function discussion(id: string, title: string, activity?: SessionSummary["taskActivity"]): SessionSummary {
  const stamp = "2026-09-01T00:00:00Z";
  return {
    id, title, taskGoal: title, projectId: "p", ownerUserId: "fei", status: "completed", phase: "done",
    workspacePath: "/workspace", artifactCount: 0, runCount: 2, eventCount: 3,
    createdAt: stamp, updatedAt: stamp,
    taskActivity: activity ?? { awaitsHuman: false, origin: null },
  };
}

it("requests chats on every Project Discussions page and preserves rows when pagination fails", async () => {
  const head = discussion("first", "Release planning");
  const older = discussion("older", "Older rollout", {
    awaitsHuman: true,
    origin: null,
  });
  const requests: URL[] = [];
  let moreFails = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const url = new URL(String(input), window.location.origin);
    if (!url.pathname.endsWith("/threads")) return Response.json({});
    requests.push(url);
    if (url.searchParams.has("q")) return Response.json({ sessions: [], nextCursor: null });
    if (url.searchParams.get("cursor") === "older") {
      if (moreFails) return Response.json({ detail: "Unavailable" }, { status: 503 });
      return Response.json({ sessions: [older], nextCursor: null });
    }
    return Response.json({ sessions: [head], nextCursor: "older" });
  });
  const actions = renderPage(project());
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "project.discussions_tab" }));
  expect(await screen.findByRole("button", { name: /Release planning/ })).toBeTruthy();
  expect(Object.fromEntries(requests[0].searchParams)).toMatchObject({ projectId: "p", view: "summary", include: "activity", kind: "chats" });
  expect(screen.queryByRole("button", { name: "thread.kind_filter_chats" })).toBeNull();
  expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: "project.discussions_recent" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "project.discussions_new" }));
  expect(actions.onNewThread).toHaveBeenCalledWith("p");

  const loadMore = screen.getByRole("button", { name: "project.discussions_load_more" });
  fireEvent.click(loadMore);
  expect((await screen.findByRole("alert")).textContent).toContain("project.discussions_load_older_failed");
  expect(screen.getByRole("button", { name: /Release planning/ })).toBeTruthy();
  moreFails = false;
  fireEvent.click(loadMore);
  const row = await screen.findByRole("button", { name: /Older rollout/ });
  expect(screen.getByRole("list", { name: "thread.group_needs_you" }).contains(row)).toBe(true);
  expect(screen.getByRole("heading", { name: "project.discussions_recent" })).toBeTruthy();
  fireEvent.click(row);
  expect(actions.onOpenThread).toHaveBeenCalledWith("older");
  const rowElement = row.closest("li");
  expect(rowElement?.querySelector("button button")).toBeNull();
  fireEvent.click(within(rowElement!).getByRole("button", { name: "thread.more_actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "thread.rename" }));
  expect(actions.onRenameThread).toHaveBeenCalledWith(expect.objectContaining({ id: "older" }));
  fireEvent.click(within(rowElement!).getByRole("button", { name: "thread.more_actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "thread.delete" }));
  expect(actions.onCloseThread).toHaveBeenCalledWith("older", "Older rollout");

  fireEvent.change(screen.getByRole("searchbox", { name: "project.discussions_search" }), { target: { value: "launch" } });
  await waitFor(() => expect(requests.at(-1)?.searchParams.get("q")).toBe("launch"));
  expect(window.location.search).toBe("?tab=discussions&q=launch");
  expect(requests.every(url => url.searchParams.get("kind") === "chats")).toBe(true);
  expect(await screen.findByText("project.discussions_no_matches")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "project.discussions_new" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "backlog.clear_filters" }));
  expect(window.location.search).toBe("?tab=discussions");
});

it("pins and unpins a discussion from its row menu", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  let pinned = false;
  const newer = discussion("new", "New discussion");
  const older = { ...discussion("old", "Old discussion"), updatedAt: "2026-08-01T00:00:00Z" };
  const writes: boolean[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname.endsWith("/threads/old/discussion-pin")) {
      expect(options?.method).toBe("PUT");
      pinned = JSON.parse(String(options?.body)).pinned;
      writes.push(pinned);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/threads")) {
      return Response.json({ sessions: [newer, { ...older, discussionPinned: pinned }] });
    }
    return Response.json({});
  });
  renderPage(project());

  const row = (await screen.findByRole("button", { name: /Old discussion/ })).closest("li")!;
  fireEvent.click(within(row).getByRole("button", { name: "thread.more_actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "project.discussions_pin" }));
  const pins = await screen.findByRole("list", { name: "project.discussions_pinned" });
  expect(within(pins).getByRole("button", { name: /Old discussion/ })).toBeTruthy();
  expect(screen.getAllByRole("list")[0]).toBe(pins);

  fireEvent.click(within(pins).getByRole("button", { name: "thread.more_actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "project.discussions_unpin" }));
  await waitFor(() => expect(screen.queryByRole("list", { name: "project.discussions_pinned" })).toBeNull());
  expect(writes).toEqual([true, false]);
});

it("keeps running discussions out of selection and explains disabled deletion", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    sessions: [{ ...discussion("live", "Running discussion"), status: "running" }],
  }));
  renderPage(project());
  fireEvent.click(await screen.findByRole("button", { name: "thread.more_actions" }));
  const blocked = await screen.findByRole("menuitem", { name: "thread.delete_blocked" });
  expect(blocked.getAttribute("aria-disabled")).toBe("true");
  expect(screen.queryByRole("checkbox", { name: "project.discussions_select_row" })).toBeNull();
});

it("hides creation and selection for a read-only project", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    sessions: [discussion("old", "Archived discussion")],
  }));
  renderPage(project({ archivedAt: "2026-09-01" }));
  expect(await screen.findByRole("button", { name: /Archived discussion/ })).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: "project.discussions_select_row" })).toBeNull();
  expect(screen.queryByRole("button", { name: "project.discussions_new" })).toBeNull();
});

it("selects only deletable discussions and keeps failed rows selected for retry", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const pending = { ...discussion("pending", "Pending deletion"), deletionRequestedAt: "2026-09-02T00:00:00Z" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    sessions: [discussion("first", "First"), discussion("second", "Second"), pending],
  }));
  const actions = renderPage(project());
  actions.onDeleteDiscussions.mockResolvedValueOnce(["first"]);
  fireEvent.click((await screen.findAllByRole("checkbox", { name: "project.discussions_select_row" }))[0]);
  fireEvent.click(screen.getByRole("checkbox", { name: "project.discussions_select_all" }));
  const rows = screen.getAllByRole("checkbox", { name: "project.discussions_select_row" });
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.getAttribute("aria-checked") === "true")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "project.discussions_delete_selected" }));
  await waitFor(() => expect(rows[0].getAttribute("aria-checked")).toBe("false"));
  expect(rows[1].getAttribute("aria-checked")).toBe("true");
  expect(actions.onDeleteDiscussions).toHaveBeenCalledWith(["first", "second"]);
});

it("refreshes only the first Discussions page and keeps loaded history when a row moves up", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const cursors: (string | null)[] = [];
  const first = discussion("first", "Original head");
  const older = { ...discussion("older", "Older discussion"), updatedAt: "2026-08-01T00:00:00Z" };
  let refreshed = false;
  let waitingForHead: Promise<Response> | undefined;
  const updatedHead = () => Response.json({
    sessions: [{ ...older, title: "Updated discussion", updatedAt: "2026-09-02T00:00:00Z" }], nextCursor: "new-head",
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const url = new URL(String(input), window.location.origin);
    if (!url.pathname.endsWith("/threads")) return Response.json({});
    const cursor = url.searchParams.get("cursor");
    cursors.push(cursor);
    if (cursor === "history-1") return Response.json({ sessions: [older], nextCursor: "history-2" });
    if (cursor === "history-2") return Response.json({ sessions: [discussion("oldest", "Oldest discussion")], nextCursor: null });
    if (refreshed) return waitingForHead ?? updatedHead();
    return Response.json({ sessions: [first], nextCursor: "history-1" });
  });
  renderPage(project(), client);
  fireEvent.click(await screen.findByRole("button", { name: "project.discussions_load_more" }));
  expect(await screen.findByRole("button", { name: /Older discussion/ })).toBeTruthy();
  refreshed = true;
  await client.invalidateQueries({ queryKey: ["project-discussions", "p"] });
  expect(await screen.findByRole("button", { name: /Updated discussion/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Original head/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Older discussion/ })).toBeNull();
  expect(cursors).toEqual([null, "history-1", null]);
  let respondToHead!: (response: Response) => void;
  waitingForHead = new Promise(resolve => { respondToHead = resolve; });
  const refreshing = client.invalidateQueries({ queryKey: ["project-discussions", "p"] });
  await waitFor(() => expect(cursors).toHaveLength(4));
  fireEvent.click(screen.getByRole("button", { name: "project.discussions_load_more" }));
  expect(await screen.findByRole("button", { name: /Oldest discussion/ })).toBeTruthy();
  expect(cursors.at(-1)).toBe("history-2");
  respondToHead(updatedHead());
  await refreshing;
  removeCachedProjectDiscussion(client, "oldest", "p");
  await waitFor(() => expect(screen.queryByRole("button", { name: /Oldest discussion/ })).toBeNull());
  expect(screen.getByRole("button", { name: /Original head/ })).toBeTruthy();
});

it("shares the filtered Discussions request started before the Project page mounts", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions&q=rollout");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let respond!: (response: Response) => void;
  const waiting = new Promise<Response>(resolve => { respond = resolve; });
  const requests: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const url = new URL(String(input), window.location.origin);
    if (!url.pathname.endsWith("/threads")) return Response.json({});
    requests.push(url);
    return waiting;
  });
  renderHook(() => usePrefetchProjectDiscussions("p", "rollout"), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].searchParams.get("q")).toBe("rollout");
  renderPage(project(), client);
  respond(Response.json({ sessions: [discussion("rollout", "Rollout planning")], nextCursor: null }));
  expect(await screen.findByRole("button", { name: /Rollout planning/ })).toBeTruthy();
  expect(requests).toHaveLength(1);
});

it("shows a single creation action and no search box when the Project has no chats", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const taskRun = discussion("task-run", "A task run", {
    awaitsHuman: true,
    origin: { kind: "backlog", taskId: "t", title: "Rollout", ref: "#8", status: "review" },
  });
  const automationRun = discussion("automation-run", "An automation run", {
    awaitsHuman: false,
    origin: { kind: "routine", taskId: "r", title: "Daily report", ref: "#9", status: "done" },
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    sessions: [taskRun, automationRun], nextCursor: null,
  }));
  const actions = renderPage(project());
  expect(await screen.findByText("project.discussions_empty")).toBeTruthy();
  expect(screen.queryByRole("searchbox", { name: "project.discussions_search" })).toBeNull();
  expect(screen.queryByRole("button", { name: /A task run|An automation run/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "project.discussions_new" }));
  expect(actions.onNewThread).toHaveBeenCalledWith("p");
});

it("keeps archived discussions readable with no creation action", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    sessions: [discussion("past", "Archived planning")], nextCursor: null,
  }));
  const actions = renderPage(project({ archivedAt: "2026-09-01" }));
  fireEvent.click(await screen.findByRole("button", { name: /Archived planning/ }));
  expect(actions.onOpenThread).toHaveBeenCalledWith("past");
  expect(screen.queryByRole("button", { name: "project.discussions_new" })).toBeNull();
});

it("has no General tab; a retired ?tab=general link lands on the Dashboard", () => {
  window.history.replaceState({}, "", "/projects/p?tab=general");
  renderPage(project());
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent?.replace(/\d+$/u, ""))).toEqual([
    "project.dashboard_tab", "project.tasks_tab", "project.discussions_tab", "routine.title", "workspace.tab_workspace", "project.members_tab", "project.settings_tab",
  ]);
  expect(screen.getByRole("tab", { name: "project.dashboard_tab", selected: true })).toBeTruthy();
});

it("shows the crew's cards and the add action on Members", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=members");
  renderPage(project({
    members: [{ agentId: "a1", role: "planner", responsibilities: "Planner charter", instructions: "Plans the release", enabled: true }],
  } as Partial<ProjectRecord>));
  expect(await screen.findByText("Plans the release")).toBeTruthy();
  expect(screen.queryByText("Planner charter")).toBeNull();
  expect(screen.getByRole("button", { name: /project\.member_add/ })).toBeTruthy();
});

it("carries the project's fixed facts on Settings beside the editable brief", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=settings");
  renderPage(project({ description: "Ship the GA release." }));
  expect((await screen.findByRole("textbox", { name: /^project\.description/ }) as HTMLTextAreaElement).value).toBe("Ship the GA release.");
  expect(screen.getByText("project.shared_workspace")).toBeTruthy();
  expect(screen.getByText("projects/p")).toBeTruthy();
});

it("hides member management on a closed project's Members tab", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=members");
  renderPage(project({
    enabled: false,
    members: [{ agentId: "a1", role: "planner", responsibilities: "Plans", enabled: true }],
  } as Partial<ProjectRecord>));
  await screen.findByRole("heading", { name: /project\.members/ });
  expect(screen.queryByRole("button", { name: /project\.member_add/ })).toBeNull();
});

it("renders the backlog board on Tasks, scoped to this project's live tasks, without automation runs", async () => {
  renderPage(project());
  fireEvent.click(screen.getByRole("tab", { name: "project.tasks_tab" }));
  await waitFor(() => expect(screen.getByTestId("backlog-board")).toBeTruthy());
  expect(screen.getByRole("tab", { name: "project.tasks_tab", selected: true }).textContent).toBe("project.tasks_tab1");
  expect(board.props).toMatchObject({ projectId: "p", readOnly: false });
  expect((board.props?.tasks as RelayTaskListItem[]).map((item) => item.id)).toEqual(["mine"]);
});

it("opens a task record over the project instead of leaving for the backlog", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=tasks");
  renderPage(project());
  await screen.findByTestId("backlog-board");
  const onOpenRecord = () => board.props?.onOpenRecord as (id: string | null) => void;
  onOpenRecord()("mine");
  await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/projects/p?task=mine"));
  // An open task implies Tasks even though the URL does not restate it.
  expect(screen.getByRole("tab", { name: "project.tasks_tab", selected: true })).toBeTruthy();
  // Closing the record returns to the board, not to the default tab.
  onOpenRecord()(null);
  await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/projects/p?tab=tasks"));
  expect(screen.getByRole("tab", { name: "project.tasks_tab", selected: true })).toBeTruthy();
});

it("leaves an open task behind when the reader switches to Members", async () => {
  window.history.replaceState({}, "", "/projects/p?task=mine");
  renderPage(project());
  fireEvent.click(screen.getByRole("tab", { name: "project.members_tab" }));
  await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/projects/p?tab=members"));
  expect(screen.getByRole("tab", { name: "project.members_tab", selected: true })).toBeTruthy();
});

it("hands a closed project's board over read-only", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=tasks");
  renderPage(project({ enabled: false }));
  await screen.findByTestId("backlog-board");
  expect(board.props).toMatchObject({ readOnly: true });
});

it("offers project-scoped automations, with their runs, directly inside a project", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=automations");
  renderPage(project());
  expect(screen.getByRole("tab", { name: "routine.title", selected: true })).toBeTruthy();
  expect(await screen.findByTestId("project-automations")).toBeTruthy();
  expect(automations.props).toMatchObject({ projectId: "p", readOnly: false });
  expect((automations.props?.tasks as RelayTaskListItem[]).map((item) => item.id)).toEqual(["mine", "run"]);
});

it("keeps a closed project's automations read-only", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=automations");
  renderPage(project({ archivedAt: "2026-10-01" }));
  await screen.findByTestId("project-automations");
  expect(automations.props).toMatchObject({ projectId: "p", readOnly: true });
});

it("opens automations and their runs without leaving the project", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=automations&q=weekly");
  renderPage(project());
  await screen.findByTestId("project-automations");
  const open = () => automations.props?.onOpenRecord as (id: string | null, runId?: string | null) => void;
  open()("auto");
  await waitFor(() => expect(automations.props).toMatchObject({ recordTaskId: "auto" }));
  expect(window.location.pathname).toBe("/projects/p");
  expect(new URLSearchParams(window.location.search).get("q")).toBe("weekly");
  open()("auto", "run");
  await waitFor(() => expect(automations.props).toMatchObject({ recordTaskId: "auto", recordRunId: "run" }));
  open()(null);
  await waitFor(() => expect(new URLSearchParams(window.location.search).has("automation")).toBe(false));
  expect(screen.getByRole("tab", { name: "routine.title", selected: true })).toBeTruthy();
});

it("moves the Discussions create action into the mobile top bar as the shared bare plus", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes(PHONE_QUERY),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  try {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      sessions: [discussion("first", "Release planning")],
      nextCursor: null,
    }));
    const onNewThread = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const leadAgent: UserAgent = {
      id: "lead-1", displayName: "Lead", executorKind: "codex",
      skillPolicy: {}, toolPolicy: {}, modelPolicy: {},
      enabled: true, version: 1, availability: "ready", placements: [],
      createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z",
    };
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <DialogProvider>
          <MobileTopbarSlotContext.Provider value={{ actions: slot, lead: null, title: null }}>
            <ProjectWorkspacePage
              project={project()} agents={[]} currentUser={user} computers={[]} tasks={[]}
              onOpenThread={vi.fn()} onNewThread={onNewThread} onRenameThread={vi.fn()}
              onCloseThread={vi.fn()} onDeleteDiscussions={vi.fn().mockResolvedValue([])}
              onDeleted={vi.fn()} onBack={vi.fn()}
            />
          </MobileTopbarSlotContext.Provider>
        </DialogProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("button", { name: /Release planning/ })).toBeTruthy();
    const toolbar = document.querySelector<HTMLElement>(".project-discussions-toolbar");
    if (!toolbar) throw new Error("Discussion toolbar missing");
    expect(within(toolbar).queryByRole("button", { name: "project.discussions_new" })).toBeNull();
    const topbarPlus = within(slot).getByRole("button", { name: "project.discussions_new" });
    expect(topbarPlus.className).toContain("page-header-icon-action--primary");
    expect(topbarPlus.dataset.variant).toBe("ghost");
    fireEvent.click(topbarPlus);
    expect(onNewThread).toHaveBeenCalledWith("p");

    // Entering selection mode hides the topbar create action and row menu; cancelling restores them.
    expect(within(toolbar).queryByRole("button", { name: "project.discussions_select" })).toBeNull();
    expect(screen.getByRole("button", { name: "thread.more_actions" })).toBeTruthy();
    fireEvent.contextMenu(document.querySelector(".discussion-row-main")!);
    fireEvent.click(await screen.findByRole("button", { name: "project.discussions_select" }));
    expect(screen.queryByRole("button", { name: "thread.more_actions" })).toBeNull();
    expect(within(slot).queryByRole("button", { name: "project.discussions_new" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "backlog.clear_selection" }));
    expect(within(slot).getByRole("button", { name: "project.discussions_new" })).toBeTruthy();

    // With a lead, the topbar plus folds New discussion and lead topics into one menu.
    rerender(
      <QueryClientProvider client={client}>
        <DialogProvider>
          <MobileTopbarSlotContext.Provider value={{ actions: slot, lead: null, title: null }}>
            <ProjectWorkspacePage
              project={project({
                botAgentId: "lead-1",
                members: [{ agentId: "lead-1", role: "lead", responsibilities: "Lead", enabled: true }],
              })}
              agents={[leadAgent]}
              currentUser={user} computers={[]} tasks={[]}
              onOpenThread={vi.fn()} onNewThread={onNewThread} onRenameThread={vi.fn()}
              onCloseThread={vi.fn()} onDeleteDiscussions={vi.fn().mockResolvedValue([])}
              onDeleted={vi.fn()} onBack={vi.fn()}
            />
          </MobileTopbarSlotContext.Provider>
        </DialogProvider>
      </QueryClientProvider>,
    );
    const menuTrigger = within(slot).getByRole("button", { name: "project.discussions_new" });
    expect(menuTrigger.className).toContain("page-header-icon-action--primary");
    fireEvent.click(menuTrigger);
    const newItem = await screen.findByRole("menuitem", { name: "project.discussions_new" });
    expect(screen.getByRole("menuitem", { name: "project.discussions_with_lead" })).toBeTruthy();
    fireEvent.click(newItem);
    expect(onNewThread).toHaveBeenCalledTimes(2);

    const leadResponse = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => leadResponse.promise);
    fireEvent.click(menuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "project.discussions_with_lead" }));
    await waitFor(() => expect(client.isMutating()).toBe(1));
    fireEvent.click(menuTrigger);
    const createWhilePending = await screen.findByRole("menuitem", { name: "project.discussions_new" });
    expect(createWhilePending.getAttribute("aria-disabled")).not.toBe("true");
    for (const item of screen.getAllByRole("menuitem")) {
      if (item !== createWhilePending) expect(item.getAttribute("aria-disabled")).toBe("true");
    }
    fireEvent.click(createWhilePending);
    expect(onNewThread).toHaveBeenCalledTimes(3);

    leadResponse.resolve(Response.json({ detail: "Unavailable" }, { status: 503 }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    fireEvent.click(menuTrigger);
    const retryLead = await screen.findByRole("menuitem", { name: "project.discussions_with_lead" });
    expect(retryLead.getAttribute("aria-disabled")).not.toBe("true");
  } finally {
    slot.remove();
    window.matchMedia = originalMatchMedia;
  }
});

it("creates a private bot from the dashboard without opening Collaboration", async () => {
  const record = project();
  const writes: unknown[] = [];
  const node = { id: "node", userId: "fei", workspaceId: "m", online: true, status: "ready", agents: { codex: "ready" } };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    if (String(url).endsWith("/projects/p/manager")) {
      if (options?.method === "PUT") writes.push(JSON.parse(String(options.body)));
      return Response.json({
        project: writes.length ? { ...record, version: 2, botAgentId: "a", botName: "Atlas" } : record,
        manager: { candidates: [] }, proposals: [],
      });
    }
    return Response.json({ projects: [record], nodes: [node] });
  });
  renderPage(record);
  fireEvent.click(screen.getByRole("button", { name: "project_manager.assign_role" }));
  const name = await screen.findByRole("textbox", { name: /project_manager.bot_name/ });
  expect(screen.getByText("project_manager.bot_hint")).toBeTruthy();
  await waitFor(() => expect(name.hasAttribute("disabled")).toBe(false));
  fireEvent.change(name, { target: { value: "Atlas" } });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "project.member_save" });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(writes).toMatchObject([{
    agent: { computerId: "device:fei:m", displayName: "Atlas", executorKind: "codex", defaultRole: "planner" },
    expectedVersion: 1,
  }]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("tab", { name: "project.dashboard_tab", selected: true })).toBeTruthy();
});

it("displays participant agents for each discussion in the project discussion list", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const makeAgent = (id: string, displayName: string, profileImageUrl?: string): UserAgent => ({
    id, displayName, profileImageUrl,
  } as unknown as UserAgent);
  const lead = makeAgent("lead", "Atlas", "/profile-images/atlas.png");
  const roster = [
    makeAgent("ada", "Ada", "/profile-images/ada.png"),
    makeAgent("grace", "Grace"),
    makeAgent("linus", "Linus"),
    makeAgent("margaret", "Margaret"),
  ];
  const pair: SessionSummary = {
    ...discussion("pair", "Architecture review"),
    participantAgentIds: ["lead", "ada"],
  };
  const group: SessionSummary = {
    ...discussion("group", "Launch readiness"),
    participantAgentIds: ["lead", "ada", "grace", "linus", "margaret"],
  };
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ sessions: [pair, group], nextCursor: null }));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ProjectWorkspacePage
          project={project({ botAgentId: lead.id, botAgent: lead })}
          agents={roster}
          currentUser={user}
          computers={[]}
          tasks={[]}
          onOpenThread={vi.fn()}
          onNewThread={vi.fn()}
          onRenameThread={vi.fn()}
          onCloseThread={vi.fn()}
          onDeleteDiscussions={vi.fn().mockResolvedValue([])}
          onDeleted={vi.fn()}
          onBack={vi.fn()}
        />
      </DialogProvider>
    </QueryClientProvider>,
  );

  const pairRow = (await screen.findByRole("button", { name: /Architecture review/ })).closest("li")!;
  expect(pairRow.querySelector("button")?.getAttribute("aria-label")).toContain("Atlas, Ada");
  expect(pairRow.querySelectorAll(".avatar-stack-face")).toHaveLength(2);
  expect(pairRow.querySelectorAll(".avatar-stack img")).toHaveLength(2);
  expect(pairRow.querySelector(".avatar-stack-face")?.getAttribute("title")).toBe("Atlas");

  const groupRow = screen.getByRole("button", { name: /Launch readiness/ }).closest("li")!;
  expect(groupRow.querySelector("button")?.getAttribute("aria-label")).toContain("Atlas, Ada, Grace, Linus, Margaret");
  expect(groupRow.querySelectorAll(".avatar-stack-face")).toHaveLength(4);
  expect(groupRow.querySelector(".avatar-stack-more")?.textContent).toBe("+1");
  expect(groupRow.querySelector(".avatar-stack-more")?.getAttribute("title")).toBe("Margaret");
});

it("shows discussion context, pin menu, and solo participant name on wide rows", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const lead = { id: "lead", displayName: "Atlas" } as unknown as UserAgent;
  let pinned = false;
  const item: SessionSummary = {
    ...discussion("ctx", "Q1 release plan", {
      awaitsHuman: false,
      origin: null,
      relatedTasks: [{ kind: "backlog", taskId: "t1", ref: "#142", title: "Cut daemon release" }],
    }),
    taskGoal: "Coordinate migration order before tagging 2.4",
    runCount: 4,
    artifactCount: 2,
    participantAgentIds: ["lead"],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname.endsWith("/threads/ctx/discussion-pin")) {
      pinned = JSON.parse(String(options?.body)).pinned;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/threads")) {
      return Response.json({ sessions: [{ ...item, discussionPinned: pinned }], nextCursor: null });
    }
    return Response.json({});
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ProjectWorkspacePage
          project={project({ botAgentId: lead.id, botAgent: lead })}
          agents={[]}
          currentUser={user}
          computers={[]}
          tasks={[]}
          onOpenThread={vi.fn()}
          onNewThread={vi.fn()}
          onRenameThread={vi.fn()}
          onCloseThread={vi.fn()}
          onDeleteDiscussions={vi.fn().mockResolvedValue([])}
          onDeleted={vi.fn()}
          onBack={vi.fn()}
        />
      </DialogProvider>
    </QueryClientProvider>,
  );

  const row = (await screen.findByRole("button", { name: /Q1 release plan/ })).closest("li")!;
  expect(within(row).getByText("#142")).toBeTruthy();
  expect(within(row).getByText("Coordinate migration order before tagging 2.4")).toBeTruthy();
  expect(within(row).getByText("workspace.session_runs")).toBeTruthy();
  expect(within(row).getByText("task_review.artifact_count")).toBeTruthy();
  expect(within(row).getByText("Atlas")).toBeTruthy();

  fireEvent.click(within(row).getByRole("button", { name: "thread.more_actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "project.discussions_pin" }));
  const pins = await screen.findByRole("list", { name: "project.discussions_pinned" });
  expect(pins.querySelector('[data-pinned="true"]')).toBeTruthy();
});

it("offers Project Bot starter topics in an empty Discussions tab", async () => {
  window.history.replaceState({}, "", "/projects/p?tab=discussions");
  const lead: UserAgent = {
    id: "lead-1", displayName: "Atlas", executorKind: "codex",
    skillPolicy: {}, toolPolicy: {}, modelPolicy: {},
    enabled: true, version: 1, availability: "ready", placements: [],
    createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z",
  };
  const started: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname.endsWith("/threads")) return Response.json({ sessions: [], nextCursor: null });
    if (url.pathname.endsWith("/projects/p/manager/conversation")) {
      started.push(JSON.parse(String(options?.body ?? "{}")));
      return Response.json({ threadId: "s-lead", agentId: "lead-1" });
    }
    return Response.json({});
  });

  const onOpenThread = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ProjectWorkspacePage
          project={project({
            botAgentId: lead.id,
            botAgent: lead,
            members: [{ agentId: lead.id, role: "lead", responsibilities: "Lead", enabled: true }],
          })}
          agents={[lead]}
          currentUser={user}
          computers={[]}
          tasks={[]}
          onOpenThread={onOpenThread}
          onNewThread={vi.fn()}
          onRenameThread={vi.fn()}
          onCloseThread={vi.fn()}
          onDeleteDiscussions={vi.fn().mockResolvedValue([])}
          onDeleted={vi.fn()}
          onBack={vi.fn()}
        />
      </DialogProvider>
    </QueryClientProvider>,
  );

  const topics = await screen.findByRole("group", { name: "project_manager.quick_topics" });
  const buttons = within(topics).getAllByRole("button");
  expect(buttons.length).toBeGreaterThan(0);
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(onOpenThread).toHaveBeenCalledWith("s-lead"));
  expect(started).toHaveLength(1);
});

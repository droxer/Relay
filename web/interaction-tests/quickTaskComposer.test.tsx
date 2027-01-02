import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { LandingModeTabs } from "../src/components/composer/LandingModeTabs";
import { QuickTaskComposer } from "../src/components/composer/QuickTaskComposer";
import { useQuickTaskDraftStore } from "../src/components/composer/quickTaskDraft";
import type { CurrentUser, DaemonNodeMonitorRecord, ProjectListItem, UserAgent } from "../src/types";

vi.unmock("@/components/ui/dialog");

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
  createTask: vi.fn(),
  createAndStartTask: vi.fn(),
  uploadTaskAttachment: vi.fn(),
  listDaemonNodes: vi.fn(),
  listConnections: vi.fn(),
  projectWorkflowState: {
    data: { workflows: [] as Array<Record<string, unknown>> },
    isPending: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  },
  standaloneWorkflowState: {
    data: { workflows: [] as Array<Record<string, unknown>> },
    isPending: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  },
}));

vi.mock("@/components/ui/DialogProvider", () => ({
  useDialogs: () => ({ announce: mocks.announce, confirm: vi.fn(), prompt: vi.fn() }),
}));

vi.mock("../src/hooks/mutations/useTaskMutations", () => ({
  useCreateTaskMutation: ({ onTaskSaveError }: { onTaskSaveError?: (key: string) => void } = {}) => ({
    mutateAsync: async (input: unknown) => {
      try {
        return await mocks.createTask(input);
      } catch (error) {
        onTaskSaveError?.("errors.save_task");
        throw error;
      }
    },
  }),
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return {
    ...actual,
    invocableSkills: async () => ({ skills: [{ slug: "team/review", description: "Check changes" }] }),
    listDaemonNodes: (...args: unknown[]) => mocks.listDaemonNodes(...args),
  };
});

vi.mock("../src/api-client/tasks", () => ({
  createAndStartTask: (...args: unknown[]) => mocks.createAndStartTask(...args),
  uploadTaskAttachment: (...args: unknown[]) => mocks.uploadTaskAttachment(...args),
  taskAttachmentUrl: () => "/attachment",
}));

vi.mock("../src/api-client/connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api-client/connections")>();
  return {
    ...actual,
    listConnections: (...args: unknown[]) => mocks.listConnections(...args),
  };
});

vi.mock("../src/hooks/useProjectWorkflows", () => ({
  useProjectWorkflowChoices: () => mocks.projectWorkflowState,
  useStandaloneWorkflowChoices: () => mocks.standaloneWorkflowState,
}));

vi.mock("../src/components/connections/ConnectionGrantField", () => ({
  ConnectionGrantField: ({
    onChange,
  }: {
    onChange: (grants: Array<{ connectionId: string; resources: string[]; actions: string[] }>, baseline: string[]) => void;
  }) => (
    <div data-testid="connection-grant-field">
      <button
        type="button"
        onClick={() => onChange([
          { connectionId: "conn_gh", resources: ["droxer/Relay"], actions: ["github.list_issues"] },
        ], [])}
      >
        attach-github-grant
      </button>
    </div>
  ),
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ render: trigger, children, ...props }: { render?: ReactNode; children?: ReactNode; [key: string]: unknown }) => (
    trigger ? cloneElement(trigger as ReactElement) : <button type="button" {...props}>{children}</button>
  ),
  PopoverContent: ({ children, "aria-label": ariaLabel }: { children: ReactNode; "aria-label"?: string }) => (
    <div role="dialog" aria-label={ariaLabel}>{children}</div>
  ),
}));

vi.mock("@/components/ui/calendar", () => ({
  Calendar: ({ onSelect }: { onSelect: (date: Date) => void }) => (
    <button type="button" onClick={() => onSelect(new Date(2026, 11, 31))}>pick-date</button>
  ),
}));

vi.mock("../src/components/composer/ThreadProjectSelect", () => ({
  ThreadProjectSelect: ({ projectId, onChange }: { projectId: string | null; onChange: (id: string | null) => void }) => (
    <select
      aria-label="composer.choose_project"
      value={projectId ?? ""}
      onChange={(event) => onChange(event.target.value || null)}
    >
      <option value="">composer.no_project</option>
      <option value="proj_1">Relay</option>
      <option value="proj_2">Docs</option>
    </select>
  ),
}));

vi.mock("../src/components/composer/ThreadRuntimeSelect", () => ({
  ThreadRuntimeSelect: ({ value, onValueChange }: { value: string | null; onValueChange: (id: string) => void }) => (
    <select
      aria-label="thread.choose_computer"
      value={value ?? ""}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="node_a">MacBook Pro</option>
      <option value="node_b">Studio</option>
    </select>
  ),
}));

vi.mock("../src/components/assignment/AssignmentField", () => ({
  AssignmentSelect: ({
    agents,
    workflows = [],
    value,
    onSelect,
  }: {
    agents: UserAgent[];
    workflows?: Array<{ id: string; name?: string }>;
    value: string;
    onSelect: (selection: { kind: "none" } | { kind: "agent"; id: string } | { kind: "workflow"; id: string }) => void;
  }) => (
    <select
      aria-label="backlog.assignment_label"
      value={value}
      onChange={(event) => {
        const next = event.target.value;
        if (next === "__none__") onSelect({ kind: "none" });
        else if (next.startsWith("agent:")) onSelect({ kind: "agent", id: next.slice(6) });
        else if (next.startsWith("workflow:")) onSelect({ kind: "workflow", id: next.slice(9) });
      }}
    >
      <option value="__none__">unassigned</option>
      {agents.map((agent) => (
        <option key={agent.id} value={`agent:${agent.id}`}>{agent.displayName}</option>
      ))}
      {workflows.map((workflow) => (
        <option key={workflow.id} value={`workflow:${workflow.id}`}>{workflow.name ?? workflow.id}</option>
      ))}
    </select>
  ),
}));

function assignmentField() {
  if (!screen.queryByLabelText("backlog.assignment_label")) {
    fireEvent.click(screen.getByText("auto_task.auto"));
  }
  return screen.getByLabelText("backlog.assignment_label");
}

const USER: CurrentUser = {
  userId: "user_1",
  username: "alice",
  displayName: "Alice",
  role: "admin",
};

const NODE_A: DaemonNodeMonitorRecord = {
  id: "node_a",
  userId: "user_1",
  workspaceId: "ws_a",
  displayName: "MacBook Pro",
  online: true,
  stale: false,
  status: "ready",
  sandboxMode: "none",
  capabilities: ["service-connections", "connection-adapters"],
  supportedAgents: ["codex", "claude"],
} as DaemonNodeMonitorRecord;

const NODE_B: DaemonNodeMonitorRecord = {
  id: "node_b",
  userId: "user_1",
  workspaceId: "ws_b",
  displayName: "Studio",
  online: true,
  stale: false,
  status: "ready",
  sandboxMode: "boxlite",
  capabilities: ["parallel-workflow", "task-verification"],
  supportedAgents: ["codex"],
} as DaemonNodeMonitorRecord;

const AGENT_A: UserAgent = {
  id: "agent_a",
  displayName: "Codex A",
  executorKind: "codex",
  enabled: true,
  availability: "ready",
  supervisorUserId: "user_1",
  placements: [{ computerId: "device:user_1:ws_a", desiredState: "active" }],
} as UserAgent;

const PROJECT_1: ProjectListItem = {
  id: "proj_1",
  name: "Relay",
  computerId: "device:user_1:ws_a",
  enabled: true,
  members: [{ agentId: "agent_a", enabled: true }],
} as ProjectListItem;

const PROJECT_2: ProjectListItem = {
  id: "proj_2",
  name: "Docs",
  computerId: "device:user_1:ws_b",
  enabled: true,
  members: [],
} as ProjectListItem;

function renderComposer(overrides: Partial<Parameters<typeof QuickTaskComposer>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenTaskRecord = vi.fn();
  const onSelectThread = vi.fn();
  const onRuntimeNodeChange = vi.fn();
  const onProjectChange = vi.fn();
  const result = render(
    <QueryClientProvider client={client}>
      <QuickTaskComposer
        currentUser={USER}
        projects={[PROJECT_1, PROJECT_2]}
        logicalAgents={[AGENT_A]}
        draftProject={{
          projectId: null,
          projects: [PROJECT_1, PROJECT_2],
          locked: false,
          onChange: onProjectChange,
        }}
        runtimeNodes={[NODE_A, NODE_B]}
        runtimeNodeId="node_a"
        selectedRuntimeNode={NODE_A}
        onRuntimeNodeChange={onRuntimeNodeChange}
        onSelectThread={onSelectThread}
        onOpenTaskRecord={onOpenTaskRecord}
        {...overrides}
      />
    </QueryClientProvider>,
  );
  return { ...result, client, onOpenTaskRecord, onSelectThread, onRuntimeNodeChange, onProjectChange };
}

beforeEach(() => {
  vi.clearAllMocks();
  useQuickTaskDraftStore.setState({ drafts: {} });
  mocks.listConnections.mockResolvedValue({ connections: [] });
  mocks.listDaemonNodes.mockResolvedValue({ nodes: [NODE_A, NODE_B] });
  mocks.projectWorkflowState = {
    data: { workflows: [] },
    isPending: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  };
  mocks.standaloneWorkflowState = {
    data: { workflows: [] },
    isPending: false,
    isFetching: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  };
});

describe("LandingModeTabs", () => {
  it("supports roving keyboard focus without forcing pointer focus callback", async () => {
    const user = userEvent.setup();
    const onPointerActivate = vi.fn();
    render(
      <Tabs defaultValue="chat">
        <LandingModeTabs onPointerActivate={onPointerActivate} />
        <TabsContent value="chat">chat-panel</TabsContent>
        <TabsContent value="task">task-panel</TabsContent>
      </Tabs>,
    );

    const chatTab = screen.getByRole("tab", { name: "quick_task.mode_chat" });
    const taskTab = screen.getByRole("tab", { name: "quick_task.mode_task" });
    expect(chatTab.getAttribute("aria-selected")).toBe("true");
    expect(taskTab.getAttribute("aria-selected")).toBe("false");

    chatTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(taskTab);
    expect(taskTab.getAttribute("aria-selected")).toBe("false");
    expect(onPointerActivate).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(taskTab.getAttribute("aria-selected")).toBe("true");
    expect(onPointerActivate).not.toHaveBeenCalled();

    await user.click(chatTab);
    expect(chatTab.getAttribute("aria-selected")).toBe("true");
    expect(onPointerActivate).toHaveBeenCalledWith("chat");
  });
});

describe("QuickTaskComposer", () => {
  it("blocks blank submit, sets aria-invalid, focuses title, and clears error on input", () => {
    renderComposer();
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));

    expect(mocks.createTask).not.toHaveBeenCalled();
    expect(titleInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("quick_task.title_required");
    expect(document.activeElement).toBe(titleInput);

    fireEvent.change(titleInput, { target: { value: "Fix login" } });
    expect(titleInput.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks both click and Cmd/Ctrl+Enter submit while contextPending is true", () => {
    renderComposer({ contextPending: true });
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    const submitBtn = screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement;

    fireEvent.change(titleInput, { target: { value: "Pending scope task" } });
    expect(submitBtn.disabled).toBe(true);

    fireEvent.click(submitBtn);
    fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true });
    fireEvent.keyDown(titleInput, { key: "Enter", ctrlKey: true });
    expect(mocks.createTask).not.toHaveBeenCalled();
  });

  it("keeps the selected dollar skill in the saved task description", async () => {
    mocks.createTask.mockResolvedValue({ id: "task_1", number: 12, title: "Review" });
    renderComposer();
    fireEvent.change(assignmentField(), { target: { value: "agent:agent_a" } });
    fireEvent.change(screen.getByRole("textbox", { name: "quick_task.title_label" }), { target: { value: "Review" } });
    const field = screen.getByRole("textbox", { name: "quick_task.description_label" });
    await userEvent.type(field, "$rev");
    await screen.findByText("team/review");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mocks.createTask).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      description: "$team/review ",
    })));
  });

  it("moves focus to description on Enter in title and submits on Cmd/Ctrl+Enter", async () => {
    mocks.createTask.mockResolvedValue({ id: "task_1", number: 12, title: "Ship feature" });
    renderComposer();

    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    const descInput = screen.getByRole("textbox", { name: "quick_task.description_label" });
    fireEvent.change(titleInput, { target: { value: "Ship feature" } });
    fireEvent.keyDown(titleInput, { key: "Enter" });
    expect(document.activeElement).toBe(descInput);

    fireEvent.change(descInput, { target: { value: "Include responsive polish" } });
    fireEvent.keyDown(descInput, { key: "Enter", metaKey: true });

    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledTimes(1));
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "Ship feature",
      description: "Include responsive polish",
      priority: "normal",
      permissionMode: "yolo",
      acceptancePolicy: "automatic",
      computerId: "device:user_1:ws_a",
    }));
  });

  it("resets form after create while showing View task toast action", async () => {
    mocks.createTask.mockResolvedValue({ id: "task_42", number: 42, title: "Draft spec" });
    const { onOpenTaskRecord } = renderComposer();

    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" }) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Draft spec" } });
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));

    await waitFor(() => expect(mocks.announce).toHaveBeenCalledTimes(1));
    expect(titleInput.value).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(titleInput));

    const call = mocks.announce.mock.calls[0][0];
    expect(call.tone).toBe("success");
    expect(call.action?.label).toBe("quick_task.view_task");
    call.action.onClick();
    expect(onOpenTaskRecord).toHaveBeenCalledWith({ taskId: "task_42" });
  });

  it("preserves draft when POST /tasks fails", async () => {
    mocks.createTask.mockRejectedValue(new Error("network down"));
    renderComposer();

    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" }) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Keep me" } });
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("errors.save_task"));
    expect(titleInput.value).toBe("Keep me");
  });

  it("creates and starts task in one request with visible loading state, navigating to thread session", async () => {
    let resolveRequest: ((value: unknown) => void) | undefined;
    mocks.createAndStartTask.mockImplementation(
      () => new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );
    const { onSelectThread } = renderComposer();

    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" }) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Run now" } });
    fireEvent.change(assignmentField(), { target: { value: "agent:agent_a" } });
    fireEvent.click(screen.getByRole("button", { name: "quick_task.create_and_start" }));

    // While in-flight, the start button stays mounted in loading state and the draft remains visible.
    const startingBtn = await screen.findByRole("button", { name: "quick_task.starting" });
    expect(startingBtn).toHaveProperty("disabled", true);
    expect(screen.getByText("quick_task.starting_status")).toBeTruthy();
    expect(titleInput.value).toBe("Run now");
    expect(mocks.createAndStartTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "Run now",
      assignedAgentId: "agent_a",
    }));
    expect(mocks.createTask).not.toHaveBeenCalled();

    resolveRequest?.({
      task: { id: "task_9", number: 9, status: "running" },
      session: { id: "sess_9" },
      dispatch: { state: "started" },
    });

    await waitFor(() => expect(onSelectThread).toHaveBeenCalledWith("sess_9"));
  });

  it("queues on a paused project computer even if another computer accepts work", async () => {
    mocks.createAndStartTask.mockResolvedValue({
      task: { id: "task_q", number: 11, status: "assigned" },
      dispatch: { state: "queued", code: "node_not_accepting_commands" },
    });
    const { onOpenTaskRecord, onSelectThread } = renderComposer({
      runtimeNodes: [{ ...NODE_A, dispatchable: false }, NODE_B],
      draftProject: { projectId: PROJECT_1.id, projects: [PROJECT_1], locked: false, onChange: vi.fn() },
      selectedRuntimeNode: NODE_B,
    });
    fireEvent.change(screen.getByRole("textbox", { name: "quick_task.title_label" }), { target: { value: "Queue me" } });
    fireEvent.change(assignmentField(), { target: { value: "agent:agent_a" } });
    fireEvent.click(screen.getByRole("button", { name: "quick_task.create_and_queue" }));
    await waitFor(() => expect(onOpenTaskRecord).toHaveBeenCalledWith({ taskId: "task_q" }));
    expect(mocks.createAndStartTask).toHaveBeenCalledTimes(1);
    expect(mocks.createTask).not.toHaveBeenCalled();
    expect(mocks.announce).toHaveBeenCalledWith({ tone: "info", message: "recovery.command_wait.body" });
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it("clears form and shows warning toast on partial failure (created but start rejected)", async () => {
    mocks.createAndStartTask.mockResolvedValue({
      task: { id: "task_10", number: 10, status: "assigned" },
      dispatch: { state: "rejected", message: "Computer offline" },
    });
    const { onOpenTaskRecord } = renderComposer();

    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" }) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Start fails" } });
    fireEvent.change(assignmentField(), { target: { value: "agent:agent_a" } });
    fireEvent.click(screen.getByRole("button", { name: "quick_task.create_and_start" }));

    await waitFor(() => expect(mocks.announce).toHaveBeenCalledTimes(1));
    expect(titleInput.value).toBe("");
    const call = mocks.announce.mock.calls[0][0];
    expect(call.tone).toBe("warn");
    call.action.onClick();
    expect(onOpenTaskRecord).toHaveBeenCalledWith({ taskId: "task_10" });
  });

  it("triggers task tab prefetch intent on pointer enter and focus", () => {
    const onTaskTabIntent = vi.fn();
    render(
      <Tabs defaultValue="chat">
        <LandingModeTabs onTaskTabIntent={onTaskTabIntent} />
        <TabsContent value="chat">chat</TabsContent>
        <TabsContent value="task">task</TabsContent>
      </Tabs>,
    );
    const taskTab = screen.getByRole("tab", { name: "quick_task.mode_task" });
    fireEvent.pointerEnter(taskTab);
    fireEvent.focus(taskTab);
    expect(onTaskTabIntent).toHaveBeenCalledTimes(2);
  });

  it("resets incompatible agent and announces status when project scope changes", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId: "proj_1", projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId={null}
          selectedRuntimeNode={null}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(assignmentField(), { target: { value: "agent:agent_a" } });
    rerender(
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId: "proj_2", projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId={null}
          selectedRuntimeNode={null}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("status").textContent).toBe("quick_task.assignee_reset");
    expect((screen.getByLabelText("backlog.assignment_label") as HTMLSelectElement).value).toBe("__none__");
  });

  it("blocks submit while selected workflow is validating after switching projects, then clears once settled", () => {
    mocks.projectWorkflowState = {
      data: {
        workflows: [
          {
            id: "wf_1",
            name: "Build Flow",
            kind: "steps",
            projectId: "proj_1",
            enabled: true,
            stepAgentIds: ["agent_a"],
          },
        ],
      },
      isPending: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: false,
      refetch: vi.fn(),
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderAtProject = (projectId: string) => (
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId, projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId={null}
          selectedRuntimeNode={null}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderAtProject("proj_1"));
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    fireEvent.change(titleInput, { target: { value: "Keep workflow intact" } });
    fireEvent.change(assignmentField(), { target: { value: "workflow:wf_1" } });

    // Switch project while the new project's workflow query is still pending.
    mocks.projectWorkflowState = {
      data: { workflows: [] },
      isPending: true,
      isFetching: true,
      isPlaceholderData: false,
      isError: false,
      refetch: vi.fn(),
    };
    rerender(renderAtProject("proj_2"));

    // Must block BOTH click and Cmd/Ctrl+Enter and never silently drop wf_1.
    expect(screen.getByRole("status").textContent).toBe("quick_task.workflow_validating");
    const submitBtn = screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "quick_task.create_and_start" })).toBeNull();
    fireEvent.click(submitBtn);
    fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true });
    fireEvent.keyDown(titleInput, { key: "Enter", ctrlKey: true });
    expect(mocks.createTask).not.toHaveBeenCalled();
    expect(useQuickTaskDraftStore.getState().drafts["quick-task:user_1"]?.assignedWorkflowId).toBe("wf_1");

    // Now the new project's workflow query settles without wf_1 -> clears & announces.
    mocks.projectWorkflowState = {
      data: { workflows: [] },
      isPending: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: false,
      refetch: vi.fn(),
    };
    rerender(renderAtProject("proj_2"));
    expect(screen.getByRole("status").textContent).toBe("quick_task.assignee_reset");
    expect(useQuickTaskDraftStore.getState().drafts["quick-task:user_1"]?.assignedWorkflowId).toBe("");
    expect((screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("blocks submit on workflow load failure, offers retry and clear, and recovers after clear", async () => {
    const refetch = vi.fn();
    mocks.projectWorkflowState = {
      data: {
        workflows: [
          {
            id: "wf_1",
            name: "Build Flow",
            kind: "steps",
            projectId: "proj_1",
            enabled: true,
            stepAgentIds: ["agent_a"],
          },
        ],
      },
      isPending: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: false,
      refetch,
    };
    mocks.createTask.mockResolvedValue({ id: "task_after_clear", number: 88, title: "Fallback task" });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderAtProject = (projectId: string) => (
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId, projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId={null}
          selectedRuntimeNode={null}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderAtProject("proj_1"));
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    fireEvent.change(titleInput, { target: { value: "Fallback task" } });
    fireEvent.change(assignmentField(), { target: { value: "workflow:wf_1" } });

    // Simulate workflow list load error on project switch.
    mocks.projectWorkflowState = {
      data: { workflows: [] },
      isPending: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: true,
      refetch,
    };
    rerender(renderAtProject("proj_2"));

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("workflow.load_failed");
    const submitBtn = screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "quick_task.create_and_start" })).toBeNull();
    fireEvent.click(submitBtn);
    fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true });
    expect(mocks.createTask).not.toHaveBeenCalled();

    // Retry invokes refetch without dropping workflow.
    fireEvent.click(screen.getByRole("button", { name: "workspace.retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(useQuickTaskDraftStore.getState().drafts["quick-task:user_1"]?.assignedWorkflowId).toBe("wf_1");

    // Clear removes the workflow and re-enables creating an unassigned task.
    fireEvent.click(screen.getByRole("button", { name: "quick_task.clear_workflow" }));
    expect(useQuickTaskDraftStore.getState().drafts["quick-task:user_1"]?.assignedWorkflowId).toBe("");
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "Fallback task",
      projectId: "proj_2",
      assignedWorkflowId: null,
    })));
  });

  it("blocks submit when selected workflow is incompatible with the target computer", async () => {
    mocks.projectWorkflowState = {
      data: {
        workflows: [
          {
            id: "wf_parallel",
            name: "Parallel Flow",
            kind: "steps",
            projectId: "proj_1",
            enabled: true,
            requiresParallelComputer: true,
            stepAgentIds: ["agent_a"],
          },
        ],
      },
      isPending: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: false,
      refetch: vi.fn(),
    };

    renderComposer({
      draftProject: { projectId: "proj_1", projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() },
    });
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    fireEvent.change(titleInput, { target: { value: "Run parallel" } });
    fireEvent.change(assignmentField(), { target: { value: "workflow:wf_parallel" } });

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("workflow.parallel_computer_unsupported"));
    const submitBtn = screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "quick_task.create_and_start" })).toBeNull();

    fireEvent.click(submitBtn);
    fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true });
    expect(mocks.createTask).not.toHaveBeenCalled();
  });

  it("handles attachment upload pending, failure retry, and sends attachmentIds on submit", async () => {
    let failFirst = true;
    let resolveSecond!: (value: { id: string; filename: string; mediaType: string; bytes: number }) => void;
    mocks.uploadTaskAttachment.mockImplementation(() => {
      if (failFirst) {
        failFirst = false;
        return Promise.reject(new Error("upload boom"));
      }
      return new Promise((resolve) => { resolveSecond = resolve; });
    });
    mocks.createTask.mockResolvedValue({ id: "task_att", number: 55, title: "With file" });

    const { container } = renderComposer();
    const titleInput = screen.getByRole("textbox", { name: "quick_task.title_label" });
    fireEvent.change(titleInput, { target: { value: "With file" } });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello"], "spec.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByRole("button", { name: "backlog.attachment_retry_named" })).toBeTruthy());

    // Retry: submit stays disabled while uploading.
    fireEvent.click(screen.getByRole("button", { name: "backlog.attachment_retry_named" }));
    const submitBtn = screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement;
    await waitFor(() => expect(submitBtn.disabled).toBe(true));

    resolveSecond({ id: "att_1", filename: "spec.md", mediaType: "text/markdown", bytes: 5 });
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    fireEvent.click(submitBtn);
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "With file",
      attachmentIds: ["att_1"],
    })));
  });

  it("attaches connection grants and blocks incompatible computer without service-connections", async () => {
    mocks.createTask.mockResolvedValue({ id: "task_conn", number: 77, title: "With GitHub" });
    const { rerender, client } = renderComposer();

    fireEvent.change(screen.getByRole("textbox", { name: "quick_task.title_label" }), { target: { value: "With GitHub" } });
    fireEvent.click(screen.getByRole("button", { name: "quick_task.add_connection" }));
    fireEvent.click(await screen.findByRole("button", { name: "attach-github-grant" }));

    // Switch to NODE_B (no service-connections capability) -> blocks submit.
    rerender(
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId: null, projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId="node_b"
          selectedRuntimeNode={NODE_B}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("alert").textContent).toBe("composer.connections_client_outdated");
    expect((screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }) as HTMLButtonElement).disabled).toBe(true);

    // Back to NODE_A (supports service-connections) -> submits with connectionGrants.
    rerender(
      <QueryClientProvider client={client}>
        <QuickTaskComposer
          currentUser={USER}
          projects={[PROJECT_1, PROJECT_2]}
          logicalAgents={[AGENT_A]}
          draftProject={{ projectId: null, projects: [PROJECT_1, PROJECT_2], locked: false, onChange: vi.fn() }}
          runtimeNodes={[NODE_A, NODE_B]}
          runtimeNodeId="node_a"
          selectedRuntimeNode={NODE_A}
          onRuntimeNodeChange={vi.fn()}
          onSelectThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "With GitHub",
      connectionGrants: [{ connectionId: "conn_gh", resources: ["droxer/Relay"], actions: ["github.list_issues"] }],
    })));
  });
});

it("enforces delivery validation in quick create and sends normalized paths", async () => {
  mocks.createTask.mockResolvedValue({ id: "task_42", title: "Export" });
  renderComposer();
  fireEvent.change(screen.getByRole("textbox", { name: "quick_task.title_label" }), { target: { value: "Export" } });
  fireEvent.click(screen.getByRole("button", { name: "task_delivery.add" }));
  const paths = screen.getByRole("textbox", { name: "task_delivery.files" });
  const create = screen.getByRole("button", { name: "quick_task.create" }) as HTMLButtonElement;
  fireEvent.change(paths, { target: { value: "../export.csv" } });
  expect(create.disabled).toBe(true);
  fireEvent.change(paths, { target: { value: " output/report.csv \n\nartifacts/log.md" } });
  fireEvent.click(create);
  await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
    requiredArtifactPaths: ["output/report.csv", "artifacts/log.md"], acceptancePolicy: "human",
  })));
});

describe("Auto task plans", () => {
  const capable = { ...NODE_A, sandboxMode: "boxlite" as const, capabilities: ["parallel-workflow"] };
  const builder = { ...AGENT_A, defaultRole: "backend_engineer" as const };
  const reviewer = { ...AGENT_A, id: "review", displayName: "Review", defaultRole: "reviewer" as const };
  function enter(title: string) {
    fireEvent.change(screen.getByLabelText("quick_task.title_label"), { target: { value: title } });
  }
  it("requires a different Agent for AI acceptance and submits its review settings", async () => {
    mocks.createTask.mockResolvedValue({ id: "reviewed", number: 4 });
    renderComposer({ logicalAgents: [builder, reviewer] });
    enter("Fix API permissions");
    fireEvent.click(screen.getByRole("button", { name: "quick_task.more_label" }));
    fireEvent.click(await screen.findByRole("radio", { name: "backlog.acceptance_ai" }));
    const select = screen.getByLabelText("backlog.ai_reviewer");
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole("option", { name: "Review" }));
    fireEvent.change(screen.getByPlaceholderText("backlog.ai_default"), { target: { value: "Run tests" } });
    await userEvent.keyboard("{Escape}");
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      acceptancePolicy: "ai", aiAcceptance: { agentId: reviewer.id, criteria: "Run tests", maxReworks: 3 },
      assignedAgentId: builder.id,
    })));
  });

  it("does not start an unmatched task or assign an unrelated specialist", async () => {
    mocks.createTask.mockResolvedValue({ id: "unmatched", number: 4 });
    renderComposer({ logicalAgents: [reviewer, builder] });
    enter("帮我处理一下这个问题");
    expect(screen.getByText("auto_task.unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "quick_task.create_and_start" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "quick_task.create" }));
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({
      assignedAgentId: null, assignedWorkflowId: null,
    })));
  });

  it("warns when the proposed check cannot run and clears the warning on opt-out", () => {
    renderComposer({ logicalAgents: [builder] });
    enter("修复 API 权限漏洞");
    expect(screen.getByText("auto_task.missing_reviewer")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quick_task.create_and_start" })).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByLabelText("quick_task.description_label"), { target: { value: "不需要 Review" } });
    expect(screen.queryByText("auto_task.missing_reviewer")).toBeNull();
    expect(screen.getByText(builder.displayName)).toBeTruthy();
  });

  it("routes a simple UI task directly and excludes agents on other computers", async () => {
    mocks.createTask.mockResolvedValue({ id: "simple", number: 1 });
    const elsewhere = { ...AGENT_A, id: "elsewhere", defaultRole: "frontend_engineer" as const,
      placements: [{ ...AGENT_A.placements[0], computerId: "device:user_1:ws_b" }] };
    renderComposer({ logicalAgents: [reviewer, elsewhere, { ...AGENT_A, defaultRole: "frontend_engineer" }] });
    enter("修改登录按钮文案");
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ assignedAgentId: AGENT_A.id })));
    expect(mocks.createTask.mock.calls[0][0].temporaryWorkflowSteps).toBeUndefined();
  });

  it("edits a suggested independent check and gates the final step", async () => {
    mocks.createAndStartTask.mockResolvedValue({ task: { id: "multi", number: 2 }, dispatch: { state: "queued" } });
    renderComposer({ logicalAgents: [reviewer, builder], runtimeNodes: [capable] });
    enter("修复删除任务后 Agent 仍在运行的问题");
    const create = screen.getByRole("button", { name: "auto_task.create_only" }) as HTMLButtonElement;
    fireEvent.click(screen.getByText("auto_task.auto"));
    expect(create.disabled).toBe(true);
    fireEvent.click(screen.getByText("auto_task.gate"));
    fireEvent.change(screen.getAllByLabelText("auto_task.instructions")[1], { target: { value: "Check cleanup" } });
    fireEvent.click(screen.getByText("auto_task.apply"));
    fireEvent.click(screen.getByRole("button", { name: "quick_task.create_and_start" }));
    await waitFor(() => expect(mocks.createAndStartTask).toHaveBeenCalledWith(expect.objectContaining({
      assignedAgentId: null, assignedWorkflowId: null,
      temporaryWorkflowSteps: [
        expect.objectContaining({ agentId: builder.id, requiresApproval: false }),
        expect.objectContaining({ agentId: reviewer.id, requiresApproval: true, executionMode: "review", instructions: "Check cleanup" }),
      ],
    })));
  });

  it("does not add implementation instructions when editing a review-only recommendation", () => {
    renderComposer({ logicalAgents: [builder, reviewer], runtimeNodes: [capable] });
    enter("只做代码审查，检查这次 API 修复");
    fireEvent.click(screen.getByText("auto_task.auto"));
    expect(screen.getByLabelText("auto_task.instructions")).toHaveProperty("value", "auto_task.inspect");
    expect(screen.getByLabelText("auto_task.agent")).toHaveProperty("value", reviewer.id);
  });

  it("rejects self-review in the editor", () => {
    renderComposer({ logicalAgents: [builder, reviewer], runtimeNodes: [capable] });
    enter("Update API and review");
    fireEvent.click(screen.getByText("auto_task.auto"));
    fireEvent.change(screen.getAllByLabelText("auto_task.agent")[1], { target: { value: builder.id } });
    expect(screen.getByText("auto_task.independent")).toBeTruthy();
    expect(screen.getByText("auto_task.apply").closest("button")).toHaveProperty("disabled", true);
  });

  it("requires a fresh waiver for explicit review across buttons and keyboard", async () => {
    mocks.createTask.mockResolvedValue({ id: "waived", number: 5 });
    renderComposer({ logicalAgents: [builder], runtimeNodes: [capable] });
    enter("重构 API 并复核");
    const create = screen.getByRole("button", { name: "auto_task.create_only" });
    const start = screen.getByRole("button", { name: "quick_task.create_and_start" });
    expect(create).toHaveProperty("disabled", true);
    expect(start).toHaveProperty("disabled", true);
    fireEvent.submit(create.closest("form")!);
    fireEvent.keyDown(screen.getByLabelText("quick_task.title_label"), { key: "Enter", ctrlKey: true });
    expect(mocks.createTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("auto_task.skip_review"));
    expect(start).toHaveProperty("disabled", false);
    enter("Update API and review");
    expect(create).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByLabelText("auto_task.skip_review"));
    fireEvent.click(create);
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ assignedAgentId: builder.id })));
  });

  it("does not promise isolated review on an incompatible computer", () => {
    renderComposer({ logicalAgents: [builder, reviewer] });
    enter("Update API and review");
    expect(screen.getByText("auto_task.unsupported_review")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quick_task.create_and_start" })).toHaveProperty("disabled", true);
    enter("Fix API permissions");
    expect(screen.getByRole("button", { name: "quick_task.create_and_start" })).toHaveProperty("disabled", false);
  });

  it("keeps an explicit check required after removing the reviewer from a custom plan", () => {
    renderComposer({ logicalAgents: [builder, reviewer], runtimeNodes: [capable] });
    enter("Update API and review");
    fireEvent.click(screen.getByText("auto_task.auto"));
    fireEvent.click(screen.getAllByText("auto_task.remove")[1]);
    fireEvent.click(screen.getByText("auto_task.apply"));
    expect(screen.getByRole("button", { name: "quick_task.create_and_start" })).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("auto_task.skip_review")).toBeTruthy();
  });

  it("discards incomplete edits and respects a manual assignment", async () => {
    mocks.createTask.mockResolvedValue({ id: "manual", number: 3 });
    renderComposer({ logicalAgents: [builder, reviewer] });
    enter("Fix API permissions");
    fireEvent.click(screen.getByText("auto_task.auto"));
    fireEvent.click(screen.getByText("auto_task.add"));
    expect((screen.getByText("auto_task.apply").closest("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("auto_task.cancel"));
    fireEvent.change(assignmentField(), { target: { value: "agent:review" } });
    fireEvent.click(screen.getByRole("button", { name: /^(quick_task\.create|auto_task\.create_only)$/ }));
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ assignedAgentId: "review" })));
    expect(mocks.createTask.mock.calls[0][0].temporaryWorkflowSteps).toBeUndefined();
  });
});

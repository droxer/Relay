import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectWorkflows } from "../src/components/workflow/ProjectWorkflows";
import { WorkflowEditor } from "../src/components/workflow/WorkflowEditor";
import { listWorkflowPreviews, saveWorkflow, startProjectWorkflow } from "../src/api";
import type { AgentTeam, ProjectRecord, UserAgent, Workflow } from "../src/types";

vi.mock("../src/api-client/connections", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api-client/connections")>(),
  listConnections: async () => ({ connections: [{ id: "mail", provider: "gmail", label: "Work", status: "connected", actions: ["gmail.list_messages"] }] }),
}));
vi.mock("../src/api", () => ({ listWorkflowPreviews: vi.fn(), saveWorkflow: vi.fn(async () => ({})), deleteWorkflow: vi.fn(), startProjectWorkflow: vi.fn(async () => ({ id: "run" })) }));
vi.mock("../src/hooks/useTeams", () => ({ TEAMS_QUERY_KEY: "teams", TEAM_RECORD_QUERY_KEY: "team-record", useTeams: () => ({ teams: [], isSuccess: true }) }));
vi.mock("@/components/ui/Drawer", () => ({ Drawer: ({ open, children, footer }: any) => open ? <div>{children}{footer}</div> : null }));
vi.mock("@/components/ui/DialogProvider", () => ({ useDialogs: () => ({ confirm: async () => true, announce: vi.fn() }) }));
vi.mock("../src/hooks/useUnsavedChangesGuard", () => ({ useUnsavedChangesGuard: () => async () => true }));
const project = { id: "p", name: "Launch", ownerUserId: "owner", computerId: "pc", enabled: true, leadAgentId: "a", members: [{ agentId: "a", enabled: true }] } as ProjectRecord;
const agents = [{ id: "a", displayName: "Ada", enabled: true, executorKind: "codex", placements: [] }] as unknown as UserAgent[];
const workflow = { id: "w", ownerUserId: "owner", projectId: "p", name: "Release", enabled: true,
  workflowSteps: [{ id: "build", name: "Build", agentId: "a", instructions: "Build it", acceptanceCriteria: ["Tests pass"], requiresApproval: false }] } as Workflow;
function mount(element: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(element, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}
beforeEach(() => { vi.clearAllMocks(); vi.mocked(listWorkflowPreviews).mockResolvedValue({ workflows: [workflow] }); });

it("creates a Project definition with no Teams or Team fields", async () => {
  const close = vi.fn();
  mount(<WorkflowEditor open project={project} workflow={null} teams={[]} agents={agents} onClose={close} />);
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.team_name" }), { target: { value: "Release" } });
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.step_name" }), { target: { value: "Build" } });
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.step_instructions" }), { target: { value: "Build it" } });
  fireEvent.change(screen.getByRole("textbox", { name: /workflow.step_criteria/ }), { target: { value: "Tests pass" } });
  expect(screen.queryByRole("combobox", { name: "workflow.owning_team" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "workflow.save" }));
  await waitFor(() => expect(saveWorkflow).toHaveBeenCalledWith({ name: "Release", projectId: "p", enabled: true,
    workflowSteps: [expect.objectContaining({ agentId: "a", instructions: "Build it" })] }, undefined));
  expect(close).toHaveBeenCalled();
});

it("starts a Project Workflow independently when there are no Teams", async () => {
  const open = vi.fn();
  mount(<ProjectWorkflows project={project} agents={agents} userId="owner" readOnly={false} onOpenThread={open} />);
  const custom = (await screen.findByRole("heading", { name: "Release" })).closest("li")!;
  fireEvent.click(within(custom).getByRole("button", { name: "workflow.start" }));
  fireEvent.change(screen.getByRole("textbox", { name: /workflow.goal/ }), { target: { value: "Ship release" } });
  fireEvent.click(screen.getAllByRole("button", { name: "workflow.start" }).at(-1)!);
  await waitFor(() => expect(startProjectWorkflow).toHaveBeenCalledWith("w", { requestId: expect.any(String), taskGoal: "Ship release" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith("run"));
});

it("shows the Project catalog error without offering predefined Workflows", async () => {
  vi.mocked(listWorkflowPreviews).mockRejectedValue(new Error("Offline catalog"));
  mount(<ProjectWorkflows project={project} agents={agents} userId="owner" readOnly={false} onOpenThread={vi.fn()} />);
  await screen.findByText("workflow.load_failed");
  expect(screen.queryByRole("heading", { name: /collab_style\.(build_review|lead_led)/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "workflow.start_named" })).toBeNull();
});

it("offers Project workflow creation even with an empty Team directory", async () => {
  vi.mocked(listWorkflowPreviews).mockResolvedValue({ workflows: [] });
  mount(<ProjectWorkflows project={project} agents={agents} userId="owner" readOnly={false} onOpenThread={vi.fn()} />);
  expect(await screen.findByText("workflow.project_empty_title")).toBeTruthy();
  expect((screen.getByRole("button", { name: "workflow.create" }) as HTMLButtonElement).disabled).toBe(false);
});


it("creates a Team-owned definition without a Project", async () => {
  const team = { id: "team", name: "Delivery", leadAgentId: "a", memberAgentIds: ["a"] } as AgentTeam;
  mount(<WorkflowEditor open team={team} workflow={null} teams={[team]} agents={agents} onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.team_name" }), { target: { value: "Team delivery" } });
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.step_name" }), { target: { value: "Build" } });
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.step_instructions" }), { target: { value: "Build it" } });
  fireEvent.change(screen.getByRole("textbox", { name: /workflow.step_criteria/ }), { target: { value: "Tests pass" } });
  fireEvent.click(screen.getByRole("button", { name: "workflow.save" }));
  await waitFor(() => expect(saveWorkflow).toHaveBeenCalledWith(expect.objectContaining({
    name: "Team delivery", ownerTeamId: "team", projectId: null,
  }), undefined));
});

it("does not expose saved predefined configuration in Project Collaboration", async () => {
  const record = { ...project, predefinedWorkflows: { build_review: { agentIds: ["a"], requireIndependentReview: true } } };
  mount(<ProjectWorkflows project={record} agents={agents} userId="owner" readOnly={false} onOpenThread={vi.fn()} />);
  await screen.findByRole("heading", { name: "Release" });
  expect(screen.queryByRole("heading", { name: /collab_style\.(build_review|lead_led)/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "workflow.select_participants_named" })).toBeNull();
});

it("lets a new Workflow start from a starter template and save without acceptance criteria", async () => {
  const close = vi.fn();
  mount(<WorkflowEditor open project={project} workflow={null} teams={[]} agents={agents} onClose={close} />);
  expect(screen.getByRole("region", { name: "workflow.graph_label" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "workflow.starter_build_review" }));
  fireEvent.change(screen.getByRole("textbox", { name: "workflow.team_name" }), { target: { value: "Review flow" } });
  fireEvent.click(screen.getByRole("button", { name: "workflow.save" }));
  await waitFor(() => expect(saveWorkflow).toHaveBeenCalledWith(expect.objectContaining({
    name: "Review flow",
    projectId: "p",
    workflowSteps: [
      expect.objectContaining({ name: "workflow.starter_step_build", acceptanceCriteria: [] }),
      expect.objectContaining({
        name: "workflow.starter_step_review",
        acceptanceCriteria: [],
        repeatOnChanges: expect.objectContaining({ maxIterations: 3 }),
      }),
    ],
  }), undefined));
  expect(close).toHaveBeenCalled();
});

it("adds a parallel step directly inside a stage", async () => {
  mount(<WorkflowEditor open project={project} workflow={null} teams={[]} agents={agents} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "workflow.add_parallel_step" }));
  expect(screen.getByText("workflow.stage_parallel_badge")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "workflow.loop_toggle" }).getAttribute("aria-disabled")
    ?? (screen.getByRole("checkbox", { name: "workflow.loop_toggle" }) as HTMLInputElement).disabled).toBeTruthy();
});

it("passes the selected Inbox to an independent Workflow", async () => {
  mount(<ProjectWorkflows project={project} agents={agents} userId="owner" readOnly={false} onOpenThread={vi.fn()} />);
  const custom = (await screen.findByRole("heading", { name: "Release" })).closest("li")!;
  fireEvent.click(within(custom).getByRole("button", { name: "workflow.start" }));
  fireEvent.change(screen.getByRole("textbox", { name: /workflow.goal/ }), { target: { value: "Read Inbox" } });
  fireEvent.click(await screen.findByText("connections.title"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Work/ }));
  fireEvent.click(screen.getAllByRole("button", { name: "workflow.start" }).at(-1)!);
  await waitFor(() => expect(startProjectWorkflow).toHaveBeenCalledWith("w", {
    requestId: expect.any(String), taskGoal: "Read Inbox",
    connectionGrants: [{ connectionId: "mail", actions: ["gmail.list_messages"], resources: ["inbox"] }],
  }));
});

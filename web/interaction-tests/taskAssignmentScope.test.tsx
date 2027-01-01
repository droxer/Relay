import { createContext, useContext } from "react";
import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { TaskDrawer } from "../src/components/task-board/TaskDrawer";
import { emptyBacklogForm, emptyRoutineForm, type TaskBoardFormState } from "../src/lib/taskBoardForm";
import type { AgentTeam, CurrentUser, ProjectRecord, ProjectWorkflowChoice, StandaloneWorkflowChoice, UserAgent } from "../src/types";

vi.unmock("@/components/ui/dialog");
vi.mock("@/components/ui/Drawer", () => ({ Drawer: ({ children, footer }: any) => <div>{children}{footer}</div> }));
vi.mock("../src/components/task-board/TaskTagsField", () => ({ TaskTagsField: () => null }));
vi.mock("../src/components/connections/ConnectionGrantField", () => ({ ConnectionGrantField: () => null }));
vi.mock("../src/hooks/useSessionCapabilities", () => ({ useSessionCapabilities: () => ({}) }));
vi.mock("../src/api", () => ({
  listProjectWorkflowChoices: vi.fn(async () => ({ workflows: [] })),
  listStandaloneWorkflowChoices: vi.fn(async () => ({ workflows: [] })),
}));

const currentUser = { userId: "owner", username: "owner" } as CurrentUser;
const project = { id: "p", name: "Project P", enabled: true, ownerUserId: "owner", computerId: "c",
  members: [{ agentId: "a", enabled: true, role: "reviewer", roleLevel: "junior" }] } as ProjectRecord;
const agent = { id: "a", displayName: "Ada", executorKind: "codex", enabled: true, supervisorUserId: "owner",
  defaultRole: "implementer", roleLevel: "senior", placements: [{ computerId: "c", desiredState: "active" }] } as UserAgent;
const secondAgent = { id: "b", displayName: "Grace", executorKind: "claude", enabled: true, supervisorUserId: "owner",
  defaultRole: "reviewer", roleLevel: "senior", placements: [{ computerId: "c2", desiredState: "active" }] } as UserAgent;
const standaloneTeam = { id: "t1", name: "Core Team", ownerUserId: "owner", enabled: true, computerId: "c",
  memberAgentIds: ["a"], members: [{ id: "a", displayName: "Ada", executorKind: "codex", enabled: true, availability: "ready" }] } as AgentTeam;
const workflow: ProjectWorkflowChoice = { id: "w", name: "Ship workflow", projectId: "p", enabled: true, stepAgentIds: ["a"] };
const standaloneWorkflow: StandaloneWorkflowChoice = { id: "sw", name: "Standalone release", projectId: null, computerId: "c", enabled: true, stepAgentIds: ["a"] };

function mount(
  initial: TaskBoardFormState,
  custom = [workflow, { ...workflow, id: "foreign", projectId: "q", name: "Foreign workflow" }],
  { agents = [agent], teams = [] as AgentTeam[], standalone = [standaloneWorkflow] as StandaloneWorkflowChoice[] } = {},
) {
  const submit = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["workflows", "choices", "p"], { workflows: custom });
  client.setQueryData(["workflows", "choices", "standalone"], { workflows: standalone });
  function Editor() {
    const [form, setForm] = useState(initial);
    return <TaskDrawer open form={form} formBaseline={initial.id ? initial : null} projects={[project]} logicalAgents={agents} teams={teams} saving={false}
      title="Edit" subtitle="" projectChoice="optional" onClose={vi.fn()} onChange={setForm} onSubmit={(_, auto) => auto ? submit(form, auto) : submit(form)} />;
  }
  const view = render(<QueryClientProvider client={client}><Editor /></QueryClientProvider>);
  return { ...view, submit };
}

it.each(["backlog", "routine"] as const)("repairs a saved stale Workflow in the %s editor", async variant => {
  const form = variant === "backlog" ? emptyBacklogForm(currentUser) : { ...emptyRoutineForm(currentUser), routineTriggers: [] };
  const { container, submit } = mount({ ...form, id: "saved", title: "Work", projectId: "p", assignedWorkflowId: "removed" });
  expect((await screen.findByRole("alert")).textContent).toContain("workflow.unavailable_selection");
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("combobox", { name: "workflow.select_workflow" }));
  expect(screen.queryByRole("option", { name: /Foreign workflow/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Ship workflow/ }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(screen.queryByText("workflow.optional_team")).toBeNull();
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).toHaveBeenCalledOnce();
});

it.each(["backlog", "routine"] as const)("shows the Agent's profile role and level when assigning a %s", variant => {
  const form = variant === "backlog" ? emptyBacklogForm(currentUser) : { ...emptyRoutineForm(currentUser), routineTriggers: [] };
  mount({ ...form, title: "Work", projectId: "p" });
  const choice = screen.getByRole("option", { name: /Ada/ });
  expect(choice.textContent).toContain("role_levels.badge_senior");
  expect(choice.textContent).toContain("admin.v2.agent_role.implementer");
  fireEvent.click(choice);
  const triggerText = screen.getByRole("combobox", { name: "backlog.assignment_label" }).textContent;
  expect(triggerText).toContain("role_levels.badge_senior");
  expect(triggerText).toContain("admin.v2.agent_role.implementer");
});

it("chooses between Project Agents and Workflows from one new task picker", () => {
  const { submit } = mount({ ...emptyBacklogForm(currentUser), title: "Work", projectId: "p" });
  const picker = screen.getByRole("combobox", { name: "backlog.assignment_label" });
  expect(picker.textContent).toContain("backlog.assign_later");
  expect(screen.getAllByText("backlog.assign_later")).toHaveLength(2); // Trigger and roster option.
  expect(screen.queryByRole("combobox", { name: "workflow.select_workflow" })).toBeNull();

  fireEvent.click(screen.getByRole("radio", { name: /^workflow\.workflows/ }));
  expect(screen.queryByRole("option", { name: /Ada|Foreign workflow/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Ship workflow/ }));
  expect(picker.textContent).toContain("Ship workflow");
  fireEvent.click(screen.getByRole("button", { name: "backlog.create_task" }));
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAgentId: "", assignedWorkflowId: "w" }));

  fireEvent.click(screen.getByRole("radio", { name: /^backlog\.agents_section/ }));
  expect(picker.textContent).toContain("Ship workflow");
  fireEvent.click(screen.getByRole("option", { name: /Ada/ }));
  expect(picker.textContent).toContain("Ada");
  fireEvent.click(screen.getByRole("button", { name: "backlog.create_task" }));
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAgentId: "a", assignedWorkflowId: "" }));
});

it("offers an Agent or a Workflow in a new automation", async () => {
  mount({ ...emptyRoutineForm(currentUser), routineTriggers: [], title: "Work", projectId: "p" });
  const agentKind = screen.getByRole("radio", { name: "backlog.assignment_kind_agent" });
  const workflowKind = screen.getByRole("radio", { name: "backlog.assignment_kind_workflow" });
  expect(agentKind.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("combobox", { name: "workflow.select_workflow" })).toBeNull();

  fireEvent.click(workflowKind);
  await waitFor(() => expect(workflowKind.getAttribute("aria-checked")).toBe("true"));
  // The agent picker gives way; the workflow picker offers workflows only.
  expect(screen.queryByText("backlog.assign_later")).toBeNull();
  fireEvent.click(screen.getByRole("combobox", { name: "workflow.select_workflow" }));
  expect(screen.queryByRole("option", { name: "workflow.project_default_agents" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Ship workflow/ }));
  expect(screen.getByRole("combobox", { name: "workflow.select_workflow" }).textContent).toContain("Ship workflow");

  // Back to Agent drops the workflow rather than keeping both.
  fireEvent.click(agentKind);
  await waitFor(() => expect(screen.queryByRole("combobox", { name: "workflow.select_workflow" })).toBeNull());
  fireEvent.click(workflowKind);
  await waitFor(() => expect(screen.getByRole("combobox", { name: "workflow.select_workflow" }).textContent).toContain("workflow.choose"));
});

it.each(["backlog", "routine"] as const)("offers no predefined choices in an empty Project catalog (%s)", async variant => {
  const form = variant === "backlog" ? emptyBacklogForm(currentUser) : { ...emptyRoutineForm(currentUser), routineTriggers: [] };
  mount({ ...form, title: "Work", projectId: "p" }, []);
  fireEvent.click(screen.getByRole("radio", { name: variant === "backlog" ? /^workflow\.workflows/ : "backlog.assignment_kind_workflow" }));
  expect(screen.queryByRole("option", { name: /collab_style\.(build_review|lead_led|pipeline)/ })).toBeNull();
});

it("opens a saved Workflow assignment on the Workflow side", () => {
  mount({ ...emptyBacklogForm(currentUser), id: "saved", title: "Work", projectId: "p", assignedWorkflowId: "w" });
  expect(screen.getByRole("radio", { name: "backlog.assignment_kind_workflow" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("combobox", { name: "workflow.select_workflow" }).textContent).toContain("Ship workflow");
});

it("keeps a migrated standalone assignment without offering it for reuse", () => {
  const migrated = { ...standaloneWorkflow, id: "legacy", name: "Migrated delivery", kind: "predefined" as const };
  const { container, submit } = mount({
    ...emptyBacklogForm(currentUser), id: "saved", title: "Work", computerId: "c", assignedWorkflowId: migrated.id,
  }, [], { standalone: [standaloneWorkflow, migrated] });
  const picker = screen.getByRole("combobox", { name: "workflow.select_workflow" });
  expect(picker.textContent).toContain(migrated.name);
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedWorkflowId: migrated.id }));
  fireEvent.click(picker);
  expect(screen.queryByRole("option", { name: /Migrated delivery/ })).toBeNull();
  expect(screen.getByRole("option", { name: /Standalone release/ })).toBeTruthy();
});

it.each(["backlog", "routine"] as const)("keeps or replaces a saved predefined Workflow in the %s editor", async variant => {
  const form = variant === "backlog" ? emptyBacklogForm(currentUser) : { ...emptyRoutineForm(currentUser), routineTriggers: [] };
  const { container, submit } = mount({ ...form, id: "saved", title: "Work", projectId: "p", assignedWorkflowId: "preset:build_review" });
  const picker = screen.getByRole("combobox", { name: "workflow.select_workflow" });
  expect(picker.textContent).toContain("collab_style.build_review");
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedWorkflowId: "preset:build_review" }));
  fireEvent.click(picker);
  expect(screen.queryByRole("option", { name: /collab_style\.(build_review|lead_led|pipeline)/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Ship workflow/ }));
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedWorkflowId: "w" }));
});

it("clears Workflow assignment when an Automation leaves its Project", async () => {
  const { submit } = mount({ ...emptyRoutineForm(currentUser), title: "Automation", routineTriggers: [], projectId: "p", assignedWorkflowId: "w" });
  fireEvent.click(screen.getByRole("combobox", { name: "project.project" }));
  fireEvent.click(screen.getByRole("option", { name: "issues.no_project" }));
  expect(screen.queryByRole("combobox", { name: "workflow.select_workflow" })).toBeNull();
  expect(screen.queryByText("workflow.unavailable_selection")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "routine.create" }));
  expect(submit).toHaveBeenCalledOnce();
});

it("chooses between all available Agents and standalone Workflows from one new standalone task picker", () => {
  const { submit } = mount(
    { ...emptyBacklogForm(currentUser), title: "Standalone work" },
    [workflow],
    { agents: [agent, secondAgent], teams: [standaloneTeam] },
  );
  const picker = screen.getByRole("combobox", { name: "backlog.assignment_label" });
  expect(picker.textContent).toContain("backlog.assign_later");
  expect(screen.getByRole("option", { name: /Ada/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /Grace/ })).toBeTruthy();
  expect(screen.queryByRole("radio", { name: /^backlog\.teams_section/ })).toBeNull();
  expect(screen.queryByRole("option", { name: /Core Team/ })).toBeNull();

  fireEvent.click(screen.getByRole("option", { name: /Grace/ }));
  expect(picker.textContent).toContain("Grace");
  fireEvent.click(screen.getByRole("button", { name: "backlog.create_task" }));
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAgentId: "b", assignedTeamId: "", assignedWorkflowId: "" }));

  fireEvent.click(screen.getByRole("radio", { name: /^workflow\.workflows/ }));
  expect(screen.queryByRole("option", { name: /Grace|Ship workflow/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Standalone release/ }));
  expect(picker.textContent).toContain("Standalone release");
  fireEvent.click(screen.getByRole("button", { name: "backlog.create_task" }));
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAgentId: "", assignedTeamId: "", assignedWorkflowId: "sw" }));
});

it("offers an Agent | Workflow switch when editing a saved standalone task", async () => {
  const { submit } = mount(
    { ...emptyBacklogForm(currentUser), id: "saved", title: "Saved standalone" },
    [workflow],
    { agents: [agent, secondAgent], teams: [standaloneTeam] },
  );
  const agentKind = screen.getByRole("radio", { name: "backlog.assignment_kind_agent" });
  const workflowKind = screen.getByRole("radio", { name: "backlog.assignment_kind_workflow" });
  expect(agentKind.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("radio", { name: "backlog.assignment_kind_team" })).toBeNull();

  fireEvent.click(workflowKind);
  await waitFor(() => expect(workflowKind.getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("combobox", { name: "workflow.select_workflow" }));
  expect(screen.queryByRole("option", { name: /Ship workflow/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Standalone release/ }));
  fireEvent.click(screen.getByRole("button", { name: "backlog.save_task" }));
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ assignedWorkflowId: "sw", assignedTeamId: "", assignedAgentId: "" }));
});

// Keep selection semantics while leaving popup positioning to browser tests.
vi.mock("@/components/ui/select", () => {
  const Context = createContext<any>({});
  return {
    Select: ({ children, value, onValueChange, disabled }: any) => <Context.Provider value={{ value, onValueChange, disabled }}>{children}</Context.Provider>,
    SelectTrigger: ({ children, id, ...rest }: any) => <button type="button" role="combobox" id={id} aria-label={rest["aria-label"]} aria-labelledby={rest["aria-labelledby"]}>{children}</button>,
    SelectValue: ({ children }: any) => { const { value } = useContext(Context); return <span>{typeof children === "function" ? children(value) : children}</span>; },
    SelectContent: ({ children, header }: any) => <div>{header}{children}</div>,
    SelectGroup: ({ children }: any) => <div>{children}</div>,
    SelectItem: ({ children, value, disabled }: any) => { const choice = useContext(Context); return <button type="button" role="option" disabled={disabled || choice.disabled} onClick={() => { if (value !== choice.value) choice.onValueChange(value); }}>{children}</button>; },
  };
});

it("keeps Auto opt-in and submits the Project role shown in the new task drawer", () => {
  const { container, submit } = mount({ ...emptyBacklogForm(currentUser), projectId: "p", title: "Review API" },
    undefined, { agents: [{ ...agent, availability: "ready" }] });
  const picker = screen.getByRole("combobox", { name: "backlog.assignment_label" });
  expect(picker.textContent).toContain("backlog.assign_later");
  fireEvent.click(screen.getByRole("option", { name: "auto_task.auto" }));
  expect(picker.textContent).toContain("auto_task.auto");
  expect(container.querySelector(".quick-task-summary")?.textContent).toContain("Ada");
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ autoPlan: "auto" }), { assignedAgentId: "a" });
  fireEvent.click(screen.getByRole("option", { name: "backlog.assign_later" }));
  expect(container.querySelector(".quick-task-summary")).toBeNull();
  expect(picker.textContent).toContain("backlog.assign_later");
});

it("blocks Auto without a scope and requires a waiver for an explicit missing review", () => {
  const { container, submit, unmount } = mount({ ...emptyBacklogForm(currentUser), title: "Fix API and review" });
  fireEvent.click(screen.getByRole("option", { name: "auto_task.auto" }));
  expect(screen.getByText("auto_task.choose_scope")).toBeTruthy();
  fireEvent.submit(container.querySelector("form")!);
  expect(submit).not.toHaveBeenCalled();
  unmount();
  const scoped = mount({ ...emptyBacklogForm(currentUser), computerId: "c", title: "Fix API and review" },
    undefined, { agents: [{ ...agent, availability: "ready" }] });
  fireEvent.click(screen.getByRole("option", { name: "auto_task.auto" }));
  fireEvent.submit(scoped.container.querySelector("form")!);
  expect(scoped.submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("auto_task.skip_review"));
  fireEvent.submit(scoped.container.querySelector("form")!);
  expect(scoped.submit).toHaveBeenCalledWith(expect.anything(), { assignedAgentId: "a" });
});

it.each(["backlog", "routine"] as const)("does not offer Auto on a saved %s", variant => {
  const form = variant === "backlog" ? emptyBacklogForm(currentUser) : emptyRoutineForm(currentUser);
  mount({ ...form, id: "saved", projectId: "p", title: "Work" });
  expect(screen.queryByRole("option", { name: "auto_task.auto" })).toBeNull();
});

"use client";

import "../../styles/features/form-options.css";
import "../../styles/features/task-drawer.css";
import "../../styles/features/quick-task-composer.css";
import { useAutoTaskPlan, type TemporaryPlan } from "../composer/useAutoTaskPlan";
import { TaskPlan } from "../composer/TaskPlan";

import { RequiredFilesField } from "./RequiredFilesField";
import { parseRequiredFiles } from "../../lib/taskDelivery";
import { TriggerKindField, EventTriggerFields } from "./AutomationTriggerFields";
import { AutomationPauseBanner } from "./AutomationPauseBanner";
import { ScheduleFields } from "./ScheduleFields";
import { WebhookSecretPanel } from "./WebhookSecretPanel";
import { GitHubIssueSource } from "../GitHubIssueSource";
import type { useComputerOptions } from "../../hooks/useComputerOptions";
import { ComputerSelect } from "../ComputerSelect";
import { ComputerOptionsFeedback } from "../computer/ComputerOptionsFeedback";
import { TaskTagsField } from "./TaskTagsField";
import { TaskAttachmentsField } from "./TaskAttachmentsField";
import { ConnectionGrantField } from "../connections/ConnectionGrantField";
import { ConnectionTriggerFields, useWorkAccess } from "./ConnectionTriggerFields";
import { validConnectionGrants } from "../../api-client/connections";
import { ReportSettings } from "./ReportSettings";
import { describeTrigger, triggerError } from "../../lib/automationTrigger";
import { useSessionCapabilities } from "../../hooks/useSessionCapabilities";
import { isSubmitChord, submitShortcutLabel } from "../../lib/shortcuts";
import { DatePicker } from "@/components/ui/date-picker";
import { ProjectWorkflowSelect } from "../workflow/ProjectWorkflowSelect";
import { WorkflowComputerCompatibility } from "../workflow/WorkflowComputerCompatibility";
import { useProjectWorkflowChoices, useStandaloneWorkflowChoices } from "../../hooks/useProjectWorkflows";
import { useQuery } from "@tanstack/react-query";
import { projectDirectoryOptions } from "../../hooks/projectQueries";
import { WorkflowSelect } from "../workflow/WorkflowSelect";
import {
  predefinedStyle,
  projectWorkflowOptions,
  projectWorkflowSelectionIssue,
  standaloneWorkflowOptions,
  standaloneWorkflowSelectionIssue,
  workflowSelectionIssue,
  type ProjectWorkflowOption,
} from "../../lib/workflowSelection";
import { useKeyChange } from "../../hooks/useKeyChange";
import { AssignmentKindSwitch, type AssignmentKind } from "./AssignmentKindSwitch";
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Field } from "@/components/ui/field";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AiAcceptanceFields } from "./AiAcceptanceFields";
import { ChoiceGroup } from "@/components/ui/choice-group";
import { useSkillMenu } from "../composer/useSkillMenu";
import { Textarea } from "@/components/ui/textarea";
import type { DaemonNodeMonitorRecord, AgentTeam, UserAgent, ProjectListItem, RoutineTrigger, TaskPriority } from "../../types";
import { TASK_PRIORITIES } from "../../lib/backlog";
import { taskAssignmentOptions } from "../../lib/taskAssignment";
import {
  NEW_TASK_ACCEPTANCE_POLICY,
  clearTaskAssignment,
  taskAssignmentUnchanged,
  taskAssignmentValue,
  teamAssignmentPatch,
  type AutoTaskAssignment,
  type BacklogTaskFormState,
  type RoutineTaskFormState,
  type TaskBoardFormState,
} from "../../lib/taskBoardForm";
import { Drawer } from "@/components/ui/Drawer";
import {
  AssignmentField,
  type AgentView,
  type TeamView,
} from "../assignment/AssignmentField";

type TaskDrawerProps = {
  open: boolean;
  form: TaskBoardFormState;
  formBaseline?: TaskBoardFormState | null;
  logicalAgents: UserAgent[];
  teams?: AgentTeam[];
  projects?: ProjectListItem[];
  nodes?: DaemonNodeMonitorRecord[];
  /** Every tag already in use on the page, offered while typing one. */
  tagSuggestions?: readonly string[];
  onCreateProject?: () => void;
  saving: boolean;
  saveError?: string | null;
  title: string;
  subtitle: string;
  deleting?: boolean;
  /** Field that receives focus when the drawer opens. Quick-assign actions pass "assignment". */
  initialFocus?: "title" | "assignment";
  onClose: () => void;
  onChange: (next: TaskBoardFormState) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>, auto?: AutoTaskAssignment) => void;
  onDelete?: () => void;
  /** Fires after the drawer's exit animation completes — release form state here. */
  onClosed?: () => void;
  /** Stacking order — 1 when the form opens above a record drawer. */
  layer?: number;
  /**
   * How the project field behaves. `required` (the default for a new issue)
   * insists on one; `optional` (the default for a new automation) also offers
   * "No project" — for an issue that means intake, which cannot take an agent
   * or run until triage moves it into a project;
   * `locked` (the default once saved) only names it, because a project is
   * where work runs and moving run work would strand its thread.
   */
  routineComputers?: ReturnType<typeof useComputerOptions>;
  projectChoice?: "required" | "optional" | "locked";
};

/**
 * Whether choosing an agent or team turns the automation on. A Relay pause
 * stays put — re-pointing a runaway or failing automation must not re-arm
 * it — unless the pause was for having no target, which this choice fixes.
 */
function activatesOnAssign(form: TaskBoardFormState): boolean {
  if (form.variant !== "routine") return false;
  return form.routineState !== "paused_by_relay" || form.routinePauseReason === "no_target";
}

/** The Select value that stands for "no project" — Select has no null item. */
const NO_PROJECT = "__none__";

function TaskDueField({ form, onChange }: {
  form: BacklogTaskFormState;
  onChange: (next: TaskBoardFormState) => void;
}) {
  const { t } = useTranslation();
  const dueLabelId = useId();
  return (
    <Field label={t("backlog.due")} wrapper="div" labelId={dueLabelId}>
      <DatePicker
        labelId={dueLabelId}
        name="backlog-due-date"
        value={form.dueDate}
        onValueChange={(dueDate) => onChange({ ...form, dueDate })}
      />
    </Field>
  );
}

/** Trigger, filters, schedule controls, and the enabled switch. */
function RoutineSchedule({ form, onChange, logicalAgents, teams, projects }: {
  form: RoutineTaskFormState; onChange: (next: TaskBoardFormState) => void;
  logicalAgents: UserAgent[]; teams: AgentTeam[]; projects: ProjectListItem[];
}) {
  const { t } = useTranslation();
  const { automationTriggers } = useSessionCapabilities();
  const triggerLabelId = useId();
  const enabledHintId = useId();
  const active = form.routineState === "active";
  const cannotEnable = !form.projectId && !form.assignedAgentId && !form.assignedTeamId && !form.assignedWorkflowId && !active;
  const triggers = form.routineTriggers;
  const setTriggers = (routineTriggers: RoutineTrigger[]) => onChange({ ...form, routineTriggers });
  const setOnly = (trigger: RoutineTrigger) => setTriggers([trigger]);
  const [trigger] = triggers;
  return (
    <fieldset className="adm-form-section task-drawer-schedule" tabIndex={-1}>
      <legend className="adm-form-legend" id={triggerLabelId}>{t("routine.schedule")}</legend>
      {triggers.length > 1 ? (
        /* Several triggers come from the API; this form edits one. They are
           listed and saved back untouched rather than silently cut to one. */
        <div className="task-drawer-form-grid">
          <ul className="trigger-filters-wide">
            {triggers.map((item, index) => <li key={index}>{describeTrigger(item, t)}</li>)}
          </ul>
          <p className="adm-form-hint trigger-filters-wide">{t("automation.multi_trigger_readonly")}</p>
        </div>
      ) : (
        <div className="task-drawer-form-grid">
          {/* What starts it comes first: every field below depends on it. */}
          <TriggerKindField labelId={triggerLabelId} triggers={triggers} triggersEnabled={automationTriggers} onChange={setTriggers} />
          {trigger?.kind === "schedule" ? (
            <ScheduleFields schedule={trigger.schedule} onChange={(schedule) => setOnly({ kind: "schedule", schedule })} />
          ) : null}
          {trigger ? (
            <EventTriggerFields trigger={trigger} agents={logicalAgents} teams={teams} projects={projects} onChange={setOnly} />
          ) : null}
          {trigger?.kind === "webhook" ? <WebhookSecretPanel key={form.id ?? "new"} taskId={form.id} /> : null}
          {!trigger ? <p className="adm-form-hint">{t("automation.manual_hint")}</p> : null}
        </div>
      )}
      <AutomationPauseBanner task={form} />
      {!form.id && cannotEnable ? null : <div className="routine-toggle">
        <span className="routine-toggle-text label-stack">
          <Label render={<span />}>{t("routine.enabled")}</Label>
          <span className="adm-form-hint" id={enabledHintId}>
            {t(cannotEnable ? "routine.enabled_needs_target" : "routine.enabled_hint")}
          </span>
        </span>
        <Switch
          name={`${form.variant}-enabled`}
          checked={active}
          disabled={cannotEnable}
          /* Turning it on is also how an owner resumes a Relay pause. */
          onCheckedChange={(checked) => onChange({ ...form, routineState: checked ? "active" : "paused" })}
          aria-label={t("routine.enabled")}
          aria-describedby={enabledHintId}
        />
      </div>}
    </fieldset>
  );
}

export function TaskDrawer({
  open,
  form,
  formBaseline = null,
  logicalAgents,
  teams = [],
  projects: suppliedProjects = [],
  nodes,
  tagSuggestions,
  onCreateProject,
  saving,
  saveError,
  title,
  subtitle,
  deleting = false,
  routineComputers,
  initialFocus = "title",
  onClose,
  onChange,
  onSubmit,
  onDelete,
  onClosed,
  layer,
  // An automation need not belong to a project: without one, its runs share
  // the automation's own workspace.
  projectChoice = form.id ? "locked" : form.variant === "routine" ? "optional" : "required",
}: TaskDrawerProps) {
  const { t } = useTranslation();
  const formId = useId();
  const priorityLabelId = useId();
  const fieldPrefix = form.variant;
  const acceptanceLabelId = useId();
  const permissionLabelId = useId();
  const permissionHintId = useId();
  const assignmentFieldId = `${fieldPrefix}-assignment`;
  const assignmentSummaryId = `${fieldPrefix}-assignment-summary`;
  const creatingTask = form.variant === "backlog" && !form.id;
  const busy = saving || deleting;
  const [projectOpen, setProjectOpen] = useState(false);
  const projectDirectory = useQuery({ ...projectDirectoryOptions(), enabled: open && projectOpen && form.variant === "backlog" && Boolean(form.id) && projectChoice !== "locked" });
  const projects = form.variant === "backlog" && form.id && projectChoice !== "locked"
    ? projectDirectory.data ?? suppliedProjects : suppliedProjects;
  const project = projects.find((item) => item.id === form.projectId);
  /* What the reader chose to assign before choosing who. A saved agent, team,
     or workflow decides it; with none, the switch remembers the choice until
     the drawer opens on another record or switches between Project and
     standalone scope. */
  const [kindChoice, setKindChoice] = useState<AssignmentKind>("agent");
  const [editor, setEditor] = useState<TemporaryPlan>();
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const assignmentKind: AssignmentKind = form.assignedWorkflowId && !form.assignedTeamId
    ? "workflow"
    : form.assignedTeamId || form.assignedAgentId
      ? "agent"
      : kindChoice === "workflow"
        ? "workflow"
        : "agent";
  const workflowQuery = useProjectWorkflowChoices(project?.id, open && Boolean(project)
    && (assignmentKind === "workflow" || (creatingTask && assignmentOpen)));
  const standaloneWorkflowQuery = useStandaloneWorkflowChoices(open && !project
    && (assignmentKind === "workflow" || (creatingTask && assignmentOpen) || Boolean(form.assignedWorkflowId)));
  const activeWorkflowQuery = project ? workflowQuery : standaloneWorkflowQuery;
  const availableProjects = projects.filter((item) => item.enabled && !item.archivedAt);
  const computerLabelId = useId();
  const projectLabelId = useId();
  const projectErrorId = useId();
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const [projectError, setProjectError] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [attachmentsUploading, setAttachmentsUploading] = useState(false);
  // A saved record opens its options because changing them is a common edit.
  const [moreOpen, setMoreOpen] = useState(Boolean(form.id));
  useKeyChange(`${open}:${form.id ?? ""}`, () => {
    setEditor(undefined);
    setKindChoice("agent");
    setAssignmentOpen(false);
    setAttachmentsUploading(false);
    setMoreOpen(Boolean(form.id));
  });
  const automation = form.variant === "routine";
  const delivery = parseRequiredFiles(form.variant === "backlog" ? form.requiredFiles : undefined);
  const acceptancePolicy = delivery.paths.length ? "human" : form.acceptancePolicy ?? NEW_TASK_ACCEPTANCE_POLICY;
  const permissionLabel = t(form.permissionMode === "yolo" ? "backlog.permission_yolo" : "backlog.permission_ask");
  const settingsSummary = creatingTask ? permissionLabel : [
    t(`backlog.acceptance_${acceptancePolicy}`),
    t(`backlog.priorities.${form.priority}`),
    permissionLabel,
    ...(form.tags.length ? [t("backlog.more_options_tags", { count: form.tags.length })] : []),
  ].join(" · ");
  // The submit button names the action it performs, not a generic "Confirm".
  const submitLabel = form.id
    ? t(form.variant === "routine" ? "routine.save" : "backlog.save_task")
    : t(form.variant === "routine" ? "routine.create" : "backlog.create_task");

  function updateBase(patch: Partial<TaskBoardFormState>): void {
    onChange({ ...form, ...(creatingTask && "assignedAgentId" in patch ? { autoPlan: undefined } : {}), ...patch } as TaskBoardFormState);
  }

  function assignWorkflow(assignedWorkflowId: string): void {
    updateBase({
      assignedWorkflowId,
      assignedAgentId: "",
      assignedAgent: "",
      assignedTeamId: "",
      collaborationStyle: null,
      ...(activatesOnAssign(form) ? { routineState: "active" as const } : {}),
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!form.title.trim()) {
      setTitleError(t("backlog.title_required"));
      // Move focus to the field at fault — the error is inline, but a reader
      // who submitted from the footer has to be taken back to it.
      event.currentTarget
        .querySelector<HTMLInputElement>(`[name="${fieldPrefix}-title"]`)
        ?.focus();
      return;
    }
    if (projectChoice === "required" && (!project || !project.enabled || project.archivedAt)) {
      setProjectError(true);
      projectTriggerRef.current?.focus();
      return;
    }
    if (form.variant === "routine" && form.routineTriggers.some(triggerError)) {
      const schedule = event.currentTarget.querySelector<HTMLElement>(".task-drawer-schedule");
      const invalidControl = schedule?.querySelector<HTMLElement>('[aria-invalid="true"]');
      const focusTarget = invalidControl?.matches("input, button")
        ? invalidControl : invalidControl?.querySelector<HTMLElement>("button") ?? schedule;
      focusTarget?.focus();
      return;
    }
    if (autoBlocked || access.warning || !validConnectionGrants(form.connectionGrants) || attachmentsUploading
      || delivery.error || workflowIssue || (form.assignedAgentId && !selectedAgent)) {
      const alert = event.currentTarget.querySelector<HTMLElement>('[role="alert"], [aria-invalid="true"]');
      alert?.scrollIntoView?.({ block: "nearest" });
      alert?.focus();
      return;
    }
    if (autoPlan) {
      onSubmit(event, { assignedAgentId: directAgentId, ...(temporarySteps && { temporaryWorkflowSteps: temporarySteps }) });
    } else onSubmit(event);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>): void {
    const { key, metaKey, ctrlKey, altKey } = event;
    if (busy || !isSubmitChord({ key, metaKey, ctrlKey, altKey, isComposing: event.nativeEvent.isComposing })) return;
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }

  const { agents: agentOptions, teams: teamOptions } = taskAssignmentOptions({
    project,
    computerId: form.computerId,
    agents: logicalAgents,
    teams,
    assigneeUserId: form.assigneeUserId,
    assignedAgentId: form.assignedAgentId,
    assignedTeamId: form.assignedTeamId,
    allowWorkflowSelection: true,
  });
  const selectedAgent = agentOptions.find((agent) => agent.id === form.assignedAgentId);
  const selectedTeam = teamOptions.find((team) => team.id === form.assignedTeamId);
  const selectedWorkflow = activeWorkflowQuery.data?.workflows.find(workflow => workflow.id === form.assignedWorkflowId);
  const autoPlan = creatingTask ? form.autoPlan : undefined;
  const custom = autoPlan === "auto" ? undefined : autoPlan;
  const targetComputer = form.projectId ? project?.computerId : form.computerId;
  const { scopeKey, plan, candidates, reviewNotice, planBlocked, directAgentId, temporarySteps, hasReview, supportsReview } = useAutoTaskPlan({
    draft: form, auto: autoPlan === "auto", custom, project, computerId: targetComputer, agentOptions,
    assigneeUserId: form.assigneeUserId, runtimeNodes: nodes, busy,
  });
  const editing = editor?.scope === scopeKey ? editor.steps : undefined;
  const reviewers = directAgentId && !temporarySteps ? candidates.filter(agent => agent.id !== directAgentId) : [];
  const aiBlocked = !form.startedAt && acceptancePolicy === "ai"
    && !reviewers.some(agent => agent.id === form.aiAcceptance?.agentId);
  const autoBlocked = aiBlocked || Boolean(autoPlan && (!targetComputer || editing || planBlocked || (hasReview && !supportsReview)));
  const participants = autoPlan ? plan.map(step => step.agentId) : selectedWorkflow?.stepAgentIds ?? selectedTeam?.memberAgentIds;
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const skills = useSkillMenu(form.description, description => updateBase({ description }), descriptionRef,
    participants ?? [form.assignedAgentId || null], form.projectId ?? undefined, true);
  const access = useWorkAccess(form, project?.computerId ?? form.computerId ?? selectedAgent?.computerId ?? selectedTeam?.computerId,
    selectedAgent ? [selectedAgent] : logicalAgents.filter(agent => participants?.includes(agent.id)));
  /* Both Project and standalone work run with one Agent or one Workflow.
     Creating a task offers both sides in one compact tabbed picker; editing
     or creating an automation uses the segmented switch above the picker. */
  const offersWorkflow = !form.assignedTeamId;
  const offersKindSwitch = !creatingTask;
  const projectAgentIds = project?.members.filter(member => member.enabled && member.agentId !== project.botAgentId).map(member => member.agentId);
  const teamWorkflowIssue = workflowSelectionIssue(selectedTeam,
    form.assignedWorkflowId || (form.collaborationStyle ? `preset:${form.collaborationStyle}` : null), project?.id, projectAgentIds);
  const projectWorkflows = project ? projectWorkflowOptions(project, workflowQuery.isError ? [] : workflowQuery.data?.workflows) : [];
  const standaloneWorkflows = !project
    ? standaloneWorkflowOptions(standaloneWorkflowQuery.isError ? [] : standaloneWorkflowQuery.data?.workflows, form.computerId, logicalAgents)
    : [];
  const workflowChoices: ProjectWorkflowOption[] = project ? projectWorkflows : standaloneWorkflows;
  const savedStandalonePreset = !project ? standaloneWorkflowQuery.data?.workflows.find(workflow =>
    workflow.id === form.assignedWorkflowId && workflow.kind === "predefined") : undefined;
  const selectedWorkflowIssue = form.assignedWorkflowId && !form.assignedWorkflowId.startsWith("temporary:")
    ? (project
      ? projectWorkflowSelectionIssue(form.assignedWorkflowId, projectWorkflows)
      : standaloneWorkflowSelectionIssue(form.assignedWorkflowId, standaloneWorkflows))
    : null;
  const selectionIssue = form.assignedTeamId ? (Boolean(project) || !selectedTeam || teamWorkflowIssue) : selectedWorkflowIssue;
  const assignmentUnchanged = taskAssignmentUnchanged(form, formBaseline);
  const keepingLegacyWorkflow = assignmentUnchanged && (selectionIssue === "workflow_retired"
    || Boolean(savedStandalonePreset || (project && predefinedStyle(form.assignedWorkflowId))));
  const workflowIssue = keepingLegacyWorkflow ? null : selectionIssue;
  const showAssignment = !creatingTask || projectChoice !== "required" || Boolean(project || form.computerId
    || form.assignedAgent || form.assignedAgentId || form.assignedTeamId || form.assignedWorkflowId);

  // A saved task can reference an agent/team that has since been deleted or is
  // no longer in the fetched roster. Fall back to the executor kind the task
  // still carries so the trigger and summary render a named placeholder with
  // the right glyph, instead of leaking the raw `agent:<id>` value.
  const assignedTeamView: TeamView | undefined = form.assignedTeamId
    ? selectedTeam ?? { name: t("backlog.assignment_unavailable_team"), members: [], lead: null, enabled: false }
    : undefined;
  const assignedAgentView: AgentView | undefined = !assignedTeamView && form.assignedAgentId
    ? selectedAgent
      ?? (form.assignedAgent
        ? {
            displayName: t("backlog.assignment_unavailable_agent"),
            executorKind: form.assignedAgent,
            enabled: false,
            availability: "offline",
          }
        : undefined)
    : undefined;

  const assignmentField = <AssignmentField
        fieldId={assignmentFieldId}
        summaryId={assignmentSummaryId}
        autoFocus={initialFocus === "assignment"}
        compact={creatingTask}
        onAuto={creatingTask ? () => updateBase({
          assignedAgent: "", assignedAgentId: "", assignedTeamId: "", assignedWorkflowId: "",
          collaborationStyle: null, autoPlan: "auto",
        }) : undefined}
        value={autoPlan ? "__auto__" : creatingTask && form.assignedWorkflowId && !form.assignedTeamId ? `workflow:${form.assignedWorkflowId}` : taskAssignmentValue(form)}
        agents={agentOptions}
        teams={teamOptions}
        hideAgents={false}
        hideTeams={true}
        selectedAgent={assignedAgentView}
        selectedTeam={assignedTeamView}
        emptyHint={t(form.variant === "backlog" ? "backlog.unassigned_backlog_hint" : "backlog.unassigned_routine_hint")}
        workflows={creatingTask && offersWorkflow ? workflowChoices : undefined}
        workflowMessage={activeWorkflowQuery.isError ? t("workflow.load_failed") : activeWorkflowQuery.isPending ? t("workflow.loading") : undefined}
        workflowAction={!project ? { label: t("workflows.create_action"), href: "/workflows?dialog=create" } : undefined}
        onOpenChange={creatingTask && offersWorkflow ? setAssignmentOpen : undefined}
        switcher={offersKindSwitch ? (
          <AssignmentKindSwitch value={assignmentKind} secondKind="workflow" disabled={saving} onChange={(kind) => {
            setKindChoice(kind);
            if (kind !== assignmentKind && (form.assignedAgentId || form.assignedTeamId || form.assignedWorkflowId)) {
              onChange(clearTaskAssignment(form));
            }
          }} />
        ) : undefined}
        alternate={!creatingTask && offersWorkflow && assignmentKind === "workflow" ? (
          <ProjectWorkflowSelect triggerId={assignmentFieldId}
            workflows={workflowChoices}
            value={form.assignedWorkflowId || ""}
            onChange={assignWorkflow}
            disabled={saving} loading={activeWorkflowQuery.isPending} failed={activeWorkflowQuery.isError}
            currentName={savedStandalonePreset?.name} issue={keepingLegacyWorkflow ? null : selectedWorkflowIssue}
            hintKey={project ? "workflow.optional_assignment_hint" : "workflows.task_assignment_hint"}
            onRetry={() => void activeWorkflowQuery.refetch()} />
        ) : undefined}
        onSelect={(selection) => {
          if (selection.kind === "none") {
            onChange(clearTaskAssignment(form));
            return;
          }
          if (selection.kind === "workflow") {
            assignWorkflow(selection.id);
            return;
          }
          if (selection.kind === "agent") {
            const logicalAgent = logicalAgents.find((agent) => agent.id === selection.id);
            if (!logicalAgent) return;
            updateBase({
              assignedAgent: logicalAgent.executorKind,
              assignedAgentId: logicalAgent.id,
              assignedTeamId: "",
              assignedWorkflowId: "",
              // An ownerless agent says nothing about who the task is
              // for, so it leaves the assignee as the user chose it.
              assigneeUserId: logicalAgent.supervisorUserId ?? form.assigneeUserId,
              ...(activatesOnAssign(form) ? { routineState: "active" as const } : {}),
            });
            return;
          }
          const team = teams.find((candidate) => candidate.id === selection.id);
          if (team) {
            updateBase({
              ...teamAssignmentPatch(team.id),
              ...(activatesOnAssign(form) ? { routineState: "active" as const } : {}),
            });
          }
        }}
      />;

  const projectField = projectChoice !== "locked" ? (
    <Field
      label={t("project.project")}
      labelId={projectLabelId}
      wrapper="div"
      required={creatingTask && projectChoice === "required"}
      error={projectError ? t("project.required") : undefined}
      errorId={projectErrorId}
    >
      <Select onOpenChange={setProjectOpen} value={form.projectId || (projectChoice === "optional" ? NO_PROJECT : "")} onValueChange={(value) => {
        if (!value) return;
        const projectId = value === NO_PROJECT ? undefined : value;
        if (projectId === form.projectId) return;
        onChange({
          ...clearTaskAssignment(form),
          ...(autoPlan ? { autoPlan: "auto" as const } : {}),
          ...(form.variant === "backlog" && form.id ? { status: projectId || form.status !== "assigned" ? form.status : "backlog" } : {}),
          projectId,
          ...(form.variant === "routine" ? { routineReporting: undefined } : {}),
          ...(projectId ? { computerId: undefined } : {}),
        });
        setProjectError(false);
      }}>
        <SelectTrigger ref={projectTriggerRef} className="w-full" aria-labelledby={projectLabelId}
          aria-required={projectChoice === "required" || undefined} aria-invalid={projectError || undefined}
          aria-describedby={projectError ? projectErrorId : undefined}>
          <SelectValue>{() => project?.name ?? t(projectChoice === "optional" ? "issues.no_project" : "project.choose")}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {projectChoice === "optional" ? <SelectItem value={NO_PROJECT}>{t("issues.no_project")}</SelectItem> : null}
          {availableProjects.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
        </SelectContent>
      </Select>
      {projectOpen && projectDirectory.isFetching ? <p role="status">{t("project.loading")}</p> : null}
      {projectOpen && projectDirectory.isError ? <Alert>{t("project.load_failed")} <Button type="button" variant="ghost" onClick={() => void projectDirectory.refetch()}>{t("workspace.retry")}</Button></Alert> : null}
      {!availableProjects.length && onCreateProject ? <Button type="button" variant="ghost" onClick={onCreateProject}>{t("project.create_action")}</Button> : null}
    </Field>
  ) : project && !creatingTask ? (
    <Field label={t("project.projects")} hint={t(form.variant === "backlog" ? "backlog.project_change_locked" : "project.locked_hint")} wrapper="div">
      <p className="task-drawer-readonly-value">{project.name}</p>
    </Field>
  ) : null;

  const schedule = form.variant === "routine"
    ? <>
        <RoutineSchedule form={form} onChange={onChange} logicalAgents={logicalAgents} teams={teams} projects={projects} />
        {project && <ReportSettings project={project} form={form} onChange={onChange} />}
      </>
    : null;

  return (
    <Drawer
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      subtitle={form.id ? subtitle : creatingTask && projectChoice === "locked" ? project?.name : undefined}
      subtitleMono={Boolean(form.id)}
      width={creatingTask ? "form" : "task"}
      onClosed={onClosed}
      layer={layer}
      footerNotice={saveError || (delivery.error && !moreOpen) ? <Alert variant="boxed">{saveError || t(delivery.error!, { line: delivery.line })}</Alert> : undefined}
      footer={
        <>
          <Button type="button" variant="ghost" size="cta" onClick={onClose} disabled={busy}>
            {t("dialog.cancel")}
          </Button>
          <Button type="submit" form={formId} variant="default" size="cta" loading={saving} disabled={deleting || attachmentsUploading || autoBlocked || Boolean(workflowIssue || delivery.error)}>
            {saving ? t("admin.saving") : submitLabel}
          </Button>
          {creatingTask ? null : (
            <span className="task-drawer-shortcut" aria-hidden="true">
              <kbd className="command-kbd">{submitShortcutLabel()}</kbd> {t("backlog.submit_shortcut")}
            </span>
          )}
        </>
      }
    >
      <form id={formId} className={`adm-form task-board-drawer-form${form.id ? "" : " task-board-drawer-form--create"}`}
        onSubmit={handleSubmit} onKeyDown={handleKeyDown} noValidate>
        {form.externalSource?.synced ? (
          <section>
            <GitHubIssueSource source={form.externalSource} tags={form.tags} />
            <strong>{form.title}</strong>
            <p className="github-issue-body">{form.description}</p>
          </section>
        ) : (
          <>
            <Field label={t("backlog.title_field")} required={!form.id} error={titleError ?? undefined} errorId="task-drawer-title-error">
              <Input
                placeholder={t(form.variant === "routine" ? "routine.title_placeholder" : "backlog.title_placeholder")}
                data-modal-initial-focus={initialFocus === "title" ? "" : undefined}
                name={`${fieldPrefix}-title`}
                autoComplete="off"
                required
                value={form.title}
                onChange={(event) => {
                  updateBase({ title: event.target.value });
                  if (titleError) setTitleError(null);
                }}
                aria-invalid={Boolean(titleError) || undefined}
                aria-describedby={titleError ? "task-drawer-title-error" : undefined}
              />
            </Field>
            {!form.id ? schedule : null}
            <Field label={t("backlog.description")} optional={t("admin.v2.optional")}
              wrapper="div" htmlFor={`${fieldPrefix}-description`}>
              <Textarea
                id={`${fieldPrefix}-description`}
                name={`${fieldPrefix}-description`}
                autoComplete="off"
                value={form.description}
                rows={creatingTask ? 2 : 3}
                ref={descriptionRef}
                {...skills.aria}
                onChange={(event) => {
                  skills.setCaret(event.target.selectionStart);
                  updateBase({ description: event.target.value });
                }}
                onSelect={event => skills.setCaret(event.currentTarget.selectionStart)}
                onBlur={() => skills.setCaret(null)}
                onKeyDown={skills.handleTaskKey}
              />
              {skills.menu}
            </Field>
          </>
        )}
        {form.variant === "backlog" && !form.sourceRoutineId ? (
          <TaskAttachmentsField
            key={`${open}:${form.id ?? "new"}`}
            taskId={form.id}
            attachments={form.attachments ?? []}
            disabled={busy}
            onPendingChange={setAttachmentsUploading}
            onChange={(attachments) => onChange({ ...form, attachments })}
          />
        ) : null}
        {projectField}
        {routineComputers ? (
          <Field label={t("project.computer")} labelId={computerLabelId} wrapper="div" required>
            <ComputerSelect
              options={routineComputers.options}
              value={form.computerId ?? ""}
              onChange={(computerId) => updateBase({ computerId })}
              placeholder={t("project.choose_computer")}
              labelledBy={computerLabelId}
              required
              disabled={busy || routineComputers.isLoading || !routineComputers.options.length}
            />
            <ComputerOptionsFeedback {...routineComputers} empty={!routineComputers.options.length} />
          </Field>
        ) : null}
        {showAssignment ? assignmentField : null}
        {creatingTask && autoPlan && (
          <div className="task-drawer-auto">
            {!targetComputer ? <p className="adm-form-hint">{t("auto_task.choose_scope")}</p>
              : custom && custom.scope !== scopeKey ? <p role="alert">{t("auto_task.scope")}</p>
              : editing || plan.length ? (
                <TaskPlan steps={editing ?? plan} summary={plan} agents={candidates} custom={Boolean(custom)}
                  assignment={null} disabled={busy} editing={Boolean(editing)}
                  onEdit={steps => setEditor(steps ? { scope: scopeKey, steps } : undefined)}
                  onApply={steps => {
                    onChange({ ...form, autoPlan: { scope: scopeKey, steps } });
                    setEditor(undefined);
                  }} />
              ) : form.title.trim() ? <p className="adm-form-hint">{t("auto_task.unavailable")}</p> : null}
            {hasReview && !supportsReview && <p role="alert">{t("workflow.parallel_computer_unsupported")}</p>}
            {reviewNotice}
          </div>
        )}
        {creatingTask && form.assignedWorkflowId && !form.assignedTeamId ? (
          activeWorkflowQuery.isError ? <div role="alert" tabIndex={-1}>
            <p>{t("workflow.load_failed")}</p>
            <Button type="button" variant="ghost" size="dense" onClick={() => void activeWorkflowQuery.refetch()}>{t("workspace.retry")}</Button>
          </div> : selectedWorkflowIssue && !activeWorkflowQuery.isPending ? (
            <p role="alert" tabIndex={-1} className="text-destructive">{t(`workflow.${selectedWorkflowIssue}`)}</p>
          ) : null
        ) : null}
        {(form.assignedAgentId && !selectedAgent) || (form.assignedTeamId && !selectedTeam) ? <p role="alert" tabIndex={-1} className="text-destructive">{t("backlog.assignment_reselect")}</p> : null}
        {/* Directly under the assignment that reveals it: picking a team
            below must not insert a field above where the reader is working. */}
        {selectedTeam ? <Field label={t("workflow.select_workflow")} wrapper="div">
          <WorkflowSelect team={selectedTeam} projectId={project?.id} projectAgentIds={projectAgentIds} restrictToProject inherit disabled={saving}
            allowRetiredDefault={assignmentUnchanged && !form.assignedWorkflowId}
            value={form.assignedWorkflowId || (form.collaborationStyle ? `preset:${form.collaborationStyle}` : null)}
            onChange={workflowId => onChange({ ...form, assignedWorkflowId: workflowId ?? "", collaborationStyle: null })} />
        </Field> : null}
        {access.warning && <p role="alert" tabIndex={-1} className="text-destructive">{t(access.warning)}</p>}
        {(selectedWorkflow?.requiresParallelComputer || selectedWorkflow?.requiresVerificationComputer) && <WorkflowComputerCompatibility
          identity={project?.computerId ?? form.computerId} parallel={selectedWorkflow.requiresParallelComputer}
          verification={selectedWorkflow.requiresVerificationComputer} />}
        {form.variant === "routine" && form.routineTriggers.length === 1 && form.routineTriggers[0].kind === "connection" &&
          <ConnectionTriggerFields trigger={form.routineTriggers[0]} grants={access.grants} automationId={form.id}
            onChange={trigger => onChange({ ...form, routineTriggers: [trigger] })} />}
        <ConnectionGrantField key={form.id ?? "new"} targetType={form.variant === "routine" ? "automation" : "task"}
          targetId={form.id} value={form.connectionGrants} disabled={saving || Boolean(form.sourceRoutineId)}
          onChange={(connectionGrants, baseline) => onChange({ ...form, connectionGrants, expectedGrantIds: form.expectedGrantIds ?? baseline })} />
        {form.variant === "backlog" && form.id ? (
          <TaskDueField form={form} onChange={onChange} />
        ) : null}
        {form.id ? schedule : null}
        <details
          className="task-drawer-more"
          open={moreOpen}
          onToggle={(event) => setMoreOpen(event.currentTarget.open)}
        >
          <summary>
            <span className="task-drawer-more-title">{t("backlog.more_options")}</span>
            {!moreOpen && settingsSummary ? <span className="task-drawer-more-status">{settingsSummary}</span> : null}
          </summary>
          <div className="task-drawer-more-body">
          {creatingTask ? (
            <TaskDueField form={form} onChange={onChange} />
          ) : null}
          <div className="task-drawer-form-grid">
            <Field
              label={t(automation ? "routine.acceptance_policy" : "backlog.acceptance_policy")}
              labelId={acceptanceLabelId}
              hint={form.startedAt ? t("backlog.acceptance_locked") : undefined}
              wrapper="div"
            >
              <ChoiceGroup<"human" | "automatic" | "ai">
                name={`${fieldPrefix}-acceptance`}
                aria-labelledby={acceptanceLabelId}
                value={acceptancePolicy}
                disabled={Boolean(form.startedAt || (form.id && delivery.paths.length))}
                onValueChange={(acceptancePolicy) => onChange({ ...form, acceptancePolicy })}
                options={[
                  { value: "automatic", label: t("backlog.acceptance_automatic"), disabled: Boolean(delivery.paths.length) },
                  ...(!automation ? [{ value: "ai" as const, label: t("backlog.acceptance_ai"), disabled: Boolean(delivery.paths.length) }] : []),
                  { value: "human", label: t("backlog.acceptance_human") },
                ]}
              />
              {acceptancePolicy === "ai" && (
                <AiAcceptanceFields reviewers={reviewers} value={form.aiAcceptance} disabled={busy || Boolean(form.startedAt)}
                  onChange={aiAcceptance => onChange({ ...form, aiAcceptance })} />
              )}
            </Field>
            <Field label={t("backlog.priority")} labelId={priorityLabelId} wrapper="div">
              <ChoiceGroup<TaskPriority>
                name={`${fieldPrefix}-priority`}
                aria-labelledby={priorityLabelId}
                value={form.priority}
                onValueChange={(priority) => updateBase({ priority })}
                options={TASK_PRIORITIES.map((priority) => ({ value: priority, label: t(`backlog.priorities.${priority}`) }))}
              />
            </Field>
          </div>
          {form.variant === "backlog" && <RequiredFilesField value={form.requiredFiles}
            disabled={busy} saved={Boolean(form.id)}
            onChange={requiredFiles => onChange({ ...form, requiredFiles })} />}
          <Field
            label={t("backlog.permission_mode")}
            labelId={permissionLabelId}
            hint={<span id={permissionHintId}>{t("backlog.permission_mode_hint")}</span>}
            wrapper="div"
          >
            <ChoiceGroup<"ask" | "yolo">
              name={`${fieldPrefix}-permission`}
              aria-labelledby={permissionLabelId}
              aria-describedby={permissionHintId}
              value={form.permissionMode ?? "ask"}
              disabled={busy}
              onValueChange={(permissionMode) => updateBase({ permissionMode })}
              options={[
                { value: "ask", label: t("backlog.permission_ask") },
                { value: "yolo", label: t("backlog.permission_yolo") },
              ]}
            />
          </Field>
          {!form.externalSource?.synced && <TaskTagsField
            name={`${fieldPrefix}-tags`}
            tags={form.tags}
            suggestions={tagSuggestions}
            disabled={busy}
            onChange={(tags) => updateBase({ tags })}
          />}
          </div>
        </details>
        {form.id && onDelete ? (
          <div className="adm-drawer-section">
            <div className="adm-drawer-section-actions flex flex-wrap gap-(--sp-3)">
              <Button
                type="button"
                variant="destructive"
                onClick={onDelete}
                disabled={busy}
                loading={deleting}
              >
                {deleting
                  ? t(form.variant === "routine" ? "routine.deleting" : "backlog.deleting")
                  : t(form.variant === "routine" ? "routine.delete_task" : "backlog.delete_task")}
              </Button>
            </div>
          </div>
        ) : null}
      </form>
    </Drawer>
  );
}

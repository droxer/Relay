"use client";

import { useState } from "react";
import { useProjectWorkflowChoices, useStandaloneWorkflowChoices } from "../../hooks/useProjectWorkflows";
import {
  predefinedStyle,
  projectWorkflowOptions,
  projectWorkflowSelectionIssue,
  standaloneWorkflowOptions,
  standaloneWorkflowSelectionIssue,
  type ProjectWorkflowOption,
  RETIRED_WORKFLOW_ID,
} from "../../lib/workflowSelection";
import { useTranslation } from "react-i18next";
import { enUS, zhCN, zhTW } from "react-day-picker/locale";
import { cn } from "@/lib/utils";
import { dateFromKey } from "@/lib/dateKey";
import { isoToday } from "@/lib/routine";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ActionCalendar, CheckIcon, ICON, StatusWarn } from "../icons";
import { PriorityBadge, PriorityGlyph } from "../PriorityBadge";
import { TaskStatusIcon } from "../TaskStatusIcon";
import { TASK_PRIORITIES, dueTone } from "../../lib/backlog";
import { TASK_FLOW_STAGES, taskHoldAction, taskWorkflowStage } from "../../lib/taskFlow";
import { taskDropRejection } from "../../lib/taskDrag";
import { formatDueDate } from "../../lib/workspaceFormat";
import { TaskAssignee } from "../TaskAssignee";
import { AssignmentSelect } from "../assignment/AssignmentField";
import {
  taskAssigneeLabel,
  taskAssignmentEditable,
  taskAssignmentOptions,
  type TaskAssignmentChange,
  taskAssigneeRole,
} from "../../lib/taskAssignment";
import type { AgentTeam, UserAgent, ProjectListItem, RelayTaskListItem, TaskPriority, TaskStatus } from "../../types";

/*
 * A row's properties, edited where they are read: the status mark, the
 * priority bars and the due date are each a small control, so changing one
 * never costs a trip into the record. Read-only rows render the same marks
 * with nothing to press.
 */

const DAY_PICKER_LOCALES = { en: enUS, "zh-CN": zhCN, "zh-TW": zhTW } as const;

/**
 * A task's status, read and changed the same way on every surface: the list
 * row, the cross-project table, and the record band. It speaks the board's
 * stages — a blocked or waiting task keeps its stage in the label, with
 * the current hold's icon — and its menu offers exactly the moves a board
 * drop would accept, plus Block / Unblock.
 */
export function InlineStatus({
  task,
  onChange,
  onToggleHold,
  readOnly = false,
  labeled = false,
}: {
  task: RelayTaskListItem;
  onChange: (status: TaskStatus) => void;
  /** Omitted where holding is not offered; the menu then lists stages only. */
  onToggleHold?: () => void;
  readOnly?: boolean;
  /** Prints the status word beside the mark — for the record band. */
  labeled?: boolean;
}) {
  const { t } = useTranslation();
  const stage = taskWorkflowStage(task);
  const held = task.status !== stage ? t(`backlog.statuses.${task.status}`) : null;
  const label = held ? `${t(`backlog.statuses.${stage}`)} · ${held}` : t(`backlog.statuses.${stage}`);
  const mark = <TaskStatusIcon status={task.status} />;
  const holdAction = onToggleHold ? taskHoldAction(task) : null;

  if (readOnly) {
    return (
      <span className="inline-field inline-field--static" title={label}>
        {mark}
        <span className={labeled ? undefined : "sr-only"}>{label}</span>
      </span>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            type="button"
            size="xs"
            className="inline-field"
            aria-label={t("backlog.inline.status_label", { status: label })}
            title={label}
          >
            {mark}
            {labeled ? <span>{label}</span> : null}
          </Button>
        }
      />
      <DropdownMenuContent>
        {TASK_FLOW_STAGES.map((option) => {
          const rejection = taskDropRejection(task, option);
          const current = rejection === "same_status";
          return (
            <DropdownMenuItem
              key={option}
              data-current={current || undefined}
              disabled={rejection === "invalid_transition"}
              onClick={() => { if (!current) onChange(option); }}
            >
              <TaskStatusIcon status={option} />
              <span className="flex-1">{t(`backlog.statuses.${option}`)}</span>
              {current ? <CheckIcon size={ICON.sm} aria-hidden="true" /> : null}
            </DropdownMenuItem>
          );
        })}
        {holdAction ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onToggleHold}>
              <TaskStatusIcon status="blocked" />
              <span className="flex-1">{t(`backlog.${holdAction}`)}</span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function InlinePriority({
  priority,
  onChange,
  readOnly = false,
}: {
  priority: TaskPriority;
  onChange: (priority: TaskPriority) => void;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  if (readOnly) return <PriorityBadge priority={priority} always />;
  const label = t(`backlog.priorities.${priority}`);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            type="button"
            size="xs"
            className="inline-field inline-field--icon"
            aria-label={t("backlog.inline.priority_label", { priority: label })}
            title={label}
          >
            <PriorityGlyph priority={priority} />
            <span className="priority-label" aria-hidden="true">{label}</span>
          </Button>
        }
      />
      <DropdownMenuContent>
        {TASK_PRIORITIES.map((option) => (
          <DropdownMenuItem
            key={option}
            data-current={option === priority || undefined}
            onClick={() => { if (option !== priority) onChange(option); }}
          >
            <PriorityGlyph priority={option} />
            <span className="flex-1">{t(`backlog.priorities.${option}`)}</span>
            {option === priority ? <CheckIcon size={ICON.sm} aria-hidden="true" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type InlineAssigneeProps = Omit<Parameters<typeof InlineAssigneeOptions>[0], "workflowQuery" | "standaloneWorkflowQuery" | "onAssignmentOpenChange">;

export function InlineAssignee(props: InlineAssigneeProps) {
  if (props.readOnly || !taskAssignmentEditable(props.task)) {
    return <InlineAssigneeOptions {...props} />;
  }
  return props.project
    ? <ProjectInlineAssignee {...props} />
    : <StandaloneInlineAssignee {...props} />;
}

function ProjectInlineAssignee(props: InlineAssigneeProps) {
  const [open, setOpen] = useState(false);
  const workflowQuery = useProjectWorkflowChoices(props.project!.id, open);
  return <InlineAssigneeOptions {...props} workflowQuery={workflowQuery} onAssignmentOpenChange={setOpen} />;
}

function StandaloneInlineAssignee(props: InlineAssigneeProps) {
  const [open, setOpen] = useState(false);
  const standaloneWorkflowQuery = useStandaloneWorkflowChoices(open);
  return <InlineAssigneeOptions {...props} standaloneWorkflowQuery={standaloneWorkflowQuery} onAssignmentOpenChange={setOpen} />;
}

function InlineAssigneeOptions({
  task,
  agents,
  teams,
  project,
  display,
  onChange,
  readOnly = false,
  workflowQuery,
  standaloneWorkflowQuery,
  onAssignmentOpenChange,
}: {
  workflowQuery?: ReturnType<typeof useProjectWorkflowChoices>;
  standaloneWorkflowQuery?: ReturnType<typeof useStandaloneWorkflowChoices>;
  onAssignmentOpenChange?: (open: boolean) => void;
  task: RelayTaskListItem;
  agents: readonly UserAgent[];
  teams: readonly AgentTeam[];
  /** The task's Project — only enabled Project Agents may take the task. */
  project?: ProjectListItem | null;
  /** The row's resolved assignee, as the static chip draws it. */
  display: { name?: string; imageUrl?: string | null; ready: boolean };
  onChange: (change: TaskAssignmentChange) => void;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const projectWorkflows = project ? projectWorkflowOptions(project, workflowQuery?.data?.workflows) : undefined;
  const standaloneWorkflows = !project
    ? standaloneWorkflowOptions(standaloneWorkflowQuery?.data?.workflows ?? [], task.computerId, agents)
    : undefined;
  const workflows: ProjectWorkflowOption[] | undefined = project ? projectWorkflows : standaloneWorkflows;
  const activeWorkflowQuery = project ? workflowQuery : standaloneWorkflowQuery;
  const chip = (
    <TaskAssignee task={task} ready={display.ready} agentDisplayName={display.name} agentImageUrl={display.imageUrl}
      agentRole={taskAssigneeRole(task, agents)} />
  );
  // A read-only chip takes the same inline-field box as the trigger, so a
  // column mixing editable and read-only rows keeps one left edge.
  if (readOnly || !taskAssignmentEditable(task)) {
    return <span className="inline-field inline-field--static inline-field--assignee">{chip}</span>;
  }

  const options = taskAssignmentOptions({
    project,
    computerId: task.computerId,
    agents,
    teams,
    assigneeUserId: task.assigneeUserId ?? task.ownerUserId ?? "",
    assignedAgentId: task.assignedAgentId,
    assignedTeamId: task.assignedTeamId,
  });
  const selectedTeam = task.assignedTeamId
    ? options.teams.find((team) => team.id === task.assignedTeamId)
      ?? { name: t("backlog.assignment_unavailable_team"), members: [], lead: null, enabled: false }
    : undefined;
  const selectedAgent = !selectedTeam && task.assignedAgentId
    ? options.agents.find((agent) => agent.id === task.assignedAgentId)
    : undefined;
  const savedPreset = project
    ? task.assignedWorkflowId !== RETIRED_WORKFLOW_ID && predefinedStyle(task.assignedWorkflowId)
    : standaloneWorkflowQuery?.data?.workflows.some(workflow => workflow.id === task.assignedWorkflowId && workflow.kind === "predefined");
  const staleWorkflow = !task.assignedWorkflowId?.startsWith("temporary:") && !savedPreset && workflows && task.assignedWorkflowId
    && (predefinedStyle(task.assignedWorkflowId) || activeWorkflowQuery?.isSuccess)
    && (project
      ? projectWorkflowSelectionIssue(task.assignedWorkflowId, projectWorkflows!)
      : standaloneWorkflowSelectionIssue(task.assignedWorkflowId, standaloneWorkflows!));
  const staleAssignment = Boolean(staleWorkflow
    || (task.assignedTeamId && !options.teams.some(team => team.id === task.assignedTeamId))
    || (task.assignedAgentId && !options.agents.some(agent => agent.id === task.assignedAgentId)));
  const value = task.assignedTeamId
    ? `team:${task.assignedTeamId}`
    : task.assignedAgentId ? `agent:${task.assignedAgentId}`
      : task.assignedWorkflowId ? `workflow:${task.assignedWorkflowId}` : "__none__";

  return (
    <AssignmentSelect
      value={value}
      agents={options.agents}
      teams={options.teams}
      hideTeams={true}
      workflows={workflows}
      workflowMessage={activeWorkflowQuery?.isPending ? t("workflow.loading") : activeWorkflowQuery?.isError ? t("workflow.load_failed") : undefined}
      workflowAction={!project ? { label: t("workflows.create_action"), href: "/workflows?dialog=create" } : undefined}
      onOpenChange={onAssignmentOpenChange}
      selectedAgent={selectedAgent}
      selectedTeam={selectedTeam}
      inline={{ label: staleAssignment ? t("backlog.assignment_reselect") : t("backlog.inline.assignee_label", { name: taskAssigneeLabel(task, display.name, t) }), content: staleAssignment ? <>{chip}<span className="assignee-reselect-mark" title={t("backlog.assignment_reselect")}><StatusWarn size={ICON.xs} aria-hidden="true" /></span></> : chip }}
      onSelect={(selection) => {
        const unchanged = selection.kind === "none"
          ? !task.assignedAgentId && !task.assignedTeamId && !task.assignedWorkflowId
          : selection.kind === "workflow"
            ? selection.id === task.assignedWorkflowId && !task.assignedAgentId && !task.assignedTeamId
            : selection.kind === "agent"
              ? selection.id === task.assignedAgentId && !task.assignedTeamId && !task.assignedWorkflowId
              : selection.id === task.assignedTeamId && !task.assignedAgentId && !task.assignedWorkflowId;
        if (!unchanged) {
          if (selection.kind === "workflow" && !project) {
            const matched = standaloneWorkflows?.find((wf) => wf.id === selection.id);
            onChange(matched ? { ...selection, computerId: matched.computerId } : selection);
            return;
          }
          onChange(selection);
        }
      }}
    />
  );
}

export function InlineDue({
  task,
  onChange,
  readOnly = false,
}: {
  task: RelayTaskListItem;
  /** A day key ("2026-09-30"), or "" to clear. */
  onChange: (dueDate: string) => void;
  readOnly?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const tone = dueTone(task);
  const formatted = task.dueDate ? formatDueDate(task.dueDate, i18n.language) : null;

  // Past due is said with a shape and a word, not with red alone.
  const overdueMark = tone === "bad" ? (
    <>
      <StatusWarn size={ICON.xs} className="due-overdue-mark" aria-hidden="true" />
      <span className="sr-only">{t("backlog.overdue")}: </span>
    </>
  ) : null;

  if (readOnly) {
    return (
      <span className={cn("due-value", tone !== "neutral" && tone)} data-empty={!task.dueDate || undefined}>
        {overdueMark}{formatted ?? "—"}
      </span>
    );
  }

  const selected = dateFromKey(task.dueDate ?? "");
  const locale = DAY_PICKER_LOCALES[i18n.language as keyof typeof DAY_PICKER_LOCALES] ?? enUS;
  const commit = (value: string) => {
    setOpen(false);
    if (value !== (task.dueDate ?? "")) onChange(value);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            type="button"
            size="xs"
            className={cn("inline-field", tone !== "neutral" && tone)}
            data-empty={!formatted || undefined}
            aria-label={formatted
              ? t(tone === "bad" ? "backlog.inline.due_overdue_label" : "backlog.inline.due_label", { date: formatted })
              : t("backlog.inline.due_empty")}
          >
            {tone === "bad" ? <StatusWarn size={ICON.xs} className="due-overdue-mark" aria-hidden="true" /> : null}
            {formatted ?? (
              <>
                <span className="due-empty-dash" aria-hidden="true">—</span>
                <ActionCalendar size={ICON.sm} className="due-empty-icon" aria-hidden="true" />
              </>
            )}
          </Button>
        }
      />
      <PopoverContent align="end" className="w-auto p-0">
        <Calendar
          mode="single"
          locale={locale}
          selected={selected}
          defaultMonth={selected}
          autoFocus
          onSelect={(date) => commit(date ? isoToday(date) : "")}
        />
        {task.dueDate ? (
          <div className="inline-field-popover-foot">
            <Button variant="ghost" type="button" size="xs" onClick={() => commit("")}>
              {t("backlog.inline.clear_due")}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

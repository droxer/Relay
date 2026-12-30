"use client";

import type { ReactNode } from "react";
import { describeTriggers, triggersOf } from "../../lib/automationTrigger";
import { routineState } from "../../lib/routine";
import { taskRef } from "../../lib/taskRef";
import { safeGitHubUrl } from "../../lib/githubImport";
import type { ProjectListItem, RelayTaskListItem } from "../../types";
import { formatNextRunAt, formatNextRunDate } from "../task-board/RoutineChrome";
import { RoutineStateBadge } from "../RoutineStateBadge";
import { TaskStatusIcon } from "../TaskStatusIcon";
import type { RecordFact } from "../workspace/RecordBand";

/**
 * The record's spine: the same facts the list row carried, so a reader who
 * clicked a row still sees what they clicked. Nothing in a tab may restate
 * one of these — see `RecordBand`.
 *
 * It lives in its own module so the record derives this list once, in one
 * place — a second hand-written facts list is how two surfaces end up
 * disagreeing about what a task's status is.
 */
export interface RecordFactOverrides {
  status?: ReactNode;
  priority?: ReactNode;
  due?: ReactNode;
  assignee?: ReactNode;
}

export function recordBandFacts(
  task: RelayTaskListItem,
  variant: "task" | "routine",
  running: ReadonlySet<string>,
  locale: string,
  t: (key: string, options?: Record<string, unknown>) => string,
  /** The project this task belongs to, when it has one and its name resolves. */
  project?: Pick<ProjectListItem, "id" | "name"> &
    Partial<Pick<ProjectListItem, "botAgentId" | "botName" | "botAgent" | "enabled" | "archivedAt">>,
  /** The assignee's resolved display name; without it the raw user id
      would stand where a person's name belongs. */
  assigneeName?: string,
  /** Inline controls for the task record band (`InlineStatus`, etc.). */
  controls?: ReactNode | RecordFactOverrides,
): RecordFact[] {
  const overrides: RecordFactOverrides = controls && typeof controls === "object" && !("$$typeof" in controls)
    ? controls as RecordFactOverrides
    : { status: controls as ReactNode };
  const facts: RecordFact[] = [];
  if (variant === "routine") {
    facts.push({
      key: "state",
      label: t("routine.state"),
      value: <RoutineStateBadge state={routineState(task, running)} always />,
    });
    const triggers = triggersOf(task);
    facts.push({ key: "trigger", label: t("automation.trigger"), value: describeTriggers(triggers, t) });
    /* Only a schedule has a next run; an event or Run-now-only automation
       would spend the cell on a permanent "—". */
    if (task.routineNextRunAt || triggers.some((trigger) => trigger.kind === "schedule")) {
      facts.push({ key: "next-run", label: t("routine.next_run"), value: formatNextRunAt(task.routineNextRunAt) });
    }
  } else {
    facts.push({
      key: "status",
      label: t("backlog.status"),
      value: overrides.status ?? (
        <span className="record-band-inline inline-flex items-center gap-(--sp-2) min-w-0">
          <TaskStatusIcon status={task.status} />
          {t(`backlog.statuses.${task.status}`)}
        </span>
      ),
    });
    if (overrides.priority) {
      facts.push({
        key: "priority",
        label: t("backlog.priority"),
        value: overrides.priority,
      });
    }
    facts.push({
      key: "due",
      label: task.scheduledFor ? t("record.scheduled_for") : t("backlog.due"),
      value: overrides.due ?? recordDate(task.scheduledFor ?? task.dueDate, locale),
    });
  }
  /* A task opened from a project used to arrive with no trace of the project
     it belongs to — the band is where that coordinate belongs, next to the
     other facts the reader clicked a row to keep. */
  if (project) {
    facts.push({
      key: "project",
      label: t("project.project"),
      value: project.name,
      title: project.id,
    });
  }
  facts.push({
    key: "assignee",
    label: t("backlog.assignee"),
    value: overrides.assignee ?? (assigneeName ?? t("backlog.unassigned")),
  });
  const watch = task.supervision;
  if (variant === "task" && !task.sourceRoutineId && watch && project?.enabled && !project.archivedAt
      && watch.projectId === project.id && watch.botAgentId === project.botAgentId) {
    const name = project.botName || project.botAgent?.displayName;
    const phase = followUpPhase(task);
    if (name && phase) {
      facts.push({
        key: "project-bot",
        label: t("record.project_bot"),
        value: t(phase, { name }),
      });
    }
  }
  facts.push({
    key: "ref",
    label: t("backlog.col_ref"),
    value: taskRef(task),
    technical: true,
    title: task.id,
  });
  /* An imported task names the issue it came from; the link is built
     server-side and re-checked here, so it can only open github.com. */
  const source = task.externalSource;
  const sourceUrl = safeGitHubUrl(source?.url);
  if (source && !source.synced && sourceUrl) {
    facts.push({
      key: "source",
      label: t("github_import.source"),
      value: (
        <a className="record-band-link" href={sourceUrl} target="_blank" rel="noopener noreferrer" translate="no">
          {`${source.repository}#${source.number}`}
        </a>
      ),
      technical: true,
      title: sourceUrl,
    });
  }
  return facts;
}

function followUpPhase(task: RelayTaskListItem): string | undefined {
  switch (task.supervision?.phase) {
    case "consulting":
    case "prerequisites": return "record.bot_coordinating";
    case "approval":
    case "unconfirmed":
    case "offline": return "record.bot_decision";
  }
  switch (task.status) {
    case "assigned":
      if (!task.executionOwner && task.dispatchOutcome?.state !== "queued") return;
      return "record.bot_tracking";
    case "queued":
    case "running": return "record.bot_tracking";
    case "blocked": return task.waitingOn?.length ? "record.bot_coordinating" : "record.bot_decision";
    case "waiting_for_human": return "record.bot_decision";
    case "review": return "record.bot_review";
    case "done": return "record.bot_done";
  }
}

function recordDate(value: string | undefined, locale: string): string {
  if (!value) return "—";
  return formatNextRunDate(value) || new Date(value).toLocaleDateString(locale || undefined);
}

"use client";

import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import type { AgentTeam, RelayTaskListItem } from "../../types";
import type { RecordFact } from "../workspace/RecordBand";
import { TaskTagList } from "../TaskTags";
import { defaultWorkflowId, explicitTaskWorkflowId } from "../../lib/workflowSelection";
import { useWorkflowName } from "../workflow/WorkflowSelect";
import { isWorkflowTeam } from "../../lib/workflowTeamDraft";
import { taskAcceptancePolicy } from "../../lib/taskBoardForm";
import { isAutomaticTask, type RecordVariant } from "./recordVocabulary";

export function useTaskRecordFacts({ task, variant, locale, team, workflowLabel }: {
  task: RelayTaskListItem;
  variant: RecordVariant;
  locale: string;
  team?: Pick<AgentTeam, "id" | "projectId" | "collaborationStyle" | "workflowSteps" | "workflowStepCount" | "workflows" | "workflowOptions" | "defaultWorkflowId" | "projectWorkflowDefaults">;
  workflowLabel?: string;
}): RecordFact[] {
  const { t } = useTranslation();
  const workflowName = useWorkflowName(team);
  const acceptanceScope = variant === "routine" ? "routine" : "backlog";

  const rows: RecordFact[] = [
    ...isAutomaticTask(task) ? [] : [{
      key: "acceptance",
      label: t(`${acceptanceScope}.acceptance_policy`),
      value: t(`backlog.acceptance_${taskAcceptancePolicy(task)}`),
    }],
    {
      key: "permissions",
      label: t("backlog.permission_mode"),
      value: t(task.permissionMode === "yolo" ? "backlog.permission_yolo" : "backlog.permission_ask"),
    },
  ];
  if (variant === "routine") {
    rows.unshift({
      key: "priority",
      label: t("backlog.priority"),
      value: t(`backlog.priorities.${task.priority}`),
    });
  }
  const explicitId = explicitTaskWorkflowId(task);
  // A legacy workflow Team with no selection runs its own steps (below).
  if (task.assignedTeamId && !(team && isWorkflowTeam(team) && !explicitId && !team.defaultWorkflowId)) {
    const name = (explicitId && workflowLabel) || workflowName(explicitId ?? defaultWorkflowId(team, task.projectId));
    rows.push({ key: "workflow", label: t("workflow.select_workflow"),
      value: explicitId ? name : t("workflow.inherit_default", { name }) });
  } else if (team && isWorkflowTeam(team)) rows.push({
    key: "workflow", label: t("workflow.section_title"),
    value: t("workflow.step_count", { count: team.workflowStepCount ?? team.workflowSteps?.length ?? 0 }),
  });
  if (!task.externalSource?.synced && task.tags?.length) rows.unshift({
    key: "tags", label: t("tags.label"), value: <TaskTagList tags={task.tags} />,
  });
  const creatorKnown = Boolean(task.createdByUserId || task.createdByAgentId);
  const creator = task.sourceRoutineId
    ? t("record.creator_automation")
    : task.creatorDisplayName ?? t(creatorKnown ? "record.creator_unavailable" : "record.creator_unknown");
  rows.push(
    { key: "creator", label: t("record.created_by"), value: creator },
    { key: "created", label: t("record.created"), value: recordTimestamp(task.createdAt, locale) },
    { key: "updated", label: t("record.updated"), value: recordTimestamp(task.updatedAt, locale) },
  );

  return rows;
}

function recordTimestamp(value: string | undefined, locale: string): ReactNode {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const label = new Intl.DateTimeFormat(locale || undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return <time dateTime={value}>{label}</time>;
}

"use client";

import { useTranslation } from "react-i18next";
import { Markdown } from "../LazyMarkdown";
import type { AgentTeam, RelayTaskListItem } from "../../types";
import { defaultWorkflowId, explicitTaskWorkflowId, projectWorkflowName } from "../../lib/workflowSelection";
import { useWorkflowName } from "../workflow/WorkflowSelect";
import { isWorkflowTeam } from "../../lib/workflowTeamDraft";
import { taskAcceptancePolicy } from "../../lib/taskBoardForm";
import { taskAttachmentUrl } from "../../api-client/tasks";
import {
  attachmentExtensionLabel,
  fileExtension,
  formatAttachmentSize,
  isImageAttachment,
} from "../../lib/taskAttachments";
import {
  ActionImport,
  ArtifactFile,
  ArtifactFileTable,
  ArtifactSummary,
  ICON,
} from "../icons";
import { TaskTagList } from "../TaskTags";
import type { ReactNode } from "react";
import type { RecordVariant } from "./recordVocabulary";

/**
 * What the record is, read-only.
 *
 * The band above already carries the spine a reader came in knowing — state,
 * cadence or status, next run or due, assignee, issue ID — and `RecordBand`'s
 * contract forbids restating any of it here. So this panel holds exactly what
 * the band cannot: the description as a document, and the settings that
 * govern a run without describing when it happens.
 *
 * Editing lives in the drawer, reached from the header. A record surface that
 * is half form is the thing this redesign removed.
 */
export function TaskRecordDefinition({
  task,
  variant,
  locale,
  team,
  workflowLabel,
}: {
  task: RelayTaskListItem;
  variant: RecordVariant;
  locale: string;
  workflowLabel?: string;
  team?: Pick<AgentTeam, "id" | "projectId" | "collaborationStyle" | "workflowSteps" | "workflowStepCount" | "workflows" | "workflowOptions" | "defaultWorkflowId" | "projectWorkflowDefaults">;
}) {
  const { t } = useTranslation();
  const workflowName = useWorkflowName(team);

  const rows: { key: string; label: string; value: ReactNode; meta?: boolean }[] = [
    {
      key: "tags",
      label: t("tags.label"),
      value: task.tags?.length ? <TaskTagList tags={task.tags} /> : t("tags.none"),
    },
    {
      key: "acceptance",
      label: t("backlog.acceptance_policy"),
      value: t(taskAcceptancePolicy(task) === "automatic" ? "backlog.acceptance_automatic" : "backlog.acceptance_human"),
    },
    {
      key: "permissions",
      label: t("backlog.permission_mode"),
      value: t(task.permissionMode === "yolo" ? "backlog.permission_yolo" : "backlog.permission_ask"),
    },
  ];
  if (variant === "routine") {
    // Routine settings use the same collaboration override as tasks.
    rows.unshift({
      key: "priority",
      label: t("backlog.priority"),
      value: t(`backlog.priorities.${task.priority}`),
    });
    rows.push({
      key: "enabled",
      label: t("routine.enabled"),
      value: t(task.routineState === "active" ? "record.enabled_yes" : "record.enabled_no"),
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
  if (!task.assignedTeamId && task.assignedWorkflowId) rows.push({
    key: "workflow", label: t("workflow.select_workflow"),
    value: projectWorkflowName(task.assignedWorkflowId, t, workflowLabel) ?? t("workflow.assigned_workflow"),
  });
  const creatorKnown = Boolean(task.createdByUserId || task.createdByAgentId);
  const creator = task.sourceRoutineId
    ? t("record.creator_automation")
    : task.creatorDisplayName ?? t(creatorKnown ? "record.creator_unavailable" : "record.creator_unknown");
  rows.push(
    { key: "creator", label: t("record.created_by"), value: creator, meta: true },
    { key: "created", label: t("record.created"), value: recordTimestamp(task.createdAt, locale), meta: true },
    { key: "updated", label: t("record.updated"), value: recordTimestamp(task.updatedAt, locale), meta: true },
  );

  const attachments = variant === "task" && !task.sourceRoutineId ? (task.attachments ?? []) : [];

  return (
    <div className="record-definition">
      <section className="record-definition-doc" aria-label={t("backlog.description")}>
        <h3 className="record-section-title">{t("backlog.description")}</h3>
        {task.description.trim() ? (
          <Markdown variant="document" text={task.description} />
        ) : (
          <p className="record-empty">{t("record.no_description")}</p>
        )}
      </section>
      {attachments.length > 0 ? (
        <section className="record-definition-attachments" aria-label={t("backlog.attachments")}>
          <h3 className="record-section-title">{t("backlog.attachments")}</h3>
          <ul className="record-attachments-list">
            {attachments.map((attachment) => {
              const isImage = isImageAttachment(attachment.mediaType);
              const previewUrl = taskAttachmentUrl({ taskId: task.id, attachmentId: attachment.id });
              const downloadUrl = taskAttachmentUrl({ taskId: task.id, attachmentId: attachment.id, download: isImage });
              return (
                <li
                  key={attachment.id}
                  className={isImage ? "record-attachment-item record-attachment-item--image" : "record-attachment-item"}
                >
                  {isImage ? (
                    <a
                      className="record-attachment-preview"
                      href={previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t("backlog.attachment_preview_named", { filename: attachment.filename })}
                    >
                      <img src={previewUrl} alt={attachment.filename} loading="lazy" />
                    </a>
                  ) : (
                    <div className="record-attachment-icon" aria-hidden="true">
                      {recordAttachmentIcon(attachment.filename)}
                    </div>
                  )}
                  <div className="record-attachment-info">
                    <span className="record-attachment-name" title={attachment.filename}>
                      {attachment.filename}
                    </span>
                    <span className="record-attachment-meta">
                      {attachmentExtensionLabel(attachment.filename, attachment.mediaType)} · {formatAttachmentSize(attachment.bytes)}
                    </span>
                  </div>
                  <div className="record-attachment-actions">
                    <a
                      className="record-attachment-download"
                      href={downloadUrl}
                      download={attachment.filename}
                      aria-label={t("backlog.attachment_download_named", { filename: attachment.filename })}
                    >
                      <ActionImport size={ICON.xs} aria-hidden="true" />
                      <span>{t("backlog.attachment_download")}</span>
                    </a>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <section className="record-definition-facts" aria-label={t("record.tab_definition")}>
        <h3 className="record-section-title">{t("record.settings")}</h3>
        <dl className="record-facts">
          {rows.map((row) => (
            <div className={row.meta ? "record-facts-row record-facts-row--meta" : "record-facts-row"} key={row.key}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

function recordAttachmentIcon(filename: string): ReactNode {
  const ext = fileExtension(filename);
  if (ext === "csv" || ext === "xlsx") return <ArtifactFileTable size={ICON.sm} aria-hidden="true" />;
  if (ext === "pdf" || ext === "txt" || ext === "md" || ext === "docx" || ext === "pptx") {
    return <ArtifactSummary size={ICON.sm} aria-hidden="true" />;
  }
  return <ArtifactFile size={ICON.sm} aria-hidden="true" />;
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

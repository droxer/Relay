"use client";

import Image from "next/image";
import "../../styles/features/attachment-preview.css";
import { useTranslation } from "react-i18next";
import { GitHubIssueSource } from "../GitHubIssueSource";
import { Markdown } from "../LazyMarkdown";
import type { RelayTaskListItem } from "../../types";
import { taskAttachmentUrl } from "../../api-client/tasks";
import {
  attachmentExtensionLabel,
  formatAttachmentSize,
  isImageAttachment,
} from "../../lib/taskAttachments";
import {
  ActionImport,
  ICON,
} from "../icons";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import type { ReactNode } from "react";
import type { RecordVariant } from "./recordVocabulary";

export function TaskRecordDefinition({ task, variant }: {
  task: RelayTaskListItem;
  variant: RecordVariant;
}) {
  const { t } = useTranslation();
  const attachments = variant === "task" && !task.sourceRoutineId ? (task.attachments ?? []) : [];

  return (
    <div className="record-definition">
      <section className="record-definition-doc" aria-label={t("backlog.description")}>
        {task.externalSource?.synced
          ? <GitHubIssueSource source={task.externalSource} tags={task.tags} />
          : <h3 className="record-section-title section-caption">{t("backlog.description")}</h3>}
        {task.description.trim() ? (
          <Markdown variant="document" text={task.description} />
        ) : (
          <p className="record-empty">{t("record.no_description")}</p>
        )}
      </section>
      {task.requiredArtifactPaths?.length ? <section className="record-definition-doc grid gap-2">
        <h3 className="record-section-title section-caption">{t("task_delivery.files")}</h3>
        {task.requiredArtifactPaths.map(path => <code key={path} className="code wrap-anywhere">{path}</code>)}
      </section> : null}
      {task.temporaryWorkflow && <section className="record-definition-doc">
        <h3 className="record-section-title section-caption">{t("auto_task.temporary")}</h3>
        <ol className="grid gap-2">
          {task.temporaryWorkflow.workflowSteps.map((step, index) => (
            <li key={step.id} className="break-words">
              <strong>{index + 1}. {step.name}</strong>
              <p>{step.instructions}</p>
              {step.requiresApproval && <small>{t("auto_task.gate")}</small>}
            </li>
          ))}
        </ol>
      </section>}
      {attachments.length > 0 ? (
        <section className="record-definition-attachments" aria-label={t("backlog.attachments")}>
          <h3 className="record-section-title section-caption">{t("backlog.attachments")}</h3>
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
                      className="record-attachment-preview attachment-frame"
                      href={previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t("backlog.attachment_preview_named", { filename: attachment.filename })}
                    >
                      <Image unoptimized fill className="object-cover" src={previewUrl} alt={attachment.filename} loading="lazy" />
                    </a>
                  ) : (
                    <div className="record-attachment-icon attachment-frame" aria-hidden="true">
                      {recordAttachmentIcon(attachment.filename)}
                    </div>
                  )}
                  <div className="record-attachment-info flex flex-col gap-(--sp-0-5) min-w-0">
                    <span className="record-attachment-name attachment-name truncate primary-body-sm" title={attachment.filename}>
                      {attachment.filename}
                    </span>
                    <span className="meta-text">
                      {attachmentExtensionLabel(attachment.filename, attachment.mediaType)} · {formatAttachmentSize(attachment.bytes)}
                    </span>
                  </div>
                  <div className="record-attachment-actions attachment-actions">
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
    </div>
  );
}

function recordAttachmentIcon(filename: string): ReactNode {
  return <WorkspaceFileIcon name={filename} size={ICON.sm} />;
}

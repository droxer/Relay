"use client";

import Image from "next/image";
import "../../styles/features/attachment-preview.css";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TaskAttachment } from "relay-core";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { RelayApiError } from "../../api-client/client";
import { taskAttachmentUrl, uploadTaskAttachment } from "../../api-client/tasks";
import {
  attachmentExtensionLabel,
  createAttachmentQueue,
  fileExtension,
  formatAttachmentSize,
  isImageAttachment,
  MAX_TASK_ATTACHMENTS,
  TASK_ATTACHMENT_ACCEPT,
  validateTaskAttachmentFile,
} from "../../lib/taskAttachments";
import {
  ActionRetry,
  ICON,
  StreamAttachment,
} from "../icons";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";

type DraftAttachment = {
  key: string;
  file: File;
  previewUrl?: string;
} & ({ status: "uploading" } | { status: "failed"; error: string });

function attachmentIcon(filename: string, mediaType?: string) {
  return <WorkspaceFileIcon name={filename} contentType={mediaType} size={ICON.sm} />;
}

function isPreviewableImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  const ext = fileExtension(file.name);
  return ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp";
}

function createObjectPreview(file: File): string | undefined {
  if (!isPreviewableImageFile(file) || typeof URL.createObjectURL !== "function") return undefined;
  return URL.createObjectURL(file);
}

export function TaskAttachmentsField({
  taskId,
  attachments,
  disabled = false,
  onChange,
  onPendingChange,
}: {
  taskId?: string;
  attachments: TaskAttachment[];
  disabled?: boolean;
  onChange: (next: TaskAttachment[]) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [drafts, setDrafts] = useState<DraftAttachment[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [stagedPreviews, setStagedPreviews] = useState<Record<string, string>>({});

  const attachmentsRef = useRef(attachments);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    attachmentsRef.current = attachments;
    onChangeRef.current = onChange;
  }, [attachments, onChange]);

  const [enqueueUpload] = useState(createAttachmentQueue);
  const controllersRef = useRef(new Map<string, AbortController>());
  const objectUrlsRef = useRef(new Set<string>());
  const nextKeyRef = useRef(0);
  const mountedRef = useRef(true);

  const uploadingCount = drafts.filter((item) => item.status === "uploading").length;
  const activeCount = attachments.length + uploadingCount;
  const atLimit = activeCount >= MAX_TASK_ATTACHMENTS;

  useEffect(() => {
    onPendingChange?.(uploadingCount > 0);
  }, [uploadingCount, onPendingChange]);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = controllersRef.current;
    const objectUrls = objectUrlsRef.current;
    return () => {
      mountedRef.current = false;
      onPendingChange?.(false);
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      for (const url of objectUrls) URL.revokeObjectURL(url);
      objectUrls.clear();
    };
  }, [onPendingChange]);

  function trackPreview(file: File): string | undefined {
    const url = createObjectPreview(file);
    if (url) objectUrlsRef.current.add(url);
    return url;
  }

  function releasePreview(url?: string): void {
    if (!url) return;
    if (objectUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
  }

  async function startUpload(key: string, file: File, previewUrl?: string): Promise<void> {
    const controller = new AbortController();
    controllersRef.current.set(key, controller);
    try {
      const uploaded = await enqueueUpload(controller.signal, () => uploadTaskAttachment(file, controller.signal));
      if (!mountedRef.current || controller.signal.aborted) return;
      controllersRef.current.delete(key);
      if (previewUrl) {
        setStagedPreviews((previous) => ({ ...previous, [uploaded.id]: previewUrl }));
      }
      setDrafts((previous) => previous.filter((item) => item.key !== key));
      const next = [...attachmentsRef.current.filter((item) => item.id !== uploaded.id), uploaded];
      attachmentsRef.current = next;
      onChangeRef.current(next);
    } catch (cause) {
      controllersRef.current.delete(key);
      if (!mountedRef.current || controller.signal.aborted) return;
      const message = cause instanceof RelayApiError
        ? cause.message
        : t("backlog.attachment_upload_failed");
      setDrafts((previous) =>
        previous.map((item) => (item.key === key ? { ...item, status: "failed", error: message } : item)),
      );
    }
  }

  function handleSelectFiles(files: File[]): void {
    if (disabled || !files.length) return;
    setNotice(null);
    const remaining = MAX_TASK_ATTACHMENTS - (attachmentsRef.current.length + drafts.filter((item) => item.status === "uploading").length);
    if (remaining <= 0) {
      setNotice(t("backlog.attachment_limit_reached", { max: MAX_TASK_ATTACHMENTS }));
      return;
    }

    const validFiles: File[] = [];
    let firstError: string | null = null;
    for (const file of files) {
      const issue = validateTaskAttachmentFile(file);
      if (issue) {
        if (!firstError) {
          firstError = issue === "too_large"
            ? t("backlog.attachment_too_large", { filename: file.name })
            : issue === "empty"
              ? t("backlog.attachment_empty", { filename: file.name })
              : t("backlog.attachment_unsupported", { filename: file.name });
        }
        continue;
      }
      validFiles.push(file);
    }

    if (validFiles.length > remaining) {
      firstError = t("backlog.attachment_limit_exceeded", { max: MAX_TASK_ATTACHMENTS });
    }
    const accepted = validFiles.slice(0, remaining);
    if (firstError) setNotice(firstError);
    if (!accepted.length) return;

    const created: DraftAttachment[] = accepted.map((file) => {
      const key = `draft-${++nextKeyRef.current}`;
      return {
        key,
        file,
        status: "uploading",
        previewUrl: trackPreview(file),
      };
    });
    setDrafts((previous) => [...previous, ...created]);
    for (const item of created) {
      void startUpload(item.key, item.file, item.previewUrl);
    }
  }

  function retryDraft(key: string): void {
    if (disabled) return;
    const draft = drafts.find((item) => item.key === key && item.status === "failed");
    if (!draft) return;
    setNotice(null);
    const currentActive = attachmentsRef.current.length + drafts.filter((item) => item.status === "uploading").length;
    if (currentActive >= MAX_TASK_ATTACHMENTS) {
      setNotice(t("backlog.attachment_limit_reached", { max: MAX_TASK_ATTACHMENTS }));
      return;
    }
    setDrafts((previous) =>
      previous.map((item) => (item.key === key ? {
        key: item.key, file: item.file, previewUrl: item.previewUrl, status: "uploading",
      } : item)),
    );
    void startUpload(draft.key, draft.file, draft.previewUrl);
  }

  function removeDraft(key: string): void {
    const controller = controllersRef.current.get(key);
    if (controller) {
      controller.abort();
      controllersRef.current.delete(key);
    }
    setDrafts((previous) => {
      const target = previous.find((item) => item.key === key);
      if (target?.previewUrl) releasePreview(target.previewUrl);
      return previous.filter((item) => item.key !== key);
    });
  }

  function removeSaved(attachmentId: string): void {
    if (disabled) return;
    const preview = stagedPreviews[attachmentId];
    if (preview) {
      releasePreview(preview);
      setStagedPreviews((previous) => {
        const next = { ...previous };
        delete next[attachmentId];
        return next;
      });
    }
    const next = attachmentsRef.current.filter((item) => item.id !== attachmentId);
    attachmentsRef.current = next;
    onChangeRef.current(next);
  }

  return (
    <Field
      label={t("backlog.attachments")}
      optional={t("admin.v2.optional")}
      labelId={labelId}
      hint={<span id={hintId}>{t("backlog.attachments_hint", { max: MAX_TASK_ATTACHMENTS })}</span>}
      wrapper="div"
    >
      <div className="task-attachments-field flex flex-col gap-(--sp-2) min-w-0">
        <div className="task-attachments-toolbar">
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={TASK_ATTACHMENT_ACCEPT}
            hidden
            disabled={disabled || atLimit}
            aria-labelledby={labelId}
            aria-describedby={hintId}
            onChange={(event) => {
              const selected = Array.from(event.target.files ?? []);
              event.target.value = "";
              handleSelectFiles(selected);
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || atLimit}
            aria-describedby={hintId}
            onClick={() => inputRef.current?.click()}
          >
            <StreamAttachment size={ICON.sm} aria-hidden="true" />
            <span>{t("backlog.attachments_add")}</span>
          </Button>
          <span className="task-attachments-count meta-text tabular-nums" aria-live="polite">
            {t("backlog.attachments_count", { count: activeCount, max: MAX_TASK_ATTACHMENTS })}
          </span>
        </div>

        {notice ? (
          <p className="task-attachments-notice" role="alert">
            {notice}
          </p>
        ) : null}

        {attachments.length > 0 || drafts.length > 0 ? (
          <ul className="task-attachments-list" aria-labelledby={labelId}>
            {attachments.map((attachment) => {
              const isImage = isImageAttachment(attachment.mediaType);
              const thumbSrc = isImage
                ? stagedPreviews[attachment.id] ?? (taskId ? taskAttachmentUrl({ taskId, attachmentId: attachment.id }) : undefined)
                : undefined;
              return (
                <li key={attachment.id} className="task-attachment-row">
                  <div className="task-attachment-thumb attachment-frame" aria-hidden="true">
                    {thumbSrc ? (
                      <Image unoptimized fill className="object-cover" src={thumbSrc} alt="" loading="lazy" />
                    ) : (
                      attachmentIcon(attachment.filename, attachment.mediaType)
                    )}
                  </div>
                  <div className="task-attachment-meta label-stack">
                    <span className="task-attachment-name attachment-name truncate primary-body-sm" title={attachment.filename}>
                      {attachment.filename}
                    </span>
                    <span className="task-attachment-sub meta-text wrap-anywhere">
                      {attachmentExtensionLabel(attachment.filename, attachment.mediaType)} · {formatAttachmentSize(attachment.bytes)}
                    </span>
                  </div>
                  <div className="task-attachment-actions attachment-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      size="dense"
                      disabled={disabled}
                      aria-label={t("backlog.attachment_remove_named", { filename: attachment.filename })}
                      onClick={() => removeSaved(attachment.id)}
                    >
                      {t("backlog.attachment_remove")}
                    </Button>
                  </div>
                </li>
              );
            })}

            {drafts.map((draft) => (
              <li
                key={draft.key}
                className={`task-attachment-row task-attachment-row--${draft.status}`}
              >
                <div className="task-attachment-thumb attachment-frame" aria-hidden="true">
                  {draft.previewUrl ? (
                    <Image unoptimized fill className="object-cover" src={draft.previewUrl} alt="" />
                  ) : (
                    attachmentIcon(draft.file.name, draft.file.type)
                  )}
                </div>
                <div className="task-attachment-meta label-stack">
                  <span className="task-attachment-name attachment-name truncate primary-body-sm" title={draft.file.name}>
                    {draft.file.name}
                  </span>
                  {draft.status === "uploading" ? (
                    <span className="task-attachment-sub task-attachment-status meta-text wrap-anywhere" role="status">
                      {t("backlog.attachment_uploading")} · {formatAttachmentSize(draft.file.size)}
                    </span>
                  ) : (
                    <span className="task-attachment-sub task-attachment-error meta-text wrap-anywhere" role="alert">
                      {draft.error}
                    </span>
                  )}
                </div>
                <div className="task-attachment-actions attachment-actions">
                  {draft.status === "failed" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="dense"
                      disabled={disabled}
                      aria-label={t("backlog.attachment_retry_named", { filename: draft.file.name })}
                      onClick={() => retryDraft(draft.key)}
                    >
                      <ActionRetry size={ICON.xs} aria-hidden="true" />
                      <span>{t("workspace.retry")}</span>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="dense"
                    disabled={disabled}
                    aria-label={t("backlog.attachment_remove_named", { filename: draft.file.name })}
                    onClick={() => removeDraft(draft.key)}
                  >
                    {t("backlog.attachment_remove")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Field>
  );
}

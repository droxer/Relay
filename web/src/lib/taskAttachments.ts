import type { TaskAttachment } from "relay-core";

/** One lane per drawer, including retries and additional file selections. */
export function createAttachmentQueue() {
  let tail = Promise.resolve();
  return <T>(signal: AbortSignal, upload: () => Promise<T>) => {
    const result = tail.then(() => {
      signal.throwIfAborted();
      return upload();
    });
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export const MAX_TASK_ATTACHMENTS = 4;
export const MAX_TASK_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const TASK_ATTACHMENT_ALLOWED_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "pdf",
  "txt",
  "md",
  "csv",
  "docx",
  "xlsx",
  "pptx",
] as const;

export const TASK_ATTACHMENT_ACCEPT = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".pdf",
  ".txt",
  ".md",
  ".csv",
  ".docx",
  ".xlsx",
  ".pptx",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
].join(",");

const ALLOWED_EXTENSION_SET = new Set<string>(TASK_ATTACHMENT_ALLOWED_EXTENSIONS);

export function isImageAttachment(mediaType: string): boolean {
  return mediaType.startsWith("image/");
}

export function fileExtension(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return "";
  return trimmed.slice(dot + 1).toLowerCase();
}

export function attachmentExtensionLabel(filename: string, mediaType?: string): string {
  const ext = fileExtension(filename);
  if (ext) return ext.toUpperCase();
  if (mediaType?.startsWith("image/")) return mediaType.slice(6).toUpperCase();
  return "FILE";
}

export type TaskAttachmentValidationError = "empty" | "too_large" | "unsupported";

export function validateTaskAttachmentFile(file: Pick<File, "name" | "size">): TaskAttachmentValidationError | null {
  const ext = fileExtension(file.name);
  if (!ext || !ALLOWED_EXTENSION_SET.has(ext)) return "unsupported";
  if (file.size < 1) return "empty";
  if (file.size > MAX_TASK_ATTACHMENT_BYTES) return "too_large";
  return null;
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
}

export function attachmentsEqual(
  a?: readonly Pick<TaskAttachment, "id">[],
  b?: readonly Pick<TaskAttachment, "id">[],
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].id !== right[i].id) return false;
  }
  return true;
}

import { TASK_ATTACHMENT_EXTENSIONS, type TaskAttachment } from "relay-core";
import { materializeAttachmentFiles } from "./attachment-files.js";

export function materializeTaskAttachments(options: {
  attachments: TaskAttachment[];
  hostPath: string;
  executionPath: string;
  download(id: string, etag?: string): Promise<Response>;
}) {
  return materializeAttachmentFiles({
    ...options,
    kind: "task",
    extension: ({ filename, mediaType }) => (
      typeof filename === "string" && filename.length > 0 && Buffer.byteLength(filename) <= 255
      && !/[/\\\p{Cc}\p{Cf}\p{Cs}]/u.test(filename)
      && Object.hasOwn(TASK_ATTACHMENT_EXTENSIONS, mediaType)
        ? TASK_ATTACHMENT_EXTENSIONS[mediaType]
        : undefined
    ),
  });
}

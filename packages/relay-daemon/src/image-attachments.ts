import type { ThreadImageAttachment } from "relay-core";
import { materializeAttachmentFiles } from "./attachment-files.js";

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

export async function materializeImages(options: {
  attachments: ThreadImageAttachment[];
  hostPath: string;
  executionPath: string;
  fetchImage(id: string, etag?: string): Promise<Response>;
}) {
  const { files, cleanup } = await materializeAttachmentFiles({
    ...options,
    kind: "image",
    extension: ({ mediaType }) => Object.hasOwn(EXTENSIONS, mediaType) ? EXTENSIONS[mediaType] : undefined,
    download: options.fetchImage,
  });
  return { images: files.map(({ attachment, path }) => ({ path, mediaType: attachment.mediaType })), cleanup };
}

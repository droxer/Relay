import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

interface AttachmentFile {
  id: string;
  bytes: number;
  sha256: string;
}

interface AttachmentWorkspace {
  hostPath: string;
  executionPath: string;
}

// Private, process-local LRU. A hit still requires authorization for the new
// command and lease. Never reuse bytes after a denied or failed request.
const inputs = new Map<string, Buffer>();
let retainedBytes = 0;
const MAX_RETAINED = 24 * 1024 * 1024;

function remember(key: string, content: Buffer) {
  retainedBytes -= inputs.get(key)?.length ?? 0;
  inputs.delete(key);
  inputs.set(key, content);
  retainedBytes += content.length;
  for (const [oldest, bytes] of inputs) {
    if (retainedBytes <= MAX_RETAINED && inputs.size <= 64) break;
    inputs.delete(oldest);
    retainedBytes -= bytes.length;
  }
}

const MAX_BYTES = 10 * 1024 * 1024;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export async function materializeAttachmentFiles<T extends AttachmentFile>(options: AttachmentWorkspace & {
  attachments: T[];
  kind: "image" | "task";
  extension: (attachment: T) => string | undefined;
  download: (id: string, etag?: string) => Promise<Response>;
}) {
  const { attachments, hostPath, executionPath, kind } = options;
  if (!Array.isArray(attachments)) throw new Error("Invalid attachment list.");
  if (attachments.length > 4) throw new Error(`Too many ${kind} attachments.`);
  const files: Array<{ attachment: T; path: string }> = [];
  if (!attachments.length) return { files, cleanup() {} };

  const root = realpathSync(hostPath);
  let parent = root;
  for (const part of [".relay", `${kind}-inputs`]) {
    parent = join(parent, part);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Unsafe ${kind} input directory.`);
  }
  const directory = mkdtempSync(join(parent, "run-"));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    for (const attachment of attachments) {
      const extension = options.extension(attachment);
      if (!extension || !UUID_PATTERN.test(attachment.id) || !/^[a-f0-9]{64}$/.test(attachment.sha256)
          || !Number.isSafeInteger(attachment.bytes) || attachment.bytes < 1 || attachment.bytes > MAX_BYTES) {
        throw new Error(`Invalid ${kind} attachment.`);
      }
      const key = JSON.stringify([root, kind, attachment.id, attachment.sha256, attachment.bytes]);
      const cached = inputs.get(key);
      const response = await options.download(attachment.id, cached ? `"${attachment.sha256}"` : undefined);
      const content = response.status === 304 && cached ? cached : await verifiedAttachment(response, attachment);
      remember(key, content);
      const file = join(directory, `${files.length}.${extension}`);
      writeFileSync(file, content, { flag: "wx", mode: 0o600 });
      const path = executionPath === hostPath ? file
        : `${executionPath.replace(/[\\/]+$/, "")}/${relative(root, file).split(sep).join("/")}`;
      files.push({ attachment, path });
    }
    return { files, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function verifiedAttachment(response: Response, attachment: AttachmentFile): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`Attachment unavailable (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  const digest = createHash("sha256");
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > attachment.bytes) throw new Error("Attachment exceeds its declared size.");
      digest.update(chunk.value);
      chunks.push(Buffer.from(chunk.value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (bytes !== attachment.bytes || digest.digest("hex") !== attachment.sha256) {
    throw new Error("Attachment failed integrity verification.");
  }
  return Buffer.concat(chunks, bytes);
}

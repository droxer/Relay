import { isDeliverable } from "./generated-files.js";

// Leave room below the backend's default 4 MiB JSON body limit for the
// transcript and other completion fields. Count serialized bytes, including
// Base64 expansion, rather than the source files' sizes.
const TERMINAL_PAYLOAD_BYTES = 3 * 1024 * 1024;

export function terminalEventPayload(event: Record<string, unknown>, metadataOnly = false): Record<string, unknown> {
  const files = Array.isArray(event.generatedFiles) ? event.generatedFiles : [];
  let bytes = metadataOnly ? 0 : Buffer.byteLength(JSON.stringify(event));
  const generatedFiles = [...files];
  for (let index = files.length - 1; index >= 0; index--) {
    if (!metadataOnly && bytes <= TERMINAL_PAYLOAD_BYTES) break;
    const file = files[index];
    if (!file || typeof file !== "object" || typeof file.contentBase64 !== "string") continue;
    const { contentBase64: _content, ...metadata } = file;
    const replacement = { ...metadata, snapshotSkipped: "too-large" };
    bytes += Buffer.byteLength(JSON.stringify(replacement)) - Buffer.byteLength(JSON.stringify(file));
    generatedFiles[index] = replacement;
  }
  const result: Record<string, unknown> = { ...event, ...(files.length ? { generatedFiles } : {}) };
  // A server with a smaller configured limit may still reject the payload.
  // Exit evidence and artifact metadata take precedence over inline content.
  if (metadataOnly) delete result.agentLog;
  return result;
}

export class OversizedReportResponse extends Response {}

export async function sendTerminalEvent(send: typeof fetch, input: Parameters<typeof fetch>[0], init: RequestInit,
  event: Record<string, unknown>): Promise<Response> {
  // Old outboxes can contain multi-megabyte logs. Keep the original on
  // disk until acceptance, but let the backend rebuild the fallback log
  // from streamed output instead of sending an already oversized body.
  const oversized = typeof init.body === "string" && Buffer.byteLength(init.body) > TERMINAL_PAYLOAD_BYTES;
  let rejectedBody = oversized ? undefined : init.body;
  if (!oversized) {
    const response = await send(input, init);
    if (response.status !== 413) return response;
    await response.body?.cancel();
  }
  // Old pending reports may contain an entire checkout. Preserve inline
  // deliverables if dropping non-deliverables alone makes the report fit.
  const files = Array.isArray(event.generatedFiles) ? event.generatedFiles : [];
  const kept = files.filter(file => typeof file?.relativePath !== "string" || isDeliverable(file.relativePath));
  const filtered = kept.length < files.length ? { ...event, generatedFiles: kept } : event;
  if (oversized && filtered !== event) {
    const reduced = JSON.stringify(filtered);
    if (Buffer.byteLength(reduced) <= TERMINAL_PAYLOAD_BYTES) {
      const response = await send(input, { ...init, body: reduced });
      if (response.status !== 413) return response;
      await response.body?.cancel();
      rejectedBody = reduced;
    }
  }
  const body = JSON.stringify(terminalEventPayload(filtered, true));
  if (body !== rejectedBody) {
    const compact = await send(input, { ...init, body });
    if (compact.status !== 413) return compact;
    await compact.body?.cancel();
  }
  // Retain exit evidence, but don't let live delivery and replay hammer a
  // server that refuses even the smallest representation.
  return new OversizedReportResponse("Terminal event exceeds the server body limit.", {
    status: 503, headers: { "Retry-After": "60" },
  });
}

import { createHash } from "node:crypto";

const header = "X-Relay-Preview";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Keep only hashes. The local outbox and its receipt always use the full body.
export function reusePreviewContent(send: typeof fetch): typeof fetch {
  const accepted = new Map<string, Set<string>>();
  return async (input, init) => {
    const body = init?.body;
    if (typeof body !== "string" || body.length < 4096 || !body.includes('"generatedFiles":')) return send(input, init);
    let event;
    try { event = JSON.parse(body); } catch { return send(input, init); }
    if (!Array.isArray(event?.generatedFiles) || !event.leaseId) return send(input, init);
    const scope = JSON.stringify([event.commandId, event.leaseId, event.sessionId, event.runId]);
    const headers = new Headers(init?.headers);
    if (event.type === "run.files") {
      headers.set(header, "offer");
      const response = await send(input, { ...init, headers });
      if (response.ok && response.headers.get(header) === "accepted") {
        const hashes = accepted.get(scope) ?? new Set<string>();
        for (const file of event.generatedFiles) {
          const text = file?.contentBase64;
          if (typeof text === "string" && text.length >= 4096) hashes.add(digest(text));
        }
        accepted.set(scope, hashes);
        if (accepted.size > 64) accepted.delete(accepted.keys().next().value!);
      }
      return response;
    }
    const hashes = accepted.get(scope);
    if (!hashes || !headers.has("X-Relay-Report-Digest") || !["run.completed", "run.failed"].includes(event.type)) {
      return send(input, init);
    }
    accepted.delete(scope);
    const compact = body.replace(/"contentBase64":"([A-Za-z0-9+/=]{4096,})"/g, (field, content: string) => {
      const hash = digest(content);
      return hashes.has(hash) ? '"contentBase64":"@' + hash + '"' : field;
    });
    if (compact === body) return send(input, init);
    headers.set(header, "references");
    headers.delete("Content-Length");
    const response = await send(input, { ...init, headers, body: compact });
    // Another worker may have no dictionary. Older workers see a digest
    // mismatch. Never let either turn into a permanent outbox rejection.
    if (response.status === 400) {
      const error = await response.clone().json().catch(() => null);
      if (error?.detail !== "Invalid durable report identity or digest." && error?.detail !== "Invalid preview references.") {
        return response;
      }
    } else if (response.status !== 412 && response.status !== 415) return response;
    await response.body?.cancel();
    return send(input, init);
  };
}

import { promisify } from "node:util";
import { gzip } from "node:zlib";

import { reusePreviewContent } from "./preview-content.js";

const compress = promisify(gzip);

// The backend admits one /events or /reports POST per Computer. Share that
// slot across live delivery and replay, without holding it during retry delays.
export function serializeReportUploads(send: typeof fetch, acceptsGzip = () => false): typeof fetch {
  const upload = reusePreviewContent(async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // Keep the outbox and receipt digest bound to the original UTF-8 bytes.
    if (acceptsGzip() && typeof init?.body === "string" && Buffer.byteLength(init.body) >= 1024) {
      const bytes = await compress(init.body, { level: 1 });
      signal?.throwIfAborted();
      if (bytes.length < Buffer.byteLength(init.body)) {
        const headers = new Headers(init.headers);
        headers.set("Content-Encoding", "gzip");
        headers.delete("Content-Length");
        const response = await send(input, { ...init, headers, body: new Uint8Array(bytes) });
        // API and ingestion workers roll independently. An older worker
        // rejects compressed bytes before it can process the JSON.
        if (response.status === 400) {
          const error = await response.clone().json().catch(() => null);
          if (error?.detail !== "Invalid JSON request body.") return response;
        } else if (response.status !== 415) return response;
        await response.body?.cancel();
        signal?.throwIfAborted();
      }
    }
    return await send(input, init);
  });
  let busy = false;
  const waiting = new Set<() => void>();

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    if (busy) {
      const turn = Promise.withResolvers<void>();
      const cancel = () => {
        if (waiting.delete(turn.resolve)) turn.reject(signal?.reason);
      };
      waiting.add(turn.resolve);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        await turn.promise;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    }
    busy = true;
    try {
      signal?.throwIfAborted();
      return await upload(input, init);
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else {
        busy = false;
      }
    }
  };
}

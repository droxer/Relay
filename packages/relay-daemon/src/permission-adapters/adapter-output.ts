import type { Readable } from "node:stream";

// Also shipped standalone in ACP guests. Match relay-core's RuntimeLines limit.
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const LIMIT_MESSAGE = "Runtime output line exceeded the adapter limit.";

export function outputLimitFields(message: string) {
  return message === LIMIT_MESSAGE ? { code: "runtime_output_limit" } : {};
}

// Stop at the first oversized frame. Skipping an RPC response could leave the
// caller waiting forever. Decode UTF-8 across chunks and accept a final line at EOF.
export function readAdapterOutput(
  input: Readable,
  line: (text: string) => void,
  failed: (error: Error) => void,
  closed: () => void,
): void {
  let pending = "";
  let done = false;
  function finish(error?: Error): void {
    if (done) return;
    done = true;
    if (error) failed(error);
    else if (pending) line(pending);
    pending = "";
    closed();
  }
  input.once("end", () => finish());
  input.once("close", () => finish());
  input.on("error", finish);
  input.setEncoding("utf8").on("data", (chunk: string) => {
    if (done) return;
    const breaks = /[\r\n]/g;
    let offset = 0;
    while (offset < chunk.length) {
      const boundary = breaks.exec(chunk);
      const end = boundary?.index ?? chunk.length;
      if (pending.length + end - offset > MAX_LINE_CHARS) {
        finish(new Error(LIMIT_MESSAGE));
        return;
      }
      pending += chunk.slice(offset, end);
      if (!boundary) return;
      if (pending) line(pending);
      pending = "";
      offset = end + 1;
    }
  });
}

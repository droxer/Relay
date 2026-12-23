// Limit a single frame independently of the retained transcript. A clipped
// suffix must never be parsed as a new event, even if it looks like JSON.
const MAX_LINE_CHARS = 4 * 1024 * 1024;

export class RuntimeLines {
  private pending = "";
  private dropping = false;
  overflowed = false;

  *feed(chunk: string): Generator<string> {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const end = newline < 0 ? chunk.length : newline;
      if (this.pending.length + end - offset > MAX_LINE_CHARS) {
        this.pending = "";
        this.dropping = true;
        this.overflowed = true;
      }
      if (!this.dropping) this.pending += chunk.slice(offset, end);
      if (newline < 0) return;
      const line = this.pending.trim();
      this.pending = "";
      this.dropping = false;
      offset = newline + 1;
      if (line) yield line;
    }
  }
}

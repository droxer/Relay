import { forwardRef } from "react";
import type { ParsedMention } from "../../lib/mentions";

/**
 * The `@Name` pills the composer draws behind its textarea.
 *
 * A textarea cannot style a range of its own value, so the draft is mirrored
 * into this layer glyph-for-glyph — same font, same padding, same wrapping —
 * with the mention runs given a pill. The mirror's own text is transparent:
 * what you read is still the real textarea on top, so caret, selection, and
 * IME behaviour are untouched. The layer is inert to the pointer.
 */
export const MentionHighlight = forwardRef<HTMLDivElement, {
  text: string;
  mentions: readonly ParsedMention[];
  tasks: readonly { start: number; end: number }[];
}>(function MentionHighlight({ text, mentions, tasks }, ref) {
  const tokens = [...mentions, ...tasks].sort((a, b) => a.start - b.start);
  let cursor = 0;
  const runs = [];
  for (const token of tokens) {
    if (token.start < cursor) continue;
    runs.push(text.slice(cursor, token.start));
    runs.push(<span key={token.start}
      className={"eligible" in token ? "composer-mention-token" : "composer-task-token"}
      data-eligible={"eligible" in token && token.eligible || undefined}>
      {text.slice(token.start, token.end)}
    </span>);
    cursor = token.end;
  }
  return (
    <div ref={ref} className="composer-highlight" aria-hidden="true">
      {runs}{text.slice(cursor)}
      {text.endsWith("\n") ? "​" : null}
    </div>
  );
});

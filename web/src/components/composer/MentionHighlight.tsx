import { forwardRef } from "react";
import type { ParsedMention } from "../../lib/mentions";

/**
 * The `@Name`, `/goal`, `$skill`, and `#task` highlights the composer draws behind its textarea.
 *
 * A textarea cannot style a range of its own value, so the draft is mirrored
 * into this layer glyph-for-glyph — same font, same padding, same wrapping —
 * with recognized runs given matching pills. The mirror's own text is transparent:
 * what you read is still the real textarea on top, so caret, selection, and
 * IME behaviour are untouched. The layer is inert to the pointer.
 */
export const MentionHighlight = forwardRef<HTMLDivElement, {
  text: string;
  mentions: readonly ParsedMention[];
  tasks: readonly { start: number; end: number }[];
  goal?: { start: number; end: number };
  skills?: readonly { start: number; end: number }[];
}>(function MentionHighlight({ text, mentions, tasks, goal, skills = [] }, ref) {
  const goalToken = goal ? (() => {
    const raw = text.slice(goal.start, goal.end);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    return trimmed ? { start: goal.start + lead, end: goal.start + lead + trimmed.length, kind: "goal" as const } : null;
  })() : null;
  const tokens = [
    ...mentions.map((token) => ({ start: token.start, end: token.end, kind: "mention" as const, eligible: token.eligible })),
    ...(goalToken ? [goalToken] : []),
    ...tasks.map((token) => ({ start: token.start, end: token.end, kind: "task" as const })),
    ...skills.map((token) => ({ start: token.start, end: token.end, kind: "skill" as const })),
  ].sort((a, b) => a.start - b.start);
  let cursor = 0;
  const runs = [];
  for (const token of tokens) {
    if (token.start < cursor) continue;
    runs.push(text.slice(cursor, token.start));
    const className = token.kind === "mention"
      ? "composer-mention-token"
      : token.kind === "goal"
        ? "composer-goal-token"
        : token.kind === "skill"
          ? "composer-skill-token"
          : "composer-task-token";
    runs.push(<span key={`${token.kind}-${token.start}`}
      className={className}
      data-eligible={token.kind === "mention" && token.eligible || undefined}>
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

export const OPEN_LIMIT = 6;
export const INDEPENDENT_LIMIT = 12;
export const OPEN_ROUNDS = 2;
export const MAX_ROUNDS = 5;
export const RUNTIMES = ["codex", "claude", "pi", "opencode", "antigravity"];

export function discussionStage(item: { synthesizer?: boolean; discussionReply?: boolean }) {
  return item.synthesizer ? "summary" : item.discussionReply ? "reply" : "opening";
}

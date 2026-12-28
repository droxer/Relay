import type { RelaySession } from "../types.js";

export const OPEN_LIMIT = 6;
export const INDEPENDENT_LIMIT = 12;
export const OPEN_ROUNDS = 2;
export const MAX_ROUNDS = 5;
export const RUNTIMES = ["codex", "claude", "pi", "opencode", "antigravity"];

export function discussionStage(item: { synthesizer?: boolean; discussionReply?: boolean }) {
  return item.synthesizer ? "summary" : item.discussionReply ? "reply" : "opening";
}

export function conversationFor(session?: RelaySession | null) {
  const rounds = session?.collaborationRounds;
  const last = rounds?.at(-1);
  if (!last?.deliberation?.conversational) return;
  const source = last.deliberation.summaryOfRoundId;
  return source ? rounds?.find(round => round.roundId === source && round.deliberation?.conversational) : last;
}

export function discussionBot(plan?: { deliberation?: { conversational?: boolean } }) {
  const config = plan?.deliberation;
  return config?.conversational && "coordinatorAgentId" in config && typeof config.coordinatorAgentId === "string"
    ? config.coordinatorAgentId : undefined;
}

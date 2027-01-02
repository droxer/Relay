import type { RelaySession } from "../types.js";
import { parseMentions, type MentionCandidate } from "./mentions.ts";
import { skillRangesAt } from "./skillCommands.ts";

const shortcut = /^\s*\/goal(?:\s+|$)/;

/** Keep offsets in the original draft for the textarea, menu and highlight mirror. */
export function composerPrefix(text: string, candidates: readonly MentionCandidate[]) {
  const first = shortcut.exec(text);
  const offset = first?.[0].length ?? 0;
  const address = parseMentions(text.slice(offset), candidates);
  const parsed = !offset ? address : {
    ...address,
    mentions: address.mentions.map(m => ({ ...m, start: m.start + offset, end: m.end + offset })),
  };
  const addressEnd = parsed.mentions.at(-1)?.end ?? 0;
  const match = first ?? (addressEnd ? shortcut.exec(text.slice(addressEnd)) : null);
  const start = first ? 0 : addressEnd;
  const goal = match ? { start, end: start + match[0].length } : undefined;
  return { parsed, goal, skillStart: Math.max(addressEnd, goal?.end ?? 0) };
}

/** Keep addresses and Skills on the delivered message, outside the completion condition. */
export function goalCommand(text: string, candidates: readonly MentionCandidate[]) {
  if (!text.includes("/goal")) return;
  const { parsed, goal, skillStart } = composerPrefix(text, candidates);
  if (!goal) return;
  const message = [text.slice(0, goal.start), text.slice(goal.end)].filter(Boolean).join(" ").trim();
  const objective = text.slice(skillRangesAt(text, skillStart).at(-1)?.end ?? skillStart).trim();
  return {
    message,
    addressed: parsed.mentions.length > 0,
    goalMode: { criteria: [objective] },
  };
}

export function goalProgress(session: RelaySession | undefined, running: boolean) {
  const round = session?.collaborationRounds?.find(item => item.roundId === session.activeRoundId);
  if (!session || !round?.goalMode) return;
  if (session.status === "cancelled") return { key: "thread.goal_stopped" } as const;
  if (running) return { key: "thread.goal_running" } as const;
  if (session.status !== "completed") return;
  if (session.workOutcome === "blocked") {
    return { key: "thread.goal_check", reason: session.inputQuestion || session.finalOutcome } as const;
  }
  if (session.workOutcome !== "reported_done") return;
  const last = session.agentRuns.at(-1);
  if (last?.workResult?.goalDecision?.verdict === "met" && round.assignments.some(a => a.assignmentId === last.assignmentId)) {
    return { key: "thread.goal_met" } as const;
  }
}

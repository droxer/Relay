import type { RelaySession } from "../types.js";
import { userMessageBeforeRound } from "./handoffStatus.ts";
import { parseMentions, type MentionCandidate } from "./mentions.ts";
import { skillRangesAt } from "./skillCommands.ts";

export type ComposerSlashKind = "goal" | "delegate" | "handoff";

export type ComposerSlashToken = {
  kind: ComposerSlashKind;
  start: number;
  end: number;
};

const shortcut = /^\s*\/goal(?:\s+|$)/;
const commandShortcut = /^\s*\/(goal|delegate|handoff)(?:\s+|$)/;

/** Strip a leading `/goal` command (before or right after recognized `@Agent` addresses). */
export function stripLeadingGoal(
  text: string,
  mentionNames: readonly string[] = [],
): { text: string; goal: boolean } {
  if (!text.includes("/goal")) return { text, goal: false };
  const first = shortcut.exec(text);
  if (first) {
    return { text: text.slice(first[0].length), goal: true };
  }
  if (!mentionNames.length) return { text, goal: false };
  const addresses = [...new Set(mentionNames.filter(Boolean).map((name) => `@${name.toLowerCase()}`))]
    .sort((left, right) => right.length - left.length);
  let cursor = 0;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  let matchedAny = false;
  while (text.startsWith("@", cursor)) {
    const lowered = text.slice(cursor).toLowerCase();
    const matched = addresses.find((address) => {
      if (!lowered.startsWith(address)) return false;
      const next = text[cursor + address.length];
      return next === undefined || /\s/.test(next);
    });
    if (!matched) break;
    matchedAny = true;
    cursor += matched.length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  }
  if (!matchedAny) return { text, goal: false };
  const after = shortcut.exec(text.slice(cursor));
  if (!after) return { text, goal: false };
  const before = text.slice(0, cursor).trimEnd();
  const rest = text.slice(cursor + after[0].length);
  return { text: rest ? `${before} ${rest}` : before, goal: true };
}

/** User message ids whose round initiated a Goal (excluding Relay continuation rounds). */
export function goalMessageIds(session: RelaySession | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!session?.collaborationRounds?.length || !session.events?.length) return ids;
  const seenGoals = new Set<string>();
  for (const round of session.collaborationRounds) {
    const goal = round.goalMode;
    if (!goal || round.parentRoundId) continue;
    const goalKey = goal.goalId || round.roundId;
    if (seenGoals.has(goalKey)) continue;
    const messageId = userMessageBeforeRound(session.events, round.roundId, session.id);
    if (messageId) {
      ids.add(messageId);
      seenGoals.add(goalKey);
    }
  }
  return ids;
}

/** User message ids whose round was directly delegated by a person (excluding agent-initiated delegations). */
export function delegationMessageIds(session: RelaySession | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!session?.collaborationRounds?.length || !session.events?.length) return ids;
  const runAssignments = new Set(session.agentRuns.map((run) => run.assignmentId));
  for (const round of session.collaborationRounds) {
    const delegation = round.delegation;
    if (!delegation || runAssignments.has(delegation.requesterAssignmentId)) continue;
    const messageId = userMessageBeforeRound(session.events, round.roundId, session.id);
    if (messageId) ids.add(messageId);
  }
  return ids;
}

/** Remove a parsed leading slash command token while keeping surrounding text spaced cleanly. */
export function stripSlashCommand(
  text: string,
  command: Pick<ComposerSlashToken, "start" | "end">,
): string {
  const before = text.slice(0, command.start).trimEnd();
  const after = text.slice(command.end).trimStart();
  return before && after ? `${before} ${after}` : before || after;
}

/** Swap a parsed leading slash command token in place, preserving surrounding whitespace. */
export function replaceSlashCommand(
  text: string,
  command: ComposerSlashToken,
  nextKind: ComposerSlashKind,
): string {
  const raw = text.slice(command.start, command.end);
  const updated = raw.replace(`/${command.kind}`, `/${nextKind}`);
  return `${text.slice(0, command.start)}${updated}${text.slice(command.end)}`;
}

/** Keep offsets in the original draft for the textarea, menu and highlight mirror. */
export function composerPrefix(text: string, candidates: readonly MentionCandidate[]) {
  const first = commandShortcut.exec(text);
  const offset = first?.[0].length ?? 0;
  const address = parseMentions(text.slice(offset), candidates);
  const parsed = !offset ? address : {
    ...address,
    mentions: address.mentions.map(m => ({ ...m, start: m.start + offset, end: m.end + offset })),
  };
  const addressEnd = parsed.mentions.at(-1)?.end ?? 0;
  const match = first ?? (addressEnd ? commandShortcut.exec(text.slice(addressEnd)) : null);
  const start = first ? 0 : addressEnd;
  const command: ComposerSlashToken | undefined = match
    ? { kind: match[1] as ComposerSlashKind, start, end: start + match[0].length }
    : undefined;
  const goal = command?.kind === "goal" ? { start: command.start, end: command.end } : undefined;
  const skillStart = command?.kind === "handoff" ? text.length : Math.max(addressEnd, command?.end ?? 0);
  return { parsed, command, goal, skillStart };
}

/** Parse a leading `/delegate` or `/handoff` command (before or right after `@Agent` addresses). */
export function mentionCommand(text: string, candidates: readonly MentionCandidate[]) {
  if (!text.includes("/delegate") && !text.includes("/handoff")) return;
  const { parsed, command } = composerPrefix(text, candidates);
  if (!command || command.kind === "goal") return;
  const message = stripSlashCommand(text, command);
  const restStart = Math.max(parsed.mentions.at(-1)?.end ?? 0, command.end);
  const objective = text.slice(restStart).trim();
  return {
    kind: command.kind,
    command,
    parsed,
    message,
    objective,
  };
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

export type GoalStatusBadge = {
  key: "thread.goal_running" | "thread.goal_stopped" | "thread.goal_met" | "thread.goal_check";
  variant: "live" | "neutral" | "success" | "warning";
  tone: "live" | "neutral" | "good" | "warn";
  shape?: "muted";
  reason?: string;
};

export function goalStatusBadge(progress: ReturnType<typeof goalProgress>): GoalStatusBadge | undefined {
  if (!progress) return undefined;
  switch (progress.key) {
    case "thread.goal_running":
      return { key: progress.key, variant: "live", tone: "live" };
    case "thread.goal_met":
      return { key: progress.key, variant: "success", tone: "good" };
    case "thread.goal_check":
      return { key: progress.key, variant: "warning", tone: "warn", reason: progress.reason };
    case "thread.goal_stopped":
      return { key: progress.key, variant: "neutral", tone: "neutral", shape: "muted" };
  }
}

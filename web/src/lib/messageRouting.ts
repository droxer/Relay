import type { AgentName, RelaySession, ThreadMessageInput } from "../types.js";
import { parseMentions, type MentionCandidate } from "./mentions.ts";

type RoutedComposerMessage = {
  agentId: string;
  agent: AgentName;
  goal: string;
};

/** Build a message for the agent selected in the composer footer. */
export function routeComposerMessage(
  raw: string,
  activeAgent: { id: string; executorKind: AgentName },
): RoutedComposerMessage {
  return {
    agentId: activeAgent.id,
    agent: activeAgent.executorKind,
    goal: raw.trim(),
  };
}

type ThreadMessageAddress = {
  blocked: boolean;
  reason?: "mention" | "selected-agent";
  addressAgentIds: string[];
};

/**
 * Resolve exactly who a composer message addresses.
 *
 * A leading mention wins over the footer selection. Omitting
 * `defaultAgentId` intentionally addresses the room (for example, a team
 * thread). Supplying a null, unknown, or unavailable selection blocks rather
 * than silently widening the message to the room.
 */
export function resolveThreadMessageAddress({ text, candidates, defaultAgentId, literal = false }: {
  text: string;
  candidates: readonly MentionCandidate[];
  defaultAgentId?: string | null;
  /** The text is a picked answer, sent as written: a leading "@" in it is
   *  the agent's wording, not an address. */
  literal?: boolean;
}): ThreadMessageAddress {
  const parsed = literal ? { blocked: false, addressAgentIds: [] } : parseMentions(text, candidates);
  if (parsed.blocked) {
    return { blocked: true, reason: "mention", addressAgentIds: [] };
  }
  if (parsed.addressAgentIds.length) {
    return { blocked: false, addressAgentIds: parsed.addressAgentIds };
  }
  if (defaultAgentId === undefined) {
    return { blocked: false, addressAgentIds: [] };
  }
  const selectedCandidate = candidates.find(
    (candidate) => candidate.id === defaultAgentId && candidate.eligible,
  );
  if (!selectedCandidate) {
    return { blocked: true, reason: "selected-agent", addressAgentIds: [] };
  }
  return { blocked: false, addressAgentIds: [selectedCandidate.id] };
}

/** Stable retry identity for one semantic continued-thread request. */
export function threadMessageOperationKey({ deliberation, delegateAgentId, attachmentIds, sessionId, text, intent, addressAgentIds, addressTeamId = null, style, questionId = null, approve = false }: {
  deliberation?: ThreadMessageInput["deliberation"];
  sessionId: string;
  delegateAgentId?: string;
  attachmentIds?: string[];
  text: string;
  intent: ThreadMessageInput["intent"];
  addressAgentIds: readonly string[];
  /** Aiming the same text at another team is a different request. */
  addressTeamId?: string | null;
  style?: ThreadMessageInput["style"] | null;
  /** The same words answering a newer question are a new answer. */
  questionId?: string | null;
  /** Approving a wait is a different request from asking for changes. */
  approve?: boolean;
}): string {
  return JSON.stringify([
    sessionId,
    text,
    ...(delegateAgentId ? [{ delegateAgentId }] : []),
    ...(attachmentIds?.length ? [{ attachmentIds }] : []),
    intent,
    ...(deliberation ? [{ deliberation }] : []),
    [...new Set(addressAgentIds)].sort(),
    ...(addressTeamId && addressAgentIds.length === 0 ? [addressTeamId] : []),
    ...(style && intent === "accomplish" && addressAgentIds.length === 0 ? [{ style }] : []),
    ...(questionId && intent === "accomplish" ? [{ questionId, ...(approve ? { approve } : {}) }] : []),
  ]);
}

/**
 * Build semantic intent for a message typed into a thread.
 *
 * Addressing is resolved and validated before this serialization boundary.
 */
export function threadMessageInput({ text, intent = "accomplish", addressAgentIds, addressTeamId = null, userMessageId, style, workflowId, questionId = null, approve = false }: {
  text: string;
  /** `discuss` asks without handing out work; styles apply only to work. */
  intent?: ThreadMessageInput["intent"];
  /** Empty intentionally addresses the whole room. */
  addressAgentIds: readonly string[];
  /** Another team on the thread's computer; ignored when agents are named. */
  addressTeamId?: string | null;
  userMessageId: string;
  style?: ThreadMessageInput["style"] | null;
  workflowId?: string;
  /** The wait this message answers; an answer always resumes work. */
  questionId?: string | null;
  /** With `questionId` naming an approval wait: approve its held step. */
  approve?: boolean;
}): ThreadMessageInput {
  return {
    text,
    intent,
    userMessageId,
    idempotencyKey: userMessageId,
    ...(questionId && intent === "accomplish" ? { questionId, ...(approve ? { approve: true } : {}) } : {}),
    ...(workflowId && intent === "accomplish" && addressAgentIds.length === 0 ? { workflowId } : {}),
    ...(style && !workflowId && intent === "accomplish" && addressAgentIds.length === 0 ? { style } : {}),
    ...(addressAgentIds.length
      ? { addressAgentIds: [...addressAgentIds] }
      : addressTeamId
      ? { addressTeamId }
      : {}),
  };
}

/**
 * Which team, if any, runs a started thread's next round.
 *
 * A thread is pinned to its computer, not to a roster, so the composer may
 * aim a round at any team on that computer — or, in a team thread, at one
 * agent. `roomTarget` is the store's "whole room" flag: in a team thread the
 * room *is* the team. Only a team other than the thread's own needs to be
 * named on the wire; the thread's own team is simply the room.
 */
export function threadRoundTeam({ threadTeamId, pickedTeamId, roomTarget }: {
  threadTeamId: string | null | undefined;
  pickedTeamId: string | null;
  roomTarget: boolean;
}): { teamId: string | null; addressTeamId: string | null } {
  const teamId = pickedTeamId ?? (threadTeamId && roomTarget ? threadTeamId : null);
  return { teamId, addressTeamId: teamId && teamId !== threadTeamId ? teamId : null };
}

export function recordedMessage(thread: RelaySession, sessionId: string, messageId: string) {
  if (thread.id !== sessionId) return;
  const event = thread.events?.find(event => event.id === messageId);
  return event?.type === "user.message" ? event : undefined;
}

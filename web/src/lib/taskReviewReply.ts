import type { TaskReview } from "../types";

/** Carry one explicit Request changes action from the record/dialog to the
 * Thread composer. Never persist it or infer it from a linked Thread alone. */
let pending: { sessionId: string; revision: string; agentId: string } | undefined;

export function requestTaskChanges(brief: TaskReview) {
  pending = brief.sessionId && brief.reworkAgentId && brief.status === "review"
    ? { sessionId: brief.sessionId, revision: brief.revision, agentId: brief.reworkAgentId }
    : undefined;
}

export function discardTaskChanges(sessionId: string) {
  if (pending?.sessionId === sessionId) pending = undefined;
}

export function takeTaskChanges(sessionId: string, agents: readonly string[], personal: boolean) {
  const request = pending;
  if (request?.sessionId !== sessionId) return;
  pending = undefined;
  if (personal && agents.length === 1 && agents[0] === request.agentId) return request.revision;
}

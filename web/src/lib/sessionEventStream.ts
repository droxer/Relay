import { relayApiEndpoint } from "./apiOrigin.ts";
import type { RelaySession, SessionStatus } from "../types.js";

const TERMINAL_SESSION_STATUSES: ReadonlySet<SessionStatus> = new Set(["completed", "failed", "cancelled"]);
const SEQ_CURSOR_PREFIX = "seq:";

export function isTerminalSessionStatus(status: SessionStatus | undefined): boolean {
  return Boolean(status && TERMINAL_SESSION_STATUSES.has(status));
}

export function shouldTailSessionEvents(status: SessionStatus | undefined): boolean {
  return Boolean(status && !isTerminalSessionStatus(status));
}

export function lastSessionEventId(sessions: readonly RelaySession[] | undefined, sessionId: string): string | undefined {
  const events = sessions?.find((session) => session.id === sessionId)?.events;
  return events?.at(-1)?.id;
}

/** Monotonic next-sequence cursor derived from the cached session's event window. */
export function sessionEventSequence(
  sessions: readonly RelaySession[] | undefined,
  sessionId: string,
): number | undefined {
  const session = sessions?.find((item) => item.id === sessionId);
  if (!session || session.events.length === 0) return undefined;
  return (session.eventStart ?? 0) + session.events.length;
}

/** Parse a `seq:<n>` SSE Last-Event-ID into the next sequence to read (`n + 1`). */
export function parseSequenceCursor(cursor: string | undefined): number | undefined {
  if (!cursor || !cursor.startsWith(SEQ_CURSOR_PREFIX)) return undefined;
  const raw = cursor.slice(SEQ_CURSOR_PREFIX.length);
  if (!/^\d+$/.test(raw)) return undefined;
  const next = Number(raw) + 1;
  return Number.isSafeInteger(next) ? next : undefined;
}

export function sessionEventsUrl(
  sessionId: string,
  afterEventId?: string,
  afterSequence?: number,
): string {
  const base = relayApiEndpoint(`/threads/${encodeURIComponent(sessionId)}/events`);
  if (typeof afterSequence === "number" && Number.isInteger(afterSequence) && afterSequence >= 0) {
    return `${base}?afterSequence=${afterSequence}&cursor=sequence`;
  }
  return afterEventId ? `${base}?after=${encodeURIComponent(afterEventId)}` : base;
}

type RelayEvent = RelaySession["events"][number];

function validOutput(entry: { stream: string; text: string }) {
  return (entry?.stream === "stdout" || entry?.stream === "stderr") && typeof entry.text === "string";
}

/** Reject missing inputs before the reducers or transcript consume a position.
 * Unknown event types remain forward-compatible with newer servers. */
export function usableSessionEvent(event: RelayEvent, sessionId: string): boolean {
  if (typeof event?.id !== "string" || !event.id || typeof event.type !== "string" || !event.type
    || event.sessionId !== sessionId) return false;
  switch (event.type) {
    case "agent.output": return !!event.runId && validOutput(event);
    case "agent.output.batch": return !!event.runId && Array.isArray(event.entries) && event.entries.every(validOutput);
    case "agent.permission_requested": return !!event.request?.id;
    case "agent.tasks_referenced":
      return !!event.runId && !!event.agent && Array.isArray(event.taskIds) && event.taskIds.length <= 100
        && event.taskIds.every(id => typeof id === "string" && id.length > 0 && id.length <= 128);
    case "agent.collaboration": return !!event.collaboration;
    case "artifact.created": return !!event.artifact?.id;
    case "collaboration.round.started": return !!event.manifest?.roundId;
    case "workflow.started": return Array.isArray(event.assignments) && event.assignments.every(Boolean);
    case "human.decision": return !!event.decision?.id;
    case "system.notice": return Array.isArray(event.skillsSkipped);
    case "user.message":
    case "user.live_message": return typeof event.text === "string";
    default: return true;
  }
}

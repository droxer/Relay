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
  return Number(raw) + 1;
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

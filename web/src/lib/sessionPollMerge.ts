import type { RelaySession, SessionSummary } from "../types.js";
import { omit } from "./omit.ts";

type RelayEvent = RelaySession["events"][number];

export const SESSIONS_QUERY_KEY = ["relay", "sessions"] as const;

/**
 * A session as the summary poll leaves it. `summaryEventCount` is the event
 * count the last summary reported: the summary carries status but not the
 * runs or rounds, so a session whose events trail that count holds stale run
 * data until its detail is fetched again. A fetched snapshot or streamed
 * events clear the gap.
 */
type PolledSession = RelaySession & { summaryEventCount?: number; detailProjection?: boolean };

function summaryFields(summary: SessionSummary) {
  // Older servers can ignore view=summary. Their full list records must not
  // replace the compact transcript window, runs, or queue already hydrated.
  return omit(summary as SessionSummary & Partial<RelaySession>,
    "eventCount", "runCount", "artifactCount", "events", "eventStart",
    "transcriptRevision", "agentRuns", "participants", "decisions", "artifacts",
    "collaborationRounds", "messageQueue",
  );
}

export function observedSessionEventCount(session: RelaySession): number {
  return (session.eventStart ?? 0) + session.events.length;
}

/** Whether the poll has seen events this cached session does not hold yet. */
export function sessionTrailsSummary(session: RelaySession | undefined): boolean {
  const count = (session as PolledSession | undefined)?.summaryEventCount;
  return session !== undefined && count !== undefined && count > observedSessionEventCount(session);
}

/** The summary's event count, kept so a stale session can be refetched. */
export function summaryEventCountOf(session: RelaySession | undefined): number | undefined {
  return (session as PolledSession | undefined)?.summaryEventCount;
}

function inflateSessionSummary(summary: SessionSummary): RelaySession {
  return {
    ...summaryFields(summary),
    summaryEventCount: summary.eventCount,
    workOutcome: summary.workOutcome ?? undefined,
    participants: ["human"],
    agentRuns: [],
    // A summary carries the count but not the records — see the field's note
    // on RelaySession. The backlog's result line needs only the number.
    workspaceArtifactCount: summary.artifactCount,
    artifacts: [],
    decisions: [],
    collaborationRounds: [],
    events: [],
  } as PolledSession;
}

export function mergeSessionSummaries(
  current: RelaySession[],
  summaries: SessionSummary[],
): RelaySession[] {
  const byId = new Map(current.map((session) => [session.id, session]));
  return summaries.map((summary) => {
    const existing = byId.get(summary.id);
    if (!existing) return inflateSessionSummary(summary);
    // A request can return after SSE or another summary advanced the cache.
    if (summary.eventCount < knownEventCount(existing)) return existing;
    const keepDetailTitle = summaryEventCountOf(existing) === undefined
      && summary.eventCount === observedSessionEventCount(existing) && summary.updatedAt <= existing.updatedAt;
    return {
      ...existing,
      ...summaryFields(summary),
      // The opening prompt is immutable. A compact poll must never shorten a hydrated transcript.
      ...(summary.taskGoalTruncated && !existing.taskGoalTruncated
        ? { taskGoal: existing.taskGoal, taskGoalTruncated: undefined }
        : { taskGoalTruncated: summary.taskGoalTruncated }),
      // At the same revision a late list response can carry an older label than
      // the exact record. Keep the detail label and still update derived activity.
      ...(keepDetailTitle && existing.title ? { title: existing.title } : {}),
      summaryEventCount: summary.eventCount,
      detailProjection: undefined,
      workOutcome: summary.workOutcome ?? undefined,
      // A newer summary has no outcome text. Do not pair its new result with
      // an earlier round's reason while the detailed event stream catches up.
      finalOutcome: summary.eventCount > observedSessionEventCount(existing) ? undefined : existing.finalOutcome,
      workspaceArtifactCount: summary.artifactCount,
    } as PolledSession;
  });
}

/** Threads per page of the thread list: the polled first page and each older
 *  page the rail loads as the reader scrolls. */
export const THREAD_PAGE_SIZE = 20;

export function activeThread(row: Pick<SessionSummary, "execution" | "status">): boolean {
  return row.execution ? !["terminal", "recovery_required"].includes(row.execution.phase) : row.status === "running";
}

export function olderActiveIds(rows: RelaySession[]): string[] {
  return rows.slice(THREAD_PAGE_SIZE).filter(activeThread).map(row => row.id).sort();
}

/** Keep row order and ignore any row changed by a stream or another request during lookup. */
export function reconcileOlderThreads(current: RelaySession[], requested: Map<string, RelaySession>, page: SessionSummary[]) {
  const replacements = new Map(mergeSessionSummaries([...requested.values()], page).map(row => [row.id, row]));
  return current.flatMap(row => requested.get(row.id) === row ? replacements.get(row.id) ?? [] : row);
}

/**
 * The polled first page folded into the loaded list. Older pages the reader
 * scrolled to stay: a session older than the page's last row was not in the
 * page's range, so its absence says nothing. One within the range that the
 * page no longer lists is gone (deleted, or no longer this user's) and drops,
 * as it did when the poll returned the whole list. Entries changed since the
 * request began survive until a later poll can reconcile them. `hasOlder` is
 * false when the page was the whole list.
 */
export function mergeSessionHeadPage(
  current: RelaySession[],
  summaries: SessionSummary[],
  hasOlder: boolean,
  atRequestStart: readonly RelaySession[] = current,
): RelaySession[] {
  const head = mergeSessionSummaries(current, summaries);
  const last = summaries.at(-1);
  const headIds = new Set(head.map((session) => session.id));
  const before = new Map(atRequestStart.map(session => [session.id, session]));
  const boundary = last ? Date.parse(last.updatedAt) : 0;
  // Absence only describes the state when the request began. A streamed
  // update, detail fetch, or newly created thread may have moved since then.
  // Reconcile those entries on the next poll rather than discarding live state.
  const older = current.filter((session) =>
    !headIds.has(session.id) && (before.get(session.id) !== session
      || (hasOlder && last && !(Date.parse(session.updatedAt) > boundary))));
  return older.length > 0 ? [...head, ...older] : head;
}

/** An older page appended below the loaded list. A session already loaded
 *  keeps its cached record: the cache is at least as new as the page. */
export function appendOlderSessionPage(
  current: RelaySession[],
  summaries: SessionSummary[],
): RelaySession[] {
  const known = new Set(current.map((session) => session.id));
  const fresh = summaries.filter((summary) => !known.has(summary.id));
  return fresh.length > 0 ? [...current, ...mergeSessionSummaries([], fresh)] : current;
}

export function mergeSessionSnapshotIntoSessions(
  current: RelaySession[],
  snapshot: RelaySession,
  applyEvent?: (session: RelaySession, event: RelayEvent) => RelaySession,
  applyEvents?: (session: RelaySession, events: RelayEvent[]) => RelaySession,
): RelaySession[] {
  const index = current.findIndex((session) => session.id === snapshot.id);
  if (index < 0) return [snapshot, ...current];
  if (current[index] === snapshot) return current;

  const existing = current[index];
  const snapshotEnd = observedSessionEventCount(snapshot);
  let prefix: RelayEvent[] = [];
  let missing: RelayEvent[];
  if (snapshot.eventStart !== undefined) {
    const previousStart = existing.eventStart ?? 0;
    const previousEnd = observedSessionEventCount(existing);
    if (previousStart > snapshotEnd || (existing.events.length > 0 && previousEnd < snapshot.eventStart)) return current;
    if (previousStart < snapshot.eventStart && previousEnd >= snapshot.eventStart) {
      prefix = existing.events.slice(0, snapshot.eventStart - previousStart);
    }
    // Events before the HTTP window were already projected by the server.
    // Replay only the SSE tail received since the snapshot was read.
    missing = existing.events.slice(snapshotEnd - previousStart);
  } else {
    const snapshotIds = new Set(snapshot.events.map((event) => event.id));
    missing = existing.events.filter((event) => !snapshotIds.has(event.id));
  }
  // Neither detail response nor local events cover the newest summary yet.
  if (snapshotEnd + missing.length < knownEventCount(existing)) return current;
  // Replay the entire suffix together: per-event replay copies the growing
  // event array once per delta when a slow snapshot trails the live stream.
  let merged = missing.length === 0 ? snapshot : applyEvents
    ? applyEvents(snapshot, missing)
    : applyEvent ? missing.reduce(applyEvent, snapshot)
    : { ...snapshot, updatedAt: missing.at(-1)!.timestamp, events: [...snapshot.events, ...missing] };
  // A replayed start can clear execution, which was already current in the summary.
  if (missing.length > 0 && summaryEventCountOf(existing) === observedSessionEventCount(merged)) {
    merged = { ...merged, execution: existing.execution };
  }
  if (!merged.taskActivity && existing.taskActivity) merged = { ...merged, taskActivity: existing.taskActivity };
  if (merged === existing) return current;
  const next = [...current];
  next[index] = prefix.length > 0
    ? { ...merged, eventStart: existing.eventStart ?? 0, events: [...prefix, ...merged.events] }
    : merged;
  return next;
}

function knownEventCount(session: RelaySession): number {
  return Math.max(observedSessionEventCount(session), summaryEventCountOf(session) ?? 0);
}

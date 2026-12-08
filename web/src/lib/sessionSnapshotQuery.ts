import type { QueryClient } from "@tanstack/react-query";
import { fetchSessionSnapshot, sessionSnapshotKey } from "./sessionSnapshotRequest";
export { fetchSessionSnapshot } from "./sessionSnapshotRequest";
import { readOlderTranscript } from "../api-client/sessions";
import type { RelaySession } from "../types";
import { applySessionEventUnchecked, applySessionEventsUnchecked } from "./sessionEvents";
import { mergeSessionSnapshotIntoSessions, observedSessionEventCount, SESSIONS_QUERY_KEY } from "./sessionPollMerge";

/** A request that predates a write can have the same event count and an
 * older lease phase. Wait for it before reading the committed execution. */
export async function refreshSessionAfterWrite(client: QueryClient, sessionId: string) {
  if (client.isFetching({ queryKey: sessionSnapshotKey(sessionId), exact: true })) {
    await fetchSessionSnapshot(client, sessionId).catch(() => undefined);
  }
  const snapshot = await fetchSessionSnapshot(client, sessionId);
  if (client.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.some(session => session.id === sessionId)) {
    await reconcileSessionSnapshot(client, snapshot);
  }
}

export function fetchTranscriptPage(client: QueryClient, sessionId: string, before: number) {
  return client.fetchQuery({
    queryKey: ["transcript-history", sessionId, before],
    queryFn: ({ signal }) => readOlderTranscript(sessionId, before, signal),
    staleTime: 60_000,
    gcTime: 2 * 60_000,
    retry: false,
  });
}

/** Bridge a disjoint recent window before publishing it so the mounted
 * transcript stays readable during catch-up. The HTTP snapshot and its
 * validator remain untouched. */
export async function reconcileSessionSnapshot(client: QueryClient, snapshot: RelaySession, signal?: AbortSignal) {
  let start = snapshot.eventStart;
  const pages: RelaySession["events"][] = [];
  while (start !== undefined) {
    signal?.throwIfAborted();
    const existing = client.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.find(row => row.id === snapshot.id);
    if (!existing && pages.length > 0) return undefined;
    if (!existing?.events.length || observedSessionEventCount(existing) >= start) break;
    const page = await fetchTranscriptPage(client, snapshot.id, start);
    pages.push(page.events);
    start = page.eventStart;
  }
  signal?.throwIfAborted();
  const contiguous = pages.length > 0
    ? { ...snapshot, eventStart: start, events: [...pages.reverse().flat(), ...snapshot.events] }
    : snapshot;
  return client.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, rows =>
    mergeSessionSnapshotIntoSessions(rows ?? [], contiguous, applySessionEventUnchecked, applySessionEventsUnchecked))
    ?.find(row => row.id === snapshot.id);
}

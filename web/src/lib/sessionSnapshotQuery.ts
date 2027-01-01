import { THREAD_CACHE_MS } from "./sessionDetailCache";
import type { QueryClient } from "@tanstack/react-query";
import { fetchSessionSnapshot, sessionSnapshotKey } from "./sessionSnapshotRequest";
export { fetchSessionSnapshot } from "./sessionSnapshotRequest";
import { readOlderTranscript, type TranscriptPage } from "../api-client/sessions";
import type { RelaySession } from "../types";
import { applySessionEventUnchecked, applySessionEventsUnchecked } from "./sessionEvents";
import { SESSIONS_QUERY_KEY, mergeSessionSnapshotIntoSessions, observedSessionEventCount, summaryEventCountOf } from "./sessionPollMerge";

import { EMPTY_THREAD_QUEUE, THREAD_QUEUE_QUERY_KEY } from "./threadQueue";
import { threadDirectoryRecord, publishThreadDirectory, readThreadDetail, threadDetailKey, threadHistoryKey, THREAD_DETAIL_GC_MS } from "./threadDetailQuery";

/** A request that predates a write can have the same event count and an
 * older lease phase. Wait for it before reading the committed execution. */
export async function refreshSessionAfterWrite(client: QueryClient, sessionId: string) {
  if (client.isFetching({ queryKey: sessionSnapshotKey(sessionId), exact: true })) {
    await fetchSessionSnapshot(client, sessionId).catch(() => undefined);
  }
  const snapshot = await fetchSessionSnapshot(client, sessionId);
  if (readThreadDetail(client, sessionId)) {
    await reconcileSessionSnapshot(client, snapshot);
  }
}

const transcriptPageKey = (id: string, before: number) => ["transcript-history", id, before] as const;

export function cachedTranscriptPage(client: QueryClient, id: string, before: number) {
  const state = client.getQueryState<TranscriptPage>(transcriptPageKey(id, before));
  if (!state || state.isInvalidated || Date.now() - state.dataUpdatedAt >= THREAD_CACHE_MS) return;
  return state.data;
}

export function fetchTranscriptPage(client: QueryClient, sessionId: string, before: number) {
  return client.fetchQuery({
    queryKey: transcriptPageKey(sessionId, before),
    queryFn: ({ signal }) => readOlderTranscript(sessionId, before, signal),
    staleTime: THREAD_CACHE_MS,
    gcTime: THREAD_CACHE_MS,
    retry: false,
  });
}

/** Bridge a disjoint recent window before publishing it so the mounted
 * transcript stays readable during catch-up. The HTTP snapshot and its
 * validator remain untouched. */
export async function reconcileSessionSnapshot(client: QueryClient, snapshot: RelaySession, signal?: AbortSignal) {
  let start = snapshot.eventStart;
  const pages: RelaySession["events"][] = [];
  // A long absence can leave thousands of pages between two windows.
  // Fetch at most two automatically. Keep the older cursor for explicit reads.
  while (start !== undefined && pages.length < 2) {
    signal?.throwIfAborted();
    const existing = readThreadDetail(client, snapshot.id);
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
  const existing = readThreadDetail(client, snapshot.id);
  if (existing && start !== undefined && observedSessionEventCount(existing) < start) {
    if ((summaryEventCountOf(existing) ?? 0) > observedSessionEventCount(contiguous)) return existing;
    client.setQueryData(threadHistoryKey(snapshot.id), { eventStart: start, events: [] });
    client.setQueryData(threadDetailKey(snapshot.id), contiguous);
    publishThreadDirectory(client, contiguous);
    return contiguous;
  }
  const merged = mergeSessionSnapshotIntoSessions(existing ? [existing] : [], contiguous,
    applySessionEventUnchecked, applySessionEventsUnchecked).find(row => row.id === snapshot.id);
  if (!merged) return undefined;
  client.setQueryDefaults(threadDetailKey(snapshot.id), { gcTime: THREAD_DETAIL_GC_MS, structuralSharing: false });
  client.setQueryData(threadDetailKey(snapshot.id), merged);
  publishThreadDirectory(client, merged);
  return merged;
}

/** A cursor beyond the server log cannot be reconciled by replaying the
 * cached suffix. Only discard it when both the stream and a new HTTP read
 * confirm the shorter log and the rejected window has not advanced. */
export function reconcileRejectedCursor(client: QueryClient, snapshot: RelaySession, rejected: RelaySession, version: number) {
  const id = snapshot.id;
  const current = readThreadDetail(client, id);
  const count = observedSessionEventCount(snapshot);
  const previous = observedSessionEventCount(rejected);
  const previousSummary = Math.max(previous, summaryEventCountOf(rejected) ?? 0);
  if (!current || current.events !== rejected.events || (summaryEventCountOf(current) ?? 0) > previousSummary
    || count < version || count >= previous) return false;
  client.removeQueries({ queryKey: ["transcript-history", id] });
  client.setQueryData(threadHistoryKey(id), { eventStart: snapshot.eventStart ?? 0, events: [] });
  client.setQueryData(threadDetailKey(id), snapshot);
  client.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, rows =>
    rows?.map(row => row.id === id ? threadDirectoryRecord(snapshot) : row));
  client.setQueryData([...THREAD_QUEUE_QUERY_KEY, id], { ...(snapshot.messageQueue ?? EMPTY_THREAD_QUEUE), eventCount: count });
  return true;
}

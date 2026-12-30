import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RelayApiError } from "../api";
import { observedSessionEventCount, sessionTrailsSummary } from "../lib/sessionPollMerge";
import type { RelaySession } from "../types";
import { applySessionEventUnchecked, applySessionEventsUnchecked } from "../lib/sessionEvents";
import { mergeSessionEventsIntoSessions, SessionEventIdIndex } from "../lib/sessionEventMerge";
import {
  isTerminalSessionStatus,
  lastSessionEventId,
  parseSequenceCursor,
  sessionEventSequence,
  sessionEventsUrl,
  usableSessionEvent,
} from "../lib/sessionEventStream";
import { browserFrameSchedulerHost, createFrameScheduler } from "../lib/frameScheduler";
import { setSessionStreamConnected } from "../lib/sessionStreamStatus";
import { fetchSessionSnapshot, reconcileRejectedCursor, reconcileSessionSnapshot } from "../lib/sessionSnapshotQuery";
import { cacheThreadQueue, EMPTY_THREAD_QUEUE } from "../lib/threadQueue";
import { BOT_TASK_PROGRESS_KEY } from "./useBotTaskProgress";
import { invalidateThreadTaskState } from "./taskStateQueries";

import { publishThreadDirectory, readThreadDetail, threadDetailKey, THREAD_DETAIL_GC_MS } from "../lib/threadDetailQuery";

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** How long a stream must stay up before a later drop starts the backoff
    over. A stream that opens and drops at once (flaky cellular, a proxy
    closing idle streams) would otherwise reconnect — and refetch the whole
    thread — every second. */
const STABLE_STREAM_MS = 10_000;

type RelayEvent = RelaySession["events"][number];

// Live tail of a single session over SSE. Domain events arrive as default
// `message` frames (the backend tags control frames `heartbeat`/`done`); each
// updates the selected Thread detail at push latency. Only lifecycle facts
// update the directory projection, so text does not invalidate its observers. The list query remains the fallback/source of truth
// for everything else; it backs off while this stream reports itself
// connected (lib/sessionStreamStatus) and returns to its fast cadence the
// moment the stream errors, closes, or unmounts.
export function useSessionEvents(sessionId: string | undefined, enabled: boolean): void {
  const queryClient = useQueryClient();
  const [connection, setConnection] = useState(0);
  const retryDelay = useRef({ sessionId, milliseconds: FIRST_RETRY_MS });

  useEffect(() => {
    if (!sessionId || !enabled || typeof window === "undefined") return;

    if (retryDelay.current.sessionId !== sessionId) retryDelay.current = { sessionId, milliseconds: FIRST_RETRY_MS };
    const controller = new AbortController();
    queryClient.setQueryDefaults(threadDetailKey(sessionId), { gcTime: THREAD_DETAIL_GC_MS, structuralSharing: false });
    const initial = readThreadDetail(queryClient, sessionId);
    const initialSessions = initial ? [initial] : undefined;
    const afterSequence = sessionEventSequence(initialSessions, sessionId) ?? (initial ? observedSessionEventCount(initial) : undefined);
    // Track continuity on this connection only. Reconnects always start at
    // the committed cache boundary, even after a malformed message.
    let expected = afterSequence;
    let closed = false;
    const streamUrl = sessionEventsUrl(
      sessionId,
      lastSessionEventId(initialSessions, sessionId),
      afterSequence,
    );
    const source = new EventSource(afterSequence === undefined ? streamUrl : streamUrl + "&catchup=snapshot", {
      withCredentials: true,
    });

    // Track ids we've already merged so dedup is O(1) per frame rather than a
    // linear scan of the session's growing event list on every streamed delta.
    const eventIds = new SessionEventIdIndex(initial?.events ?? []);
    const pending = new Map<string, { event: RelayEvent; position?: number }>();
    // Frame-aligned when the page paints, timer-backed when it does not — a
    // backgrounded or occluded tab must still commit streamed output.
    const scheduler = createFrameScheduler(browserFrameSchedulerHost());

    let refreshing = false;
    let requiredCount = 0;
    const refreshSnapshot = async (eventCount: number) => {
      requiredCount = Math.max(requiredCount, eventCount);
      if (refreshing) return;
      refreshing = true;
      try {
        let snapshot = await fetchSessionSnapshot(queryClient, sessionId, { reuseRecent: eventCount > 0 });
        // A shared read may predate completion. Retry once per advancing
        // boundary, including a terminal frame arriving during a retry.
        let requested = 0;
        while (readThreadDetail(queryClient, sessionId)) {
          if (requiredCount > requested && observedSessionEventCount(snapshot) < requiredCount) {
            requested = requiredCount;
            snapshot = await fetchSessionSnapshot(queryClient, sessionId);
            continue;
          }
          await reconcileSessionSnapshot(queryClient, snapshot);
          if (requiredCount <= Math.max(requested, observedSessionEventCount(snapshot))) break;
        }
      } catch {
        // The normal detail poll remains the fallback if this read fails.
      } finally {
        refreshing = false;
        requiredCount = 0;
      }
    };

    const flush = () => {
      if (pending.size === 0) return;
      // HTTP catch-up can replace the window between receipt and paint.
      // Older ids may no longer be present in the compact event index.
      const detail = queryClient.getQueryData<RelaySession>(threadDetailKey(sessionId));
      const end = detail ? observedSessionEventCount(detail) : 0;
      const events: RelayEvent[] = [];
      for (const { event, position } of pending.values()) {
        if (position === undefined || position > end) events.push(event);
      }
      pending.clear();
      if (!events.length) return;
      const merged = queryClient.setQueryData<RelaySession>(threadDetailKey(sessionId), (cached) => {
        const current = readThreadDetail(queryClient, sessionId) ?? cached;
        return mergeSessionEventsIntoSessions(current ? [current] : undefined, sessionId, events,
          applySessionEventUnchecked, applySessionEventsUnchecked, eventIds).sessions?.[0];
      });
      const sessions = merged ? [merged] : undefined;
      // Text deltas change only the selected detail; lifecycle facts update the directory.
      if (merged && events.some(event => event.type !== "agent.output" && event.type !== "agent.output.batch")) {
        publishThreadDirectory(queryClient, merged);
      }
      if (merged?.projectId && events.some(event => event.type === "agent.tasks_referenced")) {
        // A launch can follow a read of the same Task without changing the set of IDs.
        void queryClient.invalidateQueries({ queryKey: [BOT_TASK_PROGRESS_KEY, merged.projectId] });
      }
      if (events.some(event => event.type === "session.queue")) {
        const session = sessions?.find(item => item.id === sessionId);
        if (session?.messageQueue) cacheThreadQueue(queryClient, sessionId, {
          ...session.messageQueue, eventCount: observedSessionEventCount(session),
        });
      }
      const terminal = events.some(event => event.type === "session.completed" || event.type === "session.failed"
        || (event.type === "session.status" && isTerminalSessionStatus(event.status)));
      // Indexing starts when a run ends, even while other Agents keep the
      // Thread open. Its progress is returned by the detail snapshot.
      const runFinished = events.some(event => event.type === "agent.completed");
      const workChanged = events.some(event =>
        (event.type === "collaboration.round.started" && event.manifest.workScope?.kind === "task")
        || event.type === "workflow.step_finished" || event.type === "workflow.admission_blocked"
        || event.type === "workflow.interrupted");
      if (terminal || workChanged || runFinished) {
        const session = sessions?.find(item => item.id === sessionId);
        if (session && (terminal || workChanged)) invalidateThreadTaskState(queryClient, session);
        if (session && (terminal || runFinished)) void refreshSnapshot(observedSessionEventCount(session));
      }
    };

    const close = () => {
      closed = true;
      source.close();
      // Frames already received belong to the cache even if the Thread
      // settles or the reader leaves before the browser paints.
      scheduler.cancel();
      flush();
      setSessionStreamConnected(false, sessionId);
    };

    const enqueue = (message: MessageEvent<string>, batch: boolean) => {
      if (closed) return;
      const next = parseSequenceCursor(message.lastEventId);
      if (next === undefined && message.lastEventId?.startsWith("seq:")) {
        reconnect(false);
        return;
      }
      if (next !== undefined && expected !== undefined && next <= expected) return;
      let events: RelayEvent[];
      try {
        const payload = JSON.parse(message.data);
        events = batch ? payload.events : [payload];
      } catch {
        if (next !== undefined) reconnect(false);
        return;
      }
      if (!Array.isArray(events) || !events.length) {
        if (next !== undefined) reconnect(false);
        return;
      }
      const start = next === undefined ? undefined : next - events.length;
      if (start !== undefined && (start < 0 || (expected !== undefined && start > expected))) {
        reconnect(false);
        return;
      }
      for (const [index, event] of events.entries()) {
        const position = start === undefined ? undefined : start + index + 1;
        if (position !== undefined && expected !== undefined && position <= expected) continue;
        if (!usableSessionEvent(event, sessionId) || eventIds.has(event.id) || pending.has(event.id)) {
          if (position === undefined) continue;
          reconnect(false);
          return;
        }
        pending.set(event.id, { event, position });
        if (position !== undefined) expected = position;
        else if (expected !== undefined) expected++;
      }
      if (pending.size > 0) scheduler.request(flush);
    };

    source.onmessage = message => enqueue(message, false);
    source.addEventListener("batch", message => enqueue(message as MessageEvent<string>, true));
    const catchUp = (event: Event) => {
      if (closed) return;
      let version: number | undefined;
      try {
        version = JSON.parse((event as MessageEvent<string>).data).version;
      } catch {
        // An unreadable control frame still warrants an ordinary refresh.
      }
      if (event.type === "rewind") pending.clear();
      reconnect(true, version);
    };
    source.addEventListener("rewind", catchUp);

    // The server emits `done` before closing terminal sessions and long-lived
    // timeout windows. Only terminal sessions should stop reconnecting; active
    // runs should let EventSource reconnect with its last event id.
    source.addEventListener("done", (event) => {
      if (closed) return;
      let status: RelaySession["status"] | undefined;
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as { status?: RelaySession["status"] };
        status = data.status;
      } catch {
        // A damaged control frame cannot establish that the Thread settled.
        reconnect(false);
        return;
      }
      if (isTerminalSessionStatus(status)) {
        close();
      }
    });

    // Recreate even CLOSED sources: browsers do not automatically retry some
    // failed handshakes. Resume from the last committed event, not a dropped frame.
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    const reconnect = (catchup: boolean, version?: number) => {
      if (closed) return;
      clearTimeout(stableTimer);
      close();
      const delay = retryDelay.current.milliseconds;
      retryDelay.current.milliseconds = Math.min(MAX_RETRY_MS, delay * 2);
      const retry = () => {
        if (!controller.signal.aborted) reconnectTimer = setTimeout(() => setConnection(value => value + 1), delay);
      };
      if (catchup) {
        // A stalled snapshot must not leave the live tail permanently closed.
        reconnectTimer = setTimeout(() => setConnection(value => value + 1), Math.max(delay, 30_000));
      } else retry();
      // HTTP remains a fallback when SSE itself is unavailable. Also lets us
      // distinguish a temporary outage from revoked access or a deleted thread.
      void fetchSessionSnapshot(queryClient, sessionId, { reuseRecent: !catchup }).then(async snapshot => {
        controller.signal.throwIfAborted();
        const reset = initial && version !== undefined && Number.isSafeInteger(version) && version >= 0
          && version < observedSessionEventCount(initial)
          && reconcileRejectedCursor(queryClient, snapshot, initial, version);
        const merged = reset ? snapshot : await reconcileSessionSnapshot(queryClient, snapshot, controller.signal);
        if (catchup && !controller.signal.aborted) {
          clearTimeout(reconnectTimer);
          retry();
        }
        if (!controller.signal.aborted && merged && !sessionTrailsSummary(merged) && snapshot.transcriptRevision) {
          cacheThreadQueue(queryClient, sessionId, {
            ...(snapshot.messageQueue ?? EMPTY_THREAD_QUEUE), eventCount: observedSessionEventCount(snapshot),
          });
        }
      }).catch(error => {
        if (!controller.signal.aborted && error instanceof RelayApiError && [401, 403, 404].includes(error.status)) {
          clearTimeout(reconnectTimer);
        } else if (catchup) {
          clearTimeout(reconnectTimer);
          retry();
        }
      });
    };
    source.onerror = () => reconnect(false);
    source.addEventListener("snapshot", catchUp);
    source.onopen = () => {
      if (closed) return;
      clearTimeout(stableTimer);
      stableTimer = setTimeout(() => { retryDelay.current.milliseconds = FIRST_RETRY_MS; }, STABLE_STREAM_MS);
      setSessionStreamConnected(true, sessionId);
    };

    return () => {
      controller.abort();
      close();
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      clearTimeout(stableTimer);
    };
  }, [sessionId, enabled, queryClient, connection]);
}

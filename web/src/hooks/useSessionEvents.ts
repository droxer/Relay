import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RelayApiError } from "../api";
import { observedSessionEventCount, SESSIONS_QUERY_KEY, sessionTrailsSummary } from "../lib/sessionPollMerge";
import type { RelaySession } from "../types";
import { applySessionEventUnchecked, applySessionEventsUnchecked } from "../lib/sessionEvents";
import { mergeSessionEventsIntoSessions, SessionEventIdIndex } from "../lib/sessionEventMerge";
import {
  isTerminalSessionStatus,
  lastSessionEventId,
  parseSequenceCursor,
  sessionEventSequence,
  sessionEventsUrl,
} from "../lib/sessionEventStream";
import { browserFrameSchedulerHost, createFrameScheduler } from "../lib/frameScheduler";
import { setSessionStreamConnected } from "../lib/sessionStreamStatus";
import { fetchSessionSnapshot, reconcileSessionSnapshot } from "../lib/sessionSnapshotQuery";
import { cacheThreadQueue, EMPTY_THREAD_QUEUE } from "../lib/threadQueue";
import { invalidateThreadTaskState } from "./taskStateQueries";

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
// is merged into the cached sessions list so the existing activeSession
// derivation reflects streamed output at push latency, without the list poll
// having to run faster. The list query remains the fallback/source of truth
// for everything else; it backs off while this stream reports itself
// connected (lib/sessionStreamStatus) and returns to its fast cadence the
// moment the stream errors, closes, or unmounts.
export function useSessionEvents(sessionId: string | undefined, enabled: boolean): void {
  const queryClient = useQueryClient();
  const [connection, setConnection] = useState(0);
  const retryDelay = useRef({ sessionId, milliseconds: FIRST_RETRY_MS });
  const sequenceCursor = useRef<{ sessionId: string | undefined; nextSequence: number | undefined }>({
    sessionId,
    nextSequence: undefined,
  });

  useEffect(() => {
    if (!sessionId || !enabled || typeof window === "undefined") return;

    if (retryDelay.current.sessionId !== sessionId) retryDelay.current = { sessionId, milliseconds: FIRST_RETRY_MS };
    if (sequenceCursor.current.sessionId !== sessionId) {
      sequenceCursor.current = { sessionId, nextSequence: undefined };
    }
    const controller = new AbortController();
    const initialSessions = queryClient.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY);
    const afterSequence = sequenceCursor.current.nextSequence ?? sessionEventSequence(initialSessions, sessionId);
    const source = new EventSource(sessionEventsUrl(
      sessionId,
      lastSessionEventId(initialSessions, sessionId),
      afterSequence,
    ), {
      withCredentials: true,
    });

    // Track ids we've already merged so dedup is O(1) per frame rather than a
    // linear scan of the session's growing event list on every streamed delta.
    const cached = queryClient.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)
      ?.find((session) => session.id === sessionId);
    const eventIds = new SessionEventIdIndex(cached?.events ?? []);
    const queued = new Set<string>();
    let pending: RelayEvent[] = [];
    // Frame-aligned when the page paints, timer-backed when it does not — a
    // backgrounded or occluded tab must still commit streamed output.
    const scheduler = createFrameScheduler(browserFrameSchedulerHost());

    const refreshSnapshot = async (eventCount: number) => {
      try {
        let snapshot = await fetchSessionSnapshot(queryClient, sessionId);
        // A detail request already in flight may predate this frame.
        if (observedSessionEventCount(snapshot) < eventCount) {
          snapshot = await fetchSessionSnapshot(queryClient, sessionId);
        }
        if (queryClient.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.some(row => row.id === sessionId)) {
          await reconcileSessionSnapshot(queryClient, snapshot);
        }
      } catch {
        // The normal detail poll remains the fallback if this read fails.
      }
    };

    const flush = () => {
      if (pending.length === 0) return;
      const events = pending;
      pending = [];
      const sessions = queryClient.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, (sessions) => {
        const result = mergeSessionEventsIntoSessions(
          sessions,
          sessionId,
          events,
          applySessionEventUnchecked,
          applySessionEventsUnchecked,
          eventIds,
        );
        return result.sessions;
      });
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
      for (const event of events) queued.delete(event.id);
    };

    const close = () => {
      source.close();
      // Frames already received belong to the cache even if the Thread
      // settles or the reader leaves before the browser paints.
      scheduler.cancel();
      flush();
      setSessionStreamConnected(false, sessionId);
    };

    const enqueue = (events: RelayEvent[]) => {
      for (const event of events) {
        if (!event?.id || eventIds.has(event.id) || queued.has(event.id)) continue;
        queued.add(event.id);
        pending.push(event);
      }
      if (pending.length > 0) scheduler.request(flush);
    };

    source.onmessage = (message) => {
      const nextSequence = parseSequenceCursor(message.lastEventId);
      if (nextSequence !== undefined) {
        sequenceCursor.current = { sessionId, nextSequence };
      }
      if (!message.data) return;
      try {
        enqueue([JSON.parse(message.data) as RelayEvent]);
      } catch {
        // Ignore malformed frames; the list poll still reconciles state.
      }
    };

    source.addEventListener("rewind", (event) => {
      pending = [];
      queued.clear();
      scheduler.cancel();
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as { nextSequence?: number };
        sequenceCursor.current = {
          sessionId,
          nextSequence: typeof payload.nextSequence === "number" ? payload.nextSequence : 0,
        };
      } catch {
        sequenceCursor.current = { sessionId, nextSequence: 0 };
      }
      void refreshSnapshot(0);
    });

    source.addEventListener("batch", (message) => {
      if (!(message as MessageEvent<string>).data) return;
      try {
        const payload = JSON.parse((message as MessageEvent<string>).data) as { events?: RelayEvent[] };
        if (Array.isArray(payload.events)) enqueue(payload.events);
      } catch {
        // Ignore malformed frames; the summary poll and detail fetch reconcile state.
      }
    });

    // The server emits `done` before closing terminal sessions and long-lived
    // timeout windows. Only terminal sessions should stop reconnecting; active
    // runs should let EventSource reconnect with its last event id.
    source.addEventListener("done", (event) => {
      let status: RelaySession["status"] | undefined;
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as { status?: RelaySession["status"] };
        status = data.status;
      } catch {
        // Unknown control frames should not loop forever.
        close();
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
    source.onerror = () => {
      clearTimeout(stableTimer);
      close();
      if (reconnectTimer !== undefined) return;
      const delay = retryDelay.current.milliseconds;
      retryDelay.current.milliseconds = Math.min(MAX_RETRY_MS, delay * 2);
      reconnectTimer = setTimeout(() => setConnection(value => value + 1), delay);
      // HTTP remains a fallback when SSE itself is unavailable. Also lets us
      // distinguish a temporary outage from revoked access or a deleted thread.
      void fetchSessionSnapshot(queryClient, sessionId, { reuseRecent: true }).then(async snapshot => {
        const merged = await reconcileSessionSnapshot(queryClient, snapshot, controller.signal);
        if (!controller.signal.aborted && merged && !sessionTrailsSummary(merged) && snapshot.transcriptRevision) {
          cacheThreadQueue(queryClient, sessionId, {
            ...(snapshot.messageQueue ?? EMPTY_THREAD_QUEUE), eventCount: observedSessionEventCount(snapshot),
          });
        }
      }).catch(error => {
        if (!controller.signal.aborted && error instanceof RelayApiError && [401, 403, 404].includes(error.status)) {
          clearTimeout(reconnectTimer);
        }
      });
    };
    source.onopen = () => {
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

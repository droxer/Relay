import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { readThreadDetail, threadHistoryKey, type ThreadHistory } from "../lib/threadDetailQuery";
import { useThreadHistory } from "./useThreadDetail";
import { cachedTranscriptPage, fetchTranscriptPage } from "../lib/sessionSnapshotQuery";

const AUTOMATIC_PAGE_LIMIT = 2;

// A refreshed detail can already include part or all of the cached history.
function oldestEventStart(detailStart: number, history?: ThreadHistory) {
  return Math.min(detailStart, history?.eventStart ?? detailStart);
}

export function useOlderTranscript(sessionId: string | undefined, detailStart: number) {
  const client = useQueryClient();
  const history = useThreadHistory(sessionId);
  const eventStart = oldestEventStart(detailStart, history);
  const cachedPage = sessionId && eventStart > 0 ? cachedTranscriptPage(client, sessionId, eventStart) : undefined;
  const active = useRef(sessionId);
  const [budget, setBudget] = useState({ sessionId, reads: 0 });
  if (budget.sessionId !== sessionId) setBudget({ sessionId, reads: 0 });
  const canLoadAutomatically = budget.reads < AUTOMATIC_PAGE_LIMIT;
  const requests = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedId, setFailedId] = useState<string>();
  useLayoutEffect(() => {
    active.current = sessionId;
    return () => { active.current = undefined; };
  }, [sessionId]);

  const load = useCallback(async (beforeInsert: () => void, automatic = false) => {
    if (!sessionId || requests.current.has(sessionId)) return;
    const getHistory = () => client.getQueryData<ThreadHistory>(threadHistoryKey(sessionId));
    const getBefore = () => oldestEventStart(readThreadDetail(client, sessionId)?.eventStart ?? 0, getHistory());
    const before = getBefore();
    if (!before) return;
    if (cachedPage && cachedPage.eventCount !== before) return;
    if (!cachedPage && automatic && !canLoadAutomatically) return;
    requests.current.add(sessionId);
    setPendingIds(new Set(requests.current));
    setFailedId(undefined);
    try {
      const page = cachedPage ?? await fetchTranscriptPage(client, sessionId, before);
      if (active.current !== sessionId || getBefore() !== before) return;
      beforeInsert();
      client.setQueryData<ThreadHistory>(threadHistoryKey(sessionId), previous => ({
        eventStart: page.eventStart,
        events: [...page.events, ...(previous?.events ?? [])],
      }));
      if (!cachedPage) setBudget(previous => ({ sessionId, reads: automatic ? previous.reads + 1 : 0 }));
    } catch {
      if (active.current === sessionId) setFailedId(sessionId);
    } finally {
      requests.current.delete(sessionId);
      setPendingIds(new Set(requests.current));
    }
  }, [client, sessionId, canLoadAutomatically, cachedPage]);

  return {
    load, eventStart, history, canLoadAutomatically, hasCachedPage: !!cachedPage,
    pending: !!sessionId && pendingIds.has(sessionId), failed: !!sessionId && failedId === sessionId,
  };
}

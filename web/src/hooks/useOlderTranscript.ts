import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { readThreadDetail, threadHistoryKey, type ThreadHistory } from "../lib/threadDetailQuery";
import { useThreadHistory } from "./useThreadDetail";
import { fetchTranscriptPage } from "../lib/sessionSnapshotQuery";

export function useOlderTranscript(sessionId: string | undefined) {
  const client = useQueryClient();
  const history = useThreadHistory(sessionId);
  const active = useRef(sessionId);
  const automaticReads = useRef(0);
  const requests = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedId, setFailedId] = useState<string>();
  useLayoutEffect(() => {
    active.current = sessionId;
    automaticReads.current = 0;
    return () => { active.current = undefined; };
  }, [sessionId]);

  const load = useCallback(async (beforeInsert: () => void, automatic = false) => {
    if (!sessionId || requests.current.has(sessionId)) return;
    const getHistory = () => client.getQueryData<ThreadHistory>(threadHistoryKey(sessionId));
    const getBefore = () => getHistory()?.eventStart ?? readThreadDetail(client, sessionId)?.eventStart;
    const before = getBefore();
    if (!before) return;
    if (automatic && automaticReads.current >= 2) return;
    automaticReads.current = automatic ? automaticReads.current + 1 : 0;
    requests.current.add(sessionId);
    setPendingIds(new Set(requests.current));
    setFailedId(undefined);
    try {
      const page = await fetchTranscriptPage(client, sessionId, before);
      if (active.current !== sessionId || getBefore() !== before) return;
      beforeInsert();
      client.setQueryData<ThreadHistory>(threadHistoryKey(sessionId), previous => ({
        eventStart: page.eventStart,
        events: [...page.events, ...(previous?.events ?? [])],
      }));
    } catch {
      if (active.current === sessionId) setFailedId(sessionId);
    } finally {
      requests.current.delete(sessionId);
      setPendingIds(new Set(requests.current));
    }
  }, [client, sessionId]);

  return { load, eventStart: history?.eventStart, pending: !!sessionId && pendingIds.has(sessionId), failed: !!sessionId && failedId === sessionId };
}

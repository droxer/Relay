"use client";

import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getThreadHandoffRecord, getThreadHandoffRecordLive } from "../api";
import type { HandoffRecord } from "../lib/handoffRecord";

export const HANDOFF_RECORD_QUERY_KEY = "thread-handoff-record";

/**
 * A thread's handoff record, read in two clearly separate steps.
 *
 * The snapshot is what the thread's runs reported and is always available;
 * the live read asks the thread's Computer and can fail for reasons of its
 * own (offline, unsupported, not there). Keeping them apart is the point:
 * the card must never show a snapshot and call it the current file.
 */
export function useHandoffRecord(sessionId: string | undefined, revision?: string) {
  const snapshot = useQuery({
    queryKey: [HANDOFF_RECORD_QUERY_KEY, sessionId ?? null, revision],
    enabled: Boolean(sessionId),
    queryFn: ({ signal }) => getThreadHandoffRecord(sessionId!, signal),
    staleTime: 15_000,
  });
  const [live, setLive] = useState<{ sessionId: string; record: HandoffRecord } | null>(null);
  const [livePending, setLivePending] = useState(false);
  const [liveError, setLiveError] = useState<{ sessionId: string; message: string } | null>(null);

  const readLive = useCallback(async () => {
    if (!sessionId || livePending) return;
    setLivePending(true);
    setLiveError(null);
    try {
      const record = await getThreadHandoffRecordLive(sessionId);
      setLive({ sessionId, record });
    } catch (error) {
      // The card names the failure; it never falls back to the snapshot and
      // calls it live.
      setLive(null);
      setLiveError({ sessionId, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setLivePending(false);
    }
  }, [sessionId, livePending]);

  // A record belongs to one thread: a live read of another thread is never
  // shown on this one.
  const liveRecord = live && live.sessionId === sessionId ? live.record : null;
  return {
    record: snapshot.data,
    loading: snapshot.isPending && Boolean(sessionId),
    failed: snapshot.isError,
    refresh: snapshot.refetch,
    live: liveRecord,
    livePending,
    liveFailed: Boolean(liveError && liveError.sessionId === sessionId),
    liveError: liveError && liveError.sessionId === sessionId ? liveError.message : null,
    readLive,
  };
}

import { THREAD_CACHE_MS } from "./sessionDetailCache";
import type { QueryClient } from "@tanstack/react-query";
import { getSession, type SessionSnapshotCache } from "../api";
import type { RelaySession } from "../types";

export const sessionSnapshotKey = (sessionId: string) => ["session-snapshot", sessionId] as const;

const startupSnapshots = new WeakMap<QueryClient, { sessionId: string; startedAt: number; request: Promise<RelaySession> }>();

export function preloadSessionSnapshot(client: QueryClient, sessionId: string): void {
  if (startupSnapshots.get(client)?.sessionId === sessionId) return;
  const request = fetchSessionSnapshot(client, sessionId);
  startupSnapshots.set(client, { sessionId, startedAt: Date.now(), request });
  void request.catch(() => undefined);
}

export function takePreloadedSessionSnapshot(client: QueryClient, sessionId: string): Promise<RelaySession> | undefined {
  const preload = startupSnapshots.get(client);
  if (preload?.sessionId !== sessionId) return undefined;
  startupSnapshots.delete(client);
  return Date.now() - preload.startedAt <= 15_000 ? preload.request : undefined;
}

/** Detail hydration and an SSE failure share one in-flight HTTP read. The
 * merged sessions collection can advance through SSE. Keep the last HTTP
 * snapshot separately so the next read can validate its exact event prefix. */
export function sessionSnapshotOptions(client: QueryClient, sessionId: string) {
  const queryKey = sessionSnapshotKey(sessionId);
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const cache = { ...client.getQueryData<SessionSnapshotCache>(queryKey) };
      const snapshot = await getSession(sessionId, signal, cache);
      return { ...cache, snapshot };
    },
    gcTime: THREAD_CACHE_MS,
    structuralSharing: false,
    retry: false,
  };
}

export async function fetchSessionSnapshot(client: QueryClient, sessionId: string, options?: { reuseRecent?: boolean }) {
  const request = sessionSnapshotOptions(client, sessionId);
  const result = await client.fetchQuery({
    ...request,
    staleTime: options?.reuseRecent && !client.isFetching({ queryKey: request.queryKey, exact: true }) ? 5_000 : 0,
  });
  return result.snapshot;
}

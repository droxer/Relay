import type { RelaySession } from "../types.ts";
import { sessionGuard } from "../api-client/responseShape.ts";

export type CachedSessionDetail = { snapshot: RelaySession; hydratedAt: number };
export const THREAD_CACHE_MS = 24 * 60 * 60 * 1000;
const MAX_SERIALIZED_LENGTH = 2_000_000;
const MAX_ENTRY_LENGTH = 400_000;
const MAX_RECENT_EVENTS = 320;
const storageKey = (owner: string) => `relay.thread-details.v1:${owner}`;
const pending = new Map<string, Map<string, CachedSessionDetail>>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;

/** Refuse oversized inputs before serialization. The walk stops at its budget,
 * including for giant strings or collections that would never fit in storage. */
function fitsStorageBudget(value: unknown): boolean {
  const stack = [value];
  let remaining = MAX_ENTRY_LENGTH;
  let nodes = 20_000;
  while (stack.length) {
    if (--nodes < 0 || remaining < 0) return false;
    const next = stack.pop();
    if (typeof next === "string") remaining -= next.length + 2;
    else if (next && typeof next === "object") {
      const values = Array.isArray(next) ? next : Object.values(next);
      if (values.length > nodes) return false;
      remaining -= values.length * 4;
      stack.push(...values);
    } else remaining -= 8;
  }
  return remaining >= 0;
}

/** Keep complete recent turns. A single oversized turn is fetched again rather
 * than restoring a fragment of its runtime output as a complete conversation. */
export function persistentThreadWindow(detail: CachedSessionDetail): CachedSessionDetail | undefined {
  const { snapshot } = detail;
  let start = 0;
  if (snapshot.events.length > MAX_RECENT_EVENTS) {
    start = snapshot.events.findIndex((event, index) => index >= snapshot.events.length - MAX_RECENT_EVENTS
      && (event.type === "user.message" || event.type === "agent.started"));
    if (start < 0) return undefined;
  }
  const compact = start ? { ...detail, snapshot: { ...snapshot,
    eventStart: (snapshot.eventStart ?? 0) + start, events: snapshot.events.slice(start),
  } } : detail;
  return fitsStorageBudget(compact) ? compact : undefined;
}

// The persistent cache is per Account and per tab; in-memory details and pages
// are separately collectible in the Account's QueryClient.
export function readSessionDetails(owner: string): CachedSessionDetail[] {
  try {
    const serialized = sessionStorage.getItem(storageKey(owner)) ?? "[]";
    if (serialized.length > MAX_SERIALIZED_LENGTH) return [];
    const rows: unknown = JSON.parse(serialized);
    if (!Array.isArray(rows)) return [];
    const now = Date.now();
    return rows.slice(0, 8).filter((row): row is CachedSessionDetail => {
      if (!row || !Number.isFinite(row.hydratedAt) || row.hydratedAt > now || now - row.hydratedAt >= THREAD_CACHE_MS) return false;
      try { sessionGuard(row.snapshot); return true; } catch { return false; }
    });
  } catch { return []; }
}

export function writeSessionDetail(owner: string, detail: CachedSessionDetail): void {
  try {
    const compact = persistentThreadWindow(detail);
    if (!compact) return;
    const rows = [compact, ...readSessionDetails(owner).filter(row => row.snapshot.id !== compact.snapshot.id)].slice(0, 8);
    const serialized: string[] = [];
    let length = 2;
    for (const row of rows) {
      if (!fitsStorageBudget(row)) continue;
      const entry = JSON.stringify(row);
      if (entry.length > MAX_ENTRY_LENGTH) continue;
      const nextLength = length + entry.length + (serialized.length ? 1 : 0);
      if (nextLength > MAX_SERIALIZED_LENGTH) break;
      length = nextLength;
      serialized.push(entry);
    }
    sessionStorage.setItem(storageKey(owner), `[${serialized.join(",")}]`);
  } catch {
    // Storage being unavailable must never prevent opening a conversation.
  }
}

/** Coalesce writes outside effect cleanup and route transitions. */
export function scheduleSessionDetail(owner: string, detail: CachedSessionDetail): void {
  const rows = pending.get(owner) ?? new Map<string, CachedSessionDetail>();
  rows.set(detail.snapshot.id, detail);
  if (rows.size > 8) rows.delete(rows.keys().next().value!);
  pending.set(owner, rows);
  writeTimer ??= setTimeout(flushSessionDetails, 0);
}

/** pagehide is the last chance to persist before a reload; normal navigation
 * only schedules a bounded write for a later task. */
export function flushSessionDetails(): void {
  clearTimeout(writeTimer);
  writeTimer = undefined;
  const writes = [...pending];
  pending.clear();
  for (const [owner, rows] of writes) {
    for (const detail of rows.values()) writeSessionDetail(owner, detail);
  }
}

export function removeSessionDetail(owner: string, sessionId: string): void {
  pending.get(owner)?.delete(sessionId);
  try {
    const rows = readSessionDetails(owner).filter(row => row.snapshot.id !== sessionId);
    sessionStorage.setItem(storageKey(owner), JSON.stringify(rows));
  } catch {
    // Revocation/deletion must still work when storage is unavailable.
  }
}

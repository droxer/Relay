import type { RelaySession } from "../types.ts";
import { sessionGuard } from "../api-client/responseShape.ts";

export type CachedSessionDetail = { snapshot: RelaySession; hydratedAt: number };
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SERIALIZED_LENGTH = 2_000_000;
const storageKey = (owner: string) => `relay.thread-details.v1:${owner}`;

// Per-account, per-tab cache. Storage may be unavailable or full; neither
// should prevent opening a conversation. Bound both count and serialized size.
export function readSessionDetails(owner: string): CachedSessionDetail[] {
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(storageKey(owner)) ?? "[]");
    if (!Array.isArray(rows)) return [];
    const now = Date.now();
    return rows.filter((row): row is CachedSessionDetail => {
      if (!row || !Number.isFinite(row.hydratedAt) || row.hydratedAt > now || now - row.hydratedAt >= MAX_AGE_MS) return false;
      try {
        sessionGuard(row.snapshot);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

export function writeSessionDetail(owner: string, detail: CachedSessionDetail): void {
  try {
    const rows = [detail, ...readSessionDetails(owner).filter(row => row.snapshot.id !== detail.snapshot.id)].slice(0, 8);
    const serialized: string[] = [];
    let length = 2; // JSON array brackets
    for (const row of rows) {
      const entry = JSON.stringify(row);
      length += entry.length + (serialized.length ? 1 : 0);
      if (length > MAX_SERIALIZED_LENGTH) break;
      serialized.push(entry);
    }
    sessionStorage.setItem(storageKey(owner), `[${serialized.join(",")}]`);
  } catch {
    // In-memory QueryClient data remains usable when browser storage fails.
  }
}

export function removeSessionDetail(owner: string, sessionId: string): void {
  try {
    const rows = readSessionDetails(owner).filter(row => row.snapshot.id !== sessionId);
    sessionStorage.setItem(storageKey(owner), JSON.stringify(rows));
  } catch {
    // Revocation/deletion must still work when storage is unavailable.
  }
}

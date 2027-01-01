import { useEffect, useMemo, useState } from "react";
import { useKeyChange } from "./useKeyChange";

export const FOLDER_SIZE = 10;
export type FolderPages = Record<string, number>;

export function useFolderPages(scope: string) {
  const [pages, setPages] = useState<FolderPages>({});
  useKeyChange(scope, () => setPages({}));
  return useMemo(() => ({
    pages,
    limit: (id: string) => (pages[id] ?? 1) * FOLDER_SIZE,
    more: (id: string) => setPages(current => ({ ...current, [id]: (current[id] ?? 1) + 1 })),
  }), [pages]);
}

// A failed expansion must leave the previously loaded rows and selection
// available while the reader retries. Never carry rows across filter changes.
export function useFolderResult<T>(scope: string, data: T | undefined, failed: boolean) {
  const [last, setLast] = useState({ scope, data });
  if (last.scope !== scope || (data !== undefined && last.data !== data)) setLast({ scope, data });
  return failed && last.scope === scope ? data ?? last.data : data;
}

export function useProjectPins(account: string) {
  const key = "relay.pinnedProjects." + account;
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => {
    function read() {
      try {
        const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
        setIds(Array.isArray(stored) ? stored.filter(id => typeof id === "string") : []);
      } catch {
        setIds([]);
      }
    }
    read();
    window.addEventListener("storage", read);
    window.addEventListener(key, read);
    return () => {
      window.removeEventListener("storage", read);
      window.removeEventListener(key, read);
    };
  }, [key]);

  return useMemo(() => {
    function toggle(id: string) {
      const next = ids.includes(id) ? ids.filter(value => value !== id) : [id, ...ids];
      setIds(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
        window.dispatchEvent(new Event(key));
      } catch {
        // Keep this view usable when storage is disabled.
      }
    }
    const rank = (id: string) => ids.includes(id) ? ids.indexOf(id) : ids.length;
    return { ids, toggle, rank };
  }, [ids, key]);
}

export type ProjectPins = ReturnType<typeof useProjectPins>;

import { useEffect, useState } from "react";

export const WORKING_GRACE_MS = 5000;

type GraceState = {
  prevActive: boolean;
  prevKey: string | undefined;
  holding: boolean;
};

/**
 * Holds a working-agent indicator visible for `graceMs` after `active` turns
 * false so brief pauses between tool calls do not flicker the UI. Resets
 * immediately when `resetKey` (e.g. the active thread id) changes.
 */
export function useWorkingGrace(
  active: boolean,
  graceMs: number = WORKING_GRACE_MS,
  resetKey?: string,
): boolean {
  const [state, setState] = useState<GraceState>({
    prevActive: active,
    prevKey: resetKey,
    holding: false,
  });

  if (state.prevKey !== resetKey) {
    setState({ prevActive: active, prevKey: resetKey, holding: false });
  } else if (state.prevActive !== active) {
    const startGrace = state.prevActive && !active && graceMs > 0;
    setState({ prevActive: active, prevKey: resetKey, holding: startGrace });
  }

  useEffect(() => {
    if (!state.holding || active) return;
    const timer = setTimeout(() => {
      setState((current) => (current.holding ? { ...current, holding: false } : current));
    }, graceMs);
    return () => clearTimeout(timer);
  }, [state.holding, active, graceMs, resetKey]);

  return active || state.holding;
}

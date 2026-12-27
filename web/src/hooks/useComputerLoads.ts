import { useEffect, useState } from "react";
import { listComputerLoads, type ComputerLoad } from "../api-client/computers";

export type LoadPoint = { cpuPercent: number; memPercent: number; at: number };
export type LiveLoad = { sample: ComputerLoad; updated: number; history?: LoadPoint[] };
export const LOAD_TTL_MS = 15_000;
export const LOAD_HISTORY_LIMIT = 18;

export function needsLoadUpgrade(version?: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version ?? "");
  if (!parts) return false;
  const [, major, minor, patch] = parts.map(Number);
  return major === 0 && (minor === 0 || (minor === 1 && patch < 73));
}

function validSample(sample: ComputerLoad | undefined): sample is ComputerLoad {
  return !!sample && Number.isFinite(sample.cpuPercent) && sample.cpuPercent >= 0 && sample.cpuPercent <= 100
    && Number.isSafeInteger(sample.totalBytes) && sample.totalBytes > 0
    && Number.isSafeInteger(sample.usedBytes) && sample.usedBytes >= 0 && sample.usedBytes <= sample.totalBytes
    && (sample.memoryPressure === undefined || typeof sample.memoryPressure === "boolean")
    && Number.isSafeInteger(sample.ageMs) && sample.ageMs >= 0;
}

export function useComputerLoads(owner: string | undefined, ids: readonly string[]) {
  const scope = owner && ids.length ? JSON.stringify([owner, ...[...ids].sort()]) : "";
  const [state, setState] = useState<{ scope: string; loads: Map<string, LiveLoad | null> }>();

  useEffect(() => {
    if (!scope) return;
    const [, ...visible] = JSON.parse(scope) as string[];
    let started = Date.now();
    let timer: number;
    let request: AbortController | undefined;
    const received = new Set<string>();
    const history = new Map<string, LoadPoint[]>();
    async function refresh() {
      const controller = new AbortController();
      request = controller;
      const sent = Date.now();
      const timeout = window.setTimeout(() => controller.abort(), 4000);
      const loads = new Map<string, LiveLoad | null>();
      try {
        const result = await listComputerLoads(controller.signal);
        for (const id of visible) {
          const sample = result.loads[id];
          if (validSample(sample) && sample.ageMs + Date.now() - sent < LOAD_TTL_MS) {
            const updated = sent - sample.ageMs;
            const memPercent = (100 * sample.usedBytes) / sample.totalBytes;
            const prev = history.get(id) ?? [];
            const last = prev[prev.length - 1];
            const next = last && updated - last.at < 1000
              ? [...prev.slice(0, -1), { cpuPercent: sample.cpuPercent, memPercent, at: updated }]
              : [...prev, { cpuPercent: sample.cpuPercent, memPercent, at: updated }].slice(-LOAD_HISTORY_LIMIT);
            history.set(id, next);
            loads.set(id, { sample, updated, history: next });
            received.add(id);
          } else if (sample || received.has(id) || Date.now() - started >= LOAD_TTL_MS) {
            history.delete(id);
            loads.set(id, null);
          }
        }
      } catch {
        for (const id of visible) {
          history.delete(id);
          loads.set(id, null);
        }
      } finally {
        window.clearTimeout(timeout);
      }
      if (request !== controller) return;
      setState({ scope, loads });
      timer = window.setTimeout(refresh, 5000);
    }
    function stop() {
      window.clearTimeout(timer);
      request?.abort();
      request = undefined;
    }
    function resume() {
      stop();
      setState(undefined);
      started = Date.now();
      if (!document.hidden) void refresh();
    }
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => {
      stop();
      setState(undefined);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [scope]);
  return state?.scope === scope ? state.loads : undefined;
}

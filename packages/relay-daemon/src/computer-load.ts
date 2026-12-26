import { cpus, freemem, totalmem } from "node:os";
import { delay } from "./backend-transport.js";

export type ComputerLoad = { cpuPercent: number; usedBytes: number; totalBytes: number };

export function createLoadSampler() {
  let previous: ReturnType<typeof cpus> | undefined;
  let lastTime = 0;
  return (cores = cpus(), totalBytes = totalmem(), free = freemem(), now = Date.now()): ComputerLoad | undefined => {
    const before = previous;
    const elapsed = now - lastTime;
    previous = cores;
    lastTime = now;
    if (!before || before.length !== cores.length || elapsed <= 0 || elapsed >= 15000) return;
    let idle = 0;
    let total = 0;
    for (const [index, core] of cores.entries()) {
      for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
        const delta = core.times[key] - before[index]!.times[key];
        if (!Number.isFinite(delta) || delta < 0) return;
        total += delta;
        if (key === "idle") idle += delta;
      }
    }
    if (!total || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
        !Number.isSafeInteger(free) || free < 0 || free > totalBytes) return;
    return { cpuPercent: 100 * (total - idle) / total, usedBytes: totalBytes - free, totalBytes };
  };
}

export async function reportComputerLoad(signal: AbortSignal, enabled: () => boolean,
  send: (load: ComputerLoad) => Promise<void | "idle">, sample = createLoadSampler(), interval = 5000) {
  let skip = false;
  while (!signal.aborted) {
    try {
      const load = enabled() && sample();
      // Keep sampling at 5s. An idle acknowledgement covers one tick only.
      if (!load || skip) {
        skip = false;
      } else {
        const started = performance.now();
        skip = await send(load) === "idle" && performance.now() - started < 1000;
      }
    } catch {
      skip = false;
      // Drop the interval. Never replay telemetry or affect transport health.
    }
    if (!signal.aborted) await delay(interval, signal).catch(() => undefined);
  }
}

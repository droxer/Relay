import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const options = { timeout: 1000, maxBuffer: 32 * 1024, env: { LC_ALL: "C" } };

export function macMemory(stats: string, level: string) {
  // Count physical compressor pages once. File-backed cache can be reclaimed.
  const size = Number(/page size of (\d+) bytes/.exec(stats)?.[1]);
  const anonymous = Number(/^Anonymous pages:\s+(\d+)\.$/m.exec(stats)?.[1]);
  const purgeable = Number(/^Pages purgeable:\s+(\d+)\.$/m.exec(stats)?.[1]);
  const wired = Number(/^Pages wired down:\s+(\d+)\.$/m.exec(stats)?.[1]);
  const compressed = Number(/^Pages occupied by compressor:\s+(\d+)\.$/m.exec(stats)?.[1]);
  const usedBytes = (anonymous - purgeable + wired + compressed) * size;
  const pressure = level.trim();
  return {
    usedBytes: size > 0 && anonymous >= purgeable ? usedBytes : undefined,
    memoryPressure: pressure === "1" ? false : pressure === "2" || pressure === "4" ? true : undefined,
  };
}

export function linuxMemory(info: string, psi: string, totalBytes: number) {
  const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(info)?.[1]) * 1024;
  // Warn when memory stalls affect at least 1% of the last ten seconds (PSI avg10).
  const stalled = Number(/^some avg10=(\d+(?:\.\d+)?)\s/m.exec(psi)?.[1]);
  return {
    usedBytes: totalBytes - available,
    memoryPressure: stalled >= 0 && stalled <= 100 ? stalled >= 1 : undefined,
  };
}

export async function hostMemory(totalBytes: number, fallbackUsed: number) {
  let reading;
  if (process.platform === "darwin") {
    const [stats, level] = await Promise.all([
      exec("/usr/bin/vm_stat", [], options).then(r => r.stdout).catch(() => ""),
      exec("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], options)
        .then(r => r.stdout).catch(() => ""),
    ]);
    reading = macMemory(stats, level);
  } else if (process.platform === "linux") {
    const [info, psi] = await Promise.all([
      readFile("/proc/meminfo", "utf8").catch(() => ""),
      readFile("/proc/pressure/memory", "utf8").catch(() => ""),
    ]);
    reading = linuxMemory(info, psi, totalBytes);
  }
  const used = reading?.usedBytes;
  const usedBytes = used !== undefined && Number.isSafeInteger(used) && used > 0 && used <= totalBytes
    ? used : fallbackUsed;
  return { usedBytes, memoryPressure: reading?.memoryPressure };
}

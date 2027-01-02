import {
  agentCredentialEnv, commandExecution, customModelEndpointAgents, nativeWindowsExecution, runAsAgent, shellQuote,
  type AgentExecutor, type AgentName, type RuntimeSubscriptionUsage, type SubscriptionUsageWindow,
} from "relay-core";
import { subscriptionUsageCommand } from "./subscription-usage-commands.js";

const MAX_OUTPUT = 128 * 1024;
const MAX_WINDOWS = 12;
const FIVE_HOURS = 300;
const WEEK = 10_080;
const MONTH = 43_200;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function windowReading(minutes: unknown, usedPercent: unknown, reset: unknown, group?: string): SubscriptionUsageWindow[] {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525_600) return [];
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return [];
  const resetMs = typeof reset === "number" ? reset * 1_000 : typeof reset === "string" ? Date.parse(reset) : 0;
  const resetsAt = resetMs > 0 && Number.isFinite(new Date(resetMs).getTime()) ? new Date(resetMs).toISOString() : undefined;
  return [{ minutes, usedPercent: Math.min(100, Math.round(usedPercent * 100) / 100),
    ...(resetsAt ? { resetsAt } : {}), ...(group ? { group } : {}) }];
}

export function parseSubscriptionWindows(agent: AgentName, response: unknown): SubscriptionUsageWindow[] {
  const data = record(response);
  if (agent === "codex") {
    const windows = [data.primary, data.secondary].flatMap((entry) => {
      const { windowDurationMins, usedPercent, resetsAt } = record(entry);
      return windowReading(windowDurationMins, usedPercent, resetsAt);
    });
    const monthly = record(data.individualLimit);
    if (typeof monthly.limit === "string" && Number(monthly.limit) > 0 && typeof monthly.remainingPercent === "number") {
      windows.push(...windowReading(MONTH, 100 - monthly.remainingPercent, monthly.resetsAt));
    }
    return windows;
  }
  if (agent === "claude") {
    return ([['five_hour', FIVE_HOURS], ['seven_day', WEEK]] as const).flatMap(([key, minutes]) => {
      const { utilization, resets_at } = record(data[key]);
      return windowReading(minutes, utilization, resets_at);
    });
  }
  if (agent === "antigravity") {
    if (data.status !== undefined && data.status !== "SUCCESS") return [];
    const groups = record(record(data.command).data).groups;
    if (!Array.isArray(groups)) return [];
    return groups.slice(0, MAX_WINDOWS).flatMap((entry) => {
      const { name, buckets } = record(entry);
      const group = typeof name === "string" ? name.trim().slice(0, 80) : undefined;
      if (!Array.isArray(buckets)) return [];
      return buckets.slice(0, MAX_WINDOWS).flatMap((bucket) => {
        const { id, window, remaining_fraction: remaining, reset_time: reset } = record(bucket);
        const period = window ?? (typeof id === "string" ? id.split("-").at(-1) : undefined);
        const minutes = period === "5h" ? FIVE_HOURS : period === "weekly" ? WEEK : undefined;
        if (typeof remaining !== "number" || remaining < 0 || remaining > 1) return [];
        return windowReading(minutes, (1 - remaining) * 100, reset, group);
      }).sort((left, right) => left.minutes - right.minutes);
    }).slice(0, MAX_WINDOWS);
  }
  if (agent === "grok") return [];
  // OpenCode v2's CLI reports { data: { workspace, go?, budgets } } (or data:
  // null when signed out of Console); the older API-key response carries
  // { usage }. Both meters share the rolling/weekly/monthly shape.
  const info = agent === "opencode" ? record(data.data) : {};
  const usage = info.go ? record(info.go) : record(data.usage);
  return ([['rolling', FIVE_HOURS], ['weekly', WEEK], ['monthly', MONTH]] as const).flatMap(([key, minutes]) => {
    const meter = record(usage[key]);
    const percent = meter.limited === true ? 100 : meter.percent;
    // v2 reports epoch milliseconds; older readings use epoch seconds or ISO.
    const resetsAt = typeof meter.resetsAt === "number" && meter.resetsAt > 1e12 ? meter.resetsAt / 1_000 : meter.resetsAt;
    return windowReading(minutes, percent, resetsAt, "OpenCode Go");
  });
}

/** agy usage can include a plan-wide group absent from this runtime's model list.
 * Keep unknown groups and do not infer model removal from a failed catalog probe. */
export function availableAntigravityUsage(
  usage: RuntimeSubscriptionUsage | undefined, models: readonly string[] | undefined,
): RuntimeSubscriptionUsage | undefined {
  if (!usage || !models?.length) return usage;
  const families = new Set(models.map(id => id.toLowerCase().split(/[-_]/)[0]));
  const windows = usage.windows.flatMap(window => {
    const group = window.group?.replace(/ models$/i, "");
    if (!group) return [window];
    const names = group.split(/ (?:and|&) /i);
    if (names.some(name => !/^(gemini|claude|gpt)$/i.test(name))) return [window];
    const offered = names.filter(name => families.has(name.toLowerCase()));
    if (!offered.length) return [];
    if (offered.length === names.length) return [window];
    return [{ ...window, group: offered.join(" and ") }];
  });
  return windows.length ? { ...usage, windows } : undefined;
}

/** Probe through the same execution environment as runtime discovery. A failed
 * quota lookup never postpones readiness or changes an executor's health. */
export async function discoverSubscriptionUsage(
  execStream: AgentExecutor,
  agents: readonly AgentName[],
  signal?: AbortSignal,
  timeoutMs = 10_000,
): Promise<Partial<Record<AgentName, RuntimeSubscriptionUsage>>> {
  const customEndpoints = new Set(customModelEndpointAgents());
  const reports = await Promise.all(agents.filter(agent => agent !== "grok" && !customEndpoints.has(agent)).map(async (agent) => {
    if (signal?.aborted) return [];
    const timeout = AbortSignal.timeout(timeoutMs);
    const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const native = nativeWindowsExecution();
    const script = `// ${agent} subscription usage probe\n${subscriptionUsageCommand(agent, native)}`;
    const invocation = commandExecution(runAsAgent(native ? script : `node --input-type=module -e ${shellQuote(script)}`));
    let output = "";
    let overflow = false;
    try {
      const result = await execStream(invocation.command, invocation.args, {
        signal: probeSignal,
        env: Object.fromEntries(agentCredentialEnv(agent)),
        stdoutRenderer: (chunk) => {
          overflow ||= output.length + chunk.length > MAX_OUTPUT;
          if (!overflow) output += chunk;
          return "";
        },
        stderrRenderer: () => "",
      });
      const json = output || result.stdout;
      if (probeSignal.aborted || result.exit_code !== 0 || overflow || !json || json.length > MAX_OUTPUT) return [];
      const windows = parseSubscriptionWindows(agent, JSON.parse(json));
      return windows.length ? [[agent, { checkedAt: new Date().toISOString(), windows }]] as const : [];
    } catch {
      return [];
    }
  }));
  return Object.fromEntries(reports.flat());
}

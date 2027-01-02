import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentName } from "relay-core";
import { nativeCommand } from "./native-command.js";
import { permissionPromptsApply } from "./permission-broker.js";

export const nativeGoalCapabilities = {
  codex: "codex-goal-v1",
  claude: "claude-goal-v1",
  antigravity: "antigravity-goal-v1",
  opencode: "opencode-goal-v1",
  grok: "grok-goal-v1",
} as const;
export type NativeGoalRuntime = keyof typeof nativeGoalCapabilities;

// Versions with the app-server goal protocol or Claude local_command_run events.
// Each ACP adapter checks the chosen ACP session's command list before sending work.
export function supportsGoalVersion(runtime: "codex" | "claude", output: string): boolean {
  if (runtime === "codex") {
    const version = /^codex-cli 0\.(\d+)\.\d+\s*$/.exec(output);
    return !!version && Number(version[1]) >= 180;
  }
  const version = /^2\.(\d+)\.(\d+) \(Claude Code\)\s*$/.exec(output);
  return !!version && (Number(version[1]) > 1
    || Number(version[1]) === 1 && Number(version[2]) >= 293);
}

export async function probeNativeGoals(ready: readonly AgentName[], previous: NativeGoalRuntime[] = []) {
  const enabled = new Set(previous);
  await Promise.all(ready.map(async agent => {
    if (agent !== "codex" && agent !== "claude" && agent !== "antigravity" && agent !== "opencode" && agent !== "grok") return;
    enabled.delete(agent);
    if (!permissionPromptsApply(agent, "none")) return;
    if (agent === "antigravity" || agent === "opencode" || agent === "grok") {
      enabled.add(agent);
      return;
    }
    try {
      const { command, args } = nativeCommand(agent, ["--version"]);
      const { stdout } = await promisify(execFile)(command, args, { timeout: 3000, maxBuffer: 4096, windowsHide: true });
      if (supportsGoalVersion(agent, stdout)) enabled.add(agent);
    } catch {
      // Ordinary work and the Relay loop remain available.
    }
  }));
  return [...enabled].sort();
}

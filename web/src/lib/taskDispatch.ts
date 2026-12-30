import type { DaemonNodeMonitorRecord, RelayTaskListItem } from "../types.js";
import { computerId } from "./createAgent.ts";

/** A Computer can have several node records. A listening one wins over a draining one. */
export function taskComputerState(nodes: readonly DaemonNodeMonitorRecord[], identity?: string) {
  const live = nodes.filter(node => computerId(node) === identity && node.online && !node.stale && !node.retiredAt);
  if (!live.length) return "unavailable";
  return live.some(node => node.dispatchable !== false) ? "ready" : "paused";
}

export function waitingForCommands(outcome: RelayTaskListItem["dispatchOutcome"]): boolean {
  return outcome?.state === "queued" && (
    outcome.code === "node_not_accepting_commands" || outcome.code === "node_offline" ||
    outcome.code === "workflow_computer_unavailable" || outcome.code === "project_computer_offline"
  );
}

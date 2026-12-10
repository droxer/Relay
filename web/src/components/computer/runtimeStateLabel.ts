import type { TFunction } from "i18next";
import { classifyRuntimeCheckFailure } from "relay-core/runtime-check-failure";
import type { AgentName, ControlPanelDaemonNodeRecord } from "../../types";
import { isNodeOnline, runtimeStatusLabel } from "../../lib/adminHelpers";

function reportedFailure(node: ControlPanelDaemonNodeRecord, agent: AgentName) {
  const report = node.agentDetails?.[agent];
  return report?.failureReason ?? classifyRuntimeCheckFailure(report?.detail);
}

/** Shared by the Computer page, Manage Agent Runtimes, and the admin fleet. */
export function runtimeStateLabel(
  node: ControlPanelDaemonNodeRecord,
  agent: AgentName,
  disabled: boolean,
  t: TFunction,
): string {
  const agentStatus = node.agents[agent] ?? "unknown";
  if (disabled) return t("admin.v2.agent_disabled");
  // A failed check or missing installation still needs attention when the Computer goes offline.
  if (agentStatus === "failed") {
    const reason = reportedFailure(node, agent);
    if (reason) return t(`computer.runtime_failure.${reason}.label`, { defaultValue: runtimeStatusLabel(agentStatus, t) });
  } else if (agentStatus !== "unavailable" && !isNodeOnline(node)) {
    return t("nodes.presence_offline");
  }
  return runtimeStatusLabel(agentStatus, t);
}

/** Localized interface guidance; daemon prose belongs in the diagnostics disclosure. */
export function runtimeNotReadyDetail(
  node: ControlPanelDaemonNodeRecord,
  agent: AgentName,
  disabled: boolean,
  t: TFunction,
): string | undefined {
  const status = node.agents[agent] ?? "unknown";
  if (disabled || status === "ready") return undefined;
  switch (status) {
    case "unavailable": return t("computer.runtime_detail_unavailable");
    case "unresponsive": return t("computer.runtime_detail_unresponsive");
    case "failed": {
      const reason = reportedFailure(node, agent);
      const fallback = t(node.agentDetails?.[agent]?.detail ? "computer.runtime_detail_failed" : "computer.runtime_detail_failed_without_diagnostic");
      return reason ? t(`computer.runtime_failure.${reason}.detail`, { defaultValue: fallback }) : fallback;
    }
    default: return t("computer.runtime_detail_unknown");
  }
}

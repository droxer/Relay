"use client";

import type { TFunction } from "i18next";
import type { AgentName, ControlPanelDaemonNodeRecord } from "../../types";
import { labelForExecutor } from "../../lib/agentDisplayNames";
import { RuntimeMark } from "../RuntimeMark";
import { runtimeNotReadyDetail, runtimeStateLabel } from "../computer/runtimeStateLabel";
import {
  agentStatusTone,
  isNodeOnline,
  nodeAgentPresence,
  runtimeStatusLabel,
  visibleNodeAgentNames,
} from "../../lib/adminHelpers";

/** Named runtime statuses shared by the fleet grid and list. */
export function NodeRuntimeMarks({
  node,
  slots,
  t,
}: {
  node: ControlPanelDaemonNodeRecord;
  /** Fixed runtime columns: a slot this computer lacks keeps its width empty,
      so the next runtime does not slide into it and the list's columns line
      up down the table. Omitted, only this computer's runtimes are drawn. */
  slots?: readonly AgentName[];
  t: TFunction;
}) {
  const agents = visibleNodeAgentNames(node);
  const online = isNodeOnline(node);
  if (agents.length === 0) {
    return <span className="adm-agents-empty">{t("admin.v2.node_hosted_agents_empty")}</span>;
  }
  return (
    <span className="adm-node-runtimes-marks" data-slotted={slots ? "true" : undefined}>
      {(slots ?? agents).map((name) => {
        if (!agents.includes(name)) {
          return <span key={name} className="adm-runtime-readout inline-cluster min-w-0 is-empty" aria-hidden="true" />;
        }
        const agentStatus = node.agents[name] ?? "unknown";
        const disabled = Boolean(node.disabledAgents?.includes(name));
        const presence = nodeAgentPresence(node, name);
        const tone = agentStatusTone(!online && agentStatus !== "failed" ? "unknown" : agentStatus, { disabled });
        const stateLabel = runtimeStateLabel(node, name, disabled, t);
        const showLastReport = !disabled && !online && agentStatus !== "failed" && agentStatus !== "unavailable";
        const title = [
          t("nodes.agent_presence_title", { agent: name, presence: stateLabel }),
          showLastReport ? t("nodes.agent_status_title", { agent: name, status: runtimeStatusLabel(agentStatus, t) }) : null,
          node.agentDetails?.[name]?.version,
          runtimeNotReadyDetail(node, name, disabled, t),
        ].filter(Boolean).join(" · ");
        return (
          <span key={name} className="adm-runtime-readout inline-cluster min-w-0" title={title}>
            <span className="adm-runtime-name primary-body-sm" translate="no">{labelForExecutor(name)}</span>
            <RuntimeMark
              agent={name}
              presence={presence}
              tone={tone}
              variant="labeled"
              role="img"
              aria-label={stateLabel}
              title={stateLabel}
            >
              {!disabled && agentStatus === "failed" ? <span className="runtime-mark-state" aria-hidden="true">{stateLabel}</span> : null}
            </RuntimeMark>
          </span>
        );
      })}
    </span>
  );
}

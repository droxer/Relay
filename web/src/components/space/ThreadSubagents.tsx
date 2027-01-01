import "../../styles/features/agent-stream.css";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { buildCollaborationTree, type CollaborationTreeNode, type SubagentRun } from "../../lib/collaborationTree";
import { SubagentNode } from "../SubagentTree";
import { DisclosureChevron, ICON } from "../icons";

export function ThreadSubagents({ runs }: { runs: SubagentRun[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<boolean>();
  let total = 0;
  let running = 0;
  function count(node: CollaborationTreeNode) {
    total++;
    if (node.status === "running" || node.status === "pendingInit") running++;
    node.children.forEach(count);
  }
  const groups = runs.map(run => {
    const nodes = buildCollaborationTree(run.events, { settled: !run.streaming, interrupted: run.interrupted });
    nodes.forEach(count);
    return { ...run, nodes };
  });
  if (!total) return null;
  const open = expanded ?? running > 0;
  return (
    <section className="thread-subagents">
      <button type="button" className="agent-activity-header" aria-expanded={open} onClick={() => setExpanded(!open)}>
        <DisclosureChevron size={ICON.xs} className="agent-activity-chevron" aria-hidden="true" />
        {t("agent_stream.subagents_title")} {total}
        {running ? ` · ${t("agent_stream.subagent_status.running")} ${running}` : null}
      </button>
      {open && groups.map(({ runId, label, nodes }) => nodes.length ? (
        <div key={runId}>
          <h3 className="meta-text">{label}</h3>
          {nodes.map(node => <SubagentNode key={node.threadId} node={node} />)}
        </div>
      ) : null)}
    </section>
  );
}

import "../styles/features/subagent-tree.css";
import { DisclosureChevron, ICON } from "./icons";
import { useTranslation } from "react-i18next";
import { StateMark } from "./StateMark";

import type { CollaborationTreeNode } from "../lib/collaborationTree";

export function SubagentTree({ nodes }: { nodes: CollaborationTreeNode[] }) {
  const { t } = useTranslation();
  if (nodes.length === 0) return null;
  const counts = new Map<CollaborationTreeNode["status"], number>();
  function count(node: CollaborationTreeNode) {
    counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
    node.children.forEach(count);
  }
  nodes.forEach(count);
  const summary = Array.from(counts, ([status, total]) => `${t(`agent_stream.subagent_status.${status}`)} ${total}`);
  return (
    <details className="collaboration-tree">
      <summary className="agent-activity-header">
        <DisclosureChevron size={ICON.xs} className="agent-activity-chevron" aria-hidden="true" />
        <span className="truncate">{t("agent_stream.subagents_title")} · {summary.join(" · ")}</span>
      </summary>
      <div className="agent-activity-body">
        {nodes.map((node) => <SubagentNode key={node.threadId} node={node} />)}
      </div>
    </details>
  );
}

export function SubagentNode({ node }: { node: CollaborationTreeNode }) {
  const { t } = useTranslation();
  const tone = node.status === "completed" || node.status === "shutdown"
    ? "good"
    : node.status === "errored" || node.status === "notFound"
      ? "bad"
      : node.status === "interrupted" ? "warn" : "info";
  return (
    <details className={`collaboration-node tone-${tone}`}>
      <summary>
        <span className="collaboration-branch" aria-hidden="true" />
        <StateMark tone={tone} />
        <span className="collaboration-label" title={node.prompt ?? undefined}>{node.label}</span>
        <span className="collaboration-status meta-text">{t(`agent_stream.subagent_status.${node.status}`)}</span>
      </summary>
      <div className="collaboration-node-body">
        {node.message ? <p>{node.message}</p> : null}
        {node.model ? (
          <span className="collaboration-meta meta-text code">
            {node.model}{node.reasoningEffort ? ` · ${node.reasoningEffort}` : ""}
          </span>
        ) : null}
        {node.children.map((child) => <SubagentNode key={child.threadId} node={child} />)}
      </div>
    </details>
  );
}

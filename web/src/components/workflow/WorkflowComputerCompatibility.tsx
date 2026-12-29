import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { listDaemonNodes } from "../../api";
import { NODES_QUERY_KEY } from "../../hooks/useRelayData";
import { computerId } from "../../lib/createAgent";
import { RELAY_POLL_INTERVALS_MS } from "../../lib/relayPolling";
import type { DaemonNodeMonitorRecord } from "../../types";

export function workflowComputerCompatibility(
  nodes: readonly DaemonNodeMonitorRecord[] | undefined,
  identity: string | null | undefined,
  requirements: { parallel?: boolean; verification?: boolean },
): { compatible: boolean; candidates: DaemonNodeMonitorRecord[] } {
  const candidates = nodes?.filter((node) => !node.retiredAt && computerId(node) === identity) ?? [];
  const compatible = candidates.some((node) => node.sandboxMode === "boxlite"
    && (!requirements.parallel || node.capabilities?.includes("parallel-workflow"))
    && (!requirements.verification || node.capabilities?.includes("task-verification")));
  return { compatible, candidates };
}

export function WorkflowComputerCompatibility({ identity, parallel, verification, role = "status" }: {
  identity?: string | null; parallel?: boolean; verification?: boolean; role?: "status" | "alert";
}) {
  const { t } = useTranslation();
  const nodes = useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: async ({ signal }) => (await listDaemonNodes(undefined, signal)).nodes ?? [],
    enabled: Boolean(identity),
    staleTime: RELAY_POLL_INTERVALS_MS.nodes,
  });
  const { candidates, compatible } = workflowComputerCompatibility(nodes.data, identity, { parallel, verification });
  if (!identity || nodes.isPending || compatible) return null;
  return <p role={role} className="project-empty-hint">{t(candidates.length
    ? verification ? "workflow.verification_computer_unsupported" : "workflow.parallel_computer_unsupported"
    : "workflow.parallel_computer_unknown")}</p>;
}

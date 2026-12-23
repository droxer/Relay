import "../../styles/features/thread.css";

import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { listDaemonNodes } from "../../api";
import { NODES_QUERY_KEY } from "../../hooks/useRelayData";
import { computerId } from "../../lib/createAgent";
import { RELAY_POLL_INTERVALS_MS } from "../../lib/relayPolling";

export function WorkflowComputerCompatibility({ identity, parallel, verification }: {
  identity?: string | null; parallel?: boolean; verification?: boolean;
}) {
  const { t } = useTranslation();
  const nodes = useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: async ({ signal }) => (await listDaemonNodes(undefined, signal)).nodes ?? [],
    enabled: Boolean(identity),
    staleTime: RELAY_POLL_INTERVALS_MS.nodes,
  });
  const candidates = nodes.data?.filter(node => !node.retiredAt && computerId(node) === identity) ?? [];
  const compatible = candidates.some(node => node.sandboxMode === "boxlite"
    && (!parallel || node.capabilities?.includes("parallel-workflow"))
    && (!verification || node.capabilities?.includes("task-verification")));
  if (!identity || nodes.isPending || compatible) return null;
  return <p role="status" className="project-empty-hint">{t(candidates.length
    ? verification ? "workflow.verification_computer_unsupported" : "workflow.parallel_computer_unsupported"
    : "workflow.parallel_computer_unknown")}</p>;
}

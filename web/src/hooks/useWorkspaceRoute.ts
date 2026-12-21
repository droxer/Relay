import { useEffect } from "react";
import { navigateToAppPath, type AppLocationState } from "../lib/appRoute";
import { resolveWorkspaceRoute, type WorkspaceRouteResolution } from "../lib/workspaceScope";
import { useLocationSearch } from "./useLocationSearch";
import type { RelayTaskListItem, RelaySession, DaemonNodeMonitorRecord } from "../types";

export { resolveWorkspaceRoute, type WorkspaceRouteResolution };

/** Move old links and mismatched scopes before their records can render. */
export function useWorkspaceRoute({ location, tasks, sessions, nodes, ready, failed = false }: {
  location: AppLocationState | null;
  tasks: RelayTaskListItem[];
  sessions: RelaySession[];
  nodes: DaemonNodeMonitorRecord[];
  ready: boolean;
  failed?: boolean;
}): boolean {
  const search = useLocationSearch() ?? "";
  const { destination, pending } = resolveWorkspaceRoute({ location, search, tasks, sessions, nodes, ready, failed });
  useEffect(() => { if (destination) void navigateToAppPath(destination, { replace: true }); }, [destination]);
  return pending;
}

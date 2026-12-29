"use client";
import { lazy, Suspense, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getProjectManager, listThreadProposals } from "../api-client/project-manager";
import type { AppliedManagerProposal, ManagerProposal, ProposalWorkflow } from "../domain-types/project-manager";
import type { RelaySession, RelayTaskListItem } from "../types";
import { HOME_TASKS_QUERY_KEY, ISSUES_PAGE_KEY, SESSIONS_QUERY_KEY, TASKS_QUERY_KEY, THREAD_TASKS_QUERY_KEY } from "../hooks/useRelayData";
import { TASK_RECORD_QUERY_KEY } from "../hooks/useTaskRecord";

const ManagerProposalCard = lazy(() => import("./ManagerProposalCard").then(m => ({ default: m.ManagerProposalCard })));

/** How often a live run's staged proposals are checked for. */
const LIVE_PROPOSAL_POLL_MS = 30_000;

/** Task proposals belong in the Agent's normal conversation, beside its work.
 *  Only a running turn can stage one, and the owner's own apply or dismiss
 *  refreshes the card. Activity hints drive updates. Poll during a run as a
 *  fallback and check once more at the end for a last-minute proposal. */
export function useThreadManagerProposals({ projectId, threadId, running }: {
  projectId: string | undefined;
  threadId: string | undefined;
  running: boolean;
}) {
  const client = useQueryClient();
  const active = Boolean(projectId && threadId);
  const proposalKey = ["project-manager", projectId ?? "", "thread-proposals", threadId ?? ""] as const;
  const query = useQuery({
    queryKey: proposalKey,
    queryFn: ({ signal }) => listThreadProposals(projectId!, threadId!, signal),
    enabled: active,
    refetchInterval: active && running ? LIVE_PROPOSAL_POLL_MS : false,
  });
  const proposals = active ? (query.data?.proposals ?? []) : [];
  const { data: manager } = useQuery({
    queryKey: ["project-manager", projectId ?? ""],
    queryFn: ({ signal }) => getProjectManager(projectId!, signal),
    enabled: active && proposals.some(proposal => proposal.state === "pending"),
    staleTime: 60_000,
  });
  const prevRef = useRef({ running, threadId });
  const { refetch } = query;
  useEffect(() => {
    if (active && prevRef.current.threadId === threadId && prevRef.current.running && !running) {
      void refetch();
    }
    prevRef.current = { running, threadId };
  }, [active, running, threadId, refetch]);
  const refresh = (applied?: AppliedManagerProposal) => {
    if (!projectId || !threadId) return;
    void client.invalidateQueries({ queryKey: proposalKey, exact: true });
    void client.invalidateQueries({ queryKey: ["project-manager", projectId], exact: true });
    if (!applied) return;
    const changed = new Set(applied.tasks.map(task => task.id));
    const projectThreads = new Set(client.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.filter(
      session => session.projectId === projectId,
    ).map(session => session.id));
    projectThreads.add(threadId);
    void client.invalidateQueries({
      queryKey: TASKS_QUERY_KEY,
      predicate: ({ queryKey }) => {
        const [scope, filter] = queryKey.slice(TASKS_QUERY_KEY.length);
        if (scope === undefined || scope === projectId || scope === HOME_TASKS_QUERY_KEY.at(-1) || scope === "issues") return true;
        if (typeof filter !== "string") return false;
        if (scope === THREAD_TASKS_QUERY_KEY.at(-1)) return projectThreads.has(filter);
        if (scope !== ISSUES_PAGE_KEY.at(-1)) return false;
        const params = new URLSearchParams(filter);
        const project = params.get("projectId");
        return project === projectId || (!project && params.get("scope") === "issues");
      },
    });
    // A prerequisite change can also affect another Task's derived dependents.
    void client.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY], predicate: ({ queryKey, state }) =>
      changed.has(String(queryKey[1])) || (state.data as RelayTaskListItem | undefined)?.projectId === projectId });
    if (applied.proposal?.operations.some(operation => "tags" in operation.fields)) {
      void client.invalidateQueries({ queryKey: ["account", "tags"] });
    }
  };
  return {
    proposals,
    workflows: manager?.workflows,
    agents: manager?.proposalAgents ?? manager?.manager?.candidates?.filter(agent => agent.id !== manager.project.botAgentId),
    teams: manager?.teams,
    refresh,
  };
}

export function ManagerProposalList({ projectId, proposals, readOnly, agents, teams, workflows, onChanged }: {
  projectId: string;
  proposals: readonly ManagerProposal[];
  readOnly: boolean;
  agents?: Array<{ id: string; displayName: string }>;
  workflows?: ProposalWorkflow[];
  teams?: Array<{ id: string; displayName: string }>;
  onChanged: (applied?: AppliedManagerProposal) => void;
}) {
  return <Suspense fallback={null}>{proposals.map(proposal => <ManagerProposalCard
    key={`${proposal.id}:${proposal.revision}`} projectId={projectId} proposal={proposal} disabled={readOnly}
    agents={agents} teams={teams} workflows={workflows} onChanged={onChanged}
  />)}</Suspense>;
}

export function ProjectManagerProposals({ projectId, threadId, readOnly, running }: {
  projectId: string; threadId: string; readOnly: boolean; running: boolean;
}) {
  const { proposals, agents, teams, workflows, refresh } = useThreadManagerProposals({ projectId, threadId, running });
  return <ManagerProposalList
    projectId={projectId} proposals={proposals} readOnly={readOnly}
    agents={agents} teams={teams} workflows={workflows} onChanged={refresh}
  />;
}

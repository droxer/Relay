import { THREAD_CACHE_MS } from "./sessionDetailCache";
import type { QueryClient } from "@tanstack/react-query";
import type { RelaySession, SessionSummary } from "../types";
import { mergeSessionSummaries, observedSessionEventCount, SESSIONS_QUERY_KEY, summaryEventCountOf } from "./sessionPollMerge";

export const THREAD_DETAIL_KEY = ["thread-detail"] as const;
export const THREAD_HISTORY_KEY = ["thread-history"] as const;
export const THREAD_DETAIL_GC_MS = THREAD_CACHE_MS;
export const threadDetailKey = (id: string | undefined) => [...THREAD_DETAIL_KEY, id] as const;
export const threadHistoryKey = (id: string | undefined) => [...THREAD_HISTORY_KEY, id] as const;
export type ThreadHistory = { eventStart: number; events: RelaySession["events"] };

/** Copy only the wire summary vocabulary. Full Workflow results, logs, queues,
 * and historical permission decisions must not survive in the directory. */
function summaryOf(session: RelaySession & Partial<SessionSummary>): SessionSummary {
  return {
    id: session.id, title: session.title, taskGoal: session.taskGoal, taskGoalTruncated: session.taskGoalTruncated,
    status: session.status, phase: session.phase, createdAt: session.createdAt, updatedAt: session.updatedAt,
    workspacePath: session.workspacePath, workspaceLayout: session.workspaceLayout, workspaceSubpath: session.workspaceSubpath,
    ownerUserId: session.ownerUserId, ownerAgentId: session.ownerAgentId,
    participantAgentIds: session.participantAgentIds, teamId: session.teamId, projectId: session.projectId,
    daemonNodeId: session.daemonNodeId, managedNodeId: session.managedNodeId, computerId: session.computerId,
    chatProvider: session.chatProvider, projectLeadDiscussion: session.projectLeadDiscussion,
    discussionPinned: session.discussionPinned, currentAgent: session.currentAgent, pendingDecision: session.pendingDecision,
    permissionMode: session.permissionMode, permissionRequests: session.permissionRequests, archived: session.archived,
    deletionRequestedAt: session.deletionRequestedAt, execution: session.execution, workOutcome: session.workOutcome,
    taskActivity: session.taskActivity,
    hasCompletedRun: session.hasCompletedRun ?? session.agentRuns?.some(run => run.status === "completed"),
    eventCount: Math.max(summaryEventCountOf(session) ?? 0, observedSessionEventCount(session)),
    runCount: session.runCount ?? session.agentRuns?.length ?? 0,
    artifactCount: session.workspaceArtifactCount ?? session.artifactCount ?? session.artifacts?.length ?? 0,
  };
}

/** Output and history belong to an independently collectible Thread entry. */
export function threadDirectoryRecord(session: RelaySession): RelaySession {
  return { ...mergeSessionSummaries([], [summaryOf(session)])[0], detailProjection: true } as RelaySession;
}

export function mergeThreadDirectory(detail: RelaySession | undefined, directory: RelaySession | undefined) {
  if (!detail) return directory;
  // This projection came from the detail itself. Treating it as an independent
  // poll could pin an old execution phase during replay of a newer snapshot.
  if (!directory || (directory as RelaySession & { detailProjection?: boolean }).detailProjection) return detail;
  return mergeSessionSummaries([detail], [summaryOf(directory)])[0];
}

export function readThreadDetail(client: QueryClient, id: string): RelaySession | undefined {
  return mergeThreadDirectory(client.getQueryData<RelaySession>(threadDetailKey(id)),
    client.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.find(row => row.id === id));
}

export function publishThreadDirectory(client: QueryClient, session: RelaySession): void {
  const record = threadDirectoryRecord(session);
  client.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, rows => {
    const existing = rows?.find(row => row.id === session.id);
    if (existing && Math.max(summaryEventCountOf(existing) ?? 0, observedSessionEventCount(existing))
      > (summaryEventCountOf(record) ?? 0)) return rows;
    return existing ? rows!.map(row => row.id === record.id ? record : row) : [record, ...(rows ?? [])];
  });
}

export function removeThreadDetail(client: QueryClient, id: string): void {
  client.removeQueries({ queryKey: threadDetailKey(id), exact: true });
  client.removeQueries({ queryKey: threadHistoryKey(id), exact: true });
  client.removeQueries({ queryKey: ["transcript-history", id] });
  client.removeQueries({ queryKey: ["session-snapshot", id], exact: true });
  client.removeQueries({ queryKey: ["relay", "session-hydration", id], exact: true });
}

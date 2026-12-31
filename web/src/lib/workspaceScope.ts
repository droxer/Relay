import { computerId, type NodeLike } from './createAgent.ts';
import type { RelayTaskListItem, RelaySession } from '../types.ts';
import { pathForAppState, canonicalBrowserUrl, parseAppPath, type AppLocationState } from './appRoute.ts';
import type { AppRoute } from './viewTypes.ts';

/** Stable identity survives a daemon re-enrollment; paths alone are never identities. */
export function sessionComputer(session: Pick<RelaySession, 'computerId' | 'daemonNodeId'>, nodes: readonly NodeLike[]): string | null {
  if (session.computerId) return session.computerId;
  const node = nodes.find(n => n.id === session.daemonNodeId);
  return node ? computerId(node) : session.daemonNodeId ? `node:${session.daemonNodeId}` : null;
}

export function taskComputer(task: RelayTaskListItem, nodes: readonly NodeLike[], sessions: readonly RelaySession[] = []): string | null {
  if (task.projectId) return null;
  if (task.workspaceBinding?.computerId) return task.workspaceBinding.computerId;
  if (task.computerId) return task.computerId;
  if (task.linkedComputerId) return task.linkedComputerId;
  // Older records predate explicit scope: recover only from recorded execution
  // without choosing an arbitrary Computer.
  for (const id of [...(task.linkedSessionIds ?? [])].reverse()) {
    const session = sessions.find(s => s.id === id);
    if (session) { const identity = sessionComputer(session, nodes); if (identity) return identity; }
  }
  return null;
}

export function computerWorkHref(identity: string, route: AppRoute = 'main', taskId: string | null = null, runId: string | null = null): string {
  return pathForAppState({ route, computerId: identity, mobileView: route === 'main' ? 'threads' : 'chat', sessionId: null, taskId, runId });
}

export function taskWorkspaceHref(task: Pick<RelayTaskListItem, "id" | "projectId" | "isRoutine" | "sourceRoutineId">, identity: string | null, runId?: string | null): string {
  const automationId = task.sourceRoutineId ?? (task.isRoutine ? task.id : null);
  const occurrenceId = task.sourceRoutineId ? task.id : runId;
  if (task.projectId) {
    const search = new URLSearchParams(automationId ? { tab: "automations", automation: automationId } : { tab: "tasks", task: task.id });
    if (automationId && occurrenceId) search.set("run", occurrenceId);
    return canonicalBrowserUrl(`/projects/${encodeURIComponent(task.projectId)}`, search.toString());
  }
  return pathForAppState({ route: automationId ? "routine" : "backlog", computerId: identity,
    mobileView: "chat", sessionId: null, taskId: automationId ?? task.id, runId: occurrenceId });
}

/** Record links inherit the workspace of the board rendering them. */
export function recordHrefForLocation(route: 'backlog' | 'routine', taskId: string | null, runId?: string | null, pathname = typeof window === 'undefined' ? '' : window.location.pathname): string {
  const location = parseAppPath(pathname);
  if (location.projectId) {
    const search = new URLSearchParams({ tab: route === 'routine' ? 'automations' : 'tasks' });
    if (taskId) search.set(route === 'routine' ? 'automation' : 'task', taskId);
    if (runId) search.set('run', runId);
    return canonicalBrowserUrl(`/projects/${encodeURIComponent(location.projectId)}`, search.toString());
  }
  return pathForAppState({ route, computerId: location.computerId, mobileView: 'chat', sessionId: null, taskId, runId });
}

/** Build local workspace links; the main navigation uses global hrefForRoute links. */
export function workspaceNavigationHref(route: AppRoute, identity: string | null, projectId: string | null): string {
  if (["main", "backlog", "routine"].includes(route)) {
    if (projectId) {
      const path = `/projects/${encodeURIComponent(projectId)}`;
      return route === "backlog" ? `${path}?tab=tasks` : route === "routine" ? `${path}?tab=automations` : path;
    }
    if (identity) return computerWorkHref(identity, route);
  }
  return pathForAppState({ route, mobileView: route === "main" ? "threads" : "chat", sessionId: null });
}

export type WorkspaceRouteResolution = {
  destination: string | null;
  pending: boolean;
};

/** Resolve workspace redirects and loading suspension for record/thread routes. */
export function resolveWorkspaceRoute({ location, search = "", tasks, sessions, nodes, ready, failed = false }: {
  location: AppLocationState | null;
  search?: string;
  tasks: readonly RelayTaskListItem[];
  sessions: readonly RelaySession[];
  nodes: readonly NodeLike[];
  ready: boolean;
  failed?: boolean;
}): WorkspaceRouteResolution {
  const params = new URLSearchParams(search);
  const workRoute = Boolean(location && ["main", "backlog", "routine"].includes(location.route));
  const thread = location?.sessionId ? sessions.find(session => session.id === location.sessionId) : null;
  const runId = location?.runId ?? (location?.route === "projects" ? params.get("run") : null);
  const parentId = location?.taskId ?? (location?.route === "projects" && !location.sessionId
    ? params.get("task") ?? params.get("automation") : null);
  const recordId = runId ?? parentId;
  const task = recordId ? tasks.find(candidate => candidate.id === recordId) : null;
  let destination: string | null = null;
  if (ready && location && !location.notFound) {
    if (thread) {
      const identity = thread.projectId ? null : sessionComputer(thread, nodes);
      if ((thread.projectId ?? null) !== (location.projectId ?? null)
        || (!thread.projectId && identity !== (location.computerId ?? null)) || location.route === "backlog") {
        destination = pathForAppState({
          route: thread.projectId ? "projects" : "main", mobileView: "chat",
          sessionId: thread.id, projectId: thread.projectId, computerId: identity,
        });
        if (location.route === "backlog" && location.taskId) params.set("fileTask", location.taskId);
        destination = canonicalBrowserUrl(destination, params.toString());
      }
    } else if (!location.sessionId && task && (workRoute || location.route === "projects")) {
      const identity = taskComputer(task, nodes, sessions);
      const automationId = task.sourceRoutineId ?? (task.isRoutine ? task.id : null);
      const expectedRunId = task.sourceRoutineId ? task.id : null;
      const recordRoute = automationId ? "routine" : "backlog";
      // Records opened from the global Tasks/Automations pages stay there,
      // whether they belong to a Project, a Computer, or neither: correcting
      // the address never moves them into a workspace.
      const globalRecord = workRoute && !location.computerId && !location.projectId;
      // The global Tasks list also lists Automation runs; one opened there is
      // its own record, so it stays on the Tasks page too.
      const globalTaskRun = globalRecord && location.route === "backlog" && Boolean(task.sourceRoutineId)
        && parentId === task.id && !runId;
      const inGlobalScope = globalRecord && (location.route === recordRoute || globalTaskRun);
      const correctScope = inGlobalScope || (task.projectId
        ? location.route === "projects" && task.projectId === location.projectId
        : identity === (location.computerId ?? null) && location.route === recordRoute);
      const correctRecord = globalTaskRun
        || (parentId === (automationId ?? task.id) && (runId ?? null) === expectedRunId);
      if (!correctScope || !correctRecord) {
        const ownedHref = globalRecord
          ? pathForAppState({ route: recordRoute, mobileView: "chat", sessionId: null,
            taskId: automationId ?? task.id, runId: expectedRunId })
          : taskWorkspaceHref(task, identity);
        destination = relocateRecordQuery(ownedHref, location, params);
      }
    }
  }
  const awaitingThreadScope = Boolean(
    workRoute && location && !location.notFound && !location.computerId && !location.projectId
    && location.sessionId,
  );
  return {
    destination,
    pending: Boolean(destination) || (awaitingThreadScope && !ready && !failed),
  };
}

/** Keep panel/filter state while replacing the record's workspace coordinates. */
function relocateRecordQuery(destination: string, location: AppLocationState, search: URLSearchParams): string {
  const source = new URL(canonicalBrowserUrl(pathForAppState(location), search.toString()), "http://relay.local");
  const recordTab = source.searchParams.get(location.route === "projects" ? "recordTab" : "tab");
  const target = new URL(destination, source.origin);
  for (const [key, value] of source.searchParams) {
    if (!["project", "task", "automation", "run", "tab", "recordTab"].includes(key)) target.searchParams.set(key, value);
  }
  if (recordTab) target.searchParams.set(target.pathname.startsWith("/projects/") ? "recordTab" : "tab", recordTab);
  return canonicalBrowserUrl(target.pathname, target.searchParams.toString());
}

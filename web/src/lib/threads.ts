import type { AgentName, ProjectRailItem, RelaySession, RelayTaskSummary, ThreadOrigin } from "../types.js";
import type { ThreadGroups } from "./threadGroups.js";
import { taskRef } from "./taskRef.ts";

// A thread is one owner-scoped session. The row binds to the session
// itself (not a user), so the logged-in user can hold several in
// parallel and switch between them.
export type ThreadItem = {
  session: RelaySession;
  /** Agent of an in-flight run for this thread, if any. */
  runningAgent?: AgentName;
  /** Display name of the logical agent doing that run. Several named agents
      share one executor kind, so the row names this, never the kind. */
  runningAgentName?: string;
  /** The computer this thread is pinned to is unreachable. */
  nodeOffline?: boolean;
  /** The backlog task or routine that started this thread; absent for a chat. */
  origin?: ThreadOrigin;
  taskAwaitsHuman?: boolean;
  /** Display name for the owning project; falls back to its ID while loading. */
  projectName?: string;
  /** The room's agents, in join order. The row draws their faces; runtime
      glyphs are the fallback for threads with no resolvable room. */
  participants?: ThreadParticipant[];
};

/** What a thread row needs of a room agent to draw its face. */
export type ThreadParticipant = {
  id: string;
  displayName: string;
  profileImageUrl?: string | null;
};

/** Index account agents plus each project's private bot so thread rows can draw
    and name a project bot in its own threads without exposing it on the roster. */
export function threadParticipantsById(
  logicalAgents: readonly ThreadParticipant[],
  projects: readonly ProjectRailItem[],
): Map<string, ThreadParticipant> {
  const byId = new Map<string, ThreadParticipant>(logicalAgents.map((agent) => [agent.id, agent]));
  for (const project of projects) {
    if ("botAgent" in project && project.botAgent && !byId.has(project.botAgent.id)) {
      byId.set(project.botAgent.id, project.botAgent);
    }
  }
  return byId;
}

/** Resolve the participants shown on a thread row, falling back to ownerAgentId
    when a session has not recorded an explicit participant list. */
export function resolveThreadParticipants(
  session: { participantAgentIds?: readonly string[]; ownerAgentId?: string },
  agentsById: ReadonlyMap<string, ThreadParticipant>,
): ThreadParticipant[] {
  const ids = session.participantAgentIds?.length
    ? session.participantAgentIds
    : session.ownerAgentId ? [session.ownerAgentId] : [];
  return ids
    .map((agentId) => agentsById.get(agentId))
    .filter((agent): agent is ThreadParticipant => Boolean(agent));
}

type OriginTask = Pick<
  RelayTaskSummary,
  "id" | "number" | "title" | "isRoutine" | "sourceRoutineId" | "linkedSessionIds" | "deletedAt" | "status"
>;

/**
 * Session id → origin, inverted from the task list. Only a task records which
 * sessions it ran (`linkedSessionIds`); a session carries no task id, so the
 * rail builds this once per task-list change instead of scanning per row.
 */
export function threadOriginIndex(tasks: readonly OriginTask[]): Map<string, ThreadOrigin> {
  const live = tasks.filter((task) => !task.deletedAt);
  const titles = new Map(live.map((task) => [task.id, task.title]));
  const index = new Map<string, ThreadOrigin>();
  for (const task of live) {
    const isRoutine = task.isRoutine || Boolean(task.sourceRoutineId);
    const origin: ThreadOrigin = {
      kind: isRoutine ? "routine" : "backlog",
      taskId: task.id,
      ref: taskRef(task),
      status: task.status,
      title: (task.sourceRoutineId && titles.get(task.sourceRoutineId)) || task.title,
    };
    for (const sessionId of task.linkedSessionIds) {
      if (!index.has(sessionId)) index.set(sessionId, origin);
    }
  }
  return index;
}

type ProjectThreadBucket = {
  project: ProjectRailItem;
  threads: ThreadItem[];
};

type ThreadDirectoryMode = "threads" | "projects";

/** List type follows the addressed page, never a retained session selection. */
export function threadDirectoryMode(route: string, sessionId: string | null | undefined, composingNew = false): ThreadDirectoryMode {
  return route === "projects" && !sessionId && !composingNew ? "projects" : "threads";
}

/** The global list includes every thread; Projects scopes its own directory. */
export function threadsForDirectory(
  threads: readonly ThreadItem[],
  projects: readonly Pick<ProjectRailItem, "id">[],
  mode: ThreadDirectoryMode,
): ThreadItem[] {
  const projectIds = new Set(projects.map((project) => project.id));
  return threads.filter((thread) => {
    const projectId = thread.session.projectId;
    return mode === "projects" ? Boolean(projectId && projectIds.has(projectId)) : true;
  });
}

/** Builds the sidebar's Project -> thread hierarchy without hiding empty projects. */
export function projectThreadBuckets(
  threads: readonly ThreadItem[],
  projects: readonly ProjectRailItem[],
): { projects: ProjectThreadBucket[]; unclassified: ThreadItem[] } {
  const orderedProjects = projects
    .slice()
    .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt))
      || a.name.localeCompare(b.name));
  const byProject = new Map(orderedProjects.map((project) => [project.id, [] as ThreadItem[]]));
  const unclassified: ThreadItem[] = [];
  for (const thread of threads) {
    const bucket = thread.session.projectId ? byProject.get(thread.session.projectId) : undefined;
    if (bucket) bucket.push(thread);
    else unclassified.push(thread);
  }
  return {
    projects: orderedProjects.map((project) => ({ project, threads: byProject.get(project.id) ?? [] })),
    unclassified,
  };
}

/** List actions never stop a run. The open Thread owns Stop and delete. */
export function canDeleteThread(item: ThreadItem): boolean {
  return !item.session.deletionRequestedAt && !item.runningAgent
    && item.session.status !== "running" && item.session.execution?.phase !== "running";
}

type Labelled = { title?: string; taskGoal: string };

// Newest first. `updatedAt` is a server ISO-8601 UTC timestamp, so plain code
// unit comparison orders it correctly — localeCompare pays for collation it
// does not need, on a list re-derived every streamed frame.
function byRecency(a: RelaySession, b: RelaySession): number {
  return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
}

function isOrderedByRecency(sessions: readonly RelaySession[]): boolean {
  for (let index = 1; index < sessions.length; index += 1) {
    if (byRecency(sessions[index - 1], sessions[index]) > 0) return false;
  }
  return true;
}

// The logged-in user's own threads, newest first. /api/v1/threads is already
// owner-scoped by the backend, but we defensively filter by owner (and drop
// archived/closed ones) so the list never surfaces another user's work.
// The SSE tail rewrites the sessions list once per frame, almost always
// without reordering it, so a linear order check skips the sort.
export function myThreadSessions(
  sessions: readonly RelaySession[],
  userId: string,
): RelaySession[] {
  const mine = sessions.filter((s) => !s.archived && (!s.ownerUserId || s.ownerUserId === userId));
  // `mine` is a fresh array, so sorting it in place leaves the input alone.
  return isOrderedByRecency(mine) ? mine : mine.sort(byRecency);
}

// Merge a session returned by a mutation into the cached list, replacing any
// record with the same id. Creating a thread resolves with the new
// session long before the list refetch lands, so the caller seeds it here to
// keep the selection resolvable — otherwise pickActiveThreadSession
// cannot find the selected id and falls back to the most recent thread.
export function upsertThreadSession(
  sessions: readonly RelaySession[],
  session: RelaySession,
): RelaySession[] {
  const others = sessions.filter((candidate) => candidate.id !== session.id);
  return [session, ...others].sort(byRecency);
}

export function pickActiveThreadSession(input: {
  threads: readonly RelaySession[];
  selectedSessionId?: string;
  activeSessionId: string | null;
  composingNew: boolean;
  /** A directory must not implicitly open a remembered or recent thread. */
  listOnly?: boolean;
  /** An explicit URL must never resolve to a different conversation. */
  requestedSessionId?: string;
}): RelaySession | undefined {
  if (input.composingNew || input.listOnly) return undefined;
  if (input.requestedSessionId) {
    return input.threads.find((session) => session.id === input.requestedSessionId);
  }
  if (input.selectedSessionId) {
    const selected = input.threads.find((session) => session.id === input.selectedSessionId);
    if (selected) return selected;
  }
  if (input.activeSessionId) {
    const active = input.threads.find((session) => session.id === input.activeSessionId);
    if (active) return active;
  }
  return input.threads[0];
}

// The human-facing label for a thread: the editable title when set,
// otherwise the originating task goal.
export function threadLabel(session: Labelled): string {
  return session.title?.trim() || session.taskGoal;
}

// The distinct agents that have worked a thread — every agent that has a
// run, plus the current one — in first-appearance order so the row's mark
// cluster is deterministic per session and reflects who touched it, in order.
export function sessionAgents(
  session: Pick<RelaySession, "agentRuns" | "currentAgent">,
): AgentName[] {
  const seen = new Set<AgentName>();
  const order: AgentName[] = [];
  const add = (agent: AgentName | undefined) => {
    if (agent && !seen.has(agent)) {
      seen.add(agent);
      order.push(agent);
    }
  };
  for (const run of session.agentRuns ?? []) add(run.agent);
  add(session.currentAgent);
  return order;
}

/** Who is running a thread, by name: the active run's logical agent, else the
 * session's latest run that recorded one. Undefined when neither resolves —
 * the caller says "Running" rather than guess from the executor kind. */
export function runningAgentName(
  session: Pick<RelaySession, "agentRuns">,
  activeRun: { logicalAgentId?: string } | undefined,
  namesById: ReadonlyMap<string, string>,
): string | undefined {
  const recorded = (session.agentRuns ?? []).filter((run) => run.logicalAgentId);
  const agentId = activeRun?.logicalAgentId ?? recorded.at(-1)?.logicalAgentId;
  return agentId ? namesById.get(agentId) : undefined;
}

// Title/goal substring search used by the thread list filter.
export function matchesThreadQuery(session: Labelled, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (session.title?.toLowerCase() ?? "").includes(q) || session.taskGoal.toLowerCase().includes(q);
}

/** How a thread row spends its vertical space. A row is one line — state
 *  pip, title, stamp — and earns a second, plain-text line only when it has
 *  something to add: a status worth words (running, waiting, failed) or where
 *  the work lives (its project, or the task / automation that started it).
 *  Nested rows are single-line by construction. */
export function threadRowMeta(
  { layout, hasStatus, hasContext }: {
    layout: "full" | "nested";
    hasStatus: boolean;
    /** The row names a project or an originating task / automation. */
    hasContext: boolean;
  },
): { subline: boolean } {
  return { subline: layout === "full" && (hasStatus || hasContext) };
}

/* ── Render budget ─────────────────────────────────────────────────────────
   The rail used to mount one row per thread and rebuild every row object on
   every poll. Both helpers below exist to keep the rail's cost proportional to
   what is on screen and what actually changed. */

export function sameOrigin(a: ThreadOrigin | null | undefined, b: ThreadOrigin | null | undefined): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.kind === b.kind && a.taskId === b.taskId && a.ref === b.ref && a.title === b.title && a.status === b.status && a.deleted === b.deleted);
}

function sameParticipants(a: readonly ThreadParticipant[] | undefined, b: readonly ThreadParticipant[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((agent, index) => agent === b[index]);
}

/** Carry each unchanged item's previous object forward, so a memoized row
 *  keyed on it skips rendering. Returns `previous` itself when nothing moved. */
export function reuseThreadItems(previous: readonly ThreadItem[], next: ThreadItem[]): ThreadItem[] {
  const byId = new Map(previous.map((item) => [item.session.id, item]));
  let changed = previous.length !== next.length;
  const reused = next.map((item, index) => {
    const prior = byId.get(item.session.id);
    const keep = prior
      && prior.session === item.session
      && prior.runningAgent === item.runningAgent
      && prior.runningAgentName === item.runningAgentName
      && prior.nodeOffline === item.nodeOffline
      && sameOrigin(prior.origin, item.origin)
      && prior.taskAwaitsHuman === item.taskAwaitsHuman
      && prior.projectName === item.projectName
      && sameParticipants(prior.participants, item.participants);
    const result = keep ? prior : item;
    if (result !== previous[index]) changed = true;
    return result;
  });
  return changed ? reused : (previous as ThreadItem[]);
}

/** Rows the rail mounts per page. A page comfortably overfills a tall rail. */
export const RAIL_PAGE_SIZE = 60;

type LimitedThreadGroup = { items: ThreadItem[]; total: number };

/** The first `limit` rows across the attention groups, in display order —
 *  needs you, running, queued, idle — with each group's full count kept for
 *  its label. */
export function limitThreadGroups(groups: ThreadGroups, limit: number): {
  needsYou: LimitedThreadGroup;
  running: LimitedThreadGroup;
  queued: LimitedThreadGroup;
  idle: LimitedThreadGroup;
  hasMore: boolean;
} {
  let remaining = limit;
  const take = (items: ThreadItem[]): LimitedThreadGroup => {
    const kept = items.slice(0, Math.max(0, remaining));
    remaining -= kept.length;
    return { items: kept, total: items.length };
  };
  const needsYou = take(groups.needsYou);
  const running = take(groups.running);
  const queued = take(groups.queued);
  const idle = take(groups.idle);
  const total = groups.needsYou.length + groups.running.length + groups.queued.length + groups.idle.length;
  return { needsYou, running, queued, idle, hasMore: total > limit };
}

/** The smallest whole number of pages that mounts the row at `selectedIndex`. */
export function railLimitFor(selectedIndex: number, pageSize: number): number {
  return Math.max(1, Math.ceil((selectedIndex + 1) / pageSize)) * pageSize;
}

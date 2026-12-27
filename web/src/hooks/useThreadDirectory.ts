import { useMemo, useState } from "react";
import { sessionComputer } from "../lib/workspaceScope";
import type { ProjectRailItem } from "../types";
import {
  matchesThreadQuery,
  resolveThreadParticipants,
  reuseThreadItems,
  runningAgentName,
  threadOriginIndex,
  threadParticipantsById,
  threadsForDirectory,
  type ThreadItem,
  type ThreadParticipant,
} from "../lib/threads";
import { threadNodeOffline } from "../lib/threadRuntime";
import {
  applyThreadProjectFilter,
  resolveThreadProjectFilter,
  THREAD_PROJECT_FILTER_ALL,
  threadProjectOptions,
  type ThreadProjectFilter,
  type ThreadProjectOption,
} from "../lib/threadProjectFilter";
import { applyThreadKindFilter, THREAD_KIND_FILTER_ALL, type ThreadKindFilter } from "../lib/threadKindFilter";

/**
 * What the thread rail shows: the user's threads decorated with live state,
 * narrowed by the search box, and — on the projects route — grouped against the
 * project list.
 *
 * Pure derivation, no effects. It was inline in App.tsx as five stacked
 * `useMemo`s whose only relationship to the surrounding 1400 lines was that
 * they happened to be declared there.
 */
/* The rail only reads project identity and display fields. */
type DirectoryNode = {
  activeRuns: readonly { sessionId: string; agent: ThreadItem["runningAgent"]; logicalAgentId?: string }[];
};

/** The rail draws each room's faces, so an agent entry carries a name and an
   image on top of what threadNodeOffline reads. */
type DirectoryAgent = NonNullable<Parameters<typeof threadNodeOffline>[1]>[number] & ThreadParticipant;

interface ThreadDirectory {
  /** Every thread with its running agent and node-offline flag resolved. */
  threadItems: ThreadItem[];
  /** …narrowed by the search query. */
  filteredThreads: ThreadItem[];
  /** Projects to list, on the projects route only. */
  directoryProjects: ProjectRailItem[];
  /** Threads to list, grouped for the active route. */
  directoryThreads: ThreadItem[];
  /** The projects the threads rail's quick filter offers. */
  projectFilterOptions: ThreadProjectOption[];
  /** The quick filter in force — a remembered project that is gone reads as
   *  `all`. Ignored on the projects route, which is grouped by project. */
  projectFilter: ThreadProjectFilter;
}

interface ThreadDirectoryInput {
  route: string;
  computerId?: string | null;
  myThreads: ThreadItem["session"][];
  projects: readonly ProjectRailItem[];
  routedProjectId: string | null;
  threadQuery: string;
  beyondPreview?: ReadonlySet<string>;
  /** The threads rail's project quick filter; every thread when omitted. */
  threadProjectFilter?: ThreadProjectFilter;
  /** The threads rail's task/chat quick filter; every thread when omitted. */
  threadKindFilter?: ThreadKindFilter;
  /** Tasks whose linked sessions mark a thread as backlog- or routine-driven. */
  tasks: Parameters<typeof threadOriginIndex>[0];
  preferTaskActivity?: boolean;
  visibleNodes: readonly DirectoryNode[];
  runtimeNodes: Parameters<typeof threadNodeOffline>[2];
  logicalAgents: readonly DirectoryAgent[];
}

export function useThreadDirectory({
  route,
  computerId,
  myThreads,
  projects,
  routedProjectId,
  threadQuery,
  beyondPreview,
  threadProjectFilter = THREAD_PROJECT_FILTER_ALL,
  threadKindFilter = THREAD_KIND_FILTER_ALL,
  tasks,
  preferTaskActivity = false,
  visibleNodes,
  runtimeNodes,
  logicalAgents,
}: ThreadDirectoryInput): ThreadDirectory {
  const origins = useMemo(() => threadOriginIndex(tasks), [tasks]);

  // Everything an item reads besides its own session, indexed once per
  // change of the fleet, roster, projects, or task list — a poll every few
  // seconds, never a streamed frame.
  const world = useMemo(() => {
    const agentsById = threadParticipantsById(logicalAgents, projects);
    return {
      logicalAgents,
      runtimeNodes,
      origins,
      preferTaskActivity,
      runningBy: new Map(
        visibleNodes.flatMap((node) => node.activeRuns.map((run) => [run.sessionId, run] as const)),
      ),
      projectNames: new Map(projects.map((project) => [project.id, project.name])),
      agentsById,
      agentNames: new Map(Array.from(agentsById, ([id, agent]) => [id, agent.displayName])),
      // The item built for each session object, remembered while the world
      // stands still. A streamed frame replaces one session object in the
      // list; every other thread's item — its node-offline resolution walks the
      // fleet and the agent placements — comes straight back from here.
      // Reading the cache in render is safe: a session object is immutable, so
      // the same key always maps to the same answer.
      items: new WeakMap<ThreadItem["session"], ThreadItem>(),
    };
  }, [visibleNodes, logicalAgents, runtimeNodes, origins, projects, preferTaskActivity]);

  // Items are rebuilt whenever any input moves — a node or task poll — but a
  // row is memoized on its item, so each unchanged item keeps its previous
  // object. Without this every row re-rendered on every poll.
  const candidates = useMemo<ThreadItem[]>(() => myThreads.filter(session => !computerId || (!session.projectId && sessionComputer(session, runtimeNodes ?? []) === computerId)).map((session) => {
    const cached = world.items.get(session);
    if (cached) return cached;
    const activeRun = world.runningBy.get(session.id);
    const running = Boolean(activeRun) || session.status === "running";
    const taskActivity = world.preferTaskActivity ? session.taskActivity : undefined;
    const item: ThreadItem = {
      session,
      runningAgent: activeRun?.agent,
      runningAgentName: running ? runningAgentName(session, activeRun, world.agentNames) : undefined,
      nodeOffline: threadNodeOffline(session, world.logicalAgents, world.runtimeNodes),
      origin: taskActivity ? taskActivity.origin ?? undefined : world.origins.get(session.id),
      taskAwaitsHuman: taskActivity?.awaitsHuman,
      projectName: session.projectId ? world.projectNames.get(session.projectId) ?? session.projectId : undefined,
      // Resolved against the logical agent list and project bots, not stored on
      // the session: a renamed or re-imaged agent must not need a session
      // rewrite for the rail to draw its current face.
      participants: resolveThreadParticipants(session, world.agentsById),
    };
    world.items.set(session, item);
    return item;
  }), [myThreads, world, computerId, runtimeNodes]);

  const [held, setHeld] = useState(() => ({ candidates, items: candidates }));
  const threadItems = held.candidates === candidates
    ? held.items
    : reuseThreadItems(held.items, candidates);
  if (held.candidates !== candidates) setHeld({ candidates, items: threadItems });

  const filteredThreads = useMemo(
    () => threadItems.filter((item) => (matchesThreadQuery(item.session, threadQuery) || beyondPreview?.has(item.session.id))
      || Boolean(item.projectName?.toLowerCase().includes(threadQuery.trim().toLowerCase()))),
    [threadItems, threadQuery, beyondPreview],
  );

  // A project stays listed when it is the routed one, when its own name
  // matches, or when any thread inside it matches — so searching for a thread
  // never hides the project you would have to open to reach it.
  const directoryProjects = useMemo(() => {
    if (route !== "projects") return [];
    const query = threadQuery.trim().toLowerCase();
    if (!query) return [...projects];
    const matchingProjectIds = new Set(
      projects.filter((project) => project.name.toLowerCase().includes(query)).map((project) => project.id),
    );
    return projects.filter(
      (project) =>
        project.id === routedProjectId
        || matchingProjectIds.has(project.id)
        || threadItems.some(
          (item) => item.session.projectId === project.id && (matchesThreadQuery(item.session, threadQuery) || beyondPreview?.has(item.session.id)),
        ),
    );
  }, [projects, route, routedProjectId, threadItems, threadQuery, beyondPreview]);

  const projectFilterOptions = useMemo(
    () => computerId ? [] : threadProjectOptions(projects, threadItems),
    [projects, threadItems, computerId],
  );
  const projectFilter = resolveThreadProjectFilter(threadProjectFilter, projectFilterOptions);

  const directoryThreads = useMemo(() => {
    if (route !== "projects") {
      return applyThreadKindFilter(threadKindFilter, applyThreadProjectFilter(
        projectFilter,
        threadsForDirectory(filteredThreads, projects, "threads"),
        filteredThreads,
      ));
    }
    const query = threadQuery.trim().toLowerCase();
    const matchingProjectIds = new Set(
      projects.filter((project) => project.name.toLowerCase().includes(query)).map((project) => project.id),
    );
    return threadItems.filter((item) => {
      if (!item.session.projectId || (routedProjectId && item.session.projectId !== routedProjectId) || !projects.some((project) => project.id === item.session.projectId)) return false;
      return !query || matchingProjectIds.has(item.session.projectId) || matchesThreadQuery(item.session, threadQuery) || beyondPreview?.has(item.session.id);
    });
  }, [filteredThreads, projectFilter, threadKindFilter, projects, route, routedProjectId, threadItems, threadQuery, beyondPreview]);

  return { threadItems, filteredThreads, directoryProjects, directoryThreads, projectFilterOptions, projectFilter };
}

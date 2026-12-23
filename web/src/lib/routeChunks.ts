import type { AppLocationState } from "./appRoute";
import type { AppRoute } from "./viewTypes";

export const loadThreadsView = () => import("../components/ThreadsView");
export const loadProjectWorkspace = () => import("../components/ProjectWorkspacePage");
export const loadTaskRecordPage = () => import("../components/task-record/TaskRecordPage");
export const loadComputerBacklog = () => import("../components/BacklogPage");

/* The code each work route needs beyond the app chunk, as the same dynamic
   imports WorkRoutePage's lazy components use: Turbopack puts both references
   in one chunk, so a prefetch here is the chunk the page then renders from. */
const ROUTE_CHUNKS: Partial<Record<AppRoute, () => Promise<unknown>>> = {
  home: () => import("../components/home/HomePage"),
  admin: () => import("../components/AdminPage"),
  backlog: () => import("../components/TasksWorkspace"),
  channels: () => import("../components/ChannelsPage"),
  routine: () => import("../components/RoutinesPage"),
  agents: () => import("../components/AgentsPage"),
  workflows: () => import("../components/WorkflowsPage"),
  computers: () => import("../components/ComputerPage"),
  connections: () => import("../components/connections/ConnectionsPage"),
  skills: () => import("../components/SkillsPage"),
  settings: () => import("../components/SettingsPage"),
};

/** Start fetching the route's own chunk now, beside the app chunk, instead
    of after the app has mounted and asked for it. A failure is the lazy
    component's to report when it renders. */
export function preloadRouteChunks(location: AppLocationState): void {
  const { route, computerId, projectId, sessionId, composingNew } = location;
  if (location.taskId && !sessionId) void loadTaskRecordPage().catch(() => undefined);
  if (route === "main" || route === "projects" || sessionId) {
    void loadThreadsView().catch(() => undefined);
    if (route === "projects" && projectId && !sessionId && !composingNew) {
      void loadProjectWorkspace().catch(() => undefined);
    }
    return;
  }
  const load = route === "backlog" && computerId ? loadComputerBacklog : ROUTE_CHUNKS[route];
  void load?.().catch(() => undefined);
}

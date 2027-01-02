"use client";

import { lazy, memo, useCallback } from "react";
import type { QueryStatus } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

import { RelayEmptyState } from "./RelayEmptyState";
import type { CurrentUser, DaemonNodeMonitorRecord, ProjectListItem, RelaySession, RelayTaskSummary, TasksResponse, UserAgent } from "../types";
import type { HomeItem } from "../lib/homeQueue";
import type { HomeSetupProgress } from "../lib/onboarding";
import type { Language, Theme } from "../lib/appStorage";
import type { ProjectCollectionStatus } from "../lib/projectPage";
import type { AdminSection, AppRoute, MobileView, SettingsSection } from "../lib/viewTypes";
import { loadComputerBacklog } from "../lib/routeChunks";

const HomePage = lazy(() => import("./home/HomePage").then((m) => ({ default: m.HomePage })));
const AdminPage = lazy(() => import("./AdminPage").then((m) => ({ default: m.AdminPage })));
const ChannelsPage = lazy(() => import("./ChannelsPage").then((m) => ({ default: m.ChannelsPage })));
const BacklogPage = lazy(() => loadComputerBacklog().then((module) => ({ default: module.BacklogPage })));
const ComputerWorkspaceNav = lazy(() => import("./ComputerWorkspaceNav").then(m => ({ default: m.ComputerWorkspaceNav })));
const TasksWorkspace = lazy(() => import("./TasksWorkspace").then((m) => ({ default: m.TasksWorkspace })));
const RoutinesPage = lazy(() => import("./RoutinesPage").then((m) => ({ default: m.RoutinesPage })));
const AgentsPage = lazy(() => import("./AgentsPage").then((m) => ({ default: m.AgentsPage })));
const WorkflowsPage = lazy(() => import("./WorkflowsPage").then((m) => ({ default: m.WorkflowsPage })));
const ComputerPage = lazy(() => import("./ComputerPage").then((m) => ({ default: m.ComputerPage })));
const SkillsPage = lazy(() => import("./SkillsPage").then((m) => ({ default: m.SkillsPage })));
const ConnectionsPage = lazy(() => import("./connections/ConnectionsPage").then((m) => ({ default: m.ConnectionsPage })));
const SettingsPage = lazy(() => import("./SettingsPage").then((m) => ({ default: m.SettingsPage })));

const WORK_ROUTE_SKIP_IDS: Record<Exclude<AppRoute, "main" | "projects">, string> = {
  home: "home-panel",
  backlog: "backlog-panel",
  routine: "routine-panel",
  agents: "agents-panel",
  workflows: "workflows-panel",
  computers: "computer-panel",
  connections: "connections-panel",
  skills: "skills-panel",
  settings: "settings-panel",
  channels: "channels-panel",
  admin: "admin-panel",
};

/** Whether the content area shows a work page (or not-found) rather than
    the threads surface. A task's own thread stays in the threads surface. */
export function showsWorkRoutePage(route: AppRoute, notFound: boolean, taskThread: boolean): boolean {
  if (notFound) return true;
  if (route === "main" || route === "projects") return false;
  return !(route === "backlog" && taskThread);
}

/** Where the shell's skip link lands for the current route. */
export function skipLinkTarget({ route, mobileView, notFound, taskThread, projectOverview, agentId }: {
  route: AppRoute;
  mobileView: MobileView;
  notFound: boolean;
  taskThread: boolean;
  projectOverview: boolean;
  agentId: string | null;
}): string {
  if (notFound) return "#route-not-found";
  if (taskThread) return "#chat-panel";
  if (route === "projects" && projectOverview) return "#project-detail-panel";
  if (route === "main" || route === "projects") return mobileView === "threads" ? "#thread-panel" : "#chat-panel";
  if (route === "agents" && agentId) return "#agent-detail-panel";
  return `#${WORK_ROUTE_SKIP_IDS[route]}`;
}

interface WorkRoutePageProps {
  route: AppRoute;
  computerId?: string | null;
  computerLabel?: string;
  computerReadOnly?: boolean;
  notFound: boolean;
  user: CurrentUser;
  projects: ProjectListItem[];
  projectsStatus: ProjectCollectionStatus;
  tasks: RelayTaskSummary[];
  sessions: RelaySession[];
  homeItems: HomeItem[];
  homeNeedsYou: number;
  homeTaskProjects?: TasksResponse["homeProjects"];
  homeStatus: ProjectCollectionStatus;
  /** Setup the person has not finished, or null once it is done or hidden. */
  homeSetupProgress: HomeSetupProgress | null;
  /** Opens the onboarding wizard (a fresh thread). */
  onOpenOnboarding: () => void;
  /** Opens the new chat/task page. */
  onNewThread: () => void;
  /** The owner key tasks and threads carry. */
  selectedUser: string;
  setUser: (user: CurrentUser) => void;
  visibleNodes: DaemonNodeMonitorRecord[];
  runtimeNodes: DaemonNodeMonitorRecord[];
  nodesStatus: QueryStatus;
  refetchNodes: () => Promise<unknown>;
  isRefreshing: boolean;
  onRefresh: () => Promise<void>;
  onOpenThread: (sessionId: string, replace?: boolean, parentTaskId?: string) => void;
  onGoHome: () => void;
  adminSection: AdminSection;
  onSelectAdminSection: (section: AdminSection) => void;
  recordTaskId: string | null;
  recordRunId: string | null;
  onOpenTaskRecord: (taskId: string | null) => void;
  onOpenRoutineRecord: (routineId: string | null, runId?: string | null) => void;
  workflowId: string | null;
  onSelectWorkflow: (workflowId: string | null) => void;
  skillId: string | null;
  onSelectSkill: (skillId: string | null) => void;
  detailAgent: UserAgent | null;
  onOpenAgent: (agentId: string | null) => void;
  settingsSection: SettingsSection;
  onSelectSettingsSection: (section: SettingsSection) => void;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  language: Language;
  onLanguageChange: (language: Language) => void;
}

/** Every signed-in page that is not the threads surface, plus not-found.
    Each page is its own lazy chunk; the caller provides the Suspense and
    error boundaries. Memoized: the shell re-renders on every streamed frame
    of a run, and none of these pages shows that run — so every prop the
    caller passes must keep its identity between frames. */
export const WorkRoutePage = memo(function WorkRoutePage(props: WorkRoutePageProps) {
  const { t } = useTranslation();
  const { route, user, onOpenThread, onOpenAgent } = props;
  const openTaskThread = useCallback(
    (sessionId: string, taskId?: string) => onOpenThread(sessionId, false, taskId),
    [onOpenThread],
  );
  const openAgent = useCallback((agent: UserAgent) => onOpenAgent(agent.id), [onOpenAgent]);
  const backToAgents = useCallback(() => onOpenAgent(null), [onOpenAgent]);
  if (props.notFound) {
    return (
      // Fills the content tracks (not the rail column it used to fall
      // into), is the skip link's target, and offers a way back — it was a
      // bare English line with nowhere to go.
      <div id="route-not-found" className="route-not-found" tabIndex={-1}>
        <RelayEmptyState
          fill
          titleId="route-not-found-title"
          headingLevel={1}
          title={t("route_not_found.title")}
          body={t("route_not_found.body")}
          actions={(
            <Button type="button" variant="outline" size="dense" onClick={props.onGoHome}>
              {t("route_not_found.home")}
            </Button>
          )}
        />
      </div>
    );
  }
  return route === "home" ? (
    <HomePage
      user={user}
      userId={props.selectedUser}
      setUser={props.setUser}
      items={props.homeItems}
      needsYou={props.homeNeedsYou}
      taskProjects={props.homeTaskProjects}
      dataStatus={props.homeStatus}
      setupProgress={props.homeSetupProgress}
      onOpenOnboarding={props.onOpenOnboarding}
      onNew={props.onNewThread}
      onRefresh={props.onRefresh}
      onOpenRoutineRecord={props.onOpenRoutineRecord}
      tasks={props.tasks}
      sessions={props.sessions}
      projects={props.projects}
      nodes={props.runtimeNodes}
      onOpenThread={onOpenThread}
      onOpenTaskRecord={props.onOpenTaskRecord}
    />
  ) : route === "admin" ? (
    <AdminPage
      currentUser={user}
      section={props.adminSection}
      onSelectSection={props.onSelectAdminSection}
    />
  ) : route === "channels" ? <ChannelsPage /> : route === "backlog" ? (
    props.computerId ? <div className="tasks-workspace computer-workspace computer-tasks">
      <ComputerWorkspaceNav readOnly={props.computerReadOnly} computerId={props.computerId} label={props.computerLabel ?? props.computerId} route={route} />
      <div className="tasks-workspace-content"><BacklogPage
        key={props.computerId} readOnly={props.computerReadOnly} computerId={props.computerId} projects={props.projects} sessions={props.sessions}
        nodes={props.runtimeNodes} currentUser={user}
        recordTaskId={props.recordTaskId} onOpenRecord={props.onOpenTaskRecord} onOpenThread={openTaskThread}
      /></div>
    </div> : <TasksWorkspace
      projects={props.projects} projectsStatus={props.projectsStatus}
      nodes={props.visibleNodes} currentUser={user} recordTaskId={props.recordTaskId}
      onOpenRecord={props.onOpenTaskRecord} onOpenThread={openTaskThread}
      isRefreshing={props.isRefreshing} onRefresh={props.onRefresh}
    />
  ) : route === "routine" ? (
    props.computerId ? <div className="tasks-workspace computer-workspace">
      <ComputerWorkspaceNav computerId={props.computerId} label={props.computerLabel ?? props.computerId} route={route} />
      <div className="tasks-workspace-content"><RoutinesPage
        key={props.computerId} readOnly={props.computerReadOnly} computerId={props.computerId} projects={props.projects} recordTaskId={props.recordTaskId} recordRunId={props.recordRunId}
        onOpenRecord={props.onOpenRoutineRecord} sessions={props.sessions} nodes={props.runtimeNodes} currentUser={user}
        onOpenThread={onOpenThread}
      /></div>
    </div> : <RoutinesPage
      projects={props.projects} nodes={props.visibleNodes} currentUser={user}
      recordTaskId={props.recordTaskId} recordRunId={props.recordRunId}
      onOpenRecord={props.onOpenRoutineRecord} onOpenThread={onOpenThread}
      isRefreshing={props.isRefreshing} onRefresh={props.onRefresh}
    />
  ) : route === "workflows" ? (
    <WorkflowsPage
      currentUser={user}
      nodes={props.runtimeNodes}
      workflowId={props.workflowId}
      onSelectWorkflow={props.onSelectWorkflow}
    />
  ) : route === "agents" ? (
    <AgentsPage
      currentUser={user}
      detailAgent={props.detailAgent}
      onOpenAgent={openAgent}
      onBackToAgents={backToAgents}
      onOpenThread={onOpenThread}
    />
  ) : route === "computers" ? (
    <ComputerPage nodes={props.runtimeNodes} nodesStatus={props.nodesStatus} onRetry={props.refetchNodes}
      currentUser={user} onOpenThread={onOpenThread} />
  ) : route === "connections" ? (
    <ConnectionsPage />
  ) : route === "skills" ? (
    <SkillsPage currentUser={user} skillId={props.skillId} onSelectSkill={props.onSelectSkill} />
  ) : route === "settings" ? (
    <SettingsPage
      user={user}
      onUserChange={props.setUser}
      section={props.settingsSection}
      onSelectSection={props.onSelectSettingsSection}
      theme={props.theme}
      onThemeChange={props.onThemeChange}
      language={props.language}
      onLanguageChange={props.onLanguageChange}
    />
  ) : null;
});

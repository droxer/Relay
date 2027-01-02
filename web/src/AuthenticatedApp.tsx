"use client";

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { logout, reconcileExecution, retryExecutionRecovery } from "./api";
import type { AgentName, AgentTeam, CollaborationStyle, CurrentUser, UserAgent, RelayArtifact, ThreadMessageInput } from "./types";
import type { PermissionAnswerInput } from "./lib/permissionRequests";
import type { ThreadPermissionMode } from "relay-core";
import { chatProviderName } from "./components/ChatSource";
import { ScreenErrorBoundary } from "./components/ScreenErrorBoundary";
import { WorkRoutePage, showsWorkRoutePage, skipLinkTarget } from "./components/WorkRoutePage";
import { useRelayData } from "./hooks/useRelayData";
import { taskRecordQueryOptions } from "./hooks/useTaskRecord";
import { useThreadTaskContext } from "./hooks/useThreadTaskContext";
import { useTaskRoute } from "./hooks/useLocationPathname";
import { useAnswerPermissionMutation, useThreadPermissionModeMutation, useCancelRunMutation, useRecordDecisionMutation, useRunLogicalAgentsMutation, useSubmitThreadMessageMutation, useRequestThreadRecoveryMutation } from "./hooks/mutations/useThreadMutations";
import { useMutationError } from "./hooks/useMutationError";
import { useAppRouter } from "./hooks/useAppRouter";
import { useSessionEvents } from "./hooks/useSessionEvents";
import { useThreadDetail } from "./hooks/useThreadDetail";
import { useSessionDetail } from "./hooks/useSessionDetail";
import { invalidateThreadTaskState } from "./hooks/taskStateQueries";
import { refreshSessionAfterWrite } from "./lib/sessionSnapshotQuery";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { OVERLAY_TAKEOVER_QUERY } from "./lib/breakpoints";
import { useLocalDaemonNodes } from "./hooks/useLocalDaemonNodes";
import { mergeThreadRuntimeNodes, mergeVisibleDaemonNodes } from "./lib/daemonNodes";
import { isUserAgentRoutable } from "./lib/agentDisplayNames";
import { legacySelectedUserKey, selectedUserKey } from "./lib/appStorage";
import { projectRoomAgentIds } from "./lib/taskAssignment";
import { canUseLocalControlPanel } from "./lib/controlPanel";
import { useThreadDispatch } from "./hooks/useThreadDispatch";
import { useRelayStore } from "./lib/store";
import { homeNeedsYouCount, homeQueue } from "./lib/homeQueue";
import { useMinuteClock } from "./hooks/useMinuteClock";
import { isoToday } from "./lib/routine";
import { useHandoffStore } from "./lib/handoffStore";
import { useComposerTargetStore } from "./lib/composerTargetStore";
import { useStableCallback as useStableEvent } from "./hooks/useStableCallback";
import { useClientMounted } from "./hooks/useClientMounted";
import { useActiveSession } from "./hooks/useActiveSession";
import { useThreadGoalMatches } from "./hooks/useThreadGoalMatches";
import { useThreadFolders } from "./hooks/useThreadFolders";
import { useThreadDirectory } from "./hooks/useThreadDirectory";
import { THREAD_PROJECT_FILTER_ALL, type ThreadProjectFilter } from "./lib/threadProjectFilter";
import { THREAD_KIND_FILTER_ALL, type ThreadKindFilter } from "./lib/threadKindFilter";
import { sessionTrailsSummary } from "./lib/sessionPollMerge";
import { useThreadComposerSelection } from "./hooks/useThreadComposerSelection";
import { useThreadTargets } from "./hooks/useThreadTargets";
import type { useUserPreferences } from "./hooks/useUserPreferences";
import { usePanelLayout } from "./hooks/usePanelLayout";
import { ListRailWidthContext } from "./components/ListRailResize";
import { useExecutionFiles } from "./hooks/useExecutionFiles";
import { useThreadSpace } from "./hooks/useThreadSpace";
import { useComposerRouting } from "./hooks/useComposerRouting";
import { useThreadEditing } from "./hooks/useThreadEditing";
import { useThreadNavigation } from "./hooks/useThreadNavigation";
import { useThreadTranscript } from "./hooks/useThreadTranscript";
import { myThreadSessions, pickActiveThreadSession, threadDirectoryMode } from "./lib/threads";
import { faviconState } from "./lib/faviconState";
import { useLiveFavicon } from "./hooks/useLiveFavicon";
import { shouldTailSessionEvents } from "./lib/sessionEventStream";
import { useAgentSetup, useUserAgents } from "./hooks/useUserAgents";
import { useTeams } from "./hooks/useTeams";
import { useRosterAvailabilityRefresh } from "./hooks/useRosterAvailabilityRefresh";
import { isAwaitingFeedbackDecision } from "./lib/workflow";
import { AppShell, RouteFallback } from "./components/AppShell";
import { computerId as stableComputerId, computerName } from "./lib/createAgent";
import { sessionComputer } from "./lib/workspaceScope";
import { useWorkspaceRoute } from "./hooks/useWorkspaceRoute";
import { loadThreadsView } from "./lib/routeChunks";
import { DefaultAgentsPrompt } from "./components/computer/DefaultAgentsPrompt";
import { useOnboarding } from "./hooks/useOnboarding";
import { SETUP_STEPS, homeSetupProgressOf } from "./lib/onboarding";
import type { ComposerDispatchOptions, ComposerHandle } from "./components/composer/Composer";
import { visibleThreadArtifacts } from "./lib/threadArtifacts";
import { resolveNewThreadComputer, selectableThreadComputers, threadOwnAgentId } from "./lib/threadRuntime";
import { hrefForRoute, navigateToAppPath } from "./lib/appRoute";
import { restoreComposerDraft, threadDraftKey } from "./hooks/useComposer";
import { taskCreateIntent } from "./lib/taskCreateIntent";
import { parseProjectPageTab, queryCollectionStatus, showThreadChrome } from "./lib/projectPage";
import { projectIndexOptions, projectRecordOptions, useProjectDirectoryEntry } from "./hooks/projectQueries";
import { usePrefetchProjectTasks } from "./hooks/useIssuesPage";
import { usePrefetchProjectDiscussions } from "./hooks/useProjectDiscussions";
import { RELAY_POLL_INTERVALS_MS } from "./lib/relayPolling";
import { useNotifications } from "./hooks/useNotifications";
import { computerManagementDestination, notificationHref, type NotificationTarget } from "./lib/notifications";
import { hrefForSettingsSection } from "./lib/appRoute";
import type { NotificationBellBinding } from "./components/notifications/NotificationBell";
import type { MobileView } from "./lib/viewTypes";

type UserPreferences = ReturnType<typeof useUserPreferences>;
const OnboardingPanel = lazy(() => import("./components/onboarding/OnboardingPanel").then(module => ({ default: module.OnboardingPanel })));
const ThreadsView = lazy(() => loadThreadsView().then((module) => ({ default: module.ThreadsView })));

interface AuthenticatedAppProps {
  user: CurrentUser;
  setUser: (user: CurrentUser | null) => void;
  /** Owned by the signed-in entry while it applies the Account's preferences. */
  preferences: UserPreferences;
}

// ── AuthenticatedApp ──────────────────────────────────────────────────────────

/** The signed-in shell and its workspace routes. */
export function AuthenticatedApp({ user, setUser, preferences }: AuthenticatedAppProps) {
  const queryClient = useQueryClient();
  const { t, i18n } = useTranslation();
  const { reportMutationError } = useMutationError();
  const answerPermissionMutation = useAnswerPermissionMutation();
  const threadPermissionModeMutation = useThreadPermissionModeMutation();
  const cancelRunMutation = useCancelRunMutation();
  const recordDecisionMutation = useRecordDecisionMutation();
  const runLogicalAgentsMutation = useRunLogicalAgentsMutation();
  const submitThreadMessageMutation = useSubmitThreadMessageMutation();
  const requestThreadRecoveryMutation = useRequestThreadRecoveryMutation();
  const selectedUser = useRelayStore((s) => s.selectedUser);
  const selectedSessionId = useRelayStore((s) => s.selectedSessionId);
  const tokens = useRelayStore((s) => s.tokens);
  const openSession = useRelayStore((s) => s.openSession);
  const startComposing = useRelayStore((s) => s.startComposing);
  const clearSelection = useRelayStore((s) => s.clearSelection);
  // True while the composer is staging a brand-new thread: suppresses the
  // fall-back to the most-recent session so the transcript shows the empty state
  // and the next send creates a fresh owner-scoped session.
  const composingNew = useRelayStore((s) => s.composingNew);
  const setComposingNew = useRelayStore((s) => s.setComposingNew);
  // Who the composer addresses. A team picked while staging a brand-new thread
  // is cleared the moment an existing thread opens or the pick is sent; a
  // project thread talks to the whole roster until one member is picked.
  const chosenExecutor = useComposerTargetStore((s) => s.activeAgent);
  const chosenAgentId = useComposerTargetStore((s) => s.activeLogicalAgentId);
  const pendingThreadTeamId = useComposerTargetStore((s) => s.pendingThreadTeamId);
  const projectRoomTarget = useComposerTargetStore((s) => s.projectRoomTarget);
  const newThreadNodeId = useComposerTargetStore((s) => s.newThreadNodeId);
  const setNewThreadNodeId = useComposerTargetStore((s) => s.setNewThreadNodeId);
  const pickAgent = useComposerTargetStore((s) => s.pickAgent);
  const pickTeam = useComposerTargetStore((s) => s.pickTeam);
  const pickRoom = useComposerTargetStore((s) => s.pickRoom);
  const rememberThreadPick = useComposerTargetStore((s) => s.rememberThreadPick);
  const clearPendingTeam = useComposerTargetStore((s) => s.clearPendingTeam);
  const [threadQuery, setThreadQuery] = useState("");
  const [threadProjectFilter, setThreadProjectFilter] = useState<ThreadProjectFilter>(THREAD_PROJECT_FILTER_ALL);
  const [threadKindFilter, setThreadKindFilter] = useState<ThreadKindFilter>(THREAD_KIND_FILTER_ALL);
  const mounted = useClientMounted();
  const panels = usePanelLayout(mounted);
  const composerRef = useRef<ComposerHandle>(null);
  const messageOperationIdsRef = useRef(new Map<string, string>());
  const recoveryOperationIdsRef = useRef(new Map<string, string>());

  const selectedUserToken = tokens[selectedUser];
  const { route: openingRoute, search: scopeSearch, visible: taskListVisible, projectId: taskProjectId, scope: taskScope } = useTaskRoute();
  const surface = openingRoute?.route;
  const workspaceDirectories = Boolean(openingRoute && !openingRoute.notFound
    && ["home", "main", "projects", "backlog", "routine"].includes(openingRoute.route));
  const projectRailVisible = surface === "projects" && !openingRoute?.notFound && !openingRoute?.sessionId && !composingNew;
  const projectTaskRecordId = openingRoute?.projectId && !openingRoute.sessionId && scopeSearch
    ? scopeSearch.get("task") ?? scopeSearch.get("run") ?? scopeSearch.get("automation")
    : null;
  const projectTab = scopeSearch?.get("task") ? "tasks" : parseProjectPageTab(scopeSearch?.get("tab") ?? null);
  const projectOverview = projectRailVisible && Boolean(openingRoute?.projectId);
  const workspaceRosters = workspaceDirectories && !projectRailVisible;
  const agentRosterVisible = workspaceRosters || surface === "agents"
    || (projectOverview && ["tasks", "automations", "members", "discussions"].includes(projectTab));
  const teamRosterVisible = workspaceRosters
    || (projectOverview && ["tasks", "automations", "members"].includes(projectTab));
  const setupOnly = openingRoute !== null && !agentRosterVisible;
  const { agents: logicalAgents, isSuccess: agentsReady, defaultAgentOffers } = useUserAgents(user.userId, true, agentRosterVisible);
  const { teams, isSuccess: teamsReady } = useTeams(user.userId, true, teamRosterVisible);
  const agentSetup = useAgentSetup(user.userId, setupOnly);
  const pageOwnsTasks = openingRoute?.route === "backlog" && !openingRoute.sessionId
    || taskScope === "automations" || taskScope === "board" && Boolean(taskProjectId);
  const routeRecordId = pageOwnsTasks ? openingRoute?.runId ?? openingRoute?.taskId ?? projectTaskRecordId : null;
  const routeRecord = useQuery({
    ...taskRecordQueryOptions(routeRecordId),
    enabled: Boolean(routeRecordId),
  });
  const workspaceVisible = !openingRoute
    || ["home", "main", "projects", "computers"].includes(openingRoute.route)
    || Boolean(openingRoute.sessionId);
  const {
    nodes,
    nodesReady,
    nodesStatus,
    refetchNodes,
    sessions,
    sessionsLoading,
    hasMoreSessions,
    loadingMoreSessions,
    moreSessionsFailed,
    loadMoreSessions,
    refreshSessions,
    tasks,
    homeTaskNeedsYou,
    homeTaskProjects,
    homeUntriaged,
    homeWaitingToStart,
    threadTaskContext,
    projectDashboard,
    projects,
    projectsStatus,
    homeStatus,
    tasksStatus,
    projectsError,
    isRefreshing,
    refresh,
  } = useRelayData(selectedUserToken, true,
    taskListVisible && !pageOwnsTasks,
    workspaceVisible,
    !taskListVisible || pageOwnsTasks,
    taskProjectId,
    taskScope,
    { pageOwned: pageOwnsTasks || !openingRoute || !scopeSearch, threadId: openingRoute?.sessionId ?? undefined, projectDirectory: workspaceDirectories && !projectRailVisible });
  const projectIndex = useQuery({
    ...projectIndexOptions(),
    enabled: projectRailVisible,
    refetchInterval: RELAY_POLL_INTERVALS_MS.projects,
  });
  const projectRows = projectRailVisible ? projectIndex.data ?? projects : projects;
  const projectRailStatus = projectRailVisible ? queryCollectionStatus(projectIndex) : projectsStatus;
  const selectedProjectRow = projectRailVisible ? projectRows.find(project => project.id === openingRoute?.projectId) : undefined;
  const needsProjectRecord = projectTab === "members" || projectTab === "settings";
  const projectTasksId = projectRailVisible && projectTab === "tasks" ? openingRoute?.projectId : undefined;
  usePrefetchProjectTasks(projectTasksId);
  const projectId = selectedProjectRow?.id ?? projectTasksId ?? "";
  const projectVersion = selectedProjectRow?.version ?? 0;
  const projectEntry = useProjectDirectoryEntry(
    projectId, selectedProjectRow?.version, Boolean(selectedProjectRow || projectTasksId) && !needsProjectRecord,
  );
  const selectedProjectRecord = useQuery({
    ...projectRecordOptions(projectId, projectVersion),
    enabled: Boolean(selectedProjectRow) && needsProjectRecord,
  });
  const selectedProjectQuery = needsProjectRecord ? selectedProjectRecord : projectEntry;
  const selectedProject = selectedProjectQuery.data?.project ?? projectEntry.data?.project
    ?? projects.find(project => project.id === projectId && project.version === selectedProjectRow?.version) ?? null;
  usePrefetchProjectDiscussions(
    projectRailVisible && projectTab === "discussions" && !selectedProject ? openingRoute?.projectId : undefined,
    scopeSearch?.get("q")?.trim() ?? "",
  );
  useRosterAvailabilityRefresh(nodes, nodesReady);
  const localNodes = useLocalDaemonNodes(
    user.role === "admin" && canUseLocalControlPanel()
      && workspaceVisible && openingRoute?.route !== "computers",
  );
  const visibleNodes = useMemo(() => mergeVisibleDaemonNodes(nodes, localNodes), [nodes, localNodes]);
  const runtimeNodes = useMemo(
    () => mergeThreadRuntimeNodes(nodes, localNodes),
    [localNodes, nodes],
  );
  // The logged-in user's threads are the
  // sessions they own. The backend already owner-scopes /api/v1/threads, so this is
  // just the non-archived sessions sorted most-recent first.
  const threadFolders = useThreadFolders(sessions,
    hasMoreSessions && (surface === "main" || (surface === "projects" && !projectRailVisible)),
    threadKindFilter, threadQuery);
  const myThreads = useMemo(
    () => myThreadSessions(threadFolders.sessions, selectedUser),
    [threadFolders.sessions, selectedUser],
  );
  const homeToday = isoToday(new Date(useMinuteClock()));
  // Home's queue, computed once: Home renders it and the rail badges it.
  const homeItems = useMemo(
    () => homeQueue({
      tasks: taskScope === "home" || homeTaskNeedsYou === undefined ? tasks : [],
      untriaged: homeUntriaged,
      waitingToStart: homeWaitingToStart,
      sessions,
      nodes: runtimeNodes,
      userId: selectedUser,
      today: homeToday,
      snoozes: user.homeSnoozes,
    }),
    [homeToday, homeTaskNeedsYou, homeUntriaged, homeWaitingToStart, runtimeNodes, selectedUser, sessions, tasks, taskScope, user.homeSnoozes],
  );
  const homeNeedsYou = homeTaskNeedsYou === undefined
    ? homeNeedsYouCount(homeItems)
    : homeTaskNeedsYou + homeItems.filter(item => item.tier === "paused").length;
  const onboarding = useOnboarding({
    user,
    setUser,
    nodes: runtimeNodes,
    agents: setupOnly ? agentSetup.agents ?? logicalAgents : logicalAgents,
    threads: myThreads,
  });
  const { activeSessionId } = useActiveSession(selectedUser, myThreads);
  const requestedSessionId = openingRoute?.sessionId ?? undefined;
  const openingComputerId = openingRoute?.computerId ?? null;
  const openingProjectId = openingRoute?.projectId ?? null;
  const directorySession = useMemo(
    () => pickActiveThreadSession({
      threads: requestedSessionId ? myThreads : myThreads.filter(session => openingComputerId
        ? !session.projectId && sessionComputer(session, runtimeNodes) === openingComputerId
        : openingProjectId ? session.projectId === openingProjectId : true),
      listOnly: openingRoute?.route === "main" && !requestedSessionId,
      selectedSessionId,
      activeSessionId,
      composingNew,
      requestedSessionId,
    }),
    [activeSessionId, composingNew, myThreads, selectedSessionId, requestedSessionId, openingRoute?.route, openingComputerId, openingProjectId, runtimeNodes],
  );
  const activeSession = useThreadDetail(requestedSessionId, directorySession);
  const threadTasksCurrent = useThreadTaskContext(activeSession, threadTaskContext, tasks);
  const space = useThreadSpace(activeSession?.id);
  const targetComputerId = openingRoute?.computerId ?? projects.find(project => project.id === openingRoute?.projectId)?.computerId;
  const threadTargetNodes = useMemo(() => targetComputerId ? runtimeNodes.filter(node => stableComputerId(node) === targetComputerId) : runtimeNodes,
    [runtimeNodes, targetComputerId]);
  const {
    assignableComputers,
    threadComputers,
    initializingThread,
    selectedThreadNodeId,
    activeRuntimeNode,
    selectedThreadComputer,
    selectableLogicalAgents,
    composerTeams,
    threadParticipants,
  } = useThreadTargets({
    activeSession,
    composingNew,
    logicalAgents,
    newThreadNodeId,
    runtimeNodes: threadTargetNodes,
    selectedUser,
    teams,
  });

  const visibleArtifacts = useMemo(() => visibleThreadArtifacts(activeSession), [activeSession]);

  useEffect(() => {
    if (!initializingThread || openingProjectId) return;
    setNewThreadNodeId((previous) => resolveNewThreadComputer(previous, threadComputers, assignableComputers));
  }, [assignableComputers, initializingThread, openingProjectId, setNewThreadNodeId, threadComputers]);

  const composerTeamIds = useMemo(() => composerTeams.map((team) => team.id), [composerTeams]);
  const projectLeadDiscussion = Boolean(activeSession && (
    activeSession.projectLeadDiscussion || projects.some(project => project.managerThreadId === activeSession.id)
  ));
  const threadAgent = useMemo(() => {
    const id = threadOwnAgentId(activeSession);
    const agent = id ? logicalAgents.find((candidate) => candidate.id === id) : undefined;
    return agent ? { id: agent.id, executorKind: agent.executorKind } : null;
  }, [activeSession, logicalAgents]);
  useThreadComposerSelection({
    sessionId: activeSession?.id,
    composingNew,
    targetsReady: agentsReady && teamsReady && nodesReady,
    teamIds: composerTeamIds,
    threadAgent,
    threadDetailsReady: !sessionTrailsSummary(activeSession),
    projectLeadDiscussion,
  });

  const applySessionFromHash = useCallback((sessionId: string) => {
    // useThreadComposerSelection restores the pick when the session changes.
    // Repeating it here would erase the thread's automatic agent default.
    openSession(sessionId);
  }, [openSession]);

  const setComposingNewFromPath = useCallback((next: boolean) => {
    if (next) {
      if (!useRelayStore.getState().composingNew) startComposing();
    } else {
      setComposingNew(false);
    }
  }, [setComposingNew, startComposing]);

  const {
    route,
    mobileView,
    routedSessionId,
    projectId: routedProjectId,
    computerId: routedComputerId,
    agentId,
    recordTaskId,
    recordRunId,
    workflowId,
    skillId,
    settingsSection,
    adminSection,
    notFound,
    navigateToRoute,
    navigateToMobileView,
    hrefForSideNavRoute,
    syncThreadUrl,
    navigateToAgent,
    navigateToTaskRecord,
    navigateToRoutineRecord,
    navigateToSettings,
    navigateToAdminSection,
    navigateToWorkflow,
    navigateToSkill,
    navigateToProject,
    navigateToLogin,
  } = useAppRouter({
    composingNew,
    activeSessionId,
    selectedSessionId,
    activeSession,
    onApplySessionFromPath: applySessionFromHash,
    onSetComposingNewFromPath: setComposingNewFromPath,
  });
  const workspacePending = useWorkspaceRoute({
    location: openingRoute, tasks: routeRecord.data ? [routeRecord.data] : tasks,
    sessions: myThreads, nodes: runtimeNodes,
    ready: (routeRecordId ? routeRecord.isSuccess : pageOwnsTasks || tasksStatus === "ready") && !sessionsLoading && nodesReady,
    failed: homeStatus === "error" || routeRecord.isError,
  });
  const workspaceNode = runtimeNodes.find(node => stableComputerId(node) === routedComputerId);
  const workspaceNodes = useMemo(() => routedComputerId ? runtimeNodes.filter(node => stableComputerId(node) === routedComputerId) : visibleNodes,
    [routedComputerId, runtimeNodes, visibleNodes]);
  /* The inbox. A computer notice opens wherever that computer is managed:
     the person's own Computers page for a machine they hold, the control panel
     for shared hardware an admin is told about. */
  const ownNodeIds = useMemo(
    () => new Set(nodes.filter((node) => node.userId === user.userId).map((node) => node.id)),
    [nodes, user.userId],
  );
  const computerDestination = useCallback(
    (nodeId: string) => computerManagementDestination(nodeId, { isAdmin: user.role === "admin", ownNodeIds }),
    [ownNodeIds, user.role],
  );
  const openTaskRecord = useStableEvent(({ taskId, routineId }: { taskId: string; routineId?: string }) => {
    if (routineId) navigateToRoutineRecord(routineId, taskId);
    else navigateToTaskRecord(taskId);
  });
  const openNotice = useStableEvent(({ target }: { target: NotificationTarget }) => {
    if (target.kind === "task") {
      if (target.routineId) navigateToRoutineRecord(target.routineId, target.taskId);
      else navigateToTaskRecord(target.taskId);
      return;
    }
    if (target.kind === "thread") {
      // A paused run's prompt sits in its thread's transcript; open it there.
      void navigateToAppPath(notificationHref(target));
      return;
    }
    if (computerDestination(target.nodeId) === "admin") navigateToAdminSection("computers");
    else navigateToRoute("computers");
  });
  const notificationController = useNotifications({
    // Session-cookie authenticated, so every signed-in account has an inbox —
    // a bootstrap admin without a User files notices under its account.
    enabled: true,
    onOpen: openNotice,
  });
  const notificationBell = useMemo<NotificationBellBinding>(() => ({
    controller: notificationController,
    hrefFor: (target) => notificationHref(target, target.kind === "computer" ? computerDestination(target.nodeId) : undefined),
    settingsHref: hrefForSettingsSection("notifications"),
    onOpenSettings: () => navigateToSettings("notifications"),
  }), [computerDestination, navigateToSettings, notificationController]);
  const activeProject = useMemo(() => {
    const id = routedProjectId ?? activeSession?.projectId;
    return id ? selectedProject?.id === id ? selectedProject : projects.find((project) => project.id === id) ?? null : null;
  }, [activeSession?.projectId, projects, routedProjectId, selectedProject]);
  const projectRoom = useMemo(
    () => (activeProject
      ? {
          agentIds: projectLeadDiscussion
            ? activeProject.members.filter(member => member.enabled && member.agentId === activeProject.botAgentId).map(member => member.agentId)
            : projectRoomAgentIds(activeProject, activeSession),
          crewAgentIds: activeProject.members.filter((member) => member.enabled).map((member) => member.agentId),
          botAgentId: activeProject.botAgentId,
          projectLead: projectLeadDiscussion,
          botName: activeProject.botName,
        }
      : null),
    [activeProject, activeSession, projectLeadDiscussion],
  );
  // The thread names a project whose record has not loaded yet: until it does
  // the composer would read the thread as an ordinary (team) thread and draw
  // that thread's controls, then swap them for the project room's.
  const projectContextPending = Boolean(routedProjectId || activeSession?.projectId) && !activeProject && projectsStatus === "loading";
  const dispatchDisabled = Boolean(
    (requestedSessionId && !activeSession)
    || (routedProjectId && !activeProject)
    || (activeProject && (activeProject.archivedAt || !activeProject.enabled)),
  );
  const {
    effectiveSelectableLogicalAgents,
    composerLogicalAgents,
    activeLogicalAgentId,
    threadMentionCandidates,
    requiresRuntimeSelection,
    roundTeamId,
  } = useComposerRouting({
    activeSession,
    activeProject,
    teams,
    logicalAgents,
    selectableLogicalAgents,
    initializingThread,
    chosenExecutor,
    chosenAgentId,
    pendingThreadTeamId,
    projectRoomTarget,
  });
  const showProjectOverview = route === "projects"
    && Boolean(routedProjectId)
    && !routedSessionId
    && !composingNew;
  const showProjectDirectoryEmpty = route === "projects"
    && !routedProjectId
    && !routedSessionId
    && !composingNew;
  const isTaskThread = route === "backlog" && Boolean(recordTaskId && routedSessionId);
  const requestedFileTask = isTaskThread ? recordTaskId : scopeSearch?.get("fileTask");
  const fileTask = requestedFileTask && activeSession ? tasks.find(task =>
    task.id === requestedFileTask && !task.deletedAt && task.linkedSessionIds.includes(activeSession.id)) : undefined;
  const executionFiles = useExecutionFiles(fileTask?.id, visibleArtifacts);
  const threadFileCount = executionFiles.listed.length;
  const isTasksWorkspace = route === "backlog" && !isTaskThread;
  const detailAgent = useMemo(
    () => logicalAgents.find((agent) => agent.id === agentId) ?? null,
    [agentId, logicalAgents],
  );

  // Whether the content area is a thread surface — the threads view, a
  // project room, or a task's thread. `pickActiveThreadSession` falls back to
  // the newest thread, so without this gate a run in that thread would stream
  // frames, and re-render everything here, under the Issues or Admin page.
  const threadSurfaceVisible = !showsWorkRoutePage(route, notFound, isTaskThread);
  // A phone shows the thread list OR the conversation, never both, so on the
  // list the fallback thread has no transcript on screen to keep fresh.
  const isPhone = useMediaQuery(OVERLAY_TAKEOVER_QUERY);
  const transcriptVisible = threadSurfaceVisible && Boolean(requestedSessionId) && !(isPhone && mobileView === "threads");

  // Full detail and the live SSE tail have a per-Thread cache entry; the
  // directory retains only its projection. Hydrate only the visible Thread.
  const threadDetail = useSessionDetail(requestedSessionId, transcriptVisible, user.id);
  useSessionEvents(activeSession?.id, transcriptVisible && threadDetail.ready && shouldTailSessionEvents(activeSession?.status));

  const fallbackNode = nodes.find(node => node.userId === selectedUser && tokens[node.id]);
  const selectedToken = fallbackNode ? tokens[fallbackNode.id] : selectedUserToken;
  const {
    activeRunOwner,
    activeRun,
    pendingUserMessage,
    threadRunning,
    displayMessages,
    transcript,
  } = useThreadTranscript(activeSession, visibleNodes, transcriptVisible, t);

  const activeThreadLabel = showProjectOverview && activeProject
    ? activeProject.name
    : activeSession
      ? [chatProviderName(activeSession.chatProvider, i18n.language), activeSession.title?.trim() || activeSession.taskGoal].filter(Boolean).join(" · ")
      : t("thread.new_thread");

  const skipLinkHref = skipLinkTarget({
    route,
    mobileView,
    notFound,
    taskThread: isTaskThread,
    projectOverview: showProjectOverview,
    agentId,
  });

  const awaitingDecision = useMemo(() => isAwaitingFeedbackDecision(activeSession), [activeSession]);

  const threadChromeVisible = showThreadChrome(isTasksWorkspace || showProjectOverview || showProjectDirectoryEmpty);
  const spaceVisible = threadChromeVisible
    && (route === "main" || route === "projects" || isTaskThread)
    && space.open
    && Boolean(activeSession);

  const directoryMode = threadDirectoryMode(route, routedSessionId, composingNew);
  const beyondPreview = useThreadGoalMatches(myThreads, threadQuery);
  const { directoryProjects, directoryThreads, threadItems, projectFilterOptions, projectFilter } = useThreadDirectory({
    route: directoryMode === "threads" ? "main" : route,
    myThreads,
    projects: projectRows,
    routedProjectId,
    threadQuery,
    beyondPreview,
    threadProjectFilter,
    threadKindFilter,
    tasks,
    preferTaskActivity: homeTaskNeedsYou !== undefined,
    visibleNodes,
    runtimeNodes,
    logicalAgents,
  });
  // The tab's mark lights the half that is acting: blue while an agent
  // works, orange when a thread needs you, dark at rest.
  const tabState = useMemo(() => faviconState(threadItems, tasks), [threadItems, tasks]);
  useLiveFavicon(tabState);

  useEffect(() => {
    if (selectedUser) {
      localStorage.setItem(selectedUserKey, selectedUser);
      localStorage.removeItem(legacySelectedUserKey);
    } else {
      localStorage.removeItem(selectedUserKey);
    }
  }, [selectedUser]);
  // Keep the handoff target routable as the thread's roster changes.
  useEffect(() => {
    if (effectiveSelectableLogicalAgents.length === 0) return;
    const { agentId, setAgentId } = useHandoffStore.getState();
    if (effectiveSelectableLogicalAgents.some((agent) => agent.id === agentId && isUserAgentRoutable(agent))) return;
    setAgentId(effectiveSelectableLogicalAgents.find(isUserAgentRoutable)?.id ?? "");
  }, [effectiveSelectableLogicalAgents]);
  useEffect(() => {
    if (route === "admin" && user.role !== "admin") {
      navigateToRoute("main");
    }
  }, [navigateToRoute, route, user.role]);
  const { openThread, startNewThread, canChooseDraftProject, changeDraftProject, selectProject } = useThreadNavigation({
    route,
    projects,
    projectsReady: projectsStatus === "ready",
    myThreads,
    tasks,
    tasksStatus,
    activeSession,
    composingNew,
    routedSessionId: requestedSessionId ?? routedSessionId,
    routedProjectId,
    recordTaskId,
    threadComputers,
    assignableComputers,
    composerRef,
    pinTranscriptToBottom: transcript.pinToBottom,
    showThreadList: () => space.setThreadListHidden(false),
    syncThreadUrl,
    navigateToProject,
  });

  const recoverySourceComputer = activeSession ? sessionComputer(activeSession, runtimeNodes) : null;
  const replacementComputers = useMemo(() => recoverySourceComputer ? selectableThreadComputers(runtimeNodes, selectedUser)
    .filter(node => stableComputerId(node) !== recoverySourceComputer)
    .map(node => ({ id: node.id, label: computerName(node) })) : [], [recoverySourceComputer, runtimeNodes, selectedUser]);
  const draftReplacement = useStableEvent((nodeId: string) => {
    if (!activeSession || !replacementComputers.some(node => node.id === nodeId)) return;
    const source = new URL(hrefForRoute("main", activeSession.id), window.location.origin).href;
    const goal = activeSession.taskGoal?.trim().slice(0, 4000);
    const draft = `${t("recovery.replacement_message", { source })}${goal ? `\n\n${goal.split("\n").map(line => `> ${line}`).join("\n")}` : ""}`;
    restoreComposerDraft(threadDraftKey(user, null), draft);
    startNewThread(null);
    setNewThreadNodeId(nodeId);
  });

  // The rail chip and the palette's "Get started" both land here: a fresh
  // thread is the empty transcript the wizard lives in, and a dismissed
  // wizard is brought back first.
  const openOnboarding = useStableEvent(() => {
    if (!onboarding.progress.visible) onboarding.reopen();
    startNewThread();
  });
  const onboardingPanel = onboarding.progress.visible && route === "main" && !requestedSessionId && user.userId ? (
    <Suspense fallback={null}>
      <OnboardingPanel
        controls={onboarding}
        userId={user.userId}
        onUseStarter={(text, target) => {
          if (target) {
            setNewThreadNodeId(target.nodeId);
            pickAgent(target.agent);
          }
          composerRef.current?.setText(text);
          composerRef.current?.focus();
        }}
        onOpenRoute={navigateToRoute}
        onOpenComputers={() => navigateToRoute("computers")}
        onChanged={() => void refresh()}
      />
    </Suspense>
  ) : null;

  const { renameThread, deleteThread, deleteDiscussions } = useThreadEditing({
    ownerId: user.id,
    threads: myThreads,
    // A Project overview can have a fallback Thread but no open transcript.
    activeSessionId: requestedSessionId,
    token: selectedToken,
    onActiveThreadDeleted: () => {
      clearSelection();
      navigateToRoute("main");
    },
    t,
  });

  const {
    sendMessage,
    messageRetry,
    draftProjectLocked,
    cancelActiveRun,
    sendDecision,
    retryAgentMessage,
    resumeAgentMessage,
    sendHandoff,
  } = useThreadDispatch({
    activeSession, activeProject, activeRun, activeRunOwner, activeRuntimeNode,
    projectLeadDiscussion,
    threadRunning, requiresRuntimeSelection, projectDispatchDisabled: dispatchDisabled,
    effectiveSelectableLogicalAgents,
    composerLogicalAgents,
    threadMentionCandidates, composerTeams,
    selectedUser, draftComputerId: openingComputerId, draftProjectId: routedProjectId, requestedThreadId: requestedSessionId,
    fallbackNode, selectedThreadNodeId, runtimeNodes, selectedToken, tokens,
    composerRef, transcript,
    messageOperationIdsRef, recoveryOperationIdsRef,
    submitThreadMessageMutation, runLogicalAgentsMutation, requestThreadRecoveryMutation,
    recordDecisionMutation, cancelRunMutation,
    syncThreadUrl, navigateToRoute,
    reportMutationError, t,
  });

  const handleComposerSend = useStableEvent((style?: CollaborationStyle, intent?: ThreadMessageInput["intent"], options?: ComposerDispatchOptions) => sendMessage(style, intent, options));
  const handleCancelRun = useStableEvent(() => { void cancelActiveRun(); });
  const handleAnswerPermission = useStableEvent(async (requestId: string, answer: PermissionAnswerInput) => {
    if (!activeSession) return;
    try {
      await answerPermissionMutation.mutateAsync({ sessionId: activeSession.id, requestId, answer });
    } catch {
      // mutation onError surfaces a toast.
    }
  });
  const handlePermissionModeChange = useStableEvent((mode: ThreadPermissionMode) => {
    if (activeSession) threadPermissionModeMutation.mutate({ sessionId: activeSession.id, mode });
  });
  const handleRetryAgent = useStableEvent((agent: AgentName, agentId?: string) => { void retryAgentMessage(agent, agentId); });
  const handleResumeAgent = useStableEvent((agent: AgentName, agentId?: string) => { void resumeAgentMessage(agent, agentId); });
  const handleOpenThreadSpace = useStableEvent((artifact?: RelayArtifact) => space.openSpace(artifact?.id ?? null));
  const handleOpenRunFiles = useStableEvent((runId: string) => space.openSpace(null, runId));
  // A pick in a started thread is remembered for it, so reopening the thread
  // keeps the last choice rather than resetting to the whole team.
  const rememberPick = () => {
    if (!requiresRuntimeSelection && activeSession) rememberThreadPick(activeSession.id);
  };
  const handleProjectRoomPicked = useStableEvent(() => {
    pickRoom();
    rememberPick();
  });
  // Picking one member narrows a project round to them and drops a staged team.
  const handleLogicalAgentPicked = useStableEvent((agent: UserAgent) => {
    pickAgent(agent);
    rememberPick();
  });
  // Re-picking a team thread's own team is picking its room, not naming it.
  const handleTeamPicked = useStableEvent((team: AgentTeam) => {
    if (!requiresRuntimeSelection && team.id === activeSession?.teamId) {
      clearPendingTeam();
      pickRoom();
    } else {
      pickTeam(team.id);
    }
    rememberPick();
  });

  const handleLogout = useStableEvent(async () => {
    preferences.invalidate(null);
    try {
      await logout();
    } catch {
      // ignore
    }
    setUser(null);
    navigateToLogin(true);
  });
  // Identity-stable handlers and values for the shell's memoized leaves and
  // the memoized work page: a new function per render would make every
  // streamed frame re-render the nav, the palette, and whichever page is open.
  const onLogout = useStableEvent(() => { void handleLogout(); });
  const onMobileViewChange = useStableEvent((view: MobileView) => {
    if (view === "threads" && showProjectOverview) navigateToProject(null);
    else navigateToMobileView(view);
  });
  const onNewTask = useStableEvent(() => {
    taskCreateIntent()?.queue();
    // The queued intent is picked up by the tasks board, which is no
    // longer the project's default tab — ask for it by name.
    if (showProjectOverview && routedProjectId) void navigateToAppPath(`/projects/${encodeURIComponent(routedProjectId)}?tab=tasks`);
    else if (route !== "backlog") navigateToRoute("backlog");
  });
  const onRefresh = useStableEvent(() => refresh());
  // useThreadNavigation hands back plain closures; the memoized work page
  // needs one identity for the life of the shell.
  const onOpenThread = useStableEvent(openThread);
  const onNewThread = useStableEvent(() => startNewThread());
  const onGoHome = useStableEvent(() => navigateToRoute("home"));
  // Rebuilt only when what Home shows changes, so the memoized route page
  // keeps its props across streamed frames.
  const setupNext = homeSetupProgressOf(onboarding.progress);
  const setupStep = setupNext?.step;
  const setupDone = setupNext?.done ?? 0;
  const homeSetupProgress = useMemo(
    () => (setupStep ? { step: setupStep, done: setupDone, total: SETUP_STEPS.length } : null),
    [setupDone, setupStep],
  );
  const onboardingBadge = useMemo(
    () => (onboarding.progress.visible ? { done: onboarding.progress.completedCount, total: SETUP_STEPS.length } : null),
    [onboarding.progress.completedCount, onboarding.progress.visible],
  );
  const listRail = useMemo(() => ({
    width: panels.threadListWidth,
    onResize: panels.resizeThreadList,
    onResizeActive: panels.setThreadListResizing,
  }), [panels.threadListWidth, panels.resizeThreadList, panels.setThreadListResizing]);

  return (
    <ListRailWidthContext.Provider value={listRail}>
    <AppShell
      route={route}
      threadOpen={Boolean(routedSessionId) || composingNew}
      taskWorkspace={isTasksWorkspace}
      taskThread={isTaskThread}
      notFound={notFound}
      onNavigateRoute={navigateToRoute}
      hrefForRoute={hrefForSideNavRoute}
      mobileView={mobileView}
      onMobileViewChange={onMobileViewChange}
      sidenavExpanded={panels.sidenavExpanded}
      setSidenavExpanded={panels.setSidenavExpanded}
      sidenavWidth={panels.sidenavWidth}
      sidenavResizing={panels.sidenavResizing}
      onSidenavResize={panels.resizeSidenav}
      onSidenavResizeActive={panels.setSidenavResizing}
      skipLinkHref={skipLinkHref}
      activeThreadLabel={activeThreadLabel}
      threadSpaceOpen={spaceVisible}
      threadSpaceWidth={panels.spaceWidth}
      threadSpaceResizing={panels.spaceResizing}
      threadListHidden={isTaskThread || space.threadListHidden}
      threadListWidth={panels.threadListWidth}
      threadListResizing={panels.threadListResizing}
      mobileChatChrome={threadChromeVisible ? {
        artifactCount: threadFileCount,
        inProject: Boolean(activeSession?.projectId),
        spaceOpen: spaceVisible,
        spaceDisabled: !activeSession,
        onToggleSpace: space.toggleSpace,
      } : null}
      user={user}
      onLogout={onLogout}
      onNewThread={startNewThread}
      onboarding={onboardingBadge}
      homeNeedsYou={homeNeedsYou}
      onOpenOnboarding={openOnboarding}
      notifications={notificationBell}
      onNewTask={onNewTask}
      theme={preferences.theme}
      onThemeChange={preferences.setTheme}
    >
      <ScreenErrorBoundary resetKey={`${route}:${routedSessionId}:${routedProjectId}:${agentId}:${recordTaskId}:${recordRunId}:${workflowId}`}>
      <Suspense fallback={<RouteFallback />}>
        {workspacePending ? <RouteFallback /> : showsWorkRoutePage(route, notFound, isTaskThread) ? (
          <WorkRoutePage
            route={route}
            computerId={routedComputerId}
            computerReadOnly={!workspaceNode || workspaceNode.userId !== user.userId || Boolean(workspaceNode.retiredAt)}
            computerLabel={workspaceNode ? computerName(workspaceNode) : routedComputerId ?? undefined}
            notFound={notFound}
            user={user}
            projects={projects}
            projectsStatus={projectsStatus}
            tasks={tasks}
            sessions={sessions}
            homeItems={homeItems}
            homeNeedsYou={homeNeedsYou}
            homeTaskProjects={homeTaskProjects}
            homeStatus={homeStatus}
            homeSetupProgress={homeSetupProgress}
            onOpenOnboarding={openOnboarding}
            onNewThread={onNewThread}
            selectedUser={selectedUser}
            setUser={setUser}
            visibleNodes={workspaceNodes}
            runtimeNodes={runtimeNodes}
            nodesStatus={nodesStatus}
            refetchNodes={refetchNodes}
            isRefreshing={isRefreshing}
            onRefresh={onRefresh}
            onOpenThread={onOpenThread}
            onGoHome={onGoHome}
            adminSection={adminSection}
            onSelectAdminSection={navigateToAdminSection}
            recordTaskId={recordTaskId}
            recordRunId={recordRunId}
            onOpenTaskRecord={navigateToTaskRecord}
            onOpenRoutineRecord={navigateToRoutineRecord}
            workflowId={workflowId}
            onSelectWorkflow={navigateToWorkflow}
            skillId={skillId}
            onSelectSkill={navigateToSkill}
            detailAgent={detailAgent}
            onOpenAgent={navigateToAgent}
            settingsSection={settingsSection}
            onSelectSettingsSection={navigateToSettings}
            theme={preferences.theme}
            onThemeChange={preferences.setTheme}
            language={preferences.language}
            onLanguageChange={preferences.setLanguage}
          />
        ) : (
          <ThreadsView
            onOpenTaskRecord={openTaskRecord}
            taskThread={isTaskThread}
            executionFiles={executionFiles}
            listOnScreen={mobileView === "threads"}
            directoryMode={directoryMode}
            tasks={tasks}
            projectDashboard={projectDashboard}
            currentUser={user}
            onboardingPanel={onboardingPanel}
            onboardingNeedsAgent={!onboarding.progress.done.agent}
            filteredThreads={directoryThreads}
            projects={projects}
            projectRows={directoryMode === "projects" ? directoryProjects : projects}
            selectedProjectId={directoryMode === "projects" ? routedProjectId : null}
            selectedProject={selectedProject}
            selectedProjectStatus={selectedProjectRow ? queryCollectionStatus(selectedProjectQuery) : projectRailStatus}
            selectedProjectError={selectedProjectQuery.error?.message}
            onRetrySelectedProject={() => selectedProjectRow ? void selectedProjectQuery.refetch() : void refresh()}
            projectsStatus={projectRailStatus}
            projectsError={projectRailVisible ? projectIndex.error?.message ?? "" : projectsError}
            onRetryProjects={() => void refresh()}
            showProjectOverview={showProjectOverview}
            showProjectDirectoryEmpty={showProjectDirectoryEmpty}
            threadQuery={threadQuery}
            setThreadQuery={setThreadQuery}
            threadProjectFilter={projectFilter}
            threadProjectOptions={projectFilterOptions}
            onThreadProjectFilterChange={setThreadProjectFilter}
            threadKindFilter={threadKindFilter}
            onThreadKindFilterChange={setThreadKindFilter}
            activeSession={activeSession}
            taskContextCurrent={tasksStatus === "ready" && threadTasksCurrent}
            transcriptVisible={transcriptVisible}
            threadDetailsReady={threadDetail.ready}
            threadLoadError={threadDetail.error}
            onRetryThread={threadDetail.retry}
            pendingUserMessage={pendingUserMessage}
            displayMessages={displayMessages}
            awaitingDecision={awaitingDecision}
            transcriptRef={transcript.ref}
            composerRef={composerRef}
            onTranscriptScroll={transcript.onScroll}
            transcriptScrolledUp={transcript.scrolledUp}
            transcriptFollowingLatest={transcript.followingLatest}
            onJumpToBottom={transcript.pinToBottom}
            readingPosition={transcript.readingPosition}
            onSelectThread={openThread}
            onSelectProject={selectProject}
            onNewThread={startNewThread}
            replacementComputers={replacementComputers}
            onDraftReplacement={draftReplacement}
            onRenameThread={(session) => void renameThread(session)}
            onCloseThread={(id, title) => void deleteThread(id, title)}
            onDeleteDiscussions={deleteDiscussions}
            agentsReady={agentsReady}
            logicalAgents={logicalAgents}
            threadBot={activeProject && activeProject.id === activeSession?.projectId ? activeProject.botAgent : null}
            selectableLogicalAgents={effectiveSelectableLogicalAgents}
            composerLogicalAgents={composerLogicalAgents}
            activeLogicalAgentId={activeLogicalAgentId}
            onLogicalAgentPicked={handleLogicalAgentPicked}
            composerTeams={composerTeams}
            activeTeamId={roundTeamId}
            onTeamPicked={handleTeamPicked}
            artifactCount={threadFileCount}
            visibleArtifacts={visibleArtifacts}
            spaceOpen={spaceVisible}
            spaceArtifactId={space.artifactId}
            spaceFileRunId={space.fileRunId}
            spaceWidth={panels.spaceWidth}
            threadListHidden={isTaskThread || space.threadListHidden}
            threadListWidth={panels.threadListWidth}
            onThreadListResize={panels.resizeThreadList}
            onThreadListResizeActive={panels.setThreadListResizing}
            onOpenArtifacts={handleOpenThreadSpace}
            onOpenRunFiles={handleOpenRunFiles}
            onClearSpaceFileRun={space.clearFileRun}
            onToggleSpace={space.toggleSpace}
            onCloseSpace={space.closeSpace}
            onSelectSpaceArtifact={space.selectArtifact}
            onSpaceResize={panels.resizeSpace}
            onSpaceResizeActive={panels.setSpaceResizing}
            onToggleThreadList={() => space.setThreadListHidden(!space.threadListHidden)}
            onBackToThreads={() => navigateToMobileView("threads")}
            selectedUser={selectedUser}
            initializingThread={requiresRuntimeSelection}
            threadsLoading={(sessionsLoading || Boolean(requestedSessionId && !activeSession)) && !composingNew}
            threadPaging={{
              folders: threadFolders.controls,
              hasMore: hasMoreSessions,
              loading: loadingMoreSessions,
              failed: moreSessionsFailed,
              loadMore: loadMoreSessions,
              refresh: refreshSessions,
            }}
            projectLoading={projectContextPending}
            projectName={activeProject?.name}
            draftProject={canChooseDraftProject ? {
              projectId: routedProjectId,
              projects,
              locked: draftProjectLocked,
              onChange: changeDraftProject,
            } : undefined}
            projectRoom={projectRoom}
            projectRoomSelected={projectRoomTarget}
            onProjectRoomPicked={handleProjectRoomPicked}
            projectReadOnly={dispatchDisabled}
            runtimeNodes={threadComputers}
            runtimeNodeId={selectedThreadNodeId}
            selectedRuntimeNode={selectedThreadComputer}
            activeRuntimeNode={activeRuntimeNode}
            mentionCandidates={threadMentionCandidates}
            threadParticipants={threadParticipants}
            onRuntimeNodeChange={setNewThreadNodeId}
            sendDecision={sendDecision}
            sendHandoff={sendHandoff}
            onAnswerPermission={handleAnswerPermission}
            onPermissionModeChange={handlePermissionModeChange}
            permissionModePending={threadPermissionModeMutation.isPending && threadPermissionModeMutation.variables?.sessionId === activeSession?.id}
            inheritedPermissionMode={threadTaskContext && threadTaskContext.threadId === activeSession?.id
              ? threadTaskContext.permissionMode : undefined}
            onSend={handleComposerSend}
            messageRetry={messageRetry}
            onCancelRun={handleCancelRun}
            onRetryAgent={handleRetryAgent}
            onResumeAgent={handleResumeAgent}
            onRetryExecutionRecovery={async () => {
              if (!activeSession) return;
              await retryExecutionRecovery(activeSession.id, selectedToken);
              invalidateThreadTaskState(queryClient, activeSession);
              void refreshSessionAfterWrite(queryClient, activeSession.id).catch(() => undefined);
              await refresh();
            }}
            onReportExecutionGone={async () => {
              if (!activeSession) return;
              await reconcileExecution(activeSession.id, selectedToken);
              invalidateThreadTaskState(queryClient, activeSession);
              void refreshSessionAfterWrite(queryClient, activeSession.id).catch(() => undefined);
              await refresh();
            }}
            running={threadRunning}
          />
        )}
      </Suspense>
      </ScreenErrorBoundary>
      {/* A connecting computer asks, once, whether to create a default agent
          per ready runtime it brought. */}
      {user.userId ? <DefaultAgentsPrompt userId={user.userId} rosterOffers={setupOnly ? agentSetup.offers : defaultAgentOffers} /> : null}
    </AppShell>
    </ListRailWidthContext.Provider>
  );
}

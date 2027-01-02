"use client";

import "../styles/features/chat-panel.css";
import "../styles/features/project-identity.css";
import { delegationMessageIds, goalMessageIds, goalProgress, goalStatusBadge } from "../lib/goalMode";
import { conversationFor, discussionStage } from "../lib/discussion";
import { ConversationEnd, DiscussionProgress, DeliberationResult } from "./DeliberationResult";

import "../styles/features/thread.css";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, RefObject, SetStateAction } from "react";
import { discardTaskChanges } from "../lib/taskReviewReply";
import type { useExecutionFiles } from "../hooks/useExecutionFiles";
import { useTranslation } from "react-i18next";
import {
  ActionRoute,
  ActionScrollBottom,
  ICON,
} from "./icons";
import { useProjectTaskReferences } from "../hooks/useProjectTaskReferences";
import { ProjectTaskReferences } from "./markdown/context";
import { useBotTaskProgress } from "../hooks/useBotTaskProgress";
import { RelayMark } from "./RelayMark";
import type { AgentName, AgentTeam, CurrentUser, DaemonNodeMonitorRecord, UserAgent, ProjectListItem, ProjectRailItem, ProjectDashboardSummary, RelayArtifact, RelaySession, RelayTaskListItem } from "../types";
import type { PermissionAnswerInput } from "../lib/permissionRequests";
import type { ThreadPermissionMode } from "relay-core";
import {
  buildExecutorDisplayNameMap,
  buildLogicalAgentImageMap,
  buildLogicalAgentNameMap,
  labelForAgentRun,
} from "../lib/agentDisplayNames";
import { threadAgentName } from "../lib/threadBand";
import { useTranscriptWindow } from "../hooks/useTranscriptWindow";
import type { ReadingPosition } from "../hooks/useTranscriptPin";
import { useOlderTranscript } from "../hooks/useOlderTranscript";
import { threadDraftKey } from "../hooks/useComposer";
import type { ThreadMessageRetry } from "../hooks/usePendingThreadMessage";
import { useThreadQueue } from "../hooks/useThreadQueue";
import { useQueueClock } from "../hooks/useQueueClock";
import { MessageQueue } from "./composer/MessageQueue";
import type { ThreadItem } from "./ThreadRow";
import { parseMentions, PROJECT_BOT_ADDRESS, replaceAddressRun, type MentionCandidate } from "../lib/mentions";
import { ThreadListPanel, type ThreadListPaging } from "./ThreadListPanel";
import type { ThreadProjectFilter, ThreadProjectOption } from "../lib/threadProjectFilter";
import type { ThreadKindFilter } from "../lib/threadKindFilter";
import { executionRecoveryGuide } from "../lib/executionRecovery";
import { queuedRun } from "../lib/queuedRun";
import { AwaitingInputPrompt } from "./AwaitingInputPrompt";
import { useNextStepAdoption } from "../hooks/useNextStepAdoption";
import { awaitingInput } from "../lib/awaitingInput";
import { threadNextSteps } from "../lib/nextSteps";
import { deriveRunFollowUp, type StepFollowUp } from "../lib/stepFollowUp";
import { ThreadHeader } from "./ThreadHeader";
import { TranscriptEmpty } from "./TranscriptEmpty";
import { useTaskThreadLifecycle, type OpenTaskRecord } from "../hooks/useTaskThreadLifecycle";
import { useTaskStatusActions } from "../hooks/useTaskStatusActions";
import { taskNeedsAction } from "../lib/taskThreadLifecycle";
import { directDelegations, placeDelegations } from "../lib/directDelegations";
import { handoffSource, isGroupedContinuation, needsRunPlanHistory, phaseDividerLabel, turnSeparatorKind, type DerivedMessage } from "../lib/projectMessages";
import { parseAutomationOpening } from "../lib/automationOpening";
import { threadOriginIndex } from "../lib/threads";
import { threadPanelLayout } from "../lib/threadPanel";
import { resolveProjectOverviewState, type ProjectCollectionStatus } from "../lib/projectPage";
import { HandoffStatus } from "./HandoffStatus";
import { recordOwnerAgentId } from "../lib/handoffRecord";
import { deriveHandoffStatus, placeHandoffStatus } from "../lib/handoffStatus";
import { TeamHandoffCue } from "./TeamHandoffCue";
import { workflowNeedsOwner, workflowContinuation } from "../lib/workflowRuns";
import { activeWorkflowRun } from "../lib/workflowRuns";
import { styleForRun, turnSlot } from "../lib/collaborationStyle";
import { CollaborationStatus } from "./CollaborationStatus";
import { RunStartingCue } from "./RunStartingCue";
import { ProjectSetupCue } from "./ProjectSetupCue";
import { ManagerProposalList, useThreadManagerProposals } from "./ProjectManagerProposals";
import { placeThreadProposals } from "../lib/managerProposals";
import { DecisionBar } from "./composer/DecisionBar";
import { PermissionPrompts } from "./composer/PermissionPrompts";
import { openPermissionRequests } from "../lib/permissionRequests";
import { useSupersededQuestionStore } from "../lib/supersededQuestionStore";
import type { ComposerHandle } from "./composer/Composer";
import type { ProjectRoomOption } from "./composer/AgentSelect";
import type { DraftProjectSelection } from "./composer/ThreadProjectSelect";
import { subagentRuns } from "../lib/collaborationTree";
import { buildSpaceItems, threadHasMultipleProducers } from "../lib/threadSpace";
import { latestThreadArtifacts } from "../lib/threadArtifacts";
import { indexThreadFileLinks } from "../lib/threadFileLinks";

import {
  loadComposer,
  loadConversationPanel,
  loadLandingModeTabs,
  loadMessageBlock,
  loadProjectWorkspace,
  loadQueuedRunCard,
  loadQuickTaskComposer,
} from "../lib/routeChunks";
import { RelayEmptyState } from "./RelayEmptyState";
import { DetailSkeleton } from "./DetailSkeleton";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import type { LandingMode } from "./composer/LandingModeTabs";
import type { QuickTaskComposerHandle } from "./composer/QuickTaskComposer";

const ThreadWorkflowSlip = lazy(() => import("./composer/WorkflowSlip").then(m => ({ default: m.ThreadWorkflowSlip })));
const ProjectDrawer = lazy(() => import("./ProjectDrawer").then(m => ({ default: m.ProjectDrawer })));
const DirectDelegationCard = lazy(() => import("./DirectDelegationCard").then(m => ({ default: m.DirectDelegationCard })));
const QueuedRunCard = lazy(() => loadQueuedRunCard().then(m => ({ default: m.QueuedRunCard })));
const ExecutionRecoveryPanel = lazy(() => import("./ExecutionRecoveryPanel").then(m => ({ default: m.ExecutionRecoveryPanel })));
const NextSteps = lazy(() => import("./NextSteps").then(m => ({ default: m.NextSteps })));
const BotTaskProgress = lazy(() => import("./BotTaskProgress").then(m => ({ default: m.BotTaskProgress })));
const MessageBlock = lazy(() => loadMessageBlock().then(m => ({ default: m.MessageBlock })));
const ConversationPanel = lazy(loadConversationPanel);
const Composer = lazy(() => loadComposer().then(m => ({ default: m.Composer })));
const LandingModeTabs = lazy(() => loadLandingModeTabs().then(m => ({ default: m.LandingModeTabs })));
const QuickTaskComposer = lazy(() => loadQuickTaskComposer().then(m => ({ default: m.QuickTaskComposer })));
const ThreadMeta = lazy(() => import("./ThreadMeta").then(m => ({ default: m.ThreadMeta })));
const TaskStatusTimeline = lazy(() => import("./TaskStatusTimeline").then(m => ({ default: m.TaskStatusTimeline })));
const TaskActionBar = lazy(() => import("./TaskActionBar").then(m => ({ default: m.TaskActionBar })));
const WorkflowProgress = lazy(() => import("./workflow/WorkflowProgress").then(m => ({ default: m.WorkflowProgress })));
const TaskReviewPanel = lazy(() => import("./task-record/TaskReviewPanel").then(m => ({ default: m.TaskReviewPanel })));
const ThreadSpacePanel = lazy(() => import("./space/ThreadSpacePanel").then(m => ({ default: m.ThreadSpacePanel })));
const ProjectWorkspacePage = lazy(() => loadProjectWorkspace().then((module) => ({ default: module.ProjectWorkspacePage })));

/** The project pane while its record, or the page's own code, is on the way. */
function ProjectLoadingState() {
  const { t } = useTranslation();
  return (
    <section
      id="project-detail-panel"
      className="workspace-page project-workspace-page"
      aria-label={t("project.loading")}
      aria-busy="true"
      tabIndex={-1}
    >
      <DetailSkeleton variant="project" label={t("project.loading")} />
    </section>
  );
}

type ThreadsViewProps = {
  workspaceNavigation?: ReactNode;
  taskThread?: boolean;
  executionFiles?: ReturnType<typeof useExecutionFiles>;
  /** On a phone, the list pane is the one showing (mobile view "threads"). */
  listOnScreen: boolean;
  directoryMode: "threads" | "projects";
  /** The shell's task list — the project board reads its lanes from it
   *  rather than opening a second observer on the same query. */
  tasks: RelayTaskListItem[];
  projectDashboard?: ProjectDashboardSummary;
  taskContextCurrent?: boolean;
  currentUser: CurrentUser;
  /** The onboarding wizard, shown instead of the empty transcript while the
   *  person is still setting up. */
  onboardingPanel?: ReactNode;
  onboardingNeedsAgent?: boolean;
  filteredThreads: ThreadItem[];
  projects: ProjectListItem[];
  projectRows: ProjectRailItem[];
  selectedProjectId: string | null;
  selectedProject: ProjectListItem | null;
  selectedProjectStatus: ProjectCollectionStatus;
  selectedProjectError?: string;
  onRetrySelectedProject: () => void;
  projectsStatus: ProjectCollectionStatus;
  projectsError: string;
  onRetryProjects: () => void;
  showProjectOverview: boolean;
  showProjectDirectoryEmpty: boolean;
  threadQuery: string;
  setThreadQuery: Dispatch<SetStateAction<string>>;
  threadProjectFilter: ThreadProjectFilter;
  threadProjectOptions: readonly ThreadProjectOption[];
  onThreadProjectFilterChange: (filter: ThreadProjectFilter) => void;
  threadKindFilter: ThreadKindFilter;
  onThreadKindFilterChange: (filter: ThreadKindFilter) => void;
  activeSession: RelaySession | undefined;
  transcriptVisible?: boolean;
  threadDetailsReady?: boolean;
  pendingUserMessage: { id: string; text: string } | null;
  displayMessages: DerivedMessage[];
  awaitingDecision: boolean;
  transcriptRef: (node: HTMLDivElement | null) => void;
  composerRef: RefObject<ComposerHandle | null>;
  onTranscriptScroll: () => void;
  transcriptScrolledUp?: boolean;
  transcriptFollowingLatest?: boolean;
  onJumpToBottom?: () => void;
  /** Holds the reader's place while turns are inserted above it. */
  readingPosition: ReadingPosition;
  onSelectThread: (sessionId: string, replace?: boolean, parentTaskId?: string) => void;
  onSelectProject: (projectId: string | null) => void;
  onNewThread: (projectId?: string | null) => void;
  replacementComputers?: { id: string; label: string }[];
  onDraftReplacement?: (nodeId: string) => void;
  onRenameThread: (session: RelaySession) => void;
  onCloseThread: (sessionId: string, title?: string) => void;
  onDeleteDiscussions: (ids: readonly string[]) => Promise<readonly string[]>;
  agentsReady: boolean;
  logicalAgents: UserAgent[];
  threadBot?: UserAgent | null;
  /** Who recovery (rerun / handoff) may reach — a team thread's own roster. */
  selectableLogicalAgents: UserAgent[];
  /** Who a new round may reach — every agent on the thread's computer. */
  composerLogicalAgents: UserAgent[];
  activeLogicalAgentId: string | null;
  onLogicalAgentPicked: (agent: UserAgent) => void;
  composerTeams: AgentTeam[];
  activeTeamId: string | null;
  onTeamPicked: (team: AgentTeam) => void;
  artifactCount: number;
  visibleArtifacts: RelayArtifact[];
  spaceOpen: boolean;
  spaceArtifactId: string | null;
  spaceFileRunId: string | null;
  spaceWidth: number;
  threadListHidden: boolean;
  threadListWidth: number;
  onThreadListResize: (width: number, commit: boolean) => void;
  onThreadListResizeActive: (active: boolean) => void;
  onOpenArtifacts: (artifact?: RelayArtifact) => void;
  onOpenRunFiles: (runId: string) => void;
  onClearSpaceFileRun: () => void;
  onToggleSpace: () => void;
  onCloseSpace: () => void;
  onSelectSpaceArtifact: (artifactId: string | null) => void;
  onSpaceResize: (width: number, commit: boolean) => void;
  onSpaceResizeActive: (active: boolean) => void;
  onToggleThreadList: () => void;
  onBackToThreads: () => void;
  selectedUser: string;
  initializingThread: boolean;
  /** The thread list has not arrived, so no thread is known to be missing:
   *  the page holds its docked shape rather than drawing the new-thread
   *  landing it would only snap out of. */
  threadsLoading?: boolean;
  threadLoadError?: string | null;
  onRetryThread?: () => void;
  /** Older pages of the thread list, loaded as the rail reaches its end. */
  threadPaging?: ThreadListPaging;
  /** The thread's project has not loaded, so its composer cannot yet say
   *  whether it addresses the project room or a team. */
  projectLoading?: boolean;
  projectName?: string;
  draftProject?: DraftProjectSelection;
  /** The project's roster offered as one composer target. */
  projectRoom?: ProjectRoomOption | null;
  projectRoomSelected?: boolean;
  onProjectRoomPicked?: () => void;
  projectReadOnly?: boolean;
  runtimeNodes: DaemonNodeMonitorRecord[];
  runtimeNodeId: string | null;
  selectedRuntimeNode: DaemonNodeMonitorRecord | null;
  activeRuntimeNode: DaemonNodeMonitorRecord | null;
  /** Agents `@` may name in this thread. */
  mentionCandidates: MentionCandidate[];
  /** Agents in the thread's room, resolved for the header strip. */
  threadParticipants: UserAgent[];
  onRuntimeNodeChange: (nodeId: string) => void;
  sendDecision: (kind: "approve" | "reject" | "rerun" | "mark_done") => Promise<boolean>;
  sendHandoff: () => Promise<void>;
  /** Answer a live run's runtime permission prompt. */
  onAnswerPermission: (requestId: string, answer: PermissionAnswerInput) => Promise<void>;
  onPermissionModeChange?: (mode: ThreadPermissionMode) => void;
  permissionModePending?: boolean;
  inheritedPermissionMode?: ThreadPermissionMode;
  onSend: (style?: import("../types").CollaborationStyle, intent?: import("../types").ThreadMessageInput["intent"], options?: import("./composer/Composer").ComposerDispatchOptions) => void | Promise<boolean | void>;
  messageRetry?: ThreadMessageRetry | null;
  onCancelRun: () => void;
  onRetryAgent: (agent: AgentName, agentId?: string) => void;
  onResumeAgent: (agent: AgentName, agentId?: string) => void;
  onRetryExecutionRecovery?: () => Promise<void>;
  onReportExecutionGone?: () => Promise<void>;
  /** Opens the record of the task a thread works on. */
  onOpenTaskRecord: OpenTaskRecord;
  running: boolean;
};

export function ThreadsView({
  workspaceNavigation,
  taskThread = false,
  executionFiles,
  listOnScreen,
  directoryMode,
  tasks,
  projectDashboard,
  taskContextCurrent = true,
  currentUser,
  onboardingPanel,
  onboardingNeedsAgent,
  filteredThreads,
  projects,
  projectRows,
  selectedProjectId,
  selectedProject,
  selectedProjectStatus,
  selectedProjectError,
  onRetrySelectedProject,
  projectsStatus,
  projectsError,
  onRetryProjects,
  showProjectOverview,
  showProjectDirectoryEmpty,
  threadQuery,
  setThreadQuery,
  threadProjectFilter,
  threadProjectOptions,
  onThreadProjectFilterChange,
  threadKindFilter,
  onThreadKindFilterChange,
  activeSession,
  transcriptVisible = true,
  threadDetailsReady = true,
  pendingUserMessage,
  displayMessages,
  awaitingDecision,
  transcriptRef,
  composerRef,
  onTranscriptScroll,
  transcriptScrolledUp = false,
  transcriptFollowingLatest = true,
  onJumpToBottom,
  readingPosition,
  onSelectThread,
  onSelectProject,
  onNewThread,
  replacementComputers,
  onDraftReplacement,
  onRenameThread,
  onCloseThread,
  onDeleteDiscussions,
  agentsReady,
  logicalAgents,
  threadBot,
  selectableLogicalAgents,
  composerLogicalAgents,
  activeLogicalAgentId,
  onLogicalAgentPicked,
  composerTeams,
  activeTeamId,
  onTeamPicked,
  artifactCount,
  visibleArtifacts,
  spaceOpen,
  spaceArtifactId,
  spaceFileRunId,
  spaceWidth,
  threadListHidden,
  threadListWidth,
  onThreadListResize,
  onThreadListResizeActive,
  onOpenArtifacts,
  onOpenRunFiles,
  onClearSpaceFileRun,
  onToggleSpace,
  onCloseSpace,
  onSelectSpaceArtifact,
  onSpaceResize,
  onSpaceResizeActive,
  onToggleThreadList,
  onBackToThreads,
  selectedUser,
  initializingThread,
  threadsLoading = false,
  threadLoadError = null,
  onRetryThread,
  threadPaging,
  projectLoading = false,
  projectName,
  draftProject,
  projectRoom,
  projectRoomSelected,
  onProjectRoomPicked,
  projectReadOnly,
  runtimeNodes,
  runtimeNodeId,
  selectedRuntimeNode,
  activeRuntimeNode,
  mentionCandidates,
  threadParticipants,
  onRuntimeNodeChange,
  sendDecision,
  sendHandoff,
  onAnswerPermission,
  onPermissionModeChange,
  permissionModePending,
  inheritedPermissionMode,
  onSend,
  messageRetry,
  onCancelRun,
  onRetryAgent,
  onResumeAgent,
  onRetryExecutionRecovery,
  onReportExecutionGone,
  onOpenTaskRecord,
  running,
}: ThreadsViewProps) {
  const { t } = useTranslation();
  const runSlots = useMemo(() => new Map((activeSession?.agentRuns ?? []).map((run) => [
    run.id, turnSlot(run, styleForRun(run, activeSession?.collaborationRounds)),
  ])), [activeSession?.agentRuns, activeSession?.collaborationRounds]);
  const runsById = useMemo(() => new Map((activeSession?.agentRuns ?? []).map((run) => [run.id, run])), [activeSession?.agentRuns]);
  const latestRound = activeSession?.collaborationRounds?.at(-1);
  const conversation = conversationFor(activeSession);
  const liveChat = Boolean(running && conversation && latestRound?.roundId === activeSession?.activeRoundId);
  const discussionAssignments = useMemo(() => new Map((activeSession?.collaborationRounds ?? [])
    .filter(round => round.deliberation)
    .flatMap(round => round.assignments.map(item => [item.assignmentId,
      round.deliberation?.conversational ? "chat" : round.deliberation?.mode !== "open" ? "independent" : discussionStage(item),
    ] as const))),
  [activeSession?.collaborationRounds]);
  const fallbackRuns = useMemo(() => new Set((activeSession?.collaborationRounds ?? [])
    .filter((round) => round.styleFallbackFrom)
    .map((round) => activeSession?.agentRuns.find((run) => run.assignmentId === round.assignments[0]?.assignmentId)?.id)),
  [activeSession?.agentRuns, activeSession?.collaborationRounds]);
  const delegations = useMemo(() => directDelegations(activeSession), [activeSession]);
  const transfersByAssignment = useMemo(() => {
    const transfers = new Map<string, { kind: "delegate" | "return" | "recovery" | "handoff"; from: string; to: string } | null>();
    const completed = new Set([...runsById.values()].filter(run => run.status === "completed").map(run => run.assignmentId));
    for (const { delegation, handoffContext, source, workGraph } of activeSession?.collaborationRounds ?? []) {
      if (!delegation && !handoffContext && workGraph?.items) {
        workGraph.items.forEach((item, index) => {
          const prior = workGraph.items[index - 1];
          // An independent step has no sender, even when another Agent spoke immediately before it.
          transfers.set(item.assignmentId, null);
          if (prior && completed.has(prior.assignmentId) && item.dependsOnWorkItemIds?.includes(prior.workItemId)
            && prior.ownerAgentId !== item.ownerAgentId) {
            transfers.set(item.assignmentId, { kind: "handoff", from: prior.ownerAgentId, to: item.ownerAgentId });
          }
        });
      }
      if (delegation) {
        const { requestedByAgentId: from, targetAgentId: to } = delegation;
        transfers.set(delegation.childAssignmentId, { kind: "delegate", from, to });
        transfers.set(delegation.resumeAssignmentId, { kind: "return", from: to, to: from });
      }
      if (handoffContext?.targetAgentId) {
        const from = handoffContext.sourceAgentId ?? runsById.get(handoffContext.sourceRunId ?? "")?.logicalAgentId;
        if (from) transfers.set(handoffContext.assignmentId, {
          kind: source === "runtime_failure_handoff" ? "recovery" : "handoff", from, to: handoffContext.targetAgentId,
        });
      }
    }
    return transfers;
  }, [activeSession?.collaborationRounds, runsById]);
  // An automation run's first turn draws as the automation's card. A fired
  // run says so in its goal's trigger block; a scheduled one carries none, so
  // the task list is what marks the thread as a routine occurrence.
  const activeSessionId = activeSession?.id;
  const activeTaskGoal = activeSession?.taskGoal;
  const automationOpening = useMemo(() => {
    if (!activeSessionId || activeTaskGoal === undefined) return null;
    const scheduled = threadOriginIndex(tasks).get(activeSessionId)?.kind === "routine";
    return parseAutomationOpening(activeTaskGoal, { scheduled });
  }, [activeSessionId, activeTaskGoal, tasks]);
  // The thread's task: its status in the header, and each status change it
  // went through listed in the side panel — never between the turns.
  const lifecycle = useTaskThreadLifecycle({
    tasks,
    session: activeSession,
    currentUserId: currentUser.userId,
    onOpenTaskRecord,
  });
  const taskStatusActions = useTaskStatusActions(lifecycle.task?.id);
  const [projectDrawerOpen, setProjectDrawerOpen] = useState(false);
  const {
    load: loadEarlier, eventStart, history: olderTranscript, pending: earlierPending, failed: earlierFailed, canLoadAutomatically, hasCachedPage,
  } = useOlderTranscript(transcriptVisible ? activeSessionId : undefined, activeSession?.eventStart ?? 0);
  const hasEarlierMessages = eventStart > 0;
  // One reply can fill the event window, leaving the opening prompt on the
  // previous page. Restore it before offering manual history navigation.
  const missingPrompt = hasEarlierMessages && (activeSession?.agentRuns.length ?? 0) <= 1
    && !displayMessages.some(message => message.kind === "user" && !message.live && message.id !== pendingUserMessage?.id);
  // Recover an earlier plan within the same page budget as the opening prompt.
  const restoringOpening = hasEarlierMessages && canLoadAutomatically && !earlierFailed
    && (displayMessages.length === 0 || missingPrompt
      || (running && activeSession && needsRunPlanHistory(activeSession, displayMessages, olderTranscript)));
  const showEarlierMessages = hasEarlierMessages && !restoringOpening && !hasCachedPage;
  const { start: transcriptStart, sentinelRef, reveal } = useTranscriptWindow(
    activeSessionId, displayMessages.length, eventStart, Boolean(activeSession?.events.length), readingPosition, transcriptFollowingLatest,
    transcriptVisible && showEarlierMessages && !earlierFailed ? loadEarlier : undefined,
  );
  function openPlanMessage(id: string) {
    const index = displayMessages.findIndex(message => message.id === id);
    if (index < 0) return;
    const focus = () => {
      const reply = document.getElementById(`agent-reply-${id}`);
      if (!reply) return;
      reply.focus({ preventScroll: true });
      reply.scrollIntoView({ block: "start", inline: "nearest" });
      onTranscriptScroll();
    };
    if (index >= transcriptStart) return focus();
    reveal(index);
    requestAnimationFrame(focus);
  }
  const agentDisplayNames = useMemo(() => buildExecutorDisplayNameMap(logicalAgents), [logicalAgents]);
  // A private bot identifies its own runs only. Keep it out of the account
  // roster and the fallback labels shared by runs using the same runtime.
  const threadAgents = useMemo(
    () => threadBot ? [...logicalAgents, threadBot] : logicalAgents,
    [logicalAgents, threadBot],
  );
  const logicalAgentNames = useMemo(() => buildLogicalAgentNameMap(threadAgents), [threadAgents]);
  const mentionableAgentIds = useMemo(
    () => new Set(mentionCandidates.filter((candidate) => candidate.eligible).map((candidate) => candidate.id)),
    [mentionCandidates],
  );
  const handleMentionAgent = useCallback((displayName: string) => {
    const composer = composerRef.current;
    if (!composer) return;
    const current = composer.getText();
    const parsed = parseMentions(current, mentionCandidates);
    const next = parsed.mentions.length > 0
      ? replaceAddressRun(current, parsed.mentions, displayName)
      : `@${displayName} ${current.replace(/^[ \t]+/, "")}`;
    composer.setText(next);
    composer.focus();
  }, [composerRef, mentionCandidates]);
  const prefillReply = useCallback((text: string) => {
    const composer = composerRef.current;
    if (!composer) return;
    const draft = composer.getText();
    composer.setText(draft.trim() && draft !== text ? `${draft}\n${text}` : text);
    composer.focus();
  }, [composerRef]);
  const handleSendNextStep = useCallback(async (step: string) => {
    return await composerRef.current?.send(step, { asTyped: true }) ?? false;
  }, [composerRef]);
  const workflowRun = activeWorkflowRun(activeSession);
  const workflowActive = workflowRun && workflowRun.status !== "completed" && workflowRun.status !== "cancelled";
  // Only the run's owner can decide; anyone else sees the progress, not the slip.
  const workflowOwnerWait = workflowNeedsOwner(workflowRun)
    && Boolean(currentUser.userId) && activeSession?.ownerUserId === currentUser.userId
    ? workflowRun : undefined;
  const continuationActive = workflowRun?.status === "ready" && workflowContinuation(workflowRun)?.active
    && activeSession?.ownerUserId === currentUser.userId;
  const workflowPermissionPromptOpen = openPermissionRequests(activeSession).length > 0;
  const [selectedWorkflowActionStep, setSelectedWorkflowActionStep] = useState<{ runId: string; stepId: string } | undefined>();
  const [workflowSlipFocusKey, setWorkflowSlipFocusKey] = useState(0);
  const handleOpenWorkflowActionStep = useCallback((stepId: string) => {
    if (!workflowRun) return;
    setSelectedWorkflowActionStep({ runId: workflowRun.workflowRunId, stepId });
    setWorkflowSlipFocusKey((current) => current + 1);
  }, [workflowRun]);
  const handleSelectWorkflowActionStep = useCallback((stepId: string) => {
    if (!workflowRun) return;
    setSelectedWorkflowActionStep({ runId: workflowRun.workflowRunId, stepId });
  }, [workflowRun]);
  const logicalAgentImages = useMemo(() => buildLogicalAgentImageMap(threadAgents), [threadAgents]);
  const activeLogicalAgent = useMemo(
    () => threadAgents.find((agent) => agent.id === activeLogicalAgentId && !agent.deletedAt),
    [activeLogicalAgentId, threadAgents],
  );
  const activeAgentDisplayName = activeLogicalAgent?.displayName ?? "";
  const runningAgents = running ? activeSession?.agentRuns.filter(run => run.status === "running") : undefined;
  const workingAgentId = runningAgents?.length === 1 ? runningAgents[0]?.logicalAgentId : undefined;
  const showOnboarding = Boolean(onboardingPanel && !activeSession && !pendingUserMessage);
  // Keep the composer docked while the initial transcript loads.
  const { landing, transcriptPending } = threadPanelLayout({
    threadsLoading,
    activeSession,
    hasPendingMessage: Boolean(pendingUserMessage),
    hasOnboardingPanel: showOnboarding,
  });
  const showLandingTabs = landing && !projectReadOnly;
  const [landingMode, setLandingMode] = useState<LandingMode>("chat");
  const [taskTabOpened, setTaskTabOpened] = useState(false);
  const [taskFocusRequestKey, setTaskFocusRequestKey] = useState(0);
  const quickTaskRef = useRef<QuickTaskComposerHandle | null>(null);
  const effectiveLandingMode: LandingMode = showLandingTabs ? landingMode : "chat";
  const prefetchQuickTaskComposer = useCallback(() => {
    void loadQuickTaskComposer().catch(() => undefined);
  }, []);
  const handleLandingModeChange = useCallback((next: LandingMode) => {
    setLandingMode(next);
    if (next === "task") setTaskTabOpened(true);
  }, []);
  const handleLandingModePointerActivate = useCallback((next: LandingMode) => {
    if (next === "task") {
      setTaskTabOpened(true);
      setTaskFocusRequestKey((current) => current + 1);
      requestAnimationFrame(() => quickTaskRef.current?.focusTitle());
    } else {
      requestAnimationFrame(() => composerRef.current?.focus());
    }
  }, [composerRef]);
  const initialThreadLoadError = transcriptPending ? threadLoadError : null;
  const needsFirstMessages = transcriptVisible && !transcriptPending && !earlierPending
    && (restoringOpening || (transcriptStart === 0 && hasCachedPage));
  useEffect(() => {
    if (needsFirstMessages) void loadEarlier(readingPosition.hold, true);
  }, [needsFirstMessages, eventStart, loadEarlier, readingPosition.hold]);
  // A thread parked on its human: the composer carries the question, and
  // sending the reply is what resumes the work.
  const waiting = useMemo(() => (running ? null : awaitingInput(activeSession, tasks)), [activeSession, running, tasks]);
  const taskContextPending = !taskContextCurrent && activeSession?.status === "completed"
    && Boolean(waiting || activeSession.taskActivity?.awaitsHuman);
  // Whatever is sent while the prompt shows — a picked answer or a typed one —
  // answers that question. Naming it lets the backend refuse a reply that a
  // newer question has overtaken instead of resuming the task with it.
  const waitingQuestionId = waiting?.questionId;
  const supersededNotice = useSupersededQuestionStore((state) => (
    activeSessionId ? Boolean(state.bySession[activeSessionId]) : false
  ));
  const clearSupersededNotice = useSupersededQuestionStore((state) => state.clear);
  const dismissSuperseded = useCallback(() => {
    if (activeSessionId) clearSupersededNotice(activeSessionId);
  }, [activeSessionId, clearSupersededNotice]);
  // A stopped run can offer suggested follow-ups beneath its response.
  const followUpWait = waiting?.kind === "check" || waiting?.kind === "budget";
  // A finished turn's suggested follow-ups, while nothing else claims the
  // thread: no run, no question, no decision, no open permission prompt. A
  // stopped run's are the agent's own read of what is left, so they stay.
  const nextSteps = useMemo(
    () => threadNextSteps(activeSession, {
      busy: running || taskContextPending || (waiting !== null && !followUpWait) || awaitingDecision
        || openPermissionRequests(activeSession).length > 0,
    }),
    [activeSession, running, taskContextPending, waiting, followUpWait, awaitingDecision],
  );
  const ownThread = activeSession?.ownerUserId === (currentUser.userId ?? currentUser.username);
  const recordReadOnly = Boolean(projectReadOnly)
    || Boolean(activeSession?.deletionRequestedAt)
    || Boolean(activeSession?.archived)
    || Boolean(activeSession && !ownThread);
  const actionTask = lifecycle.task?.current && taskNeedsAction(lifecycle.task.status) ? lifecycle.task : undefined;
  const hasOpenPermissions = openPermissionRequests(activeSession).length > 0;
  const stepFollowUpsByRunId = useMemo(() => {
    const map = new Map<string, StepFollowUp>();
    if (!activeSession?.agentRuns.length) return map;
    const context = {
      running,
      readOnly: recordReadOnly,
      waiting,
      followUpWait,
      awaitingDecision,
      hasOpenPermissions,
      workflowRun,
      workflowOwnerWait,
      taskContextPending,
      taskStatus: actionTask?.status,
    };
    for (const run of activeSession.agentRuns) {
      if (run.status === "completed" && discussionAssignments.get(run.assignmentId ?? "") === "chat") continue;
      const followUp = deriveRunFollowUp(activeSession, run, context);
      if (followUp) map.set(run.id, followUp);
    }
    return map;
  }, [
    activeSession, discussionAssignments, running, recordReadOnly, waiting, followUpWait,
    awaitingDecision, hasOpenPermissions, workflowRun, workflowOwnerWait,
    taskContextPending, actionTask?.status,
  ]);
  const hasStepInteractiveSuggestions = useMemo(() => (
    displayMessages.some((msg) => (
      msg.kind === "agent" && !msg.streaming && !msg.continued
      && Boolean(stepFollowUpsByRunId.get(msg.runId)?.interactive)
    ))
  ), [displayMessages, stepFollowUpsByRunId]);
  const showFollowUpSteps = followUpWait && (nextSteps.length > 0 || hasStepInteractiveSuggestions);
  const progress = goalProgress(activeSession, running);
  const goalStatus = goalStatusBadge(progress);
  const goalUserMessageIds = useMemo(() => goalMessageIds(activeSession), [activeSession]);
  const delegationUserMessageIds = useMemo(() => delegationMessageIds(activeSession), [activeSession]);
  const activeWorkScope = activeSession?.collaborationRounds?.find(
    (round) => round.roundId === activeSession.activeRoundId,
  )?.workScope;
  // The thread decision closes the active round's Task. A wait can also name
  // this thread from a different Task, whose reply is routed by questionId.
  const waitingRequiresVerification = tasks.some((task) => task.id === waiting?.task?.id && (task.verificationCheck || task.requiredArtifactPaths?.length));
  const canMarkWaitingTaskDone = !waitingRequiresVerification && (!followUpWait
    || (activeWorkScope?.kind === "task" && activeWorkScope.taskId === waiting?.task?.id));
  // What the person writes mid-run waits for the next round; a started
  // thread only — staging a new one has no run to wait on.
  const composerReadOnly = workflowActive ? recordReadOnly : projectReadOnly;
  const queueEnabled = transcriptVisible && threadDetailsReady && Boolean(activeSession) && !initializingThread && !composerReadOnly;
  const threadQueue = useThreadQueue({
    queueKey: threadDraftKey(currentUser, activeSession?.id),
    threadId: queueEnabled ? activeSession?.id : undefined,
    running: running || !!workflowActive,
    awaitsPerson: (waiting !== null && !followUpWait) || awaitingDecision
      || openPermissionRequests(activeSession).length > 0,
    composerRef,
  });
  // A run admitted but not yet taken by a computer: the transcript holds its
  // place in line where the reply will stream. Inside its queue grace a run
  // on a live computer is still being taken, so the "Starting on…" cue shows
  // instead of a queue that would only flash.
  const queueClock = useQueueClock(useMemo(() => (activeSession ? [activeSession] : []), [activeSession]));
  const activeQueuedRun = activeSession
    ? queuedRun(activeSession, {
        nodeOffline: Boolean(activeRuntimeNode && (!activeRuntimeNode.online || activeRuntimeNode.stale)),
        now: queueClock,
      })
    : null;
  const executionPhase = activeSession?.execution?.phase;
  let lastTurnMessage: DerivedMessage | undefined;
  for (let index = displayMessages.length - 1; index >= 0; index -= 1) {
    const message = displayMessages[index];
    if (message.kind === "agent" || (message.kind === "user" && !message.live)) {
      lastTurnMessage = message;
      break;
    }
  }
  const handoffStatus = liveChat ? null : deriveHandoffStatus(activeSession);
  const handoffPlacement = handoffStatus
    ? placeHandoffStatus(activeSession, displayMessages, runsById)
    : null;
  const placedDelegations = useMemo(
    () => placeDelegations(delegations, displayMessages, activeSession),
    [delegations, displayMessages, activeSession],
  );
  const handoffStatusNode = handoffStatus ? (
    <HandoffStatus
      handoff={handoffStatus}
      image={handoffStatus.targetId ? logicalAgentImages[handoffStatus.targetId] : undefined}
      sourceName={handoffStatus.sourceId ? logicalAgentNames[handoffStatus.sourceId] : undefined}
      sourceImage={handoffStatus.sourceId ? logicalAgentImages[handoffStatus.sourceId] : undefined}
    />
  ) : null;
  const renderDelegation = (delegation: (typeof delegations)[number]) => (
    <Suspense key={delegation.id} fallback={null}>
      <DirectDelegationCard delegation={delegation} names={logicalAgentNames} images={logicalAgentImages}
        onFollowUp={!recordReadOnly && mentionableAgentIds.has(delegation.targetAgentId)
          ? handleMentionAgent : undefined} />
    </Suspense>
  );
  const hasStreamingAgentTurn = displayMessages.some((message) => message.kind === "agent" && message.streaming);
  // The reply owns progress once its stream is present, even when the
  // execution snapshot still shows the earlier queue phase.
  const showRunStarting = !liveChat && running && !activeQueuedRun && handoffStatus?.status !== "running" && (
    executionPhase === "queued" || executionPhase === "starting" || Boolean(pendingUserMessage)
    || ((!executionPhase || executionPhase === "running") && lastTurnMessage?.kind !== "agent")
  ) && !hasStreamingAgentTurn;
  const hasTranscriptProgressCue = running && (
    Boolean(activeQueuedRun)
    || showRunStarting
    || hasStreamingAgentTurn
    || handoffStatus?.status === "running"
  );
  const liveProgressInTranscript = liveChat || (transcriptVisible && !transcriptPending && hasTranscriptProgressCue);
  // The task's own next move — accept a result, lift a block — offered in the
  // chip's popover and, while nothing else is asking, docked on the composer.
  const taskActions = actionTask && !workflowActive ? (
    <Button
      type="button"
      size="dense"
      variant={actionTask.status === "review" ? "default" : "outline"}
      disabled={taskStatusActions.busy !== null}
      loading={taskStatusActions.busy !== null}
      onClick={() => void (actionTask.status === "review" ? actionTask.onOpen() : taskStatusActions.unblock())}
    >
      {t(actionTask.status === "review" ? "task_review.title" : "thread.lifecycle.unblock")}
    </Button>
  ) : null;
  const replySessionId = activeSession?.id;
  useEffect(() => {
    if (replySessionId) return () => discardTaskChanges(replySessionId);
  }, [replySessionId]);
  const sendAnswering = useCallback<typeof onSend>(
    (style, intent, options) => onSend(
      style,
      intent,
      waitingQuestionId && (intent ?? "accomplish") === "accomplish"
        ? { ...options, questionId: waitingQuestionId }
        : options,
    ),
    [onSend, waitingQuestionId],
  );
  const waitingAgentName = waiting?.run
    ? labelForAgentRun({ agent: waiting.run.agent, agentId: waiting.run.logicalAgentId }, logicalAgentNames, agentDisplayNames)
    : activeAgentDisplayName;
  const bandAgentName = useMemo(
    () => activeSession
      ? threadAgentName(activeSession, activeAgentDisplayName, logicalAgentNames, agentDisplayNames)
      : activeAgentDisplayName,
    [activeSession, activeAgentDisplayName, logicalAgentNames, agentDisplayNames],
  );
  // Every version stays selectable — a transcript chip opens the version its
  // run produced — but the list names each file once, at its newest version.
  const scopedArtifacts = executionFiles?.selectable ?? visibleArtifacts;
  const listedArtifacts = executionFiles?.listed;
  const spaceSelectableItems = useMemo(
    () => buildSpaceItems(scopedArtifacts, activeSession?.agentRuns, logicalAgentNames, agentDisplayNames),
    [scopedArtifacts, activeSession?.agentRuns, logicalAgentNames, agentDisplayNames],
  );
  const spaceItems = useMemo(() => {
    const latest = new Set((listedArtifacts ?? latestThreadArtifacts(scopedArtifacts)).map(file => file.id));
    return spaceSelectableItems.filter((item) => latest.has(item.artifact.id));
  }, [spaceSelectableItems, scopedArtifacts, listedArtifacts]);
  const threadArtifacts = activeSession?.artifacts;
  const pendingFileRuns = activeSession?.artifactIndexStatus?.pendingRunIds;
  const resolveFileLink = useMemo(() => indexThreadFileLinks(threadArtifacts ?? []), [threadArtifacts]);
  const spaceShowProducer = useMemo(
    () => threadHasMultipleProducers(activeSession?.agentRuns),
    [activeSession?.agentRuns],
  );
  const activeProjectId = activeSession?.projectId ?? null;
  const referenceProjectId = activeSession ? activeProjectId : draftProject?.projectId ?? selectedProjectId;
  const references = useProjectTaskReferences(referenceProjectId,
    Boolean(activeProjectId) && transcriptVisible && displayMessages.some(msg => msg.kind === "user" && /#\d/.test(msg.text)));
  const botTasks = useBotTaskProgress(transcriptVisible ? activeProjectId : null, displayMessages, transcriptStart);
  const activeThreadProject = useMemo(
    () => (activeProjectId ? projects.find((project) => project.id === activeProjectId) ?? null : null),
    [projects, activeProjectId],
  );
  const threadProposals = useThreadManagerProposals({
    projectId: activeThreadProject?.id,
    threadId: transcriptVisible ? activeSession?.id : undefined,
    running,
  });
  const placedProposals = useMemo(() => placeThreadProposals(
    threadProposals.proposals,
    displayMessages,
    { knownRunIds: new Set(runsById.keys()), hasEarlierMessages },
  ), [threadProposals.proposals, displayMessages, runsById, hasEarlierMessages]);
  // Adopting a suggestion files it where the thread's work lives: the
  // project's tasks for a project thread, intake otherwise.
  const nextStepAdoption = useNextStepAdoption({
    projectId: activeProjectId,
    projectName: activeThreadProject?.name ?? null,
    readOnly: Boolean(projectReadOnly) || !taskContextCurrent,
    tasks,
    onOpenTaskRecord,
  });
  const projectOverviewState = resolveProjectOverviewState({
    showProjectOverview,
    project: selectedProject,
    collectionStatus: selectedProjectStatus,
  });

  const workflowAction = workflowActive && activeSession && !recordReadOnly && currentUser.userId ? (
    <Suspense fallback={null}>
      <ThreadWorkflowSlip
        key={`${activeSession.id}:${workflowRun.workflowRunId}:${workflowRun.revision}`}
        sessionId={activeSession.id}
        run={workflowRun}
        agentName={(id) => logicalAgentNames[id] ?? t("project.member_unavailable")}
        selectedStepId={selectedWorkflowActionStep?.runId === workflowRun.workflowRunId ? selectedWorkflowActionStep.stepId : undefined}
        onSelectStep={handleSelectWorkflowActionStep}
        focusRequestKey={workflowSlipFocusKey}
      />
    </Suspense>
  ) : null;

  const permissionPrompt = workflowPermissionPromptOpen ? (
    <PermissionPrompts
      requests={openPermissionRequests(activeSession)}
      agentLabel={(request) => labelForAgentRun(
        { agent: request.agent, agentId: request.logicalAgentId },
        logicalAgentNames,
        agentDisplayNames,
      )}
      onAnswer={onAnswerPermission}
    />
  ) : null;

  return (
    <ProjectTaskReferences.Provider value={references}>
      {!taskThread && <ThreadListPanel
        account={currentUser.userId ?? currentUser.username}
        workspaceNavigation={workspaceNavigation}
        directoryMode={directoryMode}
        threads={filteredThreads}
        threadsLoading={threadsLoading}
        tasks={tasks}
        projects={projectRows}
        projectsStatus={projectsStatus}
        projectsError={projectsError}
        onRetryProjects={onRetryProjects}
        query={threadQuery}
        setQuery={setThreadQuery}
        projectFilter={threadProjectFilter}
        projectFilterOptions={threadProjectOptions}
        onProjectFilterChange={onThreadProjectFilterChange}
        kindFilter={threadKindFilter}
        onKindFilterChange={onThreadKindFilterChange}
        /* No thread is on screen while a project overview or a route state
           occupies the pane, so no thread row may claim selection — the
           active session outlives the route that opened it. */
        selectedSessionId={projectOverviewState === "hidden" && !showProjectDirectoryEmpty ? activeSession?.id : undefined}
        selectedRunStarting={liveProgressInTranscript}
        selectedProjectId={selectedProjectId}
        listOnScreen={listOnScreen}
        onSelectThread={onSelectThread}
        onSelectProject={onSelectProject}
        onCreateProject={() => setProjectDrawerOpen(true)}
        onNewThread={onNewThread}
        onRenameThread={onRenameThread}
        onCloseThread={onCloseThread}
        width={threadListWidth}
        onResize={onThreadListResize}
        onResizeActive={onThreadListResizeActive}
        paging={threadPaging}
      />}

      {projectOverviewState === "ready" && selectedProject ? (
        <Suspense fallback={<ProjectLoadingState />}>
          <ProjectWorkspacePage
            project={selectedProject}
            agents={logicalAgents}
            tasks={tasks}
            pageOwnsTasks
            dashboard={projectDashboard}
            currentUser={currentUser}
            computers={runtimeNodes}
            onOpenThread={onSelectThread}
            onNewThread={onNewThread}
            onRenameThread={onRenameThread}
            onCloseThread={onCloseThread}
            onDeleteDiscussions={onDeleteDiscussions}
            onDeleted={() => onSelectProject(null)}
            onBack={() => onSelectProject(null)}
          />
        </Suspense>
      ) : projectOverviewState === "loading" ? (
        <ProjectLoadingState />
      ) : projectOverviewState === "error" ? (
        <section
          id="project-detail-panel"
          className="chat-panel project-directory-empty project-route-state"
          aria-label={t("project.load_failed")}
          role="alert"
          tabIndex={-1}
        >
          <RelayEmptyState feature="projects"
            fill
            title={t("project.load_failed")}
            body={selectedProjectError || projectsError || t("project.load_failed_body")}
            actions={(
              <Button type="button" variant="outline" size="dense" onClick={onRetrySelectedProject}>
                {t("workspace.retry")}
              </Button>
            )}
          />
        </section>
      ) : projectOverviewState === "not-found" ? (
        <section
          id="project-detail-panel"
          className="chat-panel project-directory-empty project-route-state"
          aria-label={t("project.not_found")}
          tabIndex={-1}
        >
          <RelayEmptyState feature="projects"
            fill
            title={t("project.not_found")}
            body={t("project.not_found_body")}
            actions={(
              <Button type="button" variant="outline" size="dense" onClick={() => onSelectProject(null)}>
                {t("project.back")}
              </Button>
            )}
          />
        </section>
      ) : showProjectDirectoryEmpty ? (
        <section id="chat-panel" className="chat-panel project-directory-empty" aria-label={t("project.projects")} tabIndex={-1}>
          {projectRows.length > 0 ? (
            <RelayEmptyState feature="projects"
              fill
              title={t("project.select_title")}
              body={t("project.select_body")}
            />
          ) : null}
        </section>
      ) : (
      <ConversationPanel landing={landing} onboardingOnly={showOnboarding && onboardingNeedsAgent}>
        <ThreadHeader
          taskThread={taskThread}
          activeSession={activeSession}
          facts={activeSession ? (
            <Suspense fallback={null}>
              <ThreadMeta
                session={activeSession}
                task={lifecycle.task}
                taskStatus={lifecycle.task ? (
                  <Suspense fallback={null}>
                    <TaskStatusTimeline
                      task={lifecycle.task}
                      markers={lifecycle.markers}
                      actions={taskActions}
                    />
                  </Suspense>
                ) : null}
                agentName={bandAgentName}
                participants={threadParticipants}
                computer={activeRuntimeNode}
                onOpenProject={onSelectProject}
                mobileActive={!listOnScreen}
                liveProgressInTranscript={liveProgressInTranscript}
              />
            </Suspense>
          ) : null}
          artifactCount={artifactCount}
          spaceOpen={spaceOpen}
          threadListHidden={threadListHidden}
          onToggleSpace={onToggleSpace}
          onToggleThreadList={onToggleThreadList}
          onBackToThreads={onBackToThreads}
        />

        <div className="chat-banners flex flex-col gap-(--sp-2) min-w-0">
          {activeSession && executionRecoveryGuide(activeSession.execution) ? (
            <Suspense fallback={null}>
              <ExecutionRecoveryPanel
                session={activeSession}
                onRetry={onRetryExecutionRecovery}
                onReportGone={onReportExecutionGone}
                replacementComputers={replacementComputers}
                onDraftReplacement={onDraftReplacement}
              />
            </Suspense>
          ) : null}
          {workflowRun ? (
            <Suspense fallback={null}>
              <WorkflowProgress
                key={workflowRun.workflowRunId}
                cancelAction={workflowRun.status === "ready" && !continuationActive ? workflowAction : null}
                run={workflowRun}
                agentName={(agentId) => logicalAgentNames[agentId] ?? t("project.member_unavailable")}
                agentImage={(agentId) => logicalAgentImages[agentId]}
                canSendNextStep={Boolean(stepFollowUpsByRunId.get(workflowRun.attemptResults?.at(-1)?.runId ?? "")?.interactive)}
                onSendNextStep={handleSendNextStep}
                onOpenActionStep={workflowOwnerWait && !workflowPermissionPromptOpen ? handleOpenWorkflowActionStep : undefined}
              />
            </Suspense>
          ) : null}
        </div>
        {/* The wizard is instructions, not a chat log: it gets a plain scroller,
            so the transcript's pin-to-bottom (and its live log role) cannot
            scroll it past its own heading as the install command loads in. */}
        {showOnboarding ? (
          <div className="transcript">
            <div className="transcript-inner">{onboardingPanel}</div>
          </div>
        ) : (
        /* A log by role, but silent: streamed output re-renders on every
           frame, and a polite log announced each tool line on top of the
           turn's own debounced status. Turn status (Working…, the debounced
           answer) speaks through its own role="status" regions instead. */
        <div className="transcript" ref={transcriptRef} onScroll={onTranscriptScroll} role="log" aria-live="off">
          <div className="transcript-inner">
            {initialThreadLoadError ? (
              <div role="alert">
                <p>{initialThreadLoadError}</p>
                <Button variant="outline" type="button" onClick={onRetryThread}>{t("workspace.retry")}</Button>
              </div>
            ) : transcriptPending ? (
              transcriptVisible ? <DetailSkeleton variant="transcript" label={t("thread.transcript_loading")} /> : null
            ) : activeSession || pendingUserMessage ? (
              <Suspense fallback={<DetailSkeleton variant="transcript" label={t("thread.transcript_loading")} />}>
                {transcriptStart === 0 && showEarlierMessages ? (
                  <div className="transcript-history">
                    <Button type="button" variant="outline" size="sm" loading={earlierPending}
                      onClick={() => void loadEarlier(readingPosition.hold)}>
                      {t("thread.load_earlier_messages")}
                    </Button>
                    {earlierFailed ? <div role="alert">{t("thread.earlier_messages_failed")}</div> : null}
                  </div>
                ) : null}
                {transcriptStart > 0 || showEarlierMessages ? (
                  // Keyed by the window start to track the new oldest turn.
                  <div key={`older-${transcriptStart}`} ref={sentinelRef} className="transcript-older-sentinel" aria-hidden="true" />
                ) : null}
                {displayMessages.slice(transcriptStart).map((msg, offset) => {
                  // Grouping and dividers read neighbours, so they index the
                  // full transcript, not the mounted slice.
                  const i = transcriptStart + offset;
                  const grouped = isGroupedContinuation(displayMessages, i) && !(msg.kind === "agent" && runSlots.get(msg.runId));
                  const transfer = msg.kind === "agent" && !msg.continued
                    ? transfersByAssignment.get(runsById.get(msg.runId)?.assignmentId ?? "") : undefined;
                  const phaseLabel = transfer ? t(`transfer.${transfer.kind}`, {
                    from: logicalAgentNames[transfer.from] ?? t("delegation.requester"),
                    to: logicalAgentNames[transfer.to] ?? t("delegation.delegate"),
                  }) : transfer === null ? null : phaseDividerLabel(displayMessages, i, t);
                  const separatorKind = !phaseLabel ? turnSeparatorKind(displayMessages, i, { grouped }) : null;
                  const source = transfer === null ? undefined : handoffSource(displayMessages, i);
                  const isHandoff = !!transfer || source !== undefined;
                  const PhaseIcon = msg.kind === "agent" && isHandoff ? ActionRoute : null;
                  return (
                    <div key={msg.id} className="transcript-turn">
                      {phaseLabel ? (
                        <div className="transcript-phase" role="separator" aria-label={phaseLabel}>
                          <span className="transcript-phase-node" aria-hidden="true" />
                          <span className="transcript-phase-label">
                            {!isHandoff ? (
                              <RelayMark size={ICON.xs} className="transcript-phase-icon transcript-phase-mark" />
                            ) : PhaseIcon ? (
                              <PhaseIcon size={ICON.xs} className="transcript-phase-icon" aria-hidden="true" />
                            ) : null}
                            {phaseLabel}
                          </span>
                        </div>
                      ) : separatorKind ? (
                        <hr className="transcript-turn-separator" data-kind={separatorKind} aria-hidden="true" />
                      ) : null}
                      {handoffPlacement?.position === "before" && i === handoffPlacement.index ? handoffStatusNode : null}
                      {placedDelegations.beforeByMessageId.get(msg.id)?.map(renderDelegation)}
                      <MessageBlock
                        message={msg}
                        goalBadge={msg.kind === "user" && goalUserMessageIds.has(msg.id)}
                        delegateBadge={msg.kind === "user" && delegationUserMessageIds.has(msg.id)}
                        author={msg.kind === "user" && ownThread ? currentUser : undefined}
                        discussion={msg.kind === "agent" ? discussionAssignments.get(runsById.get(msg.runId)?.assignmentId ?? "") : undefined}
                        showCompletionReceipt={Boolean(lifecycle.task || activeSession?.taskActivity?.origin)}
                        waitingForAnswer={msg.kind === "agent" && waiting?.kind === "question" && waiting.run?.id === msg.runId}
                        runIdentity={msg.kind === "agent" ? runsById.get(msg.runId) : undefined}
                        automationRun={automationOpening !== null || activeSession?.taskActivity?.origin?.kind === "routine"}
                        automationOpening={msg.id === `${activeSessionId}:goal` ? automationOpening : null}
                        slotLabel={msg.kind === "agent" && runSlots.get(msg.runId) ? `collab_style.turn_${runSlots.get(msg.runId)}` : undefined}
                        styleFallback={msg.kind === "agent" && fallbackRuns.has(msg.runId)}
                        sessionId={activeSession?.id ?? ""}
                        grouped={grouped}
                        agentDisplayNames={agentDisplayNames}
                        logicalAgentNames={logicalAgentNames}
                        logicalAgentImages={logicalAgentImages}
                        onOpenArtifact={onOpenArtifacts}
                        onOpenRunFiles={onOpenRunFiles}
                        preparingFiles={msg.kind === "agent" && pendingFileRuns?.includes(msg.runId)}
                        resolveFileLink={resolveFileLink}
                        onRetryAgent={workflowActive ? undefined : onRetryAgent}
                        onResumeAgent={workflowActive ? undefined : onResumeAgent}
                        onMentionAgent={!workflowActive && !projectReadOnly ? handleMentionAgent : undefined}
                        mentionableAgentIds={mentionableAgentIds}
                        retryDisabled={running}
                        stepFollowUp={msg.kind === "agent" && !msg.streaming && !msg.continued
                          ? stepFollowUpsByRunId.get(msg.runId)
                          : undefined}
                        onSendNextStep={!recordReadOnly ? handleSendNextStep : undefined}
                        nextStepAdoption={nextStepAdoption}
                        pickupFrom={source ? labelForAgentRun(source, logicalAgentNames, agentDisplayNames) : undefined}
                      />
                      {msg.kind === "agent" && msg.taskIds?.length ? (
                        <Suspense fallback={null}>
                          <BotTaskProgress ids={msg.taskIds} tasks={botTasks} onOpen={onOpenTaskRecord} />
                        </Suspense>
                      ) : null}
                      {placedDelegations.afterByMessageId.get(msg.id)?.map(renderDelegation)}
                      {handoffPlacement?.position === "after" && i === handoffPlacement.index ? handoffStatusNode : null}
                      {activeThreadProject && placedProposals.byMessageId.get(msg.id)?.length ? (
                        <ManagerProposalList
                          projectId={activeThreadProject.id}
                          proposals={placedProposals.byMessageId.get(msg.id)!}
                          readOnly={Boolean(projectReadOnly)}
                          agents={threadProposals.agents}
                          teams={threadProposals.teams} workflows={threadProposals.workflows}
                          onChanged={threadProposals.refresh}
                        />
                      ) : null}
                    </div>
                  );
                })}
                {placedDelegations.trailing.map(renderDelegation)}
                {!liveChat && <TeamHandoffCue
                  session={activeSession}
                  logicalAgentNames={logicalAgentNames}
                  logicalAgentImages={logicalAgentImages}
                  agentDisplayNames={agentDisplayNames}
                />}
                {!liveChat && activeQueuedRun ? (
                  <Suspense fallback={null}>
                    <QueuedRunCard
                      queued={activeQueuedRun}
                      node={activeRuntimeNode}
                      onCancel={!workflowActive && !recordReadOnly ? onCancelRun : undefined}
                    />
                  </Suspense>
                ) : showRunStarting
                  ? <RunStartingCue node={activeRuntimeNode} sendingMessage={Boolean(pendingUserMessage)} />
                  : null}
                {handoffPlacement?.position === "trailing" ? handoffStatusNode : null}
                {activeThreadProject && activeSession && placedProposals.trailing.length > 0 ? (
                  <ManagerProposalList
                    projectId={activeThreadProject.id}
                    proposals={placedProposals.trailing}
                    readOnly={Boolean(projectReadOnly)}
                    agents={threadProposals.agents}
                    teams={threadProposals.teams} workflows={threadProposals.workflows}
                    onChanged={threadProposals.refresh}
                  />
                ) : null}
                <CollaborationStatus session={activeSession} />
                {/* A setup thread only drafts; the owner applies on the dashboard. */}
                {!projectReadOnly ? (
                  <ProjectSetupCue
                    key={activeSession?.id}
                    project={activeThreadProject}
                    threadId={activeSession?.id}
                    onOpenProject={onSelectProject}
                  />
                ) : null}
                <DeliberationResult
                  session={activeSession}
                  logicalAgentNames={logicalAgentNames}
                  logicalAgentImages={logicalAgentImages}
                />
                {conversation && activeSession && (
                  <ConversationEnd
                    key={activeSession.activeRoundId}
                    session={activeSession}
                    busy={running || Boolean(pendingUserMessage) || !threadDetailsReady}
                    readOnly={recordReadOnly || Boolean(messageRetry)}
                    onContinue={text => composerRef.current?.continueDiscussion(text)}
                    onSummarize={() => onSend(undefined, "discuss", { summaryOfRoundId: conversation.roundId })}
                  />
                )}
                {!hasStepInteractiveSuggestions && nextSteps.length > 0 ? (
                  <Suspense fallback={null}>
                    <NextSteps
                      key={JSON.stringify([activeSession?.id, activeSession?.activeRoundId, waitingQuestionId, followUpWait])}
                      steps={nextSteps}
                      readOnly={recordReadOnly}
                      onSelect={!recordReadOnly ? handleSendNextStep : undefined}
                      adoption={nextStepAdoption}
                    />
                  </Suspense>
                ) : null}
              </Suspense>
            ) : (
              <TranscriptEmpty selectedUser={selectedUser} />
            )}
          </div>
          {transcriptScrolledUp && onJumpToBottom ? (
            <div className="transcript-jump-anchor">
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="transcript-jump-bottom"
                onClick={onJumpToBottom}
                aria-label={t("thread.jump_to_bottom")}
              >
                {running ? <i className="transcript-jump-live" aria-hidden="true" /> : null}
                <ActionScrollBottom size={ICON.sm} />
                <span>{t("thread.jump_to_bottom")}</span>
              </Button>
            </div>
          ) : null}
        </div>
        )}

        {(() => {
          const composerNode = (
            <Composer
              key={currentUser.userId ?? currentUser.username}
              workflowControls={workflowActive ? {
                prompt: permissionPrompt ?? (workflowOwnerWait || continuationActive ? workflowAction : null),
              } : undefined}
              draftKey={threadDraftKey(currentUser, activeSession?.id)}
              requesterId={!recordReadOnly && !waiting && threadDetailsReady ? recordOwnerAgentId(activeSession) : undefined}
              sessionId={activeSession?.id}
              taskId={lifecycle.task?.id}
              canEditConnections={!activeSession || (
                !activeSession.deletionRequestedAt
                && activeSession.ownerUserId === (currentUser.userId ?? currentUser.username)
              )}
              ref={composerRef}
              setupUserId={landing && agentsReady && !logicalAgents.length && !projectReadOnly
                && !projectName && !draftProject?.projectId && !projectRoom && !composerTeams.length
                ? currentUser.userId : undefined}
              logicalAgents={composerLogicalAgents}
              activeLogicalAgentId={activeLogicalAgentId}
              onLogicalAgentPicked={onLogicalAgentPicked}
              teams={composerTeams}
              activeTeamId={activeTeamId}
              onTeamPicked={onTeamPicked}
              activeAgentDisplayName={activeAgentDisplayName}
              workingAgentName={workingAgentId ? logicalAgentNames[workingAgentId] : undefined}
              showWorkingLine={!progress && !liveChat && (transcriptScrolledUp || !hasTranscriptProgressCue)}
              runPlan={running && displayMessages.some(message =>
                message.kind === "agent" && message.streaming && message.steps?.length) ? {
                messages: displayMessages,
                onOpenMessage: openPlanMessage,
                runs: runsById,
                roundId: activeSession?.activeRoundId,
                agentNames: logicalAgentNames,
                executorNames: agentDisplayNames,
              } : undefined}
              goalStatus={goalStatus}
              discussionProgress={!progress && running && activeSession && (
                <DiscussionProgress key={activeSession.activeRoundId} session={activeSession}
                  onStop={onCancelRun} readOnly={recordReadOnly || projectReadOnly} queueCause={activeQueuedRun?.cause} />
              )}
              selectedUser={selectedUser}
              initializingThread={initializingThread}
              contextPending={threadsLoading || projectLoading || taskContextPending}
              projectId={activeProjectId ?? undefined}
              projectName={projectName}
              draftProject={draftProject}
              projectRoom={projectRoom}
              projectRoomSelected={projectRoomSelected}
              onProjectRoomPicked={onProjectRoomPicked}
              readOnly={composerReadOnly}
              runtimeNodes={runtimeNodes}
              runtimeNodeId={runtimeNodeId}
              selectedRuntimeNode={selectedRuntimeNode}
              activeRuntimeNode={activeRuntimeNode}
              mentionCandidates={mentionCandidates}
              onRuntimeNodeChange={onRuntimeNodeChange}
              running={running}
              permissionMode={activeSession
                ? activeSession.permissionMode ?? activeSession.execution?.permissionMode ?? inheritedPermissionMode ?? "ask"
                : undefined}
              reserveThreadControls={transcriptVisible && !threadDetailsReady && !threadLoadError}
              permissionModePending={permissionModePending}
              onPermissionModeChange={!activeSession?.deletionRequestedAt
                && activeSession?.ownerUserId === (currentUser.userId ?? currentUser.username)
                ? onPermissionModeChange : undefined}
              onSend={sendAnswering}
              messageRetry={workflowActive ? undefined : messageRetry}
              queueMessageRetry={threadQueue.messageRetry}
              onCancelRun={onCancelRun}
              groupChat={workflowActive ? undefined : conversation}
              onQueue={queueEnabled && (workflowActive || !latestRound?.deliberation || conversation) ? threadQueue.enqueue : undefined}
              onSendNow={workflowActive || threadQueue.sending ? undefined : threadQueue.sendNow}
              queuePending={threadQueue.pending}
              queue={queueEnabled ? (
                <MessageQueue
                  messages={threadQueue.messages}
                  chat={liveChat}
                  discussionPaused={activeSession?.discussionPaused}
                  recipients={Object.fromEntries([
                    ...(threadBot ? [[PROJECT_BOT_ADDRESS, { name: threadBot.displayName, profileImageUrl: threadBot.profileImageUrl, kind: "agent" as const }]] : []),
                    ...threadAgents.map(agent => [agent.id, { name: agent.displayName, profileImageUrl: agent.profileImageUrl, kind: "agent" as const }]),
                    ...composerTeams.map(team => [team.id, { name: team.name, profileImageUrl: team.profileImageUrl, kind: "team" as const }]),
                  ])}
                  removedAt={threadQueue.removedAt}
                  onUndo={threadQueue.undoRemove}
                  pending={threadQueue.pending}
                  paused={threadQueue.paused}
                  waiting={threadQueue.waiting}
                  sending={threadQueue.sending}
                  failed={threadQueue.failed}
                  error={threadQueue.error}
                  onResume={threadQueue.resume}
                  running={running || !!workflowActive}
                  onSteer={workflowActive ? undefined : threadQueue.steer}
                  onEdit={threadQueue.edit}
                  onRevise={threadQueue.revise}
                  onRemove={threadQueue.remove}
                />
              ) : null}
              placeholder={workflowActive ? t("composer.placeholder_queue") : waiting && !followUpWait
                ? t(waiting.kind === "approval" ? "awaiting.placeholder_changes" : "awaiting.placeholder", { agent: waitingAgentName })
                : landing && selectedUser && activeAgentDisplayName
                  ? t("composer.placeholder_landing", { agent: activeAgentDisplayName })
                  : undefined}
              prompt={permissionPrompt ?? (awaitingDecision ? (
                <DecisionBar
                  key={`${activeSession?.id}:${activeSession?.activeRoundId}`}
                  logicalAgents={selectableLogicalAgents}
                  sendDecision={sendDecision}
                  sendHandoff={sendHandoff}
                  onRequestChanges={() => composerRef.current?.focus()}
                  onPrefill={prefillReply}
                />
              ) : showFollowUpSteps || taskContextPending ? null : waiting ? (
                <AwaitingInputPrompt
                  key={`${activeSession?.id}:${waitingQuestionId ?? waiting.kind}`}
                  waiting={waiting}
                  agentName={waitingAgentName}
                  nextAgentName={waiting.nextAgentId ? logicalAgentNames[waiting.nextAgentId] : undefined}
                  supersededNotice={supersededNotice}
                  onDismissSuperseded={dismissSuperseded}
                  onChoose={(reply, options) => composerRef.current?.send(reply, options) ?? Promise.resolve(false)}
                  onPrefill={prefillReply}
                  onReply={() => composerRef.current?.focus()}
                  onMarkDone={canMarkWaitingTaskDone ? () => sendDecision("mark_done") : undefined}
                />
              ) : supersededNotice ? (
                <div className="composer-slip" role="status">
                  <div className="awaiting-input-superseded">
                    <span>{t("awaiting.superseded_closed")}</span>
                    <button
                      type="button"
                      className="awaiting-input-superseded-dismiss"
                      aria-label={t("awaiting.dismiss_notice")}
                      onClick={dismissSuperseded}
                    >
                      ×
                    </button>
                  </div>
                </div>
              ) : actionTask?.status === "review" && !running ? (
                <Suspense fallback={null}>
                  <TaskReviewPanel
                    key={actionTask.id}
                    taskId={actionTask.id}
                    compact
                    onRequestChanges={() => composerRef.current?.focus()}
                    onPrefill={prefillReply}
                  />
                </Suspense>
              ) : actionTask && !running ? (
                <Suspense fallback={null}>
                  <TaskActionBar
                    key={`${activeSession?.id}:${actionTask.id}:${actionTask.status}`}
                    task={actionTask}
                    busy={taskStatusActions.busy}
                    onAccept={() => void taskStatusActions.accept()}
                    onUnblock={() => void taskStatusActions.unblock()}
                    onReply={() => composerRef.current?.focus()}
                  />
                </Suspense>
              ) : null)}
            />
          );

          return (
            <Tabs
              data-slot="tabs"
              className="flex flex-col min-w-0"
              value={effectiveLandingMode}
              onValueChange={(value) => handleLandingModeChange(value === "task" ? "task" : "chat")}
            >
              {showLandingTabs ? (
                <Suspense fallback={null}>
                  <LandingModeTabs
                    onPointerActivate={handleLandingModePointerActivate}
                    onTaskTabIntent={prefetchQuickTaskComposer}
                  />
                </Suspense>
              ) : null}
              <TabsContent
                value="chat"
                keepMounted
                className="min-w-0"
                role={showLandingTabs ? undefined : "none"}
                tabIndex={showLandingTabs ? undefined : -1}
              >
                {composerNode}
              </TabsContent>
              <TabsContent value="task" keepMounted={showLandingTabs && taskTabOpened} className="min-w-0">
                {showLandingTabs && taskTabOpened ? (
                  <Suspense fallback={<DetailSkeleton variant="section" label={t("quick_task.loading_form")} />}>
                    <QuickTaskComposer
                      ref={quickTaskRef}
                      currentUser={currentUser}
                      projects={projects}
                      logicalAgents={logicalAgents}
                      teams={composerTeams}
                      draftProject={draftProject}
                      projectName={projectName}
                      contextPending={threadsLoading || projectLoading || taskContextPending}
                      runtimeNodes={runtimeNodes}
                      runtimeNodeId={runtimeNodeId}
                      selectedRuntimeNode={selectedRuntimeNode}
                      onRuntimeNodeChange={onRuntimeNodeChange}
                      onSelectThread={onSelectThread}
                      onOpenTaskRecord={onOpenTaskRecord}
                      focusRequestKey={taskFocusRequestKey}
                    />
                  </Suspense>
                ) : null}
              </TabsContent>
            </Tabs>
          );
        })()}
      </ConversationPanel>
      )}

      {!showProjectOverview && !showProjectDirectoryEmpty && spaceOpen && activeSession
        && (!spaceArtifactId || threadDetailsReady) ? (
        <Suspense fallback={null}>
          <ThreadSpacePanel
            subagentRuns={subagentRuns(displayMessages, logicalAgentNames, agentDisplayNames)}
            taskId={executionFiles?.taskId}
            taskFilesLoading={executionFiles?.loading}
            onRetryTaskFiles={executionFiles?.retry}
            sessionId={activeSession.id}
            artifactIndexStatus={activeSession.artifactIndexStatus}
            projectId={activeSession.projectId ?? null}
            items={spaceItems}
            selectableItems={spaceSelectableItems}
            showProducer={spaceShowProducer}
            selectedArtifactId={spaceArtifactId}
            fileRunId={spaceFileRunId}
            onClearFileRun={onClearSpaceFileRun}
            onSelectArtifact={onSelectSpaceArtifact}
            onClose={onCloseSpace}
            width={spaceWidth}
            onResize={onSpaceResize}
            onResizeActive={onSpaceResizeActive}
          />
        </Suspense>
      ) : null}
      {projectDrawerOpen ? (
        <Suspense fallback={null}>
          <ProjectDrawer
            open={projectDrawerOpen}
            computers={runtimeNodes}
            userId={currentUser.userId}
            onClose={() => setProjectDrawerOpen(false)}
            onSaved={(project) => onSelectProject(project.id)}
          />
        </Suspense>
      ) : null}
    </ProjectTaskReferences.Provider>
  );
}

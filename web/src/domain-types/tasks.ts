import type {
  AgentName,
  CollaborationStyle,
  RelaySession,
  RelayTask as CoreTask,
  RelayTaskEvent,
  RelayTaskListItem as CoreTaskListItem,
  RelayTaskSummary,
  RoutineOccurrenceTriggerKind,
  RoutineState,
  RoutineTrigger,
  TaskAttachment,
  TaskPriority,
  TaskPermissionMode,
  TaskStatus,
  TaskVerificationCheck,
  TaskVerificationResult,
  TokenUsage,
} from "relay-core";
import type { ArtifactIndexItem, ProducedFile } from "./artifacts.ts";
import type { RunInput } from "./sessions.ts";
import type { WorkspaceFileEntry } from "./workspace.ts";

export type { TaskAttachment };
export type RelayTask = CoreTask & {
  requiredArtifactPaths?: string[];
  reviewedWorkflowVersion?: number;
  temporaryWorkflow?: { id: string; workflowSteps: import("./agents.ts").WorkflowStep[] };
  temporaryAgentIds?: string[];
  attachments?: TaskAttachment[];
  hasCompletedOccurrence?: boolean;
  verificationCheck?: TaskVerificationCheck;
  supervision?: { botAgentId: string; projectId: string; phase?: string };
};
export type RelayTaskListItem = CoreTaskListItem & Pick<RelayTask, "temporaryWorkflow" | "temporaryAgentIds" | "requiredArtifactPaths" | "reviewedWorkflowVersion" | "attachments" | "hasCompletedOccurrence" | "verificationCheck" | "supervision">;

export type TaskLiveStatus =
  | "ok"
  | "offline"
  | "not-created"
  | "unsupported"
  | "denied"
  | "unavailable";

export interface TaskFilesResponse {
  taskId: string;
  produced: ProducedFile[];
  live: {
    status: TaskLiveStatus;
    path: string;
    entries: WorkspaceFileEntry[];
  };
}

export interface TaskEventsResponse {
  events: RelayTaskEvent[];
  nextCursor?: string | null;
  nextBefore?: number | null;
  previousStatus?: TaskStatus;
}

/**
 * One run of a task, as the run ledger reads it.
 *
 * For a routine this is one promoted occurrence — a routine never runs itself.
 * For a plain task there is exactly one row, the task's own run.
 */
export interface AutomationReport {
  id: string;
  routineId: string;
  kind: string;
  state: string;
  text?: string;
  reason?: string;
  threadId?: string;
  usage?: { total: number } | null;
  channels: { provider: string; state: string; attempt: number }[];
}

export interface TaskUsage {
  runCount: number;
  reportedRuns: number;
  tokens?: TokenUsage;
  costUsd?: number;
  costFromProvider?: true;
}

export interface TaskRun {
  usage?: TaskUsage;
  reports?: AutomationReport[];
  triggerKind?: RoutineOccurrenceTriggerKind | null;
  triggerSummary?: { eventType: string; toStatus?: TaskStatus; eventCount: number } | null;
  /** The task that carried the run: an occurrence, or the task itself. */
  taskId: string;
  /** The day the run was scheduled for; the ledger's date column. */
  scheduledFor?: string | null;
  status: TaskStatus;
  createdAt: string;
  /** When the run went `running`; null while it is still only assigned. */
  startedAt: string | null;
  /** When the run reached a terminal status; null while it is still going. */
  endedAt: string | null;
  /** Why the run ended blocked, when it did. */
  failureMessage: string | null;
  sessionIds: string[];
  latestSessionId: string | null;
  artifactCount: number;
  /** The folder this run's deliverables live in, relative to the workspace
   *  the Runs tab browses; null when the workspace is that folder. */
  artifactsDir?: string | null;
}

export interface TaskRunsResponse {
  taskId: string;
  runs: TaskRun[];
  nextCursor?: string | null;
}

export interface TaskDeletionResponse {
  task: RelayTask;
  outcome: "deleted" | "already_deleted";
}

export interface TasksResponse {
  flowPolicy?: { wipLimit: number; scope: "user" };
  flowUsage?: { userId: string; occupied: number };
  tasks: RelayTaskSummary[];
  nextCursor?: string | null;
  homeProjects?: Record<string, HomeProjectTaskSummary>;
  homeUntriaged?: HomeUntriagedSummary | null;
  homeWaitingToStart?: number;
  threadTaskContext?: ThreadTaskContext;
  projectDashboard?: ProjectDashboardSummary;
}

export interface ProjectDashboardSummary {
  metrics: Record<"total" | "active" | "blocked" | "overdue" | "done", number>;
  openTaskCount?: number;
  attentionTotal: number;
  hasQueuedOrRunning: boolean;
  attention: {
    task: Pick<RelayTaskListItem, "id" | "number" | "title" | "dueDate" | "isRoutine" | "blockerReason">;
    reason: "blocked" | "overdue";
    overdue: boolean;
  }[];
}

export interface ThreadTaskContext {
  threadId: string;
  eventCount: number;
  activeTaskId: string | null;
  permissionMode?: TaskPermissionMode;
  nextSteps: string[];
}

export const TASK_LIST_SCOPES = ["home", "issues", "board", "automations", "project-dashboard"] as const;
export type TaskListScope = (typeof TASK_LIST_SCOPES)[number];

export function isTaskListScope(value: unknown): value is TaskListScope {
  return typeof value === "string" && (TASK_LIST_SCOPES as readonly string[]).includes(value);
}

export interface HomeUntriagedSummary {
  count: number;
  firstCreatedAt: string;
  lastCreatedAt: string;
}

export interface HomeProjectTaskSummary {
  total: number;
  progress: Record<"done" | "review" | "running" | "blocked", number>;
  updatedAt: string;
}

/** Task starts may pin a logical agent by id and let the server resolve its executor. */
export type TaskRunAssignment = Omit<RunInput["assignments"][number], "agent"> & {
  agent?: AgentName;
};

export interface TaskMutationInput {
  reviewedWorkflowVersion?: number;
  /** Associates legacy standalone work once; cannot move an existing workspace. */
  computerId?: string;
  expectedGrantIds?: string[];
  connectionGrants?: import("./connections.ts").ConnectionGrant[];
  /** Accept only the recorded work shown in this review revision. */
  reviewRevision?: string;
  collaborationStyle?: CollaborationStyle | "" | null;
  acceptancePolicy?: "human" | "automatic" | "ai";
  aiAcceptance?: RelayTask["aiAcceptance"];
  permissionMode?: TaskPermissionMode;
  blockerReason?: string;
  action?: "unblock";
  title?: string;
  description?: string;
  priority?: TaskPriority;
  /** Replaces the task's tags; an empty list clears them. */
  tags?: string[];
  /** Replaces the task's attachments; omit to preserve, [] to clear. */
  attachmentIds?: string[];
  status?: TaskStatus;
  dueDate?: string;
  isRoutine?: boolean;
  routineReporting?: import("relay-core").RoutineReporting;
  routineTriggers?: RoutineTrigger[];
  /** Owners set active or paused; only Relay sets paused_by_relay. */
  routineState?: Exclude<RoutineState, "paused_by_relay">;
  assignedAgentId?: string | null;
  assignedTeamId?: string | null;
  assignedWorkflowId?: string | null;
  /** Join or change a project before execution binds the task's workspace. */
  projectId?: string;
}

export interface TaskReviewReport {
  runId: string;
  agent: AgentName | null;
  agentId: string | null;
  agentName?: string | null;
  role: string | null;
  status: string;
  exitCode: number | null;
  completedAt: string | null;
  workStatus: string | null;
  note: string;
  evidence: string[];
  findings: string[];
  outputs?: Record<string, string>;
  outputTruncated: boolean;
  attempt?: number;
  totalAttempts?: number;
  isLatest?: boolean;
  supersededByRunId?: string;
}

export interface TaskReviewUnresolvedItem {
  kind: "finding" | "blocker" | "question" | "unfinished";
  text: string;
  runId: string;
  agentId?: string | null;
  agentName?: string | null;
  workItemId?: string;
  toWorkItemId?: string;
  status?: string;
}

export interface TaskReviewDecision {
  source: "human_decision" | "agent_report";
  id?: string | null;
  kind: string;
  text: string;
  createdAt?: string | null;
  sessionId?: string | null;
  actorUserId?: string | null;
  targetAgent?: string | null;
  runId?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  toWorkItemId?: string | null;
  roundId?: string | null;
}

export interface TaskReviewAcceptance {
  state: "accepted" | "auto_completed" | "ai_passed" | "reviewing" | "reworking" | "pending_review" | "not_submitted";
  policy: "human" | "automatic" | "ai";
  feedback?: string;
  acceptedByUserId?: string;
  acceptedAt?: string;
  reviewRevision?: string;
}

export interface TaskReviewMissingEvidence {
  kind: "no_reports" | "report_evidence" | "expected_artifacts";
  runId?: string;
  agentId?: string | null;
  agentName?: string | null;
}

export interface TaskReviewPreviousRound {
  roundId: string;
  status: string;
  completedAt: string | null;
  reportCount: number;
  artifactCount: number;
  reports: TaskReviewReport[];
}

export interface TaskReviewArtifact extends ArtifactIndexItem {
  snapshotSkipped?: string | null;
  isLatestAttempt?: boolean;
  attempt?: number;
  totalAttempts?: number;
}

export interface TaskReview {
  reworkAgentId?: string;
  requiredArtifactPaths?: string[];
  missingArtifactPaths?: string[];
  sourceDiscussion?: { threadId: string; roundId: string; topic: string; timestamp: string };
  taskId: string;
  revision: string;
  status: TaskStatus;
  canAccept: boolean;
  goal: string;
  description: string;
  sessionId: string | null;
  roundId: string | null;
  criteria: string[];
  expectedOutputs?: string[];
  reports: TaskReviewReport[];
  supersededReports?: TaskReviewReport[];
  previousRounds?: TaskReviewPreviousRound[];
  artifacts: TaskReviewArtifact[];
  unresolvedItems?: TaskReviewUnresolvedItem[];
  decisions?: TaskReviewDecision[];
  agentReportStatus?: "missing" | "blocked" | "continue" | "done" | "failed" | "cancelled" | "running" | "unreported";
  acceptance?: TaskReviewAcceptance;
  verification: "not_recorded" | "pending" | TaskVerificationResult["status"];
  verificationCheck?: TaskVerificationCheck;
  verificationResult?: TaskVerificationResult;
  missing: string[];
  missingEvidence?: TaskReviewMissingEvidence[];
}

export interface CreateTaskInput extends TaskMutationInput {
  requiredArtifactPaths?: string[];
  temporaryWorkflowSteps?: import("./agents.ts").WorkflowStep[];
  title: string;
  /** Omitted for Computer-scoped work or a legacy unplaced issue. */
  projectId?: string;
}

export interface StartTaskResponse {
  task: RelayTask;
  session: RelaySession | null;
  dispatch: {
    state: "started" | "queued" | "rejected";
    code?: string;
    message?: string;
  };
}

export interface ReviewedWorkflow {
  id: string;
  name: string;
  version: number;
  workflowSteps: import("./agents.ts").WorkflowStep[];
}

export interface TaskWorkflowReview {
  taskId: string;
  reviewed: ReviewedWorkflow;
  current: ReviewedWorkflow;
  canConfirm: boolean;
}

import type { AgentName } from "./state.js";
import type { PermissionAnswers, PermissionQuestionItem, TaskVerificationCheck, TaskVerificationResult } from "./daemon-node-protocol.js";
import { sanitizeNextSteps } from "./next-steps.js";
import { mergeTokenUsage, type TokenUsage } from "./token-usage.js";
import type { CodexCollaborationEvent } from "./codex-collaboration.js";

export type AgentRole =
  | "implementer"
  | "frontend_engineer"
  | "backend_engineer"
  | "fullstack_engineer"
  | "reviewer"
  | "planner"
  | "tester"
  | "fixer"
  | "researcher"
  | "product_manager"
  | "data"
  | "designer"
  | "security"
  | "performance"
  | "writer"
  | "devops"
  | "operations";

export type AgentRoleLevel = "junior" | "senior";
export type SessionStatus = "running" | "waiting_for_human" | "completed" | "failed" | "cancelled";

/** Goal outcome, independent of whether the execution process has ended.
 * Agent reports are claims; only an explicit human decision is accepted. */
export type WorkOutcome = "reported_done" | "unfinished" | "blocked" | "needs_review" | "unverified" | "accepted";
export type RelayArtifactKind = "plan" | "diff" | "review" | "test_output" | "command_log" | "summary" | "agent_output" | "workspace_file";
export type HumanDecisionKind = "approve" | "reject" | "cancel" | "rerun" | "handoff" | "mark_done";
export type WorkspaceLayout = "node-root" | "thread" | "project" | "task";

export interface CollaborationWorkResult {
  goalDecision?: { runId: string; verdict: "met" | "revise"; open?: string[]; feedback?: string };
  delegation?: { agentId: string; objective: string; context?: string; acceptanceCriteria: string[]; expectedOutputs: string[] };
  status: "done" | "continue" | "blocked";
  note?: string;
  evidence: string[];
  findings?: Array<{ workItemId: string; note: string }>;
  messages?: Array<{ kind: "question" | "answer" | "blocker" | "handoff" | "decision"; toWorkItemId?: string; toAgentId?: string; questionId?: string; inReplyTo?: string; text: string }>;
}

/** Why Relay itself started a turn that reruns the same step: to ask for the
 * report the last turn left out, or to retry a step that failed. */
export type RunFollowUp = "report_reminder" | "repair";

export interface AgentRun {
  consultation?: boolean;
  questionId?: string;
  followUp?: RunFollowUp;
  workResult?: CollaborationWorkResult;
  id: string;
  assignmentId?: string;
  workItemId?: string;
  delegationAuthority?: "conductor";
  dependsOnWorkItemIds?: string[];
  workKind?: CollaborationWorkKind;
  agent: AgentName;
  /** Logical (user) agent that ran this step. `agent` is only its executor
   * kind, which several named agents can share — this is the identity. */
  logicalAgentId?: string;
  /** Computer that executed this run; retained for legacy thread affinity. */
  daemonNodeId?: string;
  placementId?: string;
  agentVersion?: number;
  workspaceIdentity?: Record<string, unknown>;
  role?: AgentRole;
  roleLevel?: AgentRoleLevel;
  brief?: string;
  coordinator?: boolean;
  synthesizer?: boolean;
  teamSnapshot?: {
    teamId: string;
    collaborationStyle?: CollaborationStyle;
    styleFallbackFrom?: CollaborationStyle;
    workContractVersion?: 1;
    teamRevision?: string;
    memberAgentIds: string[];
    leadAgentId?: string;
  };
  teamPhase?: "discussion" | "execution" | "review";
  status: "running" | "completed" | "failed" | "cancelled";
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  agentLog?: string;
  /** Follow-up requests this step suggested; retained per run for review. */
  nextSteps?: string[];
  tokenUsage?: TokenUsage;
  /** The backend refused part of the live output; the result itself is whole. */
  outputTruncated?: boolean;
  /** The runtime CLI's own conversation id, so the run can be resumed. */
  runtimeSessionId?: string;
  runtimeInputUnconfirmed?: true;
  /** Partial streamed output from this run was rewound when the step retried. */
  rewound?: boolean;
  rewindReason?: string;
  supersededByRunId?: string;
  artifactIds: string[];
}

export interface RelayArtifact {
  id: string;
  kind: RelayArtifactKind;
  title: string;
  path: string;
  createdAt: string;
  agentRunId?: string;
  bytes?: number;
  contentType?: string;
  workspaceRelativePath?: string;
  /** Backend-side content snapshot kept for generated workspace files. */
  snapshotPath?: string;
}

export interface HumanDecision {
  id: string;
  kind: HumanDecisionKind;
  createdAt: string;
  note?: string;
  targetAgent?: AgentName;
  /** Stable logical-agent identity when the decision targets a named agent. */
  targetAgentId?: string;
  /** User who made the decision, for governance/audit attribution. */
  actorUserId?: string;
}

/**
 * A live run's runtime permission prompt, open until a person answers it or
 * its run ends (backend/relay/core/permission_requests.py is the reducer).
 */
export interface PermissionRequest {
  id: string;
  runId: string;
  agent: AgentName;
  logicalAgentId?: string;
  daemonNodeId?: string;
  /** The runtime's tool name, e.g. `Bash` or `mcp__github__create_issue`. */
  toolName: string;
  /** The tool input as JSON text, capped by the backend. */
  input: string;
  toolUseId?: string;
  /** Set when the runtime is asking the person something rather than
   *  seeking approval for an action; the person answers instead of allowing. */
  questions?: PermissionQuestionItem[];
  requestedAt: string;
}

export type PermissionDecisionKind = "allow" | "deny" | "expired";
export type ThreadPermissionMode = "ask" | "yolo";

/** How a permission prompt closed; `expired` when its run ended first. */
export interface PermissionDecision {
  requestId: string;
  runId?: string;
  daemonNodeId?: string;
  toolName: string;
  decision: PermissionDecisionKind;
  resolvedAt: string;
  note?: string;
  decidedBy?: string;
  /** The person's answers to a question prompt. */
  answers?: PermissionAnswers;
  /** The person allowed this tool always for this agent in this thread. */
  always?: boolean;
  /** Closed by such a standing grant on arrival; no person answered it. */
  grant?: boolean;
}

/**
 * A person's standing "always allow": every later prompt from `agent` (the
 * logical agent id when the run named one, else the executor) for `toolName`
 * in this thread closes `allow` on arrival. Never covers a question.
 */
export interface PermissionGrant {
  agent: string;
  toolName: string;
  grantedAt: string;
  grantedBy?: string;
}

/** How many closed prompts the snapshot remembers. */
export const PERMISSION_HISTORY_LIMIT = 50;
/** How many standing grants a thread keeps. */
export const PERMISSION_GRANTS_LIMIT = 50;

export type CollaborationPurpose = "accomplish" | "discuss" | "review";
export type CollaborationStyle = "solo" | "build_review" | "pipeline" | "lead_led";
export type CollaborationStrategy = "direct" | "room" | "review" | "coordinate";
export type CollaborationWorkKind = "coordination" | "discussion" | "planning" | "implementation" | "verification" | "review" | "repair" | "synthesis";

export interface CollaborationWorkItem {
  workItemId: string;
  assignmentId: string;
  ownerAgentId: string;
  delegationAuthority: "conductor";
  kind: CollaborationWorkKind;
  objective: string;
  dependsOnWorkItemIds: string[];
  required: boolean;
  acceptanceCriteria?: string[];
  expectedOutputs?: string[];
}

export interface CollaborationRoundManifest {
  goalMode?: { goalId: string; driver: "relay" | "codex" | "claude" | "antigravity" | "opencode" | "grok"; criteria: string[]; iteration: number; maxRounds?: number; deadlineMs: number; feedback?: string };
  participantNames?: Record<string, string>;
  deliberation?: { mode?: "independent" | "open"; conversational?: boolean; summaryOfRoundId?: string; arbiterAgentId?: string; maxRounds?: number };
  delegation?: {
    id: string;
    requestedByAgentId: string;
    targetAgentId: string;
    requesterAssignmentId: string;
    childAssignmentId: string;
    resumeAssignmentId: string;
    objective: string;
    context?: string;
    acceptanceCriteria: string[];
    expectedOutputs: string[];
  };
  parentRoundId?: string;
  /** Absent on legacy rounds; task links do not imply execution ownership. */
  workScope?: { kind: "thread" } | { kind: "task"; taskId: string };
  /** Absent only on rounds persisted before the conductor contract shipped. */
  contract?: {
    name: "relay.collaboration.round";
    version: number;
  };
  collaborationId: string;
  roundId: string;
  source: string;
  purpose: CollaborationPurpose;
  strategy: CollaborationStrategy;
  /** Legacy manifests without a style ran Lead-led. */
  style?: CollaborationStyle;
  styleFallbackFrom?: CollaborationStyle;
  address:
    | { kind: "room" }
    | { kind: "members"; agentIds: string[] };
  teamSnapshot?: AgentRun["teamSnapshot"];
  assignments: Array<{
    assignmentId: string;
    agentId: string;
    mode?: "action" | "ask" | "review";
    phase?: AgentRun["teamPhase"];
    role?: AgentRole;
    roleLevel?: AgentRoleLevel;
    brief?: string;
    coordinator?: boolean;
    synthesizer?: boolean;
    discussionReply?: boolean;
  }>;
  sourceOwnership?: { revision: number; roundId: string | null };
  sourceTaskRevision?: number;
  /** Durable task claim for actions after the round's request is pruned. */
  taskExecutionOwner?: { requestId: string; revision: number };
  handoffContext?: {
    receipt?: {
      contract: { name: "relay.handoff.receipt"; version: 1 };
      workScope: { kind: "thread" } | { kind: "task"; taskId: string };
      workDefinition: { objective: string; requirements: string; currentRequest: string; handoffInstruction: string };
      source: { runId: string | null; assignmentId: string | null; sessionEventId: string | null; taskEventId: string | null; taskEventCount: number | null };
      targetAssignmentId: string;
      /** Only historical receipts carry structured checkpoints. */
      checkpoint?: {
        status: "missing" | "snapshot_missing" | "invalid" | "stale" | "recorded";
        path: string;
        artifactId?: string;
        sha256?: string | null;
        claims?: { assignmentId: string; completed?: string[]; pending?: string[]; blockers?: string[]; failedApproaches?: string[]; verification?: string[]; dirtyFiles?: string[]; workspaceRevision?: string; nextAction?: string };
      };
      workspace: {
        computerId: string | null; layout: string; subpath: string | null;
        artifacts: Array<{ artifactId: string; path: string; sha256: string | null }>;
        coverage: "partial"; referencesOmitted: boolean;
      };
      verificationRequired: true;
    };
    contract: { name: "relay.handoff.context"; version: 1 | 2 | 3 | 4 };
    assignmentId: string;
    targetAgentId: string | null;
    targetExecutor: string;
    targetDisplayName: string | null;
    decisionId?: string;
    sourceAgentId?: string;
    sourceEventCount: number;
    sourceEventId: string | null;
    sourceRunId: string | null;
    sourceAssignmentId?: string | null;
    originalObjective?: string;
    requirements?: string;
    workspaceEvidence?: {
      artifacts: Array<{ artifactId: string; path: string; sha256: string | null }>;
      referencesOmitted: boolean;
    };
    computerId: string | null;
    workspaceLayout: string;
    workspaceSubpath: string | null;
    progressFile: string;
    objective: string;
    note: string;
    priorContext: string;
    truncated: boolean;
  };
  completionPolicy: string;
  workGraph?: {
    contract: {
      name: "relay.collaboration.work-graph";
      version: number;
    };
    items: CollaborationWorkItem[];
    completion: {
      kind: "all_required" | "synthesize";
      resultOwnerWorkItemId?: string;
    };
    delegationPolicy: {
      authority: "conductor";
      policy: "sequential-role-delegation-v1" | "lead-plan-v1";
    };
  };
}

export interface ExecutionStatus {
  phase: "queued" | "starting" | "running" | "stopping" | "unresponsive" | "finalizing" | "terminal" | "recovery_required";
  executionConfirmed: boolean;
  startingRunId?: string | null;
  /** Effective mode for the command currently associated with this execution. */
  permissionMode?: ThreadPermissionMode;
  /** Daemon heartbeat liveness; independent of execution ownership or exit. */
  computerOnline?: boolean | null;
  deletionRequested: boolean;
  canDelete: boolean;
  canRetrySave?: boolean;
  canReportGone?: boolean;
  blockingReason: string | null;
  lastConfirmedAt: string | null;
  /** When a `queued` run was admitted; null in every other phase. */
  queuedAt?: string | null;
  /** Whether the backend still observed this queue after the startup grace. */
  queueWaitConfirmed?: boolean;
  nextRecoveryAt: string | null;
}

export interface ThreadMessageQueue {
  messages: {
    id: string; text: string; addressAgentIds?: string[]; addressTeamId?: string;
    deliveryUnknown?: boolean; revision?: number;
  }[];
  removed?: { message: ThreadMessageQueue["messages"][number]; beforeId: string | null };
  paused: boolean;
  sending?: string;
  leaseUntil?: string;
  sendRequested?: boolean;
  error?: string;
}

/** One saved step of a Project workflow Team (`backend/relay/core/team_workflows.py`). */
export interface WorkflowStepDefinition {
  id: string;
  name: string;
  agentId: string;
  instructions: string;
  expectedOutputs?: string[];
  acceptanceCriteria: string[];
  /** @deprecated Legacy metadata; new workflow steps have no classification. */
  kind?: "work" | "deployment";
  requiresApproval: boolean;
  maxRetries?: number;
  maxContinuations?: number;
  continuationMinutes?: number;
  continuationTokens?: number;
  /** On a revise verdict, repeat from this earlier step through this review. */
  repeatOnChanges?: { fromStepId: string; maxIterations: number };
  /** @deprecated The original four-step parallel Workflow format. */
  parallelWithPrevious?: boolean;
  /** Join the previous stage, or form an independent review stage. */
  executionMode?: "parallel" | "review";
  verificationCheck?: TaskVerificationCheck;
}

/** One frozen attempt of a step. `workItemId` is stable per step;
 *  `assignmentId` and `workflowAttempt` change with every retry. */
export interface WorkflowAssignment {
  workflowRunId: string;
  workflowStepId: string;
  workflowAttempt: number;
  maxRetries?: number;
  maxContinuations?: number;
  continuationMinutes?: number;
  continuationTokens?: number;
  assignmentId: string;
  workItemId: string;
  agentId?: string;
  agent?: AgentName;
  agentDisplayName?: string;
  workOwnerAgentId: string;
  workObjective: string;
  dependsOnWorkItemIds?: string[];
  workflowReadOnly?: boolean;
  workflowStageId?: string;
  workflowReview?: boolean;
  awaitApproval: boolean;
  expectedOutputs: string[];
  acceptanceCriteria: string[];
  workflowSnapshot?: { id: string; teamId?: string | null; projectId?: string; workflowSteps?: WorkflowStepDefinition[] } & Record<string, unknown>;
  teamSnapshot?: { id: string; name?: string; projectId?: string; workflowSteps?: WorkflowStepDefinition[] } & Record<string, unknown>;
}

/** The recorded result of one finished attempt. */
export interface WorkflowAttemptResult {
  workflowStepId: string;
  workflowAttempt: number;
  assignmentId: string;
  runId: string;
  commandId: string;
  timestamp: string;
  loopIteration?: number;
  observedExit?: true;
  autoRetry?: number;
  autoContinue?: number;
  continuationCount?: number;
  continuationPause?: "limit" | "stalled" | "pause" | "budget";
  requiredBudget?: { extraMinutes?: number; extraTokens?: number };
  stalledCount?: number;
  inputAssignmentIds?: string[];
  /** `question`: the step stopped to ask its owner; it reruns with the answer. */
  status: "succeeded" | "blocked" | "question";
  reason?: string;
  outputs: Record<string, string>;
  /** What a `question` result asked the owner. */
  question?: string;
  /** Answers a `question` result offered, when it was a choice. */
  options?: string[];
  /** Optional per-option consequences aligned by index with `options`. */
  optionEffects?: string[];
  evidence?: string[];
  note?: string;
  verificationResult?: TaskVerificationResult;
  /** Follow-up requests this attempt suggested; retained after advancement. */
  nextSteps?: string[];
}

/** The ledger fields every owner decision binds to. */
export interface WorkflowAttemptBinding {
  workflowRunId: string;
  workflowStepId: string;
  workflowAttempt: number;
  assignmentId: string;
  expectedRevision: number;
}

export interface WorkflowDecisionRecord extends WorkflowAttemptBinding {
  id?: string;
  kind: "approve" | "reject" | "retry" | "cancel" | "answer" | "rework" | "pause" | "resume" | "guide";
  redoStepId?: string;
  extraMinutes?: number;
  extraTokens?: number;
  /** The owner's answer to the step's question, on an `answer` decision. */
  answer?: string;
  actorUserId?: string;
  actorBotId?: string;
  timestamp?: string;
}

export type WorkflowRunStatus = "awaiting_approval" | "awaiting_input" | "ready" | "blocked" | "completed" | "cancelled";

/** A frozen Workflow Run, materialized from `workflow.*` events
 *  (`backend/relay/collaboration/workflow_events.py`). */
export interface WorkflowRun {
  taskId?: string;
  taskGoal?: string;
  projectSnapshot?: Record<string, unknown>;
  workflowRunId: string;
  teamSnapshot: NonNullable<WorkflowAssignment["teamSnapshot"]>;
  workflowSnapshot?: WorkflowAssignment["workflowSnapshot"];
  assignments: WorkflowAssignment[];
  currentIndex: number;
  revision: number;
  status: WorkflowRunStatus;
  gateDecisions: WorkflowDecisionRecord[];
  recoveryDecisions?: WorkflowDecisionRecord[];
  interruptions?: Array<WorkflowAttemptBinding & { actorUserId?: string; timestamp?: string }>;
  attemptResults?: WorkflowAttemptResult[];
  loop?: { startIndex: number; reviewIndex: number; iteration: number; maxIterations: number };
  admissionError?: string;
  parallelAdmissionErrors?: Record<string, string>;
  parallelDelivery?: Record<string, "queued" | "running">;
  parallelSteps?: Record<string, "pending" | "ready" | "awaiting_approval" | "awaiting_input" | "blocked" | "succeeded">;
  startedAt: string;
}

export interface RelaySession {
  /** Frozen Project workflow runs; at most one is open at a time. */
  workflowRuns?: WorkflowRun[];
  activeWorkflowRunId?: string;
  messageQueue?: ThreadMessageQueue;
  execution?: ExecutionStatus;
  deletionRequestedAt?: string;
  deletionRequestedBy?: string;
  id: string;
  workspacePath: string;
  /** Missing on historical sessions, which retain the legacy node-root layout. */
  workspaceLayout?: WorkspaceLayout;
  /** Stable project identity when several threads share one project workspace. */
  projectId?: string;
  /** The Task that originated this Thread. */
  originTaskId?: string;
  /** This Project Conversation defaults to the current Project Bot. */
  projectLeadDiscussion?: true;
  chatProvider?: "feishu" | "telegram";
  /** Whether this Thread is pinned in its Project's Discussions. */
  discussionPinned?: boolean;
  /** Relative directory below the Computer's configured workspace root. */
  workspaceSubpath?: string;
  /** Daemon node selected as this thread's immutable runtime boundary. */
  daemonNodeId?: string;
  /** Stable managed Computer identity; survives daemon runtime replacement. */
  managedNodeId?: string;
  /** Stable Computer identity; daemon node IDs may be replaced. */
  computerId?: string;
  /** User who owns this session; their agent runs the work on their behalf. */
  ownerUserId?: string;
  /** Named Team that originated this session, retained as immutable provenance. */
  teamId?: string;
  /** Optional human-set label for the conversation; falls back to taskGoal when unset. */
  title?: string;
  taskGoal: string;
  participants: string[];
  /** Agents in this thread's room. Seeded from the thread's first agent and
   *  grown by `@` mentions; membership only ever grows. */
  participantAgentIds?: string[];
  status: SessionStatus;
  phase: string;
  createdAt: string;
  updatedAt: string;
  currentAgent?: AgentName;
  pendingDecision?: "feedback";
  /** The owner's Thread override. An unset mode inherits the run's Task policy. */
  permissionMode?: ThreadPermissionMode;
  /** Runtime permission prompts a live run is waiting on. */
  permissionRequests?: PermissionRequest[];
  /** How recent prompts closed, newest last. */
  permissionDecisions?: PermissionDecision[];
  /** Tools a person allowed always for an agent in this thread. */
  permissionGrants?: PermissionGrant[];
  agentRuns: AgentRun[];
  artifacts: RelayArtifact[];
  /**
   * How many workspace files this session produced.
   *
   * Summary-derived: the thread list reports the count without the artifact
   * records, and a session the client has only seen as a summary carries
   * `artifacts: []`. Surfaces that only need the number (the backlog's result
   * line) read this; anything that needs the files themselves reads
   * `artifacts` from the full session.
   */
  workspaceArtifactCount?: number;
  /** Backend indexing projection: pending/indexed/failed count batches;
   * overflow counts files beyond each run's first 200-item batch. */
  artifactIndexStatus?: { pending: number; indexed: number; failed: number; overflow: number };
  decisions: HumanDecision[];
  collaborationRounds: CollaborationRoundManifest[];
  /** Monotonic count of authoritative collaboration rounds. */
  collaborationRevision?: number;
  activeCollaborationId?: string;
  activeRoundId?: string;
  discussionPaused?: boolean;
  discussionEnd?: {
    roundId: string;
    reason: "natural" | "reply_limit" | "queued_message" | "stopped";
    unanswered: string[];
  };
  events: RelayEvent[];
  finalOutcome?: string;
  workOutcome?: WorkOutcome;
  /** What a blocked round asked its human, set while the thread waits. */
  inputQuestion?: string;
  /** Answers a blocked round offered its human, set while the thread waits. */
  inputOptions?: string[];
  /** Optional per-option consequences aligned by index with `inputOptions`. */
  inputOptionEffects?: string[];
  /** Acceptance-gate reasons the question stood in front of. */
  inputNotes?: string[];
  /** Follow-up requests the finished turn suggested; any new activity retires them. */
  nextSteps?: string[];
  archived?: boolean;
  tokenUsage?: TokenUsage;
}

export type RelayEvent =
  | { id: string; type: "automation.report"; sessionId: string; timestamp: string; text: string; occurrenceId: string; reportId: string }
  | { id: string; type: "discussion.pause"; sessionId: string; timestamp: string; roundId: string; paused: boolean; actorUserId: string }
  | { id: string; type: "session.queue"; sessionId: string; timestamp: string; queue: ThreadMessageQueue }
  | {
      id: string;
      type: "agent.skills";
      sessionId: string;
      timestamp: string;
      runId: string;
      agent: AgentName;
      skillsDelivered: Array<{ skillId: string; slug: string; revisionId: string; assignmentMode: "required" | "optional" }>;
      skillsSkipped: Array<{ skillId: string; slug?: string; reason: string }>;
    }
  | {
      id: string;
      type: "system.notice";
      sessionId: string;
      timestamp: string;
      runId: string;
      agent: AgentName;
      text: string;
      reason: "skills-skipped";
      skillsSkipped: Array<{ skillId: string; slug?: string; reason: string }>;
    }
  | {
      id: string;
      type: "session.created";
      attachments?: import("./daemon-node-protocol.js").ThreadImageAttachment[];
      sessionId: string;
      timestamp: string;
      workspacePath: string;
      workspaceLayout?: WorkspaceLayout;
      projectId?: string;
      originTaskId?: string;
      projectLeadDiscussion?: true;
      chatProvider?: RelaySession["chatProvider"];
      workspaceSubpath?: string;
      computerId?: string;
      daemonNodeId?: string;
      managedNodeId?: string;
      ownerUserId?: string;
      teamId?: string;
      taskGoal: string;
      participants: string[];
    }
  | {
      id: string;
      type: "user.message";
      attachments?: import("./daemon-node-protocol.js").ThreadImageAttachment[];
      sessionId: string;
      timestamp: string;
      text: string;
      actorUserId?: string;
    }
  | {
      /** What the person told a run while it worked; it reached the run without stopping it. Not a new turn. */
      id: string;
      type: "user.live_message";
      sessionId: string;
      timestamp: string;
      text: string;
      runId: string;
      agent: AgentName;
      delivery: import("./agents.js").LiveMessageDelivery;
      logicalAgentId?: string;
      actorUserId?: string;
    }
  | {
      id: string;
      type: "session.status";
      sessionId: string;
      timestamp: string;
      status: SessionStatus;
      phase: string;
      pendingDecision?: RelaySession["pendingDecision"];
    }
  | {
      id: string;
      type: "collaboration.delivery";
      sessionId: string;
      timestamp: string;
      roundId: string;
      assignmentId: string;
      runId: string;
      status: "queued" | "running";
    }
  | {
      id: string;
      type: "collaboration.round.started";
      sessionId: string;
      timestamp: string;
      manifest: CollaborationRoundManifest;
    }
  | {
      id: string;
      type: "agent.started";
      consultation?: boolean;
      questionId?: string;
      followUp?: RunFollowUp;
      sessionId: string;
      timestamp: string;
      runId: string;
      assignmentId?: string;
      workItemId?: string;
      delegationAuthority?: "conductor";
      dependsOnWorkItemIds?: string[];
      workKind?: CollaborationWorkKind;
      agent: AgentName;
      /** Logical (user) agent dispatched for this run; absent on legacy
       * runs and workflow dispatches that name only an executor kind. */
      logicalAgentId?: string;
      placementId?: string;
      daemonNodeId?: string;
      managedNodeId?: string;
      agentVersion?: number;
      workspaceIdentity?: Record<string, unknown>;
      role?: AgentRole;
      roleLevel?: AgentRoleLevel;
      brief?: string;
      coordinator?: boolean;
      synthesizer?: boolean;
      teamSnapshot?: AgentRun["teamSnapshot"];
      teamPhase?: AgentRun["teamPhase"];
    }
  | {
      id: string;
      type: "agent.output";
      sessionId: string;
      timestamp: string;
      runId: string;
      agent: AgentName;
      stream: "stdout" | "stderr";
      text: string;
      sequence?: number;
    }
  | {
      id: string;
      type: "agent.output.batch";
      sessionId: string;
      timestamp: string;
      runId: string;
      agent: AgentName;
      runtimeStarted?: boolean;
      entries: Array<{
        stream: "stdout" | "stderr";
        text: string;
        sequence: number;
      }>;
    }
  | {
      id: string;
      type: "agent.tasks_referenced";
      sessionId: string;
      timestamp: string;
      runId: string;
      agent: AgentName;
      taskIds: string[];
    }
  | {
      id: string;
      type: "agent.collaboration";
      sessionId: string;
      timestamp: string;
      runId: string;
      assignmentId?: string;
      logicalAgentId?: string;
      collaborationScope?: "assignment";
      agent: AgentName;
      sequence: number;
      collaboration: CodexCollaborationEvent;
    }
  | {
      id: string;
      type: "artifact.created";
      sessionId: string;
      timestamp: string;
      artifact: RelayArtifact;
    }
  | {
      id: string;
      type: "human.decision";
      sessionId: string;
      timestamp: string;
      decision: HumanDecision;
      discussionEnd?: RelaySession["discussionEnd"];
    }
  | {
      id: string;
      type: "agent.permission_requested";
      sessionId: string;
      timestamp: string;
      request: Omit<PermissionRequest, "requestedAt">;
    }
  | {
      id: string;
      type: "agent.permission_resolved";
      sessionId: string;
      timestamp: string;
      requestId: string;
      /** `expired` when the daemon withdrew the prompt (its runtime gave up
       *  or the deadline passed) rather than a person answering it. */
      decision: PermissionDecisionKind;
      note?: string;
      answers?: PermissionAnswers;
      /** An `allow` that also grants the tool for later prompts. */
      always?: boolean;
      /** Closed by a standing grant rather than a person. */
      grant?: boolean;
      /** Automatically allowed by the Thread or Task permission mode. */
      permissionMode?: "yolo";
      actorUserId?: string;
    }
  | {
      id: string;
      type: "session.permission_mode";
      sessionId: string;
      timestamp: string;
      mode: ThreadPermissionMode;
      actorUserId: string;
    }
  | {
      id: string;
      type: "agent.completed";
      workResult?: CollaborationWorkResult;
      sessionId: string;
      timestamp: string;
      runId: string;
      assignmentId?: string;
      agent: AgentName;
      status: AgentRun["status"];
      exitCode: number;
      agentLog?: string;
      nextSteps?: string[];
      tokenUsage?: TokenUsage;
      outputTruncated?: boolean;
      runtimeSessionId?: string;
      runtimeInputUnconfirmed?: true;
    }
  | {
      id: string;
      type: "agent.stream.rewound";
      sessionId: string;
      timestamp: string;
      runId: string;
      reason: string;
      supersededByRunId?: string;
    }
  | {
      id: string;
      type: "session.completed";
      sessionId: string;
      timestamp: string;
      outcome: string;
      workOutcome?: WorkOutcome;
      inputQuestion?: string;
      inputOptions?: string[];
      inputOptionEffects?: string[];
      inputNotes?: string[];
      discussionEnd?: RelaySession["discussionEnd"];
      /** Set only when nobody is being waited on. */
      nextSteps?: string[];
    }
  | {
      id: string;
      type: "session.failed";
      sessionId: string;
      timestamp: string;
      outcome: string;
    }
  | {
      id: string;
      type: "session.archived";
      sessionId: string;
      timestamp: string;
    }
  | {
      id: string;
      type: "session.runtime_affinity";
      sessionId: string;
      timestamp: string;
      managedNodeId: string;
    }
  | {
      id: string;
      type: "session.deletion_rejected";
      sessionId: string;
      timestamp: string;
      reason: "thread_required_by_task";
    }
  | {
      id: string;
      type: "session.deletion_requested";
      sessionId: string;
      timestamp: string;
      requestedBy: string;
    }
  | {
      id: string;
      type: "session.renamed";
      sessionId: string;
      timestamp: string;
      title: string;
    }
  | { id: string; type: "session.discussion_pin_changed"; sessionId: string; timestamp: string; pinned: boolean }
  | { id: string; type: "workflow.started"; sessionId: string; timestamp: string; assignments: WorkflowAssignment[]; actorUserId?: string; taskId?: string; taskGoal?: string; projectSnapshot?: Record<string, unknown> }
  | ({ id: string; type: "workflow.gate_decided"; sessionId: string; timestamp: string; kind: "approve" | "reject"; actorUserId: string } & WorkflowAttemptBinding)
  | ({ id: string; type: "workflow.step_delivery"; sessionId: string; timestamp: string; delivery: "queued" | "running" } & WorkflowAttemptBinding)
  | ({ id: string; type: "workflow.step_finished"; sessionId: string; timestamp: string; terminalEvent: Record<string, unknown>; reportDiagnostics?: true; optionalReport?: true; observedExit?: boolean } & WorkflowAttemptBinding)
  | ({ id: string; type: "workflow.recovery_decided"; sessionId: string; timestamp: string } & WorkflowAttemptBinding & (
      | { kind: "retry" | "cancel" | "answer" | "rework" | "pause" | "resume" | "guide"; answer?: string; extraMinutes?: number; extraTokens?: number; redoStepId?: string; actorUserId: string }
      | { kind: "retry"; actorBotId: string }
    ))
  | ({ id: string; type: "workflow.interrupted"; sessionId: string; timestamp: string; actorUserId: string } & WorkflowAttemptBinding)
  | ({ id: string; type: "workflow.admission_blocked"; sessionId: string; timestamp: string; reason: string } & WorkflowAttemptBinding);

export function nowIso(): string {
  return new Date().toISOString();
}

export function newRelayId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function relayEvent<T extends RelayEvent["type"]>(
  type: T,
  sessionId: string,
  payload: Omit<Extract<RelayEvent, { type: T }>, "id" | "type" | "sessionId" | "timestamp">,
): Extract<RelayEvent, { type: T }> {
  return {
    id: newRelayId("evt"),
    type,
    sessionId,
    timestamp: nowIso(),
    ...payload,
  } as Extract<RelayEvent, { type: T }>;
}

/** A completed session's question for its human; any other transition drops it. */
function applyInputRequest(
  session: RelaySession,
  event: { inputQuestion?: string; inputOptions?: string[]; inputOptionEffects?: string[]; inputNotes?: string[]; nextSteps?: string[] },
): void {
  clearInputRequest(session);
  if (event.inputQuestion) session.inputQuestion = event.inputQuestion;
  if (event.inputOptions?.length) session.inputOptions = [...event.inputOptions];
  if (event.inputOptionEffects?.length) session.inputOptionEffects = [...event.inputOptionEffects];
  if (event.inputNotes?.length) session.inputNotes = [...event.inputNotes];
  const nextSteps = sanitizeNextSteps(event.nextSteps);
  if (nextSteps.length) session.nextSteps = nextSteps;
}

/** Close the open prompts of `runId` (or every one) — their run is gone. */
function expirePermissionRequests(session: RelaySession, timestamp: string, runId?: string): void {
  for (const request of session.permissionRequests ?? []) {
    if (runId === undefined || request.runId === runId) {
      closePermissionRequest(session, request, { decision: "expired", resolvedAt: timestamp });
    }
  }
}

function closePermissionRequest(
  session: RelaySession,
  request: PermissionRequest,
  outcome: Pick<PermissionDecision, "decision" | "resolvedAt" | "note" | "decidedBy" | "answers" | "always" | "grant">,
): void {
  const remaining = (session.permissionRequests ?? []).filter((item) => item.id !== request.id);
  if (remaining.length) session.permissionRequests = remaining;
  else delete session.permissionRequests;
  session.permissionDecisions = [
    ...(session.permissionDecisions ?? []),
    {
      requestId: request.id,
      runId: request.runId,
      ...(request.daemonNodeId ? { daemonNodeId: request.daemonNodeId } : {}),
      toolName: request.toolName,
      ...outcome,
    },
  ].slice(-PERMISSION_HISTORY_LIMIT);
}

/** Who a grant speaks for; mirrors `permission_grant_agent` in the backend. */
export function permissionGrantAgent(request: Pick<PermissionRequest, "agent" | "logicalAgentId">): string {
  return request.logicalAgentId || request.agent;
}

function grantPermission(session: RelaySession, request: PermissionRequest, grantedAt: string, grantedBy?: string): void {
  if (request.questions?.length) return;
  const agent = permissionGrantAgent(request);
  const grants = session.permissionGrants ?? [];
  if (grants.some((grant) => grant.agent === agent && grant.toolName === request.toolName)) return;
  session.permissionGrants = [
    ...grants,
    { agent, toolName: request.toolName, grantedAt, ...(grantedBy ? { grantedBy } : {}) },
  ].slice(-PERMISSION_GRANTS_LIMIT);
}

function clearInputRequest(session: RelaySession): void {
  delete session.inputQuestion;
  delete session.inputOptions;
  delete session.inputOptionEffects;
  delete session.inputNotes;
  delete session.nextSteps;
  delete session.discussionEnd;
}

export function materializeEvents(events: RelayEvent[]): RelaySession {
  const created = events.find((event): event is Extract<RelayEvent, { type: "session.created" }> => event.type === "session.created");
  if (!created) throw new Error("Relay session event log is missing session.created.");
  const session: RelaySession = {
    id: created.sessionId,
    workspacePath: created.workspacePath,
    ...(created.workspaceLayout ? { workspaceLayout: created.workspaceLayout } : {}),
    ...(created.projectId ? { projectId: created.projectId } : {}),
    ...(created.originTaskId ? { originTaskId: created.originTaskId } : {}),
    ...(created.chatProvider ? { chatProvider: created.chatProvider } : {}),
    ...(created.projectLeadDiscussion ? { projectLeadDiscussion: true } : {}),
    ...(created.daemonNodeId ? { daemonNodeId: created.daemonNodeId } : {}),
    ...(created.managedNodeId ? { managedNodeId: created.managedNodeId } : {}),
    ...(created.ownerUserId ? { ownerUserId: created.ownerUserId } : {}),
    ...(created.teamId ? { teamId: created.teamId } : {}),
    taskGoal: created.taskGoal,
    participants: created.participants,
    status: "running",
    phase: "created",
    createdAt: created.timestamp,
    updatedAt: created.timestamp,
    agentRuns: [],
    artifacts: [],
    decisions: [],
    collaborationRounds: [],
    collaborationRevision: 0,
    events: [],
    archived: false,
  };

  for (const event of events) {
    session.events.push(event);
    if (event.type === "agent.tasks_referenced") continue;
    if (event.type === "session.discussion_pin_changed") {
      session.discussionPinned = event.pinned;
      continue;
    }
    session.updatedAt = event.timestamp;
    if (event.type === "session.queue") {
      session.messageQueue = event.queue;
    } else if (event.type === "session.status") {
      session.status = event.status;
      session.phase = event.phase;
      session.pendingDecision = event.pendingDecision;
      if (!event.pendingDecision) delete session.pendingDecision;
      if (event.status !== "completed" && event.status !== "failed") {
        delete session.finalOutcome;
        delete session.workOutcome;
        clearInputRequest(session);
      }
    } else if (event.type === "collaboration.round.started") {
      if (!session.collaborationRounds.some((round) => round.roundId === event.manifest.roundId)) {
        session.collaborationRounds.push(event.manifest);
      }
      session.collaborationRevision = session.collaborationRounds.length;
      session.activeCollaborationId = event.manifest.collaborationId;
      session.activeRoundId = event.manifest.roundId;
      delete session.discussionPaused;
      delete session.discussionEnd;
    } else if (event.type === "discussion.pause") {
      if (event.roundId === session.activeRoundId) session.discussionPaused = event.paused;
    } else if (event.type === "agent.started") {
      delete session.workOutcome;
      clearInputRequest(session);
      // Threads created before node pinning adopt the computer their first
      // stamped run executed on.
      if (event.daemonNodeId && !session.daemonNodeId) session.daemonNodeId = event.daemonNodeId;
      if (event.managedNodeId && !session.managedNodeId) session.managedNodeId = event.managedNodeId;
      session.status = "running";
      session.phase = event.agent;
      session.currentAgent = event.agent;
      session.agentRuns.push({
        id: event.runId,
        ...(event.consultation ? { consultation: true } : {}),
        ...(event.questionId ? { questionId: event.questionId } : {}),
        ...(event.followUp ? { followUp: event.followUp } : {}),
        ...(event.assignmentId ? { assignmentId: event.assignmentId } : {}),
        ...(event.workItemId ? { workItemId: event.workItemId } : {}),
        ...(event.delegationAuthority ? { delegationAuthority: event.delegationAuthority } : {}),
        ...(event.dependsOnWorkItemIds ? { dependsOnWorkItemIds: event.dependsOnWorkItemIds } : {}),
        ...(event.workKind ? { workKind: event.workKind } : {}),
        agent: event.agent,
        ...(event.logicalAgentId ? { logicalAgentId: event.logicalAgentId } : {}),
        ...(event.role ? { role: event.role } : {}),
        ...(event.roleLevel ? { roleLevel: event.roleLevel } : {}),
        ...(event.placementId ? { placementId: event.placementId } : {}),
        ...(event.daemonNodeId ? { daemonNodeId: event.daemonNodeId } : {}),
        ...(event.agentVersion !== undefined ? { agentVersion: event.agentVersion } : {}),
        ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
        ...(event.brief ? { brief: event.brief } : {}),
        ...(event.coordinator ? { coordinator: true } : {}),
        ...(event.synthesizer ? { synthesizer: true } : {}),
        ...(event.teamSnapshot ? { teamSnapshot: event.teamSnapshot } : {}),
        ...(event.teamPhase ? { teamPhase: event.teamPhase } : {}),
        status: "running",
        startedAt: event.timestamp,
        artifactIds: [],
      });
    } else if (event.type === "agent.completed") {
      const run = session.agentRuns.find((item) => item.id === event.runId);
      if (run) {
        run.status = event.status;
        run.completedAt = event.timestamp;
        run.exitCode = event.exitCode;
        if (event.workResult) run.workResult = event.workResult;
        if (event.agentLog !== undefined) run.agentLog = event.agentLog;
        if (event.nextSteps !== undefined) run.nextSteps = sanitizeNextSteps(event.nextSteps);
        if (event.tokenUsage) run.tokenUsage = event.tokenUsage;
        if (event.runtimeSessionId) run.runtimeSessionId = event.runtimeSessionId;
        if (event.runtimeInputUnconfirmed) run.runtimeInputUnconfirmed = true;
      }
      session.tokenUsage = mergeTokenUsage(session.agentRuns.map((item) => item.tokenUsage));
      session.currentAgent = undefined;
      expirePermissionRequests(session, event.timestamp, event.runId);
      session.phase = event.status === "completed"
        ? "agent_completed"
        : event.status === "cancelled" ? "cancelled" : "agent_failed";
    } else if (event.type === "agent.stream.rewound") {
      const run = session.agentRuns.find((item) => item.id === event.runId);
      if (run) {
        run.rewound = true;
        if (event.reason) run.rewindReason = event.reason;
        if (event.supersededByRunId) run.supersededByRunId = event.supersededByRunId;
        if (run.status === "running") {
          run.status = "cancelled";
          run.completedAt = event.timestamp;
        }
      }
      expirePermissionRequests(session, event.timestamp, event.runId);
    } else if (event.type === "artifact.created") {
      session.artifacts.push(event.artifact);
      if (event.artifact.agentRunId) {
        const run = session.agentRuns.find((item) => item.id === event.artifact.agentRunId);
        run?.artifactIds.push(event.artifact.id);
      }
    } else if (event.type === "human.decision") {
      session.decisions.push(event.decision);
      if (event.decision.kind === "handoff" && event.decision.targetAgent) {
        session.currentAgent = event.decision.targetAgent;
      }
      if (event.decision.kind === "cancel") {
        session.status = "cancelled";
        session.phase = "cancelled";
        delete session.workOutcome;
        clearInputRequest(session);
        if (event.discussionEnd) session.discussionEnd = event.discussionEnd;
        delete session.pendingDecision;
        expirePermissionRequests(session, event.timestamp);
      }
    } else if (event.type === "session.permission_mode") {
      session.permissionMode = event.mode;
    } else if (event.type === "agent.permission_requested") {
      const id = event.request.id;
      const known = (session.permissionRequests ?? []).some((item) => item.id === id)
        || (session.permissionDecisions ?? []).some((item) => item.requestId === id);
      if (!known) {
        session.permissionRequests = [...(session.permissionRequests ?? []), { ...event.request, requestedAt: event.timestamp }];
      }
    } else if (event.type === "agent.permission_resolved") {
      const request = session.permissionRequests?.find((item) => item.id === event.requestId);
      if (request) {
        const always = event.always === true && event.decision === "allow";
        if (always) grantPermission(session, request, event.timestamp, event.actorUserId);
        closePermissionRequest(session, request, {
          decision: event.decision,
          resolvedAt: event.timestamp,
          ...(event.note ? { note: event.note } : {}),
          ...(event.answers ? { answers: event.answers } : {}),
          ...(event.actorUserId ? { decidedBy: event.actorUserId } : {}),
          ...(always ? { always: true } : {}),
          ...(event.grant ? { grant: true } : {}),
        });
      }
    } else if (event.type === "session.completed") {
      session.status = "completed";
      session.phase = "completed";
      session.finalOutcome = event.outcome;
      session.workOutcome = event.workOutcome ?? "unverified";
      applyInputRequest(session, event);
      if (event.discussionEnd) session.discussionEnd = event.discussionEnd;
      session.currentAgent = undefined;
      delete session.pendingDecision;
      expirePermissionRequests(session, event.timestamp);
    } else if (event.type === "session.failed") {
      session.status = "failed";
      session.phase = "failed";
      session.finalOutcome = event.outcome;
      session.workOutcome = "blocked";
      clearInputRequest(session);
      session.currentAgent = undefined;
      delete session.pendingDecision;
      expirePermissionRequests(session, event.timestamp);
    } else if (event.type === "session.archived") {
      session.archived = true;
    } else if (event.type === "session.runtime_affinity") {
      if (!session.managedNodeId) session.managedNodeId = event.managedNodeId;
    } else if (event.type === "session.deletion_requested") {
      session.deletionRequestedAt ??= event.timestamp;
      session.deletionRequestedBy ??= event.requestedBy;
    } else if (event.type === "session.deletion_rejected") {
      delete session.deletionRequestedAt;
      delete session.deletionRequestedBy;
    } else if (event.type === "session.renamed") {
      session.title = event.title;
    }
  }
  return session;
}

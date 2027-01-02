import type { AgentName, AgentRole, CollaborationStyle, RelaySession, TaskStatus } from "relay-core";

export type ThreadOrigin = {
  kind: "backlog" | "routine";
  taskId: string;
  ref: string;
  title: string;
  status?: TaskStatus;
  deleted?: boolean;
};

export type ThreadTaskActivity = {
  origin: ThreadOrigin | null;
  relatedTasks?: ThreadOrigin[];
  /** Whether a settled Thread is still waiting for the reader. */
  awaitsHuman: boolean;
};

export interface SessionSummary {
  /** Thread summaries omit individual runs. */
  hasCompletedRun?: boolean;
  taskGoalTruncated?: boolean;
  taskActivity?: ThreadTaskActivity;
  workOutcome?: RelaySession["workOutcome"] | null;
  execution?: RelaySession["execution"];
  deletionRequestedAt?: string;
  id: string;
  title?: string;
  taskGoal: string;
  status: RelaySession["status"];
  phase: string;
  daemonNodeId?: string;
  managedNodeId?: string;
  workspacePath: string;
  ownerUserId?: string;
  ownerAgentId?: string;
  participantAgentIds?: string[];
  teamId?: string;
  projectId?: string;
  chatProvider?: RelaySession["chatProvider"];
  projectLeadDiscussion?: RelaySession["projectLeadDiscussion"];
  discussionPinned?: RelaySession["discussionPinned"];
  workspaceLayout?: "node-root" | "thread" | "project" | "task";
  workspaceSubpath?: string;
  computerId?: string;
  currentAgent?: AgentName;
  pendingDecision?: RelaySession["pendingDecision"];
  permissionMode?: RelaySession["permissionMode"];
  permissionRequests?: RelaySession["permissionRequests"];
  archived?: boolean;
  artifactCount: number;
  runCount: number;
  eventCount: number;
  updatedAt: string;
  createdAt: string;
}

export interface SessionSummariesResponse {
  groupTotals?: Record<string, number>;
  sessions: SessionSummary[];
  /** Where the next, older page starts; `null` (or absent, from an older
   *  backend) on the last page. Opaque: pass it back as `cursor`. */
  nextCursor?: string | null;
  /** The Task contribution to the Home badge, returned with the head page. */
  homeTaskNeedsYou?: number;
}

export interface AgentRunInput {
  goalMode?: { criteria: string[]; maxRounds?: number; maxMinutes?: number };
  mode?: "ask";
  connectionGrants?: import("./connections.ts").ConnectionGrant[];
  idempotencyKey?: string;
  attachmentIds?: string[];
  workflowId?: string;
  style?: CollaborationStyle;
  taskGoal: string;
  /** Computer selected as the immutable runtime for a new thread. */
  daemonNodeId?: string;
  /** Team a brand-new thread belongs to; the backend expands it to the
   *  roster (lead first) and stamps the session with the team id. */
  teamId?: string;
  /** Project a brand-new thread belongs to; the backend expands its roster. */
  projectId?: string;
  /** Absent means "this thread's participants" — the whole team for a team thread. */
  assignments?: Array<{
    agentId: string;
    role?: AgentRole;
    brief?: string;
  }>;
  sessionId?: string;
  userMessageId?: string;
  decision?: {
    kind: "rerun" | "handoff";
    targetAgent: AgentName;
    targetAgentId?: string;
    note?: string;
  };
}

export interface DeliberationConfig {
  teamAgentIds?: string[];
  mode?: "open" | "independent";
  arbiterAgentId: string;
  maxRounds: number;
}

export interface ThreadMessageInput {
  goalMode?: AgentRunInput["goalMode"];
  reviewRevision?: string;
  confirmedDiscussionAgentIds?: string[];
  deliberation?: DeliberationConfig | { summaryOfRoundId: string };
  delegateAgentId?: string;
  attachmentIds?: string[];
  workflowId?: string;
  style?: CollaborationStyle;
  text: string;
  intent: "accomplish" | "discuss" | "review";
  /** Agents this message addresses. Empty or absent uses the Thread's default recipient. */
  addressAgentIds?: string[];
  /** A team on the thread's computer that runs this round instead. Exclusive
   *  with `addressAgentIds`; the thread keeps its own team, if it has one. */
  addressTeamId?: string;
  userMessageId?: string;
  idempotencyKey?: string;
  /** The wait this message answers. The backend resumes the task only while
   *  it still waits on this question, and answers 409 `question_superseded`
   *  otherwise. Sent only with intent `accomplish`. */
  questionId?: string;
  /** Answering an approval wait: approve the held step. Any other answer to
   *  it asks for changes. Requires `questionId`. */
  approve?: boolean;
}

export interface ThreadRecoveryInput {
  kind: "rerun" | "handoff";
  targetAgentId: string;
  note?: string;
  idempotencyKey?: string;
  /** A rerun that continues the agent's own runtime conversation. */
  resume?: boolean;
}

export interface RunInput {
  sandboxId: string;
  taskGoal: string;
  assignments: Array<{
    agentId?: string;
    agent: AgentName;
    role?: AgentRole;
    brief?: string;
  }>;
  sessionId?: string;
  /** Client-generated id for the follow-up user message, so the optimistic echo
   * reconciles with the persisted event by id. Ignored for new sessions. */
  userMessageId?: string;
  decision?: {
    kind: "rerun" | "handoff";
    note?: string;
    targetAgent?: AgentName;
    targetAgentId?: string;
  };
}

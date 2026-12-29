import type { AgentRole, AgentRoleLevel } from "relay-core";
import { AGENT_ROLE_LEVEL_OPTIONS, AGENT_ROLE_OPTIONS } from "./agents.ts";

/** What a member does in the Project's rounds; the Project Bot manages it.
    The Project offers the same Agent-role vocabulary, in the same order, as a
    Team and an Agent's own default, so one role means the same thing
    everywhere. */
export type ProjectRole = AgentRole;
export type ProjectRoleLevel = AgentRoleLevel;
export const PROJECT_ROLE_OPTIONS: readonly ProjectRole[] = AGENT_ROLE_OPTIONS;
export const PROJECT_ROLE_LEVEL_OPTIONS: readonly ProjectRoleLevel[] = AGENT_ROLE_LEVEL_OPTIONS;

export interface ProjectMember {
  agentId: string;
  role: ProjectRole;
  roleLevel?: ProjectRoleLevel | null;
  responsibilities: string;
  instructions?: string;
  enabled: boolean;
  /** Compatibility alias derived from the Project's botAgentId. */
  projectManager?: boolean;
}

export type ProjectMemberSummary = Omit<ProjectMember, "responsibilities" | "instructions">;

export type ProjectSetupState = "drafting" | "proposed" | "failed" | "applied" | "dismissed";

/** Why a proposed member cannot be applied as is (projects/setup.py). */
export type ProjectSetupMemberIssue = "agent_not_found" | "agent_wrong_owner" | "agent_disabled" | "agent_off_computer";

export interface ProjectSetupProposal {
  name?: string;
  goal?: string;
  description?: string;
  context?: string;
  rationale?: string;
  botAgentId?: string;
  members?: Array<{
    agentId: string;
    role?: ProjectRole;
    roleLevel?: ProjectRoleLevel;
    instructions?: string;
    issue?: ProjectSetupMemberIssue;
    projectManager?: boolean;
  }>;
  tasks?: ProjectSetupProposedTask[];
}

/** A proposed task. `after` names earlier proposed tasks by key and
 *  `afterTaskIds` existing project tasks; applied, they become prerequisites. */
export interface ProjectSetupProposedTask {
  key?: string;
  title: string;
  description?: string;
  assignedAgentId?: string;
  after?: string[];
  afterTaskIds?: string[];
}

/** `setup` drafts the crew and first tasks; `plan` only the next tasks. */
export type ProjectSetupMode = "setup" | "plan";

/** An agent-drafted setup: an agent proposes, the owner applies. */
export interface ProjectSetup {
  state: ProjectSetupState;
  /** Absent on setups drafted before plan rounds existed. */
  mode?: ProjectSetupMode;
  draftId?: string;
  /** Task that owns the current drafting round. */
  taskId?: string;
  /** Proposal task key → the task created from it, once applied. */
  appliedTasks?: Record<string, string>;
  intent: string;
  agentId: string;
  threadId: string | null;
  startedAt: string;
  finishedAt?: string;
  resolvedAt?: string;
  error?: string;
  proposal?: ProjectSetupProposal;
}

export interface ProjectSetupCandidate {
  agentId: string;
  name: string;
  executorKind?: string;
  defaultRole?: AgentRole;
  roleLevel?: AgentRoleLevel;
}

export interface ProjectSetupResponse {
  setup: ProjectSetup | null;
  candidates: ProjectSetupCandidate[];
}

export type StartProjectSetupInput = {
  agentId?: string;
} & (
  | { mode?: "setup"; intent: string; revise?: boolean }
  | { mode: "plan"; intent: string; revise: true }
  | { mode: "plan"; intent?: string; revise?: false }
);

export interface ApplySetupTasksInput {
  draftId: string;
  /** The proposal tasks to create; all of them when omitted. */
  taskKeys?: string[];
  /** Per task key: the agent to assign, or null to file it unassigned. */
  assignedAgentIds?: Record<string, string | null>;
}

export interface ProjectContextSuggestion {
  id: string;
  text: string;
  evidence?: string;
  threadId: string;
  runId: string;
  agentId?: string;
  createdAt: string;
}

export type ProjectPredefinedTemplate = "build_review" | "pipeline" | "lead_led";
export type ProjectPredefinedWorkflows = Partial<Record<"lead_led" | "pipeline", { agentIds: string[] }>> & {
  build_review?: { agentIds: string[]; requireIndependentReview?: never }
    | { agentIds: string[] | null; requireIndependentReview: true };
};

export interface ProjectRecord {
  /** Derived from the roster: the member carrying `projectManager`. */
  managerAgentId?: string | null;
  managerThreadId?: string | null;
  botName?: string;
  botAgent?: import("./agents.ts").UserAgent | null;
  id: string;
  ownerUserId: string;
  name: string;
  /** What the project is for. Absent on projects created before it existed. */
  description?: string;
  /** The one-line outcome every run in the project is told. */
  goal?: string;
  /** Standing conventions and constraints every run in the project reads. */
  context?: string;
  /** Bumped whenever `context` changes; runs pin the revision they read. */
  contextRevision?: number;
  /** The latest agent-drafted setup, absent when none was ever asked for. */
  setup?: ProjectSetup;
  /** Context lines project runs proposed, waiting for the owner to adopt or dismiss. */
  contextSuggestions?: ProjectContextSuggestion[];
  /** Present on directory rows whose context is available from the detail endpoint. */
  contextSummary?: { suggestionCount: number };
  computerId: string;
  workspaceLayout: "project";
  workspaceSubpath: string;
  /** The existing directory on the computer the project links, when it links one. */
  workspaceHostPath?: string;
  automationReportsEnabled?: boolean;
  taskUpdatesEnabled?: boolean;
  taskRecoveryMode?: "notify" | "assisted" | "autonomous";
  feishuIntegrationId?: string | null;
  telegramIntegrationId?: string | null;
  /** A dedicated delegate cannot execute this Project’s Tasks. */
  botAgentId?: string | null;
  members: ProjectMember[];
  /** Per Predefined Workflow: the Project Agents allowed to take part. Absent = every enabled Project Agent. */
  predefinedWorkflows?: ProjectPredefinedWorkflows;
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
}

export type ProjectSetupSummary = Pick<ProjectSetup, "state" | "mode" | "threadId"> & {
  hasProposal: boolean;
  proposedTaskCount?: number;
};

export interface ProjectDirectoryEntry extends Pick<ProjectRecord,
  "id" | "ownerUserId" | "name" | "computerId" | "workspaceLayout" | "workspaceSubpath"
  | "taskRecoveryMode" | "taskUpdatesEnabled" | "automationReportsEnabled" | "feishuIntegrationId" | "telegramIntegrationId"
  | "botAgentId" | "botName" | "botAgent" | "managerAgentId" | "managerThreadId" | "enabled" | "version"
  | "createdAt" | "updatedAt" | "archivedAt" | "contextSummary" | "predefinedWorkflows"
> {
  view: "directory";
  members: ProjectMemberSummary[];
  setupSummary?: ProjectSetupSummary;
}

/** Older servers may still return the complete Project in the directory. */
export type ProjectListItem = ProjectDirectoryEntry | ProjectRecord;

export interface ProjectIndexRow extends Pick<ProjectRecord, "id" | "name" | "enabled" | "archivedAt" | "version"> {
  memberCount: number;
}

export type ProjectRailItem = ProjectIndexRow | ProjectListItem;

export interface ProjectsResponse {
  projects: ProjectListItem[];
}

export interface CreateProjectInput {
  /** Legacy alias for botAgentId. */
  managerAgentId?: string | null;
  name: string;
  description?: string;
  goal?: string;
  context?: string;
  daemonNodeId: string;
  /** An existing absolute directory on that computer; omitted creates a new one. */
  workspaceHostPath?: string;
  botAgentId?: string | null;
  members: Array<{
    agentId: string;
    instructions?: string;
    enabled?: boolean;
    projectManager?: boolean;
  }>;
}

export interface UpdateProjectInput {
  expectedVersion: number;
  name?: string;
  description?: string;
  goal?: string;
  context?: string;
  botAgentId?: string | null;
  members?: CreateProjectInput["members"];
  /** One roster edit against expectedVersion. */
  memberChange?: ProjectMemberChange;
  enabled?: boolean;
  /** Closes the project's drafted setup in the same revision. */
  setupResolution?: "applied" | "dismissed";
  /** Suggestions this save adopted or dismissed; both leave the pending list. */
  resolveContextSuggestions?: string[];
}

type ProjectMemberFields = Pick<ProjectMember, "enabled"> & { instructions?: string | null };

export type ProjectMemberChange =
  | { op: "add"; agentId: string; fields: Partial<ProjectMemberFields> & { enabled: boolean } }
  | { op: "update"; agentId: string; fields: Partial<ProjectMemberFields> }
  | { op: "remove"; agentId: string };

export type ProjectGitHubIssueSyncStatus = "active" | "paused" | "retrying";

export interface ProjectGitHubIssueSync {
  connectionId: string;
  repository: string;
  status: ProjectGitHubIssueSyncStatus;
  linked?: number;
  scannedPages?: number;
  lastSyncAt: string | null;
  error: string | null;
}

export interface ProjectGitHubIssueSyncResponse {
  sync: ProjectGitHubIssueSync | null;
}

export interface SaveProjectGitHubIssueSyncInput {
  connectionId: string;
  repository: string;
}

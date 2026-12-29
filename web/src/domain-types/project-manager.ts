import type { ProjectRecord, RelayTask } from "../types.js";

export type ManagerFields = {
  title?: string; description?: string; priority?: string; dueDate?: string | null;
  tags?: string[]; assignedAgentId?: string | null; assignedTeamId?: string | null;
  assignedWorkflowId?: string;
};
export interface ProposalWorkflow {
  id: string; version: number; name: string; available: boolean;
  workflowSteps: Array<{ name: string; requiresApproval: boolean; executionMode?: string; parallelWithPrevious?: boolean }>;
}
export interface ManagerOperation {
  id: string; kind: "create" | "update" | "prerequisites"; key?: string; taskId?: string;
  title?: string; fields: ManagerFields; before?: ManagerFields; after: string[]; afterTaskIds: string[];
  rationale?: string; workflowVersion?: number; atApplication?: "unassigned" | "waiting" | "ready";
}
export interface ManagerProposal {
  discussionRefs?: Array<{roundId: string; timestamp: string; topic: string}>;
  id: string; projectId: string; threadId: string; agentId: string | null; runId: string | null; sourceMessageId?: string | null; source?: "mcp"; mcpTokenId?: string;
  state: "pending" | "applied" | "dismissed" | "superseded" | "expired";
  revision: number; createdAt: string; operations: ManagerOperation[];
}
export interface ProjectManagerResponse {
  project: ProjectRecord;
  manager: { agentId: string | null; agentName: string | null; agentNames?: Record<string,string>; threadId: string | null;
    toolsAvailable: boolean; reason: string | null; candidates: Array<{id: string; displayName: string}> };
  proposals: ManagerProposal[];
  workflows?: ProposalWorkflow[];
  proposalAgents?: Array<{id: string; displayName: string}>;
  teams?: Array<{id: string; displayName: string}>;
}
export type ManagerDependencies = Pick<ManagerOperation, "after" | "afterTaskIds">;
export interface ApplyManagerInput {
  discussionRoundId?: string;
  workflowReviews?: Record<string, {id: string; version: number} | null>;
  dependencies?: Record<string, ManagerDependencies>;
  idempotencyKey: string; expectedRevision: number; operationIds: string[]; fields: Record<string, ManagerFields>;
}
export interface AppliedManagerProposal { proposal: ManagerProposal; tasks: RelayTask[] }

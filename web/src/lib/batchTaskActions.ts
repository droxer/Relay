import { taskDropRejection } from "./taskDrag.ts";
import {
  addTags,
  collectTags,
  hasTag,
  normalizeTag,
  removeTag,
  tagsEqual,
} from "./taskTags.ts";
import {
  taskAssignmentEditable,
  taskAssignmentOptions,
  taskAssignmentPatch,
  type TaskAssignmentChange,
} from "./taskAssignment.ts";
import type {
  AgentTeam,
  ProjectListItem,
  RelayTaskListItem,
  RoutineState,
  TaskMutationInput,
  TaskPriority,
  TaskStatus,
  UserAgent,
} from "../types.js";

/** Manual statuses offered for batch updates: transitions that need no review
 *  modal (`done`), run dispatch (`running`), or blocker reason (`blocked`). */
export const BATCH_TASK_STATUSES = ["backlog", "assigned", "cancelled"] as const satisfies readonly TaskStatus[];

export type BatchTaskUpdate = {
  taskId: string;
  input: TaskMutationInput;
};

export interface BatchUpdatePlan {
  readonly updates: BatchTaskUpdate[];
  readonly skipped: number;
}

export type BatchUpdateAction =
  | { kind: "status"; status: TaskStatus }
  | { kind: "priority"; priority: TaskPriority }
  | { kind: "assignment"; change: TaskAssignmentChange; label?: string }
  | { kind: "tags"; mode: "add" | "remove"; tag: string }
  | { kind: "dueDate"; dueDate: string }
  | { kind: "routineState"; routineState: Extract<RoutineState, "active" | "paused"> };

export function planBatchUpdate(
  tasks: readonly RelayTaskListItem[],
  action: BatchUpdateAction,
  routine: boolean,
): BatchUpdatePlan {
  const unavailable = { updates: [], skipped: tasks.length };
  switch (action.kind) {
    case "status": return routine ? unavailable : buildStatusBatchUpdates(tasks, action.status);
    case "dueDate": return routine ? unavailable : buildDueDateBatchUpdates(tasks, action.dueDate);
    case "routineState": return routine ? buildRoutineStateBatchUpdates(tasks, action.routineState) : unavailable;
    case "priority": return buildPriorityBatchUpdates(tasks, action.priority);
    case "assignment": return buildAssignmentBatchUpdates(tasks, action.change);
    case "tags": return buildTagBatchUpdates(tasks, action.mode, action.tag);
  }
}

export function buildStatusBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  status: TaskStatus,
): BatchUpdatePlan {
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if (taskDropRejection(task, status) !== null) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: { status } });
  }
  return { updates, skipped };
}

export function buildPriorityBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  priority: TaskPriority,
): BatchUpdatePlan {
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if (task.priority === priority) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: { priority } });
  }
  return { updates, skipped };
}

export function buildRoutineStateBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  target: Extract<RoutineState, "active" | "paused">,
): BatchUpdatePlan {
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if (!task.isRoutine || task.routineState === target) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: { routineState: target } });
  }
  return { updates, skipped };
}

export function batchAssignableTasks(tasks: readonly RelayTaskListItem[]): RelayTaskListItem[] {
  return tasks.filter(taskAssignmentEditable);
}

export interface BatchAssignmentChoices {
  readonly assignableCount: number;
  readonly agents: UserAgent[];
  readonly teams: AgentTeam[];
  readonly allowTeams: boolean;
}

/**
 * Intersect the valid assignee options across every editable task in the
 * selection so a batch picker never offers an Agent or Team that a task's
 * Project or Computer scope would reject. Unassign remains valid for every
 * editable task regardless of scope.
 */
export function batchAssignmentChoices({
  tasks,
  projects,
  agents,
  teams,
  assigneeUserId,
}: {
  tasks: readonly RelayTaskListItem[];
  projects: readonly ProjectListItem[];
  agents: readonly UserAgent[];
  teams: readonly AgentTeam[];
  assigneeUserId: string;
}): BatchAssignmentChoices {
  const assignable = batchAssignableTasks(tasks);
  if (assignable.length === 0) {
    return { assignableCount: 0, agents: [], teams: [], allowTeams: false };
  }
  const projectById = new Map(projects.map((project) => [project.id, project]));
  let allowTeams = true;
  let commonAgents: UserAgent[] | null = null;
  let commonTeams: AgentTeam[] | null = null;

  for (const task of assignable) {
    if (task.projectId) allowTeams = false;
    const project = task.projectId ? projectById.get(task.projectId) : null;
    if (task.projectId && !project) {
      commonAgents = [];
      commonTeams = [];
      continue;
    }
    const options = taskAssignmentOptions({
      project,
      computerId: task.computerId,
      agents,
      teams,
      assigneeUserId: task.assigneeUserId ?? task.ownerUserId ?? assigneeUserId,
      assignedAgentId: task.assignedAgentId,
      assignedTeamId: task.assignedTeamId,
    });
    if (commonAgents === null) {
      commonAgents = options.agents;
    } else {
      const allowed = new Set(options.agents.map((agent) => agent.id));
      commonAgents = commonAgents.filter((agent) => allowed.has(agent.id));
    }
    if (allowTeams) {
      if (commonTeams === null) {
        commonTeams = options.teams;
      } else {
        const allowed = new Set(options.teams.map((team) => team.id));
        commonTeams = commonTeams.filter((team) => allowed.has(team.id));
      }
    } else {
      commonTeams = [];
    }
  }

  return {
    assignableCount: assignable.length,
    agents: commonAgents ?? [],
    teams: allowTeams ? commonTeams ?? [] : [],
    allowTeams,
  };
}

function assignmentUnchanged(task: RelayTaskListItem, change: TaskAssignmentChange): boolean {
  if (change.kind === "none") {
    return !task.assignedAgentId && !task.assignedTeamId && !task.assignedWorkflowId;
  }
  if (change.kind === "agent") {
    return task.assignedAgentId === change.id && !task.assignedTeamId && !task.assignedWorkflowId;
  }
  if (change.kind === "team") {
    return task.assignedTeamId === change.id && !task.assignedAgentId && !task.assignedWorkflowId;
  }
  return task.assignedWorkflowId === change.id && !task.assignedAgentId && !task.assignedTeamId;
}

export function buildAssignmentBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  change: TaskAssignmentChange,
): BatchUpdatePlan {
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if (!taskAssignmentEditable(task) || assignmentUnchanged(task, change)) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: taskAssignmentPatch(task, change) });
  }
  return { updates, skipped };
}

export interface BatchTagEntry {
  readonly tag: string;
  readonly count: number;
  readonly all: boolean;
}

export interface BatchTagSummary {
  readonly editableCount: number;
  readonly entries: BatchTagEntry[];
}

function isTagEditable(task: RelayTaskListItem): boolean {
  return !task.externalSource?.synced;
}

/** Tags carried by at least one editable (non-GitHub-synced) selected task. */
export function batchTagSummary(tasks: readonly RelayTaskListItem[]): BatchTagSummary {
  const editable = tasks.filter(isTagEditable);
  const editableCount = editable.length;
  if (editableCount === 0) return { editableCount: 0, entries: [] };
  const entries = collectTags(editable).map((tag) => {
    const count = editable.filter((task) => hasTag(task.tags, tag)).length;
    return { tag, count, all: count === editableCount };
  });
  return { editableCount, entries };
}

/**
 * Plan adding or removing one tag across the selection. GitHub-synced issues
 * are skipped because the backend refuses tag edits on synced snapshots;
 * tasks already matching (or at MAX_TAGS on add) are also skipped.
 */
export function buildTagBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  mode: "add" | "remove",
  rawTag: string,
): BatchUpdatePlan {
  const tag = normalizeTag(rawTag);
  if (!tag) return { updates: [], skipped: tasks.length };
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if (!isTagEditable(task)) {
      skipped += 1;
      continue;
    }
    const current = task.tags ?? [];
    const next = mode === "add" ? addTags(current, tag) : removeTag(current, tag);
    if (tagsEqual(current, next)) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: { tags: next } });
  }
  return { updates, skipped };
}

export function buildDueDateBatchUpdates(
  tasks: readonly RelayTaskListItem[],
  dueDate: string,
): BatchUpdatePlan {
  const updates: BatchTaskUpdate[] = [];
  let skipped = 0;
  for (const task of tasks) {
    if ((task.dueDate ?? "") === dueDate) {
      skipped += 1;
      continue;
    }
    updates.push({ taskId: task.id, input: { dueDate } });
  }
  return { updates, skipped };
}

import type { RelayTaskListItem } from "../../types.js";
import { waitingForCommands } from "../../lib/taskDispatch.ts";
import { issueNeedsProject } from "../../lib/issueQueues.ts";
import { canRunAutomationNow } from "../../lib/routine.ts";

/**
 * What a record can do, decided in one place from what it is.
 *
 * The list row could always start a routine; the detail could do nothing at
 * all, so a failed run had no retry and a running one had no cancel. Each
 * action is derived from the record's own state here rather than assembled
 * per surface, which is what kept Retry and Cancel from ever coexisting.
 *
 * Tasks with required checks offer completion from Review. Other status
 * moves use the band's status control.
 */
export type RecordAction = "run" | "retry" | "resume" | "cancel" | "done" | "delete" | "triage";

export function recordActions(
  task: Pick<RelayTaskListItem, "status" | "isRoutine" | "routineState" | "routinePauseReason" | "assignedAgentId" | "assignedTeamId" | "projectId" | "sourceRoutineId" | "dispatchOutcome" | "attention" | "verificationCheck" | "requiredArtifactPaths">,
  /** Set when the task belongs to a project that is closed for work. */
  options?: { readOnly?: boolean; canCancel?: boolean; automationRunning?: boolean },
): readonly RecordAction[] {
  // A read-only room offers no actions at all — see `projectReadOnly`. The
  // record is still fully readable; it just cannot be acted on.
  if (options?.readOnly) return [];
  const assigned = Boolean(task.assignedAgentId || task.assignedTeamId || task.projectId);
  const canCancel = options?.canCancel ?? task.status === "running";
  const reviewRequired = task.verificationCheck || task.requiredArtifactPaths?.length;
  if (canCancel) return task.isRoutine || reviewRequired ? ["cancel"] : ["cancel", "done"];
  // Run now works on a paused automation too; only a rate-limit pause refuses it.
  if (task.isRoutine) return canRunAutomationNow(task, options?.automationRunning) ? ["run"] : [];
  if (task.status === "done") return [];
  const actions: RecordAction[] = [];
  // Intake: no project means nowhere to run, so the way forward is triage
  // (see lib/issueQueues). A legacy intake issue can still carry an agent;
  // offering Retry on it would only be refused.
  if (issueNeedsProject(task)) actions.push("triage");
  else if (task.attention?.code !== "workflow_blocked" && assigned) {
    const automatic = waitingForCommands(task.dispatchOutcome)
      || (task.dispatchOutcome?.state === "queued" && task.dispatchOutcome.code === "task_wip_limit");
    if (task.status === "blocked" || (task.status === "assigned" && !automatic)) actions.push("retry");
  }
  if (!reviewRequired || task.status === "review") actions.push("done");
  return actions;
}

/**
 * Whether the record page offers `user` Resume on a paused automation: its
 * owner or an admin, the rule the resume route enforces.
 */
export function canManageAutomation(
  task: Pick<RelayTaskListItem, "ownerUserId">,
  user: { role: string; userId?: string },
): boolean {
  if (user.role === "admin") return true;
  return Boolean(user.userId) && task.ownerUserId === user.userId;
}

import { waitingForCommands } from "./taskDispatch.ts";
import type { RelaySession, RelayTaskListItem } from "../types.js";

/** `tone` drives the panel rail. Review and human input use the same
 *  attention tone as their task icons; information stays neutral. */
export type RecoveryGuide = {
  key: string;
  destination?: "computer" | "agents" | "workflows" | "projects" | "backlog";
  tone?: "info" | "warn";
  /** Whether a person may assert the agent is gone. True only where the exit
   *  evidence Relay is waiting for can no longer arrive on its own: a retry
   *  repairs a failed save, but nothing repairs a computer that is never
   *  coming back, and without this the thread can never be deleted. */
  reportGone?: true;
  retrySave?: true;
};
const executionGuides: Record<string, RecoveryGuide> = {
  finalization_failed: { key: "finalization_failed" },  // the result is retained; retry saves it
  missing_terminal_evidence: { key: "missing_terminal_evidence", destination: "computer", reportGone: true },  // nothing retained; a retry only re-marks it
  termination_unconfirmed: { key: "termination_unconfirmed", destination: "computer", reportGone: true },
  orphaned_run: { key: "orphaned_run", destination: "computer", reportGone: true },
  execution_unconfirmed: { key: "execution_unconfirmed", destination: "computer", reportGone: true },
  execution_lost: { key: "execution_lost", destination: "computer", reportGone: true },
  execution_interrupted: { key: "execution_interrupted", destination: "computer", reportGone: true },
  awaiting_dispatch: { key: "awaiting_dispatch", destination: "computer" },
  awaiting_termination: { key: "awaiting_termination", destination: "computer" },
  saving_results: { key: "saving_results" },
};

export function executionRecoveryGuide(execution?: RelaySession["execution"]): RecoveryGuide | null {
  if (!execution || execution.phase === "terminal" || execution.phase === "running" || execution.phase === "starting") return null;
  // Waiting in line is the normal course of a busy computer, and the
  // transcript says so where the reply will land (QueuedRunCard). Only a
  // delete held up by that queued run still needs this notice.
  if (execution.phase === "queued" && !execution.deletionRequested) return null;
  const reason = execution.blockingReason ?? "";
  const base: RecoveryGuide = Object.hasOwn(executionGuides, reason) ? executionGuides[reason] : { key: "unknown", destination: "computer", reportGone: true };
  const { reportGone, ...guide } = base;
  const recovering = execution.phase === "recovery_required";
  return {
    ...guide,
    ...(execution.computerOnline && ["execution_unconfirmed", "termination_unconfirmed", "execution_lost"].includes(reason) ? { key: "online_exit_unconfirmed" } : {}),
    ...(recovering && (execution.canReportGone ?? Boolean(reportGone)) ? { reportGone: true as const } : {}),
    ...(recovering && (execution.canRetrySave ?? reason === "finalization_failed") ? { retrySave: true as const } : {}),
  };
}

// Use structured dispatch codes, never guess the cause from free-form error text.
const taskGuides: Record<string, RecoveryGuide> = {};
function register(codes: string[], key: string, destination?: RecoveryGuide["destination"]) {
  for (const code of codes) taskGuides[code] = { key, destination };
}
register(["project_team_assignment_forbidden", "standalone_team_workflow", "team_workflow_project_mismatch", "project_workflow_owner_mismatch", "workflow_not_found", "workflow_agent_conflict"], "assignment", "backlog");
register(["project_bot_cannot_take_tasks"], "project_bot", "backlog");
register(["agent_disabled", "agent_not_found", "agent_policy_unsupported", "executor_mismatch", "agent_mismatch", "task_not_assigned"], "assignment", "agents");
register(["team_not_found", "team_disabled", "team_invalid", "team_unavailable"], "assignment", "workflows");
register(["project_not_found", "project_disabled", "project_roster_invalid", "project_reviewer_required", "project_agent_not_member", "project_agent_off_computer", "project_team_off_computer", "project_team_not_member"], "assignment", "projects");
register(["agent_forbidden", "team_forbidden", "project_forbidden"], "access");
register(["agent_offline", "node_offline", "executor_not_ready", "project_computer_offline"], "offline", "computer");
register(["configuration_pending", "agent_configuration_pending"], "provisioning", "computer");
register(["workspace_unavailable"], "workspace", "computer");
register(["capacity_exhausted"], "capacity", "computer");
register(["task_wip_limit"], "wip", "backlog");
register(["task_execution_active", "dispatch_in_progress", "already_active", "dispatch_superseded"], "ownership");
register(["dispatch_retry_exhausted"], "retry_exhausted");
register(["dispatch_failed"], "failure", "computer");
register(["execution_failed", "agent_exit_failed", "execution_cancelled"], "failure");
register(["manual_block"], "manual_block");

/**
 * The recorded reason the recovery panel quotes, when it quotes one.
 *
 * Exported so a surface beside the panel (a run's result line) can tell the
 * reason is already on screen and not print the same failure twice.
 */
export function taskRecoveryReason(task: RelayTaskListItem): string | undefined {
  const guide = taskRecoveryGuide(task);
  if (!guide || guide.key === "command_wait") return undefined;
  if (task.status === "blocked") {
    const reason = task.attention?.summary ?? task.blockerReason;
    if (task.attention?.evidence === "unknown" || reason === "Execution needs attention.") return undefined;
    return reason;
  }
  if ((task.status === "assigned" || task.status === "queued") && task.dispatchOutcome?.state !== "started") return task.dispatchOutcome?.message;
  return undefined;
}

export function taskRecoveryGuide(task: RelayTaskListItem): RecoveryGuide | null {
  if (task.status === "waiting_for_human") return { key: "human", tone: "warn" };
  if (task.status === "review") return { key: "review", tone: "warn" };
  if (task.status === "done" || task.status === "cancelled") return null;
  if (task.workspaceWaiting) return { key: "ownership" };
  if (task.status === "running") return null;
  if ((task.status === "assigned" || task.status === "queued") && waitingForCommands(task.dispatchOutcome)) {
    return { key: "command_wait", destination: "computer", tone: "info" };
  }
  if (task.status !== "blocked" && (!task.dispatchOutcome || task.dispatchOutcome.state === "started")) return null;
  if (task.status === "blocked" && task.attention) {
    const code = task.attention.code;
    return Object.hasOwn(taskGuides, code) ? taskGuides[code] : { key: "unknown" };
  }
  if (task.status === "blocked" && (!task.blockerReason || task.blockerReason === "Execution needs attention.")) return { key: "unknown" };
  const code = task.dispatchOutcome?.state !== "started" ? task.dispatchOutcome?.code ?? "" : "";
  return Object.hasOwn(taskGuides, code) ? taskGuides[code] : { key: "failure" };
}

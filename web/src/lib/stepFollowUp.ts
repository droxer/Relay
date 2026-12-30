import type { AgentRun, WorkflowAttemptResult, WorkflowRun } from "relay-core";
import type { RelaySession } from "../types.js";
import type { AwaitingInput } from "./awaitingInput.ts";
import { isFinalWorkflowStep, sanitizeNextSteps, workflowStepForRun } from "./nextSteps.ts";

export type StepFollowUpTone = "neutral" | "active" | "warning" | "error";

export type StepFollowUp = {
  /** Sanitized follow-up suggestions owned by this step (0..3). */
  suggestions: string[];
  /** Whether a suggestion can be sent directly (and Adopt is allowed). */
  interactive: boolean;
  /** Translation key describing the real next status or action for this step. */
  statusKey: string | null;
  tone: StepFollowUpTone;
};

export type RunFollowUpContext = {
  running: boolean;
  readOnly: boolean;
  waiting: AwaitingInput | null;
  followUpWait: boolean;
  awaitingDecision: boolean;
  hasOpenPermissions: boolean;
  workflowRun?: WorkflowRun;
  workflowOwnerWait?: WorkflowRun;
  taskContextPending: boolean;
  taskStatus?: string;
};

/**
 * Derive the follow-up state for one finished agent run in a thread.
 *
 * - Only the final Workflow stage can offer follow-ups, even in old transcripts.
 * - Automatically advancing steps, historical steps (a later run or user
 *   message followed), and steps behind a higher-priority fence (question
 *   options, approval/retry gates, permission prompts, or decision bars) stay
 *   read-only so ordinary suggestions never pause automation or bypass gates.
 * - Steps without agent-authored suggestions still surface a truthful status
 *   or next-action cue based on real session/workflow state.
 */
export function deriveRunFollowUp(
  session: RelaySession | undefined,
  run: AgentRun | undefined,
  context: RunFollowUpContext,
): StepFollowUp | null {
  if (!session || !run || run.status === "running") return null;
  const step = workflowStepForRun(session, run, context.workflowRun);
  if (step && !step.final) return null;

  const runs = session.agentRuns ?? [];
  const runIndex = runs.findIndex((item) => item.id === run.id);
  const hasLaterRun = runIndex >= 0 && runIndex < runs.length - 1;
  const isHistorical = hasLaterRun || hasNewActivityAfterRun(session, run);

  let suggestions = sanitizeNextSteps(run.nextSteps);
  if (suggestions.length === 0 && step?.attempt?.nextSteps?.length) {
    suggestions = sanitizeNextSteps(step.attempt.nextSteps);
  }
  // Legacy sessions recorded suggestions only at the session level on completion.
  if (suggestions.length === 0 && !isHistorical && run.status === "completed" && session.status === "completed") {
    suggestions = sanitizeNextSteps(session.nextSteps);
  }

  const workflow = context.workflowRun;
  const workflowActive = Boolean(workflow && workflow.status !== "completed" && workflow.status !== "cancelled");
  const workflowFenced = Boolean(context.workflowOwnerWait)
    || workflow?.status === "awaiting_approval"
    || workflow?.status === "awaiting_input"
    || workflow?.status === "blocked";
  const fenced = context.hasOpenPermissions
    || workflowFenced
    || context.awaitingDecision
    || (context.waiting !== null && !context.followUpWait)
    || context.taskContextPending;

  const interactive = suggestions.length > 0
    && !isHistorical
    && !context.running
    && !context.readOnly
    && !fenced
    && !(workflowActive && workflow?.status === "ready");

  if (isHistorical) {
    if (hasLaterRun) {
      if (run.status === "failed") {
        return { suggestions, interactive: false, statusKey: "step_followup.failed_continued", tone: "error" };
      }
      if (run.status === "cancelled") {
        return { suggestions, interactive: false, statusKey: "step_followup.cancelled", tone: "neutral" };
      }
      if (run.workResult?.status === "blocked") {
        return { suggestions, interactive: false, statusKey: "step_followup.blocked_continued", tone: "warning" };
      }
      return { suggestions, interactive: false, statusKey: "step_followup.advanced", tone: "neutral" };
    }
    if (run.status === "failed") {
      return { suggestions, interactive: false, statusKey: "step_followup.failed_superseded", tone: "error" };
    }
    if (run.status === "cancelled") {
      return { suggestions, interactive: false, statusKey: "step_followup.cancelled", tone: "neutral" };
    }
    return { suggestions, interactive: false, statusKey: "step_followup.superseded", tone: "neutral" };
  }

  if (context.hasOpenPermissions) {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_permission", tone: "warning" };
  }
  if (workflow?.status === "awaiting_approval") {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_approval", tone: "warning" };
  }
  if (workflow?.status === "awaiting_input") {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_question", tone: "warning" };
  }
  if (workflow?.status === "blocked") {
    return { suggestions, interactive: false, statusKey: "step_followup.workflow_blocked", tone: "error" };
  }
  if (context.running || workflow?.status === "ready") {
    return { suggestions, interactive: false, statusKey: "step_followup.advancing", tone: "active" };
  }
  if (context.awaitingDecision) {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_decision", tone: "warning" };
  }
  if (context.waiting?.kind === "question") {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_question", tone: "warning" };
  }
  if (context.waiting?.kind === "approval") {
    return { suggestions, interactive: false, statusKey: "step_followup.waiting_approval", tone: "warning" };
  }
  if (run.status === "failed") {
    return {
      suggestions,
      interactive,
      statusKey: suggestions.length ? "step_followup.failed_with_suggestions" : "step_followup.failed",
      tone: "error",
    };
  }
  if (run.status === "cancelled") {
    return { suggestions, interactive: false, statusKey: "step_followup.cancelled", tone: "neutral" };
  }
  // awaitingInput resolves the current wait against the Task. A run or
  // session can still carry its blocked report after that wait was resolved.
  if (context.followUpWait) {
    return {
      suggestions,
      interactive,
      statusKey: suggestions.length ? "step_followup.blocked_with_suggestions" : "step_followup.blocked",
      tone: "warning",
    };
  }
  if (context.taskStatus === "review") {
    return {
      suggestions,
      interactive,
      statusKey: suggestions.length ? null : "step_followup.ready_for_review",
      tone: "neutral",
    };
  }
  return {
    suggestions,
    interactive,
    statusKey: suggestions.length ? null : "step_followup.completed_ready",
    tone: "neutral",
  };
}

/**
 * Derive the follow-up state for one recorded Workflow attempt in the ledger.
 *
 * Suggestions on open/gated/blocked/historical attempts are always read-only so
 * revision-bound workflow decisions remain the sole control path. Only the
 * final attempt of a completed workflow may send a follow-up when allowed.
 */
export function deriveWorkflowAttemptFollowUp(
  run: WorkflowRun,
  result: WorkflowAttemptResult,
  { canSend = false }: { canSend?: boolean } = {},
): StepFollowUp | null {
  if (!isFinalWorkflowStep(run, result.workflowStepId)) return null;
  const suggestions = sanitizeNextSteps(result.nextSteps);
  const allResults = run.attemptResults ?? [];
  const resultIndex = allResults.findIndex((item) => item.assignmentId === result.assignmentId);
  const isLatestAttempt = resultIndex >= 0 && resultIndex === allResults.length - 1;
  const hasLaterAttemptForStep = resultIndex >= 0
    && allResults.slice(resultIndex + 1).some((item) => item.workflowStepId === result.workflowStepId);
  const currentAssignment = run.assignments[run.currentIndex];
  const isCurrentAssignment = currentAssignment?.assignmentId === result.assignmentId;
  const stepIndex = run.assignments.findIndex((item) => item.workflowStepId === result.workflowStepId);
  const parallelState = run.parallelSteps?.[result.workflowStepId];

  const interactive = suggestions.length > 0
    && run.status === "completed"
    && isLatestAttempt
    && canSend;

  if (result.status === "question") {
    const waitingNow = (run.status === "awaiting_input" && isCurrentAssignment) || parallelState === "awaiting_input";
    return {
      suggestions,
      interactive: false,
      statusKey: waitingNow ? "step_followup.waiting_question" : "step_followup.question_answered",
      tone: waitingNow ? "warning" : "neutral",
    };
  }

  if (result.status === "blocked") {
    const blockedNow = (run.status === "blocked" && isCurrentAssignment) || parallelState === "blocked";
    return {
      suggestions,
      interactive: false,
      statusKey: blockedNow
        ? "step_followup.workflow_blocked"
        : hasLaterAttemptForStep ? "step_followup.blocked_retried" : "step_followup.blocked_continued",
      tone: blockedNow ? "error" : "warning",
    };
  }

  // result.status === "succeeded"
  if (run.status === "completed" && isLatestAttempt) {
    return {
      suggestions,
      interactive,
      statusKey: suggestions.length ? null : "step_followup.workflow_completed",
      tone: "neutral",
    };
  }
  if ((run.status === "awaiting_approval" && isCurrentAssignment) || parallelState === "awaiting_approval") {
    return {
      suggestions,
      interactive: false,
      statusKey: "step_followup.waiting_approval",
      tone: "warning",
    };
  }
  if (!isLatestAttempt || run.status === "ready" || (stepIndex >= 0 && run.currentIndex > stepIndex)) {
    return {
      suggestions,
      interactive: false,
      statusKey: "step_followup.advanced",
      tone: "neutral",
    };
  }
  return {
    suggestions,
    interactive,
    statusKey: suggestions.length ? null : "step_followup.completed_ready",
    tone: "neutral",
  };
}

function hasNewActivityAfterRun(session: RelaySession, run: AgentRun): boolean {
  const events = session.events ?? [];
  let completedIndex = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type === "agent.completed" && event.runId === run.id) {
      completedIndex = i;
      break;
    }
  }
  if (completedIndex >= 0) {
    for (let i = completedIndex + 1; i < events.length; i += 1) {
      if (events[i].type === "user.message" || events[i].type === "collaboration.round.started") return true;
    }
    return false;
  }
  // Compact transcript windows can omit the old completion event while the
  // current snapshot still carries that run. Compare against its exit time.
  const completedAt = Date.parse(run.completedAt ?? "");
  return events.some(event => (
    (event.type === "user.message" || event.type === "collaboration.round.started")
    && (Date.parse(event.timestamp) > completedAt || event === events.at(-1))
  ));
}

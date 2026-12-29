import type { AgentRun, WorkflowRun } from "relay-core";
import type { CreateTaskInput, RelaySession, RelayTaskListItem } from "../types.js";

/** Bounds mirrored from relay-core's `next-steps.ts` and the backend's
 *  `core/next_steps.py` (`backend/tests/unit/test_next_steps.py`). */
export const NEXT_STEPS_MAX = 3;
export const NEXT_STEP_MAX_CHARS = 160;

/** Match the frozen final stage, independent of the order parallel steps finish. */
export function isFinalWorkflowStep(workflow: WorkflowRun, stepId: string): boolean {
  const last = workflow.assignments.at(-1);
  return last?.workflowStepId === stepId || Boolean(last?.workflowStageId
    && workflow.assignments.some(item => item.workflowStepId === stepId && item.workflowStageId === last.workflowStageId));
}

/** A retry replaces the assignment, but the original attempt still owns its run.
 * Before the ledger refreshes, match the assignment from agent.started instead. */
export function workflowStepForRun(session: RelaySession, run: AgentRun, active?: WorkflowRun) {
  for (const workflow of session.workflowRuns ?? (active ? [active] : [])) {
    const attempt = workflow.attemptResults?.find(item => item.runId === run.id);
    const stepId = attempt?.workflowStepId ?? workflow.assignments.find(item =>
      (run.assignmentId && item.assignmentId === run.assignmentId) || (run.workItemId && item.workItemId === run.workItemId),
    )?.workflowStepId;
    if (stepId) return { final: isFinalWorkflowStep(workflow, stepId), attempt };
  }
  return undefined;
}

/** Trimmed, whitespace-collapsed, distinct, and bounded; anything else is dropped. */
export function sanitizeNextSteps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const steps: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item.split(/\s+/).filter(Boolean).join(" ").slice(0, NEXT_STEP_MAX_CHARS);
    if (text && !steps.includes(text)) steps.push(text);
    if (steps.length === NEXT_STEPS_MAX) break;
  }
  return steps;
}

/**
 * The follow-up requests a finished turn suggested, when the thread is free to
 * take one: never while a run is going, a person is being asked something, or
 * a message is already waiting to start. The text is agent-written, so it is
 * bounded again here rather than trusted.
 */
export function threadNextSteps(
  session: RelaySession | undefined,
  { busy }: { busy: boolean },
): string[] {
  if (!session || busy || session.status !== "completed") return [];
  if (session.events.at(-1)?.type === "user.message") return [];
  const latest = session.agentRuns?.at(-1);
  if (latest && workflowStepForRun(session, latest)?.final === false) return [];
  return sanitizeNextSteps(session.nextSteps);
}

/**
 * The task a suggestion becomes when the person adopts it: a backlog task in
 * the thread's project, or an issue with no project yet for a thread outside
 * one. It is left unassigned and unstarted — adopting records the work, the
 * person decides who does it and when.
 */
export function nextStepTaskInput(step: string, projectId: string | null): CreateTaskInput {
  return { title: step, ...(projectId ? { projectId } : {}) };
}

/**
 * The live task an adopted suggestion already became in this scope, so the
 * row says where it went instead of offering to create it twice.
 */
export function adoptedNextStepTask(
  step: string,
  tasks: readonly RelayTaskListItem[],
  projectId: string | null,
): RelayTaskListItem | undefined {
  return tasks.find((task) => !task.isRoutine
    && !task.deletedAt
    && task.title === step
    && (task.projectId ?? null) === projectId);
}

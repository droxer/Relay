import type { WorkflowAssignment, WorkflowAttemptBinding, WorkflowRun } from "relay-core";
import type { RelaySession } from "../types.ts";

/** Whether a run needs its owner now: a gate, a step's question, or a blocked step. */
export function workflowNeedsOwner(run: WorkflowRun | undefined): run is WorkflowRun {
  return run?.status === "awaiting_approval" || run?.status === "awaiting_input" || run?.status === "blocked";
}

export function taskWorkflowSessionQueryKey(sessionId: string) {
  return ["task-workflow-session", sessionId] as const;
}

type RelayEvent = RelaySession["events"][number];
type WorkflowEvent = Extract<RelayEvent, { type: `workflow.${string}` }>;

/**
 * Client mirror of `backend/relay/collaboration/workflow_events.py`.
 *
 * Most workflow events project exactly as the backend does. Two cannot be
 * recomputed here without duplicating backend policy: a finished step's result
 * (report validation) and a retry's next attempt identity (uuid5). For those —
 * and for any event whose revision does not match this cache — the session is
 * marked as owing a snapshot, and `useSessionDetail` refetches the
 * authoritative materialization instead of guessing. The marker is client-only:
 * a fetched snapshot never carries it.
 */
type WorkflowTrailingSession = RelaySession & { workflowSnapshotDue?: number };

export function workflowSnapshotDue(session: RelaySession | undefined): number | undefined {
  return (session as WorkflowTrailingSession | undefined)?.workflowSnapshotDue;
}

function owesSnapshot(session: RelaySession): RelaySession {
  return { ...session, workflowSnapshotDue: session.events.length } as WorkflowTrailingSession;
}

function replaceRun(session: RelaySession, run: WorkflowRun): RelaySession {
  return {
    ...session,
    workflowRuns: (session.workflowRuns ?? []).map(item => item.workflowRunId === run.workflowRunId ? run : item),
  };
}

/** The open run's current attempt, when the event names exactly it. */
function currentAttempt(session: RelaySession, event: WorkflowAttemptBinding): WorkflowRun | undefined {
  if (session.activeWorkflowRunId !== event.workflowRunId) return undefined;
  const run = session.workflowRuns?.find(item => item.workflowRunId === event.workflowRunId);
  const assignment = run?.assignments[run.currentIndex];
  if (!run || !assignment || run.revision !== event.expectedRevision) return undefined;
  return assignment.workflowStepId === event.workflowStepId
    && assignment.workflowAttempt === event.workflowAttempt
    && assignment.assignmentId === event.assignmentId ? run : undefined;
}

function startRun(session: RelaySession, event: Extract<WorkflowEvent, { type: "workflow.started" }>): RelaySession {
  const first = event.assignments[0];
  if (!first?.teamSnapshot || event.assignments.some(item => item.workflowReadOnly)) return owesSnapshot(session);
  const runs = session.workflowRuns ?? [];
  if (runs.some(run => run.workflowRunId === first.workflowRunId)) return session;
  const steps = first.teamSnapshot.workflowSteps ?? [];
  const reviewIndex = steps.findIndex(step => step.repeatOnChanges);
  const repeat = steps[reviewIndex]?.repeatOnChanges;
  const startIndex = repeat ? steps.findIndex(step => step.id === repeat.fromStepId) : -1;
  const run: WorkflowRun = {
    workflowRunId: first.workflowRunId,
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.taskGoal !== undefined ? { taskGoal: event.taskGoal } : {}),
    ...(event.projectSnapshot ? { projectSnapshot: event.projectSnapshot } : {}),
    teamSnapshot: first.teamSnapshot,
    ...(first.workflowSnapshot ? { workflowSnapshot: first.workflowSnapshot } : {}),
    assignments: event.assignments,
    currentIndex: 0,
    revision: 0,
    status: first.awaitApproval ? "awaiting_approval" : "ready",
    gateDecisions: [],
    startedAt: event.timestamp,
    ...(repeat && startIndex >= 0 ? { loop: { startIndex, reviewIndex, iteration: 1, maxIterations: repeat.maxIterations } } : {}),
  };
  return { ...session, workflowRuns: [...runs, run], activeWorkflowRunId: run.workflowRunId };
}

export function applyWorkflowEvent(session: RelaySession, event: WorkflowEvent): RelaySession {
  if (event.type === "workflow.started") return startRun(session, event);
  const run = currentAttempt(session, event);
  if (!run || run.parallelSteps) return owesSnapshot(session);
  const revision = run.revision + 1;
  switch (event.type) {
    case "workflow.gate_decided":
      if (run.status !== "awaiting_approval") return owesSnapshot(session);
      return replaceRun(session, {
        ...run,
        revision,
        status: event.kind === "approve" ? "ready" : "blocked",
        gateDecisions: [...run.gateDecisions, event],
      });
    case "workflow.recovery_decided":
      if (event.kind !== "cancel" || run.status === "completed" || run.status === "cancelled") {
        return owesSnapshot(session);
      }
      return replaceRun(session, {
        ...run,
        revision,
        status: "cancelled",
        recoveryDecisions: [...(run.recoveryDecisions ?? []), event],
      });
    case "workflow.interrupted":
      if (run.status !== "ready") return owesSnapshot(session);
      return replaceRun(session, {
        ...run, revision, status: "blocked", interruptions: [...(run.interruptions ?? []), event],
      });
    case "workflow.admission_blocked":
      if (run.status !== "ready") return owesSnapshot(session);
      return replaceRun(session, {
        ...run, revision, status: "blocked", admissionError: String(event.reason).slice(0, 2000),
      });
    default:
      // workflow.step_finished: only the backend can judge the attempt's report.
      return owesSnapshot(session);
  }
}

/** `session.status` cancelled closes every open run (reducer.py `_apply_session_status`). */
export function cancelOpenWorkflowRuns(session: RelaySession): RelaySession {
  if (!session.workflowRuns?.length) return session;
  return {
    ...session,
    workflowRuns: session.workflowRuns.map(run => run.status === "completed" || run.status === "cancelled"
      ? run
      : { ...run, status: "cancelled" as const, revision: run.revision + 1 }),
  };
}

export function isWorkflowEvent(event: RelayEvent): event is WorkflowEvent {
  return event.type.startsWith("workflow.");
}

/** The run a thread shows: the active one, else the newest. */
export function activeWorkflowRun(session: Pick<RelaySession, "workflowRuns" | "activeWorkflowRunId"> | undefined): WorkflowRun | undefined {
  const runs = session?.workflowRuns;
  if (!session || !runs?.length) return undefined;
  return runs.find(run => run.workflowRunId === session.activeWorkflowRunId) ?? runs.at(-1);
}

export function currentWorkflowAssignment(run: WorkflowRun): WorkflowAssignment | undefined {
  return run.assignments[run.currentIndex];
}

/** The binding an owner decision on the current attempt must send. */
export function workflowDecisionBinding(run: WorkflowRun): WorkflowAttemptBinding | undefined {
  const assignment = currentWorkflowAssignment(run);
  if (!assignment) return undefined;
  return {
    workflowRunId: run.workflowRunId,
    workflowStepId: assignment.workflowStepId,
    workflowAttempt: assignment.workflowAttempt,
    assignmentId: assignment.assignmentId,
    expectedRevision: run.revision,
  };
}

/** The step name for an assignment, from the frozen definition. */
export function workflowStepName(run: WorkflowRun, assignment: WorkflowAssignment): string {
  return run.teamSnapshot.workflowSteps?.find(step => step.id === assignment.workflowStepId)?.name
    ?? assignment.workflowStepId;
}

/** The newest recorded result of a step, if any. */
export function latestStepResult(run: WorkflowRun, stepId: string) {
  return run.attemptResults?.filter(result => result.workflowStepId === stepId).at(-1);
}

export type WorkflowStepState = "done" | "current" | "queued" | "waiting" | "paused" | "blocked" | "cancelled" | "pending";

/** Each frozen step's state, in saved order. */
export function workflowParallelRoleKey(index: number): string {
  return index < 2 ? "workflow.parallel_investigation" : index === 2 ? "workflow.parallel_synthesis" : "workflow.parallel_review";
}

export function completedWorkflowSteps(run: WorkflowRun): number {
  return workflowStepStates(run).filter(state => state === "done").length;
}

export function workflowStepStates(run: WorkflowRun): WorkflowStepState[] {
  if (run.parallelSteps) {
    const states = run.parallelSteps;
    return run.assignments.map(item => {
      const status = states[item.workflowStepId];
      if (status === "succeeded") return "done";
      if (run.status === "cancelled") return "cancelled";
      if (status === "ready") return run.parallelDelivery?.[item.assignmentId] === "running" ? "current" : "queued";
      if (status === "blocked") return workflowContinuation(run, item)?.paused ? "paused" : "blocked";
      if (status === "awaiting_approval" || status === "awaiting_input") return "waiting";
      return "pending";
    });
  }
  return run.assignments.map((_, index) => {
    if (run.status === "completed" || index < run.currentIndex) return "done";
    if (index > run.currentIndex) return run.status === "cancelled" ? "cancelled" : "pending";
    if (run.status === "awaiting_approval" || run.status === "awaiting_input") return "waiting";
    if (run.status === "blocked") return workflowContinuation(run)?.paused ? "paused" : "blocked";
    if (run.status === "cancelled") return "cancelled";
    return "current";
  });
}

export interface WorkflowQuestion {
  question: string;
  options: string[];
  optionEffects?: string[];
}

/** Result reasons the backend records (`collaboration/workflow_results.py`). */
export const WORKFLOW_RESULT_REASONS = [
  "workflow_execution_failed",
  "workflow_result_incomplete",
  "workflow_result_required",
  "workflow_result_missing",
  "workflow_result_invalid",
  "workflow_result_wrong_run",
  "workflow_result_not_done",
  "workflow_evidence_required",
  "workflow_outputs_required",
  "workflow_outputs_too_large",
  "workflow_review_verdict_required",
  "workflow_review_feedback_required",
  "workflow_review_changes_requested",
  "workflow_loop_limit_reached",
  "workflow_verification_failed",
] as const;

export type WorkflowBlock =
  | { kind: "result"; reason: (typeof WORKFLOW_RESULT_REASONS)[number] | "unknown"; note?: string }
  | { kind: "admission"; detail: string }
  | { kind: "interrupted" }
  | { kind: "rejected" };

export type WorkflowStepRawStatus =
  | WorkflowRun["status"]
  | NonNullable<WorkflowRun["parallelSteps"]>[string];

export interface WorkflowStepDependency {
  workItemId: string;
  workflowStepId: string;
  position: number;
  name: string;
  ownerAgentId: string;
  state: WorkflowStepState;
  completed: boolean;
}

export type WorkflowStepWaitingFor =
  | { kind: "steps"; dependencies: WorkflowStepDependency[] }
  | { kind: "owner"; reason: "approval" | "input" | "blocked" | "paused" };

export type WorkflowStepAction =
  | { kind: "approve"; stepId: string }
  | { kind: "answer"; stepId: string }
  | { kind: "resume"; stepId: string }
  | { kind: "retry"; stepId: string }
  | { kind: "rework"; stepId: string };

export interface WorkflowStepDetail {
  assignment: WorkflowAssignment;
  position: number;
  name: string;
  ownerAgentId: string;
  state: WorkflowStepState;
  rawStatus: WorkflowStepRawStatus;
  dependsOn: WorkflowStepDependency[];
  waitingOn: WorkflowStepDependency[];
  waitingFor: WorkflowStepWaitingFor | null;
  question?: WorkflowQuestion;
  block?: WorkflowBlock;
  action?: WorkflowStepAction;
}

function resolveStepQuestion(
  run: WorkflowRun,
  assignment: WorkflowAssignment,
  rawStatus: WorkflowStepRawStatus,
): WorkflowQuestion | undefined {
  if (rawStatus !== "awaiting_input") return undefined;
  const result = run.attemptResults?.filter(item => item.assignmentId === assignment.assignmentId).at(-1);
  if (result?.status !== "question") return undefined;
  return {
    question: result.question ?? "",
    options: result.options ?? [],
    ...(result.optionEffects?.length ? { optionEffects: result.optionEffects } : {}),
  };
}

function resolveStepBlock(
  run: WorkflowRun,
  assignment: WorkflowAssignment,
  rawStatus: WorkflowStepRawStatus,
): WorkflowBlock | undefined {
  if (rawStatus !== "blocked") return undefined;
  // Parallel branches track admission errors per step; never leak a global
  // sequential admissionError onto an unrelated branch.
  const admissionError = run.parallelSteps
    ? run.parallelAdmissionErrors?.[assignment.workflowStepId]
    : run.admissionError;
  if (admissionError) return { kind: "admission", detail: admissionError };
  const sameAttempt = (item: { assignmentId: string }) => item.assignmentId === assignment.assignmentId;
  if (run.interruptions?.some(sameAttempt)) return { kind: "interrupted" };
  const result = run.attemptResults?.filter(sameAttempt).at(-1);
  if (result?.status === "blocked") {
    const reason = (WORKFLOW_RESULT_REASONS as readonly string[]).includes(result.reason ?? "")
      ? result.reason as (typeof WORKFLOW_RESULT_REASONS)[number]
      : "unknown";
    const note = reason === "workflow_review_changes_requested" || reason === "workflow_loop_limit_reached"
      ? result.outputs.reviewFeedback ?? result.note : result.note;
    return { kind: "result", reason, ...(note ? { note } : {}) };
  }
  if (run.gateDecisions.some(decision => sameAttempt(decision) && decision.kind === "reject")) {
    return { kind: "rejected" };
  }
  return { kind: "result", reason: "unknown" };
}

function stepRawStatus(run: WorkflowRun, assignment: WorkflowAssignment, position: number): WorkflowStepRawStatus {
  if (run.parallelSteps) {
    const status = run.parallelSteps[assignment.workflowStepId];
    if (status === "succeeded") return "succeeded";
    if (run.status === "cancelled") return "cancelled";
    return status ?? "pending";
  }
  if (run.status === "completed" || position < run.currentIndex) return "completed";
  if (position > run.currentIndex) return run.status === "cancelled" ? "cancelled" : "pending";
  return run.status;
}

/** Per-step projection of owner, state, dependencies, wait target, block reason, and next action. */
export function workflowStepDetails(run: WorkflowRun): WorkflowStepDetail[] {
  const states = workflowStepStates(run);
  const byWorkItemId = new Map(
    run.assignments.map((assignment, position) => [
      assignment.workItemId,
      { assignment, position, state: states[position], name: workflowStepName(run, assignment) },
    ]),
  );

  return run.assignments.map((assignment, position) => {
    const state = states[position];
    const rawStatus = stepRawStatus(run, assignment, position);
    const depWorkItemIds = assignment.dependsOnWorkItemIds !== undefined
      ? assignment.dependsOnWorkItemIds
      : !run.parallelSteps && position > 0
        ? [run.assignments[position - 1].workItemId]
        : [];
    const seen = new Set<string>();
    const dependsOn: WorkflowStepDependency[] = [];
    for (const workItemId of depWorkItemIds) {
      if (seen.has(workItemId)) continue;
      seen.add(workItemId);
      const dep = byWorkItemId.get(workItemId);
      if (!dep) continue;
      dependsOn.push({
        workItemId,
        workflowStepId: dep.assignment.workflowStepId,
        position: dep.position,
        name: dep.name,
        ownerAgentId: dep.assignment.workOwnerAgentId,
        state: dep.state,
        completed: dep.state === "done",
      });
    }

    const waitingOn = state === "pending" ? dependsOn.filter(dep => !dep.completed) : [];
    const question = resolveStepQuestion(run, assignment, rawStatus);
    const block = state === "paused" ? undefined : resolveStepBlock(run, assignment, rawStatus);

    let waitingFor: WorkflowStepWaitingFor | null = null;
    let action: WorkflowStepAction | undefined;
    if (rawStatus === "awaiting_approval") {
      waitingFor = { kind: "owner", reason: "approval" };
      action = { kind: "approve", stepId: assignment.workflowStepId };
    } else if (rawStatus === "awaiting_input") {
      waitingFor = { kind: "owner", reason: "input" };
      action = { kind: "answer", stepId: assignment.workflowStepId };
    } else if (state === "paused") {
      waitingFor = { kind: "owner", reason: "paused" };
      action = { kind: "resume", stepId: assignment.workflowStepId };
    } else if (rawStatus === "blocked") {
      waitingFor = { kind: "owner", reason: "blocked" };
      action = block?.kind === "result" && (
        (run.parallelSteps && block.reason === "workflow_review_changes_requested")
        || (run.loop?.reviewIndex === position && block.reason === "workflow_loop_limit_reached")
      )
        ? { kind: "rework", stepId: assignment.workflowStepId }
        : { kind: "retry", stepId: assignment.workflowStepId };
    } else if (state === "pending" && waitingOn.length > 0) {
      waitingFor = { kind: "steps", dependencies: waitingOn };
    }

    return {
      assignment,
      position,
      name: workflowStepName(run, assignment),
      ownerAgentId: assignment.workOwnerAgentId,
      state,
      rawStatus,
      dependsOn,
      waitingOn,
      waitingFor,
      ...(question ? { question } : {}),
      ...(block ? { block } : {}),
      ...(action ? { action } : {}),
    };
  });
}

/** What the current step asked its owner, while the run waits on the answer. */
export function workflowQuestion(run: WorkflowRun): WorkflowQuestion | undefined {
  if (run.status !== "awaiting_input") return undefined;
  return workflowStepDetails(run)[run.currentIndex]?.question;
}

/** Why the current step is blocked, from the newest fact recorded on it. */
export function workflowBlock(run: WorkflowRun): WorkflowBlock | undefined {
  if (run.status !== "blocked") return undefined;
  return workflowStepDetails(run)[run.currentIndex]?.block;
}

/** Match only this attempt or its direct continuation, never a prior review cycle. */
export function workflowContinuation(run: WorkflowRun, step = currentWorkflowAssignment(run)) {
  if (!step?.maxContinuations || run.status === "completed" || run.status === "cancelled"
    || run.teamSnapshot.workflowSteps?.find(s => s.id === step.workflowStepId)?.verificationCheck) return;
  const status = run.parallelSteps?.[step.workflowStepId] ?? run.status;
  const previous = latestStepResult(run, step.workflowStepId);
  const paused = status === "blocked" && previous?.assignmentId === step.assignmentId && previous.continuationPause;
  const continuing = Boolean(previous?.autoContinue && previous.workflowAttempt + 1 === step.workflowAttempt);
  const manual = run.recoveryDecisions?.some(d => d.kind === "resume" && d.workflowStepId === step.workflowStepId
    && d.workflowAttempt + 1 === step.workflowAttempt);
  const decisions = run.recoveryDecisions?.filter(d => d.assignmentId === step.assignmentId);
  return {
    paused, manual, continuing, active: status === "ready",
    count: continuing ? previous?.autoContinue : paused || manual ? previous?.continuationCount : undefined,
    note: paused || continuing || manual ? previous?.note : undefined,
    budget: paused ? previous?.requiredBudget : undefined,
    pauseRequested: decisions?.some(d => d.kind === "pause"),
    guided: decisions?.some(d => d.kind === "guide"),
  };
}

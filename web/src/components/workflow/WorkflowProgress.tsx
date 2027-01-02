"use client";

import "../../styles/features/workflow.css";

import { Fragment, useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { SaveTemporaryWorkflow } from "./SaveTemporaryWorkflow";
import { useTranslation } from "react-i18next";
import type { WorkflowAttemptResult, WorkflowRun } from "relay-core";
import {
  completedWorkflowSteps,
  currentWorkflowAssignment, workflowContinuation,
  workflowParallelRoleKey,
  WORKFLOW_RESULT_REASONS,
  workflowStepDetails,
  workflowStepName,
  type WorkflowBlock,
  type WorkflowStepAction,
  type WorkflowStepState,
  type WorkflowStepWaitingFor,
} from "../../lib/workflowRuns";
import { OVERLAY_TAKEOVER_QUERY } from "../../lib/breakpoints";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useSheetDrag } from "../../hooks/useSheetDrag";
import { deriveWorkflowAttemptFollowUp, type StepFollowUp } from "../../lib/stepFollowUp";
import { NextSteps } from "../NextSteps";
import { DisclosureChevron, ICON } from "../icons";
import { Button } from "../ui/button";
import { WorkflowAgentFace } from "./WorkflowAgentFace";
import { WorkflowGraph } from "./WorkflowGraph";
import {
  Dialog, DialogBackdrop, DialogClose, DialogContent, DialogPortal,
  DialogTitle, DialogTrigger, DialogViewport,
} from "../ui/dialog";

const RUN_STATUS_KEY: Record<WorkflowRun["status"], string> = {
  awaiting_approval: "workflow.status_awaiting_approval",
  awaiting_input: "workflow.status_awaiting_input",
  ready: "workflow.status_running",
  blocked: "workflow.status_blocked",
  completed: "workflow.status_completed",
  cancelled: "workflow.status_cancelled",
};

const STEP_STATE_KEY: Record<WorkflowStepState, string> = {
  done: "workflow.step_done",
  current: "workflow.step_running",
  queued: "workflow.parallel_queued",
  waiting: "workflow.step_waiting",
  paused: "workflow.paused",
  blocked: "workflow.step_blocked",
  cancelled: "workflow.step_cancelled",
  pending: "workflow.step_pending",
};

const OWNER_WAIT_KEY: Record<Extract<WorkflowStepWaitingFor, { kind: "owner" }>["reason"], string> = {
  approval: "workflow.waiting_owner_approval",
  input: "workflow.waiting_owner_input",
  paused: "workflow.waiting_resume",
  blocked: "workflow.waiting_owner_blocked",
};

const ACTION_KEY: Record<WorkflowStepAction["kind"], string> = {
  approve: "workflow.action_go_approve",
  answer: "workflow.action_go_answer",
  resume: "workflow.action_go_resume",
  retry: "workflow.action_go_retry",
  rework: "workflow.action_go_rework",
};

/** A phone held in the hand: the run details are a sheet pulled up from the
 *  band and dismissed by pulling it back down (mobile-native.css). */
const TOUCH_SHEET_QUERY = `${OVERLAY_TAKEOVER_QUERY} and (pointer: coarse)`;

/** The step the run is on — or stopped at. The ledger marks it as the
 *  current step and highlights it (workflow-progress.css). */
const LIVE_STATES: ReadonlySet<WorkflowStepState> = new Set(["current", "queued", "waiting", "paused", "blocked"]);

/** That step is what a person opened the sheet to see; a 20-step ledger
 *  otherwise opens on step 1. */
const LIVE_STEP = '.workflow-timeline-step[aria-current="step"]';

function blockKey(block: WorkflowBlock): [string, Record<string, string>?] {
  switch (block.kind) {
    case "admission": return ["workflow.block_admission", { detail: block.detail }];
    case "interrupted": return ["workflow.block_interrupted"];
    case "rejected": return ["workflow.block_rejected"];
    default: return [`workflow.reason.${block.reason}`];
  }
}

function RecordedTime({ timestamp, lead = "" }: { timestamp?: string; lead?: string }) {
  const { i18n } = useTranslation();
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
  return <>{lead}<time dateTime={timestamp}>{new Date(timestamp).toLocaleString(i18n.language || undefined)}</time></>;
}

function AttemptResult({
  result,
  inputs,
  followUp,
  onSendNextStep,
}: {
  result: WorkflowAttemptResult;
  inputs?: string[];
  followUp: StepFollowUp | null;
  onSendNextStep?: (step: string) => void | Promise<boolean>;
}) {
  const { t } = useTranslation();
  const reason = (WORKFLOW_RESULT_REASONS as readonly string[]).includes(result.reason ?? "")
    ? result.reason : "unknown";
  const outputs = Object.entries(result.outputs);
  return (
    <div className="workflow-timeline-attempt" data-testid="workflow-attempt"
      data-attempt={result.workflowAttempt} data-state={result.status}>
      <p className="workflow-timeline-meta">
        {t("workflow.attempt", { attempt: result.workflowAttempt })}
        {result.loopIteration ? ` · ${t("workflow.loop_iteration", { iteration: result.loopIteration })}` : null}
        {` · ${t(result.autoContinue ? "workflow.turn_ended" : result.continuationPause ? "workflow.paused" : result.status === "succeeded" ? "workflow.step_done"
          : result.status === "question" ? "workflow.step_asked" : "workflow.step_blocked")}`}
        <RecordedTime timestamp={result.timestamp} lead=" · " />
      </p>
      {result.status === "question" && result.question ? <p className="workflow-timeline-note">{result.question}</p> : null}
      {result.autoContinue && <p className="workflow-timeline-meta">{t("workflow.continued", { used: result.autoContinue })}</p>}
      {result.continuationPause && <p className="workflow-timeline-meta">{t(`workflow.paused_${result.continuationPause}`, { limit: result.continuationCount })}</p>}
      {result.status === "blocked" && !result.autoContinue && !result.continuationPause ? <p className="workflow-timeline-reason">{t(`workflow.reason.${reason}`)}</p> : null}
      {result.verificationResult && <div className="workflow-timeline-verification" data-status={result.verificationResult.status}>
        <p className="workflow-timeline-verification-status">{t(`workflow.verification_${result.verificationResult.status}`)}</p>
        {result.verificationResult.candidateCommit && <code className="workflow-timeline-code break-all">{result.verificationResult.candidateCommit}</code>}
        {result.verificationResult.output && <pre className="workflow-timeline-pre whitespace-pre-wrap break-words">{result.verificationResult.output}</pre>}
      </div>}
      {inputs?.length ? <p className="workflow-timeline-meta">{t("workflow.parallel_input_versions", { steps: inputs.join(t("workflow.list_separator")) })}</p> : null}
      {result.note ? <p className="workflow-timeline-note">{result.note}</p> : null}
      {result.evidence?.length ? <ul className="workflow-timeline-evidence detail-hint">{result.evidence.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}
      {outputs.length ? (
        <dl className="workflow-timeline-outputs">
          {outputs.map(([name, value]) => (
            <div key={name} className="workflow-timeline-output grid gap-(--sp-1) min-w-0">
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {followUp ? (
        <NextSteps
          embedded
          steps={followUp.suggestions}
          readOnly={!followUp.interactive}
          onSelect={followUp.interactive ? onSendNextStep : undefined}
          statusNote={followUp.statusKey ? t(followUp.statusKey) : null}
          statusTone={followUp.tone}
        />
      ) : null}
    </div>
  );
}

type RunViewProps = {
  run: WorkflowRun;
  agentName: (agentId: string) => string;
  agentImage?: (agentId: string) => string | null | undefined;
  canSendNextStep?: boolean;
  onSendNextStep?: (step: string) => void | Promise<boolean>;
  onOpenActionStep?: (stepId: string) => void;
};

export function WorkflowRunSummary({
  run,
  agentName,
  agentImage,
  hideName = false,
  trailingLabel,
}: RunViewProps & {
  hideName?: boolean;
  trailingLabel?: string;
}) {
  const { t } = useTranslation();
  const current = currentWorkflowAssignment(run);
  const continuation = workflowContinuation(run, current);
  const done = completedWorkflowSteps(run);
  const name = typeof run.workflowSnapshot?.name === "string" ? run.workflowSnapshot.name : run.teamSnapshot.name;

  return (
    <div className="workflow-run-summary" data-state={continuation?.paused ? "paused" : run.status}>
      <div className="workflow-run-overview">
        {!hideName ? <strong className="workflow-run-name strong-caption">{name || t("workflow.section_title")}</strong> : null}
        <span className="workflow-progress-status">{t(continuation?.paused ? "workflow.paused" : continuation?.active && continuation.continuing
          ? "workflow.continuing" : RUN_STATUS_KEY[run.status])}</span>
        <span className="workflow-run-metrics tnum">
          <span className="workflow-run-count">{t("workflow.progress_position", { done, total: run.assignments.length })}</span>
          {continuation?.count != null && <span className="workflow-run-count">
            {t("workflow.continuation_count", { used: continuation.count, limit: current?.maxContinuations })}
          </span>}
          {run.loop ? <span className="workflow-run-count">
            {run.loop.iteration > run.loop.maxIterations
              ? t("workflow.extra_cycle", { cycle: run.loop.iteration - run.loop.maxIterations })
              : t("workflow.loop_progress", { iteration: run.loop.iteration, limit: run.loop.maxIterations })}
          </span> : null}
        </span>
        {trailingLabel ? <span className="workflow-run-eyebrow">{trailingLabel}</span> : null}
      </div>
      {current && run.status !== "completed" ? (
        <div className="workflow-run-step">
          <span>{workflowStepName(run, current)}</span>
          <span className="workflow-run-agent inline-flex items-center gap-(--sp-1-5)">
            <WorkflowAgentFace imageUrl={agentImage?.(current.workOwnerAgentId)} />
            {agentName(current.workOwnerAgentId)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function WorkflowProgress({ run, agentName, agentImage, canSendNextStep, onSendNextStep, onOpenActionStep, cancelAction }: RunViewProps & { cancelAction?: ReactNode }) {
  const { t } = useTranslation();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pendingActionRef = useRef<string | null>(null);
  const handoffToActionRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const touchSheet = useMediaQuery(TOUCH_SHEET_QUERY);
  const { offset: dragY, handlers: dragHandlers, reset: resetDrag } = useSheetDrag(() => setOpen(false), touchSheet);
  const details = workflowStepDetails(run);
  const attention = details.filter(item => item.waitingFor?.kind === "owner");
  const singleAttention = attention.length === 1 ? attention[0] : undefined;
  const singleAttentionReason = singleAttention?.block && blockKey(singleAttention.block);
  const done = completedWorkflowSteps(run);
  const workflowTitle = typeof run.workflowSnapshot?.name === "string"
    ? run.workflowSnapshot.name
    : run.teamSnapshot.name || t("workflow.section_title");
  const graphSubtitle = `${t(workflowContinuation(run)?.paused ? "workflow.paused" : RUN_STATUS_KEY[run.status])} · ${t("workflow.progress_position", { done, total: run.assignments.length })}`;

  const handleSelectStep = useCallback((stepId: string) => {
    setSelectedStepId(stepId);
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const target = scrollerRef.current?.querySelector<HTMLElement>(`[data-workflow-step-id="${CSS.escape(stepId)}"]`);
    target?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest" });
    target?.focus({ preventScroll: true });
  }, []);

  const handleOpenAction = useCallback((stepId: string) => {
    if (!onOpenActionStep) return;
    handoffToActionRef.current = true;
    pendingActionRef.current = stepId;
    setOpen(false);
  }, [onOpenActionStep]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      handoffToActionRef.current = false;
      pendingActionRef.current = null;
    }
    setOpen(nextOpen);
  }, []);

  const revealLiveStep = useCallback((scroller: HTMLDivElement | null) => {
    scrollerRef.current = scroller;
    if (!scroller || !touchSheet) return;
    const step = scroller.querySelector<HTMLElement>(LIVE_STEP);
    if (!step) return;
    /* Below the sticky summary, a third of the way down: the steps before it
       stay a pull away, the ones after it in view. */
    const offset = step.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += offset - scroller.clientHeight / 3;
  }, [touchSheet]);

  return (
    <section className="workflow-progress" aria-label={t("workflow.timeline_title")}>
      <WorkflowRunSummary run={run} agentName={agentName} agentImage={agentImage} />
      {/* The phone band's progress: one segment per step, so how far the run
          has come reads before any number. Decorative; the count says it. */}
      <span className="workflow-progress-meter" aria-hidden="true"
        style={{ "--done": done, "--total": Math.max(run.assignments.length, 1) } as CSSProperties} />
      <Dialog
        open={open}
        onOpenChange={handleOpenChange}
        onOpenChangeComplete={next => {
          if (next) return;
          resetDrag();
          const stepId = pendingActionRef.current;
          pendingActionRef.current = null;
          if (stepId && onOpenActionStep) onOpenActionStep(stepId);
        }}
      >
        <div className="workflow-progress-actions">
          {cancelAction}
          <DialogTrigger className="workflow-progress-open" render={<Button type="button" variant="outline" size="sm" />}>
            <span className="workflow-progress-open-label">{t("workflow.view_run_details")}</span>
            <DisclosureChevron size={ICON.md} aria-hidden="true" />
          </DialogTrigger>
        </div>
        <DialogPortal>
          <DialogBackdrop className="dialog-backdrop" />
          <DialogViewport className="dialog-viewport workflow-run-viewport">
            <DialogContent className="dialog-modal workflow-run-dialog" initialFocus={headingRef}
              finalFocus={() => !handoffToActionRef.current}
              data-dragging={dragY > 0 || undefined}
              style={dragY > 0 ? ({ transform: `translateY(${dragY}px)`, "--sheet-drag": `${dragY}px` } as CSSProperties) : undefined}>
              <header className="workflow-run-dialog-header" {...dragHandlers}>
                <DialogTitle ref={headingRef} tabIndex={-1} className="dialog-title">
                  {workflowTitle}
                </DialogTitle>
                <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                  {t("sheet.close")}
                </DialogClose>
              </header>
              <div ref={revealLiveStep} className="workflow-run-scroll" tabIndex={0} role="region" aria-label={t("workflow.run_steps")}>
                <div className="workflow-run-dialog-summary">
                  <WorkflowRunSummary
                    run={run}
                    agentName={agentName}
                    agentImage={agentImage}
                    hideName
                    trailingLabel={t("workflow.timeline_title")}
                  />
                  <SaveTemporaryWorkflow key={run.workflowRunId} run={run} />
                  {singleAttention ? (
                    <>
                      {singleAttentionReason ? <p className="workflow-timeline-reason">{t(singleAttentionReason[0], singleAttentionReason[1])}</p> : null}
                      {singleAttention.block?.kind === "result" && singleAttention.block.note ? <p className="workflow-timeline-note">{singleAttention.block.note}</p> : null}
                      {singleAttention.question?.question ? <p className="workflow-timeline-note">{singleAttention.question.question}</p> : null}
                      {singleAttention.waitingFor?.kind === "owner" ? (
                        <div className="workflow-timeline-next">
                          <span className="workflow-timeline-meta">{t(OWNER_WAIT_KEY[singleAttention.waitingFor.reason])}</span>
                          {onOpenActionStep && singleAttention.action ? (
                            <Button type="button" variant="outline" size="xs" onClick={() => handleOpenAction(singleAttention.action!.stepId)}>
                              {t(ACTION_KEY[singleAttention.action.kind])}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : attention.length > 1 ? (
                    <ul className="workflow-attention-list" aria-label={t("workflow.attention_summary_label")}>
                      {attention.map(item => {
                        const itemReason = item.block && blockKey(item.block);
                        return (
                          <li key={item.assignment.workItemId} className="workflow-attention-item">
                            <div className="workflow-attention-copy">
                              <button
                                type="button"
                                className="workflow-dependency-link"
                                onClick={() => handleSelectStep(item.assignment.workflowStepId)}
                              >
                                {t("workflow.dependency_target", {
                                  step: item.name,
                                  agent: agentName(item.ownerAgentId),
                                })}
                              </button>
                              <span className={itemReason ? "workflow-timeline-reason" : "workflow-timeline-meta"}>
                                {itemReason
                                  ? t(itemReason[0], itemReason[1])
                                  : item.waitingFor?.kind === "owner"
                                    ? t(OWNER_WAIT_KEY[item.waitingFor.reason])
                                    : null}
                              </span>
                            </div>
                            {onOpenActionStep && item.action ? (
                              <Button type="button" variant="outline" size="xs" onClick={() => handleOpenAction(item.action!.stepId)}>
                                {t(ACTION_KEY[item.action.kind])}
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>
                <WorkflowGraph
                  mode="run"
                  title={workflowTitle}
                  subtitle={graphSubtitle}
                  run={run}
                  agentName={agentName}
                  agentImage={agentImage}
                  selectedStepId={selectedStepId}
                  onSelectStep={handleSelectStep}
                  compact
                  hideHeader
                />
                <WorkflowRunLedger
                  run={run}
                  agentName={agentName}
                  agentImage={agentImage}
                  selectedStepId={selectedStepId}
                  onSelectStep={handleSelectStep}
                  onOpenActionStep={onOpenActionStep ? handleOpenAction : undefined}
                  canSendNextStep={canSendNextStep}
                  onSendNextStep={onSendNextStep ? (step) => {
                    setOpen(false);
                    return onSendNextStep(step);
                  } : undefined}
                />
              </div>
            </DialogContent>
          </DialogViewport>
        </DialogPortal>
      </Dialog>
    </section>
  );
}

/** The run's frozen steps, attempts and decisions in their recorded order. */
export function WorkflowRunLedger({
  run,
  agentName,
  agentImage,
  selectedStepId,
  onSelectStep,
  onOpenActionStep,
  canSendNextStep = false,
  onSendNextStep,
}: RunViewProps & {
  selectedStepId?: string | null;
  onSelectStep?: (stepId: string) => void;
}) {
  const { t } = useTranslation();
  const details = workflowStepDetails(run);
  const groups = [...new Set(run.assignments.flatMap(item => item.workflowStageId ? [item.workflowStageId] : []))];
  const legacyParallel = run.parallelSteps && !groups.length && !run.assignments.some(item => item.workflowReview);

  return (
    <ol className="workflow-timeline">
      {details.map(detail => {
        const { assignment, position, state, waitingOn, waitingFor, block, action } = detail;
        const results = (run.attemptResults ?? []).filter(result => result.workflowStepId === assignment.workflowStepId);
        const currentResult = results.find(result => result.assignmentId === assignment.assignmentId);
        const role = assignment.workflowStageId
          ? t("workflow.parallel_group", { number: groups.indexOf(assignment.workflowStageId) + 1 })
          : assignment.workflowReview ? t("workflow.execution_review")
          : legacyParallel ? t(workflowParallelRoleKey(position)) : null;
        const reason = state === "blocked" && block && (block.kind !== "result" || currentResult?.status !== "blocked")
          ? blockKey(block)
          : null;
        const inputs = (result: WorkflowAttemptResult) => result.inputAssignmentIds?.flatMap(id => {
          const input = run.attemptResults?.find(item => item.assignmentId === id);
          const step = run.assignments.find(item => item.workflowStepId === input?.workflowStepId);
          return input && step ? [t("workflow.parallel_input_version", {
            step: workflowStepName(run, step), attempt: input.workflowAttempt,
          })] : [];
        });
        return (
          <li key={assignment.workItemId} className="workflow-timeline-step" data-state={state}
            data-workflow-step-id={assignment.workflowStepId}
            data-selected={selectedStepId === assignment.workflowStepId ? "true" : undefined}
            tabIndex={-1}
            aria-current={LIVE_STATES.has(state) && (!run.parallelSteps || position === run.currentIndex) ? "step" : undefined}>
            <div className="workflow-timeline-head">
              <span className="workflow-step-index tnum" aria-hidden="true">{position + 1}</span>
              <span className="workflow-timeline-name">{detail.name}</span>
              <span className="workflow-timeline-state">{t(STEP_STATE_KEY[state])}</span>
            </div>
            <p className="workflow-timeline-meta workflow-timeline-owner">
              <WorkflowAgentFace imageUrl={agentImage?.(assignment.workOwnerAgentId)} />
              <span>
                {agentName(assignment.workOwnerAgentId)}
                {role ? ` · ${role}` : ""}
                {assignment.workflowAttempt > 1 ? ` · ${t("workflow.attempt", { attempt: assignment.workflowAttempt })}` : ""}
                {assignment.awaitApproval ? ` · ${t("workflow.gate_badge")}` : ""}
              </span>
            </p>
            {reason ? <p className="workflow-timeline-reason" data-block-kind={block?.kind}>{t(reason[0], reason[1])}</p> : null}
            {waitingFor?.kind === "steps" && waitingOn.length ? (
              <p className="workflow-timeline-meta workflow-timeline-waiting">
                <span>{t("workflow.parallel_waiting_prefix")}</span>{" "}
                {waitingOn.map((dep, index) => {
                  const label = t("workflow.dependency_target", {
                    step: dep.name,
                    agent: agentName(dep.ownerAgentId),
                  });
                  return (
                    <Fragment key={dep.workItemId}>
                      {index > 0 ? <span>{t("workflow.list_separator")}</span> : null}
                      {onSelectStep ? (
                        <button
                          type="button"
                          className="workflow-dependency-link"
                          data-dependency-step-id={dep.workflowStepId}
                          onClick={() => onSelectStep(dep.workflowStepId)}
                        >
                          {label}
                        </button>
                      ) : <span>{label}</span>}
                    </Fragment>
                  );
                })}
              </p>
            ) : null}
            {waitingFor?.kind === "owner" ? (
              <div className="workflow-timeline-next">
                <span className="workflow-timeline-meta">{t(OWNER_WAIT_KEY[waitingFor.reason])}</span>
                {onOpenActionStep && action ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => onOpenActionStep(action.stepId)}
                  >
                    {t(ACTION_KEY[action.kind])}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {results.map(result => (
              <AttemptResult
                key={result.assignmentId}
                result={result}
                inputs={inputs(result)}
                followUp={deriveWorkflowAttemptFollowUp(run, result, { canSend: canSendNextStep && Boolean(onSendNextStep) })}
                onSendNextStep={onSendNextStep}
              />
            ))}
            {[...run.gateDecisions, ...(run.recoveryDecisions ?? [])]
              .filter(decision => decision.workflowStepId === assignment.workflowStepId)
              .map((decision, index) => <div className="workflow-timeline-decision" key={decision.id ?? `${decision.kind}-${index}`}>
                <span className="workflow-timeline-meta">
                  <span>{t(`workflow.decision_${decision.kind}`)}</span>
                  {` · ${t("workflow.attempt", { attempt: decision.workflowAttempt })}`}
                  <RecordedTime timestamp={decision.timestamp} lead=" · " />
                </span>
                {decision.extraMinutes ? <span> · {t("workflow.add_minutes")} +{decision.extraMinutes}</span> : null}
                {decision.extraTokens ? <span> · {t("workflow.add_tokens")} +{decision.extraTokens}</span> : null}
                {decision.answer ? <p className="workflow-timeline-note">{decision.answer}</p> : null}
              </div>)}
            {(run.interruptions ?? []).filter(item => item.workflowStepId === assignment.workflowStepId)
              .map((item, index) => <p className="workflow-timeline-reason" key={`interruption-${index}`}>
                {t("workflow.block_interrupted")}<RecordedTime timestamp={item.timestamp} lead=" · " />
              </p>)}
          </li>
        );
      })}
    </ol>
  );
}

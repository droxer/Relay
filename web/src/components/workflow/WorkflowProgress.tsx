"use client";

import "../../styles/features/workflow.css";


import { useCallback, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowAttemptResult, WorkflowRun } from "relay-core";
import {
  completedWorkflowSteps,
  currentWorkflowAssignment,
  workflowParallelRoleKey,
  WORKFLOW_RESULT_REASONS,
  workflowBlock,
  workflowQuestion,
  workflowStepName,
  workflowStepStates,
  type WorkflowBlock,
  type WorkflowStepState,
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
  blocked: "workflow.step_blocked",
  cancelled: "workflow.step_cancelled",
  pending: "workflow.step_pending",
};

/** A phone held in the hand: the run details are a sheet pulled up from the
 *  band and dismissed by pulling it back down (mobile-native.css). */
const TOUCH_SHEET_QUERY = `${OVERLAY_TAKEOVER_QUERY} and (pointer: coarse)`;

/** The step the run is on — or stopped at. The ledger marks it as the
 *  current step and highlights it (workflow.css). */
const LIVE_STATES: ReadonlySet<WorkflowStepState> = new Set(["current", "queued", "waiting", "blocked"]);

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
  onPrefillNextStep,
}: {
  result: WorkflowAttemptResult;
  inputs?: string[];
  followUp?: StepFollowUp;
  onPrefillNextStep?: (step: string) => void;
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
        {` · ${t(result.status === "succeeded" ? "workflow.step_done"
          : result.status === "question" ? "workflow.step_asked" : "workflow.step_blocked")}`}
        <RecordedTime timestamp={result.timestamp} lead=" · " />
      </p>
      {result.status === "question" && result.question ? <p className="workflow-timeline-reason">{result.question}</p> : null}
      {result.status === "blocked" ? <p className="workflow-timeline-reason">{t(`workflow.reason.${reason}`)}</p> : null}
      {result.verificationResult && <div className="workflow-timeline-reason">
        <p>{t(`workflow.verification_${result.verificationResult.status}`)}</p>
        {result.verificationResult.candidateCommit && <code className="break-all">{result.verificationResult.candidateCommit}</code>}
        {result.verificationResult.output && <pre className="whitespace-pre-wrap break-words">{result.verificationResult.output}</pre>}
      </div>}
      {inputs?.length ? <p className="workflow-timeline-meta">{t("workflow.parallel_input_versions", { steps: inputs.join(t("workflow.list_separator")) })}</p> : null}
      {result.note ? <p className="workflow-timeline-reason">{result.note}</p> : null}
      {result.evidence?.length ? <ul className="workflow-timeline-evidence">{result.evidence.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}
      {outputs.length ? (
        <dl className="workflow-timeline-outputs">
          {outputs.map(([name, value]) => (
            <div key={name} className="workflow-timeline-output">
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
          onSelect={followUp.interactive ? onPrefillNextStep : undefined}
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
  canPrefillNextStep?: boolean;
  onPrefillNextStep?: (step: string) => void;
};

export function WorkflowRunSummary({ run, agentName, agentImage }: RunViewProps) {
  const { t } = useTranslation();
  const current = currentWorkflowAssignment(run);
  const done = completedWorkflowSteps(run);
  const name = typeof run.workflowSnapshot?.name === "string" ? run.workflowSnapshot.name : run.teamSnapshot.name;

  return (
    <div className="workflow-run-summary" data-state={run.status}>
      <div className="workflow-run-overview">
        <strong className="workflow-run-name">{name || t("workflow.section_title")}</strong>
        <span className="workflow-progress-status">{t(RUN_STATUS_KEY[run.status])}</span>
        <span className="workflow-run-metrics tnum">
          <span className="workflow-run-count">{t("workflow.progress_position", { done, total: run.assignments.length })}</span>
          {run.loop ? <span className="workflow-run-count">
            {t("workflow.loop_progress", { iteration: run.loop.iteration, limit: run.loop.maxIterations })}
          </span> : null}
        </span>
      </div>
      {current && run.status !== "completed" ? (
        <div className="workflow-run-step">
          <span>{workflowStepName(run, current)}</span>
          <span className="workflow-run-agent">
            <WorkflowAgentFace imageUrl={agentImage?.(current.workOwnerAgentId)} />
            {agentName(current.workOwnerAgentId)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function WorkflowProgress({ run, agentName, agentImage, canPrefillNextStep, onPrefillNextStep }: RunViewProps) {
  const { t } = useTranslation();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const touchSheet = useMediaQuery(TOUCH_SHEET_QUERY);
  const { offset: dragY, handlers: dragHandlers, reset: resetDrag } = useSheetDrag(() => setOpen(false), touchSheet);
  const block = workflowBlock(run);
  const reason = block && blockKey(block);
  const question = workflowQuestion(run);
  const done = completedWorkflowSteps(run);
  const workflowTitle = typeof run.workflowSnapshot?.name === "string"
    ? run.workflowSnapshot.name
    : run.teamSnapshot.name || t("workflow.section_title");
  const graphSubtitle = `${t(RUN_STATUS_KEY[run.status])} · ${t("workflow.progress_position", { done, total: run.assignments.length })}`;

  const handleSelectStep = useCallback((stepId: string) => {
    setSelectedStepId(stepId);
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const target = scrollerRef.current?.querySelector<HTMLElement>(`[data-workflow-step-id="${CSS.escape(stepId)}"]`);
    target?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest" });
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
      <Dialog open={open} onOpenChange={setOpen} onOpenChangeComplete={next => { if (!next) resetDrag(); }}>
        <DialogTrigger className="workflow-progress-open" render={<Button type="button" variant="outline" size="sm" />}>
          <span className="workflow-progress-open-label">{t("workflow.view_run_details")}</span>
          <DisclosureChevron size={ICON.md} aria-hidden="true" />
        </DialogTrigger>
        <DialogPortal>
          <DialogBackdrop className="dialog-backdrop" />
          <DialogViewport className="dialog-viewport workflow-run-viewport">
            <DialogContent className="dialog-modal workflow-run-dialog" initialFocus={headingRef}
              data-dragging={dragY > 0 || undefined}
              style={dragY > 0 ? ({ transform: `translateY(${dragY}px)`, "--sheet-drag": `${dragY}px` } as CSSProperties) : undefined}>
              <header className="workflow-run-dialog-header" {...dragHandlers}>
                <DialogTitle ref={headingRef} tabIndex={-1} className="dialog-title">
                  {t("workflow.timeline_title")}
                </DialogTitle>
                <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                  {t("sheet.close")}
                </DialogClose>
              </header>
              <div ref={revealLiveStep} className="workflow-run-scroll" tabIndex={0} role="region" aria-label={t("workflow.run_steps")}>
                <div className="workflow-run-dialog-summary">
                  <WorkflowRunSummary run={run} agentName={agentName} agentImage={agentImage} />
                  {reason ? <p className="workflow-timeline-reason">{t(reason[0], reason[1])}</p> : null}
                  {block?.kind === "result" && block.note ? <p className="workflow-timeline-meta">{block.note}</p> : null}
                  {question?.question ? <p className="workflow-timeline-meta">{question.question}</p> : null}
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
                />
                <WorkflowRunLedger
                  run={run}
                  agentName={agentName}
                  agentImage={agentImage}
                  selectedStepId={selectedStepId}
                  canPrefillNextStep={canPrefillNextStep}
                  onPrefillNextStep={onPrefillNextStep ? (step) => {
                    setOpen(false);
                    onPrefillNextStep(step);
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
  canPrefillNextStep = false,
  onPrefillNextStep,
}: RunViewProps & { selectedStepId?: string | null }) {
  const { t } = useTranslation();
  const states = workflowStepStates(run);
  const block = workflowBlock(run);
  const groups = [...new Set(run.assignments.flatMap(item => item.workflowStageId ? [item.workflowStageId] : []))];
  const legacyParallel = run.parallelSteps && !groups.length && !run.assignments.some(item => item.workflowReview);

  return (
    <ol className="workflow-timeline">
      {run.assignments.map((assignment, position) => {
        const state = states[position];
        const results = (run.attemptResults ?? []).filter(result => result.workflowStepId === assignment.workflowStepId);
        const currentResult = results.find(result => result.assignmentId === assignment.assignmentId);
        const role = assignment.workflowStageId
          ? t("workflow.parallel_group", { number: groups.indexOf(assignment.workflowStageId) + 1 })
          : assignment.workflowReview ? t("workflow.execution_review")
          : legacyParallel ? t(workflowParallelRoleKey(position)) : null;
        const reason = state === "blocked" && block && !currentResult && position === run.currentIndex ? blockKey(block) : null;
        const waitingOn = run.parallelSteps && state === "pending"
          ? run.assignments.filter((item, index) => states[index] !== "done" && assignment.dependsOnWorkItemIds?.includes(item.workItemId))
              .map(item => workflowStepName(run, item))
          : [];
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
            aria-current={LIVE_STATES.has(state) && (!run.parallelSteps || position === run.currentIndex) ? "step" : undefined}>
            <div className="workflow-timeline-head">
              <span className="workflow-step-index tnum" aria-hidden="true">{position + 1}</span>
              <span className="workflow-timeline-name">{workflowStepName(run, assignment)}</span>
              <span className="workflow-timeline-state">{t(STEP_STATE_KEY[state])}</span>
            </div>
            <p className="workflow-timeline-meta workflow-timeline-owner">
              <WorkflowAgentFace imageUrl={agentImage?.(assignment.workOwnerAgentId)} />
              {agentName(assignment.workOwnerAgentId)}
              {role ? ` · ${role}` : ""}
              {assignment.workflowAttempt > 1 ? ` · ${t("workflow.attempt", { attempt: assignment.workflowAttempt })}` : ""}
              {assignment.awaitApproval ? ` · ${t("workflow.gate_badge")}` : ""}
            </p>
            {reason ? <p className="workflow-timeline-reason">{t(reason[0], reason[1])}</p> : null}
            {waitingOn.length ? <p className="workflow-timeline-meta">{t("workflow.parallel_waiting_on", { steps: waitingOn.join(t("workflow.list_separator")) })}</p> : null}
            {results.map(result => (
              <AttemptResult
                key={result.assignmentId}
                result={result}
                inputs={inputs(result)}
                followUp={deriveWorkflowAttemptFollowUp(run, result, { canPrefill: canPrefillNextStep && Boolean(onPrefillNextStep) })}
                onPrefillNextStep={onPrefillNextStep}
              />
            ))}
            {[...run.gateDecisions, ...(run.recoveryDecisions ?? [])]
              .filter(decision => decision.workflowStepId === assignment.workflowStepId)
              .map((decision, index) => <div className="workflow-timeline-decision" key={decision.id ?? `${decision.kind}-${index}`}>
                <span>{t(`workflow.decision_${decision.kind}`)}</span>
                {` · ${t("workflow.attempt", { attempt: decision.workflowAttempt })}`}
                <RecordedTime timestamp={decision.timestamp} lead=" · " />
                {decision.kind === "answer" && decision.answer ? <p className="workflow-timeline-reason">{decision.answer}</p> : null}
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

import "../../styles/features/workflow.css";
import "../../styles/features/composer-slip.css";
import "../../styles/features/awaiting-input.css";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowAttemptBinding, WorkflowDecisionRecord, WorkflowRun } from "relay-core";
import { useDecideWorkflowMutation } from "../../hooks/mutations/useThreadMutations";
import {
  workflowStepDetails, workflowContinuation,
  type WorkflowBlock,
} from "../../lib/workflowRuns";
import { ContinuationControls, type AdditionalBudget } from "./ContinuationControls";
import { choiceLayout } from "./AnswerChoices";
import { ActionSend, ICON, NavMore } from "../icons";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useDialogs } from "@/components/ui/DialogProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type WorkflowDecision = WorkflowDecisionRecord["kind"];

/** The backend's answer bound (`ANSWER_LIMIT` in `collaboration/workflow_events.py`). */
const ANSWER_MAX_CHARS = 4000;

/** Something being written: the slip must not pull focus out of it. */
const TYPING_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]';

type Translate = (key: string, options?: Record<string, unknown>) => string;

function blockText(t: Translate, block: WorkflowBlock): string {
  switch (block.kind) {
    case "admission": return t("workflow.block_admission", { detail: block.detail });
    case "interrupted": return t("workflow.block_interrupted");
    case "rejected": return t("workflow.block_rejected");
    default: return t(`workflow.reason.${block.reason}`);
  }
}

/**
 * A workflow step waiting on its owner, docked on the composer like every
 * other wait on a person: approve or reject a gated step, or retry a blocked
 * one. Cancelling the whole run is rarer and destructive, so it sits in the
 * menu behind a confirmation. Every answer is bound to the attempt shown
 * here; a stale one is refused by the server and the thread refreshes.
 */
export function WorkflowSlip({
  run: liveRun,
  decide,
  agentName,
  focusOnMount = true,
  selectedStepId,
  onSelectStep,
  focusRequestKey = 0,
}: {
  run: WorkflowRun;
  decide: (kind: WorkflowDecision, binding: WorkflowAttemptBinding, answer?: string, budget?: AdditionalBudget) => Promise<unknown>;
  agentName?: (id: string) => string;
  focusOnMount?: boolean;
  selectedStepId?: string;
  onSelectStep?: (stepId: string) => void;
  focusRequestKey?: number;
}) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const [pending, setPending] = useState<WorkflowDecision | string | null>(null);
  const [writingFor, setWritingFor] = useState<string>();
  const [internalSelectedStep, setInternalSelectedStep] = useState<string>();
  const [reworkStep, setReworkStep] = useState<string>();
  const details = workflowStepDetails(liveRun);
  const actionable = liveRun.parallelSteps ? details.filter(item => item.action !== undefined) : [];
  const requestedStep = selectedStepId ?? internalSelectedStep;
  const detail = liveRun.parallelSteps
    ? (actionable.find(item => item.assignment.workflowStepId === requestedStep)
      ?? actionable.find(item => item.position === liveRun.currentIndex)
      ?? actionable[0]
      ?? details[liveRun.currentIndex])
    : details[liveRun.currentIndex];
  const assignment = detail?.assignment;
  const binding: WorkflowAttemptBinding | undefined = assignment
    ? {
        workflowRunId: liveRun.workflowRunId,
        workflowStepId: assignment.workflowStepId,
        workflowAttempt: assignment.workflowAttempt,
        assignmentId: assignment.assignmentId,
        expectedRevision: liveRun.revision,
      }
    : undefined;

  // Focus the heading, not a verb: a stray Enter must never decide, and a
  // person mid-sentence keeps the caret.
  useEffect(() => {
    if (!focusOnMount || liveRun.status === "ready") return;
    headingRef.current?.scrollIntoView?.({ block: "nearest" });
    const focused = document.activeElement;
    const typing = focused instanceof Element && focused !== document.body && focused.closest(TYPING_TARGET);
    if (!typing) headingRef.current?.focus();
  }, [focusOnMount, liveRun.status]);

  // Explicit jump from the workflow timeline always moves focus to the slip heading.
  useEffect(() => {
    if (focusRequestKey <= 0) return;
    headingRef.current?.scrollIntoView?.({ block: "nearest" });
    headingRef.current?.focus();
  }, [focusRequestKey]);

  if (!detail || !assignment || !binding) return null;
  const position = { index: detail.position + 1, total: liveRun.assignments.length, step: detail.name };
  const gate = detail.waitingFor?.kind === "owner" && detail.waitingFor.reason === "approval";
  const asked = detail.question;
  const block = detail.block;
  const rework = Boolean(liveRun.parallelSteps && detail.action?.kind === "rework");
  const repeatFrom = detail.action?.kind === "rework" && liveRun.loop
    ? details[liveRun.loop.startIndex] : undefined;
  const upstream = rework ? liveRun.assignments.slice(0, detail.position) : [];
  const reworkTarget = upstream.find(step => step.workflowStepId === reworkStep)?.workflowStepId;

  // `pending` names the button pressed: a decision kind, or the option text answered.
  const act = async (kind: WorkflowDecision, answer?: string, budget?: AdditionalBudget) => {
    if (pending) return false;
    setPending(answer ?? kind);
    try {
      await (budget ? decide(kind, binding, answer, budget) : answer === undefined ? decide(kind, binding) : decide(kind, binding, answer));
      return true;
    } catch {
      // Announced by the mutation; a 409 refetches the thread.
      return false;
    } finally {
      setPending(null);
    }
  };

  const cancelRun = async () => {
    const accepted = await confirm({
      title: t("workflow.cancel_title"),
      message: t("workflow.cancel_message"),
      confirmLabel: t("workflow.cancel_run"),
      tone: "danger",
    });
    if (accepted) await act("cancel");
  };

  const continuation = workflowContinuation(liveRun, assignment);
  const controls = continuation?.paused || (liveRun.status === "ready" && continuation?.active);
  if (liveRun.status === "ready" && !controls) {
    return (
      <Button type="button" className="workflow-progress-cancel" variant="ghost" size="sm" danger
        disabled={pending !== null} onClick={() => void cancelRun()}>
        {t("workflow.cancel_run")}
      </Button>
    );
  }

  const choices: ReadonlyArray<{ kind: WorkflowDecision; label: string; effect?: string; answer?: string }> = asked
    ? asked.options.map((option, index) => ({
      kind: "answer",
      label: option,
      effect: asked.optionEffects?.[index],
      answer: option,
    }))
    : gate
    ? [
        { kind: "approve", label: t("workflow.approve"), effect: t("workflow.approve_effect", position) },
        { kind: "reject", label: t("workflow.reject"), effect: t("workflow.reject_effect") },
      ]
    : controls || rework || repeatFrom ? [] : [
        { kind: "retry", label: t("workflow.retry"), effect: t("workflow.retry_effect", { attempt: assignment.workflowAttempt + 1 }) },
      ];

  return (
    <section className="composer-slip workflow-slip" aria-labelledby={headingId} data-state={continuation?.paused ? "paused" : detail.rawStatus}>
      <div className="composer-slip-head inline-cluster min-w-0">
        <h2 id={headingId} ref={headingRef} tabIndex={-1} className="composer-slip-title">
          {continuation?.paused ? t(`workflow.paused_${continuation.paused}`, { limit: assignment.maxContinuations })
            : controls ? t(continuation?.continuing ? "workflow.continuing_step" : "workflow.active_step", position)
            : repeatFrom ? t("workflow.changes_requested", { ...position, limit: liveRun.loop?.maxIterations })
            : asked ? t("workflow.question_title", position)
            : gate ? t("workflow.gate_title", position) : t("workflow.blocked_title", position)}
        </h2>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button type="button" variant="icon" size="icon-dense" disabled={pending !== null} aria-label={t("workflow.more")} title={t("workflow.more")}>
                <NavMore size={ICON.md} aria-hidden="true" />
              </Button>
            }
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem danger onClick={() => void cancelRun()}>{t("workflow.cancel_run")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {actionable.length > 1 ? (
        <Field label={t("workflow.parallel_attention")} wrapper="div">
          <Select value={assignment.workflowStepId} disabled={pending !== null} onValueChange={value => {
            const next = value ?? undefined;
            setInternalSelectedStep(next);
            if (next) onSelectStep?.(next);
            setWritingFor(undefined);
          }}>
            <SelectTrigger aria-label={t("workflow.parallel_attention")} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>{actionable.map(item =>
              <SelectItem key={item.assignment.workflowStepId} value={item.assignment.workflowStepId}>{item.name}</SelectItem>
            )}</SelectContent>
          </Select>
        </Field>
      ) : null}
      {asked ? (
        asked.question
          ? <blockquote className="awaiting-input-quote">{asked.question}</blockquote>
          : <p className="awaiting-input-quote" data-empty="true">{t("workflow.question_empty")}</p>
      ) : null}
      {controls && continuation ? (
        <ContinuationControls key={assignment.assignmentId} state={continuation} busy={pending !== null} act={act} />
      ) : repeatFrom && block?.kind === "result" ? (
        <>
          {block.note ? <blockquote className="awaiting-input-quote">{block.note}</blockquote> : null}
          <p className="composer-slip-hint">{t("workflow.send_back_effect", { step: repeatFrom.name })}</p>
          <div className="workflow-review-actions">
            <Button type="button" size="dense" disabled={pending !== null}
              onClick={() => void act("rework", repeatFrom.assignment.workflowStepId)}>
              {t("workflow.send_back", { agent: agentName?.(repeatFrom.ownerAgentId) ?? repeatFrom.name })}
            </Button>
            <Button type="button" size="dense" variant="outline" disabled={pending !== null}
              onClick={() => void act("retry")}>
              {t("workflow.recheck", { agent: agentName?.(detail.ownerAgentId) ?? detail.name })}
            </Button>
          </div>
        </>
      ) : block ? <p className="workflow-slip-reason">{blockText(t, block)}</p> : null}
      {rework ? (
        <>
          {block?.kind === "result" && block.note ? <p className="workflow-slip-reason">{block.note}</p> : null}
          <div className="workflow-rework">
            <Field label={t("workflow.parallel_rework_step")} wrapper="div">
              <Select value={reworkTarget ?? ""} disabled={pending !== null} onValueChange={value => setReworkStep(value ?? undefined)}>
                <SelectTrigger aria-label={t("workflow.parallel_rework_step")} className="w-full">
                  <SelectValue placeholder={t("workflow.parallel_rework_pick")} />
                </SelectTrigger>
                <SelectContent>{upstream.map(step => {
                  const upstreamDetail = details.find(item => item.assignment.workflowStepId === step.workflowStepId);
                  return (
                    <SelectItem key={step.workflowStepId} value={step.workflowStepId}>
                      {upstreamDetail?.name ?? step.workflowStepId}
                    </SelectItem>
                  );
                })}</SelectContent>
              </Select>
            </Field>
            <Button type="button" size="dense" disabled={!reworkTarget || pending !== null}
              onClick={() => { if (reworkTarget) void act("rework", reworkTarget); }}>{t("workflow.parallel_rework_action")}</Button>
          </div>
        </>
      ) : null}
      {gate && assignment.acceptanceCriteria.length ? (
        <p className="workflow-slip-reason">
          {t("workflow.gate_criteria", { criteria: assignment.acceptanceCriteria.join(t("workflow.list_separator")) })}
        </p>
      ) : null}
      {asked ? <p className="composer-slip-hint">{t("workflow.answer_effect")}</p> : null}
      <div className="answer-actions">
        {choices.length ? <ul className="awaiting-input-choices" data-layout={choiceLayout(choices)} aria-label={t("awaiting.choices")}>
          {choices.map((choice) => (
            <li key={choice.answer ?? choice.kind}>
              <button
                type="button"
                className="awaiting-input-choice"
                data-chosen={pending === (choice.answer ?? choice.kind) || undefined}
                disabled={pending !== null}
                aria-busy={pending === (choice.answer ?? choice.kind) || undefined}
                onClick={() => void act(choice.kind, choice.answer)}
              >
                <span className="awaiting-input-choice-label">{choice.label}</span>
                {choice.effect ? <span className="awaiting-input-choice-effect meta-text">{choice.effect}</span> : null}
                <ActionSend className="awaiting-input-choice-send" size={ICON.sm} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul> : null}
        {asked && !choices.length ? (
          <Button type="button" size="dense" variant="secondary" disabled={pending !== null}
            onClick={() => void act("answer", t("awaiting.suggest_reply"))}>{t("awaiting.suggest")}</Button>
        ) : null}
        {asked ? !choices.length || writingFor === assignment.assignmentId ? (
          <WorkflowAnswer key={assignment.assignmentId} opened={Boolean(choices.length)} busy={pending !== null} send={answer => act("answer", answer)} />
        ) : (
          <Button type="button" size="dense" variant="ghost" disabled={pending !== null}
            onClick={() => setWritingFor(assignment.assignmentId)}>{t("awaiting.write_own")}</Button>
        ) : null}
      </div>
    </section>
  );
}

// A draft belongs to the selected attempt, even when the timeline switches
// the step from outside this slip.
function WorkflowAnswer({ opened, busy, send }: {
  opened: boolean;
  busy: boolean;
  send: (answer: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  return (
    <div className="workflow-slip-answer inline-cluster">
      <Textarea
        autoFocus={opened}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const answer = draft.trim();
          if (answer && !busy) {
            void send(answer).then((ok) => { if (ok) setDraft(""); });
          }
        }}
        maxLength={ANSWER_MAX_CHARS}
        rows={1}
        disabled={busy}
        aria-label={t("workflow.answer_label")}
        placeholder={t("workflow.answer_placeholder")}
      />
      <Button
        type="button"
        size="dense"
        disabled={busy || !draft.trim()}
        aria-busy={busy || undefined}
        onClick={async () => {
          const answer = draft.trim();
          if (answer && await send(answer)) setDraft("");
        }}
      >
        {t("workflow.answer_send")}
      </Button>
    </div>
  );
}

/** The workflow slip wired to its Thread's decision route. */
export function ThreadWorkflowSlip({
  sessionId,
  run,
  agentName,
  focusOnMount,
  selectedStepId,
  onSelectStep,
  focusRequestKey,
}: {
  sessionId: string;
  run: WorkflowRun;
  agentName?: (id: string) => string;
  focusOnMount?: boolean;
  selectedStepId?: string;
  onSelectStep?: (stepId: string) => void;
  focusRequestKey?: number;
}) {
  const decideWorkflowMutation = useDecideWorkflowMutation();
  return (
    <WorkflowSlip
      run={run}
      agentName={agentName}
      focusOnMount={focusOnMount}
      selectedStepId={selectedStepId}
      onSelectStep={onSelectStep}
      focusRequestKey={focusRequestKey}
      decide={(kind, binding, answer, budget) => decideWorkflowMutation.mutateAsync({ sessionId, kind, binding, answer, ...(budget ? { budget } : {}) })}
    />
  );
}

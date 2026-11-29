"use client";

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Field } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WORKFLOW_LIMITS, replaceWorkflowStep, type WorkflowStepDraft } from "../../lib/workflowTeamDraft";

const NO_LOOP = "no:loop";
const DEFAULT_ITERATIONS = 3;
const ITERATIONS = Array.from({ length: WORKFLOW_LIMITS.iterations - 1 }, (_, index) => String(index + 2));

export function WorkflowLoopFields({ steps, disabled, invalid, onChange }: {
  steps: WorkflowStepDraft[];
  disabled: boolean;
  invalid: boolean;
  onChange: (steps: WorkflowStepDraft[]) => void;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const hintId = useId();
  const reviewIndex = steps.findIndex(step => step.repeatOnChanges);
  const reviewer = steps[reviewIndex];
  const repeat = reviewer?.repeatOnChanges;
  if (steps.length < 2 && !repeat) return null;

  const stepLabel = (step: WorkflowStepDraft, index: number) =>
    step.name.trim() || t("workflow.step_label", { index: index + 1 });
  const earlier = steps.slice(0, Math.max(0, reviewIndex));
  const sourceIndex = earlier.findIndex(step => step.id === repeat?.fromStepId);
  const invalidSource = invalid && earlier.length > 0;
  const invalidReview = invalid && !invalidSource;
  const error = invalid ? t("workflow.loop_invalid") : undefined;

  function chooseReviewer(id: string | null) {
    const index = steps.findIndex(step => step.id === id);
    if (id !== NO_LOOP && index <= 0) return;
    const next = reviewer ? replaceWorkflowStep(steps, reviewer.id, { repeatOnChanges: undefined }) : steps;
    if (id === NO_LOOP) {
      onChange(next);
      return;
    }
    const from = next.slice(0, index).find(step => step.id === repeat?.fromStepId) ?? next[index - 1];
    onChange(replaceWorkflowStep(next, next[index].id, {
      repeatOnChanges: { fromStepId: from.id, maxIterations: repeat?.maxIterations ?? DEFAULT_ITERATIONS },
    }));
  }

  return (
    <div className="workflow-editor-steps workflow-loop-fields">
      <Field label={t("workflow.loop_review")} hint={<span id={hintId}>{t("workflow.loop_hint")}</span>}
        wrapper="div" error={invalidReview ? error : undefined} errorId={errorId}>
        <Select value={reviewer?.id ?? NO_LOOP} disabled={disabled} onValueChange={chooseReviewer}>
          <SelectTrigger className="w-full" aria-label={t("workflow.loop_review")} aria-invalid={invalidReview || undefined}
            aria-describedby={invalidReview ? `${hintId} ${errorId}` : hintId}>
            <SelectValue className="min-w-0"><span className="truncate">
              {reviewer ? stepLabel(reviewer, reviewIndex) : t("workflow.loop_off")}
            </span></SelectValue>
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            <SelectItem value={NO_LOOP}>{t("workflow.loop_off")}</SelectItem>
            {steps.map((step, index) => index > 0 || step === reviewer
              ? <SelectItem key={step.id} value={step.id} disabled={index === 0}>{stepLabel(step, index)}</SelectItem>
              : null)}
          </SelectContent>
        </Select>
      </Field>
      {repeat && reviewer ? (
        <div className="workflow-loop-range">
          <Field label={t("workflow.loop_from")} wrapper="div" error={invalidSource ? error : undefined} errorId={errorId}>
            <Select value={sourceIndex >= 0 ? repeat.fromStepId : null} disabled={disabled || earlier.length === 0}
              onValueChange={fromStepId => {
                if (fromStepId) onChange(replaceWorkflowStep(steps, reviewer.id, { repeatOnChanges: { ...repeat, fromStepId } }));
              }}>
              <SelectTrigger className="w-full" aria-label={t("workflow.loop_from")} aria-invalid={invalidSource || undefined}
                aria-describedby={invalidSource ? errorId : undefined}>
                <SelectValue className="min-w-0"><span className="truncate">
                  {sourceIndex >= 0 ? stepLabel(earlier[sourceIndex], sourceIndex) : t("workflow.loop_choose_step")}
                </span></SelectValue>
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false}>{earlier.map((step, index) => (
                <SelectItem key={step.id} value={step.id}>{stepLabel(step, index)}</SelectItem>
              ))}</SelectContent>
            </Select>
          </Field>
          <Field label={t("workflow.loop_limit")} wrapper="div">
            <Select value={String(repeat.maxIterations)} disabled={disabled}
              onValueChange={value => {
                if (value) onChange(replaceWorkflowStep(steps, reviewer.id, {
                  repeatOnChanges: { ...repeat, maxIterations: Number(value) },
                }));
              }}>
              <SelectTrigger className="w-full" aria-label={t("workflow.loop_limit")}><SelectValue /></SelectTrigger>
              <SelectContent alignItemWithTrigger={false}>{ITERATIONS.map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        </div>
      ) : null}
    </div>
  );
}

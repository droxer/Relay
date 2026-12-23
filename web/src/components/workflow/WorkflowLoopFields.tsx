"use client";

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WORKFLOW_LIMITS, replaceWorkflowStep, type WorkflowStepDraft } from "../../lib/workflowTeamDraft";

const DEFAULT_ITERATIONS = 3;
const ITERATIONS = Array.from({ length: WORKFLOW_LIMITS.iterations - 1 }, (_, index) => String(index + 2));

export function WorkflowLoopFields({ steps, disabled, blockedByParallel, invalid, onChange }: {
  steps: WorkflowStepDraft[];
  disabled: boolean;
  blockedByParallel?: boolean;
  invalid: boolean;
  onChange: (steps: WorkflowStepDraft[]) => void;
}) {
  const { t } = useTranslation();
  const errorId = useId();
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

  function toggleLoop(enabled: boolean) {
    if (!enabled) {
      if (reviewer) onChange(replaceWorkflowStep(steps, reviewer.id, { repeatOnChanges: undefined }));
      return;
    }
    const target = steps[steps.length - 1];
    const from = steps[0];
    if (!target || !from || target.id === from.id) return;
    onChange(replaceWorkflowStep(steps, target.id, {
      repeatOnChanges: { fromStepId: from.id, maxIterations: DEFAULT_ITERATIONS },
    }));
  }

  function chooseReviewer(id: string | null) {
    const index = steps.findIndex(step => step.id === id);
    if (index <= 0) return;
    const next = reviewer ? replaceWorkflowStep(steps, reviewer.id, { repeatOnChanges: undefined }) : steps;
    const from = next.slice(0, index).find(step => step.id === repeat?.fromStepId) ?? next[index - 1];
    onChange(replaceWorkflowStep(next, next[index].id, {
      repeatOnChanges: { fromStepId: from.id, maxIterations: repeat?.maxIterations ?? DEFAULT_ITERATIONS },
    }));
  }

  return (
    <section className="workflow-loop-card" aria-label={t("workflow.loop_toggle")}>
      <label className="workflow-step-flag workflow-loop-toggle option-flag">
        <Checkbox
          checked={Boolean(repeat)}
          disabled={disabled || (blockedByParallel && !repeat)}
          onCheckedChange={(value) => toggleLoop(value === true)}
        />
        <span>{t("workflow.loop_toggle")}</span>
      </label>
      <p className="workflow-editor-note detail-hint">
        {t(blockedByParallel && !repeat ? "workflow.loop_disabled_by_parallel" : "workflow.loop_hint")}
      </p>
      {repeat && reviewer ? (
        <div className="workflow-loop-fields">
          <div className="workflow-loop-range grid gap-(--sp-3) min-w-0">
            <Field label={t("workflow.loop_review")} wrapper="div" error={invalidReview ? error : undefined} errorId={errorId}>
              <Select value={reviewer.id} disabled={disabled} onValueChange={chooseReviewer}>
                <SelectTrigger className="w-full" aria-label={t("workflow.loop_review")} aria-invalid={invalidReview || undefined}
                  aria-describedby={invalidReview ? errorId : undefined}>
                  <SelectValue className="min-w-0"><span className="truncate">
                    {stepLabel(reviewer, reviewIndex)}
                  </span></SelectValue>
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  {steps.map((step, index) => index > 0 || step === reviewer
                    ? <SelectItem key={step.id} value={step.id} disabled={index === 0}>{stepLabel(step, index)}</SelectItem>
                    : null)}
                </SelectContent>
              </Select>
            </Field>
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
        </div>
      ) : null}
    </section>
  );
}

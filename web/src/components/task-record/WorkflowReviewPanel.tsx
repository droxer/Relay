import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { getTaskWorkflowReview, RelayApiError } from "../../api";
import { useUpdateTaskMutation } from "../../hooks/mutations/useTaskMutations";
import { pathForAppState } from "../../lib/appRoute";
import type { ReviewedWorkflow, WorkflowStep } from "../../types";
import { Button } from "../ui/button";
import { DetailSkeleton } from "../DetailSkeleton";

const labels = {
  name: "workflow.step_name", agentId: "workflow.step_agent", requiresApproval: "workflow.gate_badge",
  instructions: "workflow.step_instructions", acceptanceCriteria: "workflow.step_criteria",
  expectedOutputs: "task_review.expected_outputs", maxRetries: "workflow.max_retries",
  maxContinuations: "workflow.max_continuations", continuationMinutes: "workflow.minute_budget",
  continuationTokens: "workflow.token_budget",
  repeatOnChanges: "workflow.loop_review", executionMode: "workflow.execution",
  parallelWithPrevious: "workflow.execution_parallel", verificationCheck: "workflow.verification_group",
  kind: "task_delivery.kind",
} satisfies Record<Exclude<keyof WorkflowStep, "id">, string>;
type Field = keyof typeof labels;
const fields = Object.keys(labels) as Field[];

function compareSteps(previous: ReviewedWorkflow, current: ReviewedWorkflow) {
  const before = previous.workflowSteps;
  const after = current.workflowSteps;
  const order = [...after, ...before.filter(old => !after.some(step => step.id === old.id))];
  return order.map(step => {
    const from = before.findIndex(item => item.id === step.id);
    const to = after.findIndex(item => item.id === step.id);
    const old = before[from];
    const next = after[to];
    const differences = fields.filter(field => JSON.stringify(old?.[field]) !== JSON.stringify(next?.[field]));
    return { step, old, next, from, to, differences, changed: from !== to || differences.length > 0,
      removedApproval: old?.requiresApproval && !next?.requiresApproval };
  });
}

type AgentName = (id: string) => string;

function WorkflowSteps({ reviewed, current, agentName, blocked }: {
  reviewed: ReviewedWorkflow; current: ReviewedWorkflow; agentName: AgentName; blocked: boolean;
}) {
  const { t } = useTranslation();
  const steps = compareSteps(reviewed, current);
  const gates = steps.filter(change => change.removedApproval);
  function fieldText(step: WorkflowStep, field: Field) {
    const value = step[field];
    if (field === "agentId") {
      const name = agentName(step.agentId);
      return name === step.agentId ? name : `${name} (${step.agentId})`;
    }
    if (field === "repeatOnChanges" && step.repeatOnChanges) {
      const { fromStepId, maxIterations } = step.repeatOnChanges;
      return t("task_delivery.loop", { step: fromStepId, count: maxIterations });
    }
    if (field === "verificationCheck" && step.verificationCheck) return `${step.verificationCheck.path} @ ${step.verificationCheck.commit}`;
    if (field === "executionMode") return t(`workflow.execution_${step.executionMode ?? "sequential"}`);
    if (typeof value === "boolean") return t(value ? "task_delivery.yes" : "task_delivery.no");
    if (Array.isArray(value)) return value.join("\n") || "—";
    return String(value ?? "—");
  }
  return <>
    <div className={`task-review-notice ${gates.length ? "tone-warn" : "tone-neutral"}`}>
      {gates.length > 0 && <strong className="block">{t("task_delivery.gate_warning", { steps: gates.map(row => row.old.name).join(", ") })}</strong>}
      {t(blocked ? "task_delivery.confirm_hint" : "task_delivery.schedule_hint")}
    </div>
    {reviewed.name !== current.name && <div><del>{reviewed.name}</del> → <strong>{current.name}</strong></div>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>{t("task_delivery.changes")}</strong>
      <span className="meta-text">{t("task_delivery.change_count", { count: steps.filter(row => row.changed).length, total: steps.length })}</span>
    </div>
    {steps.map(({ step, old, next, from, to, differences, changed, removedApproval }) =>
      <div key={step.id} className="grid min-w-0 gap-2 border-b pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>{to >= 0 ? to + 1 : from + 1}　{step.name}</strong>
          {removedApproval && <span className="task-review-badge tone-warn">{t("task_delivery.approval_removed")}</span>}
          {!old || !next ? <span className="task-review-badge tone-neutral">{t(old ? "task_delivery.removed" : "task_delivery.added")}</span>
            : old.agentId !== next.agentId && <span className="task-review-badge tone-neutral">{t("task_delivery.reassigned")}</span>}
        </div>
        {old && next && from !== to && <span>{t("task_delivery.moved", { from: from + 1, to: to + 1 })}</span>}
        {old && next ? differences.map(field => <div key={field} className="grid min-w-0 gap-1">
          <span className="meta-text">{t(labels[field])}</span>
          <div className="whitespace-pre-wrap"><del>{fieldText(old, field)}</del> → <strong>{fieldText(next, field)}</strong></div>
        </div>) : <div className="whitespace-pre-wrap">{step.instructions}</div>}
        {!differences.includes("agentId") || !old || !next ? <span className="meta-text">
          {agentName(step.agentId)}{!changed && ` · ${t("task_delivery.unchanged")}`}
        </span> : null}
      </div>)}
    <details>
      <summary>{t("task_delivery.all_steps", { version: current.version })}</summary>
      {current.workflowSteps.map((step, index) => <div className="mt-2 grid min-w-0 gap-1" key={step.id}>
        <strong>{index + 1}　{step.name}</strong>
        {fields.filter(field => field !== "name" && step[field] !== undefined).map(field =>
          <div key={field} className="whitespace-pre-wrap"><span className="meta-text">{t(labels[field])}　</span>{fieldText(step, field)}</div>)}
      </div>)}
    </details>
  </>;
}

export function WorkflowReviewPanel({ taskId, workflowId, blocked, agentName, readOnly, busy, onRun }: {
  taskId: string; workflowId: string; blocked: boolean; agentName: AgentName;
  readOnly: boolean; busy: boolean; onRun: () => void;
}) {
  const { t } = useTranslation();
  const viewId = useId();
  const [deferred, setDeferred] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [confirmed, setConfirmed] = useState<number>();
  const update = useUpdateTaskMutation({ onTaskSaveError: setFailure });
  const query = useQuery({
    queryKey: ["task-workflow-review", taskId, workflowId, viewId],
    queryFn: ({ signal }) => getTaskWorkflowReview(taskId, signal),
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, gcTime: 0,
  });
  const pending = busy || query.isFetching || update.isPending;
  const refresh = async () => {
    setConfirmed(undefined);
    setDeferred(false);
    setFailure(undefined);
    await query.refetch();
  };
  const reload = <Button type="button" size="sm" variant="outline" disabled={pending}
    onClick={() => void refresh()}>{t("task_delivery.refresh")}</Button>;
  const data = query.data;
  if (query.isPending) return <DetailSkeleton variant="preview" label={t("task_review.loading")} />;
  if (!data || query.isError || data.taskId !== taskId || data.current.id !== workflowId || data.reviewed.id !== workflowId) {
    return <section className="task-review">
      <div className="task-review-notice tone-warn" role="alert">{t("task_delivery.unavailable")}</div>
      <div className="task-review-actions">
        <a href={pathForAppState({ route: "workflows", workflowId, mobileView: "chat", sessionId: null })}>{t("task_delivery.manage")}</a>
        {reload}
      </div>
    </section>;
  }
  const { reviewed, current, canConfirm } = data;
  const ready = reviewed.version === current.version || confirmed === current.version;
  if (!blocked && ready) return null;
  async function confirm() {
    if (readOnly || pending || failure || !canConfirm) return;
    try {
      const result = await update.mutateAsync({ taskId, input: {
        assignedWorkflowId: current.id, reviewedWorkflowVersion: current.version,
      } });
      if (result.reviewedWorkflowVersion === current.version) setConfirmed(current.version);
      else setFailure("task_delivery.stale");
    } catch (error) {
      setFailure(error instanceof RelayApiError && error.status === 409 ? "task_delivery.stale" : "errors.save_task");
    }
  }
  return <section aria-label={t("task_delivery.review_workflow")} className="task-review" aria-busy={pending}>
    <div className="task-review-body grid min-w-0 gap-3">
      <strong className="text-base">{current.name}</strong>
      {ready ? <div role="status" className="task-review-notice tone-good">{t("task_delivery.confirmed", { version: current.version })}</div>
        : <>
          <span className="meta-text">{t("task_delivery.versions", { from: reviewed.version, to: current.version })}</span>
          {!deferred && <WorkflowSteps reviewed={reviewed} current={current} agentName={agentName} blocked={blocked} />}
          {failure && <div className="task-review-notice tone-warn" role="alert">{t(failure)}</div>}
        </>}
      {!readOnly && <div className="task-review-actions">
        {failure || (!canConfirm && !ready) ? reload : ready ?
          <Button type="button" size="sm" disabled={pending} onClick={onRun}>{t("task_delivery.start")}</Button>
          : deferred ? <Button type="button" size="sm" variant="outline" onClick={() => setDeferred(false)}>{t("task_delivery.review_workflow")}</Button>
          : <>
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setDeferred(true)}>{t("task_delivery.later")}</Button>
            <Button type="button" size="sm" disabled={pending} loading={update.isPending} onClick={() => void confirm()}>
              {t("task_delivery.confirm", { version: current.version })}
            </Button>
          </>}
      </div>}
    </div>
  </section>;
}

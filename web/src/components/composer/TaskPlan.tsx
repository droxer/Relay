import { useRef, type ReactNode } from "react";
import { Dialog, DialogBackdrop, DialogContent, DialogPortal, DialogTitle, DialogTrigger, DialogViewport } from "@/components/ui/dialog";
import { useTranslation } from "react-i18next";
import type { UserAgent, WorkflowStep } from "../../types";
import { taskStep } from "../../lib/autoTask";
import { Button } from "@/components/ui/button";

export function TaskPlan({ steps, summary, agents, editing, custom, disabled, assignment, onEdit, onApply }: {
  assignment: ReactNode;
  summary: WorkflowStep[];
  steps: WorkflowStep[];
  agents: UserAgent[];
  editing: boolean;
  custom: boolean;
  disabled: boolean;
  onEdit: (steps: WorkflowStep[] | null) => void;
  onApply: (steps: WorkflowStep[]) => void;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const approval = steps.some(step => step.requiresApproval);
  const independent = steps.every((step, i) => step.executionMode !== "review"
    || (i > 0 && steps[i - 1].agentId !== step.agentId));
  const valid = independent && steps.every(step => step.instructions.trim() && agents.some(agent => agent.id === step.agentId));
  function change(index: number, patch: Partial<WorkflowStep>) {
    onEdit(steps.map((step, i) => i === index ? { ...step, ...patch } : step));
  }
  function normalize(next: WorkflowStep[], gate = approval) {
    return next.map((step, i) => ({ ...step, id: `step-${i + 1}`, requiresApproval: gate && i === next.length - 1 }));
  }
  const content = <section className="quick-task-plan" aria-label={t("auto_task.plan")}>
    <div className="quick-task-sheet-mode">
      <strong>{t(custom ? "auto_task.custom" : "auto_task.auto")}</strong>
      {assignment}
    </div>
    <p>{t("auto_task.once")}</p>
    {steps.map((step, i) => <div key={step.id} className="flex items-center gap-2 min-w-0">
      <span className="quick-task-plan-number">{i + 1}</span>
      <div className="grid gap-1 flex-1 min-w-0">
        {step.executionMode === "review" && <strong>{t("auto_task.read_only")}</strong>}
        <select value={step.agentId} aria-label={t("auto_task.agent", { count: i + 1 })}
          onChange={event => {
            const agent = agents.find(a => a.id === event.target.value);
            if (agent) change(i, { agentId: agent.id, name: agent.displayName.slice(0, 200) });
          }}>
          {!agents.some(a => a.id === step.agentId) && <option disabled value={step.agentId}>{t("auto_task.unavailable")}</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.displayName}</option>)}
        </select>
        <textarea aria-label={t("auto_task.instructions", { count: i + 1 })} rows={2} maxLength={8000}
          value={step.instructions} onChange={event => change(i, { instructions: event.target.value })} />
      </div>
      <Button type="button" size="xs" variant="ghost" disabled={steps.length === 1 || (i === 0 && steps[1]?.executionMode === "review")}
        onClick={() => onEdit(normalize(steps.filter((_, j) => i !== j)))}>{t("auto_task.remove")}</Button>
    </div>)}
    {!valid && <p role="alert">{t(independent ? "auto_task.invalid" : "auto_task.independent")}</p>}
    <Button type="button" size="xs" variant="ghost" className="quick-task-plan-add" disabled={!agents.length || steps.length >= 64}
      onClick={() => {
        const agent = agents.find(a => !steps.some(step => step.agentId === a.id)) ?? agents[0];
        onEdit(normalize([...steps, taskStep(agent, "", steps.length)]));
      }}>{t("auto_task.add")}</Button>
    <label><input type="checkbox" checked={approval} onChange={event => onEdit(normalize(steps, event.target.checked))} /> {t("auto_task.gate")}</label>
    <div className="quick-task-plan-actions flex justify-end gap-2">
      <Button type="button" size="sm" variant="ghost" onClick={() => onEdit(null)}>{t("auto_task.cancel")}</Button>
      <Button type="button" size="sm" disabled={!valid} onClick={() => onApply(normalize(steps))}>{t("auto_task.apply")}</Button>
    </div>
  </section>;
  const names = summary.map(step => {
    const name = agents.find(a => a.id === step.agentId)?.displayName ?? step.name;
    return step.executionMode === "review" ? name + " (" + t("auto_task.read_only") + ")" : name;
  });
  return <Dialog open={editing} onOpenChange={open => onEdit(open ? summary : null)}>
    <DialogTrigger className="quick-task-summary quick-task-assign-trigger" disabled={disabled}>
      {(assignment || custom) && <strong>{t(custom ? "auto_task.custom" : "auto_task.auto")}</strong>}
      <span className="truncate">{names.join(" → ")}</span>
      <span className="quick-task-summary-arrow" aria-hidden="true">›</span>
    </DialogTrigger>
    {summary.some(step => step.requiresApproval) && <p className="quick-task-notice">{t("auto_task.gate")}</p>}
    {!editing && !valid && <p role="alert" className="quick-task-notice quick-task-notice--error">{t(independent ? "auto_task.invalid" : "auto_task.independent")}</p>}
    <DialogPortal>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogViewport className="dialog-viewport">
        <DialogContent className="dialog-modal quick-task-sheet" initialFocus={heading}>
          <DialogTitle className="dialog-title" ref={heading} tabIndex={-1}>{t("auto_task.plan")}</DialogTitle>
          {content}
        </DialogContent>
      </DialogViewport>
    </DialogPortal>
  </Dialog>;
}

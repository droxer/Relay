import "../../styles/features/run-plan.css";
import { useTranslation } from "react-i18next";
import type { AgentRun } from "relay-core";
import { labelForAgentRun } from "../../lib/agentDisplayNames";
import type { DerivedMessage } from "../../lib/projectMessages";
import { ArtifactPlan, ChevronDownIcon, ICON, RowOpen, StatusOk, StepActive, StepPending } from "../icons";

const marks = { completed: StatusOk, in_progress: StepActive, pending: StepPending };

export type RunPlanProgressProps = {
  messages: readonly DerivedMessage[];
  runs: ReadonlyMap<string, AgentRun>;
  agentNames: Record<string, string>;
  executorNames?: Partial<Record<AgentRun["agent"], string>>;
  roundId?: string;
  onOpenMessage: (id: string) => void;
};

export function RunPlanProgress({ messages, runs, agentNames, executorNames, roundId, onOpenMessage }: RunPlanProgressProps) {
  const { t } = useTranslation();
  const plans = messages.flatMap(message => {
    if (message.kind !== "agent" || !message.streaming || !message.steps?.length) return [];
    const run = runs.get(message.runId);
    if (run?.status !== "running") return [];
    return [{ run, steps: message.steps, messageId: message.id }];
  });
  if (!plans.length) return null;
  const steps = plans.flatMap(({ run, steps, messageId }) => {
    const name = plans.length > 1
      ? labelForAgentRun({ agent: run.agent, agentId: run.logicalAgentId }, agentNames, executorNames)
      : undefined;
    return steps.map((step, index) => ({
      key: run.id + ":" + (step.id ?? index),
      messageId,
      status: step.status,
      text: name ? name + " · " + step.text : step.text,
    }));
  });
  const completed = steps.filter(step => step.status === "completed").length;
  const current = steps.find(step => step.status === "in_progress");
  return (
    <details className="run-plan" key={roundId ?? plans[0].run.id} onToggle={event => {
      // Move just the list, leaving the transcript and composer in place.
      const panel = event.currentTarget;
      if (!panel.open) return;
      const list = panel.querySelector("ul");
      const active = list?.querySelector<HTMLElement>('[data-status="in_progress"]');
      if (!list || !active) return;
      const top = active.offsetTop;
      if (top < list.scrollTop || top + active.offsetHeight > list.scrollTop + list.clientHeight) {
        const previous = active.previousElementSibling;
        const fits = previous instanceof HTMLElement && top + active.offsetHeight - previous.offsetTop <= list.clientHeight;
        list.scrollTop = fits ? previous.offsetTop : top;
      }
    }}>
      <summary>
        <ArtifactPlan size={ICON.md} aria-hidden="true" />
        <span>{t("agent_stream.subtasks")}</span>
        {current && <span className="run-plan-current" dir="auto">{current.text}</span>}
        <span className="run-plan-count tnum" aria-live="polite">
          {t("agent_stream.step_status.completed")} {completed}/{steps.length}
        </span>
        <ChevronDownIcon size={ICON.md} aria-hidden="true" />
        <span className="run-plan-track" aria-hidden="true">
          <span style={{ width: `${completed / steps.length * 100}%` }} />
        </span>
      </summary>
      <ul>
        {steps.map(step => {
          const Mark = marks[step.status];
          return (
            <li key={step.key} data-status={step.status}>
              <button type="button" onClick={() => onOpenMessage(step.messageId)}>
                <Mark size={ICON.md} aria-hidden="true" />
                <span className="run-plan-text" dir="auto">{step.text}</span>
                <span className="run-plan-status">{t(`agent_stream.step_status.${step.status}`)}</span>
                <RowOpen size={ICON.sm} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

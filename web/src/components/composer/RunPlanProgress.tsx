import "../../styles/features/run-plan.css";
import { useTranslation } from "react-i18next";
import type { AgentRun } from "relay-core";
import { labelForAgentRun } from "../../lib/agentDisplayNames";
import type { DerivedMessage } from "../../lib/projectMessages";
import { ArtifactPlan, ChevronDownIcon, ICON, StatusOk, StepActive, StepPending } from "../icons";

const marks = { completed: StatusOk, in_progress: StepActive, pending: StepPending };

export type RunPlanProgressProps = {
  messages: readonly DerivedMessage[];
  runs: ReadonlyMap<string, AgentRun>;
  agentNames: Record<string, string>;
  executorNames?: Partial<Record<AgentRun["agent"], string>>;
  roundId?: string;
};

export function RunPlanProgress({ messages, runs, agentNames, executorNames, roundId }: RunPlanProgressProps) {
  const { t } = useTranslation();
  const plans = messages.flatMap(message => {
    if (message.kind !== "agent" || !message.streaming || !message.steps?.length) return [];
    const run = runs.get(message.runId);
    if (run?.status !== "running") return [];
    return [{ run, steps: message.steps }];
  });
  if (!plans.length) return null;
  const steps = plans.flatMap(({ steps }) => steps);
  const completed = steps.filter(step => step.status === "completed").length;
  return (
    <details className="run-plan" key={roundId ?? plans[0].run.id}>
      <summary>
        <ArtifactPlan size={ICON.md} aria-hidden="true" />
        {t("agent_stream.subtasks")}
        <span className="tnum" aria-live="polite">{completed}/{steps.length}</span>
        <ChevronDownIcon size={ICON.md} aria-hidden="true" />
      </summary>
      <ul>
        {plans.map(({ run, steps }) => steps.map((step, index) => {
          const Mark = marks[step.status];
          const name = plans.length > 1
            ? labelForAgentRun({ agent: run.agent, agentId: run.logicalAgentId }, agentNames, executorNames)
            : undefined;
          return (
            <li key={run.id + ":" + (step.id ?? index)} data-status={step.status}>
              <Mark size={ICON.md} aria-hidden="true" />
              <span>
                <span className="sr-only">{t(`agent_stream.step_status.${step.status}`)} </span>
                {name && `${name} · `}{step.text}
              </span>
            </li>
          );
        }))}
      </ul>
    </details>
  );
}

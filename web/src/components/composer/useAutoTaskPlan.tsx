import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { recommendTask, reviewIntent, taskStep } from "../../lib/autoTask";
import { agentOnComputer } from "../../lib/taskAssignment";
import type { DaemonNodeMonitorRecord, ProjectListItem, UserAgent, WorkflowStep } from "../../types";
import { workflowComputerCompatibility } from "../workflow/WorkflowComputerCompatibility";

export type TemporaryPlan = { scope: string; steps: WorkflowStep[] };

export function useAutoTaskPlan({
  draft, auto, custom, project: effectiveProject, computerId: effectiveComputerId,
  agentOptions, assigneeUserId, runtimeNodes, busy, manualAgent = false,
}: {
  draft: { title: string; description: string; assignedAgentId?: string; acceptancePolicy?: string; requiredFiles?: string };
  auto: boolean;
  custom?: TemporaryPlan;
  project?: ProjectListItem | null;
  computerId?: string | null;
  agentOptions: UserAgent[];
  assigneeUserId: string;
  runtimeNodes?: DaemonNodeMonitorRecord[];
  busy: boolean;
  manualAgent?: boolean;
}) {
  const { t } = useTranslation();
  const scopeKey = `${effectiveProject?.id ?? ""}|${effectiveComputerId ?? ""}`;
  const candidates = useMemo(() => {
    if (!effectiveComputerId) return [];
    const roles = new Map(effectiveProject?.members.map(member => [member.agentId, member.role]));
    return agentOptions.filter(agent => agentOnComputer(agent, effectiveComputerId)
      && agent.supervisorUserId === assigneeUserId)
      .map(agent => ({ ...agent, defaultRole: roles.get(agent.id) ?? agent.defaultRole }));
  }, [effectiveComputerId, effectiveProject, agentOptions, assigneeUserId]);
  const taskText = draft.title + " " + draft.description;
  const intent = useMemo(() => reviewIntent(taskText), [taskText]);
  const recommendation = useMemo(() => auto && draft.title.trim()
    ? recommendTask(taskText, candidates, intent)
    : undefined, [auto, draft.title, taskText, candidates, intent]);
  const supportsReview = workflowComputerCompatibility(runtimeNodes, effectiveComputerId, { parallel: true }).compatible;
  const aiReview = draft.acceptancePolicy === "ai" && !draft.requiredFiles?.trim();
  const unsupportedReview = !aiReview && !supportsReview && recommendation?.agents.length === 2;
  const plan = useMemo(() => {
    if (custom) return custom.steps;
    const [primary, reviewer] = recommendation?.agents ?? [];
    if (!primary) return [];
    const work = taskStep(primary, t(intent === "only" ? "auto_task.inspect" : "auto_task.work"), 0);
    if (aiReview || !reviewer || !supportsReview) return [work];
    return [work, { ...taskStep(reviewer, t("auto_task.review"), 1), executionMode: "review" as const }];
  }, [custom, recommendation, supportsReview, intent, t, aiReview]);
  const hasReview = plan.some(step => step.executionMode === "review");
  const needsWaiver = !aiReview && intent === "required" && !hasReview && (plan.length > 0 || manualAgent);
  const [waiver, setWaiver] = useState<{ draft: typeof draft; scope: string; agentId: string }>();
  const primaryId = plan[0]?.agentId ?? draft.assignedAgentId ?? "";
  const waived = waiver?.draft === draft && waiver.scope === scopeKey && waiver.agentId === primaryId;
  // Never restore an earlier waiver if the original scope or assignee returns.
  if (waiver && (!needsWaiver || !waived)) setWaiver(undefined);
  const temporarySteps = (custom || plan.length > 1) ? plan : undefined;
  const directAgentId = draft.assignedAgentId || (!temporarySteps && plan[0]?.agentId) || null;
  const planBlocked = Boolean((needsWaiver && !waived) || (custom && (custom.scope !== scopeKey ||
    custom.steps.some(step => !candidates.some(agent => agent.id === step.agentId)))));
  const reviewNotice = aiReview ? null : needsWaiver ? (
    <div className="quick-task-notice">
      <p role="alert">{t(unsupportedReview ? "auto_task.unsupported_review" : "auto_task.required_review")}</p>
      <label>
        <input type="checkbox" checked={waived} disabled={busy}
          onChange={event => setWaiver(event.target.checked ? { draft, scope: scopeKey, agentId: primaryId } : undefined)} />
        {" "}{t("auto_task.skip_review")}
      </label>
    </div>
  ) : unsupportedReview || recommendation?.missingReviewer ? (
    <p className="quick-task-notice" role="status">
      {t(unsupportedReview ? "auto_task.unsupported_optional" : "auto_task.missing_reviewer")}
    </p>
  ) : null;
  return { scopeKey, candidates, plan, planBlocked, hasReview, supportsReview, temporarySteps, directAgentId, reviewNotice };
}

"use client";

import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Workflow, WorkflowPreview } from "../../types";
import { workflowStepGroups, workflowStepMode, workflowStepStages } from "../../lib/workflowTeamDraft";
import {
  ActionApprove,
  ActionEdit,
  ActionToggle,
  AdminDelete,
  ArtifactPlan,
  ArtifactSummary,
  ComposerPermissionShield,
  ICON,
  MarkLead,
  NavBack,
  NavComputer,
  NavMore,
  NavTeams,
  NavWorkflows,
} from "../icons";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { MobileTopbarBack, PHONE_QUERY } from "../MobileTopbarSlot";
import { PageHeader } from "../PageHeader";
import { RelayEmptyState } from "../RelayEmptyState";
import { TonePill } from "../StatusPill";
import { DetailSkeleton } from "../DetailSkeleton";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { WorkflowAgentFace } from "./WorkflowAgentFace";
import { WorkflowGraph } from "./WorkflowGraph";
import { PredefinedWorkflowIcon } from "./PredefinedWorkflowIcon";

type WorkflowDetailProps = {
  workflow: WorkflowPreview;
  detail: Workflow | undefined;
  isPending: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
  computerLabel: string;
  agentName: (agentId: string) => string;
  agentImage: (agentId: string) => string | null | undefined;
  busy: boolean;
  actionError: string | null;
  onBack: () => void;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onDelete: () => void;
};

export function WorkflowDetail({
  workflow,
  detail,
  isPending,
  isError,
  errorMessage,
  onRetry,
  computerLabel,
  agentName,
  agentImage,
  busy,
  actionError,
  onBack,
  onEdit,
  onToggleEnabled,
  onDelete,
}: WorkflowDetailProps) {
  const { t } = useTranslation();
  const phone = useMediaQuery(PHONE_QUERY);

  const isPredefined = workflow.kind === "predefined" || detail?.kind === "predefined";
  const steps = detail?.workflowSteps ?? workflow.workflowSteps;
  const groups = workflowStepGroups(steps);
  const stages = useMemo(() => workflowStepStages(steps), [steps]);
  const legacyParallel = steps.some(step => step.parallelWithPrevious);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);

  const handleSelectStep = useCallback((stepId: string) => {
    setSelectedStepId(stepId);
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    document.getElementById(`workflow-step-${stepId}`)?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest" });
  }, []);

  const gateCount = useMemo(() => {
    if (isPredefined) {
      return detail?.predefined?.humanApproval ? 1 : 0;
    }
    return steps.filter((step) => step.requiresApproval).length;
  }, [detail?.predefined?.humanApproval, isPredefined, steps]);

  const participantIds = useMemo(() => {
    if (isPredefined) {
      return detail?.predefined?.memberAgentIds ?? [];
    }
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const step of steps) {
      if (step.agentId && !seen.has(step.agentId)) {
        seen.add(step.agentId);
        ordered.push(step.agentId);
      }
    }
    return ordered;
  }, [detail?.predefined?.memberAgentIds, isPredefined, steps]);

  return (
    <>
      <WorkflowDetailBack onBack={onBack} />
      <div className="workspace-page workflow-detail-page" data-enabled={workflow.enabled ? "true" : "false"}>
        <PageHeader
          title={(
            <span className="workspace-header-title">
              <span className="workspace-header-mark" aria-hidden="true">
                {detail?.kind === "predefined" && detail.predefined ? (
                  <PredefinedWorkflowIcon style={detail.predefined.template} size={ICON.md} />
                ) : (
                  <NavWorkflows size={ICON.md} />
                )}
              </span>
              <span className="workflow-detail-title-text">{workflow.name}</span>
            </span>
          )}
          topbarTitle={workflow.name}
          facts={(
            <TonePill
              tone={workflow.enabled ? "good" : "neutral"}
              label={t(workflow.enabled ? "teams.enabled" : "teams.disabled")}
            />
          )}
          titleAs="h2"
          titleVariant="record"
          actions={(
            <div className="workflow-team-actions">
              <TonePill
                className="workflow-detail-mobile-status"
                tone={workflow.enabled ? "good" : "neutral"}
                label={t(workflow.enabled ? "teams.enabled" : "teams.disabled")}
              />
              <Button type="button" variant="default" size="dense" disabled={busy} onClick={onEdit}>
                <ActionEdit size={ICON.sm} aria-hidden="true" />
                {t(isPredefined ? "workflow.rename" : "workflow.edit_steps")}
              </Button>
              {!isPredefined && !phone ? (
                <Button type="button" variant="outline" size="dense" disabled={busy} onClick={onToggleEnabled}>
                  <ActionToggle size={ICON.sm} aria-hidden="true" />
                  {t(workflow.enabled ? "workflows.disable" : "workflows.enable")}
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger disabled={busy} render={(
                  <Button type="button" variant="ghost" size="icon-dense" aria-label={t("record.more_actions")}>
                    <NavMore size={ICON.md} aria-hidden="true" />
                  </Button>
                )} />
                <DropdownMenuContent align="end">
                  {!isPredefined && phone ? (
                    <DropdownMenuItem disabled={busy} onClick={onToggleEnabled}>
                      <ActionToggle size={ICON.sm} aria-hidden="true" />
                      {t(workflow.enabled ? "workflows.disable" : "workflows.enable")}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem danger onClick={onDelete}>
                    <AdminDelete size={ICON.sm} aria-hidden="true" />
                    {t("workflow.delete")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        />

        <div className="workflow-detail-body">
          <div className="workflow-detail-stack">
            {actionError ? <p role="alert" className="text-destructive">{actionError}</p> : null}

            {/* One hairline-divided summary strip: computer, kind, steps/agents, approval gates. */}
            <dl className="workflow-detail-summary" aria-label={workflow.name}>
              <div className="workflow-detail-stat">
                <dt className="workflow-detail-stat-label micro-label">{t("workflows.computer")}</dt>
                <dd className="workflow-detail-stat-value">
                  <NavComputer size={ICON.sm} className="workflow-detail-stat-icon" aria-hidden="true" />
                  <span className="min-w-0 truncate">{computerLabel || "—"}</span>
                </dd>
              </div>
              <div className="workflow-detail-stat">
                <dt className="workflow-detail-stat-label micro-label">{t("workflow.assigned_workflow")}</dt>
                <dd className="workflow-detail-stat-value">
                  {detail?.kind === "predefined" && detail.predefined ? (
                    <PredefinedWorkflowIcon style={detail.predefined.template} className="workflow-detail-stat-icon" />
                  ) : (
                    <NavWorkflows size={ICON.sm} className="workflow-detail-stat-icon" aria-hidden="true" />
                  )}
                  <span className="min-w-0 truncate">
                    {isPredefined ? t("workflow.predefined") : t("workflow.custom")}
                  </span>
                </dd>
              </div>
              <div className="workflow-detail-stat">
                <dt className="workflow-detail-stat-label micro-label">
                  {isPredefined ? t("workflow.preset_participants") : t("workflow.steps")}
                </dt>
                <dd className="workflow-detail-stat-value">
                  <span className="workflow-detail-stat-num metric-number tnum">
                    {isPredefined ? participantIds.length : steps.length}
                  </span>
                </dd>
              </div>
              <div className="workflow-detail-stat" data-gated={gateCount > 0 ? "true" : "false"}>
                <dt className="workflow-detail-stat-label micro-label">{t("workflow.gate_badge")}</dt>
                <dd className="workflow-detail-stat-value">
                  {gateCount > 0 ? (
                    <ComposerPermissionShield size={ICON.sm} className="workflow-detail-gate-icon" aria-hidden="true" />
                  ) : null}
                  <span className={gateCount > 0 ? "workflow-detail-stat-num metric-number workflow-detail-stat-num--gated tnum" : "workflow-detail-stat-num metric-number workflow-detail-stat-num--zero tnum"}>
                    {gateCount}
                  </span>
                </dd>
              </div>
            </dl>

            {isPending ? (
              <DetailSkeleton variant="record" label={t("workflow.loading")} />
            ) : isError ? (
              <RelayEmptyState
                feature="workflows"
                title={t("workflow.load_failed")}
                body={errorMessage}
                actions={(
                  <Button type="button" variant="outline" onClick={onRetry}>
                    {t("workspace.retry")}
                  </Button>
                )}
              />
            ) : detail?.kind === "predefined" && detail.predefined ? (
              <section
                className="workflow-detail-card workflow-detail-preset"
                data-gate={detail.predefined.humanApproval ? "true" : undefined}
                aria-label={t("workflow.predefined")}
              >
                <div className="workflow-detail-card-head">
                  <div className="workflow-detail-card-title-group">
                    <span className="workspace-header-mark" aria-hidden="true">
                      <PredefinedWorkflowIcon style={detail.predefined.template} />
                    </span>
                    <h3 className="workflow-detail-step-name">
                      {t(`collab_style.${detail.predefined.template}`)}
                    </h3>
                    {detail.predefined.humanApproval ? (
                      <span className="workflow-step-gate workflow-detail-gate-pill">
                        <ComposerPermissionShield size={ICON.xs} aria-hidden="true" />
                        {t("workflow.gate_badge")}
                      </span>
                    ) : null}
                  </div>
                </div>
                <p className="workflow-detail-instructions-body">
                  {t(`collab_style.${detail.predefined.template}_hint`)}
                </p>

                <div className="workflow-detail-section">
                  <div className="workflow-detail-field-head">
                    <NavTeams size={ICON.xs} aria-hidden="true" />
                    <span>{t("workflow.preset_participants")}</span>
                    <span className="meta-text tnum">
                      {detail.predefined.memberAgentIds.length}
                    </span>
                  </div>
                  <ul className="workflow-detail-participants" aria-label={t("workflow.preset_participants")}>
                    {detail.predefined.memberAgentIds.map((memberId) => {
                      const isLead = memberId === detail.predefined?.leadAgentId;
                      return (
                        <li key={memberId} className="workflow-detail-participant" data-lead={isLead ? "true" : undefined}>
                          <WorkflowAgentFace imageUrl={agentImage(memberId)} />
                          <span className="workflow-detail-participant-name">{agentName(memberId)}</span>
                          {isLead ? (
                            <span className="workflow-detail-lead-badge">
                              <MarkLead size={ICON.xs} aria-hidden="true" />
                              {t("collab_style.turn_lead")}
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>

                {detail.predefined.acceptanceCriteria?.length ? (
                  <div className="workflow-detail-section">
                    <div className="workflow-detail-field-head">
                      <ArtifactPlan size={ICON.xs} aria-hidden="true" />
                      <span>{t("workflow.step_criteria")}</span>
                      <span className="meta-text tnum">
                        {detail.predefined.acceptanceCriteria.length}
                      </span>
                    </div>
                    <ul className="workflow-detail-checklist grid gap-(--sp-2) m-0 p-0 list-none">
                      {detail.predefined.acceptanceCriteria.map((criterion, idx) => (
                        <li key={idx} className="workflow-detail-check-item">
                          <ActionApprove size={ICON.xs} className="workflow-detail-check-icon" aria-hidden="true" />
                          <span>{criterion}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </section>
            ) : detail ? (
              <section className="workflow-detail-pipeline" aria-label={t("workflow.steps")}>
                <div className="workflow-detail-section-head flex flex-wrap items-center justify-between gap-y-(--sp-2) gap-x-(--sp-3)">
                  <h3 className="workflow-detail-section-title">
                    {t("workflow.steps")}
                    <span className="meta-text tnum">{detail.workflowSteps.length}</span>
                  </h3>
                </div>
                <WorkflowGraph
                  mode="definition"
                  title={workflow.name}
                  subtitle={t("workflow.graph_stage_summary", { stages: stages.length, steps: detail.workflowSteps.length })}
                  steps={detail.workflowSteps}
                  agentName={agentName}
                  agentImage={agentImage}
                  selectedStepId={selectedStepId}
                  onSelectStep={handleSelectStep}
                />
                <ol className="workflow-detail-rail" aria-label={t("workflow.steps")}>
                  {detail.workflowSteps.map((step, index) => (
                    <li
                      key={step.id}
                      id={`workflow-step-${step.id}`}
                      className="workflow-detail-step"
                      data-gate={step.requiresApproval ? "true" : undefined}
                      data-selected={selectedStepId === step.id ? "true" : undefined}
                    >
                      <div className="workflow-detail-spine" aria-hidden="true">
                        <span className="workflow-detail-node tnum">{index + 1}</span>
                      </div>
                      <article className="workflow-detail-card" data-gate={step.requiresApproval ? "true" : undefined}>
                        <div className="workflow-detail-card-head">
                          <div className="workflow-detail-card-title-group">
                            <h4 className="workflow-detail-step-name">{step.name}</h4>
                            {groups.has(step.id) ? <span className="workflow-parallel-role">
                              {t("workflow.parallel_group", { number: groups.get(step.id) })}
                            </span> : null}
                            {workflowStepMode(step, index, legacyParallel) === "review"
                              ? <span className="workflow-parallel-role">{t("workflow.execution_review")}</span> : null}
                            {step.requiresApproval ? (
                              <span className="workflow-step-gate workflow-detail-gate-pill">
                                <ComposerPermissionShield size={ICON.xs} aria-hidden="true" />
                                {t("workflow.gate_badge")}
                              </span>
                            ) : null}
                          </div>
                          <span className="workflow-detail-owner">
                            <WorkflowAgentFace imageUrl={agentImage(step.agentId)} />
                            <span className="min-w-0 truncate">{agentName(step.agentId)}</span>
                          </span>
                        </div>

                        {step.instructions ? (
                          <div className="workflow-detail-section">
                            <div className="workflow-detail-field-head">
                              <ArtifactSummary size={ICON.xs} aria-hidden="true" />
                              <span>{t("workflow.step_instructions")}</span>
                            </div>
                            <p className="workflow-detail-instructions-body">{step.instructions}</p>
                          </div>
                        ) : null}

                        {step.acceptanceCriteria.length > 0 ? (
                          <div className="workflow-detail-section">
                            <div className="workflow-detail-field-head">
                              <ArtifactPlan size={ICON.xs} aria-hidden="true" />
                              <span>{t("workflow.step_criteria")}</span>
                              <span className="meta-text tnum">
                                {step.acceptanceCriteria.length}
                              </span>
                            </div>
                            <ul className="workflow-detail-checklist grid gap-(--sp-2) m-0 p-0 list-none">
                              {step.acceptanceCriteria.map((criterion, idx) => (
                                <li key={idx} className="workflow-detail-check-item">
                                  <ActionApprove size={ICON.xs} className="workflow-detail-check-icon" aria-hidden="true" />
                                  <span>{criterion}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </article>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}

function WorkflowDetailBack({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  return (
    <MobileTopbarBack
      label={t("workflows.title")}
      onBack={onBack}
      fallback={(
        <Button type="button" variant="ghost" className="teams-mobile-back" onClick={onBack}>
          <NavBack size={ICON.sm} aria-hidden="true" />
          {t("workflows.title")}
        </Button>
      )}
    />
  );
}

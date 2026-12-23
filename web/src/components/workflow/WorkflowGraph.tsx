"use client";

import "../../styles/features/workflow.css";

import { useCallback, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowRun } from "relay-core";
import {
  buildDefinitionGraph,
  buildRunGraph,
  type WorkflowGraphDefinitionStep,
  type WorkflowGraphLayout,
  type WorkflowGraphStageNode,
  type WorkflowGraphStepItem,
} from "../../lib/workflowGraph";
import {
  workflowStepDetails,
  type WorkflowBlock,
  type WorkflowStepDetail,
  type WorkflowStepState,
} from "../../lib/workflowRuns";
import {
  ComposerPermissionShield,
  ICON,
  StatusCancelled,
  StatusError,
  StatusOk,
  StatusWarn,
} from "../icons";
import { WorkflowAgentFace } from "./WorkflowAgentFace";

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 1.4;
const ZOOM_STEP = 0.15;

const STEP_STATE_KEY: Record<WorkflowStepState, string> = {
  done: "workflow.step_done",
  current: "workflow.step_running",
  queued: "workflow.parallel_queued",
  waiting: "workflow.step_waiting",
  blocked: "workflow.step_blocked",
  cancelled: "workflow.step_cancelled",
  pending: "workflow.step_pending",
};

function StepStateGlyph({ state, index }: { state?: WorkflowStepState; index: number }) {
  if (!state) {
    return (
      <span className="workflow-graph-step-num tnum" aria-hidden="true">
        {index + 1}
      </span>
    );
  }
  switch (state) {
    case "done":
      return <StatusOk size={ICON.sm} className="workflow-graph-icon" data-state="done" aria-hidden="true" />;
    case "current":
      return <span className="workflow-graph-dot workflow-graph-dot--live" data-state="current" aria-hidden="true" />;
    case "waiting":
      return <StatusWarn size={ICON.sm} className="workflow-graph-icon" data-state="waiting" aria-hidden="true" />;
    case "blocked":
      return <StatusError size={ICON.sm} className="workflow-graph-icon" data-state="blocked" aria-hidden="true" />;
    case "cancelled":
      return <StatusCancelled size={ICON.sm} className="workflow-graph-icon" data-state="cancelled" aria-hidden="true" />;
    case "queued":
      return <span className="workflow-graph-dot workflow-graph-dot--queued" data-state="queued" aria-hidden="true" />;
    default:
      return <span className="workflow-graph-dot workflow-graph-dot--pending" data-state="pending" aria-hidden="true" />;
  }
}

function aggregateGroupState(steps: readonly WorkflowGraphStepItem[]): WorkflowStepState | undefined {
  if (!steps.some(step => step.state !== undefined)) return undefined;
  if (steps.every(step => step.state === "done")) return "done";
  if (steps.some(step => step.state === "blocked")) return "blocked";
  if (steps.some(step => step.state === "current")) return "current";
  if (steps.some(step => step.state === "waiting")) return "waiting";
  if (steps.some(step => step.state === "queued")) return "queued";
  if (steps.every(step => step.state === "cancelled")) return "cancelled";
  return "pending";
}

function stepBlockText(t: (key: string, options?: Record<string, unknown>) => string, block: WorkflowBlock): string {
  switch (block.kind) {
    case "admission": return t("workflow.block_admission", { detail: block.detail });
    case "interrupted": return t("workflow.block_interrupted");
    case "rejected": return t("workflow.block_rejected");
    default: return t(`workflow.reason.${block.reason}`);
  }
}

function stepDetailSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  detail: WorkflowStepDetail | undefined,
  agentName: (agentId: string) => string,
): string | undefined {
  if (!detail) return undefined;
  if (detail.block) return stepBlockText(t, detail.block);
  if (detail.waitingFor?.kind === "owner") {
    return t(
      detail.waitingFor.reason === "approval"
        ? "workflow.waiting_owner_approval"
        : detail.waitingFor.reason === "input"
          ? "workflow.waiting_owner_input"
          : "workflow.waiting_owner_blocked",
    );
  }
  if (detail.waitingFor?.kind === "steps" && detail.waitingOn.length) {
    const steps = detail.waitingOn
      .map(dep => t("workflow.dependency_target", { step: dep.name, agent: agentName(dep.ownerAgentId) }))
      .join(t("workflow.list_separator"));
    return t("workflow.parallel_waiting_on", { steps });
  }
  return undefined;
}

function clampZoom(value: number): number {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 100) / 100;
}

type WorkflowGraphBaseProps = {
  title: string;
  subtitle?: string;
  agentName: (agentId: string) => string;
  agentImage?: (agentId: string) => string | null | undefined;
  selectedStepId?: string | null;
  onSelectStep?: (stepId: string) => void;
  compact?: boolean;
  hideHeader?: boolean;
};

export type WorkflowGraphProps =
  | (WorkflowGraphBaseProps & { mode: "definition"; steps: readonly WorkflowGraphDefinitionStep[] })
  | (WorkflowGraphBaseProps & { mode: "run"; run: WorkflowRun });

export function WorkflowGraph(props: WorkflowGraphProps) {
  const { t } = useTranslation();
  const { title, subtitle, agentName, agentImage, selectedStepId, onSelectStep, compact = false, hideHeader = false } = props;
  const viewportRef = useRef<HTMLDivElement>(null);
  const panStateRef = useRef<{ startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [collapsedOverrides, setCollapsedOverrides] = useState<Map<string, boolean>>(() => new Map());

  const layout: WorkflowGraphLayout = useMemo(() => {
    const options = { collapsedOverrides };
    return props.mode === "run"
      ? buildRunGraph(props.run, options)
      : buildDefinitionGraph(props.steps, options);
  }, [props, collapsedOverrides]);

  const detailsByStepId = useMemo(() => {
    if (props.mode !== "run") return null;
    return new Map(workflowStepDetails(props.run).map(detail => [detail.assignment.workflowStepId, detail]));
  }, [props]);

  const toggleGroup = useCallback((stageId: string, currentlyCollapsed: boolean) => {
    setCollapsedOverrides(prev => {
      const next = new Map(prev);
      next.set(stageId, !currentlyCollapsed);
      return next;
    });
  }, []);

  const handleFit = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || layout.width <= 0) {
      setZoom(1);
      return;
    }
    const available = viewport.clientWidth - 16;
    if (available <= 0) {
      setZoom(1);
      return;
    }
    const fitScale = available >= layout.width ? 1 : clampZoom(available / layout.width);
    setZoom(fitScale);
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    viewport.scrollTo({ left: 0, top: 0, behavior: reducedMotion ? "auto" : "smooth" });
  }, [layout.width]);

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    panStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
    setDragging(true);
    viewport.setPointerCapture?.(event.pointerId);
  }, []);

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    const viewport = viewportRef.current;
    if (!pan || !viewport) return;
    viewport.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX);
    viewport.scrollTop = pan.scrollTop - (event.clientY - pan.startY);
  }, []);

  const handlePointerEnd = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!panStateRef.current) return;
    panStateRef.current = null;
    setDragging(false);
    if (viewportRef.current?.hasPointerCapture?.(event.pointerId)) {
      viewportRef.current.releasePointerCapture(event.pointerId);
    }
  }, []);

  if (!layout.stages.length) return null;

  const isRun = props.mode === "run";
  const scaledWidth = Math.ceil(layout.width * zoom);
  const scaledHeight = Math.ceil(layout.height * zoom);

  return (
    <div
      className="workflow-graph"
      data-compact={compact ? "true" : undefined}
      data-no-header={hideHeader ? "true" : undefined}
      data-mode={props.mode}
      role="region"
      aria-label={t("workflow.graph_label")}
    >
      {!hideHeader ? (
        <div className="workflow-graph-header">
          <span className="workflow-graph-title">{title}</span>
          {subtitle ? <span className="workflow-graph-subtitle">{subtitle}</span> : null}
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className="workflow-graph-viewport"
        data-dragging={dragging ? "true" : undefined}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onLostPointerCapture={handlePointerEnd}
      >
        <div
          className="workflow-graph-stage-box"
          style={{ width: `${scaledWidth}px`, height: `${scaledHeight}px` }}
        >
          <div
            className="workflow-graph-canvas"
            style={{
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: zoom === 1 ? undefined : `scale(${zoom})`,
            } as CSSProperties}
          >
            <svg
              className="workflow-graph-edges"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              {layout.edges.map(edge => (
                <g key={edge.id} className="workflow-graph-edge-group" data-kind={edge.kind} data-completed={edge.completed ? "true" : undefined}>
                  <path d={edge.path} className="workflow-graph-edge" />
                  {edge.kind === "loop" ? (
                    <path
                      d={`M ${edge.to.x - 4} ${edge.to.y + 6} L ${edge.to.x} ${edge.to.y + 1} L ${edge.to.x + 4} ${edge.to.y + 6}`}
                      className="workflow-graph-edge-arrow"
                    />
                  ) : null}
                </g>
              ))}
              {layout.stages.map(stage => (
                <g key={`ports-${stage.id}`}>
                  {stage.leftPort ? (
                    <circle
                      cx={stage.leftPort.x}
                      cy={stage.leftPort.y}
                      r={3.5}
                      className="workflow-graph-port"
                    />
                  ) : null}
                  {stage.rightPort ? (
                    <circle
                      cx={stage.rightPort.x}
                      cy={stage.rightPort.y}
                      r={3.5}
                      className="workflow-graph-port"
                      data-completed={stage.steps.every(step => step.state === "done") ? "true" : undefined}
                    />
                  ) : null}
                </g>
              ))}
            </svg>

            {layout.edges.filter(edge => edge.kind === "loop" && edge.loopLabel && edge.labelPoint).map(edge => (
              <span
                key={`label-${edge.id}`}
                className="workflow-graph-loop-badge tnum"
                style={{ left: `${edge.labelPoint!.x}px`, top: `${edge.labelPoint!.y}px` }}
              >
                {edge.loopLabel}
              </span>
            ))}

            {layout.stages.map(stage => (
              <WorkflowGraphStage
                key={stage.id}
                stage={stage}
                isRun={isRun}
                selectedStepId={selectedStepId}
                detailsByStepId={detailsByStepId}
                agentName={agentName}
                agentImage={agentImage}
                onSelectStep={onSelectStep}
                onToggleCollapse={() => toggleGroup(stage.id, stage.collapsed)}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="workflow-graph-controls" role="group" aria-label={t("workflow.graph_controls")}>
        <button
          type="button"
          className="workflow-graph-control-btn"
          onClick={handleFit}
          aria-label={t("workflow.graph_fit")}
          title={t("workflow.graph_fit")}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 5.5V3.5C2.5 2.95 2.95 2.5 3.5 2.5H5.5M10.5 2.5H12.5C13.05 2.5 13.5 2.95 13.5 3.5V5.5M13.5 10.5V12.5C13.5 13.05 13.05 13.5 12.5 13.5H10.5M5.5 13.5H3.5C2.95 13.5 2.5 13.05 2.5 12.5V10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <div className="workflow-graph-zoom-group">
          <button
            type="button"
            className="workflow-graph-control-btn"
            onClick={() => setZoom(current => clampZoom(current - ZOOM_STEP))}
            disabled={zoom <= ZOOM_MIN}
            aria-label={t("workflow.graph_zoom_out")}
            title={t("workflow.graph_zoom_out")}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3.5 8H12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="workflow-graph-control-btn"
            onClick={() => setZoom(current => clampZoom(current + ZOOM_STEP))}
            disabled={zoom >= ZOOM_MAX}
            aria-label={t("workflow.graph_zoom_in")}
            title={t("workflow.graph_zoom_in")}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkflowGraphStage({
  stage,
  isRun,
  selectedStepId,
  detailsByStepId,
  agentName,
  agentImage,
  onSelectStep,
  onToggleCollapse,
}: {
  stage: WorkflowGraphStageNode;
  isRun: boolean;
  selectedStepId?: string | null;
  detailsByStepId: ReadonlyMap<string, WorkflowStepDetail> | null;
  agentName: (agentId: string) => string;
  agentImage?: (agentId: string) => string | null | undefined;
  onSelectStep?: (stepId: string) => void;
  onToggleCollapse: () => void;
}) {
  const { t } = useTranslation();
  const boxStyle: CSSProperties = {
    left: `${stage.x}px`,
    top: `${stage.y}px`,
    width: `${stage.width}px`,
    height: `${stage.height}px`,
  };

  if (stage.kind === "single") {
    const step = stage.steps[0];
    const selected = selectedStepId === step.id;
    const owner = agentName(step.agentId);
    const stateLabel = step.state ? t(STEP_STATE_KEY[step.state]) : undefined;
    const extra = stepDetailSummary(t, detailsByStepId?.get(step.id), agentName);
    const ariaLabel = [step.name, stateLabel, owner, extra].filter(Boolean).join(" · ");

    const nodeContent = (
      <>
        <span className="workflow-graph-node-lead">
          <StepStateGlyph state={step.state} index={step.index} />
          <span className="workflow-graph-node-text">
            <span className="workflow-graph-node-name">{step.name}</span>
            <span className="workflow-graph-node-meta">
              <WorkflowAgentFace imageUrl={agentImage?.(step.agentId)} />
              <span className="workflow-graph-node-owner">{owner}</span>
            </span>
          </span>
        </span>
        <span className="workflow-graph-node-trail">
          {step.requiresApproval ? (
            <ComposerPermissionShield size={ICON.xs} className="workflow-graph-gate-icon" aria-hidden="true" />
          ) : null}
          {step.durationLabel ? (
            <span className="workflow-graph-duration tnum">{step.durationLabel}</span>
          ) : step.isReview ? (
            <span className="workflow-graph-badge">{t("workflow.graph_review_badge")}</span>
          ) : null}
        </span>
      </>
    );

    if (onSelectStep) {
      return (
        <button
          type="button"
          className="workflow-graph-node"
          style={boxStyle}
          data-state={step.state}
          data-gate={step.requiresApproval ? "true" : undefined}
          data-selected={selected ? "true" : undefined}
          aria-pressed={selected}
          aria-label={ariaLabel}
          title={ariaLabel}
          onClick={() => onSelectStep(step.id)}
        >
          {nodeContent}
        </button>
      );
    }

    return (
      <div
        className="workflow-graph-node"
        style={boxStyle}
        data-state={step.state}
        data-gate={step.requiresApproval ? "true" : undefined}
        title={ariaLabel}
      >
        {nodeContent}
      </div>
    );
  }

  const groupState = aggregateGroupState(stage.steps);
  const groupLabel = t("workflow.parallel_group", { number: stage.groupNumber ?? 1 });

  return (
    <div
      className="workflow-graph-group"
      style={boxStyle}
      data-collapsed={stage.collapsed ? "true" : undefined}
      data-state={groupState}
    >
      <div className="workflow-graph-group-tab">
        <span className="workflow-graph-group-label">{groupLabel}</span>
        {!stage.collapsed ? (
          <button
            type="button"
            className="workflow-graph-group-toggle"
            onClick={onToggleCollapse}
            aria-expanded="true"
          >
            {t("workflow.graph_collapse")}
          </button>
        ) : null}
      </div>

      <div className="workflow-graph-group-body">
        {stage.collapsed ? (
          <div className="workflow-graph-group-summary">
            <div className="workflow-graph-group-summary-row">
              <StepStateGlyph state={groupState} index={stage.steps[0].index} />
              <span className="workflow-graph-group-summary-text tnum">
                {isRun
                  ? t("workflow.graph_group_completed", { done: stage.doneCount, total: stage.steps.length })
                  : t("workflow.graph_group_steps", { count: stage.steps.length })}
              </span>
            </div>
            <button
              type="button"
              className="workflow-graph-group-expand"
              onClick={onToggleCollapse}
              aria-expanded="false"
            >
              {t("workflow.graph_show_all_steps")}
            </button>
          </div>
        ) : (
          <div className="workflow-graph-group-list">
            {stage.steps.map(step => {
              const selected = selectedStepId === step.id;
              const owner = agentName(step.agentId);
              const stateLabel = step.state ? t(STEP_STATE_KEY[step.state]) : undefined;
              const extra = stepDetailSummary(t, detailsByStepId?.get(step.id), agentName);
              const ariaLabel = [step.name, stateLabel, owner, extra].filter(Boolean).join(" · ");
              const rowContent = (
                <>
                  <span className="workflow-graph-node-lead">
                    <StepStateGlyph state={step.state} index={step.index} />
                    <span className="workflow-graph-node-name">{step.name}</span>
                  </span>
                  <span className="workflow-graph-node-trail">
                    {step.requiresApproval ? (
                      <ComposerPermissionShield size={ICON.xs} className="workflow-graph-gate-icon" aria-hidden="true" />
                    ) : null}
                    {step.durationLabel ? (
                      <span className="workflow-graph-duration tnum">{step.durationLabel}</span>
                    ) : (
                      <WorkflowAgentFace imageUrl={agentImage?.(step.agentId)} />
                    )}
                  </span>
                </>
              );
              if (onSelectStep) {
                return (
                  <button
                    key={step.id}
                    type="button"
                    className="workflow-graph-row"
                    data-state={step.state}
                    data-gate={step.requiresApproval ? "true" : undefined}
                    data-selected={selected ? "true" : undefined}
                    aria-pressed={selected}
                    aria-label={ariaLabel}
                    title={ariaLabel}
                    onClick={() => onSelectStep(step.id)}
                  >
                    {rowContent}
                  </button>
                );
              }
              return (
                <div
                  key={step.id}
                  className="workflow-graph-row"
                  data-state={step.state}
                  data-gate={step.requiresApproval ? "true" : undefined}
                  title={ariaLabel}
                >
                  {rowContent}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

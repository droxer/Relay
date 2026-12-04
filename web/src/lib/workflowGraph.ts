import type { WorkflowAssignment, WorkflowRun } from "relay-core";
import type { WorkflowStep } from "../types.ts";
import { workflowStepMode, workflowStepStages } from "./workflowTeamDraft.ts";
import { workflowStepName, workflowStepStates, type WorkflowStepState } from "./workflowRuns.ts";

export interface WorkflowGraphPoint {
  x: number;
  y: number;
}

export interface WorkflowGraphStepItem {
  id: string;
  index: number;
  name: string;
  agentId: string;
  state?: WorkflowStepState;
  requiresApproval: boolean;
  isReview: boolean;
  attempt?: number;
  durationLabel?: string;
}

export interface WorkflowGraphStageNode {
  id: string;
  stageIndex: number;
  kind: "single" | "group";
  groupNumber?: number;
  collapsed: boolean;
  steps: WorkflowGraphStepItem[];
  doneCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
  leftPort: WorkflowGraphPoint | null;
  rightPort: WorkflowGraphPoint | null;
}

export interface WorkflowGraphEdge {
  id: string;
  fromStageId: string;
  toStageId: string;
  from: WorkflowGraphPoint;
  to: WorkflowGraphPoint;
  path: string;
  kind: "forward" | "loop";
  completed: boolean;
  loopLabel?: string;
  labelPoint?: WorkflowGraphPoint;
}

export type WorkflowGraphDefinitionStep = Pick<
  WorkflowStep,
  "id" | "name" | "agentId" | "requiresApproval" | "executionMode" | "parallelWithPrevious"
> & {
  repeatOnChanges?: WorkflowStep["repeatOnChanges"];
};

export interface WorkflowGraphLayout {
  stages: WorkflowGraphStageNode[];
  edges: WorkflowGraphEdge[];
  width: number;
  height: number;
}

export interface WorkflowGraphOptions {
  /** Stage IDs whose collapsed state has been toggled from the default. */
  collapsedOverrides?: ReadonlyMap<string, boolean>;
}

/** Stages with at least this many parallel steps start collapsed to a summary card. */
export const DEFAULT_COLLAPSE_THRESHOLD = 4;

const CANVAS_PAD_X = 28;
const CANVAS_PAD_Y = 24;
const STAGE_GAP_X = 56;
const SINGLE_W = 240;
const SINGLE_H = 52;
const GROUP_W = 264;
const GROUP_TAB_H = 24;
const GROUP_PAD_Y = 10;
const GROUP_ROW_H = 40;
const GROUP_ROW_GAP = 6;
const GROUP_COLLAPSED_BODY_H = 68;
const LOOP_CLEARANCE = 36;
const LOOP_BOTTOM_PAD = 24;

export function formatStepDuration(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function forwardEdgePath(from: WorkflowGraphPoint, to: WorkflowGraphPoint): string {
  const dx = Math.max(24, (to.x - from.x) * 0.5);
  return `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
}

function loopEdgePath(from: WorkflowGraphPoint, to: WorkflowGraphPoint, railY: number): string {
  const r = 14;
  return [
    `M ${from.x} ${from.y}`,
    `L ${from.x} ${railY - r}`,
    `Q ${from.x} ${railY} ${from.x - r} ${railY}`,
    `L ${to.x + r} ${railY}`,
    `Q ${to.x} ${railY} ${to.x} ${railY - r}`,
    `L ${to.x} ${to.y}`,
  ].join(" ");
}

function defaultCollapsed(stepCount: number): boolean {
  return stepCount >= DEFAULT_COLLAPSE_THRESHOLD;
}

function layoutStages(
  rawStages: WorkflowGraphStepItem[][],
  loop?: { fromStepId: string; toStepId: string; label: string },
  options?: WorkflowGraphOptions,
): WorkflowGraphLayout {
  if (!rawStages.length) {
    return { stages: [], edges: [], width: CANVAS_PAD_X * 2, height: CANVAS_PAD_Y * 2 };
  }

  let groupCounter = 0;
  const measured = rawStages.map((steps, stageIndex) => {
    const isGroup = steps.length > 1;
    const groupNumber = isGroup ? ++groupCounter : undefined;
    const id = isGroup ? `group-${groupNumber}` : `stage-${steps[0].id}`;
    const override = options?.collapsedOverrides?.get(id);
    const collapsed = isGroup ? (override ?? defaultCollapsed(steps.length)) : false;
    const width = isGroup ? GROUP_W : SINGLE_W;
    const bodyHeight = isGroup
      ? collapsed
        ? GROUP_COLLAPSED_BODY_H
        : GROUP_PAD_Y * 2 + steps.length * GROUP_ROW_H + (steps.length - 1) * GROUP_ROW_GAP
      : SINGLE_H;
    const height = isGroup ? GROUP_TAB_H + bodyHeight : bodyHeight;
    const portOffsetY = isGroup ? GROUP_TAB_H + bodyHeight / 2 : height / 2;
    const doneCount = steps.filter(step => step.state === "done").length;

    return {
      id,
      stageIndex,
      kind: isGroup ? ("group" as const) : ("single" as const),
      groupNumber,
      collapsed,
      steps,
      doneCount,
      width,
      height,
      portOffsetY,
    };
  });

  // Align all stage ports along a single horizontal axis so sequential chains
  // form a crisp straight line and parallel groups expand symmetrically.
  const maxAboveAxis = Math.max(...measured.map(stage => stage.portOffsetY));
  const axisY = CANVAS_PAD_Y + maxAboveAxis;

  let cursorX = CANVAS_PAD_X;
  const stages: WorkflowGraphStageNode[] = measured.map((stage, index) => {
    const x = cursorX;
    const y = axisY - stage.portOffsetY;
    cursorX += stage.width + STAGE_GAP_X;
    const hasIncoming = index > 0;
    const hasOutgoing = index < measured.length - 1;
    return {
      id: stage.id,
      stageIndex: stage.stageIndex,
      kind: stage.kind,
      groupNumber: stage.groupNumber,
      collapsed: stage.collapsed,
      steps: stage.steps,
      doneCount: stage.doneCount,
      x,
      y,
      width: stage.width,
      height: stage.height,
      leftPort: hasIncoming ? { x, y: axisY } : null,
      rightPort: hasOutgoing ? { x: x + stage.width, y: axisY } : null,
    };
  });

  const edges: WorkflowGraphEdge[] = [];
  for (let i = 0; i < stages.length - 1; i += 1) {
    const source = stages[i];
    const target = stages[i + 1];
    if (!source.rightPort || !target.leftPort) continue;
    const completed = source.steps.every(step => step.state === "done");
    edges.push({
      id: `edge-${source.id}-${target.id}`,
      fromStageId: source.id,
      toStageId: target.id,
      from: source.rightPort,
      to: target.leftPort,
      path: forwardEdgePath(source.rightPort, target.leftPort),
      kind: "forward",
      completed,
    });
  }

  let maxBottom = Math.max(...stages.map(stage => stage.y + stage.height));

  if (loop) {
    const fromStage = stages.find(stage => stage.steps.some(step => step.id === loop.toStepId));
    const toStage = stages.find(stage => stage.steps.some(step => step.id === loop.fromStepId));
    if (fromStage && toStage && fromStage.stageIndex > toStage.stageIndex) {
      const from: WorkflowGraphPoint = { x: fromStage.x + fromStage.width / 2, y: fromStage.y + fromStage.height };
      const to: WorkflowGraphPoint = { x: toStage.x + toStage.width / 2, y: toStage.y + toStage.height };
      const railY = maxBottom + LOOP_CLEARANCE;
      edges.push({
        id: `loop-${fromStage.id}-${toStage.id}`,
        fromStageId: fromStage.id,
        toStageId: toStage.id,
        from,
        to,
        path: loopEdgePath(from, to, railY),
        kind: "loop",
        completed: false,
        loopLabel: loop.label,
        labelPoint: { x: (from.x + to.x) / 2, y: railY },
      });
      maxBottom = railY + LOOP_BOTTOM_PAD;
    }
  }

  const width = cursorX - STAGE_GAP_X + CANVAS_PAD_X;
  const height = maxBottom + CANVAS_PAD_Y;

  return { stages, edges, width, height };
}

export function buildDefinitionGraph(
  steps: readonly WorkflowGraphDefinitionStep[],
  options?: WorkflowGraphOptions,
): WorkflowGraphLayout {
  const legacyParallel = steps.some(step => step.parallelWithPrevious);
  const indexById = new Map(steps.map((step, index) => [step.id, index]));
  const rawStages = workflowStepStages(steps).map(stage =>
    stage.map((step): WorkflowGraphStepItem => {
      const index = indexById.get(step.id) ?? 0;
      return {
        id: step.id,
        index,
        name: step.name,
        agentId: step.agentId,
        requiresApproval: step.requiresApproval,
        isReview: workflowStepMode(step, index, legacyParallel) === "review",
      };
    }),
  );

  const repeatStep = steps.find(step => step.repeatOnChanges);
  const loop = repeatStep?.repeatOnChanges
    ? {
        fromStepId: repeatStep.repeatOnChanges.fromStepId,
        toStepId: repeatStep.id,
        label: `≤ ${repeatStep.repeatOnChanges.maxIterations}×`,
      }
    : undefined;

  return layoutStages(rawStages, loop, options);
}

function groupRunAssignments(run: WorkflowRun): WorkflowAssignment[][] {
  const { assignments } = run;
  if (!assignments.length) return [];

  const hasStageIds = assignments.some(item => Boolean(item.workflowStageId));
  if (hasStageIds) {
    const stages: WorkflowAssignment[][] = [];
    for (const item of assignments) {
      const previous = stages.at(-1);
      if (previous && item.workflowStageId && previous[0].workflowStageId === item.workflowStageId) {
        previous.push(item);
      } else {
        stages.push([item]);
      }
    }
    return stages;
  }

  // Legacy parallel runs: group contiguous assignments that share the exact same dependency set.
  if (run.parallelSteps && assignments.some(item => item.dependsOnWorkItemIds !== undefined)) {
    const depKey = (item: WorkflowAssignment) => [...(item.dependsOnWorkItemIds ?? [])].sort().join(",");
    const stages: WorkflowAssignment[][] = [];
    for (const item of assignments) {
      const previous = stages.at(-1);
      if (previous && depKey(previous[0]) === depKey(item)) {
        previous.push(item);
      } else {
        stages.push([item]);
      }
    }
    return stages;
  }

  return assignments.map(item => [item]);
}

function estimateStageDurations(run: WorkflowRun, stages: WorkflowAssignment[][]): Map<string, string> {
  const durations = new Map<string, string>();
  const runStartMs = Date.parse(run.startedAt);
  if (!Number.isFinite(runStartMs)) return durations;

  let previousStageEndMs = runStartMs;
  for (const stage of stages) {
    let stageMaxEndMs = previousStageEndMs;
    for (const assignment of stage) {
      const latest = (run.attemptResults ?? [])
        .filter(result => result.workflowStepId === assignment.workflowStepId)
        .at(-1);
      if (!latest) continue;
      const endMs = Date.parse(latest.timestamp);
      if (!Number.isFinite(endMs)) continue;
      const elapsed = endMs - previousStageEndMs;
      const formatted = formatStepDuration(elapsed);
      if (formatted) durations.set(assignment.workflowStepId, formatted);
      if (endMs > stageMaxEndMs) stageMaxEndMs = endMs;
    }
    previousStageEndMs = stageMaxEndMs;
  }
  return durations;
}

export function buildRunGraph(
  run: WorkflowRun,
  options?: WorkflowGraphOptions,
): WorkflowGraphLayout {
  const states = workflowStepStates(run);
  const indexByStepId = new Map(run.assignments.map((item, index) => [item.workflowStepId, index]));
  const grouped = groupRunAssignments(run);
  const durations = estimateStageDurations(run, grouped);

  const rawStages = grouped.map(stage =>
    stage.map((assignment): WorkflowGraphStepItem => {
      const index = indexByStepId.get(assignment.workflowStepId) ?? 0;
      return {
        id: assignment.workflowStepId,
        index,
        name: workflowStepName(run, assignment),
        agentId: assignment.workOwnerAgentId,
        state: states[index],
        requiresApproval: assignment.awaitApproval,
        isReview: Boolean(assignment.workflowReview),
        attempt: assignment.workflowAttempt > 1 ? assignment.workflowAttempt : undefined,
        durationLabel: durations.get(assignment.workflowStepId),
      };
    }),
  );

  let loop: { fromStepId: string; toStepId: string; label: string } | undefined;
  if (run.loop) {
    const startAssignment = run.assignments[run.loop.startIndex];
    const reviewAssignment = run.assignments[run.loop.reviewIndex];
    if (startAssignment && reviewAssignment) {
      loop = {
        fromStepId: startAssignment.workflowStepId,
        toStepId: reviewAssignment.workflowStepId,
        label: `${run.loop.iteration}/${run.loop.maxIterations}`,
      };
    }
  }

  return layoutStages(rawStages, loop, options);
}

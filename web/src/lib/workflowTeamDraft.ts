import type { AgentTeam, ProjectListItem, TeamMutationInput, TeamWorkflow, WorkflowDraftUpdate, WorkflowMutationInput, WorkflowStep } from "../types.ts";

/**
 * The Project workflow Team editor's draft and its translation to the Team
 * write contract (`backend/relay/core/team_workflows.py`). The backend is the
 * authority; these checks only stop a save the server would refuse, so the
 * person sees which field to fix before the round trip.
 */

/** Limits mirrored from `team_workflows.py`. */
export const WORKFLOW_LIMITS = {
  steps: 64,
  name: 200,
  instructions: 8000,
  lines: 32,
  line: 2000,
  iterations: 10,
} as const;

export type WorkflowStepDraft = {
  id: string;
  name: string;
  agentId: string;
  instructions: string;
  /** One acceptance criterion per line, as the person types it. */
  acceptanceCriteria: string;
  requiresApproval: boolean;
  maxRetries?: number;
  maxContinuations?: number;
  continuationMinutes?: number;
  continuationTokens?: number;
  repeatOnChanges?: WorkflowStep["repeatOnChanges"];
  expectedOutputs?: string;
  parallelWithPrevious?: boolean;
  executionMode?: WorkflowStep["executionMode"];
  verificationCheck?: WorkflowStep["verificationCheck"];
};

type WorkflowExecutionStep = Pick<WorkflowStep, "id" | "parallelWithPrevious" | "executionMode">;

export function workflowStepStages<T extends WorkflowExecutionStep>(steps: readonly T[]): T[][] {
  const stages: T[][] = [];
  for (const step of steps) {
    const previous = stages.at(-1);
    if (previous && (step.executionMode === "parallel" || step.parallelWithPrevious)) previous.push(step);
    else stages.push([step]);
  }
  return stages;
}

export function workflowStepGroups(steps: readonly WorkflowExecutionStep[]): Map<string, number> {
  const groups = workflowStepStages(steps).filter(stage => stage.length > 1);
  return new Map(groups.flatMap((stage, index) => stage.map(step => [step.id, index + 1])));
}

export function workflowStepMode(step: WorkflowExecutionStep, index: number, legacy: boolean): WorkflowStep["executionMode"] {
  if (step.parallelWithPrevious) return "parallel";
  if (legacy && index === 3) return "review";
  return step.executionMode;
}

export type WorkflowTeamDraft = {
  name: string;
  steps: WorkflowStepDraft[];
};

export type WorkflowStepField = "name" | "agentId" | "instructions" | "acceptanceCriteria" | "expectedOutputs" | "verificationCheck";
export type WorkflowFieldError = "required" | "too_long" | "too_many" | "not_member" | "verification_invalid" | "verification_final_step";
export type WorkflowDraftErrors = {
  name?: "required" | "too_long";
  steps?: "required" | "too_many";
  repeat?: true;
  parallel?: true;
  fields: Record<string, Partial<Record<WorkflowStepField, WorkflowFieldError>>>;
};

export function isWorkflowTeam(team: Pick<AgentTeam, "workflowSteps" | "workflowStepCount" | "projectId">): boolean {
  return Boolean(team.projectId || team.workflowStepCount || team.workflowSteps?.length);
}

/** A new stable step id; kept across edits and reorders. */
export function newWorkflowStepId(existing: readonly { id: string }[], random: () => string = randomToken): string {
  const taken = new Set(existing.map((step) => step.id));
  for (;;) {
    const id = `step-${random()}`;
    if (!taken.has(id)) return id;
  }
}

function randomToken(): string {
  return Math.random().toString(36).slice(2, 10);
}

const DEFAULT_CONTINUATIONS = 5;

export function workflowContinuationLimit(step: Pick<WorkflowStepDraft, "verificationCheck" | "maxContinuations">): number {
  return step.verificationCheck ? 0 : step.maxContinuations ?? DEFAULT_CONTINUATIONS;
}

export function emptyWorkflowStep(
  existing: readonly { id: string }[],
  agentId = "",
): WorkflowStepDraft {
  return {
    id: newWorkflowStepId(existing),
    name: "",
    agentId,
    instructions: "",
    acceptanceCriteria: "",
    requiresApproval: false,
    maxRetries: 1,
    maxContinuations: DEFAULT_CONTINUATIONS,
  };
}

export function draftFromTeam(team: Pick<AgentTeam, "name" | "workflowSteps">): WorkflowTeamDraft {
  return {
    name: team.name,
    steps: (team.workflowSteps ?? []).map((step) => ({
      id: step.id,
      name: step.name,
      agentId: step.agentId,
      instructions: step.instructions,
      acceptanceCriteria: step.acceptanceCriteria.join("\n"),
      requiresApproval: step.requiresApproval,
      ...(step.maxRetries !== undefined ? { maxRetries: step.maxRetries } : {}),
      ...(step.maxContinuations !== undefined ? { maxContinuations: step.maxContinuations } : {}),
      ...(step.continuationMinutes !== undefined ? { continuationMinutes: step.continuationMinutes } : {}),
      ...(step.continuationTokens !== undefined ? { continuationTokens: step.continuationTokens } : {}),
      ...(step.repeatOnChanges ? { repeatOnChanges: step.repeatOnChanges } : {}),
      ...(step.parallelWithPrevious ? { parallelWithPrevious: true } : {}),
      ...(step.executionMode ? { executionMode: step.executionMode } : {}),
      ...(step.verificationCheck ? { verificationCheck: step.verificationCheck } : {}),
      ...(step.expectedOutputs ? { expectedOutputs: step.expectedOutputs.join("\n") } : {}),
    })),
  };
}

export function moveWorkflowStep(steps: readonly WorkflowStepDraft[], from: number, to: number): WorkflowStepDraft[] {
  if (from === to || from < 0 || to < 0 || from >= steps.length || to >= steps.length) return [...steps];
  const next = editableWorkflowSteps(steps);
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return withoutFirstExecutionMode(next);
}

export function editableWorkflowSteps(steps: readonly WorkflowStepDraft[]): WorkflowStepDraft[] {
  if (!steps.some(step => step.parallelWithPrevious)) return [...steps];
  return steps.map(({ parallelWithPrevious, ...step }, index) => {
    const executionMode = parallelWithPrevious ? "parallel" : index === 3 ? "review" : undefined;
    return { ...step, executionMode };
  });
}

export function withoutFirstExecutionMode(steps: WorkflowStepDraft[]): WorkflowStepDraft[] {
  if (!steps[0]?.executionMode) return steps;
  return [{ ...steps[0], executionMode: undefined }, ...steps.slice(1)];
}

export type WorkflowStarterKind = "single" | "build_review" | "parallel_review";

export type WorkflowStarterCopy = {
  buildName: string;
  buildInstructions: string;
  reviewName: string;
  reviewInstructions: string;
  branchAName: string;
  branchAInstructions: string;
  branchBName: string;
  branchBInstructions: string;
  combineName: string;
  combineInstructions: string;
};

/** Builds an immediately valid starter step structure for a new Workflow. */
export function buildWorkflowStarter(
  kind: WorkflowStarterKind,
  agentIds: readonly string[],
  copy: WorkflowStarterCopy,
): WorkflowStepDraft[] {
  const primary = agentIds[0] ?? "";
  const secondary = agentIds[1] ?? primary;
  if (kind === "single") {
    return [emptyWorkflowStep([], primary)];
  }
  if (kind === "build_review") {
    const build: WorkflowStepDraft = {
      ...emptyWorkflowStep([], primary),
      name: copy.buildName,
      instructions: copy.buildInstructions,
    };
    const review: WorkflowStepDraft = {
      ...emptyWorkflowStep([build], secondary),
      name: copy.reviewName,
      instructions: copy.reviewInstructions,
      repeatOnChanges: { fromStepId: build.id, maxIterations: 3 },
    };
    return [build, review];
  }
  if (secondary === primary) return [];
  const branchA: WorkflowStepDraft = {
    ...emptyWorkflowStep([], primary),
    name: copy.branchAName,
    instructions: copy.branchAInstructions,
  };
  const branchB: WorkflowStepDraft = {
    ...emptyWorkflowStep([branchA], secondary),
    name: copy.branchBName,
    instructions: copy.branchBInstructions,
    executionMode: "parallel",
  };
  const combine: WorkflowStepDraft = {
    ...emptyWorkflowStep([branchA, branchB], primary),
    name: copy.combineName,
    instructions: copy.combineInstructions,
  };
  const review: WorkflowStepDraft = {
    ...emptyWorkflowStep([branchA, branchB, combine], secondary),
    name: copy.reviewName,
    instructions: copy.reviewInstructions,
    executionMode: "review",
  };
  return [branchA, branchB, combine, review];
}

export function removeWorkflowStep(steps: readonly WorkflowStepDraft[], stepId: string): WorkflowStepDraft[] {
  const normalized = editableWorkflowSteps(steps);
  const index = normalized.findIndex(step => step.id === stepId);
  if (index < 0) return normalized;
  const removed = normalized[index];
  const next = normalized.filter(step => step.id !== stepId);
  // Keep the remaining steps of a parallel stage in their own stage instead of
  // merging them into the preceding stage when the stage's lead step is removed.
  if (removed.executionMode !== "parallel" && next[index]?.executionMode === "parallel") {
    next[index] = { ...next[index], executionMode: undefined };
  }
  const cleaned = withoutFirstExecutionMode(next);
  const ids = new Set(cleaned.map(step => step.id));
  return cleaned.map((step, idx) => {
    if (!step.repeatOnChanges) return step;
    if (idx === 0 || !ids.has(step.repeatOnChanges.fromStepId)) {
      return { ...step, repeatOnChanges: undefined };
    }
    return step;
  });
}

export function addParallelStepToStage(
  steps: readonly WorkflowStepDraft[],
  stageIndex: number,
  agentId: string,
): { steps: WorkflowStepDraft[]; step: WorkflowStepDraft } {
  const normalized = editableWorkflowSteps(steps);
  const stages = workflowStepStages(normalized);
  const targetStage = stages[stageIndex];
  const step: WorkflowStepDraft = {
    ...emptyWorkflowStep(normalized, agentId),
    executionMode: "parallel",
  };
  if (!targetStage?.length) {
    const fallback = emptyWorkflowStep(normalized, agentId);
    return { steps: [...normalized, fallback], step: fallback };
  }
  const lastInStage = targetStage[targetStage.length - 1];
  const insertAt = normalized.findIndex(item => item.id === lastInStage.id) + 1;
  const firstInStageId = targetStage[0].id;
  const next = normalized.map(item => (
    item.id === firstInStageId && item.executionMode === "review"
      ? { ...item, executionMode: undefined }
      : item
  ));
  next.splice(insertAt, 0, step);
  return { steps: next, step };
}

export function replaceWorkflowStep(
  steps: readonly WorkflowStepDraft[],
  id: string,
  patch: Partial<WorkflowStepDraft>,
): WorkflowStepDraft[] {
  return steps.map((step) => step.id === id ? { ...step, ...patch } : step);
}

function lines(value: string): string[] {
  return value.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** Agents a step may name: the Project's enabled members. */
export function enabledProjectAgentIds(project: Pick<ProjectListItem, "members" | "botAgentId">): string[] {
  return project.members.filter((member) => member.enabled && member.agentId !== project.botAgentId).map((member) => member.agentId);
}

export function validateWorkflowDraft(draft: WorkflowTeamDraft, allowedAgentIds: readonly string[]): WorkflowDraftErrors {
  const errors: WorkflowDraftErrors = { fields: {} };
  const name = draft.name.trim();
  if (!name) errors.name = "required";
  else if (name.length > WORKFLOW_LIMITS.name) errors.name = "too_long";
  if (!draft.steps.length) errors.steps = "required";
  else if (draft.steps.length > WORKFLOW_LIMITS.steps) errors.steps = "too_many";
  const allowed = new Set(allowedAgentIds);
  const previous = new Set<string>();
  let hasRepeat = false;
  const legacyParallel = draft.steps.some(step => step.parallelWithPrevious);
  const parallel = legacyParallel || draft.steps.some(step => step.executionMode);
  const stages = workflowStepStages(draft.steps);
  for (const [index, step] of draft.steps.entries()) {
    const field: WorkflowDraftErrors["fields"][string] = {};
    const stepName = step.name.trim();
    if (!stepName) field.name = "required";
    else if (stepName.length > WORKFLOW_LIMITS.name) field.name = "too_long";
    if (!step.agentId) field.agentId = "required";
    else if (!allowed.has(step.agentId)) field.agentId = "not_member";
    const instructions = step.instructions.trim();
    if (!instructions) field.instructions = "required";
    else if (instructions.length > WORKFLOW_LIMITS.instructions) field.instructions = "too_long";
    const criteria = lines(step.acceptanceCriteria);
    if (criteria.length > WORKFLOW_LIMITS.lines) field.acceptanceCriteria = "too_many";
    else if (criteria.some((entry) => entry.length > WORKFLOW_LIMITS.line)) field.acceptanceCriteria = "too_long";
    const outputs = lines(step.expectedOutputs ?? "");
    if ((legacyParallel && index < 3) && !outputs.length) field.expectedOutputs = "required";
    else if (outputs.length > WORKFLOW_LIMITS.lines) field.expectedOutputs = "too_many";
    else if (outputs.some(entry => entry.length > WORKFLOW_LIMITS.line)) field.expectedOutputs = "too_long";
    if (step.verificationCheck) {
      const { commit, path } = step.verificationCheck;
      if (index !== draft.steps.length - 1 || legacyParallel || step.executionMode || step.repeatOnChanges) {
        field.verificationCheck = "verification_final_step";
      } else if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit.trim()) || path.trim().length > 240
        || !path.trim().split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part))) {
        field.verificationCheck = "verification_invalid";
      }
    }
    if (Object.keys(field).length) errors.fields[step.id] = field;
    if (step.repeatOnChanges) {
      const { fromStepId, maxIterations } = step.repeatOnChanges;
      if (hasRepeat || !previous.has(fromStepId) || !Number.isInteger(maxIterations)
        || maxIterations < 2 || maxIterations > WORKFLOW_LIMITS.iterations) errors.repeat = true;
      hasRepeat = true;
    }
    previous.add(step.id);
  }
  if (legacyParallel && (draft.steps.length !== 4
    || draft.steps[0]?.agentId === draft.steps[1]?.agentId
    || draft.steps[2]?.agentId === draft.steps[3]?.agentId)) errors.parallel = true;
  if (parallel && (hasRepeat || draft.steps[0]?.executionMode || stages.some((stage, index) => {
    if (stage[0].executionMode !== "review") return false;
    return stage.length > 1 || stages[index - 1]?.some(step => step.agentId === stage[0].agentId);
  }))) errors.parallel = true;
  return errors;
}

export function workflowDraftValid(errors: WorkflowDraftErrors): boolean {
  return !errors.name && !errors.steps && !errors.repeat && !errors.parallel && Object.keys(errors.fields).length === 0;
}

/** The Team write body. A workflow Team never sends the legacy collaboration
 *  style or human approval: the backend refuses both
 *  (`team_workflow_legacy_policy_conflict`). Members are the steps' Agents;
 *  the first step's Agent leads the Team. */
export function workflowTeamInput(
  draft: WorkflowTeamDraft,
  project: Pick<ProjectListItem, "id" | "computerId">,
  enabled = true,
): TeamMutationInput {
  const memberAgentIds = [...new Set(draft.steps.map((step) => step.agentId))];
  const leadAgentId = memberAgentIds[0] ?? "";
  return {
    ...workflowDraftFields(draft),
    projectId: project.id,
    computerId: project.computerId,
    leadAgentId,
    memberAgentIds,
    enabled,
  };
}

/** Whether the draft differs from what was saved (normalized, order kept). */
export function workflowDraftChanged(draft: WorkflowTeamDraft, saved: WorkflowTeamDraft): boolean {
  return Object.keys(workflowDraftUpdate(draft, saved)).length > 0;
}

export function workflowDraftUpdate(draft: WorkflowTeamDraft, saved: WorkflowTeamDraft): WorkflowDraftUpdate {
  const previous = workflowDraftFields(saved);
  const next = workflowDraftFields(draft);
  const originals = new Map(previous.workflowSteps.map(step => [step.id, step]));
  const byId = Object.fromEntries(next.workflowSteps.flatMap(({ id, repeatOnChanges, parallelWithPrevious, executionMode, expectedOutputs, verificationCheck, ...fields }) => {
    const original = originals.get(id);
    const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => {
      const before = original?.[key as keyof typeof fields];
      return Array.isArray(value) ? JSON.stringify(value) !== JSON.stringify(before) : value !== before;
    }));
    const before = original?.repeatOnChanges;
    const repeatChanged = repeatOnChanges?.fromStepId !== before?.fromStepId
      || repeatOnChanges?.maxIterations !== before?.maxIterations;
    const parallelChanged = Boolean(parallelWithPrevious) !== Boolean(original?.parallelWithPrevious);
    const modeChanged = executionMode !== original?.executionMode;
    const outputsChanged = JSON.stringify(expectedOutputs) !== JSON.stringify(original?.expectedOutputs);
    const verificationChanged = verificationCheck?.commit !== original?.verificationCheck?.commit
      || verificationCheck?.path !== original?.verificationCheck?.path;
    return Object.keys(patch).length || repeatChanged || parallelChanged || modeChanged || outputsChanged || verificationChanged
      ? [[id, { ...patch, ...(repeatChanged ? { repeatOnChanges: repeatOnChanges ?? null } : {}),
        ...(parallelChanged ? { parallelWithPrevious: parallelWithPrevious ?? false } : {}),
        ...(modeChanged ? { executionMode: executionMode ?? null } : {}),
        ...(outputsChanged ? { expectedOutputs: expectedOutputs ?? null } : {}),
        ...(verificationChanged ? { verificationCheck: verificationCheck ?? null } : {}) }]]
      : [];
  }));
  const order = next.workflowSteps.map(step => step.id);
  const orderChanged = order.length !== originals.size || order.some((id, index) => id !== previous.workflowSteps[index]?.id);
  return {
    ...(next.name !== previous.name ? { name: next.name } : {}),
    ...(Object.keys(byId).length || orderChanged ? { workflowStepChanges: {
      ...(Object.keys(byId).length ? { byId } : {}),
      ...(orderChanged ? { order } : {}),
    } } : {}),
  };
}

export function workflowDraftPatch(
  draft: WorkflowTeamDraft, saved: WorkflowTeamDraft,
): Partial<Pick<WorkflowMutationInput, "name" | "workflowSteps">> {
  const current = workflowDraftFields(draft);
  const previous = workflowDraftFields(saved);
  return {
    ...(current.name !== previous.name ? { name: current.name } : {}),
    ...(JSON.stringify(current.workflowSteps) !== JSON.stringify(previous.workflowSteps)
      ? { workflowSteps: current.workflowSteps }
      : {}),
  };
}

/** Workflow Teams that belong to this Project. */
export function projectWorkflowTeams(teams: readonly AgentTeam[], projectId: string): AgentTeam[] {
  return teams.filter((team) => !team.deletedAt && team.projectId === projectId && Boolean(team.workflowSteps?.length));
}


/** Definitions grouped under their owning Team, including legacy saved Teams. */
export function projectWorkflows(teams: readonly AgentTeam[], projectId: string): TeamWorkflow[] {
  return teams.filter(team => !team.deletedAt).flatMap(team => team.workflows ?? (
    team.projectId && team.workflowSteps ? [{
      id: team.id, teamId: team.id, projectId: team.projectId, name: team.name,
      workflowSteps: team.workflowSteps, enabled: team.enabled,
      createdAt: team.createdAt, updatedAt: team.updatedAt,
    }] : []
  )).filter(workflow => workflow.projectId === projectId);
}

export function workflowTeams(teams: readonly AgentTeam[], project: ProjectListItem): AgentTeam[] {
  const enabled = new Set(enabledProjectAgentIds(project));
  return teams.filter(team => !team.deletedAt && team.enabled && team.computerId === project.computerId
    && team.memberAgentIds.some(id => enabled.has(id)));
}


/** Projects where `userId` may give `team` a custom Workflow: their own
 *  open Projects on the Team's Computer with at least one enabled Project
 *  Agent from its roster, since every step needs an Agent in both rosters. */
export function workflowProjects(team: AgentTeam, projects: readonly ProjectListItem[], userId: string | undefined): ProjectListItem[] {
  if (!userId) return [];
  return projects
    .filter(project => project.ownerUserId === userId && project.enabled && !project.archivedAt && workflowTeams([team], project).length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function workflowInput(draft: WorkflowTeamDraft, projectId: string, enabled = true): WorkflowMutationInput {
  return { ...workflowDraftFields(draft), projectId, enabled };
}

export function standaloneWorkflowInput(draft: WorkflowTeamDraft, computerId: string, enabled = true): WorkflowMutationInput {
  return { ...workflowDraftFields(draft), projectId: null, computerId, enabled };
}

function workflowDraftFields(draft: WorkflowTeamDraft): Pick<WorkflowMutationInput, "name" | "workflowSteps"> {
  return {
    name: draft.name.trim(),
    workflowSteps: draft.steps.map(step => ({
      id: step.id, name: step.name.trim(), agentId: step.agentId,
      instructions: step.instructions.trim(), acceptanceCriteria: lines(step.acceptanceCriteria),
      requiresApproval: step.requiresApproval,
      ...(step.maxRetries !== undefined ? { maxRetries: step.maxRetries } : {}),
      ...(step.maxContinuations !== undefined ? { maxContinuations: step.maxContinuations } : {}),
      ...(step.continuationMinutes !== undefined ? { continuationMinutes: step.continuationMinutes } : {}),
      ...(step.continuationTokens !== undefined ? { continuationTokens: step.continuationTokens } : {}),
      ...(step.repeatOnChanges ? { repeatOnChanges: step.repeatOnChanges } : {}),
      ...(step.parallelWithPrevious ? { parallelWithPrevious: true } : {}),
      ...(step.executionMode ? { executionMode: step.executionMode } : {}),
      ...(step.verificationCheck ? { verificationCheck: { commit: step.verificationCheck.commit.trim(), path: step.verificationCheck.path.trim() } } : {}),
      ...(lines(step.expectedOutputs ?? "").length ? { expectedOutputs: lines(step.expectedOutputs ?? "") } : {}),
    })),
  };
}

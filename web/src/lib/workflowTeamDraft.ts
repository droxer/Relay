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
  repeatOnChanges?: WorkflowStep["repeatOnChanges"];
  expectedOutputs?: string;
  parallelWithPrevious?: boolean;
};

export type WorkflowTeamDraft = {
  name: string;
  steps: WorkflowStepDraft[];
};

export type WorkflowStepField = "name" | "agentId" | "instructions" | "acceptanceCriteria" | "expectedOutputs";
export type WorkflowFieldError = "required" | "too_long" | "too_many" | "not_member";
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
  };
}

export function draftFromTeam(team: Pick<AgentTeam, "name" | "workflowSteps">): WorkflowTeamDraft {
  const parallel = team.workflowSteps?.some(step => step.parallelWithPrevious);
  return {
    name: team.name,
    steps: (team.workflowSteps ?? []).map((step) => ({
      id: step.id,
      name: step.name,
      agentId: step.agentId,
      instructions: step.instructions,
      acceptanceCriteria: step.acceptanceCriteria.join("\n"),
      requiresApproval: step.requiresApproval,
      ...(step.repeatOnChanges ? { repeatOnChanges: step.repeatOnChanges } : {}),
      ...(step.parallelWithPrevious ? { parallelWithPrevious: true } : {}),
      ...(parallel && step.expectedOutputs ? { expectedOutputs: step.expectedOutputs.join("\n") } : {}),
    })),
  };
}

export function moveWorkflowStep(steps: readonly WorkflowStepDraft[], from: number, to: number): WorkflowStepDraft[] {
  if (from === to || from < 0 || to < 0 || from >= steps.length || to >= steps.length) return [...steps];
  const next = [...steps];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return steps.some(step => step.parallelWithPrevious) ? setWorkflowParallel(next, true) : next;
}

export function setWorkflowParallel(steps: readonly WorkflowStepDraft[], enabled: boolean): WorkflowStepDraft[] {
  return steps.map(({ parallelWithPrevious: _parallel, ...step }, index) => ({
    ...step,
    ...(enabled && index === Math.min(1, steps.length - 1) ? { parallelWithPrevious: true } : {}),
  }));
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
export function enabledProjectAgentIds(project: Pick<ProjectListItem, "members">): string[] {
  return project.members.filter((member) => member.enabled).map((member) => member.agentId);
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
  const parallel = draft.steps.some(step => step.parallelWithPrevious);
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
    if (!criteria.length) field.acceptanceCriteria = "required";
    else if (criteria.length > WORKFLOW_LIMITS.lines) field.acceptanceCriteria = "too_many";
    else if (criteria.some((entry) => entry.length > WORKFLOW_LIMITS.line)) field.acceptanceCriteria = "too_long";
    const outputs = lines(step.expectedOutputs ?? "");
    if (parallel && index < 3 && !outputs.length) field.expectedOutputs = "required";
    else if (outputs.length > WORKFLOW_LIMITS.lines) field.expectedOutputs = "too_many";
    else if (outputs.some(entry => entry.length > WORKFLOW_LIMITS.line)) field.expectedOutputs = "too_long";
    if (Object.keys(field).length) errors.fields[step.id] = field;
    if (step.repeatOnChanges) {
      const { fromStepId, maxIterations } = step.repeatOnChanges;
      if (hasRepeat || !previous.has(fromStepId) || !Number.isInteger(maxIterations)
        || maxIterations < 2 || maxIterations > WORKFLOW_LIMITS.iterations) errors.repeat = true;
      hasRepeat = true;
    }
    previous.add(step.id);
  }
  if (parallel && (draft.steps.length !== 4 || hasRepeat
    || draft.steps[0]?.agentId === draft.steps[1]?.agentId
    || draft.steps[2]?.agentId === draft.steps[3]?.agentId)) errors.parallel = true;
  return errors;
}

export function workflowDraftValid(errors: WorkflowDraftErrors): boolean {
  return !errors.name && !errors.steps && !errors.repeat && !errors.parallel && Object.keys(errors.fields).length === 0;
}

/** The Team write body. A workflow Team never sends the legacy collaboration
 *  style or human approval: the backend refuses both
 *  (`team_workflow_legacy_policy_conflict`). Members are the steps' Agents;
 *  the Project lead leads when it owns a step, else the first step's Agent. */
export function workflowTeamInput(
  draft: WorkflowTeamDraft,
  project: Pick<ProjectListItem, "id" | "computerId" | "leadAgentId">,
  enabled = true,
): TeamMutationInput {
  const memberAgentIds = [...new Set(draft.steps.map((step) => step.agentId))];
  const leadAgentId = project.leadAgentId && memberAgentIds.includes(project.leadAgentId)
    ? project.leadAgentId
    : memberAgentIds[0] ?? "";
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
  const byId = Object.fromEntries(next.workflowSteps.flatMap(({ id, repeatOnChanges, parallelWithPrevious, expectedOutputs, ...fields }) => {
    const original = originals.get(id);
    const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => {
      const before = original?.[key as keyof typeof fields];
      return Array.isArray(value) ? JSON.stringify(value) !== JSON.stringify(before) : value !== before;
    }));
    const before = original?.repeatOnChanges;
    const repeatChanged = repeatOnChanges?.fromStepId !== before?.fromStepId
      || repeatOnChanges?.maxIterations !== before?.maxIterations;
    const parallelChanged = Boolean(parallelWithPrevious) !== Boolean(original?.parallelWithPrevious);
    const outputsChanged = JSON.stringify(expectedOutputs) !== JSON.stringify(original?.expectedOutputs);
    return Object.keys(patch).length || repeatChanged || parallelChanged || outputsChanged
      ? [[id, { ...patch, ...(repeatChanged ? { repeatOnChanges: repeatOnChanges ?? null } : {}),
        ...(parallelChanged ? { parallelWithPrevious: parallelWithPrevious ?? false } : {}),
        ...(outputsChanged ? { expectedOutputs: expectedOutputs ?? null } : {}) }]]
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
      ...(step.repeatOnChanges ? { repeatOnChanges: step.repeatOnChanges } : {}),
      ...(step.parallelWithPrevious ? { parallelWithPrevious: true } : {}),
      ...(lines(step.expectedOutputs ?? "").length ? { expectedOutputs: lines(step.expectedOutputs ?? "") } : {}),
    })),
  };
}

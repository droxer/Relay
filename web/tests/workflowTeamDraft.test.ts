import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addParallelStepToStage,
  buildWorkflowStarter,
  draftFromTeam,
  editableWorkflowSteps,
  emptyWorkflowStep,
  moveWorkflowStep,
  newWorkflowStepId,
  projectWorkflowTeams,
  removeWorkflowStep,
  workflowContinuationLimit,
  workflowStepGroups,
  workflowStepStages,
  workflowDraftUpdate,
  validateWorkflowDraft,
  workflowDraftChanged,
  workflowDraftValid,
  workflowProjects,
  workflowTeamInput,
  type WorkflowStepDraft,
  type WorkflowTeamDraft,
} from "../src/lib/workflowTeamDraft.js";
import type { AgentTeam, ProjectRecord } from "../src/types.js";

const project = { id: "project-1", computerId: "computer-1", leadAgentId: "lead" };

function step(id: string, agentId: string, patch: Partial<WorkflowStepDraft> = {}): WorkflowStepDraft {
  return {
    id, name: id, agentId, instructions: `do ${id}`,
    acceptanceCriteria: `${id} ok`,
    requiresApproval: false, ...patch,
  };
}

const draft: WorkflowTeamDraft = {
  name: " Ship it ",
  steps: [
    step("design", "designer"),
    step("build", "builder"),
    step("verify", "designer"),
    step("deploy", "lead", { requiresApproval: true }),
  ],
};

describe("workflowTeamInput", () => {
  it("sends saved order, repeated assignees, and no legacy policy fields", () => {
    const input = workflowTeamInput(draft, project);
    assert.deepEqual(input.workflowSteps?.map((item) => [item.id, item.agentId]), [
      ["design", "designer"], ["build", "builder"], ["verify", "designer"], ["deploy", "lead"],
    ]);
    assert.deepEqual(input.memberAgentIds, ["designer", "builder", "lead"]);
    assert.equal(input.leadAgentId, "designer");
    assert.equal(input.projectId, "project-1");
    assert.equal(input.computerId, "computer-1");
    assert.equal(input.name, "Ship it");
    assert.equal("collaborationStyle" in input, false);
    assert.equal("humanApproval" in input, false);
    assert.equal(input.workflowSteps?.[3].requiresApproval, true);
    assert.ok(input.workflowSteps?.every((step) => !("expectedOutputs" in step)));
  });

  it("splits criteria by line and drops blanks", () => {
    const input = workflowTeamInput({
      name: "x",
      steps: [step("a", "lead", { acceptanceCriteria: " one \n\n two " })],
    }, project);
    assert.deepEqual(input.workflowSteps?.[0].acceptanceCriteria, ["one", "two"]);
  });

  it("leads with the first step's agent", () => {
    const input = workflowTeamInput({ name: "x", steps: [step("a", "builder")] }, project);
    assert.equal(input.leadAgentId, "builder");
  });
});

describe("workflow draft editing", () => {
  it("creates untyped steps with approval off and preserves explicit approval", () => {
    const fresh = emptyWorkflowStep([]);
    assert.equal(fresh.requiresApproval, false);
    assert.equal("kind" in fresh, false);
    const input = workflowTeamInput(draft, project);
    assert.ok(input.workflowSteps?.every((step) => !("kind" in step)));
    assert.equal(input.workflowSteps?.[3].requiresApproval, true);
  });

  it("allocates step ids that do not collide with existing ones", () => {
    const tokens = ["a", "b"];
    assert.equal(newWorkflowStepId([{ id: "step-a" }], () => tokens.shift()!), "step-b");
    assert.match(emptyWorkflowStep([]).id, /^step-[a-z0-9]+$/);
  });

  it("moves steps without losing ids, and ignores out-of-range moves", () => {
    const moved = moveWorkflowStep(draft.steps, 3, 0);
    assert.deepEqual(moved.map((item) => item.id), ["deploy", "design", "build", "verify"]);
    assert.deepEqual(moveWorkflowStep(draft.steps, 0, -1).map((item) => item.id), draft.steps.map((item) => item.id));
  });

  it("keeps saved outputs and approval gates when loading legacy deployment steps", () => {
    const team = { name: "Ship it", workflowSteps: workflowTeamInput(draft, project).workflowSteps!.map((step) => ({
      ...step, kind: "deployment" as const, expectedOutputs: ["Legacy deliverable"],
    })) } as AgentTeam;
    const loaded = draftFromTeam(team);
    assert.ok(loaded.steps.every((step) => !("kind" in step)));
    assert.ok(loaded.steps.every((step) => step.expectedOutputs === "Legacy deliverable"));
    assert.equal(loaded.steps[3].requiresApproval, true);
    assert.equal(loaded.steps[0].requiresApproval, false);
  });

  it("round-trips a saved team and only reports real changes", () => {
    const team = { name: "Ship it", workflowSteps: workflowTeamInput(draft, project).workflowSteps } as AgentTeam;
    const saved = draftFromTeam(team);
    assert.ok(saved.steps.every((step) => !("kind" in step)));
    assert.equal(workflowDraftChanged(saved, saved), false);
    assert.equal(workflowDraftChanged({ ...saved, name: "Ship it " }, saved), false);
    assert.equal(workflowDraftChanged({ ...saved, steps: moveWorkflowStep(saved.steps, 0, 1) }, saved), true);
  });
});

describe("validateWorkflowDraft", () => {
  it("accepts a complete draft of project agents", () => {
    assert.ok(workflowDraftValid(validateWorkflowDraft(draft, ["designer", "builder", "lead"])));
  });

  it("names each missing required field and non-member agent per step, allowing optional acceptance criteria", () => {
    const errors = validateWorkflowDraft({
      name: " ",
      steps: [step("a", "stranger", { name: "", instructions: " ", acceptanceCriteria: "\n" })],
    }, ["lead"]);
    assert.equal(errors.name, "required");
    assert.deepEqual(errors.fields.a, {
      name: "required", agentId: "not_member", instructions: "required",
    });
    assert.equal(workflowDraftValid(errors), false);
    const minimal = validateWorkflowDraft({
      name: "Quick",
      steps: [step("a", "lead", { acceptanceCriteria: "" })],
    }, ["lead"]);
    assert.equal(workflowDraftValid(minimal), true);
  });

  it("requires at least one step", () => {
    assert.equal(validateWorkflowDraft({ name: "x", steps: [] }, []).steps, "required");
  });
});

describe("projectWorkflowTeams", () => {
  it("lists only this project's live workflow teams", () => {
    const teams = [
      { id: "1", projectId: "project-1", workflowSteps: [{}] },
      { id: "2", projectId: "project-2", workflowSteps: [{}] },
      { id: "3" },
      { id: "4", projectId: "project-1", workflowSteps: [{}], deletedAt: "x" },
    ] as AgentTeam[];
    assert.deepEqual(projectWorkflowTeams(teams, "project-1").map((team) => team.id), ["1"]);
  });
});

describe("workflowProjects", () => {
  const team = { id: "t", computerId: "computer-1", enabled: true, memberAgentIds: ["lead", "dev"] } as AgentTeam;
  const projectOf = (id: string, patch: Partial<ProjectRecord> = {}) => ({
    id, name: id, ownerUserId: "alice", computerId: "computer-1", enabled: true,
    members: [{ agentId: "dev", role: "implementer", responsibilities: "", enabled: true }], ...patch,
  }) as ProjectRecord;

  it("offers only the owner's Projects that can hold a step of this Team", () => {
    const projects = [
      projectOf("b-own"),
      projectOf("a-own"),
      projectOf("other-owner", { ownerUserId: "bob" }),
      projectOf("other-computer", { computerId: "computer-2" }),
      projectOf("no-shared-agent", { members: [{ agentId: "x", role: "implementer", responsibilities: "", enabled: true }] }),
      projectOf("member-disabled", { members: [{ agentId: "dev", role: "implementer", responsibilities: "", enabled: false }] }),
    ];
    assert.deepEqual(workflowProjects(team, projects, "alice").map(project => project.id), ["a-own", "b-own"]);
  });

  it("offers nothing to a disabled Team or a signed-out reader", () => {
    assert.deepEqual(workflowProjects({ ...team, enabled: false }, [projectOf("p")], "alice"), []);
    assert.deepEqual(workflowProjects(team, [projectOf("p")], undefined), []);
  });
});

it("validates parallel groups anywhere and patches removed execution modes", () => {
  const [prepare, ...rest] = draft.steps;
  const steps = [prepare,
    ...rest.map((entry, index): WorkflowStepDraft => ({
      ...entry, expectedOutputs: "Evidence\nSummary", executionMode: index ? "parallel" : undefined,
    })),
    step("combine", "designer"),
    step("review", "builder", { executionMode: "review" }),
  ];
  const parallel = { ...draft, steps };
  const roster = ["designer", "builder", "lead"];
  assert.equal(workflowDraftValid(validateWorkflowDraft(parallel, roster)), true);
  const saved = workflowTeamInput(parallel, project).workflowSteps!;
  assert.deepEqual([...workflowStepGroups(steps).keys()], rest.map(item => item.id));
  assert.deepEqual(saved[1].expectedOutputs, ["Evidence", "Summary"]);
  const serial = { ...parallel, steps: steps.map(item => ({ ...item, executionMode: undefined })) };
  assert.equal(workflowDraftUpdate(serial, parallel).workflowStepChanges?.byId?.review?.executionMode, null);
  const withoutOutputs = { ...parallel, steps: steps.map((item, index) => index === 1 ? { ...item, expectedOutputs: "" } : item) };
  assert.equal(workflowDraftValid(validateWorkflowDraft(withoutOutputs, roster)), true);
});

it("adds parallel steps inside a stage and preserves stage boundaries when removing a stage lead", () => {
  const base = [step("a", "designer"), step("b", "builder")];
  const { steps: withParallel, step: added } = addParallelStepToStage(base, 1, "lead");
  assert.equal(added.executionMode, "parallel");
  assert.deepEqual(workflowStepStages(withParallel).map(stage => stage.map(item => item.id)), [
    ["a"], ["b", added.id],
  ]);
  const afterRemoveLead = removeWorkflowStep(withParallel, "b");
  assert.deepEqual(workflowStepStages(afterRemoveLead).map(stage => stage.map(item => item.id)), [
    ["a"], [added.id],
  ]);
  assert.equal(afterRemoveLead[1].executionMode, undefined);
});

it("builds valid starter templates for single, review loop, and parallel workflows", () => {
  const copy = {
    buildName: "Build", buildInstructions: "Implement",
    reviewName: "Review", reviewInstructions: "Check",
    branchAName: "A", branchAInstructions: "Do A",
    branchBName: "B", branchBInstructions: "Do B",
    combineName: "Combine", combineInstructions: "Merge",
  };
  const loopSteps = buildWorkflowStarter("build_review", ["designer", "builder"], copy);
  assert.equal(loopSteps.length, 2);
  assert.equal(loopSteps[1].repeatOnChanges?.fromStepId, loopSteps[0].id);
  assert.equal(workflowDraftValid(validateWorkflowDraft({ name: "Loop", steps: loopSteps }, ["designer", "builder"])), true);

  const parallelSteps = buildWorkflowStarter("parallel_review", ["designer", "builder"], copy);
  assert.deepEqual(workflowStepStages(parallelSteps).map(stage => stage.length), [2, 1, 1]);
  assert.equal(parallelSteps[3].executionMode, "review");
  assert.equal(workflowDraftValid(validateWorkflowDraft({ name: "Parallel", steps: parallelSteps }, ["designer", "builder"])), true);
});

it("edits the original parallel Workflow without losing its independent review", () => {
  const original = { ...draft, steps: draft.steps.map((item, index) => ({ ...item, parallelWithPrevious: index === 1 })) };
  const steps = editableWorkflowSteps(original.steps);
  assert.deepEqual(steps.map(item => item.executionMode), [undefined, "parallel", undefined, "review"]);
  assert.deepEqual(workflowDraftUpdate({ ...original, steps }, original).workflowStepChanges?.byId?.build, {
    parallelWithPrevious: false, executionMode: "parallel",
  });
});

it("keeps legacy retries off and sends explicit changes including zero", () => {
  const saved = draftFromTeam({ name: draft.name, workflowSteps: workflowTeamInput(draft, project).workflowSteps });
  assert.equal(saved.steps[0].maxRetries, undefined);
  const changed = { ...saved, steps: saved.steps.map(step => ({ ...step, maxRetries: 2 })) };
  assert.deepEqual(workflowDraftUpdate(changed, saved).workflowStepChanges?.byId?.design, { maxRetries: 2 });
  const disabled = { ...saved, steps: saved.steps.map(step => ({ ...step, maxRetries: 0 })) };
  assert.deepEqual(workflowDraftUpdate(disabled, changed).workflowStepChanges?.byId?.design, { maxRetries: 0 });
  assert.equal(emptyWorkflowStep([]).maxRetries, 1);
});

it("enables continuation on new steps and preserves explicit limits through edits", () => {
  assert.equal(emptyWorkflowStep([]).maxContinuations, 5);
  const saved = draftFromTeam({ name: draft.name, workflowSteps: workflowTeamInput(draft, project).workflowSteps });
  assert.equal(saved.steps[0].maxContinuations, undefined);
  assert.equal(workflowContinuationLimit(saved.steps[0]), 5);
  assert.equal(workflowContinuationLimit({ maxContinuations: 0 }), 0);
  assert.equal(workflowContinuationLimit({ verificationCheck: { commit: "a".repeat(40), path: "check.sh" } }), 0);
  const settings = { maxContinuations: 4, continuationMinutes: 25, continuationTokens: 80000 };
  const changed = { ...saved, steps: saved.steps.map(step => ({ ...step, ...settings })) };
  assert.deepEqual(workflowDraftUpdate(changed, saved).workflowStepChanges?.byId?.design, settings);
  const reset = { ...changed, steps: changed.steps.map(step => ({ ...step, maxContinuations: 0, continuationTokens: 0 })) };
  assert.deepEqual(workflowDraftUpdate(reset, changed).workflowStepChanges?.byId?.design, { maxContinuations: 0, continuationTokens: 0 });
});

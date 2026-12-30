import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentRun, WorkflowAttemptResult, WorkflowRun } from "relay-core";

import { adoptedNextStepTask, nextStepTaskInput, sanitizeNextSteps, threadNextSteps } from "../src/lib/nextSteps.ts";
import { applySessionEvent } from "../src/lib/sessionEvents.ts";
import { deriveRunFollowUp, deriveWorkflowAttemptFollowUp, type RunFollowUpContext } from "../src/lib/stepFollowUp.ts";
import type { RelaySession, RelayTaskListItem } from "../src/types.ts";

type RelayEvent = RelaySession["events"][number];

function session(partial: Partial<RelaySession> = {}): RelaySession {
  return {
    id: "ses_1",
    workspacePath: "/workspace",
    taskGoal: "Tidy the parser",
    participants: ["human", "codex"],
    status: "completed",
    phase: "completed",
    createdAt: "2026-10-25T00:00:00.000Z",
    updatedAt: "2026-10-25T00:00:00.000Z",
    agentRuns: [],
    artifacts: [],
    decisions: [],
    events: [],
    nextSteps: ["Add tests for the parser"],
    ...partial,
  } as RelaySession;
}

function baseContext(overrides: Partial<RunFollowUpContext> = {}): RunFollowUpContext {
  return {
    running: false,
    readOnly: false,
    waiting: null,
    followUpWait: false,
    awaitingDecision: false,
    hasOpenPermissions: false,
    taskContextPending: false,
    ...overrides,
  };
}

function makeRun(partial: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run_1",
    agent: "codex",
    status: "completed",
    startedAt: "2026-10-25T00:00:00.000Z",
    completedAt: "2026-10-25T00:01:00.000Z",
    exitCode: 0,
    artifactIds: [],
    ...partial,
  };
}

describe("threadNextSteps", () => {
  it("offers a finished turn's suggestions while the thread is free", () => {
    assert.deepEqual(threadNextSteps(session(), { busy: false }), ["Add tests for the parser"]);
  });

  it("offers nothing while anything else claims the thread", () => {
    assert.deepEqual(threadNextSteps(session(), { busy: true }), []);
    assert.deepEqual(threadNextSteps(session({ status: "running" }), { busy: false }), []);
    assert.deepEqual(threadNextSteps(undefined, { busy: false }), []);
  });

  it("offers nothing once a message is already waiting to start", () => {
    const sent = { id: "e1", type: "user.message", sessionId: "ses_1", timestamp: "t", text: "Ship it" } as RelayEvent;
    assert.deepEqual(threadNextSteps(session({ events: [sent] }), { busy: false }), []);
  });

  it("bounds agent-written text rather than trusting it", () => {
    const steps = ["  Add   tests ", "Add tests", "x".repeat(400), "Ship it", "Fourth"];
    assert.deepEqual(threadNextSteps(session({ nextSteps: steps }), { busy: false }), ["Add tests", "x".repeat(160), "Ship it"]);
    assert.deepEqual(sanitizeNextSteps(steps), ["Add tests", "x".repeat(160), "Ship it"]);
  });
});

describe("next steps in the session reducer", () => {
  it("are set by a completion and retired by the next run", () => {
    const completed = applySessionEvent(session({ nextSteps: undefined, status: "running" }), {
      id: "e1", type: "session.completed", sessionId: "ses_1", timestamp: "t1", outcome: "ok", nextSteps: ["Ship it"],
    } as RelayEvent);
    assert.deepEqual(completed.nextSteps, ["Ship it"]);
    const started = applySessionEvent(completed, {
      id: "e2", type: "agent.started", sessionId: "ses_1", timestamp: "t2", runId: "run_2", agent: "codex",
    } as RelayEvent);
    assert.equal(started.nextSteps, undefined);
  });

  it("retains bounded per-run nextSteps on agent.completed without mutating prior snapshots", () => {
    const started = applySessionEvent(session({ nextSteps: undefined, status: "running", agentRuns: [] }), {
      id: "e1", type: "agent.started", sessionId: "ses_1", timestamp: "t1", runId: "run_1", agent: "codex",
    } as RelayEvent);
    const snapshotBefore = structuredClone(started);
    const rawSteps = ["  Add   tests ", "Add tests", "y".repeat(200), "Ship it", "Extra"];
    const completed = applySessionEvent(started, {
      id: "e2",
      type: "agent.completed",
      sessionId: "ses_1",
      timestamp: "t2",
      runId: "run_1",
      agent: "codex",
      status: "failed",
      exitCode: 1,
      nextSteps: rawSteps,
    } as RelayEvent);

    assert.deepEqual(started, snapshotBefore);
    assert.deepEqual(completed.agentRuns[0]?.nextSteps, ["Add tests", "y".repeat(160), "Ship it"]);
    rawSteps[0] = "Mutated";
    assert.equal(completed.agentRuns[0]?.nextSteps?.[0], "Add tests");

    const nextStarted = applySessionEvent(completed, {
      id: "e3", type: "agent.started", sessionId: "ses_1", timestamp: "t3", runId: "run_2", agent: "codex",
    } as RelayEvent);
    assert.deepEqual(nextStarted.agentRuns[0]?.nextSteps, ["Add tests", "y".repeat(160), "Ship it"]);
    assert.equal(nextStarted.agentRuns[1]?.nextSteps, undefined);
  });

  it("keeps legacy agent.completed events without nextSteps compatible", () => {
    const started = applySessionEvent(session({ nextSteps: undefined, status: "running", agentRuns: [] }), {
      id: "e1", type: "agent.started", sessionId: "ses_1", timestamp: "t1", runId: "run_legacy", agent: "codex",
    } as RelayEvent);
    const completed = applySessionEvent(started, {
      id: "e2", type: "agent.completed", sessionId: "ses_1", timestamp: "t2", runId: "run_legacy", agent: "codex", status: "completed", exitCode: 0,
    } as RelayEvent);
    assert.equal(completed.agentRuns[0]?.nextSteps, undefined);
  });
});

describe("deriveRunFollowUp", () => {
  it("retires suggestions when a new round starts before any new agent run", () => {
    const run = makeRun({ nextSteps: ["Inspect output"] });
    const s = session({ agentRuns: [run], events: [
      { id: "e1", type: "agent.completed", runId: run.id, timestamp: run.completedAt } as RelayEvent,
      { id: "e2", type: "collaboration.round.started", timestamp: "2026-10-25T00:02:00Z" } as RelayEvent,
    ] });
    assert.equal(deriveRunFollowUp(s, run, baseContext())?.interactive, false);
  });

  it("retires suggestions when compact history omits the completion event", () => {
    const run = makeRun({ nextSteps: ["Inspect output"] });
    const s = session({ agentRuns: [run], events: [
      { id: "e1", type: "user.message", timestamp: "2026-10-25T00:02:00Z", text: "New request" } as RelayEvent,
      { id: "e2", type: "session.status", timestamp: "2026-10-25T00:03:00Z", status: "failed", phase: "failed" } as RelayEvent,
    ] });
    assert.equal(deriveRunFollowUp(s, run, baseContext())?.interactive, false);
  });

  it("makes the latest completed step interactive and older steps read-only after a successor starts", () => {
    const first = makeRun({ id: "run_1", nextSteps: ["Check parser edge cases"] });
    const second = makeRun({ id: "run_2", nextSteps: ["Ship release"] });
    const s = session({ agentRuns: [first, second], nextSteps: undefined });

    const historical = deriveRunFollowUp(s, first, baseContext());
    assert.deepEqual(historical, {
      suggestions: ["Check parser edge cases"],
      interactive: false,
      statusKey: "step_followup.advanced",
      tone: "neutral",
    });

    const current = deriveRunFollowUp(s, second, baseContext());
    assert.deepEqual(current, {
      suggestions: ["Ship release"],
      interactive: true,
      statusKey: null,
      tone: "neutral",
    });
  });

  it("renders suggestions read-only once a newer user message arrives", () => {
    const run = makeRun({ id: "run_1", nextSteps: ["Run benchmarks"] });
    const s = session({
      agentRuns: [run],
      nextSteps: undefined,
      events: [
        { id: "e1", type: "agent.completed", sessionId: "ses_1", timestamp: "t1", runId: "run_1", agent: "codex", status: "completed", exitCode: 0 } as RelayEvent,
        { id: "e2", type: "user.message", sessionId: "ses_1", timestamp: "t2", text: "Actually do X" } as RelayEvent,
      ],
    });
    const followUp = deriveRunFollowUp(s, run, baseContext());
    assert.equal(followUp?.interactive, false);
    assert.equal(followUp?.statusKey, "step_followup.superseded");
  });

  it("covers failed and blocked steps both with and without agent suggestions", () => {
    const failedWith = makeRun({ id: "run_1", status: "failed", exitCode: 1, nextSteps: ["Inspect failing test"] });
    const failedWithout = makeRun({ id: "run_1", status: "failed", exitCode: 1 });
    const blockedWithout = makeRun({ id: "run_1", workResult: { status: "blocked", evidence: [] } });

    assert.deepEqual(
      deriveRunFollowUp(session({ status: "failed", agentRuns: [failedWith], nextSteps: undefined }), failedWith, baseContext()),
      { suggestions: ["Inspect failing test"], interactive: true, statusKey: "step_followup.failed_with_suggestions", tone: "error" },
    );
    assert.deepEqual(
      deriveRunFollowUp(session({ status: "failed", agentRuns: [failedWithout], nextSteps: undefined }), failedWithout, baseContext()),
      { suggestions: [], interactive: false, statusKey: "step_followup.failed", tone: "error" },
    );
    assert.deepEqual(
      deriveRunFollowUp(session({ agentRuns: [blockedWithout], workOutcome: "blocked", nextSteps: undefined }), blockedWithout, baseContext({
        waiting: { kind: "check", text: "Missing evidence", options: [], notes: [] },
        followUpWait: true,
      })),
      { suggestions: [], interactive: false, statusKey: "step_followup.blocked", tone: "warning" },
    );
  });

  it("offers suggestions without reopening a resolved wait", () => {
    const run = makeRun({ workResult: { status: "blocked", evidence: [] }, nextSteps: ["Add benchmarks"] });
    const s = session({ agentRuns: [run], workOutcome: "blocked" });
    assert.deepEqual(deriveRunFollowUp(s, run, baseContext({ taskStatus: "done" })), {
      suggestions: ["Add benchmarks"], interactive: true, statusKey: null, tone: "neutral",
    });
    const pending = deriveRunFollowUp(s, run, baseContext({
      taskStatus: "waiting_for_human",
      waiting: { kind: "budget", text: "Round limit reached", options: [], notes: [] },
      followUpWait: true,
    }));
    assert.equal(pending?.statusKey, "step_followup.blocked_with_suggestions");
  });

  it("keeps suggestions read-only while auto-advancing or behind question/approval/workflow fences", () => {
    const run = makeRun({ id: "run_1", nextSteps: ["Review plan"] });
    const s = session({ agentRuns: [run], nextSteps: undefined });

    const autoAdvancing = deriveRunFollowUp(s, run, baseContext({ running: true }));
    assert.equal(autoAdvancing?.interactive, false);
    assert.equal(autoAdvancing?.statusKey, "step_followup.advancing");

    const questionWait = deriveRunFollowUp(s, run, baseContext({
      waiting: { kind: "question", text: "Which region?", options: ["eu", "us"], notes: [] },
    }));
    assert.equal(questionWait?.interactive, false);
    assert.equal(questionWait?.statusKey, "step_followup.waiting_question");

    const workflowApproval = deriveRunFollowUp(s, run, baseContext({
      workflowRun: { workflowRunId: "wf_1", status: "awaiting_approval", assignments: [], currentIndex: 0, revision: 1, gateDecisions: [], startedAt: "t0", teamSnapshot: { id: "team_1" } } as WorkflowRun,
    }));
    assert.equal(workflowApproval?.interactive, false);
    assert.equal(workflowApproval?.statusKey, "step_followup.waiting_approval");
  });
});

describe("deriveWorkflowAttemptFollowUp", () => {
  const attempt = (partial: Partial<WorkflowAttemptResult> = {}): WorkflowAttemptResult => ({
    workflowStepId: "step_1",
    workflowAttempt: 1,
    assignmentId: "asg_1",
    runId: "run_1",
    commandId: "cmd_1",
    timestamp: "2026-10-25T00:01:00.000Z",
    status: "succeeded",
    outputs: {},
    ...partial,
  });

  const wfRun = (partial: Partial<WorkflowRun> = {}): WorkflowRun => ({
    workflowRunId: "wf_1",
    teamSnapshot: { id: "team_1" },
    assignments: [
      { workflowRunId: "wf_1", workflowStepId: "step_1", workflowAttempt: 1, assignmentId: "asg_1", workItemId: "wi_1", workOwnerAgentId: "a1", workObjective: "Build", awaitApproval: false, expectedOutputs: [], acceptanceCriteria: [] },
      { workflowRunId: "wf_1", workflowStepId: "step_2", workflowAttempt: 1, assignmentId: "asg_2", workItemId: "wi_2", workOwnerAgentId: "a2", workObjective: "Verify", awaitApproval: false, expectedOutputs: [], acceptanceCriteria: [] },
    ],
    currentIndex: 1,
    revision: 1,
    status: "ready",
    gateDecisions: [],
    attemptResults: [],
    startedAt: "2026-10-25T00:00:00.000Z",
    ...partial,
  });

  it("omits the entire follow-up for intermediate steps in the transcript and ledger", () => {
    const a1 = attempt({ nextSteps: ["Check build logs"] });
    const a2 = attempt({ workflowStepId: "step_2", assignmentId: "asg_2", runId: "run_2", nextSteps: ["Prepare release notes"] });
    const first = makeRun({ nextSteps: a1.nextSteps });
    const last = makeRun({ id: "run_2" });
    const runningWf = wfRun({ attemptResults: [a1] });
    const pending = session({ agentRuns: [first], workflowRuns: [runningWf] });
    assert.equal(deriveWorkflowAttemptFollowUp(runningWf, a1, { canSend: true }), null);
    assert.equal(deriveRunFollowUp(pending, first, baseContext({ workflowRun: runningWf })), null);
    assert.deepEqual(threadNextSteps(pending, { busy: false }), []);

    const completedWf = wfRun({ status: "completed", attemptResults: [a1, a2] });
    const done = session({ agentRuns: [first, last], workflowRuns: [completedWf] });
    const context = baseContext({ workflowRun: completedWf });
    assert.equal(deriveWorkflowAttemptFollowUp(completedWf, a1, { canSend: true }), null);
    assert.equal(deriveRunFollowUp(done, first, context), null);
    assert.deepEqual(deriveRunFollowUp(done, last, context)?.suggestions, a2.nextSteps);
    assert.deepEqual(deriveWorkflowAttemptFollowUp(completedWf, a2, { canSend: true }), {
      suggestions: ["Prepare release notes"],
      interactive: true,
      statusKey: null,
      tone: "neutral",
    });
  });

  it("recognizes an intermediate assignment before the ledger refresh and after a retry", () => {
    const first = makeRun({ assignmentId: "asg_1" });
    const beforeRefresh = wfRun({ currentIndex: 0 });
    assert.equal(deriveRunFollowUp(session({ agentRuns: [first] }), first, baseContext({ workflowRun: beforeRefresh })), null);

    const blocked = attempt({ status: "blocked", nextSteps: ["Inspect build"] });
    const old = wfRun({ status: "completed", attemptResults: [blocked] });
    old.assignments[0] = { ...old.assignments[0], assignmentId: "retry", workflowAttempt: 2 };
    const latest = wfRun({ workflowRunId: "wf_2", status: "completed", assignments: [] });
    const ordinary = makeRun({ id: "chat", nextSteps: ["Continue chat"] });
    const s = session({ agentRuns: [first, ordinary], workflowRuns: [old, latest] });
    const context = baseContext({ workflowRun: latest });
    assert.equal(deriveRunFollowUp(s, first, context), null);
    assert.equal(deriveWorkflowAttemptFollowUp(old, blocked), null);
    assert.equal(deriveRunFollowUp(s, ordinary, context)?.interactive, true);
  });

  it("retains suggestions on parallel steps in the final stage regardless of finish order", () => {
    const result = attempt({ nextSteps: ["Inspect output"] });
    const workflow = wfRun({ status: "completed", attemptResults: [result] });
    workflow.assignments = workflow.assignments.map(item => ({ ...item, workflowStageId: "step_1" }));
    assert.deepEqual(deriveWorkflowAttemptFollowUp(workflow, result)?.suggestions, result.nextSteps);
  });

  it("reports truthful status for blocked and question final attempts without bypassing gates", () => {
    const blocked = attempt({ status: "blocked", reason: "workflow_execution_failed", nextSteps: ["Fix flaky test"] });
    const blockedWf = wfRun({ assignments: wfRun().assignments.slice(0, 1), status: "blocked", currentIndex: 0, attemptResults: [blocked] });
    assert.deepEqual(deriveWorkflowAttemptFollowUp(blockedWf, blocked, { canSend: true }), {
      suggestions: ["Fix flaky test"],
      interactive: false,
      statusKey: "step_followup.workflow_blocked",
      tone: "error",
    });

    const question = attempt({ status: "question", question: "Which region?", options: ["eu", "us"] });
    const questionWf = wfRun({ assignments: wfRun().assignments.slice(0, 1), status: "awaiting_input", currentIndex: 0, attemptResults: [question] });
    assert.deepEqual(deriveWorkflowAttemptFollowUp(questionWf, question, { canSend: true }), {
      suggestions: [],
      interactive: false,
      statusKey: "step_followup.waiting_question",
      tone: "warning",
    });
  });
});

describe("adopting a next step as a task", () => {
  const task = (partial: Partial<RelayTaskListItem>) => ({ id: "t1", title: "Ship it", isRoutine: false, ...partial }) as RelayTaskListItem;

  it("files a project thread's suggestion in that project, unassigned", () => {
    assert.deepEqual(nextStepTaskInput("Ship it", "proj_1"), { title: "Ship it", projectId: "proj_1" });
  });

  it("files a suggestion outside a project as an issue with no project", () => {
    assert.deepEqual(nextStepTaskInput("Ship it", null), { title: "Ship it" });
  });

  it("finds the task a suggestion already became in the same scope only", () => {
    const inProject = task({ id: "t1", projectId: "proj_1" });
    const intake = task({ id: "t2" });
    assert.equal(adoptedNextStepTask("Ship it", [intake, inProject], "proj_1")?.id, "t1");
    assert.equal(adoptedNextStepTask("Ship it", [inProject, intake], null)?.id, "t2");
    assert.equal(adoptedNextStepTask("Ship it", [inProject], "proj_2"), undefined);
  });

  it("ignores deleted tasks, automations, and other titles", () => {
    const tasks = [
      task({ deletedAt: "2026-11-01T00:00:00.000Z" }),
      task({ id: "t2", isRoutine: true }),
      task({ id: "t3", title: "Ship it later" }),
    ];
    assert.equal(adoptedNextStepTask("Ship it", tasks, null), undefined);
  });
});

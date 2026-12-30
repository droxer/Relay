import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applySessionEvent, shareSessions } from "../src/lib/sessionEvents.js";
import { ProjectMessagesAccumulator } from "../src/lib/projectMessages.js";
import type { TFunction } from "i18next";
import { mergeSessionSnapshotIntoSessions, mergeSessionSummaries } from "../src/lib/sessionPollMerge.js";
import { queuedRun } from "../src/lib/queuedRun.js";
import type { RelaySession } from "../src/types.js";
import { materializeEvents, relayEvent } from "../../packages/relay-core/src/index.js";

function session(partial: Partial<RelaySession> = {}): RelaySession {
  return {
    id: "ses_1",
    workspacePath: "/workspace",
    taskGoal: "fix auth",
    participants: ["human", "codex"],
    status: "running",
    phase: "created",
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    agentRuns: [],
    artifacts: [],
    decisions: [],
    events: [],
    ...partial,
  } as RelaySession;
}

describe("applySessionEvent", () => {
  it("releases rejected deletion intent in the live stream and replay", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Resolve", participants: ["human"] });
    const requested = relayEvent("session.deletion_requested", "work", { requestedBy: "owner" });
    const rejected = relayEvent("session.deletion_rejected", "work", { reason: "thread_required_by_task" });
    const pending = materializeEvents([created, requested]);
    const live = applySessionEvent(pending, rejected);
    assert.equal(pending.deletionRequestedBy, "owner");
    for (const restored of [live, materializeEvents([created, requested, rejected])]) {
      assert.equal(restored.deletionRequestedAt, undefined);
      assert.equal(restored.deletionRequestedBy, undefined);
      assert.equal(restored.status, pending.status);
    }
  });

  it("replays Thread permission changes and keeps a newer mode over a stale response", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Resolve", participants: ["human", "codex"] });
    const yolo = relayEvent("session.permission_mode", "work", { mode: "yolo", actorUserId: "owner" });
    const ask = relayEvent("session.permission_mode", "work", { mode: "ask", actorUserId: "owner" });
    const initial = materializeEvents([created]);
    const enabled = applySessionEvent(initial, yolo);
    const restored = applySessionEvent(enabled, ask);
    assert.equal(initial.permissionMode, undefined);
    assert.equal(enabled.permissionMode, "yolo");
    assert.equal(restored.permissionMode, "ask");
    assert.equal(restored.permissionMode, materializeEvents([created, yolo, ask]).permissionMode);
    assert.equal(mergeSessionSnapshotIntoSessions([restored], enabled, applySessionEvent)[0].permissionMode, "ask");
  });

  it("keeps a newer permission mode while the event stream catches up to the summary", () => {
    const [summary] = mergeSessionSummaries([], [{
      id: "work", workspacePath: "/workspace", taskGoal: "Resolve", status: "running",
      phase: "codex", createdAt: "2026-06-20T00:00:00.000Z", updatedAt: "2026-06-20T00:00:00.000Z",
      permissionMode: "ask", eventCount: 3, runCount: 1, artifactCount: 0,
    }]);
    const earlier = relayEvent("session.permission_mode", "work", { mode: "yolo", actorUserId: "owner" });
    assert.equal(applySessionEvent(summary, earlier).permissionMode, "ask");
  });

  it("preserves unanswered mentions across replay and SSE until the next turn", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Discuss", participants: ["human", "codex"] });
    const discussionEnd = { roundId: "r", reason: "reply_limit" as const, unanswered: ["@Ada Why?"] };
    const completed = relayEvent("session.completed", "work", { outcome: "Limit reached", discussionEnd });
    const live = applySessionEvent(materializeEvents([created]), completed);
    assert.deepEqual(live.discussionEnd, discussionEnd);
    const stopped = { ...discussionEnd, reason: "stopped" as const };
    const cancel = relayEvent("human.decision", "work", {
      decision: { id: "stop", kind: "cancel", createdAt: "now" }, discussionEnd: stopped,
    });
    assert.deepEqual(materializeEvents([created, cancel]).discussionEnd, stopped);
    assert.deepEqual(applySessionEvent(materializeEvents([created]), cancel).discussionEnd, stopped);
    assert.deepEqual(materializeEvents([created, completed]).discussionEnd, discussionEnd);
    for (const event of [
      relayEvent("session.status", "work", { status: "running", phase: "execution" }),
      relayEvent("session.failed", "work", { outcome: "Failed" }),
      relayEvent("session.completed", "work", { outcome: "Legacy" }),
    ]) {
      assert.equal(applySessionEvent(live, event).discussionEnd, undefined);
      assert.equal(materializeEvents([created, completed, event]).discussionEnd, undefined);
    }
  });

  it("keeps work outcome separate from process completion in replay and SSE", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Resolve", participants: ["human", "codex"] });
    const completed = { ...relayEvent("session.completed", "work", { outcome: "Needs a fixture" }), workOutcome: "blocked" as const };
    const replay = materializeEvents([created, completed]);
    const incremental = applySessionEvent(materializeEvents([created]), completed);
    assert.equal(replay.status, "completed");
    assert.equal(Reflect.get(replay, "workOutcome"), "blocked");
    assert.equal(Reflect.get(incremental, "workOutcome"), "blocked");
    const resumed = relayEvent("session.status", "work", { status: "running", phase: "execution" });
    assert.equal(Reflect.get(materializeEvents([created, completed, resumed]), "workOutcome"), undefined);
    assert.equal(Reflect.get(applySessionEvent(incremental, resumed), "workOutcome"), undefined);
    const failed = relayEvent("session.failed", "work", { outcome: "Runtime failed" });
    assert.equal(Reflect.get(materializeEvents([created, completed, failed]), "workOutcome"), "blocked");
    assert.equal(Reflect.get(applySessionEvent(incremental, failed), "workOutcome"), "blocked");
    const legacy = relayEvent("session.completed", "work", { outcome: "Historical run" });
    assert.equal(Reflect.get(materializeEvents([created, completed, legacy]), "workOutcome"), "unverified");
    assert.equal(Reflect.get(applySessionEvent(incremental, legacy), "workOutcome"), "unverified");
    const cancelled = relayEvent("human.decision", "work", { decision: { id: "cancel", kind: "cancel", createdAt: "now" } });
    assert.equal(Reflect.get(materializeEvents([created, completed, cancelled]), "workOutcome"), undefined);
    assert.equal(Reflect.get(applySessionEvent(incremental, cancelled), "workOutcome"), undefined);
  });
  it("keeps work acceptance evidence identical in full replay and SSE", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Deliver", participants: ["human", "codex"] });
    const started = relayEvent("agent.started", "work", { runId: "run", agent: "codex", assignmentId: "assignment" });
    const completed = relayEvent("agent.completed", "work", { runId: "run", agent: "codex", status: "completed", exitCode: 0,
      workResult: { status: "continue", evidence: ["Empty input returns 500"], findings: [{ workItemId: "build", note: "Reject empty input" }] } });
    const replay = materializeEvents([created, started, completed]);
    const incremental = applySessionEvent(materializeEvents([created, started]), completed);
    assert.deepEqual(incremental.agentRuns[0].workResult, replay.agentRuns[0].workResult);
    assert.equal(incremental.agentRuns[0].workResult?.status, "continue");
  });
  it("materializes collaboration round identity and strategy from SSE", () => {
    const updated = applySessionEvent(session(), {
      id: "evt_round",
      type: "collaboration.round.started",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:00:00.500Z",
      manifest: {
        contract: { name: "relay.collaboration.round", version: 2 },
        collaborationId: "col_1",
        roundId: "round_1",
        source: "message",
        purpose: "review",
        strategy: "review",
        address: { kind: "room" },
        assignments: [{
          assignmentId: "assignment_1",
          agentId: "agent_1",
          mode: "review",
          phase: "review",
        }],
        completionPolicy: "synthesize",
        workGraph: {
          contract: { name: "relay.collaboration.work-graph", version: 1 },
          items: [{
            workItemId: "assignment_1",
            assignmentId: "assignment_1",
            ownerAgentId: "agent_1",
            delegationAuthority: "conductor",
            kind: "review",
            objective: "Review the result.",
            dependsOnWorkItemIds: [],
            required: true,
          }],
          completion: { kind: "synthesize", resultOwnerWorkItemId: "assignment_1" },
          delegationPolicy: { authority: "conductor", policy: "sequential-role-delegation-v1" },
        },
      },
    });

    assert.equal(updated.activeCollaborationId, "col_1");
    assert.equal(updated.activeRoundId, "round_1");
    assert.equal(updated.collaborationRevision, 1);
    assert.equal(updated.collaborationRounds[0]?.strategy, "review");
    assert.equal(updated.collaborationRounds[0]?.workGraph?.items[0]?.kind, "review");
  });

  it("preserves runtime affinity from streamed run starts", () => {
    const workspaceIdentity = { kind: "host", workspacePath: "/workspace" };
    const updated = applySessionEvent(session(), {
      id: "evt_started",
      type: "agent.started",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:00:01.000Z",
      runId: "run_1",
      assignmentId: "assignment_1",
      workItemId: "assignment_1",
      delegationAuthority: "conductor",
      dependsOnWorkItemIds: ["work_plan"],
      workKind: "implementation",
      agent: "codex",
      logicalAgentId: "agent_1",
      placementId: "placement_1",
      daemonNodeId: "node_1",
      agentVersion: 3,
      workspaceIdentity,
      role: "implementer",
      brief: "Implement only the migration.",
      coordinator: true,
      synthesizer: true,
      teamSnapshot: {
        teamId: "team_1",
        teamRevision: "2026-06-20T00:00:00.000Z",
        memberAgentIds: ["agent_1", "agent_2"],
        leadAgentId: "agent_1",
      },
      teamPhase: "execution",
    });

    assert.equal(updated.agentRuns[0]?.assignmentId, "assignment_1");
    assert.equal(updated.agentRuns[0]?.workItemId, "assignment_1");
    assert.equal(updated.agentRuns[0]?.delegationAuthority, "conductor");
    assert.deepEqual(updated.agentRuns[0]?.dependsOnWorkItemIds, ["work_plan"]);
    assert.equal(updated.agentRuns[0]?.workKind, "implementation");
    assert.equal(updated.agentRuns[0]?.daemonNodeId, "node_1");
    assert.equal(updated.agentRuns[0]?.placementId, "placement_1");
    assert.equal(updated.agentRuns[0]?.agentVersion, 3);
    assert.deepEqual(updated.agentRuns[0]?.workspaceIdentity, workspaceIdentity);
    assert.equal(updated.agentRuns[0]?.brief, "Implement only the migration.");
    assert.equal(updated.agentRuns[0]?.coordinator, true);
    assert.equal(updated.agentRuns[0]?.synthesizer, true);
    assert.equal(updated.agentRuns[0]?.teamPhase, "execution");
    assert.deepEqual(updated.agentRuns[0]?.teamSnapshot?.memberAgentIds, [
      "agent_1",
      "agent_2",
    ]);
  });

  it("materializes streamed feedback waits before the list poll catches up", () => {
    const updated = applySessionEvent(session(), {
      id: "evt_wait",
      type: "session.status",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:00:05.000Z",
      status: "waiting_for_human",
      phase: "needs_feedback",
      pendingDecision: "feedback",
    });

    assert.equal(updated.status, "waiting_for_human");
    assert.equal(updated.phase, "needs_feedback");
    assert.equal(updated.pendingDecision, "feedback");
    assert.equal(updated.updatedAt, "2026-06-20T00:00:05.000Z");
    assert.deepEqual(updated.events.map((event) => event.id), ["evt_wait"]);
  });

  it("clears stale feedback and final outcome fields on non-terminal status updates", () => {
    const updated = applySessionEvent(session({
      status: "failed",
      phase: "failed",
      pendingDecision: "feedback",
      finalOutcome: "old failure",
    }), {
      id: "evt_running",
      type: "session.status",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:00:06.000Z",
      status: "running",
      phase: "approved",
    });

    assert.equal(updated.status, "running");
    assert.equal(updated.phase, "approved");
    assert.equal("pendingDecision" in updated, false);
    assert.equal("finalOutcome" in updated, false);
  });

  it("materializes streamed run completion and token usage before the list poll catches up", () => {
    const base = session({
      currentAgent: "codex",
      phase: "codex:action",
      agentRuns: [{
        id: "run_1",
        agent: "codex",
        role: "implementer",
        status: "running",
        startedAt: "2026-06-20T00:00:00.000Z",
        artifactIds: [],
      }],
    });

    const updated = applySessionEvent(base, {
      id: "evt_done",
      type: "agent.completed",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:01:00.000Z",
      runId: "run_1",
      agent: "codex",
      status: "completed",
      exitCode: 0,
      tokenUsage: { input: 10, output: 4, cache: 1, total: 15 },
    });

    assert.equal(updated.currentAgent, undefined);
    assert.equal(updated.phase, "agent_completed");
    assert.deepEqual(updated.agentRuns[0], {
      id: "run_1",
      agent: "codex",
      role: "implementer",
      status: "completed",
      startedAt: "2026-06-20T00:00:00.000Z",
      completedAt: "2026-06-20T00:01:00.000Z",
      exitCode: 0,
      tokenUsage: { input: 10, output: 4, cache: 1, total: 15 },
      artifactIds: [],
    });
    assert.deepEqual(updated.tokenUsage, { input: 10, output: 4, cache: 1, cacheRead: 1, cacheWrite: 0, total: 15 });
  });

  it("clears stale feedback waits on terminal streamed events", () => {
    const base = session({
      status: "waiting_for_human",
      phase: "feedback",
      pendingDecision: "feedback",
      currentAgent: "codex",
    });

    const completed = applySessionEvent(base, {
      id: "evt_completed",
      type: "session.completed",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:02:00.000Z",
      outcome: "done",
    });
    assert.equal(completed.status, "completed");
    assert.equal("pendingDecision" in completed, false);
    assert.equal("currentAgent" in completed, false);

    const failed = applySessionEvent(base, {
      id: "evt_failed",
      type: "session.failed",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:03:00.000Z",
      outcome: "failed",
    });
    assert.equal(failed.status, "failed");
    assert.equal("pendingDecision" in failed, false);
    assert.equal("currentAgent" in failed, false);
  });

  it("clears stale feedback waits on streamed cancel decisions", () => {
    const updated = applySessionEvent(session({
      status: "waiting_for_human",
      phase: "feedback",
      pendingDecision: "feedback",
    }), {
      id: "evt_cancel",
      type: "human.decision",
      sessionId: "ses_1",
      timestamp: "2026-06-20T00:04:00.000Z",
      decision: {
        id: "dec_cancel",
        kind: "cancel",
        createdAt: "2026-06-20T00:04:00.000Z",
      },
    });

    assert.equal(updated.status, "cancelled");
    assert.equal(updated.phase, "cancelled");
    assert.equal("pendingDecision" in updated, false);
  });
});

it("new execution events invalidate a previous terminal lifecycle snapshot", () => {
  const original = session({ execution: { phase: "terminal", canDelete: true, executionConfirmed: false,
    deletionRequested: false, blockingReason: null, lastConfirmedAt: null, nextRecoveryAt: null } });
  const next = applySessionEvent(original, { id: "event-new-run", type: "session.status", sessionId: original.id,
    timestamp: "2026-09-16T00:00:00Z", status: "running", phase: "action" });
  assert.equal(next.execution, undefined);
  assert.equal(original.execution?.phase, "terminal");
});

describe("shareSessions", () => {
  it("keeps the previous array when nothing changed", () => {
    const previous = [session({ id: "a" }), session({ id: "b" })];
    const next = previous.map((item) => ({ ...item, events: [...item.events] }));
    assert.equal(shareSessions(previous, next), previous);
  });

  it("keeps each unchanged session object and takes the changed one as is", () => {
    const a = session({ id: "a" });
    const b = session({ id: "b" });
    const b2 = { ...b, updatedAt: "2026-10-10T00:00:01.000Z", events: [...b.events, { id: "evt_x" } as RelaySession["events"][number]] };
    const shared = shareSessions([a, b], [{ ...a }, b2]);
    assert.equal(shared[0], a);
    assert.equal(shared[1], b2);
  });

  it("returns the new list for a first fill or a reordering", () => {
    const a = session({ id: "a" });
    const b = session({ id: "b" });
    assert.deepEqual(shareSessions(undefined, [a]), [a]);
    const reordered = shareSessions([a, b], [{ ...b }, { ...a }]);
    assert.equal(reordered[0], b);
    assert.equal(reordered[1], a);
  });
});

describe("queued execution follows live progress", () => {
  const queued: NonNullable<RelaySession["execution"]> = {
    phase: "queued", executionConfirmed: false, canDelete: false, deletionRequested: false,
    blockingReason: "awaiting_dispatch", queuedAt: "2026-06-20T00:00:00.000Z",
    lastConfirmedAt: null, nextRecoveryAt: null,
  };
  const started = { ...relayEvent("agent.started", "ses_1", { runId: "run_1", agent: "codex" }), timestamp: "2026-06-20T00:00:01.000Z" };
  const output = { ...relayEvent("agent.output", "ses_1", { runId: "run_1", agent: "codex", stream: "stdout", text: "Working", sequence: 0 }), timestamp: "2026-06-20T00:00:02.000Z" };

  it("leaves the queue when the active run asks to use a tool", () => {
    const original = applySessionEvent(session(), started);
    original.execution = { ...queued, queuedAt: null };
    const asked = relayEvent("agent.permission_requested", "ses_1", {
      request: { id: "perm_1", runId: "run_1", agent: "codex", toolName: "Bash", input: "pwd" },
    });
    const next = applySessionEvent(original, asked);
    assert.equal(next.execution?.phase, "running");
    assert.equal(queuedRun(next), null);
    assert.equal(next.permissionRequests?.[0]?.id, "perm_1");
  });

  it("keeps stopping, recovery, and finalization authoritative despite output", () => {
    for (const phase of ["stopping", "recovery_required", "unresponsive", "finalizing", "terminal", "running"] as const) {
      const original = applySessionEvent(session(), started);
      original.execution = { ...queued, phase };
      assert.equal(applySessionEvent(original, output).execution, original.execution);
    }
  });

  it("ignores late output from a completed or unknown run", () => {
    const original = applySessionEvent(session(), started);
    original.execution = queued;
    assert.equal(applySessionEvent(original, { ...output, runId: "older_run" }).execution, queued);
    original.agentRuns = original.agentRuns.map(run => ({ ...run, status: "completed" }));
    assert.equal(applySessionEvent(original, output).execution, queued);
  });

  it("does not use output preceding a newer admission to advance its queue", () => {
    const original = applySessionEvent(session(), started);
    original.execution = { ...queued, queuedAt: "2026-06-20T00:00:03.000Z" };
    assert.equal(applySessionEvent(original, output).execution, original.execution);
  });

  it("keeps streamed progress when older summary and detail requests return", () => {
    const original = applySessionEvent(session(), started);
    original.execution = queued;
    const live = applySessionEvent(original, output);
    const { agentRuns, artifacts, decisions, events, participants, ...fields } = original;
    const summary = { ...fields, eventCount: events.length, runCount: agentRuns.length, artifactCount: artifacts.length };
    assert.equal(mergeSessionSummaries([live], [summary])[0].execution?.phase, "running");
    const replayed = mergeSessionSnapshotIntoSessions([live], original, applySessionEvent)[0];
    assert.equal(replayed.execution?.phase, "running");
    assert.equal(queuedRun(replayed), null);
  });

  for (const batched of [false, true]) {
    it(`stops showing the queue immediately on ${batched ? "batched" : "single"} output`, () => {
      const original = applySessionEvent(session(), relayEvent("agent.started", "ses_1", { runId: "run_1", agent: "codex" }));
      original.execution = queued;
      const payload = { runId: "run_1", agent: "codex" as const };
      const output = batched
        ? relayEvent("agent.output.batch", "ses_1", { ...payload, entries: [{ stream: "stdout", text: "Working", sequence: 0 }] })
        : relayEvent("agent.output", "ses_1", { ...payload, stream: "stdout", text: "Working", sequence: 0 });
      const next = applySessionEvent(original, output);
      assert.equal(queuedRun(next), null);
      assert.equal(next.execution?.phase, "running");
      assert.equal(original.execution.phase, "queued");
    });
  }
});

it("only leaves native startup on readiness from the current runtime", () => {
  const initial = session({
    execution: {
      phase: "starting", startingRunId: "current", executionConfirmed: true, deletionRequested: false,
      canDelete: false, blockingReason: "runtime_starting", lastConfirmedAt: null, nextRecoveryAt: null,
    },
  });
  const output = (runId: string, runtimeStarted: boolean) => relayEvent("agent.output.batch", initial.id, {
    agent: "codex", runId, runtimeStarted, entries: [{ stream: "stdout", sequence: 0, text: "frame" }],
  });
  const metadata = applySessionEvent(initial, output("current", false));
  assert.equal(metadata.execution?.phase, "starting");
  assert.equal(applySessionEvent(metadata, output("older", true)).execution?.phase, "starting");
  assert.equal(applySessionEvent(metadata, output("current", true)).execution?.phase, "running");
});

describe("agent.stream.rewound", () => {
  const t = ((key: string) => key) as unknown as TFunction;

  it("marks the rewound run in both replay and incremental SSE projection", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Retry", participants: ["human", "codex"] });
    const started = relayEvent("agent.started", "work", { runId: "run_1", agent: "codex" });
    const rewound = relayEvent("agent.stream.rewound", "work", { runId: "run_1", reason: "runtime_handoff" });
    const replay = materializeEvents([created, started, rewound]);
    const incremental = applySessionEvent(materializeEvents([created, started]), rewound);
    assert.equal(replay.agentRuns[0].rewound, true);
    assert.equal(replay.agentRuns[0].rewindReason, "runtime_handoff");
    assert.equal(replay.agentRuns[0].status, "cancelled");
    assert.equal(incremental.agentRuns[0].rewound, true);
    assert.equal(incremental.agentRuns[0].rewindReason, "runtime_handoff");
    assert.equal(incremental.agentRuns[0].status, "cancelled");
  });

  it("rewinds partial streamed blocks on retry and ignores late chunks for the rewound run", () => {
    const created = relayEvent("session.created", "work", { workspacePath: "/workspace", taskGoal: "Retry", participants: ["human", "codex"] });
    const started1 = relayEvent("agent.started", "work", { runId: "run_1", agent: "codex" });
    const partial1 = relayEvent("agent.output", "work", { runId: "run_1", agent: "codex", stream: "stdout", text: "partial broken output", sequence: 0 });
    const rewound1 = relayEvent("agent.stream.rewound", "work", { runId: "run_1", reason: "runtime_handoff" });
    const late1 = relayEvent("agent.output", "work", { runId: "run_1", agent: "codex", stream: "stdout", text: "late stale chunk", sequence: 1 });
    const started2 = relayEvent("agent.started", "work", { runId: "run_2", agent: "claude" });
    const output2 = relayEvent("agent.output", "work", { runId: "run_2", agent: "claude", stream: "stdout", text: "clean retried answer", sequence: 0 });

    const acc = new ProjectMessagesAccumulator();
    let current = materializeEvents([created, started1, partial1]);
    let messages = acc.update(current, t);
    assert.equal(messages.filter((m) => m.kind === "agent").length, 1);

    current = applySessionEvent(current, rewound1);
    current = applySessionEvent(current, late1);
    messages = acc.update(current, t);
    assert.equal(messages.filter((m) => m.kind === "agent").length, 0);

    current = applySessionEvent(current, started2);
    current = applySessionEvent(current, output2);
    messages = acc.update(current, t);
    const agentBlocks = messages.filter((m) => m.kind === "agent");
    assert.equal(agentBlocks.length, 1);
    assert.equal(agentBlocks[0].runId, "run_2");
    assert.equal(agentBlocks[0].stdout, "clean retried answer");
  });
});

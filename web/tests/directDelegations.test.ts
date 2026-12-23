import assert from "node:assert/strict";
import { test } from "node:test";
import type { RelaySession } from "../src/types.js";
import { directDelegations, placeDelegations } from "../src/lib/directDelegations.js";

function session(): RelaySession {
  return { status: "running", events: [], agentRuns: [], collaborationRounds: [
    { source: "direct_delegation", delegation: { id: "d", requestedByAgentId: "a", targetAgentId: "b",
      requesterAssignmentId: "request", childAssignmentId: "child", resumeAssignmentId: "resume",
      objective: "Write tests", acceptanceCriteria: ["Expiry covered"], expectedOutputs: ["tests"] } },
  ] } as unknown as RelaySession;
}

test("staging alone never claims a delegate is executing", () => {
  const s = session();
  s.agentRuns = [{ id: "b-run", assignmentId: "child", status: "running" }] as RelaySession["agentRuns"];
  assert.equal(directDelegations(s)[0].status, "queued");
  s.events = [{ type: "collaboration.delivery", assignmentId: "child", status: "running" }] as RelaySession["events"];
  assert.equal(directDelegations(s)[0].status, "working");
});

test("child completion returns work; only A's report can claim completion", () => {
  const s = session();
  s.agentRuns = [{ id: "b", assignmentId: "child", status: "completed", workResult: {status: "done", evidence: ["pytest passed"]} }] as RelaySession["agentRuns"];
  assert.equal(directDelegations(s)[0].status, "returned");
  s.agentRuns.push({ id: "a", assignmentId: "resume", status: "completed", exitCode: 0 } as RelaySession["agentRuns"][number]);
  assert.equal(directDelegations(s)[0].status, "needs_attention");
  s.agentRuns[1].workResult = {status: "done", evidence: ["Inspected and tested"]};
  assert.equal(directDelegations(s)[0].status, "reported_done");
});

test("an accepted second delegation shows that the first requester resumed", () => {
  const s = session();
  const first = s.collaborationRounds?.[0];
  assert.ok(first?.delegation);
  s.collaborationRounds = [first, {
    ...first,
    delegation: { ...first.delegation, id: "second", requesterAssignmentId: "resume",
      childAssignmentId: "second-child", resumeAssignmentId: "second-resume" },
  }];
  s.agentRuns = [
    { id: "a2", assignmentId: "resume", status: "completed", agent: "codex", startedAt: "2026-01-01T00:00:00Z", artifactIds: [] },
  ];
  assert.deepEqual(directDelegations(s).map(({ status }) => status), ["resuming", "queued"]);

  s.agentRuns.push({ id: "a3", assignmentId: "second-resume", status: "completed", agent: "codex",
    startedAt: "2026-01-01T00:01:00Z", artifactIds: [],
    workResult: { status: "blocked", evidence: [], note: "Still needs review" } });
  assert.deepEqual(directDelegations(s).map(({ status }) => status), ["resuming", "needs_attention"]);
  s.agentRuns[1].workResult = { status: "done", evidence: ["Inspected and tested both reports"] };
  s.status = "completed";
  assert.deepEqual(directDelegations(s).map(({ status }) => status), ["resuming", "reported_done"]);
});

test("cancelled threads retain delegation history and show cancellation", () => {
  const s = session();
  s.status = "cancelled";
  assert.equal(directDelegations(s)[0].status, "cancelled");
  assert.deepEqual(directDelegations({...s, collaborationRounds: []}), []);
});

test("placeDelegations anchors user-initiated delegations to their contextual turn instead of trailing", () => {
  const s = session();
  s.collaborationRounds = [{
    ...s.collaborationRounds![0],
    roundId: "r-delegate",
  }] as RelaySession["collaborationRounds"];
  s.events = [
    { id: "u1", type: "user.message", sessionId: "s", timestamp: "t1", text: "@b Write tests" },
    { id: "c1", type: "collaboration.round.started", sessionId: "s", timestamp: "t2", manifest: { roundId: "r-delegate" } },
    { id: "u2", type: "user.message", sessionId: "s", timestamp: "t3", text: "Later follow-up" },
  ] as unknown as RelaySession["events"];

  // No initial requester turn, no child output yet: anchor after u1, not trailing after u2.
  const queued = placeDelegations(directDelegations(s), [
    { kind: "user", id: "u1" },
    { kind: "user", id: "u2" },
  ], s);
  assert.equal(queued.trailing.length, 0);
  assert.equal(queued.afterByMessageId.get("u1")?.[0]?.id, "d");

  // Once child output exists: anchor before the child turn, not trailing after u2.
  s.agentRuns = [{ id: "b-run", assignmentId: "child", status: "completed" }] as RelaySession["agentRuns"];
  const withChild = placeDelegations(directDelegations(s), [
    { kind: "user", id: "u1" },
    { kind: "agent", id: "m-b", runId: "b-run" },
    { kind: "user", id: "u2" },
  ], s);
  assert.equal(withChild.trailing.length, 0);
  assert.equal(withChild.beforeByMessageId.get("m-b")?.[0]?.id, "d");

  // When only resume turn exists: anchor before resume turn.
  s.agentRuns = [{ id: "a-resume", assignmentId: "resume", status: "completed" }] as RelaySession["agentRuns"];
  const withResume = placeDelegations(directDelegations(s), [
    { kind: "user", id: "u1" },
    { kind: "agent", id: "m-resume", runId: "a-resume" },
    { kind: "user", id: "u2" },
  ], s);
  assert.equal(withResume.trailing.length, 0);
  assert.equal(withResume.beforeByMessageId.get("m-resume")?.[0]?.id, "d");

  // Agent-initiated delegation still anchors after the requester's non-continued block.
  s.agentRuns = [
    { id: "a-req", assignmentId: "request", status: "completed" },
    { id: "b-run", assignmentId: "child", status: "completed" },
  ] as RelaySession["agentRuns"];
  const agentInitiated = placeDelegations(directDelegations(s), [
    { kind: "agent", id: "m-a-1", runId: "a-req", continued: true },
    { kind: "agent", id: "m-a-2", runId: "a-req" },
    { kind: "agent", id: "m-b", runId: "b-run" },
  ], s);
  assert.equal(agentInitiated.trailing.length, 0);
  assert.equal(agentInitiated.afterByMessageId.get("m-a-2")?.[0]?.id, "d");
});

test("placeDelegations anchors a first-turn user-initiated delegation after the thread goal", () => {
  const s = session();
  s.id = "s-goal";
  s.collaborationRounds = [{
    ...s.collaborationRounds![0],
    roundId: "r-first",
  }] as RelaySession["collaborationRounds"];
  s.events = [
    { id: "c1", type: "collaboration.round.started", sessionId: "s-goal", timestamp: "t1", manifest: { roundId: "r-first" } },
    { id: "u2", type: "user.message", sessionId: "s-goal", timestamp: "t2", text: "Later follow-up" },
  ] as unknown as RelaySession["events"];

  const placed = placeDelegations(directDelegations(s), [
    { kind: "user", id: "s-goal:goal" },
    { kind: "user", id: "u2" },
  ], s);
  assert.equal(placed.trailing.length, 0);
  assert.equal(placed.afterByMessageId.get("s-goal:goal")?.[0]?.id, "d");
});

test("placeDelegations does not dump unloaded historical delegations at the bottom when eventStart > 0", () => {
  const s = session();
  s.id = "s-paged";
  s.eventStart = 50;
  s.collaborationRounds = [{
    ...s.collaborationRounds![0],
    roundId: "r-old",
  }] as RelaySession["collaborationRounds"];
  s.events = [
    { id: "u-recent", type: "user.message", sessionId: "s-paged", timestamp: "t99", text: "Recent turn" },
  ] as unknown as RelaySession["events"];

  const placed = placeDelegations(directDelegations(s), [
    { kind: "user", id: "u-recent" },
  ], s);
  assert.equal(placed.trailing.length, 0);
  assert.equal(placed.beforeByMessageId.size, 0);
  assert.equal(placed.afterByMessageId.size, 0);
});

test("placeDelegations falls back to trailing only when no anchor exists", () => {
  const s = session();
  const placed = placeDelegations(directDelegations(s), [
    { kind: "user", id: "unrelated" },
  ], s);
  assert.equal(placed.trailing.length, 1);
  assert.equal(placed.trailing[0].id, "d");
});

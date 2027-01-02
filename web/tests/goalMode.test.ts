import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composerPrefix,
  delegationMessageIds,
  goalCommand,
  goalMessageIds,
  goalProgress,
  goalStatusBadge,
  mentionCommand,
  replaceSlashCommand,
  stripLeadingGoal,
  stripSlashCommand,
} from "../src/lib/goalMode.js";
import type { RelaySession } from "../src/types.js";

const agents = ["Ada", "Ben"].map(displayName => ({ displayName, id: displayName, eligible: true }));

test("goal keeps addressees separate from its criteria in either order", () => {
  for (const draft of ["/goal @Ada @Ben fix CSV", "@Ada @Ben /goal fix CSV"]) {
    assert.deepEqual(goalCommand(draft, agents), {
      message: "@Ada @Ben fix CSV", addressed: true, goalMode: { criteria: ["fix CSV"] },
    });
  }
  assert.deepEqual(goalCommand("/goal 修复 CSV\n通过测试", agents)?.goalMode,
    { criteria: ["修复 CSV\n通过测试"] });
  for (const draft of ["\\goal Fix CSV", "/review Fix CSV", "explain /goal", "/goals", "/goal-native Fix CSV", "/goal-native-x", "@Ada try /goal"]) {
    assert.equal(goalCommand(draft, agents), undefined);
  }
});

test("goal excludes leading Skills from the objective and keeps them in the delivered message", () => {
  for (const draft of ["/goal @Ada @Ben $team/review $check Fix CSV", "@Ada @Ben /goal $team/review $check Fix CSV"]) {
    assert.deepEqual(goalCommand(draft, agents), {
      message: "@Ada @Ben $team/review $check Fix CSV", addressed: true, goalMode: { criteria: ["Fix CSV"] },
    });
  }
  assert.deepEqual(goalCommand("/goal $review", agents)?.goalMode.criteria, [""]);
  assert.deepEqual(goalCommand("/goal $review Explain $check", agents)?.goalMode.criteria, ["Explain $check"]);
  assert.equal(goalCommand("$goal Fix CSV", agents), undefined);
});

test("progress requires a decision from the active round and a completed outcome", () => {
  const session = {
    activeRoundId: "two", status: "completed", workOutcome: "reported_done",
    collaborationRounds: [{ roundId: "two", goalMode: { driver: "relay", iteration: 2, maxRounds: 5 },
      assignments: [{ assignmentId: "current" }] }],
    agentRuns: [{ assignmentId: "previous", workResult: { goalDecision: { verdict: "met" } } }],
  } as unknown as RelaySession;
  assert.equal(goalProgress(session, true)?.key, "thread.goal_running");
  assert.equal(goalProgress(session, false), undefined);
  session.agentRuns[0].assignmentId = "current";
  assert.equal(goalProgress(session, false)?.key, "thread.goal_met");
  session.workOutcome = "blocked";
  assert.equal(goalProgress(session, false)?.key, "thread.goal_check");
  session.status = "cancelled";
  assert.equal(goalProgress(session, false)?.key, "thread.goal_stopped");
  session.activeRoundId = "three";
  assert.equal(goalProgress(session, true), undefined);
});

test("stripLeadingGoal removes /goal before or after recognized @mentions only", () => {
  assert.deepEqual(stripLeadingGoal("/goal $review Fix CSV", ["Ada"]), { text: "$review Fix CSV", goal: true });
  assert.deepEqual(stripLeadingGoal("@Ada /goal $review Fix CSV", ["Ada"]), { text: "@Ada $review Fix CSV", goal: true });
  assert.deepEqual(stripLeadingGoal("@Ada @Ben /goal Fix CSV", ["Ada", "Ben"]), { text: "@Ada @Ben Fix CSV", goal: true });
  assert.deepEqual(stripLeadingGoal("@Unknown /goal Fix CSV", ["Ada"]), { text: "@Unknown /goal Fix CSV", goal: false });
  assert.deepEqual(stripLeadingGoal("\\goal Fix CSV", ["Ada"]), { text: "\\goal Fix CSV", goal: false });
  assert.deepEqual(stripLeadingGoal("explain /goal please", ["Ada"]), { text: "explain /goal please", goal: false });
});

test("goalMessageIds links only top-level goal rounds to their triggering user messages", () => {
  const session = {
    id: "ses_1",
    collaborationRounds: [
      { roundId: "r1", goalMode: { goalId: "g1", driver: "relay", criteria: ["a"], iteration: 1, deadlineMs: 1 } },
      { roundId: "r1_child", parentRoundId: "r1", goalMode: { goalId: "g1", driver: "relay", criteria: ["a"], iteration: 2, deadlineMs: 1 } },
      { roundId: "r2", goalMode: { goalId: "g2", driver: "codex", criteria: ["b"], iteration: 1, deadlineMs: 1 } },
    ],
    events: [
      { id: "e1", type: "collaboration.round.started", manifest: { roundId: "r1" } },
      { id: "u2", type: "user.message", text: "Second prompt" },
      { id: "e2", type: "collaboration.round.started", manifest: { roundId: "r1_child" } },
      { id: "u3", type: "user.message", text: "Third prompt" },
      { id: "e3", type: "collaboration.round.started", manifest: { roundId: "r2" } },
    ],
  } as unknown as RelaySession;
  assert.deepEqual([...goalMessageIds(session)], ["ses_1:goal", "u3"]);
});

test("goalStatusBadge maps every goal progress state to a semantic badge tone", () => {
  assert.deepEqual(goalStatusBadge({ key: "thread.goal_running" }), { key: "thread.goal_running", variant: "live", tone: "live" });
  assert.deepEqual(goalStatusBadge({ key: "thread.goal_met" }), { key: "thread.goal_met", variant: "success", tone: "good" });
  assert.deepEqual(goalStatusBadge({ key: "thread.goal_check", reason: "test failed" }), {
    key: "thread.goal_check", variant: "warning", tone: "warn", reason: "test failed",
  });
  assert.deepEqual(goalStatusBadge({ key: "thread.goal_stopped" }), {
    key: "thread.goal_stopped", variant: "neutral", tone: "neutral", shape: "muted",
  });
  assert.equal(goalStatusBadge(undefined), undefined);
});

test("mentionCommand parses /delegate and /handoff before or after @mentions only", () => {
  for (const draft of ["/delegate @Ben check patch", "@Ben /delegate check patch"]) {
    const parsed = mentionCommand(draft, agents);
    assert.equal(parsed?.kind, "delegate");
    assert.equal(parsed?.message, "@Ben check patch");
    assert.equal(parsed?.objective, "check patch");
    assert.deepEqual(parsed?.parsed.mentions.map(m => m.agentId), ["Ben"]);
  }
  assert.equal(mentionCommand("@Ben /delegate $team/review check patch", agents)?.objective, "$team/review check patch");
  assert.equal(mentionCommand("/handoff @Ben", agents)?.objective, "");
  assert.equal(mentionCommand("@Ben /handoff", agents)?.objective, "");
  assert.equal(mentionCommand("/handoff @Ben take over", agents)?.objective, "take over");
  for (const draft of ["\\delegate @Ben check", "\\handoff @Ben", "/delegates @Ben", "/handoffs @Ben", "explain /delegate @Ben", "@Ben try /handoff"]) {
    assert.equal(mentionCommand(draft, agents), undefined);
  }
});

test("composerPrefix suppresses skillStart for /handoff and keeps it for /delegate", () => {
  const delegatePrefix = composerPrefix("/delegate @Ben $review check", agents);
  assert.equal(delegatePrefix.command?.kind, "delegate");
  assert.equal(delegatePrefix.goal, undefined);
  assert.equal(delegatePrefix.skillStart, "/delegate @Ben".length);

  const handoffPrefix = composerPrefix("/handoff @Ben $review check", agents);
  assert.equal(handoffPrefix.command?.kind, "handoff");
  assert.equal(handoffPrefix.goal, undefined);
  assert.equal(handoffPrefix.skillStart, "/handoff @Ben $review check".length);
});

test("stripSlashCommand and replaceSlashCommand preserve surrounding spacing", () => {
  const leading = composerPrefix("/delegate @Ben check patch", agents).command!;
  assert.equal(stripSlashCommand("/delegate @Ben check patch", leading), "@Ben check patch");
  assert.equal(replaceSlashCommand("/delegate @Ben check patch", leading, "handoff"), "/handoff @Ben check patch");

  const trailing = composerPrefix("@Ben /handoff take over", agents).command!;
  assert.equal(stripSlashCommand("@Ben /handoff take over", trailing), "@Ben take over");
  assert.equal(replaceSlashCommand("@Ben /handoff take over", trailing, "delegate"), "@Ben /delegate take over");
});

test("delegationMessageIds includes only user-initiated delegations without a requester run", () => {
  const session = {
    id: "ses_1",
    collaborationRounds: [
      { roundId: "r_user", delegation: { requesterAssignmentId: "req_dropped" } },
      { roundId: "r_agent", delegation: { requesterAssignmentId: "req_ran" } },
    ],
    agentRuns: [{ assignmentId: "req_ran" }],
    events: [
      { id: "u1", type: "user.message", text: "Fix CSV" },
      { id: "e1", type: "collaboration.round.started", manifest: { roundId: "r_user" } },
      { id: "u2", type: "user.message", text: "Build feature" },
      { id: "e2", type: "collaboration.round.started", manifest: { roundId: "r_agent" } },
    ],
  } as unknown as RelaySession;
  assert.deepEqual([...delegationMessageIds(session)], ["u1"]);
});

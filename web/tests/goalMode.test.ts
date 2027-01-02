import assert from "node:assert/strict";
import { test } from "node:test";
import { goalCommand, goalProgress } from "../src/lib/goalMode.js";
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

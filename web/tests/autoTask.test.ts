import assert from "node:assert/strict";
import { it } from "node:test";
import type { UserAgent } from "../src/types.js";
import { recommendTask } from "../src/lib/autoTask.js";

const agent = (defaultRole: UserAgent["defaultRole"]) =>
  ({ id: defaultRole, defaultRole, enabled: true, availability: "ready" }) as UserAgent;
const backend = agent("backend_engineer");
const reviewer = agent("reviewer");
const general = agent("implementer");

it("uses a generalist or leaves unrelated specialists unassigned", () => {
  for (const roster of [[backend, reviewer], [reviewer, backend]]) {
    assert.deepEqual(recommendTask("处理一下", roster).agents, []);
    assert.deepEqual(recommendTask("Edit the UI", [...roster, general]).agents, [general]);
    assert.deepEqual(recommendTask("Write docs", roster).agents, []);
  }
});

it("respects explicit review opt-outs even for sensitive work", () => {
  for (const instruction of ["不需要 Review", "不要复核", "无需审查", "不需要複核", "跳过代码审查",
    "no review", "skip the review", "don't review", "review is not required"]) {
    assert.deepEqual(recommendTask("Fix API permissions. " + instruction, [backend, reviewer]),
      { agents: [backend], missingReviewer: false });
  }
});

it("keeps review-only work separate from implementation and follow-up review", () => {
  assert.deepEqual(recommendTask("只审查这次 API 修复", [backend, reviewer]).agents, [reviewer]);
  assert.deepEqual(recommendTask("Review API permissions", [backend]).agents, []);
  assert.deepEqual(recommendTask("Fix API then review", [reviewer, backend]).agents, [backend, reviewer]);
});

it("signals a missing independent check only for plans that need one", () => {
  for (const text of ["修复 API 权限", "Fix API then review"]) {
    assert.deepEqual(recommendTask(text, [backend, { ...reviewer, enabled: false }]),
      { agents: [backend], missingReviewer: true });
    assert.equal(recommendTask(text, [backend, agent("tester")]).missingReviewer, false);
  }
  assert.equal(recommendTask("Fix API", [backend]).missingReviewer, false);
  assert.equal(recommendTask("Fix API permissions", []).missingReviewer, false);
});

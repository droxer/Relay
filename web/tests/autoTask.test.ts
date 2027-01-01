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

it("separates review requests from the change being reviewed", () => {
  const roster = [general, backend, reviewer];
  for (const text of ["只做代码审查，检查这次修复", "僅需程式碼評審，檢查修復", "Review the API fix", "不要修改代码，审查 API 修复",
    "Only do a code review of the fix", "审查 API 的修复，不要修改代码"]) {
    assert.deepEqual(recommendTask(text, roster).agents, [reviewer], text);
    assert.deepEqual(recommendTask(text, [backend]).agents, [], text);
  }
  for (const text of ["重构 API 并复核", "Update API and review", "更新接口后进行代码评审", "Refactor API then review",
    "修复 API，不要跳过复核", "Update API, do not skip review"]) {
    assert.deepEqual(recommendTask(text, roster).agents, [backend, reviewer], text);
  }
  for (const text of ["修复登录权限，不需要代码评审", "更新權限，無需程式碼評審", "Update API permissions without a code review"]) {
    assert.deepEqual(recommendTask(text, roster).agents, [backend], text);
  }
});

it("prefers the stated deliverable over incidental topics", () => {
  const writer = agent("writer");
  const frontend = agent("frontend_engineer");
  const roster = [backend, frontend, writer, reviewer];
  assert.deepEqual(recommendTask("写文档解释如何删除数据库", roster).agents, [writer]);
  assert.deepEqual(recommendTask("修复登录页面的后端 API 权限", roster).agents, [backend, reviewer]);
  assert.deepEqual(recommendTask("修改登录按钮文案", roster).agents, [frontend]);
});

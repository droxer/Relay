import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendRunPlan } from "../src/lib/agent-stream/run-plan.js";

const steps = [
  { text: "Read", status: "completed" },
  { text: "Edit", status: "in_progress" },
  { text: "Test", status: "pending" },
];
const todos = steps.map(({ text, status }) => ({ content: text, status }));
const plan = steps.map(({ text, status }) => ({ step: text, status }));
const line = (event: unknown) => JSON.stringify(event) + "\n";
const tool = (name: string, input: unknown, id = "call") => line({
  type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] },
});

describe("live run plans", () => {
  it("replaces Codex plans, infers the next binary step, and treats an empty list as a clear", () => {
    const frame = (items: unknown[]) => line({ type: "item.updated", item: { type: "todo_list", items } });
    const before = appendRunPlan("codex", undefined, frame(steps.map(s => ({ text: s.text, completed: s.status === "completed" }))));
    assert.deepEqual(before.steps, steps);
    const after = appendRunPlan("codex", before, frame([steps[2], steps[1]]));
    assert.deepEqual(after.steps, [steps[2], steps[1]]);
    assert.deepEqual(appendRunPlan("codex", after, frame([])).steps, []);
    assert.deepEqual(appendRunPlan("codex", after, frame([{}])).steps, after.steps);
    assert.deepEqual(appendRunPlan("codex", after, line({ type: "turn.started" })).steps, []);
    assert.deepEqual(before.steps, steps);
  });

  it("uses Claude's TodoWrite and correlates TaskCreate results by tool id", () => {
    assert.deepEqual(appendRunPlan("claude", undefined, tool("TodoWrite", { todos })).steps, steps);
    const create = tool("TaskCreate", { subject: "Test" }, "a") + tool("TaskCreate", { subject: "Read" }, "b");
    const results = line({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "b", content: "Task #5 created successfully: Read" },
      { type: "tool_result", tool_use_id: "a", content: "Task #8 created successfully: Test" },
    ] } });
    const before = appendRunPlan("claude", undefined, create + results + results);
    const update = tool("TaskUpdate", { taskId: "5", status: "completed" });
    const after = appendRunPlan("claude", before, update);
    assert.deepEqual(after.steps, [{ ...steps[0], id: "5" }, { ...steps[2], id: "8" }]);
    assert.equal(before.steps[0].status, "pending");
    assert.deepEqual(appendRunPlan("claude", after, tool("TaskUpdate", { taskId: "8", status: "deleted" })).steps,
      [{ ...steps[0], id: "5" }]);
  });

  it("accepts Pi tool calls and their snapshots without duplicate rows", () => {
    const first = line({ type: "tool_execution_start", toolName: "relay_update_plan", args: { plan } });
    const last = line({ type: "message_end", message: { role: "assistant", content: [
      { type: "toolCall", name: "update_plan", arguments: { plan } },
    ] } });
    for (const input of [first, last, first + last]) assert.deepEqual(appendRunPlan("pi", undefined, input).steps, steps);
  });

  for (const agent of ["opencode", "antigravity", "grok"] as const) {
    it(`reads ${agent} plan frames and tool snapshots, ignoring errors and unrelated output`, () => {
      const frame = line({ type: "relay.runtime.plan", items: steps });
      const first = appendRunPlan(agent, undefined, frame.slice(0, 32));
      assert.deepEqual(first.steps, []);
      const second = appendRunPlan(agent, first, frame.slice(32));
      assert.deepEqual(second.steps, steps);
      const action = (status: string) => line({ type: "tool_use", part: { tool: "todowrite", state: { status, input: { todos } } } });
      const ignore = action("error") + line({ type: "text", part: { text: frame } });
      assert.deepEqual(appendRunPlan(agent, undefined, ignore).steps, []);
      assert.deepEqual(appendRunPlan(agent, undefined, action("completed").trim()).steps, steps);
    });
  }
});

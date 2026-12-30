import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OpenCodeStreamRenderer } from "../../relay-core/src/renderers.js";
import { isPromptUpdate, RunJsonWriter, SessionUpdateTranslator } from "../src/permission-adapters/acp-session-updates.js";
import { CodexExecEventTranslator } from "../src/permission-adapters/codex-exec-events.js";

describe("runtime plans", () => {
  it("forwards ACP snapshots including an explicit clear without printing the plan in the terminal", () => {
    let output = "";
    const translator = new SessionUpdateTranslator(new RunJsonWriter({ write: text => { output += text; } }));
    const update = { sessionUpdate: "plan", entries: [
      { content: "Read", status: "completed", priority: "high" },
      { content: "Edit", status: "in_progress" },
      { content: "Test", status: "pending" },
    ] };
    assert.ok(isPromptUpdate(update));
    translator.apply(update);
    translator.apply({ sessionUpdate: "plan", entries: "invalid" });
    translator.apply({ sessionUpdate: "plan", entries: [] });
    assert.deepEqual(output.trim().split("\n").map(line => JSON.parse(line)), [
      { type: "relay.runtime.plan", items: [
        { text: "Read", status: "completed" },
        { text: "Edit", status: "in_progress" },
        { text: "Test", status: "pending" },
      ] },
      { type: "relay.runtime.plan", items: [] },
    ]);
    assert.equal(new OpenCodeStreamRenderer().feed(output), "");
  });

  it("keeps the current Codex step distinct from pending items and retains the exec completed field", () => {
    const translator = new CodexExecEventTranslator();
    translator.threadStarted("thread");
    translator.turnStarted("turn");
    const plan = [
      { step: "Read", status: "completed" }, { step: "Test", status: "pending" }, { step: "Edit", status: "inProgress" },
    ];
    const method = "turn/plan/updated";
    assert.deepEqual(translator.notification(method, { turnId: "old", plan }), []);
    const [start] = translator.notification(method, { turnId: "turn", plan });
    assert.equal(start.type, "item.started");
    assert.deepEqual((start.item as { items: unknown[] }).items, [
      { text: "Read", completed: true, status: "completed" },
      { text: "Test", completed: false, status: "pending" },
      { text: "Edit", completed: false, status: "in_progress" },
    ]);
    assert.equal(translator.notification(method, { plan: [] })[0].type, "item.updated");
  });
});

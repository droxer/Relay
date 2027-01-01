import assert from "node:assert/strict";
import { test } from "node:test";
import { initialAgentState, runAgentNode } from "../src/index.js";
import { ClaudeCollaborationStream } from "../src/claude-collaboration.js";

const frame = (value: unknown) => JSON.stringify(value) + "\n";
const start = (id: string, name: string, parent?: string) => frame({
  type: "assistant", parent_tool_use_id: parent,
  message: { content: [{ type: "tool_use", id, name, input: {
    description: "Check files", prompt: "private instructions", model: "sonnet", run_in_background: id === "bg",
  } }] },
});
const result = (id: string, failed = false) => frame({ type: "user", message: { content: [
  { type: "tool_result", tool_use_id: id, is_error: failed, content: [{ type: "text", text: "Report" }] },
] } });

test("Claude tracks nested Agent and legacy Task calls across chunks and ignores unrelated results", () => {
  const stream = new ClaudeCollaborationStream();
  const line = start("a", "Agent");
  assert.deepEqual(stream.feed("bad json\n" + line.slice(0, 8)), []);
  const events = stream.feed(line.slice(8) + line + start("b", "Task", "a") + start("c", "Bash")
    + result("c") + result("b", true) + result("a") + result("a"));
  assert.equal(events.length, 4);
  assert.equal(events[0]?.prompt, "Check files");
  assert.equal(events[1]?.senderThreadId, "a");
  assert.equal(events[2]?.agentsStates.b?.status, "errored");
  assert.deepEqual(events[3]?.agentsStates.a, { status: "completed", message: "Report" });
  assert.doesNotMatch(JSON.stringify(events), /private instructions/);
});

test("a background acknowledgement is not completion", () => {
  const stream = new ClaudeCollaborationStream();
  const events = stream.feed(start("bg", "Agent") + frame({ type: "system", subtype: "task_started", tool_use_id: "bg", task_id: "t" }) + result("bg"));
  assert.equal(events.length, 1);
  const done = stream.feed(frame({ type: "system", subtype: "task_notification", task_id: "t", status: "stopped" }));
  assert.equal(done[0]?.agentsStates.bg?.status, "interrupted");
});

test("Claude publishes child lifecycle events through the run's collaboration sink", async () => {
  const states: string[] = [];
  await runAgentNode("claude", initialAgentState("Check login"), {
    runId: "run",
    eventSink: {
      agentOutput: () => undefined,
      agentCollaboration: (run, agent, event) => {
        states.push([run, agent, event.agentsStates.child?.status].join("/"));
      },
    },
    execStream: async (_cmd, _args, options) => {
      const stdout = start("child", "Agent") + result("child") + frame({ type: "result", is_error: false });
      options?.stdoutRenderer?.(stdout);
      return { exit_code: 0, stdout, stderr: "" };
    },
  });
  assert.deepEqual(states, ["run/claude/running", "run/claude/completed"]);
});

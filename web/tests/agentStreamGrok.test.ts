import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentStreamAccumulator } from "../src/lib/agent-stream/accumulator.ts";
import { parseAgentStream } from "../src/lib/agent-stream/parse.ts";

const frame = (event: Record<string, unknown>) => JSON.stringify(event) + "\n";

test("Grok Build joins ACP text fragments and keeps one tool row through completion", () => {
  const tool = { callID: "read-1", tool: "read_file" };
  const started = frame({ type: "tool_use", part: { ...tool, state: { status: "running", title: "/workspace/readme.md" } } });
  const finished = frame({ type: "tool_use", part: { ...tool, state: { status: "completed" } } });
  const first = frame({ type: "text", delta: true, part: { text: "Grok " } });
  const second = frame({ type: "text", delta: true, part: { text: "works." } });
  const raw = started + finished + first + second;
  const stream = new AgentStreamAccumulator("grok");

  assert.deepEqual(stream.update(started + finished + first + second.slice(0, 20)), [
    { kind: "tool", id: "read-1", name: "read_file", target: "/workspace/readme.md" },
    { kind: "text", text: "Grok " },
  ]);
  const expected = [
    { kind: "tool", id: "read-1", name: "read_file", target: "/workspace/readme.md" },
    { kind: "text", text: "Grok works." },
  ];
  assert.deepEqual(stream.update(raw), expected);
  assert.deepEqual(parseAgentStream("grok", raw), expected);
});

test("Grok Build labels ACP errors with the runtime name", () => {
  assert.deepEqual(parseAgentStream("grok", frame({ type: "error", error: { message: "Sign-in expired" } })), [
    { kind: "status", tone: "bad", text: "Grok Build error: Sign-in expired" },
  ]);
});

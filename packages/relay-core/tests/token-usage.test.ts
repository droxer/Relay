import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractTokenUsageFromJsonl, TokenUsageAccumulator } from "../src/token-usage.js";

const assistant = (id: string, input: number, output: number, parent?: string) => ({
  type: "assistant", parent_tool_use_id: parent ?? null,
  message: { id, usage: { input_tokens: input, output_tokens: output } },
});
const result = (input: number, output: number) => ({
  type: "result", usage: { input_tokens: input, output_tokens: output },
});
const start = (id: string, input: number, cacheRead = 0, cacheWrite = 0) => ({
  type: "stream_event", event: {
    type: "message_start", message: {
      id, usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite },
    },
  },
});
const delta = (output: number) => ({
  type: "stream_event", event: { type: "message_delta", usage: { output_tokens: output } },
});
const stop = { type: "stream_event", event: { type: "message_stop" } };

function claudeUsage(events: unknown[]) {
  return extractTokenUsageFromJsonl(events.map(event => JSON.stringify(event)).join("\n"), "claude");
}

describe("Claude token usage recovery", () => {
  it("retains each subagent message once across main-agent results and live follow-ups", () => {
    const child = assistant("child", 100, 20, "tool_1");
    const usage = claudeUsage([
      assistant("main_1", 10, 3), child, child, result(10, 3),
      assistant("main_2", 15, 4), child,
      assistant("nested_child", 40, 5, "tool_2"), result(15, 4),
      // Background subagent work can arrive after the main result.
      assistant("late_child", 30, 6, "tool_1"),
    ]);
    assert.deepEqual(usage, {
      input: 195, output: 38, cache: 0, cacheRead: 0, cacheWrite: 0, total: 233, source: "claude",
    });
  });

  it("preserves reported input and cache when stopped before the first block completes", () => {
    assert.deepEqual(claudeUsage([start("partial", 100, 50, 7)]), {
      input: 100, output: 0, cache: 57, cacheRead: 50, cacheWrite: 7, total: 157, source: "claude",
    });
  });

  it("merges cumulative output deltas without dropping input or adding snapshots twice", () => {
    assert.deepEqual(claudeUsage([
      start("main", 100, 50, 7), delta(10), delta(20),
      // A repeated content-block snapshot can still have placeholder output.
      { ...assistant("main", 100, 1), message: {
        id: "main", usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: 7 },
      } }, stop,
    ]), {
      input: 100, output: 20, cache: 57, cacheRead: 50, cacheWrite: 7, total: 177, source: "claude",
    });
  });

  it("keeps partial main usage separate from interleaved subagent messages", () => {
    assert.deepEqual(claudeUsage([
      start("main", 10), assistant("child", 100, 20, "tool_1"), delta(3), stop,
    ]), {
      input: 110, output: 23, cache: 0, cacheRead: 0, cacheWrite: 0, total: 133, source: "claude",
    });
  });

  it("replaces main snapshots with the result while preserving subagent caches", () => {
    assert.deepEqual(claudeUsage([
      start("main", 10), delta(2), assistant("main", 10, 1),
      { ...assistant("child", 100, 20, "tool_1"), message: {
        id: "child", usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 7 },
      } }, result(10, 3),
      start("follow_up", 15), delta(4), stop,
    ]), {
      input: 125, output: 27, cache: 57, cacheRead: 50, cacheWrite: 7, total: 209, source: "claude",
    });
  });

  it("does not attach a late delta to a completed message or a previous turn", () => {
    assert.equal(claudeUsage([start("main", 10), delta(3), stop, delta(100)])?.output, 3);
    assert.equal(claudeUsage([start("main", 10), delta(3), result(10, 4), delta(100)])?.output, 4);
  });

  it("retains a turn's partial counts when an error result reports no usage", () => {
    assert.deepEqual(claudeUsage([
      start("failed", 10, 50), delta(3), { type: "result", is_error: true },
      start("next", 15), delta(4), result(15, 4),
    ]), {
      input: 25, output: 7, cache: 50, cacheRead: 50, cacheWrite: 0, total: 82, source: "claude",
    });
  });

  it("keeps finished usage available for repeated reads", () => {
    const accumulator = new TokenUsageAccumulator("claude");
    const lines = [start("main", 10), delta(3), stop].map(event => JSON.stringify(event));
    for (const line of lines) accumulator.feed(line);
    assert.equal(accumulator.finish()?.total, 13);
    assert.equal(accumulator.finish()?.total, 13, "reading usage must not consume it");
  });
});

describe("OpenCode reasoning token usage", () => {
  it("includes separate reasoning tokens in output and the total for every step", () => {
    const step = (reasoning?: number) => JSON.stringify({ type: "step_finish", part: { tokens: {
      input: 3, output: 1, reasoning, cache: { read: 7, write: 2 },
    } } });
    assert.deepEqual(extractTokenUsageFromJsonl([step(9), step()].join("\n"), "opencode"), {
      input: 6, output: 11, cache: 18, cacheRead: 14, cacheWrite: 4, total: 35, source: "opencode",
    });
  });

  it("does not add a reasoning subset again for Codex", () => {
    assert.equal(extractTokenUsageFromJsonl(JSON.stringify({
      type: "turn.completed", usage: { input_tokens: 3, output_tokens: 10, reasoning_output_tokens: 9 },
    }), "codex")?.total, 13);
  });
});

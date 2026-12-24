import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundedAgentTranscript, classifyRuntimeCheckFailure, initialAgentState, runAgentNode } from "../src/index.js";

test("Antigravity's individual quota diagnostic is a usage limit", () => {
  assert.equal(classifyRuntimeCheckFailure("⚠ Individual quota reached. Please upgrade your subscription to increase your limits."), "usage_limit");
});

const errorFrames = {
  claude: { type: "result", is_error: true, result: "Claude fixture failure" },
  codex: { type: "turn.failed", error: { message: "Codex fixture failure" } },
  opencode: { type: "error", error: { message: "OpenCode fixture failure" } },
  antigravity: { type: "error", error: { message: "Antigravity fixture failure" } },
} as const;

test("a structured runtime failure overrides a zero exit code", async (t) => {
  const prior = process.env.RELAY_LOCAL_PERMISSION_POLICY;
  process.env.RELAY_LOCAL_PERMISSION_POLICY = "trusted";
  t.after(() => {
    if (prior === undefined) delete process.env.RELAY_LOCAL_PERMISSION_POLICY;
    else process.env.RELAY_LOCAL_PERMISSION_POLICY = prior;
  });
  for (const agent of Object.keys(errorFrames) as Array<keyof typeof errorFrames>) {
    const frame = JSON.stringify(errorFrames[agent]);
    const patch = await runAgentNode(agent, {
      ...initialAgentState("run the fixture"),
      ...(agent === "antigravity" ? { permission_prompt: { adapter: "antigravity-acp", command: "node", args: [], env: {} } } : {}),
    }, {
      execStream: async (_cmd, _args, options) => {
        // A terminal frame can span chunks and end without a newline.
        options?.stdoutRenderer?.(frame.slice(0, 13));
        options?.stdoutRenderer?.(frame.slice(13));
        return { exit_code: 0, stdout: frame, stderr: "" };
      },
    });
    assert.equal(patch.last_exit_code, 1, agent);
    assert.match(patch.agent_logs?.[0] ?? "", /Error: .*fixture failure/i);
  }
});

test("Pi and Claude usage survives transcript retention and counts a Claude result once per turn", async () => {
  const pi = (input: number, output: number) => ({ type: "message_end", message: { usage: { input, output } } });
  const claude = (input: number, output: number) => ({ type: "result", usage: { input_tokens: input, output_tokens: output } });
  for (const [agent, report] of [["pi", pi], ["claude", claude]] as const) {
    const capture = new BoundedAgentTranscript(350);
    const patch = await runAgentNode(agent, initialAgentState("count usage"), {
      execStream: async (_cmd, _args, options) => {
        const gap = { type: "ignored", text: "x".repeat(300) };
        const frames = [
          report(5, 2), gap,
          { type: "assistant", message: { id: "covered", usage: { input: 100 } } },
          report(500, 20), gap,
          report(7, 3),
        ];
        for (const frame of frames) {
          const line = JSON.stringify(frame) + "\n";
          capture.append(line);
          options?.stdoutRenderer?.(line.slice(0, 12));
          options?.stdoutRenderer?.(line.slice(12));
        }
        return { exit_code: 0, stdout: capture.toString(), stderr: "" };
      },
    });
    assert.doesNotMatch(capture.toString(), /500/);
    assert.equal(patch.token_usage?.total, 537, agent);
  }
});

test("unrecovered quota diagnostics fail a zero-exit run without scanning conversation text", async () => {
  const codex = { type: "error", message: "You've hit your usage limit." };
  const claude = { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
  for (const [agent, frames, expected] of [
    ["codex", [codex], 1],
    ["codex", [{ type: "error", error: { code: "insufficient_quota" } }], 1],
    ["codex", [{ type: "error", message: "You exceeded your current quota." }], 1],
    ["codex", [{ type: "error", message: "Quota limit reached" }], 1],
    ["codex", [codex, { type: "turn.completed" }], 0],
    ["codex", [{ type: "error", message: "Reconnecting..." }], 0],
    ["claude", [claude], 1],
    ["claude", [{ type: "assistant", error: "rate_limit" }], 1],
    ["claude", [claude, { type: "result", is_error: false }], 0],
    ["claude", [{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } }], 0],
    ["claude", [{ type: "result", result: "Fixed quota exceeded errors" }], 0],
  ] as const) {
    const stdout = frames.map(frame => JSON.stringify(frame)).join("\n");
    const patch = await runAgentNode(agent, initialAgentState("finish the task"), {
      execStream: async () => ({ exit_code: 0, stdout, stderr: "" }),
    });
    assert.equal(patch.last_exit_code, expected, stdout);
    if (expected) assert.match(patch.agent_logs?.[0] ?? "", /Error: .*limit|Error: .*quota/i);
  }
});

test("an oversized terminal frame cannot silently turn failure into success", async () => {
  const frame = JSON.stringify({ type: "result", is_error: true, result: "x".repeat(4 * 1024 * 1024) });
  const patch = await runAgentNode("claude", initialAgentState("fixture"), {
    execStream: async (_cmd, _args, options) => {
      options?.stdoutRenderer?.(frame.slice(0, -2));
      options?.stdoutRenderer?.(frame.slice(-2));
      return { exit_code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(patch.last_exit_code, 1);
  assert.match(patch.agent_logs![0], /output line exceeded/i);
});

test("lost runtime frames block resume fallback and preserve the requested session", async () => {
  for (const line of [
    JSON.stringify({ type: "assistant", session_id: "original-session", content: "x".repeat(4 * 1024 * 1024) }),
    JSON.stringify({ type: "error", code: "runtime_output_limit", message: "Runtime output line exceeded the limit." }),
  ]) {
    let attempts = 0;
    const patch = await runAgentNode("claude", { ...initialAgentState("fixture"), resume_session_id: "original-session" }, {
      execStream: async (_cmd, _args, options) => {
        attempts++;
        options?.stdoutRenderer?.(line + "\n");
        return { exit_code: 1, stdout: "", stderr: "No conversation found." };
      },
    });
    assert.equal(attempts, 1);
    assert.equal(patch.runtime_session_id, "original-session");
    assert.equal(patch.runtime_input_unconfirmed, true);
    assert.match(patch.agent_logs![0], /output line exceeded/i);
  }
});

test("Antigravity discussions expose only one successful headless reply", async () => {
  const result = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Final view" } });
  const failed = JSON.stringify({ event: "result", result: { status: "ERROR", response: "Do not publish" } });
  for (const frame of [result, failed, "", result + "\n" + result]) {
    const raw = '{"event":"init","init":{"cwd":"private-path"}}\n' + frame;
    let started = 0;
    let rendered = "";
    const patch = await runAgentNode("antigravity", { ...initialAgentState("Discuss"), automation_report: true }, {
      onRuntimeStarted: () => { started++; },
      sink: text => { rendered += text; },
      execStream: async (_cmd, _args, options) => {
        options?.stdoutRenderer?.(raw.slice(0, 12));
        options?.stdoutRenderer?.(raw.slice(12));
        return { exit_code: 0, stdout: raw, stderr: "" };
      },
    });
    assert.equal(started, 1);
    assert.equal(patch.last_exit_code, frame === result ? 0 : 1);
    assert.doesNotMatch(patch.agent_logs![0], /private-path|Do not publish/);
    if (frame === result) {
      assert.match(rendered, /Final view/);
      assert.match(patch.agent_logs![0], /"type":"text","part":\{"text":"Final view"/);
    } else assert.equal(rendered, "");
  }
});

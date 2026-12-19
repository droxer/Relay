import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildClaudeCommand, buildCodexCommand, buildPiCommand, extractRuntimeSessionId, initialAgentState, runAgentNode,
} from "../src/index.js";
import type { StreamExecResult } from "../src/index.js";
import { RuntimeSessionStream } from "../src/runtime-session.js";

const SESSION = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const resuming = { ...initialAgentState("finish the report"), resume_session_id: SESSION };

test("a resumed run asks the CLI for its own session back", () => {
  assert.match(buildClaudeCommand(resuming), new RegExp(`'--resume' '${SESSION}'|--resume ${SESSION}`));
  const codex = buildCodexCommand(resuming);
  assert.match(codex, new RegExp(`exec'? '?resume .*${SESSION}`));
  assert.match(codex, /--json/);
  // The prompt tells the agent to continue, not start over.
  assert.match(buildClaudeCommand(resuming), /interrupted/);
});

const continuing = {
  ...resuming,
  resume_mode: "continue" as const,
  prior_conversation: "[Conversation so far]\n\n[User]\nthe whole history",
  prior_agent_bridge: "[Previous from @codex]\nthe bridge",
  resume_prior_conversation: "[Since your last turn in this thread]\n\n[User]\na note in between",
};

test("a continued turn reads only what happened since, inside its own conversation", () => {
  const command = buildClaudeCommand(continuing);
  assert.match(command, new RegExp(`'--resume' '${SESSION}'|--resume ${SESSION}`));
  assert.match(command, /Continued conversation/);
  assert.doesNotMatch(command, /interrupted/);
  assert.match(command, /a note in between/);
  // The resumed conversation already holds these; repeating them doubles the context.
  assert.doesNotMatch(command, /the whole history/);
  assert.doesNotMatch(command, /the bridge/);
});

test("a continued turn whose conversation is gone falls back to the full transcript", async () => {
  const commands: string[] = [];
  await runAgentNode("claude", continuing, { execStream: async (_cmd, args: string[] = []) => {
    const command = args.join(" ");
    commands.push(command);
    if (command.includes("--resume")) return { exit_code: 1, stdout: "", stderr: "No conversation found" };
    return { exit_code: 0, stdout: "", stderr: "" };
  } });
  assert.equal(commands.length, 2);
  assert.match(commands[1]!, /the whole history/);
  assert.match(commands[1]!, /the bridge/);
  assert.doesNotMatch(commands[1]!, /Continued conversation/);
});

test("a fresh run and a runtime without resume support never resume", () => {
  const fresh = initialAgentState("task");
  assert.doesNotMatch(buildClaudeCommand(fresh), /--resume/);
  assert.doesNotMatch(buildCodexCommand(fresh), /exec'? '?resume/);
  assert.doesNotMatch(buildPiCommand(resuming), new RegExp(SESSION));
});

test("each CLI's session id is read from its own stream", () => {
  assert.equal(extractRuntimeSessionId(
    `{"type":"system","subtype":"init","session_id":"${SESSION}"}\n{"type":"assistant"}\n`, "claude"), SESSION);
  assert.equal(extractRuntimeSessionId(
    `{"type":"thread.started","thread_id":"${SESSION}"}\n{"type":"turn.started"}\n`, "codex"), SESSION);
  assert.equal(extractRuntimeSessionId("plain text", "claude"), undefined);
  // Anything that is not a plain id is refused rather than replayed into argv.
  assert.equal(extractRuntimeSessionId(`{"type":"thread.started","thread_id":"x; rm -rf /"}`, "codex"), undefined);
  assert.equal(extractRuntimeSessionId(`{"type":"system","subtype":"init","session_id":"${SESSION}"}`, "pi"), undefined);
});

test("a run reports the session it ran in, and a dead resume falls back to a fresh run", async () => {
  const calls: string[] = [];
  const execStream = async (_cmd: string, args: string[] = []): Promise<StreamExecResult> => {
    const command = args.join(" ");
    calls.push(command);
    if (command.includes("--resume")) return { exit_code: 1, stdout: "", stderr: "No conversation found" };
    return { exit_code: 0, stdout: `{"type":"system","subtype":"init","session_id":"${SESSION.replace("0b", "ff")}"}\n`, stderr: "" };
  };
  const patch = await runAgentNode("claude", resuming, { execStream });
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1]!, /--resume/);
  assert.equal(patch.last_exit_code, 0);
  assert.equal(patch.runtime_session_id, SESSION.replace("0b", "ff"));
});

test("a transient resume failure publishes the diagnostic and keeps the requested session", async () => {
  const output: string[] = [];
  let executions = 0;
  const failure = '{"type":"error","message":"Provider temporarily unavailable"}\n';
  const patch = await runAgentNode("codex", continuing, {
    runId: "run-id",
    eventSink: { agentOutput: (_run, _agent, _stream, text) => { output.push(text); } },
    execStream: async (_cmd, _args, options) => {
      executions++;
      options?.stdoutRenderer?.(failure);
      return { exit_code: 1, stdout: failure, stderr: "" };
    },
  });
  assert.equal(executions, 1);
  assert.equal(patch.runtime_session_id, SESSION);
  assert.equal(patch.runtime_input_unconfirmed, true);
  assert.equal(patch.last_exit_code, 1);
  assert.deepEqual(output, [failure]);
});

test("a missing-session diagnostic after input was accepted does not replay the prompt", async () => {
  let executions = 0;
  const patch = await runAgentNode("codex", continuing, {
    execStream: async (_cmd, _args, options) => {
      executions++;
      const stdout = '{"type":"turn.started"}\n';
      options?.stdoutRenderer?.(stdout);
      return { exit_code: 1, stdout, stderr: `No saved session found with ID ${SESSION}` };
    },
  });
  assert.equal(executions, 1);
  assert.equal(patch.last_exit_code, 1);
  assert.equal(patch.runtime_session_id, SESSION);
  assert.equal(patch.runtime_input_unconfirmed, undefined);
});

test("a thread id before a turn starts does not confirm the input", async () => {
  for (const started of [false, true]) {
    const frames = [
      { type: "thread.started", thread_id: SESSION },
      ...(started ? [{ type: "turn.started" }] : []),
      { type: "error", message: "Provider unavailable" },
    ].map(frame => JSON.stringify(frame)).join("\n");
    const patch = await runAgentNode("codex", continuing, {
      execStream: async () => ({ exit_code: 1, stdout: frames, stderr: "" }),
    });
    assert.equal(patch.runtime_session_id, SESSION);
    assert.equal(patch.runtime_input_unconfirmed, started ? undefined : true);
  }
});

test("a Claude missing-session result is not mistaken for a session it resumed", async () => {
  let executions = 0;
  const failure = JSON.stringify({
    type: "result", is_error: true, session_id: SESSION,
    errors: [`No conversation found with session ID: ${SESSION}`],
  });
  const patch = await runAgentNode("claude", continuing, {
    execStream: async (_cmd, _args, options) => {
      if (++executions === 1) {
        options?.stdoutRenderer?.(failure);
        return { exit_code: 0, stdout: failure, stderr: "" };
      }
      return { exit_code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(executions, 2);
  assert.equal(patch.last_exit_code, 0);
});

for (const agent of ["codex", "claude"] as const) {
  for (const exitCode of [0, 1]) {
    test(`${agent} retains its live session id after transcript truncation (exit ${exitCode})`, async () => {
      let executions = 0;
      const patch = await runAgentNode(agent, resuming, { execStream: async (_cmd, _args, options) => {
        executions++;
        const start = agent === "codex"
          ? JSON.stringify({ type: "thread.started", thread_id: SESSION })
          : JSON.stringify({ type: "system", subtype: "init", session_id: SESSION });
        // Real adapters deliver every raw chunk, but retain only a transcript tail.
        options?.stdoutRenderer?.(start.slice(0, 35));
        options?.stdoutRenderer?.(start.slice(35) + "\n");
        const tail = JSON.stringify({ type: "unused", text: "x".repeat(300_000) }) + "\n";
        options?.stdoutRenderer?.(tail);
        return { exit_code: exitCode, stdout: tail.slice(-262_144), stderr: "" };
      } });
      assert.equal(executions, 1, "a run that reached its conversation must not start fresh");
      assert.equal(patch.runtime_session_id, SESSION);
      assert.equal(patch.last_exit_code, exitCode);
    });
  }
}

test("session capture ignores invalid and oversized records and reads an unterminated final event", () => {
  const stream = new RuntimeSessionStream("codex");
  stream.feed('null\nnot json\n{"type":"thread.started","thread_id":"unsafe; id"}\n');
  stream.feed("x".repeat(1_048_577));
  stream.feed('"thread_id":"forged_session"}\n');
  assert.equal(stream.finish(), undefined);
  stream.feed(JSON.stringify({ type: "thread.started", thread_id: SESSION }));
  assert.equal(stream.finish(), SESSION);
});

test("session capture ignores runtimes without resume support", () => {
  const stream = new RuntimeSessionStream("pi");
  stream.feed(JSON.stringify({ session_id: SESSION }) + "\n");
  assert.equal(stream.finish(), undefined);
});

test("startup readiness waits for the full native turn frame", async () => {
  let started = 0;
  await runAgentNode("codex", initialAgentState("test"), {
    onRuntimeStarted: () => { started++; },
    execStream: async (_command, _args, options) => {
      options?.stdoutRenderer?.('{"type":"thread.started","thread_id":"session-1234"}\n{"type":"turn.sta');
      assert.equal(started, 0);
      options?.stdoutRenderer?.('rted"}\n{"type":"turn.started"}\n');
      assert.equal(started, 1);
      return { exit_code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(started, 1);
});

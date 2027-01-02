import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { answerPermissionRequest, questionKind, RunJsonWriter, SessionUpdateTranslator, type AskBroker } from "../src/permission-adapters/acp-session-updates.js";
import { runOpenCodeAcp } from "../src/permission-adapters/opencode-acp.js";
import { permissionAdapterScript } from "../src/permission-adapters/index.js";
import type { LiveMessageHandler, PermissionQuestion } from "../src/permission-adapters/protocol.js";

// A stand-in for `opencode acp`: answers the handshake, streams one turn with
// a shell call that asks for approval, and logs the client's answer and model
// pin to $FAKE_OPENCODE_LOG. FAKE_OPENCODE_HANG=1 never finishes the prompt.
const FAKE_OPENCODE = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const log = (entry) => appendFileSync(process.env.FAKE_OPENCODE_LOG, JSON.stringify(entry) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionId, payload) => send({ method: "session/update", params: { sessionId, update: payload } });
let promptId;
let sessionId = "ses_fake";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) {
    // The client's answer to our session/request_permission.
    log({ answer: message.result });
    const allowed = message.result?.outcome?.optionId === "once";
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: allowed ? "completed" : "failed", rawOutput: allowed ? "hi" : "denied" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "Done." : "Blocked." } });
    send({ id: promptId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 3, cachedReadTokens: 5, cachedWriteTokens: 2 } } });
    return;
  }
  switch (message.method) {
    case "session/cancel": return log({ cancel: true });
    case "initialize":
      if (process.env.FAKE_OPENCODE_HANG_INIT) { log({ startup: "initialize" }); return; }
      return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: process.env.FAKE_GOAL === "replay" }, agentInfo: { name: "OpenCode", version: "2.2.0" } } });
    case "session/load":
      if (message.params.sessionId !== sessionId) throw new Error("wrong session");
      update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "private input" } });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checked CSV." } });
      return send({ id: message.id, result: {} });
    case "session/new":
      if (process.env.FAKE_GOAL) {
        update("other", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal" }] });
        update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: process.env.FAKE_GOAL === "absent" ? [] : [{ name: "goal" }] });
      }
      return send({ id: message.id, result: { sessionId } });
    case "session/set_config_option": log({ [message.params.configId]: message.params.value }); return send({ id: message.id, result: { configOptions: [] } });
    case "session/prompt":
      promptId = message.id;
      if (process.env.FAKE_GOAL) {
        const text = message.params.prompt[0].text;
        log({ text });
        send({ id: promptId, result: { stopReason: "end_turn" } });
        const goal = (id, status, session = sessionId) => update(session, { sessionUpdate: "session_info_update",
          _meta: { "opencode/goal": { id, status, objective: text.slice(6) } } });
        goal("a", "complete", "other");
        goal("a", "active");
        if (process.env.FAKE_GOAL === "exit") return setTimeout(() => process.exit(0), 15);
        if (process.env.FAKE_GOAL === "hang") return;
        return setTimeout(() => goal(process.env.FAKE_GOAL === "changed" ? "b" : "a",
          process.env.FAKE_GOAL === "paused" ? "paused" : "complete"), 15);
      }
      if (process.env.FAKE_OPENCODE_HANG) { log({ startup: "prompt" }); return; }
      update(sessionId, { sessionUpdate: "agent_thought_chunk", messageId: "thought", content: { type: "text", text: "Checking." } });
      update(sessionId, { sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: "Working." } });
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call_1", name: "shell", title: "echo hi", kind: "execute", status: "pending", rawInput: { command: "echo hi" } });
      send({ id: 100, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "call_1", name: "shell", title: "echo hi", kind: "execute", status: "pending", rawInput: { command: "echo hi" } }, options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ] } });
      return;
    default: return send({ id: message.id, error: { code: -32601, message: "nope" } });
  }
});
`;

const root = mkdtempSync(join(tmpdir(), "relay-opencode-acp-"));
const fakeOpenCode = join(root, "opencode");
writeFileSync(fakeOpenCode, FAKE_OPENCODE);
chmodSync(fakeOpenCode, 0o755);
after(() => rmSync(root, { recursive: true, force: true }));

let runCount = 0;

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
  questions: PermissionQuestion[];
  log: Array<Record<string, unknown>>;
}

async function run(
  behavior: "allow" | "deny",
  { model, effort, signal, hang, hangInit, startupTimeoutMs, goal }: { goal?: string; model?: string; effort?: string; signal?: AbortSignal; hang?: boolean; hangInit?: boolean; startupTimeoutMs?: number } = {},
): Promise<Captured> {
  const logPath = join(root, `log-${++runCount}.jsonl`);
  let stdout = "";
  let stderr = "";
  const questions: PermissionQuestion[] = [];
  const ask: AskBroker = async (question) => {
    questions.push(question);
    return behavior === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "no" };
  };
  const code = await runOpenCodeAcp(
    { opencodeCommand: fakeOpenCode, cwd: root, prompt: "do the thing", goal, ...(model ? { model } : {}), effort },
    {
      stdout: { write: (text: string) => { stdout += text; } },
      stderr: { write: (text: string) => { stderr += text; } },
      ask,
      signal,
      startupTimeoutMs,
      env: { ...process.env, FAKE_OPENCODE_LOG: logPath, FAKE_GOAL: goal, ...(hang ? { FAKE_OPENCODE_HANG: "1" } : {}), ...(hangInit ? { FAKE_OPENCODE_HANG_INIT: "1" } : {}) },
    },
  );
  const log = readFileLines(logPath);
  return { code, stdout, stderr, questions, log };
}

function readFileLines(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function events(stdout: string): Array<Record<string, unknown>> {
  return stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("OpenCode ACP adapter", () => {
  it("withdraws pending approval on interrupt even when the peer waits for the answer", async () => {
    const log = join(root, "interrupt.jsonl");
    let send!: LiveMessageHandler;
    let delivery: ReturnType<LiveMessageHandler> | undefined;
    let withdrawn = false;
    const code = await runOpenCodeAcp({ opencodeCommand: fakeOpenCode, cwd: root, prompt: "initial" }, {
      env: { ...process.env, FAKE_OPENCODE_LOG: log },
      stdout: { write() {} }, stderr: { write() {} },
      signal: AbortSignal.timeout(5000),
      listen(handler) { send = handler; return undefined; },
      async ask(_question, signal) {
        if (!delivery) {
          delivery = send({ id: "next", text: "change direction" });
          withdrawn = signal?.aborted === true;
        }
        return { behavior: "allow" };
      },
    });
    assert.equal(code, 0);
    assert.equal(await delivery, "interrupt");
    assert.equal(withdrawn, true);
    assert.deepEqual(readFileLines(log), [
      { cancel: true },
      { answer: { outcome: { outcome: "cancelled" } } },
      { answer: { outcome: { outcome: "selected", optionId: "once" } } },
    ]);
  });

  it("fails a stalled handshake even while the child stays alive", async () => {
    const result = await run("allow", { hangInit: true, startupTimeoutMs: 2_000, signal: AbortSignal.timeout(8_000) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /starting OpenCode.*timed out/i);
    assert.deepEqual(result.log, [{ startup: "initialize" }]);
  });

  it("does not report startup while the first prompt has no response or progress", async () => {
    const result = await run("allow", { hang: true, startupTimeoutMs: 2_000, signal: AbortSignal.timeout(8_000) });
    assert.deepEqual(result.log, [{ startup: "prompt" }]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /starting OpenCode.*timed out/i);
    assert.doesNotMatch(result.stdout, /relay\.runtime\.started/);
  });

  it("answers an approved tool with allow_once and prints run-format events", async () => {
    const result = await run("allow");

    assert.equal(result.code, 0);
    assert.equal(result.questions.length, 1);
    assert.deepEqual(result.questions[0], {
      kind: "command",
      toolName: "shell",
      input: { command: "echo hi" },
      toolUseId: "call_1",
      reason: "echo hi",
    });
    assert.deepEqual(result.log[0], { answer: { outcome: { outcome: "selected", optionId: "once" } } });
    const [started, ...lines] = events(result.stdout);
    assert.deepEqual(started, { type: "relay.runtime.started" });
    assert.deepEqual(lines[0], { type: "reasoning", delta: true, part: { type: "reasoning", text: "Checking.", messageID: "thought" } });
    assert.deepEqual(lines[1], { type: "text", delta: true, part: { type: "text", text: "Working.", messageID: "reply" } });
    const calls = lines.filter((line) => line.type === "tool_use")
      .map((line) => line.part as { tool: string; callID: string; state: { status: string } });
    assert.deepEqual(calls.map(({ tool, callID, state }) => [tool, callID, state.status]), [
      ["shell", "call_1", "pending"],
      ["shell", "call_1", "completed"],
    ]);
    assert.deepEqual(lines.at(-1), { type: "relay.runtime.usage", usage: { input: 10, output: 3, cacheRead: 5, cacheWrite: 2 } });
    assert.deepEqual(lines.at(-2), { type: "text", delta: true, part: { type: "text", text: "Done." } });
  });

  it("denies with reject and never selects the always option", async () => {
    const result = await run("deny");

    assert.equal(result.code, 0);
    assert.deepEqual(result.log[0], { answer: { outcome: { outcome: "selected", optionId: "reject" } } });
    assert.notEqual((result.log[0].answer as { outcome: { optionId: string } }).outcome.optionId, "always");
    const failed = events(result.stdout).findLast((line) => line.type === "tool_use");
    const state = (failed?.part as { state: { status: string; error?: string; output?: string } }).state;
    assert.equal(state.status, "error");
    assert.equal(state.error, "denied");
    assert.equal(state.output, undefined);
  });

  it("selects effort after setting the model", async () => {
    const result = await run("allow", { model: "provider/model", effort: "high" });
    assert.deepEqual(result.log.filter(entry => "model" in entry || "effort" in entry), [
      { model: "provider/model" }, { effort: "high" },
    ]);
  });

  it("selects the pinned model before the prompt", async () => {
    const result = await run("allow", { model: "deepseek/deepseek-flash" });

    assert.deepEqual(result.log.find((entry) => "model" in entry), { model: "deepseek/deepseek-flash" });
  });

  it("stops the child and reports 130 when the run is cancelled mid-prompt", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300).unref();
    const result = await run("allow", { signal: controller.signal, hang: true });

    assert.equal(result.code, 130);
  });
});

describe("OpenCode ACP adapter helpers", () => {
  it("keeps a tool's reported error when a later update only marks it failed", () => {
    let stdout = "";
    const translator = new SessionUpdateTranslator(new RunJsonWriter({ write: text => { stdout += text; } }));
    translator.apply({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "shell", status: "in_progress" });
    translator.apply({
      sessionUpdate: "tool_call_update", toolCallId: "call_1",
      content: [{ type: "content", content: { type: "text", text: "Permission denied" } }],
    });
    translator.apply({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "failed", rawOutput: null });
    assert.deepEqual(events(stdout).at(-1), {
      type: "tool_use", part: { callID: "call_1", tool: "shell", state: { status: "error", error: "Permission denied" } },
    });
  });

  it("writes each assistant chunk before a tool or turn completion", () => {
    let stdout = "";
    const writer = new RunJsonWriter({ write: (text) => { stdout += text; } });
    const translator = new SessionUpdateTranslator(writer);
    for (const text of ["Hello", " ", "**world**\n"]) {
      translator.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      assert.ok(stdout, "an incoming text chunk must be emitted immediately");
      assert.equal(events(stdout).at(-1)?.delta, true);
      assert.equal((events(stdout).at(-1)?.part as { text: string }).text, text);
    }
  });

  it("maps ACP tool kinds onto the broker's question kinds", () => {
    assert.equal(questionKind("execute"), "command");
    assert.equal(questionKind("edit"), "file_change");
    assert.equal(questionKind("delete"), "file_change");
    assert.equal(questionKind("read"), "tool");
    assert.equal(questionKind(undefined), "tool");
  });

  it("cancels the request when the agent offers no one-shot option of the wanted kind", async () => {
    const translator = new SessionUpdateTranslator(new RunJsonWriter({ write: () => true }));
    const ask: AskBroker = async () => ({ behavior: "allow" });
    const outcome = await answerPermissionRequest({ options: [{ optionId: "always", kind: "allow_always" }], toolCall: {} }, translator, ask);

    assert.deepEqual(outcome, { outcome: { outcome: "cancelled" } });
  });

  it("denies when the broker cannot be asked", async () => {
    const translator = new SessionUpdateTranslator(new RunJsonWriter({ write: () => true }));
    const ask: AskBroker = async () => { throw new Error("broker down"); };
    const outcome = await answerPermissionRequest({
      options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      toolCall: { toolCallId: "t", name: "shell" },
    }, translator, ask);

    assert.deepEqual(outcome, { outcome: { outcome: "selected", optionId: "reject" } });
  });

  it("is compiled as a launchable adapter script", () => {
    assert.equal(permissionAdapterScript("opencode-acp"), fileURLToPath(new URL("../src/permission-adapters/opencode-acp.js", import.meta.url)));
  });
});

describe("OpenCode native goals", () => {
  for (const [mode, expected] of [["complete", "complete"], ["paused", "paused"], ["changed", "blocked"], ["absent", "relay"]]) {
    it(`checks session and goal identity after end_turn (${mode})`, async () => {
      const { code, stdout, log } = await run("allow", { goal: mode });
      assert.equal(code, 0);
      assert.deepEqual(log, [{ text: mode === "absent" ? "do the thing" : "/goal do the thing" }]);
      assert.match(stdout, new RegExp(`"type":"relay.goal","status":"${expected}"`));
      assert.doesNotMatch(stdout, /do the thing/);
    });
  }

  it("keeps long instructions in the private input file and recovers background replies", async () => {
    const logPath = join(root, `log-${++runCount}.jsonl`);
    const path = join(root, "prompt.txt");
    const prompt = "private input".repeat(500);
    writeFileSync(path, prompt);
    let stdout = "";
    const code = await runOpenCodeAcp({
      opencodeCommand: fakeOpenCode, cwd: root, prompt, promptFile: path, goal: "Check CSV",
    }, {
      env: { ...process.env, FAKE_OPENCODE_LOG: logPath, FAKE_GOAL: "replay" },
      stdout: { write: text => { stdout += text; } }, stderr: { write: () => {} },
      ask: async () => assert.fail("unexpected permission"),
    });
    assert.equal(code, 0);
    const [entry] = readFileLines(logPath);
    assert.ok(String(entry.text).includes(JSON.stringify(path)));
    assert.match(String(entry.text), /^\/goal .+Check CSV$/);
    assert.match(stdout, /Checked CSV/);
    assert.match(stdout, /"status":"complete"/);
    assert.doesNotMatch(stdout + entry.text, /private input/);
  });

  it("never replays a disconnected or stopped background goal", async () => {
    for (const goal of ["exit", "hang"]) {
      const { code, stdout, log } = await run("allow", { goal, signal: AbortSignal.timeout(goal === "exit" ? 3000 : 500) });
      assert.equal(code, goal === "exit" ? 1 : 130);
      assert.doesNotMatch(stdout, /relay.goal/);
      assert.equal(log.filter(entry => entry.text).length, 1);
    }
  });
});

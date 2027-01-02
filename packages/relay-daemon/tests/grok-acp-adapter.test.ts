import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { initialAgentState, runAgentNode, type DaemonNodeEvent } from "relay-core";
import { discoverAgentModels, grokListedModels, parseAgentModels } from "../src/agent-models.js";
import { localProcessExecStream } from "../src/local-runtime.js";
import { permissionAdapterLaunch, permissionAdapterScript, stageGuestPermissionAdapter } from "../src/permission-adapters/index.js";
import { startPermissionBroker } from "../src/permission-broker.js";

const FAKE_GROK = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let savedModel, savedEffort;
let approvalPrompt;
let cancelRequested = false;
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const emit = (sessionId, text) => send({ jsonrpc: "2.0", method: "session/update", params: {
  sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
} });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          loadSession: true,
          sessionCapabilities: process.env.GROK_TEST_LOAD_ONLY ? {} : { resume: {} },
        },
      },
    });
  } else if (msg.method === "session/new") {
    if (args.includes("unavailable-model")) {
      send({ jsonrpc: "2.0", id: msg.id, error: {
        code: -32602,
        message: "Invalid params",
        data: "Cannot use this model: unavailable-model. Available models: grok-4.7",
      } });
    } else {
      const sessionId = "grok-sess-12345678";
      reply(msg.id, { sessionId });
      if (process.env.GROK_TEST_GOAL) setTimeout(() => send({
        jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
          sessionUpdate: "available_commands_update",
          availableCommands: process.env.GROK_TEST_GOAL === "absent" ? []
            : process.env.GROK_TEST_GOAL === "skill"
              ? [{ name: "goal", input: null, _meta: { scope: "bundled", path: "/managed-skills/goal/SKILL.md" } }]
              : [{ name: "goal" }],
        } },
      }), process.env.GROK_TEST_GOAL === "complete" ? 1200 : 10);
    }
  } else if (msg.method === "session/resume" || msg.method === "session/load") {
    const { sessionId, _meta } = msg.params;
    if (sessionId === "missing-session") {
      send({ jsonrpc: "2.0", id: msg.id, error: {
        code: -32603, message: "Path not found.", data: { code: "FS_NOT_FOUND" },
      } });
      return;
    }
    if (sessionId === "busy-session") {
      send({ jsonrpc: "2.0", id: msg.id, error: {
        code: -32600, message: "Invalid request", data: { code: "held_by_other_process", message: "Session is in use" },
      } });
      return;
    }
    if (sessionId === "chat-session" && msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: {
        code: -32602, message: "Invalid params", data: "session/resume is not supported for chat sessions; use session/load",
      } });
      return;
    }
    if (msg.method === "session/load") {
      if (_meta?.["x.ai/restore_code"] !== false || _meta?.noReplay !== true) throw Error("unsafe session/load options");
      emit(sessionId, "REPLAYED HISTORY");
    }
    savedModel = "grok-4.6";
    reply(msg.id, { configOptions: [{ id: "model", currentValue: savedModel }] });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "reasoning_effort") {
      savedEffort = msg.params.value;
      return reply(msg.id, {});
    }
    if (msg.params.configId !== "model" || typeof msg.params.value !== "string") throw Error("expected the ACP v1 model option");
    if (msg.params.value === "unavailable-model") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params", data: "unknown model id" } });
      return;
    }
    savedModel = msg.params.value;
    reply(msg.id, { configOptions: [{ id: "model", currentValue: savedModel }] });
  } else if (msg.method === "session/cancel") {
    cancelRequested = true;
  } else if (msg.id === 100 && !msg.method) {
    if (cancelRequested && msg.result?.outcome?.outcome === "cancelled") reply(approvalPrompt, { stopReason: "cancelled" });
  } else if (msg.method === "session/prompt") {
    const { sessionId, prompt } = msg.params;
    const text = prompt[0].text;
    if (process.env.GROK_TEST_GOAL && text.startsWith("/goal ")) {
      const mode = process.env.GROK_TEST_GOAL;
      const objective = text.slice(6);
      const notify = (status, id = "g", session = sessionId, replay = false) => {
        const params = { sessionId: session, _meta: { isReplay: replay },
          update: { sessionUpdate: "goal_updated", goal_id: id, objective, status } };
        send({ jsonrpc: "2.0", method: "_x.ai/session_notification",
          params: mode === "complete" ? { method: "x.ai/session_notification", params } : params });
      };
      emit(sessionId, "native started");
      notify("complete", "other", "other");
      notify("complete", "old", sessionId, true);
      notify("active");
      reply(msg.id, { stopReason: "end_turn" });
      if (mode === "wait") return;
      return setTimeout(() => mode === "replaced" ? notify("complete", "new") : notify(mode), 20);
    }
    if (text === "reject") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Prompt rejected" } });
      return;
    }
    if (text === "await-approval") {
      approvalPrompt = msg.id;
      send({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: {
        sessionId, toolCall: { toolCallId: "tool-1", title: "Approve fixture command", kind: "execute" },
        options: [{ optionId: "reject", name: "Reject once", kind: "reject_once" }],
      } });
      return;
    }
    emit(sessionId, "args=" + args.join(" ") + "; prompt=" + text + (savedModel ? "; resumed model=" + savedModel : "") + (savedEffort ? "; effort=" + savedEffort : ""));
    reply(msg.id, { stopReason: "end_turn", _meta: { inputTokens: 12, outputTokens: 5, cachedReadTokens: 8 },
      usage: { inputTokens: 31, cachedWriteTokens: 2 } });
  }
});
`;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeGrok = join(dir, "grok.mjs");
  writeFileSync(fakeGrok, FAKE_GROK, { mode: 0o755 });
  const script = permissionAdapterScript("grok-acp");
  const launch = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, [script, "--grok", fakeGrok, "--cwd", dir, ...args], {
      env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const done = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
    return { child, done };
  };
  return { dir, fakeGrok, launch };
}

describe("grok-acp adapter and model parsing", () => {
  for (const [mode, status] of [
    ["absent", "relay"], ["skill", "relay"], ["complete", "complete"], ["user_paused", "paused"], ["back_off_paused", "paused"],
    ["blocked", "blocked"], ["budget_limited", "budgetLimited"], ["replaced", "blocked"],
  ]) {
    it(`negotiates /goal and waits for xAI updates (${mode})`, async t => {
      const { launch, dir } = fixture(t);
      const file = join(dir, "prompt.txt");
      writeFileSync(file, "Check CSV");
      const { code, stdout, stderr } = await launch(["--goal", "--prompt-file", file], { GROK_TEST_GOAL: mode }).done;
      assert.equal(code, 0, stderr);
      assert.match(stdout, status === "relay" ? /prompt=Check CSV/ : /native started/);
      assert.match(stdout, new RegExp(`"type":"relay.goal","status":"${status}"`));
      assert.doesNotMatch(stdout, /goal_updated|goal_id/);
    });
  }

  it("runs the staged Grok guest adapter and removes it", { skip: process.platform === "win32" }, async t => {
    const { dir, fakeGrok } = fixture(t);
    const previous = process.env;
    process.env = { ...previous, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: dir };
    try {
      const { launch, dispose } = await stageGuestPermissionAdapter("grok-acp", { execStream: localProcessExecStream }, dir);
      try {
        assert.equal(launch.adapter, "grok-acp");
        const result = await localProcessExecStream(launch.command, [
          ...launch.args, "--grok", fakeGrok, "--cwd", dir, "--trusted", "--prompt", "hi",
        ], { cwd: dir, signal: AbortSignal.timeout(5000) });
        assert.equal(result.exit_code, 0, result.stderr);
        assert.match(result.stdout, /--always-approve stdio; prompt=hi/);
      } finally {
        await dispose();
      }
      assert.equal(existsSync(launch.args[0]!), false);
    } finally {
      process.env = previous;
    }
  });

  it("parses grok models output", () => {
    const output = [
      "You are logged in with grok.com.",
      "",
      "Default model: grok-4.7",
      "",
      "Available models:",
      "  * grok-4.7 (default)",
      "  - grok-4.7-build-fast",
      "  - grok-4.6",
    ].join("\n");
    assert.deepEqual(grokListedModels(output), ["grok-4.7", "grok-4.7-build-fast", "grok-4.6"]);
    const encoded = `list\t${Buffer.from(output, "utf8").toString("base64")}\n`;
    assert.deepEqual(parseAgentModels("grok", encoded), ["grok-4.7", "grok-4.7-build-fast", "grok-4.6"]);
  });

  it("ignores the signed-out Grok catalog and default", async () => {
    const output = "You are not authenticated.\n\nDefault model: default\n\nAvailable models:\n  * default (default)\n";
    const encoded = `list\t${Buffer.from(output).toString("base64")}\n`;
    const defaults = { grok: "grok-4.7" };
    assert.deepEqual(parseAgentModels("grok", encoded), []);
    assert.deepEqual(await discoverAgentModels(
      async () => ({ exit_code: 0, stdout: encoded, stderr: "" }), ["grok"], undefined, undefined, undefined, defaults,
    ), {});
    assert.deepEqual(defaults, {});
  });

  it("runs a prompt through grok agent --no-leader stdio and emits Relay NDJSON", async (t) => {
    const { dir, launch } = fixture(t);
    const promptFile = join(dir, "prompt.txt");
    writeFileSync(promptFile, "hi", "utf8");
    const start = (args: string[], model = "grok-4.7") => launch(["--model", model, "--trusted", ...args]).done;
    const { code, stdout, stderr } = await start(["--prompt-file", promptFile]);
    assert.equal(code, 0, stderr);
    const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(events.some((e) => e.type === "relay.runtime.session" && e.session_id === "grok-sess-12345678"));
    assert.ok(events.some((e) => e.type === "relay.runtime.started"));
    assert.ok(events.some((e) => e.type === "text" && e.part?.text === "args=agent --no-leader --always-approve --model grok-4.7 stdio; prompt=hi"));
    assert.deepEqual(events.find((e) => e.type === "relay.runtime.usage")?.usage, { input: 12, output: 5, cachedInputTokens: 8, cacheWrite: 2 });

    const placeholder = await start(["--prompt", "hi"], "default");
    assert.equal(placeholder.code, 0, placeholder.stderr);
    assert.match(placeholder.stdout, /args=agent --no-leader --always-approve stdio; prompt=hi/);

    const rejected = await start(["--prompt", "reject"]);
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.match(rejected.stderr, /Prompt rejected/);
    assert.doesNotMatch(rejected.stdout, /relay\.runtime\.started/);

    const unavailable = await start(["--prompt", "hi"], "unavailable-model");
    assert.equal(unavailable.code, 1);
    const detail = "session/new (-32602): Invalid params. Cannot use this model: unavailable-model. Available models: grok-4.7";
    assert.equal(unavailable.stderr.trim(), `Grok Build ACP: ${detail}`);
    assert.ok(unavailable.stdout.includes(detail));
    assert.doesNotMatch(unavailable.stdout, /relay\.runtime\.(session|started)/);
  });

  for (const [mode, id, loadOnly] of [["resume", "known-session", false], ["load", "known-session", true], ["chat load", "chat-session", false]] as const) {
    it(`restores a saved session with ${mode} and reapplies the pinned model`, async (t) => {
      const { launch } = fixture(t);
      const result = await launch(["--resume", id, "--model", "grok-4.7", "--effort", "high", "--prompt", "continue"],
        { GROK_TEST_LOAD_ONLY: loadOnly ? "1" : undefined }).done;
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes(`"session_id":"${id}"`));
      assert.doesNotMatch(result.stdout, /REPLAYED HISTORY/);
      assert.match(result.stdout, /--reasoning-effort high .*prompt=continue; resumed model=grok-4\.7; effort=high/);
    });
  }

  it("rejects an unavailable pinned model before prompting a restored session", async (t) => {
    const { launch } = fixture(t);
    const result = await launch(["--resume", "known-session", "--model", "unavailable-model", "--prompt", "continue"]).done;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /session\/set_config_option .*unknown model id/);
    assert.doesNotMatch(result.stdout, /relay\.runtime\.started|prompt=continue/);
  });

  it("replays the Thread in a fresh session only after a missing saved Grok session", async (t) => {
    const { dir, fakeGrok } = fixture(t);
    const env = process.env;
    process.env = { ...env, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: dir, RELAY_LOCAL_PERMISSION_POLICY: "native" };
    try {
      const state = {
        ...initialAgentState("continue work"),
        permission_prompt: permissionAdapterLaunch("grok-acp", { env: {} }),
        prior_conversation: "Full Thread history for the retry",
        resume_mode: "continue" as const,
      };
      state.permission_prompt.args.push("--grok", fakeGrok);
      const options = { execStream: localProcessExecStream, workspacePath: dir };
      const missing = await runAgentNode("grok", { ...state, resume_session_id: "missing-session" }, options);
      assert.equal(missing.last_exit_code, 0, missing.agent_logs?.join("\n"));
      assert.equal(missing.runtime_session_id, "grok-sess-12345678");
      assert.match(missing.agent_logs?.join("\n") ?? "", /Full Thread history for the retry/);
      assert.equal(missing.token_usage?.input, 4);
      assert.equal(missing.token_usage?.cacheRead, 8);

      const busy = await runAgentNode("grok", { ...state, resume_session_id: "busy-session" }, options);
      assert.equal(busy.last_exit_code, 1);
      assert.equal(busy.runtime_session_id, "busy-session");
      assert.match(busy.agent_logs?.join("\n") ?? "", /Session is in use/);
    } finally {
      process.env = env;
    }
  });

  it("withdraws an open approval before starting an interrupted turn's follow-up", async (t) => {
    const { launch } = fixture(t);
    const posted: DaemonNodeEvent[] = [];
    const broker = await startPermissionBroker({
      backendUrl: "http://fixture.invalid", sandboxId: "fixture-computer", token: "fixture-token",
      command: { id: "fixture-command", runId: "fixture-run", sessionId: "fixture-thread", agent: "grok" },
      fetchFn: async () => Response.json({ status: "pending" }),
      postEvent: async (event) => { posted.push(event); },
      pollIntervalMs: 10,
    });
    const { child, done } = launch(["--prompt", "await-approval"], broker.env);
    const ready = () => broker.liveMessages.listening && posted.some((event) => event.type === "run.permission_requested");
    try {
      const deadline = Date.now() + 5_000;
      while (!ready() && Date.now() < deadline) await delay(10);
      assert.ok(ready());
      const delivery = await Promise.race([broker.liveMessages.deliver("message-1", "follow-up"), delay(1_000, "pending", { ref: false })]);
      assert.deepEqual(delivery, { outcome: "delivered", delivery: "interrupt" });
      const result = await done;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /prompt=follow-up/);
      const requested = posted.find((event) => event.type === "run.permission_requested");
      assert.ok(posted.some((event) => event.type === "run.permission_withdrawn" && event.requestId === requested?.request.id));
    } finally {
      child.kill();
      await broker.close();
      await done;
    }
  });
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { grokListedModels, parseAgentModels } from "../src/agent-models.js";
import { permissionAdapterScript } from "../src/permission-adapters/index.js";

const FAKE_GROK = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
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
          sessionCapabilities: { resume: {} },
        },
      },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-sess-12345678" } });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/prompt") {
    if (msg.params.prompt[0].text === "reject") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Prompt rejected" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "args=" + args.join(" ") + "; prompt=" + msg.params.prompt[0].text } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 5 } },
    });
  }
});
`;

describe("grok-acp adapter and model parsing", () => {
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

  it("runs a prompt through grok agent --no-leader stdio and emits Relay NDJSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-grok-acp-"));
    try {
      const fakeGrok = join(dir, "grok.mjs");
      const promptFile = join(dir, "prompt.txt");
      writeFileSync(fakeGrok, FAKE_GROK, "utf8");
      writeFileSync(promptFile, "hi", "utf8");
      chmodSync(fakeGrok, 0o755);

      const script = permissionAdapterScript("grok-acp");
      const launch = async (promptArgs: string[]) => {
        const child = spawn(
          process.execPath,
          [script, "--grok", fakeGrok, "--cwd", dir, "--model", "grok-4.7", "--trusted", ...promptArgs],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
        return { code, stdout, stderr };
      };
      const { code, stdout, stderr } = await launch(["--prompt-file", promptFile]);
      assert.equal(code, 0, stderr);
      const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(events.some((e) => e.type === "relay.runtime.session" && e.session_id === "grok-sess-12345678"));
      assert.ok(events.some((e) => e.type === "relay.runtime.started"));
      assert.ok(events.some((e) => e.type === "text" && e.part?.text === "args=agent --no-leader --always-approve --model grok-4.7 stdio; prompt=hi"));

      const rejected = await launch(["--prompt", "reject"]);
      assert.equal(rejected.code, 1, rejected.stderr);
      assert.match(rejected.stderr, /Prompt rejected/);
      assert.doesNotMatch(rejected.stdout, /relay\.runtime\.started/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

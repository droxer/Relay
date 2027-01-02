// Run from the repository root with the backend Python environment and built packages.
// Inspect the real launch plans without starting CLIs or reading user credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { AGENT_REGISTRY } from "../../packages/relay-core/dist/agents.js";
import { permissionAdapterLaunch } from "../../packages/relay-daemon/dist/permission-adapters/index.js";

const backend = JSON.parse(execFileSync("python", ["-c", `
import json
from typing import get_args
from relay.core.models import AgentName
from relay.core.thread_attachments import IMAGE_ATTACHMENT_AGENTS
print(json.dumps({"names": get_args(AgentName), "images": IMAGE_ATTACHMENT_AGENTS}))
`], { cwd: "backend", encoding: "utf8" }));

process.env.RELAY_RUN_AS_CURRENT_USER = "1";
process.env.RELAY_LOCAL_PERMISSION_POLICY = "native";
const contracts = {
  claude: ["claude-mcp", "follow-up"],
  codex: ["codex-app-server", "steer"],
  pi: ["pi-extension", "steer"],
  opencode: ["opencode-acp", "interrupt"],
  antigravity: ["antigravity-acp", "steer"],
  grok: ["grok-acp", "interrupt"],
};
assert.deepEqual(Object.keys(AGENT_REGISTRY).sort(), backend.names.sort());
assert.deepEqual(Object.keys(contracts).sort(), backend.names);
assert.deepEqual(Object.values(AGENT_REGISTRY).filter(a => a.nativeImageInput).map(a => a.name).sort(), backend.images.sort());

for (const [name, [adapter, delivery]] of Object.entries(contracts)) {
  const runtime = AGENT_REGISTRY[name];
  assert.equal(runtime.name, name);
  assert.deepEqual(runtime.permissionPrompts, { kind: "adapter", adapter }, name);
  assert.deepEqual(runtime.liveMessages, { kind: "adapter", delivery }, name);
  const launch = permissionAdapterLaunch(adapter, { env: {} });
  for (const script of [launch.args[0], launch.liveLauncher?.args[0]].filter(Boolean)) {
    execFileSync(process.execPath, ["--check", script]);
  }
  const command = runtime.buildCommand({
    task_goal: "Compatibility check", agent_logs: [], last_exit_code: 0,
    agent_failures: {}, permission_prompt: launch,
  }, "/workspace");
  assert.ok(command.includes(launch.args[0]), name + " omitted its permission adapter");
  for (const source of [runtime.preflight.command(), command]) {
    assert.ok(source.trim(), name + " generated an empty command");
    execFileSync("bash", ["-n"], { input: source });
  }
  console.log(name, adapter, delivery, "OK");
}

// Replay terminal events in fragments, as the daemon receives them. Measure
// CPU time so runner scheduling delays do not count as rendering work.
function outputEvent(name, text) {
  switch (name) {
    case "claude":
      return { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
    case "codex":
      return { type: "item.completed", item: { type: "agent_message", text } };
    case "pi":
      return { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } };
    default:
      // OpenCode, Antigravity and Grok share the ACP update translator.
      return { type: "text", part: { type: "text", text } };
  }
}

for (const [name, runtime] of Object.entries(AGENT_REGISTRY)) {
  const renderer = runtime.createRenderer();
  const chunks = Array.from({ length: 5000 }, (_, i) => `chunk-${i}`);
  const lines = chunks.map(chunk => JSON.stringify(outputEvent(name, chunk + " ")) + "\n");
  const start = process.cpuUsage();
  const output = lines.map(line => renderer.feed(line.slice(0, 12)) + renderer.feed(line.slice(12))).join("");
  const elapsed = process.cpuUsage(start);
  const ms = (elapsed.user + elapsed.system) / 1000;
  assert.doesNotMatch(output, /"type":/);
  assert.deepEqual(output.match(/chunk-\d+/g), chunks, name);
  console.log(name, "5000 events", ms, "CPU ms");
  assert.ok(ms < 200, name + " exceeded the 200 ms CPU budget");
}

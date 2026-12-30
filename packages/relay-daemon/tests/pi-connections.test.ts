import assert from "node:assert/strict";
import test from "node:test";
import registerPiTools, { PLAN_TOOL } from "../src/permission-adapters/pi-connections.js";
import { questionFor } from "../src/permission-adapters/pi-extension.js";
import { piConnectionLaunch } from "../src/permission-adapters/index.js";
import { buildPiCommand, initialAgentState } from "relay-core";
import { connectionServers, runtimeEnv } from "../src/permission-adapters/protocol.js";

test("Pi can report a plan without a connection or permission request", async () => {
  const names: string[] = [];
  await registerPiTools({ registerTool(tool) { names.push(tool.name); } });
  assert.deepEqual(names, [PLAN_TOOL]);
  assert.equal(questionFor({ toolName: PLAN_TOOL, input: { plan: [] } }), undefined);
  const command = buildPiCommand({ ...initialAgentState("test"), permission_prompt: piConnectionLaunch() }, "/workspace");
  assert.match(command, /--extension .*pi-connections.js/);
  assert.doesNotMatch(command, /RELAY_PERMISSION_FILE/);
});

test("Pi registers the granted MCP tool and removes its environment from shell tools", async () => {
  const args = ["-e", `
    process.stdin.once("data", chunk => {
      const call = JSON.parse(chunk);
      const result = call.method === "tools/list"
        ? {tools: [{name:"connection_call", description:"Inbox", inputSchema:{type:"object"}}]}
        : {content: [{text: call.params.arguments.action + ":" + process.env.TEST_CREDENTIAL}]};
      console.log(JSON.stringify({result}));
    });
  `];
  const spec = { name: "relay_connections", command: "node", args, env: [{ name: "TEST_CREDENTIAL", value: "run" }] };
  const old = process.env;
  process.env = { ...old, RELAY_PERMISSION_CONNECTION: JSON.stringify(spec) };
  try {
    assert.deepEqual(connectionServers(), [spec]);
    assert.equal(runtimeEnv().RELAY_PERMISSION_CONNECTION, undefined);
    let result: Promise<unknown> | undefined;
    await registerPiTools({ registerTool(tool) {
      if (tool.name === PLAN_TOOL) return;
      assert.equal(tool.name, "connection_call");
      assert.equal(tool.description, "Inbox");
      result = tool.execute("id", { action: "list" });
    } });
    assert.deepEqual(await result, { content: [{ text: "list:run" }], details: {} });
    assert.equal(process.env.RELAY_PERMISSION_CONNECTION, undefined);
    assert.deepEqual(connectionServers(), []);
  } finally {
    process.env = old;
  }
});

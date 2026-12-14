import assert from "node:assert/strict";
import test from "node:test";
import registerConnections from "../src/permission-adapters/pi-connections.js";
import { connectionServers, runtimeEnv } from "../src/permission-adapters/protocol.js";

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
    await registerConnections({ registerTool(tool) {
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

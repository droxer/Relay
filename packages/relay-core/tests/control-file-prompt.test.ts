import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_NAMES, getAgent, initialAgentState } from "../src/index.js";

for (const workspace of ["/workspace", "/Users/ada/linked project/", "C:\\work\\linked project"]) {
  for (const agent of AGENT_NAMES) {
    test(`${agent} prompts anchor control files in ${workspace} without mutating state`, () => {
      const previous = process.env;
      process.env = { PATH: previous.PATH, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_LOCAL_PERMISSION_POLICY: "trusted" };
      try {
        const support = getAgent(agent).permissionPrompts;
        assert.equal(support.kind, "adapter");
        if (support.kind !== "adapter") return;
        const state = {
          ...initialAgentState("report"),
          round_result_file: ".relay/round-result-own.json",
          next_steps_file: ".relay/next-steps-own.json",
          permission_prompt: { adapter: support.adapter, command: "node", args: ["adapter.js"], env: {} },
        };
        const before = structuredClone(state);
        const inputs: string[] = [];
        getAgent(agent).buildCommand(state, workspace, undefined, text => { inputs.push(text); return "/tmp/input"; });
        const prompt = inputs.join("\n").replace(/\\\\/g, "\\"); // Claude stages JSON input.
        const root = workspace.replace(/[\\/]+$/, "");
        const separator = workspace.startsWith("C:") ? "\\" : "/";
        for (const name of ["round-result-own", "next-steps-own"]) {
          assert.ok(prompt.includes(`${root}${separator}.relay${separator}${name}.json`), prompt);
        }
        assert.deepEqual(state, before);
      } finally { process.env = previous; }
    });
  }
}

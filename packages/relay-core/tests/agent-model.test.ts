import { buildGrokCommand, buildAntigravityCommand } from "../src/commands.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildClaudeCommand, buildCodexCommand, buildOpenCodeCommand, buildPiCommand, customModelEndpointAgents, initialAgentState,
} from "../src/index.js";

function withEnv(env: Record<string, string>, action: () => void): void {
  const previous = process.env;
  process.env = { PATH: previous.PATH, ...env };
  try { action(); } finally { process.env = previous; }
}

const pinned = { ...initialAgentState("task"), agent_model: "pinned-model" };
const MANAGED_ENV = {
  OPENAI_MODEL: "env-openai", ANTHROPIC_MODEL: "env-claude", PI_MODEL: "env-pi",
};

test("a pinned agent model replaces the daemon's env default on every runtime", () => withEnv(MANAGED_ENV, () => {
  assert.match(buildCodexCommand(pinned), /'-m' 'pinned-model'|-m pinned-model/);
  assert.match(buildClaudeCommand(pinned), /--model'? '?pinned-model/);
  assert.match(buildPiCommand(pinned), /--model'? '?pinned-model/);
  for (const build of [buildCodexCommand, buildClaudeCommand, buildPiCommand, buildOpenCodeCommand]) {
    assert.doesNotMatch(build(pinned), /env-(openai|claude|pi)/);
  }
}));

test("without a pinned model the env default still applies", () => withEnv(MANAGED_ENV, () => {
  const state = initialAgentState("task");
  assert.match(buildCodexCommand(state), /env-openai/);
  assert.match(buildClaudeCommand(state), /env-claude/);
}));

test("a local node honors a pinned model but not the daemon's env default", () => withEnv(
  { ...MANAGED_ENV, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: "/user/home" },
  () => {
    assert.match(buildClaudeCommand(pinned), /pinned-model/);
    assert.match(buildCodexCommand(pinned), /pinned-model/);
    assert.doesNotMatch(buildClaudeCommand(initialAgentState("task")), /env-claude/);
  },
));

const LOCAL = { RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: "/user/home" };

test("pi keeps the node's provider for a bare pin but not for a provider-qualified one", () => withEnv(
  { PI_PROVIDER: "anthropic", PI_MODEL: "env-pi", PI_API_KEY: "key" },
  () => {
    assert.match(buildPiCommand(pinned), /--provider'? '?anthropic/);
    const qualified = buildPiCommand({ ...pinned, agent_model: "openai/gpt-5" });
    assert.doesNotMatch(qualified, /--provider/);
    assert.match(qualified, /--model'? '?openai\/gpt-5/);
  },
));

test("a local pi node never forces a provider, so a qualified pin behaves as on a managed node", () => withEnv(
  { ...LOCAL, PI_PROVIDER: "anthropic" },
  () => {
    const command = buildPiCommand({ ...pinned, agent_model: "openai/gpt-5" });
    assert.doesNotMatch(command, /--provider/);
    assert.match(command, /--model'? '?openai\/gpt-5/);
  },
));

test("codex behind a custom endpoint gets the pin as -m and no env model override", () => withEnv(
  { OPENAI_BASE_URL: "https://dashscope.example/v1", OPENAI_MODEL: "env-openai", OPENAI_API_KEY: "key" },
  () => {
    const command = buildCodexCommand(pinned);
    assert.match(command, /'-m' 'pinned-model'|-m pinned-model/);
    assert.doesNotMatch(command, /env-openai/);
    assert.match(command, /dashscope/);
  },
));

test("custom model endpoints are reported for the runtimes whose base URL is overridden", () => {
  withEnv({ OPENAI_BASE_URL: "https://proxy.example/v1" }, () => {
    assert.deepEqual(customModelEndpointAgents(), ["codex"]);
  });
  withEnv({ ...LOCAL, ANTHROPIC_BASE_URL: "https://proxy.example" }, () => {
    assert.deepEqual(customModelEndpointAgents(), ["claude"]);
  });
  withEnv({}, () => {
    assert.deepEqual(customModelEndpointAgents(), []);
  });
});

test("a base URL naming the vendor's own API is not a custom endpoint", () => {
  withEnv({ ...LOCAL, ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, () => {
    assert.deepEqual(customModelEndpointAgents(), []);
  });
  withEnv({ ...LOCAL, ANTHROPIC_BASE_URL: "HTTPS://API.ANTHROPIC.COM/" }, () => {
    assert.deepEqual(customModelEndpointAgents(), []);
  });
  withEnv({ OPENAI_BASE_URL: "https://api.openai.com/v1" }, () => {
    assert.deepEqual(customModelEndpointAgents(), []);
  });
  withEnv({ OPENAI_BASE_URL: "https://api.openai.com.proxy.example/v1" }, () => {
    assert.deepEqual(customModelEndpointAgents(), ["codex"]);
  });
});

test("Codex passes effort independently of the model on local and managed runs", () => {
  for (const env of [LOCAL, MANAGED_ENV]) withEnv(env, () => {
    const state = initialAgentState("task");
    assert.doesNotMatch(buildCodexCommand(state), /model_reasoning_effort/);
    assert.match(buildCodexCommand({ ...state, reasoning_effort: "high" }), /model_reasoning_effort="high"/);
    assert.match(buildCodexCommand({ ...pinned, reasoning_effort: "xhigh" }), /model_reasoning_effort="xhigh"/);
  });
});

test("effort reaches runtime flags and model variants", () => withEnv(MANAGED_ENV, () => {
  const state = { ...pinned, reasoning_effort: "high" };
  assert.match(buildClaudeCommand(state), /--effort'? '?high/);
  assert.match(buildPiCommand(state), /--thinking'? '?high/);
  assert.match(buildOpenCodeCommand(state), /pinned-model#high/);
  const launch = { command: "node", args: ["adapter"], env: {} };
  assert.match(buildGrokCommand({ ...state, permission_prompt: { ...launch, adapter: "grok-acp" } }), /--effort'? '?high/);
  const agy = { ...state, agent_model: "gemini-4-neon-low", permission_prompt: { ...launch, adapter: "antigravity-acp" as const } };
  assert.match(buildAntigravityCommand(agy), /gemini-4-neon-high/);
  assert.match(buildAntigravityCommand({ ...agy, reasoning_effort: undefined }), /gemini-4-neon-low/);
}));

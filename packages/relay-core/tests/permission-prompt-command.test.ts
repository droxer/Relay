import assert from "node:assert/strict";
import { test } from "node:test";
import { buildClaudeCommand, buildCodexCommand, buildPiCommand, getAgent, initialAgentState } from "../src/index.js";

function withEnv(env: Record<string, string>, action: () => void): void {
  const previous = process.env;
  process.env = { PATH: previous.PATH, ...env };
  try { action(); } finally { process.env = previous; }
}

const LOCAL = { RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: "/user/home" };
const launch = {
  adapter: "claude-mcp" as const,
  command: "/usr/local/bin/node",
  args: ["/opt/relay/dist/permission-prompt-server.js"],
  env: { RELAY_PERMISSION_FILE: "/tmp/relay-perm-x/broker.json" },
};
const prompted = { ...initialAgentState("task"), permission_prompt: launch };

/** Reads the single shell word that follows `flag` in a shellCommand string. */
function shellWordAfter(command: string, flag: string): string | undefined {
  const start = command.indexOf(`${flag} `);
  if (start < 0) return undefined;
  const rest = command.slice(start + flag.length + 1);
  if (!rest.startsWith("'")) return rest.split(" ")[0];
  let word = "";
  let index = 1;
  while (index < rest.length) {
    if (rest.startsWith("'\\''", index)) {
      word += "'";
      index += 4;
    } else if (rest[index] === "'") {
      return word;
    } else {
      word += rest[index++];
    }
  }
  return undefined;
}

test("a native local Claude run routes permission prompts to Relay's MCP server", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand(prompted);
  assert.equal(shellWordAfter(command, "--permission-prompt-tool"), "mcp__relay__approve");
  const config = JSON.parse(shellWordAfter(command, "--mcp-config") ?? "null");
  assert.deepEqual(config, {
    mcpServers: { relay: { type: "stdio", command: launch.command, args: launch.args, env: launch.env } },
  });
  assert.doesNotMatch(command, /bypassPermissions/);
  // The variadic --mcp-config is closed by --add-dir before the prompt.
  assert.ok(command.indexOf("--mcp-config") < command.indexOf("--add-dir"));
}));

test("native local Claude without a broker keeps its plain headless command", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand(initialAgentState("task"));
  assert.doesNotMatch(command, /--permission-prompt-tool|--mcp-config/);
}));

test("trusted local and BoxLite Claude runs never add a permission prompt", () => {
  withEnv({ ...LOCAL, RELAY_LOCAL_PERMISSION_POLICY: "trusted" }, () => {
    const command = buildClaudeCommand(prompted);
    assert.doesNotMatch(command, /--permission-prompt-tool|--mcp-config/);
    assert.match(command, /bypassPermissions/);
  });
  withEnv({}, () => {
    const command = buildClaudeCommand(prompted);
    assert.doesNotMatch(command, /--permission-prompt-tool|--mcp-config/);
    assert.match(command, /bypassPermissions/);
  });
});

test("other runtimes ignore another adapter's launch", () => withEnv(LOCAL, () => {
  for (const build of [buildCodexCommand, buildPiCommand]) {
    assert.equal(build(prompted), build(initialAgentState("task")));
  }
  const codexLaunch = { ...launch, adapter: "codex-app-server" as const, args: ["/opt/relay/dist/codex-app-server.js"] };
  const codexState = { ...initialAgentState("task"), permission_prompt: codexLaunch };
  assert.equal(buildClaudeCommand(codexState), buildClaudeCommand(initialAgentState("task")));
}));

const codexLaunch = {
  adapter: "codex-app-server" as const,
  command: "/usr/local/bin/node",
  args: ["/opt/relay/dist/permission-adapters/codex-app-server.js"],
  env: { RELAY_PERMISSION_FILE: "/tmp/relay-perm-x/broker.json" },
};
const codexPrompted = { ...initialAgentState("task"), permission_prompt: codexLaunch, agent_model: "gpt-pinned", resume_session_id: "01a1479f-47fd-75c3-8178-9c48c983d4e0" };

test("a native local Codex run goes through the app-server adapter instead of codex exec", () => withEnv(LOCAL, () => {
  const command = buildCodexCommand(codexPrompted, "/work/space");
  assert.match(buildCodexCommand({ ...codexPrompted, reasoning_effort: "high" }), /--effort high/);
  assert.match(command, /export RELAY_PERMISSION_FILE=\/tmp\/relay-perm-x\/broker\.json && /);
  assert.match(command, /\/usr\/local\/bin\/node \/opt\/relay\/dist\/permission-adapters\/codex-app-server\.js --cwd \/work\/space --model gpt-pinned --resume 01a1479f-47fd-75c3-8178-9c48c983d4e0 -- '/);
  assert.doesNotMatch(command, /codex'? exec|--dangerously-bypass/);
  assert.match(command, /< \/dev\/null$/);
}));

test("Codex keeps codex exec byte-for-byte without its adapter, and under trusted or BoxLite", () => {
  withEnv(LOCAL, () => {
    const plain = { ...codexPrompted, permission_prompt: undefined };
    assert.equal(buildCodexCommand({ ...codexPrompted, permission_prompt: launch }, "/w"), buildCodexCommand(plain, "/w"));
    assert.match(buildCodexCommand(plain, "/w"), /codex .*exec resume --json/);
  });
  for (const env of [{ ...LOCAL, RELAY_LOCAL_PERMISSION_POLICY: "trusted" }, {}]) {
    withEnv(env, () => {
      const plain = { ...codexPrompted, permission_prompt: undefined };
      assert.equal(buildCodexCommand(codexPrompted, "/w"), buildCodexCommand(plain, "/w"));
      assert.match(buildCodexCommand(codexPrompted, "/w"), /--dangerously-bypass-approvals-and-sandbox/);
    });
  }
});

test("runtimes declare how local permissions are handled", () => {
  assert.deepEqual(getAgent("claude").permissionPrompts, { kind: "adapter", adapter: "claude-mcp" });
  assert.deepEqual(getAgent("codex").permissionPrompts, { kind: "adapter", adapter: "codex-app-server" });
  assert.deepEqual(getAgent("opencode").permissionPrompts, { kind: "adapter", adapter: "opencode-acp" });
  assert.deepEqual(getAgent("pi").permissionPrompts, { kind: "adapter", adapter: "pi-extension" });
  assert.deepEqual(getAgent("antigravity").permissionPrompts, { kind: "adapter", adapter: "antigravity-acp" });
});

const liveLaunch = { ...launch, liveLauncher: { command: "/usr/local/bin/node", args: ["/opt/relay/dist/permission-adapters/claude-stream.js"] } };

test("a Claude run that can take live messages starts through the launcher with stream-json input", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand({ ...initialAgentState("task"), permission_prompt: liveLaunch }, "/work/space");
  assert.match(command, /export CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1/);
  // The launcher reads the broker's address; Claude itself gets it only in its MCP config.
  assert.match(command, /export RELAY_PERMISSION_FILE=\/tmp\/relay-perm-x\/broker\.json && /);
  assert.match(command, /\/usr\/local\/bin\/node \/opt\/relay\/dist\/permission-adapters\/claude-stream\.js --prompt '[^]*' -- claude -p /);
  assert.match(command, /--input-format stream-json/);
  assert.equal(shellWordAfter(command, "--permission-prompt-tool"), "mcp__relay__approve");
  assert.match(command, /< \/dev\/null$/);
}));

test("an image run hands its prepared message file to the launcher", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand({
    ...initialAgentState("task"),
    permission_prompt: liveLaunch,
    input_images: [{ path: "/work/space/.relay/img.png", mediaType: "image/png" }],
  }, "/work/space");
  assert.match(command, /claude-stream\.js --input-file \/work\/space\/\.relay\/img\.png\.message\.json -- claude -p /);
  assert.equal(command.match(/--input-format stream-json/g)?.length, 1);
}));

test("Claude without a live launcher keeps its plain command", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand(prompted, "/work/space");
  assert.doesNotMatch(command, /claude-stream|--input-format/);
}));

test("every runtime declares how a live message reaches it", () => {
  assert.deepEqual(getAgent("claude").liveMessages, { kind: "adapter", delivery: "follow-up" });
  assert.deepEqual(getAgent("codex").liveMessages, { kind: "adapter", delivery: "steer" });
  assert.deepEqual(getAgent("pi").liveMessages, { kind: "adapter", delivery: "steer" });
  assert.deepEqual(getAgent("opencode").liveMessages, { kind: "adapter", delivery: "interrupt" });
  assert.deepEqual(getAgent("antigravity").liveMessages, { kind: "adapter", delivery: "steer" });
  assert.deepEqual(getAgent("grok").liveMessages, { kind: "adapter", delivery: "interrupt" });
});

/** The `--allowedTools` rules up to the next flag. */
function allowedToolRules(command: string): string[] {
  const start = command.indexOf("--allowedTools ");
  if (start < 0) return [];
  const rest = command.slice(start + "--allowedTools ".length);
  return rest.slice(0, rest.indexOf("--add-dir")).trim().split(" ").map((word) => word.replace(/^'|'$/g, ""));
}

const reporting = {
  ...initialAgentState("task"),
  skill_paths: ["/Users/ada/.relay/managed-skills/views/v1/skills/karpathy"],
  round_result_file: ".relay/round-result.json",
  next_steps_file: ".relay/next-steps.json",
};

test("a native local Claude run may read its skills and write its report without asking", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand(reporting, "/Users/ada/work/");
  assert.deepEqual(allowedToolRules(command), [
    "Read(//Users/ada/.relay/managed-skills/views/v1/skills/karpathy/**)",
    "Edit(//Users/ada/work/.relay/round-result.json)",
    "Edit(//Users/ada/work/.relay/next-steps.json)",
  ]);
  // The variadic --allowedTools is closed by --add-dir before the prompt.
  assert.ok(command.indexOf("--allowedTools") < command.indexOf("--add-dir"));
}));

test("Windows paths keep their drive in Claude's root-anchored rule form", () => withEnv(LOCAL, () => {
  const command = buildClaudeCommand({ ...reporting, skill_paths: ["C:\\Users\\ada\\skills\\x"] }, "C:\\work");
  assert.deepEqual(allowedToolRules(command), ["Read(//C:/Users/ada/skills/x/**)", "Edit(//C:/work/.relay/round-result.json)", "Edit(//C:/work/.relay/next-steps.json)"]);
}));

test("a relative Relay path is refused rather than anchored at the wrong root", () => withEnv(LOCAL, () => {
  assert.throws(() => buildClaudeCommand({ ...reporting, skill_paths: ["skills/x"] }, "/w"), /must be absolute/);
}));

test("a run with nothing of Relay's to touch, or one that bypasses permissions, adds no rules", () => {
  withEnv(LOCAL, () => assert.doesNotMatch(buildClaudeCommand(initialAgentState("task"), "/w"), /--allowedTools/));
  withEnv({ ...LOCAL, RELAY_LOCAL_PERMISSION_POLICY: "trusted" }, () => assert.doesNotMatch(buildClaudeCommand(reporting, "/w"), /--allowedTools/));
  withEnv({}, () => assert.doesNotMatch(buildClaudeCommand(reporting, "/w"), /--allowedTools/));
});

test("report generation cannot inherit trusted execution, an interactive broker or a resumed conversation", () => {
  withEnv({ ...LOCAL, RELAY_LOCAL_PERMISSION_POLICY: "trusted" }, () => {
    const state = { ...prompted, automation_report: true, resume_session_id: "previous-session" };
    const codex = buildCodexCommand(state);
    const claude = buildClaudeCommand(state);
    const pi = buildPiCommand(state);
    for (const command of [codex, claude, pi]) {
      assert.doesNotMatch(command, /bypass|previous-session|permission-prompt-server/);
    }
    assert.match(codex, /read-only/);
    assert.match(codex, /features.shell_tool=false/);
    assert.match(claude, /--strict-mcp-config/);
    assert.match(claude, /--tools/);
    assert.match(pi, /--no-tools/);
    assert.match(pi, /--no-extensions/);
  });
});

test("discussion runtimes stage only the topic and keep the pinned model without trusted tools", () => {
  withEnv({ ...LOCAL, RELAY_LOCAL_PERMISSION_POLICY: "trusted" }, () => {
    const state = { ...prompted, automation_report: true, task_goal: "Discussion 1\nIt's private",
      agent_model: "pinned", resume_session_id: "previous-session", skill_paths: ["/secret-skill"] };
    for (const agent of ["opencode", "antigravity"] as const) {
      let input = "";
      const command = getAgent(agent).buildCommand(state, "/w", undefined, text => {
        input = text;
        return "/staged";
      });
      assert.match(command, /--model pinned/);
      assert.match(command, /< \/staged/);
      assert.doesNotMatch(command, /--auto|--trusted|dangerously|previous-session|permission-prompt-server|secret-skill|private/);
      if (agent === "opencode") {
        assert.equal(input, state.task_goal);
        assert.match(command, /--standalone/);
        assert.match(command, /"action":"\*","resource":"\*","effect":"deny"/);
      } else {
        assert.deepEqual(JSON.parse(input), { event: "user", message: { content: state.task_goal } });
        assert.match(command, /--input-format stream-json/);
        assert.deepEqual(JSON.parse(shellWordAfter(command, "--settings")!).permissions.deny,
          ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "command(*)", "unsandboxed(*)", "mcp(*)"]);
      }
    }
  });
});

test("Claude defaults to teams for work only and honors opt-out", () => {
  withEnv(LOCAL, () => {
    assert.match(buildClaudeCommand(prompted), /export CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1/);
    assert.doesNotMatch(buildClaudeCommand({ ...prompted, automation_report: true }), /EXPERIMENTAL_AGENT_TEAMS/);
    assert.doesNotMatch(buildCodexCommand(initialAgentState("task")), /EXPERIMENTAL_AGENT_TEAMS/);
  });
  withEnv({ ...LOCAL, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "0" }, () => {
    assert.match(buildClaudeCommand(prompted), /export CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0/);
  });
});

test("a native goal never falls through to exec or resumes a previous thread", () => withEnv(LOCAL, () => {
  const criteria = ["Check Ada's CSV", "Pass the tests"];
  const goal = { driver: "codex" as const, criteria, goalId: "g", iteration: 1, deadlineMs: Date.now() + 10000, evaluate: true };
  const fresh = { ...initialAgentState("fix CSV"), goal_mode: goal, permission_prompt: codexLaunch };
  assert.equal(shellWordAfter(buildCodexCommand(fresh), "--goal"), criteria.join("\n"));
  assert.throws(() => buildCodexCommand({ ...codexPrompted, goal_mode: goal }), /fresh/);
  assert.throws(() => buildCodexCommand({ ...fresh, permission_prompt: undefined }), /app-server/);
  const relay = buildCodexCommand({ ...fresh, goal_mode: { ...goal, driver: "relay", maxRounds: 3 }, round_result_run_id: "r" });
  assert.doesNotMatch(relay, /--goal /);
  assert.match(relay, /features\.goals=false/);
  assert.match(relay, /Relay goal 1\/3/);
  assert.match(relay, /goalDecision/);
}));

test("OpenCode gets current-run refs even when Relay feedback mentions a previous run", () => withEnv(LOCAL, () => {
  const command = getAgent("opencode").buildCommand({
    ...initialAgentState("Verify the handoff"),
    permission_prompt: { ...launch, adapter: "opencode-acp" },
    round_result_run_id: "run-2",
    goal_mode: {
      driver: "relay", goalId: "g", iteration: 2, maxRounds: 2, deadlineMs: Date.now() + 10000,
      evaluate: true, criteria: ["Preserve the draft", "Append the receipt"], feedback: "Read the draft from run-1",
    },
  });
  const prompt = shellWordAfter(command, "--prompt") ?? "";
  assert.match(prompt, /Read the draft from run-1/);
  assert.match(prompt, /Each check must have exactly one ref.+current runId/);
  assert.equal(prompt.match(/"refs":\["run-2"\]/g)?.length, 2);
  assert.doesNotMatch(command, /--goal /);
}));

test("a Claude goal is a fresh slash command on both stream input paths", () => withEnv(LOCAL, () => {
  const goal = { driver: "claude" as const, criteria: ["Check CSV"], goalId: "g", iteration: 1, deadlineMs: Date.now() + 10000, evaluate: true };
  const state = { ...initialAgentState("fix CSV"), goal_mode: goal, permission_prompt: liveLaunch, round_result_run_id: "r" };
  assert.match(shellWordAfter(buildClaudeCommand(state), "--prompt") ?? "", /^\/goal [^]*goalDecision/);
  let line = "";
  buildClaudeCommand(state, "/workspace", undefined, content => { line = content; return "/workspace/input"; });
  assert.match(JSON.parse(line).message.content[0].text, /^\/goal [^]*goalDecision/);
  assert.throws(() => buildClaudeCommand({ ...state, permission_prompt: undefined }), /stream launcher/);
}));

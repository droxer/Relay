import { CLAUDE_IMAGE_INPUT_SCRIPT } from "./image-input.js";
import { chainCommands, environmentCommand, nativeWindowsExecution } from "./command-execution.js";
import { anthropicModel, openaiModel, piModel, piProvider } from "./env.js";
import { agentWorkspacePath, codexCliConfigOverrides, isLocalAgentExecution, runAsAgent } from "./guest.js";
import {
  agentTaskPrompt,
  claudeTaskPrompt,
  codexTaskPrompt,
  opencodeTaskPrompt,
  piTaskPrompt,
  withControlFilePaths,
} from "./prompts.js";
import { escapeRegExp, shellCommand, shellQuote } from "./shell.js";
import type { PermissionPromptAdapter } from "./agents.js";
import type { AgentState, PermissionPromptLaunch, PiOutputMode, StageAgentInput } from "./state.js";
import { isResumableSessionId } from "./runtime-session.js";
import { codexConnectionArgs, connectionServer } from "./connection-tools.js";

/** Only a well-formed id is ever placed on a command line. */
function resumeId(state: AgentState): string | undefined {
  return isResumableSessionId(state.resume_session_id) ? state.resume_session_id : undefined;
}

const RESUME_NOTE = "[Resumed run] Your previous run of this task was interrupted before it finished. "
  + "This conversation is that run. Check what you already completed and continue from there; do not start over.\n\n";

const CONTINUE_NOTE = "[Continued conversation] This conversation is your earlier work in this thread. "
  + "Anything that happened since your last turn follows; build on what you already did rather than starting over.\n\n";

function withResumeNote(prompt: string, state: AgentState): string {
  if (!resumeId(state)) return prompt;
  return (state.resume_mode === "continue" ? CONTINUE_NOTE : RESUME_NOTE) + prompt;
}

/** A report consumes only the supplied evidence. Never inherit trusted execution,
 * native conversations, approval brokers, work tools, or managed skills. */
function reportCommand(agent: "codex" | "claude" | "pi", state: AgentState, workspacePath?: string, stage?: StageAgentInput): string {
  const args = agentArgv(agent);
  if (agent === "codex") {
    args.push(...codexCliConfigOverrides(state.agent_model, state.reasoning_effort), "exec", "--json", "--ephemeral", "--skip-git-repo-check",
      "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "-c", "features.shell_tool=false", "-c", "features.multi_agent=false",
      "-c", "web_search=disabled", "-c", "mcp_servers={}");
  } else if (agent === "claude") {
    args.push("-p", "--bare", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands",
      "--verbose", "--output-format", "stream-json");
  } else {
    args.push("--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--mode", "json", "-p");
  }
  const model = runtimeModel(state.agent_model, agent === "codex" ? openaiModel : agent === "claude" ? anthropicModel : piModel);
  if (model) args.push("--model", model);
  if (agent !== "codex" && state.reasoning_effort) {
    args.push(agent === "pi" ? "--thinking" : "--effort", state.reasoning_effort);
  }
  const stdinFile = stage?.(state.task_goal);
  if (!stdinFile) args.push(state.task_goal);
  else if (agent === "codex") args.push("-");
  return runAsAgent(shellCommand(args, stdinFile ? { stdinFile } : undefined), workspacePath);
}

export function buildCodexCommand(state: AgentState, workspacePath?: string, _outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  if (state.automation_report) return reportCommand("codex", state, workspacePath, stageInput);
  const resume = resumeId(state);
  const prompt = withResumeNote(codexTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath())), state);
  const launch = permissionPromptLaunch(state, "codex-app-server");
  // The runtime must not start a second loop around a Relay-owned assignment.
  const goalConfig = state.goal_mode?.driver === "relay" ? ["-c", "features.goals=false"] : [];
  const goal = state.goal_mode?.driver === "codex" ? state.goal_mode.criteria.join("\n") : undefined;
  if (goal !== undefined && (!launch || !goal.trim() || resume || state.input_images?.length)) {
    throw new Error("A native Codex goal requires a fresh text-only app-server thread.");
  }
  if (launch) {
    const command = codexAppServerCommand(launch, {
      goal, goalConfig, workspacePath, model: state.agent_model, effort: state.reasoning_effort, resume, prompt,
      images: state.input_images, connections: state.connection_tools, stageInput,
    });
    return runAsAgent(withSkillEnv(command, state, "CODEX_HOME"), workspacePath);
  }
  const stdinFile = stageInput?.(prompt);
  const argv = [
    ...codexBaseArgv({ workspacePath, model: state.agent_model, effort: state.reasoning_effort, resume }),
    ...goalConfig,
    ...codexConnectionArgs(state.connection_tools),
    ...(state.input_images ?? []).flatMap((image) => ["--image", image.path]),
    ...(state.input_images?.length ? ["--"] : []),
    ...(resume ? [resume] : []),
    stdinFile ? "-" : prompt,
  ];
  return runAsAgent(withSkillEnv(shellCommand(argv, stdinFile ? { stdinFile } : undefined), state, "CODEX_HOME"), workspacePath);
}

/**
 * `codex exec` never asks for approval, so a run that asks a person goes
 * through the Codex app-server adapter instead. It takes exec's options and
 * prints exec's `--json` stream, so rendering and parsing are unchanged.
 */
function codexAppServerCommand(
  launch: PermissionPromptLaunch,
  { goal, goalConfig, workspacePath, model: pinned, effort, resume, prompt, images, connections, stageInput }: {
    goal?: string; goalConfig: string[]; workspacePath?: string; model?: string; effort?: string; resume?: string;
    prompt: string; images?: AgentState["input_images"]; connections?: AgentState["connection_tools"]; stageInput?: StageAgentInput;
  },
): string {
  const argv = [
    launch.command,
    ...launch.args,
    ...codexCliConfigOverrides(pinned),
    ...goalConfig,
    ...(effort ? ["--effort", effort] : []),
    ...codexConnectionArgs(connections),
    ...(goal ? ["--goal", goal] : []),
    "--cwd",
    workspacePath ?? agentWorkspacePath(),
  ];
  const model = runtimeModel(pinned, openaiModel);
  if (model) argv.push("--model", model);
  if (resume) argv.push("--resume", resume);
  for (const image of images ?? []) argv.push("--image", image.path);
  if (stageInput) argv.push("--prompt-file", stageInput(prompt));
  else argv.push("--", prompt);
  return chainCommands([...envExports(launch.env), shellCommand(argv)]);
}

function envExports(env: Record<string, string>): string[] {
  return Object.entries(env).map(([key, value]) => environmentCommand(key, value, shellQuote));
}

function codexBaseArgv({ workspacePath, model: pinned, effort, resume }: { workspacePath?: string; model?: string; effort?: string; resume?: string } = {}): string[] {
  const workspace = workspacePath ?? agentWorkspacePath();
  const argv = [
    ...agentArgv("codex"),
    ...codexCliConfigOverrides(pinned, effort),
    "-C",
    workspace,
    "exec",
    // `codex exec resume <id> <prompt>` takes the same options as exec.
    ...(resume ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    ...(trustedExecution() ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
  ];
  const model = runtimeModel(pinned, openaiModel);
  if (model) argv.push("-m", model);
  return argv;
}

export function buildClaudeCommand(state: AgentState, workspacePath?: string, _outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  if (state.automation_report) return reportCommand("claude", state, workspacePath, stageInput);
  const prompt = withResumeNote(claudeTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath())), state);
  if (state.goal_mode?.driver === "claude") {
    if (!permissionPromptLaunch(state, "claude-mcp")?.liveLauncher || resumeId(state) || state.input_images?.length) {
      throw new Error("A Claude goal requires a fresh text session with the stream launcher.");
    }
    return buildClaudeInvocation("/goal " + prompt, state, workspacePath, stageInput);
  }
  return buildClaudeInvocation(prompt, state, workspacePath, stageInput);
}
// Scope the experimental setting to Claude work, including the live launcher.
// Print mode currently runs named agents as ordinary subagents.
function runClaude(command: string, workspacePath?: string): string {
  const flag = "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS";
  const enabled = /^(0|false|off)$/i.test(process.env[flag]?.trim() ?? "") ? "0" : "1";
  return runAsAgent(chainCommands([environmentCommand(flag, enabled, shellQuote), command]), workspacePath);
}

function buildClaudeInvocation(
  prompt: string,
  state: AgentState,
  workspacePath?: string,
  stageInput?: StageAgentInput,
): string {
  const workspace = workspacePath ?? agentWorkspacePath();
  const argv = [
    ...agentArgv("claude"),
    "-p",
    ...(trustedExecution() ? ["--permission-mode", "bypassPermissions"] : []),
    // `--mcp-config` is variadic: the `--add-dir` after it ends its values, so
    // it can never swallow the prompt.
    ...claudePermissionPromptArgv(state),
    ...claudeRelayPathArgv(state, workspace),
    "--add-dir",
    workspace,
    "--verbose",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
  ];
  if (state.reasoning_effort) argv.push("--effort", state.reasoning_effort);
  const model = runtimeModel(state.agent_model, anthropicModel);
  if (model) argv.push("--model", model);
  const resume = resumeId(state);
  if (resume) argv.push("--resume", resume);
  const live = permissionPromptLaunch(state, "claude-mcp");
  if (live?.liveLauncher) return buildLiveClaudeInvocation(prompt, argv, state, live, live.liveLauncher, workspacePath, stageInput);
  if (state.input_images?.length) {
    const target = `${state.input_images[0]!.path}.message.json`;
    argv.push("--input-format", "stream-json");
    const prepare = prepareClaudeImages(prompt, state.input_images, target, stageInput);
    return runClaude(withSkillEnv(chainCommands([prepare, shellCommand(argv, { stdinFile: target })]), state, "CLAUDE_CONFIG_DIR"), workspacePath);
  }
  if (stageInput) {
    argv.push("--input-format", "stream-json");
    const stdinFile = stageInput(claudeUserMessage(prompt));
    return runClaude(withSkillEnv(shellCommand(argv, { stdinFile }), state, "CLAUDE_CONFIG_DIR"), workspacePath);
  }
  argv.push(prompt);
  return runClaude(withSkillEnv(shellCommand(argv), state, "CLAUDE_CONFIG_DIR"), workspacePath);
}

/**
 * A run that can take a person's live message: Claude reads stream-json
 * input through the launcher, which writes the prompt (or the prepared image
 * message) first and holds input open until every message has its result.
 * The launcher reads the broker's address from its environment and keeps it
 * from Claude's.
 */
function buildLiveClaudeInvocation(
  prompt: string,
  claudeArgv: string[],
  state: AgentState,
  launch: PermissionPromptLaunch,
  launcher: NonNullable<PermissionPromptLaunch["liveLauncher"]>,
  workspacePath?: string,
  stageInput?: StageAgentInput,
): string {
  const argv = [...claudeArgv, "--input-format", "stream-json", "--replay-user-messages"];
  const run = (input: string[], prepare: string[] = []): string => runClaude(
    withSkillEnv(
      chainCommands([...prepare, ...envExports(launch.env), shellCommand([launcher.command, ...launcher.args, ...input, "--", ...argv])]),
      state,
      "CLAUDE_CONFIG_DIR",
    ),
    workspacePath,
  );
  if (!state.input_images?.length) {
    return run(stageInput ? ["--input-file", stageInput(claudeUserMessage(prompt))] : ["--prompt", prompt]);
  }
  const target = `${state.input_images[0]!.path}.message.json`;
  const prepare = prepareClaudeImages(prompt, state.input_images, target, stageInput);
  return run(["--input-file", target], [prepare]);
}

function claudeUserMessage(prompt: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\n";
}

function prepareClaudeImages(prompt: string, images: NonNullable<AgentState["input_images"]>, target: string, stageInput?: StageAgentInput): string {
  const input = stageInput ? { promptFile: stageInput(prompt) } : { prompt };
  return shellCommand(["node", "-e", CLAUDE_IMAGE_INPUT_SCRIPT, JSON.stringify({ ...input, images, target })]);
}

/** Claude's full name for the `approve` tool of the MCP server named "relay". */
export const CLAUDE_PERMISSION_PROMPT_TOOL = "mcp__relay__approve";

/**
 * Headless Claude denies any tool that needs permission. Under a native local
 * policy the daemon can instead route those prompts to a person through a
 * stdio MCP server; isolated and trusted runs already bypass permissions.
 */
function claudePermissionPromptArgv(state: AgentState): string[] {
  const launch = permissionPromptLaunch(state, "claude-mcp");
  if (!launch && !state.connection_tools) return [];
  const mcpConfig = {
    mcpServers: {
      ...(launch ? { relay: { type: "stdio", command: launch.command, args: launch.args, env: launch.env } } : {}),
      ...(state.connection_tools ? { relay_connections: connectionServer(state.connection_tools) } : {}),
    },
  };
  return [...(launch ? ["--permission-prompt-tool", CLAUDE_PERMISSION_PROMPT_TOOL] : []), "--mcp-config", JSON.stringify(mcpConfig)];
}

/**
 * Files Relay itself hands a native local run: its assigned skills, which live
 * outside the workspace, and its round-result file. Headless Claude refuses a
 * read outside its directories and any write it cannot ask about, and a run
 * that cannot file its report leaves its person a stop with nothing to act on
 * — so these exact paths are allowed up front, and nothing else is.
 */
function claudeRelayPathArgv(state: AgentState, workspace: string): string[] {
  if (trustedExecution()) return [];
  const rules = [
    ...(state.skill_paths ?? []).map((path) => `Read(${claudeAbsoluteRulePath(path)}/**)`),
    ...(state.round_result_file
      ? [`Edit(${claudeAbsoluteRulePath(`${workspace.replace(/[\\/]+$/, "")}/${state.round_result_file}`)})`]
      : []),
    ...(state.next_steps_file
      ? [`Edit(${claudeAbsoluteRulePath(`${workspace.replace(/[\\/]+$/, "")}/${state.next_steps_file}`)})`]
      : []),
  ];
  // `--allowedTools` is variadic; the `--add-dir` after it ends its values.
  return rules.length ? ["--allowedTools", ...rules] : [];
}

/**
 * Claude's permission-rule form of an absolute path: `//` anchors the rule at
 * the filesystem root instead of the project. A Windows path keeps its drive
 * (`//C:/work/...`); a relative path has no such form, so it is refused rather
 * than silently anchored somewhere else.
 */
function claudeAbsoluteRulePath(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  if (!/^(?:\/|[A-Za-z]:\/)/.test(slashed)) throw new Error(`Relay path for a Claude permission rule must be absolute: ${path}`);
  return `//${slashed.replace(/^\//, "")}`;
}

/** The run's adapter launch, when it is this builder's adapter and the run asks a person. */
function permissionPromptLaunch(state: AgentState, adapter: PermissionPromptAdapter): PermissionPromptLaunch | undefined {
  const launch = state.permission_prompt;
  if (!launch || launch.adapter !== adapter || trustedExecution()) return undefined;
  return launch;
}

function connectionLaunch(state: AgentState, launch: PermissionPromptLaunch): PermissionPromptLaunch {
  if (!state.connection_tools) return launch;
  const { command, args, env } = connectionServer(state.connection_tools);
  const server = { name: "relay_connections", command, args,
    env: Object.entries(env).map(([name, value]) => ({ name, value })) };
  // The adapter removes RELAY_PERMISSION_* before starting its ACP child.
  return { ...launch, env: { ...launch.env, RELAY_PERMISSION_CONNECTION: JSON.stringify(server) } };
}

export function buildPiCommand(state: AgentState, workspacePath?: string, outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  if (state.automation_report) return reportCommand("pi", state, workspacePath, stageInput);
  const launch = state.connection_tools || state.permission_prompt?.piToolsOnly
    ? state.permission_prompt : permissionPromptLaunch(state, "pi-extension");
  if (state.connection_tools && launch?.adapter !== "pi-extension") throw new Error("Pi needs the Connections extension.");
  const prompt = piTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath()));
  return buildPiInvocation(prompt, state.skill_paths, workspacePath, state.agent_model, launch && connectionLaunch(state, launch), outputMode, stageInput, state.reasoning_effort);
}
/**
 * Pi has no permission system, so a run that asks a person loads the Pi
 * extension adapter (`--extension <script>`), whose `tool_call` hook puts
 * every command and edit in front of a person. The launch's script rides the
 * pi argv in every fallback command; its env is exported ahead of them and
 * the extension removes it from the process before any tool runs.
 */
function buildPiInvocation(
  prompt: string,
  skillPaths: string[] | undefined,
  workspacePath?: string,
  pinnedModel?: string,
  launch?: PermissionPromptLaunch,
  outputMode?: PiOutputMode,
  stageInput?: StageAgentInput,
  effort?: string,
): string {
  const argv = [...agentArgv("pi"), "--no-session"];
  if (effort) argv.push("--thinking", effort);
  if (launch) argv.push("--extension", launch.args[0]);
  if (skillPaths !== undefined) {
    argv.push("--no-skills");
    for (const path of skillPaths) argv.push("--skill", path);
  }
  // A provider-qualified pin ("openai/gpt-5") names its own provider; adding
  // the node's --provider would make Pi read it as a custom id of that one.
  const provider = isLocalAgentExecution() || isProviderQualified(pinnedModel) ? undefined : piProvider();
  if (provider) argv.push("--provider", provider);
  const model = runtimeModel(pinnedModel, piModel);
  if (model) argv.push("--model", model);
  const input = stageInput ? { stdinFile: stageInput(prompt) } : undefined;
  const message = input ? [] : [prompt];
  const jsonCommand = shellCommand([...argv, "--mode", "json", ...message], input);
  const streamingCommand = shellCommand([...argv, "-P", ...message], input);
  const printCommand = shellCommand([...argv, "-p", ...message], input);
  const supportsJsonMode =
    "pi --help 2>&1 | grep -Eq '(^|[[:space:]])--mode([=,[:space:]]|$)'";
  const supportsStreamingPrint =
    "pi --help 2>&1 | grep -Eq '(^|[[:space:]])(-P|--print-streaming)([=,[:space:]]|$)'";
  const invocation = outputMode
    ? { json: jsonCommand, streaming: streamingCommand, print: printCommand }[outputMode]
    : nativeWindowsExecution()
    ? `const help = await relayRun(["pi", "--help"], { capture: true, allowFailure: true });
       if (/(^|\\s)--mode([=,\\s]|$)/m.test(help.stdout + help.stderr)) { ${jsonCommand}; }
       else if (/(^|\\s)(-P|--print-streaming)([=,\\s]|$)/m.test(help.stdout + help.stderr)) { ${streamingCommand}; }
       else { ${printCommand}; }`
    : `if ${supportsJsonMode}; then ${jsonCommand}; elif ${supportsStreamingPrint}; then ${streamingCommand}; else ${printCommand}; fi`;
  return runAsAgent(
    launch ? chainCommands([...envExports(launch.env), invocation]) : invocation,
    workspacePath,
  );
}

function isProviderQualified(model: string | undefined): boolean {
  return Boolean(model?.includes("/"));
}

function withSkillEnv(command: string, state: AgentState, allowedKey: string): string {
  if (isLocalAgentExecution()) return command;
  const value = state.skill_env?.[allowedKey];
  return value === undefined ? command : `export ${allowedKey}=${shellQuote(value)} && ${command}`;
}

// OpenCode CLI. `opencode run --format json` prints the NDJSON stream that
// OpenCodeStreamRenderer reads; the ACP adapter prints the same lines.
export function buildOpenCodeCommand(state: AgentState, workspacePath?: string, _outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  const selectedModel = state.reasoning_effort && state.agent_model
    ? `${state.agent_model}#${state.reasoning_effort}` : state.agent_model;
  if (state.automation_report) {
    // A private server reads this turn's policy even when a shared service is running.
    const permissions = [{ action: "*", resource: "*", effect: "deny" }];
    const config = { agents: { "relay-discussion": { mode: "primary", description: "Discussion", permissions } } };
    const argv = [...agentArgv("opencode"), "run", "--standalone", "--format", "json", "--agent", "relay-discussion"];
    if (selectedModel) argv.push("--model", selectedModel);
    if (!stageInput) argv.push("--", state.task_goal);
    const run = shellCommand(argv, stageInput ? { stdinFile: stageInput(state.task_goal) } : undefined);
    return runAsAgent(chainCommands([...envExports({ OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }), run]), workspacePath);
  }
  const prompt = opencodeTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath()));
  const launch = permissionPromptLaunch(state, "opencode-acp");
  const goal = state.goal_mode?.driver === "opencode";
  if (goal && (!launch || resumeId(state) || state.input_images?.length)) {
    throw new Error("An OpenCode goal requires a fresh text-only ACP session.");
  }
  if (launch) return buildOpenCodeAcpInvocation(connectionLaunch(state, launch), prompt, goal ? state.goal_mode?.criteria.join("\n") : undefined, workspacePath, state.agent_model, stageInput, state.reasoning_effort);
  // `opencode run` never waits for an answer: a tool that needs approval
  // hangs the run. A native local run must reach the adapter, so without one
  // the run is refused here rather than started headless.
  if (!trustedExecution()) {
    throw new Error("OpenCode cannot ask a person on this run: its permission adapter is not attached.");
  }
  return buildOpenCodeRunInvocation(prompt, workspacePath, selectedModel, stageInput, state.connection_tools);
}

/** Trusted runs only: `--auto` approves every tool that is not explicitly denied. */
function buildOpenCodeRunInvocation(prompt: string, workspacePath?: string, pinnedModel?: string, stageInput?: StageAgentInput, connections?: AgentState["connection_tools"]): string {
  // A shared service may have been started with another run's configuration.
  const argv = [...agentArgv("opencode"), "run", "--format", "json", "--thinking", "--auto",
    ...(connections ? ["--standalone"] : [])];
  const model = runtimeModel(pinnedModel, () => undefined);
  if (model) argv.push("--model", model);
  if (!stageInput) argv.push("--", prompt);
  const run = shellCommand(argv, stageInput ? { stdinFile: stageInput(prompt) } : undefined);
  if (!connections) return runAsAgent(run, workspacePath);
  const spec = connectionServer(connections);
  const config = { mcp: { relay_connections: {
    type: "local", command: [spec.command, ...spec.args], environment: spec.env, enabled: true,
  } } };
  return runAsAgent(chainCommands([...envExports({ OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }), run]), workspacePath);
}

/** A native run that asks a person drives `opencode acp` through the OpenCode adapter. */
function buildOpenCodeAcpInvocation(
  launch: PermissionPromptLaunch,
  prompt: string,
  goal: string | undefined,
  workspacePath?: string,
  pinnedModel?: string,
  stageInput?: StageAgentInput,
  effort?: string,
): string {
  const argv = [launch.command, ...launch.args, "--cwd", workspacePath ?? agentWorkspacePath()];
  if (goal) argv.push("--goal", goal);
  if (effort) argv.push("--effort", effort);
  const model = runtimeModel(pinnedModel, () => undefined);
  if (model) argv.push("--model", model);
  if (stageInput) argv.push("--prompt-file", stageInput(prompt));
  else argv.push("--prompt", prompt);
  return runAsAgent(chainCommands([...envExports(launch.env), shellCommand(argv)]), workspacePath);
}

export function buildAntigravityCommand(state: AgentState, workspacePath?: string, _outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  // ACP selects Antigravity effort through the catalog's full model ID.
  const selectedModel = state.reasoning_effort && state.agent_model
    ? state.agent_model.replace(/-(none|low|medium|high|xhigh|max)$/, `-${state.reasoning_effort}`) : state.agent_model;
  if (state.automation_report) {
    // ACP cannot take per-session settings. Keep the deny rules local to this process.
    const deny = ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "command(*)", "unsandboxed(*)", "mcp(*)"];
    const argv = [...agentArgv("agy"), "--no-server", "--disable-slash-commands", "--output-format", "stream-json",
      "--settings", JSON.stringify({ permissions: { deny } })];
    if (selectedModel) argv.push("--model", selectedModel);
    if (stageInput) argv.push("--input-format", "stream-json");
    else argv.push("-p", state.task_goal);
    const stdinFile = stageInput?.(JSON.stringify({ event: "user", message: { content: state.task_goal } }) + "\n");
    return runAsAgent(shellCommand(argv, stdinFile ? { stdinFile } : undefined), workspacePath);
  }
  const launch = state.permission_prompt && connectionLaunch(state, state.permission_prompt);
  if (launch?.adapter !== "antigravity-acp") throw new Error("Antigravity requires its ACP launcher.");
  const prompt = withResumeNote(agentTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath())), state);
  const argv = [launch.command, ...launch.args, "--cwd", workspacePath ?? agentWorkspacePath()];
  if (state.goal_mode?.driver === "antigravity") {
    if (resumeId(state) || state.input_images?.length) throw new Error("An Antigravity goal requires a fresh text session.");
    argv.push("--goal");
  }
  if (stageInput) argv.push("--prompt-file", stageInput(prompt));
  else argv.push("--prompt", prompt);
  if (selectedModel) argv.push("--model", selectedModel);
  const resume = resumeId(state);
  if (resume) argv.push("--resume", resume);
  if (trustedExecution()) argv.push("--trusted");
  for (const image of state.input_images ?? []) argv.push("--image", `${image.mediaType}:${image.path}`);
  return runAsAgent(chainCommands([...envExports(launch.env), shellCommand(argv)]), workspacePath);
}

export function buildGrokCommand(state: AgentState, workspacePath?: string, _outputMode?: PiOutputMode, stageInput?: StageAgentInput): string {
  const launch = state.permission_prompt && connectionLaunch(state, state.permission_prompt);
  if (launch?.adapter !== "grok-acp") throw new Error("Grok Build requires its ACP launcher.");
  const goal = state.goal_mode?.driver === "grok";
  if (goal && (resumeId(state) || state.input_images?.length)) throw new Error("A Grok Build goal requires a fresh text session.");
  const prompt = withResumeNote(agentTaskPrompt(withControlFilePaths(state, workspacePath ?? agentWorkspacePath())), state);
  const argv = [launch.command, ...launch.args, "--cwd", workspacePath ?? agentWorkspacePath()];
  if (stageInput) argv.push("--prompt-file", stageInput(prompt));
  else argv.push("--prompt", prompt);
  if (goal) argv.push("--goal");
  if (state.agent_model) argv.push("--model", state.agent_model);
  if (state.reasoning_effort) argv.push("--effort", state.reasoning_effort);
  const resume = resumeId(state);
  if (resume) argv.push("--resume", resume);
  if (trustedExecution()) argv.push("--trusted");
  for (const image of state.input_images ?? []) argv.push("--image", `${image.mediaType}:${image.path}`);
  return runAsAgent(chainCommands([...envExports(launch.env), shellCommand(argv)]), workspacePath);
}

export function buildPiPreflightCommand(): string {
  if (nativeWindowsExecution()) return runAsAgent(`
    await relayRun(["node", "--version"]);
    await relayRun(["pi", "--version"]);
    const models = await relayRun(["pi", "--list-models"], { capture: true });
    if (/^No models available/m.test(models.stdout + models.stderr)) throw Error((models.stdout + models.stderr).trim());
  `);
  const listModelsArgv = ["pi", "--list-models"];
  const provider = isLocalAgentExecution() ? undefined : piProvider();
  const model = isLocalAgentExecution() ? undefined : piModel();
  let modelCheck: string;
  if (model && provider) {
    listModelsArgv.push(`${provider} ${model}`);
    const listModelsCommand = shellCommand(listModelsArgv);
    const modelRowPattern = shellQuote(
      `^${escapeRegExp(provider)}[[:space:]]+${escapeRegExp(model)}([[:space:]]|$)`,
    );
    modelCheck = [
      `model_output=$(${listModelsCommand} 2>&1)`,
      'printf "%s\\n" "$model_output"',
      `printf "%s\\n" "$model_output" | grep -E ${modelRowPattern}`,
    ].join("; ");
  } else {
    // With no provider signed in, `pi --list-models` still exits 0 and says
    // "No models available"; surface that line as the failure detail.
    modelCheck = [
      `model_output=$(${shellCommand(listModelsArgv)} 2>&1) || { printf "%s\\n" "$model_output" >&2; exit 1; }`,
      `if printf "%s\\n" "$model_output" | grep -q '^No models available'; then printf "%s\\n" "$model_output" >&2; exit 1; fi`,
    ].join("; ");
  }
  // No `command -v pi`: a missing pi must fail `pi --version` with bash's 127
  // so the daemon reads it as not installed. The braces keep the model check's
  // `;` from running after an earlier step has failed.
  return runAsAgent(["node --version", "pi --version", `{ ${modelCheck}; }`].join(" && "));
}

/**
 * A model the agent pins wins everywhere, local execution included — the owner
 * chose it for this agent. Otherwise the daemon's env default applies, except
 * on a local node, which keeps the user's own CLI configuration.
 */
function runtimeModel(pinned: string | undefined, envDefault: () => string | undefined): string | undefined {
  if (pinned) return pinned;
  return isLocalAgentExecution() ? undefined : envDefault();
}

function agentArgv(agent: string): string[] {
  return isLocalAgentExecution() ? [agent] : ["stdbuf", "-oL", "-eL", agent];
}

/** BoxLite is already isolated. Local execution preserves native policy by default. */
function trustedExecution(): boolean {
  if (!isLocalAgentExecution()) return true;
  const policy = process.env.RELAY_LOCAL_PERMISSION_POLICY ?? "native";
  if (policy !== "native" && policy !== "trusted") throw new Error(`Invalid local permission policy: ${policy}`);
  return policy === "trusted";
}

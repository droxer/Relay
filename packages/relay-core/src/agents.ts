import { nativeWindowsExecution } from "./command-execution.js";
import {
  buildAntigravityCommand,
  buildClaudeCommand,
  buildCodexCommand,
  buildGrokCommand,
  buildOpenCodeCommand,
  buildPiCommand,
  buildPiPreflightCommand,
} from "./commands.js";
import { runAsAgent } from "./guest.js";
import {
  ClaudeStreamRenderer,
  CodexStreamRenderer,
  OpenCodeStreamRenderer,
  PiStreamRenderer,
} from "./renderers.js";
import type { AgentName, AgentState, PiOutputMode, StageAgentInput } from "./state.js";

export const GROK_MODELS_SIGNED_OUT = "You are not authenticated.";
const GROK_SIGN_IN_MESSAGE = "Authentication required. Run `grok login` on this Computer.";

/** Minimal contract every stream renderer satisfies: feed a chunk, get display text. */
export interface StreamRenderer {
  feed(chunk: string): string;
  /** Some CLIs report a final failure in their stream while exiting zero. */
  runFailure?(): string | undefined;
}

export type SkillDelivery =
  | { kind: "prompt-paths" }
  | { kind: "config-dir"; envVar: string; subdir: string; skillsSubpath: string }
  | { kind: "skills-dir-flag"; flag: string }
  | { kind: "skill-path-flag"; flag: string; disableDiscoveryFlag: string };

/**
 * The translator between a runtime's own approval protocol and Relay's
 * permission broker. Claude mounts its adapter as an MCP server, Codex and
 * OpenCode run theirs in place of their CLI, and Pi loads its adapter as an
 * extension (`--extension <script>`): the launch's script is handed to `pi`
 * rather than run by node.
 */
export type PermissionPromptAdapter = "claude-mcp" | "codex-app-server" | "opencode-acp" | "pi-extension" | "antigravity-acp" | "grok-acp";

/** Whether a local, native-policy run of this runtime can ask a person before a tool use. */
export type PermissionPromptSupport = { kind: "none" } | { kind: "adapter"; adapter: PermissionPromptAdapter };

/**
 * What a message a person sends into a live run does, through the run's adapter:
 * - `steer`: joins the turn in progress at its next step (Codex `turn/steer`,
 *   Pi `sendUserMessage(…, { deliverAs: "steer" })`).
 * - `follow-up`: the runtime finishes its turn, then answers the message in the
 *   same process and session (Claude's stream-json input queue).
 * - `interrupt`: the turn in progress stops and the message starts the next one
 *   in the same session (OpenCode ACP `session/cancel` + `session/prompt`).
 * None of them ends the process, so the runtime keeps its full context.
 */
export type LiveMessageDelivery = "steer" | "follow-up" | "interrupt";

/** Whether a live run of this runtime can take a message before it exits. Only adapter-launched runs can. */
export type LiveMessageSupport = { kind: "none" } | { kind: "adapter"; delivery: LiveMessageDelivery };

export interface AgentDefinition {
  name: AgentName;
  /** Human-facing name used in readiness output and avatars. */
  displayName: string;
  /** Single-character avatar initial for the web UI. */
  initial: string;
  /** Consecutive-failure budget before the workflow halts retries for this agent. */
  maxFailures: number;
  /** Script for commandExecution(): native Node on local Windows, Bash elsewhere. */
  buildCommand(state: AgentState, workspacePath?: string, piOutputMode?: PiOutputMode, stageInput?: StageAgentInput): string;
  createRenderer(): StreamRenderer;
  /** Label shown for the run artifact/log header. */
  label: string;
  /** Whether the daemon must provision guest auth files before this agent can run. */
  needsGuestAuth: boolean;
  nativeImageInput: boolean;
  skillDelivery: SkillDelivery;
  /** How live permission prompts reach a person on a local, native-policy run. */
  permissionPrompts: PermissionPromptSupport;
  /** Whether to launch through the permission adapter even without a broker. */
  adapterRequiredForExecution?: true;
  /** How a message reaches a live run; the same adapter that carries its permission prompts carries it. */
  liveMessages: LiveMessageSupport;
  preflight: { label: string; command(): string };
}

export const AGENT_REGISTRY: Record<AgentName, AgentDefinition> = {
  claude: {
    name: "claude",
    nativeImageInput: true,
    displayName: "Claude Code",
    initial: "C",
    maxFailures: 3,
    buildCommand: buildClaudeCommand,
    createRenderer: () => new ClaudeStreamRenderer(),
    label: "Claude Code",
    needsGuestAuth: false,
    // Project skills remain additive to this isolated per-run config directory.
    skillDelivery: {
      kind: "config-dir",
      envVar: "CLAUDE_CONFIG_DIR",
      subdir: ".claude",
      skillsSubpath: "skills",
    },
    // Claude asks through its --permission-prompt-tool MCP hook.
    permissionPrompts: { kind: "adapter", adapter: "claude-mcp" },
    // `-p --input-format stream-json` queues a mid-turn message and answers it
    // as the next turn of the same session (verified on Claude Code 2.1.323).
    liveMessages: { kind: "adapter", delivery: "follow-up" },
    preflight: {
      label: "Claude Code auth",
      command: () => runAsAgent(
        nativeWindowsExecution()
          ? 'await relayRun(process.env.ANTHROPIC_API_KEY ? ["claude", "--version"] : ["claude", "auth", "status"]);'
          : 'if [ -n "${ANTHROPIC_API_KEY:-}" ]; then claude --version; else claude auth status; fi',
      ),
    },
  },
  pi: {
    name: "pi",
    nativeImageInput: false,
    displayName: "Pi",
    initial: "π",
    maxFailures: 2,
    buildCommand: buildPiCommand,
    createRenderer: () => new PiStreamRenderer(),
    label: "Pi",
    needsGuestAuth: true,
    // Pi keeps explicit --skill paths when --no-skills disables discovery.
    skillDelivery: {
      kind: "skill-path-flag",
      flag: "--skill",
      disableDiscoveryFlag: "--no-skills",
    },
    // Pi has no permission system of its own, so the extension gives it the
    // posture Claude's default has: every command and edit asks a person;
    // reads pass.
    permissionPrompts: { kind: "adapter", adapter: "pi-extension" },
    // The extension calls `pi.sendUserMessage(text, { deliverAs: "steer" })` (Pi 0.73.1).
    liveMessages: { kind: "adapter", delivery: "steer" },
    preflight: { label: "Pi coding agent", command: buildPiPreflightCommand },
  },
  codex: {
    name: "codex",
    nativeImageInput: true,
    displayName: "Codex",
    initial: "X",
    maxFailures: 2,
    buildCommand: buildCodexCommand,
    createRenderer: () => new CodexStreamRenderer(),
    label: "Codex",
    needsGuestAuth: true,
    // CODEX_HOME/skills is isolated; project/admin skill discovery stays additive.
    skillDelivery: {
      kind: "config-dir",
      envVar: "CODEX_HOME",
      subdir: ".codex",
      skillsSubpath: "skills",
    },
    // `codex exec` never asks; approvals exist only over `codex app-server`.
    permissionPrompts: { kind: "adapter", adapter: "codex-app-server" },
    // app-server's `turn/steer` adds input to the active turn (codex-cli 0.171.0).
    liveMessages: { kind: "adapter", delivery: "steer" },
    preflight: {
      label: "Codex auth",
      command: () => runAsAgent(
        nativeWindowsExecution()
          ? 'await relayRun(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY ? ["codex", "--version"] : ["codex", "login", "status"]);'
          : 'if [ -n "${OPENAI_API_KEY:-}${CODEX_API_KEY:-}" ]; then codex --version; else codex login status; fi',
      ),
    },
  },
  opencode: {
    name: "opencode",
    nativeImageInput: false,
    displayName: "OpenCode",
    initial: "O",
    maxFailures: 2,
    buildCommand: buildOpenCodeCommand,
    createRenderer: () => new OpenCodeStreamRenderer(),
    label: "OpenCode",
    // OpenCode keeps its login in its own data directory; the run reads it
    // from the native home, so no guest auth files are provisioned here.
    needsGuestAuth: false,
    skillDelivery: { kind: "prompt-paths" },
    // OpenCode asks through `opencode acp`'s session/request_permission. Its
    // `always` choice is never sent: the broker grants one approval at a time.
    permissionPrompts: { kind: "adapter", adapter: "opencode-acp" },
    // ACP has no steer: `session/cancel` ends the turn and `session/prompt`
    // continues the same session with the message.
    liveMessages: { kind: "adapter", delivery: "interrupt" },
    preflight: { label: "OpenCode", command: () => runAsAgent(nativeWindowsExecution() ? 'await relayRun(["opencode", "--version"]); await relayRun(["opencode", "auth", "list"], { capture: true, discardStdout: true });' : "opencode --version && opencode auth list > /dev/null") },
  },
  antigravity: {
    name: "antigravity",
    nativeImageInput: true,
    displayName: "Google Antigravity",
    initial: "A",
    maxFailures: 2,
    buildCommand: buildAntigravityCommand,
    createRenderer: () => new OpenCodeStreamRenderer("Google Antigravity"),
    label: "Google Antigravity",
    needsGuestAuth: false,
    skillDelivery: { kind: "prompt-paths" },
    permissionPrompts: { kind: "adapter", adapter: "antigravity-acp" },
    adapterRequiredForExecution: true,
    liveMessages: { kind: "adapter", delivery: "steer" },
    preflight: {
      label: "Google Antigravity sign-in",
      command: () => runAsAgent(nativeWindowsExecution()
        ? 'await relayRun(["agy", "acp", "--help"], { capture: true, discardStdout: true }); await relayRun(["agy", "models"], { capture: true, discardStdout: true });'
        : "agy acp --help < /dev/null > /dev/null && agy models < /dev/null > /dev/null"),
    },
  },
  grok: {
    name: "grok",
    nativeImageInput: true,
    displayName: "Grok Build",
    initial: "G",
    maxFailures: 2,
    buildCommand: buildGrokCommand,
    createRenderer: () => new OpenCodeStreamRenderer("Grok Build"),
    label: "Grok Build",
    needsGuestAuth: false,
    skillDelivery: { kind: "prompt-paths" },
    permissionPrompts: { kind: "adapter", adapter: "grok-acp" },
    adapterRequiredForExecution: true,
    liveMessages: { kind: "adapter", delivery: "interrupt" },
    preflight: {
      label: "Grok Build sign-in",
      command: () => runAsAgent(nativeWindowsExecution()
        ? `await relayRun(["grok", "agent", "stdio", "--help"], { capture: true, discardStdout: true });
const { stdout } = await relayRun(["grok", "models"], { capture: true });
if (stdout.trimStart().startsWith(${JSON.stringify(GROK_MODELS_SIGNED_OUT)})) throw new Error(${JSON.stringify(GROK_SIGN_IN_MESSAGE)});`
        : `grok agent stdio --help < /dev/null > /dev/null && models=$(grok models < /dev/null) &&
case "$models" in
  '${GROK_MODELS_SIGNED_OUT}'*) printf '%s\\n' '${GROK_SIGN_IN_MESSAGE}' >&2; exit 1 ;;
esac`),
    },
  },
};

export const AGENT_NAMES = Object.keys(AGENT_REGISTRY) as AgentName[];

export function isAgentName(value: unknown): value is AgentName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(AGENT_REGISTRY, value);
}

export function getAgent(name: AgentName): AgentDefinition {
  return AGENT_REGISTRY[name];
}

/** Comma-separated agent list for user-facing prompts, e.g. "claude, pi, codex, opencode". */
export function agentNameList(): string {
  return AGENT_NAMES.join(", ");
}

import type { PermissionPromptAdapter } from "./agents.js";
import type { AgentOutputSink } from "./format.js";
import type { TokenUsage } from "./token-usage.js";
import type { CodexCollaborationEvent } from "./codex-collaboration.js";

export type AgentName = "claude" | "pi" | "codex" | "opencode" | "antigravity" | "grok";
export type { AgentOutputSink };

export const AGENT_USER = "agent";
export const GUEST_WORKSPACE = "/workspace";

export interface ProjectSetupBrief {
  file: string;
  intent: string;
  goal?: string;
  candidates: Array<{ agentId: string; name: string; executorKind?: string; defaultRole?: string; roleLevel?: string; personality?: string }>;
  roles: string[];
  roleLevels?: string[];
  previousProposal?: Record<string, unknown>;
  /** `plan` drafts only the next tasks of a project that has its crew. */
  mode?: "setup" | "plan";
  /** A plan round's view of the project's unfinished tasks. */
  openTasks?: Array<{ id: string; number?: number; title: string; status?: string; prerequisiteTaskIds?: string[] }>;
}

export interface AgentState {
  goal_mode?: {
    goalId: string;
    driver: "relay" | "codex" | "claude" | "antigravity" | "opencode" | "grok";
    criteria: string[];
    iteration: number;
    maxRounds?: number;
    deadlineMs: number;
    evaluate: boolean;
    feedback?: string;
    open?: string[];
  };
  native_goal_status?: string;
  /** Files materialized by the daemon, in the runtime filesystem. */
  input_images?: Array<{ path: string; mediaType: string }>;
  task_attachment_files?: Array<{ filename: string; path: string }>;
  task_goal: string;
  automation_report?: boolean;
  agent_logs: string[];
  last_exit_code: number;
  /** Per-agent consecutive failure counts; absent entries mean zero. */
  agent_failures: Partial<Record<AgentName, number>>;
  token_usage?: TokenUsage;
  /** Compatibility with commands prepared before conversation unification. */
  prior_agent_bridge?: string;
  /** Rendered transcript of earlier conversation turns on this session, if any. */
  prior_conversation?: string;
  /** Latest handoff note for the current turn, if any. */
  prior_handoff_note?: string;
  /** Display name of the selected logical agent identity. */
  agent_display_name?: string;
  /** Durable personality profile for the selected logical agent identity. */
  agent_instructions?: string;
  /** Model the selected logical agent pins; absent means the runtime default. */
  agent_model?: string;
  reasoning_effort?: string;
  /** Resume this runtime conversation instead of starting a new one. */
  resume_session_id?: string;
  /**
   * Why the conversation resumes: `interrupted` (the default) retries a run
   * that was cut off; `continue` is this agent's next turn in the same thread,
   * which reads `resume_prior_conversation` in place of the full transcript.
   */
  resume_mode?: "interrupted" | "continue";
  /**
   * What happened in the thread after the resumed conversation's last turn.
   * Only a `continue` resume reads it; a resume that falls back to a fresh
   * conversation reads `prior_conversation` and the bridge instead.
   */
  resume_prior_conversation?: string;
  /** The runtime conversation this run used, as reported by its CLI. */
  runtime_session_id?: string;
  runtime_input_unconfirmed?: true;
  /** The job this run is doing within its team, e.g. "reviewer". */
  agent_role?: string;
  agent_sdlc_stage?: string;
  /** Optional seniority level for the role, e.g. "junior" or "senior". */
  agent_role_level?: string;
  /** Concrete scope owned by this member within the shared team goal. */
  assignment_brief?: string;
  /** The project this run works in: name, goal, crew, and standing context,
   *  rendered by the backend from the round's pinned project snapshot. */
  project_brief?: string;
  /** Tokenless MCP fallback available to every managed run. */
  relay_mcp?: { toolCommand: string };
  workspace_scope?: { computerId: string; projectId?: string; taskId?: string; automationId?: string; legacyLayout?: "thread" | "node-root" };
  project_manager?: { isBot?: boolean; projectId: string; agentId: string; bindingRevision: number; toolCommand?: string };
  /** Read-only Relay MCP access for a roster member other than the Project Bot. */
  project_reader?: { projectId: string; agentId: string; bindingRevision: number; toolCommand?: string };
  /** Stable conductor-owned delegated-subtask identity. */
  work_item_id?: string;
  /** Authority that assigned this work item. */
  delegation_authority?: "conductor";
  /** Work items that must be complete before this one is eligible. */
  depends_on_work_item_ids?: string[];
  /** Semantic kind used by the conductor's work graph. */
  work_kind?: "coordination" | "discussion" | "planning" | "implementation" | "verification" | "review" | "repair" | "synthesis";
  /** Explicit collaboration phase for this assignment. */
  team_phase?: "discussion" | "execution" | "review";
  /**
   * Workspace-relative control file where this run states whether the task is
   * finished, e.g. ".relay/round-result.json". Only set when the daemon can
   * read it back; absent means nothing will consume what the agent writes.
   */
  work_result_required?: boolean;
  delegation_candidates?: Array<{ agentId: string; name: string; role?: string; roleLevel?: string; sdlcStage?: string; executorKind?: AgentName }>;
  delegation_return?: string;
  consultation_return?: string;
  work_messages?: Array<Record<string, unknown>>;
  work_question?: string;
  work_revalidation_note?: string;
  work_acceptance_criteria?: string[];
  work_expected_outputs?: string[];
  work_predecessor_results?: Record<string, unknown>;
  team_plan_candidates?: Array<{ agentId: string; role?: string; sdlcStage?: string; responsibility?: string; required: boolean }>;
  /** Present on a project setup round: what the owner asked for, the agents
   *  the proposal may staff, and where to write the proposal. */
  project_setup?: ProjectSetupBrief;
  round_result_file?: string;
  /** Older servers still require a report even on an ordinary successful exit. */
  optional_completion_report?: boolean;
  /** A direct Task ends with the Agent's final answer unless it signals a stop or handoff. */
  task_decision_only?: boolean;
  /** Present for a Custom Workflow step. Only legacy steps require named outputs. */
  workflow_expected_outputs?: string[];
  /** Set by the daemon to reject a verdict belonging to another run. */
  round_result_run_id?: string;
  /**
   * Workspace-relative control file where the run may suggest what its person
   * is likely to ask next, e.g. ".relay/next-steps.json". The thread offers
   * them as one-click replies once the turn ends.
   */
  next_steps_file?: string;
  /**
   * Why the lead was handed the turn back: a teammate's run failed and this
   * run is the bounded chance to fix the cause before the pipeline resumes.
   */
  repair_note?: string;
  /**
   * Workspace-relative handoff notes, e.g. ".relay/threads/<threadId>/HANDOFF.md"
   * or ".relay/threads/<routineId>/HANDOFF.md" shared by automation runs. The
   * transcript is capped, so this is what carries decisions past the point
   * where earlier turns are elided.
   */
  progress_file?: string;
  /**
   * Workspace-relative deliverables directory: `artifacts` for a thread or
   * task, `artifacts/<taskId>` for an automation occurrence sharing its
   * automation's directory. Unset when the workspace is the deliverable
   * location itself (see `deliverables_in_workspace`).
   */
  artifacts_dir?: string;
  /** The workspace itself holds deliverables (a project); there is no `artifacts/`. */
  deliverables_in_workspace?: boolean;
  /**
   * Personal home subdir (slash-separated, under the shared thread workspace)
   * for this run's logical agent, e.g. "agents/agent-<b64>". Runs execute at
   * the thread workspace root; this names the agent's private area.
   */
  agent_home_subdir?: string;
  /**
   * Paths selected by managed skill delivery. Undefined leaves CLI discovery
   * unmanaged; an empty array is an explicitly managed empty grant set.
   */
  skill_paths?: string[];
  /** Managed assignment metadata keyed by the materialized skill directory. */
  skill_assignments?: Record<string, { slug: string; mode: "required" | "optional" }>;
  /** Per-run config directories. Command builders accept only their declared key. */
  skill_env?: Record<string, string>;
  /** Daemon-issued run credential for bounded service tools; never a provider token. */
  connection_tools?: { url: string; token: string };
  /**
   * Runtime adapter launch supplied by the daemon. Antigravity always uses
   * its ACP adapter. Native local runs attach a broker for permission requests.
   */
  permission_prompt?: PermissionPromptLaunch;
}

/**
 * How a runtime reaches the run's permission broker: one launch for the run's
 * adapter (`command args…` with `env`, the broker socket and secret). Claude
 * mounts it as an MCP server; Codex run it in place of their CLI; Pi
 * loads `args[0]` as an extension and never runs `command`.
 */
export interface PermissionPromptLaunch {
  adapter: PermissionPromptAdapter;
  /** Standalone Pi tools extension without a permission broker (trusted execution). */
  piToolsOnly?: true;
  command: string;
  args: string[];
  env: Record<string, string>;
  /**
   * For a runtime whose CLI reads its prompt once (Claude): the launcher that
   * runs the CLI with its input held open, so a person's live message can
   * reach the run (`command args… -- <cli argv>`). Absent, the run takes none.
   */
  liveLauncher?: { command: string; args: string[] };
}

export type PiOutputMode = "json" | "streaming" | "print";

/** Stages private input and returns its path inside the execution environment. */
export type StageAgentInput = (text: string) => string;

export interface AgentRunOptions {
  /** Daemon-owned run metadata; never copied from backend/Agent state. */
  runtimeEnv?: Record<string, string>;
  piOutputMode?: PiOutputMode;
  onRuntimeStarted?: () => void;
  sink?: AgentOutputSink;
  signal?: AbortSignal;
  execStream?: AgentExecutor;
  eventSink?: AgentEventSink;
  runId?: string;
  agent?: AgentName;
  /** Explicit workspace for this run. Required by daemons that isolate threads. */
  workspacePath?: string;
  /** Provide a private file and, when needed, wait for the transfer before launch. */
  stageInput?: (text: string) => { path: string; prepare?: () => Promise<void> };
}

export interface AgentEventSink {
  agentOutput(runId: string, agent: AgentName, stream: "stdout" | "stderr", text: string): void | Promise<void>;
  agentCollaboration?(runId: string, agent: AgentName, event: CodexCollaborationEvent): void | Promise<void>;
}

export interface StreamExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  error_message?: string;
}

export type AgentExecutor = (
  cmd: string,
  args?: string[],
  options?: {
    cwd?: string;
    stdoutRenderer?: (chunk: string) => string;
    stderrRenderer?: (chunk: string) => string;
    sink?: AgentOutputSink;
    signal?: AbortSignal;
    env?: Record<string, string>;
  },
) => Promise<StreamExecResult>;

export function initialAgentState(taskGoal: string): AgentState {
  return {
    task_goal: taskGoal,
    agent_logs: [],
    last_exit_code: 0,
    agent_failures: {},
  };
}

export function mergeAgentState(state: AgentState, patch: Partial<AgentState>): AgentState {
  return {
    ...state,
    ...patch,
    agent_logs: [...state.agent_logs, ...(patch.agent_logs ?? [])],
    agent_failures: { ...state.agent_failures, ...(patch.agent_failures ?? {}) },
  };
}

export function nextFailureCount(failed: boolean, currentCount: number): number {
  return failed ? currentCount + 1 : 0;
}

export function failureCount(state: AgentState, agent: AgentName): number {
  return state.agent_failures[agent] ?? 0;
}

/** Returns the next per-agent failure map after a run: incremented on failure, reset to 0 on success. */
export function withFailure(state: AgentState, agent: AgentName, failed: boolean): Partial<Record<AgentName, number>> {
  return { ...state.agent_failures, [agent]: nextFailureCount(failed, failureCount(state, agent)) };
}

import { commandExecution } from "./command-execution.js";
import {
  claudeResultFailure,
  extractRuntimeSessionId,
  isResumableSessionId,
  RESUMABLE_AGENTS,
  runtimeResumeUnavailable,
  RuntimeSessionStream,
} from "./runtime-session.js";
import { getAgent } from "./agents.js";
import { JsonLineRenderer, StderrLineRenderer } from "./renderers.js";
import { classifyRuntimeCheckFailure } from "./runtime-check-failure.js";
import { asRecord, parseJsonObject } from "./shell.js";
import {
  agentCredentialEnv,
  agentWorkspacePath,
} from "./guest.js";
import {
  withFailure,
  type AgentName,
  type AgentRunOptions,
  type AgentState,
} from "./state.js";
import { TokenUsageAccumulator } from "./token-usage.js";
import { ClaudeCollaborationStream } from "./claude-collaboration.js";
import { CodexCollaborationStream } from "./codex-collaboration.js";
import { truncateAgentTranscript } from "./transcript.js";

// The completed-run agent log is the fallback transcript for runs whose live
// output events are incomplete. A small tail cap drops the head of the stream,
// which renders as the reply's first characters going missing, so keep the
// budget generous and retain both ends; override with RELAY_AGENT_RESULT_LOG_LIMIT.
const DEFAULT_AGENT_TRANSCRIPT_LIMIT = 262_144;
// Leave room for quoting, flags, and native executable paths on Windows.
const MAX_INLINE_LAUNCH_BYTES = 16 * 1024;

/**
 * Character budget for retained agent transcript text, read at call time so tests
 * and operators can widen it. Every layer that truncates a transcript honors
 * this same number — the daemon's live stream capture as well as the log built
 * here — because a lower cap upstream would silently defeat raising it.
 */
export function agentTranscriptLimit(): number {
  return Number(process.env.RELAY_AGENT_RESULT_LOG_LIMIT) || DEFAULT_AGENT_TRANSCRIPT_LIMIT;
}

/**
 * Run one agent assignment. Command construction, rendering, and failure
 * accounting are all driven by the agent registry, so adding an agent never
 * requires a new node function — only a registry entry.
 */
export async function runAgentNode(
  agent: AgentName,
  state: AgentState,
  options: AgentRunOptions = {},
): Promise<Partial<AgentState>> {
  const def = getAgent(agent);
  const execute = requiredExecStream(options);
  const stderrRenderer = new StderrLineRenderer();
  const collaborationStream = agent === "codex" ? new CodexCollaborationStream()
    : agent === "claude" ? new ClaudeCollaborationStream() : undefined;
  const runId = options.runId;
  // Daemons pass a thread-specific directory. Direct callers retain the
  // environment-backed workspace for compatibility.
  const cwd = options.workspacePath ?? agentWorkspacePath();
  const readyTypes = agent === "codex" ? ["turn.started"]
    : ["relay.runtime.started", "step_start", "text", "reasoning", "tool_use"];
  let reportedStarted = false;
  const run = async (runState: AgentState) => {
    const sessionStream = new RuntimeSessionStream(agent);
    const renderer = def.createRenderer();
    const usage = new TokenUsageAccumulator(agent, Boolean(runState.resume_session_id));
    // Headless agy emits native step events. Publish only the final answer using
    // the same text envelope as the ACP adapter, never its init or tool metadata.
    const agyReport = agent === "antigravity" && runState.automation_report;
    let reportAnswer: string | undefined;
    let sawStdout = false;
    let adapterOverflow = false;
    let failure: string | undefined;
    let pendingLimit: string | undefined;
    let resumeUnavailable = false;
    let inputAccepted = false;
    let goalStatus: string | undefined;
    const metadata = new JsonLineRenderer(line => {
      const event = parseJsonObject(line);
      if (event) {
        const started = agyReport ? event.event === "init" : readyTypes.includes(String(event.type));
        if (!reportedStarted && options.onRuntimeStarted && started) {
          reportedStarted = true;
          options.onRuntimeStarted();
        }
        adapterOverflow ||= event.type === "error" && event.code === "runtime_output_limit";
        const driver = runState.goal_mode?.driver;
        if (driver === agent && event.type === "relay.goal" && typeof event.status === "string") {
          goalStatus = event.status;
        }
        usage.record(event);
        if (agyReport && event.event === "result") {
          const answer = asRecord(event.result);
          if (answer.status === "SUCCESS" && typeof answer.response === "string" && answer.response.trim() && !reportAnswer) {
            reportAnswer = JSON.stringify({ type: "text", part: { text: answer.response } }) + "\n";
          } else {
            failure = "Antigravity did not return a single successful discussion response.";
          }
        }
        inputAccepted ||= runtimeAcceptedInput(agent, event);
        const terminalFailure = terminalFailureMessage(agent, event);
        failure ??= terminalFailure;
        // The CLI may retry a rejected request within this same turn.
        if ((agent === "codex" && event.type === "turn.completed")
          || (agent === "claude" && event.type === "result" && event.is_error !== true)) {
          pendingLimit = undefined;
        } else {
          pendingLimit ??= quotaDiagnostic(agent, event);
        }
        const diagnostic = terminalFailure ?? (event.type === "error" ? event.message : undefined);
        if (typeof diagnostic === "string" && runState.resume_session_id) {
          resumeUnavailable ||= runtimeResumeUnavailable(agent, diagnostic);
        }
      }
      return "";
    });
    // Keep an unconfirmed resume out of the Thread until it reaches its
    // session or becomes the final attempt. The command log still sees it.
    let pendingOutput: Array<{ stream: "stdout" | "stderr"; text: string }> | undefined =
      runState.resume_session_id && runId && options.eventSink ? [] : undefined;
    let remaining = agentTranscriptLimit();
    const publishOutput = (stream: "stdout" | "stderr", text: string): void => {
      if (runId) options.eventSink?.agentOutput(runId, agent, stream, text);
    };
    const flushPendingOutput = (): void => {
      for (const entry of pendingOutput ?? []) publishOutput(entry.stream, entry.text);
      pendingOutput = undefined;
    };
    const recordOutput = (stream: "stdout" | "stderr", chunk: string): void => {
      if (!pendingOutput) return publishOutput(stream, chunk);
      if (chunk && remaining > 0) {
        const text = chunk.slice(0, remaining);
        pendingOutput.push({ stream, text });
        remaining -= text.length;
      }
    };
    let script = def.buildCommand(runState, options.workspacePath, options.piOutputMode);
    const stageInput = options.stageInput;
    let prepareInput: (() => Promise<void>) | undefined;
    if (stageInput && (runState.goal_mode?.driver === "opencode" || Buffer.byteLength(script) > MAX_INLINE_LAUNCH_BYTES)) {
      script = def.buildCommand(runState, options.workspacePath, options.piOutputMode, text => {
        const input = stageInput(text);
        prepareInput = input.prepare;
        return input.path;
      });
    }
    const invocation = commandExecution(script);
    if (prepareInput) await prepareInput();
    let result = await execute(invocation.command, invocation.args, {
      cwd,
      stdoutRenderer: (chunk) => {
        sawStdout ||= Boolean(chunk);
        sessionStream.feed(chunk);
        if (pendingOutput && chunk.includes("\n") && sessionStream.finish()) flushPendingOutput();
        metadata.feed(chunk);
        if (agyReport) return "";
        recordOutput("stdout", chunk);
        if (runId && collaborationStream && options.eventSink?.agentCollaboration) {
          for (const event of collaborationStream.feed(chunk)) {
            options.eventSink.agentCollaboration(runId, agent, event);
          }
        }
        return renderer.feed(chunk);
      },
      stderrRenderer: (chunk) => {
        recordOutput("stderr", chunk);
        return stderrRenderer.feed(chunk);
      },
      sink: options.sink,
      signal: options.signal,
      // Output reaches the daemon through a pipe, where a Python CLI block-buffers
      // stdout and the transcript arrives in bursts; `stdbuf` (BoxLite only) does
      // not reach Python's own buffering, so ask for it on every computer.
      env: { PYTHONUNBUFFERED: "1", ...Object.fromEntries(agentCredentialEnv(agent)), ...options.runtimeEnv },
    });
    if (!sawStdout) {
      metadata.feed(result.stdout);
      if (renderer.runFailure) renderer.feed(result.stdout);
    }
    metadata.feed("\n");
    if (agyReport) {
      if (!reportAnswer) failure ??= "Antigravity returned no discussion response.";
      result = { ...result, stdout: reportAnswer ?? "" };
      if (reportAnswer && !failure && !metadata.overflowed && result.exit_code === 0) {
        recordOutput("stdout", reportAnswer);
        options.sink?.(renderer.feed(reportAnswer));
      }
    }
    // A missing frame may have accepted the prompt or reported a failure.
    // Neither a zero exit nor a missing-session diagnostic is conclusive now.
    const incomplete = metadata.overflowed || adapterOverflow;
    if (incomplete && !options.signal?.aborted) {
      result = {
        ...result,
        exit_code: result.exit_code || 1,
        error_message: "Runtime output line exceeded the limit. The run outcome could not be verified.",
      };
    } else if (result.exit_code === 0 && !options.signal?.aborted) {
      failure ??= renderer.runFailure?.() ?? pendingLimit;
      if (failure) result = { ...result, exit_code: 1, error_message: result.error_message ?? failure };
    }
    const runtimeSessionId = sessionStream.finish() ?? extractRuntimeSessionId(result.stdout, agent);
    // Only a recognized startup refusal permits retrying the prompt. A turn
    // that accepted input can have side effects even without a captured ID.
    const missingConversation = !incomplete && !inputAccepted && !runtimeSessionId && (resumeUnavailable
      || runtimeResumeUnavailable(agent, result.stderr) || runtimeResumeUnavailable(agent, result.error_message ?? ""));
    return { result, goalStatus, runtimeSessionId, inputAccepted, missingConversation, tokenUsage: usage.finish(), flushPendingOutput };
  };
  let attempt = await run(state);
  const requestedSession = RESUMABLE_AGENTS.includes(agent) && isResumableSessionId(state.resume_session_id)
    ? state.resume_session_id : undefined;
  const preservedSession = requestedSession && attempt.result.exit_code !== 0 && !attempt.missingConversation
    ? requestedSession : undefined;
  if (requestedSession && attempt.result.exit_code !== 0 && attempt.missingConversation && !options.signal?.aborted) {
    const { resume_session_id: _dropped, ...fresh } = state;
    attempt = await run(fresh);
  }
  attempt.flushPendingOutput();
  const { result, tokenUsage } = attempt;
  // A goal owns a private native conversation. An ordinary message must never resume it.
  const runtimeSessionId = state.goal_mode && state.goal_mode.driver !== "relay" ? undefined : attempt.runtimeSessionId ?? preservedSession;

  return {
    agent_logs: [agentResultLog(def.label, result)],
    last_exit_code: result.exit_code,
    agent_failures: withFailure(state, agent, result.exit_code !== 0),
    token_usage: tokenUsage,
    ...(attempt.goalStatus ? { native_goal_status: attempt.goalStatus } : {}),
    ...(runtimeSessionId ? { runtime_session_id: runtimeSessionId } : {}),
    ...(runtimeSessionId && !attempt.inputAccepted && (result.exit_code !== 0 || options.signal?.aborted)
      ? { runtime_input_unconfirmed: true } : {}),
  };
}

function runtimeAcceptedInput(agent: AgentName, event: Record<string, unknown>): boolean {
  if (agent === "codex") {
    return event.type === "turn.started" || event.type === "turn.completed";
  }
  if (agent === "claude") {
    return event.type === "assistant" || event.type === "stream_event"
      || (event.type === "result" && event.is_error !== true);
  }
  return (agent === "antigravity" || agent === "grok") && event.type === "relay.runtime.started";
}

function quotaDiagnostic(agent: AgentName, event: Record<string, unknown>): string | undefined {
  if (agent === "claude") {
    if ((event.type === "rate_limit_event" && asRecord(event.rate_limit_info).status === "rejected")
      || (event.type === "assistant" && event.error === "rate_limit")) {
      return "Claude rejected the request due to a rate limit.";
    }
  }
  if (event.type !== "error" || (agent !== "codex" && agent !== "claude" && agent !== "grok")) return undefined;
  const error = asRecord(event.error);
  for (const detail of [event.message, error.message, error.code, error.type, event.code, event.error]) {
    if (typeof detail !== "string") continue;
    const reason = classifyRuntimeCheckFailure(detail);
    if (reason === "usage_limit" || reason === "rate_limited") return detail;
  }
  return undefined;
}

function terminalFailureMessage(agent: AgentName, event: Record<string, unknown>): string | undefined {
  if (agent === "claude") return claudeResultFailure(event);
  if ((agent === "codex" && event.type === "turn.failed")
    || ((agent === "opencode" || agent === "antigravity") && event.type === "error")) {
    const error = event.error as { message?: unknown } | undefined;
    return typeof error?.message === "string" && error.message
      ? error.message : `${getAgent(agent).displayName} reported a failed turn.`;
  }
  return undefined;
}

// Thin wrappers around the registry-driven node.
export function claudeNode(state: AgentState, options: AgentRunOptions = {}): Promise<Partial<AgentState>> {
  return runAgentNode("claude", state, options);
}

export function piNode(state: AgentState, options: AgentRunOptions = {}): Promise<Partial<AgentState>> {
  return runAgentNode("pi", state, options);
}

export function codexNode(state: AgentState, options: AgentRunOptions = {}): Promise<Partial<AgentState>> {
  return runAgentNode("codex", state, options);
}

function requiredExecStream(options: AgentRunOptions) {
  if (!options.execStream) {
    throw new Error("Agent node execution requires an execStream implementation.");
  }
  return options.execStream;
}

function agentResultLog(label: string, result: { exit_code: number; stdout: string; stderr: string; error_message?: string }, limit = agentTranscriptLimit()): string {
  const parts = [`[${label} Exit ${result.exit_code}]`];
  if (result.error_message) parts.push(`Error: ${result.error_message}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${truncateAgentTranscript(result.stderr, limit)}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${truncateAgentTranscript(result.stdout, limit)}`);
  return parts.join("\n");
}

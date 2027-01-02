import type { TFunction } from "i18next";
import type { AgentRun, CodexCollaborationEvent, RelayArtifact, RunFollowUp } from "relay-core";
import type { AgentName, RelaySession, TokenUsage, Tone } from "../types.js";
import { permissionInputSummary } from "./permissionRequests.ts";
import { appendRunPlan, type RunPlan, type RunStep } from "./agent-stream/run-plan.ts";
import { routeAntigravityToolUpdates } from "./agent-stream/antigravity.ts";
import { OUTPUT_OMISSION_LINE, recoverCompletedStdout } from "./agent-stream/completed-output.ts";
import { toolInput, toolTarget } from "./agent-stream/builders.ts";
import { agentMessagePlainText } from "./agent-stream/display.ts";

/** How a runtime permission prompt closed, as the turn that asked shows it:
 *  on the tool line it covered, or as its own line in the turn when no line
 *  matches. */
export type PermissionAudit = {
  id: string;
  toolName: string;
  /** The runtime's id for the tool call, when it sent one. */
  toolUseId?: string;
  /** The tool line's target (`toolTarget`) the prompt covered. */
  target?: string;
  outcome: "allow" | "allow_always" | "allow_granted" | "allow_yolo" | "deny" | "expired" | "answered" | "skipped";
  tone: Tone;
  label: string;
  detail?: string;
};

export type DerivedMessage =
  | {
      kind: "user";
      attachments?: import("relay-core").ThreadImageAttachment[];
      id: string;
      timestamp: string;
      text: string;
      /** Sent into a running turn (`user.live_message`) rather than opening a new one. */
      live?: boolean;
    }
  | {
      kind: "agent";
      id: string;
      timestamp: string;
      agent: AgentName;
      /** Logical (user) agent that produced the turn. `agent` is only the
       * executor kind, which several named agents can share. */
      agentId?: string;
      role?: AgentRun["role"];
      roleLevel?: AgentRun["roleLevel"];
      runId: string;
      /** Relay started this turn to rerun the same step (asking for a missing
       * report, or retrying a failure); it is its own turn, never more of the
       * answer above it. */
      followUp?: RunFollowUp;
      streaming: boolean;
      steps?: readonly RunStep[];
      taskIds?: string[];
      stdout: string;
      stderr: string;
      collaborations: CodexCollaborationEvent[];
      /** Permission prompts this run raised and how each closed. */
      permissions?: PermissionAudit[];
      /** Managed skills confirmed delivered to this run (`agent.skills`). */
      deliveredSkills?: readonly string[];
      attachments: RelayArtifact[];
      /** Token usage reported by the run on completion; shown at the foot of
       * the agent turn. */
      tokenUsage?: TokenUsage;
      /** The run finished but its runtime reported no counts, so the foot
       * says so rather than looking like a turn that cost nothing. */
      usageUnreported?: boolean;
      /** Part of the live output never reached Relay; the result is complete. */
      outputTruncated?: boolean;
      /** The turn stopped before finishing and its runtime can pick it back up. */
      resumable?: boolean;
      /** How the run ended, when, and with what exit code — set on completion
       * and read by the turn's receipt (runReceipt.ts). */
      workflowTurn?: boolean;
      outcome?: "completed" | "failed" | "cancelled";
      finishedAt?: string;
      exitCode?: number;
      /** A live message cut this run: this block holds its output up to the
       * message, and the run continues in a later block after it. */
      continued?: boolean;
      /** When the run began, on a block that continues it after a live
       * message (whose own timestamp is the message's). */
      runStartedAt?: string;
    }
  | {
      kind: "system";
      id: string;
      timestamp: string;
      tone: Tone;
      label: string;
      detail?: string;
      /** Set for artifacts that arrive outside an agent run (e.g. plans),
       * so the transcript can render the artifact card instead of a bare
       * label line. */
      artifact?: RelayArtifact;
    };

type AgentTurn = Extract<DerivedMessage, { kind: "agent" }>;

/** Same speaker across two turns. Named agents are compared by logical id when
 * both turns carry one — two agents can share an executor kind — and by
 * executor kind otherwise, so legacy runs still group as before. */
function isSameAgentTurn(left: AgentTurn, right: AgentTurn): boolean {
  if (left.agentId && right.agentId) return left.agentId === right.agentId;
  return left.agent === right.agent;
}

export function isGroupedContinuation(messages: DerivedMessage[], index: number): boolean {
  const message = messages[index];
  if (message.kind !== "agent" || message.followUp) return false;
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = messages[i];
    if (prev.kind === "system") continue;
    return prev.kind === "agent" && isSameAgentTurn(prev, message)
      && prev.role === message.role && prev.roleLevel === message.roleLevel;
  }
  return false;
}

function previousTranscriptTurn(messages: DerivedMessage[], index: number): DerivedMessage | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = messages[i];
    if (prev.kind !== "system") return prev;
  }
  return undefined;
}

/** The previous agent's turn when this turn takes work over from another
 * agent — the source of a handoff — or undefined for any other turn. */
export function handoffSource(
  messages: DerivedMessage[],
  index: number,
): Extract<DerivedMessage, { kind: "agent" }> | undefined {
  const message = messages[index];
  if (message?.kind !== "agent") return undefined;
  const prev = previousTranscriptTurn(messages, index);
  return prev?.kind === "agent" && !isSameAgentTurn(prev, message) ? prev : undefined;
}

/** Label for a phase divider when the transcript hands work to another agent. */
export function phaseDividerLabel(
  messages: DerivedMessage[],
  index: number,
  t: TFunction,
): string | null {
  const message = messages[index];
  if (message.kind !== "agent" || isGroupedContinuation(messages, index)) return null;

  return handoffSource(messages, index) ? t("transcript.phase_handoff") : null;
}

export type TurnSeparatorKind = "round" | "agent" | "intra";

/** Classify the structural divider above `messages[index]`:
 *  - `"round"`: starts a new round (any non-live user turn after the first)
 *  - `"agent"`: separates distinct non-grouped agent turns without a Handoff divider
 *  - `"intra"`: separates a user prompt from the agent reply answering it (rendered
 *    as an indented content-track hairline only in the wide two-track workbench) */
export function turnSeparatorKind(
  messages: DerivedMessage[],
  index: number,
  options?: { grouped?: boolean },
): TurnSeparatorKind | null {
  if (index <= 0) return null;
  const message = messages[index];
  if (!message || message.kind === "system") return null;
  const prev = previousTranscriptTurn(messages, index);
  if (!prev) return null;
  if (message.kind === "user") return message.live ? null : "round";
  if (options?.grouped) return null;
  if (handoffSource(messages, index)) return null;
  if (prev.kind === "agent") return "agent";
  if (prev.kind === "user") return "intra";
  return null;
}

/** Whether a full-width round or multi-agent hairline sits above `messages[index]`. */
export function hasTurnSeparator(
  messages: DerivedMessage[],
  index: number,
  options?: { grouped?: boolean },
): boolean {
  const kind = turnSeparatorKind(messages, index, options);
  return kind === "round" || kind === "agent";
}

// A JSONL line carrying an agent-protocol envelope. Used to place an agent log
// that arrived without stream markers: stream records are the agent's own
// output, so filing them as stderr would render a healthy run as a wall of
// warnings.
function looksLikeAgentStream(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (value && typeof value === "object" && "type" in (value as Record<string, unknown>)) return true;
    } catch {
      // Not a complete JSON line; keep looking.
    }
  }
  return false;
}

function streamsFromAgentLog(agentLog: string): { stdout: string; stderr: string } {
  if (!agentLog.trim()) return { stdout: "", stderr: "" };
  const matches = Array.from(agentLog.matchAll(/(?:^|\n)(stdout|stderr):\n/g));
  if (matches.length === 0) {
    return looksLikeAgentStream(agentLog)
      ? { stdout: agentLog, stderr: "" }
      : { stdout: "", stderr: agentLog };
  }

  const streams = { stdout: "", stderr: "" };
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const stream = match[1] as "stdout" | "stderr";
    const contentStart = (match.index ?? 0) + match[0].length;
    const contentEnd = i + 1 < matches.length ? matches[i + 1].index ?? agentLog.length : agentLog.length;
    streams[stream] += agentLog.slice(contentStart, contentEnd);
  }
  return streams;
}

function appendMissingStream(current: string, fallback: string): string {
  if (!fallback.trim()) return current;
  const trimmed = fallback.trim();
  if (current.includes(fallback) || current.includes(trimmed)) return current;
  if (fallback.includes(current)) return fallback;
  const separator = current && !current.endsWith("\n") && !fallback.startsWith("\n") ? "\n" : "";
  return `${current}${separator}${fallback}`;
}

/** How a prompt closed: a person's allow once or always, a standing grant's
 *  allow, a deny, or an expiry — for a question, answered or skipped. */
function permissionOutcome(
  event: { decision: string; always?: boolean; grant?: boolean; permissionMode?: "yolo" },
  question: boolean,
): PermissionAudit["outcome"] {
  if (question) return event.decision === "allow" ? "answered" : event.decision === "deny" ? "skipped" : "expired";
  if (event.decision === "allow" && event.permissionMode === "yolo") return "allow_yolo";
  if (event.decision === "allow" && event.grant) return "allow_granted";
  if (event.decision === "allow" && event.always) return "allow_always";
  return event.decision === "deny" ? "deny" : event.decision === "allow" ? "allow" : "expired";
}

type OpenPrompt = {
  runId: string;
  toolName: string;
  toolUseId?: string;
  question: boolean;
  summary?: string;
  target?: string;
};

// Pi log tails can start several frames before live output stops. Only
// consume a contiguous overlap: unrelated turns share lifecycle frames.
function appendPiLog(live: string, saved: string): string {
  const first = saved.slice(0, saved.indexOf("\n") + 1);
  if (first.trimStart().startsWith("{")) {
    let start = Math.max(0, live.length - saved.length);
    while ((start = live.indexOf(first, start)) !== -1) {
      if ((start === 0 || live[start - 1] === "\n") && saved.startsWith(live.slice(start))) {
        return live.slice(0, start) + saved;
      }
      start += first.length;
    }
  }
  return appendMissingStream(live, saved);
}

function applyCompletedLogFallback(
  state: RunStreams, fallback: RunStreams, agent: AgentName, t: TFunction,
): void {
  if (!state.stdout.includes(fallback.stdout.trim())) {
    const fallbackText = agentMessagePlainText(agent, fallback.stdout, "", t);
    if (fallbackText && !agentMessagePlainText(agent, state.stdout, "", t).includes(fallbackText)) {
      state.stdout = agent === "pi"
        ? appendPiLog(state.stdout, fallback.stdout)
        : appendMissingStream(state.stdout, fallback.stdout);
    }
  }
  state.stderr = appendMissingStream(state.stderr, fallback.stderr);
}

type RunStreams = { stdout: string; stderr: string };

type RunProjectionState = RunStreams & {
  plan?: RunPlan;
  /** The run's current (latest) block. */
  index: number;
  attachmentIds: ReadonlySet<string>;
  /** The run's whole output; its current block shows it from the offsets. */
  stdoutStart: number;
  stderrStart: number;
  collaborations: readonly CodexCollaborationEvent[];
  /** Keep the streamed output and its cut for replay after completion. */
  completedOutput?: { streamed: RunStreams; fallback: RunStreams; streamedStdoutStart: number };
  /** For a steered Antigravity run, keep the original cuts even when recovery
   * inserts lines and moves their positions in the rendered stream. */
  antigravityBlocks?: {
    indices: readonly number[];
    offsets: readonly number[];
    recoveredOffsets?: readonly number[];
    routing?: ReturnType<typeof routeAntigravityToolUpdates>["routing"];
  };
};

function segmentStreams(state: RunProjectionState): { stdout: string; stderr: string } {
  return { stdout: state.stdout.slice(state.stdoutStart), stderr: state.stderr.slice(state.stderrStart) };
}

/** Where a new block may start: after the last complete line, so a JSONL
 * record streamed in halves never splits across two blocks. */
function lineBoundary(text: string, from: number): number {
  return Math.max(from, text.lastIndexOf("\n") + 1);
}

/** The block offset after the completed-log fallback rewrote a stream. */
function rebaseOffset(before: string, after: string, start: number): number {
  if (start === 0 || before === after) return start;
  const prefix = before.slice(0, start);
  if (after.startsWith(prefix)) return start;
  const at = after.indexOf(prefix);
  return at >= 0 ? at + prefix.length : Math.min(start, after.length);
}

function reconcileCompletedOutput(state: RunProjectionState, agent: AgentName, t: TFunction): void {
  const completed = state.completedOutput;
  if (!completed) return;
  const output = { ...completed.streamed };
  const fallbackStdout = completed.fallback.stdout;
  // A capped JSONL log can replay its opening and ending around streamed
  // records that the capture omitted. Match the frames before recovering any.
  if (agent === "antigravity" || (OUTPUT_OMISSION_LINE.test(fallbackStdout) && looksLikeAgentStream(fallbackStdout))) {
    const blocks = state.antigravityBlocks;
    const offsets = blocks?.offsets ?? [completed.streamedStdoutStart];
    const recovered = recoverCompletedStdout(output.stdout, fallbackStdout, offsets);
    output.stdout = recovered.stdout;
    output.stderr = appendMissingStream(output.stderr, completed.fallback.stderr);
    if (blocks) state.antigravityBlocks = { ...blocks, recoveredOffsets: recovered.offsets };
    state.stdoutStart = recovered.offsets.at(-1) ?? 0;
  } else {
    applyCompletedLogFallback(output, completed.fallback, agent, t);
    state.stdoutStart = rebaseOffset(state.stdout, output.stdout, state.stdoutStart);
  }
  state.stderrStart = rebaseOffset(state.stderr, output.stderr, state.stderrStart);
  Object.assign(state, output);
}

export type TranscriptPrefix = { eventStart: number; events: RelaySession["events"] };

/** A compact window may start after the running Agent published its plan. */
export function needsRunPlanHistory(session: RelaySession, messages: readonly DerivedMessage[], prefix?: TranscriptPrefix): boolean {
  return session.agentRuns.some(run => {
    if (run.status !== "running") return false;
    const started = (event: RelaySession["events"][number]) => event.type === "agent.started" && event.runId === run.id;
    if (session.events.some(started) || prefix?.events.some(started)) return false;
    // Claude's incremental TaskCreate/TaskUpdate records can depend on earlier IDs.
    return !messages.some(message => message.kind === "agent" && message.runId === run.id
      && message.streaming && message.steps?.length && !message.steps.some(step => step.id));
  });
}

function prefixLength(session: RelaySession, prefix?: TranscriptPrefix): number {
  return Math.min(prefix?.events.length ?? 0, Math.max(0, (session.eventStart ?? 0) - (prefix?.eventStart ?? 0)));
}

function transcriptStart(session: RelaySession, prefix?: TranscriptPrefix): number | undefined {
  return prefixLength(session, prefix) > 0 ? prefix!.eventStart : session.eventStart;
}

/** Incrementally materialize only the event suffix appended since the last render. */
export class ProjectMessagesAccumulator {
  private sessionId: string | undefined;
  private taskGoal = "";
  private createdAt = "";
  private translator: TFunction | undefined;
  private processedEvents = 0;
  private lastEventId: string | undefined;
  private eventStart: number | undefined;
  private transcriptRevision: string | undefined;
  private windowRunAgentIds?: ReadonlyMap<string, AgentRun["logicalAgentId"]>;
  private out: DerivedMessage[] = [];
  private snapshot: DerivedMessage[] = [];
  private runState = new Map<string, RunProjectionState>();
  /** Runs whose partial streamed output was rewound on retry. */
  private rewoundRuns = new Set<string>();
  /** Open permission prompts by id: the resolution names only the id. */
  private prompts = new Map<string, OpenPrompt>();

  /** Derive the next projection without changing this committed accumulator. */
  advance(session: RelaySession | undefined, t: TFunction, prefix?: TranscriptPrefix): { accumulator: ProjectMessagesAccumulator; messages: DerivedMessage[] } {
    const next = new ProjectMessagesAccumulator();
    if (session && this.canAppend(session, t, prefix)) {
      next.sessionId = this.sessionId;
      next.taskGoal = this.taskGoal;
      next.createdAt = this.createdAt;
      next.translator = this.translator;
      next.processedEvents = this.processedEvents;
      next.lastEventId = this.lastEventId;
      next.eventStart = this.eventStart;
      next.transcriptRevision = this.transcriptRevision;
      next.windowRunAgentIds = this.windowRunAgentIds;
      next.out = [...this.out];
      next.snapshot = this.snapshot;
      next.prompts = new Map(this.prompts);
      next.runState = new Map(this.runState);
      next.rewoundRuns = new Set(this.rewoundRuns);
    }
    return { accumulator: next, messages: next.update(session, t, prefix) };
  }

  private canAppend(session: RelaySession, t: TFunction, prefix?: TranscriptPrefix): boolean {
    const older = prefixLength(session, prefix);
    const previous = this.processedEvents - 1;
    const boundary = previous < older ? prefix?.events[previous] : session.events[previous - older];
    return this.sessionId === session.id
      && this.taskGoal === session.taskGoal
      && this.createdAt === session.createdAt
      && this.eventStart === transcriptStart(session, prefix)
      && this.transcriptRevision === session.transcriptRevision
      && this.translator === t
      && this.processedEvents <= older + session.events.length
      && (this.processedEvents === 0 || boundary?.id === this.lastEventId);
  }

  // Projection branches share historical runs. Copy only a run being changed.
  private editRun(runId: string, state: RunProjectionState): RunProjectionState {
    const editable = { ...state };
    this.runState.set(runId, editable);
    return editable;
  }

  update(session: RelaySession | undefined, t: TFunction, prefix?: TranscriptPrefix): DerivedMessage[] {
    if (!session) {
      this.clear();
      return [];
    }
    const appendOnly = this.canAppend(session, t, prefix);
    if (!appendOnly) this.initialize(session, t, prefix);

    let changed = !appendOnly;
    const older = prefixLength(session, prefix);
    const count = older + session.events.length;
    // Read the two immutable windows directly. Live deltas never concatenate
    // or copy the older pages just to project the new suffix.
    for (let index = this.processedEvents; index < count; index += 1) {
      const event = index < older ? prefix!.events[index] : session.events[index - older];
      changed = this.applyEvent(event, t) || changed;
    }
    this.processedEvents = count;
    this.lastEventId = session.events.at(-1)?.id ?? prefix?.events[older - 1]?.id;
    if (changed) this.snapshot = [...this.out];
    return this.snapshot;
  }

  private initialize(session: RelaySession, t: TFunction, prefix?: TranscriptPrefix): void {
    this.sessionId = session.id;
    this.taskGoal = session.taskGoal;
    this.createdAt = session.createdAt;
    this.translator = t;
    this.processedEvents = 0;
    this.lastEventId = undefined;
    this.eventStart = transcriptStart(session, prefix);
    this.transcriptRevision = session.transcriptRevision;
    // A partial transcript can start after agent.started. The Thread snapshot
    // still carries the Logical Agent for that run.
    this.windowRunAgentIds = this.eventStart
      ? new Map(session.agentRuns.map((run) => [run.id, run.logicalAgentId]))
      : undefined;
    this.runState.clear();
    this.rewoundRuns.clear();
    this.prompts.clear();
    const attachments = prefix?.events.find(event => event.type === "session.created")?.attachments
      ?? session.events.find(event => event.type === "session.created")?.attachments;
    this.out = !this.eventStart && (session.taskGoal || attachments?.length) ? [{
      kind: "user",
      id: `${session.id}:goal`,
      timestamp: session.createdAt,
      text: session.taskGoal,
      attachments,
    }] : [];
    this.snapshot = [...this.out];
  }

  private clear(): void {
    this.sessionId = undefined;
    this.taskGoal = "";
    this.createdAt = "";
    this.translator = undefined;
    this.processedEvents = 0;
    this.lastEventId = undefined;
    this.windowRunAgentIds = undefined;
    this.runState.clear();
    this.rewoundRuns.clear();
    this.prompts.clear();
    this.out = [];
    this.snapshot = [];
  }

  private rewindRun(runId: string): boolean {
    this.rewoundRuns.add(runId);
    for (const [id, prompt] of this.prompts) {
      if (prompt.runId === runId) this.prompts.delete(id);
    }
    this.runState.delete(runId);
    const hasBlock = this.out.some((block) => block.kind === "agent" && block.runId === runId);
    if (!hasBlock) return false;
    const indexMap = new Map<number, number>();
    const filtered: DerivedMessage[] = [];
    for (let oldIndex = 0; oldIndex < this.out.length; oldIndex += 1) {
      const block = this.out[oldIndex];
      if (block.kind === "agent" && block.runId === runId) continue;
      indexMap.set(oldIndex, filtered.length);
      filtered.push(block);
    }
    this.out = filtered;
    for (const [otherRunId, state] of this.runState) {
      const nextIndex = indexMap.get(state.index);
      if (nextIndex === undefined) {
        this.runState.delete(otherRunId);
        continue;
      }
      const blocks = state.antigravityBlocks;
      const nextBlocks = blocks
        ? {
            ...blocks,
            indices: blocks.indices
              .map((idx) => indexMap.get(idx))
              .filter((idx): idx is number => idx !== undefined),
          }
        : undefined;
      if (nextIndex !== state.index || nextBlocks) {
        this.runState.set(otherRunId, {
          ...state,
          index: nextIndex,
          ...(nextBlocks ? { antigravityBlocks: nextBlocks } : {}),
        });
      }
    }
    return true;
  }

  private ensureRun(
    runId: string,
    agent: AgentName,
    timestamp: string,
  ): { index: number; created: boolean } {
    const existing = this.runState.get(runId);
    if (existing) return { index: existing.index, created: false };
    const agentId = this.windowRunAgentIds?.get(runId);
    this.out.push({
      kind: "agent",
      id: `${this.sessionId}:run:${runId}`,
      timestamp,
      agent,
      ...(agentId ? { agentId } : {}),
      runId,
      streaming: true,
      stdout: "",
      stderr: "",
      collaborations: [],
      attachments: [],
    });
    const index = this.out.length - 1;
    this.runState.set(runId, {
      index,
      attachmentIds: new Set(),
      stdout: "",
      stderr: "",
      stdoutStart: 0,
      stderrStart: 0,
      collaborations: [],
    });
    return { index, created: true };
  }

  /** A live message reached a run mid-turn: what the run says next answers
   * it, so the run's output continues in a new block after the message
   * instead of growing the block above it. */
  private continueRunAfterLiveMessage(runId: string, eventId: string, timestamp: string): void {
    const existing = this.runState.get(runId);
    const block = existing ? this.out[existing.index] : undefined;
    if (!existing || block?.kind !== "agent" || !block.streaming) return;
    const state = this.editRun(runId, existing);
    const priorIndex = state.index;
    const stdoutStart = lineBoundary(state.stdout, state.stdoutStart);
    const stderrStart = lineBoundary(state.stderr, state.stderrStart);
    this.out[state.index] = {
      ...block,
      streaming: false,
      continued: true,
      stdout: state.stdout.slice(state.stdoutStart, stdoutStart),
      stderr: state.stderr.slice(state.stderrStart, stderrStart),
    };
    state.stdoutStart = stdoutStart;
    state.stderrStart = stderrStart;
    state.collaborations = [];
    this.out.push({
      kind: "agent",
      id: `${this.sessionId}:run:${runId}:after:${eventId}`,
      timestamp,
      agent: block.agent,
      ...(block.agentId ? { agentId: block.agentId } : {}),
      runId,
      runStartedAt: block.runStartedAt ?? block.timestamp,
      streaming: true,
      ...segmentStreams(state),
      ...(state.plan?.steps.length ? { steps: state.plan.steps } : {}),
      collaborations: [],
      attachments: [],
    });
    state.index = this.out.length - 1;
    if (block.agent === "antigravity") {
      const previous = state.antigravityBlocks;
      state.antigravityBlocks = {
        indices: [...(previous?.indices ?? [priorIndex]), state.index],
        offsets: [...(previous?.offsets ?? [0]), stdoutStart],
        routing: previous?.routing,
      };
      this.routeAntigravityStdout(state);
    }
  }

  private routeAntigravityStdout(state: RunProjectionState): boolean {
    const blocks = state.antigravityBlocks;
    if (!blocks) return false;
    const { routing, stdoutByBlock } = routeAntigravityToolUpdates(
      state.stdout, blocks.recoveredOffsets ?? blocks.offsets, blocks.routing,
    );
    state.antigravityBlocks = { ...blocks, routing };
    let changed = false;
    for (const [ordinal, index] of blocks.indices.entries()) {
      const block = this.out[index];
      const stdout = stdoutByBlock[ordinal];
      if (block.kind === "agent" && block.stdout !== stdout) {
        this.out[index] = { ...block, stdout };
        changed = true;
      }
    }
    return changed;
  }

  private permissionAudit(
    event: Extract<RelaySession["events"][number], { type: "agent.permission_resolved" }>,
    prompt: OpenPrompt,
    t: TFunction,
  ): PermissionAudit {
    const outcome = permissionOutcome(event, prompt.question);
    const answers = Object.values(event.answers ?? {}).map((picks) => picks.join(", ")).join(" · ");
    return {
      id: event.id,
      toolName: prompt.toolName,
      ...(prompt.toolUseId ? { toolUseId: prompt.toolUseId } : {}),
      ...(prompt.target ? { target: prompt.target } : {}),
      outcome,
      tone: event.decision === "allow" ? "info" : event.decision === "deny" ? "warn" : "neutral",
      label: t(`message.permission_${outcome}`, { tool: prompt.toolName }),
      // Name what was allowed — the command, the file — not only the tool.
      detail: prompt.question
        ? (event.decision === "allow" && answers ? answers : event.note)
        : [prompt.summary, event.note].filter(Boolean).join(" · ") || undefined,
    };
  }

  private appendRunOutput(
    event: Extract<RelaySession["events"][number], { type: "agent.output" | "agent.output.batch" }>,
    t: TFunction,
  ): boolean {
    const { index, created } = this.ensureRun(event.runId, event.agent, event.timestamp);
    const existing = this.runState.get(event.runId);
    if (!existing) return created;
    const state = this.editRun(event.runId, existing);
    const entries = event.type === "agent.output" ? [event] : event.entries;
    const completed = state.completedOutput;
    const output = completed ? { ...completed.streamed } : state;
    for (const entry of entries) {
      output[entry.stream] += entry.text;
      if (!completed && entry.stream === "stdout") {
        state.plan = appendRunPlan(event.agent, state.plan, entry.text);
      }
    }
    if (completed) {
      state.completedOutput = { ...completed, streamed: output };
      reconcileCompletedOutput(state, event.agent, t);
    }
    const routed = this.routeAntigravityStdout(state);
    const block = this.out[index];
    const streams = segmentStreams(state);
    if (block.kind === "agent" && state.antigravityBlocks) streams.stdout = block.stdout;
    // Routing may already have copied stdout into the block before its plan changes.
    const steps = state.plan?.steps.length ? state.plan.steps : undefined;
    if (block.kind === "agent" && (
      block.stdout !== streams.stdout || block.stderr !== streams.stderr || block.steps !== steps
    )) {
      const next = { ...block, ...streams };
      if (steps) next.steps = steps;
      else delete next.steps;
      this.out[index] = next;
      return true;
    }
    return created || routed;
  }

  private applyEvent(event: RelaySession["events"][number], t: TFunction): boolean {
    switch (event.type) {
      case "automation.report":
        this.out.push({ kind: "system", id: event.id, timestamp: event.timestamp,
          tone: "info", label: t("reports.report"), detail: event.text });
        return true;
      case "system.notice":
        this.out.push({
          kind: "system",
          id: event.id,
          timestamp: event.timestamp,
          tone: "warn",
          label: t("message.skills_skipped", { defaultValue: "Some managed skills were skipped" }),
          detail: event.skillsSkipped.map((skill) => `${skill.slug ?? skill.skillId}: ${t(`skills.skip_reason.${skill.reason}`, { defaultValue: skill.reason })}`).join("; ") || event.text,
        });
        return true;
      case "session.created":
      case "session.status":
      case "session.completed":
      case "session.failed":
        return false;
      case "user.message":
        this.out.push({ kind: "user", id: event.id, timestamp: event.timestamp, text: event.text, ...(event.attachments?.length ? { attachments: event.attachments } : {}) });
        return true;
      case "user.live_message":
        // Said to a run while it worked: the person's words, marked as reaching that run live.
        this.out.push({ kind: "user", id: event.id, timestamp: event.timestamp, text: event.text, live: true });
        this.continueRunAfterLiveMessage(event.runId, event.id, event.timestamp);
        return true;
      case "agent.started": {
        if (this.rewoundRuns.has(event.runId)) return false;
        const ensured = this.ensureRun(event.runId, event.agent, event.timestamp);
        const block = this.out[ensured.index];
        if (block.kind === "agent") {
          this.out[ensured.index] = {
            ...block,
            ...(event.logicalAgentId ? { agentId: event.logicalAgentId } : {}),
            ...(event.followUp ? { followUp: event.followUp } : {}),
            ...(event.role ? { role: event.role } : {}),
            ...(event.roleLevel ? { roleLevel: event.roleLevel } : {}),
          };
          return true;
        }
        return ensured.created;
      }
      case "agent.output":
      case "agent.output.batch":
        if (this.rewoundRuns.has(event.runId)) return false;
        return this.appendRunOutput(event, t);
      case "agent.tasks_referenced": {
        if (this.rewoundRuns.has(event.runId)) return false;
        const { index } = this.ensureRun(event.runId, event.agent, event.timestamp);
        const block = this.out[index];
        if (block.kind !== "agent") return false;
        const taskIds = [...new Set([...(block.taskIds ?? []), ...event.taskIds])];
        this.out[index] = { ...block, taskIds };
        return true;
      }
      case "agent.skills": {
        if (this.rewoundRuns.has(event.runId) || !event.skillsDelivered.length) return false;
        const { index } = this.ensureRun(event.runId, event.agent, event.timestamp);
        const block = this.out[index];
        if (block.kind !== "agent") return false;
        const deliveredSkills = [...new Set([
          ...(block.deliveredSkills ?? []),
          ...event.skillsDelivered.map((skill) => skill.slug),
        ])];
        this.out[index] = { ...block, deliveredSkills };
        return true;
      }
      case "agent.collaboration": {
        if (this.rewoundRuns.has(event.runId)) return false;
        const ensured = this.ensureRun(event.runId, event.agent, event.timestamp);
        const state = this.runState.get(event.runId);
        if (!state) return ensured.created;
        const collaborations = [...state.collaborations, event.collaboration];
        this.runState.set(event.runId, { ...state, collaborations });
        const block = this.out[ensured.index];
        if (block.kind === "agent") {
          this.out[ensured.index] = { ...block, collaborations };
          return true;
        }
        return ensured.created;
      }
      case "artifact.created": {
        if (event.artifact.kind === "command_log") return false;
        const runId = event.artifact.agentRunId;
        const state = runId ? this.runState.get(runId) : undefined;
        if (runId && state) {
          const block = this.out[state.index];
          if (!state.attachmentIds.has(event.artifact.id) && block.kind === "agent") {
            this.runState.set(runId, { ...state, attachmentIds: new Set([...state.attachmentIds, event.artifact.id]) });
            this.out[state.index] = { ...block, attachments: [...block.attachments, event.artifact] };
            return true;
          }
          return false;
        }
        // A recent transcript window can hold a file event before the reader
        // has loaded its producing turn. Its entry is already in Files.
        if (this.eventStart && runId && event.artifact.kind === "workspace_file") return false;
        this.out.push({
          kind: "system",
          id: event.id,
          timestamp: event.timestamp,
          tone: "neutral",
          label: t("message.artifact", { kind: t(`artifact.kind.${event.artifact.kind}`, { defaultValue: event.artifact.kind }) }),
          detail: event.artifact.title,
          artifact: event.artifact,
        });
        return true;
      }
      case "agent.permission_requested": {
        const question = (event.request.questions?.length ?? 0) > 0;
        this.prompts.set(event.request.id, {
          runId: event.request.runId,
          toolName: event.request.toolName,
          ...(event.request.toolUseId ? { toolUseId: event.request.toolUseId } : {}),
          question,
          summary: question ? undefined : permissionInputSummary(event.request.input),
          target: toolTarget(toolInput(event.request.input)),
        });
        return false;
      }
      case "agent.permission_resolved": {
        // The audit of a prompt: who allowed what, or that nobody did. It
        // joins the turn that asked, beside the tool line it covered.
        const prompt = this.prompts.get(event.requestId);
        if (!prompt) return false;
        this.prompts.delete(event.requestId);
        const audit = this.permissionAudit(event, prompt, t);
        const state = this.runState.get(prompt.runId);
        const blocks = state?.antigravityBlocks;
        const ordinal = prompt.toolUseId ? blocks?.routing?.tools.get(prompt.toolUseId) : undefined;
        const index = ordinal === undefined ? state?.index : blocks?.indices[ordinal];
        const block = index === undefined ? undefined : this.out[index];
        if (index !== undefined && block?.kind === "agent") {
          this.out[index] = { ...block, permissions: [...(block.permissions ?? []), audit] };
          return true;
        }
        this.out.push({
          kind: "system",
          id: event.id,
          timestamp: event.timestamp,
          tone: audit.tone,
          label: audit.label,
          detail: audit.detail,
        });
        return true;
      }
      case "human.decision":
        // Both Send now fallback paths record this internal stop in the event log.
        if (event.decision.kind === "cancel" && event.decision.note === "Send queued message first.") return false;
        this.out.push({
          kind: "system",
          id: event.id,
          timestamp: event.timestamp,
          tone: "info",
          label: t("message.decision", { kind: t(`decision.${event.decision.kind}`, { defaultValue: event.decision.kind }) }),
          detail: event.decision.kind === "cancel" ? t("message.cancelled") : event.decision.note,
        });
        return true;
      case "agent.stream.rewound":
        return this.rewindRun(event.runId);
      case "workflow.step_finished": {
        const id = event.terminalEvent?.runId;
        const state = typeof id === "string" ? this.runState.get(id) : undefined;
        if (!state) return false;
        const block = this.out[state.index];
        if (block?.kind !== "agent") return false;
        this.out[state.index] = { ...block, workflowTurn: true };
        return true;
      }
      case "agent.completed": {
        if (this.rewoundRuns.has(event.runId)) return false;
        const ensured = this.ensureRun(event.runId, event.agent, event.timestamp);
        const existing = this.runState.get(event.runId);
        if (!existing) return ensured.created;
        const state = this.editRun(event.runId, existing);
        if (event.agentLog) {
          state.completedOutput = {
            streamed: state.completedOutput?.streamed ?? { stdout: state.stdout, stderr: state.stderr },
            fallback: streamsFromAgentLog(event.agentLog),
            streamedStdoutStart: state.completedOutput?.streamedStdoutStart ?? state.stdoutStart,
          };
          reconcileCompletedOutput(state, event.agent, t);
        }
        this.routeAntigravityStdout(state);
        const block = this.out[state.index];
        if (block.kind !== "agent") return ensured.created;
        const streams = segmentStreams(state);
        this.out[state.index] = {
          ...block,
          streaming: false,
          stdout: state.antigravityBlocks ? block.stdout : streams.stdout,
          stderr: streams.stderr,
          ...(event.tokenUsage ? { tokenUsage: event.tokenUsage } : {}),
          ...(!event.tokenUsage ? { usageUnreported: true } : {}),
          ...(event.outputTruncated ? { outputTruncated: true } : {}),
          ...(event.status !== "completed" && event.runtimeSessionId ? { resumable: true } : {}),
          outcome: event.status === "running" ? "completed" : event.status,
          finishedAt: event.timestamp,
          ...(typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}),
        };
        return true;
      }
      default:
        return false;
    }
  }
}

export function projectMessages(session: RelaySession | undefined, t: TFunction): DerivedMessage[] {
  return new ProjectMessagesAccumulator().update(session, t);
}

import type { AgentName } from "../../types.ts";
import { agentCheckpointId, agentCheckpoints, parseAgentStream } from "./parse.ts";
import type { AgentSegment } from "./segments.ts";
import { CodexStreamParser } from "./codex.ts";
import { OpenCodeStreamParser } from "./opencode.ts";

/**
 * Keeps completed agent turns as parsed checkpoints and reparses only the
 * unfinished suffix while stdout grows. Replacing or truncating stdout resets
 * the cache, so completed-log fallback and run reuse remain correct.
 */
export class AgentStreamAccumulator {
  private raw = "";
  private stableOffset = 0;
  private stableSegments: AgentSegment[] = [];
  private segments: AgentSegment[] = [];
  private seenCheckpointIds = new Set<string>();
  private incremental: CodexStreamParser | OpenCodeStreamParser | undefined;

  constructor(private readonly agent: AgentName) {
    this.incremental = this.makeIncrementalParser();
  }

  private makeIncrementalParser() {
    if (this.agent === "codex") return new CodexStreamParser();
    if (this.agent === "opencode") return new OpenCodeStreamParser();
    if (this.agent === "antigravity") return new OpenCodeStreamParser("Google Antigravity");
    if (this.agent === "grok") return new OpenCodeStreamParser("Grok Build");
    return undefined;
  }

  update(raw: string): AgentSegment[] {
    if (raw === this.raw) return this.segments;
    if (!raw.startsWith(this.raw)) {
      this.stableOffset = 0;
      this.stableSegments = [];
      this.seenCheckpointIds.clear();
      this.incremental = this.makeIncrementalParser();
    }
    this.raw = raw;

    // Everything before stableOffset is already checkpointed, so only the
    // suffix can hold a new frame — rescanning the whole log here made each
    // streamed delta cost the length of the run.
    const checkpoints = agentCheckpoints(this.agent, raw, this.stableOffset);

    if (this.incremental) {
      // Commit complete records once and keep the current reply across deltas.
      const checkpoint = checkpoints.at(-1);
      if (checkpoint) {
        this.incremental.append(raw.slice(this.stableOffset, checkpoint.end));
        this.stableOffset = checkpoint.end;
      }
      this.segments = this.incremental.preview(raw.slice(this.stableOffset));
      return this.segments;
    }

    // Reconcile replayed deltas canonically at each Claude result. A live
    // follow-up can keep this process open, so checkpoint the settled prefix
    // instead of reparsing it for every subsequent token.
    const result = this.agent === "claude"
      ? checkpoints.filter(checkpoint => checkpoint.value.type === "result").at(-1)
      : undefined;
    if (result) {
      this.stableOffset = result.end;
      this.stableSegments = parseAgentStream(this.agent, raw.slice(0, result.end));
    }

    let sliceStart = this.stableOffset;
    for (const checkpoint of checkpoints) {
      const checkpointId = agentCheckpointId(this.agent, checkpoint.value);
      if (checkpoint.end > sliceStart && (!checkpointId || !this.seenCheckpointIds.has(checkpointId))) {
        const parsed = parseAgentStream(this.agent, raw.slice(sliceStart, checkpoint.end));
        this.stableSegments.push(...parsed);
      }
      if (checkpointId) this.seenCheckpointIds.add(checkpointId);
      sliceStart = Math.max(sliceStart, checkpoint.end);
    }
    this.stableOffset = sliceStart;
    this.segments = [
      ...this.stableSegments,
      ...parseAgentStream(this.agent, raw.slice(this.stableOffset)),
    ];
    return this.segments;
  }
}

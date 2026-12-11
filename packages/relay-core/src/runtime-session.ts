import type { AgentName } from "./state.js";
import { parseJsonObject } from "./shell.js";

/**
 * A runtime CLI's own conversation id, read from its stream, so an interrupted
 * run can later be resumed inside the same conversation (`--resume`).
 *
 * The id is later passed back on a command line, so anything but a plain id
 * is refused.
 */
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export const RESUMABLE_AGENTS: readonly AgentName[] = ["claude", "codex", "antigravity", "grok"];

export function claudeResultFailure(event: Record<string, unknown>): string | undefined {
  if (event.type !== "result" || event.is_error !== true) return undefined;
  if (typeof event.result === "string" && event.result.trim()) return event.result;
  const errors: unknown[] = Array.isArray(event.errors) ? event.errors : [];
  const message = errors.find((error): error is string => typeof error === "string" && Boolean(error.trim()));
  return message ?? "Claude reported a failed turn.";
}

/** Match runtime startup diagnostics narrowly. Other failures keep the conversation. */
export function runtimeResumeUnavailable(agent: AgentName, diagnostic: string): boolean {
  return diagnostic.split("\n").some(raw => {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim().replace(/^(?:error|antigravity acp|grok build acp):\s*/i, "");
    if (agent === "claude") return /^no conversation found(?: with session ID:\s+[\w-]+)?\.?$/i.test(line);
    if (agent === "codex") {
      return /^(?:no saved session found with ID\s+[\w-]+|no rollout found for (?:thread|conversation) id\s+[\w-]+|thread not found:\s+[\w-]+)\.?$/i.test(line);
    }
    if (agent === "grok") return /^Grok Build (?:conversation not found|ACP does not support resuming sessions)\.?$/i.test(line);
    return agent === "antigravity" && /^(?:conversation not found|Antigravity ACP does not support resuming sessions)\.?$/i.test(line);
  });
}

export function extractRuntimeSessionId(stdout: string, agent: AgentName): string | undefined {
  if (!RESUMABLE_AGENTS.includes(agent)) return undefined;
  for (const line of stdout.split("\n")) {
    const event = parseJsonObject(line);
    if (!event) continue;
    const id = agent === "codex"
      ? event.type === "thread.started" ? event.thread_id : undefined
      : (agent === "antigravity" || agent === "grok") && event.type !== "relay.runtime.session" ? undefined : event.session_id;
    if (agent === "claude" && runtimeResumeUnavailable(agent, claudeResultFailure(event) ?? "")) continue;
    if (isResumableSessionId(id)) return id;
  }
  return undefined;
}

export function isResumableSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

/** Retain startup metadata independently of the adapter's bounded transcript. */
export class RuntimeSessionStream {
  private pending = "";
  private oversized = false;
  private id: string | undefined;

  constructor(private readonly agent: AgentName) {}

  feed(chunk: string): void {
    if (this.id || !RESUMABLE_AGENTS.includes(this.agent)) return;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const end = newline === -1 ? chunk.length : newline;
      // An unterminated/malformed event must not turn metadata capture into
      // an unbounded transcript. Startup records fit within this generous cap.
      if (!this.oversized && this.pending.length + end - offset <= 1_048_576) {
        this.pending += chunk.slice(offset, end);
      } else {
        this.pending = "";
        this.oversized = true;
      }
      if (newline === -1) break;
      if (!this.oversized) this.id = extractRuntimeSessionId(this.pending, this.agent);
      this.pending = "";
      this.oversized = false;
      if (this.id) return;
      offset = newline + 1;
    }
  }

  finish(): string | undefined {
    return this.id ?? (!this.oversized ? extractRuntimeSessionId(this.pending, this.agent) : undefined);
  }
}

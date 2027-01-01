import type { CodexCollaborationEvent, CodexSubagentStatus } from "./codex-collaboration.js";
import { RuntimeLines } from "./runtime-lines.js";
import { asRecord, parseJsonObject } from "./shell.js";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 2000) : null;
}

// Claude correlates Agent results by tool_use_id. Background launches return
// immediately, then settle via a task_notification (also keyed by task_id).
export class ClaudeCollaborationStream {
  private readonly lines = new RuntimeLines();
  private readonly agents = new Map<string, CodexCollaborationEvent>();
  private readonly background = new Set<string>();
  private readonly tasks = new Map<string, string>();
  private readonly finished = new Set<string>();

  feed(chunk: string): CodexCollaborationEvent[] {
    const events: CodexCollaborationEvent[] = [];
    const settle = (id: string, status: CodexSubagentStatus, message: string | null) => {
      const agent = this.agents.get(id);
      if (!agent || this.finished.has(id)) return;
      this.finished.add(id);
      events.push({ ...agent, id: id + ":result", tool: "wait", agentsStates: { [id]: { status, message } } });
    };
    for (const line of this.lines.feed(chunk)) {
      const frame = parseJsonObject(line);
      if (!frame) continue;
      if (frame.type === "system") {
        const task = text(frame.task_id);
        const id = text(frame.tool_use_id) ?? (task && this.tasks.get(task));
        if (!id || !this.agents.has(id)) continue;
        if (frame.subtype === "task_started" && task) this.tasks.set(task, id);
        if (frame.subtype === "task_notification") {
          const status = frame.status === "completed" ? "completed" : frame.status === "failed" ? "errored"
            : frame.status === "stopped" ? "interrupted" : null;
          if (status) settle(id, status, text(frame.summary));
        }
        continue;
      }
      const content = asRecord(frame.message).content;
      if (!Array.isArray(content)) continue;
      for (const item of content) {
        const block = asRecord(item);
        if (frame.type === "assistant" && block.type === "tool_use" && (block.name === "Agent" || block.name === "Task")) {
          const id = text(block.id);
          if (!id || this.agents.has(id)) continue;
          const input = asRecord(block.input);
          if (input.run_in_background === true) this.background.add(id);
          const event: CodexCollaborationEvent = {
            id, tool: "spawnAgent", status: "completed",
            senderThreadId: text(frame.parent_tool_use_id) ?? "root", receiverThreadIds: [id],
            prompt: text(input.description) ?? text(input.name) ?? text(input.subagent_type),
            model: text(input.model), reasoningEffort: null,
            agentsStates: { [id]: { status: "running", message: null } },
          };
          this.agents.set(id, event);
          events.push(event);
        } else if (frame.type === "user" && block.type === "tool_result") {
          const id = text(block.tool_use_id);
          if (!id || !this.agents.has(id)) continue;
          const result = asRecord(frame.tool_use_result);
          if (!block.is_error && (this.background.has(id) || result.status === "async_launched")) {
            const task = text(result.agentId);
            if (task) this.tasks.set(task, id);
            continue;
          }
          const message = Array.isArray(block.content)
            ? text(block.content.map(part => text(asRecord(part).text)).filter(Boolean).join("\n"))
            : text(block.content);
          settle(id, block.is_error ? "errored" : "completed", message);
        }
      }
    }
    return events;
  }
}

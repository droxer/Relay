import type { AgentName } from "../../types.ts";
import { asRecord, toolInput } from "./builders.ts";
import { safeParse, stripAnsi } from "./records.ts";

type Status = "pending" | "in_progress" | "completed";
export type RunStep = { text: string; status: Status; id?: string };
type Json = Record<string, unknown>;
export type RunPlan = {
  steps: readonly RunStep[];
  tail?: string;
  creates?: ReadonlyMap<string, string>;
};

function statusOf(value: unknown): Status | undefined {
  if (value === "completed" || value === "pending" || value === "in_progress") return value;
  if (value === "inProgress") return "in_progress";
}

function snapshot(plan: RunPlan, items: unknown): RunPlan {
  if (!Array.isArray(items)) return plan;
  const steps: RunStep[] = [];
  let binary = true;
  for (const value of items) {
    const item = asRecord(value);
    const text = item.text ?? item.content ?? item.step;
    const status = statusOf(item.status);
    if (typeof text !== "string" || !text.trim() || (!status && typeof item.completed !== "boolean")) return plan;
    if (status) binary = false;
    steps.push({ text: text.trim(), status: status ?? (item.completed ? "completed" : "pending") });
  }
  // Native codex exec only distinguishes finished and unfinished entries.
  const next = binary && steps.find(step => step.status === "pending");
  if (next) next.status = "in_progress";
  return { steps };
}

function toolPlan(plan: RunPlan, name: unknown, args: unknown): RunPlan {
  if (typeof name !== "string") return plan;
  const input = toolInput(args);
  switch (name.toLowerCase().replaceAll("_", "")) {
    case "todowrite": case "updatetodos": case "relayupdateplan": case "updateplan":
      return snapshot(plan, input.todos ?? input.plan ?? input.items);
    default: return plan;
  }
}

// TaskCreate gets its real task id from the result. Relate it to the tool
// call before accepting TaskUpdate, even when several creates overlap.
function claudePlan(plan: RunPlan, event: Json): RunPlan {
  if (event.parent_tool_use_id || (event.type !== "assistant" && event.type !== "user")) return plan;
  const blocks = asRecord(event.message).content;
  if (!Array.isArray(blocks)) return plan;
  for (const value of blocks) {
    const block = asRecord(value);
    if (block.type === "tool_result" && typeof block.tool_use_id === "string" && plan.creates?.has(block.tool_use_id)) {
      const creates = new Map(plan.creates);
      const text = creates.get(block.tool_use_id)!;
      creates.delete(block.tool_use_id);
      plan = { ...plan, creates };
      if (block.is_error) continue;
      const result = asRecord(asRecord(event.tool_use_result).task);
      const id = result.id ?? (typeof block.content === "string" && /^Task #(\d+) created/i.exec(block.content)?.[1]);
      if ((typeof id === "string" || typeof id === "number") && id && !plan.steps.some(step => step.id === String(id))) {
        plan = { ...plan, steps: [...plan.steps, { id: String(id), text, status: "pending" }] };
      }
    }
    if (block.type !== "tool_use" || event.type !== "assistant") continue;
    const input = asRecord(block.input);
    const subject = typeof input.subject === "string" ? input.subject.trim() : "";
    if (block.name === "TaskCreate" && typeof block.id === "string" && subject) {
      plan = { ...plan, creates: new Map(plan.creates).set(block.id, subject) };
    } else if (block.name === "TaskUpdate" && input.taskId) {
      const id = String(input.taskId);
      const steps = input.status === "deleted" ? plan.steps.filter(step => step.id !== id)
        : plan.steps.map(step => step.id !== id ? step : {
          ...step, text: subject || step.text, status: statusOf(input.status) ?? step.status,
        });
      plan = { ...plan, steps };
    } else {
      plan = toolPlan(plan, block.name, input);
    }
  }
  return plan;
}

function applyRecord(agent: AgentName, plan: RunPlan, event: Json): RunPlan {
  switch (agent) {
    case "codex": {
      if (event.type === "turn.started") return { steps: [] };
      const item = asRecord(event.item);
      if (item.type === "todo_list" && ["item.started", "item.updated", "item.completed"].includes(String(event.type))) {
        return snapshot(plan, item.items);
      }
      return plan;
    }
    case "claude": return claudePlan(plan, event);
    case "pi": {
      if (event.type === "tool_execution_start") return toolPlan(plan, event.toolName, event.args);
      const message = asRecord(event.message);
      if (event.type === "message_update" && (event.message === undefined || message.role === "assistant")) {
        const update = asRecord(event.assistantMessageEvent);
        if (update.type !== "toolcall_end") return plan;
        const call = asRecord(update.toolCall);
        return toolPlan(plan, call.name, call.arguments ?? call.args);
      }
      if (event.type === "message_end" && message.role === "assistant" && Array.isArray(message.content)) {
        for (const value of message.content) {
          const call = asRecord(value);
          if (call.type === "toolCall") plan = toolPlan(plan, call.name, call.arguments);
        }
      }
      return plan;
    }
    case "opencode": case "antigravity": case "grok": {
      if (event.type === "relay.runtime.plan") return snapshot(plan, event.items);
      const part = asRecord(event.part);
      const state = asRecord(part.state);
      if (event.type !== "tool_use" || state.status === "error") return plan;
      // The ACP translator uses "tool" when a call only supplies a title.
      return toolPlan(plan, part.tool === "tool" ? state.title : part.tool, state.input);
    }
  }
}

// Keep only the unfinished JSONL frame between output batches. A projection
// may branch from an earlier snapshot, so never mutate the prior plan.
export function appendRunPlan(agent: AgentName, previous: RunPlan | undefined, chunk: string): RunPlan {
  let plan: RunPlan = previous ?? { steps: [] };
  const lines = ((plan.tail ?? "") + chunk).split("\n");
  let tail = "";
  for (const [index, line] of lines.entries()) {
    // Only a complete JSON frame may change the plan. Plain output, tool
    // results containing code examples and partial records are never steps.
    const last = index === lines.length - 1;
    if (!line || !line.trimStart().startsWith("{")) continue;
    const candidate = /todo|plan|TaskCreate|TaskUpdate|tool_result|turn\.started/i.test(line);
    if (last && (!candidate || !line.trimEnd().endsWith("}"))) {
      tail = line;
      continue;
    }
    if (!candidate) continue;
    const event = safeParse(stripAnsi(line));
    if (event) plan = applyRecord(agent, plan, event);
    else if (last) tail = line;
  }
  return { ...plan, tail };
}

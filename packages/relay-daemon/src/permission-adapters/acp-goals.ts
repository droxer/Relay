import { setTimeout as delay } from "node:timers/promises";
import { asRecord, type AcpConnection } from "./acp-connection.js";

// Grok Build can advertise a bundled skill as "goal". It expands into
// instructions for the model and does not guarantee native goal updates.
function isGoalCommand(value: unknown): boolean {
  const command = asRecord(value);
  if (command.name !== "goal") return false;
  const { path } = asRecord(command._meta);
  return typeof path !== "string" || !/(?:^|[\\/])SKILL\.md$/i.test(path);
}

// A command list can arrive before session/new resolves. Snapshot the selected
// session once, before sending any work. Never replay a prompt to switch drivers.
export class AcpGoalCommands {
  private readonly supported = new Map<string, boolean>();
  private readonly ready = Promise.withResolvers<void>();
  private selected?: string;

  update(id: unknown, update: Record<string, unknown>): void {
    if (typeof id !== "string" || update.sessionUpdate !== "available_commands_update") return;
    this.supported.set(id, Array.isArray(update.availableCommands)
      && update.availableCommands.some(isGoalCommand));
    if (id === this.selected) this.ready.resolve();
  }

  async supports(sessionId: string, waitMs = 750, signal?: AbortSignal): Promise<boolean> {
    this.selected = sessionId;
    if (!this.supported.has(sessionId)) await Promise.race([this.ready.promise, delay(waitMs, undefined, { ref: false, signal })]);
    return this.supported.get(sessionId) === true;
  }
}

export type GoalStatus = "complete" | "paused" | "blocked" | "budgetLimited";

// A successful session/prompt can just acknowledge the command. Wait for the
// matching terminal state, keeping the same process and permission broker alive.
export class AcpGoal {
  private id?: string;
  private readonly seen = Promise.withResolvers<void>();
  private readonly terminal = Promise.withResolvers<GoalStatus>();

  constructor(readonly objective: string) {}

  observe(id: unknown, objective: unknown, status: unknown): void {
    this.seen.resolve();
    if (typeof id !== "string" || !id || objective !== this.objective || (this.id && id !== this.id)) {
      this.terminal.resolve("blocked");
      return;
    }
    this.id = id;
    if (status === "active") return;
    if (status === "budget_limited") return this.terminal.resolve("budgetLimited");
    if (typeof status === "string" && /(^|_)paused$/.test(status)) return this.terminal.resolve("paused");
    this.terminal.resolve(status === "complete" ? "complete" : "blocked");
  }

  async wait(connection: AcpConnection): Promise<GoalStatus> {
    const closed = connection.closed.then(error => { throw error; });
    await Promise.race([this.seen.promise, closed, delay(5000, undefined, { ref: false })]);
    if (!this.id) return "blocked";
    return Promise.race([this.terminal.promise, closed]);
  }
}

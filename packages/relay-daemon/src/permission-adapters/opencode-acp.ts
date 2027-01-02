// OpenCode adapter: runs one prompt through `opencode acp` (Agent Client
// Protocol, JSON-RPC over stdio) so OpenCode's permission requests reach a
// person, and prints run-format NDJSON. Text events carry `delta: true` so
// renderers append ACP chunks immediately rather than waiting for a whole part.
//
// Verified against opencode 2.2.0. `opencode acp` takes no --cwd: the working
// directory rides `session/new`. An ask arrives as `session/request_permission`
// with `once` (allow_once), `always` (allow_always), and `reject` (reject_once)
// options. The answer is always one-shot: `always` is never selected, because
// the broker grants one approval at a time and keeps no standing rule.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AcpConnection, asRecord, MethodNotFound, withAcpChild, type JsonRpcMessage } from "./acp-connection.js";
import { AcpGoal, AcpGoalCommands } from "./acp-goals.js";
import { answerPermissionRequest, isPromptUpdate, RunJsonWriter, SessionUpdateTranslator, type AskBroker } from "./acp-session-updates.js";
import {
  askBroker,
  LiveMessageDeliveryUnknown,
  listenForLiveMessages,
  NATIVE_RUNTIME_STARTUP_TIMEOUT_MS,
  runtimeEnv, connectionServers,
  type LiveMessageHandler,
  type LiveMessageListener,
} from "./protocol.js";

const ACP_PROTOCOL_VERSION = 1;

export interface OpenCodeAcpOptions {
  /** The OpenCode executable; `opencode` on PATH by default. */
  opencodeCommand?: string;
  /** Absolute workspace the session works in. */
  cwd: string;
  /** A `provider/model` id to select; omitted keeps OpenCode's own default. */
  model?: string;
  effort?: string;
  prompt: string;
  goal?: string;
  promptFile?: string;
}

export interface OpenCodeAcpIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  ask: AskBroker;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Starts listening for a person's live messages; defaults to the run's broker. */
  listen?: Listen;
}

/** Starts listening for live messages; undefined when the run has no broker. */
export type Listen = (handler: LiveMessageHandler) => LiveMessageListener | undefined;

// OpenCode acknowledges the command before doing any work. The session's
// goal metadata, not the prompt reply, identifies the end of its background loop.
class OpenCodeGoal extends AcpGoal {
  hasReply = false;
  replaying = false;

  update(update: Record<string, unknown>): void {
    if (update.sessionUpdate === "agent_message_chunk") this.hasReply = true;
    if (update.sessionUpdate !== "session_info_update") return;
    const meta = asRecord(update._meta);
    if (!("opencode/goal" in meta)) return;
    const { id, status, objective } = asRecord(meta["opencode/goal"]);
    this.observe(id, objective, status);
  }
}

function goalObjective(options: OpenCodeAcpOptions): string | undefined {
  if (!options.goal) return;
  // OpenCode caps objectives at 4,000 characters. Keep long instructions in
  // the daemon's existing private per-run input file until the loop finishes.
  const prompt = options.prompt.trim();
  if (prompt.length <= 4000) return prompt;
  if (!options.promptFile) return;
  const objective = `Read the complete assignment in ${JSON.stringify(options.promptFile)} before starting. Follow its instructions and verify every criterion.\n${options.goal.trim()}`;
  return objective.length <= 4000 ? objective : undefined;
}

interface ActivePrompt {
  sessionId: string;
  asks: AbortController;
  acknowledge(): void;
  goal?: OpenCodeGoal;
}

/** Runs one session; resolves to the process exit code. */
export async function runOpenCodeAcp(options: OpenCodeAcpOptions, io: OpenCodeAcpIo): Promise<number> {
  if (io.signal?.aborted) return 130;
  const writer = new RunJsonWriter(io.stdout);
  const translator = new SessionUpdateTranslator(writer);
  const progress: { active?: ActivePrompt } = {};
  const commands = options.goal ? new AcpGoalCommands() : undefined;
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(new Error("Starting OpenCode timed out before the prompt began.")), io.startupTimeoutMs ?? NATIVE_RUNTIME_STARTUP_TIMEOUT_MS);
  const signal = io.signal ? AbortSignal.any([io.signal, startup.signal]) : startup.signal;
  let started = false;
  const markStarted = (): void => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    writer.started();
  };
  try {
    return await withAcpChild(
      {
        label: "opencode acp",
        command: options.opencodeCommand ?? "opencode",
        args: ["acp"],
        cwd: options.cwd,
        env: runtimeEnv(io.env ?? process.env),
        stderr: io.stderr,
        signal,
        onAbort(connection) {
          const turn = progress.active;
          if (turn?.goal) connection.notify("session/cancel", { sessionId: turn.sessionId });
          turn?.asks.abort();
        },
        onRequest: async (message: JsonRpcMessage) => {
          if (message.method === "session/request_permission") {
            const turn = progress.active;
            if (!turn || turn.goal?.replaying || turn.asks.signal.aborted || message.params?.sessionId !== turn.sessionId) return { outcome: { outcome: "cancelled" } };
            turn.acknowledge();
            const response = await answerPermissionRequest(message.params, translator, question => io.ask(question, turn.asks.signal));
            return turn.asks.signal.aborted ? { outcome: { outcome: "cancelled" } } : response;
          }
          throw new MethodNotFound(`Method not found: ${String(message.method)}`);
        },
        onNotification: (message: JsonRpcMessage) => {
          if (message.method !== "session/update") return;
          const update = asRecord(message.params?.update);
          const turn = progress.active;
          if (!turn) commands?.update(message.params?.sessionId, update);
          if (!turn || message.params?.sessionId !== turn.sessionId) return;
          if (turn.goal?.replaying && update.sessionUpdate !== "agent_message_chunk") return;
          turn.goal?.update(update);
          if (!turn.asks.signal.aborted && isPromptUpdate(update)) turn.acknowledge();
          translator.apply(update);
        },
      },
      async (connection) => {
        try {
          const stopReason = await runPrompt(
            connection,
            options,
            io.listen ?? ((handler) => listenForLiveMessages(handler, io.env ?? process.env)),
            markStarted,
            progress,
            writer,
            connectionServers(io.env),
            commands,
          );
          if (stopReason !== "end_turn") {
            reportFailure(io, writer, `OpenCode stopped the turn (${stopReason}).`);
            return 1;
          }
          return 0;
        } catch (error) {
          reportFailure(io, writer, error instanceof Error ? error.message : String(error));
          return io.signal?.aborted ? 130 : 1;
        }
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

function reportFailure(io: OpenCodeAcpIo, writer: RunJsonWriter, message: string): void {
  writer.error(message);
  io.stderr.write(`error: failed to run prompt: ${message}\n`);
}

async function runPrompt(
  connection: AcpConnection,
  options: OpenCodeAcpOptions,
  listen: Listen,
  markStarted: () => void,
  progress: { active?: ActivePrompt },
  writer: RunJsonWriter,
  mcpServers: Record<string, unknown>[],
  commands?: AcpGoalCommands,
): Promise<string> {
  const init = asRecord(await connection.request("initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    // OpenCode runs its own tools; the adapter offers no file system or terminal.
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }));
  const session = asRecord(await connection.request("session/new", { cwd: options.cwd, mcpServers }));
  const sessionId = session.sessionId;
  if (typeof sessionId !== "string" || !sessionId) throw new Error("OpenCode did not open a session");
  if (options.model) {
    await connection.request("session/set_config_option", { sessionId, configId: "model", value: options.model });
  }
  if (options.effort) {
    await connection.request("session/set_config_option", { sessionId, configId: "effort", value: options.effort });
  }
  const objective = goalObjective(options);
  const goal = objective && await commands?.supports(sessionId) ? new OpenCodeGoal(objective.replace(/\s+/g, " ")) : undefined;
  // ACP has no steer. A person's message ends the turn in flight
  // (`session/cancel`) and becomes the next prompt of the same session, so
  // OpenCode keeps everything it did; the run ends with the last turn's reason.
  type FollowUp = { text: string; acknowledgement: ReturnType<typeof Promise.withResolvers<void>> };
  const queued: FollowUp[] = [];
  let active: FollowUp[] = [];
  let finished = false;
  const confirmPrompt = (): void => {
    for (const message of active) message.acknowledgement.resolve();
    active = [];
  };
  const acknowledge = (): void => {
    markStarted();
    confirmPrompt();
  };
  const listener = listen(async (message) => {
    if (goal) throw new Error("Stop the active OpenCode goal before sending another prompt.");
    if (finished) throw new Error("OpenCode has no turn in progress to take the message.");
    const acknowledgement = Promise.withResolvers<void>();
    queued.push({ text: message.text, acknowledgement });
    const turn = progress.active;
    if (turn && !turn.asks.signal.aborted) {
      connection.notify("session/cancel", { sessionId });
      // The peer may wait for the permission response before ending the turn.
      turn.asks.abort();
    }
    await acknowledgement.promise;
    return "interrupt";
  });
  try {
    let text = goal ? "/goal " + goal.objective : options.prompt;
    for (;;) {
      const asks = new AbortController();
      progress.active = { sessionId, asks, acknowledge, goal };
      let result: Record<string, unknown>;
      try {
        result = asRecord(await connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }));
        if (goal && result.stopReason === "end_turn") {
          markStarted();
          const status = await goal.wait(connection);
          // Background turns in OpenCode 2.5 are only delivered on session/load.
          // Replay assistant text alone, without duplicating tools or permissions.
          if (status !== "blocked" && !goal.hasReply && asRecord(init.agentCapabilities).loadSession === true) {
            goal.replaying = true;
            await connection.request("session/load", { sessionId, cwd: options.cwd, mcpServers });
          }
          writer.goal(status);
        }
      } finally {
        delete progress.active;
        asks.abort();
      }
      const stopReason = typeof result.stopReason === "string" ? result.stopReason : "unknown";
      if (stopReason !== "unknown") markStarted();
      if (result.usage) {
        const usage = asRecord(result.usage);
        writer.usage({
          input: usage.inputTokens, output: usage.outputTokens,
          cacheRead: usage.cachedReadTokens, cacheWrite: usage.cachedWriteTokens,
        });
      }
      if (stopReason === "end_turn") confirmPrompt();
      else for (const message of active) {
        message.acknowledgement.reject(new LiveMessageDeliveryUnknown(`OpenCode stopped the follow-up (${stopReason}).`));
      }
      if (queued.length === 0) {
        if (options.goal && !goal && stopReason === "end_turn") writer.goal("relay");
        return stopReason;
      }
      active = queued.splice(0);
      text = active.map(message => message.text).join("\n\n");
    }
  } finally {
    finished = true;
    for (const message of queued) message.acknowledgement.reject(new Error("OpenCode stopped before sending the next prompt."));
    for (const message of active) {
      message.acknowledgement.reject(new LiveMessageDeliveryUnknown("OpenCode stopped before acknowledging the follow-up."));
    }
    listener?.close();
  }
}

export function parseArgs(argv: string[]): OpenCodeAcpOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) throw new Error(`Unexpected argument: ${flag}`);
    values.set(flag.slice(2), value);
  }
  const promptArg = values.get("prompt");
  const promptFile = values.get("prompt-file");
  if ((promptArg === undefined) === (promptFile === undefined)) throw new Error("Pass either --prompt or --prompt-file.");
  const prompt = promptFile === undefined ? promptArg! : readFileSync(promptFile, "utf8");
  return {
    ...(values.has("goal") ? { goal: values.get("goal"), promptFile } : {}),
    opencodeCommand: values.get("opencode") ?? "opencode",
    cwd: values.get("cwd") ?? process.cwd(),
    ...(values.get("effort") ? { effort: values.get("effort") } : {}),
    ...(values.get("model") ? { model: values.get("model") } : {}),
    prompt,
  };
}

async function main(): Promise<void> {
  let options: OpenCodeAcpOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`relay opencode adapter: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const abort = new AbortController();
  process.once("SIGTERM", () => abort.abort("SIGTERM"));
  process.once("SIGINT", () => abort.abort("SIGINT"));
  process.stdout.on("error", () => {});
  const code = await runOpenCodeAcp(options, {
    stdout: process.stdout,
    stderr: process.stderr,
    ask: (question, signal) => askBroker(question, process.env, signal),
    signal: abort.signal,
  });
  process.exitCode = code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}

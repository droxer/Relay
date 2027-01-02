import { nativeCommand } from "../native-command.js";
// Codex adapter. `codex exec` never asks for approval, so a run that asks a
// person drives `codex app-server` (JSON-RPC over stdio) instead: it starts or
// resumes a thread with approvals on request inside the workspace-write
// sandbox, runs one turn, relays each approval request to the run's broker,
// and prints exec-style JSONL with live reply deltas (codex-exec-events.ts).
// A `request_user_input` from the agent becomes a question prompt the person
// answers in Relay. Verified against codex-cli 0.163.0.
// Usage: node codex-app-server.js [-c key=value]... --cwd <dir>
//          [--model <id>] [--effort <level>] [--resume <thread id>] -- <prompt>
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { readFileSync, realpathSync } from "node:fs";
import { outputLimitFields, readAdapterOutput } from "./adapter-output.js";
import { fileURLToPath } from "node:url";
import { CodexExecEventTranslator, type ExecEvent } from "./codex-exec-events.js";
import type { PermissionAnswers, PermissionQuestionItem } from "relay-core";
import {
  askBroker,
  LiveMessageDeliveryUnknown,
  listenForLiveMessages,
  NATIVE_RUNTIME_STARTUP_TIMEOUT_MS,
  runtimeEnv,
  type LiveMessageHandler,
  type LiveMessageListener,
  type PermissionAnswer,
  type PermissionQuestion,
} from "./protocol.js";

type Json = Record<string, unknown>;
/** Asks about one request; `signal` fires once the turn is over and nobody can act on the answer. */
type Ask = (question: PermissionQuestion, signal?: AbortSignal) => Promise<PermissionAnswer>;
/** Starts listening for a person's live messages; undefined when the run has no broker. */
type Listen = (handler: LiveMessageHandler) => LiveMessageListener | undefined;

export interface CodexAdapterOptions {
  config: string[];
  cwd: string;
  model?: string;
  effort?: string;
  resume?: string;
  images?: string[];
  prompt: string;
  goal?: string;
}

/** Room for a person to read what changes; the backend caps the whole input. */
const DIFF_PREVIEW_LIMIT = 1_500;
const KILL_GRACE_MS = 2_000;
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

export function parseCodexAdapterArgs(argv: string[]): CodexAdapterOptions {
  const config: string[] = [];
  const images: string[] = [];
  let cwd: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let resume: string | undefined;
  let promptFile: string | undefined;
  let goal: string | undefined;
  let index = 0;
  const value = (flag: string): string => {
    const next = argv[++index];
    if (next === undefined) throw new Error(`${flag} needs a value.`);
    return next;
  };
  for (; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") break;
    if (arg === "-c" || arg === "--config") config.push(value(arg));
    else if (arg === "--image") images.push(value(arg));
    else if (arg === "--cwd") cwd = value(arg);
    else if (arg === "--effort") effort = value(arg);
    else if (arg === "--model") model = value(arg);
    else if (arg === "--goal") goal = value(arg);
    else if (arg === "--resume") resume = value(arg);
    else if (arg === "--prompt-file") promptFile = value(arg);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (promptFile && index < argv.length) throw new Error("Pass either --prompt-file or -- <prompt>.");
  const prompt = promptFile ? readFileSync(promptFile, "utf8") : argv.slice(index + 1).join(" ");
  if (!cwd) throw new Error("--cwd is required.");
  if (!prompt) throw new Error("A prompt is required.");
  if (goal !== undefined && (!goal.trim() || goal.length > 4000 || resume || images.length)) {
    throw new Error("A Codex goal requires a fresh text-only conversation and a non-empty objective.");
  }
  return { config, ...(goal ? { goal } : {}), ...(images.length ? { images } : {}), cwd, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(resume ? { resume } : {}), prompt };
}

/** Minimal JSON-RPC peer over a child's stdio. */
class RpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  private closedError?: Error;

  constructor(
    private readonly child: ChildProcessByStdio<Writable, Readable, Readable>,
    handlers: {
      notification(method: string, params: Json): void;
      request(method: string, params: Json): Promise<Json | undefined>;
      closed(error: Error): void;
    },
  ) {
    const closed = (message: string): void => {
      if (this.closedError) return;
      const error = new LiveMessageDeliveryUnknown(message);
      this.failAll(error);
      handlers.closed(error);
    };
    child.stdin.on("close", () => closed("Codex app-server closed its input stream."));
    child.stdin.on("error", error => closed(`Codex app-server input failed: ${error.message}`));
    readAdapterOutput(child.stdout, (line) => {
      if (!line.trim()) return;
      let message: Json;
      try {
        message = JSON.parse(line) as Json;
      } catch {
        process.stderr.write(`relay codex adapter: unreadable app-server line\n`);
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        process.stderr.write(`relay codex adapter: invalid app-server message\n`);
        return;
      }
      const id = message.id as number | string | undefined;
      const method = typeof message.method === "string" ? message.method : undefined;
      if (method && id !== undefined) {
        void handlers.request(method, record(message.params)).then(
          (result) => this.send(result === undefined
            ? { id, error: { code: -32601, message: `Unsupported request: ${method}` } }
            : { id, result }),
          (error: unknown) => this.send({ id, error: { code: -32603, message: errorMessage(error) } }),
        );
      } else if (method) {
        handlers.notification(method, record(message.params));
      } else if (typeof id === "number" && this.pending.has(id)) {
        const waiter = this.pending.get(id)!;
        this.pending.delete(id);
        if (message.error) waiter.reject(new Error(str(record(message.error).message) || "app-server request failed"));
        else waiter.resolve(record(message.result));
      }
    }, error => closed(error.message), () => closed("Codex app-server closed its output stream."));
  }

  request(method: string, params: Json): Promise<Json> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string): void {
    this.send({ method });
  }

  failAll(error: Error): void {
    this.closedError ??= error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private send(message: Json): void {
    if (!this.closedError && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

/**
 * Runs one turn and resolves the process exit code: 0 when the turn
 * completed, 1 when it failed or the app-server went away.
 */
export async function runCodexTurn(
  options: CodexAdapterOptions,
  io: {
    codexBin?: string;
    emit(event: ExecEvent): void;
    ask?: Ask;
    signal?: AbortSignal;
    startupTimeoutMs?: number;
    listen?: Listen;
  },
): Promise<number> {
  if (io.signal?.aborted) return 130;
  const ask = io.ask ?? ((question: PermissionQuestion, signal?: AbortSignal) => askBroker(question, process.env, signal));
  // A question still open when the turn ends hangs up, so the broker
  // withdraws its prompt and no open socket keeps this process alive.
  const asks = new AbortController();
  const translator = new CodexExecEventTranslator();
  const fileChanges = new Map<string, Json>();
  const emitAll = (events: ExecEvent[]): void => events.forEach(io.emit);
  const invocation = nativeCommand(io.codexBin ?? "codex", ["app-server", ...(options.goal ? ["-c", "features.goals=true"] : []), ...options.config.flatMap((entry) => ["-c", entry])], runtimeEnv());
  const child = spawn(invocation.command, invocation.args, {
    cwd: options.cwd,
    env: runtimeEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  // app-server logs with ANSI colors; the run transcript keeps plain text.
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => process.stderr.write(chunk.replace(ANSI_ESCAPE, "")));
  let settled = false;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => { resolveDone = resolve; });
  const settle = (code: number): void => {
    if (settled) return;
    settled = true;
    resolveDone(code);
  };
  // Only this run's thread finishes the run; a sub-agent's turn does not.
  let threadId: string | undefined;
  // The turn a live message steers; `turn/steer` refuses any other.
  let activeTurnId: string | undefined;
  const ownsThread = (params: Json): boolean => threadId !== undefined && params.threadId === threadId;
  const startup = setTimeout(() => {
    io.emit({ type: "error", message: "Starting Codex timed out before the turn began." });
    settle(1);
  }, io.startupTimeoutMs ?? NATIVE_RUNTIME_STARTUP_TIMEOUT_MS);
  let turnStarted = false;
  const markTurnStarted = (turnId: string): void => {
    if (turnId && !activeTurnId) {
      activeTurnId = turnId;
      translator.turnStarted(turnId);
    }
    if (!turnStarted) {
      turnStarted = true;
      clearTimeout(startup);
    } else if (!options.goal) return;
    io.emit({ type: "turn.started" });
  };
  // Setting an active goal starts its first turn. Only a matching read after
  // the last turn has settled can close this run, never a notification alone.
  let readRevision = 0;
  const refreshGoal = async (): Promise<void> => {
    if (!options.goal || !threadId || !turnStarted || activeTurnId || settled) return;
    const revision = ++readRevision;
    try {
      const { goal } = await peer.request("thread/goal/get", { threadId });
      if (settled || revision !== readRevision || activeTurnId) return;
      const snapshot = record(goal);
      const status = snapshot.threadId === threadId && snapshot.objective === options.goal
        ? str(snapshot.status) : "unknown";
      if (status === "active") return;
      io.emit({ type: "relay.goal", status });
      settle(0);
    } catch (error) {
      if (settled || revision !== readRevision || activeTurnId) return;
      io.emit({ type: "error", message: errorMessage(error) });
      settle(1);
    }
  };
  const peer = new RpcPeer(child, {
    closed: error => {
      if (settled) return;
      io.emit({ type: "error", ...outputLimitFields(error.message), message: error.message });
      settle(1);
    },
    notification: (method, params) => {
      if (settled) return;
      if (options.goal && ownsThread(params) && (method === "thread/goal/updated" || method === "thread/goal/cleared")) {
        void refreshGoal();
        return;
      }
      if (method === "turn/started" && ownsThread(params)) {
        readRevision++;
        markTurnStarted(str(record(params.turn).id));
        return;
      }
      if (method === "item/started" || method === "item/completed") rememberFileChange(record(params.item), fileChanges);
      emitAll(translator.notification(method, params));
      if (method === "turn/completed" && ownsThread(params)) {
        if (options.goal && (!activeTurnId || record(params.turn).id !== activeTurnId)) return;
        activeTurnId = undefined;
        if (record(params.turn).status !== "completed") settle(1);
        else if (options.goal) void refreshGoal();
        else settle(0);
      }
    },
    request: (method, params) => answerServerRequest(method, params, (question) => ask(question, asks.signal), fileChanges),
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  child.on("error", (error) => {
    io.emit({ type: "error", message: `Could not start codex app-server: ${error.message}` });
    settle(1);
  });
  child.on("exit", (code, signal) => {
    if (settled) return;
    peer.failAll(new LiveMessageDeliveryUnknown("Codex app-server exited before acknowledging the request."));
    io.emit({ type: "error", message: `codex app-server exited before the turn finished (${signal ?? `code ${code}`}).` });
    settle(1);
  });
  let stoppingGoal: Promise<unknown> | undefined;
  const onAbort = (): void => {
    if (settled) return;
    if (options.goal && threadId) {
      const requests = [peer.request("thread/goal/set", { threadId, status: "paused", origin: "automatic" })];
      if (activeTurnId) requests.push(peer.request("turn/interrupt", { threadId, turnId: activeTurnId }));
      // Give Codex a chance to store the pause. A stalled server cannot prevent shutdown.
      stoppingGoal = Promise.race([
        Promise.allSettled(requests),
        new Promise(resolve => setTimeout(resolve, 250).unref()),
      ]);
    }
    settle(130);
  };
  io.signal?.addEventListener("abort", onAbort, { once: true });
  // A person's message joins the turn in progress at its next step.
  const listener = (io.listen ?? listenForLiveMessages)(async (message) => {
    if (settled || !threadId || !activeTurnId) throw new Error("Codex has no turn in progress to take the message.");
    await peer.request("turn/steer", {
      threadId,
      expectedTurnId: activeTurnId,
      input: [{ type: "text", text: message.text, text_elements: [] }],
    });
    return "steer";
  });

  void (async () => {
    try {
      await peer.request("initialize", {
        clientInfo: { name: "relay", title: "Relay", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
      peer.notify("initialized");
      const threadSettings = {
        cwd: options.cwd,
        ...(options.goal && options.effort ? { config: { model_reasoning_effort: options.effort } } : {}),
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
        ...(options.model ? { model: options.model } : {}),
      };
      const started = options.resume
        ? await peer.request("thread/resume", { threadId: options.resume, ...threadSettings })
        : await peer.request("thread/start", threadSettings);
      threadId = str(record(started.thread).id);
      if (!threadId) throw new Error("Codex app-server did not open a thread.");
      emitAll(translator.threadStarted(threadId));
      if (options.goal) {
        const existing = await peer.request("thread/goal/get", { threadId });
        if (existing.goal !== null) throw new Error("Could not confirm an empty Codex goal.");
        await peer.request("thread/inject_items", {
          threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: options.prompt }] }],
        });
        if (!settled) await peer.request("thread/goal/set", {
          threadId, objective: options.goal, status: "active", origin: "user",
        });
        return;
      }
      const turn = await peer.request("turn/start", {
        threadId,
        ...(options.effort ? { effort: options.effort } : {}),
        input: [{ type: "text", text: options.prompt, text_elements: [] }, ...(options.images ?? []).map((path) => ({ type: "localImage", path }))],
      });
      if (!settled) markTurnStarted(str(record(turn.turn).id));
    } catch (error) {
      if (settled) return;
      io.emit({ type: "error", message: errorMessage(error) });
      settle(1);
    }
  })();

  try {
    return await done;
  } finally {
    emitAll(translator.finish());
    clearTimeout(startup);
    io.signal?.removeEventListener("abort", onAbort);
    listener?.close();
    asks.abort();
    if (stoppingGoal) await stoppingGoal;
    peer.failAll(new LiveMessageDeliveryUnknown("The Codex turn ended before acknowledging the request."));
    child.stdin.end();
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    kill.unref();
    try {
      await exited;
    } finally {
      clearTimeout(kill);
      // The enclosing daemon verifies the process tree. A descendant holding
      // a pipe must not keep the adapter alive after the app-server exits.
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
}

function rememberFileChange(item: Json, fileChanges: Map<string, Json>): void {
  if (item.type === "fileChange" && typeof item.id === "string") fileChanges.set(item.id, item);
}

/** The response to one server→client request, or undefined when unsupported. */
export async function answerServerRequest(
  method: string,
  params: Json,
  ask: Ask,
  fileChanges: Map<string, Json> = new Map(),
): Promise<Json | undefined> {
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const answer = await ask(commandQuestion(params));
      // Approve this one command only; never "acceptForSession".
      return { decision: answer.behavior === "allow" ? "accept" : "decline" };
    }
    case "item/fileChange/requestApproval": {
      const answer = await ask(fileChangeQuestion(params, fileChanges.get(str(params.itemId))));
      return { decision: answer.behavior === "allow" ? "accept" : "decline" };
    }
    case "item/permissions/requestApproval": {
      const answer = await ask({
        kind: "tool",
        toolName: "permissions",
        input: { cwd: params.cwd ?? null, permissions: params.permissions ?? null },
        toolUseId: str(params.itemId) || undefined,
        ...(str(params.reason) ? { reason: str(params.reason) } : {}),
      });
      // A grant lasts for this turn only.
      return { permissions: answer.behavior === "allow" ? requestedPermissions(params.permissions) : {}, scope: "turn" };
    }
    case "execCommandApproval": {
      const answer = await ask({
        kind: "command",
        toolName: "Bash",
        input: { command: array(params.command).map(String).join(" "), cwd: params.cwd ?? null },
        toolUseId: str(params.approvalId) || str(params.callId) || undefined,
        ...(str(params.reason) ? { reason: str(params.reason) } : {}),
      });
      return { decision: legacyDecision(answer) };
    }
    case "applyPatchApproval": {
      const changes = Object.entries(record(params.fileChanges)).map(([path, change]) => ({ path, kind: str(record(change).type) }));
      const answer = await ask({
        kind: "file_change",
        toolName: "apply_patch",
        input: { changes, ...(str(params.grantRoot) ? { grantRoot: str(params.grantRoot) } : {}) },
        toolUseId: str(params.callId) || undefined,
        ...(str(params.reason) ? { reason: str(params.reason) } : {}),
      });
      return { decision: legacyDecision(answer) };
    }
    // The agent asks the person something: each question with its offered
    // answers goes to Relay as one prompt; a skipped prompt answers nothing.
    case "item/tool/requestUserInput": {
      const questions = userInputQuestions(params.questions);
      if (!questions) return { answers: {} };
      const answer = await ask({
        kind: "question",
        toolName: "request_user_input",
        input: { questions: params.questions },
        toolUseId: str(params.itemId) || undefined,
        questions,
      });
      return { answers: userInputAnswers(answer) };
    }
    // Codex asks before an MCP tool call through an elicitation tagged
    // `codex_approval_kind: "mcp_tool_call"` with an empty form: accepting
    // runs the call once (no `persist`), anything else declines it. Relay has
    // no channel for any other MCP form mid-run, so those are declined.
    case "mcpServer/elicitation/request": {
      const meta = record(params._meta);
      if (meta.codex_approval_kind !== MCP_TOOL_APPROVAL) return { action: "decline", content: null, _meta: null };
      const answer = await ask(mcpToolQuestion(params, meta));
      return answer.behavior === "allow"
        ? { action: "accept", content: {}, _meta: null }
        : { action: "decline", content: null, _meta: null };
    }
    case "item/tool/call":
      return { contentItems: [], success: false };
    default:
      return undefined;
  }
}

function commandQuestion(params: Json): PermissionQuestion {
  return {
    kind: "command",
    toolName: "Bash",
    input: {
      command: str(params.command),
      cwd: params.cwd ?? null,
      ...(params.networkApprovalContext ? { network: params.networkApprovalContext } : {}),
      ...(params.kind === "writeStdin" ? { stdin: true } : {}),
    },
    toolUseId: str(params.approvalId) || str(params.itemId) || undefined,
    ...(str(params.reason) ? { reason: str(params.reason) } : {}),
  };
}

const MCP_TOOL_APPROVAL = "mcp_tool_call";

function mcpToolQuestion(params: Json, meta: Json): PermissionQuestion {
  const server = str(params.serverName);
  const tool = str(meta.tool_name) || str(meta.tool_title);
  return {
    kind: "tool",
    toolName: tool ? `mcp__${server}__${tool}` : `mcp__${server}`,
    input: {
      server,
      ...(tool ? { tool } : {}),
      ...(str(meta.connector_name) ? { connector: str(meta.connector_name) } : {}),
      arguments: meta.tool_params ?? null,
    },
    ...(str(params.message) ? { reason: str(params.message) } : {}),
  };
}

function fileChangeQuestion(params: Json, item: Json | undefined): PermissionQuestion {
  const changes = array(item?.changes).map((change) => record(change));
  const diff = changes.map((change) => str(change.diff)).filter(Boolean).join("\n");
  return {
    kind: "file_change",
    toolName: "apply_patch",
    input: {
      changes: changes.map((change) => ({ path: str(change.path), kind: str(record(change.kind).type) })),
      ...(diff ? { diff: diff.length > DIFF_PREVIEW_LIMIT ? `${diff.slice(0, DIFF_PREVIEW_LIMIT)}…` : diff } : {}),
      ...(str(params.grantRoot) ? { grantRoot: str(params.grantRoot) } : {}),
    },
    toolUseId: str(params.itemId) || undefined,
    ...(str(params.reason) ? { reason: str(params.reason) } : {}),
  };
}

/** Codex's `request_user_input` questions in the broker's shape, keyed by their ids. */
export function userInputQuestions(value: unknown): PermissionQuestionItem[] | undefined {
  const questions = array(value).flatMap((raw) => {
    const question = record(raw);
    const id = str(question.id);
    const text = str(question.question) || str(question.header);
    if (!id || !text) return [];
    const options = array(question.options).flatMap((option) => {
      const label = str(record(option).label);
      const description = str(record(option).description);
      return label ? [{ label, ...(description ? { description } : {}) }] : [];
    });
    return [{ id, text, options }];
  });
  return questions.length ? questions : undefined;
}

/** `{questionId: {answers: [...]}}`, as the app-server reads it. */
export function userInputAnswers(answer: PermissionAnswer): Record<string, { answers: string[] }> {
  const answers: PermissionAnswers = answer.behavior === "allow" && answer.answers ? answer.answers : {};
  return Object.fromEntries(Object.entries(answers).map(([id, picks]) => [id, { answers: picks }]));
}

/** Grant what was asked: the requested profile minus its absent parts. */
function requestedPermissions(value: unknown): Json {
  return Object.fromEntries(Object.entries(record(value)).filter(([, part]) => part !== null && part !== undefined));
}

function legacyDecision(answer: PermissionAnswer): unknown {
  return answer.behavior === "allow"
    ? "approved"
    : { denied: { rejection: answer.message ?? "Denied in Relay." } };
}

function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  let options: CodexAdapterOptions;
  try {
    options = parseCodexAdapterArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`relay codex adapter: ${errorMessage(error)}\n`);
    process.exit(2);
  }
  const abort = new AbortController();
  let exitCode: number | undefined;
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    process.once(signal, () => {
      exitCode = code;
      abort.abort(signal);
    });
  }
  const code = await runCodexTurn(options, {
    codexBin: process.env.RELAY_CODEX_BIN || "codex",
    emit: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
    signal: abort.signal,
  });
  process.exitCode = exitCode ?? code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}

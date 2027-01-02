// Claude launcher for live messages. `claude -p` reads its prompt once, so a
// run that can take a person's message mid-run starts Claude with
// `--input-format stream-json` and keeps its stdin open: the prompt goes in
// as the first user message, each live message as another, and stdin closes
// once every message has its `result`, which is when plain `claude -p` would
// have exited. Claude queues a message written mid-turn and answers it as the
// next turn of the same session (verified on Claude Code 2.1.323), so the
// delivery is `follow-up` and Claude keeps its context.
//
// Forward Claude's output frames, keeping the launcher-only input echoes
// out of Relay's transcript and retained reports.
// Usage: node claude-stream.js (--prompt <text> | --input-file <path>) -- <claude argv...>
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { outputLimitFields, readAdapterOutput } from "./adapter-output.js";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { nativeCommand } from "../native-command.js";
import { LiveMessageDeliveryUnknown, listenForLiveMessages, runtimeEnv, type LiveMessageHandler, type LiveMessageListener } from "./protocol.js";

export interface ClaudeStreamOptions {
  /** Stream-json user message lines to write first: the prompt, or a prepared image message. */
  initialMessages: string[];
  /** Claude's argv, `--input-format stream-json` included. */
  argv: string[];
}

export interface ClaudeStreamIo {
  stdout: { write(chunk: Buffer | string): unknown };
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  listen?: (handler: LiveMessageHandler) => LiveMessageListener | undefined;
}

const KILL_GRACE_MS = 2_000;
const OUTPUT_DRAIN_MS = 2_000;
const FOLLOW_UP_ACK_MS = 25_000;

export function parseClaudeStreamArgs(argv: string[], readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): ClaudeStreamOptions {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) throw new Error("Claude's argv is required after --.");
  const flags = argv.slice(0, separator);
  const claudeArgv = argv.slice(separator + 1);
  if (flags.length !== 2) throw new Error("Pass exactly one of --prompt <text> or --input-file <path>.");
  const [flag, value] = flags as [string, string];
  if (flag === "--prompt") {
    if (!value) throw new Error("--prompt needs text.");
    return { initialMessages: [userMessage(value)], argv: claudeArgv };
  }
  if (flag === "--input-file") {
    const lines = readFile(value).split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) throw new Error("--input-file holds no message.");
    return { initialMessages: lines, argv: claudeArgv };
  }
  throw new Error(`Unknown option: ${flag}`);
}

/** One stream-json user message line. */
export function userMessage(text: string, uuid?: string): string {
  return JSON.stringify({ type: "user", ...(uuid ? { uuid } : {}), message: { role: "user", content: [{ type: "text", text }] } });
}

/** Runs Claude until every message it was given has a result; resolves its exit code. */
export async function runClaudeStream(options: ClaudeStreamOptions, io: ClaudeStreamIo): Promise<number> {
  if (io.signal?.aborted) return 130;
  const env = io.env ?? process.env;
  const [command, ...args] = options.argv;
  if (!command) throw new Error("Claude's argv is empty.");
  // The broker's address stays with this launcher; Claude's tools never see it.
  const invocation = nativeCommand(command, args, runtimeEnv(env));
  const child = spawn(invocation.command, invocation.args, {
    env: runtimeEnv(env),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const exited = new Promise<number>((resolve) => {
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + signalNumber(signal) : 1)));
  });

  let awaiting = 0;
  let acceptedMessages = options.initialMessages.length;
  let results = 0;
  let closing = false;
  const acknowledgements = new Map<string, { resolve(): void; reject(error: Error): void }>();
  const inputUnconfirmed = (): void => {
    for (const ack of acknowledgements.values()) {
      ack.reject(new LiveMessageDeliveryUnknown("Claude stopped acknowledging follow-up input."));
    }
    acknowledgements.clear();
    finishInput();
  };
  const send = (line: string): void => {
    awaiting += 1;
    child.stdin.write(`${line}\n`, error => { if (error) inputUnconfirmed(); });
  };
  const finishInput = (): void => {
    if (closing) return;
    closing = true;
    child.stdin.end();
  };
  child.stdin.on("error", inputUnconfirmed);
  child.stdin.on("close", inputUnconfirmed);
  const stop = (): void => {
    finishInput();
    child.kill("SIGTERM");
    setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, KILL_GRACE_MS).unref();
  };
  const outputClosed = Promise.withResolvers<void>();
  let outputFailed = false;
  let goalSession: string | undefined;
  readAdapterOutput(child.stdout, (line) => {
    const event = acknowledgementEvent(line);
    if (event?.type === "user" && event.isReplay === true) {
      if (typeof event.uuid === "string") {
        const ack = acknowledgements.get(event.uuid);
        if (ack) {
          acknowledgements.delete(event.uuid);
          acceptedMessages++;
          ack.resolve();
        }
      }
      return;
    }
    // Claude echoes the entire local command, including the private work
    // instructions. Keep only its activation signal for the matching result.
    if (event?.type === "assistant" && event.local_command_run?.command === "goal") {
      if (!event.parent_tool_use_id && typeof event.session_id === "string") goalSession = event.session_id;
      return;
    }
    if (goalSession && event?.type === "result" && event.session_id === goalSession) {
      const ok = event.subtype === "success" && event.is_error === false && event.terminal_reason === "completed";
      io.stdout.write(JSON.stringify({ type: "relay.goal", status: ok ? "reported" : "blocked" }) + "\n");
      goalSession = undefined;
    }
    io.stdout.write(`${line}\n`);
    if (event?.type !== "result") return;
    results++;
    awaiting -= 1;
    // Every message has its answer: end input so Claude exits as `-p` would.
    if (awaiting <= 0) finishInput();
  }, error => {
    outputFailed = true;
    io.stdout.write(JSON.stringify({ type: "error", ...outputLimitFields(error.message), message: error.message }) + "\n");
    inputUnconfirmed();
    stop();
  }, outputClosed.resolve);

  for (const line of options.initialMessages) send(line);
  const listener = (io.listen ?? ((handler) => listenForLiveMessages(handler, env)))(async (message) => {
    if (closing || !child.stdin.writable) throw new Error("Claude has finished its turn and cannot take the message.");
    const uuid = randomUUID();
    const acknowledgement = Promise.withResolvers<void>();
    acknowledgements.set(uuid, acknowledgement);
    const deadline = setTimeout(inputUnconfirmed, FOLLOW_UP_ACK_MS);
    deadline.unref();
    try {
      send(userMessage(message.text, uuid));
      await acknowledgement.promise;
    } finally {
      clearTimeout(deadline);
      acknowledgements.delete(uuid);
    }
    return "follow-up";
  });
  io.signal?.addEventListener("abort", stop, { once: true });
  try {
    const code = await exited;
    const drain = new AbortController();
    try {
      await Promise.race([outputClosed.promise, delay(OUTPUT_DRAIN_MS, undefined, { signal: drain.signal })]);
    } finally {
      drain.abort();
      child.stdout.destroy();
    }
    if (io.signal?.aborted) return 130;
    if (outputFailed) return 1;
    if (code !== 0) return code;
    if (results < acceptedMessages) {
      io.stdout.write(JSON.stringify({ type: "error", message: "Claude exited before returning a result for an accepted prompt." }) + "\n");
      return 1;
    }
    return 0;
  } finally {
    io.signal?.removeEventListener("abort", stop);
    inputUnconfirmed();
    listener?.close();
  }
}

function acknowledgementEvent(line: string): {
  type?: unknown; isReplay?: unknown; uuid?: unknown; session_id?: unknown; parent_tool_use_id?: unknown;
  local_command_run?: { command?: unknown }; subtype?: unknown; is_error?: unknown; terminal_reason?: unknown;
} | undefined {
  if (!line.includes('"result"') && !line.includes('"isReplay"') && !line.includes('"local_command_run"')) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  return signal === "SIGINT" ? 2 : signal === "SIGKILL" ? 9 : 15;
}

async function main(): Promise<void> {
  let options: ClaudeStreamOptions;
  try {
    options = parseClaudeStreamArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`relay claude launcher: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const abort = new AbortController();
  process.once("SIGTERM", () => abort.abort("SIGTERM"));
  process.once("SIGINT", () => abort.abort("SIGINT"));
  process.stdout.on("error", () => {});
  process.exitCode = await runClaudeStream(options, { stdout: process.stdout, signal: abort.signal });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}

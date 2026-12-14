// The normalized permission protocol every runtime adapter speaks to the
// run's broker (../permission-broker.ts). An adapter only translates its
// runtime's native approval request into a PermissionQuestion and the answer
// back; the broker owns asking a person. Wire: one newline-terminated JSON
// request `{secret, kind, toolName, input, toolUseId?, reason?, questions?}`
// per connection, one newline-terminated `{behavior, message?, answers?}`
// reply.
//
// An adapter finds the broker through RELAY_PERMISSION_FILE: a 0600 file in
// the broker's private directory holding `{socket, secret}`. Only the path
// rides on command lines and in process environments, never the secret.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import type { LiveMessageDelivery, PermissionAnswers, PermissionQuestionItem } from "relay-core";

export const NATIVE_RUNTIME_STARTUP_TIMEOUT_MS = 15_000;

export type PermissionQuestionKind = "command" | "file_change" | "tool" | "question";

/** One tool use a runtime wants a person to approve, or a question it asks them. Keep `input` compact. */
export interface PermissionQuestion {
  kind: PermissionQuestionKind;
  /** Shown to the person, e.g. "Bash", "apply_patch", "Write". */
  toolName: string;
  input: unknown;
  toolUseId?: string;
  reason?: string;
  /** For `kind: "question"`: what the runtime asks and the answers it offers. */
  questions?: PermissionQuestionItem[];
}

export interface PermissionAnswer {
  behavior: "allow" | "deny";
  /** Why it was denied, when known. */
  message?: string;
  /** The person's answers to a `question`, on allow. */
  answers?: PermissionAnswers;
}

/** What the broker's private file holds. */
export interface BrokerAddress {
  socket: string;
  secret: string;
}

export const BROKER_UNAVAILABLE = "Relay could not ask a person for permission";
export const BROKER_FILE_ENV = "RELAY_PERMISSION_FILE";
/** Mirrors relay-core's PERMISSION_TEXT_LIMIT, which the broker cuts question ids to; adapters load without relay-core values. */
export const QUESTION_TEXT_LIMIT = 500;

/**
 * The id a question keeps through the broker, which trims and caps it. A
 * runtime that keys answers by a question's own text maps them back through
 * this, so a long or padded question still finds its answer.
 */
export function questionId(text: string): string {
  return text.trim().slice(0, QUESTION_TEXT_LIMIT).trimEnd();
}

/**
 * The environment for the runtime an adapter launches: the adapter's own,
 * minus the broker's address. The agent's tools inherit the runtime's
 * environment, and an agent that can reach the broker can put questions of
 * its own in front of the person.
 */
export function runtimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("RELAY_PERMISSION_")));
}

/** The broker named by RELAY_PERMISSION_FILE, or undefined when there is none to reach. */
export function brokerAddress(env: NodeJS.ProcessEnv = process.env): BrokerAddress | undefined {
  const file = env[BROKER_FILE_ENV];
  if (!file) return undefined;
  let parsed: Partial<BrokerAddress>;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<BrokerAddress>;
  } catch {
    return undefined;
  }
  return typeof parsed.socket === "string" && typeof parsed.secret === "string" && parsed.socket && parsed.secret
    ? { socket: parsed.socket, secret: parsed.secret }
    : undefined;
}

/**
 * Asks the broker named by RELAY_PERMISSION_FILE.
 * Never rejects: anything that keeps the question from a person is a denial.
 * `signal` hangs up when nobody is left to act on the answer — the runtime
 * exited — so the broker withdraws the prompt and the adapter can exit.
 */
export async function askBroker(
  question: PermissionQuestion,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<PermissionAnswer> {
  const address = brokerAddress(env);
  if (!address) return deny(`${BROKER_UNAVAILABLE}: the permission broker is not configured.`);
  try {
    return await exchange(address.socket, `${JSON.stringify({ secret: address.secret, ...question })}\n`, signal);
  } catch (error) {
    return deny(`${BROKER_UNAVAILABLE}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function exchange(socketPath: string, request: string, signal?: AbortSignal): Promise<PermissionAnswer> {
  return new Promise<PermissionAnswer>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("the runtime stopped waiting for an answer"));
    const socket = connect(socketPath);
    let buffer = "";
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      outcome();
    };
    const onAbort = (): void => finish(() => reject(new Error("the runtime stopped waiting for an answer")));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("close", () => signal?.removeEventListener("abort", onAbort));
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      // A garbled reply is a denial, never an exception thrown out of this handler.
      finish(() => {
        try {
          resolve(parseAnswer(buffer.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      });
    });
    socket.on("error", (error) => finish(() => reject(error)));
    socket.on("close", () => finish(() => reject(new Error("the broker closed the connection without answering"))));
  });
}

function parseAnswer(line: string): PermissionAnswer {
  const parsed = JSON.parse(line) as Partial<{ behavior: string; message: string; answers: unknown }>;
  if (parsed.behavior === "allow") {
    const answers = parseAnswers(parsed.answers);
    return answers ? { behavior: "allow", answers } : { behavior: "allow" };
  }
  return deny(typeof parsed.message === "string" && parsed.message ? parsed.message : "Denied by Relay.");
}

/** Answers as `{questionId: [text, ...]}`, dropping anything shaped otherwise. */
export function parseAnswers(value: unknown): PermissionAnswers | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const answers: PermissionAnswers = {};
  for (const [id, given] of Object.entries(value as Record<string, unknown>)) {
    const list = (Array.isArray(given) ? given : [given]).filter((item): item is string => typeof item === "string" && item.trim() !== "");
    if (list.length) answers[id] = list;
  }
  return Object.keys(answers).length ? answers : undefined;
}

function deny(message: string): PermissionAnswer {
  return { behavior: "deny", message };
}

// Live messages: the reverse direction on the same broker. An adapter that
// can hand a person's message to its running runtime opens one long-lived
// connection with `{secret, kind: "listen"}`; the broker then writes one
// `{id, text}` line per message, and the adapter answers each with
// `{id, delivery}` once the runtime took it or `{id, error}` when it did not.

/** One message a person sent into this live run. */
export interface LiveMessage {
  id: string;
  text: string;
}

/** Hands a message to the runtime and says how it was taken; throws when the runtime refused it. */
export type LiveMessageHandler = (message: LiveMessage) => Promise<LiveMessageDelivery>;

export class LiveMessageDeliveryUnknown extends Error {
  override name = "LiveMessageDeliveryUnknown";
}

export interface LiveMessageListener {
  close(): void;
}

/**
 * Listens for live messages on the broker named by RELAY_PERMISSION_FILE, or
 * returns undefined when there is none. Never throws: a run that cannot listen
 * still runs, and the daemon answers its messages `unavailable`.
 */
export function listenForLiveMessages(
  handler: LiveMessageHandler,
  env: NodeJS.ProcessEnv = process.env,
): LiveMessageListener | undefined {
  const address = brokerAddress(env);
  if (!address) return undefined;
  const socket = connect(address.socket);
  // The listener must never hold an adapter's process open on its own.
  socket.unref();
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  socket.on("connect", () => socket.write(`${JSON.stringify({ secret: address.secret, kind: "listen" })}\n`));
  let buffer = "";
  let closing = false;
  let pending = 0;
  socket.on("data", (chunk: string) => {
    if (closing) return;
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = parseLiveMessage(line);
      if (!message) continue;
      pending++;
      const reply = (fields: Record<string, unknown>): void => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ id: message.id, ...fields })}\n`);
        if (--pending === 0 && closing) socket.end();
      };
      handler(message).then(
        (delivery) => reply({ delivery }),
        (error: unknown) => reply({
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof LiveMessageDeliveryUnknown ? { unknown: true } : {}),
        }),
      );
    }
  });
  return { close: () => {
    closing = true;
    if (pending === 0) socket.end();
  } };
}

function parseLiveMessage(line: string): LiveMessage | undefined {
  try {
    const parsed = JSON.parse(line) as Partial<LiveMessage>;
    return typeof parsed.id === "string" && parsed.id && typeof parsed.text === "string" && parsed.text
      ? { id: parsed.id, text: parsed.text }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Only the adapter and its MCP subprocess see the per-run credential. */
export function connectionServers(env: NodeJS.ProcessEnv = process.env): Record<string, unknown>[] {
  const spec = env.RELAY_PERMISSION_CONNECTION;
  return spec ? [JSON.parse(spec)] : [];
}

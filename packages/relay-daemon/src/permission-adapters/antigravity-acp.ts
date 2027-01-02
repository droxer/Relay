import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { asRecord, contentText, MethodNotFound, withAcpChild } from "./acp-connection.js";
import { AcpGoalCommands } from "./acp-goals.js";
import { answerPermissionRequest, isPromptUpdate, RunJsonWriter, SessionUpdateTranslator } from "./acp-session-updates.js";
import { askBroker, LiveMessageDeliveryUnknown, listenForLiveMessages, runtimeEnv, connectionServers } from "./protocol.js";

const ANTIGRAVITY_SESSION_SETUP_TIMEOUT_MS = 30_000;
// A connected model can stay silent while queued or thinking before streaming.
const ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS = 300_000;
const MAX_DIAGNOSTIC_CHARS = 512;
const QUOTA_REFUSAL = /^(?:⚠️?\s*)?Individual quota reached\.(?:\s+Please upgrade your subscription to increase your limits\.)?(?:\s+Resets in [\d.hms ]+\.?)?$/i;

// Give the ACP peer less time to acknowledge than the broker's 30-second deadline.
const STEER_REPLY_TIMEOUT_MS = 25_000;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: "string", default: process.cwd() },
      model: { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      resume: { type: "string" },
      trusted: { type: "boolean" },
      goal: { type: "boolean" },
      image: { type: "string", multiple: true },
    },
  });
  const promptFile = values["prompt-file"];
  if ((values.prompt === undefined) === (promptFile === undefined)) {
    throw new Error("Pass either --prompt or --prompt-file.");
  }
  const text = promptFile === undefined ? values.prompt : await readFile(promptFile, "utf8");
  const prompt = [
    { type: "text", text },
    ...await Promise.all((values.image ?? []).map(async (attachment) => {
      const split = attachment.indexOf(":");
      return {
        type: "image",
        mimeType: attachment.slice(0, split),
        data: (await readFile(attachment.slice(split + 1))).toString("base64"),
      };
    })),
  ];

  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort(new Error("SIGTERM")));
  process.once("SIGINT", () => stop.abort(new Error("SIGINT")));
  const startup = new AbortController();
  const configuredTimeout = Number(process.env.RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS);
  const firstUpdateTimeoutMs = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2_147_483_647
    ? configuredTimeout : ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS;
  let timer = setTimeout(() => {
    startup.abort(new Error("Antigravity session setup timed out after 30 seconds."));
  }, ANTIGRAVITY_SESSION_SETUP_TIMEOUT_MS);
  const asks = new AbortController();
  const writer = new RunJsonWriter(process.stdout);
  const translator = new SessionUpdateTranslator(writer);
  let sessionId: string | undefined;
  const commands = values.goal ? new AcpGoalCommands() : undefined;
  // agy can report a quota refusal as a normal, streamed end_turn reply.
  // Keep only a short final message, excluding tool output and earlier replies.
  let reply = "";
  let messageId: unknown;
  let promptSent = false;
  let started = false;
  const markStarted = (): void => {
    if (!promptSent || started) return;
    started = true;
    clearTimeout(timer);
    writer.started();
  };
  try {
    await withAcpChild({
      label: "agy acp",
      command: "agy",
      args: values.trusted ? ["acp", "--dangerously-skip-permissions"] : ["acp"],
      cwd: values.cwd,
      env: runtimeEnv(),
      stderr: process.stderr,
      signal: AbortSignal.any([startup.signal, stop.signal]),
      onNotification(message) {
        if (message.method !== "session/update") return;
        const update = asRecord(message.params?.update);
        const id = message.params?.sessionId;
        if (!promptSent) commands?.update(id, update);
        if (!sessionId || id !== sessionId) return;
        if (isPromptUpdate(update)) markStarted();
        if (promptSent && update.sessionUpdate === "agent_message_chunk") {
          if (update.messageId !== messageId) {
            messageId = update.messageId;
            reply = "";
          }
          if (reply.length <= MAX_DIAGNOSTIC_CHARS) {
            reply += contentText(update.content).slice(0, MAX_DIAGNOSTIC_CHARS + 1 - reply.length);
          }
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          reply = "";
        }
        translator.apply(update);
      },
      async onRequest(message) {
        if (message.method !== "session/request_permission") throw new MethodNotFound(`Unexpected Antigravity ACP method: ${message.method}`);
        if (!sessionId || message.params?.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
        markStarted();
        return await answerPermissionRequest(message.params, translator, (question) => askBroker(question, process.env, asks.signal));
      },
    }, async (connection) => {
      const init = asRecord(await connection.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "Relay", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }));
      if (init.protocolVersion !== 1) throw new Error("Antigravity returned an unsupported ACP protocol version.");
      const workspace = { cwd: values.cwd, mcpServers: connectionServers() };
      if (values.resume) {
        const capabilities = asRecord(asRecord(init.agentCapabilities).sessionCapabilities);
        if (!capabilities.resume) throw new Error("Antigravity ACP does not support resuming sessions.");
        const resumed = asRecord(await connection.request("session/resume", { ...workspace, sessionId: values.resume }));
        if (resumed.sessionId !== undefined && resumed.sessionId !== values.resume) {
          throw new Error("Antigravity ACP returned an unexpected session ID.");
        }
        sessionId = values.resume;
      } else {
        const created = asRecord(await connection.request("session/new", workspace));
        if (typeof created.sessionId !== "string" || !created.sessionId) {
          throw new Error("Antigravity ACP did not return a session ID.");
        }
        sessionId = created.sessionId;
      }
      writer.session(sessionId);
      if (values.model) await connection.request("session/set_model", { sessionId, modelId: values.model });
      clearTimeout(timer);
      timer = setTimeout(() => {
        startup.abort(new Error(`Antigravity sent no prompt update within ${firstUpdateTimeoutMs / 1000} seconds.`));
      }, firstUpdateTimeoutMs);
      const nativeGoal = await commands?.supports(sessionId);
      if (nativeGoal) prompt[0] = { type: "text", text: "/goal " + text };
      promptSent = true;
      const turn = connection.request("session/prompt", { sessionId, prompt });
      let acceptingSteer = true;
      let pendingSteer: Promise<unknown> | undefined;
      const listener = listenForLiveMessages(async ({ text }) => {
        if (!acceptingSteer || pendingSteer) throw new Error("Antigravity cannot take another message right now.");
        // Antigravity treats a concurrent prompt in the same ACP session as a steer.
        const timeout = new AbortController();
        pendingSteer = Promise.race([
          connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
          delay(STEER_REPLY_TIMEOUT_MS, undefined, { signal: timeout.signal, ref: false }).then(() => {
            throw new Error("Antigravity did not acknowledge the live message in time.");
          }),
        ]);
        try {
          const response = asRecord(await pendingSteer);
          if (response.stopReason !== "end_turn") throw new Error("Antigravity did not accept the live message.");
          return "steer";
        } catch (error) {
          // The request may still finish on the peer. Don't send a second
          // overlapping steer or tell Relay it can automatically resend it.
          acceptingSteer = false;
          throw new LiveMessageDeliveryUnknown(error instanceof Error ? error.message : String(error));
        } finally {
          timeout.abort();
          pendingSteer = undefined;
        }
      });
      let result: Record<string, unknown>;
      try {
        result = asRecord(await turn);
        if (typeof result.stopReason === "string") markStarted();
      } finally {
        acceptingSteer = false;
        // Let the broker receive the answer when the turn and steer settle together.
        await pendingSteer?.catch(() => undefined);
        listener?.close();
      }
      const usage = asRecord(result.usage);
      writer.usage({
        input: usage.inputTokens, output: usage.outputTokens,
        cacheRead: usage.cachedReadTokens, cacheWrite: usage.cachedWriteTokens,
      });
      if (reply.length <= MAX_DIAGNOSTIC_CHARS && QUOTA_REFUSAL.test(reply.trim())) {
        throw new Error(reply.trim());
      }
      if (result.stopReason !== "end_turn") throw new Error(`Antigravity stopped the turn (${String(result.stopReason ?? "unknown")}).`);
      if (values.goal) writer.goal(nativeGoal ? "reported" : "relay");
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writer.error(detail);
    process.stderr.write(`Antigravity ACP: ${detail}\n`);
    process.exitCode = stop.signal.aborted ? 130 : 1;
  } finally {
    asks.abort();
    clearTimeout(timer);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`Antigravity ACP: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

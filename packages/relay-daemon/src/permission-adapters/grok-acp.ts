import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { asRecord, MethodNotFound, withAcpChild } from "./acp-connection.js";
import { answerPermissionRequest, isPromptUpdate, RunJsonWriter, SessionUpdateTranslator } from "./acp-session-updates.js";
import {
  askBroker,
  LiveMessageDeliveryUnknown,
  listenForLiveMessages,
  NATIVE_RUNTIME_STARTUP_TIMEOUT_MS,
  runtimeEnv,
} from "./protocol.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      grok: { type: "string", default: "grok" },
      cwd: { type: "string", default: process.cwd() },
      model: { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      resume: { type: "string" },
      trusted: { type: "boolean" },
      image: { type: "string", multiple: true },
    },
  });
  if ((values.prompt === undefined) === (values["prompt-file"] === undefined)) {
    throw new Error("Pass exactly one of --prompt or --prompt-file.");
  }
  const promptText = values["prompt-file"] ? await readFile(values["prompt-file"], "utf8") : values.prompt;
  const initialPrompt = [
    { type: "text", text: promptText },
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
  const timer = setTimeout(() => startup.abort(new Error("Grok Build ACP did not start in time.")), NATIVE_RUNTIME_STARTUP_TIMEOUT_MS);
  const asks = new AbortController();
  const writer = new RunJsonWriter(process.stdout);
  const translator = new SessionUpdateTranslator(writer);
  const progress: { acknowledge?: (sessionId: unknown) => void } = {};
  let sessionId: string | undefined;
  let started = false;
  const markStarted = (): void => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    writer.started();
  };

  const grokArgs = [
    "agent",
    "--no-leader",
    ...(values.trusted ? ["--always-approve"] : []),
    ...(values.model ? ["--model", values.model] : []),
    "stdio",
  ];

  try {
    await withAcpChild({
      label: "grok agent stdio",
      command: values.grok,
      args: grokArgs,
      cwd: values.cwd,
      env: runtimeEnv(),
      stderr: process.stderr,
      signal: AbortSignal.any([startup.signal, stop.signal]),
      onNotification(message) {
        if (message.method !== "session/update" || !sessionId || message.params?.sessionId !== sessionId) return;
        const update = asRecord(message.params.update);
        if (isPromptUpdate(update)) progress.acknowledge?.(message.params.sessionId);
        translator.apply(update);
      },
      async onRequest(message) {
        if (message.method !== "session/request_permission") {
          throw new MethodNotFound(`Unexpected Grok Build ACP method: ${message.method}`);
        }
        if (!sessionId || message.params?.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
        progress.acknowledge?.(message.params.sessionId);
        return await answerPermissionRequest(message.params, translator, (question) => askBroker(question, process.env, asks.signal));
      },
    }, async (connection) => {
      const init = asRecord(await connection.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "Relay", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }));
      if (init.protocolVersion !== 1) throw new Error("Grok Build returned an unsupported ACP protocol version.");
      const workspace = { cwd: values.cwd, mcpServers: [] };
      if (values.resume) {
        const capabilities = asRecord(asRecord(init.agentCapabilities).sessionCapabilities);
        if (!capabilities.resume) throw new Error("Grok Build ACP does not support resuming sessions.");
        const resumed = asRecord(await connection.request("session/resume", { ...workspace, sessionId: values.resume }));
        if (resumed.sessionId !== undefined && resumed.sessionId !== values.resume) {
          throw new Error("Grok Build ACP returned an unexpected session ID.");
        }
        sessionId = values.resume;
      } else {
        const created = asRecord(await connection.request("session/new", workspace));
        if (typeof created.sessionId !== "string" || !created.sessionId) {
          throw new Error("Grok Build ACP did not return a session ID.");
        }
        sessionId = created.sessionId;
      }
      writer.session(sessionId);

      type FollowUp = { text: string; acknowledgement: ReturnType<typeof Promise.withResolvers<void>> };
      const queued: FollowUp[] = [];
      let active: FollowUp[] = [];
      let inFlight = false;
      let finished = false;
      const confirmPrompt = (): void => {
        for (const message of active) message.acknowledgement.resolve();
        active = [];
      };
      progress.acknowledge = (id) => {
        if (!inFlight || id !== sessionId) return;
        markStarted();
        confirmPrompt();
      };
      const listener = listenForLiveMessages(async ({ text }) => {
        if (finished) throw new Error("Grok Build has no turn in progress to take the message.");
        const acknowledgement = Promise.withResolvers<void>();
        queued.push({ text, acknowledgement });
        if (inFlight) connection.notify("session/cancel", { sessionId });
        await acknowledgement.promise;
        return "interrupt";
      });

      let lastResult: Record<string, unknown> = {};
      try {
        let promptBlocks: Array<Record<string, unknown>> = initialPrompt;
        for (;;) {
          inFlight = true;
          lastResult = asRecord(await connection.request("session/prompt", { sessionId, prompt: promptBlocks }));
          inFlight = false;
          if (typeof lastResult.stopReason === "string") markStarted();
          const stopReason = typeof lastResult.stopReason === "string" ? lastResult.stopReason : "unknown";
          if (stopReason === "end_turn") confirmPrompt();
          else {
            for (const message of active) {
              message.acknowledgement.reject(new LiveMessageDeliveryUnknown(`Grok Build stopped the follow-up (${stopReason}).`));
            }
          }
          const usage = asRecord(lastResult.usage);
          writer.usage({
            input: usage.inputTokens,
            output: usage.outputTokens,
            cacheRead: usage.cachedReadTokens,
            cacheWrite: usage.cachedWriteTokens,
          });
          if (queued.length === 0) {
            if (stopReason !== "end_turn") throw new Error(`Grok Build stopped the turn (${stopReason}).`);
            return;
          }
          active = queued.splice(0);
          promptBlocks = [{ type: "text", text: active.map((message) => message.text).join("\n\n") }];
        }
      } finally {
        finished = true;
        delete progress.acknowledge;
        for (const message of queued) message.acknowledgement.reject(new Error("Grok Build stopped before sending the next prompt."));
        for (const message of active) {
          message.acknowledgement.reject(new LiveMessageDeliveryUnknown("Grok Build stopped before acknowledging the follow-up."));
        }
        listener?.close();
      }
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writer.error(detail);
    process.stderr.write(`Grok Build ACP: ${detail}\n`);
    process.exitCode = stop.signal.aborted ? 130 : 1;
  } finally {
    asks.abort();
    clearTimeout(timer);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    process.stderr.write(`Grok Build ACP: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

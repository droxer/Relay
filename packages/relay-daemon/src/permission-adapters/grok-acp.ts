import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AcpRequestError, asRecord, MethodNotFound, withAcpChild, type AcpConnection } from "./acp-connection.js";
import { AcpGoal, AcpGoalCommands } from "./acp-goals.js";
import { answerPermissionRequest, isPromptUpdate, RunJsonWriter, SessionUpdateTranslator } from "./acp-session-updates.js";
import {
  askBroker,
  LiveMessageDeliveryUnknown,
  listenForLiveMessages,
  NATIVE_RUNTIME_STARTUP_TIMEOUT_MS,
  runtimeEnv, connectionServers,
} from "./protocol.js";

// Grok publishes commands after discovering local skills and MCP tools.
const GROK_COMMAND_DISCOVERY_MS = 5_000;
const CANCELLED_PERMISSION = { outcome: { outcome: "cancelled" } };
const GROK_CHAT_REQUIRES_LOAD = "session/resume is not supported for chat sessions; use session/load";

async function restoreSession(connection: AcpConnection, capabilities: Record<string, unknown>, cwd: string, sessionId: string) {
  const resume = Boolean(asRecord(capabilities.sessionCapabilities).resume);
  const load = capabilities.loadSession === true;
  if (!resume && !load) throw new Error("Grok Build ACP does not support resuming sessions.");
  const params = { cwd, mcpServers: connectionServers(), sessionId };
  try {
    if (resume) {
      try {
        return asRecord(await connection.request("session/resume", params));
      } catch (error) {
        if (!load || !(error instanceof AcpRequestError)) throw error;
        const { code, data } = error.response;
        if (code !== -32601 && !(code === -32602 && data === GROK_CHAT_REQUIRES_LOAD)) throw error;
      }
    }
    // Loading history must not check its saved revision out into the workspace.
    return asRecord(await connection.request("session/load", { ...params, _meta: { noReplay: true, "x.ai/restore_code": false } }));
  } catch (error) {
    if (error instanceof AcpRequestError && asRecord(error.response.data).code === "FS_NOT_FOUND") {
      throw new Error("Grok Build conversation not found.", { cause: error });
    }
    throw error;
  }
}

async function applyPinnedModel(connection: AcpConnection, sessionId: string, model: string, session: Record<string, unknown>): Promise<void> {
  const options = Array.isArray(session.configOptions) ? session.configOptions.map(asRecord) : [];
  const modelOption = options.find((option) => option.id === "model");
  const currentModel = modelOption?.currentValue ?? asRecord(session.models).currentModelId;
  if (currentModel === model) return;
  try {
    await connection.request("session/set_config_option", { sessionId, configId: "model", value: model });
  } catch (error) {
    if (!(error instanceof AcpRequestError) || error.response.code !== -32601) throw error;
    await connection.request("session/set_model", { sessionId, modelId: model });
  }
}

function grokErrorDetail(error: unknown): string {
  if (!(error instanceof AcpRequestError)) return error instanceof Error ? error.message : String(error);
  const { code, data } = error.response;
  const diagnostic = typeof data === "string" ? data : asRecord(data).message;
  const detail = typeof diagnostic === "string" ? diagnostic.replace(/\s+/g, " ").trim().slice(0, 512) : "";
  const method = typeof code === "number" ? `${error.method} (${code})` : error.method;
  const message = `${method}: ${error.message}`;
  return detail && detail !== error.message ? `${message}${/[.!?]$/.test(message) ? "" : "."} ${detail}` : message;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      grok: { type: "string", default: "grok" },
      cwd: { type: "string", default: process.cwd() },
      model: { type: "string" },
      effort: { type: "string" },
      goal: { type: "boolean" },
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
  if (values.goal && (values.resume || values.image?.length)) throw new Error("A Grok Build goal requires a fresh text session.");
  const commands = values.goal ? new AcpGoalCommands() : undefined;
  let goal: AcpGoal | undefined;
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
  const signal = AbortSignal.any([startup.signal, stop.signal]);
  const writer = new RunJsonWriter(process.stdout);
  const translator = new SessionUpdateTranslator(writer);
  let turn: AbortController | undefined;
  const progress: { acknowledge?: (sessionId: unknown) => void } = {};
  let sessionId: string | undefined;
  let started = false;
  const markStarted = (): void => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    writer.started();
  };

  // Older Relay Agents may have saved the signed-out catalog's placeholder.
  const model = values.model === "default" ? undefined : values.model;
  const grokArgs = [
    "agent",
    "--no-leader",
    ...(values.trusted ? ["--always-approve"] : []),
    ...(model ? ["--model", model] : []),
    ...(values.effort ? ["--reasoning-effort", values.effort] : []),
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
      signal,
      onAbort(connection) {
        if (goal && turn) connection.notify("session/cancel", { sessionId });
      },
      onNotification(message) {
        if (message.method === "session/update" && !turn) commands?.update(message.params?.sessionId, asRecord(message.params?.update));
        if (goal && turn && (message.method === "_x.ai/session_notification" || message.method === "x.ai/session_notification")) {
          const params = message.params?.method === "x.ai/session_notification" ? asRecord(message.params.params) : message.params;
          const update = asRecord(params?.update);
          if (params?.sessionId === sessionId && update.sessionUpdate === "goal_updated" && !asRecord(params?._meta).isReplay) {
            markStarted();
            goal.observe(update.goal_id, update.objective, update.status);
          }
          return;
        }
        if (message.method !== "session/update" || !sessionId || message.params?.sessionId !== sessionId) return;
        const update = asRecord(message.params.update);
        if (isPromptUpdate(update)) progress.acknowledge?.(message.params.sessionId);
        translator.apply(update);
      },
      async onRequest(message) {
        if (message.method !== "session/request_permission") {
          throw new MethodNotFound(`Unexpected Grok Build ACP method: ${message.method}`);
        }
        if (!turn || turn.signal.aborted || !sessionId || message.params?.sessionId !== sessionId) return CANCELLED_PERMISSION;
        const permissionSignal = AbortSignal.any([turn.signal, signal]);
        progress.acknowledge?.(message.params.sessionId);
        const answer = await answerPermissionRequest(message.params, translator, (question) => askBroker(question, process.env, permissionSignal));
        return permissionSignal.aborted ? CANCELLED_PERMISSION : answer;
      },
    }, async (connection) => {
      const init = asRecord(await connection.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "Relay", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }));
      if (init.protocolVersion !== 1) throw new Error("Grok Build returned an unsupported ACP protocol version.");
      if (values.resume) {
        // Leave sessionId unset while session/load can replay old output.
        const resumed = await restoreSession(connection, asRecord(init.agentCapabilities), values.cwd, values.resume);
        if (resumed.sessionId !== undefined && resumed.sessionId !== values.resume) {
          throw new Error("Grok Build ACP returned an unexpected session ID.");
        }
        sessionId = values.resume;
        if (model) await applyPinnedModel(connection, sessionId, model, resumed);
        if (values.effort) {
          await connection.request("session/set_config_option", {
            sessionId, configId: "reasoning_effort", value: values.effort,
          });
        }
      } else {
        const created = asRecord(await connection.request("session/new", { cwd: values.cwd, mcpServers: connectionServers() }));
        if (typeof created.sessionId !== "string" || !created.sessionId) {
          throw new Error("Grok Build ACP did not return a session ID.");
        }
        sessionId = created.sessionId;
      }
      writer.session(sessionId);
      if (promptText && await commands?.supports(sessionId, GROK_COMMAND_DISCOVERY_MS, signal)) {
        // Keep a trailing --budget in the user's text out of the command parser.
        const objective = promptText.trim().replace(/(\s--budget\s+\d+)$/, "$1\nVerify the goal criteria.");
        goal = new AcpGoal(objective);
        initialPrompt[0] = { type: "text", text: "/goal " + objective };
      }

      type FollowUp = { text: string; acknowledgement: ReturnType<typeof Promise.withResolvers<void>> };
      const queued: FollowUp[] = [];
      let active: FollowUp[] = [];
      let finished = false;
      const confirmPrompt = (): void => {
        for (const message of active) message.acknowledgement.resolve();
        active = [];
      };
      progress.acknowledge = (id) => {
        if (!turn || turn.signal.aborted || id !== sessionId) return;
        markStarted();
        confirmPrompt();
      };
      const listener = listenForLiveMessages(async ({ text }) => {
        if (goal) throw new Error("Stop the active Grok Build goal before sending another prompt.");
        if (finished) throw new Error("Grok Build has no turn in progress to take the message.");
        const acknowledgement = Promise.withResolvers<void>();
        queued.push({ text, acknowledgement });
        if (turn && !turn.signal.aborted) {
          connection.notify("session/cancel", { sessionId });
          turn.abort();
        }
        await acknowledgement.promise;
        return "interrupt";
      });

      try {
        let promptBlocks: Array<Record<string, unknown>> = initialPrompt;
        for (;;) {
          turn = new AbortController();
          let result: Record<string, unknown>;
          try {
            result = asRecord(await connection.request("session/prompt", { sessionId, prompt: promptBlocks }));
            if (goal && result.stopReason === "end_turn") {
              markStarted();
              writer.goal(await goal.wait(connection));
            }
          } finally {
            turn.abort();
            turn = undefined;
          }
          if (typeof result.stopReason === "string") markStarted();
          const stopReason = typeof result.stopReason === "string" ? result.stopReason : "unknown";
          if (stopReason === "end_turn") confirmPrompt();
          else {
            for (const message of active) {
              message.acknowledgement.reject(new LiveMessageDeliveryUnknown(`Grok Build stopped the follow-up (${stopReason}).`));
            }
          }
          const usage = asRecord(result.usage);
          const meta = asRecord(result._meta);
          // Grok's metadata counts cache hits within inputTokens.
          const includedCache = typeof meta.inputTokens === "number" && typeof meta.cachedReadTokens === "number"
            ? meta.cachedReadTokens : undefined;
          writer.usage({
            input: meta.inputTokens ?? usage.inputTokens,
            output: meta.outputTokens ?? usage.outputTokens,
            cachedInputTokens: includedCache,
            cacheRead: includedCache === undefined ? meta.cachedReadTokens ?? usage.cachedReadTokens : undefined,
            cacheWrite: meta.cachedWriteTokens ?? usage.cachedWriteTokens,
          });
          if (queued.length === 0) {
            if (values.goal && !goal && stopReason === "end_turn") writer.goal("relay");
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
    const detail = grokErrorDetail(error);
    writer.error(detail);
    process.stderr.write(`Grok Build ACP: ${detail}\n`);
    process.exitCode = stop.signal.aborted ? 130 : 1;
  } finally {
    clearTimeout(timer);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    process.stderr.write(`Grok Build ACP: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

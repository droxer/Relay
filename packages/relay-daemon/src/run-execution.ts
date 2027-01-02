import {
  DaemonHttpError,
  requestSignal,
  withBackendReconnect,
  postJsonResponse,
  postJsonWithRetry,
  isRejectedOutputBatch,
  eventPostRetryLogger,
  Wakeup,
} from './backend-transport.js';
import { createHash } from "node:crypto";
import { retryAfterMs } from "./transport-retry.js";
import { durableWorkspaceLayout, requiredWorkspaceSubpath } from "./run-workspace.js";
import { responseErrorDetail, transportErrorDetail } from "./http-error-detail.js";
import { join, resolve, sep } from "node:path";
import type { DaemonNodeEvent, DaemonNodeRunCommand, AgentName, AgentState, CodexCollaborationEvent } from "relay-core";
import { diffGeneratedFiles, snapshotGeneratedFiles } from "./generated-files.js";
import { consumeRoundResult, readRoundResult, ROUND_RESULT_RELATIVE_PATH } from "./round-result.js";
import { syncProjectContext } from "./project-context.js";
import { consumeProjectSetup } from "./project-setup.js";
import { consumeNextSteps } from "./next-steps.js";
import { validateHandoffWorkspace } from "./handoff-validation.js";
import { agentWorkspaceSubpath, ensureAgentWorkspaceDir } from "./agent-workspace.js";
import { getAgent, NEXT_STEPS_RELATIVE_PATH, runAgentNode, initialAgentState, mergeAgentState, agentHomePath, relayApiUrl } from "relay-core";
import {
  DEFAULT_ARTIFACTS_DIR,
  THREAD_RECORDS_DIR,
  THREAD_RECORDS_DIRS,
  ThreadWorkspaceManager,
  type ThreadWorkspace,
} from "./thread-workspace.js";
import { OutputEventBuffer, type BufferedOutput } from "./output-event-buffer.js";
import { persistTerminalEvent, hasPendingOutput, hasQuarantinedOutput, onOutputSettled } from "./terminal-outbox.js";
import { materializeImages } from "./image-attachments.js";
import { stagePromptInput } from "./prompt-input.js";
import { materializeTaskAttachments } from "./task-attachments.js";
import { importCodexGeneratedImages } from "./codex-generated-images.js";
import { createRunMcpProxy, MANAGED_MCP_CONTEXT_ENV } from "./relay-mcp-managed.js";
import { startNativeMcpBridge } from "./relay-mcp-native.js";
import { createProjectManagerBridge, managerWorkspaceTool } from "./project-manager.js";
import { materializeSkills, runSkillDelivery } from "./agent-skills.js";
import { permissionPromptsApply, startPermissionBroker } from "./permission-broker.js";
import { liveRuns } from "./live-runs.js";
import { permissionAdapterLaunch, piConnectionLaunch, stageGuestPermissionAdapter } from "./permission-adapters/index.js";
import type { DaemonLogFields, DaemonLogger, DaemonExecutionEnvironment, WorkspaceExecution } from './index.js';
import { commandLogFields, commandLeaseEventFields, runCancelledEvent, runtimeSessionEventFields } from './run-events.js';
import { prepareWorkflowWorkspace } from "./workflow-snapshot.js";
import { verificationCandidate, verifyTaskCandidate } from "./task-verification.js";
const DEFAULT_OUTPUT_DRAIN_TIMEOUT_MS = 60_000;

export async function executeCommand(
  backendUrl: string,
  sandboxId: string,
  token: string,
  command: DaemonNodeRunCommand,
  fetchFn: typeof fetch,
  logger: DaemonLogger,
  nodeWorkspacePath: string,
  threadWorkspaces: ThreadWorkspaceManager,
  environment: DaemonExecutionEnvironment,
  signal?: AbortSignal,
  echoAgentOutput = true,
  settings: { outputBacklogBytes?: number; outputDrainTimeoutMs?: number; commandReceivedAt?: number; stateDir?: string } = {},
): Promise<DaemonNodeEvent> {
  if (command.workspacePath && !workspacePathsMatch(command.workspacePath, nodeWorkspacePath)) {
    throw new Error(
      `Daemon workspace mismatch: command expects ${command.workspacePath} but this daemon serves ${nodeWorkspacePath}.`,
    );
  }
  const goal = command.state?.goal_mode;
  if (goal) {
    const remaining = goal.deadlineMs - Date.now();
    if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 241 * 60_000) {
      throw new Error("Goal deadline invalid or expired.");
    }
    if (goal.driver !== "relay" && (command.agent !== goal.driver || !permissionPromptsApply(command.agent, environment.sandboxMode))) {
      throw new Error("Native goals require a matching local permission adapter.");
    }
    const deadline = AbortSignal.timeout(remaining);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  const sourceWorkspace = command.workspaceLayout === "thread"
    ? threadWorkspaces.ensure(command.sessionId)
    : durableWorkspaceLayout(command.workspaceLayout)
      ? threadWorkspaces.ensureSubpath(command.sessionId, requiredWorkspaceSubpath(command))
      : threadWorkspaces.nodeRoot(command.sessionId);
  const isolation = command.workflowIsolation;
  if (isolation && (environment.sandboxMode !== "boxlite" || !settings.stateDir)) {
    throw new Error("Parallel Workflow steps require an isolated BoxLite workspace.");
  }
  const privateWorkspace = isolation && settings.stateDir
    ? await prepareWorkflowWorkspace(settings.stateDir, sourceWorkspace.hostPath, isolation, signal)
    : undefined;
  const workspace = privateWorkspace ? { ...sourceWorkspace, hostPath: privateWorkspace.path } : sourceWorkspace;
  try {
    return await executeInWorkspace(
      backendUrl, sandboxId, token, command, fetchFn, logger, threadWorkspaces, workspace,
      environment, signal, echoAgentOutput, settings,
    );
  } finally {
    await privateWorkspace?.dispose();
  }
}

async function executeInWorkspace(
  backendUrl: string,
  sandboxId: string,
  token: string,
  command: DaemonNodeRunCommand,
  fetchFn: typeof fetch,
  logger: DaemonLogger,
  threadWorkspaces: ThreadWorkspaceManager,
  threadWorkspace: ThreadWorkspace,
  environment: DaemonExecutionEnvironment,
  signal?: AbortSignal,
  echoAgentOutput = true,
  settings: { outputBacklogBytes?: number; outputDrainTimeoutMs?: number; commandReceivedAt?: number; stateDir?: string } = {},
): Promise<DaemonNodeEvent> {
  const preparationStartedAt = performance.now();
  const eventUrl = relayApiUrl(backendUrl, `/daemon-nodes/${encodeURIComponent(sandboxId)}/events`);
  const state = { ...(command.state ?? initialAgentState(command.taskGoal)), workspace_scope: command.workspaceScope, round_result_run_id: command.runId };
  // Project runs share files concurrently. Keep their private outcomes separate
  // so starting or finishing one run never consumes another run's verdict.
  const controlId = createHash("sha256").update(command.runId).digest("hex");
  const privateControls = command.workspaceLayout === "project" || (command.discussionOpening && state.automation_report);
  const roundResultPath = privateControls
    ? join(".relay", `round-result-${controlId}.json`) : ROUND_RESULT_RELATIVE_PATH;
  const nextStepsPath = privateControls
    ? join(".relay", `next-steps-${controlId}.json`) : NEXT_STEPS_RELATIVE_PATH;
  if (state.round_result_file) state.round_result_file = roundResultPath;
  if (state.next_steps_file) state.next_steps_file = nextStepsPath;
  logger.info("run starting", commandLogFields(sandboxId, command));
  // Validate before any receiver
  // preparation, cleanup, or agent execution can change the inherited files.
  const validation = validateHandoffWorkspace(threadWorkspace.hostPath, command);
  if (validation) {
    state.prior_conversation = [state.prior_conversation, validation].filter(Boolean).join("\n\n");
    // A continued conversation reads the catch-up text instead, so the
    // validation result must reach it too.
    if (state.resume_mode === "continue") {
      state.resume_prior_conversation = [state.resume_prior_conversation, validation].filter(Boolean).join("\n\n");
    }
  }
  // The backend names the deliverables directory; a command from an older
  // backend carries none and keeps `artifacts/`. Null is a project: its
  // directory is the deliverable location, so no `artifacts/` is created.
  const artifactsDir = command.artifactsDir === undefined ? DEFAULT_ARTIFACTS_DIR : command.artifactsDir;
  // Records follow the handoff path the backend named: an older one still
  // names `.threads/` or `threads/`, and moving its records away would hide them.
  const recordsDir = THREAD_RECORDS_DIRS.find((dir) => state.progress_file?.startsWith(`${dir}/`))
    ?? THREAD_RECORDS_DIR;
  // Once a backend names `.relay/threads/`, every task workspace's older
  // records move there, once per process: an automation run's thread never
  // runs again, so its own run would never move them.
  if (recordsDir === THREAD_RECORDS_DIR && !threadWorkspaces.taskRecordsMigrated) {
    try {
      const moved = threadWorkspaces.migrateTaskRecords((workspace, error) => {
        logger.warn("thread records migration skipped a workspace", { sandboxId, workspace, error: error.message });
      });
      if (moved > 0) logger.info("thread records moved into .relay/threads", { sandboxId, threads: moved });
    } catch (error) {
      logger.warn("thread records migration failed", { sandboxId, error: (error as Error).message });
    }
  }
  const recordsId = threadWorkspaces.ensureRecords(threadWorkspace, artifactsDir, recordsDir, state.progress_file, command.workspaceLayout === "thread");
  if (artifactsDir === null) {
    delete state.artifacts_dir;
    state.deliverables_in_workspace = true;
  } else {
    state.artifacts_dir = artifactsDir;
    delete state.deliverables_in_workspace;
  }
  // Discard control state from an interrupted previous run before execution.
  consumeRoundResult(threadWorkspace.hostPath, undefined, roundResultPath);
  syncProjectContext(threadWorkspace.hostPath, command.workspaceLayout, state.project_brief);
  consumeProjectSetup(threadWorkspace.hostPath, state.project_setup?.file);
  // The lease pins the guest that mounts this workspace for the whole run, so
  // a concurrent run on another thread cannot recycle it mid-execution.
  const execution = await environment.acquireWorkspace(threadWorkspace.hostPath, signal, Boolean(command.workflowIsolation));
  const workspaceReadyAt = performance.now();
  const verificationCheck = command.verificationCheck;
  const managerToolAbort = new AbortController();
  let managerBridge: ReturnType<typeof createProjectManagerBridge> | undefined;
  let nativeMcpBridge: Awaited<ReturnType<typeof startNativeMcpBridge>> | undefined;
  try {
    // Work tools are restricted to this run's Computer or Project. Authority is checked by
    // the backend against the command identity and the requested resource.
    if (state.automation_report) {
      if (!["codex", "claude", "pi", "opencode", "antigravity"].includes(command.agent) || command.connections?.length) {
        throw new Error("Unsupported report runtime or connection grants.");
      }
      return await runInWorkspace(execution);
    }
    const projectScope = state.project_manager ?? state.project_reader;
    const invokeManager = createRunMcpProxy({backendUrl,sandboxId,nodeToken:token,
      commandId:command.id,leaseId:command.leaseId,projectId:projectScope?.projectId,fetchFn,
      signal:AbortSignal.any([managerToolAbort.signal,...(signal?[signal]:[])])});
    managerBridge = createProjectManagerBridge(threadWorkspace.hostPath, async (tool, args) => {
      const workspaceTool = ["files", "file", "search"].includes(tool);
      const result = await invokeManager(workspaceTool ? "workspace" : tool,args);
      return workspaceTool ? managerWorkspaceTool(threadWorkspace.hostPath, tool, args) : result;
    });
    if (invokeManager && environment.sandboxMode === "none") nativeMcpBridge = await startNativeMcpBridge(invokeManager);
    if (managerBridge && state.project_manager) state.project_manager = { ...state.project_manager, toolCommand: managerBridge.toolCommand };
    else if (managerBridge && state.project_reader) state.project_reader = { ...state.project_reader, toolCommand: managerBridge.toolCommand };
    state.relay_mcp = { toolCommand: managerBridge.toolCommand };
    return await runInWorkspace(execution);
  } finally {
    managerToolAbort.abort();
    try {
      try { await nativeMcpBridge?.dispose(); }
      finally { await managerBridge?.dispose(); }
    }
    finally { execution.release(); }
  }

  /**
   * A local, native-policy run asks a person before using a tool, through the
   * permission adapter its registry entry names. Trusted Grok Build uses the
   * same broker for live messages only.
   */
  async function runWithPermissionPrompts<T>(runState: AgentState, execution: WorkspaceExecution, run: (state: AgentState) => Promise<T>): Promise<T> {
    const definition = getAgent(command.agent);
    if (runState.automation_report) return await run(runState);
    const support = definition.permissionPrompts;
    if (support.kind !== "adapter") return await run(runState);
    const asksPermission = permissionPromptsApply(command.agent, environment.sandboxMode);
    const grokLiveMessages = support.adapter === "grok-acp" && environment.sandboxMode === "none";
    if (!asksPermission && !grokLiveMessages) {
      const piTools = support.adapter === "pi-extension";
      if (!definition.adapterRequiredForExecution && !piTools) return await run(runState);
      if (environment.sandboxMode === "none") {
        const launch = piTools ? piConnectionLaunch() : permissionAdapterLaunch(support.adapter, { env: {} });
        return await run({ ...runState, permission_prompt: launch });
      }
      const staged = await stageGuestPermissionAdapter(support.adapter, execution, threadWorkspace.executionPath, signal);
      try {
        return await run({ ...runState, permission_prompt: staged.launch });
      } finally {
        await staged.dispose();
      }
    }
    let broker;
    try {
      broker = await startPermissionBroker({
        fetchFn,
        backendUrl,
        sandboxId,
        token,
        command,
        postEvent: (event, eventSignal) => postJsonWithRetry(fetchFn, eventUrl, event, token, eventSignal),
        signal,
        allowPermissionRequests: asksPermission,
        logger,
      });
    } catch (error) {
      const message = transportErrorDetail(error);
      if (!asksPermission) {
        logger.warn("live message broker unavailable", { ...commandLogFields(sandboxId, command), error: message });
        return await run({ ...runState, permission_prompt: permissionAdapterLaunch(support.adapter, { env: {} }) });
      }
      // Never fall back to the runtime's headless command: Pi there
      // run every tool without asking anyone, which a native policy forbids.
      logger.warn("permission broker unavailable; the run cannot ask a person", {
        ...commandLogFields(sandboxId, command),
        error: message,
      });
      throw new Error(`Relay could not start the permission prompt for this run: ${message}`);
    }
    // The same broker carries a person's live messages to the adapter.
    const unregister = liveRuns.register(command.id, broker.liveMessages);
    try {
      return await run({ ...runState, permission_prompt: permissionAdapterLaunch(support.adapter, broker) });
    } finally {
      unregister();
      await broker.close();
    }
  }

  async function runInWorkspace(execution: WorkspaceExecution): Promise<DaemonNodeEvent> {
    const candidate = verificationCheck ? await verificationCandidate(threadWorkspace.hostPath, signal) : null;
    const readinessCheckStartedAt = performance.now();
    await execution.ensureAgentReady(command.agent, signal);
    const readinessCheckedAt = performance.now();
    if (signal?.aborted) {
      return runCancelledEvent(command, signal.reason);
    }
    logger.info("agent ready", commandLogFields(sandboxId, command));
    const executionAgentHome = environment.sandboxMode === "boxlite" ? "/home/agent" : agentHomePath();
    const materialized = await materializeSkills({
      bundle: command.skills,
      agentId: command.logicalAgentId ?? `${command.agent}:${command.sessionId}`,
      delivery: runSkillDelivery(command.agent, environment.sandboxMode),
      agentHome: executionAgentHome,
      cacheDir: join(executionAgentHome, ".relay", "managed-skills"),
      execStream: execution.execStream,
      signal,
      fetchBlob: async (sha) => {
        const url = relayApiUrl(
          backendUrl,
          `/daemon-nodes/${encodeURIComponent(sandboxId)}/skill-blobs/${sha}?commandId=${encodeURIComponent(command.id)}`,
        );
        return withBackendReconnect(async () => {
          const response = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` }, signal: requestSignal(signal) });
          if (!response.ok) throw new DaemonHttpError(
            `Skill blob unavailable (${response.status}): ${await responseErrorDetail(response)}`, response.status, retryAfterMs(response.headers.get("Retry-After")));
          return Buffer.from(await response.arrayBuffer());
        }, logger, { sandboxId, what: "skill blob download" }, { signal });
      },
    });
    let outputSequence = 0;
    let runtimeStarted = false;
    let outputPostFailure: Error | undefined;
    // Batches the backend refused outright. A refusal is about the batch, not
    // the run, so the run keeps its exit status and is only flagged as gappy.
    let outputBatchesRejected = 0;
    const maxOutputBacklogBytes = settings.outputBacklogBytes ?? 16_777_216;
    const outputPostQueue: Array<{ post: () => Promise<void>; fields: DaemonLogFields; bytes: number }> = [];
    let outputPostHead = 0;
    let outputPostBacklogBytes = 0;
    let outputPostDrain: Promise<void> | undefined;
    const outputWake = new Wakeup();
    // Output posts get their own abort so a finished run can stop waiting on
    // a backend that keeps failing them without cancelling the run itself.
    const outputAbort = new AbortController();
    const outputSignal = signal ? AbortSignal.any([signal, outputAbort.signal]) : outputAbort.signal;
    const outputDrainTimeoutMs = settings.outputDrainTimeoutMs ?? DEFAULT_OUTPUT_DRAIN_TIMEOUT_MS;
    // Set once the run stopped waiting for its output: what was not delivered
    // stays durable in the outbox and is replayed late, never dropped here.
    let outputDeliveryDeferred = false;
    const drainOutputPosts = async (): Promise<void> => {
      while (outputPostHead < outputPostQueue.length && !outputPostFailure && !outputDeliveryDeferred) {
        const item = outputPostQueue[outputPostHead++];
        try {
          await item.post();
        } catch (error) {
          if (outputDeliveryDeferred || outputSignal.aborted) {
            outputDeliveryDeferred = true;
            // Abandoned by the drain deadline; the outbox still holds it.
          } else if (isRejectedOutputBatch(error)) {
            outputBatchesRejected += 1;
            logger.warn("output batch rejected; continuing without it", {
              ...commandLogFields(sandboxId, command),
              ...item.fields,
              status: error.status,
              error: error.message,
            });
          } else {
            outputPostFailure = error instanceof Error ? error : new Error(String(error));
            logger.error("event post exhausted retries", {
              ...commandLogFields(sandboxId, command),
              ...item.fields,
              error: outputPostFailure.message,
            });
          }
        } finally {
          outputPostBacklogBytes = Math.max(0, outputPostBacklogBytes - item.bytes);
        }
        // Batched delivery can finish this local post after durable capture,
        // before the backend accepts it. Keep coalescing until that backlog
        // clears; size and maximum-delay flushes still bound buffered output.
        if (outputPostHead >= outputPostQueue.length && !outputPostFailure
          && !hasPendingOutput(fetchFn, command.id)) outputBuffer.resume();
      }
      outputPostQueue.length = 0;
      outputPostHead = 0;
    };
    const startOutputDrain = (): void => {
      if (outputPostDrain || outputPostFailure || outputDeliveryDeferred || outputPostQueue.length === 0) return;
      outputPostDrain = drainOutputPosts().finally(() => {
        outputPostDrain = undefined;
        startOutputDrain();
        outputWake.notify();
      });
    };
    const enqueueOutputPost = (
      post: () => Promise<void>,
      fields: DaemonLogFields,
      bytes: number,
    ): void => {
      if (outputPostFailure || outputDeliveryDeferred) return;
      if (outputPostBacklogBytes + bytes > maxOutputBacklogBytes) {
        outputDeliveryDeferred = true;
        outputAbort.abort('Output delivery deferred to durable replay.');
        outputPostQueue.length = outputPostHead;
        return;
      }
      outputPostBacklogBytes += bytes;
      outputPostQueue.push({ post, fields, bytes });
      startOutputDrain();
    };
    const waitForOutputPosts = async (): Promise<void> => {
      while (outputPostDrain) await outputPostDrain;
    };
    // A finished run must not wait forever on a backend that keeps failing
    // its output: the terminal event, not the transcript, releases the run.
    const settleOutputPosts = async (): Promise<void> => {
      if (!outputPostDrain && !hasPendingOutput(fetchFn, command.id)) return;
      const deadline = performance.now() + outputDrainTimeoutMs;
      while (!outputDeliveryDeferred && !outputPostFailure && !outputBatchesRejected && !outputSignal.aborted) {
        if (hasQuarantinedOutput(fetchFn, command.id)) {
          outputDeliveryDeferred = true;
          outputAbort.abort("The backend permanently refused retained output.");
          return;
        }
        if (!outputPostDrain && !hasPendingOutput(fetchFn, command.id)) return;
        // Batched posts finish after local capture. Only the outbox can say
        // when the backend accepted or permanently rejected the reports.
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        try { await outputWake.wait(remaining, outputSignal); } catch { return; }
      }
      if (outputDeliveryDeferred || outputPostFailure || outputBatchesRejected || outputSignal.aborted) return;
      outputDeliveryDeferred = true;
      logger.warn("output delivery stalled; reporting the run's outcome and leaving undelivered output for replay", {
        ...commandLogFields(sandboxId, command),
        pendingPosts: outputPostQueue.length - outputPostHead + 1,
        timeoutMs: outputDrainTimeoutMs,
      });
      outputAbort.abort();
      await waitForOutputPosts();
    };
    const emitOutputBatch = (agent: AgentName, buffered: BufferedOutput[]): void => {
      const entries = buffered.map(({ stream, text }) => {
        const sequence = outputSequence++;
        logger.output({
          ...commandLogFields(sandboxId, command),
          agent,
          stream,
          text,
          sequence,
        });
        return { stream, text, sequence };
      });
      const event = {
            type: "run.output.batch",
            commandId: command.id,
            ...commandLeaseEventFields(command),
            sessionId: command.sessionId,
            runId: command.runId,
            agent,
            entries,
            ...(runtimeStarted ? { runtimeStarted: true } : {}),
          } satisfies DaemonNodeEvent;
      runtimeStarted = false;
      if (outputPostFailure) return;
      try { void persistTerminalEvent(fetchFn, event).catch(error => { outputPostFailure = error instanceof Error ? error : new Error(String(error)); }); } catch (error) {
        outputPostFailure = error instanceof Error ? error : new Error(String(error));
        return;
      }
      enqueueOutputPost(
        () => postJsonWithRetry(fetchFn, eventUrl, event, token, outputSignal, eventPostRetryLogger(logger, {
          ...commandLogFields(sandboxId, command),
          eventType: event.type,
          sequence: entries[0]?.sequence,
        })),
        { agent, sequence: entries[0]?.sequence },
        entries.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0),
      );
    };
    // Batches are posted one at a time. While one is in flight the buffer keeps
    // collecting, so a slow backend gets fewer, larger posts instead of a queue
    // that grows by one post (and one durable record) every latency window.
    const outputBuffer = new OutputEventBuffer(
      (entries) => emitOutputBatch(command.agent, entries),
      { isBusy: () => !!outputPostDrain || outputDeliveryDeferred || hasPendingOutput(fetchFn, command.id) },
    );
    const eventSink = {
      agentOutput: (_runId: string, _agent: AgentName, stream: "stdout" | "stderr", text: string): void => {
        outputBuffer.push(stream, text);
      },
      agentCollaboration: (_runId: string, agent: AgentName, collaboration: CodexCollaborationEvent): void => {
        // Keep structured collaboration events behind all output that preceded
        // them in the agent's JSONL stream.
        outputBuffer.flush();
        const sequence = outputSequence++;
        const event = {
              type: "run.collaboration",
              commandId: command.id,
              ...commandLeaseEventFields(command),
              sessionId: command.sessionId,
              runId: command.runId,
              agent,
              collaboration,
              sequence,
            } satisfies DaemonNodeEvent;
        if (outputPostFailure) return;
        try { void persistTerminalEvent(fetchFn, event).catch(error => { outputPostFailure = error instanceof Error ? error : new Error(String(error)); }); } catch (error) {
          outputPostFailure = error instanceof Error ? error : new Error(String(error));
          return;
        }
        enqueueOutputPost(
          () => postJsonWithRetry(fetchFn, eventUrl, event, token, outputSignal, eventPostRetryLogger(logger, {
            ...commandLogFields(sandboxId, command),
            eventType: event.type,
            sequence,
          })),
          { agent, sequence },
          Buffer.byteLength(JSON.stringify(collaboration)),
        );
      },
    };
    // Runs in one thread collaborate through that thread's directory. Different
    // threads never share a writable cwd. Each logical agent keeps a private
    // subdirectory inside the thread workspace.
    const agentHomeSubdir = command.logicalAgentId
      ? agentWorkspaceSubpath(command.logicalAgentId).split(sep).join("/")
      : undefined;
    if (command.logicalAgentId) {
      ensureAgentWorkspaceDir(threadWorkspace.hostPath, command.logicalAgentId);
    }
    const scanOptions = { ownAgentHomeSubdir: agentHomeSubdir, ownThreadId: recordsId };
    const options = {
      execStream: execution.execStream,
      runtimeEnv: { RELAY_WORKSPACE_SCOPE: JSON.stringify(command.workspaceScope ?? {}), ...(environment.sandboxMode === "none" ? {[MANAGED_MCP_CONTEXT_ENV]: JSON.stringify(managerBridge
        ? {backendUrl,projectId:(state.project_manager ?? state.project_reader)?.projectId,native:nativeMcpBridge?.address,bridgePath:join(threadWorkspace.hostPath,managerBridge.toolPath)}
        : {disabled:true})} : {}) },
      eventSink,
      runId: command.runId,
      agent: command.agent,
      signal,
      workspacePath: threadWorkspace.executionPath,
      // A no-op sink keeps rendered agent text off the daemon's own stdout and
      // stderr; live output still flows through eventSink to the backend and the
      // text run log. Supervisors set this so their logs stay lifecycle-only.
      ...(echoAgentOutput ? {} : { sink: () => undefined }),
    };
    const skillState = command.skills === undefined
      ? state
      : { ...state, skill_paths: materialized.skillPaths, skill_assignments: materialized.assignments, skill_env: materialized.env };
    let runState = agentHomeSubdir
      ? { ...skillState, agent_home_subdir: agentHomeSubdir }
      : skillState;
    if (command.connections?.length) {
      if (!command.leaseId) throw new Error("Connection tools require an explicit command lease");
      // This endpoint only seals run-bound claims, so retrying a lost response
      // cannot execute a provider action. Include body decoding in the retry:
      // receiving headers does not mean the credential arrived intact.
      const credential = await withBackendReconnect(
        () => postJsonResponse<{ token?: unknown }>(fetchFn, relayApiUrl(backendUrl,
          `/daemon-nodes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(command.id)}/connections`),
        { leaseId: command.leaseId }, token, signal),
        logger, { sandboxId, what: "connection access" }, { signal },
      );
      if (typeof credential.token !== "string") throw new Error("Invalid connection access response");
      runState = { ...runState, connection_tools: {
        url: relayApiUrl(backendUrl, "/connection-tools"), token: credential.token,
      } };
    }
    // Snapshot document-type workspace files so a successful run can report
    // exactly what it created or changed (see generated-files.ts).
    let workspaceSnapshot: Awaited<ReturnType<typeof snapshotGeneratedFiles>>;
    let stopPreviews: (() => void) | undefined;
    let patch;
    let runtimeStartedAt: number;
    let launchRequestedAt: number | undefined;
    let executorStartedAt: number | undefined;
    let firstOutputAt: number | undefined;
    let runtimeReadyAt: number | undefined;
    let imageInput: Awaited<ReturnType<typeof materializeImages>> | undefined;
    let taskInput: Awaited<ReturnType<typeof materializeTaskAttachments>> | undefined;
    const promptInputs: Array<ReturnType<typeof stagePromptInput>> = [];
    const unwatchOutput = onOutputSettled(fetchFn, command.id, () => {
      outputWake.notify();
      if (!outputPostDrain && !hasPendingOutput(fetchFn, command.id)) outputBuffer.resume();
    });
    try {
      const inputWorkspace = { hostPath: threadWorkspace.hostPath, executionPath: threadWorkspace.executionPath };
      const [snapshot, images, taskFiles] = await Promise.allSettled([
        snapshotGeneratedFiles(threadWorkspace.hostPath, { ...scanOptions, signal }),
        materializeImages({
          ...inputWorkspace,
          attachments: command.attachments ?? [],
          fetchImage: (id, etag) => fetchFn(relayApiUrl(backendUrl,
            `/daemon-nodes/${encodeURIComponent(sandboxId)}/attachments/${encodeURIComponent(id)}?commandId=${encodeURIComponent(command.id)}`),
            { headers: { Authorization: `Bearer ${token}`, ...(etag ? { "If-None-Match": etag } : {}) }, signal: requestSignal(signal) }),
        }),
        materializeTaskAttachments({
          ...inputWorkspace,
          attachments: command.taskAttachments ?? [],
          download: (id, etag) => {
            if (!command.leaseId) throw new Error("Task attachments require an active command lease.");
            const query = new URLSearchParams({ commandId: command.id, leaseId: command.leaseId });
            return fetchFn(relayApiUrl(backendUrl,
              `/daemon-nodes/${encodeURIComponent(sandboxId)}/task-attachments/${encodeURIComponent(id)}?${query}`),
              { headers: { Authorization: `Bearer ${token}`, ...(etag ? { "If-None-Match": etag } : {}) }, signal: requestSignal(signal) });
          },
        }),
      ]);
      if (images.status === "fulfilled") imageInput = images.value;
      if (taskFiles.status === "fulfilled") taskInput = taskFiles.value;
      if (snapshot.status === "rejected") throw snapshot.reason;
      if (images.status === "rejected") throw images.reason;
      if (taskFiles.status === "rejected") throw taskFiles.reason;
      workspaceSnapshot = snapshot.value;
      const inputImages = images.value.images;
      if (taskFiles.value.files.length) {
        runState = { ...runState, task_attachment_files: taskFiles.value.files.map(({ attachment, path }) => ({
          filename: attachment.filename, path,
        })) };
        if (getAgent(command.agent).nativeImageInput) {
          for (const { attachment, path } of taskFiles.value.files) {
            const { mediaType } = attachment;
            if (mediaType === "image/png" || mediaType === "image/jpeg" || mediaType === "image/webp") {
              inputImages.push({ path, mediaType });
            }
          }
        }
      }
      if (inputImages.length) runState = { ...runState, input_images: inputImages };
      if (command.reportExecutionStarted) {
        await postJsonWithRetry(fetchFn, eventUrl, {
          type: "run.executing",
          commandId: command.id,
          ...commandLeaseEventFields(command),
          sessionId: command.sessionId,
          runId: command.runId,
          agent: command.agent,
          ...(materialized.deliveredIds.length ? { skillIdsDelivered: materialized.deliveredIds } : {}),
          ...((command.skillsSkipped?.length || materialized.skipped.length) ? {
            skillsSkipped: [...(command.skillsSkipped ?? []), ...materialized.skipped],
          } : {}),
        } satisfies DaemonNodeEvent, token, signal);
      }
      const piOutputMode = command.agent === "pi" ? await execution.piOutputMode?.() : undefined;
      const leaseId = command.leaseId;
      if (leaseId && !command.discussionOpening && !command.workflowIsolation) {
        const abort = new AbortController();
        const previewSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
        const cursor = { ...workspaceSnapshot };
        let revision = 0;
        const scan = async (): Promise<void> => {
          try {
            const next = { ...cursor };
            const files = await diffGeneratedFiles(threadWorkspace.hostPath, cursor, {
              ...scanOptions, signal: previewSignal, previewCursor: next,
            });
            const generatedFiles = files.filter(file => file.contentBase64);
            if (generatedFiles.length && !previewSignal.aborted) {
              await postJsonWithRetry(fetchFn, eventUrl, {
                type: "run.files", commandId: command.id, leaseId, sessionId: command.sessionId,
                runId: command.runId, agent: command.agent, previewRevision: ++revision, generatedFiles,
              } satisfies DaemonNodeEvent, token, previewSignal);
            }
            Object.assign(cursor, next);
          } catch {
            // Older servers may reject previews. The terminal diff remains complete.
            return;
          }
          if (!previewSignal.aborted && revision < 60) timer = setTimeout(scan, 5000);
        };
        let timer = setTimeout(scan, 5000);
        stopPreviews = () => { clearTimeout(timer); abort.abort(); };
      }
      runtimeStartedAt = Date.now();
      patch = await runWithPermissionPrompts(runState, execution, (promptState) => runAgentNode(command.agent, promptState, {
        ...options,
        piOutputMode,
        stageInput: text => {
          const input = stagePromptInput(text, environment.sandboxMode, execution, threadWorkspace.executionPath, signal);
          promptInputs.push(input);
          return input;
        },
        execStream: (cmd, args, streamOptions) => {
          launchRequestedAt ??= performance.now();
          return execution.execStream(cmd, args, {
            ...streamOptions,
            onProcessStart: () => { executorStartedAt ??= performance.now(); },
            stdoutRenderer: chunk => {
              if (chunk) firstOutputAt ??= performance.now();
              return streamOptions?.stdoutRenderer?.(chunk) ?? chunk;
            },
          });
        },
        onRuntimeStarted: command.reportRuntimeStartup ? () => {
          runtimeReadyAt ??= performance.now();
          runtimeStarted = true;
        } : undefined,
      }));
    } catch (error) {
      execution.forgetAgentReady?.(command.agent);
      consumeRoundResult(threadWorkspace.hostPath, undefined, roundResultPath);
      consumeNextSteps(threadWorkspace.hostPath, nextStepsPath);
      consumeProjectSetup(threadWorkspace.hostPath, state.project_setup?.file);
      throw error;
    } finally {
      stopPreviews?.();
      if (launchRequestedAt !== undefined) {
        const ms = (duration: number) => Math.round(duration * 10) / 10;
        const readinessMs = readinessCheckedAt - readinessCheckStartedAt;
        logger.info("runtime startup timing", {
          ...commandLogFields(sandboxId, command),
          admissionMs: ms(preparationStartedAt - (settings.commandReceivedAt ?? preparationStartedAt)),
          workspaceMs: ms(workspaceReadyAt - preparationStartedAt),
          preparationMs: ms(launchRequestedAt - workspaceReadyAt - readinessMs),
          readinessMs: ms(readinessMs),
          ...(executorStartedAt === undefined ? {} : { launchToExecutorStartMs: ms(executorStartedAt - launchRequestedAt) }),
          ...(runtimeReadyAt === undefined ? {} : { launchToRuntimeReadyMs: ms(runtimeReadyAt - launchRequestedAt) }),
          ...(firstOutputAt === undefined ? {} : { launchToFirstStdoutMs: ms(firstOutputAt - launchRequestedAt) }),
        });
      }
      for (const input of [imageInput, taskInput, ...promptInputs]) {
        try { await input?.cleanup(); } catch (error) {
          logger.warn("Could not remove temporary run inputs", { ...commandLogFields(sandboxId, command), error: transportErrorDetail(error) });
        }
      }
      try {
        outputBuffer.close();
        await settleOutputPosts();
      } finally {
        unwatchOutput();
      }
    }
    const next = mergeAgentState(state, patch);
    // A failed exit may mean the runtime itself stopped working (signed out,
    // provider down); its next run checks before trusting the cached answer.
    if (next.last_exit_code !== 0) execution.forgetAgentReady?.(command.agent);
    const agentLog = next.agent_logs.slice(-1)[0] ?? "";
    // Consume on every terminal path, including cancellation and delivery failure.
    const roundOutcome = readRoundResult(threadWorkspace.hostPath, command.runId, roundResultPath);
    // The reader already checked the file's runId against this command.
    // Carry that verified binding to consumers that validate structured work.
    const roundResult = roundOutcome.kind === "accepted"
      ? { ...roundOutcome.result, runId: command.runId } : undefined;
    if (roundOutcome.kind === "rejected") {
      // Never log the file itself: it is agent-written and may carry anything.
      logger.warn("round result rejected", {
        ...commandLogFields(sandboxId, command),
        reason: roundOutcome.reason,
      });
    } else if (roundOutcome.kind === "absent" && state.round_result_file && !state.optional_completion_report) {
      logger.warn("round result missing", {
        ...commandLogFields(sandboxId, command),
        path: resolve(threadWorkspace.hostPath, roundResultPath),
      });
    }
    const projectSetup = consumeProjectSetup(threadWorkspace.hostPath, state.project_setup?.file);
    // Keep each step's suggestions even when its process exits unsuccessfully.
    const nextSteps = consumeNextSteps(threadWorkspace.hostPath, nextStepsPath);
    if (!signal?.aborted && command.agent === "codex" && next.last_exit_code === 0 && patch.runtime_session_id) {
      try {
        await importCodexGeneratedImages(execution.execStream, {
          sandboxMode: environment.sandboxMode,
          workspacePath: threadWorkspace.executionPath,
          codexSkillHome: runState.skill_env?.CODEX_HOME,
          sessionId: patch.runtime_session_id,
          destination: artifactsDir ?? "generated_images",
          startedAt: runtimeStartedAt,
          signal,
        });
      } catch {
        if (!signal?.aborted) logger.warn("Codex image import failed", commandLogFields(sandboxId, command));
      }
    }
    const verificationResult = verificationCheck && !signal?.aborted && !outputPostFailure && next.last_exit_code === 0
      && roundResult?.status !== "blocked"
      ? await verifyTaskCandidate(threadWorkspace.hostPath, candidate, verificationCheck, environment.verifyTask, signal)
      : undefined;
    if (signal?.aborted) {
      logger.info("run cancelled", {
        ...commandLogFields(sandboxId, command),
        exitCode: next.last_exit_code,
      });
      return runCancelledEvent(command, outputPostFailure ? `Capture incomplete: ${outputPostFailure.message}` : signal.reason?.name === "TimeoutError" ? "Goal time limit reached." : signal.reason, agentLog, next.token_usage, patch);
    }
    // Output delivery can fail after the agent process has successfully written
    // its deliverables. Preserve those files on the terminal failure event so
    // the backend can still index them for the thread Space.
    const generatedFiles = !command.discussionOpening && !command.workflowIsolation && next.last_exit_code === 0
      ? await diffGeneratedFiles(threadWorkspace.hostPath, workspaceSnapshot, scanOptions)
      : [];
    if (outputPostFailure) {
      logger.error("run failed", { ...commandLogFields(sandboxId, command), error: `Daemon lost agent output: ${outputPostFailure.message}` });
      return {
        type: "run.failed",
        commandId: command.id,
        ...commandLeaseEventFields(command),
        sessionId: command.sessionId,
        runId: command.runId,
        agent: command.agent,
        error: `Daemon lost agent output: ${outputPostFailure.message}`,
        agentLog,
        exitCode: next.last_exit_code || 1,
        ...(nextSteps.length > 0 ? { nextSteps } : {}),
        ...(next.token_usage ? { tokenUsage: next.token_usage } : {}),
        ...(generatedFiles.length > 0 ? { generatedFiles } : {}),
        ...runtimeSessionEventFields(patch),
      } satisfies DaemonNodeEvent;
    }
    logger.info("run completed", {
      ...commandLogFields(sandboxId, command),
      exitCode: next.last_exit_code,
      agentLogBytes: agentLog.length,
      generatedFileCount: generatedFiles.length,
    });
    return {
      type: "run.completed",
      commandId: command.id,
      ...commandLeaseEventFields(command),
      sessionId: command.sessionId,
      runId: command.runId,
      agent: command.agent,
      exitCode: next.last_exit_code,
      agentLog,
      tokenUsage: next.token_usage,
      ...(generatedFiles.length > 0 ? { generatedFiles } : {}),
      ...(roundResult ? { roundResult } : {}),
      ...(state.goal_mode && state.goal_mode.driver !== "relay" && patch.native_goal_status
        ? { nativeGoalStatus: patch.native_goal_status } : {}),
      ...(verificationResult ? { verificationResult } : {}),
      ...(roundOutcome.kind === "rejected" ? { roundResultRejected: { reason: roundOutcome.reason } } : {}),
      ...(nextSteps.length > 0 ? { nextSteps } : {}),
      ...(outputBatchesRejected > 0 || outputDeliveryDeferred || hasPendingOutput(fetchFn, command.id) ? { outputTruncated: true } : {}),
      ...runtimeSessionEventFields(patch),
      ...(projectSetup && state.project_setup ? { projectSetup } : {}),
    } satisfies DaemonNodeEvent;
  }
}

function workspacePathsMatch(a?: string, b?: string): boolean {
  const left = normalizeWorkspacePath(a);
  const right = normalizeWorkspacePath(b);
  return Boolean(left && right && left === right);
}

function normalizeWorkspacePath(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolve(trimmed) : undefined;
}

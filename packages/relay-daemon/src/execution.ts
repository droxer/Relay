import { runAsAgent, shellQuote, type AgentName, type AgentOutputSink, type StreamExecResult } from "relay-core";

import {
  activeBox,
  ensureLocalDevboxOci,
  prepareGuestAgentAuth,
  prepareGuestAgentSkills,
  prepareGuestWorkspace,
  stopSessionBox,
  supervisedBoxExec,
  type DevboxOciOptions,
} from "./box.js";
import { collectExecution } from "./execution-capture.js";

type BoxLiteRuntime = any;
type BoxLiteBox = any;
type StreamRenderer = (chunk: string) => string;

export interface SandboxMount {
  hostPath: string;
  guestPath: string;
  readOnly: boolean;
}

export interface CreateSandboxInput {
  rootfsPath: string;
  boxName: string;
  volumes: SandboxMount[];
  env: Array<{ key: string; value: string }>;
  workingDir: string;
  autoRemove: boolean;
  network?: { mode: "enabled" | "disabled" };
}

export interface ExecutionSandbox {
  name: string;
  raw: BoxLiteBox;
}

export interface ExecutionManager {
  ensureImage(sink?: AgentOutputSink, options?: DevboxOciOptions): string;
  createSandbox(runtime: BoxLiteRuntime, input: CreateSandboxInput): Promise<ExecutionSandbox>;
  setActiveSandbox(sandbox: ExecutionSandbox | null): void;
  stopActiveSandbox(): Promise<void>;
  removeSandbox(runtime: BoxLiteRuntime, boxName: string): Promise<void>;
  prepareWorkspace(hostWorkspace: string): Promise<[number, number]>;
  prepareAgentAuth(agents: Iterable<AgentName>, signal?: AbortSignal): Promise<void>;
  prepareAgentSkills(signal?: AbortSignal): Promise<void>;
  writePromptInput?(path: string, text: string, signal?: AbortSignal): Promise<void>;
  execStream(
    cmd: string,
    args?: string[],
    options?: {
      cwd?: string;
      stdoutRenderer?: StreamRenderer;
      stderrRenderer?: StreamRenderer;
      sink?: AgentOutputSink;
      signal?: AbortSignal;
      env?: Record<string, string>;
      onProcessStart?: () => void;
    },
  ): Promise<StreamExecResult>;
  runShell(command: string, signal?: AbortSignal, env?: Record<string, string>): Promise<StreamExecResult>;
}

/**
 * One manager drives one guest. The daemon keeps a manager per pooled guest so
 * concurrent runs each exec into their own VM; a manager with no guest of its
 * own falls back to the process-wide session box used by single-guest callers.
 */
export class BoxLiteExecutionManager implements ExecutionManager {
  private sandbox: ExecutionSandbox | null = null;

  ensureImage(sink?: AgentOutputSink, options?: DevboxOciOptions): string {
    return ensureLocalDevboxOci(sink, options);
  }

  async createSandbox(runtime: BoxLiteRuntime, input: CreateSandboxInput): Promise<ExecutionSandbox> {
    const box = await createSessionBox(runtime, {
      rootfsPath: input.rootfsPath,
      volumes: input.volumes,
      env: input.env,
      workingDir: input.workingDir,
      autoRemove: input.autoRemove,
      ...(input.network ? { network: input.network } : {}),
    }, input.boxName);
    return { name: input.boxName, raw: box };
  }

  setActiveSandbox(sandbox: ExecutionSandbox | null): void {
    this.sandbox = sandbox;
  }

  async stopActiveSandbox(): Promise<void> {
    const sandbox = this.sandbox;
    this.sandbox = null;
    if (sandbox) await sandbox.raw.stop();
    else await stopSessionBox();
  }

  async removeSandbox(runtime: BoxLiteRuntime, boxName: string): Promise<void> {
    if (!runtime.remove) return;
    await runtime.remove(boxName, true).catch((error: unknown) => {
      if (!isMissingBoxError(error)) throw error;
    });
  }

  async prepareWorkspace(hostWorkspace: string): Promise<[number, number]> {
    return prepareGuestWorkspace(hostWorkspace, this.box());
  }

  async prepareAgentAuth(agents: Iterable<AgentName>, signal?: AbortSignal): Promise<void> {
    await prepareGuestAgentAuth(agents, signal, this.sandbox?.raw);
  }

  async prepareAgentSkills(signal?: AbortSignal): Promise<void> {
    await prepareGuestAgentSkills(signal, this.sandbox?.raw);
  }

  async writePromptInput(path: string, text: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const write = 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0), { flag: "wx", mode: 0o600 });';
    // This command inherits the SDK stdin. Regular agent commands open their input file explicitly.
    const command = runAsAgent(["node", "-e", write, path].map(shellQuote).join(" "));
    const execution = await this.box().exec("bash", ["-c", command]);
    const result = await collectExecution(execution, false, undefined, undefined, undefined, signal, { stdin: text });
    if (result.exit_code !== 0) {
      throw new Error(`Could not stage the guest prompt: ${result.error_message || result.stderr.trim() || `exit ${result.exit_code}`}`);
    }
  }

  async execStream(
    cmd: string,
    args: string[] = [],
    options: {
      cwd?: string;
      stdoutRenderer?: StreamRenderer;
      stderrRenderer?: StreamRenderer;
      sink?: AgentOutputSink;
      signal?: AbortSignal;
      env?: Record<string, string>;
      onProcessStart?: () => void;
    } = {},
  ): Promise<StreamExecResult> {
    if (options.signal?.aborted) {
      return { exit_code: -1, stdout: "", stderr: "", error_message: "Execution cancelled before start." };
    }
    return supervisedBoxExec(cmd, args, options, false, this.box());
  }

  async runShell(command: string, signal?: AbortSignal, env?: Record<string, string>): Promise<StreamExecResult> {
    return supervisedBoxExec("bash", ["-c", command], { signal, env }, false, this.box());
  }

  private box(): BoxLiteBox {
    return this.sandbox?.raw ?? activeBox();
  }
}

async function createSessionBox(runtime: BoxLiteRuntime, options: unknown, boxName: string): Promise<BoxLiteBox> {
  if (runtime.getOrCreate) {
    try {
      const result = await runtime.getOrCreate(options, boxName);
      return result.box;
    } catch (error) {
      if (!isExistingBoxError(error) || !runtime.remove) throw error;
      await runtime.remove(boxName, true).catch(() => undefined);
      const result = await runtime.getOrCreate(options, boxName);
      return result.box;
    }
  }
  try {
    return await runtime.create(options, boxName);
  } catch (error) {
    if (!isExistingBoxError(error) || !runtime.remove) throw error;
    await runtime.remove(boxName, true).catch(() => undefined);
    return runtime.create(options, boxName);
  }
}

function isExistingBoxError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /box with name .+ already exists/i.test(message) || /already exists/i.test(message);
}

function isMissingBoxError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /box not found/i.test(message) || /not found/i.test(message);
}

export const defaultExecutionManager = new BoxLiteExecutionManager();

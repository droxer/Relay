import { RELAY_CLIENT_VERSION } from "../src/client-version.js";
import { processRunning } from "./process-state.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after, beforeEach, type TestContext } from "node:test";

import {
  backendReconnectDelayMs,
  collectExecution,
  createDaemonLogger,
  discoverAgentInventory,
  localProcessExecStream,
  parseInventoryOutput,
  resolveBoxliteHome,
  resolveSandboxMode,
  runRelayDaemon,
  jittered,
  runRelayDaemonDoctor,
  shutdownBoxliteRuntime,
  type DaemonExecutionEnvironment,
  type DaemonLogger,
} from "../src/index.js";

const previousDaemonStateDir = process.env.RELAY_DAEMON_STATE_DIR;
const testDaemonStateDir = mkdtempSync(join(tmpdir(), "relay-daemon-private-state-"));
process.env.RELAY_DAEMON_STATE_DIR = testDaemonStateDir;
// Tests reuse synthetic command IDs; only restart tests share durable evidence.
beforeEach(() => {
  for (const name of ["terminal-events", "admissions"]) rmSync(join(testDaemonStateDir, name), { recursive: true, force: true });
});
after(() => {
  if (previousDaemonStateDir === undefined) delete process.env.RELAY_DAEMON_STATE_DIR;
  else process.env.RELAY_DAEMON_STATE_DIR = previousDaemonStateDir;
  rmSync(testDaemonStateDir, { recursive: true, force: true });
});
import { ExecutionJournal } from "../src/execution-journal.js";
import { ExecutionDeadlineError, withExecutionDeadline } from "../src/execution-deadline.js";
import { TerminalOutbox } from "../src/terminal-outbox.js";
import { AgentNotInstalledError, AgentUnresponsiveError } from "../src/agent-preflight.js";
import { askBroker } from "../src/permission-adapters/protocol.js";
import { requestUpdatePause } from "../src/update-pause.js";
import { requestUpdateStartup } from "../src/update-startup.js";
import { acquireBoxliteHomeLock } from "../src/box.js";
import { agentWorkspaceSubpath } from "../src/agent-workspace.js";
import { listWorkspace, readWorkspaceFile, workspaceCommandEvent, WorkspaceReadError } from "../src/workspace-read.js";
import { isMainModule } from "../src/cli.js";
import { consumeRoundResult, readRoundResult, ROUND_RESULT_RELATIVE_PATH } from "../src/round-result.js";
import { WorkspaceRunGate } from "../src/workspace-run-gate.js";
import { executeCommand } from "../src/run-execution.js";
import { importCodexGeneratedImages } from "../src/codex-generated-images.js";
import { ProjectLinkRegistry } from "../src/project-links.js";
import { ThreadWorkspaceManager } from "../src/thread-workspace.js";
import { GuestPool } from "../src/guest-pool.js";
import type { ActiveOrchestratorSession } from "../src/sandbox-session.js";
import { initialAgentState, AGENT_NAMES, type AgentName, type DaemonNodeCommand, type DaemonNodeEvent, type DaemonNodeRegistration, type DaemonNodeRunCommand, type StreamExecResult, type TaskAttachment } from "relay-core";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function testLogger(): DaemonLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    output: () => undefined,
  };
}

/** Readiness as the fake sees it: discovery passes no workspace, a run passes its own. */
type FakeEnsure = (agent: AgentName, signal?: AbortSignal, workspace?: string) => Promise<void>;

function fakeEnvironment(input: {
  exec?: DaemonExecutionEnvironment["execStream"];
  ensure?: FakeEnsure;
} = {}): DaemonExecutionEnvironment {
  return {
    sandboxMode: "none",
    ensureAgentReady: input.ensure ?? (async () => undefined),
    execStream: input.exec ?? (async (_cmd, _args, options): Promise<StreamExecResult> => {
      // Mirror collectExecution: raw chunks go through the stdout renderer
      // (which is what surfaces run.output events), the rendered text to the sink.
      const rendered = options?.stdoutRenderer?.("done\n") ?? "done\n";
      options?.sink?.(rendered);
      return { exit_code: 0, stdout: "done\n", stderr: "" };
    }),
    // Resolves through `this` so a test that overrides ensureAgentReady or
    // execStream after spreading this fake still sees its run use them.
    async acquireWorkspace(this: DaemonExecutionEnvironment, workspace: string) {
      const ensure = this.ensureAgentReady as FakeEnsure;
      return {
        ensureAgentReady: (agent, signal) => ensure(agent, signal, workspace),
        execStream: (cmd, args, options) => this.execStream(cmd, args, options),
        release: () => undefined,
      };
    },
    close: async () => undefined,
  };
}

function captureEnv(keys: string[]): Map<string, string | undefined> {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

function restoreCapturedEnv(previous: Map<string, string | undefined>): void {
  for (const [key, value] of previous) restoreEnv(key, value);
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function runCommand(id = "cmd_1"): DaemonNodeRunCommand {
  return {
    id,
    type: "run.start",
    sessionId: "ses_1",
    runId: "run_1",
    taskGoal: "do work",
    agent: "codex",
    assignmentId: "assignment_1",
    phase: "execution",
    delivery: {
      type: "assignment-attempt",
      attemptId: "run_1",
      collaborationId: "col_1",
      roundId: "round_1",
      assignmentId: "assignment_1",
      workItemId: "assignment_1",
    },
    workspacePath: process.cwd(),
    workspaceLayout: "thread",
  };
}

/** Metadata sweeps also use execStream. Keep only real turns in run fixtures. */
function isInventoryProbe(args: string[] | undefined): boolean {
  return args?.some(arg => arg.includes("printf 'SKILL") || arg.includes("emit()") || arg.includes("subscription usage probe")) ?? false;
}

test("update pause accounts for an in-flight poll before acknowledging and stops further polls", { timeout: 10_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'relay-update-admission-'));
  const stop = new AbortController();
  let pause: ReturnType<typeof requestUpdatePause> | undefined;
  let polls = 0;
  let runs = 0;
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  let allowExecution!: () => void;
  const preparation = new Promise<void>(resolve => { allowExecution = resolve; });
  let beganExecution!: () => void;
  const started = new Promise<void>(resolve => { beganExecution = resolve; });
  const command = runCommand('update-race');
  const daemon = runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'update-race', userId: 'alice', token: 'fixture',
    workspacePath: process.cwd(), stateDir, signal: stop.signal, logger: testLogger(),
    pollIntervalMs: 1, shutdownGraceMs: 50,
    environment: fakeEnvironment({ ensure: async (_agent, _signal, workspace) => {
      if (workspace) await preparation;
    }, exec: async (_cmd, args) => {
      if (!isInventoryProbe(args)) { runs++; beganExecution(); await running; }
      return { exit_code: 0, stdout: '', stderr: '' };
    } }),
    fetchFn: async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/commands')) {
        polls++;
        if (polls === 1) {
          pause = requestUpdatePause(stateDir);
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      return jsonResponse({ ok: true });
    },
  });
  try {
    const deadline = Date.now() + 5000;
    while (!pause?.acknowledged() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(pause?.acknowledged(), true);
    // The acknowledgement proves admission is journaled even while runtime
    // preparation is pending. It does not promise the process already started.
    assert.equal(runs, 0);
    assert.equal(new ExecutionJournal(join(stateDir, 'executions')).pending().length, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(polls, 1);
    allowExecution();
    await started;
    assert.equal(runs, 1);
    pause!.release();
    while (polls === 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(polls > 1);
  } finally {
    pause?.release();
    allowExecution();
    finish();
    stop.abort();
    await daemon;
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the replacement daemon acknowledges its update only after the backend accepts registration", { timeout: 10_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "relay-update-registration-"));
  const startup = requestUpdateStartup(stateDir);
  const stop = new AbortController();
  const registrationSent = Promise.withResolvers<void>();
  const acceptRegistration = Promise.withResolvers<void>();
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "update-registration", userId: "alice", token: "fixture",
    workspacePath: process.cwd(), stateDir, signal: stop.signal, logger: testLogger(), updateAttempt: startup.attempt,
    environment: fakeEnvironment(), preflight: false,
    fetchFn: async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/daemon-node-registrations")) {
        registrationSent.resolve();
        await acceptRegistration.promise;
      }
      return jsonResponse({ commands: [] });
    },
  });
  try {
    await registrationSent.promise;
    await assert.rejects(startup.wait(AbortSignal.timeout(25)), { name: "AbortError" });
    acceptRegistration.resolve();
    await startup.wait(AbortSignal.timeout(5000));
  } finally {
    acceptRegistration.resolve();
    stop.abort();
    await daemon;
    startup.release();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("relay daemon recognizes an npm-style symlink as its CLI entrypoint", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-daemon-cli-"));
  try {
    const cliPath = new URL("../src/cli.js", import.meta.url);
    const binPath = join(root, "relay-daemon");
    symlinkSync(cliPath, binPath);
    assert.equal(isMainModule(cliPath.href, binPath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relay daemon defaults to BoxLite sandbox mode unless none is explicit", () => {
  assert.equal(resolveSandboxMode(undefined), "boxlite");
  assert.equal(resolveSandboxMode(""), "boxlite");
  assert.equal(resolveSandboxMode("none"), "none");
});

test("BoxLite home is isolated from the global default and stable per workspace", () => {
  const workspace = "/tmp/relay workspace";

  const resolved = resolveBoxliteHome(workspace, undefined);

  assert.match(resolved, /\/\.relay\/boxlite\/[a-f0-9]{12}$/);
  assert.notEqual(resolved, `${process.env.HOME}/.boxlite`);
  assert.equal(resolveBoxliteHome(workspace, resolved), resolved);
});

test("BoxLite home leaves room for runtime sockets in managed workspaces", () => {
  const workspace = join(
    process.cwd(),
    ".relay",
    "user-workspaces",
    "5dadd571-0557-4288-8378-90af89b20c6e",
  );

  const resolved = resolveBoxliteHome(workspace, undefined);
  const otherWorkspace = resolveBoxliteHome(
    join(process.cwd(), ".relay", "user-workspaces", "b10e0f0d-70d6-4b61-8249-bf9582d45480"),
    undefined,
  );
  const readySocket = join(resolved, "boxes", "Te1OnCQiUQlF", "sockets", "ready.sock");

  assert.notEqual(resolved, otherWorkspace);
  assert.ok(
    Buffer.byteLength(readySocket) < 104,
    `BoxLite ready socket exceeds the macOS Unix socket path limit: ${readySocket}`,
  );
});

// A BoxLite home admits one runtime at a time, and several daemons on one host
// routinely share a workspace. Keying the home on the workspace alone pointed
// them all at one directory, and every run on the daemon that started second
// failed with "Another BoxliteRuntime is already using directory".
test("BoxLite home is private to a daemon, so two nodes sharing a workspace do not collide", () => {
  const workspace = join(process.cwd(), ".relay", "user-workspaces", "shared");

  const first = resolveBoxliteHome(workspace, undefined, "fe1d7172-a306-4910-8c3d-6999f98fbe38");
  const second = resolveBoxliteHome(workspace, undefined, "010b02ae-1b5f-4368-91d8-55954c74ff00");

  assert.notEqual(first, second);
  // Stable across restarts, so the daemon keeps its image cache.
  assert.equal(
    resolveBoxliteHome(workspace, undefined, "fe1d7172-a306-4910-8c3d-6999f98fbe38"),
    first,
  );
  // The id joins the digest instead of the path: a uuid spent on a path
  // segment would overrun the 104-byte macOS Unix socket limit.
  assert.match(first, /\/\.relay\/boxlite\/[a-f0-9]{12}$/);
  const readySocket = join(first, "boxes", "Te1OnCQiUQlF", "sockets", "ready.sock");
  assert.ok(
    Buffer.byteLength(readySocket) < 104,
    `BoxLite ready socket exceeds the macOS Unix socket path limit: ${readySocket}`,
  );
});

test("BoxLite home locks allow different homes at the same time", async (t: TestContext) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const root = mkdtempSync(joinPath(tmpdir(), "relay-boxlite-locks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const first = acquireBoxliteHomeLock(joinPath(root, "one"));
  const second = acquireBoxliteHomeLock(joinPath(root, "two"));
  t.after(() => first.release());
  t.after(() => second.release());

  assert.notEqual(first.lockDir, second.lockDir);
});

test("BoxLite home lock rejects another live owner of the same home", async (t: TestContext) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const root = mkdtempSync(joinPath(tmpdir(), "relay-boxlite-lock-busy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const lock = acquireBoxliteHomeLock(root);
  t.after(() => lock.release());

  assert.throws(
    () => acquireBoxliteHomeLock(root),
    /Another Relay orchestrator is already running:[\s\S]+only one BoxLite runtime can use/,
  );
});

test("BoxLite home lock reclaims stale owners", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const root = mkdtempSync(joinPath(tmpdir(), "relay-boxlite-lock-stale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const lockDir = joinPath(root, ".relay-boxlite.lock");
  mkdirSync(lockDir);
  writeFileSync(joinPath(lockDir, "owner.json"), JSON.stringify({
    pid: -1,
    token: "stale",
    command: "stale relay-daemon",
  }));

  const lock = acquireBoxliteHomeLock(root);
  t.after(() => lock.release());

  assert.equal(lock.lockDir, lockDir);
});

test("BoxLite runtime shutdown releases native state before closing", async () => {
  const calls: string[] = [];
  await shutdownBoxliteRuntime({
    async shutdown() {
      calls.push("shutdown");
    },
    close() {
      calls.push("close");
    },
  });

  assert.deepEqual(calls, ["shutdown", "close"]);
});

test("BoxLite runtime still closes when graceful shutdown fails", async () => {
  const calls: string[] = [];
  await assert.rejects(
    shutdownBoxliteRuntime({
      async shutdown() {
        calls.push("shutdown");
        throw new Error("shutdown failed");
      },
      close() {
        calls.push("close");
      },
    }),
    /shutdown failed/,
  );

  assert.deepEqual(calls, ["shutdown", "close"]);
});

test("BoxLite mode clears local agent process flags", async () => {
  const previousRunAs = process.env.RELAY_RUN_AS_CURRENT_USER;
  const previousAgentHome = process.env.RELAY_AGENT_HOME;
  const stop = new AbortController();
  stop.abort();
  process.env.RELAY_RUN_AS_CURRENT_USER = "1";
  process.env.RELAY_AGENT_HOME = "/tmp/relay-host-home";
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_boxlite_env",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment(),
    });

    assert.equal(process.env.RELAY_RUN_AS_CURRENT_USER, undefined);
    assert.equal(process.env.RELAY_AGENT_HOME, undefined);
  } finally {
    restoreEnv("RELAY_RUN_AS_CURRENT_USER", previousRunAs);
    restoreEnv("RELAY_AGENT_HOME", previousAgentHome);
  }
});

test("local node mode detects agents from the user host home by default", async () => {
  const previous = captureEnv(["RELAY_AGENT_HOME", "RELAY_RUN_AS_CURRENT_USER"]);
  const stop = new AbortController();
  stop.abort();
  delete process.env.RELAY_AGENT_HOME;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_local_env",
      userId: "alice",
      workspacePath: process.cwd(),
      sandbox: "none",
      token: "node_token",
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment(),
    });

    assert.equal(process.env.RELAY_RUN_AS_CURRENT_USER, "1");
    assert.equal(process.env.RELAY_AGENT_HOME, homedir());
  } finally {
    restoreCapturedEnv(previous);
  }
});

test("local process execution strips daemon tokens from agent subprocess env", async () => {
  const previous = captureEnv([
    "DATABASE_URL",
    "RELAY_AGENT_HOME",
    "RELAY_AUTH_STORE",
    "RELAY_BACKEND_URL",
    "RELAY_DATABASE_URL",
    "RELAY_DAEMON_NODE_TOKEN",
    "RELAY_DAEMON_UI_TOKEN",
    "RELAY_ADMIN_TOKEN",
    "RELAY_TASK_SCHEDULER_ENABLED",
  ]);
  const agentHome = "/tmp/relay-agent-home-test";
  process.env.DATABASE_URL = "postgres://user:secret@localhost/relay";
  process.env.RELAY_AGENT_HOME = agentHome;
  process.env.RELAY_AUTH_STORE = "database";
  process.env.RELAY_BACKEND_URL = "http://backend.test";
  process.env.RELAY_DATABASE_URL = "postgres://user:relay_secret@localhost/relay";
  process.env.RELAY_DAEMON_NODE_TOKEN = "node_secret";
  process.env.RELAY_DAEMON_UI_TOKEN = "ui_secret";
  process.env.RELAY_ADMIN_TOKEN = "admin_secret";
  process.env.RELAY_TASK_SCHEDULER_ENABLED = "1";
  try {
    const script = [
      "console.log(JSON.stringify({",
      "home: process.env.HOME,",
      "codexHome: process.env.CODEX_HOME,",
      "databaseUrl: process.env.DATABASE_URL || null,",
      "relayAuthStore: process.env.RELAY_AUTH_STORE || null,",
      "backendUrl: process.env.RELAY_BACKEND_URL || null,",
      "relayDatabaseUrl: process.env.RELAY_DATABASE_URL || null,",
      "nodeToken: process.env.RELAY_DAEMON_NODE_TOKEN || null,",
      "uiToken: process.env.RELAY_DAEMON_UI_TOKEN || null,",
      "adminToken: process.env.RELAY_ADMIN_TOKEN || null,",
      "taskSchedulerEnabled: process.env.RELAY_TASK_SCHEDULER_ENABLED || null",
      "}));",
    ].join("");
    const result = await localProcessExecStream(process.execPath, ["-e", script]);
    assert.equal(result.exit_code, 0, result.stderr || result.error_message);
    const env = JSON.parse(result.stdout) as Record<string, string | null>;
    assert.equal(env.home, agentHome);
    assert.equal(env.codexHome, process.env.CODEX_HOME || `${agentHome}/.codex`);
    assert.equal(env.databaseUrl, null);
    assert.equal(env.relayAuthStore, null);
    assert.equal(env.backendUrl, null);
    assert.equal(env.relayDatabaseUrl, null);
    assert.equal(env.nodeToken, null);
    assert.equal(env.uiToken, null);
    assert.equal(env.adminToken, null);
    assert.equal(env.taskSchedulerEnabled, null);
  } finally {
    restoreCapturedEnv(previous);
  }
});

test("local process execution preserves UTF-8 split across chunks", async () => {
  const stdout = "你好，Relay\n";
  const stderr = "错误输出\n";
  const script = `
    const stdout = Buffer.from(${JSON.stringify(stdout)});
    const stderr = Buffer.from(${JSON.stringify(stderr)});
    process.stdout.write(stdout.subarray(0, 1));
    setTimeout(() => process.stdout.write(stdout.subarray(1)), 10);
    process.stderr.write(stderr.subarray(0, 2));
    setTimeout(() => process.stderr.write(stderr.subarray(2)), 20);
  `;
  const rendered: string[] = [];

  const result = await localProcessExecStream(process.execPath, ["-e", script], {
    stdoutRenderer: (chunk) => `stdout:${chunk}`,
    stderrRenderer: (chunk) => `stderr:${chunk}`,
    sink: (text) => rendered.push(text),
  });

  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, stdout);
  assert.equal(result.stderr, stderr);
  assert.equal(result.stdout.includes("\uFFFD"), false);
  assert.equal(result.stderr.includes("\uFFFD"), false);
  assert.equal(rendered.some((chunk) => chunk.includes("\uFFFD")), false);
  assert.equal(rendered.includes(`stdout:${stdout}`), true);
  assert.equal(rendered.includes(`stderr:${stderr}`), true);
});

test("collectExecution preserves UTF-8 split across byte chunks", async () => {
  const stdout = "你好，BoxLite\n";
  const stderr = "错误输出\n";
  const stdoutBytes = Buffer.from(stdout);
  const stderrBytes = Buffer.from(stderr);
  const stdoutChunks: Array<Buffer | null> = [stdoutBytes.subarray(0, 1), stdoutBytes.subarray(1), null];
  const stderrChunks: Array<Buffer | null> = [stderrBytes.subarray(0, 2), stderrBytes.subarray(2), null];
  const rendered: string[] = [];
  const execution = {
    stdout: async () => ({
      next: async () => stdoutChunks.shift() ?? null,
    }),
    stderr: async () => ({
      next: async () => stderrChunks.shift() ?? null,
    }),
    wait: async () => ({ exitCode: 0 }),
  };

  const result = await collectExecution(
    execution,
    true,
    (chunk) => `stdout:${chunk}`,
    (chunk) => `stderr:${chunk}`,
    (text) => rendered.push(text),
  );

  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, stdout);
  assert.equal(result.stderr, stderr);
  assert.equal(rendered.includes(`stdout:${stdout}`), true);
  assert.equal(rendered.includes(`stderr:${stderr}`), true);
  assert.equal(rendered.some((chunk) => chunk.includes("\uFFFD")), false);
});

test("collectExecution feeds renderers without echoing to the daemon terminal", async (t) => {
  const stdoutChunks: Array<string | null> = ["agent jsonl\n", null];
  const stderrChunks: Array<string | null> = ["warning\n", null];
  const seen: string[] = [];
  const execution = {
    stdout: async () => ({ next: async () => stdoutChunks.shift() ?? null }),
    stderr: async () => ({ next: async () => stderrChunks.shift() ?? null }),
    wait: async () => ({ exitCode: 0 }),
  };
  const stdoutWrite = t.mock.method(process.stdout, "write", () => true);
  const stderrWrite = t.mock.method(process.stderr, "write", () => true);

  const result = await collectExecution(
    execution,
    false,
    (chunk) => { seen.push(`stdout:${chunk}`); return chunk; },
    (chunk) => { seen.push(`stderr:${chunk}`); return chunk; },
  );
  stdoutWrite.mock.restore();
  stderrWrite.mock.restore();

  assert.equal(result.stdout, "agent jsonl\n");
  assert.deepEqual(seen.sort(), ["stderr:warning\n", "stdout:agent jsonl\n"]);
  assert.equal(stdoutWrite.mock.callCount(), 0);
  assert.equal(stderrWrite.mock.callCount(), 0);
});

test("execution stream failures wait for termination before returning", async () => {
  let finish!: (value: { exitCode: number }) => void;
  const exited = new Promise<{ exitCode: number }>((resolve) => { finish = resolve; });
  let settled = false;
  let killed = false;
  const pending = collectExecution({
    stdin: async () => ({ close: async () => undefined }),
    stdout: async () => ({ next: async () => { throw new Error("stream failed"); } }),
    stderr: async () => ({ next: async () => null }),
    kill: async () => { killed = true; },
    wait: async () => exited,
  }).catch((error) => error).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const returnedEarly = settled;
  finish({ exitCode: 1 });
  const result = await pending;
  assert.equal(returnedEarly, false);
  assert.equal(killed, true);
  assert.match(result.message, /stream failed/);
});

test("execution capture retains a bounded transcript tail", async () => {
  const output = `${"a".repeat(400_000)}terminal-jsonl\n`;
  const chunks: Array<string | null> = [output, null];
  const execution = {
    stdin: async () => ({ close: async () => undefined }),
    stdout: async () => ({ next: async () => chunks.shift() ?? null }),
    stderr: async () => ({ next: async () => null }),
    wait: async () => ({ exitCode: 0 }),
  };

  const result = await collectExecution(execution);

  assert.ok(result.stdout.length <= 262_144);
  assert.match(result.stdout, /terminal-jsonl\n$/);
});

test("cancellation stops children even when the parent exits first", { skip: process.platform === "win32" }, async () => {
  const controller = new AbortController();
  let childPid = 0;
  const childScript = 'process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000)';
  const parentScript = `const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e",${JSON.stringify(childScript)}],{stdio:["ignore","ignore","ignore","ipc"]}); child.on("message",()=>process.stdout.write(String(child.pid)+"\\n")); setInterval(()=>{},1000);`;
  try {
    await localProcessExecStream(process.execPath, ["-e", parentScript], {
      signal: controller.signal,
      sink: (text) => {
        childPid = Number(text.trim());
        if (Number.isInteger(childPid) && childPid > 0) controller.abort("stop tree");
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Gone, or a zombie its new parent has not reaped yet.
    assert.equal(processRunning(childPid), false);
  } finally {
    if (childPid > 0) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* Already exited. */ }
    }
  }
});

test("local execution capture retains a bounded transcript tail", async () => {
  const result = await localProcessExecStream(process.execPath, [
    "-e",
    'process.stdout.write("a".repeat(400000) + "terminal-jsonl\\n")',
  ]);

  assert.equal(result.exit_code, 0);
  assert.ok(result.stdout.length <= 262_144);
  assert.match(result.stdout, /terminal-jsonl\n$/);
});

test("codex TOML inventory scopes keys to their own mcp_servers table", () => {
  const toml = [
    '[mcp_servers.docs]',
    'command = "docs-server"',
    '',
    '[mcp_servers.remote]',
    'url = "https://user:pw@mcp.example.com/sse?token=secret"',
    '',
    '[mcp_servers.literal]',
    "command = 'literal-server'",
    '',
    '[projects]',
    'command = "not-an-mcp-server"',
    'url = "https://not-an-mcp-server.example.com"',
  ].join("\n");

  const parsed = parseInventoryOutput(
    ["MCP", "codex", ".codex/config.toml", Buffer.from(toml).toString("base64")].join("\t"),
  );

  const servers = parsed.codex?.mcpServers ?? [];
  const byName = new Map(servers.map((server) => [server.name, server]));
  // `[projects]` keys stay out: leaving a table ends the current server.
  assert.deepEqual([...byName.keys()].sort(), ["docs", "literal", "remote"]);
  assert.equal(byName.get("docs")?.command, "docs-server");
  assert.equal(byName.get("literal")?.command, "literal-server");
  // Credentials and query strings are stripped before the server is reported.
  assert.equal(byName.get("remote")?.command, "https://mcp.example.com/sse");
});

test("local agent processes never inherit another provider's credentials", async () => {
  // A local node runs agents as daemon child processes, so anything left in the
  // daemon environment is inherited unless it is explicitly stripped.
  const providerEnv = {
    ANTHROPIC_API_KEY: "anthropic-secret",
    OPENAI_API_KEY: "openai-secret",
    CODEX_API_KEY: "codex-secret",
    PI_API_KEY: "pi-secret",
    KIMI_API_KEY: "kimi-secret",
    MOONSHOT_API_KEY: "moonshot-secret",
    CLAUDE_API_KEY: "claude-alias-secret",
    LLM_API_KEY: "llm-alias-secret",
    KIMI_MODEL_API_KEY: "kimi-model-secret",
  };
  const previous = captureEnv(Object.keys(providerEnv));
  Object.assign(process.env, providerEnv);
  try {
    const result = await localProcessExecStream(process.execPath, [
      "-e",
      `console.log(JSON.stringify(${JSON.stringify(Object.keys(providerEnv))}.map((k) => [k, process.env[k] ?? null])))`,
    ], { env: { ANTHROPIC_API_KEY: "anthropic-secret" } });

    assert.equal(result.exit_code, 0);
    assert.deepEqual(JSON.parse(result.stdout), [
      ["ANTHROPIC_API_KEY", "anthropic-secret"],
      ["OPENAI_API_KEY", null],
      ["CODEX_API_KEY", null],
      ["PI_API_KEY", null],
      ["KIMI_API_KEY", null],
      ["MOONSHOT_API_KEY", null],
      ["CLAUDE_API_KEY", null],
      ["LLM_API_KEY", null],
      ["KIMI_MODEL_API_KEY", null],
    ]);
  } finally {
    restoreCapturedEnv(previous);
  }
});

test("execution capture honors the documented transcript override", async () => {
  const previous = process.env.RELAY_AGENT_RESULT_LOG_LIMIT;
  process.env.RELAY_AGENT_RESULT_LOG_LIMIT = "600000";
  try {
    const result = await localProcessExecStream(process.execPath, [
      "-e",
      'process.stdout.write("a".repeat(400000) + "terminal-jsonl\\n")',
    ]);

    assert.equal(result.exit_code, 0);
    // Without the override this would have been clipped to 256 KiB upstream of
    // the completed-run log, making the documented knob a no-op.
    assert.equal(result.stdout.length, 400_000 + "terminal-jsonl\n".length);
  } finally {
    restoreEnv("RELAY_AGENT_RESULT_LOG_LIMIT", previous);
  }
});

test("relay daemon ignores duplicate run.start commands already active", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let execCount = 0;
  let commandBatchServed = false;
  const command = { ...runCommand(), reportExecutionStarted: true };
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        // The startup agent-inventory sweep also runs through execStream; only
        // count actual agent runs so the duplicate-suppression assertion holds.
        if (!isInventoryProbe(args)) {
          assert.equal(events.filter((event) => event.type === "run.executing").length, 1);
          execCount += 1;
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandBatchServed) {
          commandBatchServed = true;
          return jsonResponse({ commands: [command, command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (events.some((event) => event.type === "run.completed")) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(execCount, 1);
  assert.equal(events.filter((event) => event.type === "run.executing").length, 1);
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
});

for (const variant of ["drift", "matched", "queued-drift"] as const) {
test(`handoff workspace validation before receiver execution: ${variant}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-handoff-validation-"));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let prepared = 0;
  let executed = 0;
  let delivered = false;
  const command = Object.assign(runCommand(), {
    workspacePath: root,
    reportExecutionStarted: true,
    reportWorkspaceStatus: true,
    handoffValidation: {
      contract: { name: "relay.handoff.validation", version: 1 },
      assignmentId: "assignment_1",
      workspaceLayout: "thread",
      workspaceSubpath: null,
      artifacts: [{ artifactId: "artifact", path: "PROGRESS.md", sha256: createHash("sha256").update("accepted").digest("hex") }],
    },
  });
  mkdirSync(join(root, "ses_1"));
  writeFileSync(join(root, "ses_1", "PROGRESS.md"), variant === "drift" ? "changed after capture" : "accepted");
  let releaseWriter = () => {};
  let writer: Promise<void> | undefined;
  if (variant === "queued-drift") {
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const held = new Promise<void>((resolve) => { releaseWriter = resolve; });
    writer = new WorkspaceRunGate(root).run(join(root, "ses_1"), undefined, async () => {
      acquired();
      await held;
    });
    await ready;
  }
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
      workspacePath: root, token: "node_token", pollIntervalMs: 5, shutdownGraceMs: 50,
      logger: testLogger(), signal: stop.signal,
      environment: fakeEnvironment({
        ensure: async (_agent, _signal, workspace) => { if (workspace === join(root, "ses_1")) prepared += 1; },
        exec: async (_cmd, args) => {
          if (!isInventoryProbe(args)) executed += 1;
          return { exit_code: 0, stdout: "done", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          const commands = delivered ? [] : [command];
          delivered = true;
          return jsonResponse({ commands });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (variant === "queued-drift" && event.type === "run.workspace" && event.waiting) {
            assert.equal(prepared, 0);
            writeFileSync(join(root, "ses_1", "PROGRESS.md"), "changed by preceding writer");
            releaseWriter();
          }
          if (["run.completed", "run.failed"].includes(event.type)) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    const accepted = variant === "matched";
    assert.equal(prepared, accepted ? 1 : 0);
    assert.equal(executed, accepted ? 1 : 0);
    assert.equal(events.some((event) => event.type === "run.executing"), accepted);
    assert.equal(events.some((event) => event.type === "run.failed"), !accepted);
  } finally {
    releaseWriter();
    await writer;
    stop.abort();
    rmSync(root, { recursive: true, force: true });
  }
});
}

test("relay daemon reports native startup and structured Codex collaboration events", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const timings: unknown[] = [];
  let commandServed = false;
  const command = { ...runCommand("cmd_collaboration"), reportRuntimeStartup: true };
  const item = JSON.stringify({
    type: "item.completed",
    item: {
      type: "collab_agent_tool_call",
      id: "collab-1",
      tool: "spawn_agent",
      status: "completed",
      sender_thread_id: "root-thread",
      receiver_thread_ids: ["child-thread"],
      prompt: "Review the changes",
      agents_states: { "child-thread": { status: "running", message: null } },
    },
  });
  const stdout = `${JSON.stringify({ type: "turn.started" })}\n${item}\n`;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: { ...testLogger(), info: (message, fields) => {
      if (message === "runtime startup timing") timings.push(fields);
    } },
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        options?.onProcessStart?.();
        if (!isInventoryProbe(args)) options?.stdoutRenderer?.(stdout);
        return { exit_code: 0, stdout, stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.completed") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  const startupSequences = events.flatMap(event =>
    event.type === "run.output.batch" && event.runtimeStarted ? [event.entries[0]?.sequence] : []);
  assert.deepEqual([...new Set(startupSequences)], [0]);
  const collaboration = events.find((event) => event.type === "run.collaboration");
  assert.ok(collaboration && collaboration.type === "run.collaboration");
  assert.equal(collaboration.collaboration.tool, "spawnAgent");
  assert.deepEqual(collaboration.collaboration.receiverThreadIds, ["child-thread"]);
  assert.equal(timings.length, 1);
  assert.ok(timings[0] && typeof timings[0] === "object");
  for (const key of ["admissionMs", "workspaceMs", "readinessMs", "preparationMs",
    "launchToExecutorStartMs", "launchToRuntimeReadyMs", "launchToFirstStdoutMs"]) {
    const duration = (timings[0] as Record<string, unknown>)[key];
    assert.ok(typeof duration === "number" && duration >= 0, key);
  }
});

test("a native local Claude run asks a person through the daemon's permission broker", async () => {
  const previous = captureEnv(["RELAY_AGENT_HOME", "RELAY_RUN_AS_CURRENT_USER", "RELAY_AGENT_WORKSPACE", "RELAY_LOCAL_PERMISSION_POLICY"]);
  delete process.env.RELAY_LOCAL_PERMISSION_POLICY;
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const polls: string[] = [];
  let commandServed = false;
  let answer: unknown;
  const command = { ...runCommand("cmd_permission"), agent: "claude" as const, leaseId: "lease_permission" };
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_permission",
      userId: "alice",
      workspacePath: process.cwd(),
      sandbox: "none",
      token: "node_token",
      pollIntervalMs: 5,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args) => {
          const script = args?.[1] ?? "";
          const config = /--mcp-config '([^']*)'/.exec(script)?.[1];
          if (!isInventoryProbe(args) && config) {
            // Stand in for Claude's MCP server: ask the broker it was pointed at.
            const env = (JSON.parse(config) as { mcpServers: { relay: { env: Record<string, string> } } }).mcpServers.relay.env;
            answer = await askBroker({ kind: "command", toolName: "Bash", input: { command: "ls" }, toolUseId: "toolu_1" }, env);
          }
          return { exit_code: 0, stdout: "done\n", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const parsed = new URL(String(url));
        const path = parsed.pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!commandServed) {
            commandServed = true;
            return jsonResponse({ commands: [command] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.includes("/permission-requests/")) {
          polls.push(`${path}?${parsed.searchParams}`);
          return jsonResponse({ status: polls.length < 2 ? "pending" : "allow" });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" || event.type === "run.failed") stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
  } finally {
    restoreCapturedEnv(previous);
  }

  assert.deepEqual(answer, { behavior: "allow" });
  const requested = events.find((event) => event.type === "run.permission_requested");
  assert.ok(requested && requested.type === "run.permission_requested");
  assert.equal(requested.commandId, "cmd_permission");
  assert.equal(requested.leaseId, "lease_permission");
  assert.equal(requested.agent, "claude");
  assert.deepEqual({ ...requested.request, id: "" }, { id: "", toolName: "Bash", toolUseId: "toolu_1", input: "{\"command\":\"ls\"}" });
  assert.equal(polls[0], `/api/v1/daemon-nodes/sbx_permission/permission-requests/${requested.request.id}?sessionId=ses_1&waitSeconds=10`);
  assert.ok(events.some((event) => event.type === "run.completed"));
});

test("a native local run fails rather than run without asking when its permission broker cannot start", async () => {
  const previous = captureEnv(["RELAY_AGENT_HOME", "RELAY_RUN_AS_CURRENT_USER", "RELAY_AGENT_WORKSPACE", "RELAY_LOCAL_PERMISSION_POLICY", "TMPDIR"]);
  delete process.env.RELAY_LOCAL_PERMISSION_POLICY;
  const missingTempDir = join(tmpdir(), `relay-missing-${process.pid}-${Date.now()}`, "nested");
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const agentCommands: string[] = [];
  let commandServed = false;
  // Pi's headless command asks no one, so running it here would fail open.
  const command = { ...runCommand("cmd_no_broker"), agent: "pi" as const };
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_no_broker",
      userId: "alice",
      workspacePath: process.cwd(),
      sandbox: "none",
      token: "node_token",
      pollIntervalMs: 5,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        ensure: async (_agent, _signal, workspace) => {
          // Change it after workspace locking: the gate creates its temp
          // directory recursively and would otherwise repair this fixture.
          if (workspace) process.env.TMPDIR = missingTempDir;
        },
        exec: async (_cmd, args) => {
          if (!isInventoryProbe(args)) agentCommands.push(args?.[1] ?? "");
          return { exit_code: 0, stdout: "done\n", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!commandServed) {
            commandServed = true;
            return jsonResponse({ commands: [command] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" || event.type === "run.failed") stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
  } finally {
    restoreCapturedEnv(previous);
  }

  const failed = events.find((event) => event.type === "run.failed");
  assert.ok(failed && failed.type === "run.failed", `expected run.failed, saw ${events.map((event) => event.type).join(", ")}`);
  assert.match(failed.error, /could not start the permission prompt/);
  assert.ok(!events.some((event) => event.type === "run.completed"));
  assert.deepEqual(agentCommands.filter((script) => /\bpi\b/.test(script)), []);
});

test("relay daemon advertises active delivery leases while polling", async () => {
  const stop = new AbortController();
  const command = { ...runCommand("cmd_active_poll"), leaseId: "lease_1", leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  let commandServed = false;
  let activePollSeen = false;
  let commandLeaseSeconds = 0;
  let leaseMode = "";
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    commandPollWaitMs: 25_000,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        while (!activePollSeen) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandLeaseSeconds = Number(parsed.searchParams.get("leaseSeconds") ?? "0");
        leaseMode = parsed.searchParams.get("leaseMode") ?? "";
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        if (parsed.searchParams.get("activeCommandLease") === `${command.id}:${command.leaseId}`) activePollSeen = true;
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.completed") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(activePollSeen, true);
  assert.equal(leaseMode, "explicit");
  assert.equal(commandLeaseSeconds, 90);
});

test("relay daemon refreshes an active command lease from a duplicate dispatch", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const first = { ...runCommand("cmd_duplicate_lease"), leaseId: "lease_old", leaseExpiresAt: new Date(Date.now() + 1_000).toISOString(), attempt: 1 };
  const duplicate = { ...first, leaseId: "lease_new", leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), attempt: 2 };
  let pollCount = 0;
  let duplicateServed = false;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        while (!duplicateServed) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        pollCount += 1;
        if (pollCount === 1) return jsonResponse({ commands: [first] });
        if (pollCount === 2) {
          duplicateServed = true;
          return jsonResponse({ commands: [duplicate] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.completed") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  const completed = events.find((event) => event.type === "run.completed");
  assert.equal(completed?.leaseId, "lease_new");
});

test("startup runs two readiness probes at a time and polls before fetching runtime metadata", { timeout: 5_000 }, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  let active = 0;
  let peak = 0;
  let registrations = 0;
  let releaseMetadata!: () => void;
  const metadata = new Promise<void>(resolve => { releaseMetadata = resolve; });
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "startup", userId: "alice", token: "fixture",
    workspacePath: process.cwd(), preflight: false, pollIntervalMs: 5,
    logger: testLogger(), signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2_000)]),
    environment: fakeEnvironment({
      ensure: async () => {
        peak = Math.max(peak, ++active);
        await sleep(5);
        active--;
      },
      exec: async (_cmd, _args, options) => {
        await Promise.race([metadata, sleep(2_000, undefined, { signal: options?.signal })]);
        return { exit_code: 0, stdout: "", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/daemon-node-registrations")) {
        const payload = await jsonBody<DaemonNodeRegistration>(init);
        if (payload.status !== "stopped") {
          registrations++;
          assert.equal("runtimeMetadataPending" in payload, registrations === 1);
        }
      }
      if (path.endsWith("/commands")) {
        releaseMetadata();
        if (registrations >= 2) stop.abort();
      }
      return jsonResponse({ ok: true, commands: [] });
    },
  });
  assert.equal(peak, 2);
  assert.equal(registrations, 2);
});

test("startup metadata publication retries a single HTTP 401 without probing again", { timeout: 5_000 }, async () => {
  const stop = new AbortController();
  const registrations: boolean[] = [];
  const discoveryCounts: number[] = [];
  const usageReports: DaemonNodeRegistration["agentSubscriptionUsage"][] = [];
  let discoveries = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "startup-metadata-retry", userId: "alice", token: "fixture",
    workspacePath: process.cwd(), heartbeatIntervalMs: 60_000, preflight: false, pollIntervalMs: 5,
    logger: testLogger(), signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2_500)]),
    environment: fakeEnvironment({
      exec: async (_cmd, args) => {
        discoveries++;
        if (args?.some(arg => arg.includes("antigravity subscription usage probe"))) {
          return { exit_code: 0, stderr: "", stdout: JSON.stringify({ command: { data: { groups: [{
            name: "Gemini", buckets: [{ id: "gemini-5h", remaining_fraction: 0.75 }],
          }] } } }) };
        }
        return { exit_code: 0, stdout: "", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/daemon-node-registrations")) {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status !== "stopped") {
          registrations.push(body.runtimeMetadataPending === true);
          discoveryCounts.push(discoveries);
          usageReports.push(body.agentSubscriptionUsage);
          if (registrations.length === 2) return jsonResponse({}, 401);
        }
      }
      if (path.endsWith("/commands") && registrations.length === 3) stop.abort();
      return jsonResponse({ commands: [] });
    },
  });
  assert.deepEqual(registrations, [true, false, false]);
  assert.ok(discoveryCounts[1] > 0);
  assert.equal(discoveryCounts[1], discoveryCounts[2]);
  assert.deepEqual(usageReports[0], {});
  assert.equal(usageReports[1]?.antigravity?.windows[0]?.usedPercent, 25);
  assert.deepEqual(usageReports[2], usageReports[1]);
});

test("a run can preempt startup discovery on the only BoxLite guest", { timeout: 7_000 }, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-startup-guest-"));
  const stop = new AbortController();
  const guest = { close: async () => undefined } as ActiveOrchestratorSession;
  const pool = new GuestPool({
    capacity: 1,
    boxName: String,
    createManager: () => ({} as never),
    start: async () => guest,
  });
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  let polls = 0;
  let discoveryStarted = false;
  let discoveryInterrupted = false;
  let firstPollStartedAfterDiscovery = false;
  let served = false;
  let runFinished = false;
  let metadataPublished = false;
  const errors: unknown[] = [];
  const result = { exit_code: 0, stdout: "", stderr: "" };
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "startup-one-guest", userId: "alice", token: "fixture",
    workspacePath: workspace, stateDir: join(workspace, "daemon-state"),
    preflight: false, pollIntervalMs: 5, maxConcurrentRuns: 1,
    shutdownGraceMs: 50, shutdownRegistrationTimeoutMs: 50,
    logger: { ...testLogger(), error: (message, fields) => { errors.push({ message, fields }); } },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4_000)]),
    environment: {
      sandboxMode: "boxlite",
      ensureAgentReady: async (_agent, signal) => (await pool.acquireAny(workspace, signal)).release(),
      canProbeWithoutBooting: () => pool.hasBootedGuest(),
      async execStream(_cmd, _args, options) {
        discoveryStarted = true;
        const lease = await pool.acquireAny(workspace, options?.signal);
        try {
          if (!runFinished) await sleep(1_200, undefined, { signal: options?.signal });
          return result;
        } catch (error) {
          if (!runFinished && !stop.signal.aborted) discoveryInterrupted = true;
          throw error;
        } finally {
          lease.release();
        }
      },
      async acquireWorkspace(path, signal) {
        const lease = await pool.acquire(path, signal);
        return { ensureAgentReady: async () => undefined, execStream: async () => result, release: lease.release };
      },
      close: () => pool.close(),
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/daemon-node-registrations")) {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status !== "stopped" && !body.runtimeMetadataPending && runFinished) metadataPublished = true;
      }
      if (path.endsWith("/commands")) {
        if (++polls === 1) {
          firstPollStartedAfterDiscovery = discoveryStarted;
          return jsonResponse({ commands: [] });
        }
        if (metadataPublished) stop.abort();
        if (discoveryStarted && !served) {
          served = true;
          return jsonResponse({ commands: [{ ...runCommand("startup-guest-run"), workspacePath: workspace }] });
        }
      }
      if (path.endsWith("/events")) {
        const body = await jsonBody<DaemonNodeEvent>(init);
        if (body.type === "run.completed") runFinished = true;
      }
      return jsonResponse({ commands: [] });
    },
  });
  assert.equal(firstPollStartedAfterDiscovery, false);
  assert.equal(runFinished, true, JSON.stringify(errors));
  assert.equal(discoveryInterrupted, true);
  assert.equal(metadataPublished, true);
});

test("relay daemon advertises only agents with passing capability preflight", async () => {
  const stop = new AbortController();
  const registrations: DaemonNodeRegistration[] = [];
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    workspaceId: "repo:relay",
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      ensure: async (agent) => {
        if (agent === "opencode") throw new Error("OpenCode is not logged in.");
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registrations.push(await jsonBody<DaemonNodeRegistration>(init));
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(registrations[0].supportedAgents.includes("codex"), true);
  assert.equal(registrations[0].supportedAgents.includes("opencode"), false);
  assert.equal(registrations[0].clientVersion, RELAY_CLIENT_VERSION);
  assert.equal(registrations[0].sandboxMode, "boxlite");
  assert.equal(registrations[0].workspaceId, "repo:relay");
  assert.equal(registrations[0].agentHealth?.opencode?.status, "failed");
  assert.match(registrations[0].agentHealth?.opencode?.detail ?? "", /not logged in/);
});

test("relay daemon reports why each runtime is not ready", async () => {
  const stop = new AbortController();
  const registrations: DaemonNodeRegistration[] = [];
  const logs: string[] = [];
  const record = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    if (message.startsWith("agent ")) logs.push(`${level} ${String(fields?.agent)} ${message}`);
  };
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_statuses",
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: { info: record("info"), warn: record("warn"), error: record("error"), output: () => undefined },
    signal: stop.signal,
    environment: fakeEnvironment({
      ensure: async (agent) => {
        if (agent === "codex") throw new AgentNotInstalledError("Codex is not installed on this computer.");
        if (agent === "pi") throw new AgentUnresponsiveError("Pi is not responding.");
        if (agent === "opencode") throw new Error(`${"CLI warning\n".repeat(100)}Provider rejected the connection: subscription has expired.`);
        if (agent === "antigravity") throw new AgentNotInstalledError("Google Antigravity is not installed on this computer.");
        if (agent === "grok") throw new AgentNotInstalledError("Grok Build is not installed on this computer.");
        if (agent === "claude") throw new Error("Claude Code is not logged in.");
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registrations.push(await jsonBody<DaemonNodeRegistration>(init));
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  const [first] = registrations;
  assert.deepEqual(first.supportedAgents, []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(first.agentHealth ?? {}).map(([agent, health]) => [agent, health?.status])),
    { claude: "failed", pi: "unresponsive", codex: "unavailable", opencode: "failed", antigravity: "unavailable", grok: "unavailable" },
  );
  assert.deepEqual(
    Object.fromEntries((first.executorCapabilities ?? []).map((item) => [item.executorKind, item.status])),
    { claude: "failed", pi: "unresponsive", codex: "unavailable", opencode: "failed", antigravity: "unavailable", grok: "unavailable" },
  );
  assert.equal(first.agentHealth?.claude?.failureReason, "login_required");
  assert.equal(first.agentHealth?.opencode?.failureReason, "subscription_unavailable");
  assert.equal(first.agentHealth?.pi?.failureReason, undefined);
  assert.deepEqual(logs.sort(), [
    "info antigravity agent not installed",
    "info codex agent not installed",
    "info grok agent not installed",
    "warn claude agent capability failed",
    "warn opencode agent capability failed",
    "warn pi agent not responding",
  ]);
});

test("local node refreshes agent availability before heartbeat registration", async () => {
  const stop = new AbortController();
  const registrations: DaemonNodeRegistration[] = [];
  let codexChecks = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_local_refresh",
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      ensure: async (agent) => {
        if (agent === "codex" && codexChecks++ === 0) {
          throw new Error("Codex is not logged in.");
        }
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registrations.push(await jsonBody<DaemonNodeRegistration>(init));
        if (registrations.length === 3) stop.abort();
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(registrations[0].supportedAgents.includes("codex"), false);
  assert.equal(registrations[1].supportedAgents.includes("codex"), false);
  assert.equal(registrations[2].supportedAgents.includes("codex"), true);
});

test("capability refresh logs an agent only when its availability changes", async () => {
  const stop = new AbortController();
  const logs: Array<{ level: string; message: string; agent?: unknown }> = [];
  let registrations = 0;
  let claudeChecks = 0;
  const record = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    if (message.startsWith("agent ")) logs.push({ level, message, agent: fields?.agent });
  };
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_quiet_refresh",
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: { info: record("info"), warn: record("warn"), error: record("error"), output: () => undefined },
    signal: stop.signal,
    environment: fakeEnvironment({
      ensure: async (agent) => {
        if (agent === "codex") throw new AgentNotInstalledError("Codex is not installed on this computer.");
        if (agent === "opencode") throw new Error("OpenCode requires a valid native config.toml.");
        // Claude signs out on the third probe: a real change, so it is logged again.
        if (agent === "claude" && claudeChecks++ === 2) throw new Error("Claude Code is not logged in.");
      },
    }),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        if (++registrations === 4) stop.abort();
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      throw new Error(`unexpected URL ${url}`);
    },
  });

  const about = (agent: string) => logs.filter((entry) => entry.agent === agent).map(({ level, message }) => `${level} ${message}`);
  assert.deepEqual(about("pi"), ["info agent capability ready"]);
  assert.deepEqual(about("codex"), ["info agent not installed"]);
  assert.deepEqual(about("opencode"), ["warn agent capability failed"]);
  assert.deepEqual(about("claude"), ["info agent capability ready", "warn agent capability failed"]);
});

test("a busy BoxLite node with no booted guest never probes agents", async () => {
  const stop = new AbortController();
  const command = runCommand("cmd_active_refresh");
  let served = false;
  let polls = 0;
  let readinessChecks = 0;
  let checksWhenRunStarted = 0;
  let checksBeforeRelease = 0;
  let released = false;
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_active_refresh",
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    // With no guest up yet, probing would boot a VM beside the run's, so the
    // busy node skips the round.
    environment: {
      canProbeWithoutBooting: () => false,
      ...fakeEnvironment({
        ensure: async () => { readinessChecks += 1; },
        exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          checksWhenRunStarted = readinessChecks;
          await runGate;
          options?.stdoutRenderer?.("done\n");
          return { exit_code: 0, stdout: "done\n", stderr: "" };
        },
      }),
      sandboxMode: "boxlite",
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!served) {
          served = true;
          return jsonResponse({ commands: [command] });
        }
        polls += 1;
        // Wait until execution has entered the held-open run. Capability
        // refreshes before the command is fetched are valid; only probes after
        // this point would contend with the active local agent process.
        if (!released && polls >= 10 && checksWhenRunStarted > 0) {
          released = true;
          checksBeforeRelease = readinessChecks;
          releaseRun();
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.completed" || event.type === "run.failed") setTimeout(() => stop.abort(), 0);
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(checksBeforeRelease, checksWhenRunStarted);
});

for (const mode of ["none", "boxlite"] as const) test(`a busy ${mode === "none" ? "local" : "cloud (BoxLite)"} node re-checks the runtimes no run is using`, async () => {
  const stop = new AbortController();
  const command = runCommand("cmd_busy_refresh");
  const checks: AgentName[] = [];
  const busyRegistrations: DaemonNodeRegistration[] = [];
  let runStarted = false;
  let codexChecksWhenRunStarted = 0;
  let codexChecksBeforeRelease = -1;
  let served = false;
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
  const codexChecks = () => checks.filter((agent) => agent === "codex").length;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_busy_refresh",
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment({
        ensure: async (agent) => {
          checks.push(agent);
          // Claude logs out mid-run; the busy refresh must notice.
          if (agent === "claude" && runStarted) throw new Error("Claude Code is not logged in.");
        },
        exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          codexChecksWhenRunStarted = codexChecks();
          runStarted = true;
          await runGate;
          options?.stdoutRenderer?.("done\n");
          return { exit_code: 0, stdout: "done\n", stderr: "" };
        },
      }),
      sandboxMode: mode,
      // A BoxLite node probes inside the run's already-booted guest.
      ...(mode === "boxlite" ? { canProbeWithoutBooting: () => true } : {}),
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status === "busy" && runStarted) {
          busyRegistrations.push(body);
          if (codexChecksBeforeRelease < 0) {
            codexChecksBeforeRelease = codexChecks();
            releaseRun();
          }
        }
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        if (!served) {
          served = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.completed" || event.type === "run.failed") setTimeout(() => stop.abort(), 0);
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.ok(busyRegistrations.length > 0, "a busy node still re-registers its runtimes");
  // The running agent's own credentials are never touched mid-run.
  assert.equal(codexChecksBeforeRelease, codexChecksWhenRunStarted);
  const [busy] = busyRegistrations;
  assert.equal(busy.agentHealth?.claude?.status, "failed");
  assert.equal(busy.agentHealth?.codex?.status, "ready");
  assert.deepEqual(busy.supportedAgents.includes("claude"), false);
  assert.deepEqual(busy.supportedAgents.includes("codex"), true);
});

for (const mode of ["none", "boxlite"] as const) test(`an idle ${mode === "none" ? "local" : "cloud (BoxLite)"} node reports a runtime that stops and resumes`, async () => {
  const stop = new AbortController();
  const registrations: DaemonNodeRegistration[] = [];
  // Codex works, then its login lapses, then the owner logs back in.
  const codexStates = [true, false, true];
  let codexChecks = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: `sbx_stop_resume_${mode}`,
    userId: "alice",
    workspacePath: process.cwd(),
    sandbox: "none",
    token: "node_token",
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment({
        ensure: async (agent) => {
          if (agent !== "codex") return;
          const loggedIn = codexStates[Math.min(codexChecks++, codexStates.length - 1)];
          if (!loggedIn) throw new Error("Codex auth preflight failed. Not logged in.");
        },
      }),
      sandboxMode: mode,
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status !== "stopped") registrations.push(body);
        if (registrations.length === 4) stop.abort();
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.deepEqual(registrations.map((body) => body.agentHealth?.codex?.status), ["ready", "ready", "failed", "ready"]);
  assert.deepEqual(registrations.map((body) => body.supportedAgents.includes("codex")), [true, true, false, true]);
  assert.match(registrations[2]!.agentHealth?.codex?.detail ?? "", /Not logged in/);
});

test("daemon renews liveness while an idle command poll is in flight", async () => {
  const stop = new AbortController();
  let commandPolls = 0;
  let heartbeats = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_explicit_heartbeat",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    livenessHeartbeatIntervalMs: 2,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000 } });
      }
      if (path.endsWith("/heartbeat")) {
        assert.equal(init?.method, "POST");
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer node_token");
        const body = await jsonBody<{ activeCommandLeases: unknown[]; leaseSeconds: number }>(init);
        stop.abort();
        assert.equal(body.leaseSeconds, 90);
        assert.deepEqual(body.activeCommandLeases, []);
        heartbeats += 1;
        stop.abort();
        return jsonResponse({
          heartbeat: {
            intervalMs: 5_000,
            timeoutMs: 15_000,
            observedAt: new Date().toISOString(),
          },
        });
      }
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(commandPolls, 1);
  assert.equal(heartbeats, 1);
});

test("daemon skips the beat while a poll is open on a backend that renews liveness from polls", async () => {
  const stop = new AbortController();
  let heartbeatsDuringPoll = 0;
  let pollOpen = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_poll_renews",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    livenessHeartbeatIntervalMs: 2,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000, features: ["poll-liveness"] } });
      }
      if (path.endsWith("/heartbeat")) {
        if (pollOpen) heartbeatsDuringPoll += 1;
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000, features: ["poll-liveness"] } });
      }
      if (path.endsWith("/commands")) {
        pollOpen = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
        pollOpen = false;
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(heartbeatsDuringPoll, 0);
});

test("a failed beat does not stop the heartbeat; the next tick retries", async () => {
  const stop = new AbortController();
  const heartbeatStatuses: number[] = [];
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_beat_retry",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    livenessHeartbeatIntervalMs: 2,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000 } });
      }
      if (path.endsWith("/heartbeat")) {
        // A 400 used to end the heartbeat loop for the daemon's lifetime.
        const status = heartbeatStatuses.length === 0 ? 400 : heartbeatStatuses.length === 1 ? 503 : 200;
        heartbeatStatuses.push(status);
        if (status === 200) stop.abort();
        return jsonResponse(status === 200 ? { heartbeat: { intervalMs: 5_000, timeoutMs: 15_000 } } : { detail: "no" }, status);
      }
      if (path.endsWith("/commands")) {
        // Held open so only beats reach the backend; the fake ignores the abort.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.deepEqual(heartbeatStatuses, [400, 503, 200]);
});

test("shutdown drains with a heartbeat before aborting runs and stops with one instead of a registration", async () => {
  const stop = new AbortController();
  const heartbeatStates: Array<string | undefined> = [];
  const registrationStatuses: Array<string | undefined> = [];
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_drain",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    livenessHeartbeatIntervalMs: 60_000,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const body = await jsonBody<{ status?: string }>(init);
        registrationStatuses.push(body.status);
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000, features: ["poll-liveness", "state"] } });
      }
      if (path.endsWith("/heartbeat")) {
        const body = await jsonBody<{ state?: string }>(init);
        heartbeatStates.push(body.state);
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000, features: ["poll-liveness", "state"] } });
      }
      if (path.endsWith("/commands")) {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.deepEqual(heartbeatStates, ["draining", "stopped"]);
  assert.deepEqual(registrationStatuses, ["ready"]);
});

test("an older backend without heartbeat state still gets the stopped registration", async () => {
  const stop = new AbortController();
  const heartbeatStates: Array<string | undefined> = [];
  const registrationStatuses: Array<string | undefined> = [];
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_old_stop",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    livenessHeartbeatIntervalMs: 60_000,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const body = await jsonBody<{ status?: string }>(init);
        registrationStatuses.push(body.status);
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000 } });
      }
      if (path.endsWith("/heartbeat")) {
        const body = await jsonBody<{ state?: string }>(init);
        heartbeatStates.push(body.state);
        return jsonResponse({ heartbeat: { intervalMs: 5_000, timeoutMs: 15_000 } });
      }
      if (path.endsWith("/commands")) {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.deepEqual(heartbeatStates, []);
  assert.deepEqual(registrationStatuses, ["ready", "stopped"]);
});

test("heartbeat jitter stays within ten percent of the period", () => {
  assert.equal(jittered(6_000, () => 0), 5_400);
  assert.equal(jittered(6_000, () => 0.5), 6_000);
  assert.equal(jittered(6_000, () => 1), 6_600);
});

test("relay daemon doctor reports per-agent preflight failures", async () => {
  const report = await runRelayDaemonDoctor({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    logger: testLogger(),
    environment: fakeEnvironment({
      ensure: async (agent) => {
        if (agent === "codex") throw new Error("Codex auth missing.");
      },
    }),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-nodes/sbx_test/auth-check") return jsonResponse({ sandboxId: "sbx_test", authenticated: true });
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(report.ok, false);
  const codex = report.checks.find((check) => check.name === "agent:codex");
  assert.equal(codex?.ok, false);
  assert.match(codex?.detail ?? "", /auth missing/);
});

test("relay daemon retries terminal event posts across backend failures", async () => {
  const stop = new AbortController();
  let terminalAttempts = 0;
  const command = runCommand("cmd_retry");
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) return jsonResponse({ commands: terminalAttempts === 0 ? [command] : [] });
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.completed") {
          terminalAttempts += 1;
          if (terminalAttempts === 1) return jsonResponse({ error: "temporary" }, 500);
          stop.abort();
        }
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.ok(terminalAttempts >= 2, "a durable report is retried after a transient failure");
});

test("relay daemon completes a successful run whose output batch the backend rejected", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-output-post-failed-"));
  const stop = new AbortController();
  const command = {
    ...runCommand("cmd_output_post_failed"),
    workspacePath: root,
  };
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  let controlPath = "";
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: root,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (!isInventoryProbe(args)) {
          const cwd = options?.cwd ?? root;
          mkdirSync(join(cwd, ".relay"), { recursive: true });
          controlPath = join(cwd, ROUND_RESULT_RELATIVE_PATH);
          writeFileSync(controlPath, JSON.stringify({ status: "done", runId: command.runId }));
          writeFileSync(join(options?.cwd ?? root, "agent-loop-guide.md"), "# Agent Loop\n");
          options?.stdoutRenderer?.("  done\n\n");
        }
        return { exit_code: 0, stdout: "  done\n\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.output.batch") return jsonResponse({ error: "bad output event" }, 400);
        if (event.type === "run.failed" || event.type === "run.completed") setTimeout(() => stop.abort(), 0);
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not post terminal event")), 1000)),
  ]);

  // A 4xx on one output batch is a bad batch, not a failed agent: the run's
  // exit status and deliverables stand, and the gap is flagged instead.
  assert.equal(events.some((event) => event.type === "run.failed"), false);
  const completed = events.find((event) => event.type === "run.completed");
  if (!completed || completed.type !== "run.completed") throw new Error("missing run.completed event");
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.outputTruncated, true);
  assert.equal(completed.agentLog, "[Codex Exit 0]\nstdout:\n  done\n\n");
  assert.deepEqual(completed.generatedFiles?.map((file) => file.relativePath), ["agent-loop-guide.md"]);
  assert.equal(existsSync(controlPath), false);
});

test("Codex images saved outside the workspace are reported in Files for the producing run", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-codex-images-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const codexHome = join(root, "custom-codex-home");
  const runtimeSessionId = "11111111-1111-4111-8111-111111111111";
  const imageDir = join(codexHome, "generated_images", runtimeSessionId);
  const otherSession = join(codexHome, "generated_images", "22222222-2222-4222-8222-222222222222");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHnEAAAAASUVORK5CYII=", "base64");
  mkdirSync(workspace);
  mkdirSync(imageDir, { recursive: true });
  mkdirSync(otherSession, { recursive: true });
  const oldImage = join(imageDir, "old.png");
  writeFileSync(oldImage, png);
  utimesSync(oldImage, 1, 1);
  const environment = fakeEnvironment({
    exec: async (cmd, args, opts) => {
      if (args?.[0] === "-e") {
        const { stdout, stderr } = await promisify(execFile)(cmd, args, {
          cwd: opts?.cwd,
          env: { ...process.env, CODEX_HOME: codexHome },
        });
        return { exit_code: 0, stdout, stderr };
      }
      // The fake run writes immediately. Give its files an explicit mtime after
      // the run begins so filesystem clock granularity cannot make them old.
      const generatedAt = new Date(Date.now() + 1_000);
      for (const [name, contents] of [
        ["generated.png", png], ["kept.png", png], ["not-an-image.png", "private runtime data"],
      ] as const) {
        const path = join(imageDir, name);
        writeFileSync(path, contents);
        utimesSync(path, generatedAt, generatedAt);
      }
      writeFileSync(join(otherSession, "another-thread.png"), png);
      writeFileSync(join(imageDir, "diagnostics.txt"), "private runtime data");
      if (process.platform !== "win32") {
        symlinkSync(join(otherSession, "another-thread.png"), join(imageDir, "linked.png"));
      }
      const artifacts = join(opts?.cwd ?? workspace, "artifacts");
      writeFileSync(join(artifacts, "kept.png"), "agent-selected output");
      const stdout = JSON.stringify({ type: "thread.started", thread_id: runtimeSessionId }) + "\n";
      opts?.stdoutRenderer?.(stdout);
      return { exit_code: 0, stdout, stderr: "" };
    },
  });
  const command = { ...runCommand("cmd_image"), workspacePath: workspace };
  const completed = await executeCommand(
    "http://relay.test", "sbx_test", "node_token", command,
    async () => jsonResponse({ ok: true }), testLogger(), workspace,
    new ThreadWorkspaceManager(workspace, "none"), environment,
  );
  assert.equal(completed.type, "run.completed");
  if (completed.type !== "run.completed") throw new Error("missing run.completed");
  const files = new Map(completed.generatedFiles?.map((file) => [file.relativePath, file]));
  assert.deepEqual([...files.keys()].sort(), ["artifacts/generated.png", "artifacts/kept.png"]);
  assert.equal(files.get("artifacts/generated.png")?.contentType, "image/png");
  assert.equal(files.get("artifacts/generated.png")?.contentBase64, png.toString("base64"));
  assert.equal(files.get("artifacts/kept.png")?.contentBase64, Buffer.from("agent-selected output").toString("base64"));
});

test("Daemon sends a large Unicode prompt through private stdin and cleans it up", {
  skip: process.platform === "win32",
}, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-prompt-inputs-"));
  const previous = process.env;
  process.env = {
    ...previous, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_LOCAL_PERMISSION_POLICY: "trusted",
    RELAY_AGENT_HOME: workspace, PATH: `${workspace}:${previous.PATH}`,
  };
  t.after(() => {
    process.env = previous;
    rmSync(workspace, { recursive: true, force: true });
  });
  const instruction = "界".repeat(50_000);
  writeFileSync(join(workspace, "codex"), `#!/bin/sh
exec "${process.execPath}" -e 'const prompt = require("node:fs").readFileSync(0, "utf8"); if (!prompt.includes("界".repeat(50000))) process.exit(2); console.log("received entire prompt");' "$@"
`, { mode: 0o700 });
  const command = { ...runCommand("cmd_long_prompt"), workspacePath: workspace, taskGoal: instruction };
  const workspaces = new ThreadWorkspaceManager(workspace, "none");
  let inputPath: string | undefined;
  const environment = fakeEnvironment({ exec: async (cmd, args, options) => {
    inputPath = / < (\S+)$/.exec(args?.[1] ?? "")?.[1];
    assert.ok(inputPath?.endsWith("/prompt.txt"));
    assert.equal(inputPath!.startsWith(workspace + "/"), false);
    assert.equal(fs.statSync(inputPath!).mode & 0o777, 0o600);
    return localProcessExecStream(cmd, args, options);
  } });
  const result = await executeCommand(
    "http://relay.test", "sbx_test", "node_token", command,
    async () => jsonResponse({ ok: true }), testLogger(), workspace,
    workspaces, environment, undefined, false,
  );
  assert.ok(result.type === "run.completed");
  assert.equal(result.exitCode, 0, result.agentLog);
  assert.match(result.agentLog, /received entire prompt/);
  assert.ok(inputPath);
  assert.equal(existsSync(inputPath), false);
});

for (const corrupt of [false, true]) test(`Daemon delivers Task attachments only after verifying bytes (corrupt=${corrupt})`, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-task-inputs-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=", "base64");
  const source = Buffer.from("quantity\n73\n");
  const payloads = new Map([
    ["43d267e1-be64-4d71-9a4b-31ff74767ae5", { name: "diagram.png", mediaType: "image/png", data: image }],
    ["6e61e836-26d4-4ba4-9b38-2bbcac44bc01", { name: "source.csv", mediaType: "text/csv", data: source }],
  ] as const);
  const attachments: TaskAttachment[] = [...payloads].map(([id, file]) => ({
    id, filename: file.name, mediaType: file.mediaType, bytes: file.data.length,
    sha256: createHash("sha256").update(file.data).digest("hex"),
  }));
  const command = {
    ...runCommand("task-attachment-run"), workspacePath: workspace, leaseId: "lease_task",
    taskGoal: "Read source.csv and report the quantity.", taskAttachments: attachments,
  };
  const workspaces = new ThreadWorkspaceManager(workspace, "none");
  let launched = false;
  const runtime = fakeEnvironment({ exec: async (_cmd, args) => {
    const prompt = args?.join("\n") ?? "";
    if (!prompt.includes("[Task attachments]")) return { exit_code: 0, stdout: "", stderr: "" };
    launched = true;
    assert.match(prompt, /Read source\.csv and report the quantity\./);
    for (const file of payloads.values()) {
      const match = prompt.match(new RegExp(`"filename":"${file.name}","path":("(?:[^"\\\\]|\\\\.)*")`));
      assert.ok(match, file.name);
      const path = JSON.parse(match[1]!);
      assert.deepEqual(readFileSync(path), file.data);
    }
    return { exit_code: 0, stdout: "73\n", stderr: "" };
  } });
  const downloads: string[] = [];
  const execution = executeCommand(
    "http://relay.test", "sbx_test", "node_token", command,
    async (url, init) => {
      const request = new URL(String(url));
      if (!request.pathname.includes("/task-attachments/")) return jsonResponse({ ok: true });
      const id = request.pathname.split("/").at(-1);
      const file = [...payloads].find(([key]) => key === id)?.[1];
      assert.ok(id && file);
      downloads.push(id);
      assert.equal(request.searchParams.get("commandId"), command.id);
      assert.equal(request.searchParams.get("leaseId"), command.leaseId);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer node_token");
      return new Response(corrupt && file.name === "source.csv" ? Buffer.alloc(source.length) : file.data);
    },
    testLogger(), workspace, workspaces, runtime,
  );
  if (corrupt) {
    await assert.rejects(execution, /failed integrity verification/);
    assert.equal(launched, false);
  } else {
    const output = await execution;
    assert.equal(output.type, "run.completed");
    assert.equal(launched, true);
  }
  assert.deepEqual(downloads, attachments.map(({ id }) => id));
  assert.deepEqual(readdirSync(join(workspaces.ensure(command.sessionId).hostPath, ".relay", "task-inputs")), []);
});

test("Codex image import follows the managed skill view's link to the guest Codex home", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-guest-images-"));
  const environment = captureEnv(["RELAY_RUN_AS_CURRENT_USER", "RELAY_AGENT_HOME"]);
  t.after(() => {
    restoreCapturedEnv(environment);
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.RELAY_RUN_AS_CURRENT_USER;
  delete process.env.RELAY_AGENT_HOME;
  const workspacePath = join(root, "workspace");
  const codexSkillHome = join(root, "skill-view");
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const guestHome = join(root, "guest-home");
  const generated = join(guestHome, ".codex", "generated_images");
  // Simulate guest su with a temporary home and the Node running this test.
  const guestShell = [
    'node() { "$RELAY_TEST_NODE" "$@"; }',
    'su() { local command="${@: -1}"; (eval "${command//\\/home\\/agent/$RELAY_TEST_GUEST_HOME}"); }',
  ].join("\n");
  mkdirSync(workspacePath);
  mkdirSync(codexSkillHome);
  mkdirSync(join(generated, sessionId), { recursive: true });
  symlinkSync(generated, join(codexSkillHome, "generated_images"));
  const startedAt = Date.UTC(2026, 0, 1);
  const generatedAt = new Date(startedAt + 1_000);
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const image = join(generated, sessionId, "generated.gif");
  writeFileSync(image, gif);
  utimesSync(image, generatedAt, generatedAt);

  await importCodexGeneratedImages(async (cmd, args) => {
    const [flag, script] = args ?? [];
    assert.equal(cmd, "bash");
    assert.equal(flag, "-c");
    assert.ok(script);
    const { stdout, stderr } = await promisify(execFile)(cmd, ["-c", `${guestShell}\n${script}`], {
      env: { ...process.env, RELAY_TEST_GUEST_HOME: guestHome, RELAY_TEST_NODE: process.execPath },
    });
    return { exit_code: 0, stdout, stderr };
  }, {
    sandboxMode: "boxlite", workspacePath, codexSkillHome, sessionId,
    destination: "artifacts/occurrence", startedAt,
  });
  assert.deepEqual(readFileSync(join(workspacePath, "artifacts", "occurrence", "generated.gif")), gif);
});

for (const { batching, rejected } of [
  { batching: false, rejected: false },
  { batching: true, rejected: false },
  { batching: true, rejected: true },
]) test(`batch output completion handles its acknowledgement (batching=${batching}, rejected=${rejected})`, { timeout: 8000 }, async t => {
  const previousDrain = process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS;
  if (rejected) process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS = "7000";
  else delete process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS;
  t.after(() => restoreEnv('RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS', previousDrain));
  const root = mkdtempSync(join(tmpdir(), 'relay-cloud-drain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  const command = { ...runCommand('cloud-drain'), leaseId: 'cloud-lease', workspacePath: root };
  let served = false;
  let accepted = false;
  let denied = false;
  let drainDeadlineReached = false;
  let acceptedAtCompletion = false;
  let completed: Extract<DaemonNodeEvent, { type: 'run.completed' }> | undefined;
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'cloud-drain', userId: 'alice', token: 'node_token',
    workspacePath: root, stateDir: join(root, 'state'), logger: {
      ...testLogger(),
      warn: (message) => { if (message.includes("output delivery stalled")) drainDeadlineReached = true; },
    }, signal: stop.signal,
    pollIntervalMs: 5, shutdownGraceMs: 50,
    environment: { ...fakeEnvironment({ exec: async (_cmd, args, options) => {
      if (!isInventoryProbe(args)) options?.stdoutRenderer?.('cloud output\n');
      return { exit_code: 0, stdout: 'cloud output\n', stderr: '' };
    } }), sandboxMode: 'boxlite' },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse(batching ? {
        heartbeat: { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports', 'report-batches'] },
      } : {});
      if (path.endsWith('/commands')) { const commands = served ? [] : [command]; served = true; return jsonResponse({ commands }); }
      if (path.endsWith('/reports')) {
        const { reports } = await jsonBody<{ reports: Array<{ id: string; digest: string; body: string }> }>(init);
        if (rejected) {
          denied = reports.some(report => JSON.parse(report.body).type === 'run.output.batch');
          return jsonResponse({ receipts: reports.map(report => ({ id: report.id, digest: report.digest, status: 400 })) });
        }
        await new Promise(resolve => setTimeout(resolve, 600));
        if (reports.some(report => JSON.parse(report.body).type === 'run.output.batch')) accepted = true;
        return jsonResponse({ receipts: reports.map(report => ({ id: report.id, digest: report.digest, status: 200 })) });
      }
      if (path.endsWith('/events')) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === 'run.output.batch') {
          await new Promise(resolve => setTimeout(resolve, 600));
          accepted = true;
        }
        if (event.type === 'run.completed') {
          completed = event;
          acceptedAtCompletion = accepted;
          setTimeout(() => stop.abort(), 0);
        }
        const headers = new Headers(init?.headers);
        return new Response('{}', { headers: {
          'X-Relay-Report-Id': headers.get('X-Relay-Report-Id') ?? '',
          'X-Relay-Report-Digest': headers.get('X-Relay-Report-Digest') ?? '',
        } });
      }
      return jsonResponse({});
    },
  });
  assert.ok(completed, 'the successful agent must complete');
  if (rejected) {
    assert.equal(denied, true);
    assert.equal(drainDeadlineReached, false);
    assert.equal(completed.outputTruncated, true);
  } else {
    assert.equal(acceptedAtCompletion, true, 'completion must wait for backend acknowledgement');
    assert.equal(completed.outputTruncated, undefined, 'ordinary cloud latency must not mark output truncated');
  }
});

test("relay daemon completes a run whose output the backend keeps failing, and says so", { timeout: 10_000 }, async (t) => {
  // Incident 2026-10-23: the backend answered a run's first output batch with
  // 503 forever. The daemon retried silently and held the terminal event
  // behind it, so the thread read "Working…" for good.
  const previousDrain = process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS;
  process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS = "300";
  t.after(() => restoreEnv("RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS", previousDrain));
  const root = mkdtempSync(join(tmpdir(), "relay-output-stuck-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const retryLogged = Promise.withResolvers<void>();
  t.after(() => {
    stop.abort();
    retryLogged.resolve();
  });
  const command = { ...runCommand("cmd_output_stuck"), leaseId: "lease_stuck", workspacePath: root };
  const events: DaemonNodeEvent[] = [];
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  let commandServed = false;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_output_stuck",
    userId: "alice",
    workspacePath: root,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: {
      ...testLogger(),
      warn: (message: string, fields?: Record<string, unknown>) => {
        warnings.push({ message, fields });
        if (message === "event post failed; retrying" && fields?.eventType === "run.output.batch") retryLogged.resolve();
      },
    },
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (!isInventoryProbe(args)) {
          options?.stdoutRenderer?.("  working\n\n");
          // Start the drain deadline only after the live post has failed.
          await retryLogged.promise;
        }
        return { exit_code: 0, stdout: "  working\n\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.output.batch") return jsonResponse({ detail: "Event processing is temporarily unavailable." }, 503);
        if (event.type === "run.failed" || event.type === "run.completed") setTimeout(() => stop.abort(), 0);
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  // The agent's own outcome stands; the undelivered output stays in the
  // durable outbox for replay, and the run is flagged as gappy meanwhile.
  const completed = events.find((event) => event.type === "run.completed");
  assert.ok(completed?.type === "run.completed", `expected run.completed, got ${JSON.stringify(events.find(event => event.type === "run.failed"))}`);
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.outputTruncated, true);
  assert.equal(events.some((event) => event.type === "run.failed"), false);
  // Every failing attempt is not silent: the status and attempt count show.
  const retry = warnings.find((warning) => /event post failed; retrying/.test(warning.message));
  assert.ok(retry, `expected a retry warning, got ${JSON.stringify(warnings.map((warning) => warning.message))}`);
  assert.equal(retry.fields?.status, 503);
  assert.equal(retry.fields?.eventType, "run.output.batch");
  assert.equal(typeof retry.fields?.attempt, "number");
  assert.ok(warnings.some((warning) => /output delivery stalled/.test(warning.message)));
});

async function checkOutputBatching(t: TestContext, failFirstBatch: boolean): Promise<void> {
  const previousDrain = process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS;
  process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS = "5000";
  t.after(() => restoreEnv("RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS", previousDrain));
  const stop = new AbortController();
  const command = runCommand("cmd_output_backlog");
  const rawChunks = Array.from(
    { length: 300 },
    (_, index) => `${String(index).padStart(3, "0")}:${"x".repeat(32_760)}\n`,
  );
  let commandServed = false;
  let terminalType = "";
  let registration: DaemonNodeRegistration | undefined;
  let holdFirstBatch = failFirstBatch;
  const inFlight = new Set<number>();
  let concurrentDuplicate = false;
  t.after(() => stop.abort());
  const outputBatches: Array<{
    type: "run.output.batch";
    entries: Array<{ stream: "stdout" | "stderr"; text: string; sequence: number }>;
  }> = [];
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    sandbox: "none",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 1,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: AbortSignal.any([stop.signal, t.signal]),
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (!isInventoryProbe(args)) {
          for (let index = 0; index < rawChunks.length; index += 1) {
            const render = index % 2 === 0
              ? options?.stdoutRenderer
              : options?.stderrRenderer;
            render?.(rawChunks[index]);
          }
        }
        return { exit_code: 0, stdout: "done", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registration = await jsonBody<DaemonNodeRegistration>(init);
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent | typeof outputBatches[number]>(init);
        if (event.type === "run.output.batch") {
          outputBatches.push(event);
          const sequence = event.entries[0].sequence;
          if (inFlight.has(sequence)) concurrentDuplicate = true;
          if (holdFirstBatch) {
            holdFirstBatch = false;
            inFlight.add(sequence);
            // Allow replay ticks to run while the first send is in progress,
            // then return a transient failure so the retained batch is retried.
            await sleep(150);
            inFlight.delete(sequence);
            return jsonResponse({ detail: "Temporary outage." }, 503);
          }
        }
        if (event.type === "run.failed" || event.type === "run.completed") {
          terminalType = event.type;
          setTimeout(() => stop.abort(), 0);
        }
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(terminalType, "run.completed");
  assert.equal(registration?.protocolVersion, 2);
  // A report can have multiple attempts. Each must carry identical output.
  assert.equal(concurrentDuplicate, false, "live delivery and replay share a single in-flight attempt");
  const batchesBySequence = new Map<number, typeof outputBatches[number]>();
  for (const batch of outputBatches) {
    const sequence = batch.entries[0].sequence;
    const previous = batchesBySequence.get(sequence);
    if (previous) assert.deepEqual(batch.entries, previous.entries);
    else batchesBySequence.set(sequence, batch);
  }
  assert.ok(batchesBySequence.size < 64, `expected bounded output batches, received ${batchesBySequence.size}`);
  if (failFirstBatch) assert.ok(outputBatches.length > batchesBySequence.size, "expected the failed batch to be retried");
  // Verify the consumer's sequence-deduplicated stream.
  const entries = [...new Map(outputBatches.flatMap((event) => event.entries).map(entry => [entry.sequence, entry])).values()];
  assert.equal(entries.map((entry) => entry.text).join(""), rawChunks.join(""));
  assert.equal(
    entries.filter((entry) => entry.stream === "stdout").map((entry) => entry.text).join(""),
    rawChunks.filter((_, index) => index % 2 === 0).join(""),
  );
  assert.equal(
    entries.filter((entry) => entry.stream === "stderr").map((entry) => entry.text).join(""),
    rawChunks.filter((_, index) => index % 2 === 1).join(""),
  );
  assert.deepEqual(
    entries.map((entry) => entry.sequence),
    Array.from({ length: entries.length }, (_, index) => index),
  );
  assert.match(entries[0]?.text ?? "", /^000:/);
  assert.match(entries.at(-1)?.text ?? "", /^299:/);
}

for (const failFirstBatch of [false, true]) {
  test(`relay daemon batches large alternating output without losing order (${failFirstBatch ? "retry after failure" : "live delivery"})`, { timeout: 15_000 }, async (t) => {
    await checkOutputBatching(t, failFirstBatch);
  });
}

test("relay daemon defers delivery to durable replay when its memory budget fills", async () => {
  const previousLimit = process.env.RELAY_DAEMON_OUTPUT_BACKLOG_BYTES;
  process.env.RELAY_DAEMON_OUTPUT_BACKLOG_BYTES = "1024";
  const stop = new AbortController();
  const command = runCommand("cmd_output_budget");
  let served = false;
  let terminalType = "";
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_output_budget",
      sandbox: "none",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      pollIntervalMs: 1,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (!isInventoryProbe(args)) options?.stdoutRenderer?.("x".repeat(2048));
          return { exit_code: 0, stdout: "done", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!served) {
            served = true;
            return jsonResponse({ commands: [command] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.completed" || event.type === "run.failed") {
            terminalType = event.type;
            setTimeout(() => stop.abort(), 0);
          }
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
  } finally {
    restoreEnv("RELAY_DAEMON_OUTPUT_BACKLOG_BYTES", previousLimit);
  }

  assert.equal(terminalType, "run.completed");
});

test("RELAY_DAEMON_ECHO_AGENT_OUTPUT=0 keeps the agent response off the daemon terminal", async () => {
  const previous = process.env.RELAY_DAEMON_ECHO_AGENT_OUTPUT;
  process.env.RELAY_DAEMON_ECHO_AGENT_OUTPUT = "0";
  const stop = new AbortController();
  const command = runCommand("cmd_no_echo");
  let served = false;
  let terminalType = "";
  let runHadSink: boolean | undefined;
  const streamed = new Map<number, string>();
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_no_echo",
      sandbox: "none",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      pollIntervalMs: 1,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (!isInventoryProbe(args)) {
            runHadSink = typeof options?.sink === "function";
            // Mirror collectExecution: rendered text goes to the sink when one
            // is provided, otherwise to the daemon's own stdout.
            const rendered = options?.stdoutRenderer?.("agent response\n") ?? "agent response\n";
            options?.sink?.(rendered);
          }
          return { exit_code: 0, stdout: "agent response\n", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!served) {
            served = true;
            return jsonResponse({ commands: [command] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent & { entries?: Array<{ text: string; sequence: number }> }>(init);
          if (event.type === "run.output.batch") {
            for (const entry of event.entries ?? []) streamed.set(entry.sequence, entry.text);
          }
          if (event.type === "run.completed" || event.type === "run.failed") {
            terminalType = event.type;
            queueMicrotask(() => stop.abort());
          }
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
  } finally {
    restoreEnv("RELAY_DAEMON_ECHO_AGENT_OUTPUT", previous);
  }

  assert.equal(terminalType, "run.completed");
  assert.equal(runHadSink, true);
  // Swallowing the terminal echo must not starve the backend output stream.
  assert.equal([...streamed.values()].join(""), "agent response\n");
});

test("agent response echoes to the daemon terminal by default", async () => {
  const previous = process.env.RELAY_DAEMON_ECHO_AGENT_OUTPUT;
  delete process.env.RELAY_DAEMON_ECHO_AGENT_OUTPUT;
  const stop = new AbortController();
  const command = runCommand("cmd_echo_default");
  let served = false;
  let terminalType = "";
  let runHadSink: boolean | undefined;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_echo_default",
      sandbox: "none",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      pollIntervalMs: 1,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (!isInventoryProbe(args)) {
            runHadSink = typeof options?.sink === "function";
            options?.stdoutRenderer?.("agent response\n");
          }
          return { exit_code: 0, stdout: "agent response\n", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!served) {
            served = true;
            return jsonResponse({ commands: [command] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.completed" || event.type === "run.failed") {
            terminalType = event.type;
            queueMicrotask(() => stop.abort());
          }
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
  } finally {
    restoreEnv("RELAY_DAEMON_ECHO_AGENT_OUTPUT", previous);
  }

  assert.equal(terminalType, "run.completed");
  // No sink: the executor falls back to writing rendered output to stdout.
  assert.equal(runHadSink, false);
});

test("daemon logger flushes non-blocking node and run logs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-daemon-logger-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logDir = join(root, "private-daemon-state", "logs");
  const logger = createDaemonLogger({ workspacePath: root, sandboxId: "sbx_test", logDir });

  const consoleLines: string[] = [];
  t.mock.method(process.stdout, "write", (line: string) => { consoleLines.push(line); return true; });
  logger.warn("backend unavailable; retrying", { error: "Connection refused", runId: "run_test" });
  logger.output({ runId: "run_test", stream: "stdout", text: "hello", sequence: 0 });
  assert.equal(typeof logger.flush, "function");
  await logger.flush?.();

  assert.match(readFileSync(join(logDir, "sbx_test.log"), "utf8"), /OUTPUT.*hello/);
  assert.match(readFileSync(join(logDir, "run_test.log"), "utf8"), /OUTPUT.*hello/);
  assert.match(consoleLines.join(""), /WARN.*backend unavailable; retrying/);
  assert.match(consoleLines.join(""), /Connection refused/);
  assert.doesNotMatch(consoleLines.join(""), /hello/); // Agent renderer already echoes output.
  assert.equal(existsSync(join(root, ".relay")), false);
});

test("daemon logs render split agent JSON events as readable output", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-rendered-logs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logger = createDaemonLogger({ workspacePath: root, sandboxId: "computer", logDir: root });
  const event = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Readable answer" } }) + "\n";
  logger.output({ agent: "codex", runId: "run", stream: "stdout", text: event.slice(0, 30) });
  logger.output({ agent: "codex", runId: "run", stream: "stdout", text: event.slice(30) });
  await logger.close?.();
  const text = readFileSync(join(root, "run.log"), "utf8");
  assert.match(text, /Readable answer/);
  assert.doesNotMatch(text, /item.completed|agent_message|\x1b/);
});

test("relay daemon exits startup preflight after external stop", async () => {
  const stop = new AbortController();
  let closeCount = 0;
  let preflightAborted = false;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment(),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") {
        const signal = init?.signal as AbortSignal | undefined;
        setTimeout(() => stop.abort(), 0);
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            preflightAborted = true;
            reject(new Error("preflight aborted"));
          }, { once: true });
        });
      }
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 500)),
  ]);

  assert.equal(preflightAborted, true);
  assert.equal(closeCount, 1);
});

test("relay daemon skips startup probes when external stop is already requested", async () => {
  const stop = new AbortController();
  stop.abort();
  let closeCount = 0;
  let ensureCount = 0;
  let inventoryCount = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment({
        ensure: async () => {
          ensureCount += 1;
        },
        exec: async () => {
          inventoryCount += 1;
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      }),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url) => {
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(ensureCount, 0);
  assert.equal(inventoryCount, 0);
  assert.equal(closeCount, 1);
});

test("relay daemon exits backend reconnect after external stop during registration", async () => {
  const stop = new AbortController();
  let registerAttempts = 0;
  let closeCount = 0;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: {
      ...fakeEnvironment(),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-registrations") {
        registerAttempts += 1;
        stop.abort();
        return new Response("backend unavailable", { status: 503 });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 500)),
  ]);

  assert.ok(registerAttempts >= 1);
  assert.equal(closeCount, 1);
});

test("managed daemon retries transient enrollment failures before registration", async () => {
  const stop = new AbortController();
  let enrollmentAttempts = 0;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    enrollmentToken: "grant.secret",
    workspacePath: process.cwd(),
    pollIntervalMs: 1,
    shutdownGraceMs: 20,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-enrollments") {
        enrollmentAttempts += 1;
        if (enrollmentAttempts === 1) return new Response("backend unavailable", { status: 503 });
        return jsonResponse({
          sandboxId: "sbx_managed",
          token: "node_token",
          userId: "alice",
          sandboxMode: "boxlite",
          heartbeat: { intervalMs: 5, timeoutMs: 15 },
        }, 201);
      }
      if (path === "/api/v1/daemon-node-registrations") {
        if (JSON.parse(String(init?.body)).status === "stopped") return jsonResponse({ ok: true });
        return jsonResponse({ heartbeat: { intervalMs: 5, timeoutMs: 15 } });
      }
      if (path === "/api/v1/daemon-nodes/sbx_managed/commands") {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 4_000)),
  ]);

  assert.equal(enrollmentAttempts, 2);
});

test("relay daemon removes shutdown listeners after external stop", async () => {
  const stop = new AbortController();
  const beforeSigint = process.listenerCount("SIGINT");
  const beforeSigterm = process.listenerCount("SIGTERM");
  const beforeSighup = process.listenerCount("SIGHUP");
  let hupHandled = false;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        // Closing the daemon's terminal stops it like any other signal.
        hupHandled = process.listenerCount("SIGHUP") === beforeSighup + 1;
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(process.listenerCount("SIGINT"), beforeSigint);
  assert.equal(process.listenerCount("SIGTERM"), beforeSigterm);
  assert.equal(hupHandled, true);
  assert.equal(process.listenerCount("SIGHUP"), beforeSighup);
});

test("relay daemon exits polling sleep after external stop", async () => {
  const stop = new AbortController();
  let closeCount = 0;
  let commandPolls = 0;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 10_000,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment(),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 500)),
  ]);

  assert.equal(commandPolls, 1);
  assert.equal(closeCount, 1);
});

test("relay daemon immediately renews a completed long poll by default", async () => {
  const stop = new AbortController();
  let commandPolls = 0;
  const timeout = setTimeout(() => stop.abort(), 250);
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 20,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        if (commandPolls === 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (commandPolls === 2) stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  try {
    await daemon;
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(commandPolls, 2);
});

test("relay daemon retains the default delay after a rejected command poll", async () => {
  const stop = new AbortController();
  let commandPolls = 0;
  const timeout = setTimeout(() => stop.abort(), 100);
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        if (commandPolls === 2) stop.abort();
        return new Response("rejected", { status: 401 });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  try {
    await daemon;
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(commandPolls, 1);
});

test("relay daemon retains the default delay when long polling is disabled", async () => {
  const stop = new AbortController();
  let commandPolls = 0;
  const timeout = setTimeout(() => stop.abort(), 100);
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 0,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        if (commandPolls === 2) stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  try {
    await daemon;
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(commandPolls, 1);
});

test("relay daemon retains the default delay when an empty long poll returns early", async () => {
  const stop = new AbortController();
  let commandPolls = 0;
  const timeout = setTimeout(() => stop.abort(), 100);
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    commandPollWaitMs: 25_000,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    preflight: false,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        commandPolls += 1;
        if (commandPolls === 2) stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  try {
    await daemon;
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(commandPolls, 1);
});

test("relay daemon bounds stopped registration during shutdown", async () => {
  const stop = new AbortController();
  let closeCount = 0;
  let stoppedRegisterAborted = false;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    shutdownRegistrationTimeoutMs: 100,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment(),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const registration = await jsonBody<DaemonNodeRegistration>(init);
        if (registration.status !== "stopped") return jsonResponse({ ok: true });
        const signal = init?.signal as AbortSignal | undefined;
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            stoppedRegisterAborted = true;
            reject(new Error("stopped registration aborted"));
          }, { once: true });
        });
      }
      if (path.endsWith("/commands")) {
        stop.abort();
        return jsonResponse({ commands: [] });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 1_500)),
  ]);

  assert.equal(stoppedRegisterAborted, true);
  assert.equal(closeCount, 1);
});

test("relay daemon posts cancellation during shutdown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-cancel-checkpoint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let controlPath = "";
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  const command = { ...runCommand("cmd_shutdown"), workspacePath: root };
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: root,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 200,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const cwd = options?.cwd ?? root;
        mkdirSync(join(cwd, ".relay"), { recursive: true });
        controlPath = join(cwd, ROUND_RESULT_RELATIVE_PATH);
        writeFileSync(controlPath, JSON.stringify({ status: "done", runId: command.runId }));
        stop.abort();
        while (!options?.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return { exit_code: 143, stdout: "partial migration work", stderr: "", error_message: "cancelled" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(events.some((event) => event.type === "run.cancelled"), true);
  assert.match(JSON.stringify(events.find((event) => event.type === "run.cancelled")), /partial migration work/);
  assert.equal(existsSync(controlPath), false);
});

test("an explicit stop flushes logs even when runtime cleanup times out", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-cleanup-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const warnings: string[] = [];
  let stopped = false;
  let logsClosed = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "cleanup-timeout", workspaceId: "fixture", token: "fixture",
    workspacePath: root, stateDir: root, preflight: false, shutdownGraceMs: 40, signal: stop.signal,
    logger: { ...testLogger(), warn: message => warnings.push(message), close: async () => { logsClosed = true; } },
    environment: { ...fakeEnvironment(), close: async () => { throw new ExecutionDeadlineError("Guest pool shutdown timed out"); } },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/commands")) stop.abort();
      if (path.endsWith("/daemon-node-registrations")) stopped ||= (await jsonBody<DaemonNodeRegistration>(init)).status === "stopped";
      return jsonResponse({ commands: [] });
    },
  });
  assert.equal(stopped, true);
  assert.equal(logsClosed, true);
  assert.ok(warnings.some(message => /shutdown cleanup failed/.test(message)));
});

test("a short shutdown grace forces a supervised process to exit before reporting stopped", {
  skip: process.platform === "win32", timeout: 5_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-force-shutdown-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const command = { ...runCommand("force-shutdown"), workspacePath: root };
  const script = 'process.on("SIGTERM",()=>{}); process.stdout.write(String(process.pid)+"\\n"); setInterval(()=>{},1000);';
  let delivered = false;
  let pid = 0;
  let nativeRun: Promise<StreamExecResult> | undefined;
  let aliveWhenStopped: boolean | undefined;
  let cancellationReported = false;
  const watchdog = setTimeout(() => stop.abort(), 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "force-shutdown", workspaceId: "fixture", token: "fixture",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 40,
      signal: stop.signal, logger: testLogger(),
      // Use the real native process adapter with a fake workspace environment.
      environment: { ...fakeEnvironment(), sandboxMode: "boxlite", acquireWorkspace: async () => ({
        ensureAgentReady: async () => {}, release() {},
        execStream: (_cmd, _args, opts) => {
          let output = "";
          nativeRun = localProcessExecStream(process.execPath, ["-e", script], {
            signal: opts?.signal,
            stdoutRenderer: chunk => {
              output += chunk;
              if (output.includes("\n")) {
                pid = Number(output.trim());
                stop.abort();
              }
              return "";
            },
          });
          return nativeRun;
        },
      }) },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands") && !delivered) {
          delivered = true;
          return jsonResponse({ commands: [command] });
        }
        if (path.endsWith("/events")) cancellationReported ||= (await jsonBody<DaemonNodeEvent>(init)).type === "run.cancelled";
        if (path.endsWith("/daemon-node-registrations")) {
          const registration = await jsonBody<DaemonNodeRegistration>(init);
          if (registration.status === "stopped" && pid) aliveWhenStopped = processRunning(pid);
        }
        return jsonResponse({ commands: [] });
      },
    });
    assert.ok(pid > 0);
    assert.equal(aliveWhenStopped, false);
    assert.equal(cancellationReported, true);
  } finally {
    clearTimeout(watchdog);
    if (pid > 0 && processRunning(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
    }
    await nativeRun;
  }
});

test("relay daemon bounds cancellation event retry during shutdown", { timeout: 10_000 }, async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const executing = Promise.withResolvers<void>();
  let closeCount = 0;
  let commandServed = false;
  let cancellationAttempts = 0;
  const command = runCommand("cmd_cancel_retry");
  const daemon = runRelayDaemon({
    stateDir: mkdtempSync(join(testDaemonStateDir, "cancel-retry-")),
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 1_000,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          executing.resolve();
          while (!options?.signal?.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          return { exit_code: 143, stdout: "", stderr: "", error_message: "cancelled" };
        },
      }),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.cancelled") {
          cancellationAttempts += 1;
          return jsonResponse({ error: "temporary" }, 500);
        }
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  // Startup and command delivery can be slow on a busy runner. Only time shutdown.
  await Promise.race([daemon, executing.promise]);
  stop.abort();
  await withExecutionDeadline(daemon, 1_500, "Daemon shutdown");

  assert.ok(cancellationAttempts >= 1);
  assert.equal(closeCount, 1);
});

test("relay daemon reports a cancel for a run it never received as cancelled", async () => {
  // The run.start was leased into a poll response this daemon never read, so
  // the backend believes the run is executing here. Staying silent would leave
  // the stop unacknowledged forever and the run holding the node's slot.
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let cancelServed = false;
  let agentRuns = 0;
  const lost = runCommand("cmd_lost_start");
  const cancelCommand = {
    id: "cmd_lost_cancel",
    type: "run.cancel",
    leaseId: "lease_cancel",
    commandId: lost.id,
    sessionId: lost.sessionId,
    runId: lost.runId,
    agent: lost.agent,
    reason: "Thread deletion requested.",
  } satisfies DaemonNodeCommand;
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args) => {
        if (!isInventoryProbe(args)) agentRuns += 1;
        return { exit_code: 0, stdout: "", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        const commands = cancelServed ? [] : [cancelCommand];
        cancelServed = true;
        return jsonResponse({ commands });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.cancelled") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(agentRuns, 0);
  assert.deepEqual(events, [{
    type: "run.cancelled",
    commandId: lost.id,
    sessionId: lost.sessionId,
    runId: lost.runId,
    agent: lost.agent,
    reason: "Thread deletion requested.",
  }]);
});

test("Computer completes a browser report cleanup on its leased command", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "relay-web-cleanup-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const directory = join(stateDir, "terminal-events");
  const outbox = new TerminalOutbox(directory);
  const retained = { type: "run.cancelled", commandId: "retained", sessionId: "ses", runId: "run", agent: "codex" };
  await outbox.wrapFetch(async () => new Response("Rejected", { status: 409 }))("http://relay.test/events", {
    method: "POST", body: JSON.stringify(retained),
  });
  const stop = new AbortController();
  const wireResults: Record<string, unknown>[] = [];
  const requested = new Set<string>();
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "browser-cleanup", userId: "alice", token: "node_token",
    stateDir, workspacePath: process.cwd(), logger: testLogger(), environment: fakeEnvironment(),
    pollIntervalMs: 5, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path.endsWith("/daemon-node-registrations") || path.endsWith("/heartbeat")) return jsonResponse({});
      if (path.endsWith("/commands")) {
        const action = wireResults.length > 0 ? "discard" : "preview";
        if (requested.has(action)) return jsonResponse({ commands: [] });
        requested.add(action);
        return jsonResponse({ commands: [{
          id: action, type: "reports.cleanup", action, leaseId: `lease-${action}`,
          expiresAt: Date.now() + 5000, actorUserId: "alice",
          ...(action === "discard" ? { scope: "quarantined", revision: wireResults[0]?.revision } : {}),
        }] });
      }
      if (path.endsWith("/events")) {
        const result = await jsonBody<Record<string, unknown>>(init);
        if (result.type === "reports.cleanup-result") {
          wireResults.push(result);
          if (result.commandId === "discard") stop.abort();
          return jsonResponse({});
        }
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.deepEqual(wireResults.map(result => [result.commandId, result.leaseId, result.outcome, result.pending, result.quarantined]), [
    ["preview", "lease-preview", "ready", 1, 1],
    ["discard", "lease-discard", "discarded", 0, 0],
  ]);
  assert.equal(wireResults[1]?.discarded, 1);
  assert.equal(new TerminalOutbox(directory).status().pending, 0);
});

test('quarantined cancellation redelivery stays quiet while the daemon continues polling', async () => {
  const stop = new AbortController();
  const deadline = setTimeout(() => stop.abort(), 1500);
  const lost = runCommand('quarantined_start');
  const cancel: DaemonNodeCommand = {
    id: 'quarantined_cancel', type: 'run.cancel', commandId: lost.id,
    sessionId: lost.sessionId, runId: lost.runId, agent: lost.agent, reason: 'Thread deletion requested.',
  };
  let polls = 0;
  let sends = 0;
  const messages: string[] = [];
  const logger = testLogger();
  logger.error = message => { messages.push(message); };
  logger.info = message => { messages.push(message); };
  try {
    await runRelayDaemon({
      backendUrl: 'http://relay.test', sandboxId: 'sbx_test', userId: 'alice',
      workspacePath: process.cwd(), sandbox: 'none', token: 'node_token', pollIntervalMs: 5,
      shutdownGraceMs: 50, logger, signal: stop.signal, environment: fakeEnvironment(),
      fetchFn: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api' || path.endsWith('/daemon-node-registrations')) return jsonResponse({});
        if (path.endsWith('/commands')) {
          if (++polls === 6) stop.abort();
          return jsonResponse({ commands: [cancel] });
        }
        if (path.endsWith('/events')) { sends++; return jsonResponse({ detail: 'Invalid cancellation.' }, 400); }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    assert.equal(polls, 6);
    assert.equal(sends, 1);
    assert.equal(messages.filter(message => message === 'report quarantined; automatic retries paused').length, 1);
    assert.equal(messages.filter(message => message.includes('unacknowledged work will retry')).length, 0);
    assert.equal(messages.filter(message => message === 'cancel command received').length, 1);
  } finally { clearTimeout(deadline); }
});

for (const failure of ["stalled", "unavailable"] as const) {
  test(`relay daemon keeps polling while a cancellation report is ${failure}`, async () => {
    const stop = new AbortController();
    const deadline = setTimeout(() => stop.abort(), 5000);
    let polls = 0;
    let cancellationAttempts = 0;
    const lost = runCommand("cmd_lost_start");
    const cancelCommand: DaemonNodeCommand = {
      id: "cmd_lost_cancel", type: "run.cancel", commandId: lost.id,
      targetLeaseId: "lease_lost_start", sessionId: lost.sessionId,
      runId: lost.runId, agent: lost.agent, reason: "Thread deletion requested.",
    };
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
        workspacePath: process.cwd(), sandbox: "none", token: "node_token", pollIntervalMs: 5,
        shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
        environment: fakeEnvironment(),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api" || path.endsWith("/daemon-node-registrations")) return jsonResponse({});
          if (path.endsWith("/commands")) {
            polls += 1;
            // A slow poll must not turn legitimate background retries into
            // apparent duplicate senders.
            if (polls === 2) await new Promise(resolve => setTimeout(resolve, 120));
            if (polls >= 3) stop.abort();
            // Redelivery must not create another concurrent report sender.
            return jsonResponse({ commands: polls < 3 ? [cancelCommand] : [] });
          }
          if (path.endsWith("/events")) {
            const event = await jsonBody<DaemonNodeEvent>(init);
            if (event.type === "run.cancelled") {
              cancellationAttempts += 1;
              if (failure === "unavailable") {
                const response = jsonResponse({ error: "temporary" }, 503);
                // Isolate redelivery deduplication from legitimate retries by
                // both the report sender and durable outbox replay.
                response.headers.set("Retry-After", "60");
                return response;
              }
              return new Promise<Response>((_resolve, reject) => {
                const abort = () => reject(new Error("Request aborted"));
                if (init?.signal?.aborted) abort();
                else init?.signal?.addEventListener("abort", abort, { once: true });
              });
            }
          }
          return jsonResponse({});
        },
      });
    } finally {
      clearTimeout(deadline);
      stop.abort();
    }
    assert.equal(polls, 3, "failed cancellation delivery must not block command polls");
    assert.equal(cancellationAttempts, 1, "redelivery must share the pending report sender");
    const reports = readdirSync(join(testDaemonStateDir, "terminal-events"))
      .filter(name => name.endsWith(".json"))
      .map(name => JSON.parse(readFileSync(join(testDaemonStateDir, "terminal-events", name), "utf8")));
    assert.ok(reports.some(event => event.type === "run.cancelled"
      && event.commandId === lost.id && event.leaseId === "lease_lost_start"),
    "the cancellation must remain durable for replay after shutdown");
  });
}

for (const kind of ["workspace.list", "workspace.read", "workspace.link", "workspace.delete", "rejected-start"] as const) {
  test(`relay daemon keeps polling while ${kind} acknowledgement stalls`, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-command-delivery-"));
    const stop = new AbortController();
    const deadline = setTimeout(() => stop.abort(), 500);
    let polls = 0;
    let reports = 0;
    const command: DaemonNodeCommand = kind === "rejected-start"
      ? { ...runCommand("invalid-start"), workspaceLayout: "task", workspaceSubpath: "../escape" }
      : kind === "workspace.link"
        ? { id: "cmd", type: kind, leaseId: "lease", workspaceSubpath: "projects/p", hostPath: root, dryRun: true }
        : kind === "workspace.delete"
          ? { id: "cmd", type: kind, leaseId: "lease", sessionId: "p", workspaceLayout: "project", workspaceSubpath: "projects/p", path: "" }
          : { id: "cmd", type: kind, leaseId: "lease", path: "" };
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
        workspacePath: root, sandbox: "none", token: "node_token", pollIntervalMs: 5,
        shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
        environment: fakeEnvironment(),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/commands")) {
            polls += 1;
            if (polls > 1 && kind !== "rejected-start") {
              assert.ok(new URL(String(url)).searchParams.getAll("activeCommandLease").includes("cmd:lease"),
                "queued workspace work must renew its command lease");
            }
            if (polls === 3) stop.abort();
            return jsonResponse({ commands: polls < 3 ? [command] : [] });
          }
          if (path.endsWith("/events")) {
            reports += 1;
            return new Promise<Response>((_resolve, reject) => {
              const abort = () => reject(new Error("Request aborted"));
              if (init?.signal?.aborted) abort();
              else init?.signal?.addEventListener("abort", abort, { once: true });
            });
          }
          return jsonResponse({});
        },
      });
      assert.equal(polls, 3, "acknowledgement delivery must not block command polls");
      assert.equal(reports, 1, "redelivery must share pending command work");
    } finally {
      clearTimeout(deadline);
      stop.abort();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const sandbox of ["none", "boxlite"] as const) {
  test(`explicit runtime refresh keeps polling on ${sandbox}`, async () => {
    const stop = new AbortController();
    let release!: () => void;
    const probe = new Promise<void>(resolve => { release = resolve; });
    const deadline = setTimeout(() => { stop.abort(); release(); }, 500);
    let requested = false;
    let probing = false;
    let pollsDuringProbe = 0;
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
        workspacePath: process.cwd(), sandbox, token: "node_token", pollIntervalMs: 5,
        shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
        environment: {
          ...fakeEnvironment({ ensure: async () => {
            if (requested) { probing = true; await probe; }
          } }),
          canProbeWithoutBooting: () => sandbox === "none",
        },
        fetchFn: async (url) => {
          if (new URL(String(url)).pathname.endsWith("/commands")) {
            if (!requested) {
              requested = true;
              return jsonResponse({ commands: [{ id: "refresh", type: "runtime.refresh", leaseId: "lease" }] });
            }
            if (probing) {
              const request = new URL(String(url));
              assert.ok(request.searchParams.getAll("activeCommandLease").includes("refresh:lease"));
              if (sandbox === "boxlite") assert.equal(request.searchParams.get("admitRuns"), "false");
              if (++pollsDuringProbe >= 2) { release(); stop.abort(); }
            }
            return jsonResponse({ commands: [] });
          }
          return jsonResponse({});
        },
      });
      assert.equal(pollsDuringProbe, 2, "runtime probes must run beside command polling");
    } finally { clearTimeout(deadline); stop.abort(); release(); }
  });
}

test("relay daemon advertises five concurrent runs by default", async () => {
  const previous = captureEnv(["RELAY_DAEMON_MAX_CONCURRENT_RUNS"]);
  delete process.env.RELAY_DAEMON_MAX_CONCURRENT_RUNS;
  const stop = new AbortController();
  let registration: DaemonNodeRegistration | undefined;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_test",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      pollIntervalMs: 5,
      shutdownGraceMs: 50,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") {
          registration ??= await jsonBody<DaemonNodeRegistration>(init);
          stop.abort();
          return jsonResponse({ ok: true });
        }
        if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
        return jsonResponse({ ok: true });
      },
    });
  } finally {
    restoreCapturedEnv(previous);
  }

  assert.equal(registration?.maxConcurrentRuns, 5);
});

test("relay daemon retries normal run.cancel terminal event while running", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  let cancelServed = false;
  let cancellationAttempts = 0;
  const command = runCommand("cmd_user_cancel");
  const cancelCommand = {
    id: "cmd_user_cancel_request",
    type: "run.cancel",
    commandId: command.id,
    sessionId: command.sessionId,
    runId: command.runId,
    agent: command.agent,
    reason: "Cancelled from UI.",
  } satisfies DaemonNodeCommand;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 200,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        while (!options?.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return { exit_code: 130, stdout: "", stderr: "", error_message: "cancelled" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        if (!cancelServed) {
          cancelServed = true;
          return jsonResponse({ commands: [cancelCommand] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.cancelled") {
          cancellationAttempts += 1;
          if (cancellationAttempts === 1) return jsonResponse({ error: "temporary" }, 500);
          stop.abort();
        }
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 2_500)),
  ]);

  assert.ok(cancellationAttempts >= 2);
  const cancellations = events.flatMap((event) => event.type === "run.cancelled" ? [event.reason] : []);
  assert.ok(cancellations.length >= 2);
  assert.ok(cancellations.every(reason => reason === "Cancelled from UI."));
});

test("UI cancellation terminates a live local process tree before acknowledgement", { skip: process.platform === "win32", timeout: 25_000 }, async () => {
  const stop = new AbortController();
  const command = runCommand("cmd_live_ui_stop");
  let commandServed = false;
  let cancelServed = false;
  let parentPid = 0;
  let childPid = 0;
  let cancelled = false;
  let aliveAtAcknowledgement = true;
  // An unreaped zombie cannot execute, so it does not count as alive.
  const alive = (pid: number): boolean => processRunning(pid);
  const childScript = 'process.on("SIGTERM",()=>{}); process.send("ready"); setInterval(()=>{},1000)';
  const parentScript = `const {spawn}=require("node:child_process"); process.on("SIGTERM",()=>{}); const child=spawn(process.execPath,["-e",${JSON.stringify(childScript)}],{stdio:["ignore","ignore","ignore","ipc"]}); child.on("message",()=>process.stdout.write(JSON.stringify({parent:process.pid,child:child.pid})+"\\n")); setInterval(()=>{},1000);`;
  const timeout = setTimeout(() => stop.abort("test timed out"), 20_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", sandbox: "none",
      workspacePath: process.cwd(), token: "node_token", pollIntervalMs: 5,
      logger: testLogger(), signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          let output = "";
          return localProcessExecStream(process.execPath, ["-e", parentScript], {
            ...options,
            stdoutRenderer: (text) => {
              output += text;
              if (output.includes("\n")) {
                const pids = JSON.parse(output.trim());
                parentPid = pids.parent;
                childPid = pids.child;
              }
              return options?.stdoutRenderer?.(text) ?? text;
            },
          });
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!commandServed) {
            commandServed = true;
            return jsonResponse({ commands: [command] });
          }
          if (parentPid && childPid && !cancelServed) {
            cancelServed = true;
            assert.ok(alive(parentPid) && alive(childPid));
            return jsonResponse({ commands: [{
              id: "cmd_live_ui_cancel", type: "run.cancel", commandId: command.id,
              sessionId: command.sessionId, runId: command.runId, agent: command.agent,
              reason: "Cancelled from Relay Web UI.",
            }] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.cancelled") {
            cancelled = event.reason === "Cancelled from Relay Web UI.";
            aliveAtAcknowledgement = alive(parentPid) || alive(childPid);
            stop.abort();
          }
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    assert.equal(cancelServed, true, "cancel must arrive after the processes start");
    assert.equal(cancelled, true, "daemon must acknowledge the UI stop reason");
    assert.equal(aliveAtAcknowledgement, false, "both processes must exit before run.cancelled");
  } finally {
    clearTimeout(timeout);
    stop.abort();
    for (const pid of [parentPid, childPid]) {
      if (pid > 0 && alive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
      }
    }
  }
});

test("relay daemon rejects a second distinct run while busy", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  const first = runCommand("cmd_busy_1");
  const second = { ...runCommand("cmd_busy_2"), runId: "run_2", sessionId: "ses_2" } satisfies DaemonNodeCommand;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 100,
    // A single slot, so the second distinct run is the one refused.
    maxConcurrentRuns: 1,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        while (!events.some((event) => event.type === "run.failed" && event.commandId === "cmd_busy_2")) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [first, second] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.completed" && event.commandId === "cmd_busy_1") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.equal(events.some((event) => event.type === "run.failed" && event.commandId === "cmd_busy_2"), true);
  assert.equal(events.some((event) => event.type === "run.completed" && event.commandId === "cmd_busy_1"), true);
});

test("a refused report of a rejected start does not stop the daemon", async () => {
  // The backend answers 409 (or a stale-lease 401) about one event, not about
  // this daemon's credential. The first run must still complete and report.
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  let refusals = 0;
  const first = runCommand("cmd_refused_1");
  const second = { ...runCommand("cmd_refused_2"), runId: "run_2", sessionId: "ses_2" } satisfies DaemonNodeCommand;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 100,
    maxConcurrentRuns: 1,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        while (refusals === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [first, second] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.failed" && event.commandId === "cmd_refused_2") {
          refusals += 1;
          return jsonResponse({ detail: "command lease does not match" }, refusals === 1 ? 409 : 401);
        }
        events.push(event);
        if (event.type === "run.completed" && event.commandId === "cmd_refused_1") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon stopped on an event refusal")), 5_000)),
  ]);

  assert.equal(refusals, 1);
  assert.equal(events.some((event) => event.type === "run.completed" && event.commandId === "cmd_refused_1"), true);
});

test("relay daemon runs concurrent commands within capacity", async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const started = new Set<string>();
  let commandServed = false;
  const first = runCommand("cmd_1");
  const second = { ...runCommand("cmd_2"), runId: "run_2", sessionId: "ses_2" };
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 100,
    maxConcurrentRuns: 2,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const runId = started.size === 0 ? "run_1" : "run_2";
        started.add(runId);
        while (started.size < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.(`${runId} done\n`);
        return { exit_code: 0, stdout: `${runId} done\n`, stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [first, second] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (events.filter((item) => item.type === "run.completed").length === 2) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;

  assert.deepEqual(
    events.filter((event) => event.type === "run.completed").map((event) => event.commandId).sort(),
    ["cmd_1", "cmd_2"],
  );
  assert.equal(events.some((event) => event.type === "run.failed"), false);
});

for (const scenario of [
  { name: "multiple Logical Agents on Codex", runtimes: ["codex", "codex", "codex"], logicalIds: [0, 1, 2] },
  { name: "one Logical Agent on Codex", runtimes: ["codex", "codex", "codex"], logicalIds: [0, 0, 0] },
  { name: "two Codex and two Claude runs", runtimes: ["codex", "claude", "codex", "claude"], logicalIds: [0, 1, 0, 1] },
] as const) {
  test(`relay daemon isolates concurrent runs with ${scenario.name}`, { timeout: 10_000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "relay-agent-concurrency-"));
    const stop = new AbortController();
    const previous = captureEnv(["RELAY_LOCAL_PERMISSION_POLICY", "RELAY_DAEMON_MAX_CONCURRENT_RUNS"]);
    process.env.RELAY_LOCAL_PERMISSION_POLICY = "trusted";
    process.env.RELAY_DAEMON_MAX_CONCURRENT_RUNS = String(scenario.runtimes.length);
    t.after(() => {
      stop.abort();
      restoreCapturedEnv(previous);
      rmSync(root, { recursive: true, force: true });
    });
    const events: DaemonNodeEvent[] = [];
    const started = new Set<number>();
    let served = false;
    let cancelSent = false;
    let cancelled = false;
    const commands: DaemonNodeRunCommand[] = scenario.runtimes.map((agent, index) => ({
      ...runCommand(`cmd_parallel_${index}`),
      agent,
      sessionId: `ses_parallel_${index}`, runId: `run_parallel_${index}`,
      taskGoal: `parallel-marker-${index}`, workspacePath: root,
      workspaceLayout: "task", workspaceSubpath: `tasks/parallel-${index}`,
      logicalAgentId: `agent_${scenario.logicalIds[index]}`,
    }));
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
      workspacePath: root, stateDir: join(root, "daemon-state"), token: "node_token", pollIntervalMs: 5,
      shutdownGraceMs: 100, logger: testLogger(), signal: stop.signal,
      environment: fakeEnvironment({ exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const match = args?.[1]?.match(/parallel-marker-(\d)/);
        assert.ok(match, "execution must retain its task prompt");
        const index = Number(match[1]);
        assert.match(args?.[1] ?? "", commands[index].agent === "claude"
          ? /\bclaude\b.*\bstream-json\b/s : /\bcodex\b.*--json/s);
        assert.equal(options?.cwd, join(root, `tasks/parallel-${index}`));
        assert.equal(started.has(index), false, "redelivery must not spawn twice");
        started.add(index);
        const output = `output-for-${index}\n`;
        options?.sink?.(options?.stdoutRenderer?.(output) ?? output);
        while (index === 0 ? !options?.signal?.aborted : !cancelled) {
          if (stop.signal.aborted) throw new Error("daemon stopped before isolation was verified");
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        if (index !== 0) assert.equal(options?.signal?.aborted, false);
        return { exit_code: index === 0 ? 130 : 0, stdout: output, stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!served) { served = true; return jsonResponse({ commands: [...commands, commands[0]] }); }
          if (started.size === commands.length && !cancelSent) {
            cancelSent = true;
            return jsonResponse({ commands: [{
              id: "cancel_parallel_0", type: "run.cancel", commandId: commands[0].id,
              sessionId: commands[0].sessionId, runId: commands[0].runId, reason: "cancel only first",
            }] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.cancelled") cancelled = true;
          if (event.type === "run.failed" ||
              events.filter((item) => item.type === "run.completed").length === commands.length - 1) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    assert.deepEqual(events.filter((event) => event.type === "run.failed"), []);
    assert.equal(started.size, commands.length, "all executions overlap before cancellation");
    assert.deepEqual(events.flatMap((event) => event.type === "run.cancelled" ? [event.commandId] : []), [commands[0].id]);
    for (const [index, command] of commands.entries()) {
      const terminal = events.find((event) => (event.type === "run.completed" || event.type === "run.cancelled") && event.commandId === command.id);
      assert.ok(terminal && (terminal.type === "run.completed" || terminal.type === "run.cancelled"));
      assert.equal(terminal.sessionId, command.sessionId);
      assert.equal(terminal.runId, command.runId);
      assert.equal(terminal.agent, command.agent);
      assert.ok(terminal.agentLog?.includes(`output-for-${index}`));
      for (const other of commands.keys()) {
        if (other === index) continue;
        assert.equal(terminal.agentLog?.includes(`output-for-${other}`), false);
      }
    }
  });
}

test("relay daemon stops while retrying a busy-command rejection event", async () => {
  const stop = new AbortController();
  let closeCount = 0;
  let commandServed = false;
  let busyRejectAttempts = 0;
  const first = runCommand("cmd_busy_stop_1");
  const second = { ...runCommand("cmd_busy_stop_2"), runId: "run_2", sessionId: "ses_2" } satisfies DaemonNodeCommand;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    // A single slot, so the second distinct run is the one refused.
    maxConcurrentRuns: 1,
    logger: testLogger(),
    signal: stop.signal,
    environment: {
      ...fakeEnvironment({
        exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          while (!options?.signal?.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          return { exit_code: 143, stdout: "", stderr: "", error_message: "cancelled" };
        },
      }),
      close: async () => {
        closeCount += 1;
      },
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [first, second] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.failed" && event.commandId === "cmd_busy_stop_2") {
          busyRejectAttempts += 1;
          stop.abort();
          return jsonResponse({ error: "temporary" }, 500);
        }
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await Promise.race([
    daemon,
    new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop")), 500)),
  ]);

  assert.equal(busyRejectAttempts, 1);
  assert.equal(closeCount, 1);
});

test("relay daemon can register, poll, execute, and report through a local backend server", async (t) => {
  const stop = new AbortController();
  const command = runCommand("cmd_http");
  let commandServed = false;
  const events: DaemonNodeEvent[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/") {
      sendJson(res, 200, { name: "Relay backend" });
      return;
    }
    if (req.url === "/api/v1/daemon-node-registrations" && req.method === "POST") {
      sendJson(res, 200, { ok: true });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/daemon-nodes/sbx_http/commands" && req.method === "GET") {
      sendJson(res, 200, { commands: commandServed ? [] : [command] });
      commandServed = true;
      return;
    }
    if (req.url === "/api/v1/daemon-nodes/sbx_http/events" && req.method === "POST") {
      const event = JSON.parse(await readRequest(req)) as DaemonNodeEvent;
      events.push(event);
      if (event.type === "run.completed") stop.abort();
      sendJson(res, 202, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  if (!await listenOrSkip(server, t)) return;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP test server address.");
  const port = (address as AddressInfo).port;

  try {
    await runRelayDaemon({
      backendUrl: `http://127.0.0.1:${port}`,
      sandboxId: "sbx_http",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      pollIntervalMs: 5,
      shutdownGraceMs: 100,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment(),
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  assert.equal(events.some((event) => event.type === "run.output.batch"), true);
  assert.equal(events.some((event) => event.type === "run.completed"), true);
});

async function jsonBody<T>(init: RequestInit | undefined): Promise<T> {
  if (typeof init?.body !== "string") throw new Error("Expected JSON request body.");
  return JSON.parse(init.body) as T;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readRequest(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listenOrSkip(server: ReturnType<typeof createServer>, t: TestContext): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.skip(`local listen blocked by environment: ${error.code}`);
        resolve(false);
        return;
      }
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function inventoryLine(kind: "SKILL" | "MCP", agent: string, id: string, content: string): string {
  return [kind, agent, id, Buffer.from(content, "utf8").toString("base64")].join("\t");
}

test("parseInventoryOutput reads skill frontmatter and MCP servers per agent", () => {
  const skillMd = "---\nname: brainstorming\ndescription: Structured brainstorming.\n---\nbody";
  const mcpJson = JSON.stringify({
    mcpServers: {
      codegraph: { command: "codegraph", args: ["serve"] },
      remote: { url: "https://user:pass@example.com/sse?token=secret#fragment", type: "sse" },
    },
  });
  const stdout = [
    inventoryLine("SKILL", "claude", "superpowers/brainstorming/SKILL.md", skillMd),
    inventoryLine("SKILL", "claude", "frontend-design/SKILL.md", "---\nname: frontend-design\n---\n"),
    inventoryLine("MCP", "claude", ".claude.json", mcpJson),
    inventoryLine(
      "MCP",
      "codex",
      ".codex/config.toml",
      '[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "@upstash/context7-mcp"]\n\n[mcp_servers.remote]\nurl = "https://example.com/mcp?token=secret"\n',
    ),
    inventoryLine("SKILL", "bogus-agent", "x/SKILL.md", skillMd),
    "",
  ].join("\n");

  const inventory = parseInventoryOutput(stdout);
  const claude = inventory.claude;
  assert.ok(claude, "claude inventory present");
  assert.deepEqual(
    claude.skills.map((s) => ({ name: s.name, namespace: s.namespace, description: s.description })),
    [
      { name: "brainstorming", namespace: "superpowers", description: "Structured brainstorming." },
      { name: "frontend-design", namespace: undefined, description: undefined },
    ],
  );
  assert.deepEqual(
    claude.mcpServers.map((m) => ({ name: m.name, transport: m.transport })),
    [
      { name: "codegraph", transport: "stdio" },
      { name: "remote", transport: "sse" },
    ],
  );
  assert.equal(claude.mcpServers.find((server) => server.name === "remote")?.command, "https://example.com/sse");
  assert.deepEqual(
    inventory.codex?.mcpServers.map((server) => ({ name: server.name, transport: server.transport, command: server.command })),
    [
      { name: "context7", transport: "stdio", command: "npx" },
      { name: "remote", transport: "http", command: "https://example.com/mcp" },
    ],
  );
  assert.equal(inventory["bogus-agent" as "claude"], undefined);
});

test("BoxLite skills are provisioned for every supported CLI", () => {
  const boxSource = readFileSync(join(process.cwd(), "packages/relay-daemon/src/box.ts"), "utf8");
  for (const directory of [".claude/skills", ".codex/skills", ".pi/skills"]) {
    assert.match(boxSource, new RegExp(directory.replace(".", "\\.")));
  }
});

test("devbox pins every installed agent CLI to an exact version", () => {
  const source = readFileSync(join(process.cwd(), "dockerfile"), "utf8");
  for (const packageName of [
    "@anthropic-ai/claude-code",
    "@openai/codex",
    "@earendil-works/pi-coding-agent",
  ]) {
    assert.match(source, new RegExp(`${packageName.replace("/", "\\/")}@[0-9]+\\.[0-9]+\\.[0-9]+`));
  }
});

test("discoverAgentInventory returns empty on non-zero exit and never throws", async () => {
  const failing = async (): Promise<StreamExecResult> => ({ exit_code: 1, stdout: "ignored", stderr: "" });
  assert.deepEqual(await discoverAgentInventory(failing), {});
  const throwing = async (): Promise<StreamExecResult> => {
    throw new Error("exec exploded");
  };
  assert.deepEqual(await discoverAgentInventory(throwing), {});
});

test("discoverAgentInventory aborts a hung inventory probe at its deadline", async () => {
  let aborted = false;
  const hanging: DaemonExecutionEnvironment["execStream"] = async (_cmd, _args, options) =>
    await new Promise<StreamExecResult>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true });
    });

  // Keep the loop alive like a real child process while the unref'ed deadline runs.
  const [inventory] = await Promise.all([discoverAgentInventory(hanging, undefined, 5), sleep(10)]);
  assert.deepEqual(inventory, {});
  assert.equal(aborted, true);
});

test("backend reconnect delay uses capped equal jitter", () => {
  assert.equal(backendReconnectDelayMs(1, () => 0), 100);
  assert.equal(backendReconnectDelayMs(1, () => 1), 200);
  assert.equal(backendReconnectDelayMs(4, () => 0), 750);
  assert.equal(backendReconnectDelayMs(20, () => 1), 1500);
  // Past a restart-length outage the ceiling widens.
  assert.equal(backendReconnectDelayMs(40, () => 1), 15000);
});

test("relay daemon previews generated documents before reporting final versions in run.completed", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-daemon-generated-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const registrations: DaemonNodeRegistration[] = [];
  let commandServed = false;
  const preview = Promise.withResolvers<void>();
  const base = runCommand();
  assert.ok(base.type === "run.start");
  const command: DaemonNodeCommand = {
    ...base,
    leaseId: "lease_preview",
    workspacePath: workspace,
    logicalAgentId: "agent_research",
  };
  const threadWorkspace = joinPath(workspace, ".threads", command.sessionId);
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: workspace,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (!isInventoryProbe(args)) {
          assert.equal(options?.cwd, threadWorkspace);
          writeFile(joinPath(threadWorkspace, agentWorkspaceSubpath("agent_research"), "quarterly-report.pdf"), "pdf bytes");
          writeFile(joinPath(threadWorkspace, agentWorkspaceSubpath("agent_research"), "server.key"), "not a document");
          writeFile(joinPath(threadWorkspace, "shared-summary.csv"), "draft");
          makeDir(joinPath(threadWorkspace, agentWorkspaceSubpath("agent_other")), { recursive: true });
          writeFile(joinPath(threadWorkspace, agentWorkspaceSubpath("agent_other"), "private.pdf"), "sibling private");
          await Promise.race([preview.promise, new Promise<void>(resolve => setTimeout(resolve, 12_000).unref())]);
          writeFile(joinPath(threadWorkspace, "shared-summary.csv"), "a,b\n");
        }
        const rendered = options?.stdoutRenderer?.("done\n") ?? "done\n";
        options?.sink?.(rendered);
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registrations.push(await jsonBody<DaemonNodeRegistration>(init));
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.files") preview.resolve();
        if (events.some((event) => event.type === "run.completed")) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(registrations[0]?.capabilities?.includes("generated-files"), true);
  assert.equal(registrations[0]?.capabilities?.includes("thread-workspaces"), true);
  assert.equal(registrations[0]?.capabilities?.includes("produced-files"), true);
  assert.equal(registrations[0]?.capabilities?.includes("agent-skills"), true);
  const draft = events.find(event => event.type === "run.files");
  assert.ok(draft);
  assert.equal(draft.leaseId, command.leaseId);
  assert.equal(draft.generatedFiles.length, 2);
  assert.equal(draft.generatedFiles.find(file => file.relativePath === "shared-summary.csv")?.contentBase64,
    Buffer.from("draft").toString("base64"));
  const completed = events.find((event) => event.type === "run.completed");
  assert.ok(completed && completed.type === "run.completed");
  const byPath = new Map(
    (completed.generatedFiles ?? []).map((item) => [item.relativePath, item]),
  );
  // Shared-root files and the agent's own home are reported; a sibling
  // agent's private home is never attributed to this run. server.key is
  // excluded outright by name — a private-key filename earns no record at
  // all, even metadata-only.
  assert.deepEqual([...byPath.keys()].sort(), [
    "agents/agent-YWdlbnRfcmVzZWFyY2g/quarterly-report.pdf",
    "shared-summary.csv",
  ]);
  assert.equal(byPath.has("agents/agent-YWdlbnRfcmVzZWFyY2g/server.key"), false);
  const file = byPath.get("agents/agent-YWdlbnRfcmVzZWFyY2g/quarterly-report.pdf");
  assert.ok(file);
  assert.equal(file.contentType, "application/pdf");
  assert.equal(Buffer.from(file.contentBase64 ?? "", "base64").toString("utf-8"), "pdf bytes");
});

test("upgraded daemon keeps legacy sessions on the existing node root", async (t: TestContext) => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-daemon-legacy-workspace-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(join(workspace, "existing-checkout.txt"), "preserve me");

  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  const command: DaemonNodeRunCommand = {
    ...runCommand("cmd_legacy"),
    workspacePath: workspace,
  };
  delete command.workspaceLayout;

  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: workspace,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 50,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (!isInventoryProbe(args)) {
          assert.equal(options?.cwd, workspace);
          assert.equal(readFileSync(join(workspace, "existing-checkout.txt"), "utf8"), "preserve me");
        }
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [command] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === "run.completed") stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  assert.equal(events.some((event) => event.type === "run.completed"), true);
  assert.equal(existsSync(join(workspace, command.sessionId)), false);
  // Only its records live under `.relay/threads/`; no thread workspace was created.
  assert.deepEqual(readdirSync(join(workspace, ".relay/threads")), [command.sessionId]);
  assert.equal(existsSync(join(workspace, ".threads")), false);
  assert.equal(existsSync(join(workspace, "threads")), false);
});

test("generated-file diff reports deliverables without walking ordinary source and checkout directories", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { snapshotGeneratedFiles, diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-diff-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  writeFile(joinPath(workspace, "data.csv"), "a,b\n");
  makeDir(joinPath(workspace, "node_modules"));
  writeFile(joinPath(workspace, "node_modules", "vendored.pdf"), "ignored");
  const before = await snapshotGeneratedFiles(workspace);

  makeDir(joinPath(workspace, "output"));
  makeDir(joinPath(workspace, "src"));
  writeFile(joinPath(workspace, "report.html"), "<h1>hi</h1>");
  writeFile(joinPath(workspace, "data.csv"), "a,b\nc,d\n");
  writeFile(joinPath(workspace, "output", "summary.md"), "# Summary\n");
  writeFile(joinPath(workspace, "output", "solution.py"), "print(1)");
  writeFile(joinPath(workspace, "src", "main.py"), "print('hi')\n");
  writeFile(joinPath(workspace, "src", "logo.png"), "not a deliverable");
  makeDir(joinPath(workspace, "checkout"));
  writeFile(joinPath(workspace, "checkout", "README.md"), "someone else's repo\n");
  writeFile(joinPath(workspace, "package-lock.json"), "{}\n");

  const changed = await diffGeneratedFiles(workspace, before);
  assert.deepEqual(changed.map((file) => file.relativePath).sort(), [
    "data.csv",
    "output/solution.py",
    "output/summary.md",
    "report.html",
  ]);
  assert.deepEqual(await diffGeneratedFiles(workspace, await snapshotGeneratedFiles(workspace)), []);
});

test("generated-file diff snapshots only allowlisted types and states why it skipped", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-snapshot-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  makeDir(joinPath(workspace, "artifacts"));
  writeFile(joinPath(workspace, "report.md"), "# Report\n");
  writeFile(joinPath(workspace, "artifacts", "main.py"), "print('hi')\n");
  writeFile(joinPath(workspace, "bundle.zip"), "opaque archive");

  const byPath = new Map(
    (await diffGeneratedFiles(workspace, {})).map((file) => [file.relativePath, file]),
  );
  // A document beside the work is stored and readable offline.
  assert.equal(byPath.get("report.md")?.contentBase64, Buffer.from("# Report\n").toString("base64"));
  assert.equal(byPath.get("report.md")?.snapshotSkipped, undefined);
  // Source and archives are attributed but never stored.
  assert.equal(byPath.get("artifacts/main.py")?.contentBase64, undefined);
  assert.equal(byPath.get("artifacts/main.py")?.snapshotSkipped, "not-snapshotable-type");
  assert.equal(byPath.get("bundle.zip")?.snapshotSkipped, "not-snapshotable-type");
});

test("generated-file scan excludes credential names and never stores secret content", async (t: TestContext) => {
  const { mkdtempSync, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-secrets-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  writeFile(joinPath(workspace, "credentials.json"), '{"token":"tok_super_secret"}');
  writeFile(joinPath(workspace, ".env.local"), "OPENAI_API_KEY=sk-secret-value\n");
  writeFile(joinPath(workspace, "report.txt"), "OPENAI_API_KEY=sk-secret-value");
  writeFile(joinPath(workspace, "safe-report.txt"), "No secrets here.\n");

  const changed = await diffGeneratedFiles(workspace, {});
  const byPath = new Map(changed.map((file) => [file.relativePath, file]));
  // A credential-named file is not even attributed: the name itself leaks.
  assert.equal(byPath.has("credentials.json"), false);
  assert.equal(byPath.has(".env.local"), false);
  // A document whose body trips the scanner is attributed but never stored.
  assert.equal(byPath.get("report.txt")?.contentBase64, undefined);
  assert.equal(byPath.get("report.txt")?.snapshotSkipped, "sensitive");
  assert.equal(byPath.get("safe-report.txt")?.contentBase64, Buffer.from("No secrets here.\n").toString("base64"));
});

test("generated-file scan excludes private-key filenames outright", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-keys-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  makeDir(joinPath(workspace, "deploy"));
  makeDir(joinPath(workspace, ".ssh"));
  writeFile(joinPath(workspace, "deploy", "ca.key"), "not a real key");
  writeFile(joinPath(workspace, ".ssh", "id_rsa"), "not a real key");
  writeFile(joinPath(workspace, "report.md"), "# Report\n");

  const changed = await diffGeneratedFiles(workspace, {});
  const byPath = new Map(changed.map((file) => [file.relativePath, file]));
  // A private-key filename earns no record at all, not even metadata-only.
  assert.equal(byPath.has("deploy/ca.key"), false);
  assert.equal(byPath.has(".ssh/id_rsa"), false);
  assert.equal(byPath.get("report.md")?.snapshotSkipped, undefined);
});

test("generated-file scan reports text documents at an agent home root and output dir", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-textdocs-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const own = agentWorkspaceSubpath("agent_self");
  makeDir(joinPath(workspace, own, "output"), { recursive: true });
  makeDir(joinPath(workspace, own, "scratch"), { recursive: true });
  writeFile(joinPath(workspace, own, "guide.md"), "# Guide\n");
  writeFile(joinPath(workspace, own, "output", "report.txt"), "done\n");
  writeFile(joinPath(workspace, own, "scratch", "buffer.md"), "working notes\n");

  const byPath = new Map(
    (await diffGeneratedFiles(workspace, {}, { ownAgentHomeSubdir: own })).map((f) => [f.relativePath, f]),
  );
  assert.deepEqual([...byPath.keys()].sort(), [
    `${own}/guide.md`,
    `${own}/output/report.txt`,
  ]);
  assert.equal(byPath.get(`${own}/guide.md`)?.snapshotSkipped, undefined);
  assert.equal(byPath.get(`${own}/output/report.txt`)?.snapshotSkipped, undefined);
  assert.equal(byPath.has(`${own}/scratch/buffer.md`), false);
});

test("generated-file diff stops storing snapshots once the byte budget is spent", async (t: TestContext) => {
  const { mkdtempSync, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-budget-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  // 12 markdown files of 1 MB each: 8 fit the 8 MB event budget, 4 do not.
  const body = "x".repeat(1024 * 1024);
  for (let index = 0; index < 12; index += 1) {
    writeFile(joinPath(workspace, `doc-${index}.md`), body);
  }
  const changed = await diffGeneratedFiles(workspace, {});
  assert.equal(changed.length, 12);
  const stored = changed.filter((file) => file.contentBase64 !== undefined);
  assert.equal(stored.length, 8);
  for (const file of changed.filter((f) => f.contentBase64 === undefined)) {
    assert.equal(file.snapshotSkipped, "too-large");
  }
});

test("generated-file diff preserves metadata beyond the backend 200-file batch", async (t: TestContext) => {
  const { mkdtempSync, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-many-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  mkdirSync(joinPath(workspace, "output"));
  for (let index = 0; index < 250; index += 1) {
    writeFile(joinPath(workspace, "output", `module-${index}.py`), `# module ${index}\n`);
  }
  const changed = await diffGeneratedFiles(workspace, {});
  assert.equal(changed.length, 250);
});

test("generated-file scan skips sibling agent homes but keeps the running agent's own", async (t: TestContext) => {
  const { mkdtempSync, mkdirSync: makeDir, rmSync, writeFileSync: writeFile } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { diffGeneratedFiles } = await import("../src/generated-files.js");
  const workspace = mkdtempSync(joinPath(tmpdir(), "relay-generated-homes-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const own = agentWorkspaceSubpath("agent_self");
  const sibling = agentWorkspaceSubpath("agent_other");
  makeDir(joinPath(workspace, own), { recursive: true });
  makeDir(joinPath(workspace, sibling, "nested"), { recursive: true });
  writeFile(joinPath(workspace, "shared.csv"), "a,b\n");
  writeFile(joinPath(workspace, own, "mine.pdf"), "mine");
  writeFile(joinPath(workspace, sibling, "theirs.pdf"), "theirs");
  writeFile(joinPath(workspace, sibling, "nested", "deep.pdf"), "deep");

  const changed = await diffGeneratedFiles(workspace, {}, { ownAgentHomeSubdir: own });
  assert.deepEqual(
    changed.map((file) => file.relativePath).sort(),
    [`${own}/mine.pdf`, "shared.csv"],
  );

  const unscoped = await diffGeneratedFiles(workspace, {});
  assert.equal(unscoped.length, 3);
});

test("listWorkspace lists files relative to the provided root and sorts directories first", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "report.md"), "hello");
    writeFileSync(join(root, "outside.txt"), "secret");

    const listing = listWorkspace(root, "");
    assert.equal(listing.exists, true);
    assert.deepEqual(listing.entries.map((entry) => [entry.name, entry.kind]), [["sub", "directory"], ["outside.txt", "file"], ["report.md", "file"]]);
    assert.deepEqual(listWorkspace(root, "sub"), { path: "sub", exists: true, entries: [] });
    assert.deepEqual(listWorkspace(root, "missing"), { path: "missing", exists: false, entries: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one Activity listing preserves real paths and prefers the newest records", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-activity-"));
  try {
    for (const path of [".relay/threads/both", ".threads/both", "threads/legacy", "threads/both"]) {
      mkdirSync(join(root, path), { recursive: true });
    }
    writeFileSync(join(root, ".relay/threads/both/HANDOFF.md"), "current");
    writeFileSync(join(root, ".threads/both/HANDOFF.md"), "older");
    writeFileSync(join(root, "threads/both/HANDOFF.json"), "{}");
    const command = { id: "read-activity", type: "workspace.list", path: ".relay/threads", threadRecordsMaxBytes: 4096 } as const;
    const listing = workspaceCommandEvent(root, command);
    assert.equal(listing.type, "workspace.listing");
    assert.equal(listing.threadRecordsMerged, true);
    assert.deepEqual(listing.entries.map(entry => entry.path), [".relay/threads/both", "threads/legacy"]);
    const nested = workspaceCommandEvent(root, { ...command, path: ".relay/threads/both" });
    assert.equal(nested.type, "workspace.listing");
    assert.deepEqual(nested.entries.map(entry => entry.path), ["threads/both/HANDOFF.json", ".relay/threads/both/HANDOFF.md"]);
    const direct = workspaceCommandEvent(root, { ...command, threadRecordsMaxBytes: undefined });
    const constrained = workspaceCommandEvent(root, { ...command, threadRecordsMaxBytes: Buffer.byteLength(JSON.stringify(direct)) });
    assert.deepEqual(constrained, direct);
    assert.equal(workspaceCommandEvent(root, { ...command, path: ".relay/threads/../.." }).type, "workspace.error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readWorkspaceFile rejects escapes and caps text while identifying binary data", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const outsideRoot = mkdtempSync(join(tmpdir(), "relay-ws-out-"));
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "small.txt"), "hello");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2]));
    writeFileSync(join(root, "big.txt"), "x".repeat(64));
    writeFileSync(join(outsideRoot, "outside.txt"), "secret");
    symlinkSync(outsideRoot, join(root, "escape"));

    assert.throws(() => readWorkspaceFile(root, "../outside.txt"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "invalid-path");
    assert.throws(() => readWorkspaceFile(root, "/outside.txt"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "invalid-path");
    assert.throws(() => readWorkspaceFile(root, "escape/outside.txt"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "invalid-path");
    assert.throws(() => readWorkspaceFile(root, "sub"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "is-directory");
    assert.throws(() => readWorkspaceFile(root, "missing.txt"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "not-found");
    assert.equal(Buffer.from(readWorkspaceFile(root, "small.txt").contentBase64 ?? "", "base64").toString(), "hello");
    assert.equal(readWorkspaceFile(root, "bin.dat").isBinary, true);
    // Binary bytes still ship (capped) so image/PDF previews can render.
    assert.equal(readWorkspaceFile(root, "bin.dat").contentBase64, Buffer.from([0, 1, 2]).toString("base64"));
    const capped = readWorkspaceFile(root, "big.txt", 16);
    assert.equal(capped.truncated, true);
    assert.equal(Buffer.from(capped.contentBase64 ?? "", "base64").byteLength, 16);
    assert.equal(capped.bytes, 64);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test("readWorkspaceFile decodes UTF-16 and tolerates codepoints split by the read limit", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "utf16le.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo", "utf16le")]));
    writeFileSync(join(root, "utf16be.txt"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("héllo", "utf16le").swap16()]));
    writeFileSync(join(root, "emoji.txt"), "ab🙂cd");
    writeFileSync(join(root, "invalid.txt"), Buffer.from([0x61, 0xc0, 0xaf, 0x62]));

    const le = readWorkspaceFile(root, "utf16le.txt");
    assert.equal(le.isBinary, false);
    assert.equal(Buffer.from(le.contentBase64 ?? "", "base64").toString("utf-8"), "héllo");
    const be = readWorkspaceFile(root, "utf16be.txt");
    assert.equal(be.isBinary, false);
    assert.equal(Buffer.from(be.contentBase64 ?? "", "base64").toString("utf-8"), "héllo");

    // "ab🙂" is 6 bytes (🙂 = 4); a 5-byte limit splits the codepoint — still text.
    const split = readWorkspaceFile(root, "emoji.txt", 5);
    assert.equal(split.isBinary, false);
    assert.equal(split.truncated, true);
    assert.equal(Buffer.from(split.contentBase64 ?? "", "base64").toString("utf-8"), "ab");
    const whole = readWorkspaceFile(root, "emoji.txt");
    assert.equal(Buffer.from(whole.contentBase64 ?? "", "base64").toString("utf-8"), "ab🙂cd");

    // Genuinely invalid UTF-8 (overlong sequence) stays binary.
    assert.equal(readWorkspaceFile(root, "invalid.txt").isBinary, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace reads expose the provided root but never escape it", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-shared-"));
  try {
    const home = join(root, agentWorkspaceSubpath("agent_1"));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(root, "shared.md"), "team notes");
    writeFileSync(join(home, "private.md"), "mine");

    const listing = listWorkspace(root, "");
    assert.equal(listing.exists, true);
    assert.deepEqual(listing.entries.map((entry) => entry.name), ["agents", "shared.md"]);
    const file = readWorkspaceFile(root, "shared.md");
    assert.equal(Buffer.from(file.contentBase64 ?? "", "base64").toString(), "team notes");
    // Agent homes are reachable through the shared root if a caller walks there.
    const nested = readWorkspaceFile(root, `agents/${agentWorkspaceSubpath("agent_1").split("/").pop()}/private.md`);
    assert.equal(Buffer.from(nested.contentBase64 ?? "", "base64").toString(), "mine");
    assert.throws(() => readWorkspaceFile(root, "../escape.md"), (error: unknown) => error instanceof WorkspaceReadError && error.code === "invalid-path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relay daemon serves project workspace commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const projectId = "prj_workspace_read";
  const workspaceSubpath = "projects/prj_workspace_read";
  const projectRoot = join(root, workspaceSubpath);
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "report.md"), "hello");
  mkdirSync(join(projectRoot, "threads/previous"), { recursive: true });
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let registration: DaemonNodeRegistration | undefined;
  let served = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
    pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async () => ({ exit_code: 0, stdout: "", stderr: "" }) }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") { registration = await jsonBody<DaemonNodeRegistration>(init); return jsonResponse({ ok: true }); }
      if (path.endsWith("/commands")) {
        if (!served) { served = true; return jsonResponse({ commands: [
          { id: "cmd_ls", type: "workspace.list", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: "" },
          { id: "cmd_activity", type: "workspace.list", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: ".relay/threads", threadRecordsMaxBytes: 4096 },
          { id: "cmd_read", type: "workspace.read", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: "report.md" },
          { id: "cmd_bad", type: "workspace.read", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: "../escape" },
        ] }); }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (events.length === 4) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  rmSync(root, { recursive: true, force: true });

  assert.equal(registration?.capabilities?.includes("workspace-read-shared"), true);
  assert.equal(registration?.capabilities?.includes("workspace-list-thread-records"), true);
  const listing = events.find((event) => event.type === "workspace.listing" && event.commandId === "cmd_ls");
  assert.ok(listing && listing.type === "workspace.listing");
  assert.deepEqual(listing.entries.map((entry) => entry.name), ["threads", "report.md"]);
  const activity = events.find(event => event.type === "workspace.listing" && event.commandId === "cmd_activity");
  assert.ok(activity && activity.type === "workspace.listing");
  assert.equal(activity.threadRecordsMerged, true);
  assert.equal(activity.exists, true);
  assert.deepEqual(activity.entries.map(entry => entry.path), ["threads/previous"]);
  const file = events.find((event) => event.type === "workspace.file");
  assert.ok(file && file.type === "workspace.file");
  assert.equal(Buffer.from(file.contentBase64 ?? "", "base64").toString(), "hello");
  const error = events.find((event) => event.type === "workspace.error");
  assert.ok(error && error.type === "workspace.error");
  assert.equal(error.code, "invalid-path");
});

test("relay daemon confines thread workspace reads to the thread directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-thread-read-"));
  const sessionId = "ses_workspace_read";
  mkdirSync(join(root, sessionId));
  writeFileSync(join(root, sessionId, "report.mjs"), "thread content");
  writeFileSync(join(root, "report.mjs"), "wrong root content");
  writeFileSync(join(root, "root-only.txt"), "outside thread");
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let served = false;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
      pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
      environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (served) return jsonResponse({ commands: [] });
          served = true;
          return jsonResponse({ commands: [
            { id: "cmd_thread_ls", type: "workspace.list", sessionId, workspaceLayout: "thread", path: "" },
            { id: "cmd_thread_read", type: "workspace.read", sessionId, workspaceLayout: "thread", path: "report.mjs" },
            { id: "cmd_thread_missing", type: "workspace.read", sessionId, workspaceLayout: "thread", path: "root-only.txt" },
            { id: "cmd_thread_escape", type: "workspace.read", sessionId, workspaceLayout: "thread", path: "../report.mjs" },
            { id: "cmd_thread_bad_id", type: "workspace.read", sessionId: "../escape", workspaceLayout: "thread", path: "report.mjs" },
            { id: "cmd_thread_no_id", type: "workspace.read", workspaceLayout: "thread", path: "report.mjs" },
          ] });
        }
        if (path.endsWith("/events")) {
          events.push(await jsonBody<DaemonNodeEvent>(init));
          if (events.length === 6) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    const listing = events.find((event) => event.type === "workspace.listing");
    assert.ok(listing && listing.type === "workspace.listing");
    assert.deepEqual(listing.entries.map((entry) => entry.name), ["report.mjs"]);
    const file = events.find((event) => event.type === "workspace.file");
    assert.ok(file && file.type === "workspace.file");
    assert.equal(Buffer.from(file.contentBase64 ?? "", "base64").toString(), "thread content");
    const errors = events.filter((event) => event.type === "workspace.error");
    assert.deepEqual(Object.fromEntries(errors.map(event => [event.commandId, event.code])), {
      cmd_thread_missing: "not-found", cmd_thread_escape: "invalid-path",
      cmd_thread_bad_id: "invalid-path", cmd_thread_no_id: "invalid-path",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relay daemon deletes a project workspace and acknowledges repeated delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const projectId = "prj_workspace_delete";
  const workspaceSubpath = "projects/prj_workspace_delete";
  const projectRoot = join(root, workspaceSubpath);
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "report.md"), "hello");
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let registration: DaemonNodeRegistration | undefined;
  let served = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
    pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async () => ({ exit_code: 0, stdout: "", stderr: "" }) }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") { registration = await jsonBody<DaemonNodeRegistration>(init); return jsonResponse({ ok: true }); }
      if (path.endsWith("/commands")) {
        if (!served) { served = true; return jsonResponse({ commands: [
          { id: "cmd_delete", type: "workspace.delete", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: "", leaseId: "lease-one" },
          { id: "cmd_retry", type: "workspace.delete", sessionId: projectId, workspaceLayout: "project", workspaceSubpath, path: "", leaseId: "lease-two" },
        ] }); }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (events.length === 2) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  try {
    assert.equal(existsSync(projectRoot), false);
    assert.equal(registration?.capabilities?.includes("project-workspace-delete"), true);
    assert.deepEqual(events, [
      { type: "workspace.deleted", commandId: "cmd_delete", leaseId: "lease-one", path: "" },
      { type: "workspace.deleted", commandId: "cmd_retry", leaseId: "lease-two", path: "" },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay daemon resolves a task workspace under the node root", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const taskId = "tsk_workspace_read";
  const workspaceSubpath = "tasks/tsk_one";
  const taskRoot = join(root, workspaceSubpath);
  mkdirSync(taskRoot, { recursive: true });
  writeFileSync(join(taskRoot, "report.md"), "hello");
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let registration: DaemonNodeRegistration | undefined;
  let served = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
    pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async () => ({ exit_code: 0, stdout: "", stderr: "" }) }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") { registration = await jsonBody<DaemonNodeRegistration>(init); return jsonResponse({ ok: true }); }
      if (path.endsWith("/commands")) {
        if (!served) { served = true; return jsonResponse({ commands: [
          { id: "cmd_ls", type: "workspace.list", sessionId: taskId, workspaceLayout: "task", workspaceSubpath, path: "" },
        ] }); }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (events.length === 1) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  rmSync(root, { recursive: true, force: true });

  assert.equal(registration?.capabilities?.includes("task-workspaces"), true);
  const listing = events.find((event) => event.type === "workspace.listing");
  assert.ok(listing && listing.type === "workspace.listing");
  assert.deepEqual(listing.entries.map((entry) => entry.name), ["report.md"]);
});

test("relay daemon rejects a task workspace path that escapes the node root", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let served = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
    pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async () => ({ exit_code: 0, stdout: "", stderr: "" }) }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!served) { served = true; return jsonResponse({ commands: [
          { id: "cmd_bad", type: "workspace.read", sessionId: "ses_one", workspaceLayout: "task", workspaceSubpath: "tasks/../../escape", path: "report.md" },
        ] }); }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (events.length === 1) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  rmSync(root, { recursive: true, force: true });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "workspace.error");
  assert.equal((events[0] as { code?: string }).code, "invalid-path");
});

test("relay daemon fails a run.start command with an escaping workspaceSubpath instead of crashing", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let served = false;
  let polledAfterRejection = false;
  const badCommand: DaemonNodeRunCommand = {
    ...runCommand("cmd_bad_run"),
    workspacePath: root,
    workspaceLayout: "task",
    workspaceSubpath: "tasks/../../escape",
  };
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", workspacePath: root, token: "node_token",
    pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async () => ({ exit_code: 0, stdout: "", stderr: "" }) }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!served) { served = true; return jsonResponse({ commands: [badCommand] }); }
        // Polling keeps working after the bad command is rejected — the daemon
        // process must not have crashed out of runRelayDaemon.
        polledAfterRejection = true;
        if (events.some(event => event.type === "run.failed")) stop.abort();
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        if (polledAfterRejection) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  rmSync(root, { recursive: true, force: true });

  const failed = events.find((event) => event.type === "run.failed");
  assert.ok(failed && failed.type === "run.failed", "expected a run.failed event for the bad workspaceSubpath");
  assert.equal(failed.commandId, "cmd_bad_run");
  assert.equal(polledAfterRejection, true);
});

for (const workspaceLayout of ["task", "node-root"] as const) {
  test(`relay daemon serializes two runs that share one ${workspaceLayout} workspace`, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-ws-"));
    const stop = new AbortController();
    const events: DaemonNodeEvent[] = [];
    const order: string[] = [];
    let commandServed = false;
    const commandA: DaemonNodeRunCommand = {
      ...runCommand("cmd_a"),
      sessionId: "ses_a",
      runId: "run_a",
      taskGoal: "shared-task-goal-a",
      workspacePath: root,
      workspaceLayout,
      workspaceSubpath: "tasks/tsk_one",
    };
    const commandB: DaemonNodeRunCommand = {
      ...runCommand("cmd_b"),
      sessionId: "ses_b",
      runId: "run_b",
      taskGoal: "shared-task-goal-b",
      workspacePath: root,
      workspaceLayout,
      workspaceSubpath: "tasks/tsk_one",
    };
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_test",
      userId: "alice",
      workspacePath: root,
      token: "node_token",
      pollIntervalMs: 5,
      shutdownGraceMs: 100,
      maxConcurrentRuns: 2,
      logger: testLogger(),
      signal: stop.signal,
      environment: fakeEnvironment({
        exec: async (_cmd, args) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          const runId = args?.[1]?.includes("shared-task-goal-a") ? "run_a" : "run_b";
          order.push(runId);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push(`${runId}:done`);
          return { exit_code: 0, stdout: "done\n", stderr: "" };
        },
      }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (!commandServed) {
            commandServed = true;
            return jsonResponse({ commands: [commandA, commandB] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (events.filter((item) => item.type === "run.completed").length === 2) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    rmSync(root, { recursive: true, force: true });

    // Two run.start commands that share one task directory must not execute
    // concurrently: they share a directory, so an unserialized pair lets a
    // reviewer overwrite an implementer's files mid-run.
    assert.deepEqual(order, ["run_a", "run_a:done", "run_b", "run_b:done"]);
    assert.equal(events.some((event) => event.type === "run.failed"), false);
  });
}

test("relay daemon starts an independent workspace while another run waits on a held one", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-ws-fair-"));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const order: string[] = [];
  let commandServed = false;
  let independentStarted: () => void = () => undefined;
  const independent = new Promise<void>((resolve) => { independentStarted = resolve; });
  const shared = (name: string, subpath: string): DaemonNodeRunCommand => ({
    ...runCommand(`cmd_${name}`),
    sessionId: `ses_${name}`,
    runId: `run_${name}`,
    taskGoal: `fair-goal-${name}`,
    workspacePath: root,
    workspaceLayout: "task",
    workspaceSubpath: subpath,
  });
  const commands = [shared("a1", "tasks/a"), shared("a2", "tasks/a"), shared("b1", "tasks/b")];
  await runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: root,
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 100,
    maxConcurrentRuns: 3,
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const name = ["a1", "a2", "b1"].find((item) => args?.[1]?.includes(`fair-goal-${item}`)) ?? "?";
        order.push(`${name}:start`);
        if (name === "b1") independentStarted();
        // The holder of workspace A cannot finish until the independent run is
        // already executing, so a daemon that parks B behind A deadlocks here.
        if (name === "a1") await Promise.race([independent, new Promise((resolve) => setTimeout(resolve, 2000))]);
        order.push(`${name}:done`);
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (events.filter((item) => item.type === "run.completed").length === 3) stop.abort();
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });
  rmSync(root, { recursive: true, force: true });

  assert.ok(order.indexOf("b1:start") < order.indexOf("a1:done"), order.join(","));
  assert.ok(order.indexOf("a2:start") > order.indexOf("a1:done"), order.join(","));
  assert.equal(events.some((event) => event.type === "run.failed"), false);
});

for (const deletedDuring of ["registration", "poll"]) {
  test(`daemon stops instead of retrying when deletion is reported during ${deletedDuring}`, async () => {
    const registrations: string[] = [];
    await runRelayDaemon({
      backendUrl: "http://relay.test",
      sandboxId: "sbx_deleted",
      userId: "alice",
      workspacePath: process.cwd(),
      token: "node_token",
      signal: AbortSignal.timeout(1000),
      pollIntervalMs: 5,
      shutdownGraceMs: 10,
      logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, _args, options) => {
        await sleep(500, undefined, { signal: options?.signal });
        return { exit_code: 0, stdout: "", stderr: "" };
      } }),
      fetchFn: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") {
          registrations.push(path);
          if (deletedDuring === "poll") return jsonResponse({ ok: true });
          return jsonResponse({ detail: "Daemon node sbx_deleted was deleted in the control panel." }, 410);
        }
        if (path.endsWith("/commands") && deletedDuring === "poll") {
          return jsonResponse({ detail: "Daemon node sbx_deleted was deleted in the control panel." }, 410);
        }
        return jsonResponse({ commands: [] });
      },
    });

    // One initial attempt, and no "stopped" registration afterwards: the node
    // is gone, so there is nothing left to report to.
    assert.equal(registrations.length, 1);
  });
}

test("daemon cannot inherit a stale verdict from the shared workspace", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-stale-verdict-"));
  const controlPath = join(workspace, ROUND_RESULT_RELATIVE_PATH);
  mkdirSync(join(workspace, ".relay"));
  writeFileSync(controlPath, JSON.stringify({ status: "done" }));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let served = false;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
      workspacePath: workspace, token: "node_token", pollIntervalMs: 5,
      signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (served) return jsonResponse({ commands: [] });
          served = true;
          return jsonResponse({ commands: [{ ...runCommand(), workspacePath: workspace, workspaceLayout: "node-root" }] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" || event.type === "run.failed") stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    const completed = events.find((event) => event.type === "run.completed");
    assert.ok(completed?.type === "run.completed");
    assert.equal(completed.roundResult, undefined);
    // The pre-run sweep clears a leftover verdict; it is not this run's rejection.
    assert.equal(completed.roundResultRejected, undefined);
    assert.equal(existsSync(controlPath), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const kind of ["normal", "setup", "throws"] as const) {
  test(`daemon scopes proposal cleanup to its setup attempt (${kind})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-setup-cleanup-"));
    const workspace = join(root, "projects", "p");
    const ownFile = ".relay/project-setup-run_1.json";
    const otherFile = join(workspace, ".relay/project-setup-other.json");
    const legacyFile = join(workspace, ".relay/project-setup.json");
    mkdirSync(join(workspace, ".relay"), { recursive: true });
    writeFileSync(join(workspace, ownFile), JSON.stringify({ goal: "Stale" }));
    writeFileSync(otherFile, JSON.stringify({ goal: "Other attempt" }));
    writeFileSync(legacyFile, JSON.stringify({ goal: "Legacy attempt" }));
    const stop = new AbortController();
    const events: DaemonNodeEvent[] = [];
    let served = false;
    const command = {
      ...runCommand(), workspacePath: root, workspaceLayout: "project", workspaceSubpath: "projects/p",
      state: {
        task_goal: "Launch", agent_logs: [], last_exit_code: 0, agent_failures: {},
        ...(kind === "normal" ? {} : {
          project_setup: { file: ownFile, intent: "Launch", candidates: [], roles: [] },
        }),
      },
    } satisfies DaemonNodeRunCommand;
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
        workspacePath: root, token: "node_token", pollIntervalMs: 5,
        signal: stop.signal, logger: testLogger(),
        environment: fakeEnvironment({ exec: async () => {
          assert.equal(existsSync(join(workspace, ownFile)), kind === "normal");
          assert.equal(existsSync(otherFile), true);
          writeFileSync(join(workspace, ownFile), JSON.stringify({ goal: "New proposal" }));
          if (kind === "throws") throw new Error("Agent execution failed");
          return { exit_code: 0, stdout: "done", stderr: "" };
        } }),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api") return jsonResponse({ name: "Relay backend" });
          if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
          if (path.endsWith("/commands")) {
            if (served) return jsonResponse({ commands: [] });
            served = true;
            return jsonResponse({ commands: [command] });
          }
          if (path.endsWith("/events")) {
            const event = await jsonBody<DaemonNodeEvent>(init);
            events.push(event);
            if (event.type === "run.completed" || event.type === "run.failed") stop.abort();
            return jsonResponse({ ok: true }, 202);
          }
          throw new Error(`unexpected URL ${url}`);
        },
      });
      const terminal = events.find((event) => event.type === "run.completed" || event.type === "run.failed");
      assert.ok(terminal);
      assert.equal(terminal.type, kind === "throws" ? "run.failed" : "run.completed");
      if (terminal.type === "run.completed") {
        assert.deepEqual(terminal.projectSetup, kind === "setup" ? { goal: "New proposal" } : undefined);
      }
      assert.equal(existsSync(join(workspace, ownFile)), kind === "normal");
      assert.equal(existsSync(otherFile), true);
      assert.equal(existsSync(legacyFile), true);
    } finally {
      stop.abort();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("consumes the round result a run leaves behind and refuses malformed ones", () => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-round-result-"));
  const controlPath = join(workspace, ROUND_RESULT_RELATIVE_PATH);
  mkdirSync(join(workspace, ".relay"), { recursive: true });

  // Nothing written: the run simply said nothing about being finished.
  assert.equal(consumeRoundResult(workspace), undefined);

  writeFileSync(controlPath, JSON.stringify({ status: "continue", note: "  schema left  " }));
  assert.deepEqual(consumeRoundResult(workspace), { status: "continue", note: "schema left" });
  // Consumed: a later round must not inherit this verdict and report "done"
  // because a previous round said so.
  assert.equal(existsSync(controlPath), false);

  for (const runId of [undefined, "old-run", "current-run"]) {
    writeFileSync(controlPath, JSON.stringify({ status: "done", runId }));
    assert.deepEqual(consumeRoundResult(workspace, "current-run"),
      runId === "current-run" ? { status: "done" } : undefined);
    assert.equal(existsSync(controlPath), false);
  }

  for (const malformed of ['{"status":"whatever"}', "not json at all", '["done"]', '{"note":"no status"}']) {
    writeFileSync(controlPath, malformed);
    assert.equal(consumeRoundResult(workspace), undefined, malformed);
    assert.equal(existsSync(controlPath), false, `${malformed} should still be consumed`);
  }

  rmSync(workspace, { recursive: true, force: true });
});

test("reports why a present round result was rejected", () => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-round-result-outcome-"));
  const controlPath = join(workspace, ROUND_RESULT_RELATIVE_PATH);
  mkdirSync(join(workspace, ".relay"), { recursive: true });
  try {
    // A missing file is silence, not a rejection.
    assert.deepEqual(readRoundResult(workspace, "run_1"), { kind: "absent" });

    writeFileSync(controlPath, JSON.stringify({ status: "blocked", note: "x".repeat(70 * 1024), runId: "run_1" }));
    assert.deepEqual(readRoundResult(workspace, "run_1"), { kind: "rejected", reason: "oversize" });
    assert.equal(existsSync(controlPath), false);

    writeFileSync(controlPath, JSON.stringify({ status: "done", runId: "run_1", work: [] }));
    assert.deepEqual(readRoundResult(workspace, "run_1"), { kind: "rejected", reason: "malformed" });
    writeFileSync(controlPath, "{not json");
    assert.deepEqual(readRoundResult(workspace, "run_1"), { kind: "rejected", reason: "malformed" });
    assert.equal(existsSync(controlPath), false);

    writeFileSync(controlPath, JSON.stringify({ status: "blocked", note: "Which env?", runId: "run_1", work: [] }));
    assert.deepEqual(readRoundResult(workspace, "run_1"), {
      kind: "accepted",
      result: { status: "blocked", note: "Which env?" },
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("daemon reports and logs a rejected verdict without its contents", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "relay-rejected-verdict-"));
  const controlPath = join(workspace, ROUND_RESULT_RELATIVE_PATH);
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  let served = false;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
      workspacePath: workspace, token: "node_token", pollIntervalMs: 5,
      signal: stop.signal,
      logger: { ...testLogger(), warn: (message, fields) => { warnings.push({ message, fields }); } },
      environment: fakeEnvironment({ exec: async () => {
        mkdirSync(join(workspace, ".relay"), { recursive: true });
        writeFileSync(controlPath, JSON.stringify({ status: "blocked", note: "secret question", runId: "someone_else" }));
        return { exit_code: 0, stdout: "done", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (served) return jsonResponse({ commands: [] });
          served = true;
          return jsonResponse({ commands: [{ ...runCommand(), workspacePath: workspace, workspaceLayout: "node-root" }] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" || event.type === "run.failed") stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    const completed = events.find((event) => event.type === "run.completed");
    assert.ok(completed?.type === "run.completed");
    assert.equal(completed.roundResult, undefined);
    assert.deepEqual(completed.roundResultRejected, { reason: "run_id_mismatch" });
    const rejection = warnings.find((entry) => entry.fields?.reason === "run_id_mismatch");
    assert.ok(rejection, JSON.stringify(warnings));
    assert.equal(rejection.fields?.runId, "run_1");
    assert.doesNotMatch(JSON.stringify(warnings), /secret question/);
    assert.equal(existsSync(controlPath), false);
  } finally {
    stop.abort();
    rmSync(workspace, { recursive: true, force: true });
  }
});

// Regressions for the execution-blocker review: exercise the full daemon loop.
test("blocker: terminal delivery does not occupy a process or workspace slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-slot-regression-"));
  const stop = new AbortController();
  const first = { ...runCommand("slot_first"), workspacePath: root };
  const second = { ...first, id: "slot_second", runId: "run_second" };
  let served = 0;
  let completedFirst = false;
  let executed = 0;
  let release!: () => void;
  const responseGate = new Promise<void>((resolve) => { release = resolve; });
  const events: DaemonNodeEvent[] = [];
  const timeout = setTimeout(() => { release(); stop.abort(); }, 3000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "node", userId: "alice", token: "token",
      workspacePath: root, maxConcurrentRuns: 1, pollIntervalMs: 5, commandPollWaitMs: 0,
      signal: stop.signal, logger: testLogger(), shutdownGraceMs: 100,
      environment: fakeEnvironment({ exec: async (_cmd, args) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        executed += 1;
        return { exit_code: 0, stdout: "done", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path.endsWith("/daemon-node-registrations")) return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (served === 0) { served++; return jsonResponse({ commands: [first] }); }
          if (served === 1 && completedFirst) { served++; return jsonResponse({ commands: [second] }); }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" && event.commandId === first.id) {
            completedFirst = true;
            await responseGate;
          }
          if (event.commandId === second.id && ["run.completed", "run.failed"].includes(event.type)) {
            release(); setTimeout(() => stop.abort(), 10);
          }
          return jsonResponse({ ok: true });
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    assert.equal(executed, 2);
    assert.equal(events.some((event) => event.type === "run.failed"), false);
    assert.equal(new Set(events.filter((event) => event.type === "run.completed").map(event => event.commandId)).size, 2);
  } finally { clearTimeout(timeout); release(); stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

for (const source of ["heartbeats", "poll acknowledgements", "long polls", "wrong leases"]) {
  const pollAcknowledgements = source !== "heartbeats";
  test(`blocker: short execution leases validate ${source}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-lease-regression-"));
    const stop = new AbortController();
    const command = { ...runCommand("short_lease"), workspacePath: root, leaseId: "lease", leaseExpiresAt: new Date(Date.now() + 1000).toISOString() };
    let served = false;
    const events: DaemonNodeEvent[] = [];
    const heartbeat = () => ({ intervalMs: 5000, timeoutMs: 15000, observedAt: new Date().toISOString(),
      commandLeases: [{ commandId: command.id, leaseId: "lease", leaseExpiresAt: new Date(Date.now() + 1000).toISOString() }] });
    const timeout = setTimeout(() => stop.abort(), 6000);
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "node", userId: "alice", token: "token",
        workspacePath: root, commandLeaseSeconds: 1, pollIntervalMs: 5, commandPollWaitMs: 0,
        signal: stop.signal, logger: testLogger(), shutdownGraceMs: 100,
        environment: fakeEnvironment({ exec: async (_cmd, args, options) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          if (source === "wrong leases") {
            // Keep the run alive until ownership loss aborts it. A fixed run
            // duration races the one-second watchdog tick on busy CI hosts.
            const signal = options?.signal;
            assert.ok(signal);
            if (!signal.aborted) await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { exit_code: 0, stdout: "", stderr: "" };
          }
          const end = Date.now() + 2200;
          while (Date.now() < end && !options?.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
          return { exit_code: 0, stdout: "done", stderr: "" };
        } }),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api") return jsonResponse({ name: "Relay backend" });
          if (path.endsWith("/daemon-node-registrations")) return jsonResponse({ ok: true, heartbeat: heartbeat() });
          if (path.endsWith("/heartbeat")) return pollAcknowledgements ? jsonResponse({ error: "unavailable" }, 500) : jsonResponse({ heartbeat: heartbeat() });
          if (path.endsWith("/commands")) {
            const commands = served ? [] : [command]; served = true;
            const processingStartedAt = performance.now();
            if (source === "long polls" && commands.length) await new Promise((resolve) => setTimeout(resolve, 1300));
            const evidence = heartbeat();
            if (source === "wrong leases") evidence.commandLeases[0]!.leaseId = "another-owner";
            return jsonResponse({ commands, processingMs: performance.now() - processingStartedAt,
              ...(pollAcknowledgements ? { heartbeat: evidence } : {}) });
          }
          if (path.endsWith("/events")) {
            const event = await jsonBody<DaemonNodeEvent>(init); events.push(event);
            if (["run.completed", "run.failed", "run.cancelled"].includes(event.type)) setTimeout(() => stop.abort(), 10);
            return jsonResponse({ ok: true });
          }
          throw new Error(`unexpected URL ${url}`);
        },
      });
      if (source === "wrong leases") {
        const cancelled = events.find((event) => event.type === "run.cancelled");
        assert.ok(cancelled?.type === "run.cancelled");
        assert.match(cancelled.reason, /lease expired/);
        assert.equal(events.some((event) => event.type === "run.completed"), false);
      } else {
        assert.equal(events.some((event) => event.type === "run.cancelled"), false);
        assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
      }
    } finally { clearTimeout(timeout); stop.abort(); rmSync(root, { recursive: true, force: true }); }
  });
}

async function runThroughOutage(options: {
  graceMs?: number; runMs: number; outageMs: number; outageStatus: number;
  /** Heartbeat answers during the outage, in order; the last one repeats. */
  heartbeatStatuses?: number[];
  /** Polls hang until the outage ends instead of answering. */
  pollHangs?: boolean;
  /** Registration is healthy even while the execution endpoints return 5xx. */
  registrationDuringOutage?: boolean;
  /** Delay acknowledgement to exercise concurrent live/replay copies. */
  terminalResponseDelayMs?: number;
}): Promise<{ events: DaemonNodeEvent[]; aborted: boolean; terminalUploads: number }> {
  let heartbeats = 0;
  let terminalUploads = 0;
  // Live delivery can race durable replay; mirror the backend receipt deduplication.
  const acceptedReports = new Map<string, string>();
  const root = mkdtempSync(join(tmpdir(), "relay-outage-grace-"));
  const stop = new AbortController();
  const command = { ...runCommand("outage_lease"), workspacePath: root, leaseId: "lease",
    leaseExpiresAt: new Date(Date.now() + 1000).toISOString() };
  const events: DaemonNodeEvent[] = [];
  let served = false;
  let outageEndsAt = Infinity;
  let aborted = false;
  const down = () => Date.now() < outageEndsAt;
  const heartbeat = () => ({ intervalMs: 5000, timeoutMs: 15000, observedAt: new Date().toISOString(),
    commandLeases: [{ commandId: command.id, leaseId: "lease", leaseExpiresAt: new Date(Date.now() + 1000).toISOString() }] });
  const timeout = setTimeout(() => stop.abort(), options.outageMs + options.runMs + 4000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "node", userId: "alice", token: "token",
      workspacePath: root, commandLeaseSeconds: 1, pollIntervalMs: 5, commandPollWaitMs: 0,
      unreachableGraceMs: options.graceMs, signal: stop.signal, logger: testLogger(), shutdownGraceMs: 100,
      environment: fakeEnvironment({ exec: async (_cmd, args, execOptions) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const end = Date.now() + options.runMs;
        while (Date.now() < end && !execOptions?.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
        aborted = Boolean(execOptions?.signal?.aborted);
        return { exit_code: 0, stdout: "done", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path.endsWith("/daemon-node-registrations") && options.registrationDuringOutage) {
          return jsonResponse({ heartbeat: { intervalMs: 5000, timeoutMs: 15000 } });
        }
        if (served && down()) {
          if (path.endsWith("/heartbeat") && options.heartbeatStatuses) {
            const statuses = options.heartbeatStatuses;
            return jsonResponse({ error: "deploying" }, statuses[Math.min(heartbeats++, statuses.length - 1)]);
          }
          if (path.endsWith("/commands") && options.pollHangs) {
            await new Promise((resolve) => setTimeout(resolve, Math.max(0, outageEndsAt - Date.now())));
          } else {
            return jsonResponse({ error: "deploying" }, options.outageStatus);
          }
        }
        if (path.endsWith("/daemon-node-registrations")) return jsonResponse({ ok: true, heartbeat: heartbeat() });
        if (path.endsWith("/heartbeat")) return jsonResponse({ heartbeat: heartbeat() });
        if (path.endsWith("/commands")) {
          const commands = served ? [] : [command];
          if (!served) { served = true; outageEndsAt = Date.now() + options.outageMs; }
          return jsonResponse({ commands, heartbeat: heartbeat() });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          const terminal = ["run.completed", "run.failed", "run.cancelled"].includes(event.type);
          if (terminal) terminalUploads++;
          const headers = new Headers(init?.headers);
          const id = headers.get("X-Relay-Report-Id");
          const digest = headers.get("X-Relay-Report-Digest");
          if (id && acceptedReports.has(id)) assert.equal(acceptedReports.get(id), digest);
          else {
            if (id) acceptedReports.set(id, digest!);
            events.push(event);
          }
          if (terminal) {
            await new Promise(resolve => setTimeout(resolve, options.terminalResponseDelayMs ?? 0));
            setTimeout(() => stop.abort(), 10);
          }
          return jsonResponse({ ok: true });
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    return { events, aborted, terminalUploads };
  } finally { clearTimeout(timeout); stop.abort(); rmSync(root, { recursive: true, force: true }); }
}

test("a run outlives its lease through a backend outage shorter than the grace", async () => {
  const { events, aborted } = await runThroughOutage({ graceMs: 5000, runMs: 1500, outageMs: 3000, outageStatus: 503 });
  assert.equal(aborted, false, JSON.stringify(events));
  assert.equal(events.some((event) => event.type === "run.cancelled"), false, JSON.stringify(events));
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
});

test("a backend outage longer than the grace still stops the run", async () => {
  const { events, aborted } = await runThroughOutage({ graceMs: 500, runMs: 3500, outageMs: 3500, outageStatus: 503 });
  assert.equal(aborted, true);
  const cancelled = events.find((event) => event.type === "run.cancelled");
  assert.ok(cancelled?.type === "run.cancelled");
  assert.match(cancelled.reason, /lease expired/);
});

test("healthy registration does not end grace while execution endpoints are unavailable", async () => {
  const { events, aborted } = await runThroughOutage({
    graceMs: 5000, runMs: 3000, outageMs: 3500, outageStatus: 503,
    registrationDuringOutage: true,
  });
  assert.equal(aborted, false);
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
});

test("a registration fallback heartbeat does not clear an execution outage", async () => {
  const { events, aborted } = await runThroughOutage({
    graceMs: 5000, runMs: 3000, outageMs: 3500, outageStatus: 503,
    heartbeatStatuses: [503, 404], pollHangs: true, registrationDuringOutage: true,
  });
  assert.equal(aborted, false);
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
});

test("a proxy refusal during an outage is not a lease revocation", async () => {
  // A deploy's proxy may answer 403/404 on some routes while the rest time out.
  // That says nothing about who owns the run, so the grace carries on.
  const { events, aborted } = await runThroughOutage({
    graceMs: 5000, runMs: 3000, outageMs: 3500, outageStatus: 503,
    heartbeatStatuses: [503, 403], pollHangs: true,
  });
  assert.equal(aborted, false);
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
});

test("a credential rejection during an outage stops the run without waiting out the grace", async () => {
  const startedAt = Date.now();
  const { aborted } = await runThroughOutage({ graceMs: 30_000, runMs: 6000, outageMs: 6000, outageStatus: 401 });
  assert.equal(aborted, true);
  assert.ok(Date.now() - startedAt < 5000);
});

test("explicit runtime refresh re-registers before the periodic refresh is due", async () => {
  const stop = new AbortController();
  const registrations: DaemonNodeRegistration[] = [];
  let served = false;
  let checks = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_explicit_refresh", userId: "alice",
    workspacePath: process.cwd(), sandbox: "none", token: "node_token", pollIntervalMs: 1,
    heartbeatIntervalMs: 60_000, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({
      ensure: async () => { checks += 1; },
      exec: async (_cmd, args) => {
        const script = args?.join(" ") ?? "";
        let stdout = "";
        if (script.includes("agy models") || script.includes('const agent = "antigravity";')) {
          const list = "gemini-4\tGemini" + (checks <= AGENT_NAMES.length ? "\nclaude-opus\tClaude Opus" : "");
          stdout = "list\t" + Buffer.from(list).toString("base64") + "\n";
        } else if (script.includes("antigravity subscription usage probe")) {
          const groups = ["Gemini Models", "Claude and GPT models"].map(name => ({
            name, buckets: [{ window: "5h", remaining_fraction: 1 }],
          }));
          stdout = JSON.stringify({ command: { data: { groups } } });
        }
        return { exit_code: 0, stdout, stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({});
      if (path.endsWith("/daemon-node-registrations")) {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status !== "stopped") registrations.push(body);
        if (body.runtimeRefreshCommands?.some(command => command.commandId === "refresh-1")) stop.abort();
        return jsonResponse({});
      }
      if (path.endsWith("/commands")) {
        if (!served) {
          served = true;
          return jsonResponse({ commands: [{ id: "refresh-1", type: "runtime.refresh", leaseId: "lease-refresh" }] });
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/heartbeat")) return jsonResponse({ heartbeat: { intervalMs: 5000, timeoutMs: 15000 } });
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.equal(registrations.length, 3);
  assert.ok(checks >= 8);
  assert.equal(registrations[1].agentSubscriptionUsage?.antigravity?.windows.length, 2);
  assert.deepEqual(registrations[2].agentModels?.antigravity, ["gemini-4"]);
  assert.deepEqual(registrations[2].agentSubscriptionUsage?.antigravity?.windows.map(w => w.group), ["Gemini Models"]);
  assert.deepEqual(registrations[2].runtimeRefreshCommands,
    [{ commandId: "refresh-1", leaseId: "lease-refresh" }]);
});

test("manual refresh waits for a busy runtime and publishes its new subscription reading", async () => {
  const stop = new AbortController();
  let started = false;
  let finished = false;
  let requestedAtPoll = 0;
  let polls = 0;
  let published: DaemonNodeRegistration | undefined;
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  const deadline = setTimeout(() => { release(); stop.abort(); }, 3000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "usage-refresh", userId: "alice", token: "fixture",
      workspacePath: process.cwd(), pollIntervalMs: 1, heartbeatIntervalMs: 60_000,
      shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
      environment: fakeEnvironment({ exec: async (_cmd, args) => {
        if (args?.some(arg => arg.includes("codex subscription usage probe"))) {
          return { exit_code: 0, stderr: "", stdout: JSON.stringify({
            primary: { windowDurationMins: 300, usedPercent: finished ? 100 : 10 },
          }) };
        }
        if (!isInventoryProbe(args)) {
          started = true;
          await running;
          finished = true;
        }
        return { exit_code: 0, stdout: "", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/daemon-node-registrations")) {
          const body = await jsonBody<DaemonNodeRegistration>(init);
          if (body.runtimeRefreshCommands?.length && !published) {
            published = body;
            release();
            stop.abort();
          }
        }
        if (path.endsWith("/commands")) {
          if (++polls === 1) return jsonResponse({ commands: [runCommand("usage-run")] });
          if (started && !requestedAtPoll) {
            requestedAtPoll = polls;
            return jsonResponse({ commands: [{ id: "usage", type: "runtime.refresh", leaseId: "lease" }] });
          }
          if (requestedAtPoll && polls >= requestedAtPoll + 3) release();
          return jsonResponse({ commands: [] });
        }
        return jsonResponse({});
      },
    });
    assert.equal(published?.agentSubscriptionUsage?.codex?.windows[0]?.usedPercent, 100);
  } finally { clearTimeout(deadline); release(); }
});

test("the periodic runtime refresh runs beside the command poll, not in front of it", async () => {
  const stop = new AbortController();
  let registrations = 0;
  let checks = 0;
  let refreshStarted = false;
  let pollsDuringRefresh = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_background_refresh", userId: "alice",
    workspacePath: process.cwd(), sandbox: "none", token: "node_token", pollIntervalMs: 1,
    heartbeatIntervalMs: 1, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ ensure: async () => {
      // Startup checks every agent once; the first check after that is the
      // periodic refresh, which a local computer spends seconds on.
      if (++checks > AGENT_NAMES.length) {
        refreshStarted = true;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    } }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({});
      if (path.endsWith("/daemon-node-registrations")) {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status !== "stopped" && ++registrations === 3) stop.abort();
        return jsonResponse({});
      }
      if (path.endsWith("/commands")) {
        if (refreshStarted && registrations < 3) pollsDuringRefresh += 1;
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/heartbeat")) return jsonResponse({ heartbeat: { intervalMs: 5000, timeoutMs: 15000 } });
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.equal(registrations, 3);
  assert.ok(pollsDuringRefresh > 0, "a command poll was issued while the runtimes were being re-checked");
});

test("a poll that delivered a command is followed at once, without the idle throttle", async () => {
  const stop = new AbortController();
  const pollsAt: number[] = [];
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_burst", userId: "alice",
    workspacePath: process.cwd(), sandbox: "none", token: "node_token",
    heartbeatIntervalMs: 60_000, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment(),
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({});
      if (path.endsWith("/daemon-node-registrations")) return jsonResponse({});
      if (path.endsWith("/commands")) {
        pollsAt.push(performance.now());
        if (pollsAt.length >= 3) { stop.abort(); return jsonResponse({ commands: [] }); }
        // A cancel for a run this daemon never saw: cheap to handle, and a
        // typical second command in a burst.
        return jsonResponse({ commands: [{ id: `cancel-${pollsAt.length}`, type: "run.cancel", commandId: `cmd-${pollsAt.length}`,
          sessionId: "ses_1", runId: "run_1", agent: "codex", reason: "stop" }] });
      }
      if (path.endsWith("/events")) return jsonResponse({});
      if (path.endsWith("/heartbeat")) return jsonResponse({ heartbeat: { intervalMs: 5000, timeoutMs: 15000 } });
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.equal(pollsAt.length, 3);
  // No explicit pollIntervalMs: the default one-second throttle would have
  // held each follow-up poll back.
  assert.ok(pollsAt[2] - pollsAt[0] < 500, `follow-up polls took ${Math.round(pollsAt[2] - pollsAt[0])}ms`);
});

test("doctor authenticates without registering or persisting credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-readonly-doctor-"));
  const requests: string[] = [];
  try {
    const report = await runRelayDaemonDoctor({
      sandboxId: "sbx_test", userId: "alice", workspacePath: root,
      stateDir: join(root, "state"), token: "test-token", logger: testLogger(),
      environment: fakeEnvironment(), backendUrl: "http://relay.test",
      fetchFn: async (url, init) => {
        requests.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
        return jsonResponse({ sandboxId: "sbx_test", authenticated: true });
      },
    });
    assert.equal(report.ok, true);
    assert.deepEqual(requests, ["GET /api", "GET /api/v1/daemon-nodes/sbx_test/auth-check"]);
    assert.equal(existsSync(join(root, "state", "credentials")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("doctor points to the installed Computer's report controls", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-doctor-reports-"));
  try {
    writeFileSync(join(root, "transport-diagnostics.json"), JSON.stringify({
      state: "healthy", causes: ["quarantine"], observedAt: Date.now(), pending: 139, quarantined: 30,
    }));
    const report = await runRelayDaemonDoctor({
      sandboxId: "sbx_test", userId: "alice", workspacePath: root, stateDir: root,
      token: "test-token", logger: testLogger(), environment: fakeEnvironment(), backendUrl: "http://127.0.0.1:8790",
      fetchFn: async () => jsonResponse({ authenticated: true }),
    });
    const transport = report.checks.find(check => check.name === "transport");
    assert.match(transport?.detail ?? "", /pending reports: 139; quarantined: 30/);
    assert.match(transport?.detail ?? "", /relay-dev reports --computer sbx_test/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("local process cleanup retains execution after its warning deadline", async (t) => {
  const originalKill = process.kill;
  let expired = false;
  const release = setTimeout(() => { expired = true; }, 200);
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid < 0) {
      if (!expired) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    }
    return originalKill(pid, signal);
  });
  try {
    const result = await localProcessExecStream(process.execPath, ["-e", ""], {
      cleanupTimeoutMs: 20,
    });
    assert.equal(expired, true, "cleanup deadline must not be treated as exit evidence");
    assert.equal(result.exit_code, 0);
  } finally { clearTimeout(release); }
});

test("inventory uses the same custom homes as local execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-custom-inventory-"));
  const previous = process.env;
  try {
    const codexHome = join(root, "custom codex");
    mkdirSync(join(codexHome, "skills", "custom"), { recursive: true });
    writeFileSync(join(codexHome, "skills", "custom", "SKILL.md"), "---\nname: custom\n---\n");
    writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.custom]\ncommand = "custom-server"\n');
    process.env = { ...previous, RELAY_AGENT_HOME: root, CODEX_HOME: codexHome };
    const inventory = await discoverAgentInventory(localProcessExecStream);
    assert.deepEqual(inventory.codex?.skills.map(skill => skill.name), ["custom"]);
    assert.deepEqual(inventory.codex?.mcpServers.map(server => server.name), ["custom"]);
  } finally { process.env = previous; rmSync(root, { recursive: true, force: true }); }
});

for (const rejectedDuring of ["registration", "poll"]) {
  test(`revoked token stops cleanly during ${rejectedDuring}`, async () => {
    let registrations = 0;
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_revoked", token: "revoked", userId: "alice",
      workspacePath: process.cwd(), signal: AbortSignal.timeout(2000), preflight: false,
      pollIntervalMs: 1, shutdownGraceMs: 10, logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, _args, options) => {
        await sleep(1_500, undefined, { signal: options?.signal });
        return { exit_code: 0, stdout: "", stderr: "" };
      } }),
      fetchFn: async (url) => {
        if (String(url).endsWith("/daemon-node-registrations")) {
          registrations++;
          return jsonResponse({}, rejectedDuring === "registration" ? 401 : 200);
        }
        return jsonResponse({}, 401);
      },
    });
    // A rejected registration is asked once more before it counts: a lone 401
    // can come from a proxy, and stopping on it is permanent.
    assert.equal(registrations, rejectedDuring === "registration" ? 2 : 1);
  });
}

test("managed daemon reuses durable enrollment after grant expiry", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-managed-restart-"));
  let enrollments = 0;
  try {
    for (let restart = 0; restart < 2; restart++) {
      const stop = new AbortController();
      await runRelayDaemon({
        backendUrl: "http://relay.test", enrollmentToken: "restart-grant.secret", stateDir: root,
        workspacePath: root, pollIntervalMs: 1, shutdownGraceMs: 10, logger: testLogger(),
        signal: stop.signal, preflight: false, environment: fakeEnvironment(),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/daemon-node-enrollments")) {
            enrollments++;
            if (restart) return jsonResponse({}, 401);
            return jsonResponse({ sandboxId: "sbx_restart", token: "runtime-token", userId: "alice", sandboxMode: "boxlite" });
          }
          if (path.endsWith("/daemon-node-registrations")) {
            const body = JSON.parse(String(init?.body));
            assert.equal(body.sandboxId, "sbx_restart");
            assert.equal(body.token, "runtime-token");
            assert.equal(body.userId, "alice");
            return jsonResponse({});
          }
          if (path.endsWith("/commands")) { stop.abort(); return jsonResponse({ commands: [] }); }
          throw new Error(`unexpected URL ${url}`);
        },
      });
    }
    assert.equal(enrollments, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("daemon restart fences a retained execution instead of running it again", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-restart-fence-"));
  const stop = new AbortController();
  const command = runCommand();
  new ExecutionJournal(join(root, "executions")).record(command);
  let executions = 0;
  let polls = 0;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "restart-fence", userId: "alice", token: "node_token",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      signal: stop.signal, logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, args) => {
        if (!isInventoryProbe(args)) executions++;
        return { exit_code: 0, stdout: "", stderr: "" };
      }}),
      fetchFn: async (url) => {
        if (new URL(String(url)).pathname.endsWith("/commands")) {
          if (polls++) { stop.abort(); return jsonResponse({commands: []}); }
          return jsonResponse({commands: [command]});
        }
        return jsonResponse({ok: true});
      },
    });
    assert.equal(executions, 0);
    assert.equal(new ExecutionJournal(join(root, "executions")).has(command.id), true);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("only one daemon can register and poll with the same state directory", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-state-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = {
    backendUrl: "http://relay.test", sandboxId: "state-owner", workspaceId: "fixture", token: "fixture",
    workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 40,
    environment: fakeEnvironment(), logger: testLogger(),
  } as const;
  const stop = new AbortController();
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  const first = runRelayDaemon({ ...options, signal: stop.signal, fetchFn: async url => {
    if (new URL(String(url)).pathname.endsWith("/commands")) signalReady();
    return jsonResponse({ commands: [] });
  } });
  try {
    await Promise.race([ready, first]);
    const contender = new AbortController();
    let contenderRequests = 0;
    await assert.rejects(runRelayDaemon({ ...options, signal: contender.signal, fetchFn: async () => {
      contenderRequests++;
      contender.abort();
      return jsonResponse({ commands: [] });
    } }), /already using this daemon state directory/);
    assert.equal(contenderRequests, 0);
  } finally {
    stop.abort();
    await first;
  }
  const replacement = new AbortController();
  let replacementPolled = false;
  await runRelayDaemon({ ...options, signal: replacement.signal, fetchFn: async url => {
    if (new URL(String(url)).pathname.endsWith("/commands")) {
      replacementPolled = true;
      replacement.abort();
    }
    return jsonResponse({ commands: [] });
  } });
  assert.equal(replacementPolled, true);
});

test("a saved terminal report replays even while journal cleanup is denied", {
  skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 6_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-replay-journal-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalDir = join(root, "executions");
  const outboxDir = join(root, "terminal-events");
  const command = runCommand("terminal-with-stale-journal");
  const journal = new ExecutionJournal(journalDir);
  journal.record(command);
  new TerminalOutbox(outboxDir).retain({
    type: "run.completed", commandId: command.id, sessionId: command.sessionId, runId: command.runId, agent: command.agent, exitCode: 0,
  });
  let reportReads = 0;
  let startupReportReads: number | undefined;
  const read = fs.readFileSync;
  const reader = t.mock.method(fs, "readFileSync", (path: unknown, ...options: unknown[]) => {
    if (typeof path === "string" && dirname(path) === outboxDir && path.endsWith(".json")) reportReads++;
    return Reflect.apply(read, fs, [path, ...options]);
  });
  syncBuiltinESMExports();
  t.after(() => { reader.mock.restore(); syncBuiltinESMExports(); });
  chmodSync(journalDir, 0o500);
  const stop = new AbortController();
  let replayed = 0;
  let signalReplayed!: () => void;
  const reportReceived = new Promise<void>(resolve => { signalReplayed = resolve; });
  let journaled: unknown;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "journal-cleanup", workspaceId: "fixture", token: "fixture",
    workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
    signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/daemon-node-registrations")) {
        const registration = await jsonBody<DaemonNodeRegistration>(init);
        if (registration.status !== "stopped") {
          startupReportReads ??= reportReads;
          journaled = registration.journaledCommandIds;
        }
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === "run.completed" && event.commandId === command.id) {
          replayed++;
          signalReplayed();
        }
      }
      return jsonResponse({ commands: [] });
    },
  });
  try {
    await Promise.race([reportReceived, daemon]);
    await sleep(100);
    assert.equal(startupReportReads, 1, "journal recovery must reuse the report indexed at startup");
    assert.equal(replayed, 1);
    assert.equal(journaled, undefined);
    assert.equal(journal.has(command.id), true);
    assert.equal(new TerminalOutbox(outboxDir).status().pending, 1);
    chmodSync(journalDir, 0o700);
    const deadline = Date.now() + 2_500;
    while (new TerminalOutbox(outboxDir).status().pending > 0 && Date.now() < deadline) await sleep(20);
    assert.equal(new TerminalOutbox(outboxDir).status().pending, 0);
    assert.equal(journal.has(command.id), false);
    assert.equal(replayed, 1);
  } finally {
    chmodSync(journalDir, 0o700);
    stop.abort();
    await daemon.catch(() => undefined);
  }
});

test("a corrupt journal record stays fenced while healthy work continues", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-corrupt-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const corrupt = { ...runCommand("corrupt-journal"), workspacePath: root };
  const working = { ...runCommand("healthy-journal"), workspacePath: root };
  const directory = join(root, "executions");
  new ExecutionJournal(directory).record(corrupt);
  const recordPath = join(directory, `${createHash("sha256").update(corrupt.id).digest("hex")}.json`);
  writeFileSync(recordPath, '{"id":');
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let delivered = false;
  const watchdog = setTimeout(() => stop.abort(), 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "corrupt-journal", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment(), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (delivered) return jsonResponse({ commands: [] });
          delivered = true;
          return jsonResponse({ commands: [corrupt, { ...corrupt, type: "run.cancel", id: "stop-corrupt", commandId: corrupt.id }, working] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.completed" && event.commandId === working.id) setImmediate(() => stop.abort());
        }
        return jsonResponse({});
      },
    });
    assert.ok(events.some(event => event.type === "run.completed" && event.commandId === working.id));
    assert.ok(events.every(event => !("commandId" in event) || event.commandId !== corrupt.id));
    assert.equal(readFileSync(recordPath, "utf8"), '{"id":');
  } finally {
    clearTimeout(watchdog);
  }
});

test("a prepared admission is cancellable without exit reconciliation after restart", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-cancel-prepared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = { ...runCommand("prepared-cancel"), workspacePath: root, leaseId: "original-lease" };
  const journal = new ExecutionJournal(join(root, "executions"));
  assert.equal(journal.prepare(command), true);
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let delivered = false;
  let starts = 0;
  let registeredJournal: unknown;
  const watchdog = setTimeout(() => stop.abort(), 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "prepared-cancel", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment({ ensure: async (_agent, _signal, workspace) => { if (workspace) starts++; } }), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/daemon-node-registrations")) {
          const body = JSON.parse(String(init?.body));
          if (body.status !== "stopped") registeredJournal = body.journaledCommandIds;
        }
        if (path.endsWith("/commands")) {
          if (delivered) return jsonResponse({ commands: [] });
          delivered = true;
          return jsonResponse({ commands: [{ ...command, type: "run.cancel", id: "stop-prepared", commandId: command.id, targetLeaseId: command.leaseId }, command] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.cancelled") setImmediate(() => stop.abort());
        }
        return jsonResponse({});
      },
    });
    assert.equal(registeredJournal, undefined);
    assert.equal(starts, 0);
    assert.equal(journal.has(command.id), false);
    assert.ok(events.some(event => event.type === "run.cancelled" && event.leaseId === command.leaseId));
  } finally {
    clearTimeout(watchdog);
  }
});

test("losing access to a retained journal cannot turn a stop into exit evidence", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-retained-exit-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "executions");
  const command = runCommand("retained-exit-evidence");
  new ExecutionJournal(directory).record(command);
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let polls = 0;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "retained-exit-evidence", workspaceId: "fixture",
    token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
    shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/commands")) {
        if (++polls === 1) {
          renameSync(directory, join(root, "unavailable-executions"));
          return jsonResponse({ commands: [{ ...command, id: "stop-retained", type: "run.cancel", commandId: command.id }] });
        }
        if (polls === 5) stop.abort();
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) events.push(await jsonBody<DaemonNodeEvent>(init));
      return jsonResponse({});
    },
  });
  assert.equal(polls, 5);
  assert.ok(events.every(event => event.type !== "run.cancelled"));
  assert.equal([...new TerminalOutbox(join(root, "terminal-events")).terminalCommandIds()].length, 0);
});

test("a damaged admission shard at restart leaves report replay and other runs active", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-replay-damaged-admission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = runCommand("damaged-replay");
  const working = { ...runCommand("healthy-replay"), workspacePath: root };
  const outbox = new TerminalOutbox(join(root, "terminal-events"));
  outbox.retain({ type: "run.completed", commandId: command.id, sessionId: command.sessionId, runId: command.runId, agent: command.agent, exitCode: 0 });
  const shard = createHash("sha256").update(command.id).digest("hex").slice(0, 3);
  mkdirSync(join(root, "admissions"));
  const shardPath = join(root, "admissions", `${shard}.fences`);
  writeFileSync(shardPath, Buffer.from([1]));
  const stop = new AbortController();
  const completed: string[] = [];
  let polls = 0;
  let starts = 0;
  const watchdog = setTimeout(() => stop.abort(), 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "damaged-replay", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(), environment: { ...fakeEnvironment({
        ensure: async (_agent, _signal, workspace) => { if (workspace) starts++; },
      }), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (++polls === 1) {
            // A later disk lookup alone cannot recover the retained identity.
            rmSync(shardPath);
            return jsonResponse({ commands: [{ ...command, workspacePath: root }, working] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.completed") completed.push(event.commandId);
          if (completed.includes(command.id) && completed.includes(working.id)) setImmediate(() => stop.abort());
        }
        return jsonResponse({});
      },
    });
    assert.ok(polls > 0);
    assert.equal(starts, 1);
    assert.deepEqual(completed.sort(), [command.id, working.id].sort());
  } finally {
    clearTimeout(watchdog);
  }
});

test("daemon stops reporting acknowledged executions but retains their exit evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-journal-report-"));
  const stop = new AbortController();
  const command = runCommand();
  new ExecutionJournal(join(root, "executions")).record(command);
  const reported: unknown[] = [];
  let capabilities: unknown[] = [];
  let executions = 0;
  let polls = 0;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "journal-report", userId: "alice", token: "node_token",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      signal: stop.signal, logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, args) => {
        if (!isInventoryProbe(args)) executions++;
        return { exit_code: 0, stdout: "", stderr: "" };
      }}),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/v1/daemon-node-registrations") {
          const body = JSON.parse(String(init?.body));
          if (body.status !== "stopped") {
            reported.push(body.journaledCommandIds);
            capabilities = body.capabilities;
          } else {
            assert.equal(body.journaledCommandIds, undefined);
          }
          return jsonResponse({ acknowledgedJournalIds: body.journaledCommandIds ?? [] });
        }
        if (path.endsWith("/commands")) {
          if (polls++) { stop.abort(); return jsonResponse({commands: []}); }
          return jsonResponse({commands: [command]});
        }
        return jsonResponse({ok: true});
      },
    });
    assert.deepEqual(reported[0], [command.id]);
    assert.ok(capabilities.includes("execution-journal-report"));
    assert.equal(new ExecutionJournal(join(root, "executions")).has(command.id), true);
    // Retaining the record keeps the run fenced against duplicate execution.
    assert.equal(executions, 0);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("a restarted daemon settles a run it can prove ended instead of leaving it for a person", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-proven-exit-"));
  const stop = new AbortController();
  const proven = runCommand("cmd_proven");
  const unproven = runCommand("cmd_unproven");
  const journal = new ExecutionJournal(join(root, "executions"));
  journal.record(proven);
  journal.record(unproven);
  const events: DaemonNodeEvent[] = [];
  let reported: unknown;
  let polls = 0;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "proven-exit", userId: "alice", token: "node_token",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment(), proveExited: async (records) =>
        records.filter((record) => record.id === proven.id).map((record) => record.id) },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/v1/daemon-node-registrations") {
          const body = JSON.parse(String(init?.body));
          if (body.status !== "stopped") reported ??= body.journaledCommandIds;
          return jsonResponse({});
        }
        if (path.endsWith("/events")) { events.push(await jsonBody<DaemonNodeEvent>(init)); return jsonResponse({ ok: true }); }
        if (path.endsWith("/commands")) {
          if (polls++ > 2) stop.abort();
          return jsonResponse({ commands: [] });
        }
        return jsonResponse({ ok: true });
      },
    });
    // Proven ends are real exit evidence, so they settle the normal way.
    const cancelled = events.find((event) => event.type === "run.cancelled" && event.commandId === proven.id);
    assert.ok(cancelled?.type === "run.cancelled");
    assert.match(cancelled.reason, /restarted/);
    assert.deepEqual(reported, [unproven.id]);
    assert.equal(new ExecutionJournal(join(root, "executions")).has(proven.id), false);
    assert.equal(new ExecutionJournal(join(root, "executions")).has(unproven.id), true);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("a host run that outlived its daemon is settled once its process group is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-leftover-exit-"));
  const stop = new AbortController();
  const leftover = runCommand("cmd_leftover");
  const journal = new ExecutionJournal(join(root, "executions"));
  journal.record(leftover);
  journal.attach(leftover.id, { processGroup: 4242, spawnedAt: Date.now(), bootAt: Date.now() });
  const events: DaemonNodeEvent[] = [];
  let checks = 0;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "leftover-exit", userId: "alice", token: "node_token",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      exitRecheckIntervalMs: 5, signal: stop.signal, logger: testLogger(),
      // Still running at startup and on the first re-check; gone after that.
      environment: { ...fakeEnvironment(), proveExited: async (records) =>
        ++checks > 2 ? records.map((record) => record.id) : [] },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/v1/daemon-node-registrations") {
          const body = JSON.parse(String(init?.body));
          return jsonResponse({ acknowledgedJournalIds: body.journaledCommandIds ?? [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (event.type === "run.cancelled") setTimeout(() => stop.abort(), 0);
          return jsonResponse({ ok: true });
        }
        if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
        return jsonResponse({ ok: true });
      },
    });
    const cancelled = events.find((event) => event.type === "run.cancelled" && event.commandId === leftover.id);
    assert.ok(cancelled?.type === "run.cancelled");
    assert.match(cancelled.reason, /since stopped/);
    assert.equal(checks, 3);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("a restarted daemon persists a stop for the matching contained run and reports only its exit", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-contained-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const journal = new ExecutionJournal(join(root, "executions"));
  const target = { ...runCommand("contained-target"), leaseId: "target-lease" };
  const other = { ...runCommand("contained-other"), leaseId: "other-lease" };
  journal.record(target);
  journal.record(other);
  const cgroup = { parent: "/sys/fs/cgroup/relay-test", bootId: "fixture", namespace: "1", mountInode: "2" };
  journal.attach(target.id, { cgroup: { ...cgroup, name: "relay-run-a1234567-0000-0000-0000-000000000000", inode: "3" } });
  journal.attach(other.id, { cgroup: { ...cgroup, name: "relay-run-b1234567-0000-0000-0000-000000000000", inode: "4" } });
  const events: DaemonNodeEvent[] = [];
  const observedStops = new Set<string>();
  let polls = 0;
  let delivery = 0;
  const timeout = setTimeout(() => stop.abort(), 3000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "contained-recovery", userId: "alice", token: "fixture",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      exitRecheckIntervalMs: 5, signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment(), proveExited: async records => records.flatMap(record => {
        if (!record.stopRequested) return [];
        observedStops.add(record.id);
        assert.equal(journal.pending().find(run => run.id === record.id)?.stopRequested, true);
        return [record.id];
      }) },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (polls++ === 0) return jsonResponse({ commands: [
            { ...other, type: "run.cancel", id: "bad-stop", commandId: other.id, targetLeaseId: "wrong-lease" },
            { ...target, type: "run.cancel", id: "stop-target", commandId: target.id, targetLeaseId: target.leaseId },
          ] });
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.cancelled" && event.commandId === target.id) {
            if (delivery++ === 0) return new Response("retry", { status: 503 });
            setImmediate(() => stop.abort());
          }
          events.push(event);
        }
        return jsonResponse({});
      },
    });
  } finally { clearTimeout(timeout); }
  assert.deepEqual([...observedStops], [target.id]);
  assert.deepEqual(events.filter(event => event.type === "run.cancelled").map(event => event.commandId), [target.id]);
  assert.equal(delivery, 2);
  assert.equal(journal.has(target.id), false);
  assert.equal(journal.has(other.id), true);
});

test("a leftover host run is still rechecked after a second daemon restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-leftover-restarts-"));
  const leftover = { ...runCommand("cmd_leftover_restarts"), leaseId: "lease_leftover" };
  const journal = new ExecutionJournal(join(root, "executions"));
  journal.record(leftover);
  journal.attach(leftover.id, { processGroup: 4242, spawnedAt: Date.now(), bootAt: Date.now() });
  const events: DaemonNodeEvent[] = [];
  const reported: unknown[] = [];
  try {
    for (let restart = 0; restart < 2; restart++) {
      const stop = new AbortController();
      let checks = 0;
      let polls = 0;
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "leftover-restarts", userId: "alice", token: "node_token",
        workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
        exitRecheckIntervalMs: 5, signal: stop.signal, logger: testLogger(),
        // The process stays alive through both startup checks, then exits.
        environment: { ...fakeEnvironment(), proveExited: async (records) =>
          ++checks > 1 && restart === 1 ? records.map((record) => record.id) : [] },
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/v1/daemon-node-registrations") {
            const body = JSON.parse(String(init?.body));
            if (body.status !== "stopped" && body.runtimeMetadataPending) reported.push(body.journaledCommandIds);
            else assert.equal(body.journaledCommandIds, undefined);
            return jsonResponse({ acknowledgedJournalIds: body.journaledCommandIds ?? [] });
          }
          if (path.endsWith("/events")) {
            const event = await jsonBody<DaemonNodeEvent>(init);
            events.push(event);
            if (event.type === "run.cancelled") setTimeout(() => stop.abort(), 0);
            return jsonResponse({ ok: true });
          }
          if (path.endsWith("/commands")) {
            if (restart === 0 || polls++ > 20) stop.abort();
            return jsonResponse({ commands: [] });
          }
          return jsonResponse({ ok: true });
        },
      });
      if (restart === 0) {
        assert.equal(events.length, 0);
        assert.equal(journal.has(leftover.id), true, "registration acknowledgement must preserve process evidence");
      }
    }
    assert.deepEqual(reported, [[leftover.id], [leftover.id]]);
    const cancelled = events.find((event) => event.type === "run.cancelled");
    assert.ok(cancelled?.type === "run.cancelled");
    assert.equal(cancelled.commandId, leftover.id);
    assert.equal(cancelled.leaseId, leftover.leaseId);
    assert.equal(cancelled.runId, leftover.runId);
    assert.match(cancelled.reason, /since stopped/);
    assert.equal(journal.has(leftover.id), false);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("a BoxLite computer checks leftover runs only at startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-leftover-boxlite-"));
  const stop = new AbortController();
  const leftover = runCommand("cmd_leftover_box");
  const journal = new ExecutionJournal(join(root, "executions"));
  journal.record(leftover);
  journal.attach(leftover.id, { processGroup: 4242, spawnedAt: Date.now(), bootAt: Date.now() });
  let checks = 0;
  let polls = 0;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "leftover-boxlite", userId: "alice", token: "node_token",
      workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5, shutdownGraceMs: 50,
      exitRecheckIntervalMs: 1, signal: stop.signal, logger: testLogger(),
      // A BoxLite check retires guests, which would stop this daemon's own runs.
      environment: { ...fakeEnvironment(), sandboxMode: "boxlite", proveExited: async () => { checks++; return []; } },
      fetchFn: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (polls++ > 5) stop.abort();
          await new Promise((resolve) => setTimeout(resolve, 5));
          return jsonResponse({ commands: [] });
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(checks, 1);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("a run reports the runtime conversation it ran in so it can be resumed", async () => {
  const stop = new AbortController();
  const session = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
  const command = { ...runCommand("cmd_session"), agent: "claude" as const };
  const events: DaemonNodeEvent[] = [];
  let capabilities: unknown[] = [];
  let served = false;
  await runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "sbx_session", userId: "alice", token: "node_token",
    workspacePath: process.cwd(), pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal,
    environment: fakeEnvironment({ exec: async (_cmd, args) => isInventoryProbe(args)
      ? { exit_code: 0, stdout: "", stderr: "" }
      : { exit_code: 0, stdout: `{"type":"system","subtype":"init","session_id":"${session}"}\n`, stderr: "" } }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        const body = JSON.parse(String(init?.body));
        if (body.status !== "stopped") capabilities = body.capabilities;
        return jsonResponse({ ok: true });
      }
      if (path.endsWith("/commands")) {
        const commands = served ? [] : [command]; served = true;
        return jsonResponse({ commands });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init); events.push(event);
        if (event.type === "run.completed" || event.type === "run.failed") setTimeout(() => stop.abort(), 0);
        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });
  const completed = events.find((event) => event.type === "run.completed");
  if (!completed || completed.type !== "run.completed") throw new Error("missing run.completed");
  assert.equal(completed.runtimeSessionId, session);
  assert.ok(capabilities.includes("agent-resume"));
});

test("local execution cleans up descendants before waiting for inherited pipes", {skip: process.platform === "win32", timeout: 10000}, async () => {
  let childPid = 0;
  let ready!: () => void;
  const childReady = new Promise<void>(resolve => { ready = resolve; });
  const childCode = 'process.send("ready");setInterval(()=>{},1000)';
  const parentCode = `const{spawn}=require("node:child_process");const child=spawn(process.execPath,["-e",${JSON.stringify(childCode)}],{stdio:["ignore","inherit","inherit","ipc"]});child.on("message",()=>{console.log(child.pid);process.exit(0)});`;
  const running = localProcessExecStream(process.execPath, ["-e", parentCode], {sink: text => { childPid = Number(text.trim()); ready(); }});
  try {
    await childReady;
    const result = await Promise.race([running, new Promise<null>(resolve => setTimeout(()=>resolve(null),1000))]);
    assert.notEqual(result, null, "parent exit must trigger child cleanup without waiting for pipe EOF");
    // Gone, or a zombie nobody reaps (PID 1 in a container without --init).
    assert.equal(processRunning(childPid), false);
  } finally {
    if(childPid>0) {try {process.kill(childPid,"SIGKILL");} catch {}}
    await running;
  }
});

for (const preparation of ["connections", "skills"] as const) {
  for (const fault of ["reset", "truncated", "blackhole", "cancel", 503, 408, 429, 401, 403, 410] as const) {
    test(`run preparation handles ${preparation} fault ${fault}`, { timeout: 45_000 }, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "relay-preparation-http-"));
      const stop = new AbortController();
      const content = Buffer.from("# Test skill\n");
      const sha = createHash("sha256").update(content).digest("hex");
      const command: DaemonNodeRunCommand = { ...runCommand(`prepare_${preparation}_${fault}`), workspacePath: root, leaseId: "lease_prepare" };
      if (preparation === "connections") {
        command.connections = [{ id: "grant", connectionId: "connection", resources: ["repo"], actions: ["read"], revision: 1 }];
      } else {
        command.reportExecutionStarted = true;
        command.skills = { contract: { name: "relay.agent.skills", version: 1 }, skills: [{
          skillId: "test-skill", revisionId: "revision", slug: "test-skill", assignmentMode: "required",
          manifestSha256: createHash("sha256").update(`SKILL.md\0${sha}\n`).digest("hex"),
          files: [{ path: "SKILL.md", sha256: sha, bytes: content.length }],
        }] };
      }
      const events: DaemonNodeEvent[] = [];
      let commandServed = false;
      let requests = 0;
      let starts = 0;
      const server = createServer(async (req, res) => {
        const path = new URL(req.url ?? "/", "http://localhost").pathname;
        if (path.endsWith("/daemon-node-registrations")) return sendJson(res, 200, { ok: true });
        if (path.endsWith("/commands")) {
          sendJson(res, 200, { commands: commandServed ? [] : [command] });
          commandServed = true;
          return;
        }
        if (path.endsWith("/connections") || path.includes("/skill-blobs/")) {
          await readRequest(req);
          requests++;
          if (requests === 1) {
            if (fault === "reset") return req.socket.destroy();
            if (fault === "cancel") { stop.abort(); return; }
            if (fault === "blackhole") {
              res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
              res.write("{");
              return; // Real response body stalls until the request deadline.
            }
            if (fault === "truncated") {
              res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
              res.write('{"token":');
              setTimeout(() => res.destroy(), 10);
              return;
            }
            return sendJson(res, fault, { error: "injected fault" });
          }
          if (preparation === "skills") {
            assert.equal(path.split("/").at(-1), sha);
            res.writeHead(200, { "Content-Type": "application/octet-stream" });
            res.end(content);
            return;
          }
          return sendJson(res, 200, { token: "run-scoped-test-credential" });
        }
        if (path.endsWith("/events")) {
          const event = JSON.parse(await readRequest(req)) as DaemonNodeEvent;
          events.push(event);
          sendJson(res, 202, { ok: true });
          if (["run.completed", "run.failed", "run.cancelled"].includes(event.type)) stop.abort();
          return;
        }
        sendJson(res, 404, { error: "unexpected request" });
      });
      const deadline = setTimeout(() => stop.abort(), 40_000);
      try {
        if (!await listenOrSkip(server, t)) return;
        const address = server.address() as AddressInfo;
        await runRelayDaemon({
          backendUrl: `http://127.0.0.1:${address.port}`, sandboxId: `sbx_prepare_${fault}`,
          userId: "alice", workspacePath: root, token: "node_token", preflight: false,
          pollIntervalMs: 10, shutdownGraceMs: 100, signal: stop.signal, logger: testLogger(),
          environment: fakeEnvironment({ exec: async (_cmd, _args, options) => {
            // Exercise daemon download/retry, with guest skill scripts isolated.
            if (!options?.cwd?.startsWith(root)) return { exit_code: 0,
              stdout: JSON.stringify({ validManifests: [], validBlobs: [], skillPaths: ["/views/test-skill"], env: {} }), stderr: "" };
            starts++;
            options?.stdoutRenderer?.("done\n");
            return { exit_code: 0, stdout: "done\n", stderr: "" };
          } }),
        });
        if (fault === "cancel") {
          assert.equal(requests, 1, "cancelled preparation must not retry");
          assert.equal(starts, 0, "cancelled preparation must not start the agent");
          return;
        }
        const permanent = typeof fault === "number" && [401, 403, 410].includes(fault);
        if (preparation === "skills" && !permanent) {
          const executing = events.find(event => event.type === "run.executing");
          assert.deepEqual(executing?.skillIdsDelivered, ["test-skill"]);
        }
        assert.equal(requests, permanent ? 1 : 2, `preparation requests for ${fault}`);
        assert.equal(starts, permanent ? 0 : 1, `agent starts for ${fault}: ${JSON.stringify(events.filter(e => e.type === "run.failed"))}`);
        // Delivery is at least once: shutdown may replay an unacknowledged
        // terminal post. There must be one outcome type and one agent start.
        const outcomes = events.filter(e => ["run.completed", "run.failed", "run.cancelled"].includes(e.type));
        assert.ok(outcomes.length >= 1, "expected a terminal outcome");
        assert.deepEqual([...new Set(outcomes.map(e => e.type))], [permanent ? "run.failed" : "run.completed"]);
      } finally {
        clearTimeout(deadline);
        stop.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

for (const outageMs of [1000, 5000, 30_000]) {
  test(`running agent survives a real HTTP outage of ${outageMs}ms`, { timeout: 60_000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "relay-live-http-outage-"));
    const stop = new AbortController();
    const command = { ...runCommand(`http_outage_${outageMs}`), workspacePath: root, leaseId: "outage-lease",
      leaseExpiresAt: new Date(Date.now() + 1000).toISOString() };
    let served = false;
    let starts = 0;
    let aborted = false;
    let outageEnds = 0;
    let failures = 0;
    let firstRecoveredPollAt = 0;
    let completedAt = 0;
    const output: number[] = [];
    const outcomes = new Set<string>();
    const heartbeat = () => ({ intervalMs: 2000, timeoutMs: 10_000, observedAt: new Date().toISOString(),
      commandLeases: [{ commandId: command.id, leaseId: command.leaseId, leaseExpiresAt: new Date(Date.now() + 1000).toISOString() }] });
    const server = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const body = await readRequest(req);
      if (Date.now() < outageEnds) {
        const status = [503, 408, 429][failures++ % 3]!;
        return sendJson(res, status, { error: "temporary network outage" });
      }
      if (path.endsWith("/daemon-node-registrations") || path.endsWith("/heartbeat")) {
        return sendJson(res, 200, { heartbeat: heartbeat() });
      }
      if (path.endsWith("/commands")) {
        if (outageEnds && !firstRecoveredPollAt) firstRecoveredPollAt = Date.now();
        sendJson(res, 200, { commands: served ? [] : [command], heartbeat: heartbeat() });
        served = true;
        if (completedAt > 0) stop.abort();
        return;
      }
      if (path.endsWith("/events")) {
        const event = JSON.parse(body) as DaemonNodeEvent;
        if (event.type === "run.output.batch") {
          // Model the backend sequence fence, including an accepted post
          // whose response is lost, so the daemon must replay it.
          for (const entry of event.entries) if (!output.includes(entry.sequence)) output.push(entry.sequence);
          if (output.length === event.entries.length && !completedAt) {
            completedAt = -1;
            req.socket.destroy();
            return;
          }
        }
        if (["run.completed", "run.failed", "run.cancelled"].includes(event.type)) {
          outcomes.add(event.type);
          completedAt = Date.now();
        }
        sendJson(res, 202, { ok: true });
        if (completedAt > 0 && firstRecoveredPollAt) stop.abort();
        return;
      }
      sendJson(res, 404, {});
    });
    const deadline = setTimeout(() => stop.abort(), 55_000);
    try {
      if (!await listenOrSkip(server, t)) return;
      const address = server.address() as AddressInfo;
      await runRelayDaemon({
        backendUrl: `http://127.0.0.1:${address.port}`, sandboxId: `sbx_outage_${outageMs}`,
        userId: "alice", workspacePath: root, token: "token", preflight: false,
        pollIntervalMs: 20, commandPollWaitMs: 0, commandLeaseSeconds: 1,
        unreachableGraceMs: 50_000, shutdownGraceMs: 100, signal: stop.signal, logger: testLogger(),
        environment: fakeEnvironment({ exec: async (_cmd, _args, options) => {
          if (!options?.cwd?.startsWith(root)) return { exit_code: 0, stdout: "", stderr: "" };
          starts++;
          outageEnds = Date.now() + outageMs;
          options.stdoutRenderer?.("before recovery\n");
          while (Date.now() < outageEnds + 200 && !options.signal?.aborted) {
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          aborted = Boolean(options.signal?.aborted);
          options.stdoutRenderer?.("after recovery\n");
          return { exit_code: 0, stdout: "done", stderr: "" };
        } }),
      });
      assert.ok(failures > 0, "expected real HTTP failures during the run");
      assert.equal(starts, 1);
      assert.equal(aborted, false, "short outage must not cancel the agent");
      assert.deepEqual([...outcomes], ["run.completed"]);
      assert.ok(output.length >= 2, "expected output before and after recovery");
      assert.deepEqual(output, [...output].sort((a, b) => a - b), "replayed output must stay ordered");
      assert.ok(firstRecoveredPollAt >= outageEnds && firstRecoveredPollAt - outageEnds < 15_000,
        `poll recovery took ${firstRecoveredPollAt - outageEnds}ms`);
      assert.ok(completedAt >= outageEnds && completedAt - outageEnds < 20_000,
        `terminal delivery took ${completedAt - outageEnds}ms`);
    } finally {
      clearTimeout(deadline);
      stop.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a rejected terminal report cannot make a redelivered start execute twice', { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-fenced-redelivery-'));
  const stop = new AbortController();
  const command = { ...runCommand('fenced'), workspacePath: root };
  let launches = 0;
  let completed = false;
  let repeats = 0;
  const seen: string[] = [];
  const deadline = setTimeout(() => stop.abort(), 3000);
  try {
    await runRelayDaemon({ backendUrl: 'http://relay.test', sandboxId: 'fenced', userId: 'alice', token: 'fixture',
      stateDir: root, workspacePath: root, signal: stop.signal, pollIntervalMs: 5,
      logger: testLogger(), shutdownGraceMs: 50,
      environment: fakeEnvironment({ exec: async (_cmd, args) => { if (!isInventoryProbe(args)) launches++; return { exit_code: 0, stdout: '', stderr: '' }; } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/commands')) {
          await new Promise(resolve => setTimeout(resolve, 2));
          if (completed && ++repeats >= 3) stop.abort();
          return jsonResponse({ commands: [command] });
        }
        if (path.endsWith('/events')) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          seen.push(event.type === 'run.failed' ? `${event.type}: ${event.error}` : event.type);
          if (event.type === 'run.completed') { completed = true; return jsonResponse({ error: 'conflict' }, 409); }
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(launches, 1, seen.join(','));
    assert.equal(completed, true, seen.join(','));
  } finally { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

test('a cancel and a recovered start in one poll never launch cancelled work', { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-cancelled-redelivery-'));
  const stop = new AbortController();
  const command = runCommand('cancel-before-recovered-start');
  let polls = 0;
  let launches = 0;
  let admissions = 0;
  try {
    await runRelayDaemon({ backendUrl: 'http://relay.test', sandboxId: 'cancelled-redelivery', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, pollIntervalMs: 5, logger: { ...testLogger(), info: (message) => { if (message === 'command received') admissions++; } }, shutdownGraceMs: 50,
      environment: fakeEnvironment({ exec: async (_cmd, args) => { if (!isInventoryProbe(args)) launches++; return { exit_code: 0, stdout: '', stderr: '' }; } }),
      fetchFn: async url => {
        if (new URL(String(url)).pathname.endsWith('/commands')) {
          if (++polls > 1) { await new Promise(resolve => setTimeout(resolve, 150)); stop.abort(); return jsonResponse({ commands: [] }); }
          return jsonResponse({ commands: [{ id: 'cancel', type: 'run.cancel', commandId: command.id,
            sessionId: command.sessionId, runId: command.runId, agent: command.agent, reason: 'stop' }, command] });
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(admissions, 0);
    assert.equal(launches, 0);
  } finally { stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

test('negotiated output uses durable batches while terminal evidence stays independent', { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-live-batches-'));
  const stop = new AbortController();
  let served = false, terminal = false, batches = 0, individualOutputs = 0;
  const command = { ...runCommand('batched'), workspacePath: root };
  const deadline = setTimeout(() => stop.abort(), 4000);
  try {
    await runRelayDaemon({ backendUrl: 'http://relay.test', sandboxId: 'batched', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, pollIntervalMs: 5,
      logger: testLogger(), environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/daemon-node-registrations')) return jsonResponse({ heartbeat: { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports', 'report-batches'] } });
        if (path.endsWith('/commands')) { const commands = served ? [] : [command]; served = true; return jsonResponse({ commands }); }
        if (path.endsWith('/reports')) {
          const reports = (await jsonBody<{ reports: Array<{ id: string; digest: string }> }>(init)).reports;
          batches++;
          if (terminal) setTimeout(() => stop.abort(), 5);
          return jsonResponse({ receipts: reports.map(report => ({ id: report.id, digest: report.digest, status: 200 })) });
        }
        if (path.endsWith('/events')) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === 'run.output' || event.type === 'run.output.batch') individualOutputs++;
          if (event.type === 'run.completed') { terminal = true; if (batches) setTimeout(() => stop.abort(), 5); }
          const headers = new Headers(init?.headers);
          return new Response('{}', { headers: { 'X-Relay-Report-Id': headers.get('X-Relay-Report-Id') ?? '', 'X-Relay-Report-Digest': headers.get('X-Relay-Report-Digest') ?? '' } });
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(terminal, true);
    assert.ok(batches > 0);
    assert.equal(individualOutputs, 0);
  } finally { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

for (const { statuses, attempts } of [
  { statuses: [503, 200], attempts: 0 },
  { statuses: [503, 200, 503, 200], attempts: 0 },
  { statuses: [503, 503, 200], attempts: 1 },
]) {
  test(`heartbeat statuses ${statuses.join(', ')} leave a healthy command poll intact`, { timeout: 5000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-healthy-poll-'));
    const stop = new AbortController();
    const recovered = Promise.withResolvers<void>();
    const command = runCommand('held-through-heartbeat-recovery');
    const heartbeat = { intervalMs: 40, timeoutMs: 200, features: ['durable-reports', 'state'] };
    const warnings: Array<{ message: string; error: unknown }> = [];
    let beats = 0, polls = 0, received = 0;
    let cancellation: unknown;
    const deadline = setTimeout(() => stop.abort(), 4000);
    t.after(() => { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); });

    await runRelayDaemon({
      backendUrl: 'http://relay.test', sandboxId: 'healthy-poll', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, shutdownGraceMs: 50, environment: fakeEnvironment(),
      logger: {
        ...testLogger(),
        info: message => { if (message === 'command received') received++; },
        warn: (message, fields) => warnings.push({ message, error: fields?.error }),
      },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/daemon-node-registrations')) return jsonResponse({ heartbeat });
        if (path.endsWith('/heartbeat')) {
          if ((await jsonBody<{ state?: string }>(init)).state) return jsonResponse({ heartbeat });
          const status = statuses[beats++] ?? 200;
          if (beats >= statuses.length) recovered.resolve();
          return jsonResponse({ heartbeat }, status);
        }
        if (path.endsWith('/commands')) {
          if (++polls > 1) {
            stop.abort();
            return jsonResponse({ commands: [], heartbeat });
          }
          const signal = init!.signal!;
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              cancellation = signal.reason;
              reject(cancellation);
            };
            signal.addEventListener('abort', abort, { once: true });
            // Let the heartbeat finish consuming its successful response first.
            void recovered.promise.then(() => setImmediate(() => {
              signal.removeEventListener('abort', abort);
              resolve();
            }));
          });
          return jsonResponse({ commands: [command], heartbeat });
        }
        const headers = new Headers(init?.headers);
        return new Response('{}', { headers: {
          'X-Relay-Report-Id': headers.get('X-Relay-Report-Id') ?? '',
          'X-Relay-Report-Digest': headers.get('X-Relay-Report-Digest') ?? '',
        } });
      },
    });

    assert.equal(cancellation, undefined, JSON.stringify(warnings));
    assert.ok(beats >= statuses.length, 'the heartbeat must fail and recover during the held poll');
    assert.equal(received, 1, 'the held poll must still deliver its command');
    assert.ok(warnings.some(({ message, error }) => message === 'liveness heartbeat failed; next beat retries' && String(error).includes('503')));
    assert.ok(!warnings.some(({ message }) => message === 'command poll failed; retrying'));
    const path = join(root, 'transport.json');
    const state = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { attempts: 0, failed: {} };
    assert.equal(state.attempts, attempts, 'only consecutive transient beat failures count against transport health');
    assert.deepEqual(state.failed, {}, 'the successful heartbeat clears the recorded failure');
  });
}

test('a heartbeat can take longer than the default HTTP request timeout', { timeout: 8000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-heartbeat-deadline-'));
  const stop = new AbortController();
  const heartbeat = { intervalMs: 3000, timeoutMs: 15000, features: ['durable-reports', 'state'] };
  let finished = false;
  let failure: unknown;
  const deadline = setTimeout(() => stop.abort(), 6500);
  t.after(() => { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); });

  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'slow-heartbeat', token: 'fixture',
    workspacePath: root, stateDir: root, signal: stop.signal, shutdownGraceMs: 50, environment: fakeEnvironment(),
    logger: {
      ...testLogger(),
      warn: (message, fields) => {
        if (message === 'liveness heartbeat failed; next beat retries') {
          failure = fields?.error;
          stop.abort();
        }
      },
    },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/commands')) return jsonResponse({ commands: [], heartbeat });
      if (path.endsWith('/heartbeat') && !(await jsonBody<{ state?: string }>(init)).state) {
        await sleep(2100, undefined, { signal: init?.signal ?? undefined });
        finished = true;
        setImmediate(() => stop.abort());
      }
      return jsonResponse({ heartbeat });
    },
  });

  assert.equal(failure, undefined);
  assert.equal(finished, true);
});

for (const stalledPart of ['headers', 'body'] as const) {
  test(`a poll stalled in its ${stalledPart} times out and retries without a long wait`, { timeout: 5000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-stalled-poll-'));
    const stop = new AbortController();
    const heartbeat = { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports', 'poll-liveness'] };
    const waits: Array<string | null> = [];
    const pollErrors: unknown[] = [];
    const deadline = setTimeout(() => stop.abort(), 4000);
    t.after(() => { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); });

    await runRelayDaemon({
      backendUrl: 'http://relay.test', sandboxId: 'stalled-poll', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, commandPollWaitMs: 25, pollIntervalMs: 1,
      shutdownGraceMs: 50, environment: fakeEnvironment(),
      logger: {
        ...testLogger(),
        warn: (message, fields) => {
          if (message === 'command poll failed; retrying') pollErrors.push(fields?.error);
        },
      },
      fetchFn: async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/commands')) {
          waits.push(parsed.searchParams.get('waitSeconds'));
          if (waits.length === 1) {
            const signal = init!.signal!;
            if (stalledPart === 'headers') {
              return await new Promise<Response>((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              });
            }
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(Buffer.from('{"commands":'));
                signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
              },
            }));
          }
          if (waits.length === 3) stop.abort();
          return jsonResponse({ commands: [], heartbeat });
        }
        return jsonResponse({ heartbeat });
      },
    });

    assert.deepEqual(waits, ['0.025', '0', '0.025']);
    assert.equal(pollErrors.length, 1);
    assert.match(String(pollErrors[0]), /timeout/i);
    const { attempts, failed } = JSON.parse(readFileSync(join(root, 'transport.json'), 'utf8'));
    assert.equal(attempts, 1);
    assert.deepEqual(failed, {});
  });
}

test("an environment-configured zero outage grace stops execution", async () => {
  const prior = process.env.RELAY_DAEMON_UNREACHABLE_GRACE_SECONDS;
  process.env.RELAY_DAEMON_UNREACHABLE_GRACE_SECONDS = "0";
  try {
    const { aborted, events } = await runThroughOutage({ runMs: 3000, outageMs: 3200, outageStatus: 503 });
    assert.equal(aborted, true, JSON.stringify(events));
    assert.ok(events.some(event => event.type === "run.cancelled"));
  } finally {
    if (prior === undefined) delete process.env.RELAY_DAEMON_UNREACHABLE_GRACE_SECONDS;
    else process.env.RELAY_DAEMON_UNREACHABLE_GRACE_SECONDS = prior;
  }
});

test("outage recovery coalesces a pending completion when live delivery races durable replay", async () => {
  const { events, aborted, terminalUploads } = await runThroughOutage({
    graceMs: 5000, runMs: 50, outageMs: 100, outageStatus: 503, terminalResponseDelayMs: 250,
  });
  assert.equal(aborted, false);
  assert.equal(terminalUploads, 1, "replay must not duplicate a completion awaiting acknowledgement");
  assert.equal(events.filter(event => event.type === "run.completed").length, 1);
});

test('durable peers honor the server heartbeat cadence and coalesce idle diagnostics', { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-idle-traffic-'));
  const stop = new AbortController();
  let beats = 0, diagnostics = 0;
  const heartbeat = { intervalMs: 5000, timeoutMs: 30000, features: ['durable-reports', 'transport-status', 'poll-liveness'] };
  const deadline = setTimeout(() => stop.abort(), 2300);
  try {
    await runRelayDaemon({ backendUrl: 'http://relay.test', sandboxId: 'idle-traffic', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/daemon-node-registrations')) return jsonResponse({ heartbeat });
        if (path.endsWith('/heartbeat')) { beats++; return jsonResponse({ heartbeat }); }
        if (path.endsWith('/transport')) { diagnostics++; return jsonResponse({ ok: true }); }
        if (path.endsWith('/commands')) return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(beats, 0);
    assert.equal(diagnostics, 1);
  } finally { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

test('durable peers keep independent probes during a held poll at the advertised cadence', { timeout: 3000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-independent-probe-'));
  const stop = new AbortController();
  let beats = 0, pollOpen = false;
  const heartbeat = { intervalMs: 40, timeoutMs: 200, features: ['durable-reports', 'poll-liveness', 'state'] };
  const deadline = setTimeout(() => stop.abort(), 2000);
  try {
    await runRelayDaemon({ backendUrl: 'http://relay.test', sandboxId: 'independent-probe', token: 'fixture',
      workspacePath: root, stateDir: root, signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/daemon-node-registrations')) return jsonResponse({ heartbeat });
        if (path.endsWith('/heartbeat')) {
          if (!(await jsonBody<{ state?: string }>(init)).state) {
            assert.equal(pollOpen, true);
            if (++beats === 2) stop.abort();
          }
          return jsonResponse({ heartbeat });
        }
        if (path.endsWith('/commands')) {
          pollOpen = true;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => { pollOpen = false; reject(init.signal?.reason); }, { once: true });
          });
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.equal(beats, 2);
  } finally { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); }
});

test("daemon rejects a scope mismatch before acquiring a workspace or spawning an agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-scope-"));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let served = false;
  let polledAfterRejection = false;
  let acquired = 0;
  const environment = fakeEnvironment({ exec: async () => { throw new Error("Agent must not execute"); } });
  const acquire = environment.acquireWorkspace;
  environment.acquireWorkspace = async (...args) => { acquired += 1; return acquire(...args); };
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "scope-test", userId: "alice", workspacePath: root,
      token: "token", pollIntervalMs: 5, shutdownGraceMs: 50, logger: testLogger(), signal: stop.signal, environment,
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path.endsWith("/daemon-node-registrations")) return jsonResponse({ computerId: "computer" });
        if (path.endsWith("/commands")) {
          if (served) {
            polledAfterRejection = true;
            if (events.some(event => event.type === "run.failed")) stop.abort();
            return jsonResponse({ commands: [] });
          }
          served = true;
          return jsonResponse({ commands: [{ ...runCommand("scope-rejected"), workspaceLayout: "project", workspaceSubpath: "projects/other", workspaceScope: { computerId: "computer", projectId: "mine" } }] });
        }
        if (path.endsWith("/events")) {
          events.push(await jsonBody<DaemonNodeEvent>(init));
          if (polledAfterRejection) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(polledAfterRejection, true);
    assert.equal(acquired, 0);
    assert.equal(existsSync(join(root, "projects")), false);
    assert.ok(events.some(event => event.type === "run.failed" && event.commandId === "scope-rejected"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cancellation delivery started before shutdown stops retrying when the daemon exits", { timeout: 3000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-cancel-delivery-shutdown-"));
  const stop = new AbortController();
  const command = { ...runCommand("cancel-delivery-shutdown"), workspacePath: root };
  let started = false;
  let served = false;
  let cancelled = false;
  let acknowledge = false;
  let terminalSignal: AbortSignal | null | undefined;
  const deadline = setTimeout(() => stop.abort(), 2000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "cancel-delivery-shutdown", userId: "alice",
      token: "fixture", workspacePath: root, stateDir: root, pollIntervalMs: 5,
      shutdownGraceMs: 20, signal: stop.signal, logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        started = true;
        await new Promise<void>(resolve => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exit_code: 0, stdout: "", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (!served) { served = true; return jsonResponse({ commands: [command] }); }
          if (started && !cancelled) {
            cancelled = true;
            return jsonResponse({ commands: [{ id: "cancel", type: "run.cancel", commandId: command.id,
              sessionId: command.sessionId, runId: command.runId, agent: command.agent, reason: "Stop this run" }] });
          }
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.cancelled" && !acknowledge) {
            terminalSignal ??= init?.signal;
            setImmediate(() => stop.abort());
            return jsonResponse({ error: "temporarily unavailable" }, 503);
          }
        }
        return jsonResponse({ ok: true });
      },
    });
    assert.ok(terminalSignal, "the cancelled run must attempt terminal delivery before shutdown");
    assert.equal(terminalSignal.aborted, true, "daemon shutdown must abort an already retrying terminal report");
  } finally {
    clearTimeout(deadline);
    stop.abort();
    // Let the pre-fix reporter finish too, so a red regression run cannot leak retries.
    acknowledge = true;
    await new Promise(resolve => setTimeout(resolve, 250));
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime admission defers Codex while Claude executes", { timeout: 10_000 }, async () => {
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  let commandServed = false;
  let redelivered = false;
  let executions = 0;
  let registration: DaemonNodeRegistration | undefined;
  const first = runCommand("cmd_busy_1");
  const second = { ...runCommand("cmd_busy_2"), runId: "run_2", sessionId: "ses_2" } satisfies DaemonNodeCommand;
  const third = { ...runCommand("cmd_claude"), agent: "claude", runId: "run_3", sessionId: "ses_3" } satisfies DaemonNodeCommand;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test",
    sandboxId: "sbx_test",
    userId: "alice",
    workspacePath: process.cwd(),
    token: "node_token",
    pollIntervalMs: 5,
    shutdownGraceMs: 100,
    // The Computer has room, but a second Codex run exceeds its own limit.
    maxConcurrentRuns: 3,
    runtimeLimits: { codex: 1 },
    logger: testLogger(),
    signal: stop.signal,
    environment: fakeEnvironment({
      exec: async (_cmd, args, options) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        executions++;
        while (!events.some((event) => event.type === "run.failed" && event.commandId === "cmd_busy_2")) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        options?.sink?.("done\n");
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      },
    }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api") return jsonResponse({ name: "Relay backend" });
      if (path === "/api/v1/daemon-node-registrations") {
        registration = await jsonBody<DaemonNodeRegistration>(init);
        return jsonResponse({ heartbeat: { intervalMs: 6000, timeoutMs: 30000, features: ["admission-retry"] } });
      }
      if (path.endsWith("/commands")) {
        if (!commandServed) {
          commandServed = true;
          return jsonResponse({ commands: [first, second, third] });
        }
        if (events.filter(item => item.type === "run.completed").length >= 2 && !redelivered) {
          redelivered = true;
          return jsonResponse({ commands: [second] });
        }
        if (redelivered) {
          await new Promise(resolve => setTimeout(resolve, 50));
          stop.abort();
        }
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith("/events")) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);

        return jsonResponse({ ok: true }, 202);
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  await daemon;
  assert.equal(executions, 2, "a rejected start must never execute when redelivered");
  assert.equal(events.some(e => e.type === "run.executing" && e.commandId === second.id), false,
    "a rejected command must remain fenced when capacity opens");
  assert.equal(registration?.executorCapabilities?.find(c => c.executorKind === "codex")?.maxConcurrentRuns, 1);
  assert.equal(registration?.executorCapabilities?.find(c => c.executorKind === "claude")?.maxConcurrentRuns, 3);
  assert.equal(events.find(e => e.type === "run.failed")?.type === "run.failed" &&
    (events.find(e => e.type === "run.failed") as Extract<DaemonNodeEvent, {type: "run.failed"}>).admissionRejected, "runtime-capacity");
  assert.equal(events.some(e => e.type === "run.completed" && e.commandId === "cmd_claude"), true);

  assert.equal(events.some((event) => event.type === "run.failed" && event.commandId === "cmd_busy_2"), true);
  assert.equal(events.some((event) => event.type === "run.completed" && event.commandId === "cmd_busy_1"), true);
});

test('text log retention bounds aggregate and completed-run files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-log-bounds-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { workspacePath: root, sandboxId: 'bounded', logDir: root,
    maxFileBytes: 1024, maxRunBytes: 2048, maxRunFiles: 3, maxQueueBytes: 4096 };
  const logger = createDaemonLogger(config);
  for (let i = 0; i < 20; i++) {
    logger.output({ stream: 'stderr', text: 'x'.repeat(300), runId: `run-${i}` });
    await logger.flush?.();
  }
  await logger.close?.();
  const { statSync } = await import('node:fs');
  const files = readdirSync(root).filter(name => name !== 'bounded.log' && name !== 'bounded.log.1');
  assert.ok(files.length <= 3, `retained ${files.length} run logs`);
  for (const name of readdirSync(root)) assert.ok(statSync(join(root, name)).size <= 2048, name);
});

for (const { batching, slowCapture } of [
  { batching: false, slowCapture: false },
  { batching: true, slowCapture: false },
  { batching: true, slowCapture: true },
]) test(`production output capture coalesces behind unacknowledged durable reports (batching=${batching}${slowCapture ? ', slow capture' : ''})`, async t => {
  const previousDrain = process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS;
  process.env.RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS = '250';
  t.after(() => restoreEnv('RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS', previousDrain));
  if (slowCapture) {
    const capture = TerminalOutbox.prototype.capture;
    let delayedKey: string | undefined;
    let durable: Promise<void>;
    t.mock.method(TerminalOutbox.prototype, 'capture', function (this: TerminalOutbox, event: Record<string, unknown>) {
      const persisted = capture.call(this, event);
      if (event.type !== 'run.output.batch') return persisted;
      const entries = event.entries as Array<{ sequence: number }>;
      const key = JSON.stringify([event.commandId, event.leaseId, entries[0]?.sequence]);
      if (delayedKey === undefined) {
        delayedKey = key;
        // Hold the first write receipt past the next buffer's latency timer.
        // Finishing capture must not masquerade as backend acknowledgement.
        durable = Promise.all([persisted, new Promise(resolve => setTimeout(resolve, 100))]).then(() => {});
      }
      return key === delayedKey ? durable : persisted;
    });
  }
  const root = mkdtempSync(join(tmpdir(), 'relay-capture-pressure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  const command = { ...runCommand('coalesced'), workspacePath: root };
  let served = false;
  const outputs = new Set<string>();
  const terminals: DaemonNodeEvent[] = [];
  const daemon = runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'sbx_test', userId: 'alice', token: 'node_token',
    workspacePath: root, stateDir: join(root, 'state'), logger: testLogger(), signal: stop.signal,
    pollIntervalMs: 5, shutdownGraceMs: 50,
    environment: fakeEnvironment({ exec: async (_cmd, args, options) => {
      if (!isInventoryProbe(args)) {
        for (let i = 0; i < 20; i++) {
          options?.stdoutRenderer?.('small output\n');
          await new Promise(resolve => setTimeout(resolve, 15));
        }
      }
      return { exit_code: 0, stdout: 'done', stderr: '' };
    } }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api') return jsonResponse({});
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse(batching ? { heartbeat: { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports', 'report-batches'] } } : {});
      if (path.endsWith('/commands')) { const commands = served ? [] : [command]; served = true; return jsonResponse({ commands }); }
      if (path.endsWith('/reports')) {
        const { reports } = await jsonBody<{ reports: Array<{ body: string }> }>(init);
        for (const report of reports) { const event = JSON.parse(report.body); if (event.type === 'run.output.batch') outputs.add(JSON.stringify(event.entries)); }
        return jsonResponse({}, 503);
      }
      if (path.endsWith('/events')) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        if (event.type === 'run.output.batch') { outputs.add(JSON.stringify(event.entries)); return jsonResponse({}, 503); }
        if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) { terminals.push(event); stop.abort(); }
        return jsonResponse({});
      }
      throw new Error(`unexpected URL ${path}`);
    },
  });
  await daemon;
  assert.equal(terminals[0]?.type, 'run.completed', JSON.stringify(terminals));
  assert.ok(outputs.size > 0, 'the agent must emit actual captured output');
  const retained = readdirSync(join(root, 'state', 'terminal-events')).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(root, 'state', 'terminal-events', name), 'utf8')))
    .filter(event => event.type === 'run.output.batch');
  assert.ok(retained.length <= 2, `captured ${retained.length} tiny batches behind failed delivery`);
});

test('failed production diagnostics back off without suppressing heartbeat probes', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-diagnostics-backoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  let diagnostics = 0;
  let heartbeats = 0;
  const warnings: string[] = [];
  const heartbeat = { intervalMs: 100, timeoutMs: 1000, features: ['durable-reports', 'transport-status'] };
  const timeout = setTimeout(() => stop.abort(), 2200);
  t.after(() => clearTimeout(timeout));
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'diagnostics-backoff', userId: 'alice', token: 'fixture',
    workspacePath: root, stateDir: join(root, 'state'), preflight: false,
    logger: { ...testLogger(), warn: (message, fields) => { warnings.push(`${message} ${fields?.error ?? ''}`); } },
    environment: fakeEnvironment(), signal: stop.signal, pollIntervalMs: 20,
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse({ heartbeat });
      if (path.endsWith('/commands')) return jsonResponse({ commands: [], heartbeat });
      if (path.endsWith('/heartbeat')) { heartbeats++; return jsonResponse({ heartbeat }); }
      if (path.endsWith('/transport')) {
        diagnostics++;
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) });
      }
      throw new Error(`Unexpected URL ${path}`);
    },
  });
  assert.equal(diagnostics, 1, 'a failed diagnostics upload must not retry every sample');
  assert.ok(heartbeats > 1, 'liveness probing must continue independently');
  assert.equal(warnings.filter(message => message.startsWith('Transport diagnostics')).length, 1);
  assert.ok(warnings.some(message => /ENOTFOUND/.test(message)));
});

for (const rejectedStart of [false, true]) test(`failed control acknowledgement cannot stall command polling (rejectedStart=${rejectedStart})`, { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-poll-control-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  const timer = setTimeout(() => stop.abort(), 400);
  t.after(() => clearTimeout(timer));
  let polls = 0;
  let reports = 0;
  const start = { ...runCommand('blocked-control'), workspacePath: root, workspaceLayout: 'project' as const, workspaceSubpath: '../escape' };
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'control-poll', userId: 'alice', token: 'fixture',
    workspacePath: root, stateDir: join(root, 'state'), preflight: false, pollIntervalMs: 10,
    environment: fakeEnvironment(), logger: testLogger(), signal: stop.signal,
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse({});
      if (path.endsWith('/commands')) {
        polls++;
        return jsonResponse({ commands: polls === 1 ? [rejectedStart ? start : {
          type: 'run.cancel', id: 'stop-control', commandId: start.id,
          sessionId: start.sessionId, runId: start.runId, agent: start.agent,
        }] : [] });
      }
      if (path.endsWith('/events')) { reports++; return jsonResponse({}, 503); }
      throw new Error(`Unexpected ${path}`);
    },
  });
  assert.ok(reports > 0, 'the failed report must actually be attempted');
  assert.ok(polls > 1, `only ${polls} poll while event ingestion is unavailable`);
  const pending = readdirSync(join(root, 'state', 'terminal-events')).filter(name => name.endsWith('.json'));
  assert.equal(pending.length, 1, 'the acknowledgement remains durable for recovery');
});

test('control-report capture failure protects storage without crashing command polling', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-control-capture-fault-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prior = process.env.RELAY_DAEMON_REPORT_STORAGE_BYTES;
  process.env.RELAY_DAEMON_REPORT_STORAGE_BYTES = '1';
  t.after(() => restoreEnv('RELAY_DAEMON_REPORT_STORAGE_BYTES', prior));
  const stop = new AbortController();
  t.after(() => stop.abort());
  const timeout = setTimeout(() => stop.abort(), 4000);
  t.after(() => clearTimeout(timeout));
  let polls = 0;
  const warnings: string[] = [];
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'control-capture-fault', userId: 'alice', token: 'fixture',
    workspacePath: root, stateDir: join(root, 'state'), preflight: false, pollIntervalMs: 10,
    environment: fakeEnvironment(), signal: stop.signal,
    logger: { ...testLogger(), error: message => warnings.push(message) },
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse({});
      if (path.endsWith('/commands')) {
        polls++;
        if (polls === 2) stop.abort();
        return jsonResponse({ commands: polls === 1 ? [{ type: 'run.cancel', id: 'cancel', commandId: 'target', sessionId: 's', runId: 'r', agent: 'codex' }] : [] });
      }
      throw new Error('No report may be sent without durable capture');
    },
  });
  assert.ok(polls > 1);
  assert.ok(warnings.includes('cancel acknowledgement capture failed'));
});

test('malformed command poll replies retry without draining an active run', { timeout: 5_000 }, async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'relay-malformed-poll-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  let started!: () => void;
  const executing = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const released = new Promise<void>(resolve => { finish = resolve; });
  const events: DaemonNodeEvent[] = [];
  let polls = 0;
  const replies: unknown[] = [
    { commands: [{ ...runCommand('malformed-poll-run'), workspacePath: workspace }] },
    { commands: {} },
    { commands: [null] },
    { commands: [], heartbeat: { commandLeases: [null] } },
  ];
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'malformed-poll', userId: 'alice', token: 'fixture',
    workspacePath: workspace, pollIntervalMs: 1, preflight: false, signal: stop.signal, logger: testLogger(),
    environment: fakeEnvironment({ exec: async (_cmd, args, options) => {
      if (!isInventoryProbe(args)) {
        started();
        await Promise.race([released, new Promise<void>(resolve => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        })]);
      }
      return { exit_code: 0, stdout: '', stderr: '' };
    } }),
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return jsonResponse({});
      if (path.endsWith('/commands')) {
        const reply = polls++;
        if (reply > 0) await executing;
        if (reply < replies.length) return jsonResponse(replies[reply]);
        finish();
        return jsonResponse({ commands: [] });
      }
      if (path.endsWith('/events')) {
        const event = await jsonBody<DaemonNodeEvent>(init);
        events.push(event);
        if (event.type === 'run.completed') stop.abort();
        return jsonResponse({ ok: true });
      }
      throw Error(`unexpected URL ${url}`);
    },
  });
  assert.ok(polls > replies.length);
  assert.deepEqual(events.filter(event => ['run.completed', 'run.failed', 'run.cancelled'].includes(event.type))
    .map(event => event.type), ['run.completed']);
});

test('an unexpected fatal poll response drains active execution before rejecting', { timeout: 5_000 }, async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'relay-fatal-poll-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  let started!: () => void;
  const executing = new Promise<void>(resolve => { started = resolve; });
  let cancelled = false;
  let closed = false;
  let delivered = false;
  const events: DaemonNodeEvent[] = [];
  const environment = fakeEnvironment({ exec: async (_cmd, args, options) => {
    if (isInventoryProbe(args)) return { exit_code: 0, stdout: '', stderr: '' };
    started();
    await new Promise<void>(resolve => {
      if (options?.signal?.aborted) resolve();
      else options?.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    cancelled = true;
    return { exit_code: 0, stdout: '', stderr: '' };
  } });
  environment.close = async () => { closed = true; };
  await assert.rejects(runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'fatal-poll', userId: 'alice',
    workspacePath: workspace, token: 'node_token', pollIntervalMs: 1, rejectionGraceMs: 0,
    preflight: false, shutdownGraceMs: 1_000, logger: testLogger(), environment,
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) return delivered
        ? jsonResponse({ error: 'forbidden' }, 403) : jsonResponse({ ok: true });
      if (path.endsWith('/commands')) {
        if (!delivered) { delivered = true; return jsonResponse({ commands: [{ ...runCommand('fatal-poll-run'), workspacePath: workspace }] }); }
        await executing;
        return jsonResponse({ error: 'forbidden' }, 403);
      }
      if (path.endsWith('/events')) {
        events.push(await jsonBody<DaemonNodeEvent>(init));
        return jsonResponse({ ok: true }, 202);
      }
      throw Error(`unexpected URL ${url}`);
    },
  }), /403/);
  assert.equal(cancelled, true);
  assert.equal(closed, true);
  assert.ok(events.some(event => event.type === 'run.cancelled'));
});

test('an unexpected terminal replay failure drains and rejects so the service can restart', { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-replay-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.after(() => stop.abort());
  const failure = new Error('replay failed unexpectedly');
  t.mock.method(TerminalOutbox.prototype, 'replay', async () => { throw failure; });
  let closed = false;
  let stopped = false;
  const environment = fakeEnvironment();
  environment.close = async () => { closed = true; };
  await assert.rejects(runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'replay-failure', userId: 'alice', token: 'fixture',
    workspacePath: root, stateDir: join(root, 'state'), preflight: false, signal: stop.signal,
    logger: testLogger(), environment,
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/daemon-node-registrations')) {
        const body = await jsonBody<DaemonNodeRegistration>(init);
        if (body.status === 'stopped') stopped = true;
        return jsonResponse({});
      }
      if (path.endsWith('/commands')) return jsonResponse({ commands: [] });
      throw Error(`unexpected URL ${url}`);
    },
  }), { message: 'terminal replay stopped', cause: failure });
  assert.equal(stopped, true);
  assert.equal(closed, true);
});

test("a damaged admission shard leaves an unrelated run and polling active", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-damaged-admission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const working = { ...runCommand("healthy-admission"), workspacePath: root };
  const damaged = { ...runCommand("damaged-admission"), workspacePath: root };
  const cancelDamaged: DaemonNodeCommand = {
    ...damaged, type: "run.cancel", id: "cancel-damaged-admission",
    commandId: damaged.id, reason: "Test cancellation",
  };
  const bucket = createHash("sha256").update(damaged.id).digest("hex").slice(0, 3);
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let polls = 0;
  let runs = 0;
  let completed = false;
  const reports: DaemonNodeEvent[] = [];
  const watchdog = setTimeout(() => { release(); started(); stop.abort(); }, 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "damaged-admission", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 1,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment({ ensure: async (_agent, signal, workspace) => {
        if (!workspace) return;
        runs++;
        started();
        await running;
        signal?.throwIfAborted();
      }}), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (++polls === 1) return jsonResponse({ commands: [working] });
          if (polls === 2) {
            await ready;
            writeFileSync(join(root, "admissions", `${bucket}.fences`), Buffer.from([1]));
            return jsonResponse({ commands: [damaged, cancelDamaged] });
          }
          release();
          return jsonResponse({ commands: [] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          reports.push(event);
          if (event.type === "run.completed" && event.commandId === working.id) {
            completed = true;
            setImmediate(() => stop.abort());
          }
        }
        return jsonResponse({});
      },
    });
    assert.equal(completed, true);
    assert.equal(runs, 1);
    assert.ok(polls >= 3);
    assert.ok(reports.every(event => !("commandId" in event) || event.commandId !== damaged.id));
  } finally {
    clearTimeout(watchdog);
  }
});

test("a failed start redelivery uses the idle poll delay and healthy work keeps draining", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-admission-poll-throttle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const damaged = { ...runCommand("throttled-admission"), workspacePath: root };
  const healthy = { ...runCommand("healthy-admission-burst"), workspacePath: root };
  const bucket = createHash("sha256").update(damaged.id).digest("hex").slice(0, 3);
  mkdirSync(join(root, "admissions"));
  writeFileSync(join(root, "admissions", `${bucket}.fences`), Buffer.from([1]));
  new ExecutionJournal(join(root, "executions")).prepare(damaged);
  const polls: number[] = [];
  let completed = false;
  const stopIfDone = () => { if (completed && polls.length >= 3) setImmediate(() => stop.abort()); };
  const watchdog = setTimeout(() => stop.abort(), 3_500);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "admission-poll-throttle", workspaceId: "fixture", token: "fixture",
      workspacePath: root, stateDir: root, preflight: false, shutdownGraceMs: 50, signal: stop.signal,
      logger: testLogger(), environment: { ...fakeEnvironment(), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          polls.push(performance.now());
          stopIfDone();
          const commands = polls.length === 1 ? [damaged] : polls.length === 2 ? [damaged, healthy] : [];
          return jsonResponse({ commands });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.completed" && event.commandId === healthy.id) {
            completed = true;
            stopIfDone();
          }
        }
        return jsonResponse({});
      },
    });
    assert.ok(completed);
    assert.ok(polls.length >= 3);
    assert.ok(polls[1] - polls[0] >= 900, "a refused start alone must use the idle delay");
    assert.ok(polls[2] - polls[1] < 900, "accepted work must keep the burst moving");
  } finally {
    clearTimeout(watchdog);
  }
});

test("failed workspace status delivery leaves the run free to execute", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-workspace-status-outage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const command = { ...runCommand("workspace-status-outage"), workspacePath: root, reportWorkspaceStatus: true };
  let delivered = false;
  let completed = false;
  let statusPosts = 0;
  const watchdog = setTimeout(() => stop.abort(), 1_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "workspace-status-outage", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 1,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(),
      environment: { ...fakeEnvironment(), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (delivered) return jsonResponse({ commands: [] });
          delivered = true;
          return jsonResponse({ commands: [command] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.workspace") {
            statusPosts++;
            return jsonResponse({}, 503);
          }
          if (event.type === "run.completed") {
            completed = true;
            setImmediate(() => stop.abort());
          }
        }
        return jsonResponse({});
      },
    });
    assert.ok(statusPosts > 0);
    assert.equal(completed, true);
  } finally {
    clearTimeout(watchdog);
  }
});

test("an executing run clears a recorded workspace wait after a transient outage", { timeout: 7_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-workspace-clear-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const first = { ...runCommand("holding-workspace"), workspacePath: root, reportWorkspaceStatus: true };
  const second = { ...first, id: "waiting-workspace", runId: "waiting-workspace", reportExecutionStarted: true };
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstRun = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondRun = new Promise<void>(resolve => { releaseSecond = resolve; });
  let executions = 0;
  let delivered = false;
  let waiting = false;
  let executing = false;
  let rejectedClear = false;
  let clearedWhileExecuting = false;
  const watchdog = setTimeout(() => { releaseFirst(); releaseSecond(); stop.abort(); }, 5_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "workspace-clear", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(), environment: { ...fakeEnvironment({
        exec: async (_cmd, args) => {
          if (!isInventoryProbe(args)) await (++executions === 1 ? firstRun : secondRun);
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      }), sandboxMode: "boxlite" },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/commands")) {
          if (delivered) return jsonResponse({ commands: [] });
          delivered = true;
          return jsonResponse({ commands: [first, second] });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if ("commandId" in event && event.commandId === second.id) {
            if (event.type === "run.executing") executing = true;
            if (event.type === "run.workspace" && event.waiting) {
              waiting = true;
              releaseFirst();
            } else if (event.type === "run.workspace" && !rejectedClear) {
              rejectedClear = true;
              return new Response("Temporary outage", { status: 503, headers: { "Retry-After": "3" } });
            } else if (event.type === "run.workspace") {
              clearedWhileExecuting = waiting && executing;
              releaseSecond();
            }
            if (event.type === "run.completed") setImmediate(() => stop.abort());
          }
        }
        return jsonResponse({});
      },
    });
    assert.equal(clearedWhileExecuting, true);
  } finally {
    clearTimeout(watchdog);
  }
});

test("a timed-out host recovery probe keeps the Computer online and rechecks the run", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-host-recovery-deadline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = new ExecutionJournal(join(root, "executions"));
  const command = runCommand("host-recovery-deadline");
  journal.record(command);
  journal.attach(command.id, { processGroup: 4242 });
  const stop = new AbortController();
  let probes = 0;
  let firstProbe: AbortSignal | undefined;
  let registeredJournal: string[] | undefined;
  let polls = 0;
  const cancelled: string[] = [];
  const watchdog = setTimeout(() => stop.abort(), 2_000);
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "host-recovery-deadline", workspaceId: "fixture",
      token: "fixture", workspacePath: root, stateDir: root, preflight: false, pollIntervalMs: 5,
      shutdownGraceMs: 50, signal: stop.signal, logger: testLogger(), exitRecoveryTimeoutMs: 40, exitRecheckIntervalMs: 40,
      environment: { ...fakeEnvironment(), proveExited: async (records, signal) => {
        if (++probes === 1) firstProbe = signal;
        if (probes <= 2) return new Promise(() => {});
        return records.map(record => record.id);
      } },
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/daemon-node-registrations")) {
          const body = JSON.parse(String(init?.body));
          if (body.status !== "stopped") registeredJournal = body.journaledCommandIds;
        }
        if (path.endsWith("/commands")) polls++;
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          if (event.type === "run.cancelled") {
            cancelled.push(event.commandId);
            setImmediate(() => stop.abort());
          }
        }
        return jsonResponse({ commands: [] });
      },
    });
    assert.equal(firstProbe?.aborted, true);
    assert.deepEqual(registeredJournal, [command.id]);
    assert.ok(polls > 0);
    assert.deepEqual(cancelled, [command.id]);
    assert.equal(journal.has(command.id), false);
  } finally {
    clearTimeout(watchdog);
  }
});

for (const outcome of ["abort", "deadline"] as const) test(`a stalled BoxLite recovery ends on ${outcome} and preserves its journal`, { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-stalled-exit-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = new ExecutionJournal(join(root, "executions"));
  const command = runCommand("stalled-exit-recovery");
  journal.record(command);
  const stop = new AbortController();
  let release!: (ids: string[]) => void;
  const recovery = new Promise<string[]>(resolve => { release = resolve; });
  let probing!: () => void;
  const started = new Promise<void>(resolve => { probing = resolve; });
  let closed = false;
  let requests = 0;
  const daemon = runRelayDaemon({
    backendUrl: "http://relay.test", sandboxId: "stalled-exit-recovery", workspaceId: "fixture",
    token: "fixture", workspacePath: root, stateDir: root, preflight: false,
    signal: stop.signal, logger: testLogger(), exitRecoveryTimeoutMs: outcome === "deadline" ? 100 : undefined,
    environment: {
      ...fakeEnvironment(), sandboxMode: "boxlite",
      proveExited: () => { probing(); return recovery; },
      close: async () => { closed = true; },
    },
    fetchFn: async () => { requests++; return jsonResponse({}); },
  });
  try {
    await started;
    if (outcome === "abort") {
      stop.abort();
      assert.equal(await Promise.race([daemon.then(() => "stopped"), sleep(500, "still waiting")]), "stopped");
    } else {
      await assert.rejects(daemon, /Journaled execution recovery timed out/);
    }
    assert.equal(closed, true);
    assert.equal(requests, 0);
    assert.equal(journal.has(command.id), true);
  } finally {
    stop.abort();
    release([command.id]);
    await daemon.catch(() => undefined);
  }
});


test("parallel project runs retain their own verdicts and next steps", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-project-parallel-")));
  const stop = new AbortController();
  const events: DaemonNodeEvent[] = [];
  const controls: string[] = [];
  let served = false;
  let bothStarted!: () => void;
  const started = new Promise<void>(resolve => { bothStarted = resolve; });
  const commands = ["a", "b"].map(id => ({
    ...runCommand(`cmd_parallel_${id}`), sessionId: `session_${id}`, runId: `run_${id}`,
    workspacePath: root, workspaceLayout: "project" as const, workspaceSubpath: "projects/shared",
    state: { ...initialAgentState("parallel work"), round_result_file: ".relay/round-result.json", next_steps_file: ".relay/next-steps.json" },
  }));
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice",
      workspacePath: root, token: "node_token", pollIntervalMs: 5, maxConcurrentRuns: 2,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), logger: testLogger(),
      environment: fakeEnvironment({ exec: async (_cmd, args) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const prompt = args?.join(" ") ?? "";
        const result = /When you stop, write `([^`]+)`/.exec(prompt)?.[1];
        const steps = /At the end of this turn, write `([^`]+)`/.exec(prompt)?.[1];
        const runId = /Include "runId": "([^"\n]+)"/.exec(prompt)?.[1];
        assert.ok(result && steps && runId, prompt);
        mkdirSync(join(root, "projects/shared/.relay"), { recursive: true });
        assert.equal(result, join(root, "projects/shared/.relay", `round-result-${createHash("sha256").update(runId).digest("hex")}.json`));
        writeFileSync(result, JSON.stringify({ runId, status: "done", note: runId, work: { status: "done", evidence: [runId] } }));
        writeFileSync(steps, JSON.stringify({ nextSteps: [`Follow up ${runId}`] }));
        controls.push(result, steps);
        if (controls.length === 4) bothStarted();
        await started;
        return { exit_code: 0, stdout: "done\n", stderr: "" };
      } }),
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api") return jsonResponse({ name: "Relay backend" });
        if (path === "/api/v1/daemon-node-registrations") return jsonResponse({ ok: true });
        if (path.endsWith("/commands")) {
          if (served) return jsonResponse({ commands: [] });
          served = true; return jsonResponse({ commands });
        }
        if (path.endsWith("/events")) {
          const event = await jsonBody<DaemonNodeEvent>(init);
          events.push(event);
          if (events.filter(e => e.type === "run.completed" || e.type === "run.failed").length === 2) stop.abort();
          return jsonResponse({ ok: true }, 202);
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    const completed = events.filter(e => e.type === "run.completed");
    assert.equal(completed.length, 2, JSON.stringify(events));
    assert.equal(new Set(controls).size, 4);
    for (const event of completed) {
      assert.equal(event.roundResult?.note, event.runId);
      assert.deepEqual(event.roundResult?.work, { status: "done", evidence: [event.runId] });
      assert.deepEqual(event.nextSteps, [`Follow up ${event.runId}`]);
    }
    for (const path of controls) assert.equal(existsSync(path), false);
  } finally {
    stop.abort(); bothStarted();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ["linked", "node-root", "boxlite"] as const) {
  for (const report of ["present", "failed", "missing", "optional", "unrequested"] as const) {
    test(`control report uses execution path and warns only when expected (${mode}, ${report})`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-control-path-")));
      const node = join(root, "node");
      const linked = join(root, "linked project");
      const otherCwd = join(root, "other-cwd");
      for (const path of [node, linked, otherCwd]) mkdirSync(path);
      const links = new ProjectLinkRegistry([root], [node]);
      links.link("links/project", linked);
      const sandboxMode = mode === "boxlite" ? "boxlite" : "none";
      const manager = new ThreadWorkspaceManager(node, sandboxMode, links);
      const host = mode === "linked" ? linked : node;
      const execution = mode === "boxlite" ? "/workspace" : host;
      const command: DaemonNodeRunCommand = {
        ...runCommand(), workspacePath: node, agent: "opencode",
        workspaceLayout: mode === "linked" ? "project" : "node-root",
        ...(mode === "linked" ? { workspaceSubpath: "links/project" } : {}),
        state: { ...initialAgentState("report"), optional_completion_report: report === "optional", ...(report !== "unrequested" ? { round_result_file: ".relay/round-result.json", next_steps_file: ".relay/next-steps.json" } : {}) },
      };
      const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const environment = fakeEnvironment({ exec: async (_cmd, args) => {
        if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
        const prompt = args?.join(" ") ?? "";
        if (report !== "unrequested") {
          const file = /(?:When you stop|For a control decision or required handoff), write `([^`]+)`/.exec(prompt)?.[1];
          const steps = /At the end of this turn, write `([^`]+)`/.exec(prompt)?.[1];
          assert.ok(file && steps, prompt);
          const paths = mode === "boxlite" ? posix : { dirname, join };
          for (const controlPath of [file, steps]) {
            assert.equal(paths.dirname(controlPath), paths.join(execution, ".relay"));
          }
          if (report === "present" || report === "failed") {
            // Emulate a tool resolving against a different cwd. BoxLite maps
            // the absolute guest path back to the mounted host workspace.
            const target = mode === "boxlite" ? join(host, file.slice("/workspace/".length)) : resolve(otherCwd, file);
            const next = mode === "boxlite" ? join(host, steps.slice("/workspace/".length)) : resolve(otherCwd, steps);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, JSON.stringify({ runId: command.runId, status: "done", note: "private report", work: { status: "done", evidence: ["checked linked cwd"] } }));
            writeFileSync(next, JSON.stringify({ nextSteps: ["Review changes"] }));
          }
        }
        return { exit_code: report === "failed" ? 1 : 0, stdout: "done", stderr: "" };
      } });
      const runtime: DaemonExecutionEnvironment = { ...environment, sandboxMode: mode === "boxlite" ? "boxlite" : "none" };
      try {
        const event = await executeCommand("http://relay.test", "sbx_test", "node_token", command,
          async () => jsonResponse({ ok: true }),
          { ...testLogger(), warn: (message, fields) => { warnings.push({ message, fields }); } },
          node, manager, runtime);
        assert.equal(event.type, "run.completed");
        if (event.type !== "run.completed") return;
        const missing = warnings.filter(warning => warning.message === "round result missing");
        assert.equal(missing.length, report === "missing" ? 1 : 0, JSON.stringify(warnings));
        if (report === "missing") {
          const relative = mode === "linked" ? `.relay/round-result-${createHash("sha256").update(command.runId).digest("hex")}.json` : ROUND_RESULT_RELATIVE_PATH;
          assert.equal(missing[0].fields?.path, join(host, relative));
          assert.equal(missing[0].fields?.runId, command.runId);
        }
        assert.equal(event.exitCode, report === "failed" ? 1 : 0);
        if (report === "present" || report === "failed") {
          assert.deepEqual(event.roundResult?.work, { status: "done", evidence: ["checked linked cwd"] });
          assert.equal(event.roundResult?.runId, command.runId);
          assert.deepEqual(event.nextSteps, ["Review changes"]);
        } else assert.equal(event.roundResult, undefined);
        assert.doesNotMatch(JSON.stringify(warnings), /private report|checked linked cwd/);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}

for (const loss of ["before receipt", "after acceptance"] as const) {
  test(`terminal delivery retries preserve complete reports (${loss})`, { timeout: 10_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-report-retry-")));
    const stop = new AbortController();
    const attempts: DaemonNodeEvent[] = [];
    const accepted = new Map<string, DaemonNodeEvent>();
    let served = false;
    let runs = 0;
    const command = { ...runCommand(), workspacePath: root, workspaceLayout: "node-root" as const,
      state: { ...initialAgentState("report"), round_result_file: ".relay/round-result.json" } };
    try {
      await runRelayDaemon({
        backendUrl: "http://relay.test", sandboxId: "sbx_test", userId: "alice", token: "node_token",
        workspacePath: root, stateDir: join(root, "state"), pollIntervalMs: 5,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]), logger: testLogger(),
        environment: fakeEnvironment({ exec: async (_cmd, args) => {
          if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
          runs++;
          const file = /When you stop, write `([^`]+)`/.exec(args?.join(" ") ?? "")?.[1];
          assert.equal(file, join(root, ".relay/round-result.json"));
          mkdirSync(dirname(file!), { recursive: true });
          writeFileSync(file!, JSON.stringify({ runId: command.runId, status: "done", work: { status: "done", evidence: ["retry regression passed"] } }));
          return { exit_code: 0, stdout: "done", stderr: "" };
        } }),
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/commands")) {
            if (served) return jsonResponse({ commands: [] });
            served = true; return jsonResponse({ commands: [command] });
          }
          if (path.endsWith("/events")) {
            const event = await jsonBody<DaemonNodeEvent>(init);
            if (event.type === "run.completed") {
              attempts.push(event);
              if (attempts.length === 1) {
                if (loss === "after acceptance") accepted.set(event.runId, event);
                throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
              }
              if (accepted.has(event.runId)) assert.deepEqual(event, accepted.get(event.runId));
              accepted.set(event.runId, event);
              stop.abort();
            }
          }
          return jsonResponse({ ok: true }, 202);
        },
      });
      assert.equal(runs, 1);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0], attempts[1]);
      assert.equal(accepted.size, 1);
      const event = attempts[1];
      assert.equal(event.type, "run.completed");
      if (event.type === "run.completed") {
        assert.deepEqual(event.roundResult, { runId: command.runId, status: "done", work: { status: "done", evidence: ["retry regression passed"] } });
      }
    } finally { stop.abort(); rmSync(root, { recursive: true, force: true }); }
  });
}

test("a rejected personal load sample leaves heartbeat and command polling alive", { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-live-load-"));
  const stop = new AbortController();
  const heartbeat = { intervalMs: 200, timeoutMs: 3000, features: ["computer-load"] };
  const deadline = setTimeout(() => stop.abort(), 12000);
  let authorized = false, sampled = false, leaked = false, beatAfter = false, pollAfter = false;
  try {
    await runRelayDaemon({
      backendUrl: "http://relay.test", sandboxId: "load", token: "fixture",
      workspacePath: root, stateDir: root, signal: stop.signal, logger: testLogger(), environment: fakeEnvironment(),
      pollIntervalMs: 100,
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/daemon-nodes/load/load")) {
          authorized = new Headers(init?.headers).get("authorization") === "Bearer fixture";
          const value = JSON.parse(String(init?.body));
          sampled = value.cpuPercent >= 0 && value.cpuPercent <= 100 && value.totalBytes > 0
            && value.usedBytes >= 0 && value.usedBytes <= value.totalBytes && !("memoryPressure" in value);
          return new Response(null, { status: 401 });
        }
        if (String(init?.body).includes("cpuPercent")) leaked = true;
        if (path.endsWith("/daemon-node-registrations")) return jsonResponse({ heartbeat, computerId: "device:user:host" });
        if (sampled && path.endsWith("/heartbeat")) beatAfter = true;
        if (sampled && path.endsWith("/commands")) pollAfter = true;
        if (beatAfter && pollAfter) stop.abort();
        return jsonResponse({ heartbeat, commands: [] });
      },
    });
    assert.ok(authorized && sampled && beatAfter && pollAfter);
    assert.equal(leaked, false);
  } finally {
    clearTimeout(deadline);
    stop.abort();
    rmSync(root, { recursive: true, force: true });
  }
});

test('slow diagnostics and long polls allow response latency while local sampling continues', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-slow-transport-'));
  const stop = new AbortController();
  const deadline = setTimeout(() => stop.abort(), 8500);
  t.after(() => { clearTimeout(deadline); stop.abort(); rmSync(root, { recursive: true, force: true }); });
  const heartbeat = { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports', 'transport-status'] };
  const warnings: string[] = [];
  let uploads = 0, polls = 0, sampled = false;
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'slow-transport', token: 'fixture',
    workspacePath: root, stateDir: root, signal: stop.signal, commandPollWaitMs: 3000,
    environment: fakeEnvironment(), preflight: false,
    logger: { ...testLogger(), warn: message => { warnings.push(message); } },
    fetchFn: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/transport')) {
        uploads++;
        const observed = JSON.parse(String(init?.body)).observedAt;
        await new Promise(resolve => setTimeout(resolve, 2400));
        sampled = JSON.parse(readFileSync(join(root, 'transport-diagnostics.json'), 'utf8')).observedAt > observed;
        init!.signal!.throwIfAborted();
      }
      if (path.endsWith('/commands')) {
        if (++polls === 1) {
          await new Promise(resolve => setTimeout(resolve, 5400));
          init!.signal!.throwIfAborted();
        }
        stop.abort();
        return jsonResponse({ commands: [], heartbeat });
      }
      return jsonResponse({ heartbeat });
    },
  });
  assert.deepEqual(warnings.filter(message => /Transport diagnostics|command poll failed/.test(message)), []);
  assert.equal(polls, 1);
  assert.equal(uploads, 1);
  assert.ok(sampled);
});

for (const failure of ['socket', 'timeout']) for (const drops of [1, 2]) test(`a long poll gets one immediate probe before outage handling (${failure}, ${drops} failures)`, { timeout: 8000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-poll-socket-'));
  const stop = new AbortController();
  t.after(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });
  const waits: string[] = [];
  const warnings: unknown[] = [];
  const heartbeat = { intervalMs: 6000, timeoutMs: 30000, features: ['durable-reports'] };
  await runRelayDaemon({
    backendUrl: 'http://relay.test', sandboxId: 'socket-probe', token: 'fixture',
    workspacePath: root, stateDir: root, signal: stop.signal, preflight: false, pollIntervalMs: 1,
    environment: fakeEnvironment(),
    logger: { ...testLogger(), warn: (message, fields) => {
      if (message === 'command poll failed; retrying') warnings.push(fields?.error);
    } },
    fetchFn: async url => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/commands')) {
        waits.push(parsed.searchParams.get('waitSeconds')!);
        if (waits.length <= drops) {
          if (failure === 'timeout') throw new DOMException('Operation timed out', 'TimeoutError');
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
        }
        if (waits.length === drops + 2) stop.abort();
        return jsonResponse({ commands: [], heartbeat });
      }
      return jsonResponse({ heartbeat });
    },
  });
  assert.deepEqual(waits, ['20', ...Array(drops).fill('0'), '15']);
  assert.equal(warnings.length, drops - 1);
  if (drops === 2) assert.match(String(warnings[0]), failure === 'socket' ? /UND_ERR_SOCKET/ : /timed out/);
  const journal = join(root, 'transport.json');
  assert.equal(existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')).attempts : 0, drops - 1);
});

for (const driver of ["codex", "opencode", "grok"] as const) test(`a native ${driver} goal returns the final adapter status without a resumable session`, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-native-goal-")));
  const previous = process.env;
  process.env = { ...previous, RELAY_AGENT_HOME: root, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_LOCAL_PERMISSION_POLICY: "native" };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const goal = { driver, goalId: "g1", iteration: 1, evaluate: true,
    criteria: ["Check CSV"], deadlineMs: Date.now() + 60_000 };
  const command: DaemonNodeRunCommand = { ...runCommand(), agent: driver, workspacePath: root,
    state: { ...initialAgentState("Check CSV"), goal_mode: goal } };
  const runtime = fakeEnvironment({ exec: async (_cmd, args) => {
    if (isInventoryProbe(args)) return { exit_code: 0, stdout: "", stderr: "" };
    assert.match(args?.join(" ") ?? "", /--goal/);
    const stdout = [
      driver === "codex" ? { type: "thread.started", thread_id: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d" }
        : { type: "relay.runtime.session", session_id: "test-session-12345678" },
      { type: "turn.started" }, { type: "turn.completed" }, { type: "relay.goal", status: "complete" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n";
    return { exit_code: 0, stdout, stderr: "" };
  } });
  const run = () => executeCommand("http://relay.test", "sbx_test", "node_token", command,
    async () => jsonResponse({ ok: true }), testLogger(), root, new ThreadWorkspaceManager(root, "none"), runtime);
  const event = await run();
  assert.equal(event.type, "run.completed");
  if (event.type === "run.completed") {
    assert.equal(event.nativeGoalStatus, "complete");
    assert.equal(event.runtimeSessionId, undefined);
  }
  goal.deadlineMs = Date.now() - 1;
  await assert.rejects(run, /deadline/);
});

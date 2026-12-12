import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { agentHealthStatusFor, createBoxliteEnvironment, type DaemonLogger } from "../src/index.js";
import { BoxliteRuntimeOwner, ensureAgentReady } from "../src/sandbox-session.js";
import { acquireBoxliteHomeLock } from "../src/box.js";
import { BoxLiteExecutionManager, type ExecutionManager } from "../src/execution.js";
import { runtimeConversationMount } from "../src/runtime-conversations.js";

test("BoxLite transfers a large prompt into private guest storage over stdin", async () => {
  const manager = new BoxLiteExecutionManager();
  const text = "\"界\n".repeat(30_000);
  const path = "/tmp/relay-prompt-fixture.txt";
  const chunks: Buffer[] = [];
  const written = Promise.withResolvers<{ exitCode: number }>();
  const eof = { next: async () => null };
  manager.setActiveSandbox({
    name: "box",
    raw: {
      async exec(command: string, args: string[]) {
        assert.equal(command, "bash");
        assert.ok(args[1]?.includes(path));
        assert.ok(Buffer.byteLength(args[1] ?? "") < 4096);
        return {
          stdout: async () => eof,
          stderr: async () => eof,
          wait: () => written.promise,
          stdin: async () => ({
            write: async (chunk: Buffer) => { chunks.push(chunk); },
            close: async () => { written.resolve({ exitCode: 0 }); },
          }),
        };
      },
    },
  });
  await manager.writePromptInput(path, text);
  assert.ok(chunks.length > 1);
  assert.equal(Buffer.concat(chunks).toString("utf8"), text);
});

test("the daemon environment reuses one native runtime across thread workspace switches", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-runtime-lifecycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "runtime");
  let created = 0;
  let shutdowns = 0;
  const native = { shutdown: async () => { shutdowns++; }, close() {} };
  const owner = new BoxliteRuntimeOwner(home, async () => {
    if (++created > 1) throw new Error("Another BoxliteRuntime is already using directory");
    return native;
  });
  const mounts: string[] = [];
  const conversationMounts: Array<string | undefined> = [];
  let helpProbes = 0;
  let authWrites = 0;
  let pauseAuth: Promise<void> | undefined;
  const manager = {
    ensureImage: () => "/unused-rootfs",
    createSandbox: async (runtime, input) => {
      assert.equal(runtime, native);
      mounts.push(input.volumes[0]!.hostPath);
      conversationMounts.push(input.volumes[1]?.hostPath);
      return { name: input.boxName, raw: {} };
    },
    setActiveSandbox() {},
    stopActiveSandbox: async () => {},
    removeSandbox: async () => {},
    prepareWorkspace: async () => [501, 20],
    prepareAgentAuth: async () => { authWrites++; await pauseAuth; },
    prepareAgentSkills: async () => {},
    execStream: async () => { throw new Error("unused"); },
    runShell: async (command) => {
      if (!command.includes("pi --help")) return { exit_code: 0, stdout: "", stderr: "" };
      helpProbes++;
      return { exit_code: 0, stdout: "  --mode <mode>", stderr: "" };
    },
  } as ExecutionManager;
  const logger = {
    info() {}, warn() {}, error() {}, output() {},
  } satisfies DaemonLogger;
  const environment = createBoxliteEnvironment("sandbox-a", root, logger, {
    boxliteHome: home,
    executionManager: manager,
    runtimeOwner: owner,
  });
  for (const name of ["thread-a", "thread-b", "thread-a"]) {
    const workspace = join(root, name);
    mkdirSync(workspace, { recursive: true });
    const lease = await environment.acquireWorkspace(workspace);
    await lease.ensureAgentReady("codex");
    const before = authWrites;
    await environment.ensureAgentReady("codex");
    assert.equal(authWrites, before, "discovery cannot rewrite a running agent's credentials");
    assert.equal(await lease.piOutputMode?.(), "json");
    assert.equal(await lease.piOutputMode?.(), "json");
    lease.release();
    const gate = Promise.withResolvers<void>();
    pauseAuth = gate.promise;
    const discovery = environment.ensureAgentReady("codex");
    const next = await environment.acquireWorkspace(workspace);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(authWrites, before + 1);
    const cancel = new AbortController();
    const waiting = next.ensureAgentReady("codex", cancel.signal);
    cancel.abort();
    await assert.rejects(waiting, /aborted/);
    gate.resolve();
    await discovery;
    pauseAuth = undefined;
    await next.ensureAgentReady("codex");
    next.release();
    assert.equal(shutdowns, 0);
    assert.throws(() => acquireBoxliteHomeLock(home), /Another Relay orchestrator/);
  }
  assert.deepEqual(mounts, ["thread-a", "thread-b", "thread-a"].map(name => join(root, name)));
  assert.equal(dirname(conversationMounts[0]!), join(home, "relay-runtime-conversations"));
  assert.notEqual(conversationMounts[0], conversationMounts[1]);
  assert.equal(conversationMounts[2], conversationMounts[0]);
  assert.notEqual(conversationMounts[0], runtimeConversationMount(home, join(root, "thread-a"), "sandbox-b").hostPath);
  const ephemeral = join(root, "ephemeral");
  mkdirSync(ephemeral);
  (await environment.acquireWorkspace(ephemeral, undefined, true)).release();
  assert.equal(conversationMounts[3], undefined);
  assert.equal(created, 1);
  assert.equal(helpProbes, 3, "one help check for each guest boot");
  await environment.close();
  await environment.close();
  assert.equal(shutdowns, 1);
  await assert.rejects(owner.get(), /closed/);
  assert.throws(() => acquireBoxliteHomeLock(home), /Another Relay orchestrator/);
});

test("a stalled BoxLite auth setup times out without freeing its guest", { timeout: 5_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-runtime-probe-deadline-"));
  const first = join(root, "first");
  const next = join(root, "next");
  mkdirSync(first);
  mkdirSync(next);
  const timeout = process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS;
  process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS = "20";
  t.after(() => {
    if (timeout === undefined) delete process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS;
    else process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS = timeout;
    rmSync(root, { recursive: true, force: true });
  });
  const auth = Promise.withResolvers<void>();
  const home = join(root, "runtime");
  const mounts: string[] = [];
  let probes = 0;
  let authSignal: AbortSignal | undefined;
  const environment = createBoxliteEnvironment("sandbox-a", first, {
    info() {}, warn() {}, error() {}, output() {},
  }, {
    boxliteHome: home,
    runtimeOwner: new BoxliteRuntimeOwner(home, async () => ({})),
    executionManager: {
      ensureImage: () => "/unused-rootfs",
      createSandbox: async (_runtime, input) => {
        mounts.push(input.volumes[0]!.hostPath);
        return { name: input.boxName, raw: {} };
      },
      setActiveSandbox() {},
      stopActiveSandbox: async () => {},
      removeSandbox: async () => {},
      prepareWorkspace: async () => [501, 20],
      prepareAgentAuth: async (_agents, signal) => { authSignal = signal; await auth.promise; },
      prepareAgentSkills: async () => {},
      execStream: async () => { throw new Error("unused"); },
      runShell: async () => { probes++; return { exit_code: 0, stdout: "", stderr: "" }; },
    } as ExecutionManager,
  });
  const keepAlive = setInterval(() => {}, 100);
  try {
    await assert.rejects(environment.ensureAgentReady("codex"), /not responding/);
    assert.equal(authSignal?.aborted, true);
    await assert.rejects(environment.ensureAgentReady("codex"), /still stopping/);
    const waiting = environment.acquireWorkspace(next);
    assert.deepEqual(mounts, [first]);
    auth.resolve();
    (await waiting).release();
    assert.deepEqual(mounts, [first, next]);
    assert.equal(probes, 0, "an expired check must not launch after auth finishes");
  } finally {
    auth.resolve();
    clearInterval(keepAlive);
    await environment.close();
  }
});

test("concurrent runs on different threads each hold their own guest on the one runtime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-runtime-pool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "runtime");
  let created = 0;
  const owner = new BoxliteRuntimeOwner(home, async () => {
    created++;
    return { shutdown: async () => {}, close() {} };
  });
  const booted: Array<{ box: string; mount: string }> = [];
  let stopped = 0;
  const manager = {
    ensureImage: () => "/unused-rootfs",
    createSandbox: async (_runtime, input) => {
      booted.push({ box: input.boxName, mount: input.volumes[0]!.hostPath });
      return { name: input.boxName, raw: {} };
    },
    setActiveSandbox() {},
    stopActiveSandbox: async () => { stopped++; },
    removeSandbox: async () => {},
    prepareWorkspace: async () => [501, 20],
    prepareAgentAuth: async () => {},
    prepareAgentSkills: async () => {},
    execStream: async () => { throw new Error("unused"); },
    runShell: async () => ({ exit_code: 0, stdout: "", stderr: "" }),
  } as ExecutionManager;
  const logger = { info() {}, warn() {}, error() {}, output() {} } satisfies DaemonLogger;
  const environment = createBoxliteEnvironment("sandbox-a", root, logger, {
    boxliteHome: home, executionManager: manager, runtimeOwner: owner, maxGuests: 2,
  });
  const [a, b, c] = ["thread-a", "thread-b", "thread-c"].map((name) => {
    const workspace = join(root, name);
    mkdirSync(workspace, { recursive: true });
    return workspace;
  });

  // Two threads run at once: two guests, each mounting only its own thread.
  const [leaseA, leaseB] = await Promise.all([environment.acquireWorkspace(a!), environment.acquireWorkspace(b!)]);
  assert.deepEqual(booted, [
    { box: "relay-sandbox-a", mount: a },
    { box: "relay-sandbox-a-1", mount: b },
  ]);
  assert.equal(created, 1);

  // A second run on a busy thread shares that thread's guest.
  const againA = await environment.acquireWorkspace(a!);
  assert.equal(booted.length, 2);
  againA.release();

  // A third thread waits for a slot instead of stopping a guest in use.
  let leaseC: Awaited<ReturnType<typeof environment.acquireWorkspace>> | undefined;
  const waiting = environment.acquireWorkspace(c!).then((lease) => { leaseC = lease; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(leaseC, undefined);
  assert.equal(stopped, 0);

  // Freeing thread A recycles its slot (and box name) for thread C.
  leaseA.release();
  await waiting;
  assert.equal(stopped, 1);
  assert.deepEqual(booted[2], { box: "relay-sandbox-a", mount: c });

  leaseB.release();
  leaseC!.release();
  await environment.close();
  assert.equal(stopped, 3);
  assert.equal(created, 1);
});

test("runtime initialization is shared and can retry after a constructor failure", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-runtime-retry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let attempts = 0;
  const runtime = { close() {} };
  const owner = new BoxliteRuntimeOwner(home, async () => {
    if (++attempts === 1) throw new Error("initialization failed");
    return runtime;
  });
  await assert.rejects(owner.get(), /initialization failed/);
  const probe = acquireBoxliteHomeLock(home);
  probe.release();
  const values = await Promise.all([owner.get(), owner.get()]);
  assert.deepEqual(values, [runtime, runtime]);
  assert.equal(attempts, 2);
  await owner.close();
});

test("runtime owner closes initialization still in flight", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-runtime-close-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let finish!: (value: { shutdown(): Promise<void> }) => void;
  let shutdowns = 0;
  const owner = new BoxliteRuntimeOwner(home, () => new Promise(resolve => { finish = resolve; }));
  const starting = owner.get();
  const closing = owner.close();
  await assert.rejects(owner.get(), /closed/);
  finish({ shutdown: async () => { shutdowns++; } });
  await Promise.all([starting, closing]);
  assert.equal(shutdowns, 1);
});

test("discovery re-probes a guest's cached runtime so a stopped one is reported", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-runtime-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "runtime");
  const native = { shutdown: async () => {}, close() {} };
  const owner = new BoxliteRuntimeOwner(home, async () => native);
  let preflights = 0;
  let skillInstalls = 0;
  let loggedIn = true;
  const manager = {
    ensureImage: () => "/unused-rootfs",
    createSandbox: async (_runtime, input) => ({ name: input.boxName, raw: {} }),
    setActiveSandbox() {},
    stopActiveSandbox: async () => {},
    removeSandbox: async () => {},
    prepareWorkspace: async () => [501, 20],
    prepareAgentAuth: async () => {},
    prepareAgentSkills: async () => { skillInstalls++; },
    execStream: async () => { throw new Error("unused"); },
    runShell: async () => {
      preflights++;
      return loggedIn ? { exit_code: 0, stdout: "", stderr: "" } : { exit_code: 1, stdout: "", stderr: "Not logged in" };
    },
  } as ExecutionManager;
  const logger = { info() {}, warn() {}, error() {}, output() {} } satisfies DaemonLogger;
  const environment = createBoxliteEnvironment("sandbox-probe", root, logger, {
    boxliteHome: home, executionManager: manager, runtimeOwner: owner,
  });
  t.after(() => environment.close());
  assert.equal(environment.canProbeWithoutBooting?.(), false);
  const run = await environment.acquireWorkspace(root);
  await run.ensureAgentReady("codex");
  assert.equal(environment.canProbeWithoutBooting?.(), true);
  assert.equal(preflights, 1);
  assert.equal(skillInstalls, 1);

  // A run's readiness is cached for the guest; discovery is not.
  await run.ensureAgentReady("codex");
  assert.equal(preflights, 1);
  await environment.ensureAgentReady("codex");
  assert.equal(preflights, 2);
  // The probe may share the guest with a running agent, so it leaves skills alone.
  assert.equal(skillInstalls, 1);

  loggedIn = false;
  await assert.rejects(environment.ensureAgentReady("codex"), /Codex auth check failed/);
  // The stopped runtime is no longer trusted by the next run either.
  await assert.rejects(run.ensureAgentReady("codex"), /Codex auth check failed/);

  loggedIn = true;
  await environment.ensureAgentReady("codex");
  run.release();
});

test("a cloud computer's probes tell not installed, check failed, not responding, and a dead sandbox apart", async (t) => {
  // A real guest owns handles while a check waits; this fake only owns promises.
  const handle = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(handle));
  const root = mkdtempSync(join(tmpdir(), "relay-runtime-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "runtime");
  let boots = 0;
  const owner = new BoxliteRuntimeOwner(home, async () => ({ shutdown: async () => {}, close() {} }));
  const preflight: Record<string, () => Promise<{ exit_code: number; stdout: string; stderr: string }>> = {
    claude: async () => ({ exit_code: 1, stdout: "", stderr: "Not logged in" }),
    codex: async () => ({ exit_code: 127, stdout: "", stderr: "bash: codex: command not found" }),
    pi: async () => ({ exit_code: 0, stdout: "", stderr: "" }),
  };
  let probing = "";
  const manager = {
    ensureImage: () => "/unused-rootfs",
    createSandbox: async (_runtime, input) => {
      if (++boots === 1) throw new Error("guest image is missing");
      return { name: input.boxName, raw: {} };
    },
    setActiveSandbox() {},
    stopActiveSandbox: async () => {},
    removeSandbox: async () => {},
    prepareWorkspace: async () => [501, 20],
    prepareAgentAuth: async () => {},
    prepareAgentSkills: async () => {},
    execStream: async () => { throw new Error("unused"); },
    runShell: async (_shell: string, signal?: AbortSignal) => {
      const answer = preflight[probing];
      if (answer) return answer();
      // OpenCode hangs until the deadline aborts it.
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ exit_code: 143, stdout: "", stderr: "" })));
    },
  } as ExecutionManager;
  const logger = { info() {}, warn() {}, error() {}, output() {} } satisfies DaemonLogger;
  const prior = process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS;
  process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS = "30";
  t.after(() => {
    if (prior === undefined) delete process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS;
    else process.env.RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS = prior;
  });
  const environment = createBoxliteEnvironment("sandbox-status", root, logger, {
    boxliteHome: home, executionManager: manager, runtimeOwner: owner,
  });
  t.after(() => environment.close());

  const probe = (agent: "claude" | "codex" | "opencode" | "pi") => {
    probing = agent;
    return environment.ensureAgentReady(agent);
  };
  await assert.rejects(probe("pi"), (error) =>
    agentHealthStatusFor(error) === "failed" && /^The sandbox did not start: .*guest image is missing/.test((error as Error).message));
  await probe("pi");
  await assert.rejects(probe("claude"), (error) => agentHealthStatusFor(error) === "failed");
  await assert.rejects(probe("codex"), (error) => agentHealthStatusFor(error) === "unavailable");
  await assert.rejects(probe("opencode"), (error) => agentHealthStatusFor(error) === "unresponsive");
});

test("simultaneous runs share guest authentication and cancel independently", async () => {
  const gate = Promise.withResolvers<void>();
  let writes = 0;
  let checks = 0;
  const manager = {
    async prepareAgentAuth() { writes++; await gate.promise; },
    async prepareAgentSkills() {},
    async runShell() { checks++; return { exit_code: 0, stdout: "", stderr: "" }; },
  } as unknown as ExecutionManager;
  const stop = new AbortController();
  const first = ensureAgentReady("codex", undefined, stop.signal, manager);
  const second = ensureAgentReady("codex", undefined, undefined, manager);
  stop.abort();
  await assert.rejects(first, /aborted/);
  gate.resolve();
  await second;
  assert.equal(writes, 1);
  assert.equal(checks, 1);
});

test("a failed shared guest preflight can be retried", async () => {
  let writes = 0;
  const manager = {
    async prepareAgentAuth() { writes++; },
    async prepareAgentSkills() {},
    async runShell() { return { exit_code: writes === 1 ? 1 : 0, stdout: "", stderr: "signed out" }; },
  } as unknown as ExecutionManager;
  const start = () => ensureAgentReady("codex", undefined, undefined, manager);
  await Promise.all([assert.rejects(start(), /signed out/), assert.rejects(start(), /signed out/)]);
  await Promise.all([start(), start()]);
  assert.equal(writes, 2);
});

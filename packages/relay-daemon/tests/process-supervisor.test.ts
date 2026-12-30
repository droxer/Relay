import assert from "node:assert/strict";
import test from "node:test";
import { superviseLocalProcess } from "../src/process-supervisor.js";
import { watchExecutionExit } from "../src/execution-capture.js";

const skipOnWindows = { skip: process.platform === "win32" };

test("a stopped local run reports exit once its process group is gone", skipOnWindows, async () => {
  const controller = new AbortController();
  const running = superviseLocalProcess("sh", ["-c", "trap '' TERM; sleep 30"], { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  const result = await Promise.race([
    running,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
  ]);
  assert.notEqual(result, null, "the supervisor must observe the group's exit after escalating");
});

test("a local run whose group cannot be verified is reported and held until released", skipOnWindows, async (t) => {
  const realKill = process.kill.bind(process);
  // Probing the group (signal 0) fails as it would for a process the daemon may
  // not signal, so exit can never be verified.
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid < 0 && signal === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return realKill(pid, signal as NodeJS.Signals);
  });
  const writes = t.mock.method(process.stderr, "write", () => true);
  const controller = new AbortController();
  const release = new AbortController();
  let reports = 0;
  watchExecutionExit(controller.signal, { onExitUnconfirmed: () => { reports++; }, release: release.signal });
  let settled = false;
  const running = superviseLocalProcess("sh", ["-c", "sleep 30"], {
    signal: controller.signal, exitUnconfirmedAfterMs: 200, cleanupTimeoutMs: 0,
  }).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(settled, false);
  assert.equal(reports, 1);
  assert.equal(writes.mock.calls.filter(call => String(call.arguments[0]).includes("Cannot verify process-group")).length, 1);
  release.abort();
  const result = await running;
  assert.match(result.error_message ?? "", /reported gone/);
});

test("a local run tells its watcher which process group it spawned", skipOnWindows, async () => {
  const controller = new AbortController();
  let spawned = 0;
  watchExecutionExit(controller.signal, { onSpawn: (pid) => { spawned = pid; } });
  await superviseLocalProcess("sh", ["-c", "exit 0"], { signal: controller.signal });
  assert.ok(spawned > 0);
});

test("a foreground process that never closes is reported and can be released", skipOnWindows, async (t) => {
  const realKill = process.kill.bind(process);
  // Model a process stuck even after termination requests: no exit or pipe EOF.
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid < 0 && signal !== 0) return true;
    return realKill(pid, signal as NodeJS.Signals);
  });
  const controller = new AbortController();
  const release = new AbortController();
  let group = 0;
  let reports = 0;
  let settled = false;
  watchExecutionExit(controller.signal, {
    onSpawn: (pid) => { group = pid; },
    onExitUnconfirmed: () => { reports++; },
    release: release.signal,
  });
  const running = superviseLocalProcess("sh", ["-c", "sleep 30"], {
    signal: controller.signal, exitUnconfirmedAfterMs: 100,
  }).finally(() => { settled = true; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false, "a timeout alone must not release execution");
    assert.equal(reports, 1);
    release.abort();
    const result = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
    assert.ok(result, "operator reconciliation must release without waiting for close");
    assert.equal(result.exit_code, -1);
    assert.match(result.error_message ?? "", /reported gone/);
  } finally {
    t.mock.restoreAll();
    if (group) { try { realKill(-group, "SIGKILL"); } catch { /* already exited */ } }
    await running;
  }
});

test("root exit reports unconfirmed while a detached helper retains the pipes", skipOnWindows, async () => {
  const controller = new AbortController();
  let reports = 0;
  watchExecutionExit(controller.signal, { onExitUnconfirmed: () => { reports++; } });
  const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], { detached: true, stdio: 'inherit' }).unref()";
  const result = await superviseLocalProcess(process.execPath, ["-e", script], {
    signal: controller.signal, exitUnconfirmedAfterMs: 50,
  });
  assert.equal(reports, 1);
  assert.equal(result.exit_code, 0);
});

test("a transient group probe refusal is rechecked before warning", skipOnWindows, async t => {
  const realKill = process.kill.bind(process);
  let probes = 0;
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid < 0 && signal === 0 && ++probes === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return realKill(pid, signal as NodeJS.Signals);
  });
  const writes = t.mock.method(process.stderr, "write", () => true);
  const result = await superviseLocalProcess("sh", ["-c", "exit 0"]);
  assert.equal(result.exit_code, 0);
  assert.ok(probes >= 2);
  assert.ok(!writes.mock.calls.some(call => String(call.arguments[0]).includes("Cannot verify process-group")));
});

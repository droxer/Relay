import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalRuntime } from "../src/local-runtime.js";
import { watchExecutionExit } from "../src/execution-capture.js";

/**
 * A fake Pi on an isolated PATH that counts every invocation, so the test can
 * tell a readiness probe that ran from one the cache answered.
 */
function withFakePi(action: (input: { home: string; probes: () => number; setSignedIn: (ok: boolean) => void }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "relay-local-runtime-"));
  const bin = join(home, "bin");
  const counter = join(home, "probes");
  const state = join(home, "signed-in");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync("/bin/bash", join(bin, "bash"));
  symlinkSync("/usr/bin/grep", join(bin, "grep"));
  writeFileSync(join(bin, "pi"), [
    "#!/bin/sh",
    `case "$1" in --version) echo 0.73.1 ;; --list-models) echo probe >> "${counter}"; [ -f "${state}" ] || { echo "No models available. Use /login" >&2; } ;; esac`,
  ].join("\n"), { mode: 0o755 });
  const previous = process.env;
  process.env = { PATH: bin, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: home, RELAY_AGENT_WORKSPACE: home };
  const setSignedIn = (ok: boolean) => { if (ok) writeFileSync(state, ""); else rmSync(state, { force: true }); };
  setSignedIn(true);
  const probes = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
  return action({ home, probes, setSignedIn }).finally(() => {
    process.env = previous;
    rmSync(home, { recursive: true, force: true });
  });
}

test("a local run trusts the readiness discovery recorded instead of re-probing the CLI", async () => {
  await withFakePi(async ({ home, probes, setSignedIn }) => {
    const runtime = createLocalRuntime();
    // Discovery probes and records the pass.
    await runtime.ensureAgentReady("pi");
    assert.equal(probes(), 1);
    // Every run after it starts without the probe.
    const run = await runtime.acquireWorkspace(home);
    await run.ensureAgentReady("pi");
    await run.ensureAgentReady("pi");
    assert.equal(probes(), 1);
    // Discovery always probes afresh, so a runtime that stopped working is reported...
    setSignedIn(false);
    await assert.rejects(runtime.ensureAgentReady("pi"), /No models available/);
    assert.equal(probes(), 2);
    // ...and the next run no longer trusts the stale pass.
    await assert.rejects(run.ensureAgentReady("pi"), /No models available/);
    assert.equal(probes(), 3);
    // Once discovery sees it working again, runs skip the probe again.
    setSignedIn(true);
    await runtime.ensureAgentReady("pi");
    await run.ensureAgentReady("pi");
    assert.equal(probes(), 4);
    run.release();
  });
});

test("a run that never passed discovery probes once, and a failed run forgets the pass", async () => {
  await withFakePi(async ({ home, probes }) => {
    const runtime = createLocalRuntime();
    const run = await runtime.acquireWorkspace(home);
    await run.ensureAgentReady("pi");
    await run.ensureAgentReady("pi");
    assert.equal(probes(), 1);
    run.forgetAgentReady?.("pi");
    await run.ensureAgentReady("pi");
    assert.equal(probes(), 2);
    run.release();
  });
});

test("a local workspace lease pins the native process cwd and refuses another directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-local-scope-"));
  const other = mkdtempSync(join(tmpdir(), "relay-local-other-"));
  const runtime = createLocalRuntime();
  try {
    const lease = await runtime.acquireWorkspace(root);
    const result = await lease.execStream(process.execPath, ["-e", "process.stdout.write(process.cwd())"]);
    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, realpathSync.native(root));
    await assert.rejects(lease.execStream(process.execPath, ["-e", "process.exit(99)"], { cwd: other }), /workspace scope/i);
    lease.release();
    await assert.rejects(lease.execStream(process.execPath, ["-e", "process.exit(99)"]), /released/i);
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test("a cancelled local workspace lease cannot launch a native process", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-local-cancel-"));
  const runtime = createLocalRuntime();
  const controller = new AbortController();
  try {
    const lease = await runtime.acquireWorkspace(root, controller.signal);
    controller.abort(new Error("Run cancelled"));
    await assert.rejects(lease.execStream(process.execPath, ["-e", "process.exit(99)"]), /cancelled/i);
    lease.release();
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a local workspace forwards process evidence through its execution signal", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-local-exit-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runSignal = new AbortController().signal;
  const spawned: number[] = [];
  watchExecutionExit(runSignal, { onSpawn: pid => spawned.push(pid) });
  const lease = await createLocalRuntime().acquireWorkspace(root, runSignal);
  try {
    for (const signal of [runSignal, new AbortController().signal]) {
      const result = await lease.execStream(process.execPath, ["--version"], { signal });
      assert.equal(result.exit_code, 0);
    }
    assert.equal(spawned.length, 2);
    assert.ok(spawned.every(pid => pid > 0));
  } finally {
    lease.release();
  }
});


test("a local lease rejects a workspace replaced by a symlink", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-local-swap-"));
  const workspace = join(root, "workspace");
  const other = join(root, "other");
  mkdirSync(workspace); mkdirSync(other);
  const runtime = createLocalRuntime();
  try {
    const lease = await runtime.acquireWorkspace(workspace);
    renameSync(workspace, join(root, "original"));
    symlinkSync(other, workspace);
    await assert.rejects(lease.execStream(process.execPath, ["-e", "process.exit(99)"]), /workspace scope/i);
    lease.release();
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("native Pi caches its help result across workspace leases and reprobes a replaced CLI", async () => {
  await withFakePi(async ({ home }) => {
    const pi = join(home, "bin", "pi");
    const help = join(home, "help");
    const replace = (flags: string) => {
      const next = pi + ".next";
      writeFileSync(next, `#!/bin/sh\nprintf x >> "${help}"\nprintf '%s\\n' "${flags}"\n`, { mode: 0o755 });
      renameSync(next, pi);
    };
    replace("--mode <mode>");
    const runtime = createLocalRuntime();
    for (const mode of ["json", "json", "streaming"]) {
      if (mode === "streaming") replace("-P, --print-streaming");
      const lease = await runtime.acquireWorkspace(home);
      try { assert.equal(await lease.piOutputMode?.(), mode); }
      finally { lease.release(); }
    }
    assert.equal(readFileSync(help, "utf8"), "xx");
  });
});

test("native Goal discovery uses the local CLI version and retains busy runtimes", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-native-versions-"));
  const previous = process.env;
  process.env = { ...previous, PATH: root, RELAY_LOCAL_PERMISSION_POLICY: "native" };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  function version(name: string, banner: string) {
    writeFileSync(join(root, name), `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho '${banner}'\n`, { mode: 0o700 });
  }
  const probe = createLocalRuntime().probeNativeGoals!;
  version("codex", "codex-cli 0.180.0");
  version("claude", "2.1.292 (Claude Code)");
  assert.deepEqual(await probe(["opencode", "grok", "pi"]), ["grok", "opencode"]);
  const first = await probe(["codex", "claude", "antigravity"]);
  assert.deepEqual(first, ["antigravity", "codex"]);
  version("claude", "2.1.293 (Claude Code)");
  version("codex", "unknown");
  assert.deepEqual(await probe(["claude"], first), ["antigravity", "claude", "codex"]);
  assert.deepEqual(await probe(["codex"]), []);
  process.env.RELAY_LOCAL_PERMISSION_POLICY = "trusted";
  assert.deepEqual(await probe(["claude", "antigravity", "opencode", "grok"]), []);
});

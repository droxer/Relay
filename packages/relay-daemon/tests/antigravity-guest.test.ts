import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { shellQuote } from "relay-core";
import { localProcessExecStream } from "../src/local-runtime.js";
import { stageGuestPermissionAdapter } from "../src/permission-adapters/index.js";

test("staged Antigravity launcher handles resume fallback, startup deadlines and cleanup", {
  skip: process.platform === "win32",
  concurrency: true,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-guest-test-"));
  const previous = process.env;
  process.env = { ...previous, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: root, PATH: `${root}:${previous.PATH}`,
    RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS: "" };
  try {
    const fixture = resolve("packages/relay-daemon/tests/fixtures/agy-e2e.mjs");
    writeFileSync(join(root, "agy"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture)} "$@"\n`, { mode: 0o700 });
    writeFileSync(join(root, ".discard-conversation"), "");
    const { launch, dispose } = await stageGuestPermissionAdapter("antigravity-acp", { execStream: localProcessExecStream }, root);
    const args = [...launch.args, "--cwd", root, "--model", "gemini-test", "--prompt", "Say hello."];
    try {
      const missing = await localProcessExecStream(launch.command, [...args, "--resume", "missing-conversation"], { cwd: root });
      assert.notEqual(missing.exit_code, 0);
      assert.match(missing.stderr, /Conversation not found/);
      const promptFile = join(root, "prompt.txt");
      writeFileSync(promptFile, "界".repeat(50_000), { mode: 0o600 });
      const fresh = await localProcessExecStream(launch.command, [...args.slice(0, -2), "--prompt-file", promptFile], { cwd: root });
      assert.equal(fresh.exit_code, 0, fresh.stderr);
      assert.match(fresh.stdout, /"session_id":/);
      assert.match(fresh.stdout, /RELAY_AGY_/);
      rmSync(join(root, ".discard-conversation"));
      const promptArgs = args.slice(0, -1);
      for (const status of ["relay", "reported"]) {
        if (status === "reported") writeFileSync(join(root, ".supports-goal"), "");
        const goal = await localProcessExecStream(launch.command, [...promptArgs, "RELAY_GOAL_TEST", "--goal"], { cwd: root });
        assert.equal(goal.exit_code, 0, goal.stderr);
        assert.ok(goal.stdout.includes(JSON.stringify({ type: "relay.goal", status })));
      }
      rmSync(join(root, ".supports-goal"));
      const limited = await localProcessExecStream(launch.command, [...promptArgs, "RELAY_AGY_QUOTA"], { cwd: root });
      assert.equal(limited.exit_code, 1);
      assert.match(limited.stderr, /Individual quota reached.*Resets in 3h2m41s/);
      assert.match(limited.stdout, /"type":"error"/);
      const stallArgs = [...promptArgs, "RELAY_AGY_STARTUP_STALL"];
      await Promise.all([
        ...["fresh", "resumed"].map(mode => t.test(`${mode} prompt tolerates more than 30 seconds of silence`, async () => {
          const resume = mode === "resumed" ? ["--resume", "slow-resume"] : [];
          const delayed = await localProcessExecStream(launch.command, [
            ...promptArgs, "RELAY_AGY_DELAY_FIRST_UPDATE", ...resume,
          ], { cwd: root, signal: AbortSignal.timeout(60_000) });
          assert.equal(delayed.exit_code, 0, delayed.stderr);
          assert.equal(delayed.stdout.match(/relay\.runtime\.started/g)?.length, 1);
          assert.ok(delayed.stdout.includes(`"text":"${mode}"`));
          assert.match(delayed.stdout, /"input":13/);
          assert.match(delayed.stdout, /"output":5/);
        })),
        t.test("silent prompt still fails at the configured first-update deadline", async () => {
          const deadlineMs = 500;
          const start = performance.now();
          const stalled = await localProcessExecStream(launch.command, stallArgs, {
            cwd: root, signal: AbortSignal.timeout(deadlineMs + 8_000),
            env: { RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS: String(deadlineMs) },
          });
          assert.equal(stalled.exit_code, 1);
          assert.match(stalled.stderr, /Antigravity sent no prompt update within 0\.5 seconds/);
          assert.match(stalled.stdout, /"type":"error"/);
          assert.ok(performance.now() - start >= deadlineMs);
          assert.doesNotMatch(stalled.stdout, /relay\.runtime\.started/);
        }),
        t.test("session setup keeps its independent 30-second deadline", async () => {
          const start = performance.now();
          const stalled = await localProcessExecStream(launch.command, args, {
            cwd: root, signal: AbortSignal.timeout(40_000),
            env: { RELAY_AGY_FIXTURE_STALL_SETUP: "1", RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS: "500" },
          });
          assert.equal(stalled.exit_code, 1);
          assert.match(stalled.stderr, /Antigravity session setup timed out after 30 seconds/);
          assert.ok(performance.now() - start >= 30_000);
          assert.doesNotMatch(stalled.stdout, /relay\.runtime\.started/);
        }),
        t.test("first prompt update clears the deadline while the turn continues", async () => {
          const result = await localProcessExecStream(launch.command, [
            ...promptArgs, "RELAY_AGY_DELAY_AFTER_FIRST_UPDATE",
          ], {
            cwd: root, signal: AbortSignal.timeout(8_000),
            env: { RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS: "500" },
          });
          assert.equal(result.exit_code, 0, result.stderr);
          assert.equal(result.stdout.match(/relay\.runtime\.started/g)?.length, 1);
          assert.match(result.stdout, /"text":"fresh"/);
        }),
        ...["0", "-1", "1.5", "invalid", "Infinity", "2147483648"].map(value => t.test(`invalid first-update deadline ${value} uses the default`, async () => {
          const result = await localProcessExecStream(launch.command, [
            ...promptArgs, "RELAY_AGY_SHORT_DELAY_FIRST_UPDATE",
          ], {
            cwd: root, signal: AbortSignal.timeout(8_000),
            env: { RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS: value },
          });
          assert.equal(result.exit_code, 0, result.stderr);
          assert.equal(result.stdout.match(/relay\.runtime\.started/g)?.length, 1);
          assert.match(result.stdout, /"text":"fresh"/);
        })),
        t.test("SIGTERM cancels a silent prompt before the deadline", async () => {
          const child = spawn(launch.command, stallArgs, { cwd: root, timeout: 8_000, killSignal: "SIGKILL" });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", chunk => { stdout += chunk; });
          child.stderr.on("data", chunk => {
            stderr += chunk;
            if (!child.killed && stderr.includes("Waiting for first update")) child.kill("SIGTERM");
          });
          const [code] = await once(child, "close");
          assert.equal(code, 130, stderr);
          assert.match(stderr, /Antigravity ACP: SIGTERM/);
          assert.doesNotMatch(stdout, /relay\.runtime\.started|within 30 seconds|timed out/);
        }),
      ]);
    } finally {
      await dispose();
    }
    assert.equal(existsSync(launch.args[0]), false);
  } finally {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

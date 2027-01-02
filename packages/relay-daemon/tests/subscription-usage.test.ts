import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { availableAntigravityUsage, discoverSubscriptionUsage, parseSubscriptionWindows } from "../src/subscription-usage.js";
import { subscriptionUsageCommand } from "../src/subscription-usage-commands.js";

const reset = "2027-01-01T00:00:00.000Z";

test("normalizes Codex, Claude and OpenCode Go usage without retaining account details", () => {
  assert.deepEqual(parseSubscriptionWindows("codex", {
    planType: "plus",
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: Date.parse(reset) / 1000 },
    secondary: { usedPercent: 130, windowDurationMins: 10080, resetsAt: null },
    individualLimit: { limit: "25000", remainingPercent: 68, resetsAt: Date.parse(reset) / 1000 },
  }), [
    { minutes: 300, usedPercent: 0, resetsAt: reset },
    { minutes: 10080, usedPercent: 100 },
    { minutes: 43200, usedPercent: 32, resetsAt: reset },
  ]);
  assert.deepEqual(parseSubscriptionWindows("claude", {
    five_hour: { utilization: 12.5, resets_at: reset },
    seven_day: { utilization: null },
  }), [{ minutes: 300, usedPercent: 12.5, resetsAt: reset }]);
  for (const runtime of ["opencode", "pi"] as const) {
    assert.deepEqual(parseSubscriptionWindows(runtime, { usage: { monthly: { percent: 80, resetsAt: reset } } }), [
      { minutes: 43200, usedPercent: 80, resetsAt: reset, group: "OpenCode Go" },
    ]);
  }
});

test("reads OpenCode v2 CLI usage limits and treats a signed-out response as unavailable", () => {
  assert.deepEqual(parseSubscriptionWindows("opencode", {
    location: { directory: "/tmp" },
    data: {
      workspace: { id: "wrk_1", name: "Default", usageURL: "https://opencode.ai/console/wrk_1/activity/overview" },
      go: {
        rolling: { percent: 0, limited: false, resetsAt: Date.parse(reset) },
        weekly: { percent: 42, limited: true, resetsAt: Date.parse(reset) },
      },
      budgets: [],
    },
  }), [
    { minutes: 300, usedPercent: 0, resetsAt: reset, group: "OpenCode Go" },
    { minutes: 10080, usedPercent: 100, resetsAt: reset, group: "OpenCode Go" },
  ]);
  assert.deepEqual(parseSubscriptionWindows("opencode", { location: { directory: "/tmp" }, data: null }), []);
});

test("the OpenCode probe reads usage limits from the v2 CLI", (t) => {
  if (process.platform === "win32") return t.skip("uses a POSIX shim for the fake CLI");
  const dir = mkdtempSync(join(tmpdir(), "relay-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payload = {
    location: { directory: dir },
    data: {
      workspace: { id: "wrk_1", name: "Default", usageURL: "https://opencode.ai/console/wrk_1/activity/overview" },
      go: { rolling: { percent: 7, limited: false, resetsAt: Date.parse(reset) } },
    },
  };
  writeFileSync(join(dir, "opencode"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(payload)}'\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", subscriptionUsageCommand("opencode", false)], {
    encoding: "utf8",
    env: { ...process.env, HOME: dir, XDG_DATA_HOME: join(dir, "data"), PATH: `${dir}:${process.env.PATH ?? ""}` },
    timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseSubscriptionWindows("opencode", JSON.parse(result.stdout)), [
    { minutes: 300, usedPercent: 7, resetsAt: reset, group: "OpenCode Go" },
  ]);
});

test("keeps Antigravity model groups and converts remaining fractions to usage", () => {
  assert.deepEqual(parseSubscriptionWindows("antigravity", { command: { data: { groups: [{
    name: "Gemini", buckets: [
      { id: "gemini-weekly", remaining_fraction: 0.75, reset_time: reset },
      { id: "gemini-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      { id: "broken-5h", remaining_fraction: -1 },
    ],
  }] } } }), [
    { minutes: 300, usedPercent: 0, group: "Gemini" },
    { minutes: 10080, usedPercent: 25, resetsAt: reset, group: "Gemini" },
  ]);
});

test("a failed or malformed probe does not block readings for other runtimes", async (t) => {
  const baseUrl = process.env.OPENAI_BASE_URL;
  t.after(() => {
    if (baseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = baseUrl;
  });
  process.env.OPENAI_BASE_URL = "https://api.openai.com/v1";
  let probes = 0;
  const result = await discoverSubscriptionUsage(async (_cmd, args, options) => {
    probes++;
    assert.ok(options?.signal);
    if (args?.join(" ").includes("agy")) return { exit_code: 0, stdout: "invalid", stderr: "" };
    if (args?.join(" ").includes("account/rateLimits/read")) throw new Error("Unavailable");
    return { exit_code: 0, stdout: JSON.stringify({ usage: { weekly: { percent: 0 } } }), stderr: "" };
  }, ["antigravity", "codex", "pi", "grok"]);
  assert.equal(probes, 3);
  assert.deepEqual(Object.keys(result), ["pi"]);
  assert.ok(Date.parse(result.pi!.checkedAt) > 0);
  assert.equal(result.pi!.windows[0].usedPercent, 0);
});

test("Antigravity uses explicit windows and requires evidence of exhausted quota", () => {
  const payload = {
    status: "SUCCESS",
    command: { data: { groups: [{
      name: "Claude and GPT models", buckets: [
        { window: "weekly", remaining_fraction: 0, reset_time: reset },
        { window: "5h", name: "Five Hour Limit Remaining" },
        { window: "5h", id: "other", remaining_fraction: 0 },
      ],
    }] } },
  };
  assert.deepEqual(parseSubscriptionWindows("antigravity", payload), [
    { minutes: 300, usedPercent: 100, group: "Claude and GPT models" },
    { minutes: 10080, usedPercent: 100, group: "Claude and GPT models", resetsAt: reset },
  ]);
  assert.deepEqual(parseSubscriptionWindows("antigravity", { ...payload, status: "ERROR" }), []);
});

test("Antigravity reconciles shared quota with the current model catalog", () => {
  const gemini = { group: "Gemini Models", minutes: 300, usedPercent: 10 };
  const shared = { group: "Claude and GPT models", minutes: 300, usedPercent: 0 };
  const usage = { checkedAt: reset, windows: [gemini, shared] };
  assert.deepEqual(availableAntigravityUsage(usage, ["gemini-4-neon-high"])?.windows, [gemini]);
  assert.deepEqual(availableAntigravityUsage(usage, ["gpt-5"])?.windows, [{ ...shared, group: "GPT" }]);
  assert.deepEqual(availableAntigravityUsage(usage, ["claude-opus-5-5-low"])?.windows, [{ ...shared, group: "Claude" }]);
  for (const catalog of [undefined, [], ["gemini-4", "claude-opus-5-5-low", "gpt-5"]]) {
    assert.deepEqual(availableAntigravityUsage(usage, catalog), usage);
  }
  assert.equal(availableAntigravityUsage({ ...usage, windows: [shared] }, ["gemini-4"]), undefined);
});

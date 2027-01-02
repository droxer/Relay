import assert from "node:assert/strict";
import { test } from "node:test";
import { availableAntigravityUsage, discoverSubscriptionUsage, parseSubscriptionWindows } from "../src/subscription-usage.js";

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

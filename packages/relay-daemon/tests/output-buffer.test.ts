import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OutputEventBuffer } from "../src/output-event-buffer.js";

describe("OutputEventBuffer", () => {
  it("coalesces adjacent chunks from the same stream", () => {
    const emitted: Array<Array<{ stream: "stdout" | "stderr"; text: string }>> = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries), {
      delayMs: 1_000,
      maxChars: 32_768,
    });

    buffer.push("stdout", "one");
    buffer.push("stdout", " two");
    buffer.flush();

    assert.deepEqual(emitted, [[{ stream: "stdout", text: "one two" }]]);
    buffer.close();
  });

  it("bounds emissions when stdout and stderr alternate", () => {
    const emitted: Array<Array<{ stream: "stdout" | "stderr"; text: string }>> = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries), {
      delayMs: 1_000,
      maxChars: 32_768,
    });

    buffer.push("stdout", "out-1");
    buffer.push("stderr", "err");
    buffer.push("stdout", "out-2");
    buffer.flush();

    assert.deepEqual(emitted, [[
      { stream: "stdout", text: "out-1" },
      { stream: "stderr", text: "err" },
      { stream: "stdout", text: "out-2" },
    ]]);
    buffer.close();
  });

  it("flushes immediately at the bounded character budget", () => {
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 1_000,
      maxChars: 5,
    });

    buffer.push("stdout", "hello");

    assert.deepEqual(emitted, ["hello"]);
    buffer.close();
  });

  it("splits a single oversized renderer chunk at the character budget", () => {
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 1_000,
      maxChars: 5,
    });

    buffer.push("stdout", "abcdefghij");

    assert.deepEqual(emitted, ["abcde", "fghij"]);
    buffer.close();
  });

  it("never splits a Unicode surrogate pair across batches", () => {
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 1_000,
      maxChars: 3,
    });

    buffer.push("stdout", "ab😀cd");
    buffer.close();

    assert.equal(emitted.join(""), "ab😀cd");
    assert.equal(emitted.some((text) => /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u.test(text)), false);
  });

  it("holds the timed flush while delivery is busy and releases one coalesced batch", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const emitted: string[] = [];
    let busy = true;
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 5,
      maxChars: 32_768,
      isBusy: () => busy,
    });

    buffer.push("stdout", "one ");
    t.mock.timers.tick(5);
    buffer.push("stdout", "two");
    t.mock.timers.tick(20);
    assert.deepEqual(emitted, []);

    busy = false;
    buffer.resume();
    assert.deepEqual(emitted, ["one two"]);
    buffer.resume();
    assert.deepEqual(emitted, ["one two"]);
    buffer.close();
  });

  it("still flushes at the size cap while delivery is busy", () => {
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 1_000,
      maxChars: 4,
      isBusy: () => true,
    });

    buffer.push("stdout", "abcdef");
    assert.deepEqual(emitted, ["abcd"]);
    buffer.close();
    assert.deepEqual(emitted, ["abcd", "ef"]);
  });

  it("flushes after the latency window", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer((entries) => emitted.push(entries.map((entry) => entry.text).join("")), {
      delayMs: 5,
      maxChars: 32_768,
    });

    buffer.push("stdout", "live");
    t.mock.timers.tick(4);
    assert.deepEqual(emitted, []);
    t.mock.timers.tick(1);
    assert.deepEqual(emitted, ["live"]);
    buffer.close();
  });
});

it("busy capture still flushes within its maximum durability delay", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const emitted: string[] = [];
  const buffer = new OutputEventBuffer((entries) => emitted.push(...entries.map((entry) => entry.text)), {
    delayMs: 1,
    maxDelayMs: 10,
    isBusy: () => true,
  });
  buffer.push("stdout", "capture me");
  t.mock.timers.tick(1);
  t.mock.timers.tick(8);
  assert.deepEqual(emitted, []);
  t.mock.timers.tick(1);
  assert.deepEqual(emitted, ["capture me"]);
  buffer.close();
});

it("flushes held output as soon as the durable batch is acknowledged", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { TerminalOutbox, hasPendingOutput, onOutputSettled } = await import("../src/terminal-outbox.js");
  const directory = await mkdtemp(join(tmpdir(), "relay-live-output-"));
  try {
    const outbox = new TerminalOutbox(directory);
    outbox.negotiate(true, true);
    const send: typeof fetch = async (_url, init) => {
      const { reports } = JSON.parse(String(init?.body));
      return Response.json({ receipts: reports.map(({ id, digest }: { id: string; digest: string }) => ({ id, digest, status: 200 })) });
    };
    const fetchFn = outbox.wrapFetch(send);
    const commandId = "pending-command";
    await outbox.retain({ type: "run.output.batch", commandId, entries: [{ stream: "stdout", text: "first", sequence: 0 }] }).durable;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const emitted: string[] = [];
    const buffer = new OutputEventBuffer(entries => emitted.push(...entries.map(entry => entry.text)), {
      delayMs: 5, maxDelayMs: 10_000, isBusy: () => hasPendingOutput(fetchFn, commandId),
    });
    const unwatch = onOutputSettled(fetchFn, commandId, () => buffer.resume());
    try {
      buffer.push("stdout", "second");
      t.mock.timers.tick(5);
      assert.deepEqual(emitted, []);
      await outbox.replay(send, "http://test/events", "token");
      assert.deepEqual(emitted, ["second"]);
    } finally {
      unwatch();
      buffer.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps the first output fast and batches sustained output over 100ms", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const emitted: string[] = [];
  const buffer = new OutputEventBuffer(entries => emitted.push(entries[0].text));
  buffer.push("stdout", "start");
  t.mock.timers.tick(25);
  assert.deepEqual(emitted, ["start"]);
  for (const char of "abcd") {
    buffer.push("stdout", char);
    t.mock.timers.tick(25);
  }
  assert.deepEqual(emitted, ["start", "abcd"]);
  buffer.close();
});

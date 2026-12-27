import assert from "node:assert/strict";
import { it } from "node:test";
import { createAttachmentQueue } from "../src/lib/taskAttachments.js";

it("serializes uploads across selections and skips cancelled drafts after a failure", async () => {
  const enqueue = createAttachmentQueue();
  const signal = new AbortController().signal;
  const removed = new AbortController();
  const calls: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = enqueue(signal, async () => { calls.push(1); await gate; throw new Error("failed"); });
  const second = enqueue(removed.signal, async () => calls.push(2));
  const third = enqueue(signal, async () => calls.push(3));
  await Promise.resolve();
  assert.deepEqual(calls, [1]);
  removed.abort();
  release();
  await assert.rejects(first, /failed/);
  await assert.rejects(second, { name: "AbortError" });
  await third;
  assert.deepEqual(calls, [1, 3]);
});

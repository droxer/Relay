import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { readAdapterOutput } from "../src/permission-adapters/adapter-output.js";

test("adapter output preserves split UTF-8, CRLF and the final unterminated frame", async () => {
  const input = new PassThrough();
  const lines: string[] = [];
  const closed = Promise.withResolvers<void>();
  readAdapterOutput(input, line => lines.push(line), closed.reject, closed.resolve);
  const bytes = Buffer.from("界\r");
  input.write(bytes.subarray(0, 1));
  input.write(bytes.subarray(1));
  input.end("\nnext\nlast");
  await closed.promise;
  assert.deepEqual(lines, ["界", "next", "last"]);
});

test("adapter output accepts the exact limit and never dispatches frames after overflow", async () => {
  const input = new PassThrough();
  const sizes: number[] = [];
  const errors: Error[] = [];
  const closed = Promise.withResolvers<void>();
  readAdapterOutput(input, line => sizes.push(line.length), error => errors.push(error), closed.resolve);
  const full = "a".repeat(4 * 1024 * 1024);
  input.write(full + "\n");
  input.write(full);
  input.write("x\nignored\n");
  input.end("late\n");
  await closed.promise;
  assert.deepEqual(sizes, [full.length]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /output line exceeded/i);
});

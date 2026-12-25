import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { TokenUsageAccumulator } from "../../relay-core/src/token-usage.js";
import { CodexStreamRenderer } from "../../relay-core/src/renderers.js";
import { runCodexTurn } from "../src/permission-adapters/codex-app-server.js";
import { CodexExecEventTranslator } from "../src/permission-adapters/codex-exec-events.js";

const breakdown = (input: number, output: number, cache: number) => ({
  inputTokens: input, outputTokens: output, cachedInputTokens: cache,
});

describe("Codex terminal token usage", () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    it(`keeps only this run's usage when a resumed turn is ${status}`, () => {
      const translator = new CodexExecEventTranslator();
      translator.threadStarted("thread");
      translator.turnStarted("turn");
      translator.notification("thread/tokenUsage/updated", {
        threadId: "thread", turnId: "turn", tokenUsage: {
          total: breakdown(1100, 110, 880), last: breakdown(100, 10, 80),
        },
      });
      translator.notification("thread/tokenUsage/updated", {
        threadId: "thread", turnId: "turn", tokenUsage: {
          total: breakdown(1300, 130, 1040), last: breakdown(200, 20, 160),
        },
      });
      const usage = new TokenUsageAccumulator("codex");
      for (const event of translator.notification("turn/completed", {
        threadId: "thread", turn: { id: "turn", status },
      })) usage.record(event);
      for (const event of translator.finish()) usage.record(event);
      assert.deepEqual(usage.finish(), {
        input: 60, output: 30, cache: 240, cacheRead: 240, cacheWrite: 0, total: 330, source: "codex",
      });
    });
  }

  it("leaves counts unreported if the runtime stopped before reporting any", () => {
    const translator = new CodexExecEventTranslator();
    translator.threadStarted("thread");
    translator.turnStarted("turn");
    const usage = new TokenUsageAccumulator("codex");
    for (const event of translator.notification("turn/completed", {
      threadId: "thread", turn: { id: "turn", status: "interrupted" },
    })) usage.record(event);
    for (const event of translator.finish()) usage.record(event);
    assert.equal(usage.finish(), undefined);
  });

  for (const ending of ["cancel", "exit"] as const) {
    it(`flushes reported usage on ${ending} before turn/completed`, {
      skip: process.platform === "win32", timeout: 10_000,
    }, async () => {
      const root = mkdtempSync(join(tmpdir(), "relay-codex-token-"));
      const fake = join(root, "codex.cjs");
      writeFileSync(fake, String.raw`#!/usr/bin/env node
const { createInterface } = require("node:readline");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const note = (method, params) => send({ method, params });
createInterface({ input: process.stdin }).on("line", line => {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: { thread: { id: "thread" } } });
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "turn" } } });
    const scope = { threadId: "thread", turnId: "turn" };
    const counts = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 };
    note("thread/tokenUsage/updated", { ...scope, tokenUsage: { total: counts, last: counts } });
    note("item/completed", { ...scope, item: { id: "reply", type: "agentMessage", text: "usage-ready" } });
    if ("${ending}" === "exit") process.stdout.write("", () => process.exit(1));
  }
});
`, { mode: 0o700 });
      const abort = new AbortController();
      const usage = new TokenUsageAccumulator("codex");
      const renderer = new CodexStreamRenderer();
      try {
        const code = await runCodexTurn({ cwd: root, config: [], prompt: "test" }, {
          codexBin: fake, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]),
          emit: event => {
            usage.record(event);
            if (event.type === "relay.runtime.usage") {
              assert.equal(renderer.feed(JSON.stringify(event) + "\n"), "", "usage metadata must not render as raw JSON");
            }
            if (ending === "cancel" && (event.item as { text?: string } | undefined)?.text === "usage-ready") abort.abort();
          },
          listen: () => undefined,
        });
        assert.equal(code, ending === "cancel" ? 130 : 1);
        assert.deepEqual(usage.finish(), {
          input: 20, output: 10, cache: 80, cacheRead: 80, cacheWrite: 0, total: 110, source: "codex",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

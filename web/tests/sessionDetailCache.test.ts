import assert from "node:assert/strict";
import { it } from "node:test";
import { readSessionDetails, writeSessionDetail, type CachedSessionDetail } from "../src/lib/sessionDetailCache.js";

it("bounds both individual snapshots and the complete account cache", () => {
  const values = new Map<string, string>();
  const storage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  try {
    const hydratedAt = Date.now();
    const stamp = new Date(hydratedAt).toISOString();
    const detail = (id: string, taskGoal = ""): CachedSessionDetail => ({
      hydratedAt,
      snapshot: {
        id, taskGoal, status: "completed", phase: "running", workspacePath: "/workspace",
        createdAt: stamp, updatedAt: stamp, participants: [], events: [], decisions: [],
        agentRuns: [], artifacts: [], collaborationRounds: [],
      },
    });
    for (let index = 0; index < 10; index++) {
      writeSessionDetail("account", detail(String(index), "x".repeat(180_000)));
    }
    assert.deepEqual(readSessionDetails("account").map(({ snapshot }) => snapshot.id), ["9", "8", "7", "6", "5", "4", "3", "2"]);
    assert.ok(values.get("relay.thread-details.v1:account")!.length < 2_000_000);
    assert.deepEqual(readSessionDetails("other"), []);
    const previous = values.get("relay.thread-details.v1:account");
    writeSessionDetail("account", detail("oversized", "x".repeat(5_000_000)));
    assert.equal(values.get("relay.thread-details.v1:account"), previous);
  } finally {
    if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

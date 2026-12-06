import assert from "node:assert/strict";
import { it } from "node:test";
import { readSessionDetails, writeSessionDetail, type CachedSessionDetail } from "../src/lib/sessionDetailCache.js";

it("keeps the newest contiguous snapshots within the serialized storage limit", () => {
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
    writeSessionDetail("account", detail("oldest"));
    writeSessionDetail("account", detail("large-old", "x".repeat(900_000)));
    writeSessionDetail("account", detail("previous", "x".repeat(500_000)));
    writeSessionDetail("account", detail("current", "x".repeat(800_000)));
    assert.deepEqual(readSessionDetails("account").map(({ snapshot }) => snapshot.id), ["current", "previous"]);
    assert.deepEqual(readSessionDetails("other"), []);

    const limit = 2_000_000;
    const boundary = detail("boundary");
    boundary.snapshot.taskGoal = "x".repeat(limit - JSON.stringify([boundary]).length);
    writeSessionDetail("account", boundary);
    assert.deepEqual(readSessionDetails("account"), [boundary]);
    boundary.snapshot.taskGoal += "x";
    writeSessionDetail("account", boundary);
    assert.deepEqual(readSessionDetails("account"), []);
  } finally {
    if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

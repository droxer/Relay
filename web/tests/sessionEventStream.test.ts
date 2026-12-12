import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isTerminalSessionStatus,
  lastSessionEventId,
  parseSequenceCursor,
  sessionEventSequence,
  sessionEventsUrl,
  shouldTailSessionEvents,
} from "../src/lib/sessionEventStream.js";
import type { RelaySession } from "../src/types.js";

function session(partial: Partial<RelaySession>): RelaySession {
  return {
    id: "ses_1",
    workspacePath: "/workspace",
    taskGoal: "fix auth",
    participants: ["human"],
    status: "running",
    phase: "created",
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    agentRuns: [],
    artifacts: [],
    decisions: [],
    events: [],
    ...partial,
  } as RelaySession;
}

describe("session event stream helpers", () => {
  it("finds the last cached event id for the active session", () => {
    assert.equal(lastSessionEventId([
      session({
        id: "ses_1",
        events: [
          { id: "evt_1", type: "session.created", sessionId: "ses_1", timestamp: "2026-06-20T00:00:00.000Z", workspacePath: "/workspace", taskGoal: "fix auth", participants: ["human"] },
          { id: "evt_2", type: "session.status", sessionId: "ses_1", timestamp: "2026-06-20T00:00:01.000Z", status: "running", phase: "approved" },
        ],
      }),
    ], "ses_1"), "evt_2");
  });

  it("returns undefined without a cached session event cursor", () => {
    assert.equal(lastSessionEventId(undefined, "ses_1"), undefined);
    assert.equal(lastSessionEventId([session({ id: "other" })], "ses_1"), undefined);
    assert.equal(lastSessionEventId([session({ id: "ses_1" })], "ses_1"), undefined);
  });

  it("builds an encoded session stream URL with an optional cursor", () => {
    assert.equal(sessionEventsUrl("ses 1"), "/api/v1/threads/ses%201/events");
    assert.equal(sessionEventsUrl("ses 1", "evt/2"), "/api/v1/threads/ses%201/events?after=evt%2F2");
    assert.equal(
      sessionEventsUrl("ses 1", "evt/2", 42),
      "/api/v1/threads/ses%201/events?afterSequence=42&cursor=sequence",
    );
  });

  it("derives monotonic sequence cursors from cached sessions and SSE ids", () => {
    assert.equal(sessionEventSequence(undefined, "ses_1"), undefined);
    assert.equal(sessionEventSequence([session({ id: "ses_1", events: [] })], "ses_1"), undefined);
    assert.equal(
      sessionEventSequence([
        session({
          id: "ses_1",
          eventStart: 10,
          events: [
            { id: "evt_10", type: "session.status", sessionId: "ses_1", timestamp: "2026-06-20T00:00:01.000Z", status: "running", phase: "codex" },
            { id: "evt_11", type: "session.status", sessionId: "ses_1", timestamp: "2026-06-20T00:00:02.000Z", status: "running", phase: "codex" },
          ],
        }),
      ], "ses_1"),
      12,
    );
    assert.equal(parseSequenceCursor("seq:0"), 1);
    assert.equal(parseSequenceCursor("seq:41"), 42);
    assert.equal(parseSequenceCursor("evt_41"), undefined);
    assert.equal(parseSequenceCursor("seq:abc"), undefined);
  });

  it("tails only sessions that can still receive events", () => {
    assert.equal(shouldTailSessionEvents("running"), true);
    assert.equal(shouldTailSessionEvents("waiting_for_human"), true);
    assert.equal(shouldTailSessionEvents("completed"), false);
    assert.equal(shouldTailSessionEvents("failed"), false);
    assert.equal(shouldTailSessionEvents("cancelled"), false);
    assert.equal(shouldTailSessionEvents(undefined), false);
  });

  it("identifies terminal session statuses", () => {
    assert.equal(isTerminalSessionStatus("completed"), true);
    assert.equal(isTerminalSessionStatus("failed"), true);
    assert.equal(isTerminalSessionStatus("cancelled"), true);
    assert.equal(isTerminalSessionStatus("running"), false);
    assert.equal(isTerminalSessionStatus("waiting_for_human"), false);
    assert.equal(isTerminalSessionStatus(undefined), false);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ManagerProposal } from "../src/domain-types/project-manager.js";
import type { DerivedMessage } from "../src/lib/projectMessages.js";
import { placeThreadProposals } from "../src/lib/managerProposals.js";

function proposal(overrides: Partial<ManagerProposal> = {}): ManagerProposal {
  return {
    id: "prop-1",
    projectId: "proj-1",
    threadId: "thread-1",
    agentId: "agent-1",
    runId: "run-1",
    state: "applied",
    revision: 2,
    createdAt: "2026-11-06T00:01:00Z",
    operations: [],
    ...overrides,
  };
}

function userMessage(id: string, timestamp: string): DerivedMessage {
  return { kind: "user", id, timestamp, text: "hello" };
}

function agentMessage(
  id: string,
  runId: string,
  timestamp: string,
  extra: Partial<Extract<DerivedMessage, { kind: "agent" }>> = {},
): DerivedMessage {
  return {
    kind: "agent",
    id,
    runId,
    timestamp,
    agent: "codex",
    streaming: false,
    stdout: "reply",
    stderr: "",
    collaborations: [],
    attachments: [],
    ...extra,
  };
}

describe("placeThreadProposals", () => {
  it("anchors each proposal to the agent turn that produced it across multiple rounds", () => {
    const messages: DerivedMessage[] = [
      userMessage("u1", "2026-11-06T00:00:00Z"),
      agentMessage("t:run:run-1", "run-1", "2026-11-06T00:00:10Z"),
      userMessage("u2", "2026-11-06T00:02:00Z"),
      agentMessage("t:run:run-2", "run-2", "2026-11-06T00:02:10Z"),
      userMessage("u3", "2026-11-06T00:04:00Z"),
      agentMessage("t:run:run-3", "run-3", "2026-11-06T00:04:10Z"),
    ];
    // Backend returns newest-first.
    const placed = placeThreadProposals([
      proposal({ id: "prop-3", runId: "run-3", state: "pending", createdAt: "2026-11-06T00:04:20Z" }),
      proposal({ id: "prop-1", runId: "run-1", state: "applied", createdAt: "2026-11-06T00:00:20Z" }),
    ], messages);

    assert.deepEqual(placed.byMessageId.get("t:run:run-1")?.map(p => p.id), ["prop-1"]);
    assert.equal(placed.byMessageId.get("t:run:run-2"), undefined);
    assert.deepEqual(placed.byMessageId.get("t:run:run-3")?.map(p => p.id), ["prop-3"]);
    assert.deepEqual(placed.trailing, []);
  });

  it("anchors to the final block when a live message splits a run", () => {
    const messages: DerivedMessage[] = [
      agentMessage("t:run:run-1", "run-1", "2026-11-06T00:00:10Z", { continued: true }),
      userMessage("u-live", "2026-11-06T00:00:20Z"),
      agentMessage("t:run:run-1:after:u-live", "run-1", "2026-11-06T00:00:25Z"),
    ];
    const placed = placeThreadProposals([proposal({ id: "prop-1", runId: "run-1" })], messages);

    assert.equal(placed.byMessageId.get("t:run:run-1"), undefined);
    assert.deepEqual(placed.byMessageId.get("t:run:run-1:after:u-live")?.map(p => p.id), ["prop-1"]);
    assert.deepEqual(placed.trailing, []);
  });

  it("orders multiple proposals for the same turn chronologically", () => {
    const messages: DerivedMessage[] = [
      agentMessage("t:run:run-1", "run-1", "2026-11-06T00:00:10Z"),
    ];
    const placed = placeThreadProposals([
      proposal({ id: "prop-new", runId: "run-1", state: "applied", createdAt: "2026-11-06T00:00:30Z" }),
      proposal({ id: "prop-old", runId: "run-1", state: "superseded", createdAt: "2026-11-06T00:00:20Z" }),
    ], messages);

    assert.deepEqual(placed.byMessageId.get("t:run:run-1")?.map(p => p.id), ["prop-old", "prop-new"]);
  });

  it("falls back to sourceMessageId when the run has no agent message in the transcript", () => {
    const messages: DerivedMessage[] = [
      userMessage("u1", "2026-11-06T00:00:00Z"),
      userMessage("u2", "2026-11-06T00:02:00Z"),
      agentMessage("t:run:run-2", "run-2", "2026-11-06T00:02:10Z"),
    ];
    const placed = placeThreadProposals([
      proposal({ id: "prop-1", runId: null, sourceMessageId: "u1", state: "applied" }),
    ], messages);

    assert.deepEqual(placed.byMessageId.get("u1")?.map(p => p.id), ["prop-1"]);
    assert.deepEqual(placed.trailing, []);
  });

  it("omits settled proposals from unloaded earlier history instead of pinning them at the bottom", () => {
    const messages: DerivedMessage[] = [
      userMessage("u2", "2026-11-06T00:05:00Z"),
      agentMessage("t:run:run-2", "run-2", "2026-11-06T00:05:10Z"),
    ];
    const placed = placeThreadProposals([
      proposal({ id: "prop-old-applied", runId: "run-1", state: "applied", createdAt: "2026-11-06T00:01:00Z" }),
      proposal({ id: "prop-old-pending", runId: "run-1", state: "pending", createdAt: "2026-11-06T00:01:05Z" }),
    ], messages, {
      knownRunIds: new Set(["run-1", "run-2"]),
      hasEarlierMessages: true,
    });

    assert.equal(placed.byMessageId.size, 0);
    assert.deepEqual(placed.trailing.map(p => p.id), ["prop-old-pending"]);
  });

  it("places unmatched proposals in trailing when the transcript has no matching turn", () => {
    const placed = placeThreadProposals([
      proposal({ id: "prop-1", runId: "run-missing", state: "pending" }),
    ], []);

    assert.equal(placed.byMessageId.size, 0);
    assert.deepEqual(placed.trailing.map(p => p.id), ["prop-1"]);
  });
});

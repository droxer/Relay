import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildCollaborationTree, subagentRuns } from "../src/lib/collaborationTree.js";
import type { CodexCollaborationEvent } from "relay-core";

describe("buildCollaborationTree", () => {
  it("builds a nested tree and applies the latest child status", () => {
    const events: CodexCollaborationEvent[] = [
      {
        id: "spawn-reviewer",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "root",
        receiverThreadIds: ["reviewer"],
        prompt: "Review the protocol changes\nFocus on compatibility.",
        model: null,
        reasoningEffort: "high",
        agentsStates: { reviewer: { status: "running", message: "Reading" } },
      },
      {
        id: "spawn-tester",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "reviewer",
        receiverThreadIds: ["tester"],
        prompt: "Run focused tests",
        model: null,
        reasoningEffort: null,
        agentsStates: { tester: { status: "running", message: null } },
      },
      {
        id: "wait-all",
        tool: "wait",
        status: "completed",
        senderThreadId: "root",
        receiverThreadIds: ["reviewer", "tester"],
        prompt: null,
        model: null,
        reasoningEffort: null,
        agentsStates: {
          reviewer: { status: "completed", message: "Looks good" },
          tester: { status: "completed", message: "Tests passed" },
        },
      },
    ];

    assert.deepEqual(buildCollaborationTree(events), [{
      threadId: "reviewer",
      parentThreadId: "root",
      label: "Review the protocol changes",
      prompt: "Review the protocol changes\nFocus on compatibility.",
      model: null,
      reasoningEffort: "high",
      status: "completed",
      message: "Looks good",
      children: [{
        threadId: "tester",
        parentThreadId: "reviewer",
        label: "Run focused tests",
        prompt: "Run focused tests",
        model: null,
        reasoningEffort: null,
        status: "completed",
        message: "Tests passed",
        children: [],
      }],
    }]);
  });

  it("settles unfinished exec-stream states when the root run has completed", () => {
    const events: CodexCollaborationEvent[] = [{
      id: "spawn-child",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "root",
      receiverThreadIds: ["child"],
      prompt: "",
      model: null,
      reasoningEffort: null,
      agentsStates: { child: { status: "pendingInit", message: null } },
    }];

    assert.equal(buildCollaborationTree(events, { settled: true })[0]?.status, "completed");
    assert.equal(buildCollaborationTree(events, { settled: true, interrupted: true })[0]?.status, "interrupted");
  });

  it("joins child events across a live message and isolates reused IDs across runs", () => {
    const spawn: CodexCollaborationEvent = {
      id: "spawn", tool: "spawnAgent", status: "completed", senderThreadId: "root",
      receiverThreadIds: ["child"], prompt: "Check login", model: null, reasoningEffort: null,
      agentsStates: { child: { status: "running", message: null } },
    };
    const block = {
      kind: "agent", agent: "claude", agentId: "review", runId: "first", id: "first", timestamp: "",
      streaming: false, stdout: "", stderr: "", attachments: [], collaborations: [spawn],
    } as const;
    const runs = subagentRuns([
      { ...block, attachments: [], collaborations: [spawn], continued: true },
      { ...block, attachments: [], id: "after", collaborations: [{ ...spawn, tool: "wait",
        agentsStates: { child: { status: "errored", message: "Failure" } } }] },
      { ...block, attachments: [], collaborations: [spawn], id: "second", runId: "second", streaming: true },
    ], { review: "Reviewer" });
    assert.deepEqual(runs.map(run => [run.runId, run.label, run.streaming]), [
      ["second", "Reviewer", true], ["first", "Reviewer", false],
    ]);
    assert.equal(buildCollaborationTree(runs[1]!.events)[0]?.status, "errored");
  });
});

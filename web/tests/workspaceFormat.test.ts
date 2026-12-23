import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatDueDate, taskAssigneeName } from "../src/lib/workspaceFormat.js";
import type { UserAgent } from "../src/types.js";

const agent = (id: string, displayName: string): UserAgent => ({
  id,
  supervisorUserId: "user-1",
  displayName,
  executorKind: "claude",
  skillPolicy: {},
  toolPolicy: {},
  modelPolicy: {},
  enabled: true,
  availability: "ready",
  version: 1,
  placements: [],
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
});

describe("taskAssigneeName", () => {
  it("resolves an assigned agent id to its display name", () => {
    const name = taskAssigneeName(
      { assignedAgentId: "agent-1", assignedAgent: "claude" },
      [agent("agent-1", "Reviewer")],
    );
    assert.equal(name, "Reviewer");
  });

  it("falls back to the executor CLI label when the id is unknown", () => {
    const name = taskAssigneeName(
      { assignedAgentId: "agent-missing", assignedAgent: "codex" },
      [agent("agent-1", "Reviewer")],
    );
    assert.equal(name, "Codex");
  });

  it("falls back to the executor CLI label when no roster is provided", () => {
    assert.equal(taskAssigneeName({ assignedAgent: "opencode" }, undefined), "OpenCode");
  });

  it("returns empty when nothing is assigned", () => {
    assert.equal(taskAssigneeName({}, [agent("agent-1", "Reviewer")]), "");
  });
});

describe("formatDueDate", () => {
  it("preserves the local calendar date and raw invalid values", () => {
    assert.equal(formatDueDate("2024-02-29", "en-US"), "Feb 29, 2024");
    assert.equal(formatDueDate("unknown", "en-US"), "unknown");
  });

  it("keeps the year on board cards only for deadlines outside the current year", () => {
    const current = new Date().getFullYear();
    assert.equal(formatDueDate(`${current}-07-19`, "en-US", "other-years"), "Jul 19");
    assert.equal(formatDueDate(`${current + 1}-07-19`, "en-US", "other-years"), `Jul 19, ${current + 1}`);
    assert.equal(formatDueDate("2024-07-19", "en-US", "never"), "Jul 19");
  });
});

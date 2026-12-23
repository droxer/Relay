import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  provisionalProjectName,
  setupApplyInput,
  setupDraftFromProposal,
  keptMemberIds,
  setupDraftingAllowed,
  setupNeedsAttention,
  setupTaskAfterTitles,
  setupTasksApplyInput,
  setupAwaitingApply,
} from "../src/lib/projectSetup.ts";
import type { ProjectRecord, ProjectSetupProposal } from "../src/types.ts";
import { projectDirectoryEntry } from "../src/lib/projectDirectory.ts";

const project = {
  id: "p",
  version: 3,
  name: "Launch our marketing site",
  description: "Launch our marketing site",
  members: [],
  botAgentId: null,
} as unknown as ProjectRecord;

const proposal: ProjectSetupProposal = {
  name: "Spring launch",
  goal: "Ship by March 14",
  context: "Use Next.js.",
  botAgentId: "gone",
  members: [
    { agentId: "gone", role: "planner", issue: "agent_not_found" },
    { agentId: "ada", role: "planner", roleLevel: "senior" },
    { agentId: "bo", role: "implementer", instructions: "Mobile first" },
  ],
  tasks: [
    { key: "sitemap", title: "Draft the sitemap", assignedAgentId: "ada" },
    { title: "Hire a designer", assignedAgentId: "gone", after: ["sitemap"] },
  ],
};

describe("provisionalProjectName", () => {
  it("uses the intent's first line without trailing punctuation", () => {
    assert.equal(provisionalProjectName("\n  Launch the site.\nWith pricing", "New project"), "Launch the site");
  });
  it("clips long intents on a word boundary", () => {
    const name = provisionalProjectName("Build a customer support knowledge base that answers billing questions in three languages", "x");
    assert.ok(name.length <= 61);
    assert.ok(name.endsWith("…"));
    assert.ok(!name.slice(0, -1).endsWith(" "));
  });
  it("falls back when the intent is blank", () => {
    assert.equal(provisionalProjectName("   ", "New project"), "New project");
  });
});

describe("setup drafts", () => {
  it("leaves blocked members unchecked", () => {
    const draft = setupDraftFromProposal(proposal, project);
    assert.deepEqual(draft.members.map((m) => m.include), [false, true, true]);
  });

  it("applies the brief, kept roster, and the setup closing in one patch", () => {
    const draft = setupDraftFromProposal(proposal, project);
    const input = setupApplyInput(project, draft);
    assert.equal(input.expectedVersion, 3);
    assert.equal(input.name, "Spring launch");
    assert.equal(input.goal, "Ship by March 14");
    assert.equal(input.description, undefined, "an unchanged brief is not resent");
    assert.equal(input.setupResolution, "applied");
    assert.deepEqual(input.members?.map((m) => m.agentId), ["ada", "bo"]);
    assert.ok(input.members?.every((member) => !("role" in member) && !("roleLevel" in member)));
    assert.equal(input.members?.[1].instructions, "Mobile first");
    assert.equal(input.botAgentId, undefined);
  });

  it("leaves the proposal open while the selected tasks are filed", () => {
    const draft = setupDraftFromProposal(proposal, project);
    const input = setupApplyInput(project, draft, { resolveSetup: false });
    assert.equal(input.goal, "Ship by March 14");
    assert.equal(input.botAgentId, undefined);
    assert.equal(input.setupResolution, undefined);
  });

  it("ignores legacy management hints in setup proposals", () => {
    const managed = { ...project, managerAgentId: "bo" } as ProjectRecord;
    const named = { ...proposal, members: proposal.members?.map((m) => (m.agentId === "bo" ? { ...m, projectManager: true } : m)) };
    const input = setupApplyInput(managed, setupDraftFromProposal(named, managed));
    assert.deepEqual(input.members?.map((m) => m.projectManager ?? false), [false, false]);
  });

  it("leaves the roster alone when the owner keeps no members", () => {
    const draft = setupDraftFromProposal(proposal, project);
    const input = setupApplyInput(project, { ...draft, members: draft.members.map((m) => ({ ...m, include: false })) });
    assert.equal(input.members, undefined);
    assert.equal(input.botAgentId, undefined);
  });

  it("applies kept tasks by key and drops assignees who are not kept members", () => {
    const draft = setupDraftFromProposal(proposal, project);
    assert.deepEqual(draft.tasks.map((task) => task.key), ["sitemap", "task-2"], "an unkeyed task is keyed by position");
    assert.deepEqual(setupTasksApplyInput("setup_1", draft, keptMemberIds(draft)), {
      draftId: "setup_1",
      taskKeys: ["sitemap", "task-2"],
      assignedAgentIds: { sitemap: "ada", "task-2": null },
    });
  });

  it("names a task's kept prerequisites and drops the ones left out", () => {
    const draft = setupDraftFromProposal(proposal, project);
    const [sitemap, designer] = draft.tasks;
    assert.deepEqual(setupTaskAfterTitles(designer, draft.tasks), ["Draft the sitemap"]);
    const without = [{ ...sitemap, include: false }, designer];
    assert.deepEqual(setupTaskAfterTitles(designer, without), []);
    const input = setupTasksApplyInput("setup_1", { ...draft, tasks: without }, new Set());
    assert.deepEqual(input.taskKeys, ["task-2"]);
  });

  it("shows only open setups", () => {
    assert.equal(setupNeedsAttention(undefined), false);
    assert.equal(setupNeedsAttention({ state: "applied" } as never), false);
    assert.equal(setupNeedsAttention({ state: "failed" } as never), true);
  });
});

describe("setupDraftingAllowed", () => {
  it("drafts setup only for a fresh project but plans for either kind", () => {
    const existing = { ...project, workspaceHostPath: "/Users/ada/code/site" };
    assert.equal(setupDraftingAllowed(project), true);
    assert.equal(setupDraftingAllowed(existing), false);
    assert.equal(setupDraftingAllowed(existing, "setup"), false);
    assert.equal(setupDraftingAllowed(existing, "plan"), true);
  });
});

describe("setupAwaitingApply", () => {
  const proposed = {
    ...project,
    setup: { state: "proposed", intent: "x", agentId: "a", threadId: "t1", startedAt: "", proposal },
  } as unknown as ProjectRecord;

  it("omits private record and member details without changing the original", () => {
    const full = {
      ...project, context: "notes", contextRevision: 2, goal: "Launch", workspaceHostPath: "/local",
      members: [{ agentId: "a", enabled: true, role: "planner", responsibilities: "plan", instructions: "draft" }],
    } as ProjectRecord;
    const entry = projectDirectoryEntry(full);
    for (const key of ["context", "contextRevision", "description", "goal", "workspaceHostPath"]) {
      assert.ok(!(key in entry), key);
      assert.ok(key in full, key);
    }
    assert.deepEqual(entry.members, [{ agentId: "a", enabled: true, role: "planner" }]);
    assert.equal(full.members[0].instructions, "draft");
  });

  it("points the setup thread at an unapplied proposal", () => {
    assert.equal(setupAwaitingApply(proposed, "t1"), proposed.setup);
    const summary = projectDirectoryEntry(proposed);
    assert.equal(summary.setupSummary?.proposedTaskCount, 2);
    assert.equal(setupAwaitingApply(summary, "t1"), summary.setupSummary);
    assert.equal(setupAwaitingApply(summary, "t2"), null);
  });

  it("stays quiet in other threads and once the setup is resolved", () => {
    assert.equal(setupAwaitingApply(proposed, "t2"), null);
    assert.equal(setupAwaitingApply(proposed, undefined), null);
    assert.equal(setupAwaitingApply(null, "t1"), null);
    for (const state of ["drafting", "applied", "dismissed", "failed"]) {
      const other = { ...proposed, setup: { ...proposed.setup!, state } } as unknown as ProjectRecord;
      assert.equal(setupAwaitingApply(other, "t1"), null, state);
    }
  });
});

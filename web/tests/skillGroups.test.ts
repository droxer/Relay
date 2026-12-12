import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SkillRecord } from "../src/domain-types/skills.js";
import { filterSkillGroups, groupSkills, isSkillGrantedToViewer, searchSkillGroups, subNamespaceOf } from "../src/lib/skillGroups.js";

function skill(name: string, patch: Partial<SkillRecord> = {}): SkillRecord {
  return {
    id: name, ownerUserId: "user", name, displayName: name, slug: name, namespace: "", description: "",
    visibility: "private", source: "upload", currentRevisionId: "r", stableRevisionId: "r",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...patch,
  };
}

function gitSkill(name: string, url: string, subpath: string, namespace = "") {
  return skill(name, { namespace, source: "git", sourceRef: { url, ref: "main", subpath } });
}

const summary = (groups: ReturnType<typeof groupSkills>) =>
  groups.map((group) => [group.label, group.qualifier, group.skills.map((item) => item.id)]);

describe("groupSkills", () => {
  it("groups Git, uploaded and authored Skills by the first declared namespace segment", () => {
    assert.deepEqual(summary(groupSkills([
      gitSkill("architect", "https://github.com/acme/pstack", "skills/design/architect", "pstack/design"),
      gitSkill("arena", "https://github.com/acme/pstack", "skills/arena", "pstack"),
      gitSkill("writing-for-agents", "https://github.com/acme/matt-pocock-skills", "skills/productivity/writing-for-agents", "matt-pocock-skills"),
      gitSkill("wait-what", "https://github.com/acme/matt-pocock-skills", "skills/engineering/wait-what", "matt-pocock-skills"),
      skill("review", { namespace: "pstack", slug: "skill-3/pstack/review" }),
      skill("draft", { namespace: "pstack/editorial", source: "authored" }),
    ])), [
      ["matt-pocock-skills", null, ["wait-what", "writing-for-agents"]],
      ["pstack", null, ["architect", "arena", "draft", "review"]],
    ]);
  });

  it("groups Git bundles by repository across folders, case and URL suffixes", () => {
    assert.deepEqual(summary(groupSkills([
      gitSkill("tdd", "https://github.com/acme/skills", "skills/engineering/tdd"),
      gitSkill("triage", "https://github.com/Acme/skills.git/", "skills/product/triage"),
      gitSkill("root", "https://github.com/acme/SKILLS", ""),
    ])), [["skills", null, ["root", "tdd", "triage"]]]);
  });

  it("qualifies colliding repository names and retains their owner label when filtering", () => {
    const groups = groupSkills([
      gitSkill("tdd", "https://github.com/acme/review", "engineering/tdd"),
      gitSkill("triage", "https://github.com/example/Review", "product/triage"),
      skill("edit", { namespace: "review" }),
    ]);
    assert.deepEqual(summary(groups), [
      ["review", null, ["edit"]],
      ["review", "acme", ["tdd"]],
      ["Review", "example", ["triage"]],
    ]);
    assert.deepEqual(summary(searchSkillGroups(groups, "example/review", "Ungrouped")), [
      ["Review", "example", ["triage"]],
    ]);
  });

  it("puts Skills without a namespace or a valid Git source last", () => {
    const groups = groupSkills([
      skill("notes", { slug: "user/notes", source: "authored" }),
      gitSkill("old", "malformed", ""),
      skill("a", { namespace: "acme" }),
    ]);
    assert.deepEqual(summary(groups), [["acme", null, ["a"]], [null, null, ["notes", "old"]]]);
    assert.deepEqual(summary(searchSkillGroups(groups, "未分组", "未分组")), [[null, null, ["notes", "old"]]]);
  });

  it("computes group kind, rollups, and filters by visibility and source", () => {
    const groups = groupSkills([
      skill("alpha", { namespace: "acme/frontend", visibility: "public", grantedAgentCount: 3, updatedAt: "2026-04-02T10:00:00Z" }),
      skill("beta", { namespace: "acme", visibility: "private", grantedAgentCount: 1, updatedAt: "2026-04-05T10:00:00Z" }),
      gitSkill("gamma", "https://github.com/org/pack", "skills/gamma"),
    ]);
    const acme = groups.find((g) => g.label === "acme");
    const pack = groups.find((g) => g.label === "pack");
    assert.equal(acme?.kind, "namespace");
    assert.equal(acme?.publicCount, 1);
    assert.equal(acme?.privateCount, 1);
    assert.equal(acme?.totalGrantedAgents, 4);
    assert.equal(acme?.latestUpdatedAt, "2026-04-05T10:00:00Z");
    assert.equal(pack?.kind, "git");
    assert.equal(pack?.repoOwner, "org");
    assert.equal(pack?.repoUrl, "https://github.com/org/pack");

    const publicOnly = filterSkillGroups(groups, { visibility: "public" }, "Ungrouped");
    assert.deepEqual(summary(publicOnly), [["acme", null, ["alpha"]]]);
    assert.equal(publicOnly[0]?.totalGrantedAgents, 3);

    const gitOnly = filterSkillGroups(groups, { source: "git" }, "Ungrouped");
    assert.deepEqual(summary(gitOnly), [["pack", null, ["gamma"]]]);

    assert.equal(subNamespaceOf({ namespace: "acme/frontend/ui" }), "frontend/ui");
    assert.equal(subNamespaceOf({ namespace: "acme" }), null);
    assert.equal(subNamespaceOf({ namespace: "" }), null);
  });

  it("tracks grantedSkillCount and filters by grantStatus including grantedToAllAgents", () => {
    const groups = groupSkills([
      skill("all-agents", { namespace: "pub", visibility: "public", grantedToAllAgents: true, grantedAgentCount: 0 }),
      skill("some-agents", { namespace: "pub", visibility: "public", grantedAgentCount: 2 }),
      skill("ungranted", { namespace: "pub", visibility: "public", grantedAgentCount: 0 }),
    ]);
    assert.equal(groups[0]?.grantedSkillCount, 2);
    assert.equal(isSkillGrantedToViewer(groups[0]!.skills[0]!), true);
    assert.equal(isSkillGrantedToViewer(groups[0]!.skills[2]!), false);

    const grantedOnly = filterSkillGroups(groups, { grantStatus: "granted" }, "Ungrouped");
    assert.deepEqual(summary(grantedOnly), [["pub", null, ["all-agents", "some-agents"]]]);
    assert.equal(grantedOnly[0]?.grantedSkillCount, 2);

    const ungrantedOnly = filterSkillGroups(groups, { grantStatus: "ungranted" }, "Ungrouped");
    assert.deepEqual(summary(ungrantedOnly), [["pub", null, ["ungranted"]]]);
    assert.equal(ungrantedOnly[0]?.grantedSkillCount, 0);
  });
});

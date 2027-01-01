import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const read = (path: string) => readFile(resolve(path), "utf8");

describe("team member responsibility cards", () => {
  it("shows the member's name, avatar, lead mark, role, and level", async () => {
    const source = await read("web/src/components/TeamMemberCard.tsx");
    assert.match(source, /<div\s+className="team-work-member"[^>]*?role="group"/);
    assert.match(source, /<header className="team-work-member-head">\s*<AgentStateBadge/);
    assert.match(source, /imageUrl=\{member\.profileImageUrl\}/);
    // The lead is explicit in member cards; compact marks retain a tooltip.
    assert.match(source, /\{lead \? <LeadBadge \/> : null\}/);
    const badge = await read("web/src/components/LeadBadge.tsx");
    assert.match(badge, /<MarkLead size=\{ICON\.xs\} className="fill-current" aria-hidden="true" \/>/);
    assert.match(badge, /<Tooltip content=\{label\}>/);
    assert.match(badge, /aria-label=\{label\} tabIndex=\{0\}/);
    assert.match(badge, /\{label\}\s*<\/Badge>/);
    // The role shows the role the member will actually play, so an
    // inherited default is visible without opening the select — with a compact
    // seniority badge beside the muted role name, not a TonePill with a dot.
    assert.match(source, /const role = effectiveRoleOf\(member, config\)/);
    assert.match(source, /const roleLevel = config\.roleLevel \?\? member\.roleLevel/);
    assert.match(source, /const roleIdentity = \{ defaultRole: role, roleLevel \}/);
    assert.match(source, /<AgentRoleMeta identity=\{roleIdentity\} className="team-work-member-role" \/>/);
    assert.doesNotMatch(source, /<TonePill tone="neutral" label=\{t\(`team_work\.role_/);
    assert.doesNotMatch(source, /<AgentMetaLine\b/);
    // A responsibility is a sentence or two, not a single-line value.
    assert.match(source, /<Textarea\s+rows=\{2\}\s+value=\{config\.responsibility/);
  });

  it("keeps contract editing on the record's cards, not in the membership editors", async () => {
    const page = await read("web/src/components/TeamWorkspacePage.tsx");
    const drawer = await read("web/src/components/admin/TeamDrawer.tsx");
    // The read view is the card grid with inline edit, not the old row list.
    assert.match(page, /<TeamMemberCard\b/);
    assert.doesNotMatch(page, /className="team-profile-members"/);
    for (const source of [page, drawer]) {
      assert.doesNotMatch(source, /TeamResponsibilities|TeamMemberEditCard/);
    }
  });

  it("lays the cards out in the crew-tile card grammar", async () => {
    const css = await read("web/src/styles/teams.css");
    const grid = css.match(/\.team-work-members \{[^}]*\}/)?.[0] ?? "";
    const card = css.match(/\.team-work-member \{[^}]*\}/)?.[0] ?? "";
    assert.match(grid, /grid-template-columns: repeat\(auto-fill, minmax\(min\(300px, 100%\), 1fr\)\)/);
    assert.match(card, /background: var\(--surface-1\)/);
    assert.match(card, /border-radius: var\(--r-3\)/);
  });

  it("edits membership through one picker that marks the lead on its row", async () => {
    for (const path of [
      "web/src/components/admin/TeamDrawer.tsx",
      "web/src/components/TeamWorkspacePage.tsx",
    ]) {
      const source = await read(path);
      assert.match(source, /<TeamMemberPicker\b/, path);
      // No checkbox row per owned agent, and no separate lead select.
      assert.doesNotMatch(source, /TeamMemberOption|label=\{t\("teams\.lead"\)\}/, path);
    }
  });
});

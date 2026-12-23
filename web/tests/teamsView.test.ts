import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { teamAvailability, teamReady } from "../src/lib/taskAssignment.js";
import { teamMutationInput } from "../src/lib/teamForm.js";
import { selectedTeamForWorkspace } from "../src/lib/teamWorkspace.js";

describe("Agent team management", () => {
  it("keeps a team routable when only an on-request specialist is offline", () => {
    assert.equal(teamReady({ enabled: true, leadAgentId: "lead", memberConfigs: { optional: { participation: "on_request", required: false } }, members: [
      { id: "lead", displayName: "Lead", executorKind: "codex", enabled: true, availability: "ready" },
      { id: "optional", displayName: "Specialist", executorKind: "codex", enabled: false, availability: "offline" },
    ] }), true);
  });
  it("preserves team responsibilities while pruning removed memberships", () => {
    const input = teamMutationInput({
      name: "Delivery", leadAgentId: "lead", memberAgentIds: ["lead"], enabled: true,
      memberConfigs: { lead: { responsibility: "Integration" }, removed: { responsibility: "API" } },
      acceptanceCriteria: ["All acceptance checks pass"],
    });
    assert.deepEqual(input.memberConfigs, { lead: { responsibility: "Integration" } });
    assert.deepEqual(input.acceptanceCriteria, ["All acceptance checks pass"]);
  });
  it("keeps teams in user agent management instead of standalone admin navigation", async () => {
    const adminPageSource = await readFile(resolve("web/src/components/AdminPage.tsx"), "utf8");
    // The work-route pages moved out of App into WorkRoutePage.
    const appSource = await readFile(resolve("web/src/components/WorkRoutePage.tsx"), "utf8");
    const agentsSource = await readFile(resolve("web/src/components/AgentsPage.tsx"), "utf8");
    const teamsSource = await readFile(resolve("web/src/components/TeamsPage.tsx"), "utf8");
    const agentDetailSource = await readFile(resolve("web/src/components/AgentDetailPage.tsx"), "utf8");
    const projectWorkspaceFilesSource = await readFile(resolve("web/src/components/ProjectWorkspaceFiles.tsx"), "utf8");
    const teamWorkspaceSource = await readFile(resolve("web/src/components/TeamWorkspacePage.tsx"), "utf8");
    const teamMarkSource = await readFile(resolve("web/src/components/IdentityMark.tsx"), "utf8");
    const sideNavSource = await readFile(resolve("web/src/components/SideNav.tsx"), "utf8");
    const drawerSource = await readFile(resolve("web/src/components/admin/TeamDrawer.tsx"), "utf8");
    const pickerSource = await readFile(resolve("web/src/components/assignment/AssignmentField.tsx"), "utf8");
    // The identity rows the picker draws live in the shared roster row
    // component now — every agent/team picker renders the same team mark.
    const rosterRowSource = await readFile(resolve("web/src/components/roster/RosterOption.tsx"), "utf8");

    assert.doesNotMatch(adminPageSource, /adminTeam|adminAddTeam|<TeamsView/);
    assert.doesNotMatch(agentsSource, /agentsView|managementView|<TeamDrawer|useTeams/);
    assert.match(appSource, /route === "workflows" \? \(\s*<WorkflowsPage/s);
    assert.match(teamsSource, /className="teams-list"/);
    assert.match(teamsSource, /<TeamWorkspacePage/);
    // Skills is the agent record's own tab; a workspace tab is what must stay out.
    assert.match(agentDetailSource, /"profile", "skills", "activities"/);
    assert.doesNotMatch(agentDetailSource, /"workspace"|ThreadWorkspaceFiles|listAgentWorkspaceFiles|getAgentArtifacts|type: "artifact"/);
    assert.match(teamWorkspaceSource, /"profile", "activities"/);
    assert.doesNotMatch(teamWorkspaceSource, /"workspace"|ThreadWorkspaceFiles|teamWorkspaceAgentId/);
    assert.match(projectWorkspaceFilesSource, /listProjectWorkspaceFiles|readProjectWorkspaceFile/);
    assert.doesNotMatch(projectWorkspaceFilesSource, /listAgentWorkspaceFiles|readAgentWorkspaceFile|threadId|WorkspaceFileScope/);
    assert.doesNotMatch(teamWorkspaceSource, /getTeamArtifacts|TeamArtifacts/);
    assert.match(teamWorkspaceSource, /useWorkspaceActivity\(\{ teamId: team\.id \}, pageTab === "activities"\)/);
    assert.doesNotMatch(agentDetailSource, /nav\.refresh|NavRefresh/);
    assert.doesNotMatch(teamWorkspaceSource, /nav\.refresh|NavRefresh/);
    // The shared list-header create affordance, in its primary tier — the
    // modifier is what makes it the one accent control on the surface.
    assert.match(teamsSource, /className="page-header-icon-action page-header-icon-action--primary[^"]*"[\s\S]*?onClick=\{\(\) => setAddTeam\(true\)\}/);
    // Creating a team must remain available from a selected team's detail
    // view; the dialog state itself is the sole authority for its visibility.
    assert.match(teamsSource, /open=\{addTeam\}/);
    assert.doesNotMatch(agentsSource, /RosterFilterBar|FiltersBar|AvailabilityFilter|setAvailability/);
    assert.match(agentsSource, /<SearchInput/);
    assert.match(agentsSource, /agentMatchesQuery/);
    assert.doesNotMatch(agentsSource, /isDetailRoute/);
    assert.doesNotMatch(teamsSource, /editTeam/);
    assert.doesNotMatch(teamsSource, /onEdit=/);
    assert.match(teamWorkspaceSource, /className="team-profile-inline-form adm-form"/);
    assert.match(teamWorkspaceSource, /updateTeamMutation\.mutateAsync/);
    assert.match(teamWorkspaceSource, /deleteTeamMutation\.mutateAsync/);
    assert.match(teamMarkSource, /Relay's default profile image for an agent or an agent team/);
    assert.match(teamMarkSource, /M10\.83 3\.62Q12 2\.95/);
    assert.match(teamsSource, /className="teams-list-mark"/);
    assert.match(teamWorkspaceSource, /<IdentityMark kind="team" variant="bare"/);
    // The assignment picker identifies a team by its profile image, whose
    // default is the shared team glyph — the same mark the empty state draws.
    assert.match(rosterRowSource, /fallback=\{<IdentityMark kind="team" \/>\}/);
    assert.match(sideNavSource, /data-nav="workflows"/);
    assert.match(sideNavSource, /handleRouteClick\(event, "workflows"\)/);
    assert.match(drawerSource, /memberAgentIds/);
    assert.match(drawerSource, /leadAgentId/);
    assert.match(drawerSource, /useUserAgents\(open \? userId : undefined\)/);
    assert.match(teamsSource, /userId=\{currentUser\.userId\}/);
    assert.match(pickerSource, /team:\$\{team\.id\}/);
    assert.match(pickerSource, /backlog\.teams_section/);
  });

  it("builds an agent-team payload without exposing user ownership fields", () => {
    assert.deepEqual(teamMutationInput({
      name: " Delivery ",
      leadAgentId: "agent_lead",
      memberAgentIds: ["agent_lead"],
      enabled: true,
    }), {
      name: "Delivery",
      leadAgentId: "agent_lead",
      memberAgentIds: ["agent_lead"],
      enabled: true,
    });
  });

  it("requires every Team member to be ready", () => {
    assert.equal(teamReady({
      enabled: true,
      members: [
        {
          id: "lead",
          displayName: "Lead",
          executorKind: "codex",
          enabled: true,
          availability: "ready",
        },
        {
          id: "support",
          displayName: "Support",
          executorKind: "claude",
          enabled: false,
          availability: "offline",
        },
      ],
    }), false);
    assert.equal(teamReady({
      enabled: true,
      members: [
        {
          id: "lead",
          displayName: "Lead",
          executorKind: "codex",
          enabled: true,
          availability: "ready",
        },
        {
          id: "support",
          displayName: "Support",
          executorKind: "claude",
          enabled: true,
          availability: "ready",
        },
      ],
    }), true);
    assert.equal(teamAvailability({
      enabled: true,
      members: [{
        id: "lead",
        displayName: "Lead",
        executorKind: "codex",
        enabled: true,
        availability: "offline",
      }],
    }), "offline");
    assert.equal(teamAvailability({
      enabled: true,
      members: [{
        id: "lead",
        displayName: "Lead",
        executorKind: "codex",
        enabled: true,
        availability: "busy",
      }],
    }), "busy");
  });

  it("selects only the team addressed by the pathname", () => {
    const teams = [{ id: "team-delivery", name: "Delivery" }, { id: "team-research", name: "Research" }];

    assert.equal(selectedTeamForWorkspace(teams, null), null);
    assert.equal(selectedTeamForWorkspace(teams, "team-research")?.id, "team-research");
    assert.equal(selectedTeamForWorkspace(teams, "team-missing"), null);
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { ShareSkillDrawer } from "../src/components/ShareSkillDrawer";

const translations: Record<string, (options?: Record<string, unknown>) => string> = {
  "skills.share_managed": () => "Share managed skill",
  "skills.close": () => "Close",
  "skills.share_delivery_note": () => "Assignments are resolved on every run.",
  "skills.user_scope": () => "User",
  "skills.all_current_future_agents": () => "All current and future agents",
  "skills.teams": () => "Teams",
  "skills.agents": () => "Agents",
  "skills.granted": () => "Granted",
  "skills.my_granted": () => "My authorized targets",
  "skills.manual_only_rules": () => "Manual-only rules",
  "skills.manual_only_badge": () => "Manual only",
  "skills.enable_auto_access": () => "Enable automatic access",
  "skills.remove_override": () => "Remove exception",
  "skills.remove_override_confirm_title": (o) => `Remove manual-only exception for ${o?.name}?`,
  "skills.remove_override_restore_inherited": () => "Removing this exception may restore inherited automatic authorization from an organization, team, or all-agents rule (including scopes not shown here).",
  "skills.all_agents_granted_note": () => "Automatically available to all of your current and future agents.",
  "skills.remove_direct_assignment": () => "Remove direct assignment",
  "skills.remove_legacy_grant": () => "Remove legacy grant",
  "skills.revoke": () => "Revoke",
  "skills.cancel": () => "Cancel",
  "skills.sharing": () => "Sharing…",
  "skills.share": () => "Share",
  "skills.share_with_count": (o) => `Share with ${o?.count}`,
  "skills.member_count": (o) => `${o?.count} members`,
  "skills.all_agents_granted": () => "All available agents already have this skill.",
  "skills.no_additional_agent_candidates": () => "No remaining agents to add. Agents with manual-only rules are listed below.",
  "skills.no_enabled_agents_hint": () => "No enabled agents yet.",
  "skills.legacy_grant_badge": () => "Legacy grant",
  "skills.select_all_agents": () => "Select all",
  "skills.deselect_all_agents": () => "Clear selection",
};

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => translations[key]?.(options) ?? key,
  }),
}));

const { assignSkill, revokeSkill, revokeSkillAssignment } = vi.hoisted(() => ({
  assignSkill: vi.fn(async () => ({})),
  revokeSkill: vi.fn(async () => undefined),
  revokeSkillAssignment: vi.fn(async () => undefined),
}));
vi.mock("../src/api", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assignSkill,
  revokeSkill,
  revokeSkillAssignment,
}));

const skill = {
  id: "skill-1", ownerUserId: "user-1", namespace: "relay", name: "release", slug: "relay/release",
  displayName: "Release notes", description: "Draft release notes", visibility: "private" as const, source: "authored" as const,
  currentRevisionId: "revision-1", stableRevisionId: "revision-1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  grantedAgentIds: ["agent-1"],
  grantedAgentCount: 1,
  legacyGrantedAgentIds: [],
  assignments: [{ id: "assignment-1", skillId: "skill-1", targetType: "agent" as const, targetId: "agent-1", mode: "optional" as const, pin: "stable" as const, invocation: "implicit" as const, createdByUserId: "user-1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }], files: [], revisions: [],
};
const agents = [
  { id: "agent-1", displayName: "Claude editor", executorKind: "claude", enabled: true },
  { id: "agent-2", displayName: "Codex reviewer", executorKind: "codex", enabled: true },
] as any;
const teams = [{ id: "team-1", name: "Launch team", enabled: true, memberAgentIds: ["agent-1", "agent-2"], members: [] }] as any;
function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <DialogProvider>{children}</DialogProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => vi.clearAllMocks());

it("assigns a team scope without expanding it into agent grants", async () => {
  const user = userEvent.setup();
  render(<ShareSkillDrawer skill={skill} agents={agents} teams={teams} userId="user-1" onClose={vi.fn()} />, { wrapper });
  expect(screen.getByRole("button", { name: "Share" })).toHaveProperty("disabled", true);
  await user.click(screen.getByRole("checkbox", { name: /Launch team/ }));
  await user.click(screen.getByRole("button", { name: "Share with 1" }));
  expect(assignSkill).toHaveBeenCalledWith("skill-1", { targetType: "team", targetId: "team-1", mode: "optional", pin: "stable", invocation: "implicit" });
});

it("revokes a managed assignment inline and explains dynamic delivery", async () => {
  const user = userEvent.setup();
  render(<ShareSkillDrawer skill={skill} agents={agents} teams={teams} userId="user-1" onClose={vi.fn()} />, { wrapper });
  expect(screen.getByText(/every run/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Revoke" }));
  expect(revokeSkillAssignment).toHaveBeenCalledWith("skill-1", "assignment-1");
});

it("refreshes successful grants when a batch partly fails and keeps retry available", async () => {
  const user = userEvent.setup();
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const close = vi.fn();
  assignSkill.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("not-target-owner"));
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ShareSkillDrawer skill={{ ...skill, grantedAgentIds: [], grantedAgentCount: 0, assignments: [] }} agents={agents} teams={[]} userId="user-1" onClose={close} />
      </DialogProvider>
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Select all" }));
  await user.click(screen.getByRole("button", { name: "Share with 2" }));
  expect(assignSkill).toHaveBeenCalledTimes(2);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["skills"] });
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Share with 1" })).toHaveProperty("disabled", false);
});

it("lists manual-only rules separately, avoids claiming all agents are granted, and preserves pin when enabling auto access", async () => {
  const user = userEvent.setup();
  const onlyAda = [agents[0]];
  const manualSkill = {
    ...skill,
    grantedAgentIds: [],
    grantedAgentCount: 0,
    grantedToAllAgents: false,
    assignments: [{
      id: "assignment-manual",
      skillId: "skill-1",
      targetType: "agent" as const,
      targetId: "agent-1",
      mode: "suggested" as const,
      pin: { revisionId: "rev-pinned" },
      invocation: "explicit" as const,
      createdByUserId: "user-1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }],
  };
  render(<ShareSkillDrawer skill={manualSkill} agents={onlyAda} teams={[]} userId="user-1" onClose={vi.fn()} />, { wrapper });

  expect(screen.queryByText("All available agents already have this skill.")).toBeNull();
  expect(screen.getByText("No remaining agents to add. Agents with manual-only rules are listed below.")).toBeTruthy();
  expect(screen.queryByText("My authorized targets")).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();

  const manualHeading = screen.getByRole("heading", { name: "Manual-only rules" });
  const manualSection = manualHeading.closest("section")!;
  expect(within(manualSection).getByText("Claude editor")).toBeTruthy();

  await user.click(within(manualSection).getByRole("button", { name: "Enable automatic access" }));
  expect(assignSkill).toHaveBeenCalledWith("skill-1", {
    targetType: "agent",
    targetId: "agent-1",
    mode: "optional",
    pin: { revisionId: "rev-pinned" },
    invocation: "implicit",
  });
});

it("requires confirmation warning about restored inheritance before removing a manual-only exception and skips inherited agents in picker", async () => {
  const user = userEvent.setup();
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const overlappedSkill = {
    ...skill,
    grantedAgentIds: ["agent-2"],
    grantedAgentCount: 1,
    grantedToAllAgents: false,
    userAssignmentId: "assignment-all",
    assignments: [
      {
        id: "assignment-all",
        skillId: "skill-1",
        targetType: "user" as const,
        targetId: "user-1",
        mode: "optional" as const,
        pin: "stable" as const,
        invocation: "implicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "assignment-manual",
        skillId: "skill-1",
        targetType: "agent" as const,
        targetId: "agent-1",
        mode: "optional" as const,
        pin: "stable" as const,
        invocation: "explicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
  };

  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ShareSkillDrawer skill={overlappedSkill} agents={agents} teams={[]} userId="user-1" onClose={vi.fn()} />
      </DialogProvider>
    </QueryClientProvider>,
  );

  // Neither inherited agent-2 nor manual-only agent-1 should appear as batch candidates.
  expect(screen.queryByRole("checkbox", { name: /Codex reviewer/ })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: /Claude editor/ })).toBeNull();
  // Must NOT claim all-agents automatic coverage while agent-1 has a manual-only exception.
  expect(screen.queryByText("Automatically available to all of your current and future agents.")).toBeNull();

  // Ordinary revoke is only on the automatic all-agents assignment, never on the manual exception.
  const grantedSection = screen.getByRole("heading", { name: "My authorized targets" }).closest("section")!;
  expect(within(grantedSection).getAllByRole("button", { name: "Revoke" })).toHaveLength(1);

  const manualSection = screen.getByRole("heading", { name: "Manual-only rules" }).closest("section")!;
  expect(within(manualSection).queryByRole("button", { name: "Revoke" })).toBeNull();

  // Clicking "Remove exception" opens a confirmation warning; cancelling performs no write.
  await user.click(within(manualSection).getByRole("button", { name: "Remove exception" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  expect(within(confirmDialog).getByText(/restore inherited automatic authorization/i)).toBeTruthy();
  await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
  expect(revokeSkillAssignment).not.toHaveBeenCalled();
});

it("deletes a manual-only exception after explicit confirmation and refreshes queries", async () => {
  const user = userEvent.setup();
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const overlappedSkill = {
    ...skill,
    grantedAgentIds: ["agent-2"],
    grantedAgentCount: 1,
    grantedToAllAgents: false,
    userAssignmentId: "assignment-all",
    assignments: [
      {
        id: "assignment-all",
        skillId: "skill-1",
        targetType: "user" as const,
        targetId: "user-1",
        mode: "optional" as const,
        pin: "stable" as const,
        invocation: "implicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "assignment-manual",
        skillId: "skill-1",
        targetType: "agent" as const,
        targetId: "agent-1",
        mode: "optional" as const,
        pin: "stable" as const,
        invocation: "explicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
  };

  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <ShareSkillDrawer skill={overlappedSkill} agents={agents} teams={[]} userId="user-1" onClose={vi.fn()} />
      </DialogProvider>
    </QueryClientProvider>,
  );

  const manualSection = screen.getByRole("heading", { name: "Manual-only rules" }).closest("section")!;
  await user.click(within(manualSection).getByRole("button", { name: "Remove exception" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  expect(within(confirmDialog).getByText(/restore inherited automatic authorization/i)).toBeTruthy();
  await user.click(within(confirmDialog).getByRole("button", { name: "Remove exception" }));
  expect(revokeSkillAssignment).toHaveBeenCalledWith("skill-1", "assignment-manual");
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["skills"] });
});

it("excludes legacy-granted agents from batch candidates and revokes legacy grants via revokeSkill", async () => {
  const user = userEvent.setup();
  const legacySkill = {
    ...skill,
    grantedAgentIds: ["agent-1"],
    grantedAgentCount: 1,
    legacyGrantedAgentIds: ["agent-1"],
    assignments: [],
  };
  render(<ShareSkillDrawer skill={legacySkill} agents={agents} teams={[]} userId="user-1" onClose={vi.fn()} />, { wrapper });

  expect(screen.queryByRole("checkbox", { name: /Claude editor/ })).toBeNull();
  expect(screen.getByRole("checkbox", { name: /Codex reviewer/ })).toBeTruthy();

  const grantedSection = screen.getByRole("heading", { name: "My authorized targets" }).closest("section")!;
  expect(within(grantedSection).getByText("Claude editor")).toBeTruthy();
  await user.click(within(grantedSection).getByRole("button", { name: "Revoke" }));
  expect(revokeSkill).toHaveBeenCalledWith("skill-1", "agent-1");
  expect(revokeSkillAssignment).not.toHaveBeenCalled();
});

it("warns about restoring inherited automatic access even when only a manual-only override is visible (hidden org rule)", async () => {
  const user = userEvent.setup();
  const hiddenOrgSkill = {
    ...skill,
    grantedAgentIds: ["agent-2"],
    grantedAgentCount: 1,
    grantedToAllAgents: false,
    userAssignmentId: null,
    assignments: [{
      id: "assignment-manual",
      skillId: "skill-1",
      targetType: "agent" as const,
      targetId: "agent-1",
      mode: "suggested" as const,
      pin: "stable" as const,
      invocation: "explicit" as const,
      createdByUserId: "user-1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }],
  };
  render(<ShareSkillDrawer skill={hiddenOrgSkill} agents={agents} teams={[]} userId="user-1" onClose={vi.fn()} />, { wrapper });

  expect(screen.queryByText("Automatically available to all of your current and future agents.")).toBeNull();
  const manualSection = screen.getByRole("heading", { name: "Manual-only rules" }).closest("section")!;
  await user.click(within(manualSection).getByRole("button", { name: "Remove exception" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  expect(within(confirmDialog).getByText(/restore inherited automatic authorization/i)).toBeTruthy();
  await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
  expect(revokeSkillAssignment).not.toHaveBeenCalled();
});

it("uses specific revoke labels for overlapping sources and renders inline warning/cancel without DialogProvider", async () => {
  const user = userEvent.setup();
  const overlappingSkill = {
    ...skill,
    grantedAgentIds: ["agent-1"],
    grantedAgentCount: 1,
    grantedToAllAgents: false,
    legacyGrantedAgentIds: ["agent-1"],
    assignments: [
      {
        id: "assignment-direct",
        skillId: "skill-1",
        targetType: "agent" as const,
        targetId: "agent-1",
        mode: "optional" as const,
        pin: "stable" as const,
        invocation: "implicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "assignment-manual",
        skillId: "skill-1",
        targetType: "agent" as const,
        targetId: "agent-2",
        mode: "suggested" as const,
        pin: "stable" as const,
        invocation: "explicit" as const,
        createdByUserId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
  };

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ShareSkillDrawer skill={overlappingSkill} agents={agents} teams={[]} userId="user-1" onClose={vi.fn()} />
    </QueryClientProvider>,
  );

  const grantedSection = screen.getByRole("heading", { name: "My authorized targets" }).closest("section")!;
  expect(within(grantedSection).getByRole("button", { name: "Remove direct assignment" })).toBeTruthy();
  expect(within(grantedSection).getByRole("button", { name: "Remove legacy grant" })).toBeTruthy();

  const manualSection = screen.getByRole("heading", { name: "Manual-only rules" }).closest("section")!;
  await user.click(within(manualSection).getByRole("button", { name: "Remove exception" }));
  expect(within(manualSection).getByRole("alert").textContent).toMatch(/restore inherited automatic authorization/i);
  await user.click(within(manualSection).getByRole("button", { name: "Cancel" }));
  expect(revokeSkillAssignment).not.toHaveBeenCalled();
});

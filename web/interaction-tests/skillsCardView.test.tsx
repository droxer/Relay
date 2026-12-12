import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { SkillsPage } from "../src/components/SkillsPage";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { writeSkillsLayout } from "../src/lib/appStorage";
import type { CurrentUser, SkillDetail, SkillRecord } from "../src/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === "skills.group_ungrouped") return "Ungrouped";
      if (key === "skills.count") return `${params?.count} skills`;
      if (key === "skills.more_subskills") return `+${params?.count} more`;
      return key;
    },
    i18n: { language: "en" },
  }),
}));

function makeSkill(id: string, patch: Partial<SkillRecord>): SkillRecord {
  return {
    id,
    ownerUserId: "user-1",
    namespace: "",
    name: id,
    slug: id,
    displayName: id,
    description: `Description for ${id}`,
    visibility: "private",
    source: "upload",
    sourceRef: null,
    currentRevisionId: "rev-1",
    stableRevisionId: "rev-1",
    createdAt: "2026-04-01T00:00:00Z",
    updatedAt: "2026-04-05T00:00:00Z",
    grantedAgentCount: 2,
    ...patch,
  };
}

const catalog: SkillRecord[] = [
  makeSkill("architect", { namespace: "pstack/design", visibility: "public", source: "git", sourceRef: { url: "https://github.com/acme/pstack", ref: "main", subpath: "skills/architect" } }),
  makeSkill("arena", { namespace: "pstack", visibility: "private", source: "git", sourceRef: { url: "https://github.com/acme/pstack", ref: "main", subpath: "skills/arena" } }),
  makeSkill("tdd", { namespace: "engineering", visibility: "public", source: "upload" }),
];

const detailRecord: SkillDetail = {
  ...catalog[0]!,
  files: [{ path: "SKILL.md", sha256: "a".repeat(64), bytes: 120 }],
  revisions: [{ id: "rev-1", revision: 1, bytes: 120, manifestSha256: "a".repeat(64), createdAt: "2026-04-05T00:00:00Z", createdByUserId: "user-1", note: "Initial" }],
  grantedAgentIds: ["agent-1"],
  assignments: [],
};

vi.mock("../src/api", () => ({
  createSkill: vi.fn(),
  importSkill: vi.fn(),
  deleteSkill: vi.fn(),
  reimportSkill: vi.fn(),
  reviseSkill: vi.fn(),
  updateSkill: vi.fn(),
}));

const detailById = new Map<string, SkillDetail>(
  catalog.map((item) => [item.id, { ...detailRecord, ...item }]),
);

vi.mock("../src/hooks/useSkills", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/hooks/useSkills")>(),
  useSkills: () => ({ data: { skills: catalog }, isLoading: false, error: null, refetch: vi.fn() }),
  useSkill: (id: string | null) => ({ data: id ? detailById.get(id) ?? null : null, isLoading: false, error: null }),
}));
vi.mock("../src/hooks/useUserAgents", () => ({ useUserAgents: () => ({ agents: [] }) }));
vi.mock("../src/hooks/useTeams", () => ({ useTeams: () => ({ teams: [] }) }));

function Harness() {
  const [skillId, setSkillId] = useState<string | null>(null);
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <DialogProvider>
        <SkillsPage currentUser={{ userId: "user-1" } as CurrentUser} skillId={skillId} onSelectSkill={setSkillId} />
      </DialogProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  writeSkillsLayout("card");
});

it("renders skill group cards, drills into sub-skills, filters, and opens the detail drawer", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  // Group overview shows both groups as cards with preview chips.
  const groupsGrid = screen.getByRole("list", { name: "skills.groups_grid_label" });
  expect(within(groupsGrid).getAllByRole("listitem")).toHaveLength(2);
  expect(within(groupsGrid).getByRole("button", { name: /pstack/i })).toBeTruthy();
  expect(within(groupsGrid).getByRole("button", { name: /engineering/i })).toBeTruthy();

  // Clicking a group drills into its sub-skill cards with a breadcrumb back.
  await user.click(within(groupsGrid).getByRole("button", { name: /pstack.*2 skills/i }));
  const subGrid = screen.getByRole("list", { name: "pstack" });
  expect(within(subGrid).getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("Description for architect")).toBeTruthy();

  // Clicking a sub-skill card opens the detail drawer.
  await user.click(within(subGrid).getByRole("button", { name: /architect/i }));
  expect(await screen.findByText("skills.bundle")).toBeTruthy();

  // Return to all groups via breadcrumb after closing the drawer.
  await user.click(screen.getByRole("button", { name: "skills.close" }));
  await user.click(screen.getByRole("button", { name: "skills.all_groups" }));
  expect(screen.getByRole("list", { name: "skills.groups_grid_label" })).toBeTruthy();

  // Filtering by visibility shows matching sub-skill cards directly.
  await user.click(screen.getByRole("button", { name: "skills.visibility.private" }));
  expect(screen.getByRole("list", { name: "pstack" })).toBeTruthy();
  expect(screen.queryByRole("list", { name: "engineering" })).toBeNull();
});

it("switches between card view and list view", async () => {
  const user = userEvent.setup();
  const { container } = render(<Harness />);
  expect(container.querySelector(".skills-page")?.getAttribute("data-layout")).toBe("card");

  await user.click(screen.getByRole("button", { name: "skills.view_list" }));
  expect(container.querySelector(".skills-page")?.getAttribute("data-layout")).toBe("list");

  await user.click(screen.getByRole("button", { name: "skills.view_card" }));
  expect(container.querySelector(".skills-page")?.getAttribute("data-layout")).toBe("card");
});

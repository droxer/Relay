import { expect, test } from "@playwright/test";
import type { SkillAssignment } from "../src/types";

const stamp = "2026-12-12T00:00:00Z";

function isAutomatic(item: SkillAssignment) {
  return item.mode !== "suggested" && item.invocation !== "explicit";
}

function effectiveGrantedAgentIds(
  agentIds: string[],
  assignments: SkillAssignment[],
  legacyGrantedAgentIds: string[] = [],
) {
  const rank: Record<SkillAssignment["targetType"], number> = {
    org: 0, user: 1, team: 2, project: 3, agent: 4,
  };
  const granted = new Set(legacyGrantedAgentIds);
  for (const agentId of agentIds) {
    const matching = assignments
      .filter((item) =>
        item.targetType === "org"
        || item.targetType === "user"
        || (item.targetType === "agent" && item.targetId === agentId),
      )
      .sort((a, b) => rank[a.targetType] - rank[b.targetType] || a.updatedAt.localeCompare(b.updatedAt));
    const winner = matching.at(-1);
    if (winner && isAutomatic(winner)) granted.add(agentId);
  }
  return [...granted];
}

for (const width of [1440, 390]) {
  test(`public skill authorization, retry, and scope revocation (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const agents = ["Ada", "Bea"].map((displayName, index) => ({
      id: `a${index}`, displayName, executorKind: "codex", defaultRole: "implementer",
      supervisorUserId: "u", enabled: true, availability: "ready", version: 1,
      placements: [], skills: [], createdAt: stamp, updatedAt: stamp,
    }));
    const assignments: SkillAssignment[] = [];
    let failNext = true;
    let attempts = 0;
    let failDetail = true;
    function record() {
      const broad = assignments.find((item) => item.targetType === "user" && isAutomatic(item));
      const ids = effectiveGrantedAgentIds(agents.map((agent) => agent.id), assignments);
      return {
        id: "public-review", ownerUserId: "other-user", name: "review", namespace: "community",
        slug: "community/review", displayName: "Public review", description: "Review shared code",
        visibility: "public", source: "upload", currentRevisionId: "r1", stableRevisionId: "r1",
        createdAt: stamp, updatedAt: stamp, grantedAgentIds: ids, grantedAgentCount: ids.length,
        legacyGrantedAgentIds: [],
        grantedToAllAgents: Boolean(broad) && agents.every((agent) => ids.includes(agent.id)),
        userAssignmentId: broad?.id ?? null,
        assignments, files: [], revisions: [],
      };
    }
    await page.route("**/api/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: {
        id: "u", userId: "u", username: "Owner", role: "user", theme: "light", language: "en",
      } } });
      if (path.endsWith("/skills/public-review/assignments") && request.method() === "POST") {
        attempts++;
        if (failNext) {
          failNext = false;
          return route.fulfill({ status: 403, json: { error: "not-target-owner" } });
        }
        const input = request.postDataJSON();
        const existingIndex = assignments.findIndex(
          (item) => item.targetType === input.targetType && item.targetId === input.targetId,
        );
        const item: SkillAssignment = {
          ...input,
          id: existingIndex >= 0 ? assignments[existingIndex]!.id : `assignment-${attempts}`,
          skillId: "public-review",
          createdByUserId: "u",
          createdAt: stamp,
          updatedAt: stamp,
        };
        if (existingIndex >= 0) assignments[existingIndex] = item;
        else assignments.push(item);
        return route.fulfill({ status: 201, json: item });
      }
      if (path.includes("/skills/public-review/assignments/") && request.method() === "DELETE") {
        const index = assignments.findIndex(item => item.id === path.split("/").at(-1));
        expect(index).toBeGreaterThanOrEqual(0);
        assignments.splice(index, 1);
        return route.fulfill({ status: 204 });
      }
      if (path.endsWith("/skills/public-review")) {
        if (failDetail) return route.fulfill({ status: 503, json: { error: "unknown" } });
        return route.fulfill({ json: record() });
      }
      if (path.endsWith("/skills")) return route.fulfill({ json: { skills: [record()] } });
      return route.fulfill({ json: { sessions: [], agents, teams: [], nodes: [], projects: [],
        tasks: [], sandboxes: [], skills: [], defaultAgentOffers: [] } });
    });
    await page.goto("/skills");
    const card = page.locator(".skills-sub-card");
    await expect(card).toContainText("Not authorized");
    await card.getByRole("button", { name: "Authorize Public review for my agents" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("alert")).toBeVisible({ timeout: 15000 });
    failDetail = false;
    await drawer.getByRole("button", { name: "Try again", exact: true }).click();
    await drawer.getByRole("checkbox", { name: /Ada/ }).check();
    await drawer.getByRole("button", { name: "Share with 1" }).click();
    await expect(drawer.getByRole("alert")).toBeVisible();
    expect(assignments).toHaveLength(0);
    await drawer.getByRole("button", { name: "Share with 1" }).click();
    await expect(drawer).toBeHidden();
    await expect(card).toContainText("1 granted");

    await page.getByRole("group", { name: "Authorization status" }).getByRole("button", { name: "Not authorized", exact: true }).click();
    await expect(card).toHaveCount(0);
    await page.getByRole("group", { name: "Authorization status" }).getByRole("button", { name: "Authorized", exact: true }).click();
    await expect(card).toHaveCount(1);
    await card.locator(".skills-sub-card-open").click();
    const access = page.locator(".skill-access-section");
    await expect(access.getByRole("button", { name: /^Ada/ })).toHaveAttribute("aria-pressed", "true");
    await access.getByRole("button", { name: "Authorize all my agents", exact: true }).click();
    await expect(access).toContainText("All agents");
    const bea = access.getByRole("button", { name: /^Bea/ });
    await expect(bea).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: testInfo.outputPath(`skill-authorized-${width}.png`) });
    await bea.click();
    await expect(page.getByRole("dialog").last().getByText("My authorized targets", { exact: true })).toBeVisible();
    await page.getByRole("dialog").last().getByRole("button", { name: "Close", exact: true }).click();
    await access.getByRole("button", { name: "Remove my all-agent assignment", exact: true }).click();
    await expect(bea).toHaveAttribute("aria-pressed", "false");
    await expect(access.getByRole("button", { name: /^Ada/ })).toHaveAttribute("aria-pressed", "true");
    await access.getByRole("button", { name: /^Ada/ }).click();
    await expect(access).toContainText("Not authorized");
    expect(assignments).toHaveLength(0);
    expect(await access.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1;
    })).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`skill-access-${width}.png`) });
  });

  test(`manual-only override confirmation, cancel no-write, and pin preservation (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const agents = ["Ada", "Bea"].map((displayName, index) => ({
      id: `a${index}`, displayName, executorKind: "codex", defaultRole: "implementer",
      supervisorUserId: "u", enabled: true, availability: "ready", version: 1,
      placements: [], skills: [], createdAt: stamp, updatedAt: stamp,
    }));
    const assignments: SkillAssignment[] = [
      {
        id: "assignment-all",
        skillId: "public-review",
        targetType: "user",
        targetId: "u",
        mode: "optional",
        pin: "stable",
        invocation: "implicit",
        createdByUserId: "u",
        createdAt: stamp,
        updatedAt: stamp,
      },
      {
        id: "assignment-manual",
        skillId: "public-review",
        targetType: "agent",
        targetId: "a0",
        mode: "suggested",
        pin: { revisionId: "r-pinned" },
        invocation: "explicit",
        createdByUserId: "u",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ];
    const writes: Array<{ method: string; path: string; body?: unknown }> = [];
    function record() {
      const broad = assignments.find((item) => item.targetType === "user" && isAutomatic(item));
      const ids = effectiveGrantedAgentIds(agents.map((agent) => agent.id), assignments);
      return {
        id: "public-review", ownerUserId: "other-user", name: "review", namespace: "community",
        slug: "community/review", displayName: "Public review", description: "Review shared code",
        visibility: "public", source: "upload", currentRevisionId: "r1", stableRevisionId: "r1",
        createdAt: stamp, updatedAt: stamp, grantedAgentIds: ids, grantedAgentCount: ids.length,
        legacyGrantedAgentIds: [],
        grantedToAllAgents: Boolean(broad) && agents.every((agent) => ids.includes(agent.id)),
        userAssignmentId: broad?.id ?? null,
        assignments, files: [], revisions: [],
      };
    }
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/auth/me")) {
        return route.fulfill({ json: { authenticated: true, user: {
          id: "u", userId: "u", username: "Owner", role: "user", theme: "light", language: "en",
        } } });
      }
      if (path.endsWith("/skills/public-review/assignments") && request.method() === "POST") {
        const input = request.postDataJSON();
        writes.push({ method: "POST", path, body: input });
        const existingIndex = assignments.findIndex(
          (item) => item.targetType === input.targetType && item.targetId === input.targetId,
        );
        const item: SkillAssignment = {
          ...input,
          id: existingIndex >= 0 ? assignments[existingIndex]!.id : "assignment-new",
          skillId: "public-review",
          createdByUserId: "u",
          createdAt: stamp,
          updatedAt: stamp,
        };
        if (existingIndex >= 0) assignments[existingIndex] = item;
        else assignments.push(item);
        return route.fulfill({ status: 201, json: item });
      }
      if (path.includes("/skills/public-review/assignments/") && request.method() === "DELETE") {
        writes.push({ method: "DELETE", path });
        const id = path.split("/").at(-1);
        const index = assignments.findIndex((item) => item.id === id);
        expect(index).toBeGreaterThanOrEqual(0);
        assignments.splice(index, 1);
        return route.fulfill({ status: 204 });
      }
      if (path.endsWith("/skills/public-review")) return route.fulfill({ json: record() });
      if (path.endsWith("/skills")) return route.fulfill({ json: { skills: [record()] } });
      return route.fulfill({ json: { sessions: [], agents, teams: [], nodes: [], projects: [],
        tasks: [], sandboxes: [], skills: [], defaultAgentOffers: [] } });
    });

    await page.goto("/skills");
    const card = page.locator(".skills-sub-card");
    await card.locator(".skills-sub-card-open").click();

    const access = page.locator(".skill-access-section");
    const adaChip = access.getByRole("button", { name: /^Ada/ });
    const beaChip = access.getByRole("button", { name: /^Bea/ });
    await expect(adaChip).toHaveAttribute("aria-pressed", "false");
    await expect(beaChip).toHaveAttribute("aria-pressed", "true");

    // Clicking Ada's quick chip must NOT silently overwrite her manual-only rule; it opens the drawer instead.
    await adaChip.click();
    expect(writes).toHaveLength(0);

    const shareDrawer = page.getByRole("dialog").last();
    await expect(shareDrawer.getByRole("heading", { name: "Manual-only rules" })).toBeVisible();
    // Must NOT claim all-agents automatic coverage while Ada has a manual-only override.
    await expect(shareDrawer).not.toContainText("Automatically available to all of your current and future agents.");
    // Inherited Bea and manual-only Ada must NOT appear as selectable batch candidates.
    await expect(shareDrawer.getByRole("checkbox", { name: /Bea/ })).toHaveCount(0);
    await expect(shareDrawer.getByRole("checkbox", { name: /Ada/ })).toHaveCount(0);

    // Clicking Remove exception opens confirmation; cancelling sends ZERO writes.
    await shareDrawer.getByRole("button", { name: "Remove exception" }).click();
    const confirmDialog = page.getByRole("alertdialog");
    await expect(confirmDialog).toContainText(/inherited automatic authorization/i);
    await confirmDialog.getByRole("button", { name: "Cancel" }).click();
    expect(writes).toHaveLength(0);

    // Confirming removes the manual exception and restores inherited automatic access for Ada.
    await shareDrawer.getByRole("button", { name: "Remove exception" }).click();
    const confirmDialog2 = page.getByRole("alertdialog");
    await confirmDialog2.getByRole("button", { name: "Remove exception" }).click();
    await expect.poll(() => writes.filter((w) => w.method === "DELETE").length).toBe(1);
    expect(writes[0]?.path).toContain("/assignments/assignment-manual");

    await shareDrawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(adaChip).toHaveAttribute("aria-pressed", "true");
    await expect(beaChip).toHaveAttribute("aria-pressed", "true");
  });

  test(`hidden org inheritance still warns on manual-only exception removal (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const agents = ["Ada", "Bea"].map((displayName, index) => ({
      id: `a${index}`, displayName, executorKind: "codex", defaultRole: "implementer",
      supervisorUserId: "u", enabled: true, availability: "ready", version: 1,
      placements: [], skills: [], createdAt: stamp, updatedAt: stamp,
    }));
    const assignments: SkillAssignment[] = [
      {
        id: "assignment-manual",
        skillId: "public-review",
        targetType: "agent",
        targetId: "a0",
        mode: "suggested",
        pin: "stable",
        invocation: "explicit",
        createdByUserId: "u",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ];
    const writes: Array<{ method: string; path: string }> = [];
    function record() {
      // Simulate an admin-created org assignment invisible in `assignments`:
      // Bea inherits automatic access; Ada is overridden to manual-only until deleted.
      const hasManual = assignments.some((item) => item.id === "assignment-manual");
      const ids = hasManual ? ["a1"] : ["a0", "a1"];
      return {
        id: "public-review", ownerUserId: "other-user", name: "review", namespace: "community",
        slug: "community/review", displayName: "Public review", description: "Review shared code",
        visibility: "public", source: "upload", currentRevisionId: "r1", stableRevisionId: "r1",
        createdAt: stamp, updatedAt: stamp, grantedAgentIds: ids, grantedAgentCount: ids.length,
        legacyGrantedAgentIds: [],
        grantedToAllAgents: !hasManual,
        userAssignmentId: null,
        assignments, files: [], revisions: [],
      };
    }
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/auth/me")) {
        return route.fulfill({ json: { authenticated: true, user: {
          id: "u", userId: "u", username: "Owner", role: "user", theme: "light", language: "en",
        } } });
      }
      if (path.includes("/skills/public-review/assignments/") && request.method() === "DELETE") {
        writes.push({ method: "DELETE", path });
        const id = path.split("/").at(-1);
        const index = assignments.findIndex((item) => item.id === id);
        expect(index).toBeGreaterThanOrEqual(0);
        assignments.splice(index, 1);
        return route.fulfill({ status: 204 });
      }
      if (path.endsWith("/skills/public-review")) return route.fulfill({ json: record() });
      if (path.endsWith("/skills")) return route.fulfill({ json: { skills: [record()] } });
      return route.fulfill({ json: { sessions: [], agents, teams: [], nodes: [], projects: [],
        tasks: [], sandboxes: [], skills: [], defaultAgentOffers: [] } });
    });

    await page.goto("/skills");
    const card = page.locator(".skills-sub-card");
    await expect(card).toContainText("1 granted");
    await card.getByRole("button", { name: "Authorize Public review for my agents" }).click();
    const drawer = page.getByRole("dialog").last();
    await expect(drawer).not.toContainText("Automatically available to all of your current and future agents.");
    await drawer.getByRole("button", { name: "Remove exception" }).click();
    const confirmDialog = page.getByRole("alertdialog");
    await expect(confirmDialog).toContainText(/restore inherited automatic authorization/i);
    await confirmDialog.getByRole("button", { name: "Cancel" }).click();
    expect(writes).toHaveLength(0);

    await drawer.getByRole("button", { name: "Remove exception" }).click();
    const confirmDialog2 = page.getByRole("alertdialog");
    await confirmDialog2.getByRole("button", { name: "Remove exception" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]?.path).toContain("/assignments/assignment-manual");
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(card).toContainText("All agents");
  });
}

test("personal agent Skills survive partial creation, edit retries and cancellation", async ({ page }) => {
  const agent = {
    id: "reviewer", displayName: "Reviewer", executorKind: "codex", defaultRole: "implementer",
    supervisorUserId: "u", enabled: true, availability: "ready", version: 1, placements: [],
    skills: [{ name: "Installed", source: "node" }], modelPolicy: {}, skillPolicy: {}, toolPolicy: {},
    createdAt: stamp, updatedAt: stamp,
  };
  const options: Record<string, object> = {
    Account: { source: "user", automatic: true }, Manual: { source: "agent", automatic: false },
  };
  const writes: string[] = [];
  const failures = new Set(["Beta", "Gamma"]);
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: {
      id: "u", userId: "u", username: "Owner", role: "user", theme: "light", language: "en",
    } } });
    if (path.endsWith("/agents") && req.method() === "POST") {
      expect(req.postDataJSON()).not.toHaveProperty("skillPolicy");
      writes.push("create");
      return route.fulfill({ status: 201, json: { agent } });
    }
    if (path.endsWith("/agents/reviewer") && req.method() === "PATCH") {
      expect(req.postDataJSON()).toEqual({ displayName: "Renamed" });
      writes.push("patch");
      agent.displayName = "Renamed";
      agent.version++;
    }
    if (path.endsWith("/agent-skill-options")) return route.fulfill({ json: { options } });
    if (path.includes("/agents/reviewer/skills/")) {
      const [id, rule] = path.split("/skills/")[1]!.split("/") as [string, string?];
      writes.push(req.method() + " " + id);
      if (failures.delete(id)) return route.fulfill({ status: 503, json: { detail: "busy" } });
      if (req.method() === "DELETE") {
        expect(rule).toBe("rule-" + id);
        delete options[id];
      } else options[id] = { source: "agent", automatic: true, assignmentId: "rule-" + id };
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: {
      sessions: [], teams: [], projects: [], tasks: [], sandboxes: [], defaultAgentOffers: [],
      agents: writes.length ? [agent] : [], agent,
      nodes: [{ id: "layout", userId: "u", online: true, stale: false, status: "ready", agents: { codex: "ready" }, activeRuns: [],
        agentInventory: { codex: { skills: agent.skills } } }],
      skills: ["Alpha", "Beta", "Gamma", "Manual", "Account"].map(id => ({ id, displayName: id, slug: id })),
    } });
  });
  await page.goto("/agents");
  await page.getByRole("button", { name: "New agent", exact: true }).first().click();
  await page.getByRole("combobox", { name: "Computer", exact: true }).click();
  await page.getByRole("option").first().click();
  await page.getByRole("combobox", { name: "Role", exact: true }).click();
  await page.getByRole("option", { name: "Software Engineer", exact: true }).click();
  const box = (name: string) => page.getByRole("checkbox", { name: new RegExp(name) });
  await expect(box("Installed")).toBeDisabled();
  await expect(box("Manual")).toBeDisabled();
  await expect(box("Account")).toBeDisabled();
  await box("Alpha").check();
  const search = page.getByRole("searchbox", { name: "Search Skills" });
  await search.fill("bet");
  await expect(box("Alpha")).toHaveCount(0);
  await box("Beta").check();
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  await expect(page.getByText(/Agent created\. Some Skills/)).toBeVisible();
  await page.getByRole("button", { name: "Retry saving Skills" }).click();
  const edit = page.locator(".agent-personality-edit-action");
  await edit.click();
  expect(writes).toEqual(["create", "PUT Alpha", "PUT Beta", "PUT Beta"]);
  await expect(box("Installed")).toBeDisabled();
  await expect(box("Beta")).toBeChecked();
  await box("Alpha").uncheck();
  await box("Gamma").check();
  const save = page.getByRole("button", { name: "Save profile" });
  await save.click();
  await expect(page.getByText(/Some Skills were not saved/)).toBeVisible();
  await save.click();
  await edit.click();
  await expect(box("Alpha")).not.toBeChecked();
  await expect(box("Gamma")).toBeChecked();
  await box("Beta").uncheck();
  await page.locator(".agent-personality-editor").getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await edit.click();
  await expect(box("Beta")).toBeChecked();
  expect(writes).toEqual(["create", "PUT Alpha", "PUT Beta", "PUT Beta", "DELETE Alpha", "PUT Gamma", "PUT Gamma"]);

  failures.add("Alpha");
  const name = page.locator('input[name="agent-profile-name"]');
  await name.fill("Renamed");
  await box("Alpha").check();
  await save.click();
  await expect(page.getByText(/Some Skills were not saved/)).toBeVisible();
  await save.click();
  await expect(edit).toBeVisible();
  expect(writes.slice(7)).toEqual(["patch", "PUT Alpha", "PUT Alpha"]);
  await page.reload();
  await edit.click();
  await expect(name).toHaveValue("Renamed");
  for (const id of ["Alpha", "Beta", "Gamma"]) await expect(box(id)).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  const now = new Date().toISOString();
  const session = {
    id: "review-thread", title: "Review thread", taskGoal: "Test frontend recovery",
    computerId: "node:review-node", projectId: null, workspacePath: "/workspace", ownerUserId: "review-user", participants: ["human"],
    status: "completed", phase: "created", createdAt: now, updatedAt: now,
    agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [],
    eventCount: 0, artifactCount: 0, runCount: 0,
  };
  const agent = {
    id: "review-agent", displayName: "Review Agent", executorKind: "claude",
    defaultRole: "implementer", instructions: "Test profile", enabled: true,
    availability: "ready", placements: [], skills: [], createdAt: now, updatedAt: now, version: 1,
  };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [session], agents: [agent], teams: [], tasks: [], nodes: [{ id: "review-node", userId: "review-user", online: true, stale: false, status: "ready", agents: { claude: "ready" }, activeRuns: [] }], projects: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/threads/review-thread")) body = session;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/computers/node%3Areview-node/threads");
});

test("rename prompt accepts a full replacement with the real input primitive", async ({ page }) => {
  await page.locator(".conversation-row").hover();
  await page.getByRole("button", { name: "More actions for Review thread" }).click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Rename thread", exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.type("Complete new name");
  await expect(input).toHaveValue("Complete new name");
});

test("dirty agent profile survives cancelled sidebar and Back navigation", async ({ page }) => {
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: /Review Agent/ }).click();
  await page.getByRole("button", { name: /Edit profile/ }).click();
  const name = page.locator('input[name="agent-profile-name"]');
  await name.fill("Unsaved profile");
  await page.locator('[data-nav="backlog"]').click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: /Cancel/ }).click();
  await expect(name).toHaveValue("Unsaved profile");
  await expect(page).toHaveURL(/\/agents\/review-agent$/);
  await page.goBack();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: /Cancel/ }).click();
  await expect(name).toHaveValue("Unsaved profile");
  await expect(page).toHaveURL(/\/agents\/review-agent$/);
  await page.locator('[data-nav="backlog"]').click();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: /Discard/ }).click();
  await expect(page).toHaveURL(/\/tasks$/);
});

test("mobile Back asks once before discarding an agent draft", async ({ page }) => {
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: /Review Agent/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /Edit profile/ }).click();
  await page.locator('input[name="agent-profile-name"]').fill("Mobile draft");
  // On a phone, Back is the top bar's "← Agents" control (MobileTopbarBack).
  await page.locator(".mobile-topbar").getByRole("button", { name: "Agents", exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: /Discard/ }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(confirmation).toHaveCount(0);
});

test("an expired session returns to sign-in with the current destination", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await page.locator('[data-nav="backlog"]').click();
  await expect(page).toHaveURL(url => url.pathname === "/tasks");
  // The session expires only now: the app polls the task list in the
  // background, so expiring it earlier signs out before the click lands.
  await page.route("**/api/v1/auth/me", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: false }),
  }));
  await page.route("**/api/v1/tasks?*", route => route.fulfill({
    status: 401, contentType: "application/json", body: JSON.stringify({ detail: "Authentication required" }),
  }));
  // Threads and Tasks share the cached task list; explicitly request a read.
  await page.reload();
  await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("returnTo") === "/tasks");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
});

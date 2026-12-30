import { expect, test } from "@playwright/test";

/* The list filter bars are ReUI filter chips over state that still lives in
   the URL. These drive the real chips (the interaction tests stub them). */

import { mockApi, stamp, task } from "./taskListFixture";

test("task status tabs keep empty stages selectable without showing zero counts", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks");
  const stages = page.getByRole("navigation", { name: "Status", exact: true });
  await expect(stages).toBeVisible({ timeout: 15_000 });
  await expect(stages.getByRole("button", { name: "All 2", exact: true })).toBeVisible();
  await expect(stages.getByRole("button", { name: "Backlog 2", exact: true })).toBeVisible();
  const empty = stages.getByRole("button", { name: "Running", exact: true });
  await empty.click();
  await expect(empty).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/[?&]status=running\b/);
});

test("a filter is added as a chip, lands in the URL, and filters the list", async ({ page }) => {
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks");
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByRole("option", { name: /^Priority/ }).click();
  // One condition ("is"), so the value list opens straight away.
  await page.getByRole("option", { name: "High" }).click();
  await expect(page).toHaveURL(/[?&]priority=high\b/);
  const list = page.getByRole("table", { name: "Tasks", exact: true });
  await expect(list.getByRole("link", { name: "Urgent fix" })).toBeVisible();
  await expect(list.getByRole("link", { name: "Tidy docs" })).toHaveCount(0);
});

test("a filter in the URL is drawn as a chip, and Clear removes it", async ({ page }) => {
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks?priority=low");
  const chips = page.locator(".backlog-filter-chips");
  await expect(chips.getByRole("button", { name: "Low" })).toBeVisible({ timeout: 15_000 });
  await chips.getByRole("button", { name: "Clear" }).click();
  await expect(page).not.toHaveURL(/priority=/);
  await expect(page.getByRole("link", { name: "Tidy docs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Urgent fix" })).toBeVisible();
});

test("the chip menu offers no rule the URL cannot hold", async ({ page }) => {
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks?priority=high");
  await page.getByRole("button", { name: "Priority filter options" }).click();
  await expect(page.getByRole("menuitem", { name: "Remove" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Duplicate" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Negate" })).toHaveCount(0);
});

test("routines filter by their own fields", async ({ page }) => {
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/automations");
  await page.getByRole("button", { name: "Add filter" }).click();
  await expect(page.getByRole("option")).toHaveText([/^Trigger/, /^Agent/, /^Assignee/]);
});

test("the mobile task filter owns status without an extra toolbar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks");
  await expect(page.locator(".backlog-project-status")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add filter" })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: /^Display/ })).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByRole("option", { name: /^Status/ }).click();
  await page.getByRole("option", { name: "Backlog", exact: true }).click();
  await expect(page).toHaveURL(/[?&]status=backlog\b/);
  const chips = page.locator(".backlog-filter-chips");
  await expect(chips.getByRole("button", { name: "Backlog", exact: true })).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const search = await page.locator(".backlog-filter-search-wrap").boundingBox();
    const display = await page.locator(".backlog-display-trigger").boundingBox();
    expect(Math.abs(search!.y + search!.height / 2 - display!.y - display!.height / 2)).toBeLessThan(1);
  }
  await chips.getByRole("button", { name: "Clear" }).click();
  await expect(page).not.toHaveURL(/[?&]status=/);
});

test("the mobile automation filter owns state and shows the active chip", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, { tasks: [{ ...task(3, "Weekly audit", "normal"), isRoutine: true, routineState: "paused" }] });
  await page.goto("/computers/node%3Afilters/automations");
  await expect(page.locator(".routine-page .sec-rail")).toHaveCount(0);
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByRole("option", { name: /^Status/ }).click();
  await page.getByRole("option", { name: "Paused", exact: true }).click();
  await expect(page).toHaveURL(/[?&]state=paused\b/);
  await expect(page.locator(".backlog-filter-chips").getByRole("button", { name: "Paused", exact: true })).toBeVisible();
});

test("the agent roster quick search filters agents and survives reload through the URL", async ({ page }) => {
  const agents = ["Ada", "Ben"].map((name) => ({
    id: name.toLowerCase(), displayName: name, executorKind: "codex", defaultRole: "implementer",
    supervisorUserId: "u", enabled: true, availability: "ready", placements: [], skills: [],
    version: 1, createdAt: stamp, updatedAt: stamp,
  }));
  await mockApi(page, { agents });
  await page.goto("/agents");
  const roster = page.locator(".agents-roster-list");
  await expect(roster.getByRole("button", { name: /Ada/ })).toBeVisible();
  await expect(roster.getByRole("button", { name: /Ben/ })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search agents" }).fill("Ben");
  await expect(page).toHaveURL(/[?&]q=Ben\b/);
  await expect(roster.getByRole("button", { name: /Ada/ })).toHaveCount(0);
  await expect(roster.getByRole("button", { name: /Ben/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("searchbox", { name: "Search agents" })).toHaveValue("Ben");
  await expect(roster.getByRole("button", { name: /Ada/ })).toHaveCount(0);
  await expect(roster.getByRole("button", { name: /Ben/ })).toBeVisible();
});

test("phone task queues name review work and offer all destinations", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockApi(page, { tasks: [{ ...task(1, "Confirm launch", "high"), status: "review", workflowStage: "review" }] });
  await page.goto("/issues");
  await expect(page.locator(".issue-phone-state")).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Task queues" });
  await expect(nav.getByRole("button")).toHaveCount(8);
  await expect(nav.getByRole("button", { name: /All open\s*1/ })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: /Needs attention\s*1/ }).click();
  await expect(page).toHaveURL(/queue=needs_me/);
  await expect(nav.getByRole("button", { name: /Needs attention\s*1/ })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Confirm launch")).toBeVisible();
});

test("queue counts stay unknown until the first task response", async ({ page }) => {
  await mockApi(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/tasks?*", async route => {
    await pending;
    await route.fallback();
  });
  await page.goto("/issues");
  const nav = page.getByRole("navigation", { name: "Task queues" });
  await expect(nav).toBeVisible();
  await expect(nav.locator(".sec-nav-count")).toHaveCount(0);
  release();
  await expect(nav.getByRole("button", { name: /All open/ })).toContainText("2");
});

for (const operation of ["move", "delete"] as const) {
  test(`batch ${operation} retries only the visible failures, even after selection changes`, async ({ page }) => {
    const tasks = ["First", "Second", "Third"].map((title, index) => ({
      ...task(index + 1, title, "normal"), computerId: undefined, events: [], activity: [],
    }));
    const project = { id: "target", name: "Target", ownerUserId: "u", enabled: true, members: [],
      computerId: "node:filters", workspaceLayout: "project", workspaceSubpath: "target",
      version: 1, leadAgentId: null, createdAt: stamp, updatedAt: stamp };
    await mockApi(page, { tasks, projects: [project], project });
    const writes: string[] = [];
    await page.route("**/api/v1/tasks/task_*", async route => {
      const request = route.request();
      if (request.method() !== (operation === "move" ? "PATCH" : "DELETE")) return route.fallback();
      const id = new URL(request.url()).pathname.split("/").at(-1)!;
      writes.push(id);
      if (operation === "move") expect(request.postDataJSON().projectId).toBe(project.id);
      if (id === "task_2" && writes.filter(item => item === id).length === 1) {
        return route.fulfill({ status: 409, json: { detail: operation === "move" ? "task_prerequisite_scope" : "task_execution_active" } });
      }
      return route.fulfill({ json: { ...tasks.find(item => item.id === id), projectId: project.id } });
    });
    await page.goto("/issues");
    const pick = (title: string) => page.getByRole("checkbox", { name: "Select " + title }).click();
    await pick("First");
    await pick("Second");
    const confirmDeletion = async (expectedWrites: number) => {
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      expect(writes).toHaveLength(expectedWrites);
      await dialog.getByRole("button", { name: "Delete tasks" }).click();
      // The mutation can finish before the closing dialog releases pointer input.
      await expect(page.locator('[data-slot="dialog-backdrop"]')).toHaveCount(0);
    };
    if (operation === "move") {
      await page.getByRole("combobox", { name: "Move to project" }).click();
      await page.getByRole("option", { name: "Target" }).click();
    } else {
      await page.getByRole("button", { name: "Delete tasks" }).click();
      await confirmDeletion(0);
    }
    await page.getByRole("button", { name: "Failed (1)" }).click();
    await expect(page.locator(".batch-failures")).toContainText("Second");
    await expect(page.locator(".batch-failures")).not.toContainText("First");
    await page.keyboard.press("Escape");
    await expect(page.locator(".batch-failures")).toBeHidden();
    await pick("Third");
    await page.getByRole("button", { name: operation === "move" ? "Retry move to Target" : "Retry failed deletions" }).click();
    if (operation === "delete") await confirmDeletion(2);
    await expect(page.locator(".batch-retry")).toHaveCount(0);
    expect(writes.sort()).toEqual(["task_1", "task_2", "task_2"]);
    await expect(page.getByRole("checkbox", { name: "Select Third" })).toBeChecked();
  });
}

test("task controls stay on one row and Display exposes grouping and sorting", async ({ page }) => {
  await mockApi(page);
  const widths = [1440, 1040, 821, 820, 480, 320];
  await page.setViewportSize({ width: widths[0], height: 900 });
  await page.goto("/computers/node%3Afilters/tasks?priority=high");
  const bar = page.locator(".backlog-filter-bar");
  await expect(bar.locator(".compact-filter").first()).toBeVisible();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await expect(bar.locator(".compact-filter").first()).toBeVisible();
    const centers = await bar.evaluate(el => Array.from(el.querySelectorAll(
      ".backlog-project-status, .backlog-filter-search-wrap, .compact-filter, .backlog-project-actions"
    )).map(item => item.getBoundingClientRect()).filter(box => box.width).map(box => box.y + box.height / 2));
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
    if (width <= 820) {
      for (const control of await bar.locator(".compact-filter, .backlog-filter-search-wrap").all()) {
        const box = await control.boundingBox();
        expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
      }
    }
    const chip = await bar.locator('[role="toolbar"]').boundingBox();
    expect(chip!.y).toBeGreaterThan(Math.max(...centers));
  }
  await page.setViewportSize({ width: widths[0], height: 900 });
  await page.goto("/tasks");
  const display = page.locator(".backlog-display-trigger");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await expect(display).toBeVisible();
    if (width > 820 && width <= 1040) {
      await expect(page.locator(".issues-queue-actions")).toBeVisible();
      await expect(page.locator(".sec-main > .page-header")).toHaveCount(0);
    }
    await display.click();
    await expect(display).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".backlog-display-panel .issues-group-by")).toBeVisible();
    await expect(page.locator(".backlog-display-panel .list-sort-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(display).toBeFocused();
  }
});

test("Display updates list grouping and board sort in dark high contrast", async ({ page }, testInfo) => {
  await mockApi(page, {}, { theme: "dark" });
  await page.emulateMedia({ contrast: "more" });
  await page.setViewportSize({ width: 940, height: 900 });
  await page.goto("/tasks");
  const display = page.locator(".backlog-display-trigger");
  await display.click();
  await page.locator(".issues-group-by").click();
  await page.getByRole("option", { name: "Status", exact: true }).click();
  await expect(page).toHaveURL(/[?&]group=status/);
  await expect(display).toHaveAttribute("data-active", "true");
  await page.keyboard.press("Escape");
  await page.locator(".issues-queue-actions .view-toggle-btn").first().click();
  await display.click();
  await expect(page.locator(".issues-group-by")).toHaveCount(0);
  await page.locator(".backlog-display-panel .list-sort-menu").click();
  await page.getByRole("option", { name: "Priority ↑" }).click();
  await expect(page).toHaveURL(/[?&]sort=priority/);
  await expect(display).toHaveAccessibleName("Display (1 active)");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("display-dark-tablet.png") });
});

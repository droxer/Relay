import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ viewport: { width: 1920, height: 1080 } });

const stamp = "2026-09-01T00:00:00.000Z";
/* The lanes live on a project's Issues tab — the global Issues route is a
   cross-project table — so every card here belongs to one project. */
const project = { id: "p", name: "Launch", ownerUserId: "review-user", computerId: "c", enabled: true, members: [],
  leadAgentId: null, version: 1, workspaceLayout: "project", workspaceSubpath: "projects/p", createdAt: stamp, updatedAt: stamp };
function task(id: string, status: string, extra: Record<string, unknown> = {}) {
  return { id, title: id, description: "", priority: "normal", status, workflowStage: status, projectId: project.id,
    ownerUserId: "review-user", assignedAgentId: "agent", acceptancePolicy: "human",
    isRoutine: false, linkedSessionIds: [], createdAt: stamp, updatedAt: stamp,
    eventCount: 1, activityCount: 0, ...extra };
}

/* The board drags with dnd-kit pointer sensors, not HTML5 drag-and-drop, so
   `locator.dragTo` (which dispatches native drag events) cannot drive it.
   Press, travel past the 10px activation distance, then glide to the lane. */
async function dragCard(page: Page, card: Locator, lane: Locator) {
  // On first paint, `.backlog-task` uses `content-visibility: auto` with a
  // content-box `contain-intrinsic-size: auto var(--card-h-tile)` (128px) plus
  // 34px padding/border = 162px, then shrinks to its laid-out 128px box a
  // frame later. Wait for two animation frames and a stable bounding box so
  // grabbing near the bottom edge never clicks below the settled card.
  let from = (await card.boundingBox())!;
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await expect.poll(async () => {
    const next = (await card.boundingBox())!;
    const settled = next.x === from.x && next.y === from.y
      && next.width === from.width && next.height === from.height;
    from = next;
    return settled;
  }).toBe(true);
  const start = { x: from.x + from.width / 2, y: from.y + from.height - 8 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 24, start.y, { steps: 4 });
  // Extra lanes appear at pickup and move the target before the drop.
  await expect(page.locator('.backlog-board[data-dragging="true"]')).toBeVisible();
  await expect(page.locator(".backlog-lane")).toHaveCount(7);
  const to = (await lane.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 3, { steps: 12 });
  await page.mouse.up();
}

test("task board preserves blocked review and accepts it only after unblocking", async ({ page }) => {
  let tasks = [task("Blocked review", "blocked", { number: 1, workflowStage: "review", startedAt: stamp, blockedFromStatus: "review", blockerReason: "Need approval", blockedAt: stamp }), task("Queued delivery", "assigned", { number: 2 })];
  const writes: Array<{ path: string; body: any }> = [];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let body: any = { sessions: [], agents: [], teams: [], nodes: [], projects: [project], sandboxes: [], artifacts: [], events: [], runs: [], files: [], entries: [], tasks, flowPolicy: { wipLimit: 5, scope: "user" } };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    const record = tasks.find((item) => decodeURIComponent(path).endsWith(`/tasks/${item.id}`));
    if (record && method === "PATCH") {
      const input = route.request().postDataJSON();
      writes.push({ path, body: input });
      const next = input.action === "unblock" ? "review" : input.status;
      tasks = tasks.map((item) => item.id === record.id ? { ...item, status: next, workflowStage: next, eventCount: item.eventCount + 1 } : item);
    }
    if (record) {
      const current = tasks.find((item) => item.id === record.id)!;
      body = { ...current, events: new Array(current.eventCount).fill({}), activity: [] };
    }
    const reviewed = tasks.find((item) => decodeURIComponent(path).endsWith(`/tasks/${item.id}/review`));
    if (reviewed) body = {
      taskId: reviewed.id, revision: "a".repeat(64), status: reviewed.status, canAccept: reviewed.status === "review",
      goal: reviewed.title, description: "", sessionId: null, roundId: null, criteria: [], reports: [], artifacts: [],
      verification: "not_recorded", missing: ["thread", "criteria", "reports", "artifacts", "verification"],
    };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await openBoard(page);
  // A blocked task keeps the lane of the stage it was blocked FROM.
  const card = page.locator('.backlog-lane[data-status="review"] article').filter({ hasText: "Blocked review" });
  await expect(card).toBeVisible();
  // A tile is an ID, a title and one facts line; the record's actions live in
  // the drawer it opens. The one control a tile carries is its hold-up line,
  // which opens what blocked it without leaving the board.
  for (const action of ["Done", "Unblock", "Start", "Assign"]) {
    await expect(card.getByRole("button", { name: action, exact: true })).toHaveCount(0);
  }
  // Sharing the Review lane, the tile itself says it is blocked, and on what.
  await expect(card.locator(".task-holdup")).toContainText("Blocked");
  await expect(card.locator(".task-holdup")).toContainText("Need approval");
  await card.getByRole("link", { name: "Blocked review", exact: true }).click();
  const drawer = page.getByRole("dialog");
  // The record opens on its definition; why it is held lives under Activity.
  await drawer.getByRole("tab", { name: "Activity", exact: true }).click();
  const guidance = drawer.getByRole("region", { name: "Next steps" });
  await expect(guidance).toContainText("Need approval");
  await expect(guidance).toContainText("This restores the previous status");
  // Review cannot be accepted while it is blocked.
  await expect(drawer.getByRole("button", { name: "Accept", exact: true })).toHaveCount(0);
  // Unblocking is a choice in the record's status menu — the same control a
  // list row carries — and the band names the stage the task is held in.
  const status = drawer.getByRole("button", { name: /^Status: In review · Blocked\./ });
  await status.click();
  await page.getByRole("menuitem", { name: "Unblock", exact: true }).click();
  await drawer.getByRole("button", { name: /^Status: In review\./ }).click();
  await page.getByRole("menuitem", { name: "Completed", exact: true }).click();
  const acceptance = page.locator(".task-review-dialog");
  await expect(acceptance).toBeVisible();
  expect(writes.map((item) => item.body)).toEqual([{ action: "unblock" }]);
  await acceptance.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(acceptance).toHaveCount(0);
  await expect.poll(() => writes.map((item) => item.body)).toEqual([{ action: "unblock" }, { status: "done", reviewRevision: "a".repeat(64) }]);
  await drawer.getByRole("button", { name: "Close drawer", exact: true }).click();
  await expect(page.locator('.backlog-lane[data-status="done"]')).toContainText("Blocked review");
  // A Ready task was never in review, so it offers no acceptance either.
  await page.locator('.backlog-lane[data-status="assigned"] article').getByRole("link", { name: "Queued delivery", exact: true }).click();
  await expect(drawer.getByRole("button", { name: "Accept", exact: true })).toHaveCount(0);
  await drawer.getByRole("button", { name: /^Status: Ready\./ }).click();
  await expect(page.getByRole("menuitem", { name: "Block", exact: true })).toBeVisible();
});

test("the Project Tasks page lays its queue out as a board, and a drop commits", async ({ page }) => {
  const writes = await mockQueuedTask(page);
  await page.goto("/projects/p?tab=tasks");
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator(".backlog-lane")).toHaveCount(5);
  const card = page.locator('.backlog-lane[data-status="assigned"] article');
  // The Project board keeps the card focused on the work.
  await expect(card).toContainText("Queued delivery");
  await page.screenshot({ path: test.info().outputPath("tasks-board.png") });
  await dragCard(page, card, page.locator('.backlog-lane[data-status="running"]'));
  await expect.poll(() => writes).toEqual(["run"]);
  // Project Tasks and the cross-project Tasks page keep independent view preferences.
  await page.reload();
  await expect(page.locator(".backlog-lane")).toHaveCount(5);
  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".backlog-lane")).toHaveCount(0);
});

/** A project's Issues tab opens as a list; the lanes live behind the view toggle. */
async function openBoard(page: Page, laneCount = 5) {
  await page.goto("/projects/p?tab=tasks");
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator(".backlog-lane")).toHaveCount(laneCount);
}

/** One Ready task; records whether the board started it (run) or PATCHed it. */
async function mockQueuedTask(page: Page): Promise<string[]> {
  const queued = task("Queued delivery", "assigned");
  const writes: string[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: any = { tasks: [queued], sessions: [], agents: [], teams: [], workflows: [], nodes: [], projects: [project], sandboxes: [], flowPolicy: { wipLimit: 5, scope: "user" } };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    if (route.request().method() === "POST" && path.endsWith("/runs")) {
      writes.push("run");
      body = { task: { ...queued, events: [{}], activity: [] }, session: null, dispatch: { state: "queued", code: "task_wip_limit", message: "Finish existing work before starting another task." } };
    }
    if (route.request().method() === "PATCH") writes.push("patch");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return writes;
}

test("dragging Ready to Running calls execution rather than setting a fake status", async ({ page }) => {
  const writes = await mockQueuedTask(page);
  await page.goto("/projects/p?tab=tasks");
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator('.backlog-lane[data-status="assigned"] article')).toBeVisible();
  await dragCard(page, page.locator('.backlog-lane[data-status="assigned"] article'), page.locator('.backlog-lane[data-status="running"]'));
  await expect.poll(() => writes).toEqual(["run"]);
  await expect(page.locator('.backlog-lane[data-status="assigned"]')).toContainText("Queued delivery");
});

test("a card moves between lanes from the keyboard alone", async ({ page }) => {
  const writes = await mockQueuedTask(page);
  await openBoard(page);
  const card = page.locator('.backlog-lane[data-status="assigned"] article');
  await card.focus();
  await page.keyboard.press("Space");
  await expect(page.locator('.backlog-board[data-dragging="true"]')).toBeVisible();
  // On pickup dnd-kit scrolls the lifted card into view, and the board's
  // horizontal scroll animates there. An arrow key pressed mid-scroll is
  // measured against stale lane positions, so wait for the board to settle.
  await expect(page.locator('[id^="DndLiveRegion"]')).toContainText("is over Ready");
  const board = page.locator(".backlog-board");
  await expect.poll(async () => {
    const before = await board.evaluate((element) => element.scrollLeft);
    await page.waitForTimeout(150);
    return before === await board.evaluate((element) => element.scrollLeft);
  }).toBe(true);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('.backlog-lane[data-status="running"]')).toHaveAttribute("data-drop", "active");
  await page.keyboard.press("Space");
  await expect.poll(() => writes).toEqual(["run"]);
});

test("Space on a card's checkbox selects it instead of picking the card up", async ({ page }) => {
  const writes = await mockQueuedTask(page);
  await openBoard(page);
  const checkbox = page.locator('.backlog-lane[data-status="assigned"] article').getByRole("checkbox");
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();
  await expect(page.locator('.backlog-board[data-dragging="true"]')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("the due date is picked from a calendar and kept as a day key", async ({ page }) => {
  await mockQueuedTask(page);
  await page.goto("/projects/p?tab=tasks");
  await page.getByRole("button", { name: "New task" }).first().click();
  await page.locator(".task-drawer-more > summary").click();
  const due = page.getByRole("button", { name: /^Due Choose a date$/ });
  await due.click();
  await page.getByRole("grid").getByRole("button", { name: /14/ }).first().click();
  await expect(page.getByRole("grid")).toHaveCount(0);
  await expect(page.locator('input[name="backlog-due-date"]')).toHaveValue(/^\d{4}-\d{2}-14$/);
  await expect(page.getByRole("button", { name: /^Due .*14/ })).toBeVisible();
  await page.getByRole("button", { name: "Clear date" }).click();
  await expect(page.locator('input[name="backlog-due-date"]')).toHaveValue("");
});


test("queued and cancelled tasks have distinct lanes and global capacity stays visible", async ({ page }) => {
  const tasks = [
    task("Capacity wait", "queued", { dispatchOutcome: { state: "queued", code: "task_wip_limit" } }),
    task("Abandoned work", "cancelled", { startedAt: stamp, cancelledAt: stamp }),
  ];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: any = { tasks, sessions: [], agents: [], teams: [], nodes: [], projects: [project], sandboxes: [],
      flowPolicy: { wipLimit: 5, scope: "user" }, flowUsage: { userId: "review-user", occupied: 5 } };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/projects/p");
  await expect(page.getByText("Your tasks in progress across projects: 5 / 5")).toBeVisible();
  await expect(page.getByRole("button", { name: "View project tasks", exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("capacity-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Your tasks in progress across projects: 5 / 5")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("capacity-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openBoard(page, 7);
  await expect(page.locator('.backlog-lane[data-status="queued"]')).toContainText("Capacity wait");
  await expect(page.locator('.backlog-lane[data-status="queued"]')).toContainText("start automatically");
  await expect(page.locator('.backlog-lane[data-status="cancelled"]')).toContainText("Abandoned work");
  await expect(page.locator('.backlog-lane[data-status="blocked"]')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("queued-board.png"), fullPage: true });
});

test("admin changes a user's task capacity from the default five", async ({ page }) => {
  let user = { id: "capacity-user", handle: "alice", displayName: "Alice", maxConcurrentTasks: null as number | null,
    effectiveMaxConcurrentTasks: 5, maxLocalComputers: null, effectiveMaxLocalComputers: 3, localComputerCount: 0 };
  const writes: Record<string, unknown>[] = [];
  let attempts = 0;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: any = { users: [user], tasks: [], sessions: [], nodes: [], agents: [], teams: [], projects: [], sandboxes: [], entries: [], counts: {} };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "admin", userId: "admin", username: "admin", role: "admin", theme: "light", language: "en" } };
    if (path.endsWith("/admin/settings")) body = { settings: { maxLocalComputersPerUser: 3, maxTaskRounds: 10 }, capabilities: { userEdits: true, waitlist: false } };
    if (path.endsWith("/admin/users/capacity-user") && route.request().method() === "PATCH") {
      if (++attempts === 1) return route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } });
      const patch = route.request().postDataJSON();
      writes.push(patch);
      user = { ...user, ...patch, effectiveMaxConcurrentTasks: patch.maxConcurrentTasks ?? 5 };
      body = { user };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/admin/users");
  await page.getByRole("button", { name: "Actions for Alice", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit user", exact: true }).click();
  const input = page.getByLabel("Concurrent task limit", { exact: true });
  await expect(input).toHaveValue("5");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  await expect(input).toHaveValue("2");
  await page.screenshot({ path: test.info().outputPath("admin-task-capacity-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 320, height: 568 });
  await input.scrollIntoViewIfNeeded();
  await expect(input).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("admin-task-capacity-mobile.png"), fullPage: true });
  const editor = page.getByRole("dialog", { name: "Edit user", exact: true });
  const save = editor.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(editor.getByRole("alert").filter({ hasText: "Temporarily unavailable" })).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(input).toHaveValue("2");
  await save.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].maxConcurrentTasks).toBe(2);
  await expect(page.locator('[data-user="capacity-user"]')).toContainText("2");
});

test("dropping review work into Completed waits for explicit acceptance", async ({ page }) => {
  let current = task("Review delivery", "review", { startedAt: stamp, events: [], activity: [] });
  const writes: unknown[] = [];
  await page.route("**/api/v1/**", async route => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    let body: unknown = { tasks: [current], sessions: [], agents: [], teams: [], nodes: [], projects: [project], sandboxes: [], flowPolicy: { wipLimit: 5, scope: "user" } };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    if (path.endsWith(`/tasks/${current.id}`)) {
      if (route.request().method() === "PATCH") {
        writes.push(route.request().postDataJSON());
        current = { ...current, status: "done", workflowStage: "done", updatedAt: "2026-09-02T00:00:00Z", eventCount: 2 };
      }
      body = current;
    }
    if (path.endsWith(`/tasks/${current.id}/review`)) body = {
      taskId: current.id, revision: "a".repeat(64), status: "review", canAccept: true,
      goal: current.title, description: "Inspect before accepting", sessionId: null, roundId: null,
      criteria: [], reports: [], artifacts: [], verification: "not_recorded", missing: [],
    };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await openBoard(page);
  const review = page.locator('.backlog-lane[data-status="review"] article');
  const completed = page.locator('.backlog-lane[data-status="done"]');
  await review.focus();
  await page.keyboard.press("Space");
  await expect(page.locator('[id^="DndLiveRegion"]')).toContainText("is over In review");
  const board = page.locator(".backlog-board");
  await expect.poll(async () => {
    const before = await board.evaluate(element => element.scrollLeft);
    await page.waitForTimeout(150);
    return before === await board.evaluate(element => element.scrollLeft);
  }).toBe(true);
  await page.keyboard.press("ArrowRight");
  await expect(completed).toHaveAttribute("data-drop", "active");
  await page.keyboard.press("Space");
  const acceptance = page.locator(".task-review-dialog");
  await expect(acceptance).toBeVisible();
  expect(writes).toEqual([]);
  await expect(review).toContainText("Review delivery");
  await acceptance.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(acceptance).toHaveCount(0);
  await expect(completed).toContainText("Review delivery");
  expect(writes).toEqual([{ status: "done", reviewRevision: "a".repeat(64) }]);
});

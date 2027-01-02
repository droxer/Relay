import { expect, test, type Page } from "@playwright/test";

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const yesterday = new Date(now - 86_400_000);
const isoDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

const computerId = "device:u:host";
const agent = {
  id: "agt_atlas", displayName: "Atlas", executorKind: "claude", defaultRole: "implementer", supervisorUserId: "u",
  enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null, createdAt: ago(9000), updatedAt: ago(9000),
  placements: [{ id: "pl-atlas", agentId: "agt_atlas", computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
};
const node = {
  id: "node", userId: "u", workspaceId: "host", computerId, displayName: "build-mac", status: "ready", online: true, stale: false,
  agents: { claude: "ready" }, queuedCommandCount: 0, createdAt: ago(9000), updatedAt: ago(1),
  activeRuns: [{ commandId: "c1", sessionId: "s-migrate", runId: "run-m", agent: "claude", logicalAgentId: "agt_atlas", taskGoal: "Migrate", startedAt: ago(12) }],
};
const darkNode = { ...node, id: "node-2", workspaceId: "host-2", computerId: "device:u:host-2", displayName: "studio-linux", online: false, activeRuns: [], lastSeenAt: ago(47) };

const thread = (id: string, extra: Record<string, unknown>) => ({
  id, title: id, taskGoal: id, workspacePath: "/workspace", computerId, daemonNodeId: "node", ownerUserId: "u",
  status: "completed", phase: "completed", createdAt: ago(600), updatedAt: ago(180),
  agentRuns: [], artifacts: [], decisions: [], events: [], eventCount: 0, artifactCount: 0, runCount: 1, permissionRequests: [],
  ...extra,
});
const migrate = thread("s-migrate", {
  title: "Migrate billing tables", status: "running", phase: "running", projectId: "p-billing", updatedAt: ago(2),
  permissionRequests: [{
    id: "req-1", runId: "run-m", agent: "claude", logicalAgentId: "agt_atlas", toolName: "Bash",
    input: JSON.stringify({ command: "psql -f migrations/0042_split_invoices.sql" }), requestedAt: ago(2),
  }],
});
const pricing = thread("s-pricing", { title: "Pricing page copy", projectId: "p-site" });
// A thread from before execution tracking: its status still says running, but
// the backend reads its execution as over, as the thread rail does.
const orphan = thread("s-orphan", { title: "Orphaned import", status: "running", phase: "assigned", updatedAt: ago(60000), execution: { phase: "terminal" } });
const webhook = thread("s-webhook", { title: "Webhook retries", projectId: "p-billing", nextSteps: ["Add an alert when retries exceed the budget"] });

const task = (id: string, number: number, extra: Record<string, unknown>) => ({
  id, number, title: id, description: "", priority: "normal", status: "assigned", isRoutine: false, linkedSessionIds: [],
  ownerUserId: "u", projectId: "p-billing", createdAt: ago(5000), updatedAt: ago(300), ...extra,
});
const tasks = [
  task("t-ready", 27, {title:"Ship the customer export", assignedAgentId:"agt_atlas", priority:"high", waitingOn:[]}),
  task("t-due", 28, {title:"Review the release checklist", dueDate:isoDay(new Date(now+86400000))}),
  task("routine-report", 29, {title:"Weekly delivery report", isRoutine:true, routineState:"active", routineNextRunAt:ago(-1440)}),
  task("t-pricing", 9, {
    title: "Pricing page copy refresh", status: "waiting_for_human", projectId: "p-site", updatedAt: ago(38), assignedAgentId: "agt_atlas",
    awaiting: { questionId: "w-9", kind: "question", text: "Should the annual plan show the monthly equivalent or the yearly total?", options: ["Monthly equivalent", "Yearly total"], notes: [], sessionId: "s-pricing", resumable: true },
  }),
  task("t-retry", 7, { title: "Add retry budget to webhook sender", status: "review", acceptancePolicy: "human", updatedAt: ago(180), finishedAt: ago(180), assignedAgentId: "agt_atlas" }),
  task("t-load", 16, { title: "Load-test invoice export", status: "blocked", updatedAt: ago(1440), blockerReason: "Waiting on #14 to land first.", waitingOn:["upstream"], waitingOnSummaries:[{id:"upstream",number:14,title:"Complete the billing schema",status:"running",ownerUserId:"sam",responsibleName:"Sam Lee",canOpen:false}] }),
  task("t-soc2", 5, { title: "Quarterly SOC2 evidence pull", projectId: "p-compliance", dueDate: isoDay(yesterday) }),
  task("t-intake", 21, { title: "Look into flaky login", projectId: undefined, status: "backlog" }),
  task("t-sdk", 18, { title: "Generate SDK types", status: "running", linkedSessionIds: ["s-migrate"], updatedAt: ago(5) }),
  task("t-done", 3, { title: "Accessibility pass on checkout", status: "done", projectId: "p-site", finishedAt: ago(1500), updatedAt: ago(1500) }),
];
const project = (id: string, name: string) => ({
  id, name, ownerUserId: "u", computerId, workspaceLayout: "project", workspaceSubpath: `projects/${id}`, leadAgentId: null,
  members: [], enabled: true, version: 1, createdAt: ago(9000), updatedAt: ago(600),
});
const projects = [project("p-billing", "Billing v2"), project("p-site", "Website"), project("p-compliance", "Compliance")];

type Theme = "light" | "dark";
type Wire = { method: string; path: string; body: unknown };

// Most tests model a set-up account; a first run passes its own onboarding.
const SET_UP = { introSeenAt: ago(9000), dismissedAt: ago(9000) };

async function serve(page: Page, theme: Theme, onboarding: Record<string, string> = SET_UP, language = "en") {
  const wire: Wire[] = [];
  let snoozes: unknown[] = [];
  const user = () => ({ id: "u", userId: "u", username: "fei", displayName: "Fei He", role: "user", theme, language, homeSnoozes: snoozes, onboarding });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") wire.push({ method: request.method(), path, body: JSON.parse(request.postData() ?? "null") });
    if (path === "/api/v1/threads/activity/changes") {
      await route.fulfill({ status: 204 });
      return;
    }
    if (path.includes("/threads/") && path.endsWith("/events")) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      return;
    }
    let body: unknown = {
      sessions: [migrate, pricing, webhook, orphan], agents: [agent], teams: [], tasks, nodes: [node, darkNode], projects, sandboxes: [], skills: [],
    };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: user() };
    if (path.endsWith("/auth/preferences")) {
      const patch = (wire.at(-1)?.body as { homeSnoozes?: { snooze?: unknown[] } })?.homeSnoozes;
      snoozes = [...snoozes, ...(patch?.snooze ?? [])];
      body = { user: user() };
    }
    if (path.endsWith("/home/stats")) {
      const params = new URL(request.url()).searchParams;
      const start = params.get("start");
      const end = params.get("end");
      const allTime = params.get("all_time") === "true" || params.get("period") === "all";
      const spanDays = start && end ? Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1 : null;
      const period = allTime ? "all" : spanDays === 1 ? "today" : spanDays === 30 ? "30d" : params.get("period") ?? (start && end ? "custom" : "week");
      const runtime = params.get("runtime");
      const multiplier = period === "all" ? 4 : period === "30d" ? 2 : 1;
      const todayIso = isoDay(new Date(now));
      const yesterdayIso = isoDay(yesterday);
      body = {
        period, runtime,
        startDate: period === "all" ? null : start ?? (period === "today" ? todayIso : yesterdayIso),
        endDate: period === "all" ? null : end ?? todayIso,
        timeZone: "UTC",
        tasks: { completed: 3 * multiplier, created: 5 * multiplier, open: 8, inProgress: 1 },
        conversations: { total: 6 * multiplier, chats: 4 * multiplier, projectChats: 3 * multiplier, standaloneChats: multiplier, taskRuns: 2 * multiplier, automationRuns: 0 },
        runs: {
          total: (runtime === "pi" ? 1 : runtime === "claude" ? 7 : 8) * multiplier,
          reported: runtime === "pi" ? 0 : 7 * multiplier,
          unreported: runtime === "claude" ? 0 : multiplier,
          runtimes: [{ agent: "claude", runs: 7 * multiplier, reportedRuns: 7 * multiplier, fresh: 140000 * multiplier, input: 91000 * multiplier, output: 49000 * multiplier, cacheWrite: 0, cacheRead: 12000 * multiplier, cache: 12000 * multiplier, total: 152000 * multiplier },
            { agent: "pi", runs: multiplier, reportedRuns: 0, fresh: 0, cacheRead: 0 }],
        },
        tokens: runtime === "pi" ? {
          available: false, bucketSize: "day", fresh: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cache: 0, total: 0,
          daily: [{ date: todayIso, fresh: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cache: 0, total: 0 }],
          unreportedRuns: [{ agent: "pi", runs: multiplier }],
        } : {
          available: true,
          bucketSize: "day",
          fresh: 140000 * multiplier,
          input: 91000 * multiplier,
          output: 49000 * multiplier,
          cacheWrite: 0,
          cacheRead: 12000 * multiplier,
          cache: 12000 * multiplier,
          total: 152000 * multiplier,
          daily: period === "30d" ? Array.from({ length: 30 }, (_, i) => ({
            date: isoDay(new Date(now - (29 - i) * 86400000)), fresh: i < 20 ? 9000 : 10000,
            input: i < 20 ? 6000 : 6200, output: i < 20 ? 3000 : 3800,
            cacheWrite: 0, cacheRead: 800, cache: 800, total: i < 20 ? 9800 : 10800,
          })) : spanDays === 7 ? Array.from({ length: 7 }, (_, i) => ({
            date: new Date(Date.parse(start!) + i * 86400000).toISOString().slice(0, 10),
            fresh: 20000, input: 13000, output: 7000, cacheWrite: 0,
            cacheRead: i === 0 ? 0 : 2000, cache: i === 0 ? 0 : 2000, total: i === 0 ? 20000 : 22000,
          })) : period === "today" ? [
            { date: todayIso, fresh: 140000, input: 91000, output: 49000, cacheWrite: 0, cacheRead: 12000, cache: 12000, total: 152000 },
          ] : [
            { date: yesterdayIso, fresh: 50000 * multiplier, input: 32000 * multiplier, output: 18000 * multiplier, cacheWrite: 0, cacheRead: 4000 * multiplier, cache: 4000 * multiplier, total: 54000 * multiplier },
            { date: todayIso, fresh: 90000 * multiplier, input: 59000 * multiplier, output: 31000 * multiplier, cacheWrite: 0, cacheRead: 8000 * multiplier, cache: 8000 * multiplier, total: 98000 * multiplier },
          ],
          unreportedRuns: [],
        },
      };
    }
    if (path.includes("/threads/s-")) body = path.includes("s-migrate") ? migrate : path.includes("s-pricing") ? pricing : webhook;
    if (path.startsWith("/api/v1/tasks/t-")) {
      const [, , , , id, resource] = path.split("/");
      const record = tasks.find((item) => item.id === id);
      if (record && !resource) body = { ...record, events: [], activity: [] };
      if (resource === "events") body = { events: [] };
      if (resource === "runs") body = { runs: [], taskId: id };
      if (resource === "workflow-history") body = { threads: [] };
      if (record && resource === "review") body = {
        taskId: id, status: record.status, canAccept: record.status === "review",
        revision: "a".repeat(64), goal: record.title, description: record.description,
        sessionId: null, roundId: null, criteria: [], reports: [], artifacts: [], verification: "not_recorded", missing: [],
      };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return wire;
}

const queue = (page: Page) => page.getByRole("region", { name: "Up next" });

test("uses a compact Home Task list and full Project counts", async ({ page }) => {
  await serve(page, "light");
  await page.route(/\/api\/v1\/threads\?/, route => route.fulfill({ json: {
    sessions: [pricing, webhook], homeTaskNeedsYou: 1,
  } }));
  const scopes: (string | null)[] = [];
  await page.route(/\/api\/v1\/tasks\?/, async route => {
    const scope = new URL(route.request().url()).searchParams.get("scope");
    scopes.push(scope);
    if (scope !== "home") return route.fallback();
    await route.fulfill({ json: {
      tasks: tasks.filter(task => ["t-due", "t-retry"].includes(task.id)),
      homeProjects: { "p-billing": { total: 20, progress: { done: 15, review: 1, running: 0, blocked: 0 }, updatedAt: ago(1) } },
      homeUntriaged: { count: 96, firstCreatedAt: ago(8000), lastCreatedAt: ago(15) },
    } });
  });
  await page.goto("/home");
  const billing = page.getByRole("region", { name: "Projects" }).getByRole("link", { name: /Billing v2.*75%/ });
  await expect(billing).toContainText("20 tasks");
  await expect(page.getByRole("region", { name: "Upcoming" })).toContainText("Review the release checklist");
  await expect(queue(page)).toContainText("96 tasks have no project");
  const focus = queue(page).locator(".home-focus");
  await expect(focus).toContainText("Add retry budget to webhook sender");
  expect(scopes).toEqual(["home"]);
  await focus.getByRole("button", { name: "Review task" }).click();
  await expect(page).toHaveURL(/t-retry$/);
  await expect(page.getByRole("tab", { name: "Activity", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".task-review")).toContainText("Add retry budget to webhook sender");
});

test("idle Home revalidates each compact collection once per poll", async ({ page }) => {
  await page.clock.install();
  await serve(page, "light");
  await page.route("**/api/v1/daemon-nodes*", route =>
    route.fulfill({ json: { nodes: [{ ...node, activeRuns: [] }, darkNode] } }));
  const reads: { path: string; query: string; validator: string | null }[] = [];
  const taskValidator = 'W/"home-tasks"';
  const threadValidator = 'W/"thread-head"';
  await page.route(/\/api\/v1\/(tasks|threads)(\?|$)/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const validator = url.searchParams.get("relayRevision");
    url.searchParams.delete("relayRevision");
    reads.push({ path, query: url.search, validator });
    const isTasks = path === "/api/v1/tasks";
    const etag = isTasks ? taskValidator : threadValidator;
    if (validator === etag) return route.fulfill({ status: 304, headers: { etag } });
    await route.fulfill({ headers: { etag }, json: isTasks
      ? { tasks: tasks.filter(task => task.id === "t-retry") }
      : { sessions: [pricing, webhook], homeTaskNeedsYou: 1 } });
  });

  await page.goto("/home");
  await expect(queue(page)).toContainText("Add retry budget to webhook sender");
  await expect.poll(() => reads.length).toBe(2);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 250));
  const initial = [
    { path: "/api/v1/tasks", query: expect.stringMatching(/^\?view=summary&scope=home&today=\d{4}-\d{2}-\d{2}$/), validator: null },
    { path: "/api/v1/threads", query: "?view=summary&limit=20&include=activity&relayPreview=1&relayRows=1", validator: null },
  ];
  expect(reads).toEqual(expect.arrayContaining(initial));
  await page.clock.runFor(24_000);
  expect(reads).toHaveLength(2);
  await page.clock.runFor(12_000);
  await expect.poll(() => reads.length).toBe(4);
  expect(reads.slice(2)).toEqual(expect.arrayContaining([
    { ...initial[0], validator: taskValidator },
    { ...initial[1], validator: threadValidator },
  ]));
  const threadReads = () => reads.filter(read => read.path === "/api/v1/threads").length;
  await page.clock.runFor(30_000);
  await expect.poll(threadReads).toBe(3);
  await page.clock.runFor(35_000);
  expect(threadReads()).toBe(3);
  await page.clock.runFor(30_000);
  await expect.poll(threadReads).toBe(4);
  await expect(queue(page)).toContainText("Add retry budget to webhook sender");
});

test("loads notification details once when the bell opens", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await serve(page, "light");
  const views: string[] = [];
  await page.route(/\/api\/v1\/notifications\?/, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const view = params.get("view") ?? "inbox";
    views.push(view);
    const count = { unreadCount: 1 };
    await route.fulfill({ json: view === "count" ? count : {
      ...count,
      notifications: [{
        id: "notice", kind: "task_completed", data: { taskId: "t-done", title: "Accessibility pass on checkout", status: "done" },
        createdAt: ago(10), readAt: null,
      }],
    } });
  });

  await page.goto("/home");
  const bell = page.locator(".sidenav-panel [data-nav='notifications']");
  await expect(bell).toContainText("1");
  expect(views).toEqual(["count"]);
  await bell.click();
  await expect(page.locator(".notif-panel")).toContainText("Accessibility pass on checkout");
  expect(views).toEqual(["count", "inbox"]);
  await page.keyboard.press("Escape");
  await expect(page.locator(".notif-panel")).toBeHidden();
  await bell.click();
  await expect(page.locator(".notif-panel")).toContainText("Accessibility pass on checkout");
  expect(views).toEqual(["count", "inbox"]);
});

for (const theme of ["dark", "light"] as const) {
  test(`a signed-in visitor lands on Home and sees what needs them first (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await serve(page, theme);
    await page.goto("/");

    await expect(page).toHaveURL(/\/home$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Fei");
    await expect(page.locator(".home-brief")).toContainText("3 items need attention");
    await expect(page.getByRole("link", { name: "Home, 3 items need attention" })).toBeVisible();

    await expect(queue(page).locator(".home-band-title")).toHaveText([
      "Needs attention", "Blocked", "Follow-up",
    ]);
    const focus = queue(page).locator(".home-focus");
    await expect(focus.getByRole("heading", { name: "Next action" })).toHaveClass(/sr-only/);
    await expect(focus.locator(".home-item-actions button")).toBeVisible();
    const primaryAction = theme === "light" ? "rgb(18, 26, 28)" : "rgb(245, 249, 249)";
    const navAction = theme === "light" ? "rgb(0, 108, 98)" : "rgb(106, 227, 208)";
    await expect(focus.locator(".home-item-actions button")).toHaveCSS("background-color", primaryAction);
    await expect(page.locator('.sidenav-btn[data-nav="home"]')).toHaveCSS("color", navAction);
    await expect(focus.locator(".home-item-kind")).toHaveCSS("color",
      theme === "light" ? "rgb(153, 80, 0)" : "rgb(255, 212, 138)");
    await expect(queue(page).locator('[data-kind="blocked"] .home-item-kind')).toHaveCSS("color",
      theme === "light" ? "rgb(181, 37, 61)" : "rgb(255, 201, 205)");
    await expect(queue(page).locator(".home-item-title").filter({hasText:"Migrate billing tables"})).toHaveCount(1);
    await expect(page.getByRole("region", {name:"Upcoming"})).toContainText("Review the release checklist");
    await expect(queue(page).locator(".home-item-title").first()).toContainText("Migrate billing tables");
    await expect(queue(page).locator(".home-item-why").first()).toContainText("requests Bash: psql -f migrations/0042_split_invoices.sql");
    await expect(page.getByRole("region", { name: "Projects" })).toContainText("Billing v2");
    await expect(page.getByRole("region", { name: "Running now" })).toHaveCount(0);
    await expect(page.locator(".home-brief")).not.toContainText("1 run in progress");
    // The header counts the Next action item too, so it agrees with the brief.
    // The bands already say which items need the person: no tabs restate them,
    // and no status tiles repeat the queue.
    await expect(queue(page).locator(".home-section-count").first()).toHaveText("8");
    await expect(queue(page).getByRole("button", { name: /^All/ })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "My tasks" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Your setup" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Recently completed" })).toHaveCount(0);
    const tops = await page.locator(".home-slot-stack > .home-card:first-child").evaluateAll(
      cards => cards.map(card => card.getBoundingClientRect().top),
    );
    expect(tops).toHaveLength(2);
    expect(tops[0]).toBe(tops[1]);
    await expect(page.locator(".home-page")).toHaveCSS("background-color",
      theme === "light" ? "rgb(255, 255, 255)" : "rgb(46, 50, 54)");
    await expect(queue(page)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(queue(page)).toHaveCSS("border-top-width", "0px");
    await expect(page.getByRole("tab", { name: "Work" })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: testInfo.outputPath(`home-${theme}.png`), fullPage: true });
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".home-stats-strip")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.screenshot({ path: testInfo.outputPath(`home-usage-${theme}.png`), fullPage: true });
    await page.getByRole("link", { name: "3 items need attention", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Work" })).toHaveAttribute("aria-selected", "true");
    await expect(queue(page)).toBeFocused();
  });
}

for (const width of [1440, 390]) {
  test(`the attention link leads to the decision above active runs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page, "dark");
    const active = thread("s-active", { title: "Check invoice totals", execution: { phase: "running" }, status: "running", phase: "running" });
    await page.route(/\/api\/v1\/threads(?:\?|$)/, route => route.fulfill({ json: { sessions: [migrate, active, pricing, webhook] } }));
    await page.goto("/home");
    const decision = page.getByRole("region", { name: "Needs your decision" });
    const running = page.getByRole("region", { name: "Running now" });
    await expect(decision).toContainText("Migrate billing tables");
    await expect(running).toContainText("Check invoice totals");
    await expect(running).not.toContainText("Migrate billing tables");
    await expect(queue(page)).not.toContainText("Migrate billing tables");
    await expect(queue(page)).toContainText("Add retry budget");
    expect((await decision.boundingBox())!.y).toBeLessThan((await running.boundingBox())!.y);
    expect((await running.boundingBox())!.y).toBeLessThan((await queue(page).boundingBox())!.y);
    await page.getByRole("link", { name: "3 items need attention", exact: true }).click();
    await expect(decision).toBeFocused();
  });

  test(`hides the empty Running now card at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page, "light");
    await page.route(/\/api\/v1\/threads(?:\?|$)/, route => route.fulfill({ json: { sessions: [] } }));
    await page.route("**/api/v1/daemon-nodes*", route =>
      route.fulfill({ json: { nodes: [{ ...node, activeRuns: [] }, darkNode] } }));
    await page.goto("/home");
    await expect(queue(page)).toBeVisible();
    await expect(page.getByRole("region", { name: "Running now" })).toHaveCount(0);
    await expect(page.locator("#home-running-title")).toHaveCount(0);
    await expect(page.locator(".home-slot-queue > :first-child")).toHaveAttribute("aria-labelledby", "home-queue-title");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("opens the recommended thread before answering a paused run", async ({ page }) => {
  const wire = await serve(page, "dark");
  await page.goto("/home");

  const row = queue(page).locator(".home-item").filter({ hasText: "Migrate billing tables" });
  await expect(row.getByRole("button", { name: "Allow", exact: true })).toHaveCount(0);
  await row.getByRole("button", { name: "Open thread", exact: true }).click();
  await expect(page).toHaveURL(/s-migrate/);
  expect(wire.filter((call) => call.path.endsWith("/permission-requests/req-1"))).toHaveLength(0);
});

test("takes a waiting question to its thread instead of answering from Home", async ({ page }) => {
  const wire = await serve(page, "dark");
  await page.goto("/home");

  const row = queue(page).locator(".home-item").filter({ hasText: "Should the annual plan" });
  await expect(row.getByRole("button", { name: "Yearly total" })).toHaveCount(0);
  await expect(row.getByRole("textbox")).toHaveCount(0);
  // Below Next action a row is opened by its title, the one link it carries.
  await expect(row.getByRole("button", { name: "Open thread", exact: true })).toHaveCount(0);
  await row.locator(".home-item-title").click();
  // A project thread opens in its project room.
  await expect(page).toHaveURL(/projects\/p-site|s-pricing/);
  expect(wire.filter((call) => call.path.endsWith("/threads/s-pricing/messages"))).toHaveLength(0);
});

test("opens finished work for review and snoozes the rest until it changes", async ({ page }) => {
  const wire = await serve(page, "dark");
  await page.goto("/home");

  const review = queue(page).locator(".home-item").filter({ hasText: "Add retry budget" });
  await expect(review.getByRole("button", { name: "Accept" })).toHaveCount(0);

  const blocked = queue(page).locator(".home-item").filter({ hasText: "Load-test invoice export" });
  await blocked.getByRole("button", { name: "Snooze" }).click();
  await expect.poll(() => wire.find((call) => call.path.endsWith("/auth/preferences"))?.body).toEqual({
    homeSnoozes: { snooze: [{ key: "task:t-load", stamp: tasks.find(task => task.id === "t-load")!.updatedAt }] },
  });
  await expect(blocked).toHaveCount(0);

  await review.locator(".home-item-title").click();
  await expect(page).toHaveURL(/t-retry/);
  expect(wire.filter((call) => call.path.endsWith("/tasks/t-retry"))).toHaveLength(0);
});

test("stacks into one column on a phone", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, "light");
  await page.goto("/home");

  await expect(page.getByRole("region", { name: "Running now" })).toHaveCount(0);
  await expect(queue(page).getByRole("button", { name: "Open thread", exact: true })).toBeInViewport({ ratio: 1 });
  const first = queue(page).locator(".home-item").first();
  await expect(first.locator(".home-item-meta")).toContainText("Atlas");
  await expect(first).toHaveCSS("margin-inline-start", "0px");
  await expect(first).toHaveCSS("padding-inline-start", "12px");
  for (const kind of ["permission", "wait"]) {
    const reason = queue(page).locator(`[data-kind="${kind}"] .home-item-why`);
    expect(await reason.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
  }
  await expect(first.locator(".home-item-trail")).toHaveCSS("position", "static");
  expect(await first.locator(".home-item-meta").evaluate(meta =>
    meta.scrollHeight <= meta.clientHeight && Array.from(meta.children).every(field => field.scrollWidth <= field.clientWidth),
  )).toBe(true);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath("home-phone.png"), fullPage: true });
});

test("usage requests seven local days and restores them from all time with the runtime filter", async ({ page }) => {
  await serve(page, "light");
  await page.clock.setFixedTime(new Date(2026, 0, 3, 12));
  const first = page.waitForRequest("**/home/stats?*");
  await page.goto("/home?tab=usage");
  const params = new URL((await first).url()).searchParams;
  expect(params.get("start")).toBe("2025-12-28");
  expect(params.get("end")).toBe("2026-01-03");
  expect(params.get("tz")).toBe(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
  const usage = page.locator("#home-usage-section");
  await usage.getByRole("button", { name: /^Claude/ }).click();
  const picker = usage.getByRole("combobox", { name: "Date range" });
  await picker.click();
  await expect(page.getByRole("option")).toHaveCount(6);
  await page.getByRole("option", { name: "All time" }).click();
  await picker.click();
  await page.getByRole("option", { name: "Custom range" }).click();
  await expect(usage.getByRole("button", { name: "Clear Claude filter" })).toBeVisible();
  const dates = usage.locator('input[type="date"]');
  const apply = usage.getByRole("button", { name: "Apply" });
  await expect(dates.first()).toHaveValue("2025-12-28");
  await expect(dates.last()).toHaveValue("2026-01-03");
  for (const invalid of ["2026-01-04", "2024-12-01"]) {
    await dates.first().fill(invalid);
    await expect(apply).toBeDisabled();
    await expect(usage.locator('input[aria-invalid="true"]')).toHaveCount(2);
  }
  await dates.first().fill("2026-01-02");
  const applied = page.waitForRequest("**/home/stats?*start=2026-01-02*");
  await apply.click();
  expect(new URL((await applied).url()).searchParams.get("runtime")).toBe("claude");
});

for (const width of [320, 768, 1440]) {
  test(`usage filters and distribution stay in sync at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page, width === 320 ? "dark" : "light");
    await page.goto("/home");
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(page).toHaveURL(/\/home\?tab=usage$/);
    const usage = page.getByRole("tabpanel", { name: "Usage" });
    const chart = usage.getByRole("region", { name: "Token usage over time" });
    await expect(usage.locator(".home-runtime-options")).toHaveCount(0);
    const distribution = usage.getByRole("region", { name: "By Agent Runtime" });
    await expect(chart).toBeVisible();
    await expect(usage).toBeInViewport();
    await expect(usage.getByRole("link", { name: /Agent runs.*8/ })).toBeVisible();
    const rangeTrigger = usage.getByRole("combobox", { name: "Date range" });
    await expect(rangeTrigger).toContainText("Last 7 days");
    await expect(chart.getByRole("button")).toHaveCount(7);
    await rangeTrigger.click();
    await page.getByRole("option", { name: "Last 30 days" }).click();
    await expect(usage.getByRole("link", { name: /Tasks completed.*6/ })).toBeVisible();
    const bars = chart.locator(".home-chart-bars");
    await expect(bars.getByRole("button")).toHaveCount(30);
    await bars.scrollIntoViewIfNeeded();
    expect(await chart.locator(".home-chart-main").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    const rows = await usage.locator(".home-stat").evaluateAll(cells => cells.map(el => el.getBoundingClientRect().top));
    expect(new Set(rows).size).toBe(width === 1440 ? 1 : 2);
    const box = (await bars.boundingBox())!;
    const header = chart.locator(".home-card-header");
    const height = (await header.boundingBox())!.height;
    await page.mouse.move(box.x + 1, box.y + 10);
    await page.mouse.down();
    await expect(bars.getByRole("button").first()).toHaveAttribute("aria-pressed", "true");
    await page.mouse.move(box.x + box.width - 1, box.y + 10);
    await page.mouse.up();
    await expect(bars.getByRole("button").last()).toHaveAttribute("aria-pressed", "true");
    expect((await header.boundingBox())!.height).toBe(height);
    if (width === 1440) expect((await chart.boundingBox())!.height).toBe((await distribution.boundingBox())!.height);
    await rangeTrigger.click();
    await page.getByRole("option", { name: "Today" }).click();
    await expect(chart.getByRole("button")).toHaveCount(1);
    expect((await chart.locator(".home-chart-bar").boundingBox())!.width).toBeLessThanOrEqual(48);
    const pi = distribution.getByRole("button", { name: /^Pi/ });
    await expect(pi).toContainText("0 of 1 reported usage");
    await pi.click();
    await expect(pi).toHaveAttribute("aria-pressed", "true");
    await expect(chart).toContainText("No token usage recorded");
    await expect(chart.locator(".home-chart-footer")).toHaveText("1 run didn’t report usage");
    await expect(usage.locator(".home-stat").first()).toContainText("—");
    await expect(usage.locator(".home-stats-strip")).not.toContainText("didn’t report");
    await expect(usage.locator(".home-stat-label small")).toHaveCount(2);
    await expect(distribution.getByRole("button")).toHaveCount(2);
    await pi.click();
    await expect(chart.locator(".home-chart-bar")).toHaveCount(1);
    await distribution.getByRole("button", { name: /^Claude/ }).press("Space");
    await expect(distribution.getByRole("button", { name: /^Claude/ })).toHaveAttribute("aria-pressed", "true");
    await expect(usage.getByRole("link", { name: /Agent runs.*7/ })).toBeVisible();
    const chip = usage.getByRole("button", { name: "Clear Claude filter" });
    if (width === 320) {
      const triggerBox = (await rangeTrigger.boundingBox())!;
      const chipBox = (await chip.boundingBox())!;
      const belowTrigger = chipBox.y >= triggerBox.y + triggerBox.height;
      const besideTrigger = chipBox.x >= triggerBox.x + triggerBox.width && chipBox.x + chipBox.width <= width;
      expect(belowTrigger || besideTrigger).toBe(true);
    }
    await chip.click();
    await expect(chip).toHaveCount(0);
    await expect(usage.locator(".home-stat-label small")).toHaveCount(0);
    if (width === 320) {
      const targets = page.locator(".home-section-tab, .home-stats-heading button, .home-chart-col, .home-runtime-row");
      expect(await targets.evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height >= 44 && node.getBoundingClientRect().width >= 44))).toBe(true);
    }
    expect(await page.locator(".home-body").evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    await usage.screenshot({ path: testInfo.outputPath("usage.png") });
  });
}

test.describe("touch usage", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 812 } });

  test("a tap keeps the selected day visible in high contrast", async ({ page }) => {
    await page.emulateMedia({ contrast: "more" });
    await serve(page, "dark", SET_UP, "zh-TW");
    await page.goto("/home?tab=usage");
    await expect(page.getByRole("combobox", { name: "日期範圍" })).toContainText("最近 7 天");
    const columns = page.locator(".home-chart-col");
    await expect(columns).toHaveCount(7);
    await columns.last().tap();
    await expect(columns.last()).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".home-chart-card .home-card-note")).toHaveText(
      (await columns.last().getAttribute("aria-label"))!,
    );
    await expect(columns.last().locator(".home-chart-bar")).not.toHaveCSS("box-shadow", "none");
    await expect(columns.first().locator(".home-chart-bar")).toHaveCSS("opacity", "0.35");
    await page.locator(".home-runtime-row").first().tap();
    await expect(page.locator(".home-active-filter")).toHaveAccessibleName("清除 Claude 篩選");
  });
});

test("all-time monthly labels fit a narrow Chinese chart", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await serve(page, "light", SET_UP, "zh-CN");
  await page.route("**/home/stats?*", async route => {
    if (new URL(route.request().url()).searchParams.get("all_time") !== "true") return route.fallback();
    const daily = Array.from({ length: 120 }, (_, i) => ({
      date: isoDay(new Date(2017, i, 1)), fresh: 90000, input: 60000, output: 30000,
      cacheRead: 0, cacheWrite: 0, cache: 0, total: 90000,
    }));
    await route.fulfill({ json: {
      period: "all", startDate: null, endDate: "2026-12-31", timeZone: "UTC",
      tasks: { completed: 0, created: 0, open: 0, inProgress: 0 },
      conversations: { total: 120, chats: 120, projectChats: 120, standaloneChats: 0, taskRuns: 0, automationRuns: 0 },
      runs: { total: 120, reported: 120, unreported: 0, runtimes: [
        { agent: "claude", runs: 120, reportedRuns: 120, fresh: 10800000 },
      ] },
      tokens: { available: true, bucketSize: "month", daily, fresh: 10800000, input: 7200000, output: 3600000,
        cacheRead: 0, cacheWrite: 0, cache: 0, total: 10800000, unreportedRuns: [] },
    } });
  });
  await page.goto("/home?tab=usage");
  const picker = page.getByRole("combobox", { name: "日期范围" });
  await expect(picker).toContainText("最近 7 天");
  await expect(page.locator(".home-chart-col")).toHaveCount(7);
  await picker.click();
  await page.getByRole("option", { name: "全部时间" }).click();
  await expect(page.locator(".home-chart-col")).toHaveCount(120);
  await expect(page.locator(".home-chart-axis:visible").last()).toHaveText("2026年12月");
  // WebKit rounds scrollWidth up when 120 fractional columns end half a pixel past the plot.
  const main = page.locator(".home-chart-main");
  await expect(main).toHaveCSS("overflow-x", "visible");
  expect(await main.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.locator(".home-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

test("usage can retry independently of work", async ({ page }) => {
  await serve(page, "light");
  let fail = true;
  await page.route("**/home/stats?*", route => fail ? route.fulfill({ status: 503 }) : route.fallback());
  await page.goto("/home");
  await expect(queue(page)).toBeVisible();
  await page.getByRole("tab", { name: "Usage" }).click();
  const usage = page.locator("#home-usage-section");
  const retry = usage.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible({ timeout: 20000 });
  fail = false;
  await retry.click();
  await expect(usage.locator(".home-chart-bar")).toHaveCount(7);
});

test("recommends ready work when urgent items are clear and preserves queued outcomes", async ({page}) => {
 await serve(page,"light");
 const ready=tasks.find(task=>task.id==="t-ready")!;
 await page.route("**/api/v1/tasks?*",route=>route.fulfill({json:{tasks:[ready]}}));
 await page.route("**/api/v1/threads?*",route=>route.fulfill({json:{sessions:[]}}));
 await page.route("**/api/v1/tasks/t-ready/runs",route=>route.fulfill({json:{task:{...ready,events:[],activity:[]},session:null,dispatch:{state:"queued"}}}));
 await page.goto("/home");
 const focus=page.locator(".home-focus");
 await expect(focus).toContainText("Ship the customer export");
 await expect(page.locator(".home-item-title").filter({hasText:"Ship the customer export"})).toHaveCount(1);
 await focus.getByRole("button",{name:"Start",exact:true}).click();
 await expect(focus.getByRole("status")).toContainText("Queued");
 await expect(focus.getByRole("status")).not.toContainText("Work started");
 await expect(focus.getByRole("button",{name:"Queued",exact:true})).toBeDisabled();
});

for (const workflowId of ["workflow-export", "preset:build_review"]) {
  test(`starts ready Project Workflow work from Up next (${workflowId})`, async ({ page }) => {
    await serve(page, "light");
    const ready = task("t-workflow", 30, { title: "Run the export workflow", assignedWorkflowId: workflowId });
    const disabled = task("t-disabled", 31, { title: "Disabled workflow", assignedWorkflowId: "workflow-disabled", priority: "high" });
    await page.route("**/api/v1/tasks?*", route => route.fulfill({ json: { tasks: [ready, disabled] } }));
    await page.route("**/api/v1/threads?*", route => route.fulfill({ json: { sessions: [] } }));
    await page.route("**/api/v1/projects?*", route => route.fulfill({ json: { projects: [{
      ...projects[0], members: [{ agentId: agent.id, enabled: true }],
    }] } }));
    await page.route("**/api/v1/workflows?view=choices", route => route.fulfill({ json: { workflows: [
      { id: "workflow-export", name: "Export workflow", projectId: ready.projectId, enabled: true, stepAgentIds: [agent.id] },
      { id: "workflow-disabled", name: "Disabled workflow", projectId: ready.projectId, enabled: false, stepAgentIds: [agent.id] },
    ] } }));
    const startUrl = "**/api/v1/tasks/t-workflow/runs";
    await page.route(startUrl, route => route.fulfill({ json: {
      task: { ...ready, events: [], activity: [] }, session: null, dispatch: { state: "queued" },
    } }));
    await page.goto("/home");
    const focus = queue(page).locator(".home-focus");
    await expect(focus).toContainText(ready.title);
    const [start] = await Promise.all([
      page.waitForRequest(startUrl),
      focus.getByRole("button", { name: "Start", exact: true }).click(),
    ]);
    await expect(focus.getByRole("status")).toContainText("Queued");
    expect(start.method()).toBe("POST");
    expect(start.postDataJSON()).toEqual({});
  });
}

test("shows a failed source instead of claiming the queue is clear", async ({page}) => {
 await serve(page,"light");
 await page.route("**/api/v1/tasks?*",route=>route.fulfill({status:503,json:{detail:"Unavailable"}}));
 await page.goto("/home");
 await expect(page.locator(".home-data-state")).toBeVisible();
 await expect(page.locator(".home-clear")).toHaveCount(0);
 await expect(page.locator(".home-data-state").getByRole("button",{name:"Try again"})).toBeVisible({timeout:20000});
});

test("a focused decision does not produce a false all-clear message", async ({page}) => {
 await serve(page,"light");
 await page.route("**/api/v1/tasks?*",route=>route.fulfill({json:{tasks:[]}}));
 await page.route("**/api/v1/threads?*",route=>route.fulfill({json:{sessions:[migrate]}}));
 await page.goto("/home");
 await expect(page.locator(".home-focus")).toContainText("Migrate billing tables");
 await expect(queue(page)).toContainText("No other items need attention");
 await expect(queue(page)).not.toContainText("Nothing needs attention");
});

test("reveals all ready work without leaving Home", async ({page}) => {
 await serve(page,"light");
 const ready=tasks.find(task=>task.id==="t-ready")!;
 const many=Array.from({length:5},(_,i)=>({...ready,id:`ready-${i}`,title:`Ready item ${i}`}));
 await page.route("**/api/v1/tasks?*",route=>route.fulfill({json:{tasks:many}}));
 await page.route("**/api/v1/threads?*",route=>route.fulfill({json:{sessions:[]}}));
 await page.goto("/home");
 const panel=page.getByRole("region",{name:"Ready to start"});
 await expect(panel.locator(".home-ready-row")).toHaveCount(3);
 await panel.getByRole("button",{name:"Show all 4"}).click();
 await expect(panel.locator(".home-ready-row")).toHaveCount(4);
 await panel.getByRole("button",{name:"Show less"}).click();
 await expect(panel.locator(".home-ready-row")).toHaveCount(3);
});

test("the narrow desktop rail keeps a single footer row and a visible active marker", async ({ page }) => {
  await serve(page, "light");
  await page.addInitScript(() => {
    localStorage.setItem("relay-web.sidenavExpanded", "true");
    localStorage.setItem("relay-web.sidenavWidth", "180");
  });
  await page.goto("/home");
  const rail = page.locator(".sidenav-panel");
  await expect(rail).toHaveCSS("width", "180px");
  const active = rail.locator('[aria-current="page"]');
  await expect(active).toBeVisible();
  await expect(active).toHaveCSS("background-color", "rgb(217, 238, 233)");
  const marker = () => active.evaluate(el => getComputedStyle(el, "::before").borderInlineStartWidth);
  expect(await marker()).toBe("2px");
  const footer = rail.locator(".sidenav-bottom .sidenav-btn:visible");
  const tops = await footer.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  expect(tops.length).toBeGreaterThan(1);
  expect(new Set(tops).size).toBe(1);
  await rail.locator('[data-nav="collapse"]').click();
  const expand = rail.locator('.sidenav-brand-row + [data-nav="collapse"]');
  await expect(expand).toBeVisible();
  await expect(active).toHaveCSS("background-color", "rgb(217, 238, 233)");
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  expect(await marker()).toBe("2px");
  await expand.press("Enter");
  await expect(rail).toHaveAttribute("data-expanded", "true");
});

test("Home exposes the focus item directly and keeps touch targets on phones", async ({ page }) => {
  await serve(page, "dark");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/home");
  const selected = page.locator('.home-section-tab[aria-selected="true"]');
  await expect(selected).toHaveCSS("height", "32px");
  await expect(selected).toHaveCSS("border-bottom-width", "2px");
  await expect(page.locator(".home-focus")).toHaveCSS("border-inline-start-width", "0px");
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("navigation", { name: "Jump to your work" })).toHaveCount(0);
  await expect(page.locator(".home-focus")).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Upcoming", exact: true })).toBeAttached();
  const tabs = page.locator(".sidenav-panel .sidenav-btn:visible");
  await expect(tabs).toHaveCount(5);
  for (const target of await page.locator(".home-section-tab, .sidenav-panel .sidenav-btn:visible").all()) {
    const box = await target.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(box?.width).toBeGreaterThanOrEqual(44);
  }
});

test("a first-run account is pointed at setup, not told it is caught up", async ({page}) => {
 await serve(page,"light",{});
 await page.route("**/api/v1/tasks?*",route=>route.fulfill({json:{tasks:[]}}));
 await page.route("**/api/v1/threads?*",route=>route.fulfill({json:{sessions:[]}}));
 await page.goto("/home");
 const focus=page.locator('.home-focus[data-focus="setup"]');
 // No run has finished, so whichever step the fixture reaches, setup is open.
 await expect(focus).toContainText(/\d of 3 steps complete/);
 await expect(page.locator(".home-brief")).toContainText(/Setup: \d of 3 done/);
 await expect(page.locator(".home-brief")).not.toContainText("Nothing needs attention");
 await expect(queue(page)).not.toContainText("Nothing needs attention");
 await focus.getByRole("button",{name:/Get started|Continue/}).click();
 // The wizard lives in a fresh thread's empty transcript, on the one global thread list.
 await expect(page).toHaveURL(/\/threads\/new$/);
});

test("a new account can reach setup without a composer taking up the narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await serve(page, "light", {});
  await page.route(/\/api\/v1\/threads(?:\?|$)/, route => route.fulfill({ json: { sessions: [] } }));
  await page.route(/\/api\/v1\/agents(?:\?|$)/, route => route.fulfill({ json: { agents: [], onboardingAgents: [] } }));
  await page.route(/\/api\/v1\/daemon-nodes(?:\?|$)/, route => route.fulfill({ json: { nodes: [] } }));
  await page.route("**/api/v1/computer-authorizations/setup-command", route => route.fulfill({ json: {
    installCommand: "relay setup", windowsInstallCommand: "relay setup",
  } }));
  await page.route("**/api/v1/auth/preferences", route => {
    const { onboarding } = route.request().postDataJSON() as { onboarding: { dismissed?: boolean } };
    return route.fulfill({ json: { user: {
      id: "u", userId: "u", username: "fei", displayName: "Fei He", role: "user", theme: "light", language: "en",
      onboarding: { introSeenAt: ago(0), ...(onboarding.dismissed ? { dismissedAt: ago(0) } : {}) },
    } } });
  });

  await page.goto("/threads/new");
  const guide = page.getByRole("region", { name: "How Relay works" });
  const composer = page.locator("form.composer");
  await expect(guide.getByRole("button", { name: "Start setup" })).toBeInViewport({ ratio: 1 });
  await expect(composer).toBeHidden();
  await guide.getByRole("button", { name: "Start setup" }).click();
  const setup = page.getByRole("region", { name: "Connect a computer" });
  await expect(setup).toBeVisible();
  const steps = setup.locator(".onboarding-steps button");
  await expect(steps).toHaveCount(3);
  const topEdges = await steps.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().top));
  expect(new Set(topEdges).size).toBe(1);
  await expect(composer).toBeHidden();
  await setup.getByRole("button", { name: "Create an agent" }).click();
  const agentStep = page.getByRole("region", { name: "Create your first agent" });
  const create = agentStep.getByRole("button", { name: "Create agent" });
  await create.click();
  const dialog = page.getByRole("dialog", { name: "Create agent" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(create).toBeFocused();
  await agentStep.getByRole("button", { name: "Connect a computer" }).click();
  await setup.getByRole("button", { name: "Hide this guide" }).click();
  await expect(setup).toBeHidden();
  await expect(composer).toBeVisible();
});

for (const width of [1440, 375]) {
  test(`Up next keeps long automation prompts in equal rows at ${width}px`, async ({ page }, testInfo) => {
    await serve(page, "dark");
    await page.setViewportSize({ width, height: 1000 });
    const longPrompt = "每日进展 每天总结 Relay 项目的开发进展与任务看板状态，形成日报。 ## 1. 开发进展 " + "读取仓库与 PR 变化。".repeat(100);
    const suggestions = [
      thread("s-long", { title: longPrompt, nextSteps: ["合并 PR 并确认日报文件的位置。".repeat(30)] }),
      thread("s-short", { title: "Cleanup Branches", nextSteps: ["Prune local branches"] }),
    ];
    await page.route("**/api/v1/tasks?*", route => route.fulfill({ json: { tasks: [] } }));
    await page.route("**/api/v1/threads?*", route => route.fulfill({ json: { sessions: suggestions } }));
    await page.goto("/home");
    const rows = queue(page).locator('.home-item[data-kind="suggested"]');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator(".home-item-title")).not.toContainText("## 1.");
    await expect(rows.first().locator(".home-item-title")).toHaveAttribute("title", longPrompt);
    const sizes = await rows.evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      const title = element.querySelector(".home-item-title")!;
      const style = getComputedStyle(title);
      // The content box: a phone pads the title for a larger tap target.
      const titleHeight = title.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      return { height: rect.height, right: rect.right, titleHeight, titleLine: parseFloat(style.lineHeight) };
    }));
    // Titles take their own height but clamp at two lines: a long title adds at
    // most one line over a short one (plus the separator border), never more.
    const line = sizes[0].titleLine;
    expect(sizes[0].titleHeight).toBeLessThanOrEqual(2 * line + 1);
    expect(Math.abs(sizes[0].height - sizes[1].height)).toBeLessThanOrEqual(line + 1);
    expect(sizes[0].height).toBeLessThan(160);
    expect(sizes.every(size => size.right <= width)).toBe(true);
    await expect(rows.first().getByRole("button", { name: "Snooze", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`home-summary-${width}.png`), fullPage: true });
  });
}

for (const language of ["en", "zh-CN"]) {
  for (const theme of ["light", "dark"] as const) {
    test(`rejected start stays compact on phones (${language}, ${theme})`, async ({ page }, testInfo) => {
      await serve(page, theme, SET_UP, language);
      await page.setViewportSize({ width: 320, height: 812 });
      const ready = tasks.find(task => task.id === "t-ready")!;
      await page.route("**/api/v1/tasks?*", route => route.fulfill({ json: { tasks: [ready] } }));
      await page.route("**/api/v1/threads?*", route => route.fulfill({ json: { sessions: [] } }));
      await page.route("**/api/v1/tasks/t-ready/runs", route => route.fulfill({
        json: { task: { ...ready, events: [], activity: [] }, session: null, dispatch: { state: "rejected" } },
      }));
      await page.goto("/home");
      const focus = page.locator(".home-focus");
      const chinese = language === "zh-CN";
      const start = focus.getByRole("button", { name: chinese ? "开始" : "Start", exact: true });
      await start.click();
      await expect(focus.getByRole("status")).toContainText(chinese
        ? "无法开始。请打开任务查看并解决问题。"
        : "Could not start. Open the task to resolve the issue.");
      await expect(start).toBeEnabled();
      await expect(focus.getByRole("status").getByRole("link")).toHaveAttribute("href", /t-ready/);
      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 812 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        const buttonBox = await start.boundingBox();
        const titleBox = await focus.locator(".home-plan-copy").boundingBox();
        expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(width);
        expect(titleBox!.width).toBeGreaterThan(80);
      }
      await focus.screenshot({ path: testInfo.outputPath(`rejected-${language}-${theme}.png`) });
    });
  }
}

test("after the first run the guide names the task destination and opens it", async ({ page }) => {
  await serve(page, "light", { introSeenAt: ago(30) });
  await page.route(/\/api\/v1\/agents(?:\?|$)/, route => route.fulfill({ json: {
    agents: [agent], onboardingAgents: [agent], defaultAgentOffers: [],
  } }));
  await page.route(/\/api\/v1\/threads(?:\?|$)/, route => route.fulfill({ json: {
    sessions: [{ ...pricing, hasCompletedRun: true }],
  } }));
  await page.goto("/threads/new");
  const guide = page.getByRole("region", { name: "Your first run is complete" });
  await expect(guide).toContainText("Review the result");
  await guide.getByRole("button", { name: "Open Tasks", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/(tasks|issues)(\?|$)/);
});

test("Chinese usage stays independent while loading, switching and showing an empty period", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.setViewportSize({ width: 320, height: 800 });
  await serve(page, "light", SET_UP, "zh-CN");
  await page.route(/\/api\/v1\/daemon-nodes(?:\?|$)/, route => route.fulfill({ json: {
    nodes: [{ ...node, agents: { codex: "ready", opencode: "failed" } }],
  } }));
  let showInitial!: () => void;
  let showAll!: () => void;
  const initial = new Promise<void>(resolve => { showInitial = resolve; });
  const all = new Promise<void>(resolve => { showAll = resolve; });
  await page.route("**/home/stats?*", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("all_time") !== "true") {
      await initial;
      return route.fallback();
    }
    await all;
    return route.fulfill({ json: {
      period: "all", startDate: null, endDate: null, timeZone: "UTC",
      tasks: { completed: 0, created: 0, open: 0, inProgress: 0 },
      conversations: { total: 0, chats: 0, projectChats: 0, standaloneChats: 0, taskRuns: 0, automationRuns: 0 },
      runs: { total: 0, reported: 0, unreported: 0, runtimes: [] },
      tokens: { available: false, bucketSize: "day", fresh: 0, input: 0, output: 0, cacheWrite: 0,
        cacheRead: 0, cache: 0, total: 0, daily: [], unreportedRuns: [] },
    } });
  });
  await page.goto("/home");
  await expect(page.getByRole("tabpanel", { name: "事项" })).toContainText("下一步");
  await page.getByRole("tab", { name: "用量" }).click();
  const usage = page.getByRole("tabpanel", { name: "用量" });
  await expect(usage.locator(".home-stat-skeleton")).toHaveCount(4);
  showInitial();
  await expect(usage.locator(".home-chart-footer")).toContainText("1 次运行未上报用量");
  await expect(usage).toContainText("已上报 0/1 次");
  if (await page.evaluate(() => CSS.supports("forced-color-adjust", "none"))) {
    await expect(usage.locator(".home-runtime-track > span").first()).toHaveCSS("forced-color-adjust", "none");
    await expect(usage.locator(".home-chart-bar").first()).toHaveCSS("forced-color-adjust", "none");
  }
  await usage.locator(".home-runtime-row").first().click();
  const chip = usage.getByRole("button", { name: "清除 Claude 筛选" });
  await expect(chip).toHaveCSS("border-style", "solid");
  await chip.click();
  await usage.getByRole("combobox", { name: "日期范围" }).click();
  await page.getByRole("option", { name: "全部时间" }).click();
  await expect(usage.locator('[data-updating="true"] .home-chart-bar')).toHaveCount(7);
  showAll();
  await expect(usage).toContainText("此期间暂无运行");
  await expect(usage.locator(".home-runtime-row, .home-active-filter")).toHaveCount(0);
  await expect(usage.getByRole("button", { name: "OpenCode" })).toHaveCount(0);
  await expect(usage.locator(".home-chart-baseline")).toBeVisible();
  await expect(usage.locator(".home-stat-value")).toHaveText(["0", "0", "0", "0"]);
  expect(await usage.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

for (const width of [390, 1440]) {
  test(`a Project Bot decision opens the blocked Task (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, "light", SET_UP, "zh-CN");
    await page.route("**/api/v1/projects?*", route => route.fulfill({ json: {
      projects: [{ ...projects[0], botName: "Atlas", botAgentId: "bot" }],
    } }));
    await page.route("**/api/v1/tasks/t-load?*", route => route.fulfill({ json: {
      ...tasks.find(task => task.id === "t-load"), waitingOn: [], waitingOnSummaries: [],
      supervision: { projectId: "p-billing", botAgentId: "bot" },
    } }));
    await page.route(/\/api\/v1\/notifications\?/, route => route.fulfill({ json: {
      unreadCount: 1, notifications: [{
        id: "decision", kind: "project_task_decision", createdAt: ago(2), readAt: null,
        data: { taskId: "t-load", projectId: "p-billing", botAgentId: "bot", number: 16,
          title: "Load-test invoice export", status: "blocked" },
      }],
    } }));
    await page.goto("/home");
    await page.locator('[data-nav="notifications"]:visible').click();
    const link = page.locator(".notif-panel").getByRole("link", { name: /Project Bot 需要你决定下一步/ });
    await expect(link).toContainText("#16");
    await expect(link).toContainText("Load-test invoice export");
    await expect(link).toHaveAttribute("href", "/tasks/t-load");
    await link.click();
    await expect(page).toHaveURL(/\/tasks\/t-load$/);
    const bot = page.locator(".record-band-cell").filter({ hasText: "Project Bot" });
    await expect(bot).toContainText("Atlas · 等待你决定");
    let phase = "consulting";
    await page.route("**/api/v1/tasks/t-sdk?*", route => route.fulfill({ json: {
      ...tasks.find(task => task.id === "t-sdk"),
      supervision: { projectId: "p-billing", botAgentId: "bot", phase },
    } }));
    await page.goto("/tasks/t-sdk");
    await expect(bot).toContainText("Atlas · 协调中");
    phase = "running";
    await expect(bot).toContainText("Atlas · 跟进中", { timeout: 15_000 });
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`phone Home keeps the greeting beside its tabs above the brief (${theme})`, async ({ page }, info) => {
    await serve(page, theme);
    await page.goto("/home");
    const header = page.locator(".home-canvas > .page-header");
    await expect(header.locator(".home-brief")).toBeVisible();
    for (const width of [320, 375, 390, 820]) {
      await page.setViewportSize({ width, height: width === 820 ? 390 : 844 });
      const greeting = (await header.locator(".page-header-title").boundingBox())!;
      const tabs = (await header.locator(".home-sections").boundingBox())!;
      const brief = (await header.locator(".home-brief").boundingBox())!;
      expect(greeting.x + greeting.width).toBeLessThanOrEqual(tabs.x);
      expect(greeting.y).toBeLessThan(tabs.y + tabs.height);
      expect(brief.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
      await page.screenshot({ path: info.outputPath(`home-${width}-${theme}.png`) });
    }
  });
}

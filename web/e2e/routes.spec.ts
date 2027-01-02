import { measureCss } from "./cssBudget";
import { expect, test, type Locator } from "@playwright/test";

for (const { load, reducedMotion } of [
  { load: "fast", reducedMotion: "no-preference" },
  { load: "slow", reducedMotion: "no-preference" },
  { load: "slow", reducedMotion: "reduce" },
] as const) {
  test(`first open delays its skeleton for a ${load} load (reduced motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const scriptsAllowed = Promise.withResolvers<void>();
    await page.route("**/_next/static/chunks/*.js", async route => {
      await scriptsAllowed.promise;
      await route.continue();
    });
    const authRequested = Promise.withResolvers<void>();
    const authAllowed = Promise.withResolvers<void>();
    await page.route("**/api/v1/**", route => route.fulfill({ status: 503 }));
    await page.route("**/api/v1/auth/me", async route => {
      authRequested.resolve();
      await authAllowed.promise;
      await route.fulfill({ json: { authenticated: true, user: {
        id: "startup-user", userId: "startup-user", username: "startup", role: "user", theme: "light", language: "en",
      } } });
    });

    try {
      await page.goto("/threads", { waitUntil: "commit" });
      const skeleton = page.getByRole("status", { includeHidden: true }).filter({ hasText: /Checking (authentication|sign-in)/ });
      await expect(skeleton).toHaveCount(1, { timeout: 3_000 });
      await expect.poll(() => skeleton.evaluate(element => element.getAnimations().length)).toBe(1);
      const reveal = await skeleton.evaluateHandle(async element => {
        // Pause the CSS timeline so the timing assertion is independent of CI speed.
        const [animation] = element.getAnimations();
        animation.pause();
        await animation.ready;
        animation.currentTime = 199;
        return animation;
      });
      await expect(skeleton).toBeHidden();

      if (load === "slow") {
        await reveal.evaluate(animation => { animation.currentTime = 201; });
        await expect(skeleton).toBeVisible();
      }

      scriptsAllowed.resolve();
      await authRequested.promise;
      if (load === "slow") {
        await expect(skeleton).toBeVisible();
      } else {
        await expect(skeleton).toBeHidden();
      }

      authAllowed.resolve();
      await expect(page.locator("#thread-panel")).toBeVisible();
      await expect(skeleton).toHaveCount(0);
    } finally {
      scriptsAllowed.resolve();
      authAllowed.resolve();
    }
  });
}

const pages = [
  ["/home", "#home-panel"], ["/threads", "#thread-panel"], ["/threads/new", "form.composer"],
  ["/tasks", ".tasks-workspace"], ["/automations", ".routine-page"], ["/projects", "#thread-panel"],
  ["/agents", "#agents-panel"], ["/workflows", "#workflows-panel"], ["/computers", "#computer-panel"], ["/connections", "#connections-panel"], ["/settings/connections", "#connections-panel"], ["/skills", "#skills-panel"],
  ...["account", "notifications", "tags", "appearance", "language"].map(section => [`/settings/${section}`, "#settings-panel"]),
  ...["dashboard", "users", "computers", "waitlist", "organization"].map(section => [`/admin/${section}`, "#admin-panel"]),
] as const;

// Returning users can open and reload routes while their data source is temporarily unavailable.
for (const [path, selector] of pages) {
  test(`direct route and reload mount ${path}`, async ({ page }) => {
    const errors: string[] = [];
    // WebKit reports the requests a reload cancels as "… due to access control
    // checks" page errors; they are the browser tearing down the old page, not
    // the route failing to mount.
    page.on("pageerror", error => { if (!/due to access control checks/.test(error.message)) errors.push(error.message); });
    await page.route("**/api/**", async route => {
      if (new URL(route.request().url()).pathname.endsWith("/auth/me")) {
        return route.fulfill({ json: { authenticated: true, user: {
          id: "routes-user", userId: "routes-user", username: "routes", role: "admin", theme: "light", language: "en",
          onboarding: { dismissedAt: "2026-12-01T00:00:00Z" },
        } } });
      }
      return route.fulfill({ status: 503, json: { detail: "Route test: data temporarily unavailable" } });
    });
    await page.goto(path);
    await expect(page.locator(selector)).toBeVisible();
    const expectedPath = path === "/settings/connections" ? "/connections" : path;
    await expect(page).toHaveURL(new RegExp(`${expectedPath.replaceAll("/", "\\/")}$`));
    await page.reload();
    await expect(page.locator(selector)).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("control panel distinguishes current project status from activity in the selected dates", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: { authenticated: true, user: {
        id: "routes-user", userId: "routes-user", username: "routes", role: "admin", theme: "light", language: "en",
      } } });
    }
    if (path.endsWith("/admin/dashboard/work")) {
      return route.fulfill({ json: {
        projects: { total: 6, enabled: 4, disabled: 2, archived: 2, created: 1, activeInRange: 5 },
        tasks: { total: 40, open: 25, created: 11, done: 3, inProgress: 5, blocked: 1, backlog: 2, cancelled: 0, inProjects: 10, standalone: 1, statusCounts: {} },
        conversations: { total: 0, chats: 0, totalChats: 0, projectChats: 0, standaloneChats: 0, taskRuns: 0, automationRuns: 0 },
      } });
    }
    return route.fulfill({ status: 503, json: { detail: "Data temporarily unavailable" } });
  });

  await page.goto("/admin/dashboard");
  await expect(page.locator('[data-kpi-slot="tasks"]')).toContainText("Tasks created");
  await expect(page.locator('[data-kpi-slot="projects"]')).toContainText("Current projects");
  const projects = page.locator(".adm-dash-work-card").filter({ has: page.getByRole("heading", { name: "Projects", exact: true }) });
  await expect(projects).toContainText("6 unarchived projects");
  await expect(projects.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(projects.getByText("Active in range", { exact: true })).toBeVisible();
  const segments = projects.locator(".adm-dash-bar-seg");
  await expect(segments).toHaveCount(3);
  expect(await segments.evaluateAll((items) => items.map((item) => (item as HTMLElement).style.flexBasis))).toEqual(["50%", "25%", "25%"]);
});

for (const [path, canonical] of [["/teams", "/workflows"], ["/teams/delivery", "/workflows/delivery"]]) {
  test(`legacy route and reload mount ${path} as ${canonical}`, async ({ page, isMobile }) => {
    await page.route("**/api/**", route => route.fulfill({ json: {
      authenticated: true, user: { id: "routes-user", userId: "routes-user", username: "routes", role: "user", theme: "light", language: "en" },
      agents: [], teams: [], workflows: [], nodes: [], sessions: [], projects: [],
    } }));
    await page.goto(`${path}?q=delivery`);
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(page.locator("#workflows-panel")).toBeVisible();
      await expect(page).toHaveURL(url => url.pathname === canonical && url.searchParams.get("q") === "delivery");
      if (isMobile) {
        await page.getByRole("button", { name: "More pages" }).click();
        const more = page.getByRole("dialog", { name: "More", exact: true });
        await expect(more.getByRole("link", { name: "Workflows", exact: true })).toHaveAttribute("aria-current", "page");
        await page.keyboard.press("Escape");
        await expect(more).toBeHidden();
      } else {
        await expect(page.getByRole("link", { name: "Workflows", exact: true })).toHaveAttribute("aria-current", "page");
      }
    }
  });
}

for (const path of ["/login", "/waitlist", "/join", "/forgot-password", "/reset-password"]) {
  test(`public route remains signed out: ${path}`, async ({ page }) => {
    await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, enabled: true } }));
    await page.goto(path);
    await expect(page.locator(".login-screen")).toHaveAttribute("data-mode", path.slice(1));
    await expect(page).toHaveURL(new RegExp(`${path.replaceAll("/", "\\/")}$`));
  });
}

for (const [path, title, field] of [["/login", "Sign in", "Username or email"], ["/waitlist", "Request access", "Work email"]] as const) {
  test(`the primary form is in the first viewport on a narrow phone at ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.route("**/api/**", (route) => route.fulfill({ json: {
      authenticated: false, waitlistEnabled: true, passwordResetEnabled: true,
    } }));
    await page.goto(path);
    const form = page.getByRole("form", { name: title, exact: true });
    await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
    await expect(form.getByRole("textbox", { name: field })).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole("button", { name: title, exact: true })).toBeInViewport({ ratio: 1 });
    const formBottom = await form.evaluate((el) => el.getBoundingClientRect().bottom);
    const storyTop = await page.locator(".login-cover").evaluate((el) => el.getBoundingClientRect().top);
    expect(formBottom).toBeLessThan(storyTop);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (path === "/waitlist") {
      const optional = form.locator("summary").filter({ hasText: "Add details" });
      const name = form.locator('input[name="name"]');
      await expect(name).toBeHidden();
      await optional.focus();
      await page.keyboard.press("Enter");
      await expect(name).toBeVisible();
    }
  });
}

test("private deep links retain their destination through sign-in", async ({ page }) => {
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false } }));
  await page.goto("/computers/device%3Au%3Am/tasks/t?tab=artifacts&q=review");
  await expect(page).toHaveURL(url => url.pathname === "/login"
    && url.searchParams.get("returnTo") === "/computers/device%3Au%3Am/tasks/t?tab=artifacts&q=review");
});

const channelsEnabled = process.env.NEXT_PUBLIC_RELAY_CHANNELS_ENABLED === "1";

for (const width of [390, 1280]) {
  test(`Channel summaries fit at ${width}px`, async ({ page }) => {
    test.skip(!channelsEnabled, "Requires a Channels-enabled export");
    await page.setViewportSize({ width, height: 844 });
    await page.route("**/api/**", route => route.fulfill({ json: {
      authenticated: true, user: { id: "member", userId: "member", username: "member", role: "user", theme: "light", language: "en" },
      sessions: [], tasks: [], projects: [], agents: [], teams: [], nodes: [], skills: [], sandboxes: [], notifications: [],
      integrations: [{
        id: "channel", displayName: "Telegram account", provider: "telegram", status: "draft",
        config: {}, health: { ok: false, message: "" }, secretKeys: [], secretConfigured: false,
        identityLinkCount: 0, allowedConversationCount: 0, identityLinks: [], allowedConversations: [],
      }],
    } }));
    const checkCss = await measureCss(page, "channels");
    await page.goto("/channels");
    async function checkStrip(strip: Locator) {
      await expect(strip).toBeVisible();
      await expect(strip.locator(":scope > *")).toHaveCount(4);
      expect(await strip.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(width < 640 ? 2 : 4);
      expect(await strip.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await checkStrip(page.getByRole("region", { name: "Channel metrics" }));
    await page.getByRole("button", { name: /Telegram account/ }).click();
    await checkStrip(page.getByRole("list", { name: "Setup readiness" }));
    await checkCss();
  });
}

test("unknown routes, disabled Channels and non-admin control panel routes recover deliberately", async ({ page }) => {
  await page.route("**/api/**", route => route.fulfill({ json: {
    authenticated: true, user: { id: "member", userId: "member", username: "member", role: "user", theme: "light", language: "en" },
    sessions: [], tasks: [], projects: [], agents: [], teams: [], nodes: [], skills: [], sandboxes: [], notifications: [],
  } }));
  for (const path of ["/unknown", "/settings/unknown", "/computers/c/unknown"]) {
    await page.goto(path);
    await expect(page.locator("#route-not-found")).toBeVisible();
  }
  // A local export can enable Channels in .env.local, outside the test process.
  const channelsOffered = await page.locator('a[data-nav="channels"]').count() > 0;
  if (process.env.NEXT_PUBLIC_RELAY_CHANNELS_ENABLED !== undefined) {
    expect(channelsOffered).toBe(process.env.NEXT_PUBLIC_RELAY_CHANNELS_ENABLED === "1");
  }
  await page.goto("/channels");
  await expect(page.locator(channelsOffered ? "#channels-panel" : "#route-not-found")).toBeVisible();
  await page.goto("/admin/users");
  await expect(page).toHaveURL(/\/threads$/);
  await expect(page.locator("#thread-panel")).toBeVisible();
});

// Keep URL, shell navigation, and rail contents in one test: checking each
// component separately missed a retained selection changing /projects to Threads.
const routeStamp = "2026-11-11T00:00:00.000Z";
const routeProjects = ["launch", "other"].map(id => ({
  id, name: id === "launch" ? "Route launch" : "Other project", ownerUserId: "routes-user",
  computerId: "route-computer", enabled: true, members: [], leadAgentId: null,
  version: 1, createdAt: routeStamp, updatedAt: routeStamp,
}));
const routeThreads = [
  ["chat", null], ["task", null], ["automation", null],
  ["project-chat", "launch"], ["project-task", "launch"], ["project-automation", "launch"],
  ["other-chat", "other"],
].map(([id, projectId]) => ({
  id: id!, title: `Route ${id}`, taskGoal: `Route ${id}`, projectId,
  computerId: "route-computer", ownerUserId: "routes-user", participants: ["human"],
  status: "completed", phase: "completed", createdAt: routeStamp, updatedAt: routeStamp,
  agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [],
  eventCount: 0, artifactCount: 0, runCount: 0,
}));
const routeTasks = ["task", "automation", "project-task", "project-automation"].map((id, index) => ({
  // The backend numbers every task; a thread row leads with that ref.
  id: `task-${id}`, number: index + 1, title: `Origin ${id}`, description: "", priority: "normal", status: "done",
  projectId: id.startsWith("project-") ? "launch" : null, computerId: "route-computer",
  isRoutine: false, ...(id.includes("automation") ? { sourceRoutineId: `parent-${id}` } : {}),
  linkedSessionIds: [id], ownerUserId: "routes-user", createdAt: routeStamp, updatedAt: routeStamp,
}));

async function serveRouteWork(page: import("@playwright/test").Page, projects = routeProjects, theme = "light") {
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/events")) {
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
    }
    let body: unknown = {
      sessions: routeThreads, tasks: routeTasks, projects, agents: [], teams: [],
      nodes: [{ id: "route-node", computerId: "route-computer", userId: "routes-user", status: "ready", online: true, stale: false, activeRuns: [], agents: {} }],
      sandboxes: [], skills: [], notifications: [], files: [], entries: [], hasMore: false,
    };
    if (path.endsWith("/queue")) body = { messages: [], paused: false };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: {
      id: "routes-user", userId: "routes-user", username: "Routes", role: "user", theme, language: "en",
    } };
    const thread = routeThreads.find(item => path.endsWith(`/threads/${item.id}`));
    if (thread) body = thread;
    const project = projects.find(item => path.endsWith(`/projects/${item.id}`));
    if (project) body = { project };
    const task = routeTasks.find(item => path.endsWith(`/tasks/${item.id}`));
    if (task) body = { ...task, events: [], activity: [] };
    await route.fulfill({ json: body });
  });
}

const routeSurfaces = [
  { path: "/projects", title: "Projects", selected: "projects", rows: 0, folders: 2 },
  { path: "/projects/launch", title: "Projects", selected: "projects", rows: 0, folders: 2 },
  { path: "/projects/launch/threads/project-task", title: "Activity", selected: "threads", rows: 7, folders: 0 },
  { path: "/projects/launch/threads/project-automation", title: "Activity", selected: "threads", rows: 7, folders: 0 },
  { path: "/projects/launch/new", title: "Activity", selected: "threads", rows: 7, folders: 0 },
  { path: "/threads", title: "Activity", selected: "threads", rows: 7, folders: 0 },
  { path: "/computers/route-computer/threads/task", title: "Activity", selected: "threads", rows: 7, folders: 0 },
  { path: "/computers/route-computer/threads/automation", title: "Activity", selected: "threads", rows: 7, folders: 0 },
] as const;

for (const mobile of [false, true]) {
  for (const surface of routeSurfaces) {
    test(`route rail and sidebar survive reload: ${surface.path} (${mobile ? "mobile" : "desktop"})`, async ({ page }) => {
      await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
      await serveRouteWork(page);
      await page.goto(surface.path);
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await expect(page).toHaveURL(url => url.pathname === surface.path);
        const rail = page.locator("#thread-panel");
        await expect(rail.locator(".page-header-title")).toHaveText(surface.title);
        await expect(rail.locator(".conversation-row")).toHaveCount(surface.rows);
        await expect(rail.locator(".project-folder")).toHaveCount(surface.folders);
        await expect(page.locator(`.sidenav-nav [data-nav="${surface.selected}"]`)).toHaveAttribute("aria-current", "page");
        await expect(page.locator('.sidenav-nav [aria-current="page"]')).toHaveCount(1);
        if (surface.rows === 7) {
          await expect(rail.locator(".conversation-name strong")).toHaveText(routeThreads.map(thread => thread.title));
          // Task threads lead with their task's number, never its raw id.
          await expect(rail.locator(".conversation-ref")).toHaveText(["#1", "#2", "#3", "#4"]);
          // Automation runs are numbered like issues, so their ref carries the
          // Automations glyph to read apart from hand-filed work.
          await expect(rail.locator('.conversation-ref[data-kind="routine"] svg')).toHaveCount(2);
          await expect(rail.locator('.conversation-ref[data-kind="backlog"] svg')).toHaveCount(0);
        }
        if (surface.selected === "threads") {
          await expect(rail.locator(".computer-workspace-nav")).toHaveCount(0);
          await expect(rail.locator(".thread-filter-trigger")).toHaveAttribute("aria-expanded", "false");
          await expect(page.locator('.messenger-shell')).toHaveAttribute("data-route", "main");
        }
      }
    });
  }
}

// These three drive the desktop shell — the side nav and the rail's own New
// thread button, which a phone moves into its top bar — so the phone projects
// skip them; the recovery suite runs them on desktop.
const DESKTOP_SHELL = "drives the desktop side nav and rail header";

test("project thread, Projects link, and browser history keep their matching lists", async ({ page, isMobile }) => {
  test.skip(isMobile, DESKTOP_SHELL);
  await serveRouteWork(page);
  await page.goto("/threads");
  await page.locator("#thread-panel .conversation-row-inner").filter({ hasText: "Route project-task" }).click();
  await expect(page).toHaveURL(/\/projects\/launch\/threads\/project-task$/);
  await expect(page.locator('#thread-panel .conversation-row')).toHaveCount(7);
  await page.locator('.sidenav-nav [data-nav="projects"]').click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.locator("#thread-panel").getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(page.locator('#thread-panel .project-folder')).toHaveCount(2);
  await expect(page.locator('#thread-panel .conversation-row')).toHaveCount(0);
  await page.goBack();
  await expect(page.locator("#thread-panel").getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
  await expect(page.locator('.sidenav-nav [data-nav="threads"]')).toHaveAttribute("aria-current", "page");
  await page.goForward();
  await expect(page.locator("#thread-panel").getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await page.locator(".project-folder-select").filter({ hasText: "Route launch" }).click();
  await expect(page).toHaveURL(/\/projects\/launch$/);
  await expect(page.getByRole("tab", { name: "Dashboard", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("project thread creation and mobile Back stay in Threads", async ({ page, isMobile }) => {
  test.skip(isMobile, DESKTOP_SHELL);
  await serveRouteWork(page);
  await page.goto("/projects/launch/threads/project-task");
  // Until the list loads, the rail's empty state offers a second New thread.
  await expect(page.locator("#thread-panel .conversation-row")).toHaveCount(7);
  await page.locator("#thread-panel").getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page).toHaveURL(/\/threads\/new$/);
  await expect(page.locator("#thread-panel").getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
  await expect(page.locator('.sidenav-nav [data-nav="threads"]')).toHaveAttribute("aria-current", "page");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/projects/launch/threads/project-automation");
  await page.locator(".mobile-topbar-back").click();
  await expect(page).toHaveURL(/\/threads$/);
  await expect(page.locator("#thread-panel")).toBeVisible();
  await expect(page.locator('#thread-panel .conversation-row')).toHaveCount(7);
});

test("all thread routes share list controls, geometry, search and creation", async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, DESKTOP_SHELL);
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await serveRouteWork(page);
  let baseline: unknown;
  for (const path of ["/threads", "/projects/launch/threads/project-task", "/computers/route-computer/threads/task"]) {
    await page.goto(path);
    const rail = page.locator("#thread-panel");
    await expect(rail.locator(".conversation-row")).toHaveCount(7);
    // Measure a settled row: off-screen rows use content-visibility's
    // reserved height, so bring it into view before reading its real box.
    const measuredRow = rail.locator("li.conversation-row").filter({ has: page.locator('strong[title="Route other-chat"]') });
    await measuredRow.scrollIntoViewIfNeeded();
    await expect(measuredRow).toContainText("Route other-chat");
    await expect(rail.getByRole("list", { name: "Other project" })).toContainText("Route other-chat");
    await expect(rail.getByRole("list", { name: "Route launch" }).locator(".conversation-row")).toHaveCount(3);
    await expect(rail.getByRole("list", { name: "No project" }).locator(".conversation-row")).toHaveCount(3);
    await expect(measuredRow.locator(".conversation-project")).toHaveCount(0);
    const layout = await rail.evaluate(element => {
      const style = (selector: string) => {
        const node = selector === ".conversation-row"
          ? element.querySelector('strong[title="Route other-chat"]')!.closest("li")!
          : element.querySelector(selector)!;
        const css = getComputedStyle(node);
        return { height: node.getBoundingClientRect().height, padding: css.padding,
          fontSize: css.fontSize, background: css.backgroundColor, gap: css.gap };
      };
      return { header: style(".page-header"), filters: style(".list-filter-bar"), row: style(".conversation-row") };
    });
    if (baseline) expect(layout).toEqual(baseline);
    else baseline = layout;
    await rail.screenshot({ path: testInfo.outputPath(`${path.includes("projects") ? "project" : path.includes("computers") ? "task" : "global"}-thread-list.png`) });
    const grouping = rail.locator('[name="thread-group-by"]');
    await grouping.click();
    await page.getByRole("option", { name: "Status and time" }).click();
    await expect(measuredRow.locator(".conversation-project")).toHaveText("Other project");
    await expect(rail.getByRole("list", { name: "Last month", exact: true }).locator(".conversation-row")).toHaveCount(7);
    await grouping.click();
    await page.getByRole("option", { name: "By project" }).click();
    await expect(rail.getByRole("list", { name: "Other project" })).toContainText("Route other-chat");
    const trigger = rail.locator(".thread-filter-trigger");
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const projectFilter = page.locator('[name="thread-project-filter"]');
    await projectFilter.click();
    await expect(page.getByRole("option")).toHaveText(["All", "Other project", "Route launch"]);
    await page.getByRole("option", { name: "Route launch", exact: true }).click();
    await expect(rail.locator(".conversation-row")).toHaveCount(3);
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAccessibleName("Filters (1 active)");
    await rail.getByRole("button", { name: "Remove Route launch filter" }).click();
    await expect(rail.locator(".thread-filter-chips")).toHaveCount(0);
    await expect(rail.locator(".conversation-row")).toHaveCount(7);
    const search = rail.locator('input[name="thread-search"]');
    await search.fill("Route automation");
    await expect(rail.locator(".conversation-name strong")).toHaveText(["Route automation"]);
    await search.fill("");
    await expect(rail.locator(".conversation-row")).toHaveCount(7);
    await rail.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page).toHaveURL(/\/threads\/new$/);
  }
});

test("directory search checks only unmatched truncated prompts and restores the full list", async ({ page }) => {
  await serveRouteWork(page);
  const requests: unknown[] = [];
  await page.route("**/api/v1/threads?*", route => route.fulfill({ json: {
    sessions: routeThreads.map(row => row.id === "chat"
      ? { ...row, taskGoal: "opening ".repeat(64), taskGoalTruncated: true } : row),
    homeTaskNeedsYou: 0,
  } }));
  await page.route("**/api/v1/threads/summary-lookup", async route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    await route.fulfill({ json: { ids: body.query === "hidden phrase" ? ["chat"] : [] } });
  });
  await page.goto("/threads");
  const rail = page.locator("#thread-panel");
  const search = rail.locator('input[name="thread-search"]');
  await expect(rail.locator(".conversation-row")).toHaveCount(7);
  await search.fill("opening");
  await expect(rail.locator(".conversation-name strong")).toHaveText(["Route chat"]);
  await search.fill("Hidden phrase");
  await expect.poll(() => requests).toEqual([{ ids: ["chat"], query: "hidden phrase" }]);
  await expect(rail.locator(".conversation-name strong")).toHaveText(["Route chat"]);
  await search.fill("");
  await expect(rail.locator(".conversation-row")).toHaveCount(7);
});

test("Channel switch confirms both bindings and reconciles a conflict", async ({ page }) => {
  test.skip(!channelsEnabled, "Requires a Channels-enabled export");
  let moved = false;
  let submitted: unknown;
  await page.route("**/api/**", route => {
    const request = route.request();
    if (request.method() === "PUT" && request.url().endsWith("/chat-integrations/channel/project-bot")) {
      submitted = request.postDataJSON();
      moved = true;
      return route.fulfill({ status: 409, json: { detail: "project_version_conflict" } });
    }
    return route.fulfill({ json: {
      authenticated: true, user: { id: "member", userId: "member", username: "member", role: "user", theme: "light", language: "en" },
      sessions: [], tasks: [], agents: [], teams: [], nodes: [], skills: [], sandboxes: [], notifications: [],
      projects: [
        { id: "a", name: "Marketing", botAgent: {}, enabled: true, telegramIntegrationId: moved ? null : "channel" },
        { id: "b", name: "Sales", botAgent: {}, enabled: true, telegramIntegrationId: moved ? "channel" : "other" },
        { id: "c", name: "Disabled", botAgent: {}, enabled: false },
      ],
      count: 3,
      integrations: [{
        id: "channel", displayName: "Production Bot", provider: "telegram", status: "active",
        config: { delivery: "relay" }, health: { ok: true, message: "" }, secretKeys: [], secretConfigured: true,
        identityLinkCount: 1, allowedConversationCount: 1, identityLinks: [], allowedConversations: [],
      }],
    } });
  });
  await page.goto("/channels?channel=channel");
  const banner = page.getByRole("region", { name: "Project Bot binding" });
  await expect(banner).toContainText("Marketing");
  await expect(banner).toContainText("Automations with Channel delivery · 3");
  expect(await banner.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await banner.getByRole("button", { name: "Switch Project" }).click();
  await page.getByRole("combobox", { name: "Select Project Bot" }).click();
  await expect(page.getByRole("option", { name: /Disabled/ })).toHaveCount(0);
  await page.getByRole("option", { name: /Sales/ }).click();
  await page.locator('[data-channel-step="project-bot"]').getByRole("button", { name: "Switch Project" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Move Production Bot from Marketing to Sales?");
  await expect(dialog).toContainText("Sales is already bound");
  expect(submitted).toBeUndefined();
  await dialog.getByRole("button", { name: "Switch Project" }).click();
  await expect(banner).toContainText("Sales");
  expect(submitted).toEqual({ projectId: "b", expectedSourceProjectId: "a", expectedDestinationChannelId: "other" });
});

test("discussion selection uses the row and keeps the toolbar compact", async ({ page, isMobile }, testInfo) => {
  await serveRouteWork(page);
  if (!isMobile) await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/projects/launch?tab=discussions");
  const toolbar = page.locator(".project-discussions-toolbar");
  await expect(toolbar.getByRole("searchbox")).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Select multiple" })).toHaveCount(0);
  const row = page.locator(".discussion-row").first();
  const checkbox = row.getByRole("checkbox");
  if (isMobile) {
    await expect(checkbox).toHaveCount(0);
    await expect(row.locator(".discussion-row-actions")).toBeVisible();
    const main = row.locator(".discussion-row-main");
    await main.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0 });
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    await main.dispatchEvent("pointerup");
    await sheet.getByRole("button", { name: "Select multiple" }).click();
  } else {
    await checkbox.focus();
    await expect(row.locator(".discussion-row-lead")).toHaveCSS("visibility", "hidden");
    await checkbox.press("Space");
  }
  await expect(checkbox).toBeChecked();
  const bar = page.locator(".task-selection-bar");
  await expect(bar).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("discussion-selection.png") });
  await bar.getByRole("button", { name: "Clear selection" }).click();
  await expect(bar).toHaveCount(0);
});

test("thread filters reset together in forced colors", async ({ page }) => {
  await serveRouteWork(page);
  await page.emulateMedia({ forcedColors: "active", contrast: "more" });
  await page.goto("/threads");
  const trigger = page.locator(".thread-filter-trigger");
  await page.locator(".thread-kind-filter").getByRole("button", { name: "Tasks" }).click();
  await trigger.click();
  await page.locator('[name="thread-project-filter"]').click();
  await page.getByRole("option", { name: "Other project" }).click();
  await expect(trigger).toHaveAccessibleName("Filters (2 active)");
  await expect(trigger).toHaveCSS("outline-style", "solid");
  await expect(page.locator(".thread-filter-chips button")).toHaveCount(1);
  await expect(page.locator(".thread-kind-filter [aria-pressed=true]")).toHaveCSS("outline-style", "solid");
  await page.locator(".thread-filter-panel > button").last().click();
  await expect(page.locator(".thread-filter-chips")).toHaveCount(0);
  await expect(page.locator(".conversation-row")).toHaveCount(7);
});

test("activity groups chats and task runs by project through filtering and search", async ({ page }) => {
  await serveRouteWork(page);
  await page.route("**/api/**/threads?*", async route => {
    const sessions = routeThreads.map(session => {
      const task = routeTasks.find(task => task.linkedSessionIds.includes(session.id));
      return { ...session, taskActivity: {
        origin: task ? { kind: "backlog", taskId: task.id, ref: `#${task.number}`, title: task.title, status: task.status } : null,
        awaitsHuman: false,
      } };
    });
    await route.fulfill({ json: { sessions, hasMore: false } });
  });
  await page.goto("/threads");
  const rail = page.locator("#thread-panel");
  const kinds = rail.locator(".thread-kind-filter");
  const launch = rail.getByRole("list", { name: "Route launch" });
  const unassigned = rail.getByRole("list", { name: "No project" });
  // The project directory and activity load separately on a cold WebKit start.
  await expect(launch).toBeVisible({ timeout: 15_000 });
  await expect(launch.locator(".conversation-row")).toHaveCount(3);
  await kinds.getByRole("button", { name: "Tasks" }).click();
  await expect(launch.locator(".conversation-row")).toHaveCount(2);
  await expect(unassigned.locator(".conversation-row")).toHaveCount(2);
  await expect(rail.getByRole("list", { name: "Other project" })).toHaveCount(0);
  await kinds.getByRole("button", { name: "Chats" }).click();
  await expect(launch.locator(".conversation-row")).toHaveCount(1);
  const search = rail.locator('input[name="thread-search"]');
  await search.fill("missing-title");
  await expect(rail.locator(".conversation-group")).toHaveCount(0);
  await search.fill("");
  await expect(launch).toContainText("Route project-chat");
  await expect(unassigned).toContainText("Route chat");
  await expect(rail.locator(".thread-filter-chips")).toHaveCount(0);
  await expect(kinds.locator("[aria-pressed=true]")).toHaveText("Chats");
  await kinds.getByRole("button", { name: "Chats" }).press("Space");
  await expect(kinds.locator("[aria-pressed=true]")).toHaveText("All");
  await expect(rail.locator(".conversation-row")).toHaveCount(7);
});

for (const width of [1280, 390, 320]) {
  test(`activity project disclosure at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const name = "Route launch · 国际化项目与长标题测试 · International release planning";
    const projects = routeProjects.map(project => project.id === "launch" ? { ...project, name } : project);
    await serveRouteWork(page, projects, width === 390 ? "dark" : "light");
    await page.goto("/threads");
    const rail = page.locator("#thread-panel");
    const project = rail.locator(".conversation-folder-toggle").filter({ hasText: "Route launch" });
    const none = rail.locator(".conversation-folder-toggle").filter({ hasText: "No project" });
    await expect(project).toHaveAttribute("aria-expanded", "true");
    await expect(project.locator("[title]")).toHaveAttribute("title", name);
    await expect(none.locator("svg.inbox")).toHaveCount(1);
    const duration = await project.locator("svg").first().evaluate(el => getComputedStyle(el).transitionDuration);
    expect(parseFloat(duration)).toBeLessThanOrEqual(0.00001);
    if (width <= 820) expect((await project.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await project.press("Enter");
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await expect(rail.locator(".conversation-row")).toHaveCount(4);
    await expect(none).toHaveAttribute("aria-expanded", "true");
    await page.reload();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    const search = rail.locator('input[name="thread-search"]');
    await search.fill("Route project-chat");
    await expect(project).toHaveAttribute("aria-expanded", "true");
    await expect(rail.locator(".conversation-row")).toHaveCount(1);
    await search.fill("");
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await project.press("Space");
    await expect(rail.locator(".conversation-row")).toHaveCount(7);
    expect(await rail.locator(".conversation-list").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await rail.screenshot({ path: testInfo.outputPath("activity-projects.png") });
    const taskFilter = rail.locator(".thread-kind-filter").getByRole("button", { name: "Tasks" });
    await taskFilter.click();
    await expect(taskFilter).toHaveAttribute("aria-pressed", "true");
    await expect(rail.locator(".thread-filter-chips")).toHaveCount(0);
    if (width <= 820) expect((await taskFilter.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await rail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await rail.screenshot({ path: testInfo.outputPath("activity-filter.png") });
    await taskFilter.click();
    await project.click();
    await rail.locator('[name="thread-group-by"]').click();
    await page.getByRole("option", { name: "Status and time" }).click();
    await expect(rail.locator(".conversation-folder-toggle")).toHaveCount(0);
    await expect(rail.locator(".conversation-row")).toHaveCount(7);
  });
}

test("Project pins carry from Activity to Tasks and each folder loads independently", async ({ page }) => {
  await serveRouteWork(page);
  const tasks = routeProjects.flatMap(project => Array.from({ length: 12 }, (_, i) => ({
    ...routeTasks[0], id: project.id + i, title: project.name + " " + i, number: i + 1,
    status: "backlog", projectId: project.id, linkedSessionIds: [],
  })));
  await page.route("**/api/v1/tasks?*", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("scope") !== "issues") return route.fallback();
    const pages = JSON.parse(params.get("folders") ?? "{}");
    await route.fulfill({ json: {
      tasks: tasks.filter(task => task.number <= 10 * (pages[task.projectId] ?? 1)),
      groupTotals: { launch: 12, other: 12 }, issueCount: 24, tags: [],
    } });
  });
  await page.goto("/threads");
  await page.getByRole("button", { name: "Pin Route launch", exact: true }).click();
  await expect(page.locator(".conversation-folder-toggle").first()).toContainText("Route launch");
  await page.goto("/tasks");
  const groups = page.locator(".issues-group");
  await expect(groups.first()).toContainText("Route launch");
  await expect(groups.first().locator(".backlog-row")).toHaveCount(10);
  await groups.first().getByRole("button", { name: "More", exact: true }).click();
  await expect(groups.first().locator(".backlog-row")).toHaveCount(12);
  await expect(groups.last().locator(".backlog-row")).toHaveCount(10);
  await groups.first().locator("button[aria-expanded]").first().click();
  await expect(groups.first().locator(".backlog-row")).toHaveCount(0);
  await groups.first().getByRole("button", { name: "Unpin Route launch" }).click();
  await expect(groups.last().getByRole("button", { name: "Pin Route launch" })).toBeVisible();
});

test("Activity discovers a Project outside the head and pages just that folder", async ({ page, hasTouch }) => {
  await serveRouteWork(page);
  const rows = (id: string, count: number) => Array.from({ length: count }, (_, i) => ({
    ...routeThreads[0], id: id + i, projectId: id, title: id + " " + i,
    updatedAt: new Date(Date.UTC(2026, id === "launch" ? 10 : 9, 28 - i)).toISOString(),
  }));
  const head = rows("launch", 20);
  const older = rows("other", 21);
  const requests: unknown[] = [];
  await page.route("**/api/v1/threads?*", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("folders")) return route.fulfill({ json: { sessions: head, nextCursor: "older" } });
    const pages = JSON.parse(params.get("folders")!);
    requests.push(pages);
    await route.fulfill({ json: {
      sessions: [...head.slice(0, 10), ...older.slice(0, (pages.other ?? 1) * 10)],
      groupTotals: { launch: 20, other: 21 }, nextCursor: null,
    } });
  });
  await page.goto("/threads");
  const groups = page.locator(".conversation-group");
  const other = groups.filter({ hasText: "Other project" });
  await expect(other.locator(".conversation-row")).toHaveCount(10);
  const more = other.getByRole("button", { name: "More", exact: true });
  await more.scrollIntoViewIfNeeded();
  await expect(more).toBeInViewport({ ratio: 1 });
  if (hasTouch) await more.tap();
  else await more.click();
  await expect(other.locator(".conversation-row")).toHaveCount(20);
  await expect(groups.filter({ hasText: "Route launch" }).locator(".conversation-row")).toHaveCount(10);
  expect(requests).toEqual([{}, { other: 2 }]);
});

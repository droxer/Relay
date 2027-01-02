import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { measureCss } from "./cssBudget";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { HomeStatsResponse } from "../src/api-client/home";

/* Loading and rendering budgets, measured against the production export.

   Every assertion here is about work the user never sees: rows that re-render
   on identical polls, DOM for threads nobody scrolled to, and parsers shipped
   to a page that never renders markdown. None of it shows in a screenshot,
   which is why it needs a test rather than a review. */

const USER_ID = "perf-user";
const computer = { id: "perf-node", userId: USER_ID, online: true, stale: false, status: "ready", agents: { claude: "ready" }, activeRuns: [] };
const workPath = "/computers/node%3Aperf-node";
const T0 = Date.parse("2026-09-17T09:00:00Z");
const hoursAgo = (hours: number) => new Date(T0 - hours * 3_600_000).toISOString();
const USER = { id: USER_ID, userId: USER_ID, username: "perf", role: "user", theme: "light", language: "en" };

function session(id: string, index: number, turns = 0) {
  const events: unknown[] = [];
  const agentRuns: unknown[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = `${id}-run-${turn}`;
    agentRuns.push({ id: runId, agent: "claude", status: "completed", mode: "action", startedAt: hoursAgo(2), completedAt: hoursAgo(2) });
    if (turn > 0) events.push({ id: `${runId}-user`, type: "user.message", sessionId: id, timestamp: hoursAgo(2), text: `Follow-up ${turn}`, actorUserId: USER_ID });
    events.push({ id: `${runId}-start`, type: "agent.started", sessionId: id, timestamp: hoursAgo(2), runId, agent: "claude", mode: "action" });
    const text = `Turn ${turn} changed \`verify${turn}.ts\`.\n\n\`\`\`ts\nexport const turn${turn} = ${turn};\n\`\`\``;
    events.push({ id: `${runId}-out`, type: "agent.output", sessionId: id, timestamp: hoursAgo(2), runId, agent: "claude", stream: "stdout",
      text: `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n` });
    events.push({ id: `${runId}-done`, type: "agent.completed", sessionId: id, timestamp: hoursAgo(2), runId, agent: "claude", status: "completed" });
  }
  return {
    id, title: `Thread number ${index}`, taskGoal: `Thread number ${index}`, status: ["completed", "failed"][index % 2],
    ownerUserId: USER_ID, computerId: "node:perf-node", projectId: null, workspacePath: "/w", phase: "created", participants: ["human"],
    createdAt: hoursAgo(index + 10), updatedAt: hoursAgo(index + 1),
    events, agentRuns, artifacts: [], decisions: [], collaborationRounds: [],
    eventCount: events.length, runCount: agentRuns.length, artifactCount: 0,
  };
}

const THREADS = Array.from({ length: 400 }, (_, index) => session(`s-${index}`, index));
const LONG_THREAD = session("s-0", 0, 150);

const markdownSignatures = ["KaTeX parse error", "highlightAuto", "micromark"];
const appSignature = "Manage users, computers, and organization settings.";
const adminDashboardStylesSignature = ".adm-dash-kpis";
const threadComposerSignature = "composer-textarea-wrap";
const katexStylesSignature = "KaTeX_Main";
const projectWorkspaceSignature = "project-tasks-tab-count";
const emptyHomeStats: HomeStatsResponse = {
  period: "week", startDate: null, endDate: null, timeZone: "UTC",
  tasks: { completed: 0, created: 0, open: 0, inProgress: 0 },
  conversations: { total: 0, chats: 0, projectChats: 0, standaloneChats: 0, taskRuns: 0, automationRuns: 0 },
  runs: { total: 0, reported: 0, unreported: 0, runtimes: [] },
  tokens: {
    available: false, bucketSize: "day", fresh: 0, input: 0, output: 0,
    cacheWrite: 0, cacheRead: 0, cache: 0, total: 0, daily: [], unreportedRuns: [],
  },
};

function watchStartupAssets(page: Page) {
  const assets = new Map<string, Promise<string>>();
  page.on("response", response => {
    const { pathname } = new URL(response.url());
    if (/^\/_next\/static\/.*\.(js|css)$/.test(pathname)) {
      assets.set(pathname, response.text().catch(() => ""));
    }
  });
  return assets;
}

async function sampleTranscriptDrift(anchor: Locator, rowSelector: string, scrollToTop = false) {
  const frames = await anchor.evaluateHandle((element, { rowSelector, scrollToTop }) => {
    const scroller = element.closest(".transcript")!;
    const count = () => scroller.querySelectorAll(rowSelector).length;
    const offset = () => element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const initialCount = count();
    if (scrollToTop) scroller.scrollTop = 0;
    const before = offset();
    const drifts: number[] = [];
    const sample = () => {
      if (count() > initialCount) drifts.push(Math.abs(offset() - before));
      if (drifts.length < 30) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return drifts;
  }, { rowSelector, scrollToTop });
  return async () => {
    try {
      await expect.poll(async () => (await frames.jsonValue()).length).toBe(30);
      return Math.max(...await frames.jsonValue());
    } finally {
      await frames.dispose();
    }
  };
}

test("the shared Agent roster omits configuration and opens only the selected record", async ({ page }) => {
  const stamp = hoursAgo(1);
  const base = { supervisorUserId: USER_ID, executorKind: "codex", defaultRole: "reviewer", enabled: true,
    availability: "offline", placements: [], modelPolicy: {}, skillPolicy: {}, toolPolicy: {}, createdAt: stamp, updatedAt: stamp, version: 1 };
  const other = { ...base, id: "helper", displayName: "Build helper" };
  let chosen = { ...base, id: "reviewer", displayName: "Release reviewer", instructions: "Inspect the quokka fixture before merging." };
  const summaryReads: string[] = [];
  const setupReads: string[] = [];
  const matches: string[] = [];
  const records: string[] = [];
  const writes: unknown[] = [];
  await page.route("**/api/**", async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    let body: unknown = { user: USER, sessions: [], agents: [], teams: [], projects: [], nodes: [computer], homeTaskNeedsYou: 0 };
    if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    if (pathname.endsWith("/agents")) {
      if (searchParams.get("view") === "matches") {
        const query = searchParams.get("q") ?? "";
        matches.push(query);
        body = { agentIds: chosen.instructions.includes(query) ? [chosen.id] : [] };
      } else if (searchParams.get("view") === "setup") {
        setupReads.push(pathname);
        body = { view: "setup", defaultAgentOffers: [], onboardingAgents: [] };
      } else {
        summaryReads.push(searchParams.get("view") ?? "");
        const { instructions: _, ...summary } = chosen;
        body = { view: "summary", searchesInstructions: true, defaultAgentOffers: [], agents: [other, summary] };
      }
    } else if (pathname.endsWith(`/agents/${chosen.id}`)) {
      if (route.request().method() === "PATCH") {
        const change = route.request().postDataJSON();
        writes.push(change);
        chosen = { ...chosen, ...change, version: chosen.version + 1 };
      } else records.push(chosen.id);
      body = { agent: chosen };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });

  await page.goto("/settings/language");
  await expect.poll(() => setupReads).toEqual(["/api/v1/agents"]);
  expect(summaryReads).toEqual([]);
  expect(records).toEqual([]);
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  const roster = page.locator(".agents-roster-list");
  await expect(roster.getByRole("button", { name: /Build helper/ })).toBeVisible();
  expect(summaryReads).toEqual(["summary"]);
  await page.getByRole("searchbox", { name: "Search agents" }).fill("quokka fixture");
  await expect(roster.getByRole("button", { name: /Release reviewer/ })).toBeVisible();
  await expect(roster.getByRole("button", { name: /Build helper/ })).toHaveCount(0);
  expect(matches).toEqual(["quokka fixture"]);
  expect(records).toEqual([]);

  await roster.getByRole("button", { name: /Release reviewer/ }).click();
  const detail = page.locator("#agent-detail-panel");
  await expect(detail.getByText(chosen.instructions, { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Edit profile", exact: true }).click();
  await expect(detail.locator('textarea[name="agent-personality"]')).toHaveValue(chosen.instructions);
  await detail.locator('input[name="agent-profile-name"]').fill("Release auditor");
  await detail.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(detail.getByRole("heading", { name: "Release auditor", exact: true })).toBeVisible();
  expect(writes).toEqual([{ displayName: "Release auditor" }]);
  expect(records).toEqual([chosen.id]);
});

test("the admin roster only loads one user page and its Computer labels", async ({ page }) => {
  const admin = { ...USER, role: "admin" };
  const users = Array.from({ length: 29 }, (_, index) => ({
    id: `user-${index}`, displayName: `Roster member ${index}`, handle: `member-${index}`,
  }));
  const target = users[28];
  const node = { ...computer, userId: target.id, displayName: "Workshop workstation" };
  const requests: string[][] = [];
  const workspaceDirectories: string[] = [];
  let fleetReads = 0;
  await page.route("**/api/**", async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    let body: unknown = {
      agents: [], teams: [], tasks: [], nodes: [], projects: [], sessions: [],
      homeTaskNeedsYou: 0, settings: {},
    };
    if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: admin };
    if (pathname === "/api/v1/agents" && searchParams.get("view") === "setup") {
      body = { view: "setup", onboardingAgents: [], defaultAgentOffers: [] };
    } else if (/^\/api\/v1\/(agents|teams|projects)$/.test(pathname)) {
      workspaceDirectories.push(pathname);
    }
    if (pathname.endsWith("/admin/daemon-nodes")) fleetReads += 1;
    if (pathname.endsWith("/admin/users")) {
      requests.push(["view", "page", "q"].map(key => searchParams.get(key) ?? ""));
      const query = searchParams.get("q");
      const pageNumber = Number(searchParams.get("page") ?? 1);
      const matches = query ? [target] : users;
      const visible = matches.slice((pageNumber - 1) * 25, pageNumber * 25);
      body = {
        users: visible,
        nodes: visible.includes(target) ? [node] : [],
        page: { page: pageNumber, total: matches.length },
        counts: { all: 29, running: 0, ready: 1, failed: 0, idle: 0, unassigned: 28 },
        displayOrder: visible.map(user => user.id), userCount: 29,
      };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/admin/users");
  await expect(page.locator(".adm-emp-card")).toHaveCount(25);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.locator(".adm-emp-card")).toHaveCount(4);
  const result = page.waitForResponse(response => new URL(response.url()).searchParams.get("q") === node.displayName);
  await page.locator('input[name="admin-users-search"]').fill(node.displayName);
  await result;
  await expect(page.locator(".adm-emp-card")).toHaveCount(1);
  await expect(page.getByText(node.displayName, { exact: true })).toBeVisible();
  expect(requests).toEqual([["web", "1", ""], ["web", "2", ""], ["web", "1", node.displayName]]);
  expect(fleetReads).toBe(0);
  expect(workspaceDirectories).toEqual([]);
});

test("Agent Activity polls the head and loads older Threads only on request", async ({ page }) => {
  await page.clock.install();
  const agent = {
    id: "perf-agent", supervisorUserId: USER_ID, executorKind: "codex", defaultRole: "reviewer", enabled: true,
    displayName: "Activity reviewer", availability: "offline", placements: [], modelPolicy: {}, skillPolicy: {},
    toolPolicy: {}, createdAt: hoursAgo(4), updatedAt: hoursAgo(1), version: 1,
  };
  const first = THREADS[0];
  const older = THREADS[20];
  const requests: { limit: string | null; cursor: string | null; validator: string | null }[] = [];
  const etag = 'W/"workspace-activity"';
  await page.route("**/api/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith("/workspace/brief")) {
      const cursor = searchParams.get("threadCursor");
      const validator = searchParams.get("relayRevision");
      requests.push({ limit: searchParams.get("threadLimit"), cursor, validator });
      if (validator === etag) return route.fulfill({ status: 304, headers: { etag } });
      if (cursor) return route.fulfill({ json: { sessions: [older], nextThreadCursor: null } });
      return route.fulfill({ headers: { etag }, json: {
        sessions: [first], activeRuns: [], tasks: [], nextThreadCursor: "older-threads",
      } });
    }
    const json = pathname.endsWith("/auth/me") ? { authenticated: true, user: USER }
      : pathname.endsWith(`/agents/${agent.id}`) ? { agent }
      : { user: USER, sessions: [], agents: [agent], teams: [], projects: [], nodes: [computer], homeTaskNeedsYou: 0 };
    await route.fulfill({ json });
  });

  await page.goto(`/agents/${agent.id}?tab=activities`);
  const detail = page.locator("#agent-detail-panel");
  await expect(detail.getByRole("button", { name: first.title })).toBeVisible();
  await expect(detail.getByRole("button", { name: older.title })).toHaveCount(0);
  expect(requests).toEqual([{ limit: "20", cursor: null, validator: null }]);

  await detail.getByRole("button", { name: "Load older activity" }).click();
  await expect(detail.getByRole("button", { name: older.title })).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 250));
  await page.clock.runFor(16_000);
  await expect.poll(() => requests).toEqual([
    { limit: "20", cursor: null, validator: null },
    { limit: "20", cursor: "older-threads", validator: null },
    { limit: "20", cursor: null, validator: etag },
  ]);
  await expect(detail.getByRole("button", { name: older.title })).toBeVisible();
});

// Four cold runs measured 730/695 kB JS, 58/55 kB CSS and 18–22 commits.
// Bound cumulative growth independently of runner speed.
for (const [path, panel, jsLimit, cssLimit] of [
  ["/tasks", ".tasks-workspace", 770_000, 61_000],
  ["/automations", ".routine-page", 735_000, 58_000],
] as const) {
  test(`${path} opens without downloading the editor or record view`, async ({ page }) => {
    await page.addInitScript(installCommitCounter);
    await mockApi(page);
    const assets = watchStartupAssets(page);
    await page.goto(path);
    await expect(page.locator(panel).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    const commits = await page.evaluate(() => (window as unknown as { __commits: { commits: number } }).__commits.commits);
    test.info().annotations.push({ type: "startup-commits", description: String(commits) });
    expect(commits).toBeGreaterThan(0);
    expect(commits, path + " startup commits").toBeLessThanOrEqual(30);
    for (const extension of [".js", ".css"]) {
      const files = [...assets].filter(([name]) => name.endsWith(extension));
      expect(files.length).toBeGreaterThan(0);
      let bytes = 0;
      for (const [name, body] of files) {
        const text = await body;
        expect(text, name).not.toBe("");
        if (extension === ".js") {
          for (const marker of ["task-board-drawer-form", "task-record-panel"]) {
            expect(text.includes(marker), `${name} contains ${marker}`).toBe(false);
          }
        }
        bytes += brotliCompressSync(text, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }).byteLength;
      }
      expect(bytes, path + " startup Brotli bytes " + extension).toBeLessThanOrEqual(extension === ".js" ? jsLimit : cssLimit);
      test.info().annotations.push({ type: `startup${extension}-brotli-bytes`, description: String(bytes) });
    }
  });
}

test("global Issues requests one filtered window at a time", async ({ page }) => {
  const requests: { layout: string | null; page: string | null; query: string | null; lanes: string | null }[] = [];
  const tasks = Array.from({ length: 54 }, (_, index) => ({
    id: `issue-${index + 1}`, number: index + 1, title: `Queue item ${index + 1}`,
    status: "backlog", priority: "normal", description: "", isRoutine: false, linkedSessionIds: [],
    createdAt: hoursAgo(1), updatedAt: hoursAgo(1), ownerUserId: USER_ID,
  }));
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    let body: unknown = {
      agents: [], teams: [], tasks: [], nodes: [computer], projects: [],
      sessions: [], homeTaskNeedsYou: 0, user: USER,
    };
    if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    if (pathname.endsWith("/tasks")) {
      const layout = searchParams.get("layout");
      const requestedPage = searchParams.get("page");
      const query = searchParams.get("q");
      const lanes = searchParams.get("lanes");
      requests.push({ layout, page: requestedPage, query, lanes });
      const actualPage = Number(requestedPage ?? 1);
      const matches = query ? tasks.filter((task) => task.title.includes(query)) : tasks;
      const lanePage = Number(lanes?.split(":")[1] ?? 1);
      body = {
        ...(layout === "board" ? {
          tasks: matches.slice((lanePage - 1) * 10, lanePage * 10),
          lanes: Object.fromEntries(["backlog", "assigned", "queued", "running", "review", "done", "cancelled"]
            .map(lane => [lane, lane === "backlog" ? { page: lanePage, total: matches.length } : { page: 1, total: 0 }])),
        } : {
          tasks: matches.slice((actualPage - 1) * 50, actualPage * 50),
          page: { page: actualPage, total: matches.length },
        }),
        issueCount: tasks.length,
        counts: { needs_me: 0, untriaged: matches.length, blocked: 0, running: 0, overdue: 0, open: matches.length, done: 0, cancelled: 0 },
        groupTotals: { none: matches.length }, tags: [],
      };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });

  await page.goto("/issues");
  await expect(page.getByText("Queue item 1", { exact: true })).toBeVisible();
  await expect(page.getByText("Queue item 54", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Queue item 54", { exact: true })).toBeVisible();
  const results = page.waitForResponse(response => new URL(response.url()).searchParams.get("q") === "Queue item 2");
  await page.locator('input[name="backlog-query"]').fill("Queue item 2");
  await results;
  await expect(page.getByText("Queue item 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.getByRole("button", { name: "Next page" })).toBeVisible();
  await expect(page.getByText("Queue item 29", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Queue item 29", { exact: true })).toBeVisible();
  expect(requests).toEqual([
    { layout: "list", page: null, query: null, lanes: null },
    { layout: "list", page: "2", query: null, lanes: null },
    { layout: "list", page: null, query: "Queue item 2", lanes: null },
    { layout: "board", page: null, query: "Queue item 2", lanes: null },
    { layout: "board", page: null, query: "Queue item 2", lanes: "backlog:2" },
  ]);
});

for (const isProject of [true, false]) {
  test(`${isProject ? "Project" : "Computer"} Tasks only requests its visible window and the exact record`, async ({ page }) => {
    const project = { id: "perf-project", name: "Sample project", computerId: "node:perf-node", ownerUserId: USER_ID, enabled: true, members: [],
      workspaceLayout: "project", version: 1, createdAt: hoursAgo(2), updatedAt: hoursAgo(1) };
    const params = isProject ? { projectId: project.id } : { computerId: "node:perf-node" };
    const tasks = Array.from({ length: 28 }, (_, index) => ({
      id: `workspace-task-${index + 1}`, title: `Workspace work ${index + 1}`, ...params,
      ownerUserId: USER_ID, status: "backlog", priority: "normal", isRoutine: false, linkedSessionIds: [],
      description: "", createdAt: hoursAgo(2), updatedAt: hoursAgo(1),
    }));
    const target = tasks.at(-1)!;
    const reads: string[][] = [];
    const details: string[] = [];
    const choices: string[][] = [];
    await page.route("**/api/**", async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      let body: unknown = { agents: [], teams: [], tasks: [], nodes: [computer], projects: [project], sessions: [], runs: [], events: [], homeTaskNeedsYou: 0 };
      if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
      if (pathname.endsWith("/tasks") && searchParams.get("view") === "prerequisite-choices") {
        choices.push(["taskId", "q", "page"].map(key => searchParams.get(key) ?? ""));
        const candidates = searchParams.has("q") ? [tasks[26]] : tasks.slice(0, 25);
        body = { tasks: candidates, page: { page: 1, total: searchParams.has("q") ? 1 : 27 } };
      } else if (pathname.endsWith("/tasks")) {
        reads.push(["scope", "layout", "projectId", "computerId", "page", "q"].map(key => searchParams.get(key) ?? ""));
        const items = searchParams.has("q") ? [target] : tasks;
        const position = Number(searchParams.get("page") ?? 1);
        body = { tasks: items.slice((position - 1) * 25, position * 25), issueCount: tasks.length,
          page: { page: position, total: items.length }, tags: [] };
      } else if (pathname.endsWith(`/tasks/${target.id}`)) {
        details.push(searchParams.get("view") ?? "");
        body = { ...target, description: "Full description loaded for this task only" };
      }
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(isProject ? `/projects/${project.id}?tab=tasks` : `${workPath}/tasks`);
    const rows = page.locator(".backlog-rows");
    await expect(rows.getByRole("link", { name: "Workspace work 1", exact: true })).toBeVisible();
    const record = rows.getByRole("link", { name: target.title, exact: true });
    await expect(record).toHaveCount(0);
    await rows.getByRole("button", { name: "Next page" }).click();
    await expect(record).toBeVisible();
    await page.locator('input[name="backlog-query"]').fill("needle in the description");
    await expect(rows.getByRole("link", { name: /Workspace work/ })).toHaveCount(1);
    await record.click();
    await expect(page.getByRole("region", { name: "Task timeline" })).toBeVisible();
    await page.getByRole("tab", { name: "Definition", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Full description loaded for this task only");
    const scope = isProject ? [project.id, ""] : ["", "node:perf-node"];
    expect(reads).toEqual([
      ["board", "list", ...scope, "", ""],
      ["board", "list", ...scope, "2", ""],
      ["board", "list", ...scope, "", "needle in the description"],
    ]);
    expect(details).toEqual(["record"]);
    expect(choices).toEqual([]);
    if (isProject) {
      await page.getByRole("button", { name: "Add prerequisite", exact: true }).click();
      await expect(page.getByRole("button", { name: /Workspace work 1$/ })).toBeVisible();
      await page.getByRole("searchbox", { name: "Search tasks" }).fill("Workspace work 27");
      await expect(page.getByRole("button", { name: /Workspace work 27$/ })).toBeVisible();
      expect(choices).toEqual([[target.id, "", ""], [target.id, "Workspace work 27", ""]]);
    }
  });
}

for (const scope of ["global", "project", "computer"] as const) {
  test(`${scope} Automations pages definitions without loading occurrences`, async ({ page }) => {
    const project = { id: "perf-project", name: "Sample project", computerId: "node:perf-node", ownerUserId: USER_ID, enabled: true,
      members: [], workspaceLayout: "project", version: 1, createdAt: hoursAgo(2), updatedAt: hoursAgo(1) };
    const placement = scope === "project" ? { projectId: project.id } : scope === "computer" ? { computerId: "node:perf-node" } : {};
    const tasks = Array.from({ length: 29 }, (_, index) => ({
      id: `definition-${index + 1}`, title: `Automation work ${index + 1}`, ...placement,
      description: "", ownerUserId: USER_ID, status: "backlog", priority: "normal", isRoutine: true,
      routineState: "paused", routineTriggers: [], linkedSessionIds: [], eventCount: 2, createdAt: hoursAgo(2), updatedAt: hoursAgo(1),
    }));
    const target = tasks.at(-1)!;
    const runId = "historical-run";
    const reads: string[][] = [];
    const details: string[] = [];
    await page.route("**/api/**", async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      let body: unknown = { agents: [], teams: [], tasks: [], nodes: [computer], projects: [project], sessions: [], runs: [], events: [], homeTaskNeedsYou: 0 };
      if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
      if (pathname.endsWith("/tasks")) {
        reads.push(["scope", "layout", "projectId", "computerId", "page", "q"].map(key => searchParams.get(key) ?? ""));
        const items = searchParams.has("q") ? [target] : tasks;
        const position = Number(searchParams.get("page") ?? 1);
        body = { tasks: items.slice((position - 1) * 25, position * 25), automationCount: tasks.length,
          page: { page: position, total: items.length }, tags: [],
          counts: { running: 0, scheduled: 0, due: 0, listening: 0, on_demand: 0, paused: items.length },
          states: {}, hasLiveRuns: false };
      } else if (pathname.endsWith(`/tasks/${runId}`)) {
        details.push(runId);
        body = { ...target, id: runId, title: "Old occurrence", description: "Archived run instructions", isRoutine: false, status: "done",
          sourceRoutineId: target.id, routineParent: { id: target.id, title: target.title }, scheduledFor: "2026-09-17T00:00:00Z" };
      } else if (pathname.endsWith(`/tasks/${target.id}`)) {
        details.push(target.id);
        body = { ...target, description: "Full automation instructions" };
      }
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    });
    const projectUrl = `/projects/${project.id}?tab=automations`;
    const listUrl = scope === "project" ? projectUrl : scope === "computer" ? `${workPath}/automations` : "/automations";
    await page.goto(listUrl);
    const rows = page.locator(".backlog-rows");
    await expect(rows.getByRole("link", { name: "Automation work 1", exact: true })).toBeVisible();
    const record = rows.getByRole("link", { name: target.title, exact: true });
    await expect(record).toHaveCount(0);
    await page.getByRole("button", { name: "Next page" }).click();
    await expect(record).toBeVisible();
    await page.locator('input[name="routine-query"]').fill("needle in instructions");
    await expect(rows.getByRole("link", { name: /Automation work/ })).toHaveCount(1);
    if (scope === "computer") {
      await rows.getByRole("button", { name: "Assign agent or team", exact: true }).click();
      await expect(page.locator('textarea[name="routine-description"]')).toHaveValue("Full automation instructions");
      await page.getByRole("button", { name: "Close drawer", exact: true }).click();
    }
    await record.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect.poll(() => details).toEqual([target.id]);
    const expectedScope = scope === "project" ? [project.id, ""] : scope === "computer" ? ["", "node:perf-node"] : ["", ""];
    expect(reads).toEqual([
      ["automations", "list", ...expectedScope, "", ""],
      ["automations", "list", ...expectedScope, "2", ""],
      ["automations", "list", ...expectedScope, "", "needle in instructions"],
    ]);

    reads.length = 0;
    details.length = 0;
    const runUrl = scope === "project" ? `${projectUrl}&automation=${target.id}&run=${runId}` : `${listUrl}/${target.id}/runs/${runId}`;
    await page.goto(runUrl);
    await expect(page.getByRole("region", { name: "Task timeline" })).toBeVisible();
    await expect(page.getByRole("dialog").getByRole("link", { name: target.title, exact: true })).toBeVisible();
    await expect(rows.getByRole("link", { name: "Automation work 1", exact: true })).toBeVisible();
    expect(reads).toEqual([["automations", "list", ...expectedScope, "", ""]]);
    expect(details).toEqual([runId]);
  });
}

// At 320px the permissions control wraps across desktop font configurations.
for (const width of [390, 320]) {
test(`a mobile deep link keeps the composer docked while summary and detail arrive (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const thread = session("mobile-load", 0, 3);
  let releaseList!: () => void;
  let releaseDetail!: () => void;
  const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
  const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (path.endsWith(`/threads/${thread.id}`)) {
      await detailGate;
      body = thread;
    } else if (path.endsWith("/threads")) {
      await listGate;
      body = { sessions: [{ ...thread, events: [], agentRuns: [] }] };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  try {
    await page.goto(`${workPath}/threads/${thread.id}`);
    const composer = page.locator("form.composer");
    const permissions = composer.getByRole("combobox", { name: "Tool permissions" });
    await expect(composer).toBeVisible();
    const top = await composer.evaluate((element) => element.getBoundingClientRect().top);
    await expect(page.locator(".chat-panel--landing")).toHaveCount(0);
    const discussion = composer.getByRole("checkbox", { name: "Group discussion" });
    await expect(discussion).toBeHidden();
    await expect(permissions).toBeHidden();
    const loading = page.getByRole("log").getByRole("status").filter({ hasText: "Loading conversation…" });
    await expect(loading).toBeVisible();
    releaseList();
    await expect(page.locator(".mobile-topbar")).toContainText(thread.title);
    await expect(permissions).toContainText("Default permissions");
    await expect(discussion).toHaveCount(0);
    await expect(composer.locator("textarea[name=message]")).toBeVisible();
    // A summary has a goal but no turns. Painting it now would insert a
    // temporary opening message that the full transcript then displaces.
    await expect(page.locator(".transcript .msg")).toHaveCount(0);
    await expect(loading).toBeVisible();
    expect(await composer.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(top, 0);
    releaseDetail();
    await expect(page.locator(".agent-code").last()).toContainText("turn2");
    await expect(loading).toHaveCount(0);
    expect(await composer.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  } finally {
    releaseList();
    releaseDetail();
  }
});
}

for (const width of [1280, 390]) {
  test(`OpenCode text streams into one Markdown block before completion (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.addInitScript(() => {
      class Source {
        static CLOSED = 2;
        readyState = 1;
        onmessage?: (event: { data: string }) => void;
        onopen?: () => void;
        constructor() {
          Object.assign(window, { __openCodeSource: this });
          queueMicrotask(() => this.onopen?.());
        }
        addEventListener() {}
        close() {}
      }
      Object.assign(window, { EventSource: Source });
    });
    const thread = { ...session("opencode", 0), status: "running", phase: "running" };
    const base = { sessionId: thread.id, runId: "run-opencode", agent: "opencode", timestamp: hoursAgo(0) };
    thread.events.push({ ...base, id: "start", type: "agent.started" });
    thread.agentRuns.push({ id: base.runId, agent: "opencode", status: "running", startedAt: base.timestamp, artifactIds: [] });
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = path.endsWith("/auth/me") ? { authenticated: true, user: USER }
        : path.endsWith("/threads/opencode") ? thread
          : { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [], skills: [] };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto("/threads/opencode");
    const activity = page.locator(".agent-stream-activity");
    await expect(activity).toBeVisible();
    // The flex parent blockifies the activity's inline-flex outer display.
    await expect(activity).toHaveCSS("display", "flex");
    await expect(activity).toHaveCSS("align-items", "center");
    await expect(page.locator(".agent-stream")).toHaveCSS("flex-direction", "column");
    await expect(page.locator(".composer-working-text")).toHaveCount(0);
    await expect(page.locator(".composer-textarea")).not.toHaveAttribute("placeholder", /Claude/);
    const emit = async (event: unknown) => page.evaluate((value) => {
      const source = (window as unknown as { __openCodeSource: { onmessage: (event: { data: string }) => void } }).__openCodeSource;
      source.onmessage({ data: JSON.stringify(value) });
    }, event);
    let index = 0;
    const chunk = async (text: string) => emit({
      ...base, id: `output-${++index}`, type: "agent.output", stream: "stdout",
      text: `${JSON.stringify({ type: "text", delta: true, part: { type: "text", text } })}\n`,
    });
    await chunk("Reviewing");
    await expect(page.locator(".agent-stream .agent-prose")).toHaveText("Reviewing");
    await chunk(" the ");
    await chunk("**streaming** output.\n\n```ts\n");
    await chunk("  const ready = true;\n```");
    const prose = page.locator(".agent-stream .agent-prose");
    await expect(prose).toHaveCount(1);
    await expect(prose.locator("strong")).toHaveText("streaming");
    await expect(prose.locator("code")).toContainText("const ready = true;");
    await expect(page.locator(".agent-text.is-live")).toHaveCount(1);
    expect(await page.locator("body").evaluate((el) => el.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `/tmp/relay-opencode-stream-${width}.png` });

    const transcript = page.locator(".transcript");
    const distanceToBottom = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(distanceToBottom, { message: "short transcript follows the bottom before output grows" }).toBeLessThanOrEqual(24);
    const longOutput = Array.from({ length: 40 }, (_, line) => `\n\nLive output paragraph ${line + 1}.`).join("");
    await chunk(longOutput);
    await expect(prose.getByText("Live output paragraph 40.", { exact: true })).toBeAttached();
    await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(600);
    await expect.poll(distanceToBottom).toBeLessThanOrEqual(24);

    await transcript.evaluate(el => { el.scrollTop = 0; });
    const readingAnchor = prose.locator("p").first();
    await expect(readingAnchor).toBeInViewport();
    await expect(page.locator(".composer-working-text")).toHaveText("Working…");
    const readingDrift = await sampleTranscriptDrift(readingAnchor, ".agent-prose p");
    await chunk("\n\nOutput while reading.");
    await expect(prose.getByText("Output while reading.", { exact: true })).toBeAttached();
    expect(await readingDrift(), "live output leaves the reading position alone").toBeLessThanOrEqual(2);

    await transcript.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect.poll(distanceToBottom).toBeLessThanOrEqual(24);
    await expect(page.locator(".composer-working-text")).toHaveCount(0);
    await chunk("\n\n" + "Continued output after returning to the bottom. ".repeat(80));
    await expect(prose.getByText(/Continued output after returning to the bottom/)).toBeInViewport();
    await expect.poll(distanceToBottom).toBeLessThanOrEqual(24);

    const status = page.locator(".agent-text [role=status]");
    await expect(status).toContainText("Continued output");
    await chunk("Final update.");
    await emit({ ...base, id: "complete", type: "agent.completed", status: "completed", exitCode: 0 });
    await expect(page.locator(".agent-text.is-live")).toHaveCount(0);
    await expect(status).toHaveText("Final update.");
    await expect(prose.locator("p").first()).toHaveText("Reviewing the streaming output.");
    await expect(prose.locator("code")).toContainText("const ready = true;");
  });
}

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: THREADS, agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [], skills: [] };
    if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (/\/threads\/s-\d+$/.test(pathname)) body = pathname.endsWith("/s-0") ? LONG_THREAD : THREADS.find((t) => pathname.endsWith(`/${t.id}`));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

/* Production React reports every commit to a DevTools hook when one exists.
   A host element whose props object was replaced in a commit belongs to a
   component that rendered — which is how a row re-render is counted without
   a profiling build. A memoized component that bails out does not clone its
   children: the committed fiber keeps the very child its alternate has, and
   those children's alternates still hold props from an older render. So a
   subtree whose child pointer did not move was not touched by this commit
   and is skipped, as React DevTools does; otherwise a row that re-rendered
   once for a real reason reads as rendering again on every later commit. */
function installCommitCounter() {
  const counter = { commits: 0, rowRenders: 0 };
  (window as unknown as { __commits: typeof counter }).__commits = counter;
  let rendererId = 0;
  (window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    checkDCE() {},
    inject() { return ++rendererId; },
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      counter.commits++;
      const walk = (start: Fiber | null) => {
        for (let fiber = start; fiber; fiber = fiber.sibling) {
          const previous = fiber.alternate;
          if (typeof fiber.type === "string" && previous && fiber.memoizedProps !== previous.memoizedProps
            && /\bconversation-name\b/.test(String(fiber.memoizedProps?.className ?? ""))) counter.rowRenders++;
          if (previous && previous.child === fiber.child) continue;
          walk(fiber.child);
        }
      };
      walk(root.current.child);
    },
  };
  type Fiber = { type: unknown; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null; memoizedProps: { className?: unknown } | null };
}

test("identical polls do not re-render the app or the thread rail", async ({ page }) => {
  await page.addInitScript(installCommitCounter);
  await mockApi(page);
  let revalidations = 0;
  let taskListReads = 0;
  await page.route("**/api/v1/tasks?*", async route => {
    taskListReads++;
    await route.fulfill({ json: { tasks: [] } });
  });
  const etag = 'W/"thread-list"';
  await page.route("**/api/v1/threads?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("relayRevision") === etag) {
      revalidations++;
      await route.fulfill({ status: 304, headers: { ETag: etag } });
      return;
    }
    await route.fulfill({ json: {
      sessions: THREADS.map((session, index) => ({
        ...session, ...(index === 0 ? { status: "running" } : {}), taskActivity: {
          origin: index === 0 ? { kind: "backlog", taskId: "linked-task", ref: "#41", title: "Linked issue", status: "waiting_for_human" } : null,
          awaitsHuman: index === 0,
        },
      })),
      homeTaskNeedsYou: 2,
    }, headers: { ETag: etag } });
  });
  await page.goto(`${workPath}/threads`);
  await expect(page.locator(".conversation-name").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Home, 2 items need attention" })).toBeVisible();
  await expect(page.getByText("#41", { exact: true })).toBeVisible();
  // Let startup settle, then watch ten seconds of active Thread polls.
  // A 304 should retain the Home count without scheduling metadata updates.
  await page.waitForTimeout(4_000);
  await page.evaluate(() => Object.assign((window as unknown as { __commits: object }).__commits, { commits: 0, rowRenders: 0 }));
  await page.waitForTimeout(10_000);
  const { commits, rowRenders } = await page.evaluate(() => (window as unknown as { __commits: { commits: number; rowRenders: number } }).__commits);
  expect({ commits, rowRenders }, "thread rows re-rendered on unchanged data").toMatchObject({ rowRenders: 0 });
  expect(revalidations).toBeGreaterThan(0);
  await expect(page.getByRole("link", { name: "Home, 2 items need attention" })).toBeVisible();
  expect(taskListReads).toBe(0);
  // Before: ~18 app-wide commits in 10s, one per fetch start and end.
  expect(commits, "app-wide commits while idle").toBeLessThanOrEqual(2);
  await page.locator(".thread-kind-filter").getByRole("button", { name: "Tasks" }).click();
  await expect(page.locator(".conversation-name")).toHaveCount(1);
  await expect(page.getByText("#41", { exact: true })).toBeVisible();
  expect(taskListReads).toBe(0);
  await page.getByRole("link", { name: "Home, 2 items need attention" }).click();
  await expect.poll(() => taskListReads).toBe(1);
});

test("the thread rail mounts ten recent rows and grows on request", async ({ page }) => {
  await mockApi(page);
  await page.goto(`${workPath}/threads`);
  const rows = page.locator(".thread-panel .conversation-name");
  await expect(rows.first()).toBeVisible();
  await expect(rows).toHaveCount(10);
  await page.locator(".thread-panel").getByRole("button", { name: "More", exact: true }).click();
  await expect(rows).toHaveCount(20);
});

test("a selected thread deep in the rail is mounted and can load the remaining threads", async ({ page }) => {
  await mockApi(page);
  await page.goto("/threads/s-350");
  await expect(page.locator('.thread-panel .conversation-row [aria-current="page"]')).toContainText("Thread number 350");
  await expect(page.locator(".thread-panel .conversation-name")).toHaveCount(11);
  await page.locator('[name="thread-group-by"]').click();
  await page.getByRole("option", { name: "Status and time" }).click();
  await page.locator(".thread-panel .conversation-list").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.locator(".thread-panel .conversation-name")).toHaveCount(THREADS.length);
});

test("a long transcript mounts its newest turns and reveals older ones on scroll", async ({ page }) => {
  await mockApi(page);
  await page.goto("/threads/s-0");
  const turns = page.locator(".transcript-turn");
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
  const initial = await turns.count();
  expect(initial, "turns mounted for a 150-turn thread").toBeLessThanOrEqual(60);

  await expect.poll(() => page.locator(".transcript").evaluate(element => element.scrollTop)).toBeGreaterThan(600);
  const readingDrift = await sampleTranscriptDrift(turns.locator("> :first-child").first(), ".transcript-turn", true);
  await expect.poll(() => turns.count()).toBeGreaterThan(initial);
  expect(await readingDrift(), "revealing the local page holds the reading position").toBeLessThanOrEqual(2);
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect(turns, "latest remounts only the recent window").toHaveCount(initial);
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
});

test("scrolling up through turns not yet laid out keeps every step where the reader put it", async ({ page }) => {
  // A turn that was never laid out holds a placeholder height until it nears
  // the viewport. WebKit swaps it for the real one in the frame it paints, so
  // each swap above the reader moved the page — on a phone, every flick. A
  // reader holding still never sees it, which is why this steps upward.
  test.setTimeout(90_000);
  await mockApi(page);
  await page.goto("/threads/s-0");
  const transcript = page.locator(".transcript");
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
  await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeGreaterThan(600);
  const { steps, worst, remaining } = await transcript.evaluate(async (scroller) => {
    // Read after the frame renders: a read inside requestAnimationFrame forces
    // layout ahead of the corrections that run before paint.
    const painted = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const errors: number[] = [];
    let steps = 0;
    // Finished-step followups change the transcript height. Reach the top
    // instead of assuming a fixed number of flicks; the test timeout bounds it.
    for (; scroller.scrollTop > 0; steps++) {
      const top = scroller.getBoundingClientRect().top;
      const reference = [...scroller.querySelectorAll(".msg")].find(turn => turn.getBoundingClientRect().top >= top);
      if (!reference) break;
      const before = reference.getBoundingClientRect().top;
      const step = Math.min(180, scroller.scrollTop);
      scroller.scrollTop -= step;
      for (let frame = 0; frame < 3; frame++) {
        await painted();
        errors.push(Math.abs(reference.getBoundingClientRect().top - before - step));
      }
    }
    return { steps, worst: Math.max(...errors), remaining: scroller.scrollTop };
  });
  expect(remaining, "the reader reached the top").toBe(0);
  expect(steps, "steps taken to reach the first turn").toBeGreaterThan(20);
  expect(worst, "largest unrequested move of the reading position").toBeLessThanOrEqual(2);
  await expect(page.locator(".agent-code").first()).toContainText("turn0");
});

async function openPagedHistory(page: Page, waitForHistory?: Promise<void>) {
  // Keep the button in view. Scrolling up to click it also prefetches history
  // and can consume the first failure before the click reaches the button.
  await page.setViewportSize({ width: 1280, height: 1000 });
  const thread = session("paged-history", 0, 2);
  const eventStart = 3;
  let historyReads = 0;
  let queueReads = 0;
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let body: unknown = { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (path.endsWith("/threads/paged-history/queue")) {
      queueReads++;
      body = { messages: [], paused: false };
    } else if (path.endsWith("/threads/paged-history")) {
      expect(url.searchParams.get("view")).toBe("transcript");
      if (url.searchParams.get("before")) {
        historyReads++;
        expect(url.searchParams.get("before")).toBe(String(eventStart));
        if (!waitForHistory && historyReads === 1) {
          await route.fulfill({ status: 503, json: { detail: "Try again" } });
          return;
        }
        await waitForHistory;
        body = { eventStart: 0, eventCount: eventStart, events: thread.events.slice(0, eventStart) };
      } else {
        body = {
          ...thread, eventStart, eventOffset: eventStart, eventsRevision: "a".repeat(64),
          events: thread.events.slice(eventStart), messageQueue: { messages: [], paused: false },
        };
      }
    }
    await route.fulfill({ json: body });
  });
  await page.goto("/threads/paged-history");
  const output = page.locator(".agent-code");
  await expect(output).toHaveCount(1);
  await expect(output.first()).toContainText("turn1");
  const older = page.getByRole("button", { name: "Load earlier messages" });
  await expect(older).toBeInViewport({ ratio: 1 });
  expect({ historyReads, queueReads }).toEqual({ historyReads: 0, queueReads: 0 });
  return { older, output, historyReads: () => historyReads };
}

test("a cold conversation opens on its latest window and requests older messages on demand", async ({ page }) => {
  const { older, output, historyReads } = await openPagedHistory(page);
  await older.click();
  await expect(page.locator(".transcript-history [role=alert]")).toBeVisible();
  await older.click();
  await expect(output).toHaveCount(2);
  await expect(output.first()).toContainText("turn0");
  await expect(output.last()).toContainText("turn1");
  await expect(older).toHaveCount(0);
  expect(historyReads()).toBe(2);
});

test("returning to a Thread restores a page cached while away without flashing the load button", async ({ page }) => {
  const history = Promise.withResolvers<void>();
  const { older, output, historyReads } = await openPagedHistory(page, history.promise);
  const response = page.waitForResponse(r => r.url().includes("before=3"));
  await older.click();
  await expect.poll(historyReads).toBe(1);
  await page.getByRole("link", { name: /^Home/ }).first().click();
  await expect(page).toHaveURL(/\/home$/);
  history.resolve();
  await (await response).finished();
  await page.evaluate(() => {
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches(".transcript-history") || node.querySelector(".transcript-history"))) {
            document.body.dataset.historyFlashed = "true";
          }
        }
      }
    });
    observer.observe(document.body, { subtree: true, childList: true });
  });
  await page.goBack();
  await expect(output).toHaveCount(2);
  await expect(output.first()).toContainText("turn0");
  await expect(older).toHaveCount(0);
  expect(await page.locator("body").getAttribute("data-history-flashed")).toBeNull();
  expect(historyReads()).toBe(1);
});

for (const scenario of ["complete", "split", "retry"] as const) {
  test(`the first reply shows the opening message without a history button (${scenario})`, async ({ page }) => {
    const original = session("first-reply", 0, 1);
    const events = [
      { id: "created", type: "session.created", sessionId: original.id, timestamp: original.createdAt, taskGoal: original.taskGoal },
      ...original.events,
    ];
    const thread = { ...original, events, eventCount: events.length };
    const eventStart = scenario === "complete" ? 0 : 2;
    const historyReads: number[] = [];
    const history = Promise.withResolvers<void>();
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      let body: unknown = { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
      if (url.pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
      else if (url.pathname.endsWith(`/threads/${thread.id}`)) {
        const before = url.searchParams.get("before");
        if (before) {
          historyReads.push(Number(before));
          await history.promise;
          if (scenario === "retry" && historyReads.length === 1) {
            return route.fulfill({ status: 503, json: { detail: "Try again" } });
          }
          body = { eventStart: 0, eventCount: eventStart, events: events.slice(0, eventStart) };
        } else {
          body = { ...thread, eventStart, eventOffset: eventStart,
            eventsRevision: "d".repeat(64), events: events.slice(eventStart) };
        }
      }
      await route.fulfill({ json: body });
    });
    const older = page.getByRole("button", { name: "Load earlier messages" });
    try {
      await page.goto(`/threads/${thread.id}`);
      await expect(page.locator(".transcript .agent-code")).toContainText("turn0");
      if (eventStart) await expect.poll(() => historyReads).toEqual([eventStart]);
      await expect(page.locator(".transcript-history")).toHaveCount(0);
    } finally {
      history.resolve();
    }
    if (scenario === "retry") {
      await expect(page.locator(".transcript-history [role=alert]")).toBeVisible();
      await older.click();
    }
    await expect(page.locator(".transcript")).toContainText(thread.taskGoal);
    await expect(older).toHaveCount(0);
    expect(historyReads).toEqual(scenario === "retry" ? [2, 2] : eventStart ? [2] : []);
  });
}

test("a conversation skips file-only history pages until its first messages are visible", async ({ page }) => {
  const original = session("file-only-history", 0, 1);
  const fileEvents = Array.from({ length: 3 }, (_, index) => {
    const id = `file-${index}`;
    return {
      id, type: "artifact.created", sessionId: original.id, timestamp: hoursAgo(1),
      artifact: { id, kind: "workspace_file", title: id, path: `/w/${id}`, createdAt: hoursAgo(1),
        agentRunId: `${original.id}-run-0` },
    };
  });
  const events = [...original.events, ...fileEvents];
  const thread = { ...original, events, eventCount: events.length, artifacts: fileEvents.map(event => event.artifact) };
  const historyReads: number[] = [];
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    let body: unknown = { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    if (url.pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (url.pathname.endsWith(`/threads/${thread.id}`)) {
      expect(url.searchParams.get("view")).toBe("transcript");
      const before = url.searchParams.get("before");
      if (before) {
        const eventCount = Number(before);
        historyReads.push(eventCount);
        const eventStart = eventCount === 5 ? 3 : 0;
        body = { eventStart, eventCount, events: events.slice(eventStart, eventCount) };
      } else {
        body = { ...thread, eventStart: 5, eventOffset: 5, eventsRevision: "c".repeat(64), events: events.slice(5) };
      }
    }
    await route.fulfill({ json: body });
  });
  await page.goto(`/threads/${thread.id}`);
  await expect(page.locator(".transcript .agent-code")).toContainText("turn0");
  await expect(page.getByRole("button", { name: "Load earlier messages" })).toHaveCount(0);
  expect(historyReads).toEqual([5, 3]);
});

test("scrolling toward older messages fetches one history page without moving the reading position", async ({ page }) => {
  const original = session("scroll-history", 0, 15);
  const review = { id: "review", kind: "review", title: "Generated review", path: "/w/review.md", createdAt: hoursAgo(1) };
  const thread = {
    ...original, artifacts: [review], artifactCount: 1, eventCount: original.eventCount + 1,
    events: [...original.events, {
      id: "review-created", type: "artifact.created", sessionId: original.id, timestamp: review.createdAt, artifact: review,
    }],
  };
  const eventStart = 27;
  let historyReads = 0;
  let artifactReads = 0;
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/threads/scroll-history/artifacts/review")) {
      artifactReads++;
      await route.fulfill({ contentType: "text/plain", body: "Generated review body" });
      return;
    }
    let body: unknown = { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    if (url.pathname.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (url.pathname.endsWith("/threads/scroll-history")) {
      if (url.searchParams.has("before")) {
        historyReads++;
        expect(url.searchParams.get("before")).toBe(String(eventStart));
        await historyGate;
        body = { eventStart: 0, eventCount: eventStart, events: thread.events.slice(0, eventStart) };
      } else {
        body = { ...thread, eventStart, eventOffset: eventStart, eventsRevision: "b".repeat(64), events: thread.events.slice(eventStart) };
      }
    }
    await route.fulfill({ json: body });
  });
  try {
    await page.goto("/threads/scroll-history");
    const transcript = page.locator(".transcript");
    const output = transcript.locator(".agent-code");
    await expect(output).toHaveCount(8);
    await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeGreaterThan(600);
    expect(historyReads).toBe(0);
    expect(artifactReads).toBe(0);

    await transcript.evaluate(element => { element.scrollTop = 120; });
    await expect.poll(() => historyReads).toBe(1);
    await transcript.evaluate(element => { element.scrollTop = 0; });
    const readingAnchor = output.filter({ hasText: /\bturn7 =/ });
    await expect(readingAnchor).toBeInViewport();
    const readingDrift = await sampleTranscriptDrift(readingAnchor, ".agent-code");
    releaseHistory();
    await expect(output).toHaveCount(15);
    expect(await output.allTextContents()).toEqual(Array.from({ length: 15 }, (_, turn) => `export const turn${turn} = ${turn};`));
    expect(await readingDrift(), "largest reading position change after the page arrives").toBeLessThanOrEqual(2);
    expect(historyReads).toBe(1);
    expect(artifactReads).toBe(0);
    const artifact = page.getByRole("button", { name: /view generated review/i });
    await artifact.scrollIntoViewIfNeeded();
    await artifact.press("Enter");
    await expect(page.getByText("Generated review body")).toBeVisible();
    expect(artifactReads).toBe(1);
  } finally {
    releaseHistory();
  }
});

for (const { viewport, language, colorScheme, heroPath, action, alt } of [
  { viewport: { width: 320, height: 800 }, language: "en", colorScheme: "light", heroPath: "/landing/home-mobile-light.webp",
    action: "Sign in", alt: /Relay Home on a phone/ },
  { viewport: { width: 390, height: 800 }, language: "en", colorScheme: "light", heroPath: "/landing/home-mobile-light.webp",
    action: "Sign in", alt: /Relay Home on a phone/ },
  { viewport: { width: 1920, height: 900 }, language: "en", colorScheme: "light", heroPath: "/landing/home-light-800w.webp",
    action: "Sign in", alt: /Relay Home with an Up next queue/ },
  { viewport: { width: 390, height: 800 }, language: "zh-CN", colorScheme: "dark", heroPath: "/landing/home-mobile-zh-CN.webp",
    action: "登录", alt: /Relay/ },
  { viewport: { width: 390, height: 800 }, language: "zh-TW", colorScheme: "dark", heroPath: "/landing/home-mobile-zh-TW.webp",
    action: "登入", alt: /Relay/ },
  { viewport: { width: 1920, height: 900 }, language: "zh-TW", colorScheme: "light", heroPath: "/landing/home-light-zh-TW-800w.webp",
    action: "登入", alt: /Relay/ },
] as const) {
  test(`the landing hero starts before JavaScript at ${viewport.width}px (${language})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme });
    await page.addInitScript(locale => localStorage.setItem("relay-web.language", locale), language);
    await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: false } }));
    const imageRequests: string[] = [];
    page.on("request", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/landing/")) imageRequests.push(pathname);
    });
    const heroTop = () => page.locator(".landing-hero-media").evaluate(el => el.getBoundingClientRect().top);
    let previewTop: number;
    let releaseScripts = () => {};
    let scriptRequested = false;
    const scripts = new Promise<void>(resolve => { releaseScripts = resolve; });
    await page.route("**/_next/static/**/*.js", async route => {
      scriptRequested = true;
      await scripts;
      await route.continue();
    });

    try {
      await page.goto("/", { waitUntil: "commit" });
      await expect.poll(() => scriptRequested).toBe(true);
      await expect.poll(() => imageRequests).toEqual([heroPath]);
      await expect(page.locator("#landing-headline")).toBeVisible({ timeout: 2500 });
      await expect(page.locator(".landing-hero").getByRole("link", { name: action })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      previewTop = await heroTop();
    } finally {
      releaseScripts();
    }

    const hero = page.locator(".landing-hero").getByRole("img", { name: alt });
    await expect.poll(() => hero.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(Math.abs(await heroTop() - previewTop)).toBeLessThan(1);
    expect(imageRequests.filter(path => path.startsWith("/landing/home"))).toEqual([heroPath]);
  });
}

test("tablet tour uses thumbnails until a screenshot is opened", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 840 });
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false } }));
  await page.goto("/");
  const tour = page.locator(".landing-tour-grid");
  await tour.scrollIntoViewIfNeeded();
  const images = tour.locator("img");
  await expect(images).toHaveCount(4);
  for (const image of await images.all()) {
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.currentSrc)).toMatch(/-800w\.webp$/);
  }
  await images.first().click();
  await expect(page.getByRole("dialog").getByRole("img")).toHaveAttribute("src", /\/threads(-light)?\.webp$/);
});

test("landing keeps one hero action and offers sign-in in the header for waitlisted visitors", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: true } }));
  await page.goto("/");
  await expect(page.locator("#landing-headline")).toHaveText("Run AI agents from anywhere.");
  await expect(page.locator(".landing-hero-top a")).toHaveAttribute("href", "/waitlist");
  await expect(page.locator(".landing-nav").getByRole("link", { name: "Sign in" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const brand = await page.locator(".landing-nav .landing-brand").boundingBox();
  const actions = await page.locator(".landing-nav-actions").boundingBox();
  expect(brand!.x + brand!.width).toBeLessThan(actions!.x);
  expect(actions!.x + actions!.width).toBeLessThanOrEqual(320);
  await page.locator(".landing-hero-media button").click();
  await expect(page.getByRole("dialog").getByRole("img")).toHaveAttribute("src", /home-mobile/);
});

test("landing keeps runtime names readable and opens the full Home screenshot", async ({ page }) => {
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: false } }));
  await page.goto("/");
  const preview = page.locator(".landing-hero-media button");
  await expect(preview).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 390, 1041, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const clipped = await page.locator(".landing-runtime-name").evaluateAll(names =>
      names.filter(name => name.scrollWidth > name.clientWidth).map(name => name.textContent));
    expect(clipped, String(width)).toEqual([]);
    const copy = await page.locator(".landing-hero-top").boundingBox();
    const shot = await preview.boundingBox();
    if (width >= 1041) expect(shot!.x).toBeGreaterThan(copy!.x + copy!.width);
    else expect(shot!.y).toBeGreaterThan(copy!.y + copy!.height);
  }
  await preview.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("img")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("landing installer highlights the pressed platform after switching", async ({ page }) => {
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: false } }));
  await page.goto("/");
  const group = page.locator(".landing-install-tabs");
  await expect(group).toHaveRole("group");
  const active = group.getByRole("button", { pressed: true });
  const inactive = group.getByRole("button", { pressed: false });
  const platform = await inactive.innerText();
  const underline = await active.evaluate(el => getComputedStyle(el).boxShadow);
  expect(underline).not.toBe("none");
  await expect(inactive).toHaveCSS("box-shadow", "none");
  await inactive.click();
  await expect(active).toHaveText(platform);
  await expect(active).toHaveCSS("box-shadow", underline);
  await expect(inactive).toHaveCSS("box-shadow", "none");
});

test("landing defaults to device language and theme before hydration", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "languages", { value: ["zh-Hant-HK", "en-US"] });
  });
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: false } }));
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('link[data-relay-hero]')).toHaveAttribute("href", "/landing/home-zh-TW.webp");
  await expect(page.locator(".landing-hero").getByRole("link", { name: "登入" })).toBeVisible();
});

test("the static landing preview stays hidden on private URLs and a returning Account's root", async ({ page }) => {
  await page.route("**/_next/static/**/*.js", route => route.abort());
  await page.goto("/threads");
  await expect(page.locator("#landing-headline")).toBeHidden();
  await page.evaluate(() => localStorage.setItem("relay-web.signedIn", "1"));
  await page.goto("/");
  await expect(page.locator("#landing-headline")).toBeHidden();
});

test("idle landing and sign-in keep the signed-in bundle off the wire", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", { value: { effectiveType: "4g", saveData: false } });
    window.requestIdleCallback = callback => window.setTimeout(
      () => callback({ didTimeout: false, timeRemaining: () => 50 }),
    );
  });
  await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false, waitlistEnabled: false } }));
  const assets = watchStartupAssets(page);
  await page.goto("/");
  await expect(page.locator(".landing-hero")).toBeVisible();
  await page.waitForLoadState("networkidle");
  const landing = (await Promise.all(assets.values())).join("\n");
  expect(landing).not.toContain(appSignature);
  expect(landing).not.toContain(adminDashboardStylesSignature);
  expect(landing).not.toContain(".login-screen{");
  expect(landing).toContain(".landing-image-viewer{");
  expect(landing).toContain(".landing-story-content{");

  await page.getByRole("link", { name: "Sign in", exact: true }).first().click();
  const login = page.locator('.login-screen[data-mode="login"]');
  await expect(login).toBeVisible();
  await expect(login).toHaveCSS("display", "grid");
  await page.waitForLoadState("networkidle");
  const signIn = (await Promise.all(assets.values())).join("\n");
  expect(signIn).not.toContain(appSignature);
  expect(signIn).not.toContain(adminDashboardStylesSignature);
});

for (const { path, staleHint } of [
  { path: "/threads/missing", staleHint: false },
  { path: "/admin/dashboard", staleHint: true },
]) {
  test(`signed-out ${path} loads the same assets as sign-in`, async ({ page }) => {
    await page.route("**/api/**", route => route.fulfill({ json: { authenticated: false } }));
    const assets = watchStartupAssets(page);
    await page.goto("/login");
    await expect(page.locator(".login-form")).toBeVisible();
    await page.waitForLoadState("networkidle");
    const loginAssets = [...assets.keys()].sort();
    expect((await Promise.all(assets.values())).join("\n")).not.toContain(appSignature);

    assets.clear();
    if (staleHint) await page.addInitScript(() => localStorage.setItem("relay-web.signedIn", "1"));
    await page.goto(path);
    await expect(page.locator(".login-form")).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("returnTo") === path);
    await page.waitForLoadState("networkidle");
    expect([...assets.keys()].sort()).toEqual(loginAssets);
  });
}

for (const { path, panel } of [
  { path: "/home", panel: "#home-panel" },
  { path: "/settings/language", panel: "#settings-panel" },
]) {
  test(`signed-in ${path} starts without downloading the Thread composer or Markdown`, async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("relay-web.signedIn", "1");
      const observer = new MutationObserver(() => {
        if (document.querySelector("#thread-panel")) {
          document.documentElement.dataset.startupThread = "mounted";
          observer.disconnect();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await page.route("**/api/**", route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: USER } });
      if (pathname.endsWith("/home/stats")) return route.fulfill({ json: emptyHomeStats });
      return route.fulfill({ json: { agents: [], teams: [], nodes: [computer], sessions: [], projects: [], tasks: [], homeTaskNeedsYou: 0 } });
    });
    const checkCss = await measureCss(page, path === "/home" ? "home" : "settings");
    const assets = watchStartupAssets(page);
    await page.goto(path);
    await expect(page.locator(panel)).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.locator("html")).not.toHaveAttribute("data-startup-thread", "mounted");
    const script = (await Promise.all([...assets].filter(([path]) => path.endsWith(".js")).map(([, body]) => body))).join("\n");
    const css = (await Promise.all([...assets].filter(([path]) => path.endsWith(".css")).map(([, body]) => body))).join("\n");
    for (const signature of [...markdownSignatures, threadComposerSignature]) expect(script).not.toContain(signature);
    expect(css).not.toContain(katexStylesSignature);
    expect(css).not.toContain(".message-queue-recipient-mark{");
    expect(css).not.toContain(".landing-image-viewer{");
    expect(css).not.toContain(".landing-story-content{");
    if (path.startsWith("/settings")) {
      expect(css.includes(adminDashboardStylesSignature)).toBe(false);
      expect(css).not.toContain(".github-import-row{");
      expect(css).not.toContain(".next-steps{");
      expect(css).not.toContain(".skills-roster-groups{");
      expect(css).not.toContain("[data-no-header=");
    }
    await checkCss();
  });
}

test("a Project workspace downloads its code while the Project list is pending", async ({ page }) => {
  const project = { id: "perf-project", name: "Sample project", computerId: "node:perf-node", ownerUserId: USER_ID,
    enabled: true, members: [], workspaceLayout: "project", version: 1, createdAt: hoursAgo(2), updatedAt: hoursAgo(1) };
  const index = Promise.withResolvers<void>();
  const assets = watchStartupAssets(page);
  await page.route("**/api/**", async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: USER } });
    if (pathname.endsWith("/projects")) await index.promise;
    return route.fulfill({ json: { agents: [], teams: [], nodes: [computer], sessions: [], projects: [project], tasks: [], homeTaskNeedsYou: 0 } });
  });

  try {
    await page.goto(`/projects/${project.id}?tab=tasks`);
    await expect.poll(async () => {
      const scripts = [...assets].filter(([path]) => path.endsWith(".js"));
      return (await Promise.all(scripts.map(([, body]) => body))).some(body => body.includes(projectWorkspaceSignature));
    }).toBe(true);
  } finally {
    index.resolve();
  }
  await expect(page.locator(".project-workspace-page")).toContainText(project.name);
});

test("a direct Project Tasks link starts its detail and board reads during the index request", async ({ page }) => {
  const project = { id: "perf-project", name: "Sample project", computerId: "node:perf-node", ownerUserId: USER_ID,
    enabled: true, workspaceLayout: "project", version: 1, createdAt: hoursAgo(2), updatedAt: hoursAgo(1) };
  const index = Promise.withResolvers<void>();
  const reads: string[] = [];
  await page.route("**/api/**", async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: USER } });
    if (pathname.endsWith("/projects") && searchParams.get("view") === "index") {
      reads.push("index");
      await index.promise;
      return route.fulfill({ json: { projects: [{ ...project, memberCount: 0 }] } });
    }
    if (pathname.endsWith(`/projects/${project.id}`)) {
      reads.push("detail");
      return route.fulfill({ json: { project: { ...project, members: [], view: "directory" } } });
    }
    if (pathname.endsWith("/tasks") && searchParams.get("projectId") === project.id) {
      reads.push("board");
      expect(["q", "page", "sort"].map(key => searchParams.get(key))).toEqual(["existing", "2", "-priority"]);
      return route.fulfill({ json: { tasks: [], issueCount: 0, page: { page: 1, total: 0 }, tags: [] } });
    }
    return route.fulfill({ json: { agents: [], teams: [], nodes: [computer], sessions: [], homeTaskNeedsYou: 0 } });
  });
  try {
    await page.goto(`/projects/${project.id}?tab=tasks&q=existing&page=2&sort=-priority`);
    await expect.poll(() => [...reads].sort(), { timeout: 3000 }).toEqual(["board", "detail", "index"]);
  } finally {
    index.resolve();
  }
  await expect(page.locator(".project-workspace-page")).toContainText(project.name);
  expect(reads.filter(read => read === "board")).toHaveLength(1);
  expect(reads.filter(read => read === "detail")).toHaveLength(1);
});

test("a direct Thread starts its snapshot before the signed-in styles finish", async ({ page }) => {
  await mockApi(page);
  const appCss = Promise.withResolvers<void>();
  let stylesPending = false;
  let snapshots = 0;
  await page.route("**/_next/static/**/*.css", async route => {
    const response = await route.fetch();
    if ((await response.text()).includes(".messenger-shell{")) {
      stylesPending = true;
      await appCss.promise;
    }
    await route.fulfill({ response });
  });
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/v1/threads/s-0") snapshots++;
  });
  try {
    await page.goto("/threads/s-0", { waitUntil: "commit" });
    await expect.poll(() => stylesPending).toBe(true);
    await expect.poll(() => snapshots, { timeout: 3000 }).toBe(1);
  } finally {
    appCss.resolve();
  }
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
  expect(snapshots).toBe(1);
});

for (const [notation, math] of [["dollar delimiters", "$$\nx^2\n$$"], ["an encoded math fence", "~~~m&#97;th\ny^2\n~~~"]]) {
  test(`a Thread renders display math from ${notation} without loading the syntax highlighter`, async ({ page }) => {
    await mockApi(page);
    const assets = watchStartupAssets(page);
    await page.route("**/api/v1/threads/math?*", route => route.fulfill({
      json: { ...session("math", 0), taskGoal: `A display equation\n\n${math}` },
    }));
    await page.goto("/threads/math");
    await expect(page.locator(".composer-textarea")).toBeVisible();
    const equation = page.locator(".md-body .katex-display");
    await expect(equation.locator(".katex-html")).toBeVisible();
    await expect(equation.locator(".katex-mathml")).toHaveCSS("position", "absolute");
    await expect(equation).toHaveCSS("overflow-x", "auto");
    await page.waitForLoadState("networkidle");
    expect((await Promise.all(assets.values())).join("\n")).not.toContain("highlightAuto");
  });
}

test("sign-in resumes a protected Thread and renders its code blocks", async ({ page }) => {
  let signedIn = false;
  const assets = watchStartupAssets(page);
  await mockApi(page);
  await page.route("**/api/v1/auth/*", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/login")) {
      signedIn = true;
      return route.fulfill({ json: { user: USER } });
    }
    if (pathname.endsWith("/me")) return route.fulfill({ json: { authenticated: signedIn, user: signedIn ? USER : null } });
    return route.fallback();
  });
  await page.goto("/threads/s-0");
  await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("returnTo") === "/threads/s-0");
  const form = page.locator(".login-form");
  await form.locator('input[name="username"]').fill(USER.username);
  await form.locator('input[name="password"]').fill("browser fixture");
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
  await expect(page.locator(".agent-code").last().locator(".hljs-keyword").first()).toHaveText("export");
  expect(new URL(page.url()).pathname).toMatch(/\/threads\/s-0$/);
  const code = (await Promise.all(assets.values())).join("\n");
  expect(code).toContain(appSignature);
  expect(code).toContain(".messenger-shell{");
  expect(code.includes(adminDashboardStylesSignature)).toBe(false);
  expect(code).toContain("micromark");
  expect(code).toContain("highlightAuto");
  expect(code).not.toContain("KaTeX parse error");
  expect(code).not.toContain(katexStylesSignature);
});

test("the eager bundle ships no markdown pipeline, syntax grammars or unused locales", async ({ page, request }) => {
  const html = await (await request.get("/")).text();
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"(?![^>]*noModule)/gi)].map((match) => match[1]);
  expect(scripts.length).toBeGreaterThan(0);
  const eager = (await Promise.all(scripts.map(async (src) => (await request.get(src)).text()))).join("\n");
  const leaked = Object.entries({
    KaTeX: "KaTeX parse error",
    "highlight.js": "highlightAuto",
    remark: "micromark",
    "zh-CN catalogue": "每位用户的进行中任务上限",
    // The app's English rides the app chunk; only the public subset
    // (landing, sign-in, waitlist, password reset) is eager.
    "app English catalogue": appSignature,
    "artifact viewer": "artifact-viewer-body",
    "message fallback": "msg-mention-sigil",
  }).filter(([, signature]) => eager.includes(signature)).map(([name]) => name);
  expect(leaked, "modules found in the eager bundle").toEqual([]);

  // …and markdown still renders once a thread asks for it.
  await mockApi(page);
  await page.goto("/threads/s-0");
  await expect(page.locator(".agent-code").last()).toContainText("turn149");
});

test("a Chinese-language user still gets the lazily loaded catalogue", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const body = pathname.endsWith("/auth/me")
      ? { authenticated: true, user: { ...USER, language: "zh-CN" } }
      : { sessions: [], agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [], skills: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(`${workPath}/tasks`);
  await expect(page.getByRole("heading", { name: "暂无任务" })).toBeVisible();
});

test("a deep link outside the first page loads only its requested transcript", async ({ page }) => {
  const older = session("outside-head", 99, 2);
  const details: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: THREADS.slice(0, 20), nextCursor: "older-page", agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    else if (/\/threads\/[^/]+$/.test(path)) {
      details.push(path);
      await gate;
      body = older;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  try {
    await page.goto("/threads/outside-head");
    await expect.poll(() => details.length).toBe(1);
    await expect(page.locator(".transcript .msg")).toHaveCount(0);
    release();
    await expect(page.locator(".agent-code").last()).toContainText("turn1");
    await page.waitForLoadState("networkidle");
    expect(details).toEqual(["/api/v1/threads/outside-head"]);
    await expect(page).toHaveURL(/\/threads\/outside-head$/);
  } finally { release(); }
});

test("settings loads onboarding and defers workspace directories and transcripts", async ({ page }) => {
  const details: string[] = [];
  const directories: string[] = [];
  await page.route("**/api/**", async route => {
    const { pathname: path, searchParams } = new URL(route.request().url());
    if (/\/threads\/[^/]+$/.test(path)) details.push(path);
    const setup = path.endsWith("/agents") && searchParams.get("view") === "setup";
    if (!setup && /\/(agents|teams|workflows|projects)$/.test(path)) directories.push(path);
    const body = path.endsWith("/auth/me") ? { authenticated: true, user: USER }
      : setup ? {
        view: "setup", defaultAgentOffers: [],
        onboardingAgents: [{
          id: "setup-agent", enabled: true, executorKind: "claude", availability: "ready",
          placements: [{ daemonNodeId: computer.id, desiredState: "active" }],
        }],
      } : { sessions: THREADS.slice(0, 20), agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/settings");
  await expect(page.locator(".sidenav-panel")).toBeVisible();
  await expect(page.locator(".sidenav-onboarding-count")).toHaveText("2/3");
  await page.waitForLoadState("networkidle");
  // Past the old preloader's idle timeout, even on a busy startup.
  await page.waitForTimeout(1600);
  expect(details).toEqual([]);
  expect(directories).toEqual([]);

  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.locator(".project-directory .relay-empty")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(directories).toEqual(["/api/v1/projects"]);
});

for (const { route, panel, reads } of [
  { route: "/agents", panel: "#agents-panel", reads: ["agents:summary"] },
  { route: "/workflows", panel: "#workflows-panel", reads: ["agents:setup", "agents:summary", "workflows:preview"] },
  { route: "/teams", panel: "#workflows-panel", reads: ["agents:setup", "agents:summary", "workflows:preview"] },
  { route: "/computers", panel: "#computer-panel", reads: ["agents:setup"] },
  { route: "/skills", panel: "#skills-panel", reads: ["agents:setup"] },
  { route: "/projects", panel: ".project-directory .relay-empty", reads: ["agents:setup", "projects:index"] },
]) {
  test(`${route} reads only the directory data it displays`, async ({ page }) => {
    const directoryRequests: string[] = [];
    await page.route("**/api/**", async request => {
      const { pathname, searchParams } = new URL(request.request().url());
      const catalog = pathname.match(/^\/api\/v1\/(agents|teams|workflows|projects)$/)?.[1];
      const view = searchParams.get("view");
      if (catalog) directoryRequests.push(`${catalog}:${view}`);
      if (catalog === "workflows") expect(searchParams.get("scope")).toBe("standalone");
      const body = pathname.endsWith("/auth/me") ? { authenticated: true, user: USER }
        : view === "setup" ? { view, onboardingAgents: [], defaultAgentOffers: [] }
        : { agents: [], defaultAgentOffers: [], teams: [], workflows: [], nodes: [computer], sessions: [], skills: [], projects: [], homeTaskNeedsYou: 0 };
      await request.fulfill({ contentType: "application/json", json: body });
    });
    await page.goto(route);
    await expect(page.locator(panel)).toBeVisible();
    if (panel === "#workflows-panel") await expect(page).toHaveURL(/\/workflows$/);
    await page.waitForLoadState("networkidle");
    expect(directoryRequests.sort()).toEqual(reads);
  });
}

test("a missing deep link shows a retry without another conversation or an enabled composer", async ({ page }) => {
  let missing = true;
  const thread = session("missing-link", 99, 1);
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/threads/missing-link") && missing) {
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "Thread not found" }) });
      return;
    }
    const body = path.endsWith("/auth/me") ? { authenticated: true, user: USER }
      : path.endsWith("/threads/missing-link") ? thread
        : { sessions: THREADS.slice(0, 20), nextCursor: "older", agents: [], teams: [], tasks: [], nodes: [computer], projects: [], sandboxes: [] };
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/threads/missing-link");
  const error = page.locator('.transcript [role="alert"]');
  await expect(error).toContainText("Thread not found");
  await expect(page.locator(".transcript .msg")).toHaveCount(0);
  await expect(page.locator(".composer textarea")).toBeDisabled();
  missing = false;
  await error.getByRole("button", { name: "Try again" }).click();
  await expect(error).toHaveCount(0);
  await expect(page.locator(".agent-code").last()).toContainText("turn0");
});

test("a thread summary stays visible when the conversation fails and can be retried", async ({ page }) => {
  let unavailable = true;
  let attempts = 0;
  const thread = session("thread-detail-retry", 0, 1);
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith(`/threads/${thread.id}`)) {
      attempts++;
      await route.fulfill(unavailable
        ? { status: 503, json: { detail: "Conversation temporarily unavailable" } }
        : { json: thread });
      return;
    }
    const body = path.endsWith("/auth/me") ? { authenticated: true, user: USER }
      : { sessions: [thread], agents: [], teams: [], tasks: [], nodes: [computer], projects: [] };
    await route.fulfill({ json: body });
  });

  await page.goto(`/threads/${thread.id}`);
  await expect(page.getByRole("heading", { name: thread.title })).toBeVisible();
  const log = page.getByRole("log");
  const error = log.getByRole("alert");
  await expect(error).toContainText("Conversation temporarily unavailable");
  await expect(log.locator(".msg")).toHaveCount(0);
  unavailable = false;
  await error.getByRole("button", { name: "Try again" }).click();
  await expect(log.locator(".agent-code").last()).toContainText("turn0");
  await expect(error).toHaveCount(0);
  expect(attempts).toBeGreaterThanOrEqual(2);
});

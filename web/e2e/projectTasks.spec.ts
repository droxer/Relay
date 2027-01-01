import axe from "axe-core";
import { compareAppearance } from "./visual";
import { measureCss } from "./cssBudget";
import { expect, test, type Page } from "@playwright/test";
import type { ProjectRecord, ProjectSetup, RelayTaskSummary } from "../src/types";

for (const scope of ["project", "computer", "intake"] as const) {
  test(`editing ${scope} task changes Project and preserves a refused draft`, async ({ page }, testInfo) => {
    const stamp = "2026-12-11T00:00:00Z";
    const projects: ProjectRecord[] = ["source", "target"].map(id => ({
      id, name: id === "source" ? "Source project" : "Target project", ownerUserId: "u", enabled: true,
      computerId: "node:edit", workspaceLayout: "project", workspaceSubpath: id,
      leadAgentId: null, members: [], version: 1, createdAt: stamp, updatedAt: stamp,
    }));
    let task = {
      id: "project-edit", title: "Edit project membership", description: "Keep this description", status: "backlog",
      priority: "normal", isRoutine: false, ownerUserId: "u", assigneeUserId: "u",
      projectId: scope === "project" ? "source" : undefined, computerId: scope === "computer" ? "node:edit" : undefined,
      linkedSessionIds: [], events: [], activity: [], createdAt: stamp, updatedAt: stamp,
    };
    const patches: Record<string, unknown>[] = [];
    await page.route("**/api/**", async route => {
      const request = route.request();
      const { pathname: path, searchParams } = new URL(request.url());
      const project = projects.find(item => path.endsWith(`/projects/${item.id}`));
      let body: unknown = { tasks: [task], projects, nodes: [], agents: [], teams: [], sessions: [], events: [], runs: [], files: [], artifacts: [], grants: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Owner", role: "user", language: "en", theme: "light" } };
      else if (project) body = { project };
      else if (path.endsWith(`/tasks/${task.id}`)) {
        if (request.method() === "PATCH") {
          const input = request.postDataJSON();
          patches.push(input);
          if (patches.length === 1) {
            await route.fulfill({ status: 409, json: { detail: "task_prerequisite_scope" } });
            return;
          }
          task = { ...task, ...input, computerId: undefined, updatedAt: "2026-12-11T00:01:00Z" };
        }
        body = task;
      } else if (path.endsWith("/tasks") && searchParams.get("projectId") && searchParams.get("projectId") !== task.projectId) {
        body = { tasks: [] };
      }
      await route.fulfill({ json: body });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(scope === "project" ? "/projects/source?tab=tasks" : `/tasks/${task.id}`);
    if (scope === "project") await page.getByText(task.title, { exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
    await editor.getByRole("combobox", { name: "Project", exact: true }).click();
    await page.getByRole("option", { name: "Target project", exact: true }).click();
    await editor.getByRole("button", { name: "Save task", exact: true }).click();
    await expect(editor.getByRole("alert")).toContainText("prerequisite links");
    await expect(editor.getByRole("combobox", { name: "Project", exact: true })).toContainText("Target project");
    await expect(editor.getByRole("textbox", { name: /^Description/ })).toHaveValue("Keep this description");
    await editor.getByRole("button", { name: "Save task", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(patches).toHaveLength(2);
    expect(patches[1]).toMatchObject({ projectId: "target", assignedAgentId: null, assignedTeamId: null, assignedWorkflowId: null });
    expect(patches[1].computerId).toBeUndefined();
    await page.goto(`/tasks/${task.id}`);
    await expect(page.getByRole("rowgroup", { name: "Target project", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(editor.getByRole("combobox", { name: "Project", exact: true })).toContainText("Target project");
    await page.screenshot({ path: testInfo.outputPath(`task-project-edit-${scope}.png`) });
  });
}

for (const mode of ["plan", "setup"] as const) {
  test(`goal-driven Task creation feedback (${mode})`, async ({ page }, testInfo) => {
    await page.setViewportSize(mode === "setup" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const stamp = "2026-09-01T00:00:00Z";
    const draft: ProjectSetup = {
      mode, state: "proposed", draftId: "draft", intent: "Ship pricing", agentId: "lead", threadId: "draft-thread",
      taskId: "draft-task", startedAt: stamp, finishedAt: stamp,
      proposal: {
        ...(mode === "setup" ? { goal: "Ship pricing", context: "Use the existing design system." } : {}),
        tasks: [
          { key: "design", title: "Design pricing" },
          { key: "build", title: "Build pricing", after: ["design"] },
        ],
      },
    };
    let project: ProjectRecord = {
      id: "pricing", name: "Pricing launch", goal: "Ship pricing", ownerUserId: "u", computerId: "c", enabled: true,
      members: [{ agentId: "lead", role: "planner", enabled: true, responsibilities: "Plan the release" }],
      botAgentId: "lead", leadAgentId: "lead", version: 1, workspaceLayout: "project", workspaceSubpath: "projects/pricing",
      createdAt: stamp, updatedAt: stamp, ...(mode === "setup" ? { setup: draft } : {}),
    };
    let tasks: RelayTaskSummary[] = [];
    let attempts = 0;
    const starts: unknown[] = [];
    const patches: unknown[] = [];
    const applies: unknown[] = [];
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname: path, searchParams } = new URL(request.url());
      const directory = {
        ...project, view: "directory", goal: undefined, context: undefined, setup: undefined,
        setupSummary: project.setup && {
          state: project.setup.state, mode, threadId: draft.threadId, hasProposal: true, proposedTaskCount: 2,
        },
      };
      let status = 200;
      let body: unknown = { sessions: [], agents: [], teams: [], nodes: [], projects: [directory], tasks };
      if (path.endsWith("/auth/me")) {
        body = { authenticated: true, user: { id: "u", userId: "u", username: "Owner", role: "user", theme: "light", language: "en" } };
      } else if (path.endsWith("/projects") && searchParams.get("view") === "index") {
        body = { projects: [{ id: project.id, name: project.name, enabled: true, version: project.version, memberCount: 1 }] };
      } else if (path.endsWith("/projects/pricing")) {
        if (request.method() === "PATCH") {
          const input = request.postDataJSON();
          patches.push(input);
          project = { ...project, context: input.context, version: project.version + 1 };
        }
        body = { project: searchParams.get("view") === "directory" ? directory : project };
      } else if (path.endsWith("/pricing/setup") && request.method() === "POST") {
        starts.push(request.postDataJSON());
        project = { ...project, version: project.version + 1, setup: draft };
        body = { project, threadId: draft.threadId };
        status = 202;
      } else if (path.endsWith("/pricing/setup/tasks") && request.method() === "POST") {
        applies.push(request.postDataJSON());
        attempts += 1;
        if (attempts === 1) {
          status = 409;
          body = { detail: "Unable to file tasks yet" };
        } else {
          tasks = ["Design pricing", "Build pricing"].map((title, index) => ({
            id: `task_pricing_${index}`, title, projectId: project.id, status: "backlog", workflowStage: "backlog",
            description: "", priority: "normal", isRoutine: false, linkedSessionIds: [], ownerUserId: "u", createdAt: stamp,
            updatedAt: stamp, eventCount: 1, activityCount: 0,
          }));
          project = { ...project, version: project.version + 1, setup: { ...draft, state: "applied" } };
          body = { project, tasks: tasks.map(task => ({ ...task, events: [], activity: [] })) };
        }
      } else if (path.endsWith("/tasks") && searchParams.get("scope") === "project-dashboard") {
        body = {
          tasks: [],
          projectDashboard: {
            metrics: { total: tasks.length, active: 0, blocked: 0, overdue: 0, done: 0 },
            openTaskCount: tasks.length, attentionTotal: 0, hasQueuedOrRunning: false, attention: [],
          },
        };
      }
      await route.fulfill({ status, json: body });
    });

    await page.goto("/projects/pricing");
    if (mode === "plan") {
      await expect(page.getByText("Ship pricing", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Plan tasks from goal" }).click();
      expect(starts).toEqual([{ mode: "plan" }]);
    }
    const review = page.getByRole("region", { name: "Project setup" });
    await expect(review.getByRole("heading", { name: "Proposed tasks (2 of 2 selected)" })).toBeVisible();
    await expect(review.getByText("After Design pricing")).toBeVisible();
    await expect(review.getByRole("button", { name: "Open task", exact: true })).toHaveCount(0);
    const apply = review.getByRole("button", { name: mode === "plan" ? "Create 2 tasks" : "Apply setup & create 2 tasks" });
    await apply.click();
    await expect(review.getByRole("alert")).toContainText("Unable to file tasks yet");
    await expect(apply).toBeEnabled();
    await expect(page.locator("[data-slot=toast]").getByText("Created 2 tasks in Backlog")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await review.evaluate((panel) => panel.scrollWidth <= panel.clientWidth + 1)).toBe(true);
    expect(await apply.evaluate((button) => button.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("review-retry.png"), fullPage: true });

    await apply.click();
    await expect(review).toHaveCount(0);
    expect(applies).toEqual(Array(2).fill({
      draftId: "draft", taskKeys: ["design", "build"], assignedAgentIds: { design: null, build: null },
    }));
    if (mode === "setup") {
      expect(patches).toHaveLength(2);
      for (const patch of patches) expect(patch).not.toHaveProperty("setupResolution");
    } else {
      expect(patches).toHaveLength(0);
    }
    const banner = page.locator('[data-slot="tasks-created"]');
    await expect(banner.getByText("Created 2 tasks in Backlog")).toBeVisible();
    await expect(banner.getByText("Design pricing · Build pricing")).toBeVisible();
    const toast = page.locator("[data-slot=toast]").filter({ hasText: "Created 2 tasks in Backlog" });
    await expect(toast.getByRole("button", { name: "View tasks" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Tasks", exact: true }).getByText("2", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("tasks-created.png"), fullPage: true });
    await (mode === "setup" ? toast : banner).getByRole("button", { name: "View tasks" }).click();
    await expect(page).toHaveURL(/\/projects\/pricing\?tab=tasks$/);
    await expect(page.getByRole("link", { name: "Build pricing", exact: true })).toBeVisible();
  });
}

const startupTimeout = 15_000;

async function openProjectDashboard(page: Page, theme: "light" | "dark") {
  await page.goto("/projects/launch");
  // The document can still show the device theme until the Account loads.
  await expect(page.getByRole("tab", { name: "Dashboard", exact: true })).toHaveAttribute("aria-selected", "true", { timeout: startupTimeout });
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

const projectViews = [
  [false, "light"], [false, "dark"], [true, "light"], [true, "dark"],
] as const;

for (const [mobile, theme] of projectViews) {
  const view = `${mobile ? "mobile" : "desktop"}-${theme}`;
  test(`project tabs and issues board (${view})`, { tag: "@visual" }, async ({ page }) => {
    // Visits four tabs, audits accessibility, captures snapshots and reloads a Task deep link.
    test.slow();
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const stamp = "2026-09-01T00:00:00Z";
    const project = { id: "launch", name: "Autumn launch", description: "Ship the autumn release: landing page, pricing, and notes.",
      ownerUserId: "u", computerId: "c", enabled: true,
      members: [], leadAgentId: null, version: 1, workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp };
    const directory = { ...project, description: undefined, view: "directory" };
    const tasks = ["backlog", "assigned", "running", "review", "done", "blocked"].map((status, i) => ({
      id: `task_${i}abcdef`, title: ["Write the release brief", "Polish onboarding", "Build the launch page", "Review final copy", "Choose the release date", "Resolve the deployment issue"][i],
      projectId: "launch", status, workflowStage: status === "blocked" ? "running" : status,
      description: "", priority: "normal", isRoutine: false,
      linkedSessionIds: [], ownerUserId: "u", createdAt: stamp, updatedAt: stamp,
    }));
    // Another project's task must never reach this project's board.
    const elsewhere = { ...tasks[0], id: "task_elsewhere", title: "Another project's task", projectId: "other" };
    const created: Array<Record<string, unknown>> = [];
    const taskScopes: Array<string | null> = [];
    const projectReads: string[] = [];
    const teamReads: string[] = [];
    await page.route("**/api/**", async (route) => {
      const { pathname: path, searchParams } = new URL(route.request().url());
      let body: unknown = { sessions: [], agents: [], teams: [], workflows: [], nodes: [], projects: [directory], tasks: [...tasks, elsewhere], sandboxes: [], skills: [] };
      if (path.endsWith("/teams")) teamReads.push(path);
      if (path.endsWith("/projects")) {
        projectReads.push(searchParams.get("view") ?? "full-directory");
        if (searchParams.get("view") === "index") body = { projects: [{
          id: project.id, name: project.name, enabled: project.enabled, version: project.version, memberCount: 0,
        }] };
      }
      if (path.endsWith("/projects/launch")) {
        const preview = searchParams.get("view") === "directory";
        projectReads.push(preview ? "selected-directory" : "record");
        body = { project: preview ? directory : project };
      }
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme, language: "en" } };
      if (path.endsWith("/tasks") && route.request().method() === "GET") {
        const scope = searchParams.get("scope");
        taskScopes.push(scope);
        if (scope === "project-dashboard") {
          const { id, title, isRoutine } = tasks[5];
          body = { tasks: [], projectDashboard: {
            metrics: { total: 6, active: 2, blocked: 1, overdue: 0, done: 1 },
            attentionTotal: 1, hasQueuedOrRunning: true,
            attention: [{ task: { id, title, isRoutine, blockerReason: "Waiting for the deployment logs." }, reason: "blocked", overdue: false }],
          } };
        }
      }
      if (path.endsWith("/tasks") && route.request().method() === "POST") {
        const input = route.request().postDataJSON();
        created.push(input);
        const task = { ...tasks[0], ...input, id: "task_created1", activity: [], events: [] };
        tasks.push(task); body = task;
      }
      const detail = tasks.find((task) => path.endsWith(`/tasks/${task.id}`));
      if (detail) body = { ...detail, activity: [], events: [] };
      if (path.endsWith("/events")) body = { events: [] };
      if (path.endsWith("/runs")) body = { taskId: "", runs: [] };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });

    const checkCss = await measureCss(page, "project");
    await openProjectDashboard(page, theme);
    const progress = page.getByRole("group", { name: "Task summary", exact: true });
    await expect(progress).toBeVisible();
    await expect(page.getByRole("heading", { name: "Flow", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Needs attention", exact: true })).toBeVisible();
    const blocker = page.getByRole("button", { name: /Resolve the deployment issue/ });
    await expect(blocker).toContainText("Waiting for the deployment logs.");
    await expect(blocker).toBeInViewport();
    expect((await blocker.boundingBox())!.y).toBeLessThan((await progress.boundingBox())!.y);
    expect(taskScopes).toEqual(["project-dashboard"]);
    expect(projectReads).toEqual(["index", "selected-directory"]);
    expect(teamReads).toEqual([]);
    await expect(page.locator('[data-nav="projects"]')).toHaveAttribute("aria-current", "page");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await checkCss();
    await page.addScriptTag({ content: axe.source });
    const violations = await page.evaluate(async () => {
      const report = await (window as Window & { axe: typeof axe }).axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      });
      return report.violations.flatMap(rule => rule.nodes.map(node =>
        [rule.id, node.target.join(" "), node.failureSummary].join(" ")));
    });
    expect(violations).toEqual([]);
    await expect(page.locator(".project-workspace-page .page-header-subtitle")).toHaveCount(0);
    if (mobile) {
      const cells = await progress.locator("dl > div").evaluateAll(items =>
        items.map(item => item.getBoundingClientRect().toJSON()));
      expect(cells).toHaveLength(4);
      expect(cells[0].y).toBe(cells[1].y);
      expect(cells[2].y).toBe(cells[3].y);
      expect(cells[2].y).toBeGreaterThan(cells[0].y);
      expect(cells[2].x).toBe(cells[0].x);
      const strip = page.locator(".project-workspace-page [data-strip]");
      await expect(strip).toHaveAttribute("data-more-end", "");
      expect(await strip.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    }
    await compareAppearance(progress, `summary-${view}`);
    await page.screenshot({ path: `test-results/project-dashboard-${view}.png`, fullPage: true });

    // Collaboration carries the crew and Workflows; Settings carries the edit form.
    await page.getByRole("tab", { name: "Collaboration", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/launch\?tab=members$/);
    await expect(page.getByRole("heading", { name: /Project agents/ })).toBeVisible();
    await expect.poll(() => teamReads).toEqual(["/api/v1/teams"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await compareAppearance(page.locator(".project-crew"), `crew-${view}`);
    await page.screenshot({ path: `test-results/project-members-${view}.png`, fullPage: true });

    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/launch\?tab=settings$/);
    const details = page.getByRole("form", { name: "Details", exact: true });
    await expect(details).toBeVisible();
    // The brief and the workspace folder moved here with the General tab.
    await expect(details.getByRole("textbox", { name: "Description" })).toHaveValue(project.description);
    expect(projectReads).toEqual(["index", "selected-directory", "record"]);
    await expect(details.getByText("projects/launch")).toBeVisible();
    await page.getByRole("tab", { name: "Danger zone", exact: true }).click();
    const danger = page.getByRole("region", { name: "Danger zone", exact: true });
    await expect(danger.getByRole("heading", { name: "Danger zone", exact: true })).toBeVisible();
    await compareAppearance(danger, `danger-${view}`);
    // On a short window the panel scrolls rather than the shell clipping
    // the bottom: a wheel scroll (not scrollIntoView, which also moves
    // overflow:hidden boxes) must bring the last control into reach.
    await page.setViewportSize({ width: mobile ? 390 : 1440, height: 480 });
    const deleteButton = page.getByRole("button", { name: "Delete project", exact: true });
    await danger.hover();
    await page.mouse.wheel(0, 4000);
    await expect.poll(() => deleteButton.evaluate(
      (el) => el.getBoundingClientRect().bottom <= window.innerHeight,
    )).toBe(true);
    expect(await deleteButton.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return box.bottom <= window.innerHeight && !!hit && el.contains(hit);
    })).toBe(true);
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/project-settings-${view}.png`, fullPage: true });

    // The Issues tab is the board itself, fixed to this project.
    await page.getByRole("tab", { name: "Tasks", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/launch\?tab=tasks$/);
    const board = page.locator(".backlog-page--project");
    await expect(board).toBeVisible();
    await expect(board.locator(".sec-rail")).toHaveCount(0);
    await expect(board.getByRole("link", { name: "Write the release brief", exact: true })).toBeVisible();
    await expect(board.getByText("Another project's task")).toHaveCount(0);
    if (!mobile) {
      const statuses = board.getByRole("navigation", { name: "Status", exact: true });
      await page.setViewportSize({ width: 1100, height: 900 });
      await expect(statuses).toHaveAttribute("data-more-end");
      // Let the resize observer reveal the active tab before scrolling by hand.
      await statuses.evaluate(async element => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        element.scrollLeft = element.scrollWidth;
      });
      await expect(statuses.getByRole("button", { name: /^Cancelled/ })).toBeInViewport({ ratio: 1 });
      await expect(statuses).toHaveAttribute("data-more-start");
      await expect(statuses).not.toHaveAttribute("data-more-end");

      await page.setViewportSize({ width: 1800, height: 900 });
      await expect(statuses).not.toHaveAttribute("data-more-start");
      await expect(statuses).not.toHaveAttribute("data-more-end");
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    // On a phone the view toggle rides the one top bar (MobileTopbarSlot), not
    // the board header; the page holds exactly one either way.
    await page.getByRole("button", { name: "Board", exact: true }).click();
    // The board header is controls only: no metrics, and the lanes name each status.
    await expect(board.locator(".backlog-stats")).toHaveCount(0);
    await expect(board.locator(".backlog-project-status")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/project-tasks-board-${view}.png`, fullPage: true });
    await page.getByRole("button", { name: "List", exact: true }).click();

    // A new task is created into this project without choosing one.
    // Page actions sit in the phone's top bar, in the board header otherwise.
    const actions = mobile ? page.locator(".mobile-topbar") : board;
    await actions.getByRole("button", { name: "New task", exact: true }).first().click();
    const form = page.getByRole("dialog", { name: "New task", exact: true });
    await form.getByRole("textbox", { name: "Goal", exact: true }).fill("Prepare release notes");
    await form.getByRole("button", { name: "Create task", exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(created[0]).toMatchObject({ title: "Prepare release notes", projectId: "launch" });

    // A record opens as a drawer over the project, not on the backlog route.
    await board.getByRole("link", { name: "Write the release brief", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/launch\?task=task_0abcdef$/);
    await expect(page.getByRole("tab", { name: "Activity", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/launch\?task=task_0abcdef&recordTab=artifacts$/);
    // The modal drawer hides the page beneath it; the board's tab stays chosen.
    await expect(page.getByRole("tab", { name: "Tasks", exact: true, includeHidden: true })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: `test-results/project-task-record-${view}.png` });

    // A deep link to a record's tab lands on the same drawer; the retired
    // "workspace" id resolves to the Files tab.
    await page.goto("/projects/launch?task=task_0abcdef&recordTab=workspace");
    await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveAttribute("aria-selected", "true", { timeout: startupTimeout });
    await expect(page).toHaveURL(/\/projects\/launch\?task=task_0abcdef&recordTab=artifacts$/);
  });
}

for (const [mobile, theme] of projectViews) {
  test(`agent proposals live on the Dashboard (${mobile ? "mobile" : "desktop"}, ${theme})`, { tag: "@visual" }, async ({ page }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const stamp = "2026-09-01T00:00:00Z";
    let project: Record<string, unknown> = {
      id: "launch", name: "Autumn launch", context: "- Ship on Fridays", ownerUserId: "u", computerId: "c", enabled: true,
      members: [{ agentId: "lead", role: "lead", enabled: true }], leadAgentId: "lead", version: 3,
      workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp,
      contextSuggestions: [
        { id: "s1", text: "Release notes go in CHANGELOG.md", evidence: "Two runs wrote them elsewhere", threadId: "th", runId: "r1" },
        { id: "s2", text: "Use the staging computer for previews", threadId: "th", runId: "r2" },
      ],
    };
    const task = { id: "task_1abcdef", title: "Resolve the deployment issue", projectId: "launch", status: "blocked", workflowStage: "running",
      description: "", priority: "normal", isRoutine: false, linkedSessionIds: [], ownerUserId: "u", createdAt: stamp, updatedAt: stamp };
    const patches: Array<Record<string, unknown>> = [];
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { sessions: [], agents: [], teams: [], nodes: [], projects: [project], tasks: [task], sandboxes: [], skills: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme, language: "en" } };
      if (path.endsWith("/projects/launch") && route.request().method() === "PATCH") {
        const input = route.request().postDataJSON();
        patches.push(input);
        const resolved: string[] = input.resolveContextSuggestions ?? [];
        project = {
          ...project,
          ...(input.context === undefined ? {} : { context: input.context }),
          contextSuggestions: (project.contextSuggestions as Array<{ id: string }>).filter((item) => !resolved.includes(item.id)),
          version: (project.version as number) + 1,
        };
        body = { project };
      } else if (path.endsWith("/projects/launch")) body = { project };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });

    await openProjectDashboard(page, theme);
    const suggestions = page.getByRole("region", { name: /Suggested by your agents/ });
    await expect(suggestions).toBeVisible();
    // The lead agent manages the project; the dashboard offers no separate ask panel.
    await expect(page.getByRole("heading", { name: "Ask an agent", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Needs attention", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await compareAppearance(suggestions, `suggestions-${mobile ? "mobile" : "desktop"}-${theme}`);
    await page.screenshot({ path: `test-results/project-dashboard-proposals-${mobile ? "mobile" : "desktop"}-${theme}.png`, fullPage: true });

    // Adopting commits at once: the line joins the context in the same
    // revision that resolves the suggestion. Dismissing only resolves.
    await suggestions.getByRole("button", { name: "Add to context", exact: true }).first().click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toEqual({
      expectedVersion: 3,
      resolveContextSuggestions: ["s1"],
      context: "- Ship on Fridays\n- Release notes go in CHANGELOG.md",
    });
    await expect(suggestions.getByText("Release notes go in CHANGELOG.md")).toHaveCount(0);
    await suggestions.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect.poll(() => patches.length).toBe(2);
    expect(patches[1]).toEqual({ expectedVersion: 4, resolveContextSuggestions: ["s2"] });
    await expect(suggestions).toHaveCount(0);

    // Settings keeps the brief and the danger zone; proposals left it.
    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("form", { name: "Details", exact: true })).toBeVisible();
  });
}

test("a Computer Task draft does not require a Project", async ({ page }) => {
  const tasks: Record<string, unknown>[] = [];
  const node = { id: "draft-computer", userId: "u", online: true, stale: false, status: "ready", agents: {}, activeRuns: [] };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [], agents: [], teams: [], nodes: [node], projects: [], tasks, sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/tasks") && route.request().method() === "POST") {
      const input = route.request().postDataJSON();
      tasks.push({ ...input, id: "draft", ownerUserId: "u", description: "", priority: "normal", events: [], activity: [], isRoutine: false, status: "backlog", linkedSessionIds: [], createdAt: "2026-09-01", updatedAt: "2026-09-01" });
      body = tasks[0];
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/computers/node%3Adraft-computer/tasks");
  await page.getByRole("button", { name: "New task", exact: true }).first().click();
  const form = page.getByRole("dialog", { name: "New task", exact: true });
  await form.getByRole("textbox", { name: "Goal", exact: true }).fill("Keep this draft");
  await expect(form.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
  await form.getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page.getByRole("link", { name: "Keep this draft", exact: true })).toBeVisible();
  expect(tasks[0].computerId).toBe("node:draft-computer");
  expect(tasks[0].projectId).toBeUndefined();
});

for (const mobile of [false, true]) {
  test(`Task conversation stays in its Project (${mobile ? "mobile" : "desktop"})`, async ({ page }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const stamp = "2026-09-01T00:00:00Z";
    const project = { id: "p", name: "Launch", ownerUserId: "u", computerId: "c", enabled: true, members: [], leadAgentId: null, version: 1, workspaceLayout: "project", createdAt: stamp, updatedAt: stamp };
    const session = { id: "s", title: "Release discussion", taskGoal: "Write release notes", projectId: "p", workspacePath: "/workspace", ownerUserId: "u", participants: ["human"], status: "completed", phase: "created", createdAt: stamp, updatedAt: stamp, agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [], eventCount: 0, artifactCount: 0, runCount: 0 };
    const task = { id: "t", title: "Release notes", projectId: "p", status: "done", workflowStage: "done", description: "", priority: "normal", isRoutine: false, linkedSessionIds: ["s"], ownerUserId: "u", createdAt: stamp, updatedAt: stamp, events: [], activity: [] };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { sessions: [session], tasks: [task], projects: [project], agents: [], teams: [], nodes: [], sandboxes: [], skills: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en" } };
      if (path.endsWith("/threads/s")) body = session;
      if (path.endsWith("/queue")) body = { messages: [], paused: false };
      if (path.endsWith("/tasks/t")) body = task;
      if (path.endsWith("/events")) body = { events: [] };
      if (path.endsWith("/runs")) body = { runs: [{ ...task, taskId: "t", latestSessionId: "s", startedAt: stamp, endedAt: stamp, artifactCount: 0 }] };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto("/projects/p");
    if (mobile) await page.getByRole("button", { name: "Projects", exact: true }).click();
    const projectList = page.locator("#thread-panel");
    const projectRow = projectList.getByRole("button", { name: "Launch · 0 agents", exact: true });
    await expect(projectRow).toBeVisible();
    if (!mobile) await expect(projectRow).toHaveAttribute("aria-current", "page");
    await expect(projectList.getByText("Release discussion", { exact: true })).toHaveCount(0);
    await page.goto("/projects/p/threads/s");
    await expect(page).toHaveURL(/\/projects\/p\/threads\/s$/);
    await expect(page.locator("#chat-panel")).toBeVisible();
    await page.reload();
    await expect(page.locator("#chat-panel")).toBeVisible();
    // Legacy task-thread links resolve to the Project Thread. Global record
    // links stay global; an explicit Project record opens over its board.
    await page.goto("/tasks/t/threads/s?project=p");
    await expect(page).toHaveURL(/\/projects\/p\/threads\/s\?fileTask=t$/);
    await page.goto("/tasks/t?project=p");
    await expect(page).toHaveURL(/\/tasks\/t\?project=p$/);
    await expect(page.getByRole("dialog").getByRole("heading", { name: "Release notes", exact: true })).toBeVisible();
    await page.goto("/projects/p?task=t");
    await expect(page).toHaveURL(url => url.pathname === "/projects/p" && url.searchParams.get("task") === "t");
    await expect(page.getByRole("dialog").getByRole("heading", { name: "Release notes", exact: true })).toBeVisible();
    await page.goto("/projects/p/new");
    await expect(page).toHaveURL(/\/projects\/p\/new$/);
    await expect(page.locator("form.composer")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

/* Global work destinations remain stable even when a Project owns the active Thread. */
test("sidenav work links open global collections from a Project", async ({ page }) => {
  const stamp = "2026-09-01T00:00:00Z";
  const project = { id: "p", name: "Launch", ownerUserId: "u", computerId: "c", enabled: true, members: [], leadAgentId: null, version: 1, workspaceLayout: "project", createdAt: stamp, updatedAt: stamp };
  const room = { id: "s", title: "Release discussion", taskGoal: "Write release notes", projectId: "p", workspacePath: "/workspace", ownerUserId: "u", participants: ["human"], status: "completed", phase: "created", createdAt: stamp, updatedAt: stamp, agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [], eventCount: 0, artifactCount: 0, runCount: 0 };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [room], tasks: [], projects: [project], agents: [], teams: [], nodes: [], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/threads/s")) body = room;
    if (path.endsWith("/queue")) body = { messages: [], paused: false };
    if (path.endsWith("/events")) body = { events: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/projects/p?tab=tasks");
  await expect(page.getByRole("tabpanel", { name: "Tasks", exact: true })).toBeVisible();
  await page.locator('[data-nav="threads"]').click();
  await expect(page).toHaveURL(/\/threads$/);
  await expect(page.locator('[data-nav="backlog"]')).toHaveAttribute("href", "/tasks");
  await expect(page.locator('[data-nav="routine"]')).toHaveAttribute("href", "/automations");
});

test("renaming without a runtime node recovers from a concurrent project edit", async ({ page }) => {
  const stamp = "2026-09-01T00:00:00Z";
  let project = { id: "edit-project", name: "Original project", ownerUserId: "u", computerId: "node:gone",
    enabled: true, members: [], leadAgentId: null, version: 1, workspaceLayout: "project",
    workspaceSubpath: "projects/edit-project", createdAt: stamp, updatedAt: stamp };
  const patches: Array<{ expectedVersion: number; name: string }> = [];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let status = 200;
    let body: unknown = { sessions: [], agents: [], teams: [], nodes: [], projects: [project], tasks: [], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Editor", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/projects/edit-project")) {
      if (route.request().method() === "PATCH") {
        const input = route.request().postDataJSON();
        patches.push(input);
        if (patches.length === 1) {
          project = { ...project, name: "Concurrent name", version: 2 };
          status = 409;
          body = { detail: "project_version_conflict" };
        } else {
          expect(input.expectedVersion).toBe(2);
          project = { ...project, name: input.name, version: 3 };
          body = { project };
        }
      } else body = { project };
    }
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/projects/edit-project");
  // Settings is a tab on the project now, not a drawer over it.
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/edit-project\?tab=settings$/);
  const editor = page.getByRole("form", { name: "Details", exact: true });
  await editor.getByRole("textbox", { name: "Project name", exact: true }).fill("My project name");
  await editor.getByRole("button", { name: "Save project", exact: true }).click();
  const conflict = page.getByRole("alertdialog", { name: "Project changed", exact: true });
  await expect(conflict).toContainText("Concurrent name");
  await expect(page.locator('input[name="project-name"]')).toHaveValue("My project name");
  await expect(page.getByRole("region", { name: "Notifications" }).getByRole("dialog")).toHaveCount(0);
  await conflict.getByRole("button", { name: "Save my changes", exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Save project", exact: true })).toBeDisabled();
  await expect(page.getByRole("heading", { name: "My project name", exact: true })).toBeVisible();
  expect(patches).toEqual([{ expectedVersion: 1, name: "My project name" }, { expectedVersion: 2, name: "My project name" }]);
});

test("edits a task's priority, status and due date from its row", async ({ page }) => {
  // Priority and due columns appear when the Project's task pane has room.
  await page.setViewportSize({ width: 1920, height: 1080 });
  const stamp = "2026-09-01T00:00:00Z";
  const project = { id: "launch", name: "Autumn launch", ownerUserId: "u", computerId: "c", enabled: true,
    members: [{ agentId: "agent-atlas", enabled: true, role: "implementer", responsibilities: "Deliver" }],
    leadAgentId: "agent-atlas", version: 1, workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp };
  const task = { id: "task_0abcdef", title: "Write the release brief", projectId: "launch", status: "backlog", workflowStage: "backlog",
    description: "", priority: "normal", isRoutine: false,
    linkedSessionIds: [], ownerUserId: "u", createdAt: stamp, updatedAt: stamp };
  // Only the enabled Project Agent is offered, even when another Agent shares its Computer.
  const atlas = { id: "agent-atlas", displayName: "Atlas", executorKind: "codex", enabled: true, availability: "ready",
    placements: [{ computerId: "c", desiredState: "active" }], deletedAt: null, createdAt: stamp, updatedAt: stamp };
  const outsider = { ...atlas, id: "agent-outsider", displayName: "Neighbour" };
  const patches: Array<Record<string, unknown>> = [];
  const workflowReads: string[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname: path, search } = new URL(request.url());
    let body: unknown = { sessions: [], agents: [atlas, outsider], teams: [], nodes: [], projects: [project], tasks: [task], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/workflows")) {
      workflowReads.push(search);
      body = { workflows: [{ id: "release", name: "Release brief", projectId: project.id, enabled: true, stepAgentIds: [atlas.id] }] };
    }
    if (path.endsWith(`/tasks/${task.id}`) && request.method() === "PATCH") {
      const input = request.postDataJSON();
      patches.push(input);
      Object.assign(task, input, input.status ? { workflowStage: input.status } : {});
      body = { ...task, activity: [], events: [] };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });

  await page.goto("/projects/launch?tab=tasks");
  const row = page.getByRole("row").filter({ hasText: task.title });
  await expect(row).toBeVisible();

  await row.getByRole("button", { name: /^Priority: Normal/ }).click();
  await page.getByRole("menuitem", { name: "High", exact: true }).click();
  await expect(row.getByRole("button", { name: /^Priority: High/ })).toBeVisible();

  await row.getByRole("button", { name: /^Status: Backlog/ }).click();
  // A task that never started cannot jump to review or completion.
  await expect(page.getByRole("menuitem", { name: "Completed", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: "test-results/project-tasks-inline-status-menu.png", clip: { x: 432, y: 320, width: 640, height: 300 } });
  await page.getByRole("menuitem", { name: "Ready", exact: true }).click();
  await expect(row.getByRole("button", { name: /^Status: Ready/ })).toBeVisible();

  await row.hover();
  await row.getByRole("button", { name: "Set due date", exact: true }).click();
  await page.getByRole("grid").getByRole("button").filter({ hasText: /^15$/ }).first().click();
  // After the 15th, this same saved date is correctly announced as overdue.
  await expect(row.getByRole("button", { name: /^(?:Due |Overdue, was due )/ })).toBeVisible();
  // The assignee is the row's own chip; the shared roster picker opens from it.
  expect(workflowReads).toEqual([]);
  await row.getByRole("combobox", { name: /^Assignee: Unassigned/ }).click();
  await page.getByRole("radio", { name: /^Workflows/ }).click();
  await expect(page.getByRole("option", { name: "Release brief Custom", exact: true })).toBeVisible();
  expect(workflowReads).toEqual(["?view=choices&projectId=launch"]);
  await page.getByRole("radio", { name: /^Agents/ }).click();
  await expect(page.getByRole("option", { name: /Neighbour/ })).toHaveCount(0);
  await page.screenshot({ path: "test-results/project-tasks-inline-assignee.png", clip: { x: 900, y: 320, width: 540, height: 360 } });
  await page.getByRole("option", { name: /Atlas/ }).click();
  await expect(row.getByRole("combobox", { name: /^Assignee: Atlas/ })).toBeVisible();
  await page.screenshot({ path: "test-results/project-tasks-inline-edit.png" });

  expect(patches).toEqual([
    { priority: "high" },
    { status: "assigned" },
    { dueDate: expect.stringMatching(/^\d{4}-\d{2}-15$/) },
    { assignedAgentId: "agent-atlas", assignedTeamId: null, assignedWorkflowId: null, collaborationStyle: "" },
  ]);
});

for (const width of [1440, 390]) {
  test(`Task properties stay together and priority edits can retry (${width}px)`, async ({ page }, testInfo) => {
    const stamp = "2026-12-11T00:00:00Z";
    let task = {
      id: "metadata-task", title: "Consolidate task properties", description: "Task body remains readable",
      status: "backlog", priority: "normal", isRoutine: false, ownerUserId: "u", assigneeUserId: "u",
      tags: ["interface"], creatorDisplayName: "Task owner", permissionMode: "ask", acceptancePolicy: "human",
      linkedSessionIds: [], events: [], activity: [], createdAt: stamp, updatedAt: stamp,
    };
    let attempts = 0;
    await page.route("**/api/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let body: unknown = { tasks: [task], projects: [], nodes: [], agents: [], teams: [], sessions: [], events: [], runs: [], files: [], artifacts: [], grants: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Owner", role: "user", language: "en", theme: "light" } };
      else if (path.endsWith(`/tasks/${task.id}`)) {
        if (request.method() === "PATCH") {
          attempts++;
          if (attempts === 1) {
            await route.fulfill({ status: 503, json: { error: "Temporary failure" } });
            return;
          }
          task = { ...task, ...request.postDataJSON() };
        }
        body = task;
      }
      await route.fulfill({ json: body });
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks/${task.id}`);
    const panel = page.locator("#task-record-panel");
    const aside = panel.locator(".record-layout-aside");
    await expect(aside.getByText("Task owner", { exact: true })).toBeVisible();
    await expect(aside.getByText("interface", { exact: true })).toBeVisible();
    const definition = panel.getByRole("tab", { name: "Definition", exact: true });
    await definition.click();
    const definitionPanel = panel.getByRole("tabpanel", { name: "Definition", exact: true });
    await expect(definitionPanel).toContainText(task.description);
    await expect(definitionPanel).not.toContainText("Task owner");
    const bodyBox = await panel.locator(".workspace-body").boundingBox();
    const asideBox = await aside.boundingBox();
    expect(bodyBox).toBeTruthy();
    expect(asideBox).toBeTruthy();
    if (width > 768) expect(asideBox!.x).toBeGreaterThan(bodyBox!.x);
    else {
      expect(asideBox!.height).toBeLessThanOrEqual(361);
      expect(bodyBox!.y).toBeGreaterThanOrEqual(asideBox!.y + asideBox!.height - 1);
    }
    const priority = aside.locator(".record-band-cell").filter({ has: page.locator("dt", { hasText: /^Priority$/ }) });
    await priority.getByRole("button").click();
    await page.getByRole("menuitem", { name: /High/ }).click();
    await expect.poll(() => attempts).toBe(1);
    await expect(priority).toContainText("Normal");
    await priority.getByRole("button").click();
    await page.getByRole("menuitem", { name: /High/ }).click();
    await expect.poll(() => attempts).toBe(2);
    await expect(priority).toContainText("High");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`task-properties-${width}.png`) });
  });
}

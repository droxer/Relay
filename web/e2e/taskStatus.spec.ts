import { expect, test, type Page } from "@playwright/test";

/* A task thread. Its status changes (Ready, started, sent to review,
   accepted) used to be centred dividers between the turns; they now open
   from the header's task chip, and work waiting on a person docks a one-line
   bar on the composer. */
const at = (minute: number) => `2026-10-18T08:${String(minute).padStart(2, "0")}:00.000Z`;
const computerId = "device:u:host";
const agent = {
  id: "agt_james", displayName: "James", executorKind: "claude", defaultRole: "implementer", supervisorUserId: "u",
  enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null, createdAt: at(0), updatedAt: at(0),
  placements: [{ id: "placement-james", agentId: "agt_james", computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
};
const node = { id: "node", userId: "u", workspaceId: "host", computerId, displayName: "Relay Dev", activeRuns: [],
  online: true, stale: false, status: "ready", agents: { claude: "ready" }, capabilities: ["thread-workspaces", "task-workspaces"] };
const said = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Harness engineering is the practice of building the environment an agent works in: tools, context, permissions, and checks." }] } });
const session = {
  id: "harness-thread", title: "What is harness engineering", taskGoal: "What is harness engineering", workspacePath: "/workspace",
  computerId, daemonNodeId: "node", ownerUserId: "u", ownerAgentId: agent.id, participants: ["human"], status: "completed", phase: "completed",
  createdAt: at(54), updatedAt: at(55),
  agentRuns: [{ id: "run-1", agent: "claude", logicalAgentId: agent.id, status: "completed", startedAt: at(54), completedAt: at(54), artifactIds: [] }],
  artifacts: [], decisions: [],
  events: [
    { id: "e1", type: "agent.started", sessionId: "harness-thread", timestamp: at(54), runId: "run-1", agent: "claude", logicalAgentId: agent.id },
    { id: "e2", type: "agent.output", sessionId: "harness-thread", timestamp: at(54), runId: "run-1", agent: "claude", stream: "stdout", text: `${said}\n` },
    { id: "e3", type: "agent.completed", sessionId: "harness-thread", timestamp: at(54), runId: "run-1", agent: "claude", status: "completed", exitCode: 0 },
  ],
  eventCount: 3, artifactCount: 0, runCount: 1,
};
const task = {
  id: "harness-task", number: 3, title: "What is harness engineering", description: "", priority: "normal", status: "done", startedAt: at(54),
  isRoutine: false, linkedSessionIds: [session.id], ownerUserId: "u", assignedAgentId: agent.id, createdAt: at(53), updatedAt: at(55),
  events: [], activity: [],
};
const taskEvents = [
  { id: "t1", type: "task.status", taskId: task.id, timestamp: "2026-10-18T08:53:59.000Z", status: "assigned", actorUserId: "u" },
  { id: "t2", type: "task.status", taskId: task.id, timestamp: "2026-10-18T08:54:01.000Z", status: "running" },
  { id: "t3", type: "task.status", taskId: task.id, timestamp: "2026-10-18T08:54:50.000Z", status: "review" },
  { id: "t4", type: "task.status", taskId: task.id, timestamp: at(55), status: "done", actorUserId: "u" },
];

type Theme = "light" | "dark";

async function serve(page: Page, theme: Theme, status: "done" | "review" | "blocked", staleFirst = false) {
  const current = status === "blocked"
    ? { ...task, status, blockerReason: "Waiting for the production credentials to be rotated before the deploy can continue" }
    : { ...task, status, acceptancePolicy: status === "review" ? "human" : "automatic" };
  const events = status === "done" ? taskEvents : taskEvents.slice(0, 3);
  const patches: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let body: unknown = { sessions: [session], agents: [agent], teams: [], tasks: [current], nodes: [node], projects: [], sandboxes: [], skills: [], files: [], entries: [] };
    if (path.endsWith("/queue")) body = { messages: [], paused: false };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme, language: "en" } };
    if (path.endsWith(`/threads/${session.id}`)) body = session;
    if (path.endsWith(`/threads/${session.id}/events`)) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      return;
    }
    if (path.endsWith(`/tasks/${task.id}`)) {
      if (request.method() === "PATCH") {
        patches.push(JSON.parse(request.postData() ?? "{}"));
        if (staleFirst && patches.length === 1) {
          await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ detail: "task_review_changed" }) });
          return;
        }
      }
      if (request.method() === "PATCH") Object.assign(current, { status: "done", workflowStage: "done", updatedAt: at(56) });
      body = current;
    }
    if (path.endsWith(`/tasks/${task.id}/review`)) body = {
      taskId: task.id, revision: (patches.length ? "b" : "a").repeat(64), status: "review", canAccept: true,
      goal: task.title, description: "Explain the tools, context, permissions, and checks.", sessionId: session.id, roundId: "round-1",
      criteria: ["Explain the role of checks"], verification: "not_recorded", missing: ["verification"],
      reports: [{ runId: "run-1", agent: "claude", agentId: agent.id, role: "implementer", status: "completed", exitCode: 0,
        completedAt: at(55), workStatus: "done", note: "Delivered the explanation.", evidence: ["Reviewed the explanation for completeness."], findings: [], outputTruncated: false }],
      artifacts: [],
    };
    if (path.endsWith("/runs")) body = { taskId: task.id, runs: [] };
    if (path.endsWith(`/tasks/${task.id}/events`)) body = { events };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return patches;
}

for (const width of [1440, 390]) {
  test(`a task reply folds reasoning and tools together at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, "light", "done");
    const thinking = JSON.stringify({ type: "stream_event", event: {
      type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Check the project files" },
    } });
    const work = JSON.stringify({ type: "assistant", message: { content: [
      { type: "tool_use", id: "tool_1", name: "Read", input: { file_path: "README.md" } },
    ] } });
    await page.route(url => url.pathname === `/api/v1/threads/${session.id}`, route => route.fulfill({ json: {
      ...session,
      events: session.events.map(event => event.id === "e2" ? { ...event, text: `${thinking}\n${work}\n${said}\n` } : event),
    } }));
    await page.goto(`/threads/${session.id}`);
    const row = page.locator(".agent-activity-header");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await expect(row).toHaveCSS("border-top-width", "0px");
    await expect(page.locator(".agent-text")).toContainText("Harness engineering");
    if (width <= 820) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await row.press("Enter");
    await expect(page.locator(".agent-thinking-body")).toContainText("Check the project files");
    await expect(page.locator(".agent-tool")).toContainText("README.md");
    await row.press("Space");
    await expect(row).toHaveAttribute("aria-expanded", "false");
  });

  test(`a task reply shows one progress cue at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, "light", "done");
    let acceptReply!: () => void;
    const accepted = new Promise<void>(resolve => { acceptReply = resolve; });
    let queued: unknown = session;
    await page.route(url => url.pathname === `/api/v1/threads/${session.id}`, route => route.fulfill({ json: queued }));
    await page.route(url => url.pathname.endsWith(`/threads/${session.id}/messages`), async route => {
      const { text, userMessageId } = route.request().postDataJSON();
      await accepted;
      const newRun = { ...session.events[0], id: "e5", runId: "run-2", timestamp: at(56) };
      queued = {
        ...session,
        status: "running",
        updatedAt: at(56),
        execution: { phase: "queued", computerOnline: true, queueWaitConfirmed: false },
        agentRuns: [...session.agentRuns, { id: newRun.runId, agent: "claude", logicalAgentId: agent.id, status: "running", startedAt: at(56), artifactIds: [] }],
        events: [...session.events, { id: userMessageId, type: "user.message", timestamp: at(56), text }, newRun],
        eventCount: 5,
        runCount: 2,
      };
      await route.fulfill({ json: queued });
    });
    await page.goto(`/threads/${session.id}`);
    const transcript = page.getByRole("log");
    await expect(transcript).toContainText("Harness engineering is the practice");
    await page.locator("textarea").fill("Add an example for a new project");
    await page.getByRole("button", { name: "Send", exact: true }).click();

    const starting = transcript.getByText("Sending…", { exact: true });
    const working = transcript.getByText("Working…", { exact: true });
    try {
      await expect(starting).toBeVisible();
      await expect(transcript.getByRole("status").filter({ hasText: "Sending…" })).toHaveCount(1);
      await expect(working).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("reply-starting.png") });
    } finally {
      acceptReply();
    }
    await expect(working).toBeVisible();
    await page.reload();
    await expect(working).toBeVisible();
    await expect(starting).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`a task thread keeps its status moves behind the header chip (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, theme, "done");
    await page.goto(`/threads/${session.id}`);

    const transcript = page.getByRole("log");
    await expect(transcript).toContainText("Harness engineering is the practice");
    await expect(transcript).not.toContainText("Sent to review");
    // Nothing waits on a person, so nothing docks on the composer.
    await expect(page.locator(".task-action-bar")).toHaveCount(0);

    await page.getByRole("button", { name: /#3/ }).click();
    const status = page.getByRole("region", { name: "Task status" });
    await expect(status.locator(".task-status-now")).toHaveText("Completed");
    await expect(status.getByRole("listitem")).toHaveText([
      /Ready to start.*by you/,
      // Each move carries its time ("Oct 18, 04:54 PM"); only that one follows.
      /Work started.*\d{2}:\d{2}/,
      /Sent to review.*\d{2}:\d{2}/,
      /Accepted.*by you/,
    ]);
    await expect(status.getByRole("link", { name: "#3" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`task-status-popover-${theme}.png`) });
  });
}

test("work in review docks a revision-bound review on the composer", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const patches = await serve(page, "dark", "review");
  await page.goto(`/threads/${session.id}`);

  const bar = page.getByRole("region", { name: "Review task result" });
  // The compact panel keeps decisions visible and opens evidence on demand.
  await expect(bar.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  await bar.locator("summary").click();
  await expect(bar.locator(".task-review-report")).toContainText("Delivered the explanation.");
  await expect(bar).toContainText("Agent-reported evidence");
  await expect(bar).toContainText("no independently recorded check results");
  await bar.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await page.screenshot({ path: testInfo.outputPath("task-action-bar-review.png") });

  await bar.getByRole("button", { name: "Request changes" }).click();
  await expect(page.getByRole("textbox").first()).toBeFocused();
  await bar.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => patches).toEqual([{ status: "done", reviewRevision: "a".repeat(64) }]);
});

test("a changed review requires explicit refresh before acceptance", async ({ page }) => {
  const patches = await serve(page, "dark", "review", true);
  await page.goto(`/threads/${session.id}`);
  const review = page.getByRole("region", { name: "Review task result" });
  await review.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(review.getByRole("alert")).toContainText("The work changed");
  await expect(review.getByRole("button", { name: "Accept", exact: true })).toBeDisabled();
  await review.getByRole("button", { name: "Refresh review" }).click();
  await expect(review.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();
  await review.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => patches).toEqual([
    { status: "done", reviewRevision: "a".repeat(64) },
    { status: "done", reviewRevision: "b".repeat(64) },
  ]);
});

for (const [theme, width] of [["light", 1440], ["dark", 390]] as const) {
  test(`automatic task keeps its timeline without review diagnostics (${theme}, ${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, theme, "done");
    await page.route(`**/tasks/${task.id}/events*`, route => route.fulfill({ json: {
      events: [...taskEvents.slice(0, 2), {
        id: "diagnostic", type: "task.activity", taskId: task.id, timestamp: at(54),
        activity: { message: "Closed out without a round verdict: the agent's .relay/round-result.json was rejected because it was stale." },
      }, { ...taskEvents[3], reason: "Assignments completed." }],
    } }));
    await page.goto(`/tasks/${task.id}?tab=activity`);
    await expect(page.locator(".record-timeline")).toContainText("Assignments completed.");
    await expect(page.locator(".record-timeline")).not.toContainText("round-result.json");
    await expect(page.locator(".task-review")).toHaveCount(0);
    await expect(page.getByText("Task acceptance", { exact: true })).toHaveCount(0);
  });

  test(`task record exposes the review and output uncertainty (${theme}, ${width})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, theme, "review");
    await page.goto(`/tasks/${task.id}`);
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const review = page.getByRole("region", { name: "Review task result" });
    await expect(review.getByText("Delivered the explanation.")).toBeVisible();
    await expect(review.getByText("Agent-reported evidence")).toBeVisible();
    await expect(review.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await expect(review.getByText(/No output snapshots/)).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator("#task-record-panel").evaluate((el) => Promise.all(el.getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished)));
    await page.screenshot({ path: testInfo.outputPath(`task-review-${theme}-${width}.png`), fullPage: true });
  });
}

for (const status of ["blocked", "review"] as const) {
  test(`a ${status} task bar on the composer stays inside a phone viewport`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await serve(page, "dark", status);
    await page.goto(`/threads/${session.id}`);

    const bar = page.locator(status === "blocked" ? ".task-action-bar" : ".task-review--compact");
    await expect(bar).toBeVisible();
    const box = await bar.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    for (const button of await bar.getByRole("button").all()) {
      const rect = await button.boundingBox();
      expect(rect && rect.x >= 0 && rect.x + rect.width <= 390).toBe(true);
    }
  });
}

for (const [surface, path, width] of [["detail", `/tasks/${task.id}`, 390], ["list", "/tasks", 1440]] as const) {
  test(`completing from the ${surface} status menu requires acceptance and synchronizes the task`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const patches = await serve(page, "light", "review", true);
    await page.goto(path);
    await page.getByRole("button", { name: /^Status: In review\./ }).click();
    await page.getByRole("menuitem", { name: "Completed", exact: true }).click();
    const dialog = page.getByRole("dialog").filter({ has: page.locator(".task-review") });
    await expect(dialog.getByText("Delivered the explanation.")).toBeVisible();
    expect(patches).toEqual([]);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`acceptance-${surface}.png`) });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(patches).toEqual([]);
    await page.getByRole("button", { name: /^Status: In review\./ }).click();
    await page.getByRole("menuitem", { name: "Completed", exact: true }).click();
    await dialog.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("The work changed");
    await expect(dialog.getByRole("button", { name: "Accept", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "Refresh review" }).click();
    await dialog.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    if (surface === "list") await page.getByRole("button", { name: "Recently completed 1", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Status: Completed\./ })).toBeVisible();
    expect(patches).toEqual([{ status: "done", reviewRevision: "a".repeat(64) }, { status: "done", reviewRevision: "b".repeat(64) }]);
    await page.reload();
    if (surface === "list") await page.getByRole("button", { name: "Recently completed 1", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Status: Completed\./ })).toBeVisible();
  });
}

test("a blocked task loads recovery styles without visiting a Thread", { tag: "@layout" }, async ({ page }) => {
  await serve(page, "light", "blocked");
  await page.goto(`/tasks/${task.id}?tab=activity`);
  const panel = page.locator("#task-record-panel .blocker-panel");
  await expect(panel).toContainText("Waiting for the production credentials", { timeout: 15_000 });
  await expect(panel).toHaveCSS("display", "grid");
  await expect(panel).toHaveCSS("border-top-style", "solid");
});

test("task timeline opens directly and wraps long blockers on legacy Activity links", async ({ page }) => {
  await serve(page, "light", "blocked");
  const reason = "Waiting for approval\n" + "x".repeat(180);
  await page.route(`**/tasks/${task.id}/events*`, route => route.fulfill({ json: {
    events: [...taskEvents.slice(0, 2), { id: "blocked", type: "task.status", taskId: task.id, timestamp: at(55), status: "blocked", reason }],
  } }));
  const path = `/tasks/${task.id}`;
  await page.goto(`${path}?tab=activity`);
  const timeline = page.getByRole("region", { name: "Task timeline" });
  await expect(timeline.getByRole("listitem")).toHaveCount(3);
  await expect(page).toHaveURL(path);
  const detail = timeline.locator(".record-timeline-detail");
  await expect(detail).toBeVisible();
  await expect(detail).toHaveText(reason);
  await expect(detail).toHaveCSS("border-left-width", "2px");
  expect(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("tab", { name: "Definition", exact: true }).click();
  await expect(page).toHaveURL(`${path}?tab=definition`);
  await page.goBack();
  await expect(timeline).toBeVisible();
});

test("execution files preview a design from the producing thread only in its task", async ({ page }) => {
  await serve(page, "light", "done");
  const design = {
    id: "design", sessionId: "earlier", kind: "workspace_file", title: "design.html",
    contentType: "text/html", path: "design.html", createdAt: at(51), agentRunId: "older-run",
  };
  await page.route("**/tasks/harness-task/artifacts", route =>
    route.fulfill({ json: { taskId: task.id, artifacts: [design] } }));
  await page.route("**/threads/earlier/artifacts/design*", route =>
    route.fulfill({ contentType: "text/html", body: "<h1>Approved design</h1>" }));
  await page.goto(`/tasks/${task.id}/threads/${session.id}`);
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  await page.locator('[data-artifact-id="design"]').click();
  await expect(page.frameLocator('iframe[title="design.html"]').getByRole("heading")).toHaveText("Approved design");
  await expect(page.locator(".artifact-preview-header a[download]")).toHaveAttribute("href", /threads\/earlier\/artifacts\/design/);
  await page.goto(`/threads/${session.id}`);
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  await expect(page.locator(".thread-space-empty")).toBeVisible();
  await expect(page.locator('[data-artifact-id="design"]')).toHaveCount(0);
});

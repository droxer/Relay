import { test, expect, type Page } from "@playwright/test";

const now = new Date().toISOString();
const executionFor = (reason: string) => ({ phase: "recovery_required", blockingReason: reason, canDelete: false, executionConfirmed: false, deletionRequested: false, lastConfirmedAt: null, nextRecoveryAt: null });
const sessionFor = (reason: string) => ({ id: "recovery-thread", title: "Recovery thread", taskGoal: "Recover execution", workspacePath: "/workspace", computerId: "computer-1", ownerUserId: "review-user", participants: ["human"], status: "failed", phase: "created", createdAt: now, updatedAt: now, agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [], eventCount: 0, artifactCount: 0, runCount: 0, execution: executionFor(reason) });

async function serveRecoveryThread(page: Page, reason: string, phase = "recovery_required", detail: { computerOnline?: boolean; deletionRequested?: boolean } = {}, nodes: object[] = []): Promise<string[]> {
  const session = sessionFor(reason);
  session.execution.phase = phase;
  Object.assign(session.execution, detail);
  const writes: string[] = [];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [session], agents: [], teams: [], tasks: [], nodes, projects: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/threads/recovery-thread")) body = session;
    if (route.request().method() === "POST") {
      writes.push(path);
      body = session.execution;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return writes;
}

test("a lost Computer can open a linked draft without starting a run", async ({ page }) => {
  const replacement = {
    id: "replacement-node", userId: "review-user", workspaceId: "replacement-workspace", displayName: "Replacement Computer",
    online: true, stale: false, status: "ready", nodeLocation: "user-device", sandboxMode: "none", agents: { codex: "ready" },
    activeRuns: [], disabledAgents: [],
  };
  const writes = await serveRecoveryThread(page, "execution_lost", "recovery_required", { computerOnline: false }, [replacement]);
  await page.goto("/threads/recovery-thread");
  await page.getByText("Draft work on another Computer", { exact: true }).click();
  await page.getByRole("combobox", { name: "Choose a replacement Computer" }).click();
  await page.getByRole("option", { name: "Replacement Computer" }).click();
  await page.getByRole("button", { name: "Open replacement draft" }).click();
  await expect(page.locator(".composer-input-wrap textarea")).toHaveValue(/\/threads\/recovery-thread[\s\S]+Recover execution/);
  expect(writes).toEqual([]);
});

/* A finger, not a mouse: the panel's way out has to be as big as every other
   control a11y.css grows on a coarse pointer — height AND width, which a bare
   text anchor never had. */
test("recovery actions stay full-size controls under a finger", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await serveRecoveryThread(page, "termination_unconfirmed");
  await page.goto("/threads/recovery-thread");
  const panel = page.getByRole("region", { name: "Next steps" });
  await expect(panel).toHaveCSS("display", "grid");
  const link = panel.getByRole("link", { name: "View computers" });
  await expect(link).toBeVisible();
  const [box, target] = await Promise.all([
    link.boundingBox(),
    page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--touch-target"))),
  ]);
  expect(target).toBeGreaterThan(0);
  expect(box!.height).toBeGreaterThanOrEqual(target);
  expect(box!.width).toBeGreaterThanOrEqual(target);
  await context.close();
});

for (const reason of ["finalization_failed", "termination_unconfirmed"]) {
  test(`thread recovery offers the safe action for ${reason}`, async ({ page }, testInfo) => {
    const now = new Date().toISOString();
    const execution = { phase: "recovery_required", blockingReason: reason, canDelete: false, executionConfirmed: false, deletionRequested: false, lastConfirmedAt: null, nextRecoveryAt: null };
    const session = { id: "recovery-thread", title: "Recovery thread", taskGoal: "Recover execution", workspacePath: "/workspace", computerId: "computer-1", ownerUserId: "review-user", participants: ["human"], status: "failed", phase: "created", createdAt: now, updatedAt: now, agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [], eventCount: 0, artifactCount: 0, runCount: 0, execution };
    const writes: string[] = [];
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { sessions: [session], agents: [], teams: [], tasks: [], nodes: [], projects: [], sandboxes: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
      if (path.endsWith("/threads/recovery-thread")) body = session;
      if (route.request().method() === "POST") {
        writes.push(path);
        body = execution;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/threads/recovery-thread");
    const panel = page.getByRole("region", { name: "Next steps" });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Computer: computer-1");
    const bounds = await panel.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath("recovery-mobile.png") });
    if (reason === "finalization_failed") {
      await panel.getByRole("button", { name: "Retry saving results" }).click();
      await expect(panel).toContainText("Recovery requested");
      expect(writes).toEqual(["/api/v1/threads/recovery-thread/execution/recovery"]);
    } else {
      await expect(panel.getByRole("button", { name: "Retry saving results" })).toHaveCount(0);
      await panel.getByRole("link", { name: "View computers" }).click();
      await expect(page).toHaveURL(/\/computers$/);
      expect(writes).toEqual([]);
    }
  });
}

/* The dead end this closes: a computer that never reports exit holds the
   execution forever, so the thread cannot be deleted and the node cannot be
   deleted either. The assertion is destructive, so it must pass a confirm. */
test("reporting an agent gone asks first, then calls reconcile", async ({ page }) => {
  const writes = await serveRecoveryThread(page, "orphaned_run");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/threads/recovery-thread");
  const panel = page.getByRole("region", { name: "Next steps" });
  await panel.getByRole("button", { name: "Confirm agent stopped" }).click();

  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("cannot be undone");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([]);

  await panel.getByRole("button", { name: "Confirm agent stopped" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Confirm agent stopped" }).click();
  await expect(panel).toContainText("Reported. You can delete the thread now.");
  expect(writes).toEqual(["/api/v1/threads/recovery-thread/execution/reconcile"]);
});


for (const phase of ["unresponsive", "stopping", "finalizing"]) {
  test(`unknown ${phase} execution never offers an invalid recovery action`, async ({ page }) => {
    const writes = await serveRecoveryThread(page, "future_reason", phase);
    await page.goto("/threads/recovery-thread");
    const panel = page.getByRole("region", { name: "Next steps" });
    await expect(panel).toContainText("Cause unknown");
    await expect(panel.getByRole("button")).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

for (const computerOnline of [true, false]) {
  test(`queued execution shows its waiting state with computer online=${computerOnline}`, async ({ page }, testInfo) => {
    const writes = await serveRecoveryThread(page, "future_reason", "queued", { computerOnline });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/threads/recovery-thread");
    const queued = page.getByRole("region", { name: "Queued", exact: true });
    await expect(queued).toBeVisible();
    await expect(queued).toHaveCSS("display", "grid");
    await expect(queued.getByRole("listitem")).toHaveText(["Sent", "Queued", "Running"]);
    await expect(queued).toContainText(computerOnline ? "Waiting for the run to start" : "is offline");
    await expect(queued.getByRole("link", { name: "View computers" })).toHaveCount(computerOnline ? 0 : 1);
    await expect(page.getByRole("region", { name: "Next steps" })).toHaveCount(0);
    await expect(queued.getByRole("button", { name: "Retry saving results" })).toHaveCount(0);
    await expect(queued.getByRole("button", { name: "Confirm agent stopped" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("queued-mobile.png") });
    expect(writes).toEqual([]);
  });
}


test("online computer with pending deletion keeps exit recovery visible", async ({ page }) => {
  const writes = await serveRecoveryThread(page, "execution_unconfirmed", "unresponsive", {
    computerOnline: true, deletionRequested: true,
  });
  await page.goto("/threads/recovery-thread");
  const panel = page.getByRole("region", { name: "Next steps" });
  await expect(panel).toContainText("Computer online, agent stop unconfirmed");
  await expect(panel).toContainText("Deletion pending");
  await expect(panel).not.toContainText("Computer is not responding");
  await expect(panel.getByRole("button", { name: "Confirm agent stopped" })).toHaveCount(0);
  await panel.getByRole("link", { name: "View computers" }).click();
  await expect(page).toHaveURL(/\/computers$/);
  expect(writes).toEqual([]);
});


/* A run Relay gave up on after its computer died or restarted: the copy names
   what happened and the way out is the report-gone action, in both languages
   and both themes. */
for (const reason of ["execution_lost", "execution_interrupted"]) {
  for (const [language, theme, title, action] of [
    ["en", "light", reason === "execution_lost" ? "Computer has been offline too long" : "Computer restarted during this run", "Confirm agent stopped"],
    ["zh-CN", "dark", reason === "execution_lost" ? "电脑离线时间过长" : "运行期间电脑已重启", "确认智能体已停止"],
  ] as const) {
    test(`${reason} explains itself and offers report gone (${language}, ${theme})`, async ({ page }, testInfo) => {
      const session = sessionFor(reason);
      Object.assign(session.execution, { computerOnline: false, canReportGone: true });
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        let body: unknown = { sessions: [session], agents: [], teams: [], tasks: [], nodes: [], projects: [], sandboxes: [] };
        if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme, language } };
        if (path.endsWith("/threads/recovery-thread")) body = session;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      });
      await page.goto("/threads/recovery-thread");
      const panel = page.locator("section[aria-label]:has(> strong)").filter({ hasText: title });
      await expect(panel).toBeVisible();
      // Two buttons at most: report gone is the only action this state allows.
      await expect(panel.getByRole("button")).toHaveCount(1);
      await expect(panel.getByRole("button", { name: action })).toBeVisible();
      const text = await panel.innerText();
      expect(text).not.toMatch(/\b[a-z]+(_[a-z]+)+\b/);
      await page.screenshot({ path: testInfo.outputPath(`${reason}-${language}-${theme}.png`), fullPage: true });
    });
  }
}

for (const live of [false, true]) {
  test(live ? "a live message does not announce another run"
    : "a follow-up shows its starting status after an earlier agent reply", async ({ page }) => {
    const session = {
      ...sessionFor("awaiting_dispatch"),
      status: "running",
      execution: { ...executionFor("awaiting_dispatch"), phase: live ? "running" : "queued",
        computerOnline: true, queueWaitConfirmed: false, queuedAt: now },
      events: [
        { id: "ev_start", type: "agent.started", sessionId: "recovery-thread", timestamp: now,
          runId: "run_first", agent: "codex", role: "implementer" },
        { id: "ev_done", type: "agent.completed", sessionId: "recovery-thread", timestamp: now,
          runId: "run_first", agent: "codex", status: "completed", exitCode: 0, agentLog: "Earlier reply" },
        ...(live ? [
          { id: "ev_running", type: "agent.started", sessionId: "recovery-thread", timestamp: now,
            runId: "run_live", agent: "codex", role: "implementer" },
          { id: "ev_follow_up", type: "user.live_message", sessionId: "recovery-thread", timestamp: now,
            runId: "run_live", agent: "codex", delivery: "steer", text: "Second message" },
        ] : [
          { id: "ev_follow_up", type: "user.message", sessionId: "recovery-thread", timestamp: now, text: "Second message" },
        ]),
      ],
    };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/events")) {
        await route.fulfill({ contentType: "text/event-stream", body: "" });
        return;
      }
      let body: unknown = { sessions: [session], agents: [], teams: [], tasks: [], nodes: [], projects: [], sandboxes: [] };
      if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
      if (path.endsWith("/threads/recovery-thread")) body = session;
      await route.fulfill({ json: body });
    });
    await page.goto("/threads/recovery-thread");
    const transcript = page.getByRole("log");
    await expect(transcript).toContainText("Earlier reply");
    await expect(transcript).toContainText("Second message");
    const starting = transcript.getByRole("status").filter({ hasText: /^Starting…$/ });
    if (live) {
      await expect(starting).toHaveCount(0);
    } else {
      await expect(starting).toBeVisible();
    }
  });
}

test("a completed turn whose live output had gaps says so", async ({ page }) => {
  const session = {
    ...sessionFor("finalization_failed"), status: "completed", execution: { ...executionFor("finalization_failed"), phase: "terminal", blockingReason: null, canDelete: true },
    events: [
      { id: "ev_start", type: "agent.started", sessionId: "recovery-thread", timestamp: now, runId: "run_cut", agent: "codex", role: "implementer" },
      { id: "ev_done", type: "agent.completed", sessionId: "recovery-thread", timestamp: now, runId: "run_cut", agent: "codex",
        status: "completed", exitCode: 0, agentLog: "", outputTruncated: true },
    ],
  };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [session], agents: [], teams: [], tasks: [], nodes: [], projects: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/threads/recovery-thread")) body = session;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/threads/recovery-thread");
  await expect(page.getByRole("note")).toContainText("Some live output was unconfirmed when this run finished");
});

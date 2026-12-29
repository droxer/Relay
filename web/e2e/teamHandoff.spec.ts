import { expect, test, type Locator, type Page } from "@playwright/test";

type Stage = "gap" | "staged" | "completed" | "delegate" | "working" | "static" | "status" | "recovery" | "parallel" | "sequential";

// A build/review round where the builder has finished. "gap" is the quiet
// window before the reviewer's run exists; "staged" is the reviewer's run
// dispatched but silent (queued, booting).
async function fixture(page: Page, stage: Stage, theme: "light" | "dark" = "light", longText?: string) {
  const stamp = "2026-09-27T10:00:00Z";
  const finished = new Date(Date.now() - 12_000).toISOString();
  const computerId = "device:alice:host";
  const agents = [["ada", "Ada", "implementer"], ["rex", "Rex", "reviewer"]].map(([id, displayName, defaultRole]) => ({
    id, displayName, executorKind: "claude", defaultRole, supervisorUserId: "alice",
    enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null,
    placements: [{ id: `placement-${id}`, agentId: id, computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
    createdAt: stamp, updatedAt: stamp,
  }));
  const team = { id: "delivery", name: "Delivery", ownerUserId: "alice", leadAgentId: "ada",
    memberAgentIds: ["ada", "rex"], members: agents, lead: agents[0], enabled: true, deletedAt: null,
    collaborationStyle: "build_review", memberConfigs: {}, acceptanceCriteria: [], createdAt: stamp, updatedAt: stamp };
  const round = { roundId: "round", collaborationId: "c", source: "thread", purpose: "accomplish", strategy: "room",
    style: "build_review", address: { kind: "room" }, completionPolicy: "all_required",
    assignments: [
      { assignmentId: "a-build", agentId: "ada", role: "implementer" },
      { assignmentId: "a-review", agentId: "rex", role: "reviewer" },
    ] };
  const reply = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Added the retry guard and a regression test." }] } });
  const events: unknown[] = [
    { id: "e1", type: "collaboration.round.started", sessionId: "handoff", timestamp: stamp, manifest: round },
    { id: "e2", type: "agent.started", sessionId: "handoff", timestamp: stamp, runId: "run-ada", assignmentId: "a-build", agent: "claude", logicalAgentId: "ada", role: "implementer" },
    { id: "e3", type: "agent.output", sessionId: "handoff", timestamp: stamp, runId: "run-ada", agent: "claude", stream: "stdout", text: `${reply}\n` },
    { id: "e4", type: "agent.completed", sessionId: "handoff", timestamp: finished, runId: "run-ada", assignmentId: "a-build", agent: "claude", status: "completed", exitCode: 0 },
  ];
  const agentRuns: unknown[] = [
    { id: "run-ada", assignmentId: "a-build", agent: "claude", logicalAgentId: "ada", role: "implementer", status: "completed", startedAt: stamp, completedAt: finished, artifactIds: [] },
  ];
  const delegated = stage === "delegate" || stage === "working" || stage === "static";
  if (delegated || stage === "recovery" || stage === "status") {
    Object.assign(round, {
      workScope: { kind: "task", taskId: "task" },
      source: delegated ? "direct_delegation" : "runtime_failure_handoff",
      ...(delegated ? {
        delegation: {
          id: "delegation", requestedByAgentId: "ada", targetAgentId: "rex",
          requesterAssignmentId: "a-build", childAssignmentId: "a-review", resumeAssignmentId: "a-resume",
          objective: longText ?? "Review the patch", acceptanceCriteria: stage === "static" ? [] : ["No regressions"], expectedOutputs: stage === "static" ? [] : ["Test report"],
        },
      } : {
        handoffContext: {
          assignmentId: "a-review", sourceAgentId: "ada", sourceRunId: "run-ada",
          targetAgentId: "rex", targetDisplayName: "Rex", note: stage === "status" ? undefined : longText ?? "Check the workspace",
        },
      }),
    });
  }
  if (stage === "parallel" || stage === "sequential") {
    Object.assign(round, {
      workScope: { kind: "task", taskId: "task" },
      workGraph: { items: round.assignments.map(({ assignmentId, agentId }, index) => ({
        assignmentId, workItemId: assignmentId, ownerAgentId: agentId,
        dependsOnWorkItemIds: index && stage === "sequential" ? ["a-build"] : [],
      })) },
    });
  }
  if (stage !== "gap" && stage !== "completed") {
    events.push({ id: "e5", type: "agent.started", sessionId: "handoff", timestamp: finished, runId: "run-rex", assignmentId: "a-review", agent: "claude", logicalAgentId: "rex", role: "reviewer" });
    agentRuns.push({ id: "run-rex", assignmentId: "a-review", agent: "claude", logicalAgentId: "rex", role: "reviewer", status: "running", startedAt: finished, artifactIds: [] });
  }
  if (stage === "working" || stage === "static" || stage === "status") {
    events.push({ id: "e6", type: "agent.output", sessionId: "handoff", timestamp: finished, runId: "run-rex", agent: "claude", stream: "stdout", text: reply + "\n" });
  }
  if (stage === "delegate") {
    const workResult = { status: "done", evidence: ["12 tests passed"], note: longText ?? "Reviewed" };
    Object.assign(agentRuns[1] as object, { status: "completed", workResult, completedAt: finished });
    events.push(
      { id: "e6", type: "agent.output", sessionId: "handoff", timestamp: finished, runId: "run-rex", agent: "claude", stream: "stdout", text: reply + "\n" },
      { id: "e7", type: "agent.completed", sessionId: "handoff", timestamp: finished, runId: "run-rex", assignmentId: "a-review", agent: "claude", status: "completed", exitCode: 0, workResult },
      { id: "e8", type: "agent.started", sessionId: "handoff", timestamp: finished, runId: "run-resume", assignmentId: "a-resume", agent: "claude", logicalAgentId: "ada" },
    );
    agentRuns.push({ id: "run-resume", assignmentId: "a-resume", agent: "claude", logicalAgentId: "ada", status: "running", startedAt: finished, artifactIds: [] });
  }
  const session = { id: "handoff", title: "Retry guard", taskGoal: "Add a retry guard to the uploader", teamId: team.id,
    ownerUserId: "alice", ownerAgentId: "ada", daemonNodeId: "node", computerId,
    workspacePath: "/workspace", status: stage === "completed" ? "completed" : "running", phase: "team", participants: ["human"],
    activeRoundId: "round", collaborationRounds: [round], agentRuns, artifacts: [], decisions: [], events,
    eventCount: events.length, artifactCount: 0, runCount: agentRuns.length, createdAt: stamp, updatedAt: finished };
  const node = { id: "node", userId: "alice", workspaceId: "host", computerId, name: "Computer", activeRuns: [],
    online: true, stale: false, status: "ready", agents: { claude: "ready" }, capabilities: ["thread-workspaces", "work-results"] };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [session], agents, teams: [team], tasks: [], nodes: [node], projects: [], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "alice", userId: "alice", username: "alice", role: "user", theme, language: "en" } };
    if (path.endsWith("/threads/handoff") || path.endsWith("/recoveries") || path.endsWith("/messages")) body = session;
    if (path.endsWith("/handoff-record")) body = {
      sessionId: session.id, recordsId: session.id, scope: "thread", paths: { notes: [], checkpoint: [] },
      notes: { status: "recorded", content: "Check the retry guard" },
      checkpoint: { status: "missing" },
    };
    if (path.endsWith("/threads/handoff/events")) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`team handoff gap names the incoming teammate (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await fixture(page, "gap", theme);
    await page.goto("/threads/handoff");
    const cue = page.locator(".team-handoff");
    await expect(cue).toBeVisible();
    await expect(cue).toHaveAttribute("role", "status");
    await expect(cue).toContainText("Ada finished · handing off to Rex");
    await expect(cue.locator(".team-handoff-elapsed")).toHaveText(/^\d+s$/);
    await page.screenshot({ path: `/tmp/relay-team-handoff-gap-${theme}.png` });
  });
}

test("a staged handoff turn says whose work it picks up", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, "staged");
  await page.goto("/threads/handoff");
  await expect(page.locator(".team-handoff")).toHaveCount(0);
  const turn = page.locator(".msg-agent").filter({ hasText: "Rex" });
  await expect(turn.locator(".agent-stream-activity")).toHaveText("Continuing from Ada…");
  expect(await page.locator("body").evaluate((el) => el.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: "/tmp/relay-team-handoff-staged.png" });
});

for (const mode of ["Delegate", "Hand off"] as const) {
  test(`single mention routes via ${mode}`, async ({ page }) => {
    await fixture(page, "completed");
    await page.goto("/threads/handoff");
    const box = page.locator(".composer-textarea");
    await box.fill("@Rex check the retry guard");
    await page.getByRole("button", { name: mode, exact: true }).click();
    const request = page.waitForRequest(req => req.method() === "POST" && /\/threads\/handoff\/(messages|recoveries)/.test(req.url()));
    await box.press("Enter");
    const body = (await request).postDataJSON();
    if (mode === "Delegate") {
      expect(body).toMatchObject({
        addressAgentIds: ["ada"], delegateAgentId: "rex", text: "check the retry guard",
      });
    } else {
      expect(body).toMatchObject({ kind: "handoff", targetAgentId: "rex", note: "check the retry guard" });
    }
    await expect(box).toHaveValue("");
  });
}

test("the builder's message shows only the recorded Agent role on desktop and phone", async ({ page }) => {
  await fixture(page, "completed", "dark");
  await page.goto("/threads/handoff");
  const speaker = page.locator(".msg-agent .msg-speaker");
  for (const width of [1600, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(speaker.getByText("Software Engineer", { exact: true })).toBeVisible();
    await expect(speaker).not.toContainText("Builder");
  }
});

test("a thread does not show the handoff record card", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, "completed");
  await page.goto("/threads/handoff");
  await expect(page.locator(".composer-textarea")).toBeVisible();
  await expect(page.locator(".handoff-record")).toHaveCount(0);
  await expect(page.locator(".msg-agent")).toBeVisible();
  await expect(page.locator(".thread-meta .thread-status-badge")).toHaveCount(0);
  await expect(page.locator(".run-receipt")).toHaveCount(0);
  expect(await page.locator("body").evaluate(el => el.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test("a Task delegate returns evidence to the requester in the running Thread", async ({ page }) => {
  await fixture(page, "delegate");
  await page.goto("/threads/handoff");
  await expect(page.getByRole("separator", { name: "@Ada delegated to @Rex" })).toBeVisible();
  await expect(page.getByRole("separator", { name: "@Rex returned work to @Ada" })).toBeVisible();
  const card = page.locator(".direct-delegation");
  const summary = card.locator(":scope > summary");
  await expect(summary).toHaveCSS("display", "grid");
  await summary.click();
  await card.getByText(/View evidence/).click();
  await expect(card.getByText("12 tests passed")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("separator", { name: "@Rex returned work to @Ada" })).toBeVisible();
});

test("a Task runtime failure identifies both agents without a return obligation", async ({ page }) => {
  await fixture(page, "recovery");
  await page.goto("/threads/handoff");
  const separator = page.getByRole("separator", { name: "@Ada failed · @Rex takes over" });
  const handoff = page.locator(".transcript-handoff");
  const rexTurn = page.locator(".msg-agent").filter({ hasText: "Rex" });
  await expect(separator).toBeVisible();
  await expect(handoff).toBeVisible();
  await expect(rexTurn).toBeVisible();
  const ordered = await page.evaluate(() => {
    const sep = document.querySelector(".transcript-phase");
    const card = document.querySelector(".transcript-handoff");
    const turns = [...document.querySelectorAll(".msg-agent")];
    const target = turns.find((el) => el.textContent?.includes("Rex"));
    if (!sep || !card || !target) return false;
    return Boolean(
      (sep.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)
      && (card.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
  });
  expect(ordered).toBe(true);
  await expect(page.locator(".direct-delegation")).toHaveCount(0);
});

for (const stage of ["parallel", "sequential"] as const) {
  test(`a Task distinguishes ${stage} work from an unrelated turn`, async ({ page }) => {
    await fixture(page, stage);
    await page.goto("/threads/handoff");
    await expect(page.locator(".msg-agent").filter({ hasText: "Rex" })).toBeVisible();
    if (stage === "parallel") {
      await expect(page.locator(".transcript-phase")).toHaveCount(0);
    } else {
      await expect(page.getByRole("separator", { name: "@Ada handed off to @Rex" })).toBeVisible();
    }
  });
}

const rect = (locator: Locator) => locator.evaluate(el => el.getBoundingClientRect().toJSON());

for (const stage of ["delegate", "static", "recovery", "status"] as const) {
  test(`transfer layout follows the Agent reading axis for ${stage}`, async ({ page, isMobile }) => {
    await page.setViewportSize({ width: isMobile ? 375 : 1600, height: 850 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await fixture(page, stage, "light", "审阅 " + "unbroken".repeat(100));
    await page.goto("/threads/handoff");
    const delegation = stage === "delegate" || stage === "static";
    const card = page.locator(delegation ? ".direct-delegation" : ".transcript-handoff");
    const bodySelector = delegation ? ".direct-delegation-objective" : ".transcript-handoff-body";
    const body = card.locator(bodySelector);
    const avatar = card.locator(".rail-node-agent").first();
    await expect(body).toBeVisible({ timeout: 15_000 });
    if (stage === "status") await expect(card.locator(".handoff-status-text")).toContainText("Rex");
    if (stage === "static") await expect(card.locator("summary")).toHaveCount(0);
    if (stage === "static" || stage === "status") {
      await expect(avatar).toHaveCSS("animation-name", "pulse-ring");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(avatar).toHaveCSS("animation-name", "none");
    }

    const panel = page.locator("#chat-panel");
    for (const width of isMobile ? [375] : [900, 899, 375]) {
      // Cross the container breakpoint without changing the desktop viewport.
      await panel.evaluate((el, size) => {
        // Container queries measure the content box, excluding the panel frame.
        const frame = el.offsetWidth - el.clientWidth;
        el.style.width = size === 375 ? "" : `${size + frame}px`;
      }, width);
      if (width === 375) {
        await page.setViewportSize({ width, height: 850 });
        await expect(page.locator(".mobile-topbar")).toBeVisible();
        await expect(page.locator(".transcript-inner")).toHaveCSS("padding-inline-start", "16px");
      }
      const wide = width >= 900;
      await expect(avatar).toHaveCSS("width", wide ? "32px" : "40px");
      await expect(card).toHaveCSS("margin-block", "0px");
      const agent = await rect(page.locator(".msg-agent").first());
      const axis = (await rect(page.locator(".msg-agent > .turn-body").first())).x;
      const aligned = async (locator: Locator, x = axis) => {
        expect(Math.abs((await rect(locator)).x - x), locator.toString()).toBeLessThanOrEqual(1);
      };
      expect(axis - agent.x).toBe(wide ? 188 : 0);
      await aligned(avatar, agent.x);
      await aligned(body);
      await expect(body).toHaveCSS("border-image-width", "0 0 0 2px");
      await aligned(body.locator(stage === "status" ? ".handoff-status-text" : ".msg-mention").first());
      await expect(avatar).toHaveCSS("position", "static");
      expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const lines = () => body.evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
      if (stage !== "status") {
        if (stage === "delegate") expect(await lines()).toBeCloseTo(3, 1);
        else expect(await lines()).toBeGreaterThan(3);
      }
      if (!wide) {
        // Resizing can scroll the transcript between separate layout reads.
        const gap = await card.evaluate((el, selector) => {
          const top = el.querySelector(selector)!.getBoundingClientRect().top;
          const bottom = el.querySelector(".rail-node-agent")!.getBoundingClientRect().bottom;
          return top - bottom;
        }, bodySelector);
        expect(gap).toBe(8);
        expect((await rect(body)).width).toBe(agent.width);
      }
      if (stage !== "delegate") continue;
      const summary = card.locator(":scope > summary");
      const icon = summary.locator(":scope > svg");
      const arrow = await rect(icon);
      const radius = await icon.evaluate(el => {
        const style = getComputedStyle(el);
        return Math.hypot(parseFloat(style.width), parseFloat(style.height)) / 2;
      });
      const rightEdge = (await rect(summary)).right;
      expect(arrow.x + arrow.width / 2 + radius).toBeLessThanOrEqual(rightEdge);
      if (!wide) expect(arrow.y + arrow.height / 2 - (await rect(avatar)).y).toBe(20);
      const phase = await rect(page.locator(".transcript-phase").first());
      expect(phase.y - (await rect(card)).bottom).toBe(20);
      await summary.press("Enter");
      await expect(card.locator("article")).toBeVisible();
      await aligned(card.locator(".delegation-request"));
      await aligned(card.locator("article .rail-node-agent"), agent.x);
      expect(await lines()).toBeGreaterThan(3);
      await aligned(card.locator(".delegation-reply"));
      expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await aligned(card.locator("article p"));
      await aligned(card.locator("article details"));
      const followUp = card.locator("article button");
      if (await followUp.count()) await aligned(followUp);
      await summary.press("Space");
      await expect(card.locator("article")).toBeHidden();
    }
  });
}

test("transfer layout reveals the full working objective and restores its preview on refresh", async ({ page }) => {
  const objective = "Please review " + "long-path/".repeat(90);
  await fixture(page, "working", "dark", objective);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/threads/handoff");
  const summary = page.locator(".direct-delegation > summary");
  const text = summary.locator(".direct-delegation-objective");
  await expect(text).toHaveText(`@Rex ${objective}`, { timeout: 15_000 });
  await expect(text).toHaveCSS("-webkit-line-clamp", "3");
  await summary.press("Enter");
  await expect(page.getByText("No regressions")).toBeVisible();
  expect(await text.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await page.reload();
  await expect(text).toHaveCSS("-webkit-line-clamp", "3", { timeout: 15_000 });
  await expect(page.locator(".direct-delegation")).toHaveCount(1);
});

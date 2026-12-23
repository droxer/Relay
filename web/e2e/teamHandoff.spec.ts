import { expect, test, type Page } from "@playwright/test";

type Stage = "gap" | "staged" | "completed" | "delegate" | "recovery" | "parallel" | "sequential";

// A build/review round where the builder has finished. "gap" is the quiet
// window before the reviewer's run exists; "staged" is the reviewer's run
// dispatched but silent (queued, booting).
async function fixture(page: Page, stage: Stage, theme: "light" | "dark" = "light") {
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
  if (stage === "delegate" || stage === "recovery") {
    Object.assign(round, {
      workScope: { kind: "task", taskId: "task" },
      source: stage === "delegate" ? "direct_delegation" : "runtime_failure_handoff",
      ...(stage === "delegate" ? {
        delegation: {
          id: "delegation", requestedByAgentId: "ada", targetAgentId: "rex",
          requesterAssignmentId: "a-build", childAssignmentId: "a-review", resumeAssignmentId: "a-resume",
          objective: "Review the patch", acceptanceCriteria: ["No regressions"], expectedOutputs: ["Test report"],
        },
      } : {
        handoffContext: {
          assignmentId: "a-review", sourceAgentId: "ada", sourceRunId: "run-ada",
          targetAgentId: "rex", targetDisplayName: "Rex", note: "Check the workspace",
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
  if (stage === "delegate") {
    const workResult = { status: "done", evidence: ["12 tests passed"], note: "Reviewed" };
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

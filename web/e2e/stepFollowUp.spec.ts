import { expect, test, type Page } from "@playwright/test";

const stamp = "2026-12-14T10:00:00Z";
const computerId = "device:u:host";
const agent = {
  id: "reviewer", displayName: "Reviewer", executorKind: "claude", defaultRole: "reviewer",
  supervisorUserId: "u", enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null,
  createdAt: stamp, updatedAt: stamp,
  placements: [{ id: "placement", agentId: "reviewer", computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
};

function fixture(outcome: "completed" | "failed" | "blocked" | "advancing", suggestions = true) {
  const runs = ["design", "verify"].map((id, i) => ({
    id, agent: "claude", logicalAgentId: agent.id,
    status: i === 1 && outcome === "failed" ? "failed" : "completed",
    startedAt: stamp, completedAt: stamp, exitCode: i === 1 && outcome === "failed" ? 1 : 0,
    artifactIds: [], nextSteps: i === 0 ? ["Review the design"] : suggestions ? ["Inspect verification results"] : [],
    ...(i === 1 && outcome === "blocked" ? { workResult: { status: "blocked", evidence: [], note: "Needs a decision" } } : {}),
  }));
  const events = runs.flatMap(run => [
    { id: `${run.id}-start`, type: "agent.started", sessionId: "followup", timestamp: stamp, runId: run.id, agent: run.agent, logicalAgentId: agent.id },
    { id: `${run.id}-output`, type: "agent.output", sessionId: "followup", timestamp: stamp, runId: run.id, agent: run.agent, stream: "stdout",
      text: `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `${run.id} step result` }] } })}\n` },
    { id: `${run.id}-complete`, type: "agent.completed", sessionId: "followup", timestamp: stamp, runId: run.id, agent: run.agent, status: run.status, exitCode: run.exitCode, nextSteps: run.nextSteps },
  ]);
  return {
    id: "followup", title: "Verify the release", taskGoal: "Verify the release", workspacePath: "/workspace",
    computerId, daemonNodeId: "node", ownerUserId: "u", ownerAgentId: agent.id, participants: ["human"],
    participantAgentIds: [agent.id], createdAt: stamp, updatedAt: stamp,
    status: outcome === "advancing" ? "running" : outcome === "failed" ? "failed" : "completed",
    phase: outcome === "advancing" ? "assigned" : outcome === "failed" ? "failed" : "completed",
    ...(outcome === "blocked" ? { workOutcome: "blocked" } : {}),
    execution: { phase: outcome === "advancing" ? "queued" : "terminal" },
    agentRuns: runs, artifacts: [], decisions: [], collaborationRounds: [], events,
    eventCount: events.length, runCount: runs.length, artifactCount: 0,
  };
}

async function serve(page: Page, thread: Record<string, unknown> = fixture("completed"), failSend = false) {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      writes.push({ path, body: request.postDataJSON() });
      if (failSend && path.endsWith("/messages")) {
        await route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } });
        return;
      }
    }
    if (path.endsWith("/events")) {
      await route.fulfill({ contentType: "text/event-stream", body: "" });
      return;
    }
    let body: unknown = { sessions: [thread], agents: [agent], teams: [], tasks: [], projects: [], skills: [],
      nodes: [{ id: "node", userId: "u", computerId, workspaceId: "host", online: true, stale: false,
        status: "ready", agents: { claude: "ready" }, activeRuns: [], capabilities: ["thread-workspaces"] }],
      files: [], entries: [], sandboxes: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en" } };
    if (path.endsWith("/queue")) body = { messages: [], paused: false };
    if (path.endsWith("/threads/followup") || path.endsWith("/messages")) body = thread;
    await route.fulfill({ json: body });
  });
  return writes;
}

for (const width of [1440, 390]) {
  test(`step suggestions survive refresh and send immediately while preserving a draft (${width})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const writes = await serve(page);
    await page.goto("/threads/followup");
    const old = page.locator(".msg-agent").filter({ hasText: "design step result" });
    await expect(old.getByText("Review the design", { exact: true })).toBeVisible();
    await expect(old.getByRole("button", { name: "Review the design", exact: true })).toHaveCount(0);
    await expect(old.getByRole("button", { name: /Create task:/ })).toHaveCount(0);
    const suggestion = page.getByRole("button", { name: "Inspect verification results", exact: true });
    await expect(suggestion).toHaveCount(1);
    await page.reload();
    const editor = page.locator("textarea").first();
    await editor.fill("Keep this unsent draft");
    await expect(page.locator(".next-steps-hint")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`followup-${width}.png`) });
    await suggestion.click();
    await expect.poll(() => writes.filter(item => item.path.endsWith("/messages")).length).toBe(1);
    expect(writes.find(item => item.path.endsWith("/messages"))?.body.text).toBe("Inspect verification results");
    await expect(editor).toHaveValue("Keep this unsent draft");
  });
}

test("a past blocked report cannot turn optional suggestions into a request for input", async ({ page }) => {
  const writes = await serve(page, { ...fixture("blocked"), workOutcome: "reported_done" });
  await page.goto("/threads/followup");
  const turn = page.locator(".msg-agent").filter({ hasText: "verify step result" });
  await expect(turn.getByRole("button", { name: "Inspect verification results", exact: true })).toBeVisible();
  await expect(turn.getByText(/Step is blocked/)).toHaveCount(0);
  await expect(page.locator(".awaiting-input")).toHaveCount(0);
  expect(writes).toEqual([]);
});

for (const outcome of ["failed", "blocked", "advancing"] as const) {
  test(`shows the next state without invented suggestions (${outcome})`, async ({ page }) => {
    const writes = await serve(page, fixture(outcome, false));
    await page.goto("/threads/followup");
    const turn = page.locator(".msg-agent").filter({ hasText: "verify step result" });
    await expect(turn.locator("[data-testid='step-followup-status']")).toContainText({
      failed: "Step failed.", blocked: "Step is blocked.", advancing: "Advancing automatically",
    }[outcome]);
    await expect(turn.locator(".next-steps-item")).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

test("an unsuccessful send preserves request identity and offers explicit recovery", async ({ page }) => {
  const writes = await serve(page, fixture("completed"), true);
  await page.goto("/threads/followup");
  await page.getByRole("button", { name: "Inspect verification results", exact: true }).click();
  await expect.poll(() => writes.filter(item => item.path.endsWith("/messages")).length).toBe(3);
  const slip = page.locator(".composer-slip").filter({ hasText: "Message delivery unconfirmed" });
  await expect(slip).toContainText("Inspect verification results");
  await expect(slip.getByRole("button", { name: "Resend message", exact: true })).toBeEnabled();
  const attempts = writes.filter(item => item.path.endsWith("/messages"));
  // Delivery retries reuse the selected message's idempotency key.
  expect(attempts).toHaveLength(3);
  expect(new Set(attempts.map(item => item.body.idempotencyKey)).size).toBe(1);
  expect(attempts.every(item => item.body.text === "Inspect verification results")).toBe(true);
});

for (const historical of [false, true]) {
  test(`Workflow details honor the same suggestion freshness as the transcript (${historical ? "historical" : "current"})`, async ({ page }) => {
    const base = fixture("completed");
    const steps = base.agentRuns.map(run => ({
      id: run.id, name: run.id, agentId: agent.id, instructions: `Do ${run.id}`,
      acceptanceCriteria: ["Record evidence"], requiresApproval: false,
    }));
    const workflow = {
      workflowRunId: "workflow", teamSnapshot: { id: "team", name: "Release", workflowSteps: steps },
      assignments: steps.map(step => ({
        workflowRunId: "workflow", workflowStepId: step.id, workflowAttempt: 1,
        assignmentId: `assignment-${step.id}`, workItemId: `item-${step.id}`,
        workOwnerAgentId: agent.id, agentId: agent.id, workObjective: step.instructions,
        awaitApproval: false, expectedOutputs: [], acceptanceCriteria: step.acceptanceCriteria,
      })),
      currentIndex: 1, revision: 2, status: "completed", gateDecisions: [], startedAt: stamp,
      attemptResults: base.agentRuns.map(run => ({
        workflowStepId: run.id, workflowAttempt: 1, assignmentId: `assignment-${run.id}`,
        runId: run.id, commandId: `command-${run.id}`, timestamp: stamp, status: "succeeded",
        outputs: {}, nextSteps: run.nextSteps,
      })),
    };
    const thread = { ...base, workflowRuns: [workflow], activeWorkflowRunId: "workflow",
      events: historical ? [...base.events, {
        id: "new-request", type: "user.message", sessionId: base.id,
        timestamp: "2026-12-14T10:01:00Z", text: "A newer request",
      }] : base.events,
    };
    const writes = await serve(page, thread);
    await page.goto("/threads/followup");
    const design = page.locator(".msg-agent").filter({ hasText: "design step result" });
    await expect(design).toBeVisible();
    await expect(design.getByText("Review the design", { exact: true })).toHaveCount(0);
    await expect(design.getByTestId("step-followup-status")).toHaveCount(0);
    await page.locator(".workflow-progress-open").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Review the design", { exact: true })).toHaveCount(0);
    await expect(dialog.getByTestId("step-followup-status")).toHaveCount(0);
    const current = dialog.getByRole("button", { name: "Inspect verification results", exact: true });
    if (historical) {
      await expect(current).toHaveCount(0);
      await expect(dialog.getByText("Inspect verification results", { exact: true })).toBeVisible();
    } else {
      await current.click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => writes.filter(item => item.path.endsWith("/messages")).length).toBe(1);
      expect(writes.find(item => item.path.endsWith("/messages"))?.body.text).toBe("Inspect verification results");
    }
    if (historical) expect(writes).toEqual([]);
  });
}

test("a standalone thread sends its suggested follow-up directly", async ({ page }) => {
  const thread = { ...fixture("completed"), agentRuns: [], events: [], eventCount: 0,
    runCount: 0, nextSteps: ["Investigate the edge case"] };
  const writes = await serve(page, thread);
  await page.goto("/threads/followup");
  await page.getByRole("button", { name: "Investigate the edge case", exact: true }).click();
  await expect.poll(() => writes.filter(item => item.path.endsWith("/messages")).length).toBe(1);
  expect(writes.find(item => item.path.endsWith("/messages"))?.body).toMatchObject({
    text: "Investigate the edge case",
  });
});

test("a suggested follow-up preserves the Project Bot discussion recipient", async ({ page }) => {
  const thread = { ...fixture("completed"), agentRuns: [], events: [], eventCount: 0,
    runCount: 0, nextSteps: ["Summarize the remaining work"], activeRoundId: "consultation",
    collaborationRounds: [{
      roundId: "consultation", purpose: "discuss", source: "user", strategy: "direct",
      address: { kind: "agents", agentIds: [agent.id] },
      deliberation: { conversational: true, coordinatorAgentId: agent.id },
      assignments: [{ assignmentId: "consultation-answer", agentId: agent.id, mode: "chat" }],
    }],
  };
  const writes = await serve(page, thread);
  await page.goto("/threads/followup");
  await page.getByRole("button", { name: "Summarize the remaining work", exact: true }).click();
  await expect.poll(() => writes.filter(item => item.path.endsWith("/messages")).length).toBe(1);
  expect(writes.find(item => item.path.endsWith("/messages"))?.body).toMatchObject({
    text: "Summarize the remaining work", intent: "discuss",
    addressAgentIds: ["@project-bot"],
  });
});

test("Automation reports stay readable across steps before the task list loads", async ({ page }) => {
  const thread = fixture("completed");
  const events = thread.events.map(event => {
    if (event.type !== "agent.output") return event;
    const text = JSON.stringify({
      notify: true, summary: `${event.runId} report`, severity: "info",
      findings: ["Release unverified"], recommendations: ["Check deployment"],
    });
    return { ...event, text: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n" };
  });
  await serve(page, {
    ...thread, events,
    taskActivity: { origin: { kind: "routine", taskId: "daily", ref: "#540", title: "Daily", status: "done" } },
  });
  await page.goto("/threads/followup");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const turns = page.locator(".msg-agent .agent-stream");
    await expect(turns.getByText("Findings", { exact: true })).toHaveCount(2);
    await expect(turns.getByText("Recommendations", { exact: true })).toHaveCount(2);
    await expect(turns.getByText("verify report", { exact: true })).toBeVisible();
    await expect(turns.getByText(/"notify"/)).toHaveCount(0);
  }
});

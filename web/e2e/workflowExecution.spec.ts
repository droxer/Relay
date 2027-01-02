import { compareAppearance } from "./visual";
import { expect, test, type Page } from "@playwright/test";
import type { RelayEvent, WorkflowRun, WorkflowStepDefinition } from "relay-core";

const stamp = "2026-11-18T00:00:00Z";
const currentStep = "核对发布清单并确认所有必需的回归用例都已通过 · Verify the release checklist before continuing";
const lastStep = "Record the release";
const lastLine = "End of recorded output";

function makeRun(id: string, status: WorkflowRun["status"], startedAt: string): WorkflowRun {
  const workflowSteps: WorkflowStepDefinition[] = Array.from({ length: 20 }, (_, index) => ({
    id: `step-${index}`,
    name: index === 19 ? lastStep : index === 18 ? currentStep : `Release step ${index + 1}`,
    agentId: "builder",
    instructions: "Perform the release check.",
    acceptanceCriteria: [],
    requiresApproval: index === 18,
  }));
  const assignments = workflowSteps.map((step, index) => ({
    workflowRunId: id, workflowStepId: step.id, workflowAttempt: 1,
    assignmentId: `${id}-attempt-${index}`, workItemId: `${id}-item-${index}`,
    workOwnerAgentId: step.agentId, workObjective: step.instructions, awaitApproval: step.requiresApproval,
    expectedOutputs: [], acceptanceCriteria: [],
  }));
  return {
    workflowRunId: id, status, startedAt, currentIndex: status === "completed" ? 20 : 18,
    revision: 18, teamSnapshot: { id: "team", name: id, workflowSteps }, assignments,
    gateDecisions: [],
    attemptResults: status === "awaiting_approval" ? [{
      ...assignments[17], runId: "agent-run", commandId: "command", timestamp: startedAt, status: "succeeded",
      outputs: { "Verification log": `${"release-check-".repeat(40)}\n${"Checked deployment status\n".repeat(35)}${lastLine}` },
    }] : [],
  };
}

async function fixture(page: Page, language: string, { assignedWorkflowId, question, parallel, blocked, continuation, changesRequested, queued, transfers, userId = "alice", theme = "light" }: {
  assignedWorkflowId?: string;
  question?: string;
  parallel?: boolean | "multi_blocked";
  blocked?: boolean;
  continuation?: "active" | "limit";
  changesRequested?: boolean;
  queued?: boolean;
  transfers?: boolean;
  userId?: string;
  theme?: "light" | "dark";
} = {}) {
  const current = makeRun("Release checklist", "awaiting_approval", "2026-11-18T03:00:00Z");
  if (parallel) {
    current.assignments = current.assignments.slice(0, 4);
    current.teamSnapshot.workflowSteps = current.teamSnapshot.workflowSteps?.slice(0, 4);
    const [first, second, synthesis] = current.assignments;
    first.workflowReadOnly = true;
    second.workflowReadOnly = true;
    synthesis.dependsOnWorkItemIds = [first.workItemId, second.workItemId];
    current.currentIndex = 0;
    if (parallel === "multi_blocked") {
      current.status = "blocked";
      current.parallelSteps = { "step-0": "blocked", "step-1": "blocked", "step-2": "pending", "step-3": "pending" };
      current.parallelAdmissionErrors = { "step-0": "Worker unavailable" };
      current.attemptResults = [{
        ...second, runId: "second-agent", commandId: "second-command", timestamp: stamp,
        status: "blocked", reason: "workflow_outputs_required", outputs: {},
      }];
    } else {
      current.status = "ready";
      current.parallelSteps = { "step-0": "ready", "step-1": "succeeded", "step-2": "pending", "step-3": "pending" };
      current.parallelDelivery = { [first.assignmentId]: "running" };
      current.attemptResults = [{
        ...second, runId: "second-agent", commandId: "second-command", timestamp: stamp,
        status: "succeeded", outputs: { Findings: "Evidence from support" },
      }];
    }
  }
  if (blocked) {
    current.status = "blocked";
    current.currentIndex = 18;
    current.attemptResults = [{
      ...current.assignments[18], runId: "blocked-run", commandId: "blocked-command",
      timestamp: current.startedAt, status: "blocked", reason: "workflow_execution_failed", outputs: {},
    }];
  }
  if (continuation) {
    const step = current.assignments[18];
    step.maxContinuations = 5;
    current.status = continuation === "active" ? "ready" : "blocked";
    current.attemptResults = [{
      ...step, runId: "unfinished", commandId: "c", timestamp: stamp, status: "blocked", outputs: {},
      reason: "workflow_result_not_done", note: "Check pairing before the next handoff",
      ...(continuation === "active" ? { autoContinue: 1 } : { continuationPause: "limit", continuationCount: 5 }),
    }];
    if (continuation === "active") current.assignments[18] = { ...step, assignmentId: "next", workflowAttempt: 2 };
  }
  if (changesRequested) {
    current.status = "blocked";
    current.loop = { startIndex: 17, reviewIndex: 18, iteration: 2, maxIterations: 2 };
    current.attemptResults!.push({
      ...current.assignments[18], runId: "review", commandId: "check", timestamp: current.startedAt,
      status: "blocked", reason: "workflow_loop_limit_reached",
      outputs: { reviewVerdict: "revise", reviewFeedback: "Keep the selected Workflow while loading." },
    });
  }
  if (question) {
    current.status = "awaiting_input";
    current.attemptResults!.push({
      ...current.assignments[current.currentIndex], runId: "asking-run", commandId: "asking-command",
      timestamp: current.startedAt, status: "question", reason: "workflow_question", outputs: {}, question,
    });
  }
  if (queued) current.status = "ready";
  const runs = [
    makeRun("First release", "cancelled", "2026-11-18T01:00:00Z"),
    makeRun("Earlier release", "completed", "2026-11-18T02:00:00Z"),
    current,
  ];
  const sessions = runs.map((run, index) => ({
    id: `release-${index}`, title: "Release Thread", taskGoal: "Ship the release", ownerUserId: "alice",
    ownerAgentId: "builder", projectId: "release", workspacePath: "/workspace",
    status: index === 2 ? "running" : run.status, phase: "created", participants: ["human"],
    agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], events: [] as RelayEvent[],
    taskTransfers: transfers && index === 0 ? [{
      roundId: "transfer", taskId: "ship", kind: "recovery", from: "builder", to: "reviewer",
      stage: "failed", note: "", result: null, description: "long-path".repeat(100), evidence: ["Check logs"],
    }] : [],
    execution: queued && index === 2 ? { phase: "queued", computerOnline: false, queueWaitConfirmed: true } : undefined,
    workflowRuns: [run], activeWorkflowRunId: run.workflowRunId,
    eventCount: 0, artifactCount: 0, runCount: 0, createdAt: run.startedAt, updatedAt: run.startedAt,
  }));
  const task = {
    id: "ship", title: "Ship the release", description: "", status: "waiting_for_human", priority: "normal",
    projectId: "release", ownerUserId: "alice", isRoutine: false, assignedWorkflowId,
    linkedSessionIds: sessions.map(session => session.id), activity: [], events: [], createdAt: stamp, updatedAt: stamp,
    attention: { code: "workflow_blocked" as string | undefined },
  };
  const project = { id: "release", name: "Release", ownerUserId: "alice", computerId: "device:alice:host", enabled: true, members: [], version: 1, createdAt: stamp, updatedAt: stamp };
  const agent = {
    id: "builder", displayName: "Release Builder", executorKind: "codex", enabled: true, availability: "ready",
    placements: [{ id: "p1", agentId: "builder", computerId: project.computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
    skills: [],
  };

  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions, tasks: [task], projects: [project], agents: [agent], teams: [], nodes: [], workflows: [], skills: [] };
    const session = sessions.find(item => path.endsWith(`/threads/${item.id}`));
    if (session) body = session;
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: userId, userId, username: userId === "alice" ? "Alice" : "Bob", role: "user", theme, language } };
    if (path.endsWith("/projects/release")) body = { project };
    if (path.endsWith("/tasks/ship")) body = task;
    if (path.endsWith("/tasks/ship/workflow-history")) body = { threads: sessions };
    if (assignedWorkflowId && path.endsWith(`/workflows/${assignedWorkflowId}`)) {
      body = { workflow: { id: assignedWorkflowId, name: "Release workflow definition" } };
    }
    if (path.endsWith("/threads/release-2/workflow-decisions")) {
      const active = sessions[2];
      const payload = route.request().postDataJSON();
      if (question || (blocked && payload.kind === "retry")) {
        active.updatedAt = "2026-11-18T03:01:00Z";
        active.events.push({
          ...payload, type: "workflow.recovery_decided",
          id: `${payload.kind}-event`, sessionId: active.id, timestamp: active.updatedAt, actorUserId: userId,
        });
        active.eventCount = active.events.length;
      }
      if (blocked && payload.kind === "retry") {
        const retried = { ...active.workflowRuns[0] };
        retried.assignments = retried.assignments.map((item, idx) =>
          idx === retried.currentIndex
            ? { ...item, workflowAttempt: item.workflowAttempt + 1, assignmentId: `${item.assignmentId}-retry` }
            : item,
        );
        retried.status = "ready";
        retried.revision = retried.revision + 1;
        active.workflowRuns = [retried];
      } else {
        active.workflowRuns = [{ ...active.workflowRuns[0], status: "ready", revision: 19 }];
      }
      task.status = "running";
      task.attention.code = undefined;
      body = active;
    }
    if (path.endsWith("/events")) body = { events: [] };
    if (path.endsWith("/runs")) body = { runs: [] };
    if (path.endsWith("/queue")) body = { messages: [] };
    await route.fulfill({ json: body });
  });
}

test("resolves a Task's Workflow name without downloading its definition", async ({ page }) => {
  const workflowReads: string[] = [];
  page.on("request", request => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === "/api/v1/workflows") {
      expect(searchParams.get("view")).toBe("choices");
      expect(searchParams.get("projectId")).toBe("release");
    }
    if (pathname === "/api/v1/workflows" || pathname.startsWith("/api/v1/workflows/")) {
      workflowReads.push(`${pathname}?${searchParams}`);
    }
  });
  await fixture(page, "en", { assignedWorkflowId: "release-plan" });
  await page.goto("/projects/release?task=ship&recordTab=activity");
  await expect(page.getByRole("heading", { name: "Current run" })).toBeVisible();
  const assignee = page.locator(".record-layout-aside").getByText("Release workflow definition", { exact: true });
  await expect(assignee).toBeVisible();
  // The record's properties stay visible across tabs. A name-only fallback
  // resolves an assignment absent from the compact Project choices.
  // The board and record initiate independent reads. Check the exact requests
  // and their counts, allowing either one to reach the browser first.
  const expectedReads = ["/api/v1/workflows?view=choices&projectId=release", "/api/v1/workflows/release-plan?view=name"].sort();
  expect([...workflowReads].sort()).toEqual(expectedReads);
  await page.getByRole("tab", { name: "Definition" }).click();
  await expect(page.getByRole("tabpanel", { name: "Definition", exact: true })).toBeVisible();
  await expect(assignee).toBeVisible();
  expect([...workflowReads].sort()).toEqual(expectedReads);
});

for (const parallel of [false, true]) {
  test(`queues a manual message while ${parallel ? "running parallel steps" : "waiting for approval"}`, async ({ page }) => {
    await page.setViewportSize({ width: parallel ? 1280 : 390, height: 844 });
    await fixture(page, "en", { parallel });
    const messages: { id: string; text: string }[] = [];
    const actions: string[] = [];
    await page.route("**/threads/release-2/queue*", async route => {
      if (route.request().method() === "POST") {
        const { id, text, action } = route.request().postDataJSON();
        actions.push(action);
        messages.push({ id, text });
      }
      await route.fulfill({ json: { messages, paused: false } });
    });
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "POST" && /\/(messages|workflow-decisions|cancellations)$/.test(path)) actions.push(path);
    });
    await page.goto("/threads/release-2");
    const draft = page.locator("textarea[name=message]");
    await draft.fill("Review the release");
    await expect(page.locator(".composer-send-now, .send-button-cancel")).toHaveCount(0);
    if (parallel) await draft.press("Enter");
    else await page.locator(".composer-queue-button").click();
    await expect(draft).toHaveValue("");
    await expect(page.locator(".message-queue")).toContainText("Review the release");
    await expect(page.locator(".message-queue").getByRole("button", { name: /Send queued message/ })).toHaveCount(0);
    await expect(page.locator(parallel ? ".workflow-progress-actions" : ".workflow-controls").getByRole("button", { name: parallel ? "Cancel run" : /^Approve/ })).toBeInViewport();
    expect(actions).toEqual(["enqueue"]);
  });
}

test("sends a written Workflow answer without submitting the Thread composer", async ({ page }) => {
  await fixture(page, "en", { question: "Which region should we release to?" });
  await page.goto("/threads/release-2");

  const reply = page.getByRole("textbox", { name: "Your answer" });
  await reply.fill("  eu-west  ");
  const draft = page.locator("textarea[name=message]");
  await draft.fill("Separate message draft");
  const messages: string[] = [];
  const navigations: string[] = [];
  page.on("request", request => {
    if (request.isNavigationRequest()) navigations.push(request.url());
    if (request.method() === "POST" && /\/(messages|queue)$/.test(new URL(request.url()).pathname)) messages.push(request.url());
  });
  const submission = page.waitForRequest(request => request.isNavigationRequest()
    || request.url().endsWith("/threads/release-2/workflow-decisions"));
  await page.getByRole("button", { name: "Send answer" }).click();

  const decision = await submission;
  expect(decision.method()).toBe("POST");
  expect(decision.postDataJSON()).toEqual({
    kind: "answer", answer: "eu-west", workflowRunId: "Release checklist", workflowStepId: "step-18",
    assignmentId: "Release checklist-attempt-18", workflowAttempt: 1, expectedRevision: 18,
  });
  await expect(reply).toBeHidden();
  expect(navigations).toEqual([]);
  expect(messages).toEqual([]);
  await expect(draft).toHaveValue("Separate message draft");
});

test("approves a waiting Workflow Run in Task Activities", async ({ page }) => {
  const initialReads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/workflow-history") || url.searchParams.get("view") === "workflow") {
      initialReads.push(url.pathname);
    }
  });
  await fixture(page, "en");
  await page.goto("/projects/release?task=ship&recordTab=activity");

  const run = page.locator(".record-workflow-run").first();
  const summary = run.locator(".workflow-run-summary");
  await expect(summary.getByText("Waiting for approval", { exact: true })).toBeVisible();
  expect(initialReads).toEqual(["/api/v1/tasks/ship/workflow-history"]);
  await expect(run.getByRole("button", { name: /^Reject\b/ })).toBeVisible();
  const decision = page.waitForRequest(request => request.url().endsWith("/threads/release-2/workflow-decisions"));
  await run.getByRole("button", { name: /^Approve\b/ }).click();

  expect((await decision).postDataJSON()).toEqual({
    kind: "approve", workflowRunId: "Release checklist", workflowStepId: "step-18",
    assignmentId: "Release checklist-attempt-18", workflowAttempt: 1, expectedRevision: 18,
  });
  await expect(summary.getByText("Running", { exact: true })).toBeVisible();
  await expect(run.getByRole("button", { name: /^(Approve|Reject)\b/ })).toHaveCount(0);
});

for (const { width, height, language, labels } of [
  { width: 1280, height: 900, language: "en", labels: { current: "Current run", pending: "Waiting for approval", view: "View run details", steps: "Run steps", close: "Close", approve: "Approve" } },
  { width: 375, height: 812, language: "zh-CN", labels: { current: "当前执行", pending: "等待批准", view: "查看执行详情", steps: "执行步骤", close: "关闭", approve: "批准" } },
]) {
  test(`Workflow execution stays readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await fixture(page, language);
    await page.goto("/projects/release?task=ship&recordTab=activity");

    const summary = page.locator(".record-workflow-run").first();
    await expect(page.getByRole("heading", { name: labels.current })).toBeInViewport();
    for (const text of [currentStep, "Release Builder", labels.pending, /18\/20/]) {
      await expect(summary.locator(".workflow-run-summary").getByText(text)).toBeInViewport();
    }
    const history = page.locator(".record-workflow-history");
    await expect(history.getByRole("article")).toHaveCount(2);
    await expect(history.locator("details[open]")).toHaveCount(0);
    await expect(summary.locator(".record-workflow-details > summary")).toContainText("18/20");
    await expect(summary.locator(".workflow-slip")).toBeVisible();
    await expect(summary.locator(".record-workflow-details[open]")).toHaveCount(0);
    await history.locator(".record-workflow-details > summary").first().click();
    await expect(history.locator("details[open]")).toHaveCount(1);
    await expect(history.locator("details[open] [data-workflow-step-id]").getByText(lastStep)).toBeVisible();

    await summary.getByRole("link").click();
    const trigger = page.getByRole("button", { name: labels.view });
    // The summary can mount before the Thread finishes switching views.
    // Send Enter to the current button after the transcript has mounted.
    await expect(page.getByRole("log").getByText("Ship the release", { exact: true })).toBeVisible();
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog");
    const scrollRegion = dialog.getByRole("region", { name: labels.steps });
    await expect(dialog.getByRole("heading")).toBeFocused();
    await expect(dialog.locator(".workflow-run-summary").getByText(labels.pending)).toBeInViewport();
    await expect(scrollRegion.locator(".workflow-timeline-step")).toHaveCount(20);
    const scrollable = await scrollRegion.evaluate(region => [region, ...region.querySelectorAll<HTMLElement>("*")]
      .filter(element => !element.matches("[data-workflow-graph-viewport]") &&
        ["auto", "scroll"].includes(getComputedStyle(element).overflowY))
      .map(element => element.className));
    expect(scrollable).toEqual(["workflow-run-scroll"]);
    expect(await scrollRegion.evaluate(region => region.scrollWidth - region.clientWidth)).toBeLessThanOrEqual(1);
    const output = scrollRegion.locator("dd").filter({ hasText: lastLine });
    expect(await output.evaluate((element, line) => {
      const text = element.firstChild!;
      const range = document.createRange();
      range.setStart(text, element.textContent!.lastIndexOf(line));
      range.setEndAfter(text);
      const scroller = element.closest(".workflow-run-scroll")!;
      scroller.scrollTop += range.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
      const bounds = range.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom + 1;
    }, lastLine)).toBe(true);
    await scrollRegion.focus();
    await page.keyboard.press("End");
    await expect(scrollRegion.locator(".workflow-timeline-step").getByText(lastStep, { exact: true })).toBeInViewport();
    await expect(dialog.getByRole("button", { name: labels.close })).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    const decision = page.waitForRequest(request => request.url().endsWith("/threads/release-2/workflow-decisions"));
    await page.getByRole("button").filter({ has: page.getByText(labels.approve, { exact: true }) }).click();
    expect((await decision).postDataJSON()).toEqual({
      kind: "approve", workflowRunId: "Release checklist", workflowStepId: "step-18",
      assignmentId: "Release checklist-attempt-18", workflowAttempt: 1, expectedRevision: 18,
    });
  });
}

test("a phone thread keeps room for the transcript beside the workflow progress", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await fixture(page, "en");
  await page.goto("/threads/release-2");

  const progress = page.getByRole("region", { name: "Workflow timeline", exact: true });
  await expect(progress.getByRole("button", { name: "View run details" })).toBeVisible();
  // One summary line plus the current step: the details button rides beside
  // it, so the card stays a band rather than a third of the screen.
  expect((await progress.boundingBox())!.height).toBeLessThanOrEqual(100);
  const log = await page.getByRole("log").evaluate(element => element.getBoundingClientRect().height);
  expect(log).toBeGreaterThanOrEqual(200);
});

test("the workflow ledger survives forced colours and two-digit steps", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  await fixture(page, "en");
  await page.goto("/threads/release-2");
  await page.getByRole("button", { name: "View run details" }).click();
  const timeline = page.locator(".workflow-run-dialog .workflow-timeline");
  await expect(timeline.locator(".workflow-timeline-step")).toHaveCount(20);

  // The rail is a border, which forced colours keep; a background is dropped.
  const rail = await timeline.locator(".workflow-timeline-step").first().evaluate(step => {
    const style = getComputedStyle(step, "::before");
    return { drawn: parseFloat(style.borderInlineStartWidth) > 0, style: style.borderInlineStartStyle };
  });
  expect(rail).toEqual({ drawn: true, style: "solid" });

  // Only the step the run stopped at is current, and its band's leading
  // edge is a border too, so the highlight survives forced colours.
  const current = timeline.locator('.workflow-timeline-step[aria-current="step"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute("data-state", "waiting");
  await expect(current).toContainText(currentStep);
  const edge = await current.evaluate(step => {
    const style = getComputedStyle(step);
    return { drawn: parseFloat(style.borderInlineStartWidth) > 0, style: style.borderInlineStartStyle };
  });
  expect(edge).toEqual({ drawn: true, style: "solid" });

  // Every number, "20" included, sits inside its ring.
  const overflowing = await timeline.locator(".workflow-step-index").evaluateAll(marks => marks.filter(mark => {
    const range = document.createRange();
    range.selectNodeContents(mark);
    const text = range.getBoundingClientRect();
    const box = mark.getBoundingClientRect();
    return text.left < box.left + 2 || text.right > box.right - 2;
  }).map(mark => mark.textContent));
  expect(overflowing).toEqual([]);
});

test("a task's workflow run keeps a full-size thread link", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await fixture(page, "en");
  await page.goto("/projects/release?task=ship&recordTab=activity");
  const link = page.locator(".record-workflow-actions .record-inline-action").first();
  await expect(link).toBeVisible();
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(24);
});

test.describe("on a phone held in the hand", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("summary and cancel have separate touch targets during a run", async ({ page }) => {
    await fixture(page, "en", { parallel: true });
    await page.goto("/threads/release-2");
    const band = page.locator(".workflow-progress");
    const cancel = band.getByRole("button", { name: "Cancel run" });
    await expect(cancel).toBeVisible();
    expect((await band.boundingBox())!.height).toBeLessThanOrEqual(100);
    const target = (await cancel.boundingBox())!;
    expect(target.height).toBeGreaterThanOrEqual(44);
    const open = (await band.locator(".workflow-progress-open").boundingBox())!;
    expect(open.x + open.width).toBeLessThanOrEqual(target.x);
    await cancel.tap();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    const summary = (await band.locator(".workflow-run-summary").boundingBox())!;
    await page.touchscreen.tap(summary.x + summary.width / 2, summary.y + summary.height / 2);
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });

  test("the workflow band opens its run as a pulled sheet", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await fixture(page, "en");
    await page.goto("/threads/release-2");

    // The band is the control: its button keeps the name but draws a chevron,
    // and a tap anywhere on the band opens the run.
    const progress = page.getByRole("region", { name: "Workflow timeline", exact: true });
    const trigger = progress.getByRole("button", { name: "View run details" });
    await expect(trigger).toBeVisible();
    await expect(progress.locator(".workflow-progress-meter")).toBeVisible();
    expect((await progress.boundingBox())!.height).toBeLessThanOrEqual(100);
    const name = (await progress.locator(".workflow-run-name").boundingBox())!;
    await page.touchscreen.tap(name.x + name.width / 2, name.y + name.height / 2);

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.evaluate(() => Promise.allSettled(document.getAnimations().map(animation => animation.finished)));
    const sheet = (await dialog.boundingBox())!;
    expect(sheet.y).toBeGreaterThan(0);
    expect(Math.round(sheet.y + sheet.height)).toBe(844);

    // It opens on the step the run is waiting at, not on step 1.
    const scrollRegion = dialog.getByRole("region", { name: "Run steps" });
    await expect(scrollRegion.locator('.workflow-timeline-step[data-state="waiting"]')).toBeInViewport();
    // The summary stays pinned while the ledger scrolls under it.
    await scrollRegion.evaluate(region => { region.scrollTop = region.scrollHeight; });
    await expect(dialog.locator(".workflow-run-dialog-summary")).toBeInViewport();

    // Pulling the header down dismisses the sheet.
    const header = (await dialog.locator(".workflow-run-dialog-header").boundingBox())!;
    const x = header.x + header.width / 2;
    await page.mouse.move(x, header.y + 8);
    await page.mouse.down();
    await page.mouse.move(x, header.y + 60, { steps: 4 });
    await page.mouse.move(x, header.y + 160, { steps: 4 });
    await page.mouse.up();
    await expect(dialog).toBeHidden();
  });

  test("a task's run steps open from a full-height row", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await fixture(page, "en");
    await page.goto("/projects/release?task=ship&recordTab=activity");

    const details = page.locator(".record-workflow-history .record-workflow-details").first();
    const row = details.locator("summary");
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const chevron = details.locator(".record-workflow-chevron");
    await expect(chevron).toBeVisible();
    await row.tap();
    await expect(details).toHaveAttribute("open", "");
    await expect(chevron).toHaveCSS("rotate", "90deg");
  });
});


test.describe("parallel workflow visual snapshots", () => {
  // Pin timezone so recorded step timestamps match macOS CI (UTC) and local runs.
  test.use({ timezoneId: "Asia/Singapore" });

  for (const [theme, width] of [["dark", 390], ["light", 1440]] as const) {
    test(`parallel Workflow progress shows both branches at ${width}px in ${theme} mode`, { tag: "@visual" }, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await fixture(page, "en", { parallel: true, theme });
      await page.goto("/threads/release-2");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const trigger = page.getByRole("button", { name: "View run details" });
      await trigger.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.locator(".workflow-timeline-step")).toHaveCount(4);
      await expect(dialog.locator(".workflow-timeline-step").nth(0)).toHaveAttribute("data-state", "current");
      await expect(dialog.locator(".workflow-timeline-step").nth(1)).toHaveAttribute("data-state", "done");
      const depButton = dialog.getByRole("button", { name: "Release step 1 (Release Builder)", exact: true });
      await expect(depButton).toBeVisible();
      await depButton.click();
      await expect(dialog.locator('.workflow-timeline-step[data-workflow-step-id="step-0"]')).toBeFocused();
      await expect(dialog.getByText("Evidence from support", { exact: true })).toBeVisible();
      expect(await dialog.getByRole("region", { name: "Run steps" }).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      // Classic scrollbars reserve 15px here on some macOS runners. Compare
      // the same content width as overlay scrollbars after testing real overflow.
      await page.addStyleTag({ content: ".workflow-run-scroll { scrollbar-width: none; scrollbar-gutter: auto; }" });
      await compareAppearance(dialog, `workflow-${theme}`);
      await page.screenshot({ path: testInfo.outputPath("parallel-workflow.png") });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  }
});

test("parallel multi-blocked branches show independent reasons, all dependencies, and jump to target slip step", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await fixture(page, "en", { parallel: "multi_blocked" });
  await page.goto("/threads/release-2");
  await page.getByRole("button", { name: "View run details" }).click();
  const dialog = page.getByRole("dialog");

  await expect(dialog.locator('[data-workflow-step-id="step-0"]')).toContainText("Worker unavailable");
  await expect(dialog.locator('[data-workflow-step-id="step-1"]')).toContainText("An expected output was not recorded.");
  const synth = dialog.locator('[data-workflow-step-id="step-2"]');
  await expect(synth.getByRole("button", { name: "Release step 1 (Release Builder)" })).toBeVisible();
  await expect(synth.getByRole("button", { name: "Release step 2 (Release Builder)" })).toBeVisible();

  await dialog.locator('[data-workflow-step-id="step-1"]').getByRole("button", { name: "Go to retry" }).click();
  await expect(dialog).toBeHidden();
  const slip = page.locator(".workflow-slip");
  await expect(slip.getByRole("heading")).toBeFocused();
  await expect(slip).toContainText("Release step 2");
  await expect(slip).toContainText("An expected output was not recorded.");
});

for (const width of [390, 1280]) {
  test(`workflow retry distinguishes unsupported effort from a stale step at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await fixture(page, "en", { blocked: true });
    const endpoint = "**/threads/release-2/workflow-decisions";
    await page.route(endpoint, route => route.fulfill({ status: 409, json: {
      detail: { code: "unsupported_reasoning_effort", message: "Unsupported effort" },
    } }));
    await page.goto("/threads/release-2");
    const retry = page.locator(".workflow-slip").getByRole("button", { name: /^Retry step\b/ });
    await retry.click();
    const stale = page.getByText("This step has changed. The thread has been refreshed with the current state.");
    await expect(page.getByText("This model does not support the agent’s reasoning effort. Edit the agent profile, then retry the step.")).toBeVisible();
    await expect(stale).toHaveCount(0);
    await page.route(endpoint, route => route.fulfill({ status: 409, json: { detail: "workflow_stale_revision" } }));
    await retry.click();
    await expect(stale).toBeVisible();
  });
}

test("serial dependency focuses prerequisite, non-owner sees no action, and retry clears current block after reload", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });

  // Non-owner view: no slip and no action button inside the timeline.
  await fixture(page, "en", { blocked: true, userId: "bob" });
  await page.goto("/threads/release-2");
  await expect(page.locator(".workflow-slip")).toHaveCount(0);
  await expect(page.locator("textarea[name=message]")).toBeDisabled();
  await page.getByRole("button", { name: "View run details" }).click();
  const nonOwnerDialog = page.getByRole("dialog");
  await expect(nonOwnerDialog.getByText("Waiting for the Thread owner to retry or review").first()).toBeVisible();
  await expect(nonOwnerDialog.getByRole("button", { name: "Go to retry" })).toHaveCount(0);
  await nonOwnerDialog.locator('[data-workflow-step-id="step-19"]').getByRole("button", { name: /Release Builder/ }).click();
  await expect(nonOwnerDialog.locator('[data-workflow-step-id="step-18"]')).toBeFocused();
  await page.keyboard.press("Escape");

  // Owner retry flow: jump from timeline to retry slip, retry, and verify reload keeps history and clears block.
  await fixture(page, "en", { blocked: true, userId: "alice" });
  await page.goto("/threads/release-2");
  await page.getByRole("button", { name: "View run details" }).click();
  const ownerDialog = page.getByRole("dialog");
  await ownerDialog.locator('[data-workflow-step-id="step-18"]').getByRole("button", { name: "Go to retry" }).click();
  await expect(ownerDialog).toBeHidden();
  const slip = page.locator(".workflow-slip");
  await expect(slip.getByRole("heading")).toBeFocused();
  await slip.getByRole("button", { name: /^Retry step\b/ }).click();
  await expect(slip).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "View run details" }).click();
  const refreshedStep = page.getByRole("dialog").locator('[data-workflow-step-id="step-18"]');
  await expect(refreshedStep).toHaveAttribute("data-state", "current");
  await expect(refreshedStep.locator('[data-testid="workflow-attempt"]')).toHaveCount(1);
  await expect(refreshedStep).toContainText("The Agent's run failed.");
  await expect(refreshedStep.getByText("Waiting for the Thread owner to retry or review")).toHaveCount(0);
});

test("historical Task transfers wrap and reopen after reload", async ({ page }) => {
  await fixture(page, "en", { transfers: true });
  await page.goto("/projects/release?task=ship&recordTab=activity");
  const card = page.locator('details[data-transfer-kind="recovery"]');
  const summary = card.locator("summary");
  for (const width of [1600, 375]) {
    await page.setViewportSize({ width, height: 850 });
    await page.reload();
    await expect(summary.locator("svg")).toBeVisible({ timeout: 20_000 });
    await expect(summary).toContainText("Run failed");
    await expect(card).toHaveCSS("margin-block", "0px");
    await summary.press("Enter");
    await expect(card.getByText("Check logs")).toBeVisible();
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await summary.press("Space");
    await expect(card.getByText("Check logs")).toBeHidden();
  }
});

for (const width of [375, 1280]) {
  test(`Owner can return the review to the configured step at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await fixture(page, "en", { changesRequested: true });
    await page.goto("/threads/release-2");
    const panel = page.locator(".workflow-slip");
    await expect(panel.getByRole("heading")).toContainText("2/2 automatic iterations");
    await expect(page.getByRole("combobox", { name: "Tool permissions" })).toBeEnabled();
    await expect(panel).toContainText("Keep the selected Workflow while loading.");
    await expect(page.locator(".composer-textarea")).toBeEditable();
    await expect(panel.getByRole("button", { name: /Recheck with Release Builder/ })).toBeVisible();
    const send = panel.getByRole("button", { name: /Send back to Release Builder/ });
    await expect(send).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const request = page.waitForRequest(req => req.url().endsWith("/threads/release-2/workflow-decisions"));
    await send.click();
    expect((await request).postDataJSON()).toMatchObject({
      kind: "rework", redoStepId: "step-17", workflowStepId: "step-18", expectedRevision: 18,
    });
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".composer-textarea")).toBeEditable();
  });
}

test("Task Activities can request rework on the active review", async ({ page }) => {
  await fixture(page, "en", { changesRequested: true });
  await page.goto("/projects/release?task=ship&recordTab=activity");
  const current = page.locator(".record-workflow-run").first();
  await expect(current.locator(".workflow-slip")).toContainText("Keep the selected Workflow while loading.");
  const request = page.waitForRequest(req => req.url().endsWith("/threads/release-2/workflow-decisions"));
  await current.getByRole("button", { name: /Send back to Release Builder/ }).click();
  expect((await request).postDataJSON()).toMatchObject({
    kind: "rework", redoStepId: "step-17", workflowStepId: "step-18", expectedRevision: 18,
  });
});

for (const queued of [false, true]) {
  test(`Owner confirms a bound cancellation while ${queued ? "queued" : "running"}`, async ({ page }) => {
    await page.setViewportSize({ width: queued ? 375 : 1280, height: 812 });
    await fixture(page, "en", { queued, parallel: !queued });
    const requests: string[] = [];
    page.on("request", req => {
      if (/\/(workflow-decisions|cancellations)$/.test(new URL(req.url()).pathname)) requests.push(req.url());
    });
    await page.goto("/threads/release-2");
    await expect(page.locator(".workflow-controls, .composer-working-line")).toHaveCount(0);
    const controls = page.locator(".composer-targets");
    await expect(controls.getByRole("combobox", { name: "Tool permissions" })).toBeEnabled();
    if (queued) {
      await expect(page.locator(".queued-run")).toBeVisible();
      await expect(page.locator(".queued-run button")).toHaveCount(0);
    }
    const band = page.locator(".workflow-progress");
    const actions = band.locator(".workflow-progress-actions");
    const cancel = actions.getByRole("button", { name: "Cancel run" });
    await expect(actions.getByRole("button")).toHaveText(["Cancel run", "View run details"]);
    await expect(cancel).toBeInViewport();
    const summary = (await band.locator(".workflow-run-summary").boundingBox())!;
    const buttons = (await actions.boundingBox())!;
    if (queued) expect(buttons.y).toBeGreaterThanOrEqual(summary.y + summary.height);
    else expect(buttons.x).toBeGreaterThanOrEqual(summary.x + summary.width);
    expect(buttons.x + buttons.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await cancel.click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(cancel).toBeFocused();
    expect(requests).toHaveLength(0);
    await cancel.press("Enter");
    const request = page.waitForRequest(req => req.url().endsWith("/workflow-decisions"));
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel run" }).click();
    const step = queued ? 18 : 0;
    expect((await request).postDataJSON()).toEqual({
      kind: "cancel", workflowRunId: "Release checklist", workflowStepId: `step-${step}`,
      workflowAttempt: 1, assignmentId: `Release checklist-attempt-${step}`, expectedRevision: 18,
    });
    expect(requests).toHaveLength(1);
  });
}

test("a non-owner can inspect a running workflow but cannot cancel or change permissions", async ({ page }) => {
  await fixture(page, "en", { parallel: true, userId: "bob" });
  await page.goto("/threads/release-2");
  await expect(page.getByRole("button", { name: "View run details" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel run" })).toHaveCount(0);
  await expect(page.locator(".composer-targets").getByRole("combobox", { name: "Tool permissions" })).toBeDisabled();
});

for (const continuation of ["active", "limit"] as const) {
  test(`Workflow continuation controls remain reachable when ${continuation}`, async ({ page }) => {
    await page.setViewportSize({ width: continuation === "active" ? 1280 : 390, height: 844 });
    await fixture(page, "en", { continuation });
    await page.goto("/threads/release-2");
    const slip = page.locator(".workflow-slip");
    await expect(slip).toContainText("Check pairing before the next handoff");
    const request = page.waitForRequest(req => req.url().endsWith("/workflow-decisions"));
    await slip.getByRole("button", { name: continuation === "active" ? "Pause continuation" : "Continue once" }).click();
    expect((await request).postDataJSON()).toMatchObject({
      kind: continuation === "active" ? "pause" : "resume", workflowStepId: "step-18", expectedRevision: 18,
    });
  });
}

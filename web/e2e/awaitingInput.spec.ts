import { expect, test, type Page } from "@playwright/test";

/* A task whose agent stopped to ask a question. Before this surface the
   thread looked finished and the task page only said "input is needed", so
   nobody could tell what to answer or where. */
const stamp = "2026-10-10T09:00:00.000Z";
const QUESTION = "Which vault holds the staging signing key — ops or platform?";
const computerId = "device:u:host";
const reviewer = {
  id: "agt_reviewer", displayName: "Reviewer", executorKind: "claude", defaultRole: "reviewer", supervisorUserId: "u",
  enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null, createdAt: stamp, updatedAt: stamp,
  placements: [{ id: "placement-reviewer", agentId: "agt_reviewer", computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
};
const node = { id: "node", userId: "u", workspaceId: "host", computerId, name: "Computer", activeRuns: [],
  online: true, stale: false, status: "ready", agents: { claude: "ready" }, capabilities: ["thread-workspaces", "task-workspaces", "round-result"] };
const said = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Both vaults hold a key named `staging-signing`, and they differ. Rotating the wrong one would break deploys, so I stopped before touching either." }] } });
const session = {
  id: "keys-thread", title: "Rotate the staging keys", taskGoal: "Rotate the staging signing keys", workspacePath: "/workspace",
  computerId, daemonNodeId: "node", ownerUserId: "u", ownerAgentId: reviewer.id, participants: ["human"], status: "completed", phase: "completed",
  finalOutcome: `The round reported it is blocked. ${QUESTION}`, workOutcome: "blocked",
  createdAt: stamp, updatedAt: stamp,
  agentRuns: [{ id: "run-1", agent: "claude", logicalAgentId: reviewer.id, status: "completed", startedAt: stamp, completedAt: stamp, artifactIds: [] }],
  artifacts: [], decisions: [], activeRoundId: "asking-round",
  collaborationRounds: [{
    roundId: "asking-round", collaborationId: "asking-work", source: "task", purpose: "accomplish",
    strategy: "direct", address: { kind: "room" },
    assignments: [{ assignmentId: "asking-assignment", agentId: reviewer.id, mode: "action" }],
    workScope: { kind: "task", taskId: "rotate-keys" },
  }],
  events: [
    { id: "e1", type: "agent.started", sessionId: "keys-thread", timestamp: stamp, runId: "run-1", agent: "claude", logicalAgentId: reviewer.id },
    { id: "e2", type: "agent.output", sessionId: "keys-thread", timestamp: stamp, runId: "run-1", agent: "claude", stream: "stdout", text: `${said}\n` },
    { id: "e3", type: "agent.completed", sessionId: "keys-thread", timestamp: stamp, runId: "run-1", agent: "claude", status: "completed", exitCode: 0 },
  ],
  eventCount: 3, artifactCount: 0, runCount: 1,
};
const task = {
  id: "rotate-keys", number: 12, title: "Rotate the staging keys", description: "", priority: "high", status: "waiting_for_human",
  waitingReason: `The round reported it is blocked. ${QUESTION}`, isRoutine: false,
  linkedSessionIds: [session.id], ownerUserId: "u", assignedAgentId: reviewer.id, createdAt: stamp, updatedAt: stamp, events: [], activity: [],
};

const BLOCKED_ROUND_PREAMBLE = "The round reported it is blocked.";

/** The wait as the backend projects it onto a task response (`task_awaiting`
 *  in backend/relay/collaboration/awaiting.py); the web renders it as is. A
 *  test that needs the backend's legacy rewording passes `awaiting` itself. */
function projectedWait(waitingTask: Record<string, unknown>, thread: Record<string, unknown>, taskScoped: boolean) {
  const reason = String(waitingTask.waitingReason ?? "");
  const asked = reason.startsWith(BLOCKED_ROUND_PREAMBLE);
  return {
    questionId: "wait-1",
    kind: asked ? "question" : "check",
    text: asked ? reason.slice(BLOCKED_ROUND_PREAMBLE.length).trim() || null : reason,
    options: asked ? (thread.inputOptions as string[] | undefined) ?? [] : [],
    notes: [],
    // A legacy linked thread is not where the task waits.
    sessionId: taskScoped ? thread.id : "elsewhere",
    resumable: true,
    ...(waitingTask.awaiting as Record<string, unknown> | undefined),
  };
}

async function serve(page: Page, theme: "light" | "dark", taskScoped = true, overrides: Partial<typeof session> & Record<string, unknown> = {}, taskOverrides: Record<string, unknown> = {}, language = "en"): Promise<string[]> {
  const sent: string[] = [];
  const thread = { ...(taskScoped ? session : { ...session, activeRoundId: undefined, collaborationRounds: [] }), ...overrides };
  const merged = { ...task, ...taskOverrides };
  const waitingTask = { ...merged, awaiting: projectedWait(merged, thread, taskScoped) };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let body: unknown = { sessions: [thread], agents: [reviewer], teams: [], tasks: [waitingTask], nodes: [node], projects: [], sandboxes: [], skills: [], files: [], entries: [] };
    if (path.endsWith("/queue")) body = { messages: [], paused: false };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme, language } };
    if (path.endsWith(`/threads/${session.id}`)) body = thread;
    if (path.endsWith(`/threads/${session.id}/events`)) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      return;
    }
    if (path.endsWith(`/tasks/${task.id}`)) body = waitingTask;
    if (path.endsWith("/runs")) body = { taskId: task.id, runs: [] };
    if (path.endsWith(`/tasks/${task.id}/events`)) body = { events: [] };
    if (request.method() === "POST" && path.endsWith(`/threads/${session.id}/decisions`)) body = thread;
    if (request.method() === "POST" && path.endsWith(`/threads/${session.id}/messages`)) {
      sent.push(JSON.parse(request.postData() ?? "{}").text);
      body = { ...thread, status: "running" };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return sent;
}

test("a task thread shows the saved account avatar on the user turn only", async ({ page }) => {
  await serve(page, "light");
  await page.setViewportSize({ width: 1920, height: 1000 });
  const avatarPreset = "/avatars/agents/lorelei-48.svg";
  await page.route("**/auth/me", (route) => route.fulfill({ json: {
    authenticated: true,
    user: { id: "u", userId: "u", username: "Designer", role: "user", theme: "light", language: "en", avatarPreset, displayRole: "Product lead" },
  } }));
  await page.goto(`/threads/${session.id}`);
  await expect(page.locator(".msg-user-rail img").first()).toHaveAttribute("src", avatarPreset);
  const role = page.locator(".msg-user-role").first();
  await expect(role).toHaveText("Product lead");
  const name = (await page.locator(".msg-user-identity .msg-speaker-name").first().boundingBox())!;
  expect((await role.boundingBox())!.y).toBeGreaterThanOrEqual(name.y + name.height);
  await expect(page.locator(".msg-agent .msg-user-role")).toHaveCount(0);
  await expect(page.locator(".msg-agent").first()).toBeVisible();
  await expect(page.locator(`.msg-agent img[src="${avatarPreset}"]`)).toHaveCount(0);
});

test("another owner's task thread never borrows the viewer's avatar or role", async ({ page }) => {
  await serve(page, "light", true, { ownerUserId: "other" }, { ownerUserId: "other" });
  await page.route("**/auth/me", (route) => route.fulfill({ json: {
    authenticated: true,
    user: { id: "u", userId: "u", username: "Viewer", role: "user", theme: "light", language: "en",
      avatarPreset: "/avatars/agents/lorelei-48.svg", displayRole: "Product lead" },
  } }));
  await page.goto(`/threads/${session.id}`);
  await expect(page.locator(".msg-user").first()).toBeVisible();
  await expect(page.locator(".msg-user-rail img, .msg-user-role")).toHaveCount(0);
});

test("a legacy linked thread does not promise to resume a task", async ({ page }) => {
  await serve(page, "light", false);
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer asks" });
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText(QUESTION);
  await expect(prompt).toContainText("Your reply continues the work.");
  await expect(prompt).not.toContainText("Your reply resumes");
  await expect(prompt.getByRole("link", { name: "Open task #12" })).toHaveCount(0);
});

test("an offered answer is one click, and sends as the reply", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sent = await serve(page, "light", true, { inputOptions: ["Ops vault", "Platform vault"] });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer asks" });
  const answers = prompt.getByRole("list", { name: "Answers" });
  await expect(answers.getByRole("button", { name: /^(Ops|Platform) vault$/ })).toHaveText(["1Ops vault", "2Platform vault"]);
  await expect(answers).toHaveCSS("display", "flex");
  await expect(prompt.getByRole("button", { name: "Edit choice" })).toBeVisible();
  await expect(prompt.getByRole("link", { name: "Open task #12" })).toBeVisible();
  await prompt.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await answers.getByRole("button", { name: "Platform vault", exact: true }).hover();
  await prompt.screenshot({ path: testInfo.outputPath("awaiting-choices.png") });
  await answers.getByRole("button", { name: "Platform vault", exact: true }).click();
  await expect.poll(() => sent).toEqual(["Platform vault"]);
});

test("waits for the Task question before sending a typed answer", async ({ page }) => {
  await serve(page, "light");
  const taskContext = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/api/v1/tasks" && url.searchParams.get("threadId") === session.id, async route => {
    await taskContext.promise;
    await route.fallback();
  });
  try {
    await page.goto(`/computers/${encodeURIComponent(computerId)}/threads/${session.id}`);
    await expect(page.getByRole("log")).toContainText("Both vaults hold a key");
    await page.locator("textarea").fill("Use the platform vault");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  } finally {
    taskContext.resolve();
  }
  const reply = page.waitForRequest(request => request.method() === "POST"
    && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/messages`));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  expect((await reply).postDataJSON()).toMatchObject({ text: "Use the platform vault", questionId: "wait-1" });
});

test("a gate stop offers the agent's own next steps below the response with a free composer", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gate = "Work needs attention. Work 6fc1d579-ef85-4b54-9ceb-444985f8ea6c is not accepted: missing.";
  const steps = ["Run the key rotation on production", "Add a rollback note to the runbook"];
  const sent = await serve(page, "dark", true, { finalOutcome: gate, nextSteps: steps }, {
    waitingReason: gate,
    awaiting: { text: "A required step ended without reporting what it did." },
  });
  await page.goto(`/threads/${session.id}`);
  await expect(page.locator(".awaiting-input")).toHaveCount(0);
  await expect(page.getByText("A required step ended without reporting what it did.", { exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder("Answer Reviewer…")).toHaveCount(0);
  const prompt = page.getByRole("region", { name: "Suggested next steps" });
  await expect(prompt.locator(".next-steps-item")).toHaveText(steps);
  await prompt.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await prompt.screenshot({ path: testInfo.outputPath("awaiting-check.png") });
  const message = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/messages`));
  await prompt.getByRole("button", { name: steps[0], exact: true }).click();
  expect((await message).postDataJSON().questionId).toBe("wait-1");
  await expect.poll(() => sent).toEqual([steps[0]]);
});

test("a gate stop with no suggestions lets the person mark the task done", async ({ page }) => {
  const gate = "The work can't be accepted yet. A required step failed to run.";
  await serve(page, "light", true, { finalOutcome: gate }, { waitingReason: gate });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer stopped before finishing" });
  await expect(prompt).toContainText("A required step failed to run.", { timeout: 3000 });
  await expect(page.getByRole("region", { name: "Suggested next steps" })).toHaveCount(0);
  const decide = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/decisions`));
  await expect(prompt.getByRole("button", { name: "Resolve and recheck" })).toBeVisible();
  await prompt.getByRole("button", { name: "More…" }).click();
  await prompt.getByRole("button", { name: "Mark #12 as complete" }).click();
  expect((await decide).postDataJSON().kind).toBe("mark_done");
  await expect(prompt.getByText("#12 marked as complete.")).toBeVisible();
});

test("a round limit with no suggestions can be answered on mobile when another Task owns the round", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, "light", true, {
    collaborationRounds: [{ ...session.collaborationRounds[0], workScope: { kind: "task", taskId: "another-task" } }],
  }, {
    awaiting: { kind: "budget", text: "The Task reached its round limit." },
  });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer reached its round limit" });
  await expect(prompt).toBeVisible({ timeout: 3000 });
  await expect(prompt.getByRole("button", { name: /Mark #12 as complete/ })).toHaveCount(0);
  await prompt.getByRole("button", { name: "Answer", exact: true }).click();
  const input = page.locator(".composer-input-wrap textarea");
  await expect(input).toBeFocused();
  await input.fill("Continue with staging only.");
  const message = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/messages`));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  expect((await message).postDataJSON()).toMatchObject({ text: "Continue with staging only.", questionId: "wait-1" });
});

test("an approval sends the id of the Task's current wait", async ({ page }) => {
  await serve(page, "light", true, { finalOutcome: "Waiting for approval before the next step." }, {
    awaiting: { kind: "approval", text: "Waiting for approval before the next step." },
  });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Approve Reviewer’s work to continue" });
  const message = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/messages`));
  await prompt.getByRole("button", { name: "Approve and continue" }).click();
  expect((await message).postDataJSON()).toMatchObject({ questionId: "wait-1", approve: true });
});

for (const kind of ["check", "budget"] as const) {
  test(`${kind} recovery uses follow-ups on mobile and accepts a custom message`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sent = await serve(page, "dark", true, { nextSteps: ["Finish the staging rollout"] }, {
      awaiting: { kind, unreported: kind === "check", text: "A required step ended without reporting what it did." },
    });
    await page.goto(`/threads/${session.id}`);
    await expect(page.locator(".awaiting-input")).toHaveCount(0);
    const offers = page.getByRole("region", { name: "Suggested next steps" });
    await expect(offers).toBeVisible();
    const bounds = await offers.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath(`recovery-follow-up-${kind}-mobile.png`) });
    const message = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith(`/threads/${session.id}/messages`));
    await page.locator(".composer-input-wrap textarea").fill("Continue with staging only.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await message).postDataJSON().questionId).toBe("wait-1");
    await expect.poll(() => sent).toEqual(["Continue with staging only."]);
  });
}

test("an offered answer containing an unknown mention sends literally", async ({ page }) => {
  const sent = await serve(page, "light", true, { inputOptions: ["@Unknown deploy", "Staging"] });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer asks" });
  await prompt.getByRole("button", { name: "@Unknown deploy", exact: true }).click();
  await expect.poll(() => sent).toEqual(["@Unknown deploy"]);
});

test("an unstructured list stays in the question with every item visible", async ({ page }) => {
  const question = "Please provide these details:\n" + Array.from({ length: 7 }, (_, i) => `- Detail ${i + 1}`).join("\n");
  const reason = `The round reported it is blocked. ${question}`;
  await serve(page, "light", true, { finalOutcome: reason }, { waitingReason: reason });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.getByRole("region", { name: "Reviewer asks" });
  await expect(prompt.locator("blockquote")).toHaveText(question);
  await expect(prompt.getByRole("list", { name: "Answers" }).getByRole("button")).toHaveAccessibleName("Suggest options");
  await expect(prompt.getByRole("button", { name: "Answer", exact: true })).toBeEnabled();
});

for (const theme of ["light", "dark"] as const) {
  for (const mobile of [false, true]) {
    test(`a waiting thread asks its question at the composer (${theme}, ${mobile ? "mobile" : "desktop"})`, async ({ page }, testInfo) => {
      await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
      const sent = await serve(page, theme);
      await page.goto(`/threads/${session.id}`);
      const prompt = page.getByRole("region", { name: "Reviewer asks" });
      await expect(prompt).toBeVisible();
      await expect(page.locator(".run-receipt-outcome")).toHaveText("Waiting for your answer");
      await expect(prompt).toContainText(QUESTION);
      await expect(prompt).not.toContainText("The round reported");
      await expect(prompt).toContainText("Your reply resumes #12.");
      await expect(page.getByPlaceholder("Answer Reviewer…")).toBeVisible();
      // Measure the resting position, not a frame of the dock-in motion.
      await prompt.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
      const [slip, card] = await Promise.all([
        prompt.boundingBox(),
        page.locator(".composer-input-wrap").boundingBox(),
      ]);
      // Docked: the slip's bottom edge sits on the card's top edge.
      expect(Math.abs(slip!.y + slip!.height - card!.y)).toBeLessThanOrEqual(2);
      expect(slip!.x).toBeGreaterThanOrEqual(0);
      expect(slip!.x + slip!.width).toBeLessThanOrEqual(mobile ? 390 : 1440);
      await page.screenshot({ path: testInfo.outputPath(`awaiting-thread-${theme}-${mobile ? "mobile" : "desktop"}.png`) });

      await prompt.getByRole("button", { name: "Answer", exact: true }).click();
      await expect(page.getByPlaceholder("Answer Reviewer…")).toBeFocused();
      await page.keyboard.type("Use the ops vault.");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(() => sent).toEqual(["Use the ops vault."]);
    });
  }

  test(`the waiting task quotes the question and leads with reply (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, theme);
    await page.goto(`/tasks/${task.id}?tab=activity`);
    const panel = page.getByRole("region", { name: "Next steps" });
    await expect(panel).toContainText("Your input is needed");
    await expect(panel.locator("blockquote")).toHaveText(QUESTION);
    await expect(panel).toHaveCSS("display", "grid");
    await expect(panel.locator("blockquote")).toHaveCSS("white-space", "pre-wrap");
    const reply = panel.getByRole("link", { name: "Reply in thread" });
    // The one filled control in the panel: answering is the way forward.
    const fill = await reply.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(fill).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    await panel.screenshot({ path: testInfo.outputPath(`awaiting-task-${theme}.png`) });
  });
}

test("a finished task turn sends its suggested next step directly", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const steps = ["Rotate the production key the same way", "Add a runbook entry for this rotation"];
  const sent = await serve(page, "light", true, {
    finalOutcome: "Rotated the staging key.", workOutcome: "reported_done", nextSteps: steps,
  }, { status: "done", waitingReason: undefined });
  await page.goto(`/threads/${session.id}`);
  await expect(page.getByRole("region", { name: "Reviewer asks" })).toHaveCount(0);
  const offers = page.getByRole("region", { name: "Suggested next steps" });
  await expect(offers).toHaveCSS("display", "grid");
  await expect(offers.locator(".next-steps-item")).toHaveText(steps);
  await offers.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await offers.getByRole("button", { name: steps[1], exact: true }).hover();
  await page.screenshot({ path: testInfo.outputPath("next-steps.png") });
  await offers.getByRole("button", { name: steps[0], exact: true }).click();
  await expect.poll(() => sent).toEqual([steps[0]]);
});

test("mobile follow-up suggestions keep creation separate on the same row", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const steps = ["补一份回归测试", "检查手机上的导出流程", "整理本次修改，生成一份可供团队评审的变更清单"];
  const sent = await serve(page, "light", true, {
    finalOutcome: "导出功能已更新。", workOutcome: "reported_done", nextSteps: steps,
  }, { status: "done", waitingReason: undefined }, "zh-CN");
  const created: unknown[] = [];
  await page.route(url => url.pathname.endsWith("/tasks"), async route => {
    if (route.request().method() !== "POST") return route.fallback();
    created.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...task, id: "new-task", number: 13, title: steps[0], status: "backlog", linkedSessionIds: [] } });
  });
  await page.goto(`/threads/${session.id}`);
  const offers = page.locator(".next-steps:not([data-readonly])");
  await expect(offers.getByText("后续建议", { exact: true })).toBeVisible();
  await expect(offers.locator(".next-steps-item")).toHaveText(steps);
  await expect(offers.getByRole("list")).toHaveCSS("border-top-width", "0px");
  const action = offers.getByRole("button", { name: `创建待办任务：${steps[0]}` });
  const suggestion = offers.getByRole("button", { name: steps[0], exact: true });
  await expect(action.locator("svg")).toBeVisible();
  await expect(action.getByText("创建任务")).toBeHidden();
  const icon = (await action.boundingBox())!;
  const row = (await suggestion.boundingBox())!;
  expect(icon.width).toBeGreaterThanOrEqual(44);
  expect(icon.height).toBeGreaterThanOrEqual(44);
  expect(icon.x).toBeGreaterThanOrEqual(row.x + row.width - 1);
  expect(Math.abs(icon.y - row.y)).toBeLessThan(1);
  await offers.screenshot({ path: info.outputPath("follow-up-zh.png") });
  await action.click();
  const confirm = offers.getByRole("group", { name: "根据此建议新建任务" });
  await expect(confirm).toContainText("无项目");
  await offers.screenshot({ path: info.outputPath("follow-up-confirm-zh.png") });
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(confirm).toBeHidden();
  expect(created).toEqual([]);
  await action.click();
  await confirm.getByRole("button", { name: "新建任务" }).click();
  const saved = offers.getByRole("button", { name: "打开任务 #13" });
  await expect(saved).toHaveText("#13", { useInnerText: true });
  expect(created).toEqual([{ title: steps[0] }]);
  expect(sent).toEqual([]);
  await suggestion.click();
  await expect.poll(() => sent).toEqual([steps[0]]);
});

test("editing a short choice preserves the draft and sends nothing", async ({ page }, info) => {
  const sent = await serve(page, "light", true, { inputOptions: ["运维团队", "平台团队"] },
    { awaiting: { text: "预发布环境使用哪个团队的密钥库？" } }, "zh-CN");
  await page.goto(`/threads/${session.id}`);
  const prompt = page.locator(".awaiting-input");
  const draft = page.locator("textarea[name=message]");
  await draft.fill("只更新预发布环境");
  await expect(prompt.getByRole("button", { name: "编辑选项" })).toBeVisible();
  await prompt.screenshot({ path: info.outputPath("quick-answers-zh.png") });
  await prompt.getByRole("button", { name: "编辑选项" }).click();
  await prompt.getByRole("button", { name: /平台团队/ }).click();
  await expect(draft).toHaveValue("只更新预发布环境\n平台团队");
  await expect(draft).toBeFocused();
  expect(sent).toEqual([]);
});

test("a narrow runtime prompt submits all answers only on the final question", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const permissionRequests = [{
    id: "q1", runId: "run-1", agent: "claude", logicalAgentId: reviewer.id,
    toolName: "AskUserQuestion", input: "{}", requestedAt: stamp,
    questions: [
      { id: "env", text: "要检查哪些环境？", multiSelect: true, options: [{ label: "开发" }, { label: "预发布" }] },
      { id: "vault", text: "使用哪个密钥库？", options: [
        { label: "运维团队", description: "仅检查运维团队维护的密钥库，不更新平台团队的配置。" },
        { label: "平台团队" },
      ] },
    ],
  }];
  await serve(page, "dark", true, { status: "running", phase: "running", permissionRequests }, {}, "zh-CN");
  const decisions: unknown[] = [];
  await page.route(url => url.pathname.endsWith("/permission-requests/q1"), async route => {
    decisions.push(route.request().postDataJSON());
    await route.fulfill({ json: session });
  });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.locator(".permission-prompt");
  await prompt.getByRole("checkbox", { name: "开发" }).click();
  await prompt.getByRole("checkbox", { name: "预发布" }).click();
  await prompt.screenshot({ path: info.outputPath("multi-select-zh.png") });
  await prompt.getByRole("button", { name: "下一题" }).click();
  await expect(prompt.getByRole("radiogroup")).toHaveAttribute("data-layout", "rows");
  await prompt.getByRole("radio", { name: "平台团队", exact: true }).click();
  await expect(prompt.getByRole("button", { name: "提交" })).toBeInViewport({ ratio: 0.99 });
  await prompt.screenshot({ path: info.outputPath("descriptions-zh.png") });
  expect(await prompt.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(decisions).toEqual([]);
  await prompt.getByRole("button", { name: "提交" }).click();
  await expect.poll(() => decisions).toEqual([{ decision: "allow", answers: { env: ["开发", "预发布"], vault: ["平台团队"] } }]);
});

test("a progress request discusses the pause without answering the task", async ({ page }) => {
  await serve(page, "light", true, {}, { awaiting: { kind: "budget", text: "Round limit reached." } });
  await page.goto(`/threads/${session.id}`);
  const message = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/messages"));
  await page.getByRole("button", { name: "Summarize progress" }).click();
  const payload = (await message).postDataJSON();
  expect(payload.intent).toBe("discuss");
  expect(payload.questionId).toBeUndefined();
  expect(payload.approve).toBeUndefined();
});

test("a standing tool grant requires explicit confirmation of the agent and scope", async ({ page }, info) => {
  const permissionRequests = [{
    id: "tool-1", runId: "run-1", agent: "claude", logicalAgentId: reviewer.id,
    toolName: "Bash", input: JSON.stringify({ command: "npm test" }), requestedAt: stamp,
  }];
  await serve(page, "light", true, { status: "running", phase: "running", permissionRequests }, {}, "zh-CN");
  const decisions: unknown[] = [];
  await page.route(url => url.pathname.endsWith("/permission-requests/tool-1"), async route => {
    decisions.push(route.request().postDataJSON());
    await route.fulfill({ json: session });
  });
  await page.goto(`/threads/${session.id}`);
  const prompt = page.locator(".permission-prompt");
  await expect(prompt.getByRole("button", { name: "允许一次" })).toBeVisible();
  await expect(prompt.getByRole("button", { name: "始终允许" })).toHaveCount(0);
  await expect(prompt.getByRole("textbox")).toHaveCount(0);
  await prompt.screenshot({ path: info.outputPath("permission-zh.png") });
  await prompt.getByRole("button", { name: "更多…" }).click();
  await prompt.getByRole("button", { name: "始终允许" }).click();
  await expect(prompt).toContainText("在本对话中始终放行 Reviewer 的 Bash");
  expect(decisions).toEqual([]);
  await prompt.getByRole("button", { name: "确认始终允许" }).click();
  await expect.poll(() => decisions).toEqual([{ decision: "allow", always: true }]);
});

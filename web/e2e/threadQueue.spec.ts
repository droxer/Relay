import { expect, test, type Page } from "@playwright/test";

import en from "../src/i18n/locales/en/translation.json" with { type: "json" };
import zhCN from "../src/i18n/locales/zh-CN/translation.json" with { type: "json" };
import zhTW from "../src/i18n/locales/zh-TW/translation.json" with { type: "json" };

const stamp = "2026-11-12T00:00:00Z";
const agent = { id: "agt_reviewer", displayName: "Reviewer", executorKind: "claude", defaultRole: "reviewer", supervisorUserId: "u", enabled: true, availability: "ready", version: 1, skills: [], deletedAt: null, createdAt: stamp, updatedAt: stamp,
  placements: [{ id: "p1", agentId: "agt_reviewer", computerId: "device:u:host", daemonNodeId: "node", desiredState: "active", status: "ready" }] };
const node = { id: "node", userId: "u", computerId: "device:u:host", workspaceId: "host", name: "Laptop", activeRuns: [], online: true, stale: false, status: "ready", agents: { claude: "ready" }, capabilities: ["thread-workspaces"] };
const fillerOutput = Array.from({ length: 48 }, (_, i) => `Checking release item ${i + 1}.`).join("\n\n");
const thread = { id: "queue-thread", taskGoal: "Review the release", workspacePath: "/workspace", computerId: node.computerId, daemonNodeId: node.id, ownerUserId: "u", ownerAgentId: agent.id, participants: ["human"], participantAgentIds: [agent.id], status: "running", phase: "claude", createdAt: stamp, updatedAt: stamp,
  execution: { phase: "running", confirmed: true }, agentRuns: [{ id: "r1", agent: "claude", logicalAgentId: agent.id, status: "running", startedAt: stamp, artifactIds: [] }], artifacts: [], decisions: [], collaborationRounds: [],
  events: [
    { id: "e1", sessionId: "queue-thread", runId: "r1", agent: "claude", logicalAgentId: agent.id, type: "agent.started", timestamp: stamp },
    { id: "e2", sessionId: "queue-thread", runId: "r1", agent: "claude", type: "agent.output", stream: "stdout", text: `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: fillerOutput }] } })}\n`, timestamp: stamp },
  ],
  eventCount: 2 };

for (const theme of ["light", "dark"] as const) for (const language of ["en", "zh-CN", "zh-TW"] as const) {
  const catalog = language === "en" ? en : language === "zh-CN" ? zhCN : zhTW;
  const copy = catalog.queue;
  const label = (value: string) => value.replace("{{number}}", "1");
  test(`queue synchronizes laptop and phone, with recoverable errors (${theme}, ${language})`, async ({ browser }, info) => {
    const laptop = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    let queue: { messages: { id: string; text: string; addressAgentIds?: string[] }[]; paused: boolean; removed?: { message: { id: string; text: string; addressAgentIds?: string[] }; beforeId: string | null; removedAt: string } } = { messages: [], paused: false };
    let fail = false;
    const delivered: string[] = [];
    async function serve(page: Page) {
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        let body: unknown = { sessions: [thread], agents: [agent], nodes: [node], teams: [], tasks: [], projects: [], skills: [], sandboxes: [], files: [], entries: [] };
        if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "u", userId: "u", username: "Designer", role: "user", theme, language } };
        if (path.endsWith(`/threads/${thread.id}`)) body = thread;
        if (path.endsWith("/events")) { await route.fulfill({ contentType: "text/event-stream", body: "" }); return; }
        if (path.endsWith("/cancellations")) {
          if (!route.request().postDataJSON().preserveQueue) queue.paused = true;
          body = thread;
        }
        if (path.endsWith("/queue")) {
          if (route.request().method() === "POST") {
            if (fail) { await route.fulfill({ status: 503, json: { detail: "Connection unavailable. Try again." } }); return; }
            const { action, id, text, addressAgentIds } = route.request().postDataJSON();
            if (action === "enqueue") {
              expect(addressAgentIds).toEqual([agent.id]);
              queue.messages.push({ id, text, addressAgentIds });
            }
            if (action === "steer") {
              delivered.push(queue.messages.find(message => message.id === id)!.text);
              queue.messages = queue.messages.filter(message => message.id !== id);
            }
            if (action === "revise") {
              expect(route.request().postDataJSON().revision).toBe(0);
              const selected = queue.messages.find(message => message.id === id)!;
              expect(selected.addressAgentIds).toEqual([agent.id]);
              selected.text = text;
            }
            if (action === "remove") {
              const index = queue.messages.findIndex(m => m.id === id);
              // The backend stamps a removal; undo is offered for five seconds after it.
              if (index >= 0) queue.removed = { message: queue.messages[index], beforeId: queue.messages[index + 1]?.id ?? null, removedAt: new Date().toISOString() };
            }
            if (action === "undo_remove" && queue.removed) {
              const before = queue.messages.findIndex(m => m.id === queue.removed!.beforeId);
              queue.messages.splice(before < 0 ? queue.messages.length : before, 0, queue.removed.message);
              delete queue.removed;
            }
            if (action === "remove" || action === "edit") queue.messages = queue.messages.filter(m => m.id !== id);
            if (action === "pause") queue.paused = true;
            if (action === "resume") queue.paused = false;
          }
          body = queue;
        }
        await route.fulfill({ json: body });
      });
      await page.goto(`/threads/${thread.id}`);
    }
    const a = await laptop.newPage(); const b = await phone.newPage();
    await serve(a);
    // At the bottom of the transcript, the turn's own live indicator is in view so the composer does not repeat it.
    await expect(a.locator(".composer-working-text")).toHaveCount(0);
    await expect(a.locator(".thread-status-badge")).toHaveCount(1); // Only the rail row's icon-only badge; header badge stands down.
    await expect(a.locator(".conversation-status")).toHaveCount(0); // Selected row subline stands down too.
    await a.locator(".transcript").evaluate(el => { el.scrollTop = 0; });
    await expect(a.locator(".composer-working-text")).toBeVisible();
    await expect(a.locator(".composer-working-text")).toHaveText(catalog.thread.agent_working.replace("{{agent}}", agent.displayName));
    const editor = a.locator("textarea").first();
    await editor.fill("Then check the release notes on mobile");
    await editor.press("Enter");
    await expect(a.locator(".message-queue")).toContainText(copy.saved.replace("{{count}}", "1"));
    await expect(a.locator(".composer-working-text")).toBeHidden();
    await serve(b);
    await expect(b.locator(".message-queue")).toContainText("Then check the release notes on mobile");
    for (const page of [a, b]) {
      const guidance = page.locator(".message-queue-guidance");
      await expect(guidance).toBeVisible();
      await expect(guidance).toHaveCSS("font-size", "14px");
    }
    await expect(b.locator(".message-queue-recipient")).toContainText("Reviewer");
    await expect(b.locator(".message-queue-recipient-mark")).toHaveCSS("width", "20px");
    await expect(a.locator(".message-queue-actions")).toHaveCSS("opacity", "1");
    await b.locator(".message-queue-more").click();
    await expect(b.getByRole("button", { name: label(copy.steer_item), exact: true })).toBeVisible();
    await b.getByRole("button", { name: label(copy.remove_item), exact: true }).click();
    await b.screenshot({ path: info.outputPath("queue-undo-phone.png") });
    await b.getByRole("button", { name: copy.undo, exact: true }).click();
    const preview = b.getByRole("button", { name: `${label(copy.preview_item)}: Then check the release notes on mobile` });
    await preview.click();
    await expect(b.locator(".message-queue-preview")).toContainText("Then check the release notes on mobile");
    await expect(b.locator("textarea").first()).toHaveValue("");
    const editBox = await b.locator(".message-queue-preview button").boundingBox();
    const listBox = await b.locator(".message-queue-list").boundingBox();
    expect(editBox!.y + editBox!.height).toBeLessThanOrEqual(listBox!.y + listBox!.height + 1);
    await b.screenshot({ path: info.outputPath("queue-expanded-phone.png") });
    const composer = b.locator("textarea").first();
    await composer.fill("Then check the release notes on mobile");
    await b.getByRole("button", { name: copy.edit, exact: true }).click();
    const inline = b.locator(".message-queue-editor textarea");
    await expect(inline).toHaveValue("Then check the release notes on mobile");
    await inline.fill("Revised mobile instructions");
    await b.getByRole("button", { name: copy.save, exact: true }).click();
    await expect(inline).toHaveCount(0);
    await expect(b.locator(".message-queue-recipient")).toContainText("Reviewer");
    await expect(a.locator(".message-queue")).toContainText("Revised mobile instructions");
    await expect(b.locator("textarea").first()).toHaveValue("Then check the release notes on mobile");
    await b.getByRole("button", { name: label(copy.remove_item), exact: true }).click();
    await expect(a.locator(".message-queue-item")).toHaveCount(0);
    fail = true;
    await b.locator(".composer-queue-button").click();
    await expect(b.locator(".message-queue").getByRole("alert")).toContainText(copy.errors.change_failed);
    await expect(b.locator("textarea").first()).toHaveValue("Then check the release notes on mobile");
    fail = false;
    await b.getByRole("button", { name: catalog.composer.retry_send, exact: true }).click();
    await expect(b.locator(".message-queue")).toContainText(copy.saved.replace("{{count}}", "1"));
    await b.getByRole("button", { name: catalog.composer.stop, exact: true }).click();
    await expect(b.locator(".message-queue")).toContainText(("paused" in copy ? copy.paused : copy.paused_one).replace("{{count}}", "1"));
    // The desktop just saw an empty queue, which polls every five seconds.
    await expect(a.locator(".message-queue")).toContainText(("paused" in copy ? copy.paused : copy.paused_one).replace("{{count}}", "1"), { timeout: 7_000 });
    await b.getByRole("button", { name: copy.resume, exact: true }).click();
    await expect(b.locator(".message-queue")).toContainText(copy.saved.replace("{{count}}", "1"));
    for (const [name, page] of [["desktop", a], ["phone", b]] as const) {
      await expect(page.locator(".message-queue")).toBeVisible();
      const box = await page.locator(".message-queue").boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      await page.waitForTimeout(400);
      await page.screenshot({ path: info.outputPath(`queue-${theme}-${name}.png`) });
    }
    await composer.fill("Urgent correction");
    await b.screenshot({ path: info.outputPath("queue-composer-phone.png") });
    await b.locator(".composer-send-now").click();
    await expect(composer).toHaveValue("");
    expect(delivered).toEqual(["Urgent correction"]);
    expect(queue.messages.map(message => message.text)).toEqual(["Then check the release notes on mobile"]);

    await composer.fill("Verify the layout");
    await b.locator(".composer-queue-button").click();
    const toggle = b.locator(".message-queue-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toContainText("Then check the release notes on mobile");
    await expect(b.locator(".message-queue-list")).toBeHidden();
    expect(await toggle.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(44);
    expect(await toggle.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await toggle.click();
    await expect(b.locator(".message-queue-item")).toHaveCount(2);
    await expect(b.locator(".message-queue-list")).toBeVisible();
    await laptop.close(); await phone.close();
  });
}

async function openPlanThread(page: Page, runtime: string, events: object[], history: object[] = []) {
  const run = { ...thread.agentRuns[0], agent: runtime };
  const current = {
    ...thread, phase: runtime,
    agentRuns: history.length ? [{ ...run, id: "r0", status: "completed", completedAt: stamp }, run] : [run],
    events: events.map(event => ({ ...event, agent: runtime })), eventCount: history.length + events.length,
    eventStart: history.length, eventOffset: history.length, eventsRevision: "d".repeat(64),
  };
  const reviewer = { ...agent, executorKind: runtime };
  const computer = { ...node, agents: { [runtime]: "ready" } };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "" });
    if (path.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user: {
      id: "u", userId: "u", username: "Designer", role: "user", theme: "dark", language: "zh-CN",
    } } });
    if (path.endsWith(`/threads/${thread.id}`)) {
      const params = new URL(route.request().url()).searchParams;
      if (params.has("before")) {
        expect(params.get("view")).toBe("transcript");
        expect(params.get("before")).toBe(String(history.length));
        return route.fulfill({ json: { eventStart: 0, eventCount: history.length, events: history } });
      }
      return route.fulfill({ json: current });
    }
    return route.fulfill({ json: { sessions: [current], agents: [reviewer], nodes: [computer], teams: [], tasks: [], projects: [],
      skills: [], sandboxes: [], files: [], entries: [], messages: [], paused: false } });
  });
  await page.goto(`/threads/${thread.id}`);
}

test("live subtasks recover a running Codex plan beyond the latest transcript window", async ({ page }) => {
  const started = { ...thread.events[0], agent: "codex" };
  const plan = { type: "item.started", item: { id: "todo", type: "todo_list", items: [
    { text: "Inspect", completed: true, status: "completed" },
    { text: "Verify", completed: false, status: "in_progress" },
  ] } };
  const history = [
    { ...started, id: "earlier", runId: "r0" },
    { ...started, id: "done", runId: "r0", type: "agent.completed", status: "completed" },
    { id: "follow-up", type: "user.message", sessionId: thread.id, timestamp: stamp, text: "Check the release" },
    started,
    { ...thread.events[1], agent: "codex", sequence: 0, text: JSON.stringify(plan) + "\n" },
  ];
  const output = { type: "item.completed", item: { id: "answer", type: "agent_message", text: fillerOutput } };
  await openPlanThread(page, "codex", [
    { ...thread.events[1], id: "e3", sequence: 1, text: JSON.stringify(output) + "\n" },
  ], history);
  const summary = page.locator(".composer .run-plan summary");
  await expect(summary).toBeInViewport();
  await expect(summary).toContainText("1/2");
  await expect(summary.locator(".run-plan-current")).toHaveText("Verify");
});

for (const runtime of ["pi", "opencode", "antigravity", "grok"]) {
  test(`live subtasks show the latest ${runtime} plan after a follow-up`, async ({ page }) => {
    function plan(completed: boolean) {
      const items = [
        { text: "Inspect", status: completed ? "completed" : "in_progress" },
        { text: "Verify", status: completed ? "in_progress" : "pending" },
      ];
      if (runtime === "pi") return {
        type: "tool_execution_start", toolName: "relay_update_plan",
        args: { plan: items.map(({ text, status }) => ({ step: text, status })) },
      };
      return { type: "relay.runtime.plan", items };
    }
    const delivery = runtime === "opencode" || runtime === "grok" ? "interrupt" : "steer";
    await openPlanThread(page, runtime, [
      thread.events[0],
      { ...thread.events[1], sequence: 0, text: JSON.stringify(plan(false)) + "\n" },
      { id: "e3", sessionId: thread.id, runId: "r1", type: "user.live_message", timestamp: stamp, delivery, text: "Verify too" },
      { ...thread.events[1], id: "e4", sequence: 1, text: JSON.stringify(plan(true)) + "\n" },
    ]);
    const summary = page.locator(".composer .run-plan summary");
    await expect(summary).toBeInViewport();
    await expect(summary).toContainText("1/2");
    await expect(summary.locator(".run-plan-current")).toHaveText("Verify");
    if (runtime === "antigravity") {
      await page.reload();
      await expect(summary.locator(".run-plan-current")).toHaveText("Verify");
    }
  });
}

test("live subtasks stay docked above the composer on desktop and phone", async ({ page }, info) => {
  const todos = [
    { content: "检查受影响的页头组件和测试", status: "completed" },
    { content: "统一全局页头和侧边栏间距", status: "completed" },
    { content: "调整记录页、项目页和首页的页头", status: "completed" },
    { content: "缩小移动端顶部栏的内边距", status: "in_progress" },
    { content: "运行测试并检查页面布局", status: "pending" },
  ];
  const output = { type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos } }] } };
  await openPlanThread(page, "claude", [...thread.events, {
    ...thread.events[1], id: "e3", text: JSON.stringify(output) + "\n",
  }]);
  const panel = page.locator(".composer .run-plan");
  const summary = panel.locator("summary");
  await expect(summary).toContainText("3/5");
  await expect(panel.locator("ul")).toBeHidden();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(summary.locator(".run-plan-current")).toHaveText(todos[3].content);
    await page.locator(".composer").screenshot({ path: info.outputPath(`subtasks-closed-${width}.png`) });
    await summary.click();
    await expect(panel.locator("li")).toHaveCount(5);
    await expect(panel.locator(".run-plan-current")).toBeHidden();
    await expect(panel.locator("li").first()).toContainText("已完成");
    await expect(panel.locator("li").last()).toContainText("待开始");
    await expect(panel.locator('[data-status="in_progress"]')).toContainText(todos[3].content);
    await expect(panel.locator("ul")).toBeInViewport();
    await expect(page.locator(".composer-textarea")).toBeInViewport();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.locator(".composer").screenshot({ path: info.outputPath(`subtasks-${width}.png`) });
    await panel.getByRole("button", { name: /缩小移动端/ }).click();
    await expect(page.locator(".msg-agent.streaming")).toBeFocused();
    await summary.press("Enter");
    await expect(panel.locator("ul")).toBeHidden();
  }
});

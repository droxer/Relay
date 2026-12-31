import { chromium, expect } from "@playwright/test";

const [baseURL, thread, status] = process.argv.slice(2);
if (new URL(baseURL).hostname !== "127.0.0.1") throw new Error("Expected a disposable Relay backend");

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const context = await browser.newContext({ baseURL, locale: "en", serviceWorkers: "block" });
  const login = await context.request.post("/api/v1/auth/login", {
    data: { username: "alice", password: "userpass" },
  });
  expect(login.ok()).toBe(true);
  const offers = await context.request.get("/api/v1/agents/default-offers");
  expect(offers.ok()).toBe(true);
  for (const { computerId, executorKinds } of (await offers.json()).offers) {
    const declined = await context.request.post("/api/v1/agents/default-offers/decline", { data: { computerId, executorKinds } });
    expect(declined.ok()).toBe(true);
  }
  await context.addInitScript(() => localStorage.setItem("relay-web.signedIn", "1"));
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  if (status === "chat") await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/threads/${thread}`);
  const field = page.locator("textarea[name=message]");
  await field.fill("@E2E Agent @Second Agent " + (status === "chat" ? "limit" : status));
  await expect(page.getByRole("checkbox", { name: "Group discussion" })).toHaveCount(0);
  const sent = page.waitForResponse(response => response.url().includes("/messages?") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  expect((await sent).status()).toBe(202);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByText("Paused", { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await expect(page.locator(".team-handoff-dots, .queued-run, .step-followup-status, .composer-working-line")).toHaveCount(0);
  await expect(field).toHaveAccessibleName("Message 2 agents");
  await page.getByRole("button", { name: "2 agents", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Second Agent", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  if (status === "interrupt") {
    await field.fill("Focus on mobile");
    const queued = page.waitForResponse(r => r.url().includes("/queue") && r.request().method() === "POST", { timeout: 15000 });
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    expect((await queued).ok()).toBe(true);
    await expect(page.getByText("Queued for resume · Goes before agent replies")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send now" })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.locator(".msg-agent").filter({ hasText: status === "interrupt" ? "Mobile first" : "Question 13?" }).first()).toBeVisible({ timeout: 30000 });
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".msg-agent").filter({ hasText: "Could we cache this?" }).first()).toBeVisible();
  await expect(field).toHaveAccessibleName("Message 2 agents");
  await expect(page.locator(".step-followup-status")).toHaveCount(0);
  await page.getByRole("combobox", { name: "2 agents", exact: true }).click();
  await expect(page.locator(".composer-audience-header")).toContainText("Second Agent");
  await page.keyboard.press("Escape");
  await expect(page.getByText(status === "chat" ? "Reply limit reached" : "Discussion ended", { exact: true })).toBeVisible();
  if (status === "chat") await expect(page.locator(".conversation-end")).toContainText("@E2E Agent Question 13?");
  const proceed = page.getByRole("button", { name: "Continue discussion", exact: true });
  await proceed.click();
  await expect(field).toHaveValue("Let’s continue this discussion." + (status === "chat" ? "\n@E2E Agent Question 13?" : ""));
  await expect(field).toBeFocused();
  await expect(page.locator(".deliberation-result").last()).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (status === "chat") {
    await field.fill("Keep my draft");
    const summary = page.getByRole("button", { name: "Summarize discussion", exact: true });
    await page.route(url => url.pathname.endsWith("/messages") && url.searchParams.get("view") === "compact", route => route.fulfill({ status: 409, json: { detail: "Discussion changed" } }), { times: 1 });
    await summary.click();
    const retry = page.getByRole("button", { name: "Retry summary" });
    await expect(retry).toBeVisible();
    await expect(field).toHaveValue("Keep my draft");
    const response = page.waitForResponse(r => r.url().includes("/messages?") && r.request().method() === "POST");
    await retry.click();
    const accepted = await response;
    expect(accepted.status()).toBe(202);
    const body = accepted.request().postDataJSON();
    expect(body.intent).toBe("discuss");
    expect(body.addressAgentIds).toHaveLength(1);
    expect(body.deliberation.summaryOfRoundId).toBeTruthy();
    await expect(page.getByText("Discussion summary", { exact: true })).toBeVisible();
    await expect(field).toHaveValue("Keep my draft");
    await page.reload();
    await expect(page.locator(".msg-agent").filter({ hasText: "No explicit agreement." }).first()).toBeVisible();
    await expect(field).toHaveAccessibleName("Message 2 agents");
    await expect(summary).toHaveCount(0);
    await field.fill("");
    await proceed.click();
    const continuation = page.waitForResponse(r => r.url().includes("/messages?") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const continued = await continuation;
    expect(continued.status()).toBe(202);
    const followUp = continued.request().postDataJSON();
    expect(followUp.intent).toBe("discuss");
    expect(followUp.deliberation).toBeUndefined();
    expect(followUp.addressAgentIds).toEqual((await sent).request().postDataJSON().addressAgentIds);
    await expect(page.getByText("Discussion ended", { exact: true })).toBeVisible({ timeout: 15000 });
  }
} finally {
  await browser.close();
}

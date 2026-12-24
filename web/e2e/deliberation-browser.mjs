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
  await field.fill("@E2E Agent @Second Agent " + status);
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
  await expect(page.locator(".msg-agent").filter({ hasText: status === "interrupt" ? "Mobile first" : "Ten minutes" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".msg-agent").filter({ hasText: "Could we cache this?" }).first()).toBeVisible();
  await expect(field).toHaveAccessibleName("Message 2 agents");
  await expect(page.locator(".step-followup-status")).toHaveCount(0);
  await page.getByRole("combobox", { name: "2 agents", exact: true }).click();
  await expect(page.locator(".composer-audience-header")).toContainText("Second Agent");
  await page.keyboard.press("Escape");
} finally {
  await browser.close();
}

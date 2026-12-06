import { chromium, expect } from "@playwright/test";

const [baseURL, taskThread, thread, task, turns] = process.argv.slice(2);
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

  async function expectOutput({ progress, reply }) {
    const message = page.locator(".msg-agent").filter({ hasText: reply });
    await expect(message).toBeVisible();
    const original = message.getByRole("button", { name: "Original reasoning", exact: true });
    await expect(original).toHaveAttribute("aria-expanded", "false");
    await expect(message).not.toContainText("Checking the approach in the original runtime language.");
    await expect(message.locator(".md-body")).toHaveText([progress, reply]);
    await original.click();
    await expect(message).toContainText("Checking the approach in the original runtime language.");
  }

  await page.goto(`/threads/${taskThread}`);
  await expectOutput(JSON.parse(task));
  await page.goto(`/threads/${thread}`);
  for (const [index, turn] of JSON.parse(turns).entries()) {
    await page.locator("textarea[name=message]").fill(turn.input);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.locator(".msg-user").filter({ hasText: turn.input })).toBeVisible();
    await expect.poll(async () => {
      const response = await context.request.get(`/api/v1/threads/${thread}`);
      return (await response.json()).agentRuns[index]?.status;
    }).toBe("completed");
    await expectOutput(turn);
  }
} finally {
  await browser.close();
}

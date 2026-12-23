import { readFile } from "node:fs/promises";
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

  const open = status === "open";
  if (open || status === "unresolved") await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/threads/${thread}`);
  await page.getByRole("checkbox", { name: "Group discussion" }).check();
  if (!open) await page.getByRole("button", { name: "Independent discussion" }).click();
  for (const name of ["E2E Agent", "Second Agent"]) {
    await page.getByRole("checkbox", { name, exact: true }).check();
  }
  await page.getByRole("combobox", { name: open ? "Moderator" : "Arbiter" }).click();
  await page.getByRole("option", { name: "Second Agent" }).click();
  if (!open) await page.getByRole("combobox", { name: "Round limit" }).click();
  if (!open) await page.getByRole("option", { name: "Up to 2 rounds" }).click();
  await page.locator("textarea[name=message]").fill(status);
  const sent = page.waitForResponse(response => response.url().includes("/messages?") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  expect((await sent).status()).toBe(202);
  if (open) {
    await page.getByRole("button", { name: "Pause after active turns" }).click();
    await expect(page.getByText(/· Paused$/)).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.locator(".deliberation-reply-head").filter({hasText: "Reply"})).toHaveCount(2);
  }
  const result = page.getByRole("region", { name: "Discussion result" });
  await expect(result).toContainText("more reliable");
  const participants = result.getByRole("list", { name: "Participants" });
  await expect(participants).toContainText("E2E Agent");
  await expect(participants.locator("[data-arbiter]")).toContainText("Second Agent");
  await expect(participants.locator("[data-arbiter]")).toContainText(open ? "Moderator" : "Arbiter");
  await expect(page.locator(".msg-agent dt").filter({hasText:"Evidence"}).first()).toBeVisible();
  await expect(page.locator(".msg-agent").filter({hasText:"private-proof"}).first()).toBeVisible();
  if (status === "unresolved") await expect(result).toContainText("The owner must decide");
  await page.reload();
  await expect(result).toContainText("more reliable");
  async function download(name) {
    const waiting = page.waitForEvent("download");
    await result.getByRole("link", { name, exact: true }).click();
    const file = await waiting;
    expect(file.suggestedFilename()).toMatch(/\.json$/);
    return JSON.parse(await readFile(await file.path(), "utf8"));
  }
  const first = await download(open ? "All rounds" : "Round 1");
  expect(first.rounds).toHaveLength(1);
  expect(first.rounds[0].submissions.map(row => row.evidence)).toEqual(Array(open ? 4 : 2).fill("private-proof"));
  expect(first.rounds[0].decision.rationale).toBe("more reliable");
  if (status === "unresolved") {
    const second = await download("Round 2");
    expect(second.rounds[0].round).toBe(2);
    expect(second.rounds[0].decision.disagreement).toBe("B costs less");
    expect((await download("All rounds")).rounds).toEqual([...first.rounds, ...second.rounds]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
} finally {
  await browser.close();
}

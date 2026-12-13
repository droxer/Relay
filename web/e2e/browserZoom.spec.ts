import { chromium, expect, test } from "@playwright/test";
import { resolve } from "node:path";
import { mockApi } from "./taskListFixture";

test("browser zoom at 200% keeps task filters and results accessible", async ({ baseURL }) => {
  const extension = resolve("e2e/zoom");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", baseURL, viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const page = context.pages()[0];
    await mockApi(page);
    await page.goto("/computers/node%3Afilters/tasks");
    const trigger = page.getByRole("button", { name: "Add filter" });
    await expect(trigger).toBeVisible();
    expect(await page.evaluate(() => innerWidth)).toBe(1280);
    expect(await worker.evaluate("globalThis.doubleZoom()")).toBe(2);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(640);
    await expect(trigger).toBeInViewport();
    await trigger.press("Enter");
    await expect(page.getByRole("option", { name: /^Priority/ })).toBeVisible();
    for (const value of ["Priority", "High"]) {
      await page.keyboard.type(value);
      await expect(page.getByRole("option", { name: value, exact: true })).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
    }
    await expect(page).toHaveURL(/priority=high/);
    await expect(page.getByText("Urgent fix", { exact: true }).first()).toBeVisible();
    const clear = page.locator(".backlog-filter-chips").getByRole("button", { name: "Clear" });
    await expect(clear).toBeInViewport();
    await clear.press("Enter");
    await expect(page.getByText("Tidy docs", { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(640);
  } finally {
    await context.close();
  }
});

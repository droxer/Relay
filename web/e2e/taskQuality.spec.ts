import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { mockApi, task } from "./taskListFixture";

for (const width of [375, 640, 1280]) {
  test(`large task list stays operable at ${width}px`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: width === 640 ? 400 : 800 });
    await page.clock.setFixedTime(new Date("2026-09-02T12:00:00Z"));
    await mockApi(page);
    const tasks = Array.from({ length: 302 }, (_, i) => task(i + 1,
      i === 0 ? "Review " + "invoice_export_".repeat(12) : `Verify invoice batch ${i + 1}`, i % 3 ? "normal" : "high"));
    await page.route("**/api/v1/tasks?*", async route => {
      const params = new URL(route.request().url()).searchParams;
      const position = Number(params.get("page") ?? 1);
      const offset = (position - 1) * 25;
      await route.fulfill({ json: { tasks: tasks.slice(offset, offset + 25), issueCount: tasks.length,
        sectionCounts: { backlog: tasks.length, assigned: 0, queued: 0, running: 0, review: 0, done: 0, cancelled: 0 },
        page: { page: position, total: tasks.length }, tags: [] } });
    });
    await page.goto("/computers/node%3Afilters/tasks");
    const rows = page.locator(".backlog-rows");
    await expect(rows.getByText(tasks[0].title, { exact: true }).first()).toBeVisible();
    if (width === 1280) await expect(page.locator(".sec-nav-count").first()).toHaveText("302");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (browserName === "chromium" && process.platform === "darwin") {
      await expect(page).toHaveScreenshot(`tasks-${width}.png`, {
        maxDiffPixels: 100,
        stylePath: join(import.meta.dirname, "taskQuality.css"),
      });
    }
    const next = rows.getByRole("button", { name: "Next page" });
    await next.press("Enter");
    await expect(rows.getByText(tasks[25].title, { exact: true }).first()).toBeVisible();
    await expect(rows.getByText(tasks[0].title)).toHaveCount(0);
  });
}

test("slow task reads show progress and a keyboard retry restores the queue", async ({ page }) => {
  await mockApi(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let failed = true;
  await page.route("**/api/v1/tasks?*", async route => {
    await gate;
    if (failed) return route.fulfill({ status: 503, json: { detail: "Unavailable" } });
    await route.fallback();
  });
  await page.goto("/issues");
  const queue = page.locator(".issues-page");
  await expect(queue.locator(".list-skeleton")).toContainText("Loading tasks");
  const filters = queue.locator(".backlog-filter-chips");
  const top = (await filters.boundingBox())!.y;
  release();
  const retry = queue.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible({ timeout: 10000 });
  failed = false;
  await retry.press("Enter");
  await expect(queue.getByText("Urgent fix", { exact: true }).first()).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(Math.abs((await filters.boundingBox())!.y - top)).toBeLessThanOrEqual(1);
});

test("Tab reaches the filter and Escape returns to the trigger at half viewport size", async ({ page, isMobile }) => {
  test.skip(isMobile, "Desktop hardware keyboard navigation");
  await page.setViewportSize({ width: 640, height: 400 });
  await mockApi(page);
  await page.goto("/computers/node%3Afilters/tasks");
  const trigger = page.getByRole("button", { name: "Add filter" });
  await expect(trigger).toBeVisible();
  for (let i = 0; i < 60 && !await trigger.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: /^Priority/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

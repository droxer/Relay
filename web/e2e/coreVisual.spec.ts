import { expect, test } from "@playwright/test";
import { mockApi } from "./taskListFixture";
import { compareAppearance } from "./visual";

// The Thread greeting depends on local time.
test.use({ timezoneId: "Asia/Singapore" });

// Cold static-export chunks and mocked auth/data can exceed 5s under CI load.
const startupTimeout = 15_000;

const views = [
  ["threads", "/threads/new", "#chat-panel", "form.composer"],
  ["tasks", "/computers/node%3Afilters/tasks", ".tasks-workspace", ".backlog-rows"],
  ["settings", "/settings/appearance", "#settings-panel", ".settings-page"],
] as const;

for (const [name, path, panel, ready] of views) {
  for (const width of [390, 1280]) {
    for (const theme of ["light", "dark"]) {
      test(`core visual ${name} at ${width}px in ${theme}`, { tag: "@visual" }, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.clock.setFixedTime(new Date("2026-09-02T12:00:00Z"));
        await mockApi(page, {}, { theme, onboarding: { dismissedAt: "2026-09-01T00:00:00Z" } });
        await page.goto(path);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme, { timeout: startupTimeout });
        await expect(page.locator(ready)).toBeVisible({ timeout: startupTimeout });
        const surface = page.locator(panel);
        await expect(surface).toBeVisible();
        if (name === "threads") await expect(surface.locator(".landing-mode-tabs")).toBeVisible();
        if (name === "tasks") await expect(surface.getByText("Urgent fix", { exact: true }).first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        // Appearance & Language renders unvendored macOS system CJK glyphs
        // (简体中文 / 繁體中文) whose rasterization differs by ~230–340 pixels
        // across macOS versions (e.g., macos-15 CI vs newer local macOS).
        await compareAppearance(surface, `${name}-${width}-${theme}`, name === "settings" ? { maxDiffPixels: 500 } : undefined);
      });
    }
  }
}

test("a returning user without agents can open setup from a new chat", async ({ page }) => {
  await mockApi(page, {}, { onboarding: { dismissedAt: "2026-09-01T00:00:00Z" } });
  await page.goto("/threads/new");
  await page.locator(".composer-setup").getByRole("button", { name: "New agent" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".composer-setup")).toBeVisible();
});

test("agent setup leaves a saved new-chat draft editable", async ({ page }) => {
  await mockApi(page, {}, { onboarding: { dismissedAt: "2026-09-01T00:00:00Z" } });
  await page.addInitScript(() => {
    sessionStorage.setItem('relay-web.draft:["u","new"]', "Continue this draft");
  });
  await page.goto("/threads/new");
  await expect(page.locator(".chat-agent-select")).toContainText("No agent available");
  await expect(page.locator(".composer-textarea")).toHaveValue("Continue this draft");
  await expect(page.locator(".composer-setup")).toHaveCount(0);
});

test("desktop computer tasks keep a 48px row and open creation from the header", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mockApi(page, {}, { onboarding: { dismissedAt: "2026-09-01T00:00:00Z" } });
  await page.goto("/computers/node%3Afilters/tasks");
  const workspace = page.locator(".computer-workspace");
  await expect(workspace.getByRole("row").filter({ hasText: "Urgent fix" })).toHaveCSS("height", "48px");
  await workspace.getByRole("navigation").getByRole("button", { name: "New task" }).click();
  await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
});

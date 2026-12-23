import { release } from "node:os";
import { expect, test } from "@playwright/test";
import { mockApi } from "./taskListFixture";
import { compareAppearance } from "./visual";

// The Thread greeting depends on local time.
test.use({ timezoneId: "Asia/Singapore" });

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
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(page.locator(ready)).toBeVisible();
        const surface = page.locator(panel);
        await expect(surface).toBeVisible();
        if (name === "tasks") await expect(surface.getByText("Urgent fix", { exact: true }).first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        // macOS 15 (Darwin 24) uses different system glyphs for the Chinese language names.
        const suffix = name === "settings" && release().startsWith("24.") ? "-macos15" : "";
        await compareAppearance(surface, `${name}-${width}-${theme}${suffix}`);
      });
    }
  }
}

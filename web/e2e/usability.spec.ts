import axe from "axe-core";
import { test, expect } from "@playwright/test";

const screens = [
  ["/home", "#home-panel"], ["/threads", "#thread-panel"], ["/issues", ".issues-page"],
  ["/tasks", ".tasks-workspace"], ["/automations", ".routine-page"], ["/projects", "#thread-panel"],
  ["/agents", "#agents-panel"], ["/workflows", "#workflows-panel"], ["/computers", "#computer-panel"], ["/connections", "#connections-panel"], ["/skills", "#skills-panel"],
  ...["account", "notifications", "tags", "appearance", "language"].map(section => ["/settings/" + section, "#settings-panel"]),
  ...["dashboard", "users", "computers", "waitlist", "organization"].map(section => ["/admin/" + section, "#admin-panel"]),
];

for (const width of [375, 768, 1440]) {
  test.describe("width " + width, () => {
    test.use({ reducedMotion: "reduce", viewport: { width, height: 900 }, hasTouch: width < 1000, isMobile: width < 1000 });
    for (const theme of ["light", "dark"]) for (const language of ["en", "zh-CN", "zh-TW"]) {
      test("layout " + theme + " " + language, async ({ page }, info) => {
        test.setTimeout(120_000);
        const user = { id: "u", userId: "u", username: "Reviewer", role: "admin", theme, language,
          onboarding: { dismissedAt: "2026-12-01T00:00:00Z" } };
        const issues: string[] = [];
        page.on("pageerror", error => issues.push(page.url() + " " + error.message));
        await page.route("**/api/**", async route => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/auth/me")) return route.fulfill({ json: { authenticated: true, user } });
          if (path.endsWith("/notifications/preferences")) return route.fulfill({ json: { kinds: ["task_completed"], mutedKinds: [] } });
          if (path.endsWith("/notifications/decision-email")) return route.fulfill({ json: { available: true, enabled: false } });
          if (path.includes("/admin/")) return route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } });
          return route.fulfill({ json: { tasks: [], sessions: [], agents: [], teams: [], skills: [], projects: [], workflows: [],
            tags: [], connections: [], notifications: [], sandboxes: [], nodes: [], users: [], items: [], homeTaskNeedsYou: 0 } });
        });
        for (const [path, selector] of screens) {
          await page.goto(path);
          await expect(page.locator(selector).first(), path).toBeVisible({ timeout: 4000 });
          await expect(page.locator("html")).toHaveAttribute("lang", language);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await page.evaluate(() => document.fonts.ready);
          await page.keyboard.press("Tab");
          // These checks measure settled layout, not animation playback.
          // A finished promise can remain pending for an idle/paused animation.
          await page.evaluate(() => new Promise<void>(resolve => {
            for (const animation of document.getAnimations()) {
              const endTime = animation.effect?.getComputedTiming().endTime;
              if (typeof endTime === "number" && Number.isFinite(endTime) && animation.playbackRate !== 0) {
                animation.finish();
              }
            }
            requestAnimationFrame(() => resolve());
          }));
          const findings = await page.evaluate(() => {
            const results = [];
            if (document.documentElement.scrollWidth > innerWidth + 1) results.push("overflow");
            const active = document.activeElement;
            if (active && active !== document.body && !active.getClientRects().length) results.push("hidden focus");
            return results;
          });
          for (const finding of findings) issues.push(path + " " + finding);
          await page.addScriptTag({ content: axe.source });
          const violations = await page.evaluate(async () => {
            const report = await (window as Window & { axe: typeof axe }).axe.run(document, {
              runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
            });
            return report.violations.flatMap(rule => rule.nodes.map(node =>
              [rule.id, node.target.join(" "), node.failureSummary].join(" ")));
          });
          for (const violation of violations) issues.push(path + " " + violation);
          const help = page.locator("[data-help]:visible").first();
          if (["/agents", "/workflows", "/skills", "/automations"].includes(path)) {
            await expect(help, path).toBeVisible();
            if (width < 1000) {
              const box = await help.boundingBox();
              expect(Math.min(box!.width, box!.height), path).toBeGreaterThanOrEqual(44);
            }
            await help.focus();
            await page.keyboard.press("Enter");
            const popup = page.locator('[data-slot="popover-content"]');
            await expect(popup).toBeVisible();
            await expect(popup).not.toContainText("guidance.");
            await page.keyboard.press("Escape");
            await expect(help).toBeFocused();
          }
          if (process.env.RELAY_CAPTURE) await page.screenshot({ path: info.outputPath(path.slice(1).replaceAll("/", "-") + ".png") });
        }
        expect(issues).toEqual([]);
      });
    }
  });
}

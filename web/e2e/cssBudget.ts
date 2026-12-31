import { appendFileSync } from "node:fs";
import { brotliCompressSync, constants } from "node:zlib";
import { expect, test, type Page, type Response } from "@playwright/test";

const limitsKiB = { home: 42, settings: 40, project: 48, composer: 54, channels: 43 };

// Last measurements before extracting dashboard styles and layout utilities.
// Keep this reference fixed so a sequence of small increases stays visible.
const baseline = { home: 50905, settings: 48589, project: 83187, composer: 75167, channels: 51144 };

// Start before navigating. Coverage describes only the exercised state. Rules
// for other themes, breakpoints and interactions can legitimately be unused.
export async function measureCss(page: Page, route: keyof typeof limitsKiB) {
  const bodies = new Map<string, Promise<string>>();
  const chromium = page.context().browser()?.browserType().name() === "chromium";
  if (chromium) await page.coverage.startCSSCoverage();
  function capture(response: Response) {
    const url = response.url();
    if (response.request().resourceType() === "stylesheet" && new URL(url).pathname.startsWith("/_next/static/")) {
      bodies.set(url, response.text());
    }
  }
  page.on("response", capture);
  return async () => {
    page.off("response", capture);
    const coverage = chromium ? await page.coverage.stopCSSCoverage() : [];
    const sheets = await Promise.all(bodies.values());
    expect(sheets.length).toBeGreaterThan(0);
    const css = sheets.join("\n");
    // These signed-in views start without public screens or an avatar editor.
    const inactive = [".adm-grouped-list{", ".login-screen{", ".landing-cap-grid{", ".landing-footer{", ".preset-avatar-grid{"];
    if (route === "home" || route === "composer") inactive.push(".sec-shell{");
    if (route === "composer") {
      inactive.push(".project-manager-line{", ".manager-proposal{", ".workspace-skeleton{");
      inactive.push(".task-review-dialog-body{", ".task-review-foot-buttons{");
      inactive.push(".attachment-marker{", ".msg-agent.grouped:before{", ".msg-turn-foot{", ".agent-stream{", ".run-receipt{", ".next-steps{", ".direct-delegation{", ".queued-run{", ".recovery-panel{");
    }
    if (route === "home" || route === "settings") {
      inactive.push(".transcript-empty{", ".tasks-workspace{", ".tag-mark{", ".onboarding-steps{");
    }
    for (const selector of inactive) {
      expect(css.includes(selector), route + " loaded " + selector).toBe(false);
    }
    if (route === "project") {
      // The cold dashboard excludes inactive Project tabs and Thread controls.
      for (const selector of [
        ".manager-proposal{", ".agent-personality-card", ".adm-dash-grid", ".project-bot-channel-row", ".project-member-list",
        ".project-settings-tabs", ".project-discussions-panel", ".backlog-project-toolbar",
        ".routine-page--project", ".project-workspace-page .workspace-preview-body",
        ".agent-stream{", ".tag-mark{", ".recovery-panel{", ".next-steps{", ".run-receipt{",
        ".agent-delegation-settings{", ".queued-run{", ".task-status-popover{",
        ".composer-input-wrap[data-running]", ".workflow-run-step", ".task-review-verification",
      ]) {
        expect(css.includes(selector), "Dashboard loaded " + selector).toBe(false);
      }
    }
    const bytes = sheets.reduce((sum, text) => sum + brotliCompressSync(text, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    }).byteLength, 0);
    const annotations = test.info().annotations;
    annotations.push({ type: route + "-css-brotli-bytes", description: String(bytes) });
    if (chromium) {
      let total = 0;
      let used = 0;
      for (const { url, text, ranges } of coverage) {
        if (!bodies.has(url) || !text) continue;
        if (process.env.RELAY_CSS_DETAIL) {
          const matched = ranges.reduce((sum, range) => sum + range.end - range.start, 0);
          console.log(url.split("/").pop(), text.length, matched, text.slice(0, 90));
        }
        total += text.length;
        for (const range of ranges) used += range.end - range.start;
      }
      expect(used).toBeGreaterThan(0);
      const unused = (100 * (total - used) / total).toFixed(1);
      annotations.push({ type: route + "-css-unused-percent", description: unused });
      const delta = bytes - baseline[route];
      const change = (delta > 0 ? "+" : "") + delta;
      console.log(route, bytes, "B Brotli,", unused + "% unused,", change, "B vs baseline");
      if (process.env.GITHUB_STEP_SUMMARY) {
        const width = page.viewportSize()?.width ?? "default";
        appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          "- **" + route + "** (" + width + "px) " + bytes + " B Brotli, " + change +
          " B vs baseline, " + limitsKiB[route] + " KiB limit, " + unused + "% unused in this view\n");
      }
    }
    expect(bytes, route + " stylesheet transfer budget").toBeLessThanOrEqual(limitsKiB[route] * 1024);
  };
}

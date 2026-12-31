import { expect, test } from "@playwright/test";
import { task } from "./taskListFixture";

for (const mobile of [false, true]) {
  test(`Synced GitHub Issue keeps its source and original labels (${mobile ? "mobile" : "desktop"})`, async ({ page }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    const user = { id: "u", userId: "u", username: "ada", role: "user", theme: mobile ? "dark" : "light", language: "en" };
    const project = { id: "project", name: "Relay", ownerUserId: "u", computerId: "c", enabled: true, members: [], version: 1 };
    const issue = {
      ...task(1, "Preserve the selected project after refreshing the task list", "high"),
      projectId: project.id, tags: ["bug"], events: [], activity: [],
      description: "The project filter resets when the page reloads.\n\n### Steps to reproduce\n\n1. Select a project.\n2. Reload the page.",
      externalSource: { provider: "github", synced: true, ref: "github:id:77#342",
        repository: "octo/relay", number: 342, url: "https://github.com/octo/relay/issues/342",
        author: "octocat", labels: ["bug", "navigation", "needs review"] },
    };
    await page.route("**/api/v1/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown = { projects: [project], tasks: [issue], events: [], runs: [], artifacts: [],
        sessions: [], agents: [], teams: [], nodes: [], sandboxes: [], skills: [], notifications: [] };
      if (path.endsWith("/auth/me")) json = { authenticated: true, user };
      if (path.endsWith("/projects/project")) json = { project };
      if (path.endsWith("/tasks/task_1")) json = issue;
      await route.fulfill({ status: 200, json });
    });
    await page.goto("/projects/project?tab=tasks");
    await expect(page.locator(".github-issue-ref").first()).toHaveText("#342");
    await page.getByText(issue.title, { exact: true }).first().click();
    await page.getByRole("tab", { name: "Definition", exact: true }).click();
    const source = page.locator(".github-issue-source");
    await expect(source.getByRole("link")).toHaveAttribute("href", issue.externalSource.url);
    await expect(source).toContainText("GitHub · Read only");
    await expect(source).toContainText("needs review");
    await expect(page.getByRole("heading", { name: "Steps to reproduce" })).toBeVisible();
    expect(await source.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

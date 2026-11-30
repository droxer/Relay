import { expect, test } from "@playwright/test";
import type { TagEntry, TagOperation, TagRecord } from "../src/api-client/tags";

test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

test("tag preview keeps confirmation reachable and requires a fresh preview after a conflict", async ({ page }) => {
  const name = "Release" + "W".repeat(25);
  const catalog: TagEntry[] = [
    { name, taskCount: 55, automationCount: 12, saved: true },
    { name: "Design", taskCount: 0, automationCount: 0, saved: true },
  ];
  const records: TagRecord[] = Array.from({ length: 50 }, (_, index) => ({
    id: `task-${index}`, title: `Review the release checklist for workstream ${index + 1}`, number: index + 1,
    isRoutine: false, tagsBefore: [name], tagsAfter: [],
  }));
  const applies: Array<TagOperation & { previewToken: string }> = [];
  let previews = 0;
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: { authenticated: true, user: {
        id: "tag-user", userId: "tag-user", username: "tags", role: "user", theme: "light", language: "en",
      } } });
    }
    if (path.endsWith("/account/tags")) return route.fulfill({ json: { tags: catalog, total: catalog.length } });
    if (path.endsWith("/account/tags/preview")) {
      previews++;
      return route.fulfill({ json: {
        operation: route.request().postDataJSON(), previewToken: `preview-${previews}`,
        catalog: { removes: [name], saves: null },
        affected: { taskCount: 55, automationCount: 12, items: records, itemsTruncated: true },
        excluded: { taskCount: previews === 1 ? 1 : 0, automationCount: 0, itemsTruncated: false, items: previews === 1 ? [{
          ...records[0], id: "locked", title: "Protected release checklist", reason: "project_not_owned", tagsAfter: [name],
        }] : [] },
      } });
    }
    if (path.endsWith("/account/tags/apply")) {
      const input = route.request().postDataJSON();
      applies.push(input);
      if (applies.length === 1) return route.fulfill({ status: 409, json: { detail: "tag_preview_stale" } });
      catalog.shift();
      return route.fulfill({ json: {
        operation: input, tags: catalog, updated: { taskCount: 55, automationCount: 12 }, excluded: { taskCount: 0, automationCount: 0 },
      } });
    }
    return route.fulfill({ json: { sessions: [], tasks: [], agents: [], nodes: [], projects: [], notifications: [], teams: [] } });
  });

  await page.goto("/settings/tags");
  const trigger = page.getByRole("button", { name: `Actions for ${name}`, exact: true });
  const row = page.getByRole("listitem").filter({ has: trigger });
  const label = row.getByText(name, { exact: true });
  await expect(trigger).toBeInViewport({ ratio: 1 });
  await expect(row.getByRole("button")).toHaveCount(1);
  expect(await label.evaluate(element => ({
    clipped: element.scrollWidth > element.clientWidth + 1,
    wraps: element.clientHeight > parseFloat(getComputedStyle(element).lineHeight),
  }))).toEqual({ clipped: false, wraps: true });

  const drawer = page.getByRole("dialog", { name: "Delete tag", exact: true });
  const remove = page.getByRole("menuitem", { name: "Delete", exact: true });
  await trigger.press("Enter");
  await remove.press("Enter");
  await expect(drawer.getByText(name, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.tap();
  await remove.tap();
  const preview = drawer.getByRole("button", { name: "Preview changes", exact: true });
  const confirm = drawer.getByRole("button", { name: "Delete tag", exact: true });
  await expect(preview).toBeInViewport({ ratio: 1 });
  await preview.tap();
  await expect(drawer.getByRole("group", { name: "Preview changes", exact: true })).toBeFocused();
  await expect(drawer.getByText("Only the Project owner can edit this record")).toBeInViewport({ ratio: 1 });
  expect(applies).toHaveLength(0);
  const affected = drawer.locator("summary").filter({ hasText: "55 Tasks" });
  const lastExample = drawer.getByText(records[49].title, { exact: true });
  await expect(lastExample).toBeHidden();
  await affected.tap();
  await lastExample.scrollIntoViewIfNeeded();
  await expect(lastExample).toBeInViewport({ ratio: 1 });
  await expect(confirm).toBeInViewport({ ratio: 1 });

  await confirm.tap();
  const conflict = drawer.getByRole("alert").filter({ hasText: "The affected records have changed" });
  await expect(conflict).toBeInViewport({ ratio: 1 });
  await expect(confirm).toHaveCount(0);
  await expect(preview).toBeInViewport({ ratio: 1 });
  await expect(preview).toBeFocused();
  await preview.tap();
  await confirm.tap();
  await expect(drawer).toBeHidden();
  await expect(trigger).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search tags", exact: true })).toBeFocused();
  expect(applies).toEqual([
    { operation: "delete", name, previewToken: "preview-1" },
    { operation: "delete", name, previewToken: "preview-2" },
  ]);
});

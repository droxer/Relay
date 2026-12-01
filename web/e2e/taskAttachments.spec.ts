import { expect, test } from "@playwright/test";

// Minimal valid 1x1 PNG so <img> thumbnail loads genuinely in Chromium.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const LONG_PNG_NAME = "architecture-system-topology-screenshot-2026-12-01-final-reviewed-v2.png";
const LONG_CSV_NAME = "quarterly-customer-retention-and-latency-metrics-export-2026-q4.csv";

const MATRIX: Array<{ width: number; height: number; theme: "light" | "dark" }> = [
  { width: 320, height: 640, theme: "light" },
  { width: 320, height: 640, theme: "dark" },
  { width: 768, height: 900, theme: "light" },
  { width: 768, height: 900, theme: "dark" },
  { width: 1440, height: 900, theme: "light" },
  { width: 1440, height: 900, theme: "dark" },
];

for (const { width, height, theme } of MATRIX) {
  test(`Task attachments flow at ${width}px in ${theme} theme`, async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: width <= 768,
      isMobile: width <= 480,
      colorScheme: theme,
    });
    const page = await context.newPage();

    const stamp = "2026-12-01T00:00:00Z";
    const project = {
      id: "proj-1",
      name: "Launch",
      enabled: true,
      members: [],
      createdAt: stamp,
      updatedAt: stamp,
    };

    const staged = new Map<string, { id: string; filename: string; mediaType: string; bytes: number; sha256: string }>();
    const tasks = new Map<string, Record<string, unknown>>();
    const patchPayloads: Array<Record<string, unknown>> = [];
    let nextUpload = 0;

    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const method = request.method();
      const url = new URL(request.url());
      const path = url.pathname;

      if (path.endsWith("/auth/me")) {
        return route.fulfill({
          json: {
            authenticated: true,
            user: { id: "u-1", userId: "u-1", username: "owner", role: "user", theme, language: "en" },
          },
        });
      }

      if (method === "POST" && path.endsWith("/task-attachments")) {
        nextUpload += 1;
        const filename = url.searchParams.get("filename") ?? `file-${nextUpload}.txt`;
        const isPng = filename.endsWith(".png");
        const id = isPng
          ? "11111111-1111-4111-8111-111111111111"
          : "22222222-2222-4222-8222-222222222222";
        const bodyBuf = request.postDataBuffer() ?? Buffer.alloc(0);
        const record = {
          id,
          filename,
          mediaType: isPng ? "image/png" : "text/csv",
          bytes: bodyBuf.length || (isPng ? PNG_BYTES.length : 12),
          sha256: (isPng ? "a" : "b").repeat(64),
        };
        staged.set(id, record);
        return route.fulfill({ status: 201, json: record });
      }

      const attachmentMatch = path.match(/\/tasks\/([^/]+)\/attachments\/([^/]+)$/);
      if (method === "GET" && attachmentMatch) {
        const [, , attId] = attachmentMatch;
        const att = staged.get(attId);
        if (!att) return route.fulfill({ status: 404, json: { detail: "Not found" } });
        if (att.mediaType === "image/png") {
          return route.fulfill({
            status: 200,
            contentType: "image/png",
            body: PNG_BYTES,
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "text/csv",
          body: "metric,value\nlatency,42\n",
        });
      }

      if (method === "POST" && path.endsWith("/tasks")) {
        const body = request.postDataJSON() as Record<string, unknown>;
        const ids = Array.isArray(body.attachmentIds) ? (body.attachmentIds as string[]) : [];
        const attachments = ids.map((id) => staged.get(id)).filter(Boolean);
        const task = {
          id: "task-created",
          number: 1,
          title: body.title,
          description: body.description ?? "",
          status: "backlog",
          priority: body.priority ?? "normal",
          tags: body.tags ?? [],
          projectId: body.projectId,
          isRoutine: false,
          linkedSessionIds: [],
          ownerUserId: "u-1",
          events: [],
          activity: [],
          attachments,
          createdAt: stamp,
          updatedAt: stamp,
        };
        tasks.set("task-created", task);
        return route.fulfill({ status: 201, json: task });
      }

      const taskMatch = path.match(/\/tasks\/([^/]+)$/);
      if (taskMatch) {
        const taskId = taskMatch[1];
        const existing = tasks.get(taskId);
        if (method === "PATCH" && existing) {
          const patch = request.postDataJSON() as Record<string, unknown>;
          patchPayloads.push(patch);
          const nextAttachments = Array.isArray(patch.attachmentIds)
            ? (patch.attachmentIds as string[]).map((id) => staged.get(id)).filter(Boolean)
            : existing.attachments;
          const updated = {
            ...existing,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            attachments: nextAttachments,
            updatedAt: "2026-12-01T00:05:00Z",
          };
          tasks.set(taskId, updated);
          return route.fulfill({ status: 200, json: updated });
        }
        if (method === "GET" && existing) {
          return route.fulfill({ status: 200, json: existing });
        }
      }

      if (path.endsWith("/tasks")) {
        return route.fulfill({ json: { tasks: Array.from(tasks.values()) } });
      }
      if (path.endsWith("/projects")) {
        return route.fulfill({ json: { projects: [project] } });
      }
      if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
      if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [] } });
      if (path.endsWith("/artifacts")) return route.fulfill({ json: { artifacts: [] } });
      return route.fulfill({
        json: { sessions: [], tasks: [], agents: [], teams: [], nodes: [], projects: [project], notifications: [], workflows: [] },
      });
    });

    // 1. Open standalone Tasks page (/issues) and create a Task with mixed long-named files.
    await page.goto("/issues");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const newTaskButton = page.getByRole("button", { name: "New task" }).last();
    await expect(newTaskButton).toBeVisible();
    await newTaskButton.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator('input[name="backlog-title"]').fill("Verify mixed attachments");

    const fileInput = dialog.locator('input[type="file"]');
    await fileInput.setInputFiles([
      { name: LONG_PNG_NAME, mimeType: "image/png", buffer: PNG_BYTES },
      { name: LONG_CSV_NAME, mimeType: "text/csv", buffer: Buffer.from("metric,value\nlatency,42\n") },
    ]);

    await expect(dialog.getByText(LONG_PNG_NAME)).toBeVisible();
    await expect(dialog.getByText(LONG_CSV_NAME)).toBeVisible();

    // Check zero page-level horizontal overflow in the create drawer.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Save the Task.
    const createButton = dialog.getByRole("button", { name: "Create task" });
    await expect(createButton).toBeEnabled();
    await createButton.click();
    await expect(dialog).toBeHidden();

    // 2. Reload and open the Task record definition to verify thumbnail & downloads.
    await page.goto("/issues/task-created?tab=definition");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const attachmentsRegion = page.getByRole("region", { name: "Attachments", exact: true });
    await expect(attachmentsRegion).toBeVisible();

    const thumbImg = attachmentsRegion.getByRole("img", { name: LONG_PNG_NAME });
    await expect(thumbImg).toBeVisible();
    await expect.poll(async () => thumbImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    const pngDownload = attachmentsRegion.getByRole("link", { name: `Download ${LONG_PNG_NAME}` });
    const csvDownload = attachmentsRegion.getByRole("link", { name: `Download ${LONG_CSV_NAME}` });
    await expect(pngDownload).toHaveAttribute("href", /\/tasks\/task-created\/attachments\/11111111-1111-4111-8111-111111111111\?download=1$/);
    await expect(csvDownload).toHaveAttribute("href", /\/tasks\/task-created\/attachments\/22222222-2222-4222-8222-222222222222$/);

    // Check zero page-level horizontal overflow on the Task detail view.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    async function openEditDrawer() {
      const editButton = page.getByRole("button", { name: "Edit", exact: true });
      if (await editButton.isVisible()) {
        if (width <= 768) await editButton.tap();
        else await editButton.click();
      } else {
        const moreActions = page.getByRole("button", { name: "More actions", exact: true });
        if (width <= 768) await moreActions.tap();
        else await moreActions.click();
        const editItem = page.getByRole("menuitem", { name: "Edit", exact: true });
        if (width <= 768) await editItem.tap();
        else await editItem.click();
      }
      const editDialog = page.getByRole("dialog", { name: "Edit task" });
      await expect(editDialog).toBeVisible();
      return editDialog;
    }

    // 3. Edit title only -> PATCH omits attachmentIds, attachments stay intact.
    const editDialog = await openEditDrawer();
    await editDialog.locator('input[name="backlog-title"]').fill("Verify mixed attachments (edited)");
    await editDialog.getByRole("button", { name: "Save task" }).click();
    await expect(editDialog).toBeHidden();

    expect(patchPayloads).toHaveLength(1);
    expect(patchPayloads[0]).not.toHaveProperty("attachmentIds");
    await expect(attachmentsRegion.getByText(LONG_PNG_NAME)).toBeVisible();
    await expect(attachmentsRegion.getByText(LONG_CSV_NAME)).toBeVisible();

    // 4. Edit again and remove the CSV attachment -> persists after reload.
    const editDialog2 = await openEditDrawer();
    const removeCsv = editDialog2.getByRole("button", { name: `Remove ${LONG_CSV_NAME}` });
    await removeCsv.focus();
    await page.keyboard.press("Enter");
    await expect(editDialog2.getByText(LONG_CSV_NAME)).toHaveCount(0);
    await editDialog2.getByRole("button", { name: "Save task" }).click();
    await expect(editDialog2).toBeHidden();

    expect(patchPayloads).toHaveLength(2);
    expect(patchPayloads[1]).toMatchObject({
      attachmentIds: ["11111111-1111-4111-8111-111111111111"],
    });

    await page.reload();
    await expect(attachmentsRegion.getByText(LONG_PNG_NAME)).toBeVisible();
    await expect(attachmentsRegion.getByText(LONG_CSV_NAME)).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await context.close();
  });
}

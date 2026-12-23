import type { Page } from "@playwright/test";

export const stamp = "2026-09-01T00:00:00.000Z";
const user = { id: "u", userId: "u", username: "review", role: "user", theme: "light", language: "en" };
// Real tasks carry an id and a per-scope number; the row's ref link reads
// "#1", so its name never collides with the title link beside it.
export function task(number: number, title: string, priority: string) {
  return { id: `task_${number}`, number, title, description: "", priority, status: "backlog", workflowStage: "backlog", ownerUserId: "u", computerId: "node:filters",
    acceptancePolicy: "human", isRoutine: false, linkedSessionIds: [], createdAt: stamp,
    updatedAt: stamp, eventCount: 1, activityCount: 0 };
}

export async function mockApi(page: Page, extra: Record<string, unknown> = {}, preferences: { theme?: string; onboarding?: { dismissedAt: string } } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith("/auth/me") ? { authenticated: true, user: { ...user, ...preferences } } : {
      tasks: [task(1, "Urgent fix", "high"), task(2, "Tidy docs", "low")],
      sessions: [], agents: [], teams: [], nodes: [{ id: "filters", userId: "u", online: true, stale: false, status: "ready", activeRuns: [], agents: {} }], projects: [], sandboxes: [], ...extra,
    };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

import { compareAppearance } from "./visual";
import { measureCss } from "./cssBudget";
import { expect, test, type Page } from "@playwright/test";
import axe from "axe-core";

const connection = { id: "github-1", provider: "github", label: "Personal GitHub", identity: "octocat", status: "connected", actions: ["github.list_issues"] };
const mailbox = { readMessageBodies: true, id: "10aaf069-13fe-40a2-87b9-59b22bf47b78", provider: "gmail", label: "mail@example.com",
  identity: "mail@example.com", status: "connected", actions: ["gmail.list_messages", "gmail.get_message"] };
const mailProviders = [
  { id: "gmail", name: "Gmail", actions: mailbox.actions },
];
const stamp = "2026-11-06T00:00:00Z";

async function serve(page: Page, theme = "light", language = "en", runs: Record<string, unknown>[] = [], withMail = false, runtime = "codex", adapters = false) {
  let connected = true;
  const saved: Record<string, unknown>[] = [];
  const computerId = "device:u1:host";
  const node = { id: "node", userId: "u1", workspaceId: "host", computerId, name: "Work computer", activeRuns: [],
    online: true, stale: false, status: "ready", agents: { [runtime]: "ready" }, capabilities: [...(adapters ? ["connection-adapters"] : []), "thread-workspaces", "service-connections", "image-attachments"] };
  const agent = { id: "agent", displayName: "Ada", executorKind: runtime, defaultRole: "implementer", supervisorUserId: "u1",
    enabled: true, availability: "ready", version: 1, skills: [], computerId,
    placements: [{ id: "placement", agentId: "agent", computerId, daemonNodeId: "node", desiredState: "active", status: "ready" }],
    createdAt: stamp, updatedAt: stamp };
  const thread = { id: "new-thread", title: "Read connected issues", taskGoal: "Read connected issues", ownerUserId: "u1", ownerAgentId: "agent",
    daemonNodeId: "node", computerId, workspacePath: "/workspace", status: "completed", phase: "completed", participants: ["human"],
    events: [], agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], createdAt: stamp, updatedAt: stamp };
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let body: unknown = { tasks: [], sessions: [], agents: [agent], teams: [], nodes: [node], projects: [], sandboxes: [], skills: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: { id: "a1", userId: "u1", username: "ada", role: "user", theme, language } };
    if (path.endsWith("/connection-providers")) body = { providers: [
      { id: "github", name: "GitHub", configured: true, actions: connection.actions },
      ...mailProviders.map(provider => ({ ...provider, configured: withMail })),
    ] };
    if (path.endsWith("/connections")) body = { connections: [...(connected ? [connection] : []), ...(withMail ? [mailbox] : [])] };
    if (path.endsWith("/connections/github-1") && method === "DELETE") { connected = false; body = { disconnected: true }; }
    if (path.endsWith("/connections/github-1/usage")) body = { usage: [{ targetType: "automation", targetId: "routine-1" }] };
    if (path.endsWith("/connections/github-1/resources")) body = { resources: [{ id: "octo/hello", name: "octo/hello" }], nextCursor: null };
    if (path.endsWith(`/connections/${mailbox.id}/resources`)) body = { resources: [{ id: "inbox", name: "Inbox" }], nextCursor: null };
    if (path.endsWith("/connections/authorizations")) body = { url: `https://${route.request().postDataJSON().provider}.example.test/authorize` };
    if (path.endsWith("/automations/schedule-preview")) body = { next: [], summary: "Weekdays at 09:00", timezone: "UTC" };
    if (path.endsWith("/agent-runs") && method === "POST") { runs.push(route.request().postDataJSON()); body = thread; }
    if (path.endsWith("/threads/new-thread")) body = thread;
    if (path.includes("/connection-grants/")) body = { grants: [], readOnly: false, targetType: "thread", targetId: "new-thread" };
    if (path.endsWith("/tasks") && method === "POST") {
      const input = route.request().postDataJSON();
      saved.push(input);
      body = { ...input, id: "new-task", ownerUserId: "u1", status: "backlog", createdAt: stamp, updatedAt: stamp, linkedSessionIds: [], events: [], activity: [] };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  return saved;
}

for (const [name, viewport, theme, language] of [
  ["desktop", { width: 1440, height: 960 }, "light", "en"],
  ["mobile", { width: 390, height: 844 }, "dark", "en"],
  ["chinese", { width: 390, height: 844 }, "light", "zh-CN"],
] as const) test(`Connections page and disconnect impact (${name})`, async ({ page }) => {
  await page.setViewportSize(viewport);
  await serve(page, theme, language);
  await page.goto("/connections");
  await expect(page.getByText("octocat", { exact: true })).toBeVisible();
  await expect(page.getByText("Slack", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Gmail", { exact: true })).toBeVisible();
  await expect(page.getByText("Outlook", { exact: true })).toHaveCount(0);
  for (const provider of mailProviders) {
    const icon = page.locator(`img[src="/brand/${provider.id}.svg"]`);
    await expect(icon).toBeVisible();
    await expect.poll(() => icon.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  }
  await expect(page.getByRole("button", { name: /Gmail/ })).toHaveCount(0);
  const panel = page.locator("#connections-panel");
  const overflow = await panel.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  expect(overflow).toBe(false);
  await page.screenshot({ path: `../.impeccable/review/connections-${name}.png`, fullPage: true });
  const actions = page.getByRole("button", { name: language === "en" ? "Actions for Personal GitHub" : "Personal GitHub的操作", exact: true });
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: language === "en" ? "Disconnect" : "断开连接", exact: true }).click();
  await expect(page.getByText(language === "en" ? /New service calls will stop/ : /后续服务调用将停止/)).toBeVisible();
  await page.getByRole("button", { name: language === "en" ? "Disconnect service" : "断开服务", exact: true }).click();
  await expect(page.getByText("octocat", { exact: true })).toHaveCount(0);
});

test("a narrow connection row keeps reconnect visible beside a long account identity", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await serve(page, "light", "en", [], true);
  const address = "release-notes-for-studio-operations@example.test";
  await page.route("**/api/v1/connections", route => route.fulfill({ json: { connections: [
    { ...mailbox, label: address, identity: address, status: "reconnect_required" },
  ] } }));
  await page.route(`**/api/v1/connections/${mailbox.id}/usage`, route => route.fulfill({ json: { usage: [] } }));
  await page.goto("/connections");
  const saved = page.getByRole("region", { name: "Your connections" });
  await expect(saved.getByText("Reconnect required", { exact: true })).toBeVisible();
  const reconnect = saved.getByRole("button", { name: "Reconnect", exact: true });
  await expect(reconnect).toBeInViewport({ ratio: 1 });
  expect(await saved.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await reconnect.click();
  const consent = saved.getByRole("group", { name: "Connect Gmail" });
  await expect(consent).toBeVisible();
  await saved.getByRole("button", { name: `Actions for ${address}` }).click();
  await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
  await expect(consent).toBeHidden();
  await expect(saved.getByRole("button", { name: "Disconnect service" })).toBeVisible();
});

test("Connect redirects to provider authentication", async ({ page }) => {
  await serve(page);
  await page.route("https://github.example.test/**", route => route.fulfill({ contentType: "text/html", body: "Provider authentication" }));
  await page.goto("/connections");
  await page.getByRole("button", { name: "Connect GitHub", exact: true }).click();
  await expect(page).toHaveURL("https://github.example.test/authorize");
});

test("mailbox consent returns to the verified mailbox on Connections", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, "dark", "en", [], true);
  await page.route("https://gmail.example.test/**", route => route.fulfill({ contentType: "text/html", body: "Google consent" }));
  await page.goto("/connections");
  await page.getByRole("button", { name: "Connect Gmail", exact: true }).click();
  await expect(page.getByText(/Relay limits work to the Inbox/)).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Read message bodies" })).toBeChecked();
  const overflow = await page.locator("#connections-panel").evaluate(el => el.scrollWidth > el.clientWidth + 1);
  expect(overflow).toBe(false);
  await page.getByRole("button", { name: "Continue to Gmail" }).click();
  await expect(page).toHaveURL("https://gmail.example.test/authorize");
  await page.goto(`/settings/connections?connectionResult=connected&connectionResultId=${mailbox.id}`);
  await expect(page.getByText("Connected as mail@example.com.")).toBeVisible();
  await expect(page).toHaveURL(/\/connections$/);
});

for (const automation of [false, true]) test(`connection access in a new ${automation ? "automation" : "task"}`, async ({ page }) => {
  const saved = await serve(page);
  await page.goto(`/computers/device%3Au1%3Ahost/${automation ? "automations" : "tasks"}`);
  await page.getByRole("button", { name: automation ? "New automation" : "New task", exact: true }).first().click();
  const form = page.getByRole("dialog", { name: automation ? "New automation" : "New task", exact: true });
  await form.getByRole("textbox", { name: "Goal", exact: true }).fill("Read connected issues");
  if (automation) await form.locator("summary").filter({ hasText: "More options" }).click();
  await form.locator("summary").filter({ hasText: "Connections" }).click();
  const account = form.getByRole("checkbox", { name: /Personal GitHub/ });
  await expect(account).not.toBeChecked();
  await account.check();
  await form.getByRole("checkbox", { name: "octo/hello", exact: true }).check();
  await form.getByRole("button", { name: automation ? "Create automation" : "Create task", exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0].connectionGrants).toEqual([{ connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }]);
});

for (const automation of [false, true]) test(`narrow ${automation ? "automation" : "task"} form keeps save errors beside retry`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const saved = await serve(page);
  let attempts = 0;
  await page.route("**/api/v1/tasks", (route) => {
    if (route.request().method() === "POST" && ++attempts === 1) {
      return route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } });
    }
    return route.fallback();
  });
  const name = automation ? "New automation" : "New task";
  await page.goto(`/computers/device%3Au1%3Ahost/${automation ? "automations" : "tasks"}`);
  await page.getByRole("button", { name, exact: true }).first().click();

  const form = page.getByRole("dialog", { name, exact: true });
  const goal = form.getByRole("textbox", { name: "Goal", exact: true });
  const submit = form.getByRole("button", { name: automation ? "Create automation" : "Create task", exact: true });
  await goal.fill("Summarize the Inbox");
  if (automation) {
    await expect(form.getByRole("radio", { name: "Schedule", exact: true })).toBeInViewport({ ratio: 1 });
    const time = form.locator('input[name="automation-at"]');
    await time.fill("");
    await submit.click();
    await expect(time).toBeFocused();
    expect(attempts).toBe(0);
    await time.fill("09:00");
  }
  await submit.click();
  const alert = form.getByRole("alert").filter({ hasText: automation ? "Could not save the automation" : "Could not save the task" });
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(goal).toHaveValue("Summarize the Inbox");
  await submit.click();
  await expect(form).toBeHidden();
  expect(attempts).toBe(2);
  expect(saved[0]?.title).toBe("Summarize the Inbox");
});

for (const automation of [false, true]) test(`Inbox access in a new ${automation ? "automation" : "task"}`, async ({ page }) => {
  const saved = await serve(page, "light", "en", [], true);
  const name = automation ? "New automation" : "New task";
  await page.goto(`/computers/device%3Au1%3Ahost/${automation ? "automations" : "tasks"}`);
  await page.getByRole("button", { name, exact: true }).first().click();
  const form = page.getByRole("dialog", { name, exact: true });
  await form.getByRole("textbox", { name: "Goal", exact: true }).fill("Summarize the Inbox");
  await form.locator("summary").filter({ hasText: "More options" }).click();
  await form.locator("summary").filter({ hasText: "Connections" }).click();
  for (const provider of mailProviders) await expect(form.locator(`img[src="/brand/${provider.id}.svg"]`)).toBeVisible();
  await form.getByRole("checkbox", { name: /mail@example\.com/ }).check();
  const disclosure = form.getByText(/Mail data you allow/);
  await expect(disclosure).toBeVisible();
  await expect(disclosure).toHaveCSS("font-size", await page.locator("body").evaluate(el => getComputedStyle(el).fontSize));
  await form.getByRole("button", { name: automation ? "Create automation" : "Create task", exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0].connectionGrants).toEqual([{ connectionId: mailbox.id, resources: ["inbox"], actions: mailbox.actions }]);
});

test("an existing Automation can explicitly upgrade list-only Gmail access after reconnect", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, "dark", "en", [], true);
  const automation = { id: "mail-automation", computerId: "device:u1:host", title: "Summarize the Inbox",
    description: "", status: "backlog", priority: "normal", isRoutine: true, routineState: "paused",
    routineTriggers: [], linkedSessionIds: [], assignedAgentId: "agent", ownerUserId: "u1",
    createdAt: stamp, updatedAt: stamp, events: [], activity: [] };
  const grant = { id: "list-only-grant", revision: 1, connectionId: mailbox.id,
    resources: ["inbox"], actions: ["gmail.list_messages"] };
  const patches: Record<string, unknown>[] = [];
  await page.route("**/api/v1/tasks**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/tasks/mail-automation")) {
      if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON());
      return route.fulfill({ json: automation });
    }
    if (path.endsWith("/tasks")) return route.fulfill({ json: { tasks: [automation] } });
    if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [], nextCursor: null } });
    if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
    return route.fallback();
  });
  await page.route("**/api/v1/connection-grants/automation/mail-automation", route => route.fulfill({
    json: { grants: [grant], targetType: "automation", targetId: automation.id, readOnly: false },
  }));
  await page.goto("/automations/mail-automation");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit automation", exact: true });
  await editor.locator("summary").filter({ hasText: "Connections" }).click();
  const bodyAccess = editor.getByRole("checkbox", { name: "Read message bodies", exact: true });
  await expect(bodyAccess).not.toBeChecked();
  await bodyAccess.check();
  await editor.getByRole("button", { name: "Save automation", exact: true }).click();
  await expect(editor).toBeHidden();
  expect(patches).toHaveLength(1);
  expect(patches[0].connectionGrants).toEqual([{ ...grant, actions: mailbox.actions }]);
  expect(patches[0].expectedGrantIds).toEqual([grant.id]);
});

test("an inherited Task explains how to get new permissions and keeps its original Gmail scope", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, "dark", "en", [], true);
  const thread = { id: "inherited-thread", taskId: "occurrence", title: "Inbox triage", taskGoal: "Inbox triage",
    ownerUserId: "u1", ownerAgentId: "agent", daemonNodeId: "node", computerId: "device:u1:host",
    workspacePath: "/workspace", status: "completed", phase: "completed", participants: ["human"],
    events: [], agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [], createdAt: stamp, updatedAt: stamp };
  let saves = 0;
  await page.route("**/api/v1/threads/inherited-thread**", route => route.fulfill({ json: thread }));
  await page.route("**/api/v1/connection-grants/thread/inherited-thread", route => {
    if (route.request().method() === "PUT") saves++;
    return route.fulfill({ json: { targetType: "task", targetId: "occurrence", readOnly: true,
      grants: [{ id: "inherited-grant", revision: 1, connectionId: mailbox.id,
        resources: ["inbox"], actions: ["gmail.list_messages"] }] } });
  });
  await page.goto("/threads/inherited-thread");
  await page.locator(".composer").last().getByRole("button", { name: "Add images or connections", exact: true }).click();
  await page.getByRole("dialog", { name: "Add images or connections", exact: true }).getByRole("button", { name: /^Gmail/ }).click();
  await expect(page.getByText(/To add access, update the Automation’s Connections and run it again to create a new Task/)).toBeVisible();
  const bodyAccess = page.getByRole("checkbox", { name: "Read message bodies", exact: true });
  await expect(bodyAccess).not.toBeChecked();
  await expect(bodyAccess).toBeDisabled();
  expect(saves).toBe(0);
});

// Without picking a Connection in the composer, a new Thread carries no
// implicit connection grants even when a service is connected.
test("the composer sends a new Thread without connection access by default", async ({ page }) => {
  const runs: Record<string, unknown>[] = [];
  await serve(page, "light", "en", runs);
  await page.goto("/computers/device%3Au1%3Ahost/threads");
  const composer = page.locator(".composer").last();
  const message = composer.getByRole("textbox", { name: "Message Ada" });
  await expect(message).toBeVisible();
  await expect(composer.locator(".connection-grants")).toHaveCount(0);
  await message.fill("Read connected issues");
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].connectionGrants).toBeUndefined();
});

test("the Thread composer selects a Connection from the + menu and sends connectionGrants", async ({ page }) => {
  const runs: Record<string, unknown>[] = [];
  await serve(page, "light", "en", runs, true);
  await page.goto("/computers/device%3Au1%3Ahost/threads");
  const composer = page.locator(".composer").last();
  await composer.getByRole("button", { name: "Add images or connections", exact: true }).click();
  await expect(page.getByRole("button", { name: "Attach images", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Personal GitHub/ }).click();
  await page.getByRole("checkbox", { name: "octo/hello", exact: true }).check();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(composer.getByRole("button", { name: "Remove Personal GitHub", exact: true })).toBeVisible();

  await composer.getByRole("textbox", { name: "Message Ada" }).fill("Summarize open issues");
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].connectionGrants).toEqual([
    { connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] },
  ]);
});

test("a Task Thread composer saves Connection changes to the Task", async ({ page }) => {
  const grantSaves: Array<{ path: string; body: unknown }> = [];
  await serve(page, "dark", "en", [], true);
  const taskSession = {
    id: "task-thread-1",
    taskId: "task-1",
    title: "Inbox triage",
    taskGoal: "Inbox triage",
    ownerUserId: "u1",
    ownerAgentId: "agent",
    daemonNodeId: "node",
    computerId: "device:u1:host",
    workspacePath: "/workspace",
    status: "completed",
    phase: "completed",
    participants: ["human"],
    events: [],
    agentRuns: [],
    artifacts: [],
    decisions: [],
    collaborationRounds: [],
    createdAt: stamp,
    updatedAt: stamp,
  };
  let currentGrants: unknown[] = [];
  await page.route("**/api/v1/threads/task-thread-1**", route => route.fulfill({ json: taskSession }));
  await page.route("**/api/v1/connection-grants/thread/task-thread-1", async route => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      grantSaves.push({ path: new URL(route.request().url()).pathname, body });
      currentGrants = body.grants ?? [];
      return route.fulfill({ json: { grants: currentGrants, targetType: "task", targetId: "task-1", readOnly: false } });
    }
    return route.fulfill({ json: { grants: currentGrants, targetType: "task", targetId: "task-1", readOnly: false } });
  });

  await page.goto("/threads/task-thread-1");
  const composer = page.locator(".composer").last();
  await composer.getByRole("button", { name: "Add images or connections", exact: true }).click();
  await page.getByRole("button", { name: /Gmail/ }).click();
  await expect.poll(() => grantSaves.length).toBe(1);
  expect(grantSaves[0].body).toEqual({
    expectedGrantIds: [],
    expectedTargetId: "task-1",
    grants: [{ connectionId: mailbox.id, resources: ["inbox"], actions: mailbox.actions }],
  });
  await expect(composer.getByRole("button", { name: "Remove Gmail", exact: true })).toBeVisible();
});

test("the composer + menu filters connections with quick search when many are connected", { tag: "@visual" }, async ({ page }) => {
  await serve(page, "dark", "en", [], true);
  await page.route("**/api/v1/connections", route => route.fulfill({ json: { connections: [
    connection,
    { id: "github-2", provider: "github", label: "Work GitHub", identity: "work-octo", status: "connected", actions: ["github.list_issues"] },
    mailbox,
    { id: "gmail-2", provider: "gmail", label: "billing@example.com", identity: "billing@example.com", status: "connected", actions: mailbox.actions },
    { ...mailbox, id: "gmail-3", label: "ops@example.com", identity: "ops@example.com" },
    { id: "gmail-4", provider: "gmail", label: "support@contoso.test", identity: "support@contoso.test", status: "connected", actions: mailbox.actions },
  ] } }));
  const checkCss = await measureCss(page, "composer");
  await page.goto("/computers/device%3Au1%3Ahost/threads");
  const composer = page.locator(".composer").last();
  await composer.getByRole("button", { name: "Add images or connections", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search connections", exact: true });
  await expect(search).toBeVisible();
  await checkCss();
  await compareAppearance(page.locator('[data-slot="popover-content"]').filter({ has: search }), `composer-menu`);
  await search.fill("billing");
  await expect(page.getByRole("button", { name: /billing@example\.com/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Personal GitHub/ })).toHaveCount(0);
  await search.fill("no-such-service");
  await expect(page.getByText("No matching connections", { exact: true })).toBeVisible();
});

test("a service trigger selects only granted resources and carries its filter", async ({ page }) => {
  const saved = await serve(page);
  await page.goto("/computers/device%3Au1%3Ahost/automations");
  await page.getByRole("button", { name: "New automation", exact: true }).first().click();
  const form = page.getByRole("dialog", { name: "New automation", exact: true });
  await form.getByRole("textbox", { name: "Goal", exact: true }).fill("Summarize incoming issues");
  await form.getByText("Connection", { exact: true }).first().click();
  await form.locator("summary").filter({ hasText: "More options" }).click();
  await form.locator("summary").filter({ hasText: "Connections" }).click();
  await form.getByRole("checkbox", { name: /Personal GitHub/ }).check();
  await form.getByRole("checkbox", { name: "octo/hello", exact: true }).check();
  await form.getByRole("combobox", { name: "Choose a service event" }).click();
  await page.getByRole("option", { name: /New Issue/ }).click();
  await form.getByLabel("Issue label (optional)").fill("bug");
  await form.getByRole("button", { name: "Create automation", exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0].routineTriggers).toEqual([
    { kind: "connection", on: "new_issue", resource: "octo/hello", connectionId: "github-1", label: "bug" },
  ]);
});

test("remove one association without disconnecting the external account", async ({ page }) => {
  await serve(page);
  const grant = { id: "grant-1", revision: 1, connectionId: connection.id, resources: ["octo/hello"], actions: connection.actions };
  let removed = false;
  await page.route("**/api/v1/connections/github-1/usage", route => route.fulfill({ json: {
    usage: removed ? [] : [{ title: "Read issues", targetType: "task", targetId: "task-1", grant }],
  } }));
  await page.route("**/api/v1/connection-grants/task/task-1", route => {
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({ grants: [], expectedGrantIds: [grant.id] });
      removed = true;
    }
    return route.fulfill({ json: { grants: removed ? [] : [grant] } });
  });
  await page.goto("/connections");
  await page.getByRole("button", { name: "Actions for Personal GitHub" }).click();
  await page.getByRole("menuitem", { name: "Manage access" }).click();
  await expect(page.getByRole("link", { name: /Read issues/ })).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Remove access" }).click();
  await expect.poll(() => removed).toBe(true);
  await expect(page.getByRole("link", { name: /Read issues/ })).toHaveCount(0);
  await expect(page.getByText("octocat", { exact: true })).toBeVisible();
});

for (const adapters of [false, true]) test(`Pi checks the Computer before sending with access (adapters=${adapters})`, async ({ page }) => {
  const runs: Record<string, unknown>[] = [];
  await serve(page, "light", "en", runs, false, "pi", adapters);
  await page.goto("/computers/device%3Au1%3Ahost/threads");
  const composer = page.locator(".composer").last();
  await composer.getByRole("button", { name: "Add images or connections", exact: true }).click();
  await page.getByRole("button", { name: /Personal GitHub/ }).click();
  await page.getByRole("checkbox", { name: "octo/hello", exact: true }).check();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await composer.getByRole("textbox", { name: "Message Ada" }).fill("Read Issues");
  const send = composer.getByRole("button", { name: "Send", exact: true });
  if (adapters) {
    await send.click();
    await expect.poll(() => runs.length).toBe(1);
  } else {
    await expect(composer.getByText(/Update the Relay client/)).toBeVisible();
    await expect(send).toBeDisabled();
    expect(runs).toHaveLength(0);
  }
});

for (const theme of ["light", "dark"] as const) {
  for (const viewport of [{ width: 1440, height: 960 }, { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
    test.describe(`Connections devices: ${theme}, ${viewport.width}px`, () => {
      test.use({ viewport, hasTouch: viewport.width <= 1024, isMobile: viewport.width <= 820 });
      test("layout and navigation", async ({ page }) => {
        await page.setViewportSize(viewport);
        await serve(page, theme, "en", [], true);
        await page.goto("/connections");
        const panel = page.locator("#connections-panel");
        await expect(panel.getByText("octocat", { exact: true })).toBeVisible();
        await expect(panel.getByText("mail@example.com", { exact: true })).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        const heading = panel.locator(".connections-section-heading").first();
        const labelBounds = await heading.getByRole("heading").boundingBox();
        const countBounds = await heading.locator('[data-slot="badge"]').boundingBox();
        expect(countBounds!.x).toBeGreaterThan(labelBounds!.x + labelBounds!.width);
        const bounds = await panel.boundingBox();
        expect(bounds!.width).toBeGreaterThan(viewport.width * 0.65);
        const services = page.getByRole("region", { name: "Available services" });
        await services.getByRole("button", { name: "Connect Gmail" }).scrollIntoViewIfNeeded();
        await expect(services.getByRole("button", { name: "Connect Gmail" })).toBeInViewport({ ratio: 1 });
        if (viewport.width <= 820) {
          await page.getByRole("button", { name: "More pages" }).click();
          const sheet = page.getByRole("dialog");
          await expect(sheet.getByRole("link", { name: "Connections", exact: true })).toHaveAttribute("aria-current", "page");
          await sheet.getByRole("link", { name: "Connections", exact: true }).click();
          await expect(sheet).toBeHidden();
        } else {
          const expand = page.locator('[data-nav="collapse"]');
          if (await page.locator(".sidenav-panel").getAttribute("data-expanded") === "false") await expand.click();
          const resources = page.locator(".sidenav-nav").getByRole("group", { name: "Resources" });
          const links = resources.getByRole("link");
          const enabled = process.env.NEXT_PUBLIC_RELAY_CHANNELS_ENABLED;
          const channels = enabled === undefined
            ? await resources.getByRole("link", { name: "Channels", exact: true }).count() > 0
            : enabled === "1";
          const paths = ["/computers", "/skills", "/connections", ...(channels ? ["/channels"] : [])];
          await expect(links).toHaveCount(paths.length);
          for (const [index, path] of paths.entries()) {
            await expect(links.nth(index)).toHaveAttribute("href", path);
          }
          await expect(links.nth(2)).toHaveAttribute("aria-current", "page");
        }
        await panel.locator(".connections-page-body").evaluate(el => { el.scrollTop = 0; });
        await page.evaluate(async () => {
          await document.fonts.ready;
          for (const animation of document.getAnimations()) {
            const endTime = animation.effect?.getComputedTiming().endTime;
            if (typeof endTime === "number" && Number.isFinite(endTime) && animation.playbackRate !== 0) animation.finish();
          }
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        });
        await page.addScriptTag({ content: axe.source });
        const violations = await page.evaluate(async () => {
          const report = await (window as Window & { axe: typeof axe }).axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
          });
          return report.violations.map(rule => ({ id: rule.id, targets: rule.nodes.map(node => node.target) }));
        });
        expect(violations).toEqual([]);
        await page.screenshot({ path: `../.impeccable/review/connections-${theme}-${viewport.width}.png`, fullPage: true });
      });
    });
  }
}

test("the empty directory offers services and recovers from a failed load", async ({ page }) => {
  await serve(page, "dark");
  let failed = true;
  await page.route("**/api/v1/connections", route => route.fulfill(failed
    ? { status: 503, json: { detail: "temporarily_unavailable" } }
    : { json: { connections: [] } }));
  await page.goto("/connections");
  await expect(page.locator("#connections-panel").getByRole("alert")).toContainText("Connections could not load");
  failed = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "No services connected yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect GitHub" })).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  for (const [device, viewport] of [
    ["desktop", { width: 1440, height: 960 }],
    ["mobile", { width: 390, height: 844 }],
  ] as const) {
    test(`Automation setup and edit Connections styles (${theme}, ${device})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await serve(page, theme, "en", [], true);
      const automation = {
        id: "mail-automation", computerId: "device:u1:host", title: "Inbox triage",
        description: "", status: "backlog", priority: "normal", isRoutine: true, routineState: "paused",
        routineTriggers: [{ kind: "connection", connectionId: mailbox.id, resource: "inbox", on: "new_mail", sender: "alerts@example.com" }],
        linkedSessionIds: [], assignedAgentId: "agent", ownerUserId: "u1",
        createdAt: stamp, updatedAt: stamp, events: [], activity: [],
      };
      const grant = { id: "mail-grant", revision: 1, connectionId: mailbox.id, resources: ["inbox"], actions: mailbox.actions };
      await page.route("**/api/v1/tasks**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/tasks/mail-automation")) return route.fulfill({ json: automation });
        if (path.endsWith("/tasks")) return route.fulfill({ json: { tasks: [automation] } });
        if (path.endsWith("/runs")) return route.fulfill({ json: { runs: [], nextCursor: null } });
        if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
        return route.fallback();
      });
      await page.route("**/api/v1/connection-grants/automation/mail-automation", route => route.fulfill({
        json: { grants: [grant], targetType: "automation", targetId: automation.id, readOnly: false },
      }));

      // 1) Automation setup (without visiting /connections first)
      await page.goto("/computers/device%3Au1%3Ahost/automations");
      await page.getByRole("button", { name: "New automation", exact: true }).first().click();
      const createDialog = page.getByRole("dialog", { name: "New automation", exact: true });
      const createGrants = createDialog.locator(".connection-grants");
      await expect(createGrants).toBeVisible();
      const createMetrics = await createDialog.evaluate(el => {
        const grants = el.querySelector<HTMLElement>(".connection-grants")!;
        const row = el.querySelector<HTMLElement>(".connection-grants-summary-row")!;
        const body = el.querySelector<HTMLElement>(".adm-drawer-body")!;
        const input = el.querySelector<HTMLElement>('[data-slot="input"]')!;
        return {
          borderTopWidth: getComputedStyle(grants).borderTopWidth,
          borderRadius: getComputedStyle(grants).borderRadius,
          grantsBg: getComputedStyle(grants).backgroundColor,
          inputBg: getComputedStyle(input).backgroundColor,
          rowDisplay: getComputedStyle(row).display,
          overflow: body.scrollWidth - body.clientWidth,
        };
      });
      expect(createMetrics.borderTopWidth).not.toBe("0px");
      expect(createMetrics.borderRadius).not.toBe("0px");
      expect(createMetrics.grantsBg).toBe(createMetrics.inputBg);
      expect(createMetrics.rowDisplay).toBe("flex");
      expect(createMetrics.overflow).toBeLessThanOrEqual(1);

      // Expand grants in setup
      await createGrants.locator("summary").click();
      await expect(createGrants.locator(".connection-grant").first()).toBeVisible();
      const expandedOverflow = await createDialog.locator(".adm-drawer-body").evaluate(el => el.scrollWidth - el.clientWidth);
      expect(expandedOverflow).toBeLessThanOrEqual(1);

      // 2) Automation edit with ConnectionTriggerFields + ConnectionGrantField
      await page.goto("/automations/mail-automation");
      if (device === "desktop") {
        await page.getByRole("button", { name: "Edit", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      }
      const editDialog = page.getByRole("dialog", { name: "Edit automation", exact: true });
      const eventTrigger = editDialog.getByRole("combobox", { name: "Choose a service event", exact: true });
      await expect(eventTrigger).toBeVisible();
      await expect(eventTrigger).toContainText("New email · mail@example.com");
      const senderInput = editDialog.getByRole("textbox", { name: "Sender address (optional)", exact: true });
      await expect(senderInput).toHaveValue("alerts@example.com");
      const editMetrics = await editDialog.evaluate(el => {
        const trigger = el.querySelector<HTMLElement>('[aria-label="Choose a service event"]')!;
        const fieldset = trigger.closest("fieldset")!;
        const senderField = el.querySelector<HTMLElement>('[data-slot="field"]:has(input[value="alerts@example.com"])')!;
        const body = el.querySelector<HTMLElement>(".adm-drawer-body")!;
        return {
          triggerWidth: trigger.getBoundingClientRect().width,
          fieldsetWidth: fieldset.getBoundingClientRect().width,
          senderFieldDisplay: getComputedStyle(senderField).display,
          senderFieldDirection: getComputedStyle(senderField).flexDirection,
          overflow: body.scrollWidth - body.clientWidth,
        };
      });
      expect(editMetrics.triggerWidth).toBeGreaterThanOrEqual(editMetrics.fieldsetWidth - 2);
      expect(editMetrics.senderFieldDisplay).toBe("flex");
      expect(editMetrics.senderFieldDirection).toBe("column");
      expect(editMetrics.overflow).toBeLessThanOrEqual(1);

      await editDialog.locator(".connection-grants summary").click();
      await expect(editDialog.locator(".connection-grant-options")).toBeVisible();
      await page.addScriptTag({ content: axe.source });
      const violations = await page.evaluate(async () => {
        const dialog = document.querySelector('[role="dialog"]')!;
        const report = await (window as Window & { axe: typeof axe }).axe.run(dialog, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
        });
        return report.violations.map(rule => ({ id: rule.id, targets: rule.nodes.map(node => node.target) }));
      });
      expect(violations).toEqual([]);
    });
  }
}

import { expect, test, type Browser, type Page } from "@playwright/test";

/* Layout contracts on real routes, not the design specimen. Each of these
   passed every unit test and every desktop screenshot: they only fail at a
   phone width, on a touch pointer, or when two controls share a row. */

const stamp = "2026-09-01T00:00:00.000Z";
const computer = { id: "layout", userId: "review-user", online: true, stale: false, status: "ready", agents: {}, activeRuns: [] };
const USER = { id: "review-user", userId: "review-user", username: "review", role: "user", theme: "light", language: "en" };

const reply = [
  { type: "assistant", message: { content: [{ type: "text", text: "Both keys are accepted during cutover.\n\n```ts\nexport const KEYS = [OLD_SIGNING_KEY, NEW_SIGNING_KEY];\n```" }] } },
].map((line) => JSON.stringify(line)).join("\n") + "\n";

const session = {
  id: "review-thread", title: "Rotate the signing key", taskGoal: "Rotate the signing key",
  computerId: "node:layout", projectId: null, workspacePath: "/workspace", ownerUserId: "review-user", participants: ["human"],
  status: "completed", phase: "created", createdAt: stamp, updatedAt: stamp,
  agentRuns: [{ id: "run-1", agent: "claude", status: "completed", mode: "action", startedAt: stamp, completedAt: stamp }],
  artifacts: [], decisions: [], collaborationRounds: [], eventCount: 3, artifactCount: 0, runCount: 1,
  events: [
    { id: "e1", type: "agent.started", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", mode: "action" },
    { id: "e2", type: "agent.output", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", stream: "stdout", text: reply },
    { id: "e3", type: "agent.completed", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", status: "completed" },
  ],
};

/* A rail row with every segment its subline can carry: a status line, an origin
   badge, and an origin name. That is the row the 240px floor has to survive. */
const waiting = {
  id: "waiting-thread", title: "Approve the pricing copy", taskGoal: "Approve the pricing copy",
  computerId: "node:layout", projectId: null, workspacePath: "/workspace", ownerUserId: "review-user", participants: ["human"],
  status: "waiting_for_human", phase: "created", createdAt: stamp, updatedAt: stamp,
  agentRuns: [], artifacts: [], decisions: [], collaborationRounds: [],
  eventCount: 1, artifactCount: 0, runCount: 0, events: [],
};

const task = {
  id: "task-1", title: "Reconcile September invoices against the ledger export", description: "",
  computerId: "node:layout", priority: "high", status: "backlog", ownerUserId: "review-user", isRoutine: false,
  linkedSessionIds: ["review-thread", "waiting-thread"], createdAt: stamp, updatedAt: stamp, eventCount: 1, activityCount: 0,
};

const routine = {
  id: "routine-1", title: "Weekly ledger reconciliation", description: "", priority: "normal", status: "backlog",
  computerId: "node:layout", ownerUserId: "review-user", isRoutine: true, routineState: "active",
  routineTriggers: [{ kind: "schedule", schedule: { timezone: "UTC", repeat: { every: "week", at: "09:00", days: [1] } } }],
  linkedSessionIds: [], createdAt: stamp, updatedAt: stamp, eventCount: 1, activityCount: 0,
};

/* Enough turns, each long enough, that the transcript scrolls and the rows
   above the fold are render-skipped. */
const longThreadEvents = Array.from({ length: 12 }, (_, turn) => {
  const paragraph = `Lehane says **no antitrust waiver is needed** (airline analogy) — that's a different ask from Amodei's essay, which floated a "narrow governance waiver." The digest had blurred them. Turn ${turn}.`;
  const text = [
    { type: "assistant", message: { content: [{ type: "text", text: [paragraph, paragraph, paragraph].join("\n\n") }] } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  return [
    { id: `l${turn}-a`, type: "agent.started", sessionId: "review-thread", timestamp: stamp, runId: `run-l${turn}`, agent: "claude", mode: "action" },
    { id: `l${turn}-b`, type: "agent.output", sessionId: "review-thread", timestamp: stamp, runId: `run-l${turn}`, agent: "claude", stream: "stdout", text },
    { id: `l${turn}-c`, type: "agent.completed", sessionId: "review-thread", timestamp: stamp, runId: `run-l${turn}`, agent: "claude", status: "completed" },
  ];
}).flat();

async function openPage(browser: Browser, path: string, touch: boolean, layout?: Record<string, string>, thread?: Record<string, unknown>, fixtures?: Record<string, unknown>, prepare?: (page: Page) => Promise<void>): Promise<Page> {
  const viewport = touch ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  // Desktop comparisons must override the phone project's touch defaults too.
  const context = await browser.newContext({
    viewport, screen: viewport, hasTouch: touch, isMobile: touch,
    ...(!touch ? { deviceScaleFactor: 1 } : {}),
  });
  // Seeded before the first script runs: the shell reads its dragged widths
  // out of localStorage on mount, so setting them afterwards would measure a
  // re-render rather than the load the user actually gets.
  if (layout) {
    await context.addInitScript((entries: [string, string][]) => {
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, Object.entries(layout));
  }
  const page = await context.newPage();
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (fixtures?.adminUnavailable && pathname.includes("/admin/")) {
      await route.fulfill({ status: 503, json: { detail: "Admin data unavailable for layout check" } });
      return;
    }
    const origin = route.request().headers().origin;
    const headers = origin ? {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
    } : undefined;
    let body: unknown = { sessions: [session, waiting], agents: [], teams: [], workflows: [], tasks: [task, routine], nodes: [computer], projects: [], sandboxes: [], skills: [], ...fixtures };
    if (pathname.endsWith("/auth/me")) body = { authenticated: true, user: fixtures?.user ?? USER };
    if (pathname.endsWith("/threads/review-thread")) body = { ...session, ...thread };
    if (Array.isArray(fixtures?.skills)) {
      const skill = fixtures.skills.find((item: { id: string }) => pathname.endsWith(`/skills/${encodeURIComponent(item.id)}`));
      if (skill) body = skill;
    }
    await route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify(body) });
  });
  await prepare?.(page);
  await page.goto(path);
  return page;
}

// Rail and inline preview contracts exercise the optional list layout.
const skillsList = { "relay-web.skillsLayout": "list" };

const refreshProject = { id: "refresh-project", name: "Refresh project", ownerUserId: USER.id,
  enabled: true, members: [], computerId: "node:layout", leadAgentId: null, version: 1,
  workspaceLayout: "project", workspaceSubpath: "projects/refresh-project", createdAt: stamp, updatedAt: stamp };

test("Activities shows Agent avatars for tasks and chats without overflowing", async ({ browser }, testInfo) => {
  const agents = ["Ada", "Grace", "Linus", "Margaret"].map((displayName, index) => ({
    id: `avatar-${index}`, displayName, executorKind: "claude", enabled: true, availability: "ready",
    supervisorUserId: USER.id, profileImageUrl: index === 0 ? "/avatars/agents/lorelei-09.svg" : "/missing-agent-avatar.png",
    placements: [],
  }));
  const chat = { ...session, id: "avatar-chat", title: "Discuss the release with the Agent team", participantAgentIds: agents.map(agent => agent.id) };
  const taskThread = { ...session, id: "avatar-task", title: "Check the release notes", participantAgentIds: [agents[0].id] };
  for (const touch of [false, true]) {
    const page = await openPage(browser, "/threads", touch, { "relay-web.threadListWidth": "240" }, undefined, {
      agents, sessions: [chat, taskThread], tasks: [{ ...task, number: 12, linkedSessionIds: [taskThread.id] }],
    });
    const rows = page.locator(".conversation-row-inner");
    const chatRow = rows.filter({ hasText: chat.title });
    const taskRow = rows.filter({ hasText: taskThread.title });
    await expect(chatRow.locator(".avatar-stack-more")).toHaveText("+2");
    await expect(taskRow.locator(".conversation-agents img")).toHaveCount(1);
    await expect(chatRow.locator(".avatar-stack-face").nth(1).locator(".identity-mark")).toBeVisible();
    await expect(chatRow).toHaveAttribute("aria-label", /Ada, Grace, Linus, Margaret/);
    // The fixture uses a real shipped preset so the image path and decode are checked too.
    await expect.poll(() => taskRow.locator("img").evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath(`activities-avatars-${touch ? "phone" : "desktop"}.png`) });
    const geometries = [];
    for (const row of [chatRow, taskRow]) {
      const geometry = await row.evaluate(el => {
        const box = el.getBoundingClientRect();
        const copy = el.querySelector(".conversation-copy")!.getBoundingClientRect();
        const identity = el.querySelector(".conversation-identity")!.getBoundingClientRect();
        const topline = el.querySelector(".conversation-topline")!.getBoundingClientRect();
        const subline = el.querySelector(".conversation-subline")?.getBoundingClientRect();
        const faces = el.querySelector(".conversation-agents")!.getBoundingClientRect();
        const title = el.querySelector("strong")!.getBoundingClientRect();
        return {
          fits: el.scrollWidth <= el.clientWidth + 1,
          belowTitle: faces.top >= topline.bottom - 1,
          rightAligned: Math.abs(faces.right - copy.right) <= 1,
          separatedFromSubline: subline ? subline.right <= faces.left + 1 : true,
          identityLeft: identity.left,
          right: box.right,
          copyRight: copy.right,
          titleWidth: title.width,
        };
      });
      expect(geometry).toMatchObject({ fits: true, belowTitle: true, rightAligned: true, separatedFromSubline: true });
      expect(geometry.copyRight).toBeLessThanOrEqual(geometry.right);
      expect(geometry.titleWidth).toBeGreaterThan(24);
      geometries.push(geometry);
    }
    expect(Math.abs(geometries[0].identityLeft - geometries[1].identityLeft)).toBeLessThanOrEqual(1);
    await taskRow.click();
    await expect(page).toHaveURL(/avatar-task/);
    await page.context().close();
  }
});

test("a Skill preview gives the source room and can search a large bundle on a short phone", async ({ browser }, testInfo) => {
  const viewport = { width: 320, height: 568 };
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    const id = "release-steps";
    const entry = "SKILL.md";
    const selectedFile = "references/production-release-checklist-for-settlement.md";
    const files = [entry, selectedFile, ...Array.from({ length: 30 }, (_, index) =>
      `references/production-release-checklist-for-environment-${index + 1}.md`)].map(path => ({ path, bytes: 1024 }));
    const detail = { id, ownerUserId: USER.id, namespace: "studio", name: id, slug: id, displayName: "Production release steps",
      description: "Review and verify the release across every production environment.", visibility: "private", source: "authored",
      currentRevisionId: "r1", stableRevisionId: "r1", createdAt: stamp, updatedAt: stamp,
      revisions: [{ id: "r1", revision: 1, createdAt: stamp }], files, grantedAgentIds: [], assignments: [] };
    const reads: Array<[string | null, string | null]> = [];
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      let body: unknown = { sessions: [], agents: [], teams: [], tasks: [], nodes: [], projects: [] };
      if (url.pathname.endsWith("/auth/me")) body = { authenticated: true, user: { ...USER, theme: "dark" } };
      if (url.pathname.endsWith("/skills")) body = { skills: [detail] };
      if (url.pathname.endsWith(`/skills/${id}`)) body = detail;
      if (url.pathname.endsWith(`/skills/${id}/files`)) {
        const path = url.searchParams.get("path");
        reads.push([path, url.searchParams.get("channel")]);
        const content = path === entry ? "# Production release steps\n" + "\nReview the deployment evidence.\n".repeat(40)
          : "# Settlement checks\n\nVerify the settlement queue before sending the report.";
        body = { path, bytes: content.length, binary: false, truncated: false, content };
      }
      await route.fulfill({ json: body });
    });

    await page.addInitScript(() => localStorage.setItem("relay-web.skillsLayout", "list"));
    await page.goto(`/skills/${id}`);
    const opener = page.getByRole("button", { name: entry, exact: true });
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: detail.displayName, exact: true });
    const source = dialog.getByRole("region", { name: entry, exact: true });
    await expect(source).toContainText("Review the deployment evidence.");
    expect((await source.boundingBox())!.height).toBeGreaterThan(280);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(async () => (await source.boundingBox())?.height ?? 0).toBeGreaterThan(185);
    await page.setViewportSize(viewport);

    const choose = dialog.getByRole("button", { name: "Choose bundle file", exact: true });
    const search = page.getByRole("combobox", { name: "Find a bundle file", exact: true });
    await expect(choose).toContainText(entry);
    expect((await choose.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await choose.press("Enter");
    await expect(search).toBeFocused();
    await search.fill("no-such-file");
    await expect(page.getByText("No matching files", { exact: true })).toBeVisible();
    await search.press("Escape");
    await expect(search).toBeHidden();
    await expect(choose).toBeFocused();
    await expect(dialog).toBeVisible();

    await choose.press("Enter");
    await expect(search).toHaveValue("");
    await search.fill("Settlement");
    await expect(page.getByRole("option")).toHaveCount(1);
    // Mobile device scaling can round a fully visible option just below a ratio of 1.
    await expect(page.getByRole("option", { name: selectedFile, exact: true })).toBeInViewport({ ratio: 0.999 });
    await search.press("Enter");
    await expect(choose).toContainText(selectedFile);
    await expect(dialog.getByRole("region", { name: selectedFile, exact: true })).toContainText("Verify the settlement queue");
    expect(reads).toEqual([[entry, "latest"], [selectedFile, "latest"]]);
    await page.screenshot({ path: testInfo.outputPath("skill-bundle-preview.png") });

    await choose.tap();
    await search.fill("skill.md");
    await page.getByRole("option", { name: entry, exact: true }).tap();
    await expect(source).toContainText("Review the deployment evidence.");
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    await close.tap();
    await expect(dialog).toBeHidden();
  } finally {
    await context.close();
  }
});

test("a direct Agent profile loads delegation controls before opening a Thread", { tag: "@layout" }, async ({ browser }) => {
  const agent = {
    id: "delegator", displayName: "Reviewer", executorKind: "claude", availability: "ready", enabled: true,
    version: 1, supervisorUserId: USER.id, modelPolicy: {}, skillPolicy: {}, toolPolicy: {}, placements: [],
  };
  const page = await openPage(browser, `/agents/${agent.id}`, false, undefined, undefined, { agents: [agent], agent });
  try {
    const settings = page.locator(".agent-delegation-settings");
    await expect(settings).toBeVisible();
    await expect(settings).toHaveCSS("display", "grid");
    await expect(settings.locator(".agent-delegation-option").first()).toHaveCSS("display", "flex");
  } finally {
    await page.context().close();
  }
});

test("an Agent's Skill preview uses the stable file list and source together", async ({ browser }) => {
  const id = "rollout-checks";
  const agent = { id: "skill-reader", displayName: "Reviewer", executorKind: "claude", availability: "ready", enabled: true,
    version: 1, supervisorUserId: USER.id, modelPolicy: {}, skillPolicy: {}, toolPolicy: {}, placements: [],
    skills: [{ source: "catalog", skillId: id, name: id, namespace: "studio", available: true, pin: "stable" }] };
  const page = await openPage(browser, `/agents/${agent.id}?tab=skills`, false, undefined, undefined, { agents: [agent], agent });
  try {
    const reads: Array<[string, string | null]> = [];
    const title = "Rollout checks";
    const stableFile = "references/stable-checks.md";
    const latestFile = "references/latest-checks.md";
    await page.route(url => url.pathname.endsWith(`/skills/${id}`), route => {
      const channel = new URL(route.request().url()).searchParams.get("channel");
      reads.push(["manifest", channel]);
      const files = ["SKILL.md", channel === "stable" ? stableFile : latestFile].map(path => ({ path, bytes: 22 }));
      return route.fulfill({ json: { id, slug: id, displayName: title, stableRevisionId: "r1", currentRevisionId: "r2",
        files, revisions: [{ id: "r2", revision: 2 }, { id: "r1", revision: 1 }] } });
    });
    await page.route(url => url.pathname.endsWith(`/skills/${id}/files`), route => {
      const { searchParams } = new URL(route.request().url());
      const path = searchParams.get("path") ?? "";
      reads.push([path, searchParams.get("channel")]);
      return route.fulfill({ json: { path, bytes: 22, binary: false, truncated: false, content: `Stable contents of ${path}` } });
    });

    await page.getByRole("button", { name: `studio/${id}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await expect(dialog).toContainText("Revision v1 · stable channel");
    await expect(dialog.getByRole("region", { name: "SKILL.md", exact: true })).toContainText("Stable contents of SKILL.md");
    await dialog.getByRole("button", { name: "Choose bundle file", exact: true }).click();
    await expect(page.getByRole("option", { name: latestFile, exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: stableFile, exact: true }).click();
    await expect(dialog.getByRole("region", { name: stableFile, exact: true })).toContainText(`Stable contents of ${stableFile}`);
    expect(reads).toEqual([["manifest", "stable"], ["SKILL.md", "stable"], [stableFile, "stable"]]);
  } finally {
    await page.context().close();
  }
});

test("the admin user directory keeps phone identities, filters, and actions reachable", async ({ browser }) => {
  const name = "Ada Chen Release Engineering and Studio Operations";
  const handle = "ada-release-engineering-studio-operations";
  const owner = { id: "ada", handle, displayName: name, departmentName: "Release Engineering and Operations" };
  const users = [owner, { id: "zoe", handle: "zoe", displayName: "Zoe" }];
  const node = { ...computer, userId: owner.id, displayName: "Build computer" };
  const page = await openPage(browser, "/admin/users", true, undefined, undefined, {
    user: { ...USER, role: "admin" }, users, nodes: [node],
    settings: { maxLocalComputersPerUser: 3, maxTaskRounds: 10 }, capabilities: { userEdits: true },
  });
  await page.setViewportSize({ width: 320, height: 568 });
  const card = page.locator('[data-user="ada"]');
  const userName = card.getByText(name, { exact: true });
  const userHandle = card.getByText(`@${handle}`, { exact: true });
  const status = page.getByRole("combobox", { name: "Filter by status", exact: true });
  const sort = page.getByRole("combobox", { name: "Sort order", exact: true });
  const menu = card.getByRole("button", { name: `Actions for ${name}`, exact: true });
  await expect(userName).toBeInViewport({ ratio: 1 });
  await expect(userHandle).toBeInViewport({ ratio: 1 });
  const nameLayout = await userName.evaluate(element => ({
    fits: element.scrollWidth <= element.clientWidth + 1,
    wraps: element.clientHeight > parseFloat(getComputedStyle(element).lineHeight),
  }));
  expect(nameLayout).toEqual({ fits: true, wraps: true });
  expect(await userHandle.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await expect(card.getByRole("button")).toHaveCount(1);
  await expect(menu).toBeInViewport({ ratio: 1 });
  expect((await menu.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await menu.tap();
  await expect(page.getByRole("menuitem", { name: "Edit user", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete user", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(status).toBeInViewport({ ratio: 1 });
  await expect(sort).toBeInViewport({ ratio: 1 });
  await status.tap();
  await page.getByRole("option", { name: "No computers · 1", exact: true }).tap();
  await expect(status).toContainText("No computers · 1");
  await expect(page.locator('[data-user="zoe"]')).toBeVisible();
  await expect(card).toHaveCount(0);
  await sort.tap();
  await page.getByRole("option", { name: "Local limit ↓", exact: true }).tap();
  await expect(page).toHaveURL(url => url.searchParams.get("userSort") === "-localLimit");

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(status).toBeHidden();
  await expect(page.getByRole("group", { name: "Filter by status" }).getByRole("button", { name: /No computers/ }))
    .toHaveAttribute("aria-pressed", "true");
  await expect(sort).toBeVisible();
  await page.getByRole("button", { name: "List view", exact: true }).click();
  await expect(sort).toBeHidden();
  await expect(page.getByRole("table", { name: "Users", exact: true })).toBeVisible();
  await page.context().close();
});

test("the admin computer directory exposes every available status on a narrow phone", async ({ browser }) => {
  const nodes = [
    { ...computer, displayName: "Build computer" },
    { ...computer, id: "idle", status: "stopped", online: false, displayName: "Stopped computer" },
    { ...computer, id: "failed", status: "failed", userId: null, online: false, displayName: "Failed computer" },
  ];
  const page = await openPage(browser, "/admin/computers", true, undefined, undefined, {
    user: { ...USER, role: "admin" }, nodes,
  });
  await page.setViewportSize({ width: 320, height: 568 });
  const status = page.getByRole("combobox", { name: "Filter by status", exact: true });
  await expect(status).toContainText("All statuses · 3");
  await expect(status).toBeInViewport({ ratio: 1 });
  await status.tap();
  await expect(page.getByRole("option")).toHaveCount(6);
  await page.getByRole("option", { name: "Failed or stale · 1", exact: true }).tap();
  await expect(status).toContainText("Failed or stale · 1");
  await expect(page.getByText("Failed computer", { exact: true })).toBeVisible();
  await expect(page.getByText("Build computer", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.context().close();
});

const emptyWaitlistBand = { total: 0, entries: [] };
const emptyWaitlistBands = { waiting: emptyWaitlistBand, invited: emptyWaitlistBand, joined: emptyWaitlistBand, declined: emptyWaitlistBand };
const invitationSettings = { maxLocalComputersPerUser: 3, maxTaskRounds: 10 };

test("admin navigation keeps the current destination visible as phone labels and width change", async ({ browser }) => {
  const page = await openPage(browser, "/admin/organization", true, undefined, undefined, {
    user: { ...USER, role: "admin", language: "zh-CN" }, settings: invitationSettings,
  });
  let finishSettings = () => {};
  const pendingSettings = new Promise<void>(resolve => { finishSettings = resolve; });
  await page.route("**/api/v1/admin/settings", async route => {
    await pendingSettings;
    await route.fulfill({ json: { settings: invitationSettings, capabilities: { waitlist: true } } });
  });

  try {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.reload();
    const organization = page.getByRole("link", { name: "组织", exact: true });
    const navigation = page.getByRole("navigation").filter({ has: organization });
    await expect(navigation.getByRole("link", { name: "邀请", exact: true })).toBeVisible();
    await expect(organization).toHaveAttribute("aria-current", "page");
    await expect(organization).toBeInViewport({ ratio: 1 });

    finishSettings();
    await expect(navigation.getByRole("link", { name: "等候名单", exact: true })).toBeVisible();
    await expect(organization).toBeInViewport({ ratio: 1 });
    await expect(navigation).not.toHaveAttribute("data-more-end");

    // CJK fallback metrics differ on Linux and macOS. Exercise a genuinely
    // overflowing strip even on runners where all labels fit at 320px.
    await page.addStyleTag({ content: ".sec-nav-label { min-inline-size: 5em; }" });
    await expect.poll(() => navigation.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(navigation).toHaveAttribute("data-more-start");
    await expect(organization).toBeInViewport({ ratio: 1 });
    const browseStart = await navigation.evaluate(async element => {
      element.scrollLeft = 0;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return element.scrollLeft;
    });
    expect(browseStart).toBe(0);
    await expect(navigation).toHaveAttribute("data-more-end");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(organization).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(organization).toHaveAttribute("aria-current", "page");
    await expect(organization).toBeInViewport({ ratio: 1 });
  } finally {
    finishSettings();
    await page.context().close();
  }
});

test("admin invitations show delivery and actions beside the record on narrow screens", async ({ browser }) => {
  const email = "release-coordination@engineering-and-studio-operations.example.test";
  const useCase = "Review handover checklists before the weekly release and file the notes for every Project.";
  const note = "Follow up about the handover pilot.";
  const failure = "The recipient server temporarily rejected the message. Verify the address and retry delivery.";
  const entry = {
    id: "invited", email, name: "Morgan Lee", company: "Studio Operations", role: "Release lead", useCase,
    source: "public web", status: "invited", inviteExpiresAt: "2026-12-31T00:00:00Z", inviteExpired: false,
    createdAt: stamp, updatedAt: stamp, adminNote: note, lastDeliveryStatus: "failed", lastDeliveryError: failure,
  };
  const page = await openPage(browser, "/admin/waitlist", true, undefined, undefined, {
    user: { ...USER, role: "admin" }, settings: invitationSettings, capabilities: { userEdits: true, waitlist: true },
    bands: { ...emptyWaitlistBands, invited: { total: 1, entries: [entry] } },
  });
  await page.setViewportSize({ width: 320, height: 568 });

  let sent = 0;
  let finishInvite = () => {};
  const pendingInvite = new Promise<void>(resolve => { finishInvite = resolve; });
  await page.route("**/api/v1/admin/waitlist/invited/invite", async route => {
    sent++;
    await pendingInvite;
    return route.fulfill({ json: {
      entry, inviteUrl: "https://relay.test/join#token=fixture-invite-link", delivery: { status: "failed", error: failure },
    } });
  });

  try {
    const record = page.locator('[data-waitlist-entry="invited"]');
    const action = record.getByRole("button", { name: "More actions for Morgan Lee", exact: true });
    const details = record.locator("summary").filter({ hasText: "Details" });
    await expect(page.getByRole("list", { name: "Invited", exact: true })).toBeVisible();
    await expect(record.getByText(email, { exact: true })).toBeVisible();
    await expect(record.getByText("Email failed", { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(record.getByText(failure, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(action).toBeInViewport({ ratio: 1 });
    expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(record.getByText(useCase, { exact: true })).toBeHidden();
    await details.tap();
    await expect(record.getByText(useCase, { exact: true })).toBeVisible();
    await expect(record.getByText(note, { exact: true })).toBeVisible();
    expect(await record.evaluate(row => row.scrollWidth <= row.clientWidth + 1)).toBe(true);
    await details.press("Enter");

    await action.tap();
    await page.getByRole("menuitem", { name: "Re-invite", exact: true }).tap();
    await expect.poll(() => sent).toBe(1);
    await page.setViewportSize({ width: 1000, height: 768 });
    const table = page.getByRole("table", { name: "Invited", exact: true });
    await expect(table).toBeVisible();
    await expect(action).toBeDisabled();
    await expect(action).toBeInViewport({ ratio: 1 });
    expect((await action.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    expect(await table.evaluate(element => {
      const container = element.parentElement!;
      return container.scrollWidth - container.clientWidth;
    })).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(action).toBeDisabled();
    finishInvite();

    const reveal = page.getByRole("region", { name: "1 invite link created", exact: true });
    await expect(reveal.getByRole("button", { name: "Copy invite link", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(reveal.getByText(failure, { exact: true })).toBeVisible();
    await reveal.getByRole("button", { name: "Dismiss", exact: true }).tap();
    await expect(reveal).toBeHidden();
    await expect(action).toBeEnabled();
    expect(sent).toBe(1);
  } finally {
    finishInvite();
    await page.context().close();
  }
});

test("a failed direct invitation keeps the entered email and error beside retry", async ({ browser }) => {
  const page = await openPage(browser, "/admin/waitlist", true, undefined, undefined, {
    user: { ...USER, role: "admin" }, settings: invitationSettings,
    capabilities: { userEdits: true, waitlist: true, inviteEmail: false }, bands: emptyWaitlistBands,
  });
  try {
    await page.setViewportSize({ width: 320, height: 568 });
    const writes: unknown[] = [];
    await page.route("**/api/v1/admin/waitlist/invitations", route => {
      const input = route.request().postDataJSON();
      writes.push(input);
      if (writes.length === 1) return route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } });
      return route.fulfill({ json: {
        entry: { id: "new", email: input.email, name: null },
        inviteUrl: "https://relay.test/join#token=fixture-direct-invite", delivery: null,
      } });
    });
    await page.getByRole("button", { name: "Create invite link", exact: true }).tap();
    const drawer = page.getByRole("dialog", { name: "Invite someone", exact: true });
    const email = drawer.getByRole("textbox", { name: "Email", exact: true });
    const create = drawer.getByRole("button", { name: "Create invite link", exact: true });
    await email.fill("jules@example.test");
    await create.tap();
    await expect(drawer.getByRole("alert").filter({ hasText: "Temporarily unavailable" })).toBeInViewport({ ratio: 1 });
    await expect(email).toHaveValue("jules@example.test");
    await expect(create).toBeInViewport({ ratio: 1 });
    await create.tap();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole("region", { name: "1 invite link created", exact: true })
      .getByRole("button", { name: "Copy invite link", exact: true })).toBeInViewport({ ratio: 1 });
    expect(writes).toEqual([{ email: "jules@example.test" }, { email: "jules@example.test" }]);
  } finally {
    await page.context().close();
  }
});

test("a sole Skill group starts open on a phone and can still be collapsed", async ({ browser }) => {
  const skills = ["Audit", "Publish"].map(name => ({
    id: name.toLowerCase(), ownerUserId: USER.id, namespace: "ops", name, slug: name.toLowerCase(), displayName: name,
    description: "", visibility: "private", source: "authored", currentRevisionId: "rev", stableRevisionId: "rev",
    createdAt: stamp, updatedAt: stamp,
  }));
  const page = await openPage(browser, "/skills", true, skillsList, undefined, { skills });
  const group = page.getByRole("button", { name: /^ops/ });
  const audit = page.getByRole("button", { name: /^Audit/ });
  await expect(group).toHaveAttribute("aria-expanded", "true");
  await expect(audit).toBeVisible();
  await group.click();
  await expect(audit).toBeHidden();
  const search = page.getByRole("searchbox", { name: "Search skills" });
  await search.fill("audit");
  await expect(audit).toBeVisible();
  await search.clear();
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await expect(audit).toBeHidden();
  await page.context().close();
});

for (const touch of [false, true]) {
  test(`thread details expose an offline computer on ${touch ? "phone" : "desktop"}`, async ({ browser }) => {
    const title = "Rotate the signing key for every billing integration before the next release";
    const page = await openPage(browser, "/threads/review-thread", touch, undefined, { title, daemonNodeId: computer.id }, {
      nodes: [{ ...computer, displayName: "Build computer", online: false }],
    });
    const details = page.getByRole("button", { name: "Thread record · Computer offline" });
    await details.click();
    const panel = page.getByRole("dialog", { name: title });
    await expect(panel).toContainText("Build computer");
    await expect(panel).toContainText("Offline");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.context().close();
  });

  test(`task rows disclose the blocking reason on ${touch ? "phone" : "desktop"}`, async ({ browser }) => {
    const reason = "Waiting for the revised ledger export.";
    const blocked = { ...task, status: "blocked", workflowStage: "running", blockerReason: reason };
    const page = await openPage(browser, "/tasks", touch, undefined, undefined, { tasks: [blocked] });
    const row = page.getByRole("row").filter({ hasText: blocked.title });
    await expect(row.getByRole("link", { name: blocked.title })).toBeVisible();
    await row.getByRole("button", { name: `Blocked: ${reason}` }).click();
    await expect(page.getByRole("dialog", { name: "Blocked" })).toContainText(reason);
    await page.context().close();
  });
}

test("phone Thread actions survive touch release and dismiss without navigation in high contrast", async ({ browser, browserName }) => {
  const page = await openPage(browser, "/threads", true, undefined, undefined, { sessions: [session] });
  try {
    await page.emulateMedia({ contrast: "more", forcedColors: "active" });
    const row = page.locator(".conversation-row-inner").first();
    await expect(row).toBeVisible();
    const sheet = page.getByRole("dialog", { name: session.title });
    if (browserName === "chromium") {
      const touch = await page.context().newCDPSession(page);
      const box = (await row.boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await expect(sheet).toBeVisible();
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await row.dispatchEvent("contextmenu");
    }
    await sheet.getByRole("button", { name: "Cancel" }).tap();
    await expect(row).toBeFocused();
    await expect(page).toHaveURL(/\/threads$/);
    await row.press("Shift+F10");
    await expect(sheet).toBeVisible();
    await page.touchscreen.tap(40, 40);
    await expect(sheet).toHaveCount(0);
    await expect(row).toBeFocused();
  } finally {
    await page.context().close();
  }
});

const activityViewports = [
  { name: "compact phone", width: 320, height: 568, touch: true, menu: true },
  { name: "narrow pointer viewport", width: 320, height: 568, touch: false, menu: true },
  { name: "phone landscape", width: 844, height: 390, touch: true, menu: true },
  { name: "tablet", width: 1024, height: 768, touch: true, menu: true },
  { name: "overlay edge", width: 820, height: 900, touch: false, menu: true },
  { name: "docked edge", width: 821, height: 900, touch: false, menu: false },
  { name: "narrow desktop rail", width: 1440, height: 900, touch: false, menu: false },
];

const activityPresentations = [
  ...activityViewports.flatMap(viewport => (["light", "dark"] as const).map(theme => ({ ...viewport, theme }))),
  { name: "tablet", width: 1024, height: 768, touch: true, menu: true, theme: "system" as const },
];

for (const { name, width, height, touch, menu, theme } of activityPresentations) {
  test(`Activities truncate long conversation and task titles at ${name} width (${theme})`, async ({ browser }, testInfo) => {
    const now = "2026-09-01T12:00:00.000Z";
    const chat = {
      ...session, id: "long-chat", title: "检查欧洲账单集成的生产对账报告并确认滚动发布前后的所有差异".repeat(3), updatedAt: now,
    };
    const taskThread = {
      ...session, id: "long-task", title: "ProductionReconciliationReport".repeat(8),
      updatedAt: "2026-09-01T11:01:00.000Z",
    };
    const page = await openPage(browser, "/threads", touch, { "relay-web.threadListWidth": "240" }, undefined, {
      user: { ...USER, theme },
      sessions: [chat, taskThread],
      tasks: [{ ...task, title: taskThread.title, number: 12, linkedSessionIds: [taskThread.id] }],
    }, async (tab) => {
      await tab.setViewportSize({ width, height });
      await tab.emulateMedia({ colorScheme: theme === "light" ? "dark" : "light" });
      await tab.clock.setFixedTime(new Date(now));
    });
    try {
      const html = page.locator("html");
      await expect(html).toHaveAttribute("data-theme", theme === "system" ? "light" : theme);
      if (theme === "system") {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(html).toHaveAttribute("data-theme", "dark");
      }
      const list = page.locator(".conversation-list");
      for (const activity of [chat, taskThread]) {
        const row = list.getByRole("listitem").filter({ hasText: activity.title });
        const title = row.locator(".conversation-name strong");
        const timestamp = row.locator(".conversation-stamp");
        await expect(title).toHaveAttribute("title", activity.title);
        await expect(title).toBeInViewport({ ratio: 1 });
        await expect(title).toHaveCSS("text-overflow", "ellipsis");
        await expect(timestamp).toHaveText(activity === chat ? "now" : "59m ago");
        expect(await row.evaluate(element => {
          const title = element.querySelector(".conversation-name strong")!;
          const stamp = element.querySelector(".conversation-stamp")!.getBoundingClientRect();
          const box = title.getBoundingClientRect();
          const lineHeight = Number.parseFloat(getComputedStyle(title).lineHeight);
          return {
            truncated: title.scrollWidth > title.clientWidth,
            singleLine: box.height <= lineHeight + 1,
            hasRoomForText: box.width > lineHeight,
            timeBesideTitle: box.right <= stamp.left && box.top < stamp.bottom && stamp.top < box.bottom,
            fits: element.scrollWidth <= element.clientWidth + 1,
          };
        })).toEqual({ truncated: true, singleLine: true, hasRoomForText: true, timeBesideTitle: true, fits: true });
      }
      await expect(list.getByRole("listitem").filter({ hasText: taskThread.title }).locator(".conversation-ref")).toHaveText("#12");
      const row = list.locator(".conversation-row").filter({ hasText: chat.title });
      const timestamp = row.locator(".conversation-stamp");
      const action = row.getByRole("button", { name: `More actions for ${chat.title}`, exact: true });
      if (menu) {
        await expect(action).toBeVisible();
        await expect(timestamp).toHaveCSS("visibility", "visible");
        const main = row.locator(".conversation-row-inner");
        await main.dispatchEvent("pointerdown", { pointerType: touch ? "touch" : "mouse", isPrimary: true, button: 0 });
        const sheet = page.getByRole("dialog", { name: chat.title });
        await expect(sheet).toBeVisible();
        await main.dispatchEvent("pointerup");
        await main.dispatchEvent("click");
        await expect(page).toHaveURL(/\/threads$/);
        const rename = sheet.getByRole("button", { name: "Rename", exact: true });
        expect((await rename.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await page.keyboard.press("Escape");
        await expect(main).toBeFocused();
      } else {
        await row.hover();
        await expect(timestamp).toHaveCSS("visibility", "hidden");
        await page.mouse.move(0, 0);
        await action.focus();
        await expect(timestamp).toHaveCSS("visibility", "hidden");
        const titleBox = (await row.locator(".conversation-name strong").boundingBox())!;
        const actionBox = (await action.boundingBox())!;
        expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(actionBox.x + 1);
        await action.press("Enter");
        await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(action).toBeFocused();
        await expect(timestamp).toHaveCSS("visibility", "hidden");
      }
      await page.locator("#thread-panel").screenshot({ path: testInfo.outputPath("activity-titles.png") });
    } finally {
      await page.context().close();
    }
  });
}

for (const directory of [
  { path: "/threads", list: ".conversation-list", endpoint: "threads" },
  { path: "/tasks", list: ".issues-page .sec-main", endpoint: "tasks" },
  { path: "/projects/refresh-project?tab=tasks", list: ".backlog-project-main", endpoint: "tasks", projectId: refreshProject.id },
] as const) {
  test(`phone pull refresh updates ${directory.path} in place`, async ({ browser, browserName }) => {
    const isThread = directory.endpoint === "threads";
    const projectId = "projectId" in directory ? directory.projectId : undefined;
    const record = isThread ? session : { ...task, title: "A task to review", projectId };
    const fixtures = { projects: [refreshProject], [isThread ? "sessions" : "tasks"]: [
      record,
      ...Array.from({ length: 18 }, (_, i) => ({
        ...record, id: `older-${i}`, title: `Older item ${i}`, updatedAt: "2026-08-01T00:00:00.000Z",
      })),
    ] };
    const page = await openPage(browser, directory.path, true, undefined, undefined, fixtures);
    const list = page.locator(directory.list);
    const row = list.getByText(record.title, { exact: true });
    await expect(row).toBeVisible();
    const originalUrl = page.url();
    let navigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations += 1;
    });
    let requests = 0;
    let finishRefresh = () => {};
    const pending = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const fresh = "Newly created elsewhere";
    await page.route((url) => url.pathname === `/api/v1/${directory.endpoint}`
      && (isThread || url.searchParams.get("layout") === "list"), async (route) => {
      requests += 1;
      if (projectId) expect(new URL(route.request().url()).searchParams.get("projectId")).toBe(projectId);
      await pending;
      await route.fulfill({ json: {
        [isThread ? "sessions" : "tasks"]: [{ ...record, id: "new-record", title: fresh }, record],
      } });
    });

    const pull = (x: number, y: number) => row.evaluate((element, delta) => {
      const emit = (type: string, point?: { clientX: number; clientY: number }) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: point ? [point] : [] });
        element.dispatchEvent(event);
      };
      emit("touchstart", { clientX: 80, clientY: 150 });
      emit("touchmove", { clientX: 80 + delta.x, clientY: 150 + delta.y });
      emit("touchend");
    }, { x, y });

    const scroll = async (position: number) => row.evaluate((element, top) => {
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.scrollHeight <= parent.clientHeight || getComputedStyle(parent).overflowY !== "auto") continue;
        parent.scrollTop = top;
        return parent.scrollTop;
      }
      return null;
    }, position);
    const indicator = list.getByRole("status", { name: "Refreshing" });
    expect(await scroll(48)).toBeGreaterThan(0);
    await pull(0, 120);
    expect(await scroll(0)).toBe(0);
    await pull(100, 20);
    await pull(0, 20);
    await expect(indicator).toHaveCount(0);
    expect(requests).toBe(0);

    if (browserName === "chromium") {
      const firstRow = isThread ? row : list.locator(".backlog-row-title").first();
      await expect(firstRow).toBeInViewport();
      const touch = await page.context().newCDPSession(page);
      const box = await firstRow.boundingBox();
      if (!box) throw new Error("The row must be visible to start the touch gesture");
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      for (const distance of [16, 48, 84, 120]) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...point, y: point.y + distance }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await pull(0, 120);
    }
    await expect(indicator).toBeVisible();
    await expect.poll(() => requests).toBe(1);
    await pull(0, 120);
    finishRefresh();
    await expect(list.getByText(fresh, { exact: true })).toBeVisible();
    await expect(indicator).toHaveCount(0);
    expect(requests).toBe(1);
    await expect(page).toHaveURL(originalUrl);
    expect(navigations).toBe(0);
    await page.context().close();
  });
}

test("Task Thread shows the Task tool permission when idle", async ({ browser }) => {
  const page = await openPage(browser, "/threads/review-thread", false, undefined, undefined, {
    tasks: [{ ...task, permissionMode: "yolo" }, routine],
    threadTaskContext: { threadId: session.id, eventCount: session.eventCount, nextSteps: [], permissionMode: "yolo" },
  });
  await expect(page.getByRole("combobox", { name: "Tool permissions" })).toContainText("Full access");
  await page.context().close();
});

test("Task Thread displays Ask when the linked Task cannot supply its permission mode", async ({ browser }) => {
  const page = await openPage(browser, "/threads/review-thread", false, undefined, undefined, {
    tasks: [{ ...task, permissionMode: "yolo" }, routine],
    threadTaskContext: { threadId: session.id, eventCount: session.eventCount, nextSteps: [], permissionMode: "ask" },
  });
  await expect(page.getByRole("combobox", { name: "Tool permissions" })).toContainText("Default permissions");
  await page.context().close();
});

test("a long task run plan scrolls without displacing the phone composer", async ({ browser }, info) => {
  const items = Array.from({ length: 15 }, (_, index) => ({
    text: index === 4 ? "Verify " + "very-long-path/".repeat(10) : `Check release file ${index + 1}`,
    completed: index < 4,
  }));
  const output = JSON.stringify({ type: "item.updated", item: { type: "todo_list", items } });
  const running = {
    ...session, status: "running", phase: "codex",
    agentRuns: [{ ...session.agentRuns[0], agent: "codex", status: "running", completedAt: undefined }],
    events: [{ ...session.events[0], agent: "codex" }, { ...session.events[1], agent: "codex", text: output + "\n" }],
    eventCount: 2, execution: { phase: "running", executionConfirmed: true },
  };
  const page = await openPage(browser, "/threads/review-thread", true, undefined, running, {
    sessions: [running], tasks: [{ ...task, status: "running" }],
  });
  const summary = page.locator(".run-plan summary");
  await expect(summary).toContainText("4/15");
  await expect(page.locator(".run-plan ul")).toBeHidden();
  await expect(summary.locator(".run-plan-current")).toContainText("Verify");
  await summary.tap();
  const list = page.locator(".run-plan ul");
  await expect(list).toBeVisible();
  expect(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(page.locator(".composer-footer .send-button")).toBeInViewport();
  await page.locator(".composer").screenshot({ path: info.outputPath("subtasks-phone.png") });
  const current = list.locator('[data-status="in_progress"] button');
  await expect(current).toBeInViewport();
  await current.tap();
  await expect(page.locator(".msg-agent.streaming")).toBeFocused();
  await summary.tap();
  await expect(list).toBeHidden();
  await page.context().close();
});

for (const touch of [false, true]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Chat Input switches live tool permissions (${touch ? "touch" : "pointer"}, ${theme})`, async ({ browser }) => {
      const running = {
        ...session, status: "running", phase: "claude",
        agentRuns: [{ ...session.agentRuns[0], status: "running", completedAt: undefined }],
        events: session.events.slice(0, 2) as Record<string, unknown>[], eventCount: 2,
        execution: { phase: "running", executionConfirmed: true, permissionMode: "ask" },
      };
      const page = await openPage(browser, "/threads/review-thread", touch, undefined, running, {
        sessions: [running], tasks: [{ ...task, permissionMode: "yolo" }, routine],
      });
      await page.route("**/auth/me", (route) => route.fulfill({ json: { authenticated: true, user: { ...USER, theme } } }));
      let current = { ...running, permissionMode: undefined as "ask" | "yolo" | undefined };
      let nextMode: "ask" | "yolo" = "yolo";
      await page.route("**/api/v1/threads/review-thread", (route) => route.fulfill({ json: current }));
      await page.route("**/api/v1/threads/review-thread/permission-mode?*", (route) => {
        expect(new URL(route.request().url()).searchParams.get("view")).toBe("compact");
        expect(route.request().method()).toBe("PUT");
        expect(route.request().postDataJSON()).toEqual({ mode: nextMode });
        current = {
          ...current, eventCount: current.eventCount + 1, permissionMode: nextMode,
          execution: { ...current.execution, permissionMode: nextMode },
          events: [...current.events, {
            id: `permission-mode-${nextMode}`, type: "session.permission_mode", sessionId: session.id,
            timestamp: stamp, mode: nextMode, actorUserId: USER.userId,
          }],
        };
        return route.fulfill({ json: current });
      });
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      if (touch) await page.setViewportSize({ width: 320, height: 720 });
      const mode = page.getByRole("combobox", { name: "Tool permissions" });
      const stop = page.locator(".composer-footer .send-button");
      await expect(stop).toHaveText("Stop");
      await expect(mode).toContainText("Default permissions");
      if (touch) await mode.tap(); else await mode.press("Enter");
      const option = page.getByRole("option", { name: "Full access" });
      await expect(option).toBeVisible();
      const menu = (await page.getByRole("listbox").boundingBox())!;
      expect(menu.x).toBeGreaterThanOrEqual(0);
      expect(menu.x + menu.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      if (touch) await option.tap(); else await option.click();
      await expect(mode).toContainText("Full access");
      await expect(stop).toHaveText("Stop");
      if (touch) expect((await mode.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const control = (await mode.boundingBox())!;
      const send = (await stop.boundingBox())!;
      expect(control.x + control.width).toBeLessThanOrEqual(send.x);
      nextMode = "ask";
      if (touch) await mode.tap(); else await mode.press("Enter");
      const ask = page.getByRole("option", { name: "Default permissions" });
      if (touch) await ask.tap(); else await ask.click();
      await expect(mode).toContainText("Default permissions");
      await page.context().close();
    });
  }
}

test("mobile composer keeps agent identity and permission mode compact while running", async ({ browser }) => {
  const agent = {
    id: "frontend", displayName: "gemini-4-neon", executorKind: "claude", availability: "ready",
    defaultRole: "implementer", roleLabel: "Frontend Engineer", enabled: true, version: 1,
    modelPolicy: { model: "provider/layout-model" }, skillPolicy: {}, toolPolicy: {},
    computerId: "node:layout", supervisorUserId: "review-user",
    placements: [{ id: "placement", daemonNodeId: "layout", computerId: "node:layout", desiredState: "active", status: "ready" }],
  };
  const running = {
    ...session, status: "running", phase: "claude",
    ownerAgentId: agent.id, participantAgentIds: [agent.id],
    agentRuns: [{ ...session.agentRuns[0], logicalAgentId: agent.id, status: "running", completedAt: undefined }],
    events: session.events.slice(0, 2) as Record<string, unknown>[], eventCount: 2,
    permissionMode: "yolo",
    execution: { phase: "running", executionConfirmed: true, permissionMode: "yolo" },
  };
  const page = await openPage(browser, "/threads/review-thread", true, undefined, running, {
    sessions: [running], agents: [agent],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const footer = page.locator(".composer-footer");
  const picker = page.locator(".chat-agent-select");
  const agentName = picker.locator("[data-agent-name]");
  const roleLabel = picker.locator(".agent-role-meta-name");
  const mode = page.getByRole("combobox", { name: "Tool permissions" });
  const stop = page.locator(".composer-footer .send-button");

  await expect(stop).toHaveText("Stop");
  await expect(mode).toContainText("Full access");
  await expect(agentName).toBeVisible();
  await expect(roleLabel).toBeVisible();

  const footerBox = (await footer.boundingBox())!;
  const nameBox = (await agentName.boundingBox())!;
  const roleBox = (await roleLabel.boundingBox())!;
  const modeBox = (await mode.boundingBox())!;
  const stopBox = (await stop.boundingBox())!;

  expect(nameBox.width).toBeGreaterThanOrEqual(40);
  expect(roleBox.height).toBeLessThanOrEqual(24);
  expect(footerBox.height).toBeLessThanOrEqual(120);
  expect(modeBox.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator(".sidenav-panel")).toBeHidden();
  const composer = page.locator(".composer");
  await composer.evaluate(el => el.style.setProperty("--safe-bottom", "36px"));
  await expect(composer).toHaveCSS("padding-bottom", "36px");
  expect(modeBox.x + modeBox.width).toBeLessThanOrEqual(stopBox.x);
  expect(await overhang(page, ".chat-agent-select")).toBeLessThanOrEqual(0);
  expect(await overhang(page, ".composer-permission-mode")).toBeLessThanOrEqual(0);
  await page.context().close();
});

for (const touch of [false, true]) {
  for (const executorKind of ["claude", "pi", "antigravity", "opencode", "grok"]) {
    test(`Edit profile offers ${executorKind} reasoning effort ${touch ? "touch" : "desktop"}`, async ({ browser }) => {
      const agent = {
        id: "thinker", displayName: "Architect", executorKind, availability: "ready", enabled: true,
        version: 1, supervisorUserId: USER.id, skillPolicy: {}, toolPolicy: {}, placements: [],
        modelPolicy: { model: "example" }, reasoningEfforts: { example: ["low", "high"] },
      };
      const page = await openPage(browser, `/agents/${agent.id}`, touch, undefined, undefined, { agents: [agent], agent });
      try {
        const fact = page.locator(".record-band-cell").filter({ hasText: "Reasoning effort" }).locator("dd");
        await expect(fact).toHaveText("Runtime default");
        await page.locator(".agent-personality-edit-action").click();
        await page.getByRole("combobox", { name: "Reasoning effort" }).click();
        await expect(page.getByRole("option")).toHaveText(["Runtime default", "Low", "High"]);
        await page.getByRole("option", { name: "High", exact: true }).click();
        const patch = page.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith("/agents/thinker"));
        await page.route("**/agents/thinker", route => {
          if (route.request().method() === "PATCH") Object.assign(agent, route.request().postDataJSON());
          return route.fulfill({ json: { agent } });
        });
        await page.locator(".agent-personality-editor button[type=submit]").click();
        expect((await patch).postDataJSON()).toEqual({ modelPolicy: { model: "example", reasoningEffort: "high" } });
        await expect(fact).toHaveText("High");
      } finally {
        await page.context().close();
      }
    });
  }

  test(`Agent profile shows and edits reasoning effort ${touch ? "touch" : "desktop"}`, async ({ browser }) => {
    const agent = {
      id: "thinker", displayName: "Architect", executorKind: "codex", availability: "ready", enabled: true,
      version: 1, supervisorUserId: USER.id, skillPolicy: {}, toolPolicy: {}, placements: [],
      modelPolicy: { model: "example", reasoningEffort: "xhigh" }, reasoningEfforts: { example: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
    };
    const page = await openPage(browser, `/agents/${agent.id}`, touch, undefined, undefined, { agents: [agent], agent });
    try {
      const fact = page.locator(".record-band-cell").filter({ hasText: "Reasoning effort" });
      await expect(fact.locator("dd")).toHaveText("Extra high");
      await page.locator(".agent-personality-edit-action").click();
      const effort = page.getByRole("combobox", { name: "Reasoning effort" });
      await expect(effort.locator('[data-slot="select-value"]')).toHaveText("Extra high");
      const patches: unknown[] = [];
      await page.route("**/agents/thinker", async route => {
        if (route.request().method() === "PATCH") {
          const patch = route.request().postDataJSON();
          patches.push(patch);
          Object.assign(agent, patch);
        }
        await route.fulfill({ json: { agent } });
      });
      const save = page.locator(".agent-personality-editor button[type=submit]");
      for (const [name, level, hint] of [
        ["Ultra", "ultra", "Ultra can delegate tasks automatically."],
        ["Persistent", "persistent", "Persistent keeps working on long-running tasks."],
        ["Runtime default", "", "Higher effort may take longer and use more tokens."],
      ]) {
        await effort.click();
        await page.getByRole("option", { name, exact: true }).click();
        await expect(page.getByText(hint, { exact: true })).toBeVisible();
        await save.click();
        await expect(fact.locator("dd")).toHaveText(name);
        expect(patches.at(-1)).toEqual({ modelPolicy: { model: "example", ...(level ? { reasoningEffort: level } : {}) } });
        if (level) await page.locator(".agent-personality-edit-action").click();
      }
    } finally {
      await page.context().close();
    }
  });

  test(`new agent exposes runtime model choices ${touch ? "touch" : "desktop"}`, async ({ browser }) => {
    const page = await openPage(browser, "/agents", touch, undefined, undefined, {
      nodes: [{ ...computer, capabilities: ["agent-model", "endpoint-models", "reasoning-effort"],
        agentDetails: {
          codex: { reasoningEfforts: { "gpt-6-luna": ["low", "high", "max"] } },
          claude: { reasoningEfforts: { opus: ["low", "high"], sonnet: ["low"] } },
          grok: { reasoningEfforts: { "grok-4.7": ["minimal", "medium"] } },
        },
        agents: { codex: "ready", claude: "ready", opencode: "ready", antigravity: "ready", grok: "ready" },
        agentModels: { codex: ["gpt-6-luna", "gpt-5.6-terra"], claude: ["opus", "sonnet"], grok: ["grok-4.7", "grok-4.6"] },
      }],
    });
    if (touch) await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole("button", { name: "New agent", exact: true }).first().click();
    await page.getByRole("combobox", { name: "Computer", exact: true }).click();
    await page.getByRole("option").first().click();
    await page.getByRole("radio", { name: "Codex", exact: true }).click();
    const model = page.locator('input[name="agent-model"]');
    const role = page.getByRole("combobox", { name: "Role", exact: true });
    await expect(role).toBeInViewport({ ratio: 1 });
    await expect(model).toBeHidden();
    const options = page.locator("summary").getByText("More options", { exact: true });
    await options.scrollIntoViewIfNeeded();
    await expect(options).toBeInViewport({ ratio: 1 });
    await role.click();
    await page.getByRole("option", { name: "Software Engineer", exact: true }).click();
    if (touch) await options.tap(); else await options.click();
    if (touch) await model.tap(); else await model.click();
    await expect(page.getByRole("option", { name: "gpt-6-luna", exact: true })).toBeVisible();
    await page.getByRole("option", { name: "gpt-6-luna", exact: true }).click();
    await expect(model).toHaveValue("gpt-6-luna");
    const effort = page.getByRole("combobox", { name: "Reasoning effort" });
    await effort.click();
    await expect(page.getByRole("option", { name: "Medium", exact: true })).toHaveCount(0);
    await expect(page.getByRole("option", { name: "Ultra", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "Max", exact: true }).click();
    await expect(effort.locator('[data-slot="select-value"]')).toHaveText("Max");
    await page.getByRole("radio", { name: "Claude", exact: true }).click();
    await expect(effort).toBeDisabled();
    await expect(effort.locator('[data-slot="select-value"]')).toHaveText("Runtime default");
    await expect(page.getByText("This model hasn’t reported any adjustable reasoning levels.")).toBeVisible();
    await expect(model).toHaveValue("");
    await page.getByRole("button", { name: "Show models", exact: true }).click();
    await expect(page.getByRole("option", { name: "opus", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "gpt-6-luna", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "opus", exact: true }).click();
    await expect(model).toHaveValue("opus");
    await effort.click();
    await expect(page.getByRole("option")).toHaveText(["Runtime default", "Low", "High"]);
    await page.getByRole("option", { name: "High", exact: true }).click();
    await page.getByRole("button", { name: "Show models", exact: true }).click();
    await page.getByRole("option", { name: "sonnet", exact: true }).click();
    await expect(effort.locator('[data-slot="select-value"]')).toHaveText("Runtime default");
    await page.getByRole("radio", { name: "Grok Build", exact: true }).click();
    await expect(model).toHaveValue("");
    await page.getByRole("button", { name: "Show models", exact: true }).click();
    await expect(page.getByRole("option", { name: "grok-4.6", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "opus", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "grok-4.7", exact: true }).click();
    await expect(model).toHaveValue("grok-4.7");
    await effort.click();
    await page.getByRole("option", { name: "Minimal", exact: true }).click();
    await model.fill("invalid model");
    await options.click();
    await expect(model).toBeHidden();
    await page.getByRole("button", { name: "Create agent", exact: true }).click();
    await expect(model).toBeFocused();
    await expect(model).toHaveAttribute("aria-invalid", "true");
    await page.context().close();
  });
}

for (const touch of [false, true]) {
for (const theme of ["light", "dark"] as const) {
test(`project directory shows aligned names and Agent counts without Computer identifiers (${touch ? "touch" : "pointer"}, ${theme})`, async ({ browser }, testInfo) => {
  const project = {
    id: "fc617e44-b179-4f0a-acf2-1d42a1c49cf7", name: "Relay product development with a very long project name",
    ownerUserId: USER.id, computerId: "device:review-user:mch_mHuvNEUqc-HTHW-GcgxJoA",
    enabled: true, members: [], leadAgentId: null, version: 1,
    workspaceLayout: "project", workspaceSubpath: "projects/relay", createdAt: stamp, updatedAt: stamp,
  };
  const variants = [
    { ...project, id: "short-project", name: "Relay" },
    { ...project, id: "disabled-project", name: "移动端项目列表与协作体验优化长名称验证", enabled: false },
    { ...project, id: "archived-project", name: "UnbrokenProjectNameThatMustWrapWithoutOverflowingThePhoneDirectory", archivedAt: stamp },
  ];
  const page = await openPage(browser, "/projects", touch, { "relay-web.threadListWidth": "240" }, undefined, { projects: [project, ...variants], sessions: [], tasks: [] });
  await page.route("**/auth/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true, user: { ...USER, theme } }) }));
  await page.reload();
  const row = page.getByRole("button", { name: `${project.name} · 0 agents`, exact: true });
  await expect(row).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(row).not.toContainText("mch_");
  await expect(row).not.toContainText(project.id);
  await expect(row.locator(".project-folder-meta")).toHaveText("0 agents");
  // The lazy tooltip replaces each bare button. Start measuring only once
  // the final rows are mounted so WebKit never reads a detached element.
  await expect(page.locator(".project-folder-select[data-base-ui-tooltip-trigger]")).toHaveCount(variants.length + 1);
  for (const width of [320, 375, 390, 430, 768, 820, 821, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await row.scrollIntoViewIfNeeded();
    const name = await row.locator(".project-folder-name").boundingBox();
    const meta = await row.locator(".project-folder-meta").boundingBox();
    expect(name).not.toBeNull();
    expect(meta).not.toBeNull();
    expect(Math.abs(name!.x - meta!.x)).toBeLessThan(1);
    expect(meta!.y).toBeGreaterThan(name!.y);
    const rowBox = (await row.boundingBox())!;
    const icon = (await row.locator(".project-folder-icon").boundingBox())!;
    expect(icon.x + icon.width).toBeLessThan(name!.x);
    expect(meta!.y + meta!.height).toBeLessThanOrEqual(rowBox.y + rowBox.height);
    // Every row's contents must fit, including the desktop rail's 240px floor.
    for (const item of await page.locator(".project-folder-select").all()) {
      expect(await item.evaluate((button) => [...button.children].every((child) => {
        const row = button.getBoundingClientRect();
        const box = child.getBoundingClientRect();
        return box.left >= row.left && box.right <= row.right && box.top >= row.top && box.bottom <= row.bottom;
      }))).toBe(true);
    }
    if (width <= 820) {
      // --fs-title is 16px, written in rem, so it computes to 16.0006px.
      const nameSize = await row.locator(".project-folder-name").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(nameSize).toBeCloseTo(16, 1);
      await expect(row.locator(".project-folder-meta")).toHaveCSS("font-size", "14px");
      const box = (await row.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(76);
      expect(name!.height).toBeLessThanOrEqual(48);
      expect(meta!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
      expect(meta!.y + meta!.height).toBeLessThanOrEqual(box.y + box.height);
      for (const variant of variants) {
        const variantRow = page.getByRole("button", { name: `${variant.name} · 0 agents`, exact: true });
        // These four rows fit in the viewport. Avoid an unnecessary scroll
        // while lazy tooltip wrappers replace their initial bare buttons.
        await expect(variantRow).toBeVisible();
        await expect(variantRow.locator(".project-folder-name")).toBeVisible();
        const bounds = (await variantRow.boundingBox())!;
        expect(bounds.height).toBeGreaterThanOrEqual(76);
        const state = variantRow.locator(".project-folder-count");
        if (await state.count()) {
          await expect(state).toHaveCSS("font-size", "14px");
          const stateBox = (await state.boundingBox())!;
          const countBox = (await variantRow.locator(".project-folder-meta").boundingBox())!;
          const titleBox = (await variantRow.locator(".project-folder-name").boundingBox())!;
          expect(stateBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
          expect(stateBox.x).toBeGreaterThanOrEqual(countBox.x + countBox.width);
          expect(stateBox.x + stateBox.width).toBeLessThanOrEqual(bounds.x + bounds.width);
        }
      }
    } else {
      await expect(row.locator(".project-folder-name")).toHaveCSS("white-space", "nowrap");
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if ([320, 768, 1440].includes(width)) {
      await page.screenshot({ path: testInfo.outputPath(`project-directory-${width}.png`) });
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("project-directory.png") });
  await page.keyboard.press("Tab");
  await row.focus();
  await expect(row).toBeFocused();
  await expect(row).toHaveCSS("outline-style", "solid");
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}`));
  await page.context().close();
});
}
}

test("the shared thread rail keeps its Project filter and search inside a 240px rail", async ({ browser }, testInfo) => {
  const project = { id: "p-launch", name: "Autumn launch", ownerUserId: USER.id, computerId: "node:layout", enabled: true, members: [], version: 1 };
  const room = { ...waiting, id: "room-thread", title: "Launch room", projectId: project.id };
  for (const touch of [false, true]) {
    const page = await openPage(browser, "/computers/node%3Alayout/threads", touch,
      { "relay-web.threadListWidth": "240" }, undefined, { projects: [project], sessions: [session, waiting, room] });
    const rail = page.locator("#thread-panel");
    const search = rail.getByRole("searchbox", { name: "Search activity" });
    const filter = rail.locator(".thread-filter-trigger");
    await expect(search).toBeVisible();
    // One global list on every conversation route: project rooms included,
    // and the filter is how a person narrows it.
    await expect(filter).toBeVisible();
    await expect(rail.getByRole("button", { name: /^Launch room · Project: Autumn launch/ })).toHaveCount(1);
    await expect(rail.getByText("Approve the pricing copy", { exact: true })).toBeVisible();
    await filter.click();
    await expect(page.getByRole("combobox", { name: "Filter activity by project" })).toBeVisible();
    const kinds = page.getByRole("group", { name: "Activity type" });
    await expect(kinds).toBeVisible();
    for (const button of await kinds.getByRole("button").all()) {
      expect(await button.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    const [searchBox, filterBox, railBox] = await Promise.all([search.boundingBox(), filter.boundingBox(), rail.boundingBox()]);
    expect(filterBox!.x).toBeGreaterThanOrEqual(searchBox!.x + searchBox!.width - 1);
    expect(Math.abs(filterBox!.y + filterBox!.height / 2 - searchBox!.y - searchBox!.height / 2)).toBeLessThan(2);
    if (touch) expect(filterBox!.height).toBeGreaterThanOrEqual(44);
    for (const box of [searchBox!, filterBox!]) expect(box.x + box.width).toBeLessThanOrEqual(railBox!.x + railBox!.width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`computer-thread-scope-${touch ? "phone" : "desktop"}.png`) });
    await page.context().close();
  }
});

/* The four collection rails — agents, teams, projects, skills — are one
   surface in four places: a roster heading its own list. They drifted apart
   one page at a time (a page-gutter header over a 12px band, a raw count here
   and a counted noun there, "Publish skill" beside three "New …" actions), so
   the contract is measured on the rendered pages rather than restated in CSS
   comments. Each entry names the rail element; the header is its first child
   and the filter band follows it. */
const COLLECTION_RAILS = [
  ["/agents", ".agents-roster"],
  ["/teams", ".teams-roster"],
  ["/projects", ".thread-panel-inner"],
  ["/skills", ".skills-list"],
] as const;

const collectionAgent = {
  id: "layout-agent", displayName: "Layout agent", executorKind: "claude", enabled: true,
  availability: "ready", supervisorUserId: USER.id, placements: [], skills: [], createdAt: stamp, updatedAt: stamp,
};
const collectionSkill = {
  id: "layout-skill", slug: "layout-skill", name: "Layout skill", displayName: "Layout skill",
  ownerUserId: USER.id, namespace: "studio", visibility: "private", source: "authored",
  description: "Check the release layout.", grantedAgentIds: [], createdAt: stamp, updatedAt: stamp,
  currentRevisionId: "layout-r1", stableRevisionId: "layout-r1", files: [], assignments: [],
  revisions: [{ id: "layout-r1", revision: 1, createdAt: stamp }],
};
const collectionFixtures = {
  sessions: [], agents: [collectionAgent], projects: [refreshProject], skills: [collectionSkill],
  teams: [{ id: "layout-team", name: "Layout team", ownerUserId: USER.id, enabled: true,
    computerId: "node:layout", members: [collectionAgent], memberAgentIds: [collectionAgent.id], createdAt: stamp, updatedAt: stamp }],
  workflows: [{ id: "layout-workflow", name: "Layout workflow", ownerUserId: USER.id, enabled: true,
    computerId: "node:layout", projectId: null, kind: "steps", workflowSteps: [], createdAt: stamp, updatedAt: stamp }],
};

async function collectionHeader(page: Page, rail: string) {
  return page.locator(`${rail} > .page-header`).evaluate((header) => {
    const title = header.querySelector<HTMLElement>(".page-header-title")!;
    const field = header.parentElement!.querySelector<HTMLElement>(".list-filter-search");
    const icon = field?.querySelector<SVGElement>("svg");
    return {
      display: getComputedStyle(header).display,
      height: Math.round(header.getBoundingClientRect().height * 100) / 100,
      inset: parseFloat(getComputedStyle(header).paddingInlineStart),
      titleSize: getComputedStyle(title).fontSize,
      titleX: Math.round(title.getBoundingClientRect().x),
      fieldX: field ? Math.round(field.getBoundingClientRect().x) : null,
      iconX: icon ? Math.round(icon.getBoundingClientRect().x) : null,
      fieldHeight: field ? Math.round(field.getBoundingClientRect().height * 100) / 100 : null,
      count: header.querySelector(".page-header-count")?.textContent ?? "",
      create: header.querySelector(".page-header-icon-action--primary")?.getAttribute("aria-label") ?? "",
    };
  });
}

test("collection headers share one recipe across agents, teams, projects, and skills", async ({ browser }, testInfo) => {
  // Eight cold page loads, each with a screenshot: WebKit needs more than
  // the default 30 s for that.
  test.slow();
  const measured = [];
  for (const [path, rail] of COLLECTION_RAILS) {
    const page = await openPage(browser, path, false, skillsList, undefined, collectionFixtures);
    await expect(page.locator(`${rail} > .page-header`)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`${path.slice(1)}-desktop.png`) });
    measured.push({ path, ...await collectionHeader(page, rail) });
    await page.context().close();
  }
  for (const header of measured) {
    expect(header.display, header.path).toBe("flex");
    expect(header.count, header.path).toMatch(/^\d+ \S+$/);
    expect(header.create, header.path).toBe(`New ${header.count.split(" ")[1]!.replace(/s$/, "")}`);
    expect(header.height, header.path).toBe(measured[0]!.height);
    expect(header.inset, header.path).toBe(measured[0]!.inset);
    expect(header.titleSize, header.path).toBe(measured[0]!.titleSize);
    expect(header.fieldHeight, header.path).toBe(measured[0]!.fieldHeight);
    // One left edge: the title, the filter field and its glyph line up, so a
    // rail reads as a column rather than a heading floated over a list.
    expect(header.titleX, header.path).toBe(header.fieldX);
    expect(header.fieldX, header.path).toBe(header.iconX);
  }

  // On a phone the rails drop that heading band — the top bar names the
  // surface — and the create action joins the bar with it, as every other
  // list on this tier does. No thread is seeded, so each rail is the pane on
  // screen; a rail behind an open thread stands down instead (its plus would
  // land on the thread's own bar).
  for (const [path, rail] of COLLECTION_RAILS) {
    const page = await openPage(browser, path, true, skillsList, undefined, collectionFixtures);
    expect((await collectionHeader(page, rail)).display, path).toBe("none");
    await page.screenshot({ path: testInfo.outputPath(`${path.slice(1)}-phone.png`) });
    await expect(page.locator(".mobile-topbar-tools").getByRole("button", { name: /^New \S+$/ })).toHaveCount(1);
    await page.context().close();
  }
});

/** How far any descendant paints outside the element's own box, in px. */
function overhang(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((element) => {
    const box = element.getBoundingClientRect();
    let worst = element.scrollWidth - element.clientWidth;
    for (const child of element.querySelectorAll("*")) {
      const rect = child.getBoundingClientRect();
      if (rect.width === 0 || getComputedStyle(child).display === "none") continue;
      worst = Math.max(worst, rect.right - box.right, box.left - rect.left);
    }
    return Math.round(worst);
  });
}

/** How far the chat column's own rows paint outside it, in px. Narrower than
 *  overhang(): out-of-flow descendants are skipped, because the shell's hidden
 *  resize inputs are fixed at x=0 and would report ~800px of "bleed" on every
 *  wide window. */
function columnOverhang(page: Page) {
  return page.locator("#chat-panel").evaluate((panel) => {
    const box = panel.getBoundingClientRect();
    let worst = 0;
    for (const child of panel.querySelectorAll("*")) {
      const style = getComputedStyle(child);
      if (style.display === "none" || style.position === "fixed" || style.position === "absolute") continue;
      const rect = child.getBoundingClientRect();
      if (rect.width === 0) continue;
      worst = Math.max(worst, rect.right - box.right, box.left - rect.left);
    }
    return Math.round(worst);
  });
}

test("code-block copy control stays inside its own box on touch", async ({ browser }) => {
  const page = await openPage(browser, "/threads/review-thread", true);
  const copy = page.locator(".md-fence-copy").first();
  await expect(copy).toBeVisible();
  // Touch pins the control visible over the snippet, so a label spilling out
  // of the 32px box lands on top of the code itself.
  expect(await overhang(page, ".md-fence-copy")).toBeLessThanOrEqual(0);
  await expect(copy).toHaveAccessibleName("Copy code");
  await page.context().close();
});

test("composer agent picker fits its content at phone width", async ({ browser }) => {
  const page = await openPage(browser, "/threads/review-thread", true);
  const picker = page.locator(".chat-agent-select").first();
  await expect(picker).toContainText("No agent available");
  expect(await overhang(page, ".chat-agent-select")).toBeLessThanOrEqual(0);
  await page.context().close();
});

for (const [language, seniorBadge, seniorFull, seniorRole, juniorBadge, juniorRole] of [
  ["en", "Sr", "Senior", "Code Reviewer", "Jr", "Architect"],
  ["zh-CN", "高级", "高级", "代码评审员", "初级", "架构师"],
] as const) {
  test(`Agent role and level fit the composer and transcript on a phone (${language})`, async ({ browser }) => {
    const agent = {
      id: "ada", displayName: "Ada", executorKind: "claude", availability: "ready",
      defaultRole: "reviewer", roleLevel: "senior", enabled: true, version: 1,
      modelPolicy: { model: "provider/layout-model" }, skillPolicy: {}, toolPolicy: {},
      computerId: "node:layout", supervisorUserId: "review-user",
      placements: [{ id: "placement", daemonNodeId: "layout", computerId: "node:layout", desiredState: "active", status: "ready" }],
    };
    const recordedRole = { logicalAgentId: agent.id, role: "planner", roleLevel: "junior" };
    const thread = {
      ownerAgentId: agent.id, participantAgentIds: [agent.id],
      agentRuns: [{ ...session.agentRuns[0], ...recordedRole }],
      events: [{ ...session.events[0], ...recordedRole }, ...session.events.slice(1)],
    };
    const page = await openPage(browser, "/threads/review-thread", true, undefined, thread, {
      user: { ...USER, language }, agents: [agent],
    });
    await page.setViewportSize({ width: 375, height: 812 });
    const picker = page.locator(".chat-agent-select");
    await expect(picker.getByText("Ada", { exact: true })).toBeVisible();
    for (const [identity, level, badgeText, roleName] of [
      [picker, "senior", seniorBadge, seniorRole],
      [page.locator(".msg-speaker"), "junior", juniorBadge, juniorRole],
    ] as const) {
      const badge = identity.locator(`[data-role-level="${level}"]`);
      const label = identity.locator(".agent-role-meta-name");
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText(badgeText);
      await expect(label).toBeVisible();
      await expect(label).toHaveText(roleName);
      await expect(identity).not.toContainText(/Claude|provider\/layout-model/);
      await expect.poll(() => label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
    expect(await overhang(page, ".chat-agent-select")).toBeLessThanOrEqual(0);
    await picker.press("ArrowDown");
    const option = page.getByRole("option").filter({ hasText: seniorRole });
    await expect(option).toBeVisible();
    await expect(option.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);
    await expect(option).not.toContainText(/Claude|provider\/layout-model/);
    await option.press("Enter");
    await expect(picker.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);
    await expect(picker.locator(".agent-role-meta-name")).toHaveText(seniorRole);
    await page.route("**/api/v1/agents/ada/invocable-skills*", route => route.fulfill({
      json: { skills: [{ slug: "team/review", description: "Review changes" }] },
    }));
    const draft = page.locator(".composer-textarea");
    await draft.pressSequentially("/rev");
    const skill = page.getByRole("option").filter({ hasText: "team/review" });
    await expect(skill).toBeInViewport();
    await skill.tap();
    await expect(draft).toHaveValue("/team/review ");
    await draft.fill("");
    await draft.pressSequentially("@");
    const mentionOption = page.locator(".mention-popup").getByRole("option").filter({ hasText: seniorRole });
    await expect(mentionOption).toBeVisible();
    await expect(mentionOption.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);

    await page.route("**/api/v1/agents/ada", (route) => route.fulfill({ json: { agent } }));
    await page.goto("/agents");
    const row = page.locator(".agents-roster-row").filter({ hasText: "Ada" });
    await expect(row).toContainText("provider/layout-model");
    await expect(row.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);
    await row.getByRole("button").click();
    await expect(page.locator(".record-band")).toContainText("provider/layout-model");
    const dossierRole = page.locator(".agent-dossier .workspace-dossier-field-value");
    await expect(dossierRole.locator('[data-role-level="senior"]')).toHaveText(seniorFull);
    await expect(dossierRole.locator(".agent-role-meta-name")).toHaveText(seniorRole);
    await page.context().close();
  });
}

for (const [theme, language, seniorBadge, roleName] of [
  ["dark", "en", "Sr", "Code Reviewer"],
  ["light", "zh-CN", "高级", "代码评审员"],
] as const) {
  test(`Agent role and level fit task tables and assignment selects (${theme}, ${language})`, async ({ browser }) => {
    const agent = {
      id: "ada", displayName: "Ada Lovelace", executorKind: "claude", availability: "ready",
      defaultRole: "reviewer", roleLevel: "senior", enabled: true, version: 1,
      modelPolicy: {}, skillPolicy: {}, toolPolicy: {},
      computerId: "node:layout", supervisorUserId: "review-user",
      placements: [{ id: "placement", daemonNodeId: "layout", computerId: "node:layout", desiredState: "active", status: "ready" }],
    };
    const bot = { ...agent, id: "role-bot", displayName: "Review bot" };
    const project = {
      id: "proj-role", name: "Role Layout", ownerUserId: USER.id, computerId: "node:layout",
      enabled: true, botAgentId: bot.id, botAgent: bot, version: 1, workspaceLayout: "project", workspaceSubpath: "projects/role",
      createdAt: stamp, updatedAt: stamp,
      members: [
        { agentId: agent.id, role: "reviewer", roleLevel: "senior", responsibilities: "Review UI", enabled: true },
        { agentId: bot.id, role: "reviewer", roleLevel: "senior", responsibilities: "Coordinate reviews", enabled: true },
      ],
    };
    const assignedTask = { ...task, projectId: project.id, status: "assigned", assignedAgentId: agent.id, assignedAgent: "claude" };
    const page = await openPage(browser, "/projects/proj-role", false, undefined, undefined, {
      user: { ...USER, theme, language }, agents: [agent], projects: [project], tasks: [assignedTask],
    });
    await page.route("**/api/v1/projects/proj-role", (route) => route.fulfill({ json: { project } }));
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator('.project-manager-line-role [data-role-level="senior"]')).toHaveText(seniorBadge);
    await expect(page.locator(".project-manager-line-role .agent-role-meta-name")).toHaveText(roleName);

    await page.getByRole("tab", { name: language === "zh-CN" ? /任务/ : /Tasks/ }).click();
    const inlineBtn = page.locator(".inline-field--assignee").first();
    await expect(inlineBtn.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);
    await expect(inlineBtn.locator(".agent-role-meta-name")).toHaveText(roleName);
    const inlineFit = await inlineBtn.evaluate((btn) => {
      const copy = btn.querySelector(".agent-identity-copy")!.getBoundingClientRect();
      const role = btn.querySelector<HTMLElement>(".agent-role-meta-name")!;
      const badge = btn.querySelector<HTMLElement>(".role-level-badge")!.getBoundingClientRect();
      const box = btn.getBoundingClientRect();
      return {
        roleClipped: role.scrollWidth > role.clientWidth + 1,
        badgeVisible: badge.width > 0 && badge.height > 0,
        overT: Math.round(box.top - copy.top),
        overB: Math.round(copy.bottom - box.bottom),
      };
    });
    expect(inlineFit.roleClipped).toBe(false);
    expect(inlineFit.badgeVisible).toBe(true);
    expect(inlineFit.overT).toBeLessThanOrEqual(0);
    expect(inlineFit.overB).toBeLessThanOrEqual(0);

    await page.getByRole("button", { name: language === "zh-CN" ? "新建任务" : "New task" }).first().click();
    const trigger = page.locator('.task-assignment-field [data-slot="select-trigger"]');
    await trigger.click();
    await page.getByRole("option", { name: /Ada Lovelace/ }).click();
    await expect(trigger.locator('[data-role-level="senior"]')).toHaveText(seniorBadge);
    await expect(trigger.locator(".agent-role-meta-name")).toHaveText(roleName);
    const triggerFit = await trigger.evaluate((btn) => {
      const copy = btn.querySelector(".agent-identity-copy")!.getBoundingClientRect();
      const box = btn.getBoundingClientRect();
      return { overT: Math.round(box.top - copy.top), overB: Math.round(copy.bottom - box.bottom) };
    });
    expect(triggerFit.overT).toBeLessThanOrEqual(0);
    expect(triggerFit.overB).toBeLessThanOrEqual(0);
    await page.context().close();
  });
}

for (const touch of [false, true]) {
  test(`filter bar controls share one height${touch ? " on touch" : ""}`, async ({ browser }) => {
    const page = await openPage(browser, "/computers/node%3Alayout/automations", touch);
    // The chip row's "Add filter" trigger sits on the same rung as the search
    // and the Display glyph, which holds the sort menu on a phone. Above 820px
    // the column headers sort and neither is drawn.
    const controls = [".backlog-filter-search-wrap", ...(touch ? [".backlog-display-trigger"] : []), '.backlog-filter-chips [data-slot="popover-trigger"]'];
    for (const selector of controls) await expect(page.locator(selector).first()).toBeVisible();
    const heights = await Promise.all(controls.map((selector) =>
      page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().height)));
    expect(heights, controls.join(" / ")).toEqual(controls.map(() => heights[0]));
    // The search frame is a fixed height; its field must not spill out of it.
    expect(await overhang(page, ".backlog-filter-search-wrap")).toBeLessThanOrEqual(0);
    const [frame, field] = await Promise.all([".backlog-filter-search-wrap", ".backlog-filter-search"].map((selector) =>
      page.locator(selector).first().evaluate((element) => element.getBoundingClientRect())));
    expect(field.bottom).toBeLessThanOrEqual(frame.bottom);
    await page.context().close();
  });
}

const longRoutine = (id: string, extra: Record<string, unknown>) => ({
  ...routine, id, title: "Quarterly reconciliation of every intercompany ledger export against the treasury statements",
  assignedAgentId: "agent-long", tags: ["finance-close", "quarter-end-review"], ...extra,
});
const phoneRoutines = [
  longRoutine("routine-a", { routineNextRunAt: "2026-12-31T23:30:00.000Z" }),
  longRoutine("routine-b", { routineState: "paused" }),
  { ...routine, id: "routine-c", title: "Short", assignedAgentId: "agent-long", routineNextRunAt: "2026-12-01T09:00:00.000Z" },
];

for (const width of [320, 375, 390, 820]) {
  test(`automation rows stay inside a ${width}px phone and keep Run now tappable`, async ({ browser }) => {
    const page = await openPage(browser, "/computers/node%3Alayout/automations", true, undefined, undefined, { tasks: phoneRoutines });
    await page.setViewportSize({ width, height: 844 });
    const rows = page.locator(".routine-table > tbody > tr");
    await expect(rows).toHaveCount(phoneRoutines.length);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    // Search, Add filter and the Display glyph share one row, even at 320px.
    const tops = await Promise.all([".backlog-filter-search-wrap", ".backlog-display-trigger", '.backlog-filter-chips [data-slot="popover-trigger"]'].map((selector) =>
      page.locator(selector).first().evaluate((element) => Math.round(element.getBoundingClientRect().top))));
    expect(tops, "filter controls wrapped onto separate rows").toEqual([tops[0], tops[0], tops[0]]);
    for (let index = 0; index < phoneRoutines.length; index += 1) {
      const row = rows.nth(index);
      const metrics = await row.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const inside = (selector: string) => {
          const target = element.querySelector<HTMLElement>(selector);
          if (!target || getComputedStyle(target).display === "none") return null;
          const r = target.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          box: { left: box.left, right: box.right }, title: inside(".backlog-row-title"), run: inside(".backlog-action-primary"), due: inside(".task-col-due"), assignee: inside(".task-col-assignee"),
          tags: inside(".backlog-row-lead-main > .tag-list"), chip: inside(".backlog-row-lead-main > .tag-list .tag-badge"),
        };
      });
      // The tag box clips chips past the first; it must not clip the first
      // chip itself, which the touch floor makes taller than its drawing.
      if (metrics.tags && metrics.chip) expect(metrics.chip.bottom, "first tag chip is cut off").toBeLessThanOrEqual(metrics.tags.bottom + 0.5);
      for (const part of [metrics.title, metrics.due, metrics.assignee, metrics.run]) {
        if (!part) continue;
        expect(part.left).toBeGreaterThanOrEqual(metrics.box.left - 1);
        expect(part.right).toBeLessThanOrEqual(metrics.box.right + 1);
      }
      expect(metrics.run, "Run now is drawn").not.toBeNull();
      expect(metrics.run!.width).toBeGreaterThanOrEqual(44);
      expect(metrics.run!.height).toBeGreaterThanOrEqual(44);
      // The title never slides under the action.
      expect(metrics.title!.right).toBeLessThanOrEqual(metrics.run!.left + 1);
    }
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}.png` });
    await page.context().close();
  });
}

/* The shell's rail widths are a two-part contract that no static CSS test can
   check: AppShell writes the DRAGGED width inline on .messenger-shell, and the
   grid track caps it against the viewport. Both halves have to meet on the
   same element.

   They did not. The cap was written as a :root token — `min(var(--thread-w),
   26vw)` — and a custom property is substituted where it is DECLARED, so that
   min() read :root's 318px default and the computed result inherited down past
   the inline override entirely. Every rail rendered at its default width and
   dragging did nothing, while the CSS text still said exactly what it was
   supposed to say. Only a rendered measurement can tell those apart. */
const RAIL_WIDTHS = { sidenav: ".sidenav-panel", rail: ".thread-panel" } as const;

function renderedWidth(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => Math.round(el.getBoundingClientRect().width));
}

test("a dragged rail width reaches the rendered grid track", async ({ browser }) => {
  // Both widths sit above the defaults (228 / 400) and below the viewport caps
  // at 1440 (18vw = 259, 32vw = 461), so this isolates the override reaching
  // the track from the capping behaviour tested below.
  const page = await openPage(browser, "/threads/review-thread", false, {
    "relay-web.sidenavExpanded": "true",
    "relay-web.sidenavWidth": "250",
    "relay-web.threadListWidth": "420",
  });
  await expect(page.locator(RAIL_WIDTHS.rail).first()).toBeVisible();
  expect(await renderedWidth(page, RAIL_WIDTHS.sidenav)).toBe(250);
  expect(await renderedWidth(page, RAIL_WIDTHS.rail)).toBe(420);
  await page.context().close();
});

test("the viewport cap overrides a dragged width that no longer fits", async ({ browser }) => {
  // Dragged wide on a big monitor, then opened at 1440: the rails yield to the
  // transcript instead of holding a width the window can no longer afford.
  const page = await openPage(browser, "/threads/review-thread", false, {
    "relay-web.sidenavExpanded": "true",
    "relay-web.sidenavWidth": "320",
    "relay-web.threadListWidth": "560",
  });
  await expect(page.locator(RAIL_WIDTHS.rail).first()).toBeVisible();
  expect(await renderedWidth(page, RAIL_WIDTHS.sidenav)).toBe(Math.round(0.18 * 1440));
  expect(await renderedWidth(page, RAIL_WIDTHS.rail)).toBe(Math.round(0.32 * 1440));
  await page.context().close();
});

test("the chat column never paints outside itself, however wide the window", async ({ browser }) => {
  // --thread-measure caps the transcript and the composer. It is stated in vw,
  // which measures the WINDOW, while the column it caps is the window minus
  // the rails — so a wide rail is exactly when the cap can exceed its column.
  const page = await openPage(browser, "/threads/review-thread", false, {
    "relay-web.sidenavExpanded": "true",
    "relay-web.sidenavWidth": "320",
    "relay-web.threadListWidth": "480",
  });
  await page.setViewportSize({ width: 2000, height: 1000 });
  await expect(page.locator("#chat-panel")).toBeVisible();
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);
  const scroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(scroll).toBeLessThanOrEqual(0);
  await page.context().close();
});

test("new chat header blends into the landing page", async ({ browser }) => {
  const page = await openPage(browser, "/threads/new", false, undefined, undefined, {
    user: { ...USER, onboarding: { introSeenAt: stamp, dismissedAt: stamp } },
  });
  await expect(page.locator(".chat-panel--landing .chat-header")).toHaveCSS("border-bottom-width", "0px");
  await page.context().close();
});

for (const scenario of [
  { name: "desktop-light", width: 1280, height: 800, touch: false, theme: "light" as const },
  { name: "desktop-dark", width: 1280, height: 800, touch: false, theme: "dark" as const },
  { name: "phone-light", width: 390, height: 844, touch: true, theme: "light" as const },
  { name: "phone-dark", width: 390, height: 844, touch: true, theme: "dark" as const },
  { name: "landscape-phone", width: 740, height: 360, touch: true, theme: "dark" as const },
]) {
  test(`quick task tab layout and theme parity (${scenario.name})`, async ({ browser }) => {
    const landingAgent = {
      id: "landing-agent",
      displayName: "Ada",
      executorKind: "claude",
      enabled: true,
      availability: "ready",
      supervisorUserId: USER.id,
      placements: [{ computerId: "node:layout", desiredState: "active" }],
    };
    const page = await openPage(
      browser,
      "/threads/new",
      scenario.touch,
      undefined,
      undefined,
      {
        user: { ...USER, theme: scenario.theme, onboarding: { introSeenAt: stamp, dismissedAt: stamp } },
        agents: [landingAgent],
      },
      async (tab) => {
        await tab.setViewportSize({ width: scenario.width, height: scenario.height });
      },
    );
    await expect(page.locator("html")).toHaveAttribute("data-theme", scenario.theme);
    const tabs = page.locator(".landing-mode-tabs");
    await expect(tabs).toBeVisible();
    const taskTab = page.getByRole("tab", { name: "Task" });
    const chatTab = page.getByRole("tab", { name: "Chat" });
    if (scenario.touch) {
      const box = await taskTab.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await taskTab.click();
    const title = page.locator(".quick-task-title");
    await expect(title).toBeVisible();
    await expect(page.getByRole("button", { name: "Create task" })).toBeVisible();
    await title.fill("Check responsive layout");

    // Verify no horizontal overflow on the page or card.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const cardBox = await page.locator(".quick-task-input-wrap").boundingBox();
    expect(cardBox).not.toBeNull();
    expect((cardBox!.x + cardBox!.width)).toBeLessThanOrEqual(scenario.width + 1);

    // Distinct active tab vs track surface contrast in both themes.
    const contrastCheck = await page.evaluate(() => {
      const track = document.querySelector(".landing-mode-tabs");
      const active = document.querySelector('.landing-mode-tab[data-active]');
      if (!track || !active) return { distinct: false };
      return {
        distinct: getComputedStyle(track).backgroundColor !== getComputedStyle(active).backgroundColor,
      };
    });
    expect(contrastCheck.distinct).toBe(true);

    // Switching back to Chat and returning to Task preserves draft.
    await chatTab.click();
    await expect(page.locator(".composer-textarea")).toBeVisible();
    await taskTab.click();
    await expect(title).toHaveValue("Check responsive layout");
    await page.context().close();
  });
}

test("wide desktop threads use the 1280px editorial workbench stage and collapse cleanly below 900px", async ({ browser }) => {
  const longProse = "Both keys are accepted during cutover so services rolling forward and services rolling back validate tokens cleanly across every worker pool without interruption.";
  const wideReply = [
    { type: "assistant", message: { content: [{ type: "text", text: `${longProse}\n\n\`\`\`ts\nexport const KEYS = [OLD_SIGNING_KEY, NEW_SIGNING_KEY];\n\`\`\`` }] } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const page = await openPage(browser, "/threads/review-thread", false, {
    "relay-web.sidenavExpanded": "false",
  }, {
    taskGoal: "Verify key cutover behavior across worker pools.",
    events: [
      { id: "e1", type: "agent.started", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", mode: "action" },
      { id: "e2", type: "agent.output", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", stream: "stdout", text: wideReply },
      { id: "e3", type: "agent.completed", sessionId: "review-thread", timestamp: stamp, runId: "run-1", agent: "claude", status: "completed" },
      { id: "e4", type: "agent.started", sessionId: "review-thread", timestamp: stamp, runId: "run-2", agent: "claude", mode: "action" },
      { id: "e5", type: "agent.output", sessionId: "review-thread", timestamp: stamp, runId: "run-2", agent: "claude", stream: "stdout", text: "The worker pools accept both keys." },
      { id: "e6", type: "agent.completed", sessionId: "review-thread", timestamp: stamp, runId: "run-2", agent: "claude", status: "completed" },
      { id: "e7", type: "user.message", sessionId: "review-thread", timestamp: stamp, text: "Now check the rollback path." },
    ],
  });

  // Wide desktop: #chat-panel >= 900px switches into the two-track editorial workbench.
  await page.setViewportSize({ width: 1920, height: 1000 });
  const userRail = page.locator(".msg-user .msg-user-rail").first();
  const intraRule = page.locator('.transcript-turn-separator[data-kind="intra"]').first();
  await expect(userRail).toBeVisible();
  await expect(intraRule).toBeHidden();
  await expect(page.locator(".msg-agent .md-fence")).toBeVisible();
  const wide = await page.evaluate(() => {
    const inner = document.querySelector(".transcript-inner")!.getBoundingClientRect();
    const railBox = document.querySelector(".msg-user .msg-user-rail")!.getBoundingClientRect();
    const userBody = document.querySelector(".msg-user .turn-body")!.getBoundingClientRect();
    const agentAvatar = document.querySelector(".msg-agent .rail-node-agent")!.getBoundingClientRect();
    const agentSpeaker = document.querySelector(".msg-agent .msg-speaker")!.getBoundingClientRect();
    const agentBody = document.querySelector(".msg-agent .turn-body")!.getBoundingClientRect();
    const prose = document.querySelector(".msg-agent .agent-prose p")!.getBoundingClientRect();
    const fence = document.querySelector(".msg-agent .md-fence")!.getBoundingClientRect();
    return {
      innerWidth: inner.width,
      userRailRight: railBox.right,
      userBodyLeft: userBody.left,
      agentAvatarWidth: Math.round(agentAvatar.width),
      agentAvatarRight: agentAvatar.right,
      agentSpeakerLeft: agentSpeaker.left,
      agentSpeakerRight: agentSpeaker.right,
      agentBodyLeft: agentBody.left,
      proseWidth: prose.width,
      fenceWidth: fence.width,
    };
  });
  expect(wide.innerWidth).toBeGreaterThanOrEqual(1200);
  expect(wide.innerWidth).toBeLessThanOrEqual(1281);
  // Avatar steps down to --avatar-md (32px) with crisp separation from the speaker label.
  expect(wide.agentAvatarWidth).toBe(32);
  expect(wide.agentSpeakerLeft - wide.agentAvatarRight).toBeGreaterThanOrEqual(10);
  // Speaker rail sits cleanly left of the shared vertical reading axis.
  expect(wide.userRailRight).toBeLessThan(wide.userBodyLeft);
  expect(wide.agentSpeakerRight).toBeLessThan(wide.agentBodyLeft);
  expect(Math.abs(wide.userBodyLeft - wide.agentBodyLeft)).toBeLessThanOrEqual(2);
  const roundRule = page.locator('.transcript-turn-separator[data-kind="round"]');
  const continuation = page.locator(".msg-agent.grouped");
  await expect(roundRule).toBeVisible();
  await expect(page.locator(".conversation-rows").first()).toHaveCSS("border-top-width", "0px");
  const selected = page.locator('.conversation-row[data-selected="true"]').first();
  await expect(selected).toBeVisible();
  expect(await selected.evaluate(row => getComputedStyle(row, "::before").borderInlineStartWidth)).toBe("2px");
  const promptBody = page.locator(".msg-user .turn-body").first();
  await expect(promptBody).toHaveCSS("border-top-width", "0px");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(promptBody).toHaveCSS("border-top-width", "1px");
  await page.emulateMedia({ forcedColors: "none" });
  await expect(continuation).toBeVisible();
  const separation = await page.evaluate(() => {
    const round = document.querySelector('.transcript-turn-separator[data-kind="round"]')!;
    const grouped = document.querySelector(".msg-agent.grouped")!;
    const first = document.querySelector(".msg-agent")!;
    const prompt = document.querySelectorAll(".msg-user")[1];
    const tick = getComputedStyle(grouped, "::before");
    return {
      roundHeight: round.getBoundingClientRect().height,
      roundAbove: round.getBoundingClientRect().top - grouped.getBoundingClientRect().bottom,
      roundBelow: prompt.getBoundingClientRect().top - round.getBoundingClientRect().bottom,
      groupedGap: grouped.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
      tickContent: tick.content,
    };
  });
  expect(separation.roundHeight).toBe(1);
  expect(separation.roundAbove).toBeCloseTo(32, 0);
  expect(separation.roundBelow).toBeCloseTo(20, 0);
  expect(separation.groupedGap).toBeCloseTo(16, 0);
  expect(separation.tickContent).toBe("none");
  // Wide technical blocks expand beyond the capped prose reading measure.
  expect(wide.fenceWidth).toBeGreaterThan(wide.proseWidth + 100);
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);

  // 1440px laptop with collapsed nav (#chat-panel ~1016px >= 900px) also keeps the two-track workbench.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(userRail).toBeVisible();
  await expect(intraRule).toBeHidden();
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);

  // Below the 900px chat-panel container tier (e.g., 1160px viewport with 56 + 301 rails -> ~800px panel): collapses cleanly.
  await page.setViewportSize({ width: 1160, height: 900 });
  await expect(userRail).toBeVisible();
  await expect(userRail.locator(".secondary-label")).toBeHidden();
  const bubble = await page.locator(".msg-user .turn-body").first().boundingBox();
  expect((await userRail.boundingBox())!.x).toBeGreaterThan(bubble!.x + bubble!.width);
  await expect(intraRule).toBeHidden();
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);
  await page.context().close();
});

test("a long thread title cannot push the chat column past its track", async ({ browser }) => {
  /* The shell clips rather than scrolls (.messenger-shell is overflow:hidden),
     so a chat row wider than its column is cut off mid-word at the window edge
     with nothing to scroll and no error — the failure looks like a rendering
     bug and is really a min-width one.

     .chat-panel sets min-width:0 for exactly this reason, but its ROWS are
     grid items of their own and default to min-width:auto, so the header's
     min-content width — a long title plus a status pill plus participants —
     became a floor the column could not honour. */
  const page = await openPage(browser, "/threads/review-thread", false, { "relay-web.sidenavExpanded": "true" }, {
    title: "Lastest AI News Search and summarize the latest news about AI / LLM / Agents",
    taskGoal: "Lastest AI News Search and summarize the latest news about AI / LLM / Agents",
    status: "waiting_for_human",
    participants: ["human", "Franker", "James", "Jeff Dean"],
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator(".chat-header")).toBeVisible();
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);
  await page.context().close();
});

test("opening the files panel narrows the conversation instead of cutting it", async ({ browser }) => {
  /* The panel takes its width from the chat column, so every row in the
     transcript has to reflow into what is left. When one does not, the shell
     (overflow:hidden) cuts it mid-word at the panel's edge: no scrollbar, no
     error, just sentences that stop.

     The sibling test above proves the column holds with the panel CLOSED, which
     is the state every other layout test runs in — the panel is the thing that
     moves the column's right edge while its content is already laid out. */
  const page = await openPage(browser, "/threads/review-thread", false, { "relay-web.sidenavExpanded": "true" }, {
    title: "Lastest AI News Search and summarize the latest news about AI / LLM / Agents",
    taskGoal: "Lastest AI News Search and summarize the latest news about AI / LLM / Agents",
    participants: ["human", "Franker", "James", "Jeff Dean"],
    events: longThreadEvents,
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator("#chat-panel")).toBeVisible();
  /* Scrolled, and long enough that turns above the fold are render-skipped
     (.msg carries content-visibility:auto). A skipped turn holds the size it
     last rendered at, so the reflow the panel forces has to reach them too —
     measuring only what is on screen at the moment of the click would miss
     exactly the rows the user scrolls back up to. */
  await page.locator(".transcript").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  await expect(page.locator(".thread-space-panel")).toBeVisible();
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);
  await page.locator(".transcript").evaluate((el) => { el.scrollTop = 0; });
  expect(await columnOverhang(page)).toBeLessThanOrEqual(0);
  await page.context().close();
});

const artifactViewports = [
  { name: "compact phone", width: 320, height: 568, touch: true },
  { name: "phone", width: 390, height: 844, touch: true },
  { name: "phone landscape", width: 844, height: 390, touch: true },
  { name: "tablet overlay edge", width: 900, height: 1180, touch: true },
  { name: "tablet docked edge", width: 901, height: 1180, touch: true },
  { name: "tablet landscape", width: 1024, height: 768, touch: true },
  { name: "desktop", width: 1440, height: 900, touch: false },
] as const;

const artifactPresentations = artifactViewports.flatMap((viewport) => (
  (["light", "dark"] as const).map((theme) => ({
    ...viewport, theme, colorScheme: theme === "light" ? "dark" as const : "light" as const, resolved: theme,
  }))
));

const systemArtifactPresentations = (["light", "dark"] as const).map((resolved) => ({
  ...artifactViewports[3], theme: "system" as const, colorScheme: resolved, resolved,
}));

type ArtifactPresentation = typeof artifactPresentations[number] | typeof systemArtifactPresentations[number];

async function setArtifactPresentation(page: Page, presentation: ArtifactPresentation) {
  await page.setViewportSize({ width: presentation.width, height: presentation.height });
  await page.emulateMedia({ colorScheme: presentation.colorScheme });
}

for (const presentation of [...artifactPresentations, ...systemArtifactPresentations]) test(`reply file links open Files on ${presentation.name} (${presentation.theme}/${presentation.resolved})`, async ({ browser }, testInfo) => {
  const { touch, width, theme, resolved } = presentation;
  const runtimeSessionId = "11111111-1111-4111-8111-111111111111";
  const picturePath = "artifacts/季度 报告.png";
  const pictures = [
    { id: "chart-original", title: "季度 报告.png", workspaceRelativePath: picturePath, agentRunId: "run-1", createdAt: stamp },
    { id: "chart-newer", title: "季度 报告.png", workspaceRelativePath: picturePath, agentRunId: "run-2", createdAt: "2026-09-02T00:00:00.000Z" },
    { id: "codex-picture", title: "exec-chart.png", workspaceRelativePath: "artifacts/exec-chart.png", agentRunId: "run-1", createdAt: stamp },
  ].map((item) => ({ ...item, kind: "workspace_file", path: `/node/thread/${item.workspaceRelativePath}`, contentType: "image/png" }));
  const text = [
    "[Quarterly chart](sandbox:/workspace/artifacts/%E5%AD%A3%E5%BA%A6%20%E6%8A%A5%E5%91%8A.png)",
    `![Image from Codex](/home/agent/.codex/generated_images/${runtimeSessionId}/exec-chart.png)`,
    "[Unindexed file](file:///missing.png) · [External reference](https://example.com)",
  ].join("\n\n");
  const stdout = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHnEAAAAASUVORK5CYII=", "base64");
  const apiOrigin = process.env.NEXT_PUBLIC_RELAY_API_ORIGIN?.replace(/\/+$/, "");
  const artifactPath = "/api/v1/threads/review-thread/artifacts/";
  const page = await openPage(browser, "/threads/review-thread", touch, undefined, {
    agentRuns: [{ ...session.agentRuns[0], agent: "codex", runtimeSessionId }],
    events: [
      ...session.events.map((event) => ({
        ...event, agent: "codex", ...(event.type === "agent.output" ? { text: stdout } : {}),
      })),
      ...pictures.filter((picture) => picture.agentRunId === "run-1").map((artifact) => ({
        id: `event-${artifact.id}`, type: "artifact.created", sessionId: session.id, timestamp: stamp, artifact,
      })),
    ],
    artifacts: pictures,
    artifactCount: pictures.length,
  }, { user: { ...USER, theme } }, async (tab) => {
    await setArtifactPresentation(tab, presentation);
    await tab.route(`**${artifactPath}*`, (route) => route.fulfill({
      contentType: "image/png", body: png, headers: { "content-disposition": "attachment" },
    }));
  });

  const transcript = page.locator(".msg-agent");
  await expect(page.locator("html")).toHaveAttribute("data-theme", resolved);
  const embeddedImage = transcript.locator('img[alt="Image from Codex"]');
  await embeddedImage.scrollIntoViewIfNeeded();
  await expect(embeddedImage).toHaveJSProperty("naturalWidth", 1);
  const chart = transcript.getByRole("button", { name: "Quarterly chart" });
  await expect(chart.locator('.md-file-icon [data-format="image"]')).toBeVisible();
  if (touch) await chart.tap();
  else await chart.press("Enter");
  await expect(page).toHaveURL(/space=1.*artifact=chart-original/);
  const drawer = page.locator(".thread-space-panel");
  await expect(drawer).toHaveRole(width <= 900 ? "dialog" : "complementary");
  await expect(drawer.locator(".artifact-preview-header-title")).toHaveText("季度 报告.png");
  await expect(drawer.getByText("Earlier version")).toBeVisible();
  await expect(drawer.getByRole("img", { name: "季度 报告.png" })).toHaveJSProperty("naturalWidth", 1);
  await expect(drawer.getByRole("button", { name: "Download", exact: true }))
    .toHaveAttribute("href", `${apiOrigin ?? ""}${artifactPath}chart-original`);
  await drawer.getByRole("button", { name: "Close", exact: true }).click();

  await transcript.getByRole("button", { name: "View 2 files", exact: true }).click();
  await expect(drawer.getByRole("heading", { name: "Files from this reply" })).toBeVisible();
  const historicalRow = drawer.locator('[data-artifact-id="chart-original"]');
  await expect(historicalRow).toBeVisible();
  await expect(drawer.locator('[data-artifact-id="chart-newer"]')).toHaveCount(0);
  await historicalRow.press("Enter");
  await expect(drawer.locator(".artifact-preview-header")).toBeFocused();
  await drawer.getByRole("button", { name: "Back to files", exact: true }).press("Enter");
  await expect(historicalRow).toBeFocused();
  await drawer.getByRole("button", { name: "All thread files", exact: true }).click();
  await expect(drawer.locator('[data-artifact-id="chart-newer"]')).toBeVisible();
  await drawer.getByRole("button", { name: "Close", exact: true }).click();

  await transcript.getByRole("button", { name: "Image from Codex" }).click();
  await expect(page).toHaveURL(/space=1.*artifact=codex-picture/);
  await expect(drawer.locator(".artifact-preview-header-title")).toHaveText("exec-chart.png");
  if (theme === "system") {
    await page.emulateMedia({ colorScheme: resolved === "light" ? "dark" : "light" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", resolved === "light" ? "dark" : "light");
    await expect(drawer.locator(".artifact-preview-header-title")).toHaveText("exec-chart.png");
    await page.setViewportSize({ width: 901, height: presentation.height });
    await expect(drawer).toHaveRole("complementary");
    await expect(drawer.locator(".artifact-preview-header")).toBeFocused();
    await page.setViewportSize({ width: 900, height: presentation.height });
    await expect(drawer).toHaveRole("dialog");
    await expect(drawer.locator(".artifact-preview-header")).toBeFocused();
  }
  await page.screenshot({ path: testInfo.outputPath("artifact-preview.png") });
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(transcript.getByText("Unindexed file")).toBeVisible();
  await expect(transcript.getByRole("button", { name: "Unindexed file" })).toHaveCount(0);
  await expect(transcript.getByRole("link", { name: "External reference" })).toHaveAttribute("target", "_blank");
  await page.context().close();
});

for (const presentation of artifactPresentations.filter(({ width, touch }) => width === 320 || !touch)) test(`a repeated filename stays pending on ${presentation.name} (${presentation.theme})`, async ({ browser }, testInfo) => {
  const oldFile = {
    id: "previous-report", kind: "workspace_file", title: "report.md", path: "/workspace/artifacts/report.md",
    workspaceRelativePath: "artifacts/report.md", agentRunId: "previous-run", contentType: "text/markdown",
    createdAt: "2026-08-31T11:00:00.000Z",
  };
  const newFile = { ...oldFile, id: "new-report", agentRunId: "run-1", createdAt: stamp };
  const message = "[Release report](sandbox:/workspace/artifacts/report.md)";
  const text = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: message }] } }) + "\n";
  const [started, output, completed] = session.events;
  const finish = { ...completed, timestamp: stamp };
  const created = { id: "generated", type: "artifact.created", sessionId: session.id, timestamp: stamp, artifact: newFile };
  const run = session.agentRuns[0];
  const artifactIndexStatus = { pending: 1, indexed: 0, failed: 0, overflow: 0, pendingRunIds: ["run-1"] };
  const thread = {
    status: "running",
    agentRuns: [{ ...run, status: "running", artifactIds: [] as string[] }],
    artifacts: [oldFile],
    artifactCount: 1,
    eventCount: 2,
    events: [started, { ...output, text }] as Record<string, unknown>[],
    artifactIndexStatus: { ...artifactIndexStatus, pending: 0, pendingRunIds: [] as string[] },
  };
  const endRun = Promise.withResolvers<void>();
  const indexFile = Promise.withResolvers<void>();
  let connection = 0;
  const page = await openPage(browser, "/threads/review-thread?space=1", presentation.touch, undefined, thread, {
    sessions: [{ ...session, ...thread }],
    user: { ...USER, theme: presentation.theme },
  }, async (tab) => {
    await setArtifactPresentation(tab, presentation);
    await tab.route("**/api/**/threads/review-thread/events*", async (route) => {
      const attempt = connection++;
      if (attempt === 0) {
        await endRun.promise;
        thread.agentRuns = [{ ...run, artifactIds: [] }];
        thread.events.push(finish);
        thread.eventCount += 1;
        thread.artifactIndexStatus = artifactIndexStatus;
        return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(finish)}\n\n` });
      }
      if (attempt === 1) {
        await indexFile.promise;
        thread.artifacts.push(newFile);
        thread.agentRuns[0].artifactIds.push(newFile.id);
        thread.events.push(created);
        thread.eventCount += 1;
        thread.artifactIndexStatus = { ...artifactIndexStatus, pending: 0, pendingRunIds: [], indexed: 1 };
        return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(created)}\n\n` });
      }
      return route.fulfill({ contentType: "text/event-stream", body: "" });
    });
    await tab.route("**/threads/review-thread/artifacts/new-report", (route) => route.fulfill({
      contentType: "text/markdown", body: "# Report for the current run",
    }));
  });
  try {
    await expect(page.locator("html")).toHaveAttribute("data-theme", presentation.resolved);
    const reply = page.locator(".msg-agent");
    const drawer = page.locator(".thread-space-panel");
    const link = reply.getByRole("button", { name: "Release report", exact: true });
    await expect(reply.getByText("Preparing file…")).toBeVisible();
    await expect(link).toHaveCount(0);
    endRun.resolve();
    await expect(drawer.getByRole("status")).toContainText("Preparing files…");
    await expect(reply.getByText("Preparing file…")).toBeVisible();
    await expect(link).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("artifact-preparing.png") });
    indexFile.resolve();
    if (presentation.touch) await drawer.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(link).toBeVisible();
    await expect(link.locator('.md-file-icon [data-format="markdown"]')).toBeVisible();
    await expect(reply.getByRole("status").filter({ hasText: "1 file ready" })).toHaveCount(1);
    await link.click();
    await expect(page).toHaveURL(/artifact=new-report/);
    await expect(drawer.getByRole("heading", { name: "Report for the current run" })).toBeVisible();
  } finally {
    endRun.resolve();
    indexFile.resolve();
    await page.context().close();
  }
});

for (const touch of [false, true]) test(`thread HTML runs automatically in isolation on ${touch ? "phone" : "desktop"}`, async ({ browser }) => {
  const file = (id: string, title: string, contentType: string, agentRunId = "run-1") => ({
    id, sessionId: session.id, kind: "workspace_file", title, path: `artifacts/${title}`, contentType, createdAt: stamp, agentRunId,
  });
  const artifacts = [
    file("report", "report.html", "text/html"), file("app", "app.js", "text/javascript"),
    file("theme", "theme.css", "text/css"), file("logo", "logo.svg", "image/svg+xml"),
    file("previous", "old.js", "text/javascript", "older"),
  ];
  const page = await openPage(browser, "/threads/review-thread", touch, undefined, { artifacts, artifactCount: artifacts.length });
  const reads: string[] = [];
  const bodies: Record<string, string> = {
    report: `<!doctype html><link rel="stylesheet" href="./theme.css"><img src="logo.svg">
      <button onclick="this.textContent='Clicked'">Waiting</button>
      <script>try { parent.document.title = 'unsafe' } catch { document.body.dataset.isolated = 'yes' }</script>
      <script src="./app.js?v=1"></script><script src="old.js"></script>`,
    app: "document.querySelector('button').textContent = 'Ready'",
    theme: "button { color: rgb(7, 42, 33) }",
    logo: '<svg xmlns="http://www.w3.org/2000/svg" width="42" height="24"/>',
  };
  await page.route(`**/threads/${session.id}/artifacts/*`, route => {
    const id = route.request().url().split("/").pop()!;
    reads.push(id);
    return route.fulfill({ body: bodies[id] ?? "" });
  });
  await expect(page.locator(".msg-agent")).toBeVisible();
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  const drawer = page.locator(".thread-space-panel");
  await drawer.locator('[data-artifact-id="report"]').click();
  const iframe = drawer.locator("iframe");
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  const frame = iframe.contentFrame();
  await expect(frame.locator("body")).toHaveAttribute("data-isolated", "yes");
  await expect(frame.locator("img")).toHaveJSProperty("naturalWidth", 42);
  const button = frame.getByRole("button");
  await expect(button).toHaveText("Ready");
  await expect(button).toHaveCSS("color", "rgb(7, 42, 33)");
  await button.click();
  await expect(button).toHaveText("Clicked");
  await expect(drawer.getByText(/Couldn’t load preview resources: old.js/)).toBeVisible();
  expect(reads.sort()).toEqual(["app", "logo", "report", "theme"]);
  await drawer.getByRole("button", { name: "Source", exact: true }).click();
  await expect(iframe).toHaveCount(0);
  await drawer.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(button).toHaveText("Ready");
  await page.context().close();
});

for (const presentation of artifactPresentations) test(`artwork preview retries and fits on ${presentation.name} (${presentation.theme})`, async ({ browser }, testInfo) => {
  const file = {
    id: "release-artwork", sessionId: session.id, kind: "workspace_file", title: "release-artwork.svg",
    path: "artifacts/release-artwork.svg", contentType: "image/svg+xml", createdAt: stamp,
  };
  const page = await openPage(browser, "/threads/review-thread", presentation.touch, undefined, { artifacts: [file], artifactCount: 1 },
    { user: { ...USER, theme: presentation.theme } }, (tab) => setArtifactPresentation(tab, presentation));
  let reads = 0;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="160"><text x="24" y="38" font-size="24">Release coverage</text><rect x="24" y="64" width="552" height="48" rx="6" fill="#687694"/><text x="24" y="144" font-size="20">96% of checks passed</text></svg>';
  await page.route(`**/threads/${session.id}/artifacts/${file.id}`, (route) => {
    reads += 1;
    return reads === 1 ? route.fulfill({ status: 503, body: "Unavailable" })
      : route.fulfill({ contentType: "image/svg+xml", body: svg });
  });
  // The header can paint before its session-scoped toggle has a Thread.
  await expect(page.locator(".msg-agent")).toBeVisible();
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  const drawer = page.locator(".thread-space-panel");
  await expect(page.locator("html")).toHaveAttribute("data-theme", presentation.resolved);
  const fileRow = drawer.locator('[data-artifact-id="release-artwork"]');
  if (presentation.touch) await fileRow.tap();
  else await fileRow.press("Enter");
  await expect(drawer.getByRole("alert")).toHaveText("Couldn’t load the preview.");
  const retry = drawer.getByRole("button", { name: "Try again", exact: true });
  if (presentation.touch) await retry.tap();
  else await retry.press("Enter");
  const image = drawer.getByRole("img", { name: file.title });
  await expect(image).toHaveJSProperty("naturalWidth", 640);
  await expect(image).toHaveCSS("background-color", "rgb(255, 255, 255)");
  expect(reads).toBe(2);
  const bounds = await image.boundingBox();
  const pane = await drawer.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThan(pane!.x);
  expect(bounds!.x + bounds!.width).toBeLessThan(pane!.x + pane!.width);
  await page.screenshot({ path: testInfo.outputPath("artifact-preview-recovered.png") });
  await page.context().close();
});

test("an open file gets one chrome row, level with the conversation beside it", async ({ browser }) => {
  /* The panel used to spend a full header naming itself and then open the file
     under a second bar — two rows of chrome in a column that can be 288px wide,
     with the panel's content sitting a whole header below the transcript's. The
     file's own header is now the panel's only chrome: back and close at the two
     ends of its first line, level with the conversation's header. Narrow
     panels dock the file actions beside navigation at the bottom. */
  const page = await openPage(browser, "/threads/review-thread", false, { "relay-web.sidenavExpanded": "true" }, {
    artifacts: [{
      id: "art-1", sessionId: "review-thread", kind: "plan", title: "AI-NEWS-2026-09-19.md",
      path: "AI-NEWS-2026-09-19.md", createdAt: stamp, runId: "run-1", contentType: "text/markdown",
    }],
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.getByRole("button", { name: "Toggle the files panel" }).click();
  await page.locator(".thread-space-row").first().click();

  const header = page.locator(".thread-space-panel .artifact-preview-header");
  await expect(header).toBeVisible();
  // The panel's identity row is gone, not merely emptied.
  await expect(page.locator(".thread-space-header")).toHaveCount(0);
  // Back and close both present, at opposite ends of one row.
  const back = page.locator(".thread-space-panel .file-pane-back");
  const close = page.locator(".thread-space-panel .artifact-preview-header button").last();
  await expect(back).toBeVisible();
  const [backBox, closeBox, headerBox, chatHeaderBox] = await Promise.all([
    back.boundingBox(), close.boundingBox(),
    header.boundingBox(), page.locator(".chat-header").boundingBox(),
  ]);
  expect(backBox!.x).toBeLessThan(closeBox!.x);
  // Back and close share the first line, level with the chat header.
  const middle = (box: { y: number; height: number }) => box.y + box.height / 2;
  expect(Math.abs(middle(backBox!) - middle(closeBox!))).toBeLessThanOrEqual(2);
  expect(Math.round(headerBox!.y)).toBe(Math.round(chatHeaderBox!.y));
  expect(Math.round(headerBox!.height)).toBeGreaterThanOrEqual(Math.round(chatHeaderBox!.height));
  await header.getByRole("button", { name: "Full screen" }).click();
  await expect(page.locator(".reader-fullscreen")).toHaveCSS("width", "1400px");
  await page.keyboard.press("Escape");
  await expect(header).toBeVisible();
  await page.context().close();
});

/* Controls that the layout cuts in half are controls the user cannot use. Both
   of these are clipping, not overflow: the ancestor is overflow:hidden, so
   nothing scrolls and nothing reports a scrollWidth — the only evidence is a
   child box reaching past its parent's. */

/** Every child of `selector` that paints outside it, worst first. */
function clippedChildren(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((box) => {
    const bb = box.getBoundingClientRect();
    return [...box.querySelectorAll("*")]
      .map((el) => ({ el, r: el.getBoundingClientRect(), cs: getComputedStyle(el) }))
      .filter(({ r, cs }) => r.width > 0 && cs.display !== "none" && cs.position !== "fixed")
      .map(({ el, r }) => ({
        what: (el.getAttribute("aria-label") || el.tagName).trim(),
        over: Math.round(Math.max(r.right - bb.right, bb.left - r.left)),
      }))
      .filter((x) => x.over > 1)
      .sort((a, b) => b.over - a.over);
  });
}

test("a board card keeps its controls inside the card on touch", async ({ browser }) => {
  /* The coarse-pointer block in a11y.css raises every control to the 44px
     touch target. That is the right call on its own, but a card is
     overflow:hidden and sized for the smaller desktop controls, so an enlarged
     row can run past it and be sliced — the rule that exists to make targets
     reachable making one unreachable, in the only layout where it applies.

     The lanes live on a project's Issues tab, behind the view toggle; the
     global Issues route is a table and draws no cards. */
  const project = { id: "p", name: "Launch", ownerUserId: "review-user", computerId: "c", enabled: true, members: [],
    leadAgentId: null, version: 1, workspaceLayout: "project", workspaceSubpath: "projects/p", createdAt: stamp, updatedAt: stamp };
  const page = await openPage(browser, "/projects/p?tab=tasks", true, undefined, undefined,
    { projects: [project], tasks: [{ ...task, projectId: project.id }] });
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator(".backlog-task").first()).toBeVisible();
  const clipped = await clippedChildren(page, ".backlog-task");
  expect(clipped, JSON.stringify(clipped)).toEqual([]);
  await page.context().close();
});

test("dragging the thread rail moves the rail, and stops where CSS stops it", async ({ browser }) => {
  /* The one interaction none of the tests above performs. Every other check
     seeds a width into localStorage and reloads, which is the shape of test
     that let a dead drag ship: the stored number was right, the CSS text was
     right, and the rail did not move, because the min() capping it was
     declared on :root and never saw the width AppShell writes inline.

     Two things have to hold at once. The rail must land on its ceiling — at
     1600px that is the 32vw cap (512), not the 560px absolute maximum — and
     the viewport has to be wide enough that the 400px default starts BELOW
     that cap, or there is no room to drag into and "it moved" proves nothing.
     And the stored width must not exceed what CSS will render, or the handle
     climbs away from the edge it is dragging and the gesture feels broken
     while every number still reads correctly. */
  const page = await openPage(browser, "/threads/review-thread", false, { "relay-web.sidenavExpanded": "true" });
  const viewportWidth = 1600;
  await page.setViewportSize({ width: viewportWidth, height: 900 });
  const handle = page.locator(".thread-panel-resize").first();
  await expect(handle).toBeVisible();

  const railWidth = () => page.locator(".thread-panel").first().evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const before = await railWidth();
  const box = (await handle.boundingBox())!;
  const y = box.y + box.height / 2;
  const startX = box.x + box.width / 2;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  for (let dx = 20; dx <= 400; dx += 20) await page.mouse.move(startX + dx, y);
  await page.mouse.up();

  const after = await railWidth();
  expect(after).toBeGreaterThan(before);           // it moved at all
  expect(after).toBe(Math.round(0.32 * viewportWidth)); // and stopped at the viewport cap

  // The handle rides the rail's edge, not the pointer: past the ceiling the
  // pointer keeps going and the handle must not.
  const edge = await page.locator(".thread-panel").first().evaluate((el) => Math.round(el.getBoundingClientRect().right));
  const rested = (await handle.boundingBox())!;
  expect(Math.abs(rested.x + rested.width / 2 - edge)).toBeLessThanOrEqual(8);

  // What was stored is what CSS renders — never a number the rail cannot reach.
  const stored = await page.evaluate(() => Number(localStorage.getItem("relay-web.threadListWidth")));
  expect(stored).toBeLessThanOrEqual(after);
  await page.context().close();
});

/* The agent, team, and skill rosters are the same list rail as the thread
   rail and share its one remembered width. Their track was a :root token,
   which froze it at the 360px default — the same substitution trap as above —
   so a stored width never reached them and they had no handle at all. */
for (const [path, roster] of [["/agents", ".agents-roster"], ["/teams", ".teams-roster"], ["/workflows", ".teams-roster"], ["/skills", ".skills-list"]] as const) {
  test(`the ${path.slice(1)} roster opens at the remembered list width`, { tag: "@layout" }, async ({ browser }) => {
    const page = await openPage(browser, path, false, { ...skillsList, "relay-web.threadListWidth": "300" }, undefined, collectionFixtures);
    await expect(page.locator(roster).first()).toBeVisible();
    await expect.poll(() => renderedWidth(page, roster)).toBe(300);
    await page.context().close();
  });
}

test("dragging a roster remembers the width for every list rail", { tag: "@layout" }, async ({ browser }) => {
  const page = await openPage(browser, "/agents", false, undefined, undefined, { agents: [collectionAgent] });
  const handle = page.locator(".agents-roster .list-rail-resize");
  await expect(handle).toBeVisible();
  await expect.poll(() => renderedWidth(page, ".agents-roster")).toBe(400);
  const before = await renderedWidth(page, ".agents-roster");
  const box = (await handle.boundingBox())!;
  const y = box.y + box.height / 2;
  const startX = box.x + box.width / 2;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  for (let dx = -10; dx >= -60; dx -= 10) await page.mouse.move(startX + dx, y);
  await page.mouse.up();

  const after = await renderedWidth(page, ".agents-roster");
  expect(after).toBeLessThan(before);
  const stored = await page.evaluate(() => Number(localStorage.getItem("relay-web.threadListWidth")));
  expect(stored).toBe(after);

  // One width for every list rail: the thread rail comes back at it too.
  await page.goto("/threads/review-thread");
  await expect(page.locator(RAIL_WIDTHS.rail).first()).toBeVisible();
  await expect.poll(() => renderedWidth(page, RAIL_WIDTHS.rail)).toBe(after);
  await page.context().close();
});

test("a task file keeps its reading controls reachable on a phone", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const fileName = "release-verification-and-quarterly-production-rollout-handoff.md";
  const shipped = {
    id: "ship", title: "Ship the release", projectId: "launch", status: "review", description: "", priority: "normal",
    isRoutine: false, linkedSessionIds: [], ownerUserId: "review-user", createdAt: stamp, updatedAt: stamp, events: [], activity: [],
  };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [], agents: [], teams: [], nodes: [computer], projects: [{ id: "launch", name: "Launch", enabled: true, members: [], ownerUserId: "review-user", computerId: "c", createdAt: stamp, updatedAt: stamp }], tasks: [shipped], sandboxes: [], skills: [], files: [], entries: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    if (path.endsWith("/tasks/ship")) body = shipped;
    if (path.endsWith("/tasks/ship/artifacts")) body = { artifacts: [
      { id: "notes", sessionId: "run", kind: "workspace_file", title: fileName, path: `artifacts/${fileName}`, contentType: "text/markdown", bytes: 100, createdAt: stamp },
      { id: "code", sessionId: "run", kind: "workspace_file", title: "search.ts", path: "artifacts/search.ts", contentType: "text/plain", bytes: 200, createdAt: stamp },
    ] };
    if (path.endsWith("/threads/run/artifacts/notes")) {
      await route.fulfill({ contentType: "text/plain", body: "# Release notes\n\n" + "Ready to ship.\n\n".repeat(100) });
      return;
    }
    if (path.endsWith("/threads/run/artifacts/code")) {
      await route.fulfill({ contentType: "text/plain", body: "/* " + "long ".repeat(40) + "\nend */\nconst result = 12;" });
      return;
    }
    if (path.endsWith("/events")) body = { events: [] };
    if (path.endsWith("/runs")) body = { runs: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/tasks/ship?project=launch&tab=workspace");
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("button", { name: new RegExp(fileName) }).click();
  const header = drawer.locator(".artifact-preview-header");
  await expect(header).toBeVisible();
  const title = header.getByText(fileName, { exact: true });
  expect(await title.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  const body = drawer.locator(".artifact-preview-body");
  await expect(body.locator(".doc-prose")).toBeVisible();
  await body.evaluate(element => { element.scrollTop = 320; });
  await expect(header.locator("a[download]")).toBeInViewport();
  await header.getByRole("button", { name: "Source" }).click();
  await expect(body.locator(".code-view")).toBeVisible();
  const download = await header.locator("a[download]").boundingBox();
  const previous = await drawer.getByRole("button", { name: "Previous file" }).boundingBox();
  expect(download!.x + download!.width).toBeLessThanOrEqual(previous!.x);
  await header.getByRole("button", { name: "Preview", exact: true }).click();
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(320);
  await header.getByRole("button", { name: "Full screen" }).click();
  const full = page.locator(".reader-fullscreen");
  await expect(full).toBeVisible();
  await expect.poll(() => full.locator(".artifact-preview-body").evaluate(el => el.scrollTop)).toBe(320);
  await full.getByRole("button", { name: "Next file" }).click();
  await expect(full.locator(".reader-line")).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath("reader-code.png") });
  const code = full.locator(".code-view-scroll");
  expect(await code.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await full.getByRole("button", { name: "Wrap lines" }).click();
  await expect(full.locator(".code-gutter")).toHaveText("1\n2\n3");
  await full.getByRole("button", { name: "Previous file" }).click();
  await expect.poll(() => full.locator(".artifact-preview-body").evaluate(el => el.scrollTop)).toBe(320);
  await page.keyboard.press("Escape");
  await expect(full).toHaveCount(0);
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(320);
  await drawer.getByRole("button", { name: "Back to files" }).click();
  await expect(drawer.getByRole("button", { name: new RegExp(fileName) })).toBeFocused();
  await context.close();
});

test("a task record on a phone docks its actions and opens More as a bottom sheet", async ({ browser }) => {
  /* Beside the tabs, "Add to project" covered the third tab; anchored under
     its 28px trigger, the More menu landed mid-screen with 32px rows. On a
     touch phone the labelled actions dock at the bottom edge and the menu
     rises from it at full width (mobile-native.css, task-record.css). */
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const intake = {
    id: "intake", computerId: "node:layout", assignedAgentId: "layout-agent", title: "Audit webhook retry backoff", status: "blocked", description: "", priority: "normal",
    isRoutine: false, linkedSessionIds: [], ownerUserId: "review-user", createdAt: stamp, updatedAt: stamp, events: [], activity: [],
  };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [], agents: [], teams: [], nodes: [computer], projects: [], tasks: [intake], sandboxes: [], skills: [], files: [], entries: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    if (path.endsWith("/tasks/intake")) body = intake;
    if (path.endsWith("/artifacts")) body = { artifacts: [] };
    if (path.endsWith("/events")) body = { events: [] };
    if (path.endsWith("/runs")) body = { runs: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/tasks/intake");
  const drawer = page.getByRole("dialog");
  const more = drawer.getByRole("button", { name: "More actions" });
  await expect(more).toBeVisible();
  // Status indicators may pulse forever; wait only for the drawer's finite motion.
  await drawer.evaluate(element => Promise.all(element.getAnimations({ subtree: true })
    .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
    .map(animation => animation.finished.catch(() => undefined))));

  const actions = drawer.locator(".record-drawer-actions");
  const [actionsBox, tabsBox] = await Promise.all([actions.boundingBox(), drawer.locator(".workspace-page-tabs").boundingBox()]);
  expect(actionsBox!.y + actionsBox!.height).toBeCloseTo(844, 0);
  expect(actionsBox!.width).toBeCloseTo(390, 0);
  // The tabs no longer share their row, so none of them sits under an action.
  expect(tabsBox!.y + tabsBox!.height).toBeLessThanOrEqual(actionsBox!.y);

  await more.tap();
  const sheet = page.locator('[data-slot="dropdown-menu-content"]');
  await expect(sheet).toBeVisible();
  // The slide-in may start a frame after the open (WebKit), so wait for the
  // resting position rather than for the animations present right now.
  await expect.poll(async () => {
    const box = await sheet.boundingBox();
    return box ? Math.round(box.y + box.height) : null;
  }).toBe(844);
  const sheetBox = await sheet.boundingBox();
  expect(sheetBox!.x).toBeCloseTo(0, 0);
  expect(sheetBox!.width).toBeCloseTo(390, 0);
  const itemBox = await sheet.getByRole("menuitem").first().boundingBox();
  expect(itemBox!.height).toBeGreaterThanOrEqual(44);
  await context.close();
});

async function resourceLabels(page: Page) {
  const enabled = process.env.NEXT_PUBLIC_RELAY_CHANNELS_ENABLED;
  const channels = enabled === undefined
    ? await page.locator('.sidenav-panel a[href="/channels"]').count() > 0
    : enabled === "1";
  return ["Computers", "Skills", "Connections", ...(channels ? ["Channels"] : [])];
}

for (const expanded of [false, true]) {
  test(`the desktop rail groups Skills with Resources (${expanded ? "expanded" : "collapsed"})`, async ({ browser }, testInfo) => {
    const page = await openPage(browser, "/home", false, { "relay-web.sidenavExpanded": String(expanded) });
    const rail = page.locator(".sidenav-panel");
    const workforce = rail.getByRole("group", { name: "Workforce", exact: true });
    await expect(workforce.getByRole("link")).toHaveCount(2);
    expect(await workforce.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("data-nav"))))
      .toEqual(["agents", "workflows"]);
    const resources = rail.getByRole("group", { name: "Resources", exact: true });
    await expect(resources.getByRole("link")).toHaveText(await resourceLabels(page));
    const skills = resources.getByRole("link", { name: "Skills", exact: true });
    await expect(skills).toBeVisible();
    await expect(skills).toHaveAttribute("href", "/skills");
    await skills.click();
    await expect(page).toHaveURL(/\/skills$/);
    await expect(page.locator("#skills-panel")).toBeVisible();
    await expect(skills).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: testInfo.outputPath("resources-skills.png") });
    await page.reload();
    await expect(resources.getByRole("link", { name: "Skills", exact: true })).toHaveAttribute("aria-current", "page");
    await page.context().close();
  });
}

test("phone navigation respects reduced motion for tabs and icons", { tag: "@layout" }, async ({ browser }) => {
  const page = await openPage(browser, "/home", true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const tab = page.locator('.sidenav-panel .sidenav-btn[aria-current="page"]:visible');
  await expect(tab).toBeVisible();
  const icon = tab.locator(":scope > svg");
  await expect(icon).toBeVisible();
  for (const element of [tab, icon]) {
    const seconds = await element.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.animationDuration, style.animationDelay, style.transitionDuration, style.transitionDelay]
        .flatMap(value => value.split(",").map(time => parseFloat(time) / (time.endsWith("ms") ? 1000 : 1)));
    });
    expect(Math.max(...seconds)).toBeLessThanOrEqual(0.001);
  }
  await page.context().close();
});

test("the phone tab bar's More sheet sorts pages into the rail's sections", async ({ browser }, testInfo) => {
  /* One flat card used to mix pages, tools, and settings in no rail order.
     The sheet now reads search first, then the desktop rail's sections under
     their own headings, then Sign out alone (MobileMoreSheet.tsx). */
  const page = await openPage(browser, "/home", true);
  const tabs = page.locator(".sidenav-panel .sidenav-btn:visible");
  await expect(tabs).toHaveCount(5);
  expect(await tabs.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-nav"))))
    .toEqual(["home", "threads", "backlog", "projects", "more"]);
  for (const box of await tabs.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()))) {
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  // Every label reads whole at 390px — "Automations" used to end in an ellipsis.
  expect(await tabs.locator(".sidenav-label").evaluateAll((labels) => labels
    .filter((label) => label.scrollWidth > label.clientWidth).map((label) => label.textContent))).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("workspace-tabs.png") });
  await page.getByRole("button", { name: "More pages" }).tap();
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveCSS("opacity", "1");

  await expect(sheet.locator(".more-sheet-heading")).toHaveText(["Workspace", "Workforce", "Resources", "Manage"]);
  await expect(sheet.locator(".more-sheet-nav a")).toHaveText(["Automations", "Agents", "Workflows", ...await resourceLabels(page), "Settings"]);
  await expect(sheet.getByRole("region", { name: "Workforce", exact: true }).getByRole("link"))
    .toHaveText(["Agents", "Workflows"]);
  await expect(sheet.getByRole("region", { name: "Resources", exact: true }).getByRole("link"))
    .toHaveText(await resourceLabels(page));
  await expect(sheet.locator(".more-sheet-search")).toHaveText("Find pages and actions");
  await expect(sheet.locator("button, a").last()).toHaveText("Sign out");
  for (const row of await sheet.locator(".more-sheet-row").evaluateAll((rows) => rows.map((element) => ({
    height: (element as HTMLElement).offsetHeight,
    right: element.getBoundingClientRect().right,
  })))) {
    expect(row.height).toBeGreaterThanOrEqual(48);
    expect(row.right).toBeLessThanOrEqual(390);
  }
  await page.screenshot({ path: testInfo.outputPath("more-sheet.png") });
  await sheet.getByRole("link", { name: "Skills", exact: true }).tap();
  await expect(sheet).not.toBeVisible();
  await expect(page).toHaveURL(/\/skills$/);
  await expect(page.locator("#skills-panel")).toBeVisible();
  await page.getByRole("button", { name: "More pages" }).tap();
  await expect(sheet.getByRole("region", { name: "Resources", exact: true })
    .getByRole("link", { name: "Skills", exact: true })).toHaveAttribute("aria-current", "page");
  await sheet.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const close = sheet.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeInViewport({ ratio: 1 });
  await close.tap();
  await expect(sheet).toBeHidden();
  await page.context().close();
});

test("the phone command palette gives the results room and starts fresh when reopened", async ({ browser }) => {
  const page = await openPage(browser, "/home", true);
  await page.setViewportSize({ width: 320, height: 568 });
  const more = page.getByRole("button", { name: "More pages" });
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const input = palette.getByRole("combobox");
  const open = async () => {
    await more.tap();
    await page.getByRole("button", { name: "Find pages and actions" }).tap();
    await expect(input).toBeFocused();
  };
  await open();
  await expect(palette.locator(".command-empty")).toHaveCSS("padding-top", "0px");
  await expect(palette.getByRole("option", { name: "Home", exact: true })).toBeInViewport({ ratio: 1 });
  await input.fill("zz-not-a-command");
  await expect(palette.getByText("No matching commands")).toBeVisible();
  await palette.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(palette).toBeHidden();
  await open();
  await expect(input).toHaveValue("");
  await input.fill("keyboard");
  await palette.getByRole("option", { name: "Keyboard shortcuts", exact: true }).tap();
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  const closeShortcuts = shortcuts.getByRole("button", { name: "Close", exact: true });
  await expect(closeShortcuts).toBeInViewport({ ratio: 1 });
  await closeShortcuts.tap();
  await expect(shortcuts).toBeHidden();
  await open();
  await input.fill("settings");
  await expect(palette.getByRole("option")).toHaveCount(1);
  const settings = palette.getByRole("option", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await expect(settings.locator("kbd")).toBeHidden();
  await input.press("Enter");
  await expect(page).toHaveURL(/\/settings\/notifications$/);
  await page.context().close();
});

test("tapping the current tab again scrolls the screen back to its top", async ({ browser }) => {
  /* A native tab bar's second gesture (SideNav, lib/tabReselect.ts). At the
     tab's root the URL cannot change, so the tap scrolls instead. The pane is
     injected so the test owns a scroller of known height on any fixture. */
  const page = await openPage(browser, "/home", true);
  const homeTab = page.locator('.sidenav-panel [data-nav="home"]');
  await expect(homeTab).toBeVisible();
  await page.evaluate(() => {
    const pane = document.createElement("div");
    pane.id = "reselect-pane";
    pane.style.cssText = "position:fixed;inset:60px 0 auto 0;height:200px;overflow:auto";
    pane.innerHTML = '<div style="height:2000px"></div>';
    document.querySelector(".messenger-shell")!.append(pane);
    pane.scrollTop = 600;
  });
  const pane = page.locator("#reselect-pane");
  expect(await pane.evaluate((element) => element.scrollTop)).toBe(600);

  await homeTab.tap();

  await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBe(0);
  expect(new URL(page.url()).pathname).toBe("/home");
  await page.context().close();
});

test("a drawer on a touch phone is dismissed by pulling its header down", async ({ browser }) => {
  /* A full-screen drawer is a sheet on a phone, and the native way out of a
     sheet is to pull it down (Drawer.tsx, useSheetDrag). A short pull springs
     back; a long one closes it. */
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const intake = {
    id: "intake", computerId: "node:layout", title: "Audit webhook retry backoff", status: "backlog", description: "", priority: "normal",
    isRoutine: false, linkedSessionIds: [], ownerUserId: "review-user", createdAt: stamp, updatedAt: stamp, events: [], activity: [],
  };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { sessions: [], agents: [], teams: [], nodes: [computer], projects: [], tasks: [intake], sandboxes: [], skills: [], files: [], entries: [] };
    if (path.endsWith("/auth/me")) body = { authenticated: true, user: USER };
    if (path.endsWith("/tasks/intake")) body = intake;
    if (path.endsWith("/artifacts")) body = { artifacts: [] };
    if (path.endsWith("/events")) body = { events: [] };
    if (path.endsWith("/runs")) body = { runs: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/tasks/intake");
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("region", { name: "Task timeline" })).toContainText("Nothing has run yet.");
  const waitForDrawer = () => drawer.evaluate(element => Promise.all(
    element.getAnimations().map(animation => animation.finished),
  ));
  await waitForDrawer();
  const head = await drawer.locator(".adm-drawer-head").boundingBox();
  const x = head!.x + head!.width / 3;
  const y = head!.y + head!.height / 2;

  const pull = async (distance: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let step = 1; step <= 5; step += 1) await page.mouse.move(x, y + (distance * step) / 5);
    await page.mouse.up();
  };

  await pull(40);
  await expect(drawer).toBeVisible();
  await expect(drawer).not.toHaveAttribute("data-dragging", "true");
  // Let the spring-back settle, so the next press lands on the header.
  await waitForDrawer();

  await pull(200);
  await expect(drawer).toBeHidden();
  await context.close();
});

/* The Project Bot line carries the lead's name and, for the owner, Discuss,
   its topic menu, and Change — three touch-height controls. On one row a 360px
   phone left the name 30px and a 320px phone none, with Change past the edge,
   so below 480px the controls take their own row and the topics open as the
   phone's action sheet. */
const leadAgent = {
  id: "ada", displayName: "Ada Lovelace-Byron the Analytical", executorKind: "codex", defaultRole: "implementer",
  supervisorUserId: "review-user", enabled: true, availability: "ready", version: 1, skills: [], placements: [],
  createdAt: stamp, updatedAt: stamp,
};
const leadProject = {
  id: "launch", name: "Autumn launch", ownerUserId: "review-user", computerId: "computer", enabled: true,
  members: [{ agentId: "ada", role: "planner", projectManager: true, enabled: true }],
  botAgentId: "ada", managerAgentId: "ada", managerThreadId: null, leadAgentId: "ada", version: 1,
  workspaceLayout: "project", workspaceSubpath: "projects/launch", createdAt: stamp, updatedAt: stamp,
};

test("desktop Project workflows scroll inside a stationary app shell", async ({ browser }) => {
  const workflows = Array.from({ length: 10 }, (_, index) => ({
    id: `workflow-${index}`, name: `Release workflow ${index + 1}`, projectId: leadProject.id,
    ownerUserId: USER.id, enabled: true,
    workflowSteps: [{ id: "build", name: "Build", agentId: leadAgent.id, requiresApproval: false }],
    createdAt: stamp, updatedAt: stamp,
  }));
  const page = await openPage(browser, "/projects/launch?tab=members", false, undefined, undefined, {
    agent: leadAgent, agents: [leadAgent], project: leadProject, projects: [leadProject], workflows,
  });
  try {
    const panel = page.locator(".project-members");
    const lastWorkflow = panel.getByRole("heading", { name: "Release workflow 10" });
    await expect(lastWorkflow).toBeVisible();
    const nav = page.locator(".sidenav-panel");
    const navBefore = await nav.boundingBox();
    await panel.hover();
    await page.mouse.wheel(0, 3000);
    await expect(lastWorkflow).toBeInViewport();
    await expect.poll(() => panel.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await page.mouse.wheel(0, 1000);
    expect(await nav.boundingBox()).toEqual(navBefore);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(page.viewportSize()!.height);
  } finally {
    await page.context().close();
  }
});

for (const width of [320, 390]) {
  test(`the Project Bot line keeps the name and its discuss controls inside a ${width}px phone`, async ({ browser }) => {
    const page = await openPage(browser, "/projects/launch", true, undefined, undefined, { agent: leadAgent, agents: [leadAgent], projects: [leadProject], tasks: [], sessions: [] });
    await page.setViewportSize({ width, height: 844 });
    const actions = page.locator(".project-workspace-page > .page-header > .page-header-actions");
    await expect(actions).toHaveCSS("display", "none");
    const line = page.getByRole("group", { name: "Project Bot", exact: true });
    await expect(line.getByRole("button", { name: "Discuss", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    const metrics = await line.evaluate((element) => {
      const box = (target: Element) => {
        const r = target.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const role = element.querySelector<HTMLElement>(".project-manager-line-role")!;
      return {
        line: box(element),
        text: box(element.querySelector(".project-manager-line-text")!),
        name: box(element.querySelector(".project-manager-line-name")!),
        role: box(role),
        roleClipped: role.scrollWidth > role.clientWidth + 1,
        buttons: [...element.querySelectorAll("button")].map(box),
      };
    });
    // The name keeps the row; the role line is read in full.
    expect(metrics.text.width).toBeGreaterThan(width / 2);
    expect(metrics.roleClipped, "role line is truncated").toBe(false);
    // The role sits right under the name; the 44px link floor once opened a
    // whole line between them.
    expect(metrics.role.top - metrics.name.bottom, "gap between name and role").toBeLessThanOrEqual(4);
    expect(metrics.name.height).toBeGreaterThanOrEqual(24);
    expect(metrics.buttons).toHaveLength(3);
    for (const button of metrics.buttons) {
      expect(button.left).toBeGreaterThanOrEqual(metrics.line.left - 1);
      expect(button.right).toBeLessThanOrEqual(metrics.line.right + 1);
      expect(button.top, "controls share the name's row").toBeGreaterThanOrEqual(metrics.text.bottom - 1);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeGreaterThanOrEqual(44);
    }
    // The topics rise from the bottom edge, full width, with touch-height rows.
    await line.getByRole("button", { name: "Start with a topic", exact: true }).click();
    const items = page.getByRole("menuitem");
    await expect(items).toHaveCount(4);
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
    // WebKit can register the opening animation after getAnimations() was
    // sampled. Wait for the actual sheet position before measuring its rows.
    await expect.poll(async () => {
      const box = await page.locator('[data-slot="dropdown-menu-content"]').boundingBox();
      return box ? Math.round(box.y + box.height) : null;
    }).toBe(844);
    const sheet = await page.locator('[data-slot="dropdown-menu-content"]').boundingBox();
    expect(Math.round(sheet!.width)).toBe(width);
    expect(Math.round(sheet!.y + sheet!.height)).toBe(844);
    for (const item of await items.all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-lead-${width}.png` });
    await page.context().close();
  });
}

for (const touch of [false, true]) {
  for (const start of ["/home", "/projects/nav-project", "/computers/node%3Alayout/tasks"]) {
    test(`workspace menu opens global Tasks and Automations from ${start} (${touch ? "touch" : "pointer"})`, async ({ browser }) => {
      const project = { id: "nav-project", name: "Navigation project", ownerUserId: USER.id,
        computerId: "node:layout", enabled: true, members: [], leadAgentId: null, version: 1,
        workspaceLayout: "project", workspaceSubpath: "projects/nav-project", createdAt: stamp, updatedAt: stamp };
      const page = await openPage(browser, start, touch, undefined, undefined, { projects: [project] });
      const tasksTab = page.locator('.sidenav-panel [data-nav="backlog"]');
      const automationsTab = page.locator('.sidenav-panel [data-nav="routine"]');
      await expect(tasksTab).toHaveAttribute("href", "/tasks");
      await expect(automationsTab).toHaveAttribute("href", "/automations");
      // Phone project details hide the global bar until returning to the directory.
      if (touch && start.startsWith("/projects/")) {
        await page.getByRole("button", { name: "Projects", exact: true }).click();
      }
      await tasksTab.click();
      await expect(page).toHaveURL(/\/tasks$/);
      await expect(tasksTab).toHaveAttribute("aria-current", "page");
      await expect(page.locator(".tasks-workspace")).toBeVisible();
      await expect(page.getByRole("link", { name: task.title, exact: true })).toBeVisible();
      await page.reload();
      await expect(page.locator(".tasks-workspace")).toBeVisible();
      await expect(page).toHaveURL(/\/tasks$/);
      if (touch) {
        await page.getByRole("button", { name: "More pages" }).click();
        await page.getByRole("dialog", { name: "More" }).getByRole("link", { name: "Automations", exact: true }).click();
      } else {
        await automationsTab.click();
      }
      await expect(page).toHaveURL(/\/automations$/);
      await expect(automationsTab).toHaveAttribute("aria-current", "page");
      await expect(page.locator(".routine-page")).toBeVisible();
      await page.reload();
      await expect(page.locator(".routine-page")).toBeVisible();
      await expect(page).toHaveURL(/\/automations$/);
      await page.goBack();
      await expect(page).toHaveURL(/\/tasks$/);
      await expect(page.locator(".tasks-workspace")).toBeVisible();
      const threadsTab = page.locator('.sidenav-panel [data-nav="threads"]');
      await expect(threadsTab).toHaveAttribute("href", "/threads");
      await threadsTab.click();
      await expect(page).toHaveURL(/\/threads$/);
      await expect(threadsTab).toHaveAttribute("aria-current", "page");
      await page.reload();
      await expect(page).toHaveURL(/\/threads$/);
      await expect(page.locator(".thread-panel")).toBeVisible();
      await page.context().close();
    });
  }
}


for (const [path, scope] of [["/tasks", "tasks"], ["/automations", "automations"], ["/settings/appearance", "settings"], ["/admin/organization", "admin"]] as const) {
  test(`section rail ${scope} drags, remembers across routes and resets cleanly`, async ({ browser }) => {
    const page = await openPage(browser, path, false, undefined, undefined, { user: { ...USER, role: "admin" }, adminUnavailable: true });
    try {
      const handle = page.locator(".section-rail-resize");
      await expect(handle).toBeVisible();
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(320);
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 20, box.y + 100, { steps: 4 });
      await page.mouse.up();
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(340);
      expect(await page.evaluate(() => localStorage.getItem("relay-web.sectionRailWidth"))).toBe("340");
      await page.reload();
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(340);
      await handle.focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(356);
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
      // Capped at min(480, round(0.28 * 1440)) = 403 at 1440px viewport.
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(Math.round(0.28 * 1440));
      for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowLeft");
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(240);
      await page.keyboard.press("Home");
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(320);
      await page.keyboard.press("ArrowRight");
      await page.goto(scope === "settings" ? "/tasks" : "/settings/appearance");
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(336);
      await page.goto(path);
      await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(336);
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${scope}-desktop.png` });
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect(handle).toBeHidden();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(handle).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    } finally { await page.context().close(); }
  });
}

test("section rail ignores invalid storage and keeps working when saving is blocked", async ({ browser }) => {
  const page = await openPage(browser, "/settings/appearance", false, { "relay-web.sectionRailWidth": "not-a-width" });
  try {
    await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(320);
    await page.evaluate(() => {
      Storage.prototype.setItem = () => { throw new DOMException("Blocked", "SecurityError"); };
    });
    await page.locator(".section-rail-resize").focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(336);
    await page.reload();
    await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(320);
  } finally { await page.context().close(); }
});


test("section rail starts from its rendered edge after narrowing and cancels cleanly", async ({ browser }) => {
  const page = await openPage(browser, "/settings/appearance", false);
  try {
    await page.evaluate(() => {
      localStorage.setItem("relay-web.sectionRailWidth", "360");
      localStorage.setItem("relay-web.sidenavExpanded", "true");
      localStorage.setItem("relay-web.sidenavWidth", "320");
    });
    await page.setViewportSize({ width: 1120, height: 900 });
    await page.reload();
    const handle = page.locator(".section-rail-resize");
    await expect(handle).toBeVisible();
    const before = await renderedWidth(page, ".sec-rail");
    expect(before).toBeLessThan(360);
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 6, box.y + 100, { steps: 2 });
    await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(before - 6);
    await handle.dispatchEvent("pointercancel");
    await page.mouse.up();
    await expect(page.locator("#settings-panel")).not.toHaveAttribute("data-section-resizing", "true");
    expect(await page.evaluate(() => localStorage.getItem("relay-web.sectionRailWidth"))).toBe("360");
    await page.reload();
    await expect.poll(() => renderedWidth(page, ".sec-rail")).toBe(before);
  } finally { await page.context().close(); }
});

test("main sidebar drag survives reload", async ({ browser }) => {
  const page = await openPage(browser, "/settings/appearance", false);
  try {
    const handle = page.locator(".sidenav-resize");
    await expect(handle).toBeVisible();
    const before = await renderedWidth(page, ".sidenav-panel");
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 16, box.y + 100, { steps: 2 });
    await page.mouse.up();
    await expect.poll(() => renderedWidth(page, ".sidenav-panel")).toBe(before + 16);
    await page.reload();
    await expect.poll(() => renderedWidth(page, ".sidenav-panel")).toBe(before + 16);
  } finally { await page.context().close(); }
});

test("empty directories give one invitation without asking for a selection", async ({ browser }) => {
  for (const path of ["/agents", "/workflows", "/projects"]) {
    const page = await openPage(browser, path, false, undefined, undefined, { sessions: [] });
    await expect(page.locator(".relay-empty:visible"), path).toHaveCount(1);
    const empty = await page.locator(".relay-empty:visible").boundingBox();
    const nav = await page.locator(".sidenav-panel").boundingBox();
    const center = (page.viewportSize()!.width + nav!.x + nav!.width) / 2;
    expect(Math.abs(empty!.x + empty!.width / 2 - center), path).toBeLessThan(12);
    await expect(page.locator(".agents-detail, .teams-detail, .project-directory-empty").locator(".relay-empty"), path).toHaveCount(0);
    await page.context().close();
  }
});

test("Skills card search keeps the icon beside the field on a phone", async ({ browser }) => {
  const page = await openPage(browser, "/skills", true, undefined, undefined, { skills: [collectionSkill] });
  const search = page.locator(".skills-cards-search");
  await expect(search).toBeVisible();
  const offset = await search.evaluate((row) => {
    const icon = row.querySelector("svg")!.getBoundingClientRect();
    const input = row.querySelector("input")!.getBoundingClientRect();
    return Math.abs(icon.top + icon.height / 2 - input.top - input.height / 2);
  });
  expect(offset).toBeLessThan(1);
  await page.context().close();
});

async function blockedGroupDraft(browser: Browser, width: number, height: number, visibleHeight: number) {
  const agents = ["Gauss", "Frigg", "Ada"].map((displayName, index) => ({
    ...collectionAgent, displayName, id: displayName.toLowerCase(),
    executorKind: ["opencode", "grok", "antigravity"][index], computerId: "node:layout",
    placements: [{ id: displayName, daemonNodeId: "layout", computerId: "node:layout", desiredState: "active", status: "ready" }],
  }));
  const page = await openPage(browser, "/threads/new", true, undefined, undefined, {
    user: { ...USER, language: "zh-CN" }, agents,
    nodes: [{ ...computer, agents: { opencode: "ready", grok: "ready", antigravity: "ready" },
      capabilities: ["automation-report", "extended-discussion"] }],
  });
  await page.setViewportSize({ width, height });
  const requests: unknown[] = [];
  await page.route("**/agent-runs", async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: session });
  });
  const input = page.locator(".composer-textarea");
  const send = page.locator(".send-button");
  await input.fill("@Gauss @Frigg 你们看多 Agent 还是单一 Agent 架构");
  await page.evaluate(height => {
    Object.defineProperty(visualViewport, "height", { value: height });
    visualViewport!.dispatchEvent(new Event("resize"));
  }, visibleHeight);
  const notice = page.locator(".composer-mention-notice");
  await expect(notice).toContainText("Frigg 暂不支持多人对话");
  await expect(send).toBeDisabled();
  await expect.poll(() => send.evaluate((el, limit) => {
    const box = el.getBoundingClientRect();
    return box.right <= innerWidth && box.bottom <= limit && box.left >= 0;
  }, visibleHeight)).toBe(true);
  expect(await overhang(page, ".composer-mention-notice")).toBeLessThanOrEqual(0);
  expect(await page.locator(".composer-input-wrap").evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  })).toBe(true);
  expect(requests).toHaveLength(0);
  return { page, input, notice, send, requests };
}

test("group chat notice fits above the phone keyboard and editing restores send", async ({ browser }) => {
  const { page, input, notice, send, requests } = await blockedGroupDraft(browser, 390, 844, 370);
  await input.fill("@Gauss @Ada 你们怎么看？");
  await expect(notice).toHaveCount(0);
  await send.tap();
  await expect.poll(() => requests).toMatchObject([{
    mode: "ask", assignments: [{ agentId: "gauss" }, { agentId: "ada" }],
  }]);
  await page.context().close();
});

test("removing an unsupported mention restores single-agent send above the phone keyboard", async ({ browser }) => {
  const { page, input, notice, send, requests } = await blockedGroupDraft(browser, 440, 956, 546);
  const draft = (await input.inputValue()).replace("@Frigg ", "");
  await input.fill(draft);
  await expect(notice).toHaveCount(0);
  await expect(send).toBeEnabled();
  await expect.poll(() => send.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.bottom <= visualViewport!.height && document.elementFromPoint(
      box.left + box.width / 2, box.top + box.height / 2,
    )?.closest("button") === el;
  })).toBe(true);
  await send.tap();
  await expect.poll(() => requests).toMatchObject([{ taskGoal: draft, assignments: [{ agentId: "gauss" }] }]);
  await page.context().close();
});

for (const theme of ["light", "dark"]) {
  for (const language of ["en", "zh-CN"]) {
    for (const grouping of ["none", "status", "project"]) {
      test(`Tasks sheet and trailing date stay inside their columns in ${theme} ${language} grouped by ${grouping}`, async ({ browser }) => {
        const page = await openPage(browser, `/tasks?group=${grouping}`, false, undefined, undefined, {
          user: { ...USER, theme, language },
          tasks: [{ ...task, number: 12, dueDate: "2026-12-25" }],
        }, tab => tab.clock.setFixedTime(new Date("2026-12-27T12:00:00Z")));
        const table = page.locator(".issues-table");
        await expect(table).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(table.locator(".task-col-due .inline-field")).toHaveText(language === "zh-CN" ? "2026年12月25日" : "Dec 25, 2026");
        for (const width of [1200, 901, 900, 821, 781, 780, 769, 768, 641, 640]) {
          await table.locator("..").evaluate((element, width) => {
            (element as HTMLElement).style.width = `${width}px`;
          }, width);
          const metrics = await table.evaluate((element) => {
            const container = element.parentElement!;
            const bounds = container.getBoundingClientRect();
            const row = element.querySelector(".backlog-row")!;
            const cells = [...row.children] as HTMLElement[];
            const heads = [...element.querySelectorAll("thead th")] as HTMLElement[];
            const visible = (el: HTMLElement) => el.getBoundingClientRect().width > 0;
            const date = row.querySelector<HTMLElement>(".task-col-due .inline-field")!;
            return {
              width: bounds.width,
              overhang: Math.max(element.getBoundingClientRect().right - bounds.right, container.scrollWidth - container.clientWidth),
              dateOverflow: Math.max(date.scrollWidth - date.clientWidth, date.parentElement!.getBoundingClientRect().left - date.getBoundingClientRect().left),
              projectVisible: !!row.querySelector<HTMLElement>(".issue-col-project")?.offsetWidth,
              priorityVisible: !!row.querySelector<HTMLElement>(".task-col-priority")?.offsetWidth,
              alignment: cells.filter(visible).map(cell => {
                const head = heads[cells.indexOf(cell)].getBoundingClientRect();
                const body = cell.getBoundingClientRect();
                return Math.max(Math.abs(head.left - body.left), Math.abs(head.right - body.right));
              }),
              titleWidth: row.querySelector(".task-col-title")!.getBoundingClientRect().width,
              dueVisible: visible(date),
              background: getComputedStyle(element.closest(".backlog-page")!).backgroundColor,
              headerBackground: getComputedStyle(heads[0]).backgroundColor,
            };
          });
          expect(metrics.width).toBe(width);
          expect(metrics.dateOverflow).toBeLessThanOrEqual(1);
          expect(metrics.priorityVisible).toBe(width > 900);
          expect(metrics.projectVisible).toBe(grouping !== "project" && width > 900);
          expect(metrics.overhang, `table overhang at ${width}`).toBeLessThanOrEqual(1);
          expect(Math.max(...metrics.alignment), `header alignment at ${width}`).toBeLessThanOrEqual(1);
          expect(metrics.titleWidth, `title squeezed at ${width}`).toBeGreaterThan(100);
          expect(metrics.background).toBe(metrics.headerBackground);
          expect(metrics.dueVisible).toBe(width > 768);
          if (metrics.dueVisible) {
            const date = table.locator(".task-col-due .inline-field").first();
            await date.focus();
            expect(await date.evaluate(el => {
              const style = getComputedStyle(el);
              return el.getBoundingClientRect().right + parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)
                - el.closest('[data-slot="table-container"]')!.getBoundingClientRect().right;
            }), `date focus ring clipped at ${width}`).toBeLessThanOrEqual(0);
            await expect(date.locator(".due-overdue-mark")).toBeVisible();
            if (width === 769) {
              await date.press("Enter");
              const calendar = page.locator('[data-slot="popover-content"]');
              await expect(calendar).toBeVisible();
              await expect(calendar).toHaveAttribute("data-align", "end");
              await page.keyboard.press("Escape");
              await expect(calendar).toBeHidden();
            }
          }
        }
        for (const width of [820, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await table.locator("..").evaluate(element => {
            (element as HTMLElement).style.removeProperty("width");
          });
          await expect(table.locator("thead")).toBeHidden();
          const row = table.locator(".backlog-row").first();
          await expect(row.locator(".task-col-priority")).toBeVisible();
          await expect(row.locator(".task-col-assignee")).toBeVisible();
          expect(await row.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            return Math.max(
              element.scrollWidth - element.clientWidth,
              element.scrollHeight - element.clientHeight,
              ...[...element.children].filter(cell => (cell as HTMLElement).offsetWidth).map(cell => {
                const box = cell.getBoundingClientRect();
                return Math.max(bounds.left - box.left, box.right - bounds.right, box.bottom - bounds.bottom);
              }),
            );
          }), `phone card overflow at ${width}`).toBeLessThanOrEqual(1);
        }
        await page.context().close();
      });
    }
  }
}

test("account avatar survives a reload, retries a failed save and restores initials", async ({ browser }) => {
  const user = { ...USER, avatarPreset: null as string | null };
  const page = await openPage(browser, "/settings/account", true, undefined, undefined, { user });
  let fail = true;
  await page.route("**/auth/preferences", async (route) => {
    if (fail) {
      fail = false;
      return route.fulfill({ status: 400, json: { detail: "Invalid avatar preset." } });
    }
    user.avatarPreset = route.request().postDataJSON().avatarPreset || null;
    return route.fulfill({ json: { user } });
  });
  const choose = page.getByRole("button", { name: "Choose avatar" });
  const save = page.getByRole("button", { name: "Save avatar" });
  const tiles = page.locator(".account-settings .preset-avatar-option");
  await choose.click();
  await expect(tiles).toHaveCount(48);
  await tiles.nth(2).click();
  await save.click();
  await expect(page.locator(".account-settings [role=alert]")).toBeVisible();
  await expect(page.locator(".account-identity .user-avatar")).toBeVisible();
  await save.click();
  const portrait = "/avatars/agents/lorelei-03.svg";
  await expect(page.locator(".account-identity img")).toHaveAttribute("src", portrait);
  await page.goto("/threads/review-thread");
  await expect(page.locator(".msg-user-rail img").first()).toHaveAttribute("src", portrait);
  await page.goto("/settings/account");
  await choose.click();
  await page.getByRole("button", { name: "Restore default", exact: true }).click();
  await save.click();
  await expect(page.locator(".account-identity .user-avatar")).toBeVisible();
  await page.reload();
  await expect(page.locator(".account-identity .user-avatar")).toBeVisible();
  await page.context().close();
});

test("display role saves, appears above phone bubbles and clears without changing the avatar", async ({ browser }) => {
  const user = { ...USER, avatarPreset: "/avatars/agents/lorelei-03.svg", displayRole: "" };
  const page = await openPage(browser, "/settings/account", true, undefined, undefined, { user });
  let fail = true;
  await page.route("**/auth/profile", async (route) => {
    const input = route.request().postDataJSON();
    expect(input).toEqual({ displayName: USER.username, displayRole: fail || !user.displayRole ? "Product lead" : "" });
    if (fail) {
      fail = false;
      return route.fulfill({ status: 400, json: { detail: "Unable to save" } });
    }
    user.displayRole = input.displayRole;
    return route.fulfill({ json: { user } });
  });
  const role = page.getByLabel("Role (optional)", { exact: true });
  const save = page.getByRole("button", { name: "Save profile", exact: true });
  await role.fill(" Product lead ");
  await save.click();
  await expect(page.locator(".account-group [role=alert]")).toBeVisible();
  await expect(role).toHaveValue(" Product lead ");
  await save.click();
  await expect(role).toHaveValue("Product lead");
  await page.goto("/threads/review-thread");
  const turn = page.locator(".msg-user").first();
  const caption = turn.locator(".msg-user-role");
  await expect(caption).toHaveText("Product lead");
  const box = (await caption.boundingBox())!;
  const bubble = (await turn.locator(".turn-body").boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(bubble.y);
  expect(box.x + box.width).toBeLessThan((await turn.locator(".msg-user-rail img").boundingBox())!.x);
  await page.goto("/settings/account");
  await expect(role).toHaveValue("Product lead");
  await role.fill("");
  await save.click();
  await expect(save).toBeDisabled();
  await expect(page.locator(".account-group [role=status]").first()).toBeVisible();
  await page.goto("/threads/review-thread");
  await expect(turn.locator(".msg-user-rail img")).toHaveAttribute("src", user.avatarPreset);
  await expect(caption).toHaveCount(0);
  await page.context().close();
});

for (const touch of [false, true]) {
  test(`personal Computer load fits side by side on ${touch ? "phone" : "desktop"}`, async ({ browser }) => {
    const node = { ...computer, displayName: "Desk", nodeLocation: "user-device", clientVersion: "0.1.73" };
    const page = await openPage(browser, "/computers", touch, undefined, undefined, {
      nodes: [node, { ...node, id: "away", online: false, stale: true, displayName: "Away" }],
    }, async page => {
      await page.route("**/computer-loads", route => route.fulfill({ json: {
        loads: { layout: { cpuPercent: 91, memoryPressure: true, usedBytes: 17 * 2 ** 30, totalBytes: 32 * 2 ** 30, ageMs: 0 } },
      } }));
    });
    const metrics = page.locator(".computer-load-metrics");
    await expect(metrics).toContainText("91%");
    await expect(metrics).toContainText("53%");
    await expect(metrics).toContainText("17 / 32 GB");
    await expect(metrics.getByRole("meter", { name: "Memory" }).locator(".computer-load-fill")).toHaveAttribute("data-tone", "warn");
    await expect(page.locator('[data-online="false"] .computer-load')).toContainText("temporarily unavailable");
    expect(await metrics.evaluate(element => {
      const [cpu, memory] = Array.from(element.children, child => child.getBoundingClientRect());
      return cpu.top === memory.top && cpu.right <= memory.left && element.scrollWidth <= element.clientWidth;
    })).toBe(true);
    await page.context().close();
  });
}

test("admin retention confirms removal and persists zero on a narrow screen", async ({ browser }) => {
  let days = 7;
  const page = await openPage(browser, "/admin/organization", true, undefined, undefined, {
    user: { ...USER, role: "admin", language: "zh-CN" },
  }, async page => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.route("**/api/v1/admin/settings", async route => {
      if (route.request().method() === "PUT") {
        days = route.request().postDataJSON().outputRetentionDays;
      }
      await route.fulfill({ json: {
        settings: { ...invitationSettings, outputRetentionDays: days }, capabilities: { userEdits: true },
      } });
    });
  });
  try {
    const input = page.getByRole("textbox", { name: "保留天数", exact: true });
    const card = page.locator("form").filter({ has: input });
    await expect(input).toHaveValue("7", { timeout: 30_000 });
    const decrease = card.getByRole("button", { name: "减少" });
    await decrease.click();
    await expect(input).toHaveValue("6");
    await card.getByText("保存", { exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await dialog.getByText("取消", { exact: true }).click();
    expect(days).toBe(7);
    await expect(dialog).toBeHidden();
    for (let i = 0; i < 6; i++) await decrease.click();
    await expect(input).toHaveValue("0");
    await card.getByText("保存", { exact: true }).click();
    await expect(card.getByText("已保存")).toBeVisible();
    await page.reload();
    await expect(input).toHaveValue("0", { timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await page.context().close();
  }
});

test("task usage expands within the Activity panel on desktop and phone", async ({ browser }) => {
  const finished = { ...task, status: "done", linkedSessionIds: [], events: [], activity: [] };
  const run = {
    taskId: task.id, status: "done", startedAt: stamp, endedAt: stamp, artifactCount: 0,
    usage: {
      runCount: 3, reportedRuns: 3, costUsd: 0.18, costFromProvider: true,
      tokens: { input: 8200, output: 3100, cacheWrite: 1100, cacheRead: 42600, cache: 43700, total: 55000 },
    },
  };
  for (const touch of [false, true]) {
    const page = await openPage(browser, "/tasks/task-1", touch, undefined, undefined,
      { tasks: [finished], runs: [run], events: [], artifacts: [] },
      async page => {
        await page.route(url => url.pathname.includes("/api/") && url.pathname.endsWith("/tasks/task-1"), route => route.fulfill({ json: finished }));
      });
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const usage = page.locator(".task-usage");
    const summary = usage.locator("summary");
    await expect(summary).toContainText("12.4K fresh tokens");
    await expect(summary).toContainText("$0.18 reported cost");
    await expect(usage.locator("dl")).toBeHidden();
    if (touch) await summary.tap();
    else await summary.press("Enter");
    await expect(usage.locator("dl")).toBeVisible();
    await expect(usage.locator("dd")).toHaveText(["8,200", "3,100", "1,100", "42,600"]);
    await expect(usage).toContainText("55,000 total tokens · 3 runs");
    expect(await usage.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.context().close();
  }
});

test("task prerequisites keep section divider and stack Add prerequisite below None on desktop and phone", async ({ browser }, testInfo) => {
  const prereqTask = {
    ...task,
    id: "prereq-task",
    number: 527,
    projectId: refreshProject.id,
    description: "Add chat vs task mode tabs on the new thread landing page.",
    prerequisiteTaskIds: [],
    waitingOn: [],
    unblocks: [],
    linkedSessionIds: [],
    events: [],
    activity: [],
  };
  const upstreamTask = {
    ...task,
    id: "upstream-task",
    number: 524,
    projectId: refreshProject.id,
    title: "Fix input focus border",
    status: "done",
    linkedSessionIds: [],
    events: [],
    activity: [],
  };
  for (const { touch, theme } of [
    { touch: false, theme: "dark" as const },
    { touch: true, theme: "light" as const },
  ]) {
    const page = await openPage(
      browser,
      "/tasks/prereq-task",
      touch,
      undefined,
      undefined,
      {
        user: { ...USER, theme },
        projects: [refreshProject],
        tasks: [prereqTask, upstreamTask],
        runs: [],
        events: [],
        artifacts: [],
      },
      async page => {
        await page.route(url => url.pathname.includes("/api/") && url.pathname.endsWith("/tasks/prereq-task"), route => route.fulfill({ json: prereqTask }));
      },
    );
    const panel = page.locator("#task-record-panel");
    await panel.getByRole("tab", { name: "Definition", exact: true }).click();
    const doc = panel.locator(".record-definition-doc");
    const section = panel.locator(".record-definition-facts");
    await expect(section).toBeVisible();
    const spacing = await section.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        borderTop: parseFloat(style.borderTopWidth),
        marginTop: parseFloat(style.marginTop),
        paddingTop: parseFloat(style.paddingTop),
        fits: el.scrollWidth <= el.clientWidth,
      };
    });
    expect(spacing.borderTop).toBeGreaterThan(0);
    expect(spacing.marginTop).toBeGreaterThanOrEqual(20);
    expect(spacing.paddingTop).toBeGreaterThanOrEqual(16);
    expect(spacing.fits).toBe(true);

    await expect(doc).toBeVisible();
    await expect.poll(() => panel.evaluate(el => {
      const intro = el.querySelector(".record-definition-doc")!.getBoundingClientRect();
      const facts = el.querySelector(".record-definition-facts")!.getBoundingClientRect();
      return facts.top - intro.bottom;
    })).toBeGreaterThanOrEqual(16);

    const empty = section.locator(".record-empty").first();
    const add = section.getByRole("combobox", { name: "Add prerequisite" });
    await expect(add).toBeVisible();
    const emptyBox = await empty.boundingBox();
    const addBox = await add.boundingBox();
    expect(addBox!.y).toBeGreaterThanOrEqual(emptyBox!.y + emptyBox!.height + 8);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`task-prerequisites-${touch ? "phone-light" : "desktop-dark"}.png`) });
    await page.context().close();
  }
});

test("phone Skill detail keeps authorization beside its title and the slug in the body", async ({ browser }) => {
  const page = await openPage(browser, "/skills/layout-skill", true, skillsList, undefined, collectionFixtures);
  await page.setViewportSize({ width: 320, height: 568 });
  const bar = page.locator(".mobile-topbar");
  await expect(bar.getByRole("heading", { name: collectionSkill.displayName })).toBeVisible();
  await expect(page.locator(".skill-detail > .page-header")).toBeHidden();
  await expect(page.locator(".skill-detail-body > .skill-code")).toHaveText(collectionSkill.slug);
  const authorize = bar.getByRole("button", { name: "Authorize agents" });
  await authorize.tap();
  await expect(page.getByRole("dialog", { name: collectionSkill.displayName }).getByRole("checkbox", { name: "All current and future agents" })).toBeVisible();
  await page.context().close();
});

test("a long Computer name leaves the active phone tab visible in one row", async ({ browser }) => {
  const page = await openPage(browser, "/computers/node%3Alayout/tasks", true, undefined, undefined, {
    nodes: [{ ...computer, displayName: "Release engineering · 构建服务器" }],
  });
  const nav = page.locator(".computer-workspace-nav");
  await expect(nav.locator("[aria-current=page]")).toBeInViewport({ ratio: 1 });
  for (const width of [320, 375, 390, 820]) {
    await page.setViewportSize({ width, height: width === 820 ? 390 : 844 });
    await expect(nav.locator("[aria-current=page]")).toBeInViewport({ ratio: 1 });
    const box = await nav.boundingBox();
    expect(box!.height).toBeLessThanOrEqual(45);
    for (const link of await nav.getByRole("link").all()) {
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  }
  await page.context().close();
});

for (const touch of [false, true]) {
  test(`Project Bot task progress opens the task on ${touch ? "phone" : "desktop"}`, async ({ browser }, testInfo) => {
    const projectId = refreshProject.id;
    const events = [...session.events];
    events.splice(1, 0, { ...events[0], id: "refs", type: "agent.tasks_referenced",
      ...{ taskIds: ["one", "two", "one"] } });
    const thread = { ...session, projectId, events, eventCount: events.length };
    const page = await openPage(browser, "/threads/review-thread", touch, undefined, thread, {
      sessions: [thread], tasks: [], projects: [refreshProject], user: { ...USER, theme: touch ? "dark" : "light" },
    }, async page => {
      await page.route("**/tasks?view=progress*", route => route.fulfill({ json: { tasks: [
        { id: "two", number: 2, title: "Check mobile layout", updatedAt: stamp, status: "done" },
        { id: "one", number: 1, title: "Verify login redirects", updatedAt: stamp, status: "running",
          detail: "Checking Safari on iPhone" },
      ] } }));
    });
    try {
      const panel = page.locator(".bot-task-progress");
      const links = panel.getByRole("link");
      await expect(links).toHaveCount(2);
      await expect(links.first()).toContainText("Checking Safari");
      await expect(links.first()).toHaveAttribute("href", "/tasks/one");
      await expect(panel.locator("summary")).toContainText("1 of 2 done");
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await panel.screenshot({ path: testInfo.outputPath("bot-progress.png") });
      await panel.locator("summary").click();
      await expect(links).toHaveCount(0);
      await panel.locator("summary").click();
      await links.first().click();
      await expect(page).toHaveURL(/\/tasks\/one/);
    } finally {
      await page.context().close();
    }
  });
}

test("a single Project Bot task refreshes in place on a narrow phone", async ({ browser }, testInfo) => {
  const thread = {
    ...session, projectId: refreshProject.id, eventCount: 4,
    events: [session.events[0], { ...session.events[0], id: "launch", type: "agent.tasks_referenced", taskIds: ["one"] },
      ...session.events.slice(1)],
  };
  let finished = false;
  const page = await openPage(browser, "/threads/review-thread", true, undefined, thread, {
    sessions: [thread], tasks: [], projects: [refreshProject], user: { ...USER, language: "zh-CN" },
  }, async page => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.route("**/tasks?view=progress*", route => route.fulfill({ json: { tasks: [{
      id: "one", number: 128, title: "修复移动端登录回跳", updatedAt: stamp, status: finished ? "done" : "running",
      detail: finished ? "已通过回归测试" : "正在验证 Safari 回跳流程",
    }] } }));
  });
  try {
    const panel = page.locator(".bot-task-progress");
    await expect(panel.getByRole("link")).toContainText("正在验证 Safari 回跳流程");
    await expect(panel.locator("summary")).toHaveCount(0);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath("bot-single.png") });
    finished = true;
    await expect(panel.getByRole("link")).toContainText("已通过回归测试", { timeout: 16_000 });
    await expect(panel.locator(".bot-task-status")).toHaveAttribute("data-status", "done");
  } finally {
    await page.context().close();
  }
});

for (const touch of [false, true]) {
  const agents = ["backend_engineer", "reviewer"].map((role, index) => ({
    id: "auto-" + index, displayName: index ? "Grace" : "Ada", defaultRole: role,
    executorKind: "claude", enabled: true, availability: "ready", supervisorUserId: USER.id,
    placements: [{ computerId: "node:layout", desiredState: "active" }],
  }));

  test(`AI acceptance in the task drawer on ${touch ? "phone" : "desktop"}`, async ({ browser }, testInfo) => {
    test.skip(!touch && Boolean(testInfo.project.name));
    const page = await openPage(browser, "/computers/node%3Alayout/tasks", touch, undefined, undefined, {
      user: { ...USER, onboarding: { introSeenAt: stamp, dismissedAt: stamp } }, agents,
      nodes: [{ ...computer, capabilities: ["workflow-results", "round-result"] }],
    });
    try {
      await page.getByRole("button", { name: "New task", exact: true }).first().click();
      const drawer = page.getByRole("dialog", { name: "New task", exact: true });
      await drawer.getByRole("textbox", { name: "Goal", exact: true }).fill("Refactor API");
      await drawer.locator(".task-assignment-field [data-slot=select-trigger]").click();
      await page.getByRole("option", { name: /Ada/ }).click();
      await drawer.locator(".task-drawer-more summary").click();
      await drawer.getByRole("radio", { name: "AI review", exact: true }).click();
      const create = drawer.getByRole("button", { name: "Create task", exact: true });
      await expect(create).toBeDisabled();
      await drawer.getByLabel("Review Agent", { exact: true }).click();
      await expect(page.getByRole("option", { name: /Ada/ })).toHaveCount(0);
      await page.getByRole("option", { name: "Grace" }).click();
      await drawer.getByPlaceholder("Use the Task description").fill("Verify response codes");
      await expect(create).toBeEnabled();
      expect(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const request = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/tasks"));
      await create.click();
      expect((await request).postDataJSON()).toMatchObject({
        assignedAgentId: "auto-0", acceptancePolicy: "ai",
        aiAcceptance: { agentId: "auto-1", criteria: "Verify response codes", maxReworks: 3 },
      });
    } finally {
      await page.context().close();
    }
  });

  test(`New task drawer submits the Auto plan on ${touch ? "phone" : "desktop"}`, async ({ browser }, testInfo) => {
    test.skip(!touch && Boolean(testInfo.project.name));
    const page = await openPage(browser, "/computers/node%3Alayout/tasks", touch, undefined, undefined, {
      user: { ...USER, onboarding: { introSeenAt: stamp, dismissedAt: stamp } }, agents,
      nodes: [{ ...computer, sandboxMode: "boxlite", capabilities: ["parallel-workflow"] }],
    });
    try {
      await page.getByRole("button", { name: "New task", exact: true }).first().click();
      const drawer = page.getByRole("dialog", { name: "New task", exact: true });
      await drawer.getByRole("textbox", { name: "Goal", exact: true }).fill("Refactor API and review");
      const picker = drawer.locator(".task-assignment-field [data-slot=select-trigger]");
      await expect(picker).not.toContainText("Auto");
      await picker.click();
      await page.getByRole("option", { name: /Auto/ }).click();
      await expect(picker).toContainText("Auto");
      const summary = drawer.locator(".quick-task-summary");
      await expect(summary).toContainText("Ada → Grace (Read-only review)");
      await summary.click();
      const sheet = page.getByRole("dialog", { name: "Execution plan" });
      await sheet.getByRole("checkbox").check();
      await sheet.getByRole("button", { name: "Apply to this task" }).click();
      await expect(sheet).toBeHidden();
      const request = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/tasks"));
      await drawer.getByRole("button", { name: "Create task", exact: true }).click();
      expect((await request).postDataJSON()).toMatchObject({
        computerId: "node:layout", assignedAgentId: null,
        temporaryWorkflowSteps: [{ agentId: "auto-0" }, { agentId: "auto-1", executionMode: "review", requiresApproval: true }],
      });
    } finally {
      await page.context().close();
    }
  });

  test(`Explicit review needs confirmation on an unsupported ${touch ? "phone" : "desktop"} setup`, async ({ browser }, testInfo) => {
    test.skip(!touch && Boolean(testInfo.project.name));
    const page = await openPage(browser, "/threads/new", touch, undefined, undefined, {
      user: { ...USER, onboarding: { introSeenAt: stamp, dismissedAt: stamp } },
      agents,
      nodes: [{ ...computer, sandboxMode: "none" }],
    });
    try {
      if (touch) await page.setViewportSize({ width: 320, height: 640 });
      await page.getByRole("tab", { name: "Task", exact: true }).click();
      const title = page.locator(".quick-task-title");
      await title.fill("Update API and review");
      const skip = page.getByRole("checkbox", { name: "Skip review for this task" });
      const start = page.locator(".quick-task-start-btn");
      await expect(start).toBeDisabled();
      await expect(skip).toBeInViewport();
      await skip.check();
      await expect(start).toBeEnabled();
      await title.fill("Refactor API and review");
      await expect(skip).not.toBeChecked();
      await expect(start).toBeDisabled();
    } finally {
      await page.context().close();
    }
  });

  test(`Auto proposes a temporary workflow in a compact ${touch ? "phone" : "desktop"} summary`, async ({ browser }, testInfo) => {
    test.skip(!touch && Boolean(testInfo.project.name));
    const page = await openPage(browser, "/threads/new", touch, undefined, undefined, {
      user: { ...USER, onboarding: { introSeenAt: stamp, dismissedAt: stamp } }, agents,
      nodes: [{ ...computer, sandboxMode: "boxlite", capabilities: ["parallel-workflow"] }],
    });
    await page.getByRole("tab", { name: "Task", exact: true }).click();
    const title = page.locator(".quick-task-title");
    await title.fill("Write documentation");
    await expect(page.locator(".quick-task-start-btn")).toHaveCount(0);
    await expect(page.locator(".quick-task-notice")).toContainText("Choose manually");
    await title.fill("Fix API permission checks, skip review");
    await expect(page.locator(".quick-task-summary")).not.toContainText("Grace");
    await page.locator(".quick-task-title").fill("Fix API permission checks");
    const summary = page.locator(".quick-task-summary");
    const sheet = page.getByRole("dialog", { name: "Execution plan" });
    await expect(summary).toContainText("Ada → Grace (Read-only review)");
    await expect(page.locator(".quick-task-plan")).toHaveCount(0);
    await summary.click();
    if (!touch) {
      const box = await sheet.boundingBox();
      expect(Math.abs(box!.y + box!.height / 2 - page.viewportSize()!.height / 2)).toBeLessThan(2);
    }
    await sheet.getByRole("button", { name: "Add step" }).click();
    await expect(sheet.getByRole("button", { name: "Apply to this task" })).toBeDisabled();
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(summary).toContainText("Ada → Grace");
    await summary.click();
    await expect(sheet.getByRole("textbox")).toHaveCount(2);
    await sheet.getByRole("checkbox").check();
    await sheet.getByRole("button", { name: "Apply to this task" }).click();
    await expect(sheet).toBeHidden();
    await expect(page.locator(".quick-task-input")).toContainText("approve");
    await expect(page.getByRole("button", { name: "Create only" })).toBeVisible();
    await expect(page.locator(".quick-task-start-btn")).toBeEnabled();
    await summary.click();
    await sheet.getByRole("combobox", { name: "Assign to" }).click();
    await page.locator('[role="option"]').filter({ hasText: "Ada" }).click();
    await expect(summary).toHaveCount(0);
    await page.locator(".quick-task-picker .quick-task-assign-trigger").click();
    await page.getByRole("option").filter({ hasText: "Auto" }).click();
    await expect(summary).toContainText("Grace");
    if (touch) await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.locator(".quick-task-start-btn")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Create only" })).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "More options" }).click();
    await expect(page.getByRole("radio", { name: "High" })).toBeVisible();
    expect(await summary.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.context().close();
  });
}

for (const touch of [false, true]) test(`thread subagents without files on ${touch ? "phone" : "desktop"}`, async ({ browser }) => {
  const [start, output, end] = session.events;
  const child = {
    id: "child", type: "agent.collaboration", sessionId: session.id, timestamp: stamp, runId: "run-1", agent: "claude",
    sequence: 1, collaboration: {
      id: "call", tool: "spawnAgent", status: "completed", senderThreadId: "root", receiverThreadIds: ["tool"],
      prompt: "Check login", model: "sonnet", reasoningEffort: null,
      agentsStates: { tool: { status: "completed", message: "检查结果".repeat(80) } },
    },
  };
  const thread = { ...session, events: [start, output, child, end], eventCount: 4 };
  const page = await openPage(browser, "/threads/review-thread?space=1", touch, undefined, thread, { sessions: [thread] });
  try {
    const section = page.locator(".thread-subagents");
    await section.getByRole("button").click();
    await section.getByText("Check login").click();
    await expect(section.getByText("sonnet")).toBeVisible();
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await section.getByRole("button").click();
    await expect(section.getByText("Check login")).toBeHidden();
  } finally {
    await page.context().close();
  }
});

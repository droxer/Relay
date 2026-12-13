import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  browserUrlForAppState,
  canonicalBrowserUrl,
  deviceApprovalCode,
  hrefForRoute,
  hrefForAdminSection,
  hrefForSettingsSection,
  isLandingPath,
  parseAppPath,
  pathForAppState,
  APP_HOME_PATH,
  pathKeepsThreadSpaceParams,
  validatedReturnTo,
} from "../src/lib/appRoute.js";

describe("app pathname routes", () => {
  it("parses every canonical collection and detail path", () => {
    assert.deepEqual(parseAppPath("/threads"), { route: "main", mobileView: "threads", sessionId: null });
    assert.deepEqual(parseAppPath("/threads/new"), { route: "main", mobileView: "chat", sessionId: null, composingNew: true });
    assert.deepEqual(parseAppPath("/threads/ses%2F123"), { route: "main", mobileView: "chat", sessionId: "ses/123" });
    assert.deepEqual(parseAppPath("/projects"), { route: "projects", mobileView: "threads", sessionId: null });
    assert.deepEqual(parseAppPath("/projects/prj%2F123"), { route: "projects", mobileView: "chat", sessionId: null, projectId: "prj/123" });
    assert.deepEqual(parseAppPath("/projects/prj%2F123/new"), { route: "projects", mobileView: "chat", sessionId: null, projectId: "prj/123", composingNew: true });
    assert.deepEqual(parseAppPath("/projects/prj%2F123/threads/ses%2F123"), { route: "projects", mobileView: "chat", sessionId: "ses/123", projectId: "prj/123" });
    assert.deepEqual(parseAppPath("/agents/agent%201"), { route: "agents", mobileView: "chat", sessionId: null, agentId: "agent 1" });
    assert.deepEqual(parseAppPath("/workflows/wf%201"), { route: "workflows", mobileView: "chat", sessionId: null, workflowId: "wf 1" });
    assert.deepEqual(parseAppPath("/teams/team%201"), { route: "workflows", mobileView: "chat", sessionId: null, workflowId: "team 1" });

    const routes = {
      "/home": "home",
      "/backlog": "backlog",
      "/routines": "routine",
      "/automations": "routine",
      "/agents": "agents",
      "/workflows": "workflows",
      "/teams": "workflows",
      "/admin": "admin",
      "/computers": "computers",
      "/skills": "skills",
      "/settings": "settings",
    } as const;
    for (const [path, route] of Object.entries(routes)) {
      assert.equal(parseAppPath(path).route, route);
    }
  });

  it("treats the disabled channels page as not found", () => {
    assert.deepEqual(parseAppPath("/channels"), { route: "main", mobileView: "chat", sessionId: null, notFound: true });
  });

  it("parses a settings section", () => {
    assert.deepEqual(parseAppPath("/settings"), {
      route: "settings", mobileView: "chat", sessionId: null, settingsSection: "notifications",
    });
    assert.deepEqual(parseAppPath("/settings/notifications"), {
      route: "settings", mobileView: "chat", sessionId: null, settingsSection: "notifications",
    });
    assert.deepEqual(parseAppPath("/settings/appearance"), {
      route: "settings", mobileView: "chat", sessionId: null, settingsSection: "appearance",
    });
    assert.deepEqual(parseAppPath("/settings/tags"), {
      route: "settings", mobileView: "chat", sessionId: null, settingsSection: "tags",
    });
    assert.equal(hrefForSettingsSection("tags"), "/settings/tags");
    // An unknown section is a bad link, not the default section.
    assert.equal(parseAppPath("/settings/nope").notFound, true);
  });

  it("parses a control-panel section", () => {
    // The control panel's sections are destinations, so each has an address:
    // a reload or a shared link opens the section it names, not Dashboard.
    assert.deepEqual(parseAppPath("/admin"), {
      route: "admin", mobileView: "chat", sessionId: null, adminSection: "dashboard",
    });
    assert.deepEqual(parseAppPath("/admin/users"), {
      route: "admin", mobileView: "chat", sessionId: null, adminSection: "users",
    });
    // Bookmarks from before the user rename still open the Users section.
    assert.deepEqual(parseAppPath("/admin/employees"), {
      route: "admin", mobileView: "chat", sessionId: null, adminSection: "users",
    });
    assert.deepEqual(parseAppPath("/admin/computers"), {
      route: "admin", mobileView: "chat", sessionId: null, adminSection: "computers",
    });
    assert.deepEqual(parseAppPath("/admin/organization"), {
      route: "admin", mobileView: "chat", sessionId: null, adminSection: "organization",
    });
    // An unknown section is a bad link, not the default section — same rule
    // the settings sections follow.
    assert.equal(parseAppPath("/admin/nope").notFound, true);
  });

  it("keeps an admin view saved before the user rename", () => {
    assert.equal(
      canonicalBrowserUrl("/admin/employees", "?employeePage=3&employeeSort=-employee&nodeSort=employee"),
      "/admin/users?userSort=-user&nodeSort=user&userPage=3",
    );
  });

  it("writes only the canonical control-panel path", () => {
    assert.equal(hrefForRoute("admin"), "/admin/dashboard");
    assert.equal(hrefForAdminSection("computers"), "/admin/computers");
    assert.equal(
      pathForAppState({ route: "admin", mobileView: "chat", sessionId: null, adminSection: "organization" }),
      "/admin/organization",
    );
  });

  it("keeps the admin tables' params now that the section is a path segment", () => {
    // The section segment made /admin look like an entity path, which would
    // have dropped every sort, page, and filter the two tables write.
    assert.equal(
      canonicalBrowserUrl("/admin/users", "?userSort=-running&userPage=2"),
      "/admin/users?userSort=-running&userPage=2",
    );
    assert.equal(
      canonicalBrowserUrl("/admin/computers", "?nodeSort=node&nodeLanes=ready%3A2"),
      "/admin/computers?nodeSort=node&nodeLanes=ready%3A2",
    );
    // A param the path does not own still goes.
    assert.equal(canonicalBrowserUrl("/admin/users", "?sort=-due"), "/admin/users");
  });

  it("parses Computers and Skills as Infra routes, and keeps the paths they came from", () => {
    assert.deepEqual(parseAppPath("/computers"), { route: "computers", mobileView: "chat", sessionId: null });
    assert.deepEqual(parseAppPath("/skills"), { route: "skills", mobileView: "chat", sessionId: null });
    // /computer came first, then both were settings sections; old links resolve.
    assert.deepEqual(parseAppPath("/computer"), { route: "computers", mobileView: "chat", sessionId: null });
    assert.deepEqual(parseAppPath("/settings/computers"), { route: "computers", mobileView: "chat", sessionId: null });
    assert.deepEqual(parseAppPath("/settings/skills"), { route: "skills", mobileView: "chat", sessionId: null });
    // ...and the address bar canonicalizes on arrival.
    assert.equal(canonicalBrowserUrl("/settings/computers"), "/computers");
    assert.equal(canonicalBrowserUrl("/settings/skills"), "/skills");
    assert.equal(canonicalBrowserUrl("/computer"), "/computers");
    assert.equal(hrefForRoute("computers"), "/computers");
    assert.equal(hrefForRoute("skills"), "/skills");
  });

  it("gives a skill record its own address, like every other rail record", () => {
    assert.deepEqual(parseAppPath("/skills/skill_billing"), { route: "skills", mobileView: "chat", sessionId: null, skillId: "skill_billing" });
    assert.equal(pathForAppState({ route: "skills", mobileView: "chat", sessionId: null, skillId: "skill/1" }), "/skills/skill%2F1");
    assert.equal(canonicalBrowserUrl("/skills/skill_billing"), "/skills/skill_billing");
  });

  it("writes only the canonical settings path", () => {
    assert.equal(hrefForRoute("settings"), "/settings/notifications");
    assert.equal(hrefForSettingsSection("appearance"), "/settings/appearance");
    assert.equal(
      pathForAppState({ route: "settings", mobileView: "chat", sessionId: null, settingsSection: "language" }),
      "/settings/language",
    );
  });

  it("formats clean paths with encoded entity ids", () => {
    assert.equal(pathForAppState({ route: "main", mobileView: "chat", sessionId: "ses/123" }), "/threads/ses%2F123");
    assert.equal(pathForAppState({ route: "main", mobileView: "chat", sessionId: null, composingNew: true }), "/threads/new");
    assert.equal(pathForAppState({ route: "projects", mobileView: "threads", sessionId: null, projectId: "prj/123" }), "/projects/prj%2F123");
    assert.equal(pathForAppState({ route: "projects", mobileView: "chat", sessionId: null, projectId: "prj/123", composingNew: true }), "/projects/prj%2F123/new");
    assert.equal(pathForAppState({ route: "projects", mobileView: "chat", sessionId: "ses/123", projectId: "prj/123" }), "/projects/prj%2F123/threads/ses%2F123");
    assert.equal(pathForAppState({ route: "agents", mobileView: "chat", sessionId: null, agentId: "agent 1" }), "/agents/agent%201");
    assert.equal(pathForAppState({ route: "workflows", mobileView: "chat", sessionId: null, workflowId: "wf 1" }), "/workflows/wf%201");
    assert.equal(hrefForRoute("main", "ses_123"), "/threads/ses_123");
    assert.equal(hrefForRoute("projects"), "/projects");
    assert.equal(hrefForRoute("backlog"), "/tasks");
    assert.equal(hrefForRoute("routine"), "/automations");
    assert.equal(hrefForRoute("settings"), "/settings/notifications");
  });

  it("marks unknown paths as not found instead of opening chat", () => {
    assert.equal(parseAppPath("/missing").notFound, true);
    assert.equal(parseAppPath("/threads/a/b").notFound, true);
  });

  it("accepts only recognized same-origin authentication return paths", () => {
    assert.equal(validatedReturnTo("/threads/ses_1?tab=activity"), "/threads/ses_1");
    assert.equal(validatedReturnTo("https://evil.example/threads"), "/home");
    assert.equal(validatedReturnTo("//evil.example/threads"), "/home");
    assert.equal(validatedReturnTo("/missing"), "/home");
    assert.equal(validatedReturnTo("/login"), "/home");
  });

  it("lands a signed-in visitor on Home", () => {
    assert.equal(APP_HOME_PATH, "/home");
    assert.equal(parseAppPath("/").route, "home");
    assert.equal(hrefForRoute("home"), "/home");
    assert.equal(validatedReturnTo("/home"), "/home");
  });

  it("keeps only query parameters owned by the route and selected tab", () => {
    assert.equal(
      canonicalBrowserUrl("/agents", "?q=ops&availability=ready&tab=workspace"),
      "/agents?q=ops&availability=ready",
    );
    assert.equal(
      canonicalBrowserUrl("/agents/agent-1", "?q=ops&tab=workspace&scope=shared&path=src&item=file%3Aa.ts"),
      "/agents/agent-1",
    );
    assert.equal(
      canonicalBrowserUrl("/agents/agent-1", "?tab=profile&scope=shared&path=src&item=file%3Aa.ts"),
      "/agents/agent-1",
    );
    assert.equal(
      canonicalBrowserUrl("/workflows/wf-1", "?tab=profile&artifact=art-1&dialog=create"),
      "/workflows/wf-1?dialog=create",
    );
    assert.equal(
      canonicalBrowserUrl("/teams/team-1", "?tab=workspace&scope=shared&path=src&item=file%3Aa.ts"),
      "/workflows/team-1",
    );
    assert.equal(
      canonicalBrowserUrl("/projects/project-1", "?tab=workspace&scope=shared&path=src&item=file%3Aa.ts"),
      "/projects/project-1?tab=workspace&path=src&item=file%3Aa.ts",
    );
    // The workspace root rides as "/" — an empty value would be dropped and
    // read back as the default Artifacts tab.
    assert.equal(
      canonicalBrowserUrl("/projects/project-1", "?tab=workspace&path=%2F"),
      "/projects/project-1?tab=workspace&path=%2F",
    );
    assert.equal(
      canonicalBrowserUrl("/projects/project-1", "?tab=activities&path=stale&item=file%3Aa.ts"),
      "/projects/project-1",
    );
    assert.equal(canonicalBrowserUrl("/agents/agent-1", "?tab=artifacts&item=artifact%3Aold"), "/agents/agent-1");
    assert.equal(canonicalBrowserUrl("/agents/agent-1", "?tab=activities"), "/agents/agent-1?tab=activities");
    assert.equal(canonicalBrowserUrl("/teams/team-1", "?tab=artifacts&artifact=old"), "/workflows/team-1");
    assert.equal(canonicalBrowserUrl("/teams", "?dialog=create&tab=artifacts"), "/workflows?dialog=create");
    assert.equal(canonicalBrowserUrl("/backlog", "?bogus=stale"), "/backlog");
  });

  it("round-trips the thread space panel params on thread paths", () => {
    // ?space=1&artifact=<id> survive reload and sharing on an open thread.
    assert.equal(
      canonicalBrowserUrl("/threads/ses-1", "?space=1&artifact=art-9"),
      "/threads/ses-1?space=1&artifact=art-9",
    );
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?space=1"), "/threads/ses-1?space=1");
    // A selection without an open panel is meaningless; so is space=0.
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?artifact=art-9"), "/threads/ses-1");
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?space=0"), "/threads/ses-1");
    // Composing a new thread has no output, and the collection has no panel.
    assert.equal(canonicalBrowserUrl("/threads/new", "?space=1"), "/threads/new");
    assert.equal(
      canonicalBrowserUrl("/projects/prj-1/threads/ses-1", "?space=1&artifact=art-9"),
      "/projects/prj-1/threads/ses-1?space=1&artifact=art-9",
    );
    // The bare list path still shows a thread on desktop, so it owns the
    // panel params too — otherwise the toggle writes them and the canonical
    // URL drops them again, and the button does nothing.
    assert.equal(
      canonicalBrowserUrl("/threads", "?space=1&artifact=art-9"),
      "/threads?space=1&artifact=art-9",
    );
  });

  it("keeps the space panel's own tab on thread paths", () => {
    // Half-addressable state was the bug: ?space=1&artifact= survived reload
    // while the Project / This thread switcher did not, so a project
    // workspace view could not be linked at all.
    assert.equal(
      canonicalBrowserUrl("/threads/ses-1", "?space=1&spaceTab=project"),
      "/threads/ses-1?space=1&spaceTab=project",
    );
    // "thread" is the solo default and never advertises itself, and the tab
    // only means something while the panel is open.
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?space=1&spaceTab=thread"), "/threads/ses-1?space=1");
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?spaceTab=project"), "/threads/ses-1");
    assert.equal(canonicalBrowserUrl("/threads/ses-1", "?space=1&spaceTab=bogus"), "/threads/ses-1?space=1");
  });

  it("keeps the open task record on a project path", () => {
    // A project task opens as a drawer over the project, so the record is
    // addressable without leaving the project the reader came from.
    assert.equal(canonicalBrowserUrl("/projects/project-1", "?task=task-9"), "/projects/project-1?task=task-9");
    assert.equal(
      canonicalBrowserUrl("/projects/project-1", "?tab=tasks&task=task-9"),
      "/projects/project-1?task=task-9",
    );
    // The record lives on the tasks tab; no other tab can show it.
    // Dashboard is the default tab, so leaving the task behind leaves a bare path.
    assert.equal(canonicalBrowserUrl("/projects/project-1", "?tab=dashboard&task=task-9"), "/projects/project-1");
    assert.equal(canonicalBrowserUrl("/projects/project-1", "?tab=members&task=task-9"), "/projects/project-1?tab=members");
  });

  it("reports which paths keep the thread space params", () => {
    // A surface that writes ?space=1 on a path that does not own it gets the
    // param canonicalized straight back out, so the toggle does nothing at
    // all — so every path that can show the toggle has to keep them.
    assert.equal(pathKeepsThreadSpaceParams("/threads/ses-1"), true);
    assert.equal(pathKeepsThreadSpaceParams("/threads"), true);
    assert.equal(pathKeepsThreadSpaceParams("/threads/new"), false);
    assert.equal(pathKeepsThreadSpaceParams("/projects/prj-1/threads/ses-1"), true);
    assert.equal(pathKeepsThreadSpaceParams("/backlog"), false);
  });

  it("keeps the sort param on every path whose list has sortable column headers", () => {
    // Same trap as the space panel above: a table that writes ?sort on a path
    // that does not own it has the param canonicalized straight back out, so
    // clicking a column header does nothing at all.
    assert.equal(canonicalBrowserUrl("/backlog", "?sort=-due"), "/backlog?sort=-due");
    assert.equal(canonicalBrowserUrl("/routines", "?sort=title"), "/automations?sort=title");
    // The admin page keeps two tables on one path, so each owns its own key.
    assert.equal(
      canonicalBrowserUrl("/admin", "?userSort=-running&nodeSort=node"),
      "/admin?userSort=-running&nodeSort=node",
    );
  });

  it("keeps the page param on every path whose list pages", () => {
    // Same trap as ?sort and ?space: unowned params are canonicalized straight
    // back out, so the pager would advance its own highlight and show page 1.
    assert.equal(canonicalBrowserUrl("/backlog", "?page=3"), "/backlog?page=3");
    assert.equal(canonicalBrowserUrl("/routines", "?page=2"), "/automations?page=2");
    assert.equal(canonicalBrowserUrl("/computers", "?page=2"), "/computers?page=2");
    assert.equal(canonicalBrowserUrl("/settings/computers", "?page=2"), "/computers?page=2");
    assert.equal(
      canonicalBrowserUrl("/admin", "?userPage=2&nodePage=4"),
      "/admin?userPage=2&nodePage=4",
    );
  });

  it("redirects the retired /routines paths to /automations", () => {
    assert.equal(canonicalBrowserUrl("/routines"), "/automations");
    assert.equal(canonicalBrowserUrl("/routines", "?sort=title"), "/automations?sort=title");
    assert.equal(canonicalBrowserUrl("/routines/R-42", "?tab=definition"), "/automations/R-42?tab=definition");
    assert.equal(canonicalBrowserUrl("/routines/R-42/runs/T-9"), "/automations/R-42/runs/T-9");
    assert.deepEqual(parseAppPath("/routines/R-42"), parseAppPath("/automations/R-42"));
    assert.deepEqual(parseAppPath("/routines/R-42/runs/T-9"), parseAppPath("/automations/R-42/runs/T-9"));
    // Tasks keeps its own read-only alias and is not rewritten.
    assert.equal(canonicalBrowserUrl("/backlog"), "/backlog");
  });

  it("keeps sort and page together, since a reader sets both", () => {
    assert.equal(canonicalBrowserUrl("/backlog", "?sort=-due&page=2"), "/backlog?sort=-due&page=2");
  });

  it("drops a page param that is not a positive integer", () => {
    // parsePageParam would floor these to 1 anyway; dropping them keeps the
    // URL from advertising a page that is not being shown.
    assert.equal(canonicalBrowserUrl("/backlog", "?page=0"), "/backlog");
    assert.equal(canonicalBrowserUrl("/backlog", "?page=-2"), "/backlog");
    assert.equal(canonicalBrowserUrl("/backlog", "?page=nope"), "/backlog");
    assert.equal(canonicalBrowserUrl("/backlog", "?page=1.5"), "/backlog");
    // Page 1 is the default and carries no param.
    assert.equal(canonicalBrowserUrl("/backlog", "?page=1"), "/backlog");
  });

  it("keeps per-group pages on the two paths whose lists group", () => {
    // /backlog groups by task status (board lanes and list bands alike);
    // /routines groups by schedule health. Every other path drops the param.
    assert.equal(canonicalBrowserUrl("/backlog", "?lanes=running:2"), "/backlog?lanes=running%3A2");
    // /routines does NOT group: its section rail carries schedule health, so
    // the board is one flat collection on one cursor and a lane cursor is a
    // param no control on the page can honour.
    assert.equal(canonicalBrowserUrl("/routines", "?lanes=running:2"), "/automations");
    assert.equal(canonicalBrowserUrl("/threads", "?lanes=running:2"), "/threads");
  });

  it("drops a page param on a path with no paged list", () => {
    assert.equal(canonicalBrowserUrl("/threads", "?page=2"), "/threads");
    assert.equal(canonicalBrowserUrl("/backlog", "?nodePage=2"), "/backlog");
  });

  it("drops a sort param on a path with no sortable table", () => {
    assert.equal(canonicalBrowserUrl("/threads", "?sort=-due"), "/threads");
    assert.equal(canonicalBrowserUrl("/backlog", "?nodeSort=node"), "/backlog");
    assert.equal(canonicalBrowserUrl("/admin", "?sort=-due"), "/admin");
  });

  it("keeps the open space panel when a state change stays on the same thread", () => {
    const onThread = {
      route: "main" as const,
      mobileView: "chat" as const,
      sessionId: "ses-1",
      composingNew: false,
    };
    // Sending another turn in the thread re-syncs the same path — the panel
    // must survive it. This is the team-room case: the room accumulates
    // artifacts, and every follow-up message re-syncs the thread URL.
    assert.equal(
      browserUrlForAppState(onThread, "/threads/ses-1", "?space=1&artifact=art-9"),
      "/threads/ses-1?space=1&artifact=art-9",
    );
    // Switching to a different thread drops the previous thread's selection.
    assert.equal(
      browserUrlForAppState(onThread, "/threads/ses-2", "?space=1&artifact=art-9"),
      "/threads/ses-1",
    );
    // Staging a new thread has no artifacts to describe.
    assert.equal(
      browserUrlForAppState(
        { route: "main", mobileView: "chat", sessionId: null, composingNew: true },
        "/threads/ses-1",
        "?space=1",
      ),
      "/threads/new",
    );
    // Params the path does not own are still canonicalized away.
    assert.equal(
      browserUrlForAppState(onThread, "/threads/ses-1", "?artifact=art-9"),
      "/threads/ses-1",
    );
  });

  it("hands the routines record drawer every param the board owns", () => {
    const onBoard = { route: "routine" as const, mobileView: "chat" as const, sessionId: null };
    // Opening a record keeps the list's filters — the list is still showing
    // beneath the drawer.
    assert.equal(
      browserUrlForAppState({ ...onBoard, taskId: "R-42" }, "/routines", "?state=paused&q=digest"),
      "/automations/R-42?q=digest&state=paused",
    );
    // Closing it hands them back; the record's tab stays with the record.
    assert.equal(
      browserUrlForAppState(onBoard, "/routines/R-42", "?state=paused&tab=artifacts"),
      "/automations?state=paused",
    );
    // Routine to one of its runs carries both the tab and the filters.
    assert.equal(
      browserUrlForAppState({ ...onBoard, taskId: "R-42", runId: "T-2288" }, "/routines/R-42", "?state=paused&tab=artifacts"),
      "/automations/R-42/runs/T-2288?tab=artifacts&state=paused",
    );
    // Task records also retain their list filters.
    assert.equal(
      browserUrlForAppState({ route: "backlog", mobileView: "chat", sessionId: null, taskId: "T-1001" }, "/tasks", "?status=blocked"),
      "/tasks/T-1001?status=blocked",
    );
  });
});

describe("the Tasks address", () => {
  it("writes /tasks and still reads /backlog and /issues links from before the renames", () => {
    assert.deepEqual(parseAppPath("/tasks"), parseAppPath("/backlog"));
    assert.deepEqual(parseAppPath("/tasks"), parseAppPath("/issues"));
    assert.equal(parseAppPath("/tasks").route, "backlog");
    assert.equal(parseAppPath("/backlog/T-1001").taskId, "T-1001");
    assert.equal(parseAppPath("/issues/T-1001").taskId, "T-1001");
    assert.equal(pathForAppState(parseAppPath("/backlog/T-1001")), "/tasks/T-1001");
    assert.equal(pathForAppState(parseAppPath("/issues/T-1001")), "/tasks/T-1001");
  });

  it("rewrites an /issues address bar to /tasks on arrival, keeping its filters", () => {
    assert.equal(canonicalBrowserUrl("/issues/T-1001", "?status=blocked"), "/tasks/T-1001?status=blocked");
    assert.equal(canonicalBrowserUrl("/issues", "?queue=untriaged"), "/tasks?queue=untriaged");
  });

  it("keeps the queue, grouping, and new sort keys, and only valid values", () => {
    assert.equal(
      canonicalBrowserUrl("/tasks", "?queue=untriaged&group=assignee&sort=-updated&project=p1"),
      "/tasks?sort=-updated&project=p1&queue=untriaged&group=assignee",
    );
    assert.equal(canonicalBrowserUrl("/tasks", "?queue=bogus&group=bogus"), "/tasks");
  });

  it("leaves the queue and grouping off a project's Tasks tab", () => {
    const url = new URL(`http://relay.local/projects/p${canonicalBrowserUrl("/projects/p", "?tab=tasks&queue=blocked&group=status")}`);
    assert.equal(url.searchParams.get("queue"), null);
    assert.equal(url.searchParams.get("group"), null);
  });
});

it("preserves computer device approval through login redirects", () => {
  const code = "?connect=abcdefghijklmnopqrstuvwxyz123456";
  assert.equal(canonicalBrowserUrl("/computers", code), `/computers${code}`);
  assert.equal(canonicalBrowserUrl("/computer", code), `/computers${code}`);
});

it("opens device approval on /computers, where the backend's approval link points", () => {
  const code = "abcdefghijklmnopqrstuvwxyz123456";
  assert.equal(deviceApprovalCode("/computers", `?connect=${code}`), code);
  assert.equal(deviceApprovalCode("/computers/", `?connect=${code}`), code);
  // Links printed before the Computers page moved still approve.
  assert.equal(deviceApprovalCode("/computer", `?connect=${code}`), code);
  assert.equal(deviceApprovalCode("/settings/computers", `?connect=${code}`), code);
  assert.equal(deviceApprovalCode("/computers", ""), null);
  assert.equal(deviceApprovalCode("/computers", "?connect=short"), null);
  assert.equal(deviceApprovalCode("/agents", `?connect=${code}`), null);
});

it("preserves approval when a legacy computer path redirects to /computers", () => {
  const code = "?connect=abcdefghijklmnopqrstuvwxyz123456";
  assert.equal(browserUrlForAppState(parseAppPath("/computer"), "/computer", code), `/computers${code}`);
  assert.equal(browserUrlForAppState(parseAppPath("/settings/computers"), "/settings/computers", code), `/computers${code}`);
});

it("keeps the project tasks tab explicit and canonicalizes Dashboard as the default", () => {
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=dashboard"), "/projects/p");
  // The retired Agents tab id is unknown, so an old link lands on the Dashboard.
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=profile"), "/projects/p");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=tasks"), "/projects/p?tab=tasks");
  // The retired General tab canonicalizes to the default.
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=general"), "/projects/p");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=members"), "/projects/p?tab=members");
  // The retired Workflows tab folded into Collaboration (members).
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=workflows"), "/projects/p?tab=members");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=settings&status=review"), "/projects/p?tab=settings");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=settings&section=general"), "/projects/p?tab=settings");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=settings&section=integrations"), "/projects/p?tab=settings&section=integrations");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=settings&section=danger"), "/projects/p?tab=settings&section=danger");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=settings&section=unknown"), "/projects/p?tab=settings");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=dashboard&section=integrations"), "/projects/p");
  // The board's filters belong to the Issues tab, not the dashboard.
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=dashboard&status=review"), "/projects/p");
});

it("keeps search and drops legacy kind on the project Discussions tab", () => {
  assert.equal(
    canonicalBrowserUrl("/projects/p", "?tab=discussion&q=release+plan&kind=chats&task=unrelated"),
    "/projects/p?tab=discussions&q=release+plan",
  );
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=discussions&kind=tasks"), "/projects/p?tab=discussions");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=discussions&kind=all"), "/projects/p?tab=discussions");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=discussions&kind=unknown"), "/projects/p?tab=discussions");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=members&q=release&kind=chats"), "/projects/p?tab=members");
});

it("keeps the embedded board's filters, sort, and pages on the project tasks tab only", () => {
  const url = new URL(
    canonicalBrowserUrl("/projects/p", "?tab=tasks&q=ship&status=review&priority=high&sort=-due&lanes=backlog.2&project=other"),
    "http://relay.test",
  );
  assert.equal(url.searchParams.get("tab"), "tasks");
  assert.equal(url.searchParams.get("q"), "ship");
  assert.equal(url.searchParams.get("status"), "review");
  assert.equal(url.searchParams.get("priority"), "high");
  assert.equal(url.searchParams.get("sort"), "-due");
  assert.equal(url.searchParams.get("lanes"), "backlog.2");
  // The route is the project; a project chip cannot re-scope this board.
  assert.equal(url.searchParams.has("project"), false);
  // Another tab has no board, so the board's params do not follow it.
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=workspace&q=ship&status=review"), "/projects/p?tab=workspace");
});

it("preserves team, assignment, and upcoming task filters in list and record URLs", () => {
  for (const path of ["/backlog", "/backlog/task-1"]) {
    const url = new URL(canonicalBrowserUrl(path, "?team=team-a&assignment=unassigned&due=next_week"), "http://relay.test");
    assert.equal(url.searchParams.get("team"), "team-a");
    assert.equal(url.searchParams.get("assignment"), "unassigned");
    assert.equal(url.searchParams.get("due"), "next_week");
  }
  assert.equal(canonicalBrowserUrl("/backlog", "?assignment=invalid"), "/backlog");
});

it("keeps valid automation trigger filters only", () => {
  assert.equal(canonicalBrowserUrl("/automations", "?trigger=webhook"), "/automations?trigger=webhook");
  assert.equal(canonicalBrowserUrl("/automations", "?trigger=bogus"), "/automations");
});

describe("isLandingPath", () => {
  it("treats only the bare origin as the signed-out landing page", () => {
    assert.equal(isLandingPath("/"), true);
    assert.equal(isLandingPath(""), true);
  });

  it("keeps every app and public address off the landing page", () => {
    for (const path of ["/threads", "/login", "/waitlist", "/join", "/tasks/task_1", "//"]) {
      assert.equal(isLandingPath(path), false, path);
    }
  });
});

it("keeps project automation records, run tabs and list filters within the project", () => {
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=automations&automation=a&recordTab=definition&q=weekly"),
    "/projects/p?tab=automations&q=weekly&automation=a&recordTab=definition");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=automations&automation=a&run=r&recordTab=artifacts"),
    "/projects/p?tab=automations&automation=a&run=r&recordTab=artifacts");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=automations&run=r&recordTab=artifacts"), "/projects/p?tab=automations");
  assert.equal(canonicalBrowserUrl("/projects/p", "?tab=members&automation=a&run=r"), "/projects/p?tab=members");
});
it("GitHub connection returns survive only on connection and import surfaces", () => {
  for (const path of ["/tasks", "/projects/p?tab=tasks"]) {
    const original = new URL(path, "http://relay.test");
    original.searchParams.set("githubImport", "1");
    original.searchParams.set("githubConnection", "connected");
    const canonical = new URL(canonicalBrowserUrl(original.pathname, original.search), original.origin);
    assert.equal(canonical.searchParams.get("githubImport"), "1");
    assert.equal(canonical.searchParams.get("githubConnection"), "connected");
  }
  assert.equal(canonicalBrowserUrl("/settings/account", "?githubConnection=failed"), "/settings/account?githubConnection=failed");
  assert.equal(canonicalBrowserUrl("/agents", "?githubImport=1&githubConnection=connected"), "/agents");
  assert.equal(canonicalBrowserUrl("/tasks", "?githubConnection=untrusted"), "/tasks");
});

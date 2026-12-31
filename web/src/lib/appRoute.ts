import { shouldReloadOnNavigation } from "./buildFreshness.ts";
import { CHANNELS_ENABLED } from "./features.ts";
import { requestNavigation } from "./navigationGuard.ts";
import {
  DEFAULT_PROJECT_PAGE_TAB,
  DEFAULT_PROJECT_SETTINGS_TAB,
  parseProjectPageTab,
  PROJECT_PAGE_TAB_ALIASES,
  PROJECT_PAGE_TABS,
  PROJECT_SETTINGS_TABS,
} from "./projectPage.ts";
import { readConnectionResult } from "../domain-types/connections.ts";
import type { TaskListScope } from "../domain-types/tasks.ts";
import {
  DEFAULT_ADMIN_SECTION,
  DEFAULT_SETTINGS_SECTION,
  isAdminSection,
  isSettingsSection,
  type AdminSection,
  type AppRoute,
  type MobileView,
  type SettingsSection,
} from "./viewTypes.ts";

const WORK_PATHS: Record<Exclude<AppRoute, "main" | "projects">, string> = {
  home: "/home",
  backlog: "/tasks",
  routine: "/automations",
  agents: "/agents",
  workflows: "/workflows",
  computers: "/computers",
  connections: "/connections",
  skills: "/skills",
  settings: "/settings",
  channels: "/channels",
  admin: "/admin",
};

/* Where Resources and Skills lived before they became routes of their
   own: `/computer` first, then sections of personal settings. Old links,
   bookmarks, and anything that shipped with those hrefs still resolve, and
   `canonicalPathname` rewrites the address bar on arrival. */
const LEGACY_INFRA_PATHS: Readonly<Record<string, "computers" | "connections" | "skills">> = {
  "/computer": "computers",
  "/settings/computers": "computers",
  "/settings/skills": "skills",
  "/settings/connections": "connections",
};

// A device-setup link's `?connect=` code, as the backend mints it.
const DEVICE_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/* A disabled feature has no address: /channels reads as not found rather than
   opening a page whose API the backend has not mounted. */
const WORK_ROUTES = new Map(
  Object.entries(WORK_PATHS)
    .filter(([route]) => route !== "channels" || CHANNELS_ENABLED)
    .map(([route, path]) => [path, route as AppRoute]),
);

/* Both routes keep their old heads inside the app; only their addresses
   changed (/tasks, /automations). Folding the new head back keeps every
   `head === "backlog"` / `head === "routines"` branch below meaning one
   thing, and old links (/issues, /backlog) land on the same page. */
const PATH_HEAD_ALIASES: Record<string, string> = { tasks: "backlog", issues: "backlog", automations: "routines", teams: "workflows" };
WORK_ROUTES.set("/backlog", "backlog");
WORK_ROUTES.set("/issues", "backlog");
WORK_ROUTES.set("/routines", "routine");
WORK_ROUTES.set("/teams", "workflows");

export const APP_NAVIGATION_EVENT = "relay:navigation";

/** Where a signed-in person lands: Home, the "what needs me" dashboard. The
    bare origin, a finished sign-in, and any unusable return path all go here. */
export const APP_HOME_PATH = WORK_PATHS.home;

export type AppLocationState = {
  route: AppRoute;
  mobileView: MobileView;
  sessionId: string | null;
  projectId?: string | null;
  /** Stable Computer identity for standalone work. */
  computerId?: string | null;
  agentId?: string | null;
  /** The task or routine whose record is open — `/backlog/<id>`, `/automations/<id>`. */
  taskId?: string | null;
  /** Task whose files accompany an execution opened from a record. */
  fileTaskId?: string;
  /** The occurrence open as a run, under the routine named by `taskId`. */
  runId?: string | null;
  workflowId?: string | null;
  /** The skill whose record is open — `/skills/<id>`. */
  skillId?: string | null;
  settingsSection?: SettingsSection | null;
  adminSection?: AdminSection | null;
  composingNew?: boolean;
  login?: boolean;
  /** A signed-out page other than sign-in: request access, or redeem an invite. */
  publicPage?: PublicPage;
  notFound?: boolean;
};

/** Task summaries drive Home, work boards, and the open Thread's Task history. */
export function needsTaskCollection(location: AppLocationState, search?: URLSearchParams): boolean {
  if (location.notFound || location.login || location.publicPage) return false;
  if (location.route === "projects") {
    if (location.sessionId) return true;
    if (!location.projectId || location.composingNew) return false;
    if (search?.get("task")) return true;
    const tab = parseProjectPageTab(search?.get("tab") ?? null);
    return tab === "dashboard" || tab === "tasks" || tab === "automations";
  }
  return ["home", "backlog", "routine"].includes(location.route)
    || (location.route === "main" && Boolean(location.sessionId));
}

export function taskListScope(location: AppLocationState, search: URLSearchParams): TaskListScope | undefined {
  if (!needsTaskCollection(location, search) || location.sessionId) return undefined;
  if (location.route === "home") return "home";
  if (location.route === "backlog") return location.computerId ? "board" : "issues";
  if (location.route === "routine") return "automations";
  if (location.route !== "projects") return undefined;
  if (search.get("task")) return "board";
  const tab = parseProjectPageTab(search.get("tab"));
  if (tab === "automations") return "automations";
  if (tab === "dashboard") return "project-dashboard";
  if (tab === "tasks") return "board";
}

/** Signed-out destinations beside `/login`. A signed-in visitor has no use
    for any of them, so App sends them home. */
export type PublicPage = "waitlist" | "join" | "forgot-password" | "reset-password";

/** The address of each public page; next.config.ts's CLIENT_ROUTES must list
    every one or a hard load (an emailed invite link) is a 404. */
const PUBLIC_PAGE_PATHS: Record<string, PublicPage> = {
  "/waitlist": "waitlist",
  "/join": "join",
  "/forgot-password": "forgot-password",
  // An emailed reset link hard-loads this one.
  "/reset-password": "reset-password",
};

/** The bare origin. Signed out, it is the landing page that says what Relay
    is; signed in, it is the app's home. It is not a PublicPage because the
    same address means both — App decides by whether anyone is signed in. */
export function isLandingPath(pathname: string): boolean {
  return pathname === "/" || pathname === "";
}

function decodeSegment(segment: string | undefined): string | null {
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function pathSegments(pathname: string): string[] {
  const segments = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const head = segments[0] ? PATH_HEAD_ALIASES[segments[0]] : undefined;
  return head ? [head, ...segments.slice(1)] : segments;
}

export function parseAppPath(pathname: string): AppLocationState {
  const normalized = pathname === "/" ? APP_HOME_PATH : `/${pathSegments(pathname).join("/")}`;
  const [head, second, ...rest] = pathSegments(normalized);
  const base = { mobileView: "chat" as const, sessionId: null };
  if (head === "computers" && second) {
    const [section, ...tail] = rest;
    if (!["threads", "tasks", "automations"].includes(section ?? "threads")) return { route: "main", ...base, notFound: true };
    const nested = parseAppPath(`/${section ?? "threads"}${tail.length ? "/" + tail.join("/") : ""}`);
    return { ...nested, computerId: decodeSegment(second) };
  }

  if (normalized === "/login") return { route: "main", ...base, login: true };
  const publicPage = PUBLIC_PAGE_PATHS[normalized];
  if (publicPage) return { route: "main", ...base, publicPage };
  if (normalized === "/threads") return { route: "main", mobileView: "threads", sessionId: null };
  if (head === "threads" && second === "new" && rest.length === 0) {
    return { route: "main", ...base, composingNew: true };
  }
  if (head === "threads" && second && rest.length === 0) {
    return { route: "main", ...base, sessionId: decodeSegment(second) };
  }
  if (head === "projects" && !second && rest.length === 0) {
    return { route: "projects", mobileView: "threads", sessionId: null };
  }
  if (head === "projects" && second && rest.length === 0) {
    return { route: "projects", mobileView: "chat", sessionId: null, projectId: decodeSegment(second) };
  }
  if (head === "projects" && second && rest[0] === "new" && rest.length === 1) {
    return { route: "projects", ...base, projectId: decodeSegment(second), composingNew: true };
  }
  if (head === "projects" && second && rest[0] === "threads" && rest[1] && rest.length === 2) {
    return { route: "projects", ...base, projectId: decodeSegment(second), sessionId: decodeSegment(rest[1]) };
  }
  if (head === "backlog" && second && rest[0] === "threads" && rest[1] && rest.length === 2) {
    return { route: "backlog", ...base, taskId: decodeSegment(second), sessionId: decodeSegment(rest[1]) };
  }
  if (head === "backlog" && second && rest.length === 0) {
    return { route: "backlog", ...base, taskId: decodeSegment(second) };
  }
  if (head === "routines" && second && rest.length === 0) {
    return { route: "routine", ...base, taskId: decodeSegment(second) };
  }
  // A routine never runs itself, so one of its runs is addressed under it:
  // the segment names the promoted occurrence that carried the run.
  if (head === "routines" && second && rest[0] === "runs" && rest[1] && rest.length === 2) {
    return { route: "routine", ...base, taskId: decodeSegment(second), runId: decodeSegment(rest[1]) };
  }
  if (head === "agents" && second && rest.length === 0) {
    return { route: "agents", ...base, agentId: decodeSegment(second) };
  }
  if (head === "workflows" && second && rest.length === 0) {
    return { route: "workflows", ...base, workflowId: decodeSegment(second) };
  }
  if (head === "skills" && second && rest.length === 0) {
    return { route: "skills", ...base, skillId: decodeSegment(second) };
  }
  const legacyInfraRoute = LEGACY_INFRA_PATHS[normalized];
  if (legacyInfraRoute) return { route: legacyInfraRoute, ...base };
  if (head === "settings" && rest.length === 0) {
    if (!second) return { route: "settings", ...base, settingsSection: DEFAULT_SETTINGS_SECTION };
    if (isSettingsSection(second)) return { route: "settings", ...base, settingsSection: second };
    return { route: "main", ...base, notFound: true };
  }
  if (head === "admin" && rest.length === 0) {
    if (!second) return { route: "admin", ...base, adminSection: DEFAULT_ADMIN_SECTION };
    if (isAdminSection(second)) return { route: "admin", ...base, adminSection: second };
    // Bookmarks from before the user rename.
    if (second === "employees") return { route: "admin", ...base, adminSection: "users" };
    return { route: "main", ...base, notFound: true };
  }
  const workRoute = WORK_ROUTES.get(normalized);
  if (workRoute) return { route: workRoute, ...base };
  return { route: "main", ...base, notFound: true };
}

export function pathForAppState({
  route,
  mobileView,
  sessionId,
  projectId,
  computerId,
  agentId,
  taskId,
  runId,
  workflowId,
  skillId,
  composingNew,
  login,
  publicPage,
  notFound,
  settingsSection,
  adminSection,
}: AppLocationState): string {
  if (notFound && typeof window !== "undefined") return window.location.pathname;
  if (login) return "/login";
  if (publicPage) return `/${publicPage}`;
  if (computerId && ["main", "backlog", "routine"].includes(route)) {
    const nested = pathForAppState({ route, mobileView, sessionId, taskId, runId, composingNew });
    return `/computers/${encodeURIComponent(computerId)}${nested}`;
  }
  if (route === "agents" && agentId) return `/agents/${encodeURIComponent(agentId)}`;
  if (route === "backlog" && taskId) {
    const taskPath = `${WORK_PATHS.backlog}/${encodeURIComponent(taskId)}`;
    return sessionId ? `${taskPath}/threads/${encodeURIComponent(sessionId)}` : taskPath;
  }
  if (route === "routine" && taskId) {
    const routinePath = `${WORK_PATHS.routine}/${encodeURIComponent(taskId)}`;
    return runId ? `${routinePath}/runs/${encodeURIComponent(runId)}` : routinePath;
  }
  if (route === "workflows" && workflowId) return `/workflows/${encodeURIComponent(workflowId)}`;
  if (route === "skills" && skillId) return `${WORK_PATHS.skills}/${encodeURIComponent(skillId)}`;
  if (route === "settings") {
    const section = settingsSection ?? DEFAULT_SETTINGS_SECTION;
    return `/settings/${section}`;
  }
  if (route === "admin") {
    return `/admin/${adminSection ?? DEFAULT_ADMIN_SECTION}`;
  }
  if (route === "projects") {
    if (!projectId) return "/projects";
    const projectPath = `/projects/${encodeURIComponent(projectId)}`;
    if (mobileView === "threads") return projectPath;
    if (composingNew) return `${projectPath}/new`;
    return sessionId ? `${projectPath}/threads/${encodeURIComponent(sessionId)}` : projectPath;
  }
  if (route !== "main") return WORK_PATHS[route];
  if (mobileView === "threads") return "/threads";
  if (composingNew) return "/threads/new";
  return sessionId ? `/threads/${encodeURIComponent(sessionId)}` : "/threads";
}

/** The href of one settings section — for links that point at a section
 *  rather than at the settings route as a whole (the inbox's preferences
 *  link). */
export function hrefForSettingsSection(section: SettingsSection): string {
  return pathForAppState({ route: "settings", mobileView: "chat", sessionId: null, settingsSection: section });
}

/** The href of one control-panel section — the section rail's rows are links,
 *  and so is anything that sends a reader straight to Computers. */
export function hrefForAdminSection(section: AdminSection): string {
  return pathForAppState({ route: "admin", mobileView: "chat", sessionId: null, adminSection: section });
}

export function hrefForRoute(route: AppRoute, sessionId?: string | null): string {
  return pathForAppState({
    route,
    mobileView: (route === "main" || route === "projects") && !sessionId ? "threads" : "chat",
    sessionId: route === "main" ? sessionId ?? null : null,
  });
}

const AGENT_TABS = new Set(["profile", "skills", "activities"]);
/* The record surface's tabs, by vocabulary. Registered here for the same
   reason the agent's are: a tab id this table does not list is stripped on
   arrival, so the control toggles and lands back where it started. */
const TASK_RECORD_TABS = new Set(["activity", "definition", "artifacts"]);
const DEFAULT_TASK_RECORD_TAB = "activity";
const ROUTINE_RECORD_TABS = new Set(["runs", "definition", "artifacts"]);
/* Retired record tab ids, rewritten rather than stripped: a task's "files"
   and "workspace" tabs folded into Files (the artifacts tab), and on a
   routine both lead to the Runs tab its runs' folders now live in.
   Mirrors LEGACY_RECORD_TABS in task-record/recordVocabulary.ts. */
const TASK_RECORD_TAB_ALIASES: Readonly<Record<string, string>> = { files: "artifacts", workspace: "artifacts" };
const ROUTINE_RECORD_TAB_ALIASES: Readonly<Record<string, string>> = { files: "runs", workspace: "runs" };

function recordTabParam(value: string | null, aliases = TASK_RECORD_TAB_ALIASES): string | null {
  return value ? aliases[value] ?? value : null;
}
/* Derived, not restated: a tab the page offers but the route dropped would
   canonicalize straight back out and be a dead control. */
const PROJECT_TABS = new Set<string>(PROJECT_PAGE_TABS);
const PROJECT_SETTINGS_TABS_SET = new Set<string>(PROJECT_SETTINGS_TABS);
const AGENT_AVAILABILITY = new Set(["ready", "busy", "pending", "offline"]);

/**
 * Sort keys each list path owns, by the query param the table writes.
 *
 * Registered here for the same reason `?space=1` is: a param the path does
 * not own is canonicalized straight back out, so a column header would toggle
 * its caret and reorder nothing. The values are validated too — an unknown
 * key would render a header with no active column while sorting nothing (see
 * `parseSortParam`), so a stale link is dropped rather than half-honoured.
 * Keep in sync with each surface's `SortColumn` set.
 */
const LIST_SORT_PARAMS: Record<string, Record<string, ReadonlySet<string>>> = {
  backlog: { sort: new Set(["title", "status", "priority", "assignee", "due", "project", "updated"]) },
  routines: { sort: new Set(["title", "state", "priority", "assignee", "nextRun"]) },
  // Two tables on one path, so each owns its own key.
  admin: {
    userSort: new Set(["user", "computers", "localLimit", "running", "ready"]),
    nodeSort: new Set(["node", "user", "runtimes"]),
  },
};

/**
 * Page params each list path owns. Registered for the same reason as the sort
 * keys above: without an entry the pager would advance its own highlight and
 * then render page 1, because the param never survives the write.
 */
const LIST_PAGE_PARAMS: Record<string, readonly string[]> = {
  // `lanes` is the grouped cursor set, not a page number — see
  // LANE_PAGE_PATHS below. `backlog` keeps `page` for old links; nothing
  // writes it now that the list groups.
  backlog: ["page"],
  routines: ["page"],
  computers: ["page"],
  // Two paged collections on one path, so each owns its own key.
  admin: ["userPage", "nodePage"],
};

/**
 * Per-group cursor sets each path owns, by the query param the grouped list
 * writes. Kept opaque here: `parseLanePages` drops unknown groups and
 * non-pages on read, so this only has to decide whether the path owns the
 * key at all — the valid group names are task statuses, routine states, and
 * fleet health, and they belong to lib/backlog, lib/routine, and
 * lib/adminHelpers respectively.
 *
 * /admin has two grouped lists on one path, so each owns its own key — same
 * reason `userPage`/`nodePage` are split below.
 */
const LANE_PAGE_PARAMS: Record<string, readonly string[]> = {
  backlog: ["lanes"],
  admin: ["nodeLanes", "waitlistLanes"],
};

/**
 * Filter params each list path owns, by the query param the filter bar
 * writes. Registered for the same reason as the sort keys above: without an
 * entry the bar would rewrite the URL and canonicalization would strip its
 * params straight back out. `null` marks a free-text field, copied verbatim;
 * a set lists the enum values that survive, so a stale or hand-edited link
 * cannot force a filter the bar cannot display. Keep in sync with each
 * surface's `FilterSpec`.
 */
const LIST_FILTER_PARAMS: Record<string, Record<string, ReadonlySet<string> | null>> = {
  backlog: {
    project: null,
    // The Issues page's queue and grouping (lib/issueQueues).
    queue: new Set(["needs_me", "untriaged", "blocked", "running", "overdue", "done", "cancelled"]),
    group: new Set(["status", "assignee", "none"]),
    q: null,
    status: new Set(["backlog", "assigned", "running", "waiting_for_human", "review", "blocked", "done", "cancelled", "queued"]),
    priority: new Set(["high", "normal", "low"]),
    tag: null,
    agent: null,
    team: null,
    assignment: new Set(["assigned", "unassigned"]),
    assignee: null,
    due: new Set(["overdue", "today", "next_week", "unscheduled"]),
    source: new Set(["direct", "routine"]),
  },
  routines: {
    q: null,
    tag: null,
    agent: null,
    assignee: null,
    trigger: new Set(["schedule", "task_event", "run_event", "webhook", "none"]),
    state: new Set(["running", "due", "scheduled", "listening", "on_demand", "completed", "paused"]),
  },
};

/** Copies `?page=n` only for a path that pages, and only for a real page. */
function copyPageParams(head: string, source: URLSearchParams, target: URLSearchParams): void {
  for (const param of LANE_PAGE_PARAMS[head] ?? []) copyParam(source, target, param);
  for (const param of LIST_PAGE_PARAMS[head] ?? []) {
    const value = source.get(param);
    // Page 1 is the default and carries no param, so the URL never advertises
    // a page the reader is not on. Anything else `parsePageParam` would floor
    // to 1 is dropped rather than echoed back.
    if (value && /^\d+$/.test(value) && Number(value) > 1) target.set(param, value);
  }
}

/** Copies `?sort=key` / `?sort=-key` only when the path declares that key. */
function copySortParams(head: string, source: URLSearchParams, target: URLSearchParams): void {
  const owned = LIST_SORT_PARAMS[head];
  if (!owned) return;
  for (const [param, keys] of Object.entries(owned)) {
    const value = source.get(param);
    if (!value) continue;
    const key = value.startsWith("-") ? value.slice(1) : value;
    if (keys.has(key)) target.set(param, value);
  }
}

function copyParam(source: URLSearchParams, target: URLSearchParams, key: string): void {
  const value = source.get(key);
  if (value) target.set(key, value);
}

/** Copies filter params only for a path that owns them, dropping enum values
 *  the filter cannot take. */
function copyFilterParams(head: string, source: URLSearchParams, target: URLSearchParams): void {
  const owned = LIST_FILTER_PARAMS[head];
  if (!owned) return;
  for (const [param, allowed] of Object.entries(owned)) {
    const value = source.get(param);
    if (!value) continue;
    if (allowed && !allowed.has(value)) continue;
    target.set(param, value);
  }
}

const HOME_TABS: ReadonlySet<string> = new Set(["work", "usage"]);

/** Keeps `?tab=` only when the record declares it, and never for its default
 *  — the URL should not advertise a tab the reader did not choose. */
function copyRecordTab(
  source: URLSearchParams,
  target: URLSearchParams,
  tabs: ReadonlySet<string>,
  defaultTab: string,
  aliases?: Readonly<Record<string, string>>,
): void {
  const requested = recordTabParam(source.get("tab"), aliases);
  if (requested && requested !== defaultTab && tabs.has(requested)) target.set("tab", requested);
}

/** Returns only query parameters owned by the current route and tab. */
/** Admin list params from before the user rename, mapped onto their new keys. */
const LEGACY_ADMIN_PARAMS: Readonly<Record<string, string>> = {
  employeePage: "userPage",
  employeeSort: "userSort",
};

/** A saved admin view from before the rename keeps its page, sort, and lanes. */
function withLegacyAdminParams(source: URLSearchParams): URLSearchParams {
  const upgraded = new URLSearchParams(source);
  for (const [legacy, current] of Object.entries(LEGACY_ADMIN_PARAMS)) {
    const value = source.get(legacy);
    upgraded.delete(legacy);
    if (value && !source.has(current)) upgraded.set(current, value);
  }
  for (const param of ["userSort", "nodeSort"]) {
    const value = upgraded.get(param);
    if (value === "employee" || value === "-employee") upgraded.set(param, value.replace("employee", "user"));
  }
  return upgraded;
}

function canonicalSearchForPath(pathname: string, search = ""): string {
  const segments = pathSegments(pathname);
  if (segments[0] === "computers" && segments[1] && segments[2]) {
    return canonicalSearchForPath("/" + segments.slice(2).join("/"), search);
  }
  const [pathHead] = pathSegments(pathname);
  const raw = new URLSearchParams(search);
  const source = pathHead === "admin" ? withLegacyAdminParams(raw) : raw;
  const target = new URLSearchParams();
  const [head, entityId, ...rest] = pathSegments(pathname);

  if (head === "home" && !entityId) {
    copyRecordTab(source, target, HOME_TABS, "work");
  } else if (head === "login" && !entityId) {
    const rawReturnTo = source.get("returnTo");
    if (rawReturnTo) target.set("returnTo", validatedReturnTo(rawReturnTo));
  } else if (head === "waitlist" && !entityId) {
    // The request-access form reports where a visitor came from.
    copyParam(source, target, "utm_source");
  } else if (canonicalPathname(pathname.replace(/\/+$/, "")) === WORK_PATHS.computers) {
    // A device-setup link (`?connect=<code>`) opens the roster's connect flow.
    const code = source.get("connect");
    if (code && DEVICE_CODE_PATTERN.test(code)) target.set("connect", code);
    copyPageParams("computers", source, target);
  } else if (
    (head === "backlog" && Boolean(entityId) && rest[0] === "threads" && Boolean(rest[1]) && rest.length === 2)
    || (head === "threads" && entityId !== "new" && rest.length === 0)
    || (head === "projects" && Boolean(entityId) && rest[0] === "threads" && Boolean(rest[1]) && rest.length === 2)
  ) {
    // The thread space panel is URL-driven (?space=1&artifact=<id>) so an open
    // panel survives reload and can be shared. The selection only means
    // something while the panel is open.
    // The bare /threads path owns these too: on desktop it still shows a
    // thread (the most recent one, picked as the fallback), so the panel can
    // be opened from there. Dropping the params on that path made the toggle
    // write space=1 and have it canonicalized straight back out — a click
    // that did nothing at all. Only /threads/new has no thread to describe.
    if (entityId) copyParam(source, target, "fileTask");
    if (source.get("space") === "1") {
      target.set("space", "1");
      copyParam(source, target, "artifact");
      /* The panel's own tab, for the same reason as the selection above: half
         the panel's state being addressable meant a project workspace view
         could not be linked at all. "thread" is the solo default and never
         advertises itself. */
      const spaceTab = source.get("spaceTab");
      if (spaceTab === "project") target.set("spaceTab", spaceTab);
    }
    if (head === "backlog") {
      copyFilterParams(head, source, target);
      copySortParams(head, source, target);
      copyPageParams(head, source, target);
    }
  } else if (head === "projects" && entityId && rest.length === 0) {
    /* A legacy `?task=` link — bare, or on a retired tab like Activities —
       predates the Agents default and meant the tasks board, so it still
       lands there rather than losing its task. */
    const fallbackTab = source.has("task") ? "tasks" : DEFAULT_PROJECT_PAGE_TAB;
    const rawTab = source.get("tab") || fallbackTab;
    const requestedTab = PROJECT_PAGE_TAB_ALIASES[rawTab] ?? rawTab;
    const tab = PROJECT_TABS.has(requestedTab) ? requestedTab : fallbackTab;
    // An open task implies the tasks tab (only it can show the record), so a
    // task URL stays `?task=` without restating the tab; otherwise the tab is
    // written only when it is not the default.
    const impliedTab = tab === "tasks" && source.has("task") ? "tasks" : DEFAULT_PROJECT_PAGE_TAB;
    if (tab !== impliedTab) target.set("tab", tab);
    if (tab === "discussions") {
      copyParam(source, target, "q");
    }
    if (tab === "automations") {
      copyFilterParams("routines", source, target);
      copySortParams("routines", source, target);
      copyPageParams("routines", source, target);
      copyParam(source, target, "automation");
      if (target.has("automation")) {
        copyParam(source, target, "run");
        const tabs = target.has("run") ? TASK_RECORD_TABS : ROUTINE_RECORD_TABS;
        const fallback = target.has("run") ? DEFAULT_TASK_RECORD_TAB : "runs";
        const recordTab = recordTabParam(source.get("recordTab"), target.has("run") ? TASK_RECORD_TAB_ALIASES : ROUTINE_RECORD_TAB_ALIASES);
        if (recordTab && recordTab !== fallback && tabs.has(recordTab)) target.set("recordTab", recordTab);
      }
    }
    if (tab === "workspace") {
      copyParam(source, target, "path");
      copyParam(source, target, "item");
    }
    if (tab === "settings") {
      const section = source.get("section");
      if (section && section !== DEFAULT_PROJECT_SETTINGS_TAB && PROJECT_SETTINGS_TABS_SET.has(section)) {
        target.set("section", section);
      }
    }
    /* A project task opens as a drawer over the project rather than sending
       the reader to the backlog board, so the open record is addressable
       without leaving the project. It belongs to the tasks tab; no other tab
       has a board to open it over. */
    if (tab === "tasks") {
      /* The tab embeds the backlog board, so it owns the board's params —
         except the project chip: this board's project is the route. */
      copyFilterParams("backlog", source, target);
      /* Minus what only the Issues page speaks: the project is this board's
         route, and queues and grouping are the cross-project table's. */
      target.delete("project");
      target.delete("queue");
      target.delete("group");
      copySortParams("backlog", source, target);
      copyPageParams("backlog", source, target);
      copyParam(source, target, "task");
      const recordTab = recordTabParam(source.get("recordTab"));
      if (target.has("task") && recordTab && recordTab !== DEFAULT_TASK_RECORD_TAB && TASK_RECORD_TABS.has(recordTab)) {
        target.set("recordTab", recordTab);
      }
    }
  } else if (head === "backlog" && entityId && rest.length === 0) {
    copyRecordTab(source, target, TASK_RECORD_TABS, DEFAULT_TASK_RECORD_TAB);
    copySortParams(head, source, target);
    copyPageParams(head, source, target);
    copyFilterParams(head, source, target);
  } else if (head === "routines" && entityId && rest.length === 0) {
    copyRecordTab(source, target, ROUTINE_RECORD_TABS, "runs", ROUTINE_RECORD_TAB_ALIASES);
    /* The record opens as a drawer over the board, so the route co-owns the
       board's params — stripping them would reset the list still showing
       beneath the drawer. */
    copySortParams(head, source, target);
    copyPageParams(head, source, target);
    copyFilterParams(head, source, target);
  } else if (head === "routines" && entityId && rest[0] === "runs" && rest[1] && rest.length === 2) {
    // A run is a task record, so it speaks the task vocabulary even though it
    // is addressed under its routine.
    copyRecordTab(source, target, TASK_RECORD_TABS, DEFAULT_TASK_RECORD_TAB);
    // Same drawer-over-board reasoning as the routine record above.
    copySortParams(head, source, target);
    copyPageParams(head, source, target);
    copyFilterParams(head, source, target);
  } else if (head === "agents" && !entityId) {
    copyParam(source, target, "q");
    const availability = source.get("availability");
    if (availability && AGENT_AVAILABILITY.has(availability)) {
      target.set("availability", availability);
    }
  } else if (head === "agents" && entityId && rest.length === 0) {
    const requestedTab = source.get("tab");
    const tab = requestedTab && AGENT_TABS.has(requestedTab) ? requestedTab : "profile";
    if (tab !== "profile") target.set("tab", tab);
  } else if (head === "workflows" && !entityId) {
    copyParam(source, target, "q");
    if (source.get("dialog") === "create") target.set("dialog", "create");
  } else if (head === "workflows" && entityId && rest.length === 0) {
    copyParam(source, target, "q");
    if (source.get("dialog") === "create") target.set("dialog", "create");
  } else if (head === "channels" && !entityId && CHANNELS_ENABLED) {
    copyParam(source, target, "channel");
  } else if (head === "admin") {
    // Same shape as settings: the section is a path segment, so the sort,
    // page, and filter params of the user and computer tables have to be
    // copied HERE rather than falling through to the no-entity branch below —
    // otherwise every admin table control would write a param that
    // canonicalization strips straight back out.
    copySortParams(head, source, target);
    copyPageParams(head, source, target);
    copyFilterParams(head, source, target);
  } else if (!entityId) {
    copySortParams(head, source, target);
    copyPageParams(head, source, target);
    copyFilterParams(head, source, target);
  }

  if (head === "settings" && entityId === "account") {
    const result = source.get("githubConnection");
    if (result && ["connected", "cancelled", "failed", "permissions"].includes(result)) target.set("githubConnection", result);
  }
  if ((head === "connections" && !entityId)
    || (head === "settings" && entityId === "connections" && rest.length === 0)) {
    const outcome = readConnectionResult(source);
    if (outcome) {
      target.set("connectionResult", outcome.result);
      if (outcome.id) target.set("connectionResultId", outcome.id);
    }
  }
  const encoded = target.toString();
  return encoded ? `?${encoded}` : "";
}

/* Heads renamed in the product but still linked from old threads and
   bookmarks. Unlike PATH_HEAD_ALIASES (read-only), these rewrite the address
   bar on arrival (/issues was the Tasks page's address before /tasks).
   /backlog is deliberately absent: its tests pin it. */
const RENAMED_PATH_HEADS: Readonly<Record<string, string>> = { routines: "automations", issues: "tasks", teams: "workflows" };

function canonicalPathname(pathname: string): string {
  // The Users section was "employees" before the user rename.
  if (pathname === "/admin/employees") return "/admin/users";
  const infraRoute = LEGACY_INFRA_PATHS[pathname.replace(/\/+$/, "")];
  if (infraRoute) return WORK_PATHS[infraRoute];
  const match = /^\/([^/]+)(\/.*)?$/.exec(pathname);
  const renamed = match ? RENAMED_PATH_HEADS[match[1]] : undefined;
  return renamed ? `/${renamed}${match?.[2] ?? ""}` : pathname;
}

/** The code a device-setup link (`/computers?connect=<code>`) asks the signed-in
    person to approve. Read through `canonicalPathname`, so the backend's link
    and every legacy Computers address resolve the same way. */
export function deviceApprovalCode(pathname: string, search: string): string | null {
  if (canonicalPathname(pathname.replace(/\/+$/, "")) !== WORK_PATHS.computers) return null;
  const code = new URLSearchParams(search).get("connect");
  return code && DEVICE_CODE_PATTERN.test(code) ? code : null;
}

export function canonicalBrowserUrl(pathname: string, search = ""): string {
  return `${canonicalPathname(pathname)}${canonicalSearchForPath(pathname, search)}`;
}

/** Whether `?space=1` survives on this path. A surface that writes a search
 *  param the path does not own gets it canonicalized straight back out, so
 *  the write silently does nothing — assert ownership here rather than
 *  discovering it as a dead control. */
export function pathKeepsThreadSpaceParams(pathname: string): boolean {
  return canonicalSearchForPath(pathname, "?space=1") !== "";
}

export function validatedReturnTo(value: string | null, origin = "http://relay.local"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return APP_HOME_PATH;
  try {
    const candidate = new URL(value, origin);
    if (candidate.origin !== origin) return APP_HOME_PATH;
    const state = parseAppPath(candidate.pathname);
    if (state.notFound || state.login || state.publicPage) return APP_HOME_PATH;
    return canonicalBrowserUrl(candidate.pathname, candidate.search);
  } catch {
    return APP_HOME_PATH;
  }
}

/**
 * The browser URL a state change should land on.
 *
 * Staying on the same path keeps that path's own canonical params: the thread
 * space panel is URL-driven (`?space=1&artifact=…`), so a send inside an open
 * thread — the team-room case, where artifacts pile up — must not silently
 * close the panel. Moving to a different path starts clean, because an
 * artifact selection only describes the thread it came from.
 *
 * The one exception is the routines board: a record there is a drawer over
 * the list, not a replacement for it, so list ↔ record navigations hand the
 * destination every current param it owns — the list's filters above all.
 */
export function browserUrlForAppState(
  state: AppLocationState,
  currentPathname: string,
  currentSearch = "",
): string {
  const nextPath = pathForAppState(state);
  if (state.fileTaskId && state.sessionId) {
    const params = new URLSearchParams(nextPath === currentPathname ? currentSearch : "");
    params.set("fileTask", state.fileTaskId);
    return canonicalBrowserUrl(nextPath, params.toString());
  }
  const legacyRedirect = LEGACY_INFRA_PATHS[currentPathname] !== undefined && canonicalPathname(currentPathname) === nextPath;
  if (nextPath === currentPathname || legacyRedirect) return canonicalBrowserUrl(nextPath, currentSearch);
  const nextSegments = pathSegments(nextPath);
  const currentSegments = pathSegments(currentPathname);
  if (nextSegments[0] === "computers" && currentSegments[0] === "computers"
    && nextSegments[1] === currentSegments[1] && nextSegments[2] === currentSegments[2]
    && ["tasks", "automations"].includes(nextSegments[2])) return canonicalBrowserUrl(nextPath, currentSearch);
  const [nextHead] = nextSegments;
  const [currentHead] = currentSegments;
  if (nextHead === "workflows" && currentHead === "workflows") {
    const rosterSearch = new URLSearchParams(currentSearch);
    rosterSearch.delete("dialog");
    return canonicalBrowserUrl(nextPath, rosterSearch.toString());
  }
  if ((nextHead === "routines" || nextHead === "backlog") && nextHead === currentHead) {
    return canonicalBrowserUrl(nextPath, currentSearch);
  }
  return nextPath;
}

export function syncAppStateToUrl(state: AppLocationState, replace = false, onCommit?: () => void): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const nextUrl = browserUrlForAppState(state, window.location.pathname, window.location.search);
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` === nextUrl) {
    onCommit?.();
    return Promise.resolve();
  }
  return requestNavigation(() => {
    if (shouldReloadOnNavigation(nextUrl, window.location.pathname, replace)) {
      window.location.assign(nextUrl);
      return;
    }
    onCommit?.();
    window.history[replace ? "replaceState" : "pushState"]({ ...window.history.state, relayRoute: state }, "", nextUrl);
    window.dispatchEvent(new Event(APP_NAVIGATION_EVENT));
  });
}

/** Push an in-app path (search params allowed) and notify route/search listeners. */
export function navigateToAppPath(path: string, options?: { replace?: boolean }): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  return requestNavigation(() => {
    if (shouldReloadOnNavigation(path, window.location.pathname, options?.replace ?? false)) {
      window.location.assign(path);
      return;
    }
    if (options?.replace) window.history.replaceState(window.history.state, "", path);
    else window.history.pushState(window.history.state, "", path);
    window.dispatchEvent(new Event(APP_NAVIGATION_EVENT));
  });
}

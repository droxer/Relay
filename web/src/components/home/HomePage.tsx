"use client";

import "../../styles/features/home.css";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useProjectWorkflowChoices } from "../../hooks/useProjectWorkflows";
import { useTeams } from "../../hooks/useTeams";
import { isUserAgentRoutable } from "../../lib/agentDisplayNames";
import { agentOnComputer, teamOnComputer, isTeamRoutable } from "../../lib/taskAssignment";
import { isoToday } from "../../lib/routine";
import { homeUpcoming, readyHomeTasks, homeBlockers, homeFocusItem, homeProjectWorkflowReady } from "../../lib/homePlan";
import { predefinedStyle } from "../../lib/workflowSelection";
import type { ProjectCollectionStatus } from "../../lib/projectPage";
import { ReadyTask, ShowAllToggle, UpcomingPanel, BlockersPanel } from "./HomePlanningPanels";
import { ListSkeleton } from "../ListSkeleton";
import { formatRunDuration } from "../../lib/taskRuns";
import { PageHeader } from "../PageHeader";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { useUserAgents } from "../../hooks/useUserAgents";
import { hrefForRoute, navigateToAppPath, pathForAppState } from "../../lib/appRoute";
import { computerName, computerId } from "../../lib/createAgent";
import { labelForExecutor } from "../../lib/agentDisplayNames";
import type { HomeItem } from "../../lib/homeQueue";
import { homeProjects, runningNow, type HomeProjectRow, type RunningRow } from "../../lib/homeSummary";
import { taskRef } from "../../lib/taskRef";
import { formatThreadStamp } from "../../lib/threadStamp";
import { greetingName, greetingPeriod } from "../../lib/welcomeRecap";
import type { AgentName } from "relay-core";
import type { CurrentUser, DaemonNodeMonitorRecord, ProjectListItem, RelaySession, RelayTaskListItem, TasksResponse } from "../../types";
import { HomeQueue } from "./HomeQueue";
import { CardHeader, HomeLink, ProjectsPanel, RunningPanel } from "./HomePanels";
import { HomeSetupFocus } from "./HomeSetupPanel";
import { HomeStatsPanel } from "./HomeStatsPanel";
import type { HomeSetupProgress } from "../../lib/onboarding";
import { useHomeActions } from "./useHomeActions";

export interface HomePageProps {
  user: CurrentUser;
  /** The owner key tasks and threads carry — the shell's selected user. */
  userId: string;
  setUser: (user: CurrentUser) => void;
  items: readonly HomeItem[];
  needsYou: number;
  dataStatus: ProjectCollectionStatus;
  /** Unfinished setup, or null once there is nothing left to set up. */
  setupProgress: HomeSetupProgress | null;
  onOpenOnboarding: () => void;
  onRefresh: () => Promise<void>;
  onOpenRoutineRecord: (id: string, runId?: string) => void;
  tasks: readonly RelayTaskListItem[];
  taskProjects?: TasksResponse["homeProjects"];
  sessions: readonly RelaySession[];
  projects: readonly ProjectListItem[];
  nodes: readonly DaemonNodeMonitorRecord[];
  onOpenThread: (sessionId: string, replace?: boolean, parentTaskId?: string) => void;
  onOpenTaskRecord: (taskId: string | null) => void;
}

const threadPath = (sessionId: string) => hrefForRoute("main", sessionId);
const taskPath = (taskId: string) => pathForAppState({ route: "backlog", mobileView: "chat", sessionId: null, taskId });
const taskReviewPath = (taskId: string) => `${taskPath(taskId)}?tab=activity`;
const projectPath = (projectId: string) => pathForAppState({ route: "projects", mobileView: "threads", sessionId: null, projectId });
const tasksPath = (search = "") => `${hrefForRoute("backlog")}${search}`;
const READY_PREVIEW = 3;
const MINUTE_MS = 60_000;
type HomeSection = "work" | "usage";

function readInitialSection(): HomeSection {
  if (typeof window === "undefined") return "work";
  const params = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  if (params.get("tab") === "usage" || hash === "#usage" || hash === "#home-usage-section") {
    return "usage";
  }
  return "work";
}

function syncSectionUrl(section: HomeSection) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (section === "usage") {
    url.searchParams.set("tab", "usage");
    if (url.hash === "#home-work-section" || url.hash === "#home-attention") url.hash = "";
  } else {
    url.searchParams.delete("tab");
    if (url.hash === "#usage" || url.hash === "#home-usage-section") url.hash = "";
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    window.history.replaceState(window.history.state, "", next);
  }
}

export function HomePage({ user, userId, setUser, items, needsYou, tasks, taskProjects, sessions, projects, nodes, onOpenThread, onOpenTaskRecord, dataStatus, setupProgress, onOpenOnboarding, onRefresh, onOpenRoutineRecord }: HomePageProps) {
  const { t, i18n } = useTranslation();
  const now = useMinuteClock();
  const actions = useHomeActions(setUser);
  const { agents } = useUserAgents(user.userId);
  const { teams } = useTeams(user.userId);
  const today = isoToday(new Date(now));
  const [section, setSection] = useState<HomeSection>(readInitialSection);
  const [readyExpanded, setReadyExpanded] = useState(false);
  const workTabRef = useRef<HTMLButtonElement>(null);
  const usageTabRef = useRef<HTMLButtonElement>(null);

  const selectSection = useCallback((next: HomeSection) => {
    setSection(next);
    syncSectionUrl(next);
  }, []);

  useEffect(() => {
    const syncFromLocation = () => setSection(readInitialSection());
    window.addEventListener("popstate", syncFromLocation);
    window.addEventListener("hashchange", syncFromLocation);
    return () => {
      window.removeEventListener("popstate", syncFromLocation);
      window.removeEventListener("hashchange", syncFromLocation);
    };
  }, []);

  const onTabKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    let next: HomeSection | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      next = section === "work" ? "usage" : "work";
    } else if (event.key === "Home") {
      next = "work";
    } else if (event.key === "End") {
      next = "usage";
    }
    if (!next) return;
    event.preventDefault();
    selectSection(next);
    (next === "work" ? workTabRef.current : usageTabRef.current)?.focus();
  }, [section, selectSection]);

  const onJumpToAttention = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (section === "work") return;
    event.preventDefault();
    selectSection("work");
    requestAnimationFrame(() => {
      const target = document.getElementById("home-attention");
      target?.scrollIntoView({ block: "nearest" });
      target?.focus();
    });
  }, [section, selectSection]);
  const upcoming = useMemo(() => homeUpcoming(tasks, userId, today), [tasks, userId, today]);
  const blockers = useMemo(() => homeBlockers(tasks, userId), [tasks, userId]);
  const readyCandidates = useMemo(() => readyHomeTasks(tasks, projects, userId), [tasks, projects, userId]);
  const workflowChoices = useProjectWorkflowChoices(undefined, readyCandidates.some(task =>
    !task.assignedTeamId && task.assignedWorkflowId && !predefinedStyle(task.assignedWorkflowId)));
  const ready = useMemo(() => readyCandidates.filter(task => {
    const project = projects.find(p => p.id === task.projectId)!;
    if (!nodes.some(n => computerId(n) === project.computerId && n.online && !n.stale && !n.retiredAt)) return false;
    if (task.assignedTeamId) {
      const team = teams.find(t => t.id === task.assignedTeamId);
      return Boolean(team && isTeamRoutable(team) && teamOnComputer(team, agents, project.computerId));
    }
    if (task.assignedWorkflowId) {
      return homeProjectWorkflowReady(task.assignedWorkflowId, project, agents, workflowChoices.data?.workflows ?? []);
    }
    const agent = agents.find(a => a.id === task.assignedAgentId);
    return Boolean(agent && isUserAgentRoutable(agent) && agentOnComputer(agent, project.computerId));
  }), [readyCandidates, projects, nodes, agents, teams, workflowChoices.data]);
  // Unfinished setup takes the Start here slot; ready work then stays listed.
  const readyFocus = !homeFocusItem(items) && !setupProgress ? ready[0] : undefined;
  const readyRest = ready.filter(t => t.id !== readyFocus?.id);

  const agentNames = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.displayName])), [agents]);
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const projectRows = useMemo(() => homeProjects(projects, tasks, items, undefined, taskProjects), [items, projects, tasks, taskProjects]);
  const running = useMemo(() => {
    const awaitingDecision = new Set(items.flatMap(item => item.kind === "permission" ? [item.session.id] : []));
    return runningNow(sessions, nodes, userId).filter(row => !awaitingDecision.has(row.session.id));
  }, [items, nodes, sessions, userId]);
  const locale = i18n.resolvedLanguage ?? "en";
  const todayFormatted = useMemo(
    () => new Date(now).toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" }),
    [locale, now],
  );
  const sinceLabel = useCallback((iso: string) => formatThreadStamp(iso, locale, now), [locale, now]);
  const runningFor = useCallback((iso: string) => t("home.running_for", {
    duration: formatRunDuration(Math.max(1, Math.floor((now - Date.parse(iso)) / MINUTE_MS)) * MINUTE_MS),
  }), [now, t]);
  const agentName = useCallback((agentId: string | undefined, executor?: string) => {
    const named = agentId ? agentNames.get(agentId) : undefined;
    if (named) return named;
    return executor ? labelForExecutor(executor as AgentName) : null;
  }, [agentNames]);
  const projectName = useCallback((projectId: string | undefined) => (projectId ? projectNames.get(projectId) ?? null : null), [projectNames]);

  const hrefFor = useCallback((item: HomeItem): string => {
    switch (item.kind) {
      case "permission":
      case "suggested":
        return threadPath(item.session.id);
      case "wait":
        return item.awaiting.sessionId ? threadPath(item.awaiting.sessionId) : taskPath(item.task.id);
      case "review":
        return taskReviewPath(item.task.id);
      case "offline":
        return hrefForRoute("computers");
      case "untriaged":
        return tasksPath("?queue=untriaged");
      default:
        return taskPath(item.task.id);
    }
  }, []);
  const openItem = useCallback((item: HomeItem) => {
    switch (item.kind) {
      case "permission":
      case "suggested":
        return onOpenThread(item.session.id);
      case "wait":
        return item.awaiting.sessionId ? onOpenThread(item.awaiting.sessionId, false, item.task.id) : onOpenTaskRecord(item.task.id);
      case "offline":
      case "untriaged":
      case "review":
        return void navigateToAppPath(hrefFor(item));
      default:
        return onOpenTaskRecord(item.task.id);
    }
  }, [hrefFor, onOpenTaskRecord, onOpenThread]);

  const name = greetingName(user);
  const first = needsYou
    ? { tone: "warn", text: t("home.brief.needs", { count: needsYou }) }
    : setupProgress
      ? { tone: "neutral", text: t("home.brief.setup", { done: setupProgress.done, total: setupProgress.total }) }
      : { tone: "ok", text: t("home.brief.clear") };
  const summary = [
    ...(running.length ? [{ tone: "live", text: t("home.brief.running", { count: running.length }) }] : []),
    first,
  ];
  const readyVisible = readyExpanded ? readyRest : readyRest.slice(0, READY_PREVIEW);
  const hasJumpLinks = Boolean(upcoming.length || readyRest.length || blockers.length);

  const nextLabel = (row: HomeProjectRow): string => {
    if (row.next) return t("home.project_next", { what: nextSummary(row.next, t) });
    if (row.total > 0 && row.progress.done === row.total) return t("home.project_all_done");
    if (row.progress.running) return t("home.project_running", { count: row.progress.running });
    return t("home.project_quiet");
  };
  const runTitle = (row: RunningRow) => row.session.title || row.session.taskGoal || t("home.untitled_thread");
  const runComputer = (row: RunningRow) => {
    const node = row.computerId ? nodesById.get(row.computerId) : undefined;
    return node ? computerName(node) : null;
  };
  const runAgent = (row: RunningRow) => agentName(row.agentId);

  return (
    <section id="home-panel" className="home-page" aria-labelledby="home-title" tabIndex={-1}>
      <div className="home-body">
        <div className="home-canvas">
          <PageHeader
            title={<span id="home-title">{t(`transcript.welcome_greeting_${greetingPeriod(new Date(now).getHours())}`, { name })}</span>}
            titleVariant="display"
            layout="stacked"
            actions={
              <div
                className="home-sections"
                role="tablist"
                aria-label={t("home.sections")}
                onKeyDown={onTabKeyDown}
              >
                <button
                  ref={workTabRef}
                  id="home-tab-work"
                  type="button"
                  role="tab"
                  className="home-section-tab"
                  aria-selected={section === "work"}
                  aria-controls="home-work-section"
                  tabIndex={section === "work" ? 0 : -1}
                  onClick={() => selectSection("work")}
                >
                  {t("home.work")}
                </button>
                <button
                  ref={usageTabRef}
                  id="home-tab-usage"
                  type="button"
                  role="tab"
                  className="home-section-tab"
                  aria-selected={section === "usage"}
                  aria-controls="home-usage-section"
                  tabIndex={section === "usage" ? 0 : -1}
                  onClick={() => selectSection("usage")}
                >
                  {t("home.stats.title")}
                </button>
              </div>
            }
            subtitle={dataStatus !== "ready" ? t(`home.plan.${dataStatus}`) : (
              <span className="home-brief tnum">
                <span className="home-brief-date">{todayFormatted}</span>
                {summary.map(({ tone, text }) => tone === "warn" ? (
                  <a key={tone} className="home-brief-status" data-tone={tone} href="#home-attention" onClick={onJumpToAttention}>
                    <i aria-hidden="true" />{text}
                  </a>
                ) : (
                  <span key={tone} className="home-brief-status" data-tone={tone}>
                    <i aria-hidden="true" />{text}
                  </span>
                ))}
              </span>
            )}
          />

          {section === "work" ? (
            <section
              id="home-work-section"
              role="tabpanel"
              aria-labelledby="home-tab-work"
              tabIndex={-1}
            >
              <h2 className="sr-only" id="home-work-section-title">{t("home.work")}</h2>
            {dataStatus === "ready" && hasJumpLinks ? (
              <nav className="home-mobile-context" aria-label={t("home.plan.jump_to")}>
                {upcoming.length ? <a href="#home-upcoming-title">{t("home.plan.upcoming_jump", { count: upcoming.length })}</a> : null}
                {readyRest.length ? <a href="#home-ready-title">{t("home.plan.ready_jump", { count: readyRest.length })}</a> : null}
                {blockers.length ? <a href="#home-blockers-title">{t("home.plan.blockers_jump", { count: blockers.length })}</a> : null}
              </nav>
            ) : undefined}
            {dataStatus === "error" ? (
              <div className="home-card home-data-state" role="alert">
                <p>{t("home.plan.error_detail")}</p>
                <Button variant="outline" onClick={() => void onRefresh()}>{t("home.plan.retry")}</Button>
              </div>
            ) : dataStatus === "loading" ? (
              <div className="home-data-state home-data-loading">
                <ListSkeleton label={t("home.plan.loading_detail")} rows={4} />
              </div>
            ) : (
              <div className="home-board">
                <div className="home-slot-stack home-slot-queue">
                  <HomeQueue
                    items={items}
                    runningPanel={running.length > 0 ? (
                      <RunningPanel
                        rows={running}
                        title={runTitle}
                        agentName={runAgent}
                        computerName={runComputer}
                        elapsed={runningFor}
                        hrefFor={(row) => threadPath(row.session.id)}
                        onOpen={(row) => onOpenThread(row.session.id)}
                        allHref={hrefForRoute("main")}
                        onOpenAll={() => void navigateToAppPath(hrefForRoute("main"))}
                      />
                    ) : null}
                    readyFocus={setupProgress
                      ? <HomeSetupFocus progress={setupProgress} onOpen={onOpenOnboarding} />
                      : readyFocus ? <ReadyTask key={readyFocus.id} task={readyFocus} onStart={actions.startTask} href={taskPath(readyFocus.id)} onOpen={() => onOpenTaskRecord(readyFocus.id)} focus /> : undefined}
                    actions={actions}
                    agentName={agentName}
                    projectName={projectName}
                    sinceLabel={sinceLabel}
                    hrefFor={hrefFor}
                    onOpen={openItem}
                    needsMeHref={tasksPath("?queue=needs_me")}
                    onOpenNeedsMe={() => void navigateToAppPath(tasksPath("?queue=needs_me"))}
                  />
                </div>

                <div className="home-slot-stack">
                  <section className="home-card" aria-labelledby="home-ready-title">
                    <CardHeader
                      id="home-ready-title"
                      title={t("home.plan.ready_work")}
                      count={readyRest.length}
                      more={<HomeLink className="home-link" href={tasksPath()} onOpen={() => void navigateToAppPath(tasksPath())}>{t("home.all_tasks")}</HomeLink>}
                    />
                    <div className="home-card-body">
                      {readyVisible.length > 0 ? (
                        <>
                          {readyVisible.map((task) => (
                            <ReadyTask key={task.id} task={task} onStart={actions.startTask} href={taskPath(task.id)} onOpen={() => onOpenTaskRecord(task.id)} />
                          ))}
                          {readyRest.length > READY_PREVIEW
                            ? <ShowAllToggle count={readyRest.length} expanded={readyExpanded} onToggle={() => setReadyExpanded(!readyExpanded)} />
                            : null}
                        </>
                      ) : (
                        <p className="home-card-empty">
                          {t(readyFocus ? "home.plan.no_more_ready" : "home.plan.none_ready")}
                        </p>
                      )}
                    </div>
                  </section>
                  <UpcomingPanel
                    rows={upcoming}
                    today={today}
                    hrefFor={row => row.task.isRoutine ? pathForAppState({ route: "routine", mobileView: "chat", sessionId: null, taskId: row.task.id }) : taskPath(row.task.id)}
                    onOpen={row => row.task.isRoutine ? onOpenRoutineRecord(row.task.id) : onOpenTaskRecord(row.task.id)}
                  />
                  {blockers.length > 0 ? (
                    <BlockersPanel rows={blockers} onOpenTask={onOpenTaskRecord} taskHref={taskPath} />
                  ) : null}
                </div>
                <div className="home-context">
                  <ProjectsPanel
                    rows={projectRows}
                    nextLabel={nextLabel}
                    hrefFor={(row) => projectPath(row.project.id)}
                    onOpen={(row) => void navigateToAppPath(projectPath(row.project.id))}
                    allHref={hrefForRoute("projects")}
                    onOpenAll={() => void navigateToAppPath(hrefForRoute("projects"))}
                    onNewProject={() => void navigateToAppPath(hrefForRoute("projects"))}
                  />
                </div>
              </div>
            )}
            </section>
          ) : (
            <HomeStatsPanel
              tasksHref={tasksPath()}
              threadsHref={hrefForRoute("main")}
              onOpenTasks={() => void navigateToAppPath(tasksPath())}
              onOpenThreads={() => void navigateToAppPath(hrefForRoute("main"))}
            />
          )}
        </div>
      </div>
    </section>
  );
}

type T = (key: string, options?: Record<string, unknown>) => string;

/** A project row's "Next:" line, phrased from its first queue item. */
function nextSummary(item: HomeItem, t: T): string {
  switch (item.kind) {
    case "permission":
      return t("home.next.permission");
    case "wait":
      return t(`home.next.${item.awaiting.kind}`);
    case "suggested":
      return t("home.next.suggested");
    case "offline":
    case "untriaged":
      return t(`home.next.${item.kind}`);
    default:
      return t(`home.next.${item.kind}`, { ref: taskRef(item.task) });
  }
}

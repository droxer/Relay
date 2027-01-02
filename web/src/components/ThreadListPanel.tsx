import type { ReactNode, Dispatch, SetStateAction } from "react";
import "../styles/features/view-toggle.css";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActionAdd,
  ActionRemove,
  REUI_GLYPHS,
  ActivityInbox,
  NavBacklog,
  NavThreads,
  DisclosureChevron,
  FolderOpen,
  WorkspaceFolder,
  ICON,
} from "./icons";
import { FolderMore, ProjectPin } from "./ProjectFolderControls";
import { useFolderPages, useProjectPins } from "../hooks/useProjectFolders";
import type { useThreadFolders } from "../hooks/useThreadFolders";
import { PageHeader } from "./PageHeader";
import { ProjectMark } from "./ProjectMark";
import { ResizeHandle } from "@/components/ui/ResizeHandle";
import { ClearSearchButton, RelayEmptyState } from "./RelayEmptyState";
import { ThreadRow, type ThreadItem } from "./ThreadRow";
import { groupThreadRowsByProject, groupThreads, groupThreadsByActivity } from "../lib/threadGroups";
import { buildThreadWaitIndex } from "../lib/awaitingInput";
import { limitThreadGroups, railLimitFor, RAIL_PAGE_SIZE } from "../lib/threads";
import { useStableCallback } from "@/hooks/useStableCallback";
import { projectThreadBuckets } from "../lib/threads";
import { projectDirectoryState, projectIndexRow } from "../lib/projectDirectory";
import {
  clampThreadListWidth,
  maxThreadListWidth,
  THREAD_LIST_WIDTH_DEFAULT,
  THREAD_LIST_WIDTH_MAX,
  THREAD_LIST_WIDTH_MIN,
} from "../lib/threadList";
import type { ProjectRailItem, RelaySession, RelayTaskListItem } from "../types";
import type { ProjectCollectionStatus } from "../lib/projectPage";
import { useChatColumnResize } from "@/hooks/useChatColumnResize";
import { chatColumnWidth, viewportWidth } from "@/lib/shellMetrics";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { useKeyChange } from "../hooks/useKeyChange";
import { useQueueClock } from "@/hooks/useQueueClock";
import { ListSkeleton } from "./ListSkeleton";
import { PullToRefresh } from "./PullToRefresh";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { FilterSelect } from "./FiltersBar";
import { THREAD_KIND_FILTER_ALL, THREAD_KIND_FILTERS, type ThreadKindFilter } from "../lib/threadKindFilter";
import {
  THREAD_PROJECT_FILTER_ALL,
  type ThreadProjectFilter,
  type ThreadProjectOption,
} from "../lib/threadProjectFilter";

const collapsedProjectsKey = "relay.threadList.collapsedProjects";

function readCollapsedProjects(): Set<string> {
  try {
    const keys: unknown = JSON.parse(sessionStorage.getItem(collapsedProjectsKey) ?? "[]");
    if (Array.isArray(keys)) return new Set(keys.filter(key => typeof key === "string"));
  } catch {
    // Storage can be unavailable in a private tab.
  }
  return new Set();
}

function useCollapsedProjects(threads: ThreadItem[], selectedId?: string) {
  const [collapsed, setCollapsed] = useState(readCollapsedProjects);
  const [pending, setPending] = useState(selectedId);
  useKeyChange(selectedId, setPending);

  // A deep link may arrive before its row. Reveal it once, so subsequent
  // polling and clearing a search respect a manual collapse.
  if (pending && pending === selectedId) {
    const selected = threads.find(item => item.session.id === pending);
    if (selected) {
      setPending(undefined);
      const id = selected.session.projectId;
      const key = id ? `project:${id}` : "no-project";
      if (collapsed.has(key)) {
        const next = new Set(collapsed);
        next.delete(key);
        setCollapsed(next);
      }
    }
  }

  useEffect(() => {
    try {
      sessionStorage.setItem(collapsedProjectsKey, JSON.stringify([...collapsed]));
    } catch {
      // Keep the in-memory selection when storage is blocked.
    }
  }, [collapsed]);

  function toggle(key: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  return { collapsed, toggle };
}

/** The thread list's older pages, held by the app's thread query. */
export type ThreadListPaging = {
  folders?: ReturnType<typeof useThreadFolders>["controls"];
  hasMore: boolean;
  loading: boolean;
  failed: boolean;
  loadMore: () => Promise<void> | void;
  refresh?: () => Promise<void>;
};

// The logged-in user's own threads. Each row is a session; the list
// is owner-scoped by the backend, so it only ever shows the current user's
// work. “New thread” starts a fresh thread without archiving the rest.
export function ThreadListPanel({
  account = "",
  workspaceNavigation,
  directoryMode,
  threads,
  threadsLoading = false,
  tasks,
  projects,
  projectsStatus,
  projectsError,
  onRetryProjects,
  query,
  setQuery,
  projectFilter,
  projectFilterOptions,
  onProjectFilterChange,
  kindFilter,
  onKindFilterChange,
  selectedSessionId,
  selectedRunStarting,
  selectedProjectId,
  listOnScreen,
  onSelectThread,
  onSelectProject,
  onCreateProject,
  onNewThread,
  onRenameThread,
  onCloseThread,
  width,
  onResize,
  onResizeActive,
  paging,
}: {
  workspaceNavigation?: ReactNode;
  account?: string;
  directoryMode: "threads" | "projects";
  threads: ThreadItem[];
  threadsLoading?: boolean;
  /** Read with the threads to say which wait on a person — the same rule the
   *  thread's own prompt follows (`threadAwaitsHuman`). */
  tasks: readonly RelayTaskListItem[];
  projects: ProjectRailItem[];
  /** The projects query's state, the same one the detail pane resolves its
   *  loading / error / not-found panes from. The rail must not answer "no
   *  projects yet" for a fetch that has not finished or has failed. */
  projectsStatus: ProjectCollectionStatus;
  projectsError: string;
  onRetryProjects: () => void;
  query: string;
  setQuery: Dispatch<SetStateAction<string>>;
  /** The threads rail's project quick filter; the projects rail ignores it. */
  projectFilter: ThreadProjectFilter;
  projectFilterOptions: readonly ThreadProjectOption[];
  onProjectFilterChange: (filter: ThreadProjectFilter) => void;
  /** The threads rail's task/chat quick filter; the projects rail ignores it. */
  kindFilter: ThreadKindFilter;
  onKindFilterChange: (filter: ThreadKindFilter) => void;
  selectedSessionId: string | undefined;
  selectedRunStarting?: boolean;
  selectedProjectId: string | null;
  /** On a phone, whether this pane is the one showing. A selection outlives
   *  the trip back to the list, so it cannot say. */
  listOnScreen: boolean;
  onSelectThread: (sessionId: string) => void;
  onSelectProject: (projectId: string | null) => void;
  onCreateProject: () => void;
  onNewThread: (projectId?: string | null) => void;
  onRenameThread: (session: RelaySession) => void;
  onCloseThread: (sessionId: string) => void;
  width: number;
  onResize: (width: number, commit: boolean) => void;
  onResizeActive: (active: boolean) => void;
  paging?: ThreadListPaging;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  // Rows are memoized; App rebuilds these handlers on every render.
  const selectThread = useStableCallback(onSelectThread);
  const renameThread = useStableCallback(onRenameThread);
  const closeThread = useStableCallback(onCloseThread);
  // The minute clock, woken early when a queued run's grace ends so the run
  // moves from Running to Queued on time.
  const threadSessions = useMemo(() => threads.map((item) => item.session), [threads]);
  const now = useQueueClock(threadSessions);
  /* Ceiling measured against the live chat column — read once per gesture and
     once per key press, never per pointer move. */
  const listCeiling = useCallback(() => maxThreadListWidth(width, chatColumnWidth(), viewportWidth()), [width]);

  // Anything that narrows the chat column while the list is at a custom width
  // can push it under its floor — a narrowed window, but equally an expanding
  // side rail; give the room back rather than leaving the conversation
  // squeezed. Only ever shrinks — maxThreadListWidth is a ceiling, not a
  // target — and never commits, so a transient squeeze doesn't overwrite the
  // width the user actually chose.
  useChatColumnResize(useCallback(() => {
    const max = maxThreadListWidth(width, chatColumnWidth(), viewportWidth());
    if (width > max) onResize(max, false);
  }, [onResize, width]));

  // The folder hierarchy sorts every project; only the projects rail reads
  // it, and the threads rail renders on every streamed frame.
  const hierarchy = useMemo(
    () => (directoryMode === "projects" ? projectThreadBuckets(threads, projects) : null),
    [directoryMode, projects, threads],
  );
  const projectCount = hierarchy?.projects.length ?? 0;
  const directoryState = projectDirectoryState({
    projectCount,
    collectionStatus: projectsStatus,
    hasQuery: query.trim().length > 0,
  });

  const projectFiltered = directoryMode === "threads" && projectFilter !== THREAD_PROJECT_FILTER_ALL;
  const kindFiltered = kindFilter !== THREAD_KIND_FILTER_ALL;
  const filterCount = Number(projectFiltered) + Number(kindFiltered);
  function resetFilters() {
    if (projectFiltered) onProjectFilterChange(THREAD_PROJECT_FILTER_ALL);
    if (kindFiltered) onKindFilterChange(THREAD_KIND_FILTER_ALL);
  }
  const pins = useProjectPins(account);
  const resetKey = JSON.stringify([projectFilter, kindFilter, query]);
  const localFolders = useFolderPages(resetKey);
  const folders = paging?.folders ?? localFolders;
  const [groupBy, setGroupBy] = useState<"project" | "activity">("project");
  const byProject = directoryMode === "threads" && groupBy === "project";
  const railWindow = useRailWindow(threads, tasks, now, selectedSessionId, resetKey, byProject);
  const { collapsed, toggle } = useCollapsedProjects(threads, directoryMode === "threads" ? selectedSessionId : undefined);
  const listId = useId();
  const forceExpanded = Boolean(query.trim()) || projectFiltered;
  const activityGroups = useMemo(
    () => groupThreadsByActivity(railWindow.groups.idle.items, now),
    [railWindow.groups.idle.items, now],
  );
  const projectFilterChoices = useMemo(() => [
    { value: THREAD_PROJECT_FILTER_ALL, label: t("thread.project_filter_all") },
    ...projectFilterOptions.map((option) => ({
      value: option.value,
      label: option.archived ? t("thread.project_filter_archived", { name: option.name }) : option.name,
    })),
  ], [projectFilterOptions, t]);

  const projectFilterLabel = projectFiltered
    ? projectFilterChoices.find(option => option.value === projectFilter)?.label ?? t("thread.project_filter_label")
    : "";
  const renderThreads = () => {
    const { groups: limited, sentinelRef, limit } = railWindow;
    const sections = [
      { key: "needsYou", tone: "attn", label: t("thread.group_needs_you"), ...limited.needsYou },
      { key: "running", tone: "run", label: t("thread.group_running"), ...limited.running },
      // Admitted but not yet taken by a computer: its own line, so a run that
      // has not started never reads as one that is working.
      { key: "queued", tone: "queued", label: t("thread.group_queued"), ...limited.queued },
      ...Object.entries(activityGroups).map(([key, items]) => ({
        key, tone: "idle" as const, label: t(`thread.activity_group.${key}`), items, total: null,
      })),
    ] as const;
    const displayGroups = byProject
      ? Array.from(groupThreadRowsByProject(sections), ([id, rows]) => ({
          key: id ? `project:${id}` : "no-project", rank: pins.rank(id ?? ""),
          label: id ? rows[0].item.projectName ?? projects.find(project => project.id === id)?.name ?? id
            : t("thread.project_filter_none"),
          tone: undefined, total: paging?.folders?.totals?.[id ?? "none"] ?? rows.length,
          rows: rows.sort((a, b) => b.item.session.updatedAt.localeCompare(a.item.session.updatedAt)),
        })).sort((a, b) => a.rank - b.rank)
      : sections.map(({ items, ...section }) => ({
          ...section, rows: items.map(item => ({ item, tone: section.tone })),
        }));
    return [...displayGroups.map(({ key, tone, label, rows, total }) => {
      if (!rows.length) return null;
      const expanded = !byProject || forceExpanded || !collapsed.has(key);
      const panelId = byProject ? `${listId}-${encodeURIComponent(key)}` : undefined;
      const containsSelected = !expanded && rows.some(({ item }) => item.session.id === selectedSessionId);
      const projectId = rows[0].item.session.projectId;
      const folderId = projectId || "none";
      const shown = byProject ? rows.slice(0, folders.limit(folderId)) : rows;
      // Keep an explicitly opened deep link discoverable without mounting all
      // intervening pages. It rejoins its chronological slot on expansion.
      if (byProject && selectedSessionId && shown.length < rows.length) {
        const selected = rows.find(row => row.item.session.id === selectedSessionId);
        if (selected && !shown.includes(selected)) shown.push(selected);
      }
      const priority = rows.find(row => row.tone === "attn")?.tone ?? rows.find(row => row.tone === "run")?.tone;
      const summary = !expanded && (priority === "attn" || priority === "run")
        ? t(priority === "attn" ? "thread.project_attention" : "thread.project_running", {
            count: rows.filter(row => row.tone === priority).length,
          })
        : null;
      const Mark = key === "no-project" ? ActivityInbox : expanded ? FolderOpen : WorkspaceFolder;
      return (
        <div key={key} className="conversation-group" data-tone={tone} data-folder-group={byProject || undefined}>
          {byProject ? (
            <h3 className="flex items-center">
              <button type="button" className="conversation-folder-toggle flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 text-start"
                aria-expanded={expanded}
                aria-controls={panelId} aria-disabled={forceExpanded || undefined}
                data-contains-selected={containsSelected || undefined}
                onClick={() => { if (!forceExpanded) toggle(key); }}>
                <DisclosureChevron size={ICON.xs} aria-hidden="true"
                  className={`shrink-0 text-muted-foreground transition-transform duration-(--t-fast) ease-(--ease) ${expanded ? "rotate-90" : ""}`} />
                <Mark size={ICON.md} aria-hidden="true" className={key === "no-project" ? "inbox shrink-0 text-muted-foreground" : "shrink-0 text-body"} />
                <span className="strong-caption truncate flex-1 min-w-0" title={label}>{label}</span>
                {summary && (
                  <span className="conversation-status inline-flex items-center gap-1 text-xs tnum" data-tone={priority}>
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                    {summary}
                  </span>
                )}
                <span className="conversation-group-count muted-micro tnum">{total}</span>
              </button>
              {projectId && <ProjectPin id={projectId} name={label} pins={pins} />}
            </h3>
          ) : (
            <div className="conversation-group-label flex items-baseline gap-2 px-1 pb-1.5 text-xs font-medium text-muted-foreground">
              <span className="wrap-anywhere">{label}</span>
              {/* The group's full count, not the mounted rows — the rail mounts a
                  window and grows it as the reader scrolls. */}
              {total !== null && <span className="conversation-group-count muted-micro tnum">{total}</span>}
            </div>
          )}
          <ul id={panelId} className={`conversation-rows min-w-0 list-none p-0 m-0${expanded ? " flex flex-col" : ""}`} aria-label={label} hidden={!expanded}>
            {expanded && shown.map(({ item, tone: rowTone }) => (
              <ThreadRow
                key={item.session.id}
                item={item}
                tone={rowTone}
                groupedByProject={byProject}
                layout="full"
                selected={selectedSessionId === item.session.id}
                runStartingInTranscript={selectedRunStarting && selectedSessionId === item.session.id}
                onSelect={selectThread}
                onRename={renameThread}
                onClose={closeThread}
                now={now}
              />
            ))}
          </ul>
          {byProject && expanded && Math.max(total ?? 0, rows.length) > shown.length && (
            <FolderMore busy={paging?.folders?.busy && rows.length < folders.limit(folderId)} onClick={() => folders.more(folderId)} />
          )}
        </div>
      );
    }),
    limited.hasMore ? <div key={`more-${limit}`} ref={sentinelRef} className="h-1 flex-none" aria-hidden="true" /> : null,
    byProject && paging?.folders?.retry ? (
      <Button key="retry" variant="ghost" onClick={paging.folders.retry}>{t("workspace.retry")}</Button>
    ) : !limited.hasMore && paging?.hasMore && !(byProject && (paging.folders?.totals || paging.folders?.pending))
      ? <OlderThreadsLoader key="older-loader" paging={paging} loadedCount={threads.length} /> : null];
  };

  return (
    // Compact density: the rail is a list layout, so thread and project names
    // sit one rung down (16 → 15px) against their 12px meta — the same
    // treatment the agent roster and teams table get.
    <aside
      id="thread-panel"
      className="thread-panel relative grid min-w-0 min-h-0"
      data-empty={(directoryMode === "projects" && directoryState === "empty") || undefined}
      aria-label={t(directoryMode === "projects" ? "project.projects" : "nav.threads")}
      tabIndex={-1}
      data-density="compact"
    >
      <div className="thread-panel-inner flex flex-col min-w-0 min-h-0">
        {workspaceNavigation}
      {/* Same frame as every other list rail: PageHeader over a
          .list-filter-bar band, each carrying its own hairline. */}
      <PageHeader
        title={directoryMode === "projects" ? t("project.projects") : t("nav.threads")}
        count={directoryMode === "projects"
          ? t("project.count", { count: projectCount })
          : t(paging?.hasMore ? "thread.count_more" : "thread.count", { count: threads.length })}
        titleAs={directoryMode === "projects" && selectedProjectId ? "h2" : "h1"}
        titleVariant="title"
        // On a phone the rail's create joins every other list's in the top
        // bar; an open thread or project replaces this pane, so it stands
        // down then (the project page brings its own create).
        topbarActions={listOnScreen ? true : "inactive"}
        actions={(() => {
          // One plus for both modes — the shared list-header create
          // affordance, in its primary tier (.page-header-icon-action, shell.css).
          const createLabel = directoryMode === "projects" ? t("project.create_action") : t("thread.new_thread");
          return (
            <Button variant="ghost"
              type="button"
              className="page-header-icon-action page-header-icon-action--primary"
              tooltip={createLabel}
              onClick={directoryMode === "projects" ? onCreateProject : () => onNewThread(selectedProjectId)}
            >
              <ActionAdd size={ICON.md} />
            </Button>
          );
        })()}
      />
      <div className={directoryMode === "threads" ? "list-filter-bar flex-wrap" : "list-filter-bar"} data-chips={projectFiltered}>
        <SearchInput
          className="list-filter-search"
          iconSize={ICON.sm}
          label={directoryMode === "projects" ? t("project.search_label") : t("thread.search_label")}
          name="thread-search"
          placeholder={directoryMode === "projects" ? t("project.search_placeholder") : t("thread.search_placeholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {directoryMode === "threads" && (
          <>
            <Popover>
              <PopoverTrigger render={
                <Button type="button" variant="icon" size="icon-sm" className="thread-filter-trigger compact-filter"
                  data-active={filterCount > 0}
                  aria-label={t("thread.filter_count", { count: filterCount })}>
                  <REUI_GLYPHS.ListFilterIcon size={ICON.sm} aria-hidden="true" />
                </Button>
              } />
              <PopoverContent align="end" className="thread-filter-panel" aria-label={t("filters.filters_label")}>
                {!selectedProjectId && (projectFilterOptions.length > 0 || projectFiltered) && (
                  <FilterSelect
                    name="thread-project-filter"
                    label={t("thread.project_filter_label")}
                    value={projectFilter}
                    onValueChange={onProjectFilterChange}
                    options={projectFilterChoices}
                    size="sm"
                  />
                )}
                <Button type="button" variant="ghost" disabled={!filterCount} onClick={resetFilters}>
                  {t("filters.clear_all")}
                </Button>
              </PopoverContent>
            </Popover>
            <div className="thread-list-controls flex w-full flex-wrap items-center justify-between gap-1">
              <div className="view-toggle thread-kind-filter" role="group" aria-label={t("thread.kind_filter_label")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="view-toggle-btn thread-kind-filter-item"
                  data-active={kindFilter === THREAD_KIND_FILTER_ALL}
                  aria-pressed={kindFilter === THREAD_KIND_FILTER_ALL}
                  onClick={() => onKindFilterChange(THREAD_KIND_FILTER_ALL)}>
                  {t("thread.kind_filter_all")}
                </Button>
                {THREAD_KIND_FILTERS.map((kind) => {
                  const active = kindFilter === kind;
                  const Icon = kind === "tasks" ? NavBacklog : NavThreads;
                  return (
                    <Button key={kind} type="button" variant="ghost" size="sm"
                      className="view-toggle-btn thread-kind-filter-item"
                      data-active={active}
                      aria-pressed={active}
                      onClick={() => onKindFilterChange(active ? THREAD_KIND_FILTER_ALL : kind)}>
                      <Icon size={ICON.sm} aria-hidden="true" />
                      {t(`thread.kind_filter_${kind}`)}
                    </Button>
                  );
                })}
              </div>
              <FilterSelect<"project" | "activity">
                name="thread-group-by"
                label={t("issues.group_by")}
                value={groupBy}
                onValueChange={setGroupBy}
                options={[
                  { value: "project", label: t("thread.by_project") },
                  { value: "activity", label: t("thread.by_activity") },
                ]}
                className="thread-group-select border-transparent px-1"
                size="sm"
              />
            </div>
            {projectFiltered && (
              <div className="list-filter-chips thread-filter-chips">
                <Button type="button" variant="ghost" className="min-w-0 max-w-full" aria-label={t("thread.remove_filter", { name: projectFilterLabel })}
                  onClick={() => onProjectFilterChange(THREAD_PROJECT_FILTER_ALL)}>
                  <span className="truncate">{projectFilterLabel}</span>
                  <ActionRemove size={ICON.xs} aria-hidden="true" />
                </Button>
              </div>
            )}
          </>
        )}
      </div>
      {/* A plain scroller, not a second landmark: the enclosing <aside> already
          carries this exact name, and two landmarks with one name are ones a
          screen reader cannot tell apart. */}
      <div
        className={`conversation-list flex flex-1 flex-col min-h-0 overflow-y-auto gap-1 pt-2 px-3 pb-8${directoryMode === "projects" ? " project-directory" : ""}`}
        ref={listRef}
      >
        {directoryMode === "threads" && listOnScreen && paging?.refresh
          ? <PullToRefresh target={listRef} onRefresh={paging.refresh} /> : null}
        {directoryMode === "projects" && hierarchy ? hierarchy.projects.map(({ project }) => {
          const selection = selectedProjectId === project.id ? "selected" : null;
          const memberLabel = t("project.member_count", { count: projectIndexRow(project).memberCount });
          return (
          <section key={project.id} className={`project-folder min-w-0${selection ? ` ${selection}` : ""}${project.archivedAt ? " archived" : ""}`}>
            {/* The folder header is a rail row like any other — `.rail-row` +
                data-selected is the one place the wash and the leading accent
                are defined (tokens/base.css), shared with thread, agent and
                team rows. */}
            <div
              className="project-folder-header rail-row relative flex items-center gap-1"
              data-selected={selection === "selected" ? "true" : "false"}
            >
              <Button
                variant="ghost"
                type="button"
                className="project-folder-select"
                aria-current={selection === "selected" ? "page" : undefined}
                tooltip={`${project.name} · ${memberLabel}`}
                aria-label={`${project.name} · ${memberLabel}`}
                onClick={() => onSelectProject(project.id)}
              >
                <span className="project-folder-icon grid place-items-center" aria-hidden="true"><ProjectMark size={ICON.md} /></span>
                <span className="project-folder-name min-w-0 truncate">{project.name}</span>
                {/* Keep the roster count visible on touch and pointer layouts. */}
                <span className="project-folder-meta min-w-0 overflow-hidden text-ellipsis" aria-hidden="true">
                  {memberLabel}
                </span>
                {/* State only when it adds something. Active is the resting
                    state of nearly every project, so printing it on every row
                    made a column that reads identically all the way down and
                    repeats what the record band says. Same rule the agents
                    roster follows for "ready". */}
                {project.archivedAt || !project.enabled ? (
                  <span className="project-folder-count">
                    {t(project.archivedAt ? "project.state_archived" : "project.state_disabled")}
                  </span>
                ) : null}
              </Button>
            </div>
          </section>
        )}) : renderThreads()}
        {/* The rail is too narrow for a doodle, so the vignette is dropped;
            a filtered-empty list offers no create action, because creating
            would not answer the question the query asked. */}
        {directoryMode === "projects" ? (
          // Loading and error are their own answers here, matching the detail
          // pane beside it — an unfinished or failed fetch is not an empty
          // account, and offering "New project" for one is a lie.
          directoryState === "loading" ? (
            <ListSkeleton label={t("project.loading")} />
          ) : directoryState === "error" ? (
            <RelayEmptyState feature="threads"
              className="conversation-empty"
              title={t("project.load_failed")}
              body={projectsError || t("project.load_failed_body")}
              actions={(
                <Button type="button" variant="outline" onClick={onRetryProjects}>
                  {t("workspace.retry")}
                </Button>
              )}
            />
          ) : directoryState === "filtered-empty" ? (
            <RelayEmptyState feature="threads"
              className="conversation-empty"
              title={t("project.no_matches")}
              actions={<ClearSearchButton onClear={() => setQuery("")} />}
            />
          ) : directoryState === "empty" ? (
            <RelayEmptyState feature="projects"
              className="conversation-empty"
              illustration={<WorkspaceFolder size={ICON.xl} />}
              title={t("project.no_projects")}
              actions={(
                <Button type="button" onClick={() => onCreateProject()}>
                  {t("project.create_action")}
                </Button>
              )}
            />
          ) : null
        ) : threadsLoading && threads.length === 0 ? (
          <ListSkeleton label={t("thread.transcript_loading")} />
        ) : threads.length === 0 && (projectFiltered || kindFilter !== THREAD_KIND_FILTER_ALL) ? (
          <RelayEmptyState feature="threads"
            className="conversation-empty"
            title={query.trim() ? t("thread.no_matches")
              : kindFilter === THREAD_KIND_FILTER_ALL ? t("thread.project_filter_empty")
              : projectFiltered ? t(`thread.project_kind_filter_empty_${kindFilter}`)
              : t(`thread.kind_filter_empty_${kindFilter}`)}
            actions={(
              <Button type="button" variant="outline" onClick={() => {
                setQuery("");
                resetFilters();
              }}>
                {t("thread.kind_filter_clear")}
              </Button>
            )}
          />
        ) : threads.length === 0 ? (
          <RelayEmptyState feature="threads"
            className="conversation-empty"
            title={query.trim() ? t("thread.no_matches") : t("thread.no_threads")}
            actions={query.trim() ? <ClearSearchButton onClear={() => setQuery("")} /> : (
              <Button type="button" className="conversation-new" onClick={() => onNewThread(null)}>
                {t("thread.new_thread")}
              </Button>
            )}
          />
        ) : null}
      </div>
      </div>
      <ResizeHandle
        className="thread-panel-resize"
        label={t("thread.resize_label")}
        width={width}
        min={THREAD_LIST_WIDTH_MIN}
        max={THREAD_LIST_WIDTH_MAX}
        defaultWidth={THREAD_LIST_WIDTH_DEFAULT}
        /* The list sits left of the chat column, so dragging right grows it —
           the mirror of the space panel's leftward drag. */
        grows="inline-end"
        clamp={clampThreadListWidth}
        ceiling={listCeiling}
        onResize={onResize}
        onResizeActive={onResizeActive}
      />
    </aside>
  );
}

/**
 * The rows the threads rail mounts: whole pages, in attention order, grown by
 * a sentinel as it scrolls into view. 400 threads used to mount 400 rows and
 * ~20k DOM nodes. The window always reaches the selected thread, so opening
 * one from a link still shows it highlighted in the rail. It restarts at one
 * page when the reset key changes (search query, quick filters), since a
 * filter is a new list.
 */
function useRailWindow(items: ThreadItem[], tasks: readonly RelayTaskListItem[], now: number, selectedSessionId: string | undefined, resetKey: string, byProject: boolean) {
  const [pages, setPages] = useState(1);
  useKeyChange(resetKey, () => setPages(1));

  // The wait index is the tasks inverted once per task poll; grouping then
  // costs one map lookup per thread per frame instead of a scan of every task.
  const waits = useMemo(() => buildThreadWaitIndex(tasks), [tasks]);
  const groups = useMemo(() => groupThreads(items, waits, now), [items, waits, now]);
  const selectedIndex = useMemo(() => {
    if (!selectedSessionId) return -1;
    return [...groups.needsYou, ...groups.running, ...groups.queued, ...groups.idle]
      .findIndex((item) => item.session.id === selectedSessionId);
  }, [groups, selectedSessionId]);
  const limit = byProject ? items.length : Math.max(pages * RAIL_PAGE_SIZE, railLimitFor(selectedIndex, RAIL_PAGE_SIZE));
  const limited = useMemo(() => limitThreadGroups(groups, limit), [groups, limit]);

  const observer = useRef<IntersectionObserver | null>(null);
  const sentinelRef = useCallback((node: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node || typeof IntersectionObserver === "undefined") return;
    observer.current = new IntersectionObserver(
      (entries) => {
        // A deep-linked selection can extend the mounted window beyond pages.
        // Grow from that effective limit so every intersection reveals rows.
        if (entries.some((entry) => entry.isIntersecting)) {
          setPages((current) => Math.max(current, limit / RAIL_PAGE_SIZE) + 1);
        }
      },
      // Grow a screen early so scrolling never meets the end of the window.
      { root: node.closest(".conversation-list"), rootMargin: "0px 0px 600px 0px" },
    );
    observer.current.observe(node);
  }, [limit]);
  // The sentinel is keyed by the limit, so each growth mounts a fresh node and
  // the observer reports its initial intersection — a sentinel still in range
  // after a page lands grows the window again instead of stalling.
  useEffect(() => () => observer.current?.disconnect(), []);

  return { groups: limited, sentinelRef, limit };
}

/**
 * The rail's last row while older threads are still on the server. It loads
 * the next page on its own as it scrolls into view, and stays a button so a
 * keyboard reader — or a failed request — can ask for the page directly. A
 * filtered rail that leaves it on screen keeps loading, since each page that
 * lands remounts it (keyed by the loaded count).
 */
function OlderThreadsLoader({ paging, loadedCount }: { paging: ThreadListPaging; loadedCount: number }) {
  const { t } = useTranslation();
  const load = useStableCallback(() => { void paging.loadMore(); });
  const autoLoad = !paging.failed;
  const observe = useCallback((node: HTMLButtonElement | null) => {
    if (!node || !autoLoad || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((entry) => entry.isIntersecting)) load(); },
      { root: node.closest(".conversation-list"), rootMargin: "0px 0px 200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [autoLoad, load]);
  return (
    <Button
      key={loadedCount}
      ref={observe}
      type="button"
      variant="ghost"
      size="sm"
      className="flex-none justify-start text-muted-foreground"
      disabled={paging.loading}
      aria-busy={paging.loading || undefined}
      onClick={load}
    >
      {t(paging.loading ? "thread.loading_more" : "thread.load_more")}
    </Button>
  );
}

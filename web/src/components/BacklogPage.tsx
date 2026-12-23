"use client";

import "../styles/features/tasks-workspace.css";
import "../styles/features/backlog.css";
import "../styles/features/backlog-list.css";
import "../styles/features/project-page.css";



import { TASK_FLOW_STAGES, isFlowStage, taskWorkflowStage, type TaskWorkflowStage } from "../lib/taskFlow";
import { ListSkeleton } from "./ListSkeleton";

import { useCallback, useEffect, useMemo, useRef, useState, useEffectEvent } from "react";
import { useTranslation } from "react-i18next";
import { useBatchUpdateTasksMutation, useDeleteTasksMutation } from "../hooks/mutations/useTaskMutations";
import { useInlineTaskEdits } from "../hooks/useInlineTaskEdits";
import { issueAssignmentLabels, useIssuesPage } from "../hooks/useIssuesPage";
import { useBacklogTaskForm } from "../hooks/useBacklogTaskForm";
import { useRecordDrawerMirror } from "../hooks/useRecordDrawerMirror";
import { useUserAgents } from "../hooks/useUserAgents";
import { useTeams } from "../hooks/useTeams";
import { useProjectWorkflowChoices, useStandaloneWorkflowChoices } from "../hooks/useProjectWorkflows";
import { predefinedStyle, projectWorkflowName } from "../lib/workflowSelection";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { PHONE_QUERY } from "./MobileTopbarSlot";
import { useDialogs } from "@/components/ui/DialogProvider";
import { agentReadyForTask, backlogSortColumns, filterTasks, tasksByStatus, type BacklogFilters } from "../lib/backlog";
import { applySort } from "../lib/listSort";
import { DEFAULT_PAGE_SIZE, describePage, LANE_PAGE_SIZE, paginate } from "../lib/pagination";
import { useLanePagination, usePagination } from "../hooks/usePagination";
import { Pagination } from "@/components/ui/Pagination";
import { useListSort } from "../hooks/useListSort";
import { SortMenu } from "@/components/ui/SortMenu";
import { emptyBacklogForm } from "../lib/taskBoardForm";
import { collectTags } from "../lib/taskTags";
import { TaskDrawer } from "./task-board/TaskDrawer";
import { TaskRecordView } from "./task-record/TaskRecordView";
import { taskCreateIntent } from "../lib/taskCreateIntent";
import { BoardEmpty } from "./BoardEmpty";
import { PullToRefresh } from "./PullToRefresh";
import { TaskBoardHeaderActions } from "./TaskBoardHeaderActions";
import { taskAgentDisplayName, taskAssigneeLabel, taskAssigneeRole, teamReady } from "../lib/taskAssignment";
import { type ProjectListItem, type CurrentUser, type DaemonNodeMonitorRecord, type RelaySession, type RelayTaskListItem, type TaskStatus } from "../types";
import { useUrlFilters } from "../hooks/useUrlFilters";
import { writeViewPreference } from "../lib/viewPreference";
import { taskRef } from "../lib/taskRef";
import { taskComputer } from "../lib/workspaceScope";
import { Button } from "@/components/ui/button";
import { UnplacedComputerWork } from "./UnplacedComputerWork";


interface BacklogPageProps {
  /** A closed project shows its work but offers nothing to create or move. */
  readOnly?: boolean;
  projectId?: string;
  computerId?: string;
  projects?: ProjectListItem[];
  onCreateProject?: (onCreated: (id: string) => void) => void;
  /** The task whose record is open, from the project route. */
  recordTaskId?: string | null;
  /** Opens a record; `null` returns to the board. */
  onOpenRecord: (taskId: string | null) => void;
  tasks?: RelayTaskListItem[];
  sessions?: RelaySession[];
  nodes: DaemonNodeMonitorRecord[];
  currentUser: CurrentUser;
  isRefreshing?: boolean;
  /** Omitted where the shell already polls the task list. */
  onRefresh?: () => Promise<void>;
  onOpenThread: (sessionId: string, taskId?: string) => void;
}

import {
  activeFilterCount,
  BACKLOG_FILTER_SPEC,
  VIEW_STORAGE_KEY,
  initialFilters,
  parseBacklogView,
  type BacklogView,
} from "./task-board/backlogVocabulary";
import { TaskStatusNav, BacklogFiltersBar, BacklogViewToggle } from "./task-board/BacklogChrome";
import { BacklogTaskList } from "./task-board/BacklogRecords";
import { BacklogBoard } from "./task-board/BacklogBoard";
import { BatchRecovery, type BatchFailures, type BatchUpdateAction } from "./task-board/BatchFailures";
import { BatchAssigneeMenu, BatchDueMenu, BatchPriorityMenu, BatchStatusMenu, BatchTagsPopover } from "./task-board/BatchTaskActions";
import { TaskSelectAllCheckbox, TaskSelectionBar } from "./task-board/TaskSelection";
import {
  buildAssignmentBatchUpdates,
  buildDueDateBatchUpdates,
  buildPriorityBatchUpdates,
  buildStatusBatchUpdates,
  buildTagBatchUpdates,
} from "../lib/batchTaskActions";
import {
  EMPTY_TASK_SELECTION,
  pruneSelection,
  selectedTasks,
  selectionCheckState,
  selectRange,
  toggleAllSelected,
  toggleSelected,
  type TaskSelection,
} from "../lib/taskSelection";
import { useClientMounted } from "../hooks/useClientMounted";
import { useKeyChange } from "../hooks/useKeyChange";
import { TagFilterContext, useTagFilters } from "./tagFilter";






const NO_TASKS: RelayTaskListItem[] = [];
const NO_SESSIONS: RelaySession[] = [];

export function BacklogPage({ readOnly = false, projectId, computerId, projects = [], onCreateProject, recordTaskId, onOpenRecord, tasks: providedTasks, sessions = NO_SESSIONS, nodes, currentUser, isRefreshing = false, onRefresh, onOpenThread }: BacklogPageProps) {
  const { agents: logicalAgents } = useUserAgents(currentUser.userId);
  const { teams } = useTeams(currentUser.userId);
  const { t } = useTranslation();
  const { announce, confirm } = useDialogs();
  const batchUpdateMutation = useBatchUpdateTasksMutation();
  const deleteTasksMutation = useDeleteTasksMutation();
  const inlineEdits = useInlineTaskEdits({ readOnly });
  /* A phone list is read, not edited in place: rows are stacked and a tap
     opens the record, where every property is a full-size control. Inline
     chips there were 28px targets crowded onto one meta line. */
  const phone = useMediaQuery(PHONE_QUERY);
  // The filters live in the query string, so a filtered board survives
  // opening a record and coming back, and it is a link somebody can paste.
  const [urlFilters, setFilters] = useUrlFilters(initialFilters, BACKLOG_FILTER_SPEC);
  /* Automation runs never reach a project board (projectBoardTasks), so the
     source filter has nothing to split here; a pasted `?source=` is ignored
     rather than emptying the board. */
  const filters = useMemo<BacklogFilters>(() => ({ ...urlFilters, source: "all" }), [urlFilters]);
  const [view, setView] = useState<BacklogView>("list");
  const mounted = useClientMounted();
  useKeyChange(mounted, (isMounted) => {
    if (isMounted) {
      setView(parseBacklogView(null));
    }
  }, { from: false });
  /* The form is a shared controller, not this board's own: the project board
     opens the same record drawer and edits through the same form. */
  const {
    form,
    formBaseline,
    projectChoice,
    setForm,
    open: drawerOpen,
    assignmentFocus,
    saving,
    saveError,
    deleting,
    openForm: openTaskForm,
    editTask,

    release: releaseTaskForm,
    requestClose: closeTaskForm,
    submit: submitTask,
    remove: deleteBacklog,
  } = useBacklogTaskForm({ currentUser, seed: { projectId, computerId }, agents: logicalAgents, teams });
  const [failures, setFailures] = useState<BatchFailures | null>(null);
  const [selection, setSelection] = useState<TaskSelection>(EMPTY_TASK_SELECTION);
  const [batchAction, setBatchAction] = useState<"update" | "delete" | null>(null);
  const deletingSelection = batchAction !== null;
  const selectionAnchorRef = useRef<string | null>(null);
  // Retain the execution record until the drawer has finished closing.
  const recordMirror = useRecordDrawerMirror(recordTaskId ?? null, recordTaskId ?? null);
  const drawerRecordId = recordMirror.record;
  const currentProject = projects.find((project) => project.id === projectId) ?? null;

  /* Sort is applied AFTER filtering, over the one list both views read — the
     board keeps its lanes and reorders WITHIN them, which is the only degree
     of freedom a grouped view has. With no column chosen `applySort` is the
     identity, so the considered default order `filterTasks` produces
     (priority, then due date, then recency) survives untouched until the
     reader asks for something else. */
  const sortColumns = useMemo(
    () => backlogSortColumns((task) => taskAssigneeLabel(task, taskAgentDisplayName(task, logicalAgents, teams), t)),
    [logicalAgents, teams, t],
  );
  const { sort, toggleSort, setSort } = useListSort(sortColumns);
  const { lanePages, setLanePage } = useLanePagination(TASK_FLOW_STAGES);
  const { page, setPage } = usePagination();
  const [unplacedPage, setUnplacedPage] = useState(1);
  const { result, waitingForSearch } = useIssuesPage({
    filters, view, projectId, workspace: { computerId, unplacedPage }, sort, page, lanes: lanePages,
    labels: issueAssignmentLabels(t),
    enabled: mounted && providedTasks === undefined,
  });
  const listRef = useRef<HTMLDivElement>(null);
  const refreshList = providedTasks === undefined
    ? () => result.refetch({ cancelRefetch: false, throwOnError: true }) : onRefresh;
  const response = providedTasks === undefined && !waitingForSearch ? result.data : undefined;
  const resultTags = response?.tags;
  const resultLanes = response?.lanes;
  const resultCounts = response?.sectionCounts;
  const resultPage = response?.page;
  const remote = Boolean(response?.page || response?.lanes);
  const loading = providedTasks === undefined && (waitingForSearch || result.isPending);
  const loadFailed = providedTasks === undefined && !waitingForSearch && result.isError;
  const tasks = providedTasks ?? response?.tasks ?? NO_TASKS;
  const hasCustomWorkflowTask = tasks.some(task =>
    task.assignedWorkflowId && !predefinedStyle(task.assignedWorkflowId) && !task.assignedTeamId && !task.assignedAgentId);
  const workflowChoices = useProjectWorkflowChoices(projectId, Boolean(projectId && hasCustomWorkflowTask));
  const standaloneWorkflowChoices = useStandaloneWorkflowChoices(Boolean(!projectId && hasCustomWorkflowTask));
  const backlogTasks = useMemo(() => remote ? tasks : tasks.filter((task) => !task.deletedAt && !task.isRoutine && !task.sourceRoutineId
    && (!projectId || task.projectId === projectId)
    && (!computerId || taskComputer(task, nodes, sessions) === computerId)), [tasks, remote, projectId, computerId, nodes, sessions]);
  const taskCount = response?.issueCount ?? backlogTasks.length;
  const tagOptions = useMemo(() => resultTags ? collectTags([{ tags: resultTags }]) : collectTags(backlogTasks),
    [backlogTasks, resultTags]);
  const unplaced = response?.unplaced ? describePage(response.unplaced.tasks, response.unplaced, LANE_PAGE_SIZE) : undefined;
  const unplacedTasks = unplaced?.items ?? (computerId && !readOnly && !remote ? tasks.filter(task => {
    if (task.deletedAt || task.projectId || task.computerId || task.sourceRoutineId || task.isRoutine) return false;
    const identity = taskComputer(task, nodes, sessions);
    return !identity || identity === computerId;
  }) : NO_TASKS);
  /* The board's lanes are the status axis, so a status section only narrows
     the list; on the board it would empty every lane but one. Sections are
     stages, matched the way the lanes match; an older `?status=blocked`
     link still narrows to the held tasks it names. */
  const statusFilter = view === "list" ? filters.status : "all";
  const filteredTasks = useMemo(
    () => remote ? backlogTasks : applySort(filterTasks(backlogTasks, { ...filters, status: "all" })
      .filter((task) => statusFilter === "all" || (isFlowStage(statusFilter) ? taskWorkflowStage(task) : task.status) === statusFilter), sortColumns, sort),
    [backlogTasks, filters, statusFilter, sort, sortColumns, remote],
  );
  const grouped = useMemo(() => tasksByStatus(filteredTasks), [filteredTasks]);
  const hasFilterResults = filteredTasks.length > 0;
  const showEmptyBoard = taskCount === 0 || !hasFilterResults;
  // Board pagination stays independent for each status lane.
  const pagedLanes = useMemo(
    () => Object.fromEntries(TASK_FLOW_STAGES.map((status) => [
      status,
      resultLanes ? describePage(grouped[status], resultLanes[status], LANE_PAGE_SIZE)
        : paginate(grouped[status], lanePages[status] ?? 1, LANE_PAGE_SIZE),
    ])) as Record<TaskStatus, ReturnType<typeof paginate<RelayTaskListItem>>>,
    [grouped, lanePages, resultLanes],
  );
  /* Selection follows what is on screen in both views, so "select all" then
     Delete cannot reach a card or row on a lane page the reader never saw. */
  const sectionCounts = useMemo(() => {
    if (resultCounts) return resultCounts;
    const scope = tasksByStatus(filterTasks(backlogTasks, { ...filters, status: "all" }));
    return Object.fromEntries(TASK_FLOW_STAGES.map((status) => [status, scope[status].length])) as Record<TaskWorkflowStage, number>;
  }, [backlogTasks, filters, resultCounts]);
  /* A tag on a row, tile, or the record filters this list by that tag
     (TagFilterContext): from the record it also closes the record. */
  const applyTagFilter = useCallback((tag: string) => {
    setFilters((current) => ({ ...current, tag }));
    setPage(1);
  }, [setFilters, setPage]);
  const closeRecord = useCallback(() => onOpenRecord(null), [onOpenRecord]);
  const tagFilters = useTagFilters(filters.tag, applyTagFilter, closeRecord);
  const listPage = useMemo(() => resultPage ? describePage(filteredTasks, resultPage, DEFAULT_PAGE_SIZE)
    : paginate(filteredTasks, page), [filteredTasks, page, resultPage]);
  const visibleTasks = view === "list" ? listPage.items : TASK_FLOW_STAGES.flatMap((status) => pagedLanes[status].items);
  const visibleIds = useMemo(() => (readOnly ? [] : visibleTasks.map((task) => task.id)), [readOnly, visibleTasks]);
  // Derived, not stored: a task hidden by a filter (or deleted elsewhere) drops
  // out of the selection immediately, so a batch action can never reach a
  // record the board is no longer showing.
  const visibleSelection = useMemo(() => pruneSelection(selection, visibleIds), [selection, visibleIds]);
  const selectedCount = visibleSelection.size;
  const selectedList = useMemo(() => selectedTasks(filteredTasks, visibleSelection), [filteredTasks, visibleSelection]);

  function toggleTaskSelect(taskId: string, shiftKey?: boolean) {
    if (readOnly) return;
    setSelection((current) => shiftKey
      ? selectRange(current, visibleIds, selectionAnchorRef.current, taskId)
      : toggleSelected(current, taskId));
    selectionAnchorRef.current = taskId;
  }

  const openCreate = readOnly ? undefined : () => openTaskForm(emptyBacklogForm(currentUser));

  // The `c` chord and the palette's "New task" land here: the event path
  // covers an already-mounted board, the one-shot flag covers the navigation
  // that mounts it. The form requires a project before creating.
  const openCreateFromIntent = useEffectEvent(() => openTaskForm(emptyBacklogForm(currentUser)));
  useEffect(() => {
    const channel = taskCreateIntent();
    if (!channel) return;
    const openInlineCreate = () => {
      if (channel.consume()) openCreateFromIntent();
    };
    openInlineCreate();
    return channel.subscribe(openInlineCreate);
  }, []);

  async function applyBatchUpdate(action: BatchUpdateAction, targets = selectedList) {
    if (readOnly || targets.length === 0 || deletingSelection) return;
    const plan = action.kind === "status"
      ? buildStatusBatchUpdates(targets, action.status)
      : action.kind === "priority"
        ? buildPriorityBatchUpdates(targets, action.priority)
        : action.kind === "assignment"
          ? buildAssignmentBatchUpdates(targets, action.change)
          : action.kind === "tags"
            ? buildTagBatchUpdates(targets, action.mode, action.tag)
            : action.kind === "dueDate"
              ? buildDueDateBatchUpdates(targets, action.dueDate)
              : { updates: [], skipped: targets.length };
    if (plan.updates.length === 0) return;
    setBatchAction("update");
    try {
      const { succeeded, failed } = await batchUpdateMutation.mutateAsync({ updates: plan.updates });
      setFailures(failed.length ? { failed, update: action } : null);
      if (!failed.length && succeeded.length > 0) {
        const message = action.kind === "status"
          ? t("backlog.toast_bulk_status", { count: succeeded.length, status: t(`backlog.statuses.${action.status}`) })
          : action.kind === "priority"
            ? t("backlog.toast_bulk_priority", { count: succeeded.length, priority: t(`backlog.priorities.${action.priority}`) })
            : action.kind === "assignment"
              ? action.change.kind === "none"
                ? t("backlog.toast_bulk_unassigned", { count: succeeded.length })
                : t("backlog.toast_bulk_assigned", { count: succeeded.length, name: action.label ?? "" })
              : action.kind === "tags"
                ? t(action.mode === "add" ? "backlog.toast_bulk_tag_added" : "backlog.toast_bulk_tag_removed", { count: succeeded.length, tag: action.tag })
                : action.kind === "dueDate"
                  ? action.dueDate
                    ? t("backlog.toast_bulk_due_set", { count: succeeded.length, date: action.dueDate })
                    : t("backlog.toast_bulk_due_cleared", { count: succeeded.length })
                  : "";
        if (message) {
          announce({
            message: plan.skipped > 0 ? `${message} ${t("backlog.toast_bulk_skipped", { count: plan.skipped })}` : message,
            tone: "success",
          });
        }
      }
    } catch {
      // mutation onError surfaces a toast; the selection stays put for a retry.
    } finally {
      setBatchAction(null);
    }
  }

  async function deleteSelectedTasks(targets = selectedTasks(filteredTasks, visibleSelection)) {
    if (readOnly || targets.length === 0 || deletingSelection) return;
    const confirmed = await confirm({
      title: t("backlog.bulk_delete_title", { count: targets.length }),
      message: t("backlog.bulk_delete_body", { count: targets.length }),
      confirmLabel: t("backlog.delete_selected"),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setBatchAction("delete");
    try {
      const { succeeded, failed } = await deleteTasksMutation.mutateAsync({ taskIds: targets.map((task) => task.id) });
      setFailures(failed.length ? { failed } : null);
      // Only the records that actually went are dropped from the selection —
      // whatever refused stays checked so a retry needs no re-picking.
      setSelection((current) => {
        const next = new Set(current);
        for (const id of succeeded) next.delete(id);
        return next;
      });
      if (!failed.length && succeeded.length > 0) {
        announce({ message: t("backlog.toast_bulk_deleted", { count: succeeded.length }), tone: "success" });
      }
    } catch {
      // mutation onError surfaces a toast; the selection stays put for a retry.
    } finally {
      setBatchAction(null);
    }
  }



  function taskAssignmentDisplay(task: RelayTaskListItem): { name?: string; imageUrl?: string | null; ready: boolean } {
    const team = teams.find((candidate) => candidate.id === task.assignedTeamId);
    if (team) {
      return {
        name: team.name,
        imageUrl: team.profileImageUrl,
        ready: teamReady(team),
      };
    }
    if (task.assignedWorkflowId && !task.assignedTeamId && !task.assignedAgentId) {
      const name = (task.projectId
        ? workflowChoices.data?.workflows.find(workflow => workflow.id === task.assignedWorkflowId)?.name
        : standaloneWorkflowChoices.data?.workflows.find(workflow => workflow.id === task.assignedWorkflowId)?.name);
      return { name: projectWorkflowName(task.assignedWorkflowId, t, name), ready: false };
    }
    return {
      name: taskAgentDisplayName(task, logicalAgents, teams),
      imageUrl: task.assignedTeamId ? undefined : logicalAgents.find((agent) => agent.id === task.assignedAgentId)?.profileImageUrl,
      ready: agentReadyForTask(task, nodes, logicalAgents),
    };
  }

  function changeView(next: BacklogView) {
    setView(next);
    writeViewPreference(VIEW_STORAGE_KEY, next);
  }

  // A board drop (mouse, touch, keyboard) and an inline row edit share one
  // commit path, so they agree on which moves are allowed.
  function moveTaskToLane(task: RelayTaskListItem, status: TaskStatus) {
    inlineEdits?.changeStatus(task, status);
  }

  const headerActions = (
    <TaskBoardHeaderActions
      topbar
      leading={<BacklogViewToggle view={view} onChange={changeView} />}
      refreshLabel={t("nav.refresh")}
      createLabel={t("backlog.new_task")}
      isRefreshing={isRefreshing}
      onRefresh={onRefresh ? () => void onRefresh() : undefined}
      onCreate={openCreate}
    />
  );

  /* The board view has no status strip (the lanes are the statuses), so its
     toolbar band held nothing but the view toggle and the plus. Those ride the
     filter toolbar instead whenever it is showing — one band, not two. */
  // Keep filter controls mounted while changing a server-side filter or page.
  const showFilters = taskCount > 0 || (providedTasks === undefined && (loading || loadFailed));
  const statusInFilterBar = phone && view === "list";
  const actionsInFilterBar = (view === "board" || statusInFilterBar) && showFilters;

  return (
    <TagFilterContext value={tagFilters.list}>
      <section
        className="backlog-page backlog-page--project"
        data-view={view}
        aria-label={t("backlog.title")}
      >
        {computerId && !readOnly ? <UnplacedComputerWork computerId={computerId} tasks={unplacedTasks}
          page={unplaced} onPageChange={setUnplacedPage} /> : null}
        <div className="backlog-project-main" ref={listRef}>
          {view === "list" && !waitingForSearch && refreshList
            ? <PullToRefresh target={listRef} onRefresh={refreshList} /> : null}
          {/* The header is controls only: the metrics live on the project's
              Dashboard tab, and on the board the lanes already name each status. */}
          {actionsInFilterBar ? null : (
            <div className="backlog-project-toolbar">
              {view === "list" && !statusInFilterBar ? (
                <div className="backlog-project-status">
                  <TaskStatusNav value={filters.status} counts={providedTasks !== undefined || response ? sectionCounts : undefined}
                    onChange={(status) => { setFilters({ ...filters, status }); setPage(1); }} />
                </div>
              ) : null}
              <div className="backlog-project-actions">{headerActions}</div>
            </div>
          )}

        {showFilters ? (
          <>
            <BacklogFiltersBar
              filters={filters}
              showSource={false}
              includeStatus={statusInFilterBar}
              agents={logicalAgents}
              teams={teams}
              tags={tagOptions}
              onChange={(next) => { setFilters(next); setPage(1); }}
              sortMenu={
                  <SortMenu
                    /* Status belongs to the section navigation. */
                    options={[
                      { key: "title", label: t("backlog.col_task") },
                      { key: "priority", label: t("backlog.priority") },
                      { key: "assignee", label: t("backlog.assignee") },
                      { key: "due", label: t("backlog.due") },
                    ]}
                    sort={sort}
                    onSortChange={setSort}
                    label={t("backlog.sort_label")}
                  />
              }
              actions={actionsInFilterBar ? <div className="backlog-project-actions">{headerActions}</div> : null}
            />
          </>
        ) : null}

        {loadFailed && !response ? (
          <div className="task-project-notice" role="alert">
            <span>{t("issues.load_failed")}</span>
            <Button variant="ghost" onClick={() => void result.refetch()}>{t("workspace.retry")}</Button>
          </div>
        ) : loading ? <ListSkeleton label={t("issues.loading")} /> : showEmptyBoard ? (
          (() => {
            const filtered = activeFilterCount({ ...filters, status: statusInFilterBar ? filters.status : "all" }) > 0 || filters.query.trim().length > 0;
            return (
              <BoardEmpty
                title={filtered ? t("backlog.no_match_title") : t("backlog.no_tasks_title")}
                body={filtered ? t("backlog.no_match_body") : t("backlog.no_tasks_body")}
                createLabel={filtered || !openCreate ? undefined : t("backlog.new_task")}
                onCreate={filtered ? undefined : openCreate}
                clearLabel={filtered ? t("backlog.clear_filters") : undefined}
                onClear={filtered ? () => setFilters({ ...initialFilters, status: statusInFilterBar ? "all" : filters.status }) : undefined}
              />
            );
          })()
        ) : view === "list" ? (
          /* The sidebar owns status; the content stays one flat, sorted list. */
          <div className="backlog-rows" data-density="compact">
            <BacklogTaskList
              tasks={listPage.items}
              sort={sort}
              onSort={toggleSort}
              selectAll={readOnly ? null : (
                <TaskSelectAllCheckbox
                  state={selectionCheckState(visibleSelection, visibleIds)}
                  label={t("backlog.select_all_tasks")}
                  onToggle={() => {
                    selectionAnchorRef.current = null;
                    setSelection((current) => toggleAllSelected(current, visibleIds));
                  }}
                />
              )}
              selectedIds={visibleSelection}
              onToggleSelect={toggleTaskSelect}
              readOnly={readOnly}
              contextFor={(task) => {
                const assignment = taskAssignmentDisplay(task);
                return {
                  project: currentProject,
                  ready: assignment.ready,
                  agentDisplayName: assignment.name,
                  agentImageUrl: assignment.imageUrl,
                };
              }}
              onOpenTask={onOpenRecord}
              edits={phone ? null : inlineEdits}
              roster={{ agents: logicalAgents, teams }}
            />
            <Pagination page={listPage} onPageChange={setPage} label={t("backlog.title")} />
          </div>
        ) : (
          <BacklogBoard
            lanes={pagedLanes}
            laneTotals={sectionCounts}
            cardProps={(task) => {
              const assignment = taskAssignmentDisplay(task);
              return {
                task,
                readOnly,
                selected: visibleSelection.has(task.id),
                onToggleSelect: (shiftKey?: boolean) => toggleTaskSelect(task.id, shiftKey),
                agentDisplayName: assignment.name,
                agentImageUrl: assignment.imageUrl,
                agentRole: taskAssigneeRole(task, logicalAgents),
                ready: assignment.ready,
                onOpen: () => onOpenRecord(task.id),
              };
            }}
            onMoveTask={moveTaskToLane}
            onCreateInLane={readOnly ? undefined : () => openTaskForm(emptyBacklogForm(currentUser))}
            onLanePageChange={setLanePage}
          />
        )}

        <TaskSelectionBar
          count={readOnly ? 0 : selectedCount}
          deleting={deletingSelection}
          moving={batchAction === "update"}
          recovery={<BatchRecovery result={failures} busy={deletingSelection}
            targets={selectedTasks(filteredTasks, visibleSelection)}
            onRetry={tasks => { void (failures?.update ? applyBatchUpdate(failures.update, tasks) : deleteSelectedTasks(tasks)); }}
          />}
          actions={(
            <>
              <BatchStatusMenu tasks={selectedList} disabled={deletingSelection}
                onSelect={(status) => { void applyBatchUpdate({ kind: "status", status }); }} />
              <BatchPriorityMenu tasks={selectedList} disabled={deletingSelection}
                onSelect={(priority) => { void applyBatchUpdate({ kind: "priority", priority }); }} />
              <BatchAssigneeMenu
                tasks={selectedList}
                projects={projects}
                agents={logicalAgents}
                teams={teams}
                assigneeUserId={currentUser.userId ?? currentUser.username}
                disabled={deletingSelection}
                onSelect={(change, label) => { void applyBatchUpdate({ kind: "assignment", change, label }); }}
              />
              <BatchTagsPopover
                tasks={selectedList}
                suggestions={tagOptions}
                disabled={deletingSelection}
                onSelect={(mode, tag) => { void applyBatchUpdate({ kind: "tags", mode, tag }); }}
              />
              <BatchDueMenu
                tasks={selectedList}
                disabled={deletingSelection}
                onSelect={(dueDate) => { void applyBatchUpdate({ kind: "dueDate", dueDate }); }}
              />
            </>
          )}
          deleteLabel={t("backlog.delete_selected")}
          onDelete={() => { void deleteSelectedTasks(); }}
          onClear={() => { selectionAnchorRef.current = null; setFailures(null); setSelection(EMPTY_TASK_SELECTION); }}
        />

        </div>

        {/* Execution opens over the list; editing uses a second drawer layer. */}
        {drawerRecordId ? (
          <TagFilterContext value={tagFilters.record}>
            <TaskRecordView
              taskId={drawerRecordId}
              /* Inside a project `?tab=` is the project's own tab strip. */
              tabSearchKey={projectId ? "recordTab" : "tab"}
              currentUser={currentUser}
              tasks={tasks}
              compactList={providedTasks === undefined}
              drawer={{
                open: Boolean(recordTaskId),
                onClose: () => onOpenRecord(null),
                onClosed: recordMirror.release,
              }}
              onEdit={editTask}
              onOpenThread={(sessionId) => onOpenThread(sessionId, drawerRecordId)}
              onOpenRecord={(nextId) => onOpenRecord(nextId)}
              onDeleted={() => onOpenRecord(null)}
            />
        </TagFilterContext>
        ) : null}

        {form ? (
          <TaskDrawer
            open={drawerOpen}
            form={form}
            formBaseline={formBaseline}
            logicalAgents={logicalAgents}
            projects={projects}
            projectChoice={form?.id ? projectChoice : "locked"}
            tagSuggestions={tagOptions}
            onCreateProject={onCreateProject ? () => onCreateProject((id) => setForm((current) => current ? { ...current, projectId: id } : current)) : undefined}
            teams={teams}
            saving={saving}
            saveError={saveError}
            deleting={deleting}
            initialFocus={assignmentFocus ? "assignment" : "title"}
            title={form.id ? t("backlog.edit_task") : t("backlog.new_task")}
            subtitle={form.id ? taskRef({ id: form.id, number: form.number }) : t("backlog.new_task_id")}
            onClose={() => { void closeTaskForm(); }}
            onClosed={releaseTaskForm}
            onChange={(next) => {
              if (next.variant === "backlog") setForm(next);
            }}
            onSubmit={(event) => void submitTask(event)}
            onDelete={form.id ? () => { void deleteBacklog(); } : undefined}
            layer={drawerRecordId ? 1 : 0}
          />
        ) : null}
      </section>
    </TagFilterContext>
  );
}

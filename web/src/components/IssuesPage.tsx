"use client";

import "../styles/features/tasks-workspace.css";
import "../styles/features/backlog.css";


import "../styles/features/issues.css";
import "../styles/features/backlog-list.css";


import { SectionShell, SectionRailPanel } from "./SectionShell";
import { ListSkeleton } from "./ListSkeleton";
import { useCallback, memo, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useBatchUpdateTasksMutation, useUpdateTaskMutation, useDeleteTasksMutation } from "../hooks/mutations/useTaskMutations";
import { useIssuesPage } from "../hooks/useIssuesPage";
import { useInlineTaskEdits } from "../hooks/useInlineTaskEdits";
import { projectReadOnly } from "../lib/projectPage";
import { useBacklogTaskForm } from "../hooks/useBacklogTaskForm";
import { useRecordDrawerMirror } from "../hooks/useRecordDrawerMirror";
import { useUserAgents } from "../hooks/useUserAgents";
import { useTeams } from "../hooks/useTeams";
import { useProjectWorkflowChoices, useStandaloneWorkflowChoices } from "../hooks/useProjectWorkflows";
import { predefinedStyle, projectWorkflowName } from "../lib/workflowSelection";
import { useUrlFilters } from "../hooks/useUrlFilters";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { useLanePagination, usePagination } from "../hooks/usePagination";
import { useClientMounted } from "../hooks/useClientMounted";
import { useKeyChange } from "../hooks/useKeyChange";
import { useListSort } from "../hooks/useListSort";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { PHONE_QUERY } from "./MobileTopbarSlot";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Button } from "@/components/ui/button";
import { Pagination } from "@/components/ui/Pagination";
import { SortMenu } from "@/components/ui/SortMenu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { agentReadyForTask, filterTasks, isoToday, tasksByStatus } from "../lib/backlog";
import { applySort } from "../lib/listSort";
import { describePage, LANE_PAGE_SIZE, paginate, type Page } from "../lib/pagination";
import { TASK_FLOW_STAGES, type TaskWorkflowStage } from "../lib/taskFlow";
import { writeViewPreference } from "../lib/viewPreference";
import {
  DEFAULT_ISSUE_GROUPING,
  DEFAULT_ISSUE_QUEUE,
  ISSUE_GROUPINGS,
  groupIssues,
  issueNeedsProject,
  issueQueueCounts,
  issueSortColumns,
  issuesInQueue,
  parseIssueGroupBy,
  parseIssueQueue,
  type IssueGroupBy,
  type IssueGroupLabels,
} from "../lib/issueQueues";
import { emptyBacklogForm } from "../lib/taskBoardForm";
import { collectTags } from "../lib/taskTags";
import { taskCreateIntent } from "../lib/taskCreateIntent";
import { taskAgentDisplayName, taskAssigneeLabel, taskAssigneeRole, teamReady } from "../lib/taskAssignment";
import { taskRef } from "../lib/taskRef";
import {
  buildAssignmentBatchUpdates,
  buildDueDateBatchUpdates,
  buildPriorityBatchUpdates,
  buildStatusBatchUpdates,
  buildTagBatchUpdates,
} from "../lib/batchTaskActions";
import {
  batchOutcome,
  EMPTY_TASK_SELECTION,
  pruneSelection,
  selectedTasks,
  selectionCheckState,
  selectRange,
  toggleAllSelected,
  toggleSelected,
  type TaskSelection,
} from "../lib/taskSelection";
import { PageHeader } from "./PageHeader";
import { ICON, NavProjects } from "./icons";
import { PullToRefresh } from "./PullToRefresh";
import { BoardEmpty } from "./BoardEmpty";
import { TaskBoardHeaderActions } from "./TaskBoardHeaderActions";
import { TaskDrawer } from "./task-board/TaskDrawer";
import { TaskRecordView } from "./task-record/TaskRecordView";
import { BacklogFiltersBar, BacklogViewToggle } from "./task-board/BacklogChrome";
import { BacklogBoard } from "./task-board/BacklogBoard";
import { BatchRecovery, type BatchFailures, type BatchUpdateAction } from "./task-board/BatchFailures";
import { BatchAssigneeMenu, BatchDueMenu, BatchPriorityMenu, BatchStatusMenu, BatchTagsPopover } from "./task-board/BatchTaskActions";
import { TaskSelectAllCheckbox, TaskSelectionBar } from "./task-board/TaskSelection";
import {
  activeFilterCount,
  BACKLOG_FILTER_SPEC,
  ISSUES_VIEW_STORAGE_KEY,
  initialFilters,
  parseBacklogView,
  type BacklogView,
} from "./task-board/backlogVocabulary";
import { IssueQueueNav } from "./issues/IssueQueueNav";
import { IssuesTable, type IssueRowContext } from "./issues/IssuesTable";
import type { CurrentUser, DaemonNodeMonitorRecord, ProjectListItem, RelayTaskListItem } from "../types";
import { TagFilterContext, useTagFilters } from "./tagFilter";

type Lanes = Record<TaskWorkflowStage, Page<RelayTaskListItem>>;

/** A table read across projects wants more rows per page than a board lane. */
const ISSUE_PAGE_SIZE = 50;
const NO_TASKS: RelayTaskListItem[] = [];

/**
 * Issues: every piece of work, across every project, as one table.
 *
 * A project's Tasks tab is where its work is planned and run; this page is
 * where it is found and triaged. So the rail is queues ("needs me",
 * "untriaged", "blocked"…) rather than a status board, the table groups by
 * project, status, or assignee, and the batch action that matters here —
 * moving intake into a project — sits beside delete.
 *
 * The board view lays the same queue out in the project board's five lanes,
 * so a queue ("running", "untriaged"…) can be read as a pipeline too. A drop
 * takes the same commit path as a project board's; a card from a closed
 * project stays where it is.
 *
 * An issue can be filed with no project. It is intake: it takes no agent or
 * team and never runs (the server refuses both) until triage moves it into a
 * project. See lib/issueQueues and backend/relay/tasks/issue_triage.py.
 */
function IssuesPageView({
  projects,
  projectNotice,
  onCreateProject,
  recordTaskId,
  onOpenRecord,
  tasks: providedTasks,
  nodes,
  currentUser,
  isRefreshing = false,
  onRefresh,
  onOpenThread,
}: {
  projects: ProjectListItem[];
  projectNotice?: ReactNode;
  onCreateProject?: (onCreated: (id: string) => void) => void;
  /** The issue whose record is open, from `/tasks/<id>`. */
  recordTaskId?: string | null;
  onOpenRecord: (taskId: string | null) => void;
  tasks?: RelayTaskListItem[];
  nodes: DaemonNodeMonitorRecord[];
  currentUser: CurrentUser;
  isRefreshing?: boolean;
  onRefresh?: () => Promise<void>;
  onOpenThread: (sessionId: string, taskId?: string) => void;
}) {
  const { t } = useTranslation();
  const { announce, confirm } = useDialogs();
  const batchUpdateMutation = useBatchUpdateTasksMutation();
  const updateTaskMutation = useUpdateTaskMutation();
  const deleteTasksMutation = useDeleteTasksMutation();
  const inlineEdits = useInlineTaskEdits();
  /* A phone list is read, not edited in place: rows are stacked and a tap
     opens the record, where every property is a full-size control. Inline
     chips there were 28px targets crowded onto one meta line. */
  const phone = useMediaQuery(PHONE_QUERY);
  const { agents: logicalAgents } = useUserAgents(currentUser.userId);
  const { teams } = useTeams(currentUser.userId);

  // Every control is URL state, so a triage view is a link somebody can paste.
  const [filters, setFilters] = useUrlFilters(initialFilters, BACKLOG_FILTER_SPEC);
  const [queue, setQueue] = useUrlSearchState("queue", DEFAULT_ISSUE_QUEUE, parseIssueQueue,
    (value) => (value === DEFAULT_ISSUE_QUEUE ? null : value));
  const [groupBy, setGroupBy] = useUrlSearchState<IssueGroupBy>("group", DEFAULT_ISSUE_GROUPING, parseIssueGroupBy,
    (value) => (value === DEFAULT_ISSUE_GROUPING ? null : value));
  const [projectFilter, setProjectFilter] = useUrlSearchState<string | null>("project", null,
    (value) => value || null, (value) => value);
  const { page, setPage } = usePagination();
  /* A tag on a row, tile, or the record filters this list by that tag
     (TagFilterContext): from the record it also closes the record. */
  const applyTagFilter = useCallback((tag: string) => {
    setFilters((current) => ({ ...current, tag }));
    setPage(1);
  }, [setFilters, setPage]);
  const closeRecord = useCallback(() => onOpenRecord(null), [onOpenRecord]);
  const tagFilters = useTagFilters(filters.tag, applyTagFilter, closeRecord);
  const { lanePages, setLanePage } = useLanePagination(TASK_FLOW_STAGES);
  const [view, setView] = useState<BacklogView>("list");
  // Deterministic first render; the stored preference is browser-only.
  const mounted = useClientMounted();
  useKeyChange(mounted, (isMounted) => {
    if (isMounted) {
      setView(parseBacklogView(null, ISSUES_VIEW_STORAGE_KEY));
    }
  }, { from: false });
  const board = view === "board";

  const standaloneWorkflowChoices = useStandaloneWorkflowChoices(true);
  const {
    form, formBaseline, setForm, open: drawerOpen, assignmentFocus, saving, saveError, deleting, projectChoice,
    openForm, editTask, release, requestClose, submit, remove,
  } = useBacklogTaskForm({
    currentUser,
    allowIntake: true,
    agents: logicalAgents,
    teams,
    standaloneWorkflows: standaloneWorkflowChoices.data?.workflows,
  });
  const recordMirror = useRecordDrawerMirror(recordTaskId ?? null, recordTaskId ?? null);
  const drawerRecordId = recordMirror.record;
  const [failures, setFailures] = useState<BatchFailures | null>(null);
  const [selection, setSelection] = useState<TaskSelection>(EMPTY_TASK_SELECTION);
  const [batchAction, setBatchAction] = useState<"move" | "update" | "delete" | null>(null);
  const batchBusy = batchAction !== null;
  const selectionAnchorRef = useRef<string | null>(null);

  const projectName = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return (id: string) => names.get(id) ?? id;
  }, [projects]);
  const labels = useMemo<IssueGroupLabels>(() => ({
    project: projectName,
    assignee: (task) => taskAssigneeLabel(task, taskAgentDisplayName(task, logicalAgents, teams), t),
  }), [projectName, logicalAgents, teams, t]);
  const sortColumns = useMemo(() => issueSortColumns(labels), [labels]);
  const { sort, toggleSort, setSort } = useListSort(sortColumns);
  const { result: issuePage, waitingForSearch } = useIssuesPage({
    filters, view, queue, group: groupBy, projectId: projectFilter, sort, page, lanes: lanePages,
    labels: {
      missingAgent: t("backlog.assignment_unavailable_agent"), missingTeam: t("backlog.assignment_unavailable_team"),
      workflow: t("workflow.assigned_workflow"), unassigned: t("backlog.unassigned"),
    },
    enabled: mounted && providedTasks === undefined,
  });
  const listRef = useRef<HTMLDivElement>(null);
  const refreshList = providedTasks === undefined
    ? () => issuePage.refetch({ cancelRefetch: false, throwOnError: true }) : onRefresh;
  const response = waitingForSearch ? undefined : issuePage.data;
  const resultTags = response?.tags;
  const resultPage = response?.page;
  const resultGroupTotals = response?.groupTotals;
  const resultLanes = response?.lanes;
  const remote = response?.page !== undefined || response?.lanes !== undefined;
  const tasks = providedTasks ?? response?.tasks ?? NO_TASKS;
  const hasProjectWorkflowTask = tasks.some(task => Boolean(task.projectId && task.assignedWorkflowId && !predefinedStyle(task.assignedWorkflowId) && !task.assignedTeamId && !task.assignedAgentId));
  const projectWorkflowChoices = useProjectWorkflowChoices(undefined, hasProjectWorkflowTask);
  const loading = providedTasks === undefined && (waitingForSearch || issuePage.isPending);
  const loadFailed = providedTasks === undefined && !waitingForSearch && issuePage.isError;

  /* Archived projects are closed rooms; their work leaves the global view
     unless someone asks for that project by name. */
  const issues = useMemo(() => {
    if (remote) return tasks;
    const archived = new Set(projects.filter((project) => project.archivedAt).map((project) => project.id));
    return tasks.filter((task) => !task.deletedAt && !task.isRoutine
      && (!task.projectId || !archived.has(task.projectId) || task.projectId === projectFilter));
  }, [tasks, projects, projectFilter, remote]);
  const tagOptions = useMemo(() => resultTags ? collectTags([{ tags: resultTags }]) : collectTags(issues), [issues, resultTags]);
  const queueContext = useMemo(
    () => ({ userId: currentUser.userId ?? "", today: isoToday() }),
    [currentUser.userId],
  );
  const scoped = useMemo(() => remote ? issues : filterTasks(issues, { ...filters, status: "all" })
    .filter((task) => !projectFilter || task.projectId === projectFilter), [issues, filters, projectFilter, remote]);
  const countsKnown = providedTasks !== undefined || !!response;
  const counts = useMemo(() => countsKnown
    ? response?.counts ?? issueQueueCounts(scoped, queueContext)
    : undefined, [countsKnown, response?.counts, scoped, queueContext]);
  const visible = useMemo(
    () => remote ? scoped : applySort(issuesInQueue(scoped, queue, queueContext), sortColumns, sort),
    [scoped, queue, queueContext, sortColumns, sort, remote],
  );
  const listPage = useMemo(() => resultPage
    ? describePage(visible, resultPage, ISSUE_PAGE_SIZE)
    : paginate(visible, page, ISSUE_PAGE_SIZE), [visible, page, resultPage]);
  const groups = useMemo(() => groupIssues(listPage.items, groupBy, labels), [listPage.items, groupBy, labels]);
  const groupTotals = useMemo(
    () => resultGroupTotals ? new Map(Object.entries(resultGroupTotals))
      : new Map(groupIssues(visible, groupBy, labels).map((group) => [group.key, group.tasks.length])),
    [visible, groupBy, labels, resultGroupTotals],
  );
  /* On the board the lanes are the grouping and each lane pages on its own;
     the table's grouping and page cursor do not apply there. */
  const laneTasks = useMemo(() => tasksByStatus(visible), [visible]);
  const pagedLanes = useMemo(
    () => Object.fromEntries(TASK_FLOW_STAGES.map((status) => [
      status,
      resultLanes ? describePage(laneTasks[status], resultLanes[status], LANE_PAGE_SIZE)
        : paginate(laneTasks[status], lanePages[status] ?? 1, LANE_PAGE_SIZE),
    ])) as Lanes,
    [laneTasks, lanePages, resultLanes],
  );
  /* Selection follows what is on screen in either view, so "select all" then
     Delete cannot reach a card on a lane page the reader never saw. */
  const onScreen = useMemo(
    () => (board ? TASK_FLOW_STAGES.flatMap((status) => pagedLanes[status].items) : listPage.items),
    [board, pagedLanes, listPage.items],
  );
  const visibleIds = useMemo(() => {
    const readOnlyProjects = new Set(
      projects.filter((project) => projectReadOnly(project)).map((project) => project.id),
    );
    return onScreen
      .filter((task) => !task.projectId || !readOnlyProjects.has(task.projectId))
      .map((task) => task.id);
  }, [onScreen, projects]);
  const visibleSelection = useMemo(() => pruneSelection(selection, visibleIds), [selection, visibleIds]);
  const selected = useMemo(() => selectedTasks(onScreen, visibleSelection), [onScreen, visibleSelection]);
  const movable = selected.filter((task) => issueNeedsProject(task) && task.status !== "done");
  const openProjects = projects.filter((project) => project.enabled && !project.archivedAt);

  function toggleTaskSelect(taskId: string, shiftKey?: boolean): void {
    setSelection((current) => shiftKey
      ? selectRange(current, visibleIds, selectionAnchorRef.current, taskId)
      : toggleSelected(current, taskId));
    selectionAnchorRef.current = taskId;
  }

  const openCreate = () => openForm({ ...emptyBacklogForm(currentUser), projectId: projectFilter ?? undefined });

  const openCreateFromIntent = useEffectEvent(() => openCreate());

  // The `c` chord and the palette's "New issue" land here, as on the old board.
  useEffect(() => {
    const channel = taskCreateIntent();
    if (!channel) return;
    const consume = () => { if (channel.consume()) openCreateFromIntent(); };
    consume();
    return channel.subscribe(consume);
  }, []);

  function rowContext(task: RelayTaskListItem): IssueRowContext {
    const team = teams.find((candidate) => candidate.id === task.assignedTeamId);
    const taskProject = projects.find((project) => project.id === task.projectId) ?? null;
    if (!team && task.assignedWorkflowId && !task.assignedAgentId) {
      const customName = task.projectId
        ? projectWorkflowChoices.data?.workflows.find((wf) => wf.id === task.assignedWorkflowId)?.name
        : standaloneWorkflowChoices.data?.workflows.find((wf) => wf.id === task.assignedWorkflowId)?.name;
      return {
        projectName: task.projectId ? projectName(task.projectId) : undefined,
        readOnly: projectReadOnly(taskProject),
        project: taskProject,
        ready: false,
        agentDisplayName: projectWorkflowName(task.assignedWorkflowId, t, customName),
        agentImageUrl: undefined,
      };
    }
    return {
      projectName: task.projectId ? projectName(task.projectId) : undefined,
      readOnly: projectReadOnly(taskProject),
      project: taskProject,
      ready: team ? teamReady(team) : agentReadyForTask(task, nodes, logicalAgents),
      agentDisplayName: team?.name ?? taskAgentDisplayName(task, logicalAgents, teams),
      agentImageUrl: team
        ? team.profileImageUrl
        : logicalAgents.find((agent) => agent.id === task.assignedAgentId)?.profileImageUrl,
    };
  }

  function changeView(next: BacklogView): void {
    setView(next);
    writeViewPreference(ISSUES_VIEW_STORAGE_KEY, next);
  }

  // A closed project's work is shown, never moved.
  function moveTaskToLane(task: RelayTaskListItem, status: TaskWorkflowStage): void {
    if (rowContext(task).readOnly) return;
    inlineEdits?.changeStatus(task, status);
  }

  function dropFromSelection(ids: readonly string[]): void {
    setSelection((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
  }

  async function applyBatchUpdate(action: BatchUpdateAction, targets = selected): Promise<void> {
    if (!targets.length || batchBusy) return;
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
    if (!plan.updates.length) return;
    setBatchAction("update");
    try {
      const { succeeded, failed } = await batchUpdateMutation.mutateAsync({ updates: plan.updates });
      setFailures(failed.length ? { failed, update: action } : null);
      if (!failed.length && succeeded.length) {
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
      // The mutation's onError toasts; the selection stays for a retry.
    } finally {
      setBatchAction(null);
    }
  }

  async function moveSelected(projectId: string, targets = movable): Promise<void> {
    if (!targets.length || batchBusy) return;
    setBatchAction("move");
    try {
      const results = await Promise.allSettled(targets.map((task) =>
        updateTaskMutation.mutateAsync({ taskId: task.id, input: { projectId }, batchMove: true })));
      const { succeeded, failed } = batchOutcome(targets.map(task => task.id), results);
      dropFromSelection(succeeded);
      setFailures(failed.length ? { failed, projectId } : null);
      if (failed.length) {
        announce({ message: t("issues.move_failed", { moved: succeeded.length, failed: failed.length }), tone: "error" });
      } else {
        announce({ message: t("issues.toast_moved", { count: succeeded.length, project: projectName(projectId) }), tone: "success" });
      }
    } finally {
      setBatchAction(null);
    }
  }

  async function deleteSelected(targets = selected): Promise<void> {
    if (!targets.length || batchBusy) return;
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
      dropFromSelection(succeeded);
      if (!failed.length && succeeded.length) announce({ message: t("backlog.toast_bulk_deleted", { count: succeeded.length }), tone: "success" });
    } catch {
      // The mutation's onError toasts; the selection stays for a retry.
    } finally {
      setBatchAction(null);
    }
  }

  const filtered = activeFilterCount({ ...filters, status: "all" }) > 0
    || filters.query.trim().length > 0
    || Boolean(projectFilter);
  const projectField = {
    field: {
      id: "project",
      label: t("project.projects"),
      kind: "select" as const,
      icon: <NavProjects size={ICON.sm} />,
      options: projects.filter((project) => !project.archivedAt || project.id === projectFilter)
        .map((project) => ({ value: project.id, label: project.name })),
    },
    value: projectFilter ?? "",
    onChange: (id: string) => { setProjectFilter(id || null); setPage(1); },
  };
  const creatable = queue === "open" || queue === "untriaged";

  return (
    <TagFilterContext value={tagFilters.list}>
      <SectionShell storageScope="tasks" id="backlog-panel" className="backlog-page issues-page sec-shell" data-view={view} aria-label={t("issues.title")} tabIndex={-1}>
        <SectionRailPanel>
          <PageHeader title={t("issues.title")} titleAs="h1"
            count={!countsKnown ? undefined : t("issues.sub", { count: response?.issueCount ?? issues.length })} titleVariant="title" />
          <IssueQueueNav phone={phone} value={queue} counts={counts} onChange={(next) => { setQueue(next); setPage(1); }} />
        </SectionRailPanel>
        <div className="sec-main" ref={listRef}>
          {!board && !waitingForSearch && refreshList
            ? <PullToRefresh target={listRef} onRefresh={refreshList} /> : null}
          <PageHeader
            title={t(`issues.queues.${queue}`)}
            titleAs="h2"
            titleVariant="title"
            topbarActions
            actions={(
              <TaskBoardHeaderActions
                leading={<BacklogViewToggle view={view} onChange={changeView} />}
                refreshLabel={t("nav.refresh")}
                createLabel={t("issues.new_issue")}
                isRefreshing={isRefreshing}
                onRefresh={onRefresh ? () => void onRefresh() : undefined}
                onCreate={openCreate}
              />
            )}
          />
          {projectNotice}
          {loadFailed ? (
            <div className="task-project-notice" role="alert">
              <span>{t("issues.load_failed")}</span>
              <Button variant="ghost" onClick={() => void issuePage.refetch()}>{t("workspace.retry")}</Button>
            </div>
          ) : null}
          <BacklogFiltersBar
            filters={filters}
            extraField={projectField}
            agents={logicalAgents}
            teams={teams}
            tags={tagOptions}
            onChange={(next) => { setFilters(next); setPage(1); }}
            sortMenu={(
              <>
                {board ? null : <Select value={groupBy} onValueChange={(value) => { if (value) setGroupBy(parseIssueGroupBy(value)); }}>
                  <SelectTrigger className="issues-group-by" aria-label={t("issues.group_by")}>
                    <SelectValue>{(value: IssueGroupBy) => t("issues.group_by_value", { value: t(`issues.groupings.${value}`) })}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ISSUE_GROUPINGS.map((value) => (
                      <SelectItem key={value} value={value}>{t(`issues.groupings.${value}`)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>}
                <SortMenu
                  options={[
                    { key: "title", label: t("issues.col_issue") },
                    /* On the board the lanes already are the status order. */
                    ...(board ? [] : [{ key: "status" as const, label: t("backlog.status") }]),
                    { key: "project", label: t("issues.col_project") },
                    { key: "priority", label: t("backlog.priority") },
                    { key: "assignee", label: t("backlog.assignee") },
                    { key: "due", label: t("backlog.due") },
                    { key: "updated", label: t("issues.col_updated"), defaultDirection: "desc" },
                  ]}
                  sort={sort}
                  onSortChange={setSort}
                  label={t("backlog.sort_label")}
                />
              </>
            )}
          />

          {loading ? <ListSkeleton label={t("issues.loading")} />
          : loadFailed && !response ? null
          : visible.length === 0 ? (
            <BoardEmpty
              title={filtered ? t("backlog.no_match_title") : t(`issues.empty.${queue}`)}
              body={filtered ? t("backlog.no_match_body") : t("issues.empty_body")}
              createLabel={filtered || !creatable ? undefined : t("issues.new_issue")}
              onCreate={filtered || !creatable ? undefined : openCreate}
              clearLabel={filtered ? t("backlog.clear_filters") : undefined}
              onClear={filtered ? () => { setFilters(initialFilters); setProjectFilter(null); } : undefined}
            />
          ) : board ? (
            <BacklogBoard
              lanes={pagedLanes}
              laneTotals={Object.fromEntries(TASK_FLOW_STAGES.map((status) => [status, pagedLanes[status].total])) as Record<TaskWorkflowStage, number>}
              cardProps={(task) => {
                const context = rowContext(task);
                return {
                  task,
                  projectName: context.projectName,
                  readOnly: context.readOnly,
                  selected: visibleSelection.has(task.id),
                  onToggleSelect: (shiftKey?: boolean) => toggleTaskSelect(task.id, shiftKey),
                  agentDisplayName: context.agentDisplayName,
                  agentImageUrl: context.agentImageUrl,
                  agentRole: taskAssigneeRole(task, logicalAgents),
                  ready: context.ready,
                  onOpen: () => onOpenRecord(task.id),
                };
              }}
              onMoveTask={moveTaskToLane}
              onCreateInLane={creatable
                ? () => openForm({ ...emptyBacklogForm(currentUser), projectId: projectFilter ?? undefined })
                : undefined}
              onLanePageChange={setLanePage}
            />
          ) : (
            <div className="backlog-rows issues-rows" data-density="compact">
              <IssuesTable
                groups={groups}
                groupBy={groupBy}
                groupTotals={groupTotals}
                sort={sort}
                onSort={toggleSort}
                selectAll={(
                  <TaskSelectAllCheckbox
                    state={selectionCheckState(visibleSelection, visibleIds)}
                    label={t("issues.select_all")}
                    onToggle={() => {
                      selectionAnchorRef.current = null;
                      setSelection((current) => toggleAllSelected(current, visibleIds));
                    }}
                  />
                )}
                selectedIds={visibleSelection}
                onToggleSelect={toggleTaskSelect}
                contextFor={rowContext}
                onOpenIssue={onOpenRecord}
                edits={phone ? null : inlineEdits}
                roster={{ agents: logicalAgents, teams }}
              />
              <Pagination page={listPage} onPageChange={setPage} label={t("issues.title")} />
            </div>
          )}

          <TaskSelectionBar
            count={visibleSelection.size}
            deleting={batchBusy}
            moving={batchAction === "move" || batchAction === "update"}
            deleteLabel={t("backlog.delete_selected")}
            onDelete={() => { void deleteSelected(); }}
            onClear={() => { selectionAnchorRef.current = null; setFailures(null); setSelection(EMPTY_TASK_SELECTION); }}
            recovery={<BatchRecovery result={failures} busy={batchBusy}
              targets={failures?.projectId ? movable : selected}
              destination={openProjects.find(project => project.id === failures?.projectId)?.name}
              onRetry={tasks => {
                void (failures?.projectId
                  ? moveSelected(failures.projectId, tasks)
                  : failures?.update
                    ? applyBatchUpdate(failures.update, tasks)
                    : deleteSelected(tasks));
              }}
            />}
            actions={(
              <>
                <BatchStatusMenu tasks={selected} disabled={batchBusy}
                  onSelect={(status) => { void applyBatchUpdate({ kind: "status", status }); }} />
                <BatchPriorityMenu tasks={selected} disabled={batchBusy}
                  onSelect={(priority) => { void applyBatchUpdate({ kind: "priority", priority }); }} />
                <BatchAssigneeMenu
                  tasks={selected}
                  projects={projects}
                  agents={logicalAgents}
                  teams={teams}
                  assigneeUserId={currentUser.userId ?? currentUser.username}
                  disabled={batchBusy}
                  onSelect={(change, label) => { void applyBatchUpdate({ kind: "assignment", change, label }); }}
                />
                <BatchTagsPopover
                  tasks={selected}
                  suggestions={tagOptions}
                  disabled={batchBusy}
                  onSelect={(mode, tag) => { void applyBatchUpdate({ kind: "tags", mode, tag }); }}
                />
                <BatchDueMenu
                  tasks={selected}
                  disabled={batchBusy}
                  onSelect={(dueDate) => { void applyBatchUpdate({ kind: "dueDate", dueDate }); }}
                />
                {movable.length ? (
                  <Select value="" onValueChange={(value) => { if (value) void moveSelected(value); }}>
                    <SelectTrigger className="issues-move" aria-label={t("issues.move_to_project")} disabled={batchBusy || !openProjects.length}>
                      <SelectValue>{() => t("issues.move_count", { count: movable.length })}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {openProjects.map((project) => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                ) : null}
              </>
            )}
          />
        </div>

        {drawerRecordId ? (
          <TagFilterContext value={tagFilters.record}>
            <TaskRecordView
              taskId={drawerRecordId}
              currentUser={currentUser}
              tasks={tasks}
              compactList={remote}
              drawer={{ open: Boolean(recordTaskId), onClose: () => onOpenRecord(null), onClosed: recordMirror.release }}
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
            projectChoice={projectChoice}
            logicalAgents={logicalAgents}
            projects={projects}
            tagSuggestions={tagOptions}
            onCreateProject={onCreateProject
              ? () => onCreateProject((id) => setForm((current) => (current ? { ...current, projectId: id } : current)))
              : undefined}
            teams={teams}
            saving={saving}
            saveError={saveError}
            deleting={deleting}
            initialFocus={assignmentFocus ? "assignment" : "title"}
            title={form.id ? t("issues.edit_issue") : t("issues.new_issue")}
            subtitle={form.id ? taskRef({ id: form.id, number: form.number }) : t("backlog.new_task_id")}
            onClose={() => { void requestClose(); }}
            onClosed={release}
            onChange={(next) => { if (next.variant === "backlog") setForm(next); }}
            onSubmit={(event) => void submit(event)}
            onDelete={form.id ? () => { void remove(); } : undefined}
            layer={drawerRecordId ? 1 : 0}
          />
        ) : null}
      </SectionShell>
    </TagFilterContext>
  );
}

// Memoized: the shell re-renders on every streamed frame of a run that may
// be on another route; the board only reads tasks, projects, and nodes.
export const IssuesPage = memo(IssuesPageView);

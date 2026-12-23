"use client";

import "../styles/features/project-page.css";
import "../styles/features/tasks-workspace.css";
import "../styles/features/backlog.css";
import "../styles/features/backlog-list.css";


import { SectionShell, SectionRailPanel } from "./SectionShell";
import { ListSkeleton } from "./ListSkeleton";
import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useAutomationPage } from "../hooks/useAutomationPage";
import { useClientMounted } from "../hooks/useClientMounted";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useMutationError } from "../hooks/useMutationError";
import { useBatchUpdateTasksMutation, useStartTaskMutation, useUpdateTaskMutation, useCreateTaskMutation, useDeleteTaskMutation, useDeleteTasksMutation } from "../hooks/mutations/useTaskMutations";
import { useUrlFilters } from "../hooks/useUrlFilters";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";
import { taskRecordQueryOptions } from "../hooks/useTaskRecord";
import { computerWorkHref, taskComputer } from "../lib/workspaceScope";
import { useUserAgents } from "../hooks/useUserAgents";
import { useComputerOptions } from "../hooks/useComputerOptions";
import { useStandaloneWorkflowChoices } from "../hooks/useProjectWorkflows";
import { useTeams } from "../hooks/useTeams";
import { useDialogs } from "@/components/ui/DialogProvider";
import type { ProjectListItem, CurrentUser, DaemonNodeMonitorRecord, RelaySession, RelayTaskListItem } from "../types";
import { agentReadyForTask } from "../lib/backlog";
import { assignmentComputerId, taskAgentDisplayName, taskAssigneeLabel, taskAssigneeRole, teamReady } from "../lib/taskAssignment";
import type { AgentRoleIdentity } from "../lib/agentRoleLabel";
import { triggerError } from "../lib/automationTrigger";
import { collectTags } from "../lib/taskTags";
import { filterRoutineTasks, routineSortColumns, routineState, routineStateCounts, runningRoutineIds } from "../lib/routine";
import { applySort } from "../lib/listSort";
import { DEFAULT_PAGE_SIZE, describePage, LANE_PAGE_SIZE, paginate } from "../lib/pagination";
import { usePagination } from "../hooks/usePagination";
import { Pagination } from "@/components/ui/Pagination";
import { Button } from "@/components/ui/button";
import { useListSort } from "../hooks/useListSort";
import { SortMenu } from "@/components/ui/SortMenu";
import { emptyRoutineForm, routineFormFields, routineMutationFields, taskAssignmentMutationFields, taskAssignmentUnchanged, taskBoardFormsEqual, taskAcceptancePolicy, taskStartMutationInput, type RoutineTaskFormState } from "../lib/taskBoardForm";
import { explicitTaskWorkflowId, RETIRED_WORKFLOW_ID } from "../lib/workflowSelection";
import { ProjectDrawer } from "./ProjectDrawer";
import { TaskDrawer } from "./task-board/TaskDrawer";
import { TaskRecordView } from "./task-record/TaskRecordView";
import { useRecordDrawerMirror } from "../hooks/useRecordDrawerMirror";
import {
  activeRoutineFilterCount,
  initialRoutineFilters,
  ROUTINE_FILTER_SPEC,
  RoutineFiltersBar,
  RoutineStateNav,
} from "./task-board/RoutineChrome";
import { RoutineTable } from "./task-board/RoutineRecords";
import { BatchRecovery, type BatchFailures, type BatchUpdateAction } from "./task-board/BatchFailures";
import { BatchAssigneeMenu, BatchPriorityMenu, BatchRoutineStateButtons, BatchTagsPopover } from "./task-board/BatchTaskActions";
import { TaskSelectAllCheckbox, TaskSelectionBar } from "./task-board/TaskSelection";
import {
  buildAssignmentBatchUpdates,
  buildPriorityBatchUpdates,
  buildRoutineStateBatchUpdates,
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
import { ContextHelp } from "./ContextHelp";
import { PageHeader } from "./PageHeader";
import { PHONE_QUERY } from "./MobileTopbarSlot";
import { BoardEmpty } from "./BoardEmpty";
import { TaskBoardHeaderActions } from "./TaskBoardHeaderActions";
import { projectAutomationHref } from "../lib/projectAutomationRoute";
import { taskRef } from "../lib/taskRef";
import { TagFilterContext, useTagFilters } from "./tagFilter";
import { UnplacedComputerWork } from "./UnplacedComputerWork";

const NO_TASKS: RelayTaskListItem[] = [];
const NO_SESSIONS: RelaySession[] = [];

interface RoutinesPageProps {
  projectId?: string;
  computerId?: string;
  readOnly?: boolean;
  projects?: ProjectListItem[];
  /** The routine whose record is open, from `/automations/<id>`. */
  recordTaskId?: string | null;
  /** The occurrence open as a run, from `/automations/<id>/runs/<runId>`. */
  recordRunId?: string | null;
  /** Opens a record; `null` returns to the board. */
  onOpenRecord: (routineId: string | null, runId?: string | null) => void;
  tasks?: RelayTaskListItem[];
  sessions?: RelaySession[];
  nodes: DaemonNodeMonitorRecord[];
  currentUser: CurrentUser;
  isRefreshing?: boolean;
  onRefresh?: () => Promise<void>;
  onOpenThread: (sessionId: string) => void;
}

export function RoutinesPage({ projectId, computerId, readOnly = false, projects = [], recordTaskId, recordRunId, onOpenRecord, tasks: allTasks, sessions = NO_SESSIONS, nodes, currentUser, isRefreshing, onRefresh, onOpenThread }: RoutinesPageProps) {
  const hrefForRecord = useMemo(() => projectId
    ? (taskId: string, runId?: string | null) => projectAutomationHref(projectId, taskId, runId)
    : computerId ? (taskId: string, runId?: string | null) => computerWorkHref(computerId, "routine", taskId, runId) : undefined, [projectId, computerId]);
  const { agents: logicalAgents } = useUserAgents(currentUser.userId);
  const { teams } = useTeams(currentUser.userId);
  const { t } = useTranslation();
  const phone = useMediaQuery(PHONE_QUERY);
  const stateInFilterBar = Boolean(projectId) || phone;
  const { announce, confirm } = useDialogs();
  const { reportMutationError } = useMutationError();
  const queryClient = useQueryClient();
  const mounted = useClientMounted();
  const [saveErrorKey, setSaveErrorKey] = useState<string | null>(null);
  const startTaskMutation = useStartTaskMutation();
  const updateTaskMutation = useUpdateTaskMutation({ onTaskSaveError: setSaveErrorKey });
  const createTaskMutation = useCreateTaskMutation({ onTaskSaveError: setSaveErrorKey });
  const deleteTaskMutation = useDeleteTaskMutation();
  const batchUpdateMutation = useBatchUpdateTasksMutation();
  const deleteTasksMutation = useDeleteTasksMutation();
  // The filters live in the query string — same reasoning as the backlog's.
  const [filters, setFilters] = useUrlFilters(initialRoutineFilters, ROUTINE_FILTER_SPEC);
  const [form, setForm] = useState<RoutineTaskFormState | null>(null);
  const [formBaseline, setFormBaseline] = useState<RoutineTaskFormState | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const standaloneDraft = drawerOpen && form && !form.id && !form.projectId && !computerId;
  const computers = useComputerOptions(currentUser.userId ?? currentUser.username, Boolean(standaloneDraft));
  const workflows = useStandaloneWorkflowChoices(Boolean(standaloneDraft && form?.assignedWorkflowId));
  const inferredComputer = standaloneDraft && form
    ? assignmentComputerId(form, logicalAgents, teams, workflows.data?.workflows)
    : undefined;
  const [assignmentFocus, setAssignmentFocus] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [failures, setFailures] = useState<BatchFailures | null>(null);
  const [selection, setSelection] = useState<TaskSelection>(EMPTY_TASK_SELECTION);
  const [batchAction, setBatchAction] = useState<"update" | "delete" | null>(null);
  const deletingSelection = batchAction !== null;
  const selectionAnchorRef = useRef<string | null>(null);
  const startInFlight = useRef<string | null>(null);
  const assignmentTarget = useRef<string | null>(null);
  const formDirty = Boolean(form && formBaseline && !taskBoardFormsEqual(form, formBaseline));
  const confirmDiscardChanges = useUnsavedChangesGuard(formDirty && !saving && !deleting);
  /* An automation bound to a project names it under its title, as a backlog
     row does. An id the loaded projects do not know renders nothing rather
     than a raw id. */
  const projectNameFor = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return (task: RelayTaskListItem) => (task.projectId ? names.get(task.projectId) : undefined);
  }, [projects]);
  /* Unsorted, `applySort` is the identity and `filterRoutineTasks`' own order
     (enabled first, then next run) stands — schedule health is the rail's
     dimension, not a column, so no comparator reads it. */
  const sortColumns = useMemo(
    () => routineSortColumns((task) => taskAssigneeLabel(task, taskAgentDisplayName(task, logicalAgents, teams), t)),
    [logicalAgents, teams, t],
  );
  const { sort, toggleSort, setSort } = useListSort(sortColumns);
  const { page, setPage } = usePagination();
  const [unplacedPage, setUnplacedPage] = useState(1);
  const { result, waitingForSearch } = useAutomationPage({
    projectId, computerId, filters, sort, page, unplacedPage, enabled: mounted && allTasks === undefined,
    labels: {
      missingAgent: t("backlog.assignment_unavailable_agent"), missingTeam: t("backlog.assignment_unavailable_team"),
      workflow: t("workflow.assigned_workflow"), unassigned: t("backlog.unassigned"),
    },
  });
  const response = allTasks === undefined && !waitingForSearch ? result.data : undefined;
  const resultTags = response?.tags;
  const resultPage = response?.page;
  const remote = response?.page !== undefined;
  const loading = allTasks === undefined && (waitingForSearch || result.isPending);
  const loadFailed = allTasks === undefined && !waitingForSearch && result.isError;
  const received = allTasks ?? response?.tasks ?? NO_TASKS;
  const tasks = useMemo(() => {
    if (remote) return received;
    const scoped = received.filter(task => !task.deletedAt
      && (!projectId || task.projectId === projectId)
      && (!computerId || taskComputer(task, nodes, sessions) === computerId));
    const completed = new Set(scoped.filter(task => !task.isRoutine && task.status === "done")
      .map(task => task.sourceRoutineId));
    return scoped.map(task => task.isRoutine && completed.has(task.id)
      ? { ...task, hasCompletedOccurrence: true } : task);
  }, [received, remote, projectId, computerId, nodes, sessions]);
  const routineTasks = useMemo(() => tasks.filter(task => task.isRoutine), [tasks]);
  const routineCount = response?.automationCount ?? routineTasks.length;
  const tagOptions = useMemo(() => resultTags ? collectTags([{ tags: resultTags }]) : collectTags(routineTasks),
    [resultTags, routineTasks]);
  const runningIds = useMemo(() => runningRoutineIds(tasks), [tasks]);
  const unplaced = response?.unplaced ? describePage(response.unplaced.tasks, response.unplaced, LANE_PAGE_SIZE) : undefined;
  const unplacedTasks = unplaced?.items ?? (computerId && !readOnly && !remote ? received.filter(task => {
    if (!task.isRoutine || task.deletedAt || task.projectId || task.computerId || task.sourceRoutineId) return false;
    const identity = taskComputer(task, nodes, sessions);
    return !identity || identity === computerId;
  }) : NO_TASKS);
  /* A tag on a row, tile, or the record filters this list by that tag
     (TagFilterContext): from the record it also closes the record. */
  const applyTagFilter = useCallback((tag: string) => {
    setFilters((current) => ({ ...current, tag }));
    setPage(1);
  }, [setFilters, setPage]);
  const closeRecord = useCallback(() => onOpenRecord(null), [onOpenRecord]);
  const tagFilters = useTagFilters(filters.tag, applyTagFilter, closeRecord);
  const filteredTasks = useMemo(
    () => remote ? routineTasks : applySort(filterRoutineTasks(tasks, filters), sortColumns, sort),
    [remote, routineTasks, filters, sort, sortColumns, tasks],
  );
  /* The rail's numbers answer "how many of what I am looking at are
     overdue", so they are counted against every filter EXCEPT the one the
     rail itself owns. Counting the already-narrowed list would put the whole
     board in the selected section and a 0 beside every other one. */
  const countsKnown = allTasks !== undefined || !!response;
  const sectionCounts = useMemo(
    () => response?.counts ?? routineStateCounts(filterRoutineTasks(tasks, { ...filters, state: "all" }), runningIds),
    [response?.counts, filters, runningIds, tasks],
  );
  const sectionTotal = useMemo(
    () => Object.values(sectionCounts).reduce((sum, count) => sum + count, 0),
    [sectionCounts],
  );
  /* One flat collection on one cursor. Schedule health used to band this
     list — and page each band off its own cursor — but the rail beside it
     names the section now, so a band would only repeat it. */
  const pagedTasks = useMemo(() => resultPage ? describePage(filteredTasks, resultPage, DEFAULT_PAGE_SIZE)
    : paginate(filteredTasks, page), [filteredTasks, page, resultPage]);
  // Selection follows what is on screen, so "select all" then Delete cannot
  // reach a routine on a page the reader never saw.
  const visibleIds = useMemo(
    () => (readOnly ? [] : pagedTasks.items.map((task) => task.id)),
    [readOnly, pagedTasks],
  );
  // Derived, not stored: a routine hidden by a filter (or deleted elsewhere)
  // drops out of the selection immediately, so a batch action can never reach
  // a record the board is no longer showing.
  const visibleSelection = useMemo(() => pruneSelection(selection, visibleIds), [selection, visibleIds]);
  const selectedList = useMemo(() => selectedTasks(filteredTasks, visibleSelection), [filteredTasks, visibleSelection]);

  function toggleRoutineSelect(taskId: string, shiftKey?: boolean) {
    if (readOnly) return;
    setSelection((current) => shiftKey
      ? selectRange(current, visibleIds, selectionAnchorRef.current, taskId)
      : toggleSelected(current, taskId));
    selectionAnchorRef.current = taskId;
  }

  function openRoutineForm(next: RoutineTaskFormState) {
    if (readOnly) return;
    if (projectId) next = { ...next, projectId };
    if (computerId) next = { ...next, projectId: undefined, computerId };
    setForm(next);
    setFormBaseline(next);
    setSaveErrorKey(null);
    setDrawerOpen(true);
  }

  // The drawer calls this after its exit animation completes — only then is
  // the form released, so every exit (save, delete, discard) animates out.
  function releaseRoutineForm() {
    setForm(null);
    setFormBaseline(null);
    setAssignmentFocus(false);
  }

  function dismissRoutineForm() {
    setDrawerOpen(false);
  }

  async function closeRoutineForm() {
    if (!drawerOpen || saving || deleting) return;
    if (!(await confirmDiscardChanges())) return;
    dismissRoutineForm();
  }

  function editTask(task: RelayTaskListItem) {
    openRoutineForm({
      variant: "routine",
      id: task.id,
      number: task.number,
      projectId: task.projectId,
      computerId: task.computerId,
      title: task.title,
      acceptancePolicy: taskAcceptancePolicy(task),
      permissionMode: task.permissionMode ?? "ask",
      description: task.description,
      priority: task.priority,
      tags: task.tags ?? [],
      assigneeUserId: task.assigneeUserId ?? task.ownerUserId ?? currentUser.userId ?? currentUser.username,
      assignedAgent: task.assignedAgent ?? "",
      assignedAgentId: task.assignedAgentId ?? "",
      assignedTeamId: task.assignedTeamId ?? "",
      assignedWorkflowId: explicitTaskWorkflowId(task) ?? "",
      collaborationStyle: null,
      ...routineFormFields(task),
    });
  }

  async function submitRoutine(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || !form || !form.title.trim()) return;
    if (form.routineTriggers.some((trigger) => triggerError(trigger))) return;
    const targetComputer = form.computerId || inferredComputer;
    if (!form.id && !form.projectId && !targetComputer) {
      setSaveErrorKey("routine.computer_required");
      return;
    }
    const keepRetiredWorkflow = form.assignedWorkflowId === RETIRED_WORKFLOW_ID && taskAssignmentUnchanged(form, formBaseline);
    setSaveErrorKey(null);
    setSaving(true);
    try {
      const payload: import("../types").TaskMutationInput & { title: string } = {
        title: form.title.trim(),
        ...(form.permissionMode !== formBaseline?.permissionMode ? { permissionMode: form.permissionMode } : {}),
        ...(!form.id || form.description !== formBaseline?.description ? { description: form.description } : {}),
        ...(form.connectionGrants !== undefined ? { connectionGrants: form.connectionGrants, ...(form.id ? { expectedGrantIds: form.expectedGrantIds } : {}) } : {}),
        priority: form.priority,
        tags: form.tags,
        ...routineMutationFields(form, form.id ? formBaseline : undefined),
        ...(keepRetiredWorkflow ? {} : {
          collaborationStyle: form.assignedTeamId ? (form.collaborationStyle === "solo" ? "build_review" : form.collaborationStyle ?? "") : "",
          ...taskAssignmentMutationFields(form),
        }),
      };
      if (form.id) await updateTaskMutation.mutateAsync({ taskId: form.id, input: payload });
      else await createTaskMutation.mutateAsync({ ...payload, ...(form.projectId ? { projectId: form.projectId } : { computerId: targetComputer }) });
      dismissRoutineForm();
    } catch {
      // The mutation reports the save error beside the submit control.
    } finally {
      setSaving(false);
    }
  }

  async function deleteRoutine() {
    if (readOnly || !form?.id || deleting) return;
    const confirmed = await confirm({
      title: t("routine.delete_title"),
      message: t("routine.delete_body", { title: form.title }),
      confirmLabel: t("routine.delete_task"),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await deleteTaskMutation.mutateAsync({ taskId: form.id });
      dismissRoutineForm();
      announce({ message: t("routine.toast_deleted"), tone: "success" });
    } catch {
      // mutation onError surfaces a toast; keep the drawer open for retry.
    } finally {
      setDeleting(false);
    }
  }

  async function applyBatchUpdate(action: BatchUpdateAction, targets = selectedList) {
    if (readOnly || targets.length === 0 || deletingSelection) return;
    const plan = action.kind === "routineState"
      ? buildRoutineStateBatchUpdates(targets, action.routineState)
      : action.kind === "priority"
        ? buildPriorityBatchUpdates(targets, action.priority)
        : action.kind === "assignment"
          ? buildAssignmentBatchUpdates(targets, action.change)
          : action.kind === "tags"
            ? buildTagBatchUpdates(targets, action.mode, action.tag)
            : { updates: [], skipped: targets.length };
    if (plan.updates.length === 0) return;
    setBatchAction("update");
    try {
      const { succeeded, failed } = await batchUpdateMutation.mutateAsync({ updates: plan.updates });
      setFailures(failed.length ? { failed, update: action } : null);
      if (!failed.length && succeeded.length > 0) {
        const message = action.kind === "routineState"
          ? t(action.routineState === "active" ? "routine.toast_bulk_enabled" : "routine.toast_bulk_paused", { count: succeeded.length })
          : action.kind === "priority"
            ? t("backlog.toast_bulk_priority", { count: succeeded.length, priority: t(`backlog.priorities.${action.priority}`) })
            : action.kind === "assignment"
              ? action.change.kind === "none"
                ? t("backlog.toast_bulk_unassigned", { count: succeeded.length })
                : t("backlog.toast_bulk_assigned", { count: succeeded.length, name: action.label ?? "" })
              : action.kind === "tags"
                ? t(action.mode === "add" ? "backlog.toast_bulk_tag_added" : "backlog.toast_bulk_tag_removed", { count: succeeded.length, tag: action.tag })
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

  async function deleteSelectedRoutines(targets = selectedTasks(filteredTasks, visibleSelection)) {
    if (readOnly || targets.length === 0 || deletingSelection) return;
    const confirmed = await confirm({
      title: t("routine.bulk_delete_title", { count: targets.length }),
      message: t("routine.bulk_delete_body", { count: targets.length }),
      confirmLabel: t("routine.delete_selected"),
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
        announce({ message: t("routine.toast_bulk_deleted", { count: succeeded.length }), tone: "success" });
      }
    } catch {
      // mutation onError surfaces a toast; the selection stays put for a retry.
    } finally {
      setBatchAction(null);
    }
  }

  function taskAssignmentDisplay(task: RelayTaskListItem): { name?: string; imageUrl?: string | null; ready: boolean; agentRole?: AgentRoleIdentity } {
    const team = teams.find((candidate) => candidate.id === task.assignedTeamId);
    if (team) {
      return {
        name: team.name,
        imageUrl: team.profileImageUrl,
        ready: teamReady(team),
      };
    }
    return {
      name: taskAgentDisplayName(task, logicalAgents, teams),
      imageUrl: task.assignedTeamId ? undefined : logicalAgents.find((agent) => agent.id === task.assignedAgentId)?.profileImageUrl,
      ready: agentReadyForTask(task, nodes, logicalAgents),
      agentRole: taskAssigneeRole(task, logicalAgents),
    };
  }

  /* The record opens as a drawer over the board: the URL says which record,
     and the board stays put beneath it. The mirror keeps the last open record
     around through the drawer's exit animation — the URL has already moved on
     by then, the same deferral the form drawer gets from `onClosed`. */
  const recordMirror = useRecordDrawerMirror(
    recordTaskId ? `${recordTaskId}\u0000${recordRunId ?? ""}` : null,
    recordTaskId ? { taskId: recordTaskId, runId: recordRunId ?? null } : null,
  );
  const drawerRecord = recordMirror.record;

  /* The content column's header names the section the rail has selected —
     the rail names the surface. */
  const sectionLabel = filters.state === "all"
    ? t("routine.all_states")
    : t(`routine.states.${filters.state}`);

  /* The rail already carries the selected section's count, so the board's own
     header restates it whenever the bar is clear. It earns the number only
     once a filter or the search box has narrowed the section below what the
     rail says. */
  const sectionNarrowed = activeRoutineFilterCount(filters) > 0 || filters.query.trim().length > 0;

  const filtered = sectionNarrowed || filters.state !== "all";
  const emptyCatalog = !filtered && routineCount === 0;

  // Quick-assign entry from a card/row: same drawer, focus on the picker.
  function assignTask(task: RelayTaskListItem) {
    assignmentTarget.current = task.id;
    const openAssignment = (record: RelayTaskListItem) => {
      if (assignmentTarget.current !== task.id) return;
      setAssignmentFocus(true);
      editTask(record);
    };
    if (!remote) {
      openAssignment(task);
      return;
    }
    void queryClient.fetchQuery(taskRecordQueryOptions(task.id)).then(openAssignment, (error) => {
      reportMutationError("Failed to load Automation for assignment", error, t("routine.load_failed"));
    });
  }

  function routineHandlers(task: RelayTaskListItem) {
    return {
      readOnly,
      starting: startTaskMutation.isPending && startTaskMutation.variables?.taskId === task.id,
      onOpen: () => onOpenRecord(task.id),
      onAssign: () => assignTask(task),
      onStart: () => {
        if (readOnly || startInFlight.current) return;
        startInFlight.current = task.id;
        startTaskMutation.mutate(taskStartMutationInput(task), {
          onSettled: () => { startInFlight.current = null; },
        });
      },
    };
  }

  return (
    <TagFilterContext value={tagFilters.list}>
      <SectionShell storageScope="automations" id="routine-panel" className={`routine-page ${projectId ? "routine-page--project" : "sec-shell"}`} aria-label={t("routine.title")} tabIndex={-1}>
        {computerId && !readOnly ? <UnplacedComputerWork computerId={computerId} tasks={unplacedTasks}
          page={unplaced} onPageChange={setUnplacedPage} /> : null}
        {!stateInFilterBar ? <SectionRailPanel>
          {/* Title + count, like every other rail in the app. No "Workspace"
              kicker: the sidebar group already says where the reader is. */}
          <PageHeader
            title={t("routine.title")}
            count={!countsKnown ? undefined : t("routine.sub", { count: routineCount })}
            titleAs="h1"
            titleVariant="title"
          />
          <RoutineStateNav
            value={filters.state}
            counts={countsKnown ? sectionCounts : undefined}
            total={countsKnown ? sectionTotal : undefined}
            onChange={(state) => { setFilters({ ...filters, state }); setPage(1); }}
          />
        </SectionRailPanel> : null}

        <div className="sec-main">
          <PageHeader
            title={projectId ? t("routine.title") : sectionLabel}
            titleAs="h2"
            titleVariant="title"
            topbarActions
            count={countsKnown && (projectId || sectionNarrowed) ? t("routine.sub", { count: pagedTasks.total }) : undefined}
            actions={
              <TaskBoardHeaderActions
                leading={<ContextHelp topic="automations" />}
                refreshLabel={t("nav.refresh")}
                createLabel={t("routine.new")}
                isRefreshing={isRefreshing}
                onRefresh={onRefresh ? () => void onRefresh() : undefined}
                onCreate={readOnly ? undefined : () => openRoutineForm(emptyRoutineForm(currentUser))}
              />
            }
          />

          <RoutineFiltersBar
            filters={filters}
            includeState={stateInFilterBar}
            agents={logicalAgents}
            tags={tagOptions}
            onChange={(next) => { setFilters(next); setPage(1); }}
            sortMenu={
              <SortMenu
                options={[
                  { key: "title", label: t("backlog.col_automation") },
                  { key: "priority", label: t("backlog.priority") },
                  { key: "assignee", label: t("backlog.assignee") },
                  { key: "nextRun", label: t("routine.next_run") },
                ]}
                sort={sort}
                onSortChange={setSort}
                label={t("routine.sort_label")}
              />
            }
          />

          {loadFailed && !response ? (
            <div className="task-project-notice" role="alert">
              <span>{t("routine.load_failed")}</span>
              <Button type="button" variant="ghost" onClick={() => void result.refetch()}>{t("workspace.retry")}</Button>
            </div>
          ) : loading ? <ListSkeleton label={t("routine.loading")} />
          : filteredTasks.length === 0 ? (
            <BoardEmpty feature="routines"
              title={emptyCatalog ? t("routine.no_routines_title") : t("routine.no_match_title")}
              body={emptyCatalog ? t("routine.no_routines_body") : t("routine.no_match_body")}
              clearLabel={filtered ? t("backlog.clear_filters") : undefined}
              onClear={filtered ? () => { setFilters(initialRoutineFilters); setPage(1); } : undefined}
              createLabel={!readOnly && emptyCatalog ? t("routine.new") : undefined}
              onCreate={!readOnly && emptyCatalog ? () => openRoutineForm(emptyRoutineForm(currentUser)) : undefined}
            />
          ) : (
            /* One table, one header, no bands: the rail beside this list has
               already said which schedule state is on screen. Sorting and
               pagination stay outside it — the table receives the already
               ordered, already paged rows. */
            <>
              <div className="backlog-rows" data-density="compact">
                <RoutineTable
                  rows={pagedTasks.items}
                  sort={sort}
                  onSort={toggleSort}
                  ariaLabel={sectionLabel}
                  selectAll={readOnly ? null :
                    <TaskSelectAllCheckbox
                      state={selectionCheckState(visibleSelection, visibleIds)}
                      label={t("routine.select_all_routines")}
                      onToggle={() => {
                        selectionAnchorRef.current = null;
                        setSelection((current) => toggleAllSelected(current, visibleIds));
                      }}
                    />
                  }
                  selection={visibleSelection}
                  onToggleSelect={toggleRoutineSelect}
                  stateFor={(task) => response?.states?.[task.id] ?? routineState(task, runningIds)}
                  assignmentFor={taskAssignmentDisplay}
                  handlersFor={routineHandlers}
                  projectNameFor={projectId ? undefined : projectNameFor}
                  hrefForRecord={hrefForRecord}
                />
              </div>
              <Pagination page={pagedTasks} onPageChange={setPage} label={sectionLabel} />
            </>
          )}
        </div>

        <TaskSelectionBar
          count={readOnly ? 0 : visibleSelection.size}
          deleting={deletingSelection}
          moving={batchAction === "update"}
          recovery={<BatchRecovery result={failures} busy={deletingSelection}
            targets={selectedTasks(filteredTasks, visibleSelection)}
            onRetry={tasks => { void (failures?.update ? applyBatchUpdate(failures.update, tasks) : deleteSelectedRoutines(tasks)); }}
          />}
          actions={(
            <>
              <BatchRoutineStateButtons tasks={selectedList} disabled={deletingSelection}
                onSelect={(routineState) => { void applyBatchUpdate({ kind: "routineState", routineState }); }} />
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
            </>
          )}
          deleteLabel={t("routine.delete_selected")}
          onDelete={() => { void deleteSelectedRoutines(); }}
          onClear={() => { selectionAnchorRef.current = null; setFailures(null); setSelection(EMPTY_TASK_SELECTION); }}
        />

        {form ? (
          <TaskDrawer
            open={drawerOpen}
            form={form}
            formBaseline={formBaseline}
            logicalAgents={logicalAgents}
            projects={projects}
            routineComputers={standaloneDraft && !inferredComputer ? computers : undefined}
            projectChoice={projectId || computerId ? "locked" : undefined}
            tagSuggestions={tagOptions}
            onCreateProject={projectId || computerId ? undefined : () => setCreatingProject(true)}
            teams={teams}
            saving={saving}
            saveError={saveErrorKey ? t(saveErrorKey === "errors.save_task" ? "routine.save_failed" : saveErrorKey) : null}
            deleting={deleting}
            initialFocus={assignmentFocus ? "assignment" : "title"}
            title={form.id ? t("routine.edit") : t("routine.new")}
            subtitle={form.id ? taskRef({ id: form.id, number: form.number, isRoutine: true }) : t("routine.new_routine_id")}
            onClose={() => { void closeRoutineForm(); }}
            onClosed={releaseRoutineForm}
            onChange={(next) => {
              if (saveErrorKey === "routine.computer_required") setSaveErrorKey(null);
              if (next.variant === "routine") setForm(next);
            }}
            onSubmit={(event) => void submitRoutine(event)}
            onDelete={form.id ? () => { void deleteRoutine(); } : undefined}
            layer={drawerRecord ? 1 : 0}
          />
        ) : null}

        {/* The record rides over the board rather than replacing it: the rail
            and the list keep their places — and their filters, which the record
            route now carries — while the drawer is open. Editing still happens
            here: the record delegates `onEdit` up, and the form drawer stacks
            above the record's. */}
        {drawerRecord ? (
          <TagFilterContext value={tagFilters.record}>
            <TaskRecordView
              taskId={drawerRecord.taskId}
              tabSearchKey={projectId ? "recordTab" : "tab"}
              hrefForRecord={hrefForRecord}
              currentUser={currentUser}
              runId={drawerRecord.runId}
              tasks={tasks}
              compactList={allTasks === undefined}
              automationStates={response?.states}
              drawer={{
                open: Boolean(recordTaskId),
                onClose: () => onOpenRecord(null),
                onClosed: recordMirror.release,
              }}
              onEdit={editTask}
              onOpenThread={onOpenThread}
              onOpenRecord={onOpenRecord}
              onDeleted={() => onOpenRecord(null)}
            />
        </TagFilterContext>
        ) : null}
        <ProjectDrawer open={creatingProject} computers={nodes} userId={currentUser.userId} layer={drawerRecord ? 2 : 1}
          onClose={() => setCreatingProject(false)}
          onSaved={(project) => setForm((current) => current ? { ...current, projectId: project.id, computerId: undefined } : current)} />
      </SectionShell>
    </TagFilterContext>
  );
}

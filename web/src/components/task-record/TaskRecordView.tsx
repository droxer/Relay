"use client";

import "../../styles/features/task-record.css";
import "../../styles/features/record-panels.css";

import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useTaskReview } from "./TaskReviewProvider";
import { DetailSkeleton } from "../DetailSkeleton";
import { taskRef } from "../../lib/taskRef";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Drawer } from "@/components/ui/Drawer";
import { useCancelRunMutation } from "../../hooks/mutations/useThreadMutations";
import { useStartTaskMutation, useDeleteTaskMutation, useResumeAutomationMutation, useUpdateTaskMutation } from "../../hooks/mutations/useTaskMutations";
import { useTaskExecutionThread, useTaskRecord } from "../../hooks/useTaskRecord";
import { pathForAppState } from "../../lib/appRoute";
import { runningRoutineIds, type RoutineListState } from "../../lib/routine";
import { taskStartMutationInput } from "../../lib/taskBoardForm";
import type { CurrentUser, RelayTaskListItem } from "../../types";
import { loadTaskRecordPage } from "../../lib/routeChunks";
import type { RecordAction } from "./recordActions";
import { recordTitle, recordVariant } from "./recordVocabulary";

const TaskRecordPage = lazy(() => loadTaskRecordPage().then(module => ({ default: module.TaskRecordPage })));

/**
 * The record surface with its data and its actions attached.
 *
 * Both boards mount this, so `/backlog/<id>`, `/automations/<id>` and
 * `/automations/<id>/runs/<occurrenceId>` answer to one implementation of what a
 * record can do. The boards keep the editing drawer — the record delegates
 * `onEdit` back to them rather than growing a second copy of the form.
 *
 * Two presentations: without `drawer` the record takes the whole route (the
 * standalone caller); with it the record renders inside the shared Drawer over
 * the task or routine list, and this wrapper lends the drawer its
 * header — the record's title, and the routine breadcrumb for a run.
 */
export function TaskRecordView({
  taskId,
  runId,
  currentUser,
  tasks,
  compactList = false,
  automationStates,
  drawer,
  tabSearchKey,
  hrefForRecord,
  onEdit,
  onOpenThread,
  onOpenRecord,
  onDeleted,
}: {
  /** The routine or task in the path. */
  taskId: string;
  /** The occurrence open as a run, when the path names one. */
  runId?: string | null;
  /** The viewer — assignment and assignee names resolve through their directories. */
  currentUser: CurrentUser;
  tasks: RelayTaskListItem[];
  compactList?: boolean;
  automationStates?: Record<string, RoutineListState>;
  /** Present the record as a drawer over the board rather than as the page. */
  drawer?: {
    open: boolean;
    onClose: () => void;
    /** Fires after the drawer's exit animation — release the mirrored record here. */
    onClosed?: () => void;
  };
  tabSearchKey?: "tab" | "recordTab";
  hrefForRecord?: (taskId: string, runId?: string | null) => string;
  onEdit: (task: RelayTaskListItem) => void;
  onOpenThread: (sessionId: string) => void;
  onOpenRecord: (taskId: string, runId?: string | null) => void;
  onDeleted: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { announce, confirm } = useDialogs();
  const openReview = useTaskReview();
  const startTaskMutation = useStartTaskMutation();
  const cancelRunMutation = useCancelRunMutation();
  const deleteTaskMutation = useDeleteTaskMutation();
  const resumeAutomationMutation = useResumeAutomationMutation();
  const updateTaskMutation = useUpdateTaskMutation();
  const [busyAction, setBusyAction] = useState<RecordAction | null>(null);

  // The record in the path — the run when there is one, otherwise the
  // routine or task itself.
  const recordId = runId ?? taskId;
  const placeholder = useMemo(() => tasks.find((task) => task.id === recordId), [tasks, recordId]);
  // Other Tasks can update this record's dependency view without moving its revision.
  const dependentIds = useMemo(() => tasks
    .filter((task) => !task.deletedAt && task.prerequisiteTaskIds?.includes(recordId))
    .map((task) => task.id).sort(), [tasks, recordId]);
  const { task, isPending, notFound, error } = useTaskRecord(
    recordId, placeholder, dependentIds, compactList, automationStates?.[recordId],
  );
  // Subscribe immediately so the record and the route share their first request.
  // Fetch the page code alongside it even when there is no list placeholder.
  useEffect(() => {
    if (isPending) void loadTaskRecordPage().catch(() => undefined);
  }, [isPending]);
  const executionThreadId = useTaskExecutionThread(task);
  const parent = useMemo(
    () => (runId ? tasks.find((candidate) => candidate.id === taskId) : undefined),
    [runId, taskId, tasks],
  );
  const running = useMemo(() => {
    const ids = runningRoutineIds(tasks);
    if (task && (task.hasRunningOccurrence ?? automationStates?.[task.id] === "running")) ids.add(task.id);
    if (task?.hasRunningOccurrence === false) ids.delete(task.id);
    return ids;
  }, [tasks, task, automationStates]);
  const parentRoutine = runId ? (task?.routineParent?.id === taskId ? task.routineParent
    : parent ? { id: parent.id, title: parent.title } : undefined) : undefined;

  async function runRecord(): Promise<void> {
    if (busyAction || !task) return;
    setBusyAction(task.isRoutine ? "run" : "retry");
    try {
      await startTaskMutation.mutateAsync(taskStartMutationInput(task));
    } catch {
      // The mutation's onError raises the toast; the action stays available.
    } finally {
      setBusyAction(null);
    }
  }

  async function resumeRecord(): Promise<void> {
    if (busyAction || !task) return;
    setBusyAction("resume");
    try {
      await resumeAutomationMutation.mutateAsync({ taskId: task.id });
    } catch {
      // The mutation's onError raises the toast; the button comes back.
    } finally {
      setBusyAction(null);
    }
  }

  async function cancelRecord(): Promise<void> {
    if (busyAction || !executionThreadId) return;
    setBusyAction("cancel");
    try {
      await cancelRunMutation.mutateAsync({ sessionId: executionThreadId, taskId: task?.id });
    } catch {
      // Same: the toast is the report, the button comes back.
    } finally {
      setBusyAction(null);
    }
  }

  async function markDone(): Promise<void> {
    if (busyAction || !task) return;
    if (task.status === "review") {
      openReview(task.id, { title: task.title, ref: task.number != null ? taskRef(task) : undefined });
      return;
    }
    const confirmed = await confirm({
      title: t("decision.mark_done"),
      message: t("record.mark_done_confirm"),
      confirmLabel: t("decision.mark_done"),
      cancelLabel: t("dialog.cancel"),
    });
    if (!confirmed) return;
    setBusyAction("done");
    try {
      await updateTaskMutation.mutateAsync({ taskId: task.id, input: { status: "done" } });
    } catch {
      // The mutation reports the error; leave the action available to retry.
    } finally {
      setBusyAction(null);
    }
  }

  async function deleteRecord(): Promise<void> {
    if (busyAction || !task) return;
    const routine = recordVariant(task) === "routine";
    const confirmed = await confirm({
      title: t(routine ? "routine.delete_title" : "backlog.delete_title"),
      message: t(routine ? "routine.delete_body" : "backlog.delete_body", { title: task.title }),
      confirmLabel: t(routine ? "routine.delete_task" : "backlog.delete_task"),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setBusyAction("delete");
    try {
      await deleteTaskMutation.mutateAsync({ taskId: task.id });
      announce({ message: t(routine ? "routine.toast_deleted" : "backlog.toast_deleted"), tone: "success" });
      onDeleted();
    } catch {
      // The toast reports it; the record stays open so the reader can retry.
    } finally {
      setBusyAction(null);
    }
  }

  const MissingHeading = drawer ? "h3" : "h1";
  let body: ReactNode;
  if (notFound || (!task && !isPending)) {
    body = (
      <section className="record-missing" role="status" tabIndex={-1}>
        <MissingHeading>{t("record.not_found_title")}</MissingHeading>
        <p>{error ?? t("record.not_found_body")}</p>
      </section>
    );
  } else if (!task) {
    body = <DetailSkeleton variant="record" label={t("record.loading")} />;
  /* A run addressed under a routine it does not belong to is not that run.
     Rendering it anyway would put a breadcrumb over it that lies. */
  } else if (runId && task.sourceRoutineId !== taskId) {
    body = (
      <section className="record-missing" role="status" tabIndex={-1}>
        <MissingHeading>{t("record.not_found_title")}</MissingHeading>
        <p>{t("record.run_not_of_routine")}</p>
      </section>
    );
  } else {
    body = (
      <TaskRecordPage
        task={task}
        currentUser={currentUser}
        runningRoutineIds={running}
        parentRoutine={parentRoutine}
        busyAction={busyAction}
        executionThreadId={executionThreadId}
        presentation={drawer ? "drawer" : "page"}
        tabSearchKey={tabSearchKey}
        hrefForRun={hrefForRecord ? (runId) => hrefForRecord(taskId, runId) : undefined}
        onOpenThread={onOpenThread}
        onOpenRun={(nextId) => {
          // The breadcrumb passes the routine's own id; a row passes a run's.
          if (nextId === taskId) onOpenRecord(taskId, null);
          else onOpenRecord(taskId, nextId);
        }}
        onRun={() => { void runRecord(); }}
        onResume={() => { void resumeRecord(); }}
        onCancel={() => { void cancelRecord(); }}
        onEdit={() => onEdit(task)}
        onDelete={() => { void deleteRecord(); }}
        onDone={() => { void markDone(); }}
        tasks={tasks}
        loadPrerequisiteChoices={compactList}
        onOpenTask={(nextId) => onOpenRecord(nextId, null)}
      />
    );
  }

  const content = <Suspense fallback={<DetailSkeleton variant="record" label={t("record.loading")} />}>{body}</Suspense>;
  if (!drawer) return content;

  /* A run's drawer carries its routine as a breadcrumb back to it. Any other
     record gets no line above its title: the drawer opens over the list it
     came from, so naming that list only restated what is still in view. */
  const kicker = parentRoutine ? (
    <a
      className="record-back"
      href={hrefForRecord?.(parentRoutine.id) ?? pathForAppState({ route: "routine", mobileView: "chat", sessionId: null, taskId: parentRoutine.id })}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        onOpenRecord(parentRoutine.id, null);
      }}
    >
      {parentRoutine.title}
    </a>
  ) : undefined;

  return (
    <Drawer
      open={drawer.open}
      onClose={drawer.onClose}
      onClosed={drawer.onClosed}
      width="wide"
      kicker={kicker}
      titleVariant="record"
      title={task ? recordTitle(task, parentRoutine, i18n.language, t) : placeholder?.title ?? t("record.loading")}
      closeLabel={t("drawer.close")}
      /* Flush: the tabs sit on the header's rule and the band runs edge to
         edge, the way the agent and project records lay out. */
      bodyClassName="record-drawer-body"
    >
      {content}
    </Drawer>
  );
}

"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDialogs } from "@/components/ui/DialogProvider";
import { useBatchUpdateTasksMutation, useDeleteTasksMutation } from "../../hooks/mutations/useTaskMutations";
import { planBatchUpdate, type BatchUpdateAction } from "../../lib/batchTaskActions";
import type { BatchOutcome } from "../../lib/taskSelection";
import type { RelayTaskListItem } from "../../types";
import { BatchRecovery, type BatchFailures } from "./BatchFailures";
import { BatchEditMenus } from "./BatchTaskActions";
import { TaskSelectionBar } from "./TaskSelection";

type Targets = readonly RelayTaskListItem[];

type TaskBatchBarProps = Omit<ComponentProps<typeof BatchEditMenus>, "disabled" | "onUpdate"> & {
  count: number;
  readOnly?: boolean;
  dropFromSelection: (ids: readonly string[]) => void;
  clearSelection: () => void;
  move?: {
    targets: Targets;
    destination: (projectId: string) => string | undefined;
    render: (busy: boolean, onMove: (projectId: string) => void) => ReactNode;
    execute: (projectId: string, targets: Targets) => Promise<BatchOutcome>;
  };
};

export function TaskBatchBar({
  count, readOnly, dropFromSelection, clearSelection, move, tasks, routine = false, ...menu
}: TaskBatchBarProps) {
  const { t } = useTranslation();
  const { announce, confirm } = useDialogs();
  const updateTasks = useBatchUpdateTasksMutation();
  const deleteTasks = useDeleteTasksMutation();
  const [failures, setFailures] = useState<BatchFailures | null>(null);
  const [pending, setPending] = useState<"update" | "delete" | "move" | null>(null);
  const busy = pending !== null;
  const section = routine ? "routine" : "backlog";

  function updateMessage(action: BatchUpdateAction, count: number): string {
    switch (action.kind) {
      case "status":
        return t("backlog.toast_bulk_status", { count, status: t(`backlog.statuses.${action.status}`) });
      case "priority":
        return t("backlog.toast_bulk_priority", { count, priority: t(`backlog.priorities.${action.priority}`) });
      case "assignment":
        return action.change.kind === "none"
          ? t("backlog.toast_bulk_unassigned", { count })
          : t("backlog.toast_bulk_assigned", { count, name: action.label ?? "" });
      case "tags":
        return t(action.mode === "add" ? "backlog.toast_bulk_tag_added" : "backlog.toast_bulk_tag_removed", { count, tag: action.tag });
      case "dueDate":
        return action.dueDate
          ? t("backlog.toast_bulk_due_set", { count, date: action.dueDate })
          : t("backlog.toast_bulk_due_cleared", { count });
      case "routineState":
        return t(action.routineState === "active" ? "routine.toast_bulk_enabled" : "routine.toast_bulk_paused", { count });
    }
  }

  async function applyUpdate(action: BatchUpdateAction, targets = tasks) {
    if (readOnly || busy || !targets.length) return;
    const { updates, skipped } = planBatchUpdate(targets, action, routine);
    if (!updates.length) return;
    setPending("update");
    try {
      const { succeeded, failed } = await updateTasks.mutateAsync({ updates });
      setFailures(failed.length ? { failed, update: action } : null);
      if (!failed.length && succeeded.length) {
        const message = updateMessage(action, succeeded.length);
        announce({
          message: skipped ? `${message} ${t("backlog.toast_bulk_skipped", { count: skipped })}` : message,
          tone: "success",
        });
      }
    } catch {
      // The mutation reports the error. Keep the selection available for retry.
    } finally {
      setPending(null);
    }
  }

  async function deleteSelected(targets = tasks) {
    if (readOnly || busy || !targets.length) return;
    const confirmed = await confirm({
      title: t(`${section}.bulk_delete_title`, { count: targets.length }),
      message: t(`${section}.bulk_delete_body`, { count: targets.length }),
      confirmLabel: t(`${section}.delete_selected`),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setPending("delete");
    try {
      const { succeeded, failed } = await deleteTasks.mutateAsync({ taskIds: targets.map(task => task.id) });
      setFailures(failed.length ? { failed } : null);
      dropFromSelection(succeeded);
      if (!failed.length && succeeded.length) {
        announce({ message: t(`${section}.toast_bulk_deleted`, { count: succeeded.length }), tone: "success" });
      }
    } catch {
      // The mutation reports the error. Keep the selection available for retry.
    } finally {
      setPending(null);
    }
  }

  async function moveSelected(projectId: string, targets = move?.targets) {
    if (!move || readOnly || busy || !targets?.length) return;
    setPending("move");
    try {
      const { succeeded, failed } = await move.execute(projectId, targets);
      dropFromSelection(succeeded);
      setFailures(failed.length ? { failed, projectId } : null);
      if (failed.length) {
        announce({ message: t("issues.move_failed", { moved: succeeded.length, failed: failed.length }), tone: "error" });
      } else {
        const project = move.destination(projectId) ?? projectId;
        announce({ message: t("issues.toast_moved", { count: succeeded.length, project }), tone: "success" });
      }
    } finally {
      setPending(null);
    }
  }

  function retry(targets: RelayTaskListItem[]) {
    if (!failures) return;
    if (failures.projectId) void moveSelected(failures.projectId, targets);
    else if (failures.update) void applyUpdate(failures.update, targets);
    else void deleteSelected(targets);
  }

  return (
    <TaskSelectionBar
      count={count}
      deleting={busy}
      moving={pending === "move" || pending === "update"}
      deleteLabel={t(`${section}.delete_selected`)}
      onDelete={() => { void deleteSelected(); }}
      onClear={() => { setFailures(null); clearSelection(); }}
      recovery={(
        <BatchRecovery
          result={failures}
          busy={busy}
          targets={failures?.projectId ? move?.targets ?? [] : tasks}
          destination={failures?.projectId ? move?.destination(failures.projectId) : undefined}
          onRetry={retry}
        />
      )}
      actions={(
        <>
          <BatchEditMenus {...menu} routine={routine} tasks={tasks} disabled={busy} onUpdate={applyUpdate} />
          {move?.render(busy, moveSelected)}
        </>
      )}
    />
  );
}

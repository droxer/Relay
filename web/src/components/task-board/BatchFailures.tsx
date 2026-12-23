"use client";

import { useTranslation } from "react-i18next";
import { RelayApiError } from "../../api-client/client";
import { taskFlowErrorKey } from "../../lib/taskFlow";
import { taskRef } from "../../lib/taskRef";
import type { BatchOutcome } from "../../lib/taskSelection";
import type { TaskAssignmentChange } from "../../lib/taskAssignment";
import type { RelayTaskListItem, RoutineState, TaskPriority, TaskStatus } from "../../types";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";

export type BatchUpdateAction =
  | { kind: "status"; status: TaskStatus }
  | { kind: "priority"; priority: TaskPriority }
  | { kind: "assignment"; change: TaskAssignmentChange; label?: string }
  | { kind: "tags"; mode: "add" | "remove"; tag: string }
  | { kind: "dueDate"; dueDate: string }
  | { kind: "routineState"; routineState: Extract<RoutineState, "active" | "paused"> };

export type BatchFailures = Pick<BatchOutcome, "failed"> & {
  projectId?: string;
  update?: BatchUpdateAction;
};

/** Intersect the original failures with the current selection. Filtering,
 * paging or checking another row must never widen a retry. */
export function BatchRecovery({ result, targets, busy, destination, onRetry }: {
  result: BatchFailures | null;
  targets: readonly RelayTaskListItem[];
  busy: boolean;
  destination?: string;
  onRetry: (tasks: RelayTaskListItem[]) => void;
}) {
  const { t } = useTranslation();
  if (!result || (result.projectId && !destination)) return null;
  const failures = new Map(result.failed.map(row => [row.id, row.error]));
  const retry = targets.filter(task => failures.has(task.id));
  if (!retry.length) return null;
  const isUpdate = Boolean(result.projectId || result.update);
  const label = t("issues.failure_details", { total: retry.length });
  const retryLabel = destination
    ? t("issues.retry_move", { project: destination })
    : result.update
      ? t("issues.retry_update")
      : t("issues.retry_delete");
  return (
    <>
      <Popover>
        <PopoverTrigger render={<Button type="button" variant="ghost" />}>{label}</PopoverTrigger>
        <PopoverContent align="start" side="top">
          <PopoverTitle>{label}</PopoverTitle>
          <ul className="batch-failures">
            {retry.map(task => {
              const error = failures.get(task.id);
              const key = error instanceof RelayApiError ? (error.code === "task_execution_active" && !isUpdate
                ? "errors.task_execution_active" : taskFlowErrorKey(error.code)) : undefined;
              return (
                <li key={task.id}>
                  <strong>{taskRef(task)} {task.title}</strong>
                  <p>{t(key ?? (isUpdate ? "errors.save_task" : "errors.delete_task"))}</p>
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </Popover>
      <Button type="button" variant="outline" className="batch-retry" disabled={busy} onClick={() => onRetry(retry)}>
        {retryLabel}
      </Button>
    </>
  );
}

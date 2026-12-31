"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  assignTask,
  createTask,
  deleteTask,
  RelayApiError,
  resumeAutomation,
  setTaskPrerequisites,
  startTask,
  updateTask
} from "../../api";
import { useDialogs } from "../../components/ui/DialogProvider";
import { waitingForCommands } from "../../lib/taskDispatch";
import { taskFlowErrorKey } from "../../lib/taskFlow";
import { batchOutcome, type BatchOutcome } from "../../lib/taskSelection";
import type { BatchTaskUpdate } from "../../lib/batchTaskActions";
import type { CreateTaskInput, RelayTaskSummary, TaskMutationInput, TaskRunAssignment } from "../../types";
import { invalidateTaskState } from "../taskStateQueries";
import { useMutationError } from "../useMutationError";
import { AUTOMATIONS_PAGE_KEY, HOME_TASKS_QUERY_KEY, ISSUES_PAGE_KEY, TASKS_QUERY_KEY, THREAD_TASKS_QUERY_KEY } from "../useRelayData";
import { TASK_RECORD_QUERY_KEY } from "../useTaskRecord";
import { invalidateNodes, invalidateSessions, invalidateTasks } from "./invalidation";
import { cacheTask, filterTaskLists, publishTaskState, taskLists } from "./taskCache";
import { cacheSession } from "./threadCache";
export const TASK_UPDATE_MUTATION_KEY = ["task-update"] as const;
export type TaskUpdateVariables = { taskId: string; input: TaskMutationInput; batchMove?: boolean };

export function useCreateTaskMutation({ onTaskSaveError }: { onTaskSaveError?: (messageKey: string) => void } = {}) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  function taskSaveError(context: string, error: unknown, key = "errors.save_task") {
    if (error instanceof RelayApiError) {
      const code = error.code ?? error.message;
      if (code === "task_artifact_paths_invalid") key = "task_delivery.scope";
      if (code === "connection_grants_changed") key = "connections.changed";
      if (code === "connection_trigger_grant_required") key = "connections.trigger_required";
      if (code === "connection_client_update_required") key = "composer.connections_client_outdated";
    }
    if (onTaskSaveError) onTaskSaveError(key);
    else onRelayError(context, key)(error);
  }
  return useMutation({
    mutationFn: (input: CreateTaskInput) => createTask(input),
    onSuccess: async (task, input) => {
      if (input.connectionGrants) void queryClient.invalidateQueries({ queryKey: ["connections"] });
      // A list poll started before creation can still carry the old rows.
      // Cancel it before publishing the new task or automation, otherwise its
      // response removes the new record until another refresh.
      await queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY });
      cacheTask(queryClient, task);
      void queryClient.invalidateQueries({
        queryKey: TASKS_QUERY_KEY, predicate: query =>
          query.state.data === undefined
          || query.queryKey[TASKS_QUERY_KEY.length] === HOME_TASKS_QUERY_KEY[TASKS_QUERY_KEY.length]
          || query.queryKey[TASKS_QUERY_KEY.length] === ISSUES_PAGE_KEY[TASKS_QUERY_KEY.length]
          || (task.isRoutine && query.queryKey[TASKS_QUERY_KEY.length] === AUTOMATIONS_PAGE_KEY[TASKS_QUERY_KEY.length])
          || query.queryKey[TASKS_QUERY_KEY.length] === THREAD_TASKS_QUERY_KEY[TASKS_QUERY_KEY.length]
          || query.queryKey.at(-1) === "project-dashboard"
          || query.queryKey[TASKS_QUERY_KEY.length + 1] === "prerequisite-choices",
      });
    },
    onError: (error) => taskSaveError("Failed to create task", error),
  });
}

export function useUpdateTaskMutation({ onTaskSaveError }: { onTaskSaveError?: (messageKey: string) => void } = {}) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  function taskSaveError(context: string, error: unknown, key = "errors.save_task") {
    if (error instanceof RelayApiError) {
      const code = error.code ?? error.message;
      if (code === "connection_grants_changed") key = "connections.changed";
      if (code === "connection_trigger_grant_required") key = "connections.trigger_required";
      if (code === "connection_client_update_required") key = "composer.connections_client_outdated";
    }
    if (onTaskSaveError) onTaskSaveError(key);
    else onRelayError(context, key)(error);
  }
  return useMutation({
    mutationKey: TASK_UPDATE_MUTATION_KEY,
    onSettled: (_data, _error, { input }) => {
      if (input.connectionGrants) void queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
    mutationFn: ({ taskId, input }: TaskUpdateVariables) => updateTask(taskId, input),
    onMutate: async ({ taskId, input }) => {
      // Keep the reviewed work visible until acceptance actually commits;
      // an optimistic done would unmount the brief before a stale refusal.
      if (input.reviewRevision) {
        await queryClient.cancelQueries({ queryKey: [TASK_RECORD_QUERY_KEY, taskId] });
        return;
      }
      const { status, priority, dueDate, assignedAgentId, assignedTeamId } = input;
      const assignmentChanged = assignedAgentId !== undefined || assignedTeamId !== undefined;
      if (!status && !priority && dueDate === undefined && !assignmentChanged) return;
      await queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY });
      return taskLists(queryClient).flatMap(([key, rows]) => {
        const previous = rows.find(task => task.id === taskId);
        if (!previous) return [];
        const next = {
          ...previous,
          ...(status ? { status, workflowStage: status === "blocked" || status === "waiting_for_human" ? previous.workflowStage : status } : {}),
          // A task moved off its wait no longer asks anything.
          ...(status && status !== "waiting_for_human" ? { awaiting: null } : {}),
          ...(priority ? { priority } : {}),
          ...(dueDate !== undefined ? { dueDate: dueDate || undefined } : {}),
          ...(assignmentChanged
            ? {
              assignedAgentId: assignedAgentId || undefined,
              assignedTeamId: assignedTeamId || undefined,
              ...(assignedAgentId ? {} : { assignedAgent: undefined }),
            }
            : {}),
        };
        const optimistic = queryClient.setQueryData<RelayTaskSummary[]>(key, current =>
          current?.map(row => row.id === taskId ? next : row))?.find(row => row.id === taskId);
        return [{ key, previous, optimistic }];
      });
    },
    onSuccess: (task, { input }) => publishTaskState(queryClient, task, task.id, Boolean(input.reviewRevision)),
    onError: (error, { taskId, batchMove }, context) => {
      for (const { key, previous, optimistic } of context ?? []) {
        // A newer edit or read can supersede the optimistic row.
        queryClient.setQueryData<RelayTaskSummary[]>(key, current =>
          current?.map(task => task.id === taskId && task === optimistic ? previous : task));
      }
      const key = error instanceof RelayApiError ? taskFlowErrorKey(error.code) : undefined;
      if (!batchMove) taskSaveError("Failed to update task", error, key);
      invalidateTaskState(queryClient, [taskId]);
    },
  });
}

export function useBatchUpdateTasksMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  return useMutation({
    mutationFn: async ({ updates }: { updates: readonly BatchTaskUpdate[] }): Promise<BatchOutcome> => {
      const results = await Promise.allSettled(
        updates.map(({ taskId, input }) => updateTask(taskId, input)),
      );
      return batchOutcome(updates.map((item) => item.taskId), results);
    },
    onSuccess: ({ succeeded, failed }) => {
      if (failed.length > 0) {
        const first = failed[0].error;
        const key = first instanceof RelayApiError ? taskFlowErrorKey(first.code) : undefined;
        const summary = t("issues.update_failed", { updated: succeeded.length, failed: failed.length });
        reportMutationError("Failed to update tasks", first, [summary, t(key ?? "errors.save_task")].join(" "));
      }
      invalidateTaskState(queryClient, succeeded);
    },
    onError: (error: unknown) => {
      reportMutationError("Failed to update tasks", error, t("errors.save_task"));
      void invalidateTasks(queryClient);
    },
  });
}

export function useDeleteTaskMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string }) => deleteTask(taskId),
    onSuccess: (_result, { taskId }) => {
      filterTaskLists(queryClient, task => task.id !== taskId);
    },
    onSettled: () => {
      void invalidateTasks(queryClient);
      void invalidateSessions(queryClient);
    },
    onError: (error: unknown) => {
      const messageKey = error instanceof RelayApiError && error.code === "task_execution_active"
        ? "errors.task_execution_active"
        : "errors.delete_task";
      onRelayError("Failed to delete task", messageKey)(error);
    },
  });
}

export function useDeleteTasksMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: async ({ taskIds }: { taskIds: readonly string[] }): Promise<BatchOutcome> => {
      const results = await Promise.allSettled(taskIds.map((taskId) => deleteTask(taskId)));
      return batchOutcome(taskIds, results);
    },
    onSuccess: ({ succeeded, failed }) => {
      if (succeeded.length > 0) {
        const removed = new Set(succeeded);
        filterTaskLists(queryClient, task => !removed.has(task.id));
      }
      // One toast for the batch, not one per record: a selection of twenty
      // blocked tasks would otherwise bury the board in identical messages.
      if (failed.length > 0) {
        const active = failed.find(({ error }) => error instanceof RelayApiError && error.code === "task_execution_active");
        const messageKey = active ? "errors.task_execution_active" : "errors.delete_task";
        const summary = t("issues.delete_failed", { deleted: succeeded.length, failed: failed.length });
        reportMutationError("Failed to delete tasks", failed[0].error, [summary, t(messageKey)].join(" "));
      }
    },
    onError: onRelayError("Failed to delete tasks", "errors.delete_task"),
    onSettled: () => {
      void invalidateTasks(queryClient);
      void invalidateSessions(queryClient);
    },
  });
}

export function useAssignTaskMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ taskId, agentId }: { taskId: string; agentId: string }) => assignTask(taskId, agentId),
    onSuccess: (task) => publishTaskState(queryClient, task),
    onError: onRelayError("Failed to assign task", "errors.task_action"),
  });
}

export function useStartTaskMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({
      taskId,
      ...input
    }: {
      taskId: string;
      assignments?: TaskRunAssignment[];
    }) => startTask(taskId, input),
    onSuccess: async (result, { taskId }) => {
      if (result.session) cacheSession(queryClient, result.session);
      await publishTaskState(queryClient, result.task, taskId);
      if (result.dispatch.code === "task_workflow_review_required") {
        void queryClient.invalidateQueries({ queryKey: ["task-workflow-review", taskId] });
      }
      void invalidateNodes(queryClient);
      announce({
        message:
          (waitingForCommands(result.dispatch) ? t("recovery.command_wait.body")
            : result.dispatch.code === "task_workflow_review_required" ? t("task_delivery.review_workflow")
            : result.dispatch.code === "task_wip_limit" ? t("backlog.wip_wait") : result.dispatch.message) ??
          (result.dispatch.state === "rejected"
            ? t("backlog.toast_start_rejected")
            : t("backlog.toast_started")),
        tone: result.dispatch.state === "rejected"
          ? "error"
          : result.dispatch.state === "started"
            ? "success"
            : "info",
      });
    },
    onError: (error, { taskId }) => {
      onRelayError("Failed to start task", "errors.task_action")(error);
      invalidateTaskState(queryClient, [taskId]);
    },
  });
}

export function useResumeAutomationMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string }) => resumeAutomation(taskId),
    onSuccess: async (task) => {
      await publishTaskState(queryClient, task);
      announce({ message: t("automation.resumed_toast"), tone: "success" });
    },
    onError: (error, { taskId }) => {
      onRelayError("Failed to resume automation", "errors.task_action")(error);
      invalidateTaskState(queryClient, [taskId]);
    },
  });
}

export function useSetTaskPrerequisitesMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ taskId, prerequisiteTaskIds }: { taskId: string; prerequisiteTaskIds: string[] }) =>
      setTaskPrerequisites(taskId, prerequisiteTaskIds),
    onSuccess: (task) => {
      cacheTask(queryClient, task);
      // A dependent's `unblocks` and every list row's `waitingOn` changed too.
      void invalidateTasks(queryClient);
      void queryClient.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY] });
    },
    onError: onRelayError("Failed to save prerequisites", "errors.save_prerequisites"),
  });
}

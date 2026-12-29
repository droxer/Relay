"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  applySetupTasks,
  archiveProject,
  createProject,
  deleteProject,
  RelayApiError,
  startProjectSetup,
  unarchiveProject,
  updateProject
} from "../../api";
import { saveProjectBot } from "../../api-client/project-manager";
import { useDialogs } from "../../components/ui/DialogProvider";
import { projectCleanupNotice, projectDeleteBlockingThreadId, projectDeleteErrorMessage } from "../../lib/projectDeletion";
import { removeThreadDetail, THREAD_DETAIL_KEY } from "../../lib/threadDetailQuery";
import { threadLabel } from "../../lib/threads";
import type { ApplySetupTasksInput, CreateAgentInput, CreateProjectInput, ProjectIndexRow, ProjectListItem, ProjectRecord, RelaySession, RelayTask, RelayTaskSummary, StartProjectSetupInput, UpdateProjectInput } from "../../types";
import { PROJECT_DIRECTORY_ENTRY_QUERY_KEY, PROJECT_INDEX_QUERY_KEY, PROJECT_RECORD_QUERY_KEY } from "../projectQueries";
import { useMutationError } from "../useMutationError";
import { PROJECTS_QUERY_KEY, SESSIONS_QUERY_KEY, TASKS_QUERY_KEY } from "../useRelayData";
import { invalidateIssues, invalidateProjects, invalidateSessions, invalidateTasks, invalidateTeamWorkflowChoices } from "./invalidation";
import { cacheProject } from "./projectCache";
import { cacheTask, filterTaskLists } from "./taskCache";
type ApplySetupTasksMutation = {
  projectId: string;
  input: ApplySetupTasksInput;
  onTasksCreated?: (tasks: RelayTask[]) => void;
  onViewTasks?: () => void;
};

export function useCreateProjectMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: (input: CreateProjectInput) => createProject(input),
    onSuccess: async ({ project }) => {
      const keys = [PROJECTS_QUERY_KEY, PROJECT_INDEX_QUERY_KEY];
      const cached = keys.filter(key => {
        const state = queryClient.getQueryState(key);
        return state?.data !== undefined && !state.isInvalidated;
      });
      await Promise.all(cached.map(queryKey => queryClient.cancelQueries({ queryKey, exact: true })));
      cacheProject(queryClient, project);
      for (const queryKey of keys) {
        if (!cached.includes(queryKey)) void queryClient.invalidateQueries({ queryKey, exact: true });
      }
    },
    onError: onRelayError("Failed to create project", "errors.save_project"),
  });
}

export function useStartProjectSetupMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ projectId, input }: { projectId: string; input: StartProjectSetupInput }) =>
      startProjectSetup(projectId, input),
    onSuccess: ({ project }) => {
      cacheProject(queryClient, project);
      void invalidateProjects(queryClient);
      void invalidateTasks(queryClient);
    },
    onError: onRelayError("Failed to start project setup", "errors.start_project_setup"),
  });
}

export function useApplySetupTasksMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  return useMutation({
    mutationFn: ({ projectId, input }: ApplySetupTasksMutation) =>
      applySetupTasks(projectId, input),
    onSuccess: async ({ project, tasks }, { onTasksCreated, onViewTasks }) => {
      await queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY });
      cacheProject(queryClient, project);
      tasks.forEach(task => cacheTask(queryClient, task));
      void invalidateTasks(queryClient);
      void invalidateIssues(queryClient);
      if (tasks.length) {
        onTasksCreated?.(tasks);
        announce({
          message: t("project.tasks_created", { count: tasks.length }),
          tone: "success",
          ...(onViewTasks ? { action: { label: t("project.view_tasks"), onClick: onViewTasks } } : {}),
        });
      }
    },
  });
}

export function useSetProjectBotMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ id, agent, version, feishuIntegrationId, telegramIntegrationId, automationReportsEnabled, taskUpdatesEnabled, taskRecoveryMode }: {
      id: string; agent: CreateAgentInput | null; version: number; feishuIntegrationId?: string | null; telegramIntegrationId?: string | null; automationReportsEnabled?: boolean; taskUpdatesEnabled?: boolean; taskRecoveryMode?: ProjectRecord["taskRecoveryMode"];
    }) => saveProjectBot(id, agent, version, feishuIntegrationId, telegramIntegrationId, automationReportsEnabled, taskUpdatesEnabled, taskRecoveryMode),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY });
      cacheProject(queryClient, result.project);
      queryClient.setQueryData(["project-manager", result.project.id], result);
      void invalidateProjects(queryClient);
      void invalidateIssues(queryClient);
      void invalidateTeamWorkflowChoices(queryClient);
      void queryClient.invalidateQueries({ queryKey: ["channel-project"] });
    },
    onError: (error) => {
      if (error instanceof RelayApiError && error.code === "project_bot_name_taken") return;
      if (error instanceof RelayApiError && error.status === 409) {
        void invalidateProjects(queryClient);
        void queryClient.invalidateQueries({ queryKey: ["channel-project"] });
      }
      onRelayError("Failed to change Project Bot", "errors.save_project")(error);
    },
  });
}

export function useUpdateProjectMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ projectId, input, baseProject }: { projectId: string; input: UpdateProjectInput; baseProject?: ProjectRecord }) =>
      updateProject(projectId, input, baseProject),
    onSuccess: async ({ project }, { input, baseProject }) => {
      const change = input.memberChange;
      const editsMemberText = change?.op === "update"
        && input.botAgentId === undefined
        && Object.keys(change.fields).every(field => field === "instructions");
      const directoryCached = Boolean(baseProject) && (
        queryClient.getQueryData(PROJECTS_QUERY_KEY) !== undefined || queryClient.getQueryData(PROJECT_INDEX_QUERY_KEY) !== undefined);
      if (directoryCached) await queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY });
      cacheProject(queryClient, project);
      if (!directoryCached) void invalidateProjects(queryClient);
      if (input.name !== undefined || input.enabled !== undefined) void invalidateTeamWorkflowChoices(queryClient);
      if (!editsMemberText) void invalidateIssues(queryClient);
    },
    onError: (error, { input }) => {
      // Project editors reconcile version conflicts and show a confirmation.
      // A generic failure toast here incorrectly blames the computer/roster.
      if (error instanceof RelayApiError && error.code === "project_version_conflict") {
        return;
      }
      if (input.memberChange && error instanceof RelayApiError
        && error.status === 400 && error.code === "project_patch_unsupported") return;
      onRelayError("Failed to update project", "errors.save_project")(error);
    },
  });
}

export function useArchiveProjectMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ projectId, expectedVersion }: { projectId: string; expectedVersion: number }) =>
      archiveProject(projectId, expectedVersion),
    onSuccess: ({ project }) => {
      cacheProject(queryClient, project);
      void invalidateProjects(queryClient);
      void invalidateTeamWorkflowChoices(queryClient);
      void invalidateSessions(queryClient);
      void invalidateTasks(queryClient);
    },
    onError: onRelayError("Failed to archive project", "errors.archive_project"),
  });
}

export function useUnarchiveProjectMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();
  return useMutation({
    mutationFn: ({ projectId, expectedVersion }: { projectId: string; expectedVersion: number }) =>
      unarchiveProject(projectId, expectedVersion),
    onSuccess: ({ project }) => {
      cacheProject(queryClient, project);
      void invalidateProjects(queryClient);
      void invalidateTeamWorkflowChoices(queryClient);
      void invalidateSessions(queryClient);
      void invalidateTasks(queryClient);
      announce({ message: t("project.unarchived"), tone: "success" });
    },
    onError: (error: unknown) => {
      if (error instanceof RelayApiError && error.code === "project_version_conflict") void invalidateProjects(queryClient);
      const nameTaken = error instanceof RelayApiError && error.code === "project_name_taken";
      reportMutationError(
        "Failed to unarchive project",
        error,
        t(nameTaken ? "errors.unarchive_project_name_taken" : "errors.unarchive_project"),
      );
    },
  });
}

export function useDeleteProjectMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();
  return useMutation({
    /* `openThread` lets a refusal offer the thread that blocks it; it rides
       the variables because only the caller can navigate. */
    mutationFn: ({ projectId, expectedVersion }: {
      projectId: string;
      expectedVersion: number;
      openThread?: (sessionId: string) => void;
    }) => deleteProject(projectId, expectedVersion),
    onSuccess: async ({ deletedProjectId, workspaceCleanup, detachedTaskIds }) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY }),
        queryClient.cancelQueries({ queryKey: SESSIONS_QUERY_KEY }),
        queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY }),
      ]);
      queryClient.setQueryData<ProjectListItem[]>(PROJECTS_QUERY_KEY, (current) =>
        current?.filter((project) => project.id !== deletedProjectId));
      queryClient.setQueryData<ProjectIndexRow[]>(PROJECT_INDEX_QUERY_KEY, (current) =>
        current?.filter((project) => project.id !== deletedProjectId));
      for (const [key, detail] of queryClient.getQueriesData<RelaySession>({ queryKey: THREAD_DETAIL_KEY })) {
        if (detail?.projectId === deletedProjectId) removeThreadDetail(queryClient, String(key[1]));
      }
      queryClient.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, (current) =>
        current?.filter((session) => session.projectId !== deletedProjectId));
      filterTaskLists(queryClient, task => task.projectId !== deletedProjectId);
      await Promise.all([invalidateProjects(queryClient), invalidateSessions(queryClient), invalidateTasks(queryClient), invalidateTeamWorkflowChoices(queryClient)]);
      queryClient.removeQueries({ queryKey: [...PROJECT_RECORD_QUERY_KEY, deletedProjectId] });
      queryClient.removeQueries({ queryKey: [...PROJECT_DIRECTORY_ENTRY_QUERY_KEY, deletedProjectId] });
      queryClient.removeQueries({ queryKey: ["workspace-files", `project:${deletedProjectId}`] });
      queryClient.removeQueries({ queryKey: ["workspace-file", `project:${deletedProjectId}`] });
      queryClient.removeQueries({
        predicate: (query) => query.queryKey[0] === "task-record"
          && (query.state.data as RelayTask | undefined)?.projectId === deletedProjectId
      });
      const cleanup = projectCleanupNotice(workspaceCleanup);
      const detached = detachedTaskIds?.length
        ? ` ${t("project.tasks_detached", { count: detachedTaskIds.length })}`
        : "";
      announce({
        message: `${t("project.deleted")}. ${t(cleanup.key)}${detached}`,
        tone: cleanup.tone,
      });
    },
    onError: (error: unknown, { openThread }) => {
      // A stale version means the project changed underneath the dialog; load
      // the current one so the next attempt can succeed.
      if (error instanceof RelayApiError && error.code === "project_version_conflict") void invalidateProjects(queryClient);
      const sessions = queryClient.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY) ?? [];
      const tasks = queryClient.getQueryData<RelayTaskSummary[]>(TASKS_QUERY_KEY) ?? [];
      const message = projectDeleteErrorMessage(
        error,
        (sessionId) => {
          const session = sessions.find((candidate) => candidate.id === sessionId);
          return session ? threadLabel(session) : undefined;
        },
        (taskId) => tasks.find((candidate) => candidate.id === taskId)?.title || undefined,
      );
      const blockingThreadId = projectDeleteBlockingThreadId(error);
      const action = blockingThreadId && openThread
        ? { label: t("project.delete_open_blocking_thread"), onClick: () => openThread(blockingThreadId) }
        : undefined;
      reportMutationError("Failed to delete project", error, t(message.key, message.values), action);
    },
  });
}

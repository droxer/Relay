"use client";

import type { CreateAgentInput } from "../types";
import { saveProjectBot } from "../api-client/project-manager";
import { taskFlowErrorKey } from "../lib/taskFlow";
import { useSupersededQuestionStore } from "../lib/supersededQuestionStore";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  assignTask,
  answerPermissionRequest,
  setThreadPermissionMode,
  archiveProject,
  unarchiveProject,
  deleteProject,
  cancelRun,
  createTask,
  createProject,
  startProjectSetup,
  applySetupTasks,
  setTaskPrerequisites,
  createTeam,
  deleteSession,
  deleteTask,
  deleteTeam,
  RelayApiError,
  recordDecision,
  decideWorkflow,
  renameSession,
  requestThreadRecovery,
  resumeAutomation,
  runLogicalAgents,
  startTask,
  submitThreadMessage,
  updateTask,
  updateProject,
  updateTeam,
  updateTeamMemberConfig,
} from "../api";
import type { AgentRunInput, AgentTeam, AgentTeamsResponse, ApplySetupTasksInput, CreateProjectInput, StartProjectSetupInput, CreateTaskInput, ProjectListItem, ProjectRecord, RelaySession, RelayTask, RelayTaskListItem, RelayTaskSummary, TaskMutationInput, TaskRunAssignment, TeamMemberConfigPatch, TeamMutationInput, ThreadMessageInput, ThreadRecoveryInput, UpdateProjectInput } from "../types";
import { isTaskListScope } from "../domain-types/tasks";
import type { PermissionAnswerInput } from "../lib/permissionRequests";
import type { ThreadPermissionMode, WorkflowAttemptBinding } from "relay-core";
import { AUTOMATIONS_PAGE_KEY, COMPUTER_TASKS_QUERY_KEY, HOME_TASKS_QUERY_KEY, ISSUES_PAGE_KEY, NODES_QUERY_KEY, PROJECTS_QUERY_KEY, SESSIONS_QUERY_KEY, TASKS_QUERY_KEY, THREAD_TASKS_QUERY_KEY } from "./useRelayData";
import { HOME_STATS_QUERY_KEY } from "./useHomeStats";
import { useMutationError } from "./useMutationError";
import { WORKSPACE_ACTIVITY_QUERY_KEY } from "./useWorkspaceActivity";
import { applyProjectDiscussionDeletions, PROJECT_DISCUSSIONS_QUERY_KEY, removeCachedProjectDiscussion } from "./useProjectDiscussions";
import { useDialogs } from "../components/ui/DialogProvider";
import { teamRecordKey, TEAMS_QUERY_KEY } from "./useTeams";
import { TEAM_WORKFLOW_CHOICES_KEY } from "./useProjectWorkflows";
import { TASK_RECORD_QUERY_KEY } from "./useTaskRecord";
import { isOlderTaskRevision, mergeTaskSummaryIntoTasks, taskSummaryFromTask } from "../lib/taskSummary";
import { batchOutcome, type BatchOutcome } from "../lib/taskSelection";
import { mergeProjectIntoProjects, projectDirectoryEntry, projectIndexRow } from "../lib/projectDirectory";
import { PROJECT_DIRECTORY_ENTRY_QUERY_KEY, PROJECT_INDEX_QUERY_KEY, PROJECT_RECORD_QUERY_KEY, projectDirectoryEntryKey, projectRecordKey } from "./projectQueries";
import type { ProjectIndexRow } from "../types";
import { projectCleanupNotice, projectDeleteBlockingThreadId, projectDeleteErrorMessage } from "../lib/projectDeletion";
import { threadLabel } from "../lib/threads";
import { cacheThreadQueue, THREAD_QUEUE_QUERY_KEY } from "../lib/threadQueue";
import { taskWorkflowSessionQueryKey } from "../lib/workflowRuns";
import { fetchSessionSnapshot, reconcileSessionSnapshot, refreshSessionAfterWrite } from "../lib/sessionSnapshotQuery";
import { observedSessionEventCount } from "../lib/sessionPollMerge";
import { invalidateTaskState, invalidateThreadTaskState } from "./taskStateQueries";

type TokenArg = { token?: string };

export const TASK_UPDATE_MUTATION_KEY = ["task-update"] as const;
export type TaskUpdateVariables = { taskId: string; input: TaskMutationInput; batchMove?: boolean };

type ApplySetupTasksMutation = {
  projectId: string;
  input: ApplySetupTasksInput;
  onTasksCreated?: (tasks: RelayTask[]) => void;
  onViewTasks?: () => void;
};

export function useRelayMutations({ onTaskSaveError }: {
  onTaskSaveError?: (messageKey: string) => void;
} = {}) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();

  const invalidateSessions = () => {
    void queryClient.invalidateQueries({ queryKey: HOME_STATS_QUERY_KEY });
    return queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY, exact: true });
  };
  const invalidateWorkspaceActivity = () => queryClient.invalidateQueries({ queryKey: WORKSPACE_ACTIVITY_QUERY_KEY });
  const invalidateTasks = () => queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });
  const invalidateIssues = () => queryClient.invalidateQueries({ queryKey: ISSUES_PAGE_KEY });
  const taskLists = () => queryClient.getQueriesData<RelayTaskSummary[]>({ queryKey: TASKS_QUERY_KEY })
    .filter((entry): entry is [typeof entry[0], RelayTaskSummary[]] => Array.isArray(entry[1]));
  const filterTaskLists = (keep: (task: RelayTaskSummary) => boolean) => {
    for (const [key] of taskLists()) {
      queryClient.setQueryData<RelayTaskSummary[]>(key, current => current?.filter(keep));
    }
  };
  const invalidateNodes = () => queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY, exact: true });
  const invalidateProjects = () => queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY });
  const invalidateTeamWorkflowChoices = () => queryClient.invalidateQueries({ queryKey: TEAM_WORKFLOW_CHOICES_KEY });
  const invalidateTaskWorkflowSession = (sessionId: string) =>
    queryClient.invalidateQueries({ queryKey: taskWorkflowSessionQueryKey(sessionId), exact: true });
  // Prefix on purpose: the teams list is keyed ["teams", userId] and nothing
  // else lives under "teams", so `exact` here would match no query at all.
  const invalidateTeams = () => queryClient.invalidateQueries({ queryKey: [TEAMS_QUERY_KEY] });
  const cacheSession = (session: RelaySession, { refreshExecution = false } = {}) => {
    // A compact response can need history reads after the write has succeeded.
    // The detail or stream will retry if those reads fail.
    const merge = () => reconcileSessionSnapshot(queryClient, session);
    const sync = refreshExecution && !session.execution
      ? refreshSessionAfterWrite(queryClient, session.id).catch(merge)
      : merge();
    void sync.catch(() => undefined);
    if (session.projectId) void queryClient.invalidateQueries({ queryKey: [...PROJECT_DISCUSSIONS_QUERY_KEY, session.projectId] });
  };
  const cacheTask = (task: RelayTask) => {
    const summary = taskSummaryFromTask(task);
    for (const [key] of taskLists()) {
      const first = key[TASKS_QUERY_KEY.length];
      const computerId = first === COMPUTER_TASKS_QUERY_KEY.at(-1) ? key[COMPUTER_TASKS_QUERY_KEY.length] : undefined;
      const projectId = computerId || isTaskListScope(first) ? undefined : first;
      const scope = computerId ? key[COMPUTER_TASKS_QUERY_KEY.length + 1]
        : projectId ? key[TASKS_QUERY_KEY.length + 1] : first;
      const bound = task.workspaceBinding?.computerId || task.computerId;
      const inWorkspace = computerId ? !task.projectId && (!bound || bound === computerId)
        : !projectId || projectId === task.projectId;
      const inScope = scope === "automations"
        ? task.isRoutine || (task.sourceRoutineId && ["assigned", "queued", "running", "waiting_for_human", "review"].includes(task.status))
        : scope === "board" ? !task.isRoutine && !task.sourceRoutineId : scope !== "issues" || !task.isRoutine;
      queryClient.setQueryData<RelayTaskSummary[]>(key, current => current && (
        inScope && inWorkspace
          ? mergeTaskSummaryIntoTasks(current, summary)
          : current.filter(row => row.id !== task.id || isOlderTaskRevision(summary, row))
      ));
    }
  };
  const publishTaskState = async (task: RelayTask, requestedTaskId = task.id, seedRecord = false) => {
    const queryKey = [TASK_RECORD_QUERY_KEY, task.id];
    await Promise.all([
      queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY }),
      queryClient.cancelQueries({ queryKey, exact: true }),
    ]);
    const summary = taskSummaryFromTask(task);
    queryClient.setQueryData<RelayTaskListItem>(queryKey, current => {
      if (!current) return seedRecord ? summary : undefined;
      return isOlderTaskRevision(summary, current) ? current : { ...current, ...summary };
    });
    cacheTask(task);
    invalidateTaskState(queryClient, [task.id, requestedTaskId, ...(task.sourceRoutineId ? [task.sourceRoutineId] : [])]);
  };
  const cacheProject = (project: ProjectRecord) => {
    const entry = projectDirectoryEntry(project);
    queryClient.setQueryData(projectRecordKey(project.id, project.version), { project });
    // Seed both readers before the index advertises the new version.
    queryClient.setQueryData<{ project: ProjectListItem }>(projectDirectoryEntryKey(project.id), current =>
      current && current.project.version > project.version ? current : { project: entry });
    queryClient.setQueryData<ProjectListItem[]>(PROJECTS_QUERY_KEY, (current) =>
      current?.some(row => row.id === project.id && row.version > project.version)
        ? current : current && mergeProjectIntoProjects(current, entry));
    queryClient.setQueryData<ProjectIndexRow[]>(PROJECT_INDEX_QUERY_KEY, (current) =>
      current?.some(row => row.id === project.id && row.version > project.version)
        ? current : current && mergeProjectIntoProjects(current, projectIndexRow(project)));
  };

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

  const renameSessionMutation = useMutation({
    mutationFn: ({ sessionId, title, token }: { sessionId: string; title: string } & TokenArg) =>
      renameSession(sessionId, title, token),
    onSuccess: (session) => {
      if (session.projectId) removeCachedProjectDiscussion(queryClient, session.id, session.projectId);
      cacheSession(session);
      void invalidateWorkspaceActivity();
    },
    onError: onRelayError("Failed to rename thread", "errors.rename_thread"),
  });

  const cacheSessionDeletions = (results: ReadonlyMap<string, RelaySession["execution"]>) => {
    if (!results.size) return;
    applyProjectDiscussionDeletions(queryClient, results);
    const requestedAt = new Date().toISOString();
    queryClient.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, current => current?.flatMap(session => {
      if (!results.has(session.id)) return [session];
      const execution = results.get(session.id);
      return execution ? [{ ...session, execution, deletionRequestedAt: session.deletionRequestedAt ?? requestedAt }] : [];
    }));
    void invalidateSessions();
    void queryClient.invalidateQueries({ queryKey: PROJECT_DISCUSSIONS_QUERY_KEY });
    void invalidateTasks();
    void queryClient.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY] });
    void invalidateWorkspaceActivity();
  };

  const deleteSessionMutation = useMutation({
    mutationFn: ({ sessionId, token }: { sessionId: string } & TokenArg) => deleteSession(sessionId, token),
    onSuccess: (execution, { sessionId }) => cacheSessionDeletions(new Map([[sessionId, execution]])),
    onError: onRelayError("Failed to delete thread", "errors.delete_thread"),
  });

  const deleteDiscussionsMutation = useMutation({
    mutationFn: async ({ ids, token }: { ids: readonly string[] } & TokenArg) => {
      const accepted = new Map<string, RelaySession["execution"]>();
      const failed: unknown[] = [];
      const concurrency = 5;
      for (let offset = 0; offset < ids.length; offset += concurrency) {
        const batch = ids.slice(offset, offset + concurrency);
        const results = await Promise.allSettled(batch.map(id => deleteSession(id, token)));
        results.forEach((result, index) => {
          if (result.status === "fulfilled") accepted.set(batch[index], result.value);
          else failed.push(result.reason);
        });
      }
      return { accepted, failed };
    },
    onSuccess: ({ accepted, failed }) => {
      cacheSessionDeletions(accepted);
      if (failed.length) {
        reportMutationError("Failed to delete discussions", failed[0], t("project.discussions_delete_failed", { count: failed.length }));
      }
    },
  });

  const cancelRunMutation = useMutation({
    mutationFn: ({
      sessionId,
      token,
      reason,
      expectedRunRequestId,
    }: { sessionId: string; reason?: string; taskId?: string; expectedRunRequestId?: string } & TokenArg) =>
      cancelRun(sessionId, token, reason, false, expectedRunRequestId),
    onSuccess: (session, { taskId }) => {
      invalidateThreadTaskState(queryClient, session, taskId);
      const queueKey = [...THREAD_QUEUE_QUERY_KEY, session.id];
      if (session.messageQueue) {
        cacheThreadQueue(queryClient, session.id, { ...session.messageQueue, eventCount: observedSessionEventCount(session) });
      }
      void queryClient.invalidateQueries({ queryKey: queueKey, exact: true });
      void invalidateNodes();
      // Stop can acknowledge a lease cancellation before the daemon exits.
      // Its response may omit execution, which the snapshot derives live.
      cacheSession(session, { refreshExecution: true });
    },
    onError: onRelayError("Failed to cancel active run", "errors.cancel_run"),
  });

  const recordDecisionMutation = useMutation({
    mutationFn: ({
      sessionId,
      kind,
      note,
      token,
    }: { sessionId: string; kind: "approve" | "reject" | "mark_done"; note?: string } & TokenArg) =>
      recordDecision(sessionId, kind, note, token),
    onSuccess: (session) => {
      cacheSession(session);
      invalidateThreadTaskState(queryClient, session);
    },
    onError: onRelayError("Failed to record decision", "errors.record_decision"),
  });

  const decideWorkflowMutation = useMutation({
    mutationFn: ({ sessionId, kind, binding, answer }: {
      sessionId: string;
      kind: "approve" | "reject" | "retry" | "cancel" | "answer" | "rework";
      binding: WorkflowAttemptBinding;
      answer?: string;
    }) => decideWorkflow(sessionId, kind, binding, answer),
    onSuccess: (session) => {
      cacheSession(session);
      invalidateThreadTaskState(queryClient, session);
      return invalidateTaskWorkflowSession(session.id);
    },
    onError: (error: unknown, { sessionId }) => {
      const isConflict = error instanceof RelayApiError && error.status === 409;
      onRelayError(
        "Failed to record workflow decision",
        isConflict ? "errors.workflow_decision_conflict" : "errors.workflow_decision",
      )(error);
      // A stale or already-decided attempt: refetch so the slip shows the
      // current attempt instead of offering the old one again.
      if (isConflict) {
        void invalidateSessions();
        void fetchSessionSnapshot(queryClient, sessionId).then(cacheSession, () => undefined);
        return invalidateTaskWorkflowSession(sessionId);
      }
    },
  });

  const answerPermissionMutation = useMutation({
    mutationFn: ({ sessionId, requestId, answer }: { sessionId: string; requestId: string; answer: PermissionAnswerInput }) =>
      answerPermissionRequest(sessionId, requestId, answer),
    onSuccess: (session) => cacheSession(session),
    onError: (error: unknown) => {
      // Someone answered first, or the run ended: the stream will drop the card.
      const messageKey = error instanceof RelayApiError && error.code === "permission_request_closed"
        ? "errors.permission_request_closed"
        : "errors.answer_permission";
      onRelayError("Failed to answer permission request", messageKey)(error);
    },
  });

  const threadPermissionModeMutation = useMutation({
    mutationFn: ({ sessionId, mode }: { sessionId: string; mode: ThreadPermissionMode }) =>
      setThreadPermissionMode(sessionId, mode),
    onSuccess: (session) => cacheSession(session),
    onError: onRelayError("Failed to set Thread permission mode", "errors.thread_permission_mode"),
  });

  const runLogicalAgentsMutation = useMutation({
    networkMode: "always",
    mutationFn: (input: AgentRunInput) => runLogicalAgents(input),
    onSuccess: (session) => {
      cacheSession(session);
      void invalidateNodes();
    },
  });

  const submitThreadMessageMutation = useMutation({
    networkMode: "always",
    mutationFn: ({ sessionId, input }: { sessionId: string; input: ThreadMessageInput }) =>
      submitThreadMessage(sessionId, input),
    onSuccess: (session, { input }) => {
      useSupersededQuestionStore.getState().clear(session.id);
      cacheSession(session);
      void invalidateNodes();
      if (input.intent !== "discuss") invalidateThreadTaskState(queryClient, session);
    },
    onError: (error, { sessionId }) => {
      if (!(error instanceof RelayApiError)) return;
      // The question was answered or replaced elsewhere: fetch the one the
      // task waits on now, so the prompt stops offering the stale one.
      if (error.code === "question_superseded") {
        useSupersededQuestionStore.getState().mark(sessionId);
        invalidateThreadTaskState(queryClient, { id: sessionId });
      }
      // A background task or another tab started a run before the composer
      // saw it. Refresh this thread so the next send can use its queue.
      if (error.code === "thread_run_active") {
        void fetchSessionSnapshot(queryClient, sessionId).then(cacheSession, () => undefined);
      }
    },
  });

  const requestThreadRecoveryMutation = useMutation({
    mutationFn: ({ sessionId, input }: { sessionId: string; input: ThreadRecoveryInput }) =>
      requestThreadRecovery(sessionId, input),
    onSuccess: (session) => {
      cacheSession(session);
      void invalidateNodes();
      invalidateThreadTaskState(queryClient, session);
    },
  });

  const createTaskMutation = useMutation({
    mutationFn: (input: CreateTaskInput) => createTask(input),
    onSuccess: async (task, input) => {
      if (input.connectionGrants) void queryClient.invalidateQueries({ queryKey: ["connections"] });
      // A list poll started before creation can still carry the old rows.
      // Cancel it before publishing the new task or automation, otherwise its
      // response removes the new record until another refresh.
      await queryClient.cancelQueries({ queryKey: TASKS_QUERY_KEY });
      cacheTask(task);
      void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY, predicate: query =>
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

  // Status, priority and due date are applied to the cache up front so a drag
  // or an inline row edit lands immediately instead of springing back until
  // the PATCH returns. They are plain values the lists read directly; the
  // drawer's other fields are normalized server-side and their latency is
  // hidden by the drawer closing anyway.
  const updateTaskMutation = useMutation({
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
      return taskLists().flatMap(([key, rows]) => {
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
    onSuccess: (task, { input }) => publishTaskState(task, task.id, Boolean(input.reviewRevision)),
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

  const deleteTaskMutation = useMutation({
    mutationFn: ({ taskId }: { taskId: string }) => deleteTask(taskId),
    onSuccess: (_result, { taskId }) => {
      filterTaskLists(task => task.id !== taskId);
    },
    onSettled: () => {
      void invalidateTasks();
      void invalidateSessions();
    },
    onError: (error: unknown) => {
      const messageKey = error instanceof RelayApiError && error.code === "task_execution_active"
        ? "errors.task_execution_active"
        : "errors.delete_task";
      onRelayError("Failed to delete task", messageKey)(error);
    },
  });

  // Batch delete from the board's selection bar. There is no bulk endpoint, so
  // the requests fan out and settle independently: one task that refuses to
  // delete (active work) must not strand the rest. The mutation resolves with
  // a per-record outcome and the caller reports the partial result — a batch
  // that half-failed is never announced as a clean success.
  const deleteTasksMutation = useMutation({
    mutationFn: async ({ taskIds }: { taskIds: readonly string[] }): Promise<BatchOutcome> => {
      const results = await Promise.allSettled(taskIds.map((taskId) => deleteTask(taskId)));
      return batchOutcome(taskIds, results);
    },
    onSuccess: ({ succeeded, failed }) => {
      if (succeeded.length > 0) {
        const removed = new Set(succeeded);
        filterTaskLists(task => !removed.has(task.id));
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
      void invalidateTasks();
      void invalidateSessions();
    },
  });

  const assignTaskMutation = useMutation({
    mutationFn: ({ taskId, agentId }: { taskId: string; agentId: string }) => assignTask(taskId, agentId),
    onSuccess: (task) => publishTaskState(task),
    onError: onRelayError("Failed to assign task", "errors.task_action"),
  });

  const startTaskMutation = useMutation({
    mutationFn: ({
      taskId,
      ...input
    }: {
      taskId: string;
      assignments?: TaskRunAssignment[];
    }) => startTask(taskId, input),
    onSuccess: async (result, { taskId }) => {
      if (result.session) cacheSession(result.session);
      await publishTaskState(result.task, taskId);
      void invalidateNodes();
      announce({
        message:
          (result.dispatch.code === "task_wip_limit" ? t("backlog.wip_wait") : result.dispatch.message) ??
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

  const resumeAutomationMutation = useMutation({
    mutationFn: ({ taskId }: { taskId: string }) => resumeAutomation(taskId),
    onSuccess: async (task) => {
      await publishTaskState(task);
      announce({ message: t("automation.resumed_toast"), tone: "success" });
    },
    onError: (error, { taskId }) => {
      onRelayError("Failed to resume automation", "errors.task_action")(error);
      invalidateTaskState(queryClient, [taskId]);
    },
  });

  const createTeamMutation = useMutation({
    mutationFn: (input: TeamMutationInput) => createTeam(input),
    onSuccess: () => {
      void invalidateTeams();
    },
    onError: onRelayError("Failed to create team", "errors.save_team"),
  });

  const createProjectMutation = useMutation({
    mutationFn: (input: CreateProjectInput) => createProject(input),
    onSuccess: async ({ project }) => {
      const keys = [PROJECTS_QUERY_KEY, PROJECT_INDEX_QUERY_KEY];
      const cached = keys.filter(key => {
        const state = queryClient.getQueryState(key);
        return state?.data !== undefined && !state.isInvalidated;
      });
      await Promise.all(cached.map(queryKey => queryClient.cancelQueries({ queryKey, exact: true })));
      cacheProject(project);
      for (const queryKey of keys) {
        if (!cached.includes(queryKey)) void queryClient.invalidateQueries({ queryKey, exact: true });
      }
    },
    onError: onRelayError("Failed to create project", "errors.save_project"),
  });

  const startProjectSetupMutation = useMutation({
    mutationFn: ({ projectId, input }: { projectId: string; input: StartProjectSetupInput }) =>
      startProjectSetup(projectId, input),
    onSuccess: ({ project }) => {
      cacheProject(project);
      void invalidateProjects();
      void invalidateTasks();
    },
    onError: onRelayError("Failed to start project setup", "errors.start_project_setup"),
  });

  // No shared error toast: the setup panel states the failure beside Apply,
  // and a retry creates only the tasks still missing.
  const applySetupTasksMutation = useMutation({
    mutationFn: ({ projectId, input }: ApplySetupTasksMutation) =>
      applySetupTasks(projectId, input),
    onSuccess: async ({ project, tasks }, { onTasksCreated, onViewTasks }) => {
      await queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY });
      cacheProject(project);
      tasks.forEach(cacheTask);
      void invalidateTasks();
      void invalidateIssues();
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

  const setTaskPrerequisitesMutation = useMutation({
    mutationFn: ({ taskId, prerequisiteTaskIds }: { taskId: string; prerequisiteTaskIds: string[] }) =>
      setTaskPrerequisites(taskId, prerequisiteTaskIds),
    onSuccess: (task) => {
      cacheTask(task);
      // A dependent's `unblocks` and every list row's `waitingOn` changed too.
      void invalidateTasks();
      void queryClient.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY] });
    },
    onError: onRelayError("Failed to save prerequisites", "errors.save_prerequisites"),
  });

  const setProjectBotMutation = useMutation({
    mutationFn: ({ id, agent, version, feishuIntegrationId, telegramIntegrationId }: {
      id: string; agent: CreateAgentInput | null; version: number; feishuIntegrationId?: string | null; telegramIntegrationId?: string | null;
    }) => saveProjectBot(id, agent, version, feishuIntegrationId, telegramIntegrationId),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: PROJECTS_QUERY_KEY });
      cacheProject(result.project);
      queryClient.setQueryData(["project-manager", result.project.id], result);
      void invalidateProjects();
      void invalidateIssues();
      void invalidateTeamWorkflowChoices();
      void queryClient.invalidateQueries({ queryKey: ["channel-project"] });
    },
    onError: (error) => {
      if (error instanceof RelayApiError && error.code === "project_bot_name_taken") return;
      onRelayError("Failed to change Project Bot", "errors.save_project")(error);
    },
  });

  const updateProjectMutation = useMutation({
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
      cacheProject(project);
      if (!directoryCached) void invalidateProjects();
      if (input.name !== undefined || input.enabled !== undefined) void invalidateTeamWorkflowChoices();
      if (!editsMemberText) void invalidateIssues();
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

  const archiveProjectMutation = useMutation({
    mutationFn: ({ projectId, expectedVersion }: { projectId: string; expectedVersion: number }) =>
      archiveProject(projectId, expectedVersion),
    onSuccess: ({ project }) => {
      cacheProject(project);
      void invalidateProjects();
      void invalidateTeamWorkflowChoices();
      void invalidateSessions();
      void invalidateTasks();
    },
    onError: onRelayError("Failed to archive project", "errors.archive_project"),
  });

  const unarchiveProjectMutation = useMutation({
    mutationFn: ({ projectId, expectedVersion }: { projectId: string; expectedVersion: number }) =>
      unarchiveProject(projectId, expectedVersion),
    onSuccess: ({ project }) => {
      cacheProject(project);
      void invalidateProjects();
      void invalidateTeamWorkflowChoices();
      void invalidateSessions();
      void invalidateTasks();
      announce({ message: t("project.unarchived"), tone: "success" });
    },
    onError: (error: unknown) => {
      if (error instanceof RelayApiError && error.code === "project_version_conflict") void invalidateProjects();
      const nameTaken = error instanceof RelayApiError && error.code === "project_name_taken";
      reportMutationError(
        "Failed to unarchive project",
        error,
        t(nameTaken ? "errors.unarchive_project_name_taken" : "errors.unarchive_project"),
      );
    },
  });

  const deleteProjectMutation = useMutation({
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
      queryClient.setQueryData<RelaySession[]>(SESSIONS_QUERY_KEY, (current) =>
        current?.filter((session) => session.projectId !== deletedProjectId));
      filterTaskLists(task => task.projectId !== deletedProjectId);
      await Promise.all([invalidateProjects(), invalidateSessions(), invalidateTasks(), invalidateTeamWorkflowChoices()]);
      queryClient.removeQueries({ queryKey: [...PROJECT_RECORD_QUERY_KEY, deletedProjectId] });
      queryClient.removeQueries({ queryKey: [...PROJECT_DIRECTORY_ENTRY_QUERY_KEY, deletedProjectId] });
      queryClient.removeQueries({ queryKey: ["workspace-files", `project:${deletedProjectId}`] });
      queryClient.removeQueries({ queryKey: ["workspace-file", `project:${deletedProjectId}`] });
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] === "task-record"
        && (query.state.data as RelayTask | undefined)?.projectId === deletedProjectId });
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
      if (error instanceof RelayApiError && error.code === "project_version_conflict") void invalidateProjects();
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

  const updateTeamMutation = useMutation({
    mutationFn: ({ teamId, input }: { teamId: string; input: Partial<TeamMutationInput> }) =>
      updateTeam(teamId, input),
    onSuccess: (data) => {
      if (data?.team) queryClient.setQueryData(teamRecordKey(data.team.ownerUserId, data.team.id), data);
      void invalidateTeams();
      void invalidateTasks();
    },
    onError: onRelayError("Failed to update team", "errors.save_team"),
  });

  const updateTeamMemberConfigMutation = useMutation({
    mutationFn: ({ team, agentId, fields }: { team: AgentTeam; agentId: string; fields: TeamMemberConfigPatch }) =>
      updateTeamMemberConfig(team, agentId, fields),
    onSuccess: async ({ team, baseVersion }, { agentId }) => {
      const recordKey = teamRecordKey(team.ownerUserId, team.id);
      const rosterKey = [TEAMS_QUERY_KEY, team.ownerUserId];
      await Promise.all([
        queryClient.cancelQueries({ queryKey: recordKey, exact: true }),
        queryClient.cancelQueries({ queryKey: rosterKey, exact: true }),
      ]);
      queryClient.setQueryData<{ team: AgentTeam }>(recordKey, current =>
        (current?.team.version ?? -1) > (team.version ?? -1) ? current : { team });
      const roster = queryClient.getQueryData<AgentTeamsResponse>(rosterKey);
      const previous = roster?.teams.find(row => row.id === team.id);
      if (baseVersion === undefined || team.version === undefined || !roster || !previous || previous.version === undefined) {
        void invalidateTeams();
        return;
      }
      if (previous.version >= team.version) return;
      if (previous.version !== baseVersion) {
        void invalidateTeams();
        return;
      }
      const { role, participation } = team.memberConfigs?.[agentId] ?? {};
      const row = roster.view === "summary" ? {
        ...previous, version: team.version, updatedAt: team.updatedAt,
        memberConfigs: {
          ...previous.memberConfigs,
          [agentId]: { ...(role ? { role } : {}), ...(participation ? { participation } : {}) },
        },
      } : team;
      queryClient.setQueryData<AgentTeamsResponse>(rosterKey, {
        ...roster, teams: roster.teams.map(item => item.id === row.id ? row : item),
      });
    },
    onError: onRelayError("Failed to update team member", "errors.save_team"),
  });

  const deleteTeamMutation = useMutation({
    mutationFn: (teamId: string) => deleteTeam(teamId),
    onSuccess: () => {
      void invalidateTeams();
      void invalidateTasks();
    },
    onError: onRelayError("Failed to delete team", "errors.delete_team"),
  });

  return {
    renameSessionMutation,
    deleteSessionMutation,
    deleteDiscussionsMutation,
    cancelRunMutation,
    recordDecisionMutation,
    decideWorkflowMutation,
    answerPermissionMutation,
    threadPermissionModeMutation,
    runLogicalAgentsMutation,
    submitThreadMessageMutation,
    requestThreadRecoveryMutation,
    createTaskMutation,
    updateTaskMutation,
    deleteTaskMutation,
    deleteTasksMutation,
    assignTaskMutation,
    startTaskMutation,
    resumeAutomationMutation,
    createTeamMutation,
    createProjectMutation,
    startProjectSetupMutation,
    applySetupTasksMutation,
    setTaskPrerequisitesMutation,
    updateProjectMutation,
    setProjectBotMutation,
    archiveProjectMutation,
    unarchiveProjectMutation,
    deleteProjectMutation,
    updateTeamMutation,
    updateTeamMemberConfigMutation,
    deleteTeamMutation,
  };
}

"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ThreadPermissionMode, WorkflowAttemptBinding, WorkflowAttemptResult, WorkflowDecisionRecord } from "relay-core";
import {
  answerPermissionRequest,
  cancelRun,
  decideWorkflow,
  deleteSession,
  getSession,
  recordDecision,
  RelayApiError,
  renameSession,
  requestThreadRecovery,
  runLogicalAgents,
  setThreadPermissionMode,
  submitThreadMessage,
  type SessionSnapshotCache,
} from "../../api";
import { messageDeliveryUncertain } from "../../api-client/client";
import { recordedMessage } from "../../lib/messageRouting";
import { readThreadDetail } from "../../lib/threadDetailQuery";
import type { PermissionAnswerInput } from "../../lib/permissionRequests";
import { observedSessionEventCount } from "../../lib/sessionPollMerge";
import { sessionSnapshotKey } from "../../lib/sessionSnapshotRequest";
import { fetchSessionSnapshot } from "../../lib/sessionSnapshotQuery";
import { useSupersededQuestionStore } from "../../lib/supersededQuestionStore";
import { cacheThreadQueue, THREAD_QUEUE_QUERY_KEY } from "../../lib/threadQueue";
import type { AgentRunInput, RelaySession, ThreadMessageInput, ThreadRecoveryInput } from "../../types";
import { invalidateThreadTaskState } from "../taskStateQueries";
import { useMutationError } from "../useMutationError";
import { removeCachedProjectDiscussion } from "../useProjectDiscussions";
import { invalidateNodes, invalidateSessions, invalidateTaskWorkflowSession, invalidateWorkspaceActivity } from "./invalidation";
import { cacheSession, cacheSessionDeletions } from "./threadCache";
type TokenArg = { token?: string };

export function useRenameSessionMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ sessionId, title, token }: { sessionId: string; title: string } & TokenArg) =>
      renameSession(sessionId, title, token, queryClient.getQueryData(sessionSnapshotKey(sessionId))),
    onSuccess: (session) => {
      if (session.projectId) removeCachedProjectDiscussion(queryClient, session.id, session.projectId);
      cacheSession(queryClient, session);
      void invalidateWorkspaceActivity(queryClient);
    },
    onError: onRelayError("Failed to rename thread", "errors.rename_thread"),
  });
}

function requiredByTask(error: unknown) {
  return error instanceof RelayApiError && error.code === "thread_required_by_task";
}

export function useDeleteSessionMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  return useMutation({
    mutationFn: ({ sessionId, token }: { sessionId: string } & TokenArg) => deleteSession(sessionId, token),
    onSuccess: (execution, { sessionId }) => cacheSessionDeletions(queryClient, new Map([[sessionId, execution]])),
    onError: error => reportMutationError("Failed to delete thread", error,
      t(requiredByTask(error) ? "errors.thread_required_by_task" : "errors.delete_thread")),
  });
}

export function useDeleteDiscussionsMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  return useMutation({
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
      cacheSessionDeletions(queryClient, accepted);
      if (failed.length) {
        reportMutationError("Failed to delete discussions", failed[0], failed.every(requiredByTask)
          ? t("errors.thread_required_by_task") : t("project.discussions_delete_failed", { count: failed.length }));
      }
    },
  });
}

const cancellations = new WeakMap<object, Map<string, Promise<RelaySession>>>();

export function useCancelRunMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({
      sessionId,
      token,
      reason,
      expectedRunRequestId,
    }: { sessionId: string; reason?: string; taskId?: string; expectedRunRequestId?: string } & TokenArg) => {
      const pending = cancellations.get(queryClient) ?? new Map<string, Promise<RelaySession>>();
      cancellations.set(queryClient, pending);
      const key = JSON.stringify([sessionId, expectedRunRequestId, token, reason]);
      const active = pending.get(key);
      if (active) return active;
      const request = cancelRun(sessionId, token, reason, false, expectedRunRequestId,
        queryClient.getQueryData(sessionSnapshotKey(sessionId))).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
    onSuccess: (session, { taskId }) => {
      invalidateThreadTaskState(queryClient, session, taskId);
      void invalidateTaskWorkflowSession(queryClient, session.id);
      const queueKey = [...THREAD_QUEUE_QUERY_KEY, session.id];
      if (session.messageQueue) {
        cacheThreadQueue(queryClient, session.id, { ...session.messageQueue, eventCount: observedSessionEventCount(session) });
      }
      void queryClient.invalidateQueries({ queryKey: queueKey, exact: true });
      void invalidateNodes(queryClient);
      // Stop can acknowledge a lease cancellation before the daemon exits.
      // Its response may omit execution, which the snapshot derives live.
      cacheSession(queryClient, session, { refreshExecution: true });
    },
    onError: onRelayError("Failed to cancel active run", "errors.cancel_run"),
  });
}

export function useRecordDecisionMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({
      sessionId,
      kind,
      note,
      token,
    }: { sessionId: string; kind: "approve" | "reject" | "mark_done"; note?: string } & TokenArg) =>
      recordDecision(sessionId, kind, note, token, queryClient.getQueryData(sessionSnapshotKey(sessionId))),
    onSuccess: (session) => {
      cacheSession(queryClient, session);
      invalidateThreadTaskState(queryClient, session);
    },
    onError: onRelayError("Failed to record decision", "errors.record_decision"),
  });
}

export function useDecideWorkflowMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ sessionId, kind, binding, answer, budget }: {
      sessionId: string;
      kind: WorkflowDecisionRecord["kind"];
      binding: WorkflowAttemptBinding;
      budget?: WorkflowAttemptResult["requiredBudget"];
      answer?: string;
    }) => budget ? decideWorkflow(sessionId, kind, binding, answer, budget) : decideWorkflow(sessionId, kind, binding, answer),
    onSuccess: (session) => {
      cacheSession(queryClient, session);
      invalidateThreadTaskState(queryClient, session);
      return invalidateTaskWorkflowSession(queryClient, session.id);
    },
    onError: (error: unknown, { sessionId, kind }) => {
      const isConflict = error instanceof RelayApiError && error.status === 409;
      if (isConflict && kind === "retry" && error.code === "unsupported_reasoning_effort") {
        onRelayError("Failed to retry workflow step", "errors.workflow_retry_effort")(error);
        return;
      }
      onRelayError(
        "Failed to record workflow decision",
        isConflict ? "errors.workflow_decision_conflict" : "errors.workflow_decision",
      )(error);
      // A stale or already-decided attempt: refetch so the slip shows the
      // current attempt instead of offering the old one again.
      if (isConflict) {
        void invalidateSessions(queryClient);
        void fetchSessionSnapshot(queryClient, sessionId).then(session => cacheSession(queryClient, session), () => undefined);
        return invalidateTaskWorkflowSession(queryClient, sessionId);
      }
    },
  });
}

export function useAnswerPermissionMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ sessionId, requestId, answer }: { sessionId: string; requestId: string; answer: PermissionAnswerInput }) =>
      answerPermissionRequest(sessionId, requestId, answer, queryClient.getQueryData(sessionSnapshotKey(sessionId))),
    onSuccess: (session) => cacheSession(queryClient, session),
    onError: (error: unknown) => {
      // Someone answered first, or the run ended: the stream will drop the card.
      const messageKey = error instanceof RelayApiError && error.code === "permission_request_closed"
        ? "errors.permission_request_closed"
        : "errors.answer_permission";
      onRelayError("Failed to answer permission request", messageKey)(error);
    },
  });
}

export function useThreadPermissionModeMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ sessionId, mode }: { sessionId: string; mode: ThreadPermissionMode }) =>
      setThreadPermissionMode(sessionId, mode, queryClient.getQueryData(sessionSnapshotKey(sessionId))),
    onSuccess: (session) => cacheSession(queryClient, session),
    onError: onRelayError("Failed to set Thread permission mode", "errors.thread_permission_mode"),
  });
}

export function useRunLogicalAgentsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: (input: AgentRunInput) => runLogicalAgents(input),
    onSuccess: (session) => {
      cacheSession(queryClient, session);
      void invalidateNodes(queryClient);
    },
  });
}

export function useSubmitThreadMessageMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: async ({ sessionId, input }: { sessionId: string; input: ThreadMessageInput }) => {
      try {
        const receipt = await submitThreadMessage(sessionId, input, queryClient.getQueryData(sessionSnapshotKey(sessionId)));
        if (receipt?.id !== sessionId) throw new Error("Missing Thread message acknowledgement");
        return receipt;
      } catch (error) {
        if (!input.userMessageId || !messageDeliveryUncertain(error)) throw error;
        // A streamed event can arrive even when every POST response was lost.
        const messageId = input.userMessageId;
        const confirmed = (thread?: RelaySession) => {
          if (!thread) return;
          const event = recordedMessage(thread, sessionId, messageId);
          // A cached top-level receipt can belong to a different turn.
          if (!event) return;
          const messageRunRequestId = "messageRunRequestId" in event && typeof event.messageRunRequestId === "string"
            ? event.messageRunRequestId : undefined;
          return { ...thread, messageRunRequestId };
        };
        const live = confirmed(readThreadDetail(queryClient, sessionId));
        if (live) return live;
        const cache = queryClient.getQueryData<SessionSnapshotCache>(sessionSnapshotKey(sessionId));
        const snapshot = await getSession(sessionId, AbortSignal.timeout(5_000), { ...cache }).catch(() => undefined);
        const recovered = confirmed(snapshot) ?? confirmed(readThreadDetail(queryClient, sessionId));
        if (recovered) return recovered;
        throw error;
      }
    },
    onSuccess: (session, { input }) => {
      useSupersededQuestionStore.getState().clear(session.id);
      cacheSession(queryClient, session);
      void invalidateNodes(queryClient);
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
        void fetchSessionSnapshot(queryClient, sessionId).then(session => cacheSession(queryClient, session), () => undefined);
      }
    },
  });
}

export function useRequestThreadRecoveryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, input }: { sessionId: string; input: ThreadRecoveryInput }) =>
      requestThreadRecovery(sessionId, input),
    onSuccess: (session) => {
      cacheSession(queryClient, session);
      void invalidateNodes(queryClient);
      invalidateThreadTaskState(queryClient, session);
    },
  });
}

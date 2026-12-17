"use client";

import type { TFunction } from "i18next";
import { useDialogs } from "../components/ui/DialogProvider";
import { useRenameSessionMutation, useDeleteSessionMutation, useDeleteDiscussionsMutation } from "./mutations/useThreadMutations";
import type { RelaySession } from "../types";
import { removeSessionDetail } from "../lib/sessionDetailCache";
import { retainThreadDispatchView } from "../lib/threadDispatchView";

interface ThreadEditingInput {
  threads: RelaySession[];
  ownerId?: string;
  activeSessionId: string | undefined;
  token: string | undefined;
  /** Called after the open thread is deleted outright (not left pending). */
  onActiveThreadDeleted: () => void;
  t: TFunction;
}

/** Rename and delete for the thread rail, each behind its own dialog. A
    failed mutation surfaces through the mutation's own onError toast. */
export function useThreadEditing({ threads, ownerId, activeSessionId, token, onActiveThreadDeleted, t }: ThreadEditingInput) {
  const { prompt, confirm } = useDialogs();
  const renameSessionMutation = useRenameSessionMutation();
  const deleteSessionMutation = useDeleteSessionMutation();
  const deleteDiscussionsMutation = useDeleteDiscussionsMutation();

  async function renameThread(session: RelaySession) {
    const current = session.title?.trim() || session.taskGoal;
    const result = await prompt({
      title: t("thread.rename_prompt"),
      defaultValue: current,
      confirmLabel: t("thread.rename"),
    });
    const next = result?.trim();
    if (!next || next === current) return;
    try {
      await renameSessionMutation.mutateAsync({ sessionId: session.id, title: next, token });
    } catch {
      // mutation onError surfaces a toast.
    }
  }

  async function deleteThread(sessionId: string, title?: string) {
    const view = retainThreadDispatchView();
    try {
      const session = threads.find((s) => s.id === sessionId);
      const label = title ?? (session ? (session.title?.trim() || session.taskGoal) : sessionId);
      const ok = await confirm({
        title: t("thread.delete_confirm", { name: label }),
        message: t("thread.delete_message"),
        confirmLabel: t("thread.stop_and_delete"),
        tone: "danger",
      });
      if (!ok) return;
      const pending = await deleteSessionMutation.mutateAsync({ sessionId, token });
      if (!pending && ownerId) removeSessionDetail(ownerId, sessionId);
      if (!pending && activeSessionId === sessionId && view.isCurrent()) onActiveThreadDeleted();
    } catch {
      // mutation onError surfaces a toast.
    } finally {
      view.release();
    }
  }

  async function deleteDiscussions(ids: readonly string[]): Promise<readonly string[]> {
    if (!ids.length) return [];
    const view = retainThreadDispatchView();
    try {
      const ok = await confirm({
        title: t("project.discussions_delete_confirm", { count: ids.length }),
        message: t("project.discussions_delete_message"),
        confirmLabel: t("thread.stop_and_delete"),
        tone: "danger",
      });
      if (!ok) return [];
      const { accepted } = await deleteDiscussionsMutation.mutateAsync({ ids, token });
      for (const [id, pending] of accepted) {
        if (pending) continue;
        if (ownerId) removeSessionDetail(ownerId, id);
        if (activeSessionId === id && view.isCurrent()) onActiveThreadDeleted();
      }
      return [...accepted.keys()];
    } finally {
      view.release();
    }
  }

  return { renameThread, deleteThread, deleteDiscussions };
}

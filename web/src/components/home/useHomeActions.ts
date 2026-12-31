"use client";

import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { updateUserPreferences } from "../../api-client/auth";
import { useDialogs } from "@/components/ui/DialogProvider";
import { useMutationError } from "../../hooks/useMutationError";
import { useStartTaskMutation } from "../../hooks/mutations/useTaskMutations";
import { HOME_TASKS_QUERY_KEY, SESSIONS_QUERY_KEY } from "../../hooks/useRelayData";
import { taskStartMutationInput } from "../../lib/taskBoardForm";
import type { HomeItem } from "../../lib/homeQueue";
import type { CurrentUser, RelayTaskListItem, StartTaskResponse } from "../../types";

/** What Home does without leaving the page: snooze a queue row and start a
 *  ready task. Answering, approving, and accepting happen in the thread or
 *  record a row opens, never from Home. Snooze resolves true when it landed. */
export interface HomeActions {
  startTask: (task: RelayTaskListItem) => Promise<StartTaskResponse>;
  snooze: (item: HomeItem, onUndo?: () => void) => Promise<boolean>;
}

export function useHomeActions(setUser: (user: CurrentUser) => void): HomeActions {
  const { t } = useTranslation();
  const { announce } = useDialogs();
  const { reportMutationError } = useMutationError();
  const queryClient = useQueryClient();
  const startTaskMutation = useStartTaskMutation();

  const unsnooze = useCallback(async (item: HomeItem, onUndo?: () => void) => {
    try {
      const { user } = await updateUserPreferences({ homeSnoozes: { unsnooze: [item.key] } });
      setUser(user);
      onUndo?.();
      void queryClient.invalidateQueries({ queryKey: HOME_TASKS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
    } catch (error) {
      reportMutationError("Home: unsnooze", error, t("home.errors.snooze"));
    }
  }, [queryClient, reportMutationError, setUser, t]);

  const snooze = useCallback<HomeActions["snooze"]>(async (item, onUndo) => {
    try {
      const { user } = await updateUserPreferences({ homeSnoozes: { snooze: [{ key: item.key, stamp: item.stamp }] } });
      setUser(user);
      void queryClient.invalidateQueries({ queryKey: HOME_TASKS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
      announce({
        message: t("home.done.snoozed"),
        action: { label: t("queue.undo"), onClick: () => void unsnooze(item, onUndo) },
      });
      return true;
    } catch (error) {
      reportMutationError("Home: home.errors.snooze", error, t("home.errors.snooze"));
      return false;
    }
  }, [announce, queryClient, reportMutationError, setUser, t, unsnooze]);

  const startTask = useCallback<HomeActions["startTask"]>((task) =>
    startTaskMutation.mutateAsync(taskStartMutationInput(task)), [startTaskMutation]);

  return { snooze, startTask };
}

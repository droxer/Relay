"use client";

import { lazy, Suspense, createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOptionalDialogs } from "@/components/ui/DialogProvider";
import { navigateToAppPath, pathForAppState } from "../../lib/appRoute";
import type { TaskReview } from "../../types";
import { Dialog } from "../ui/dialog";

const TaskReviewDialog = lazy(() => import("./TaskReviewDialog").then(module => ({ default: module.TaskReviewDialog })));

export interface TaskReviewTarget {
  taskId: string;
  title?: string;
  ref?: string;
}

const TaskReviewContext = createContext<(taskId: string, context?: Omit<TaskReviewTarget, "taskId">) => void>(() => {
  throw new Error("Task acceptance must be used within <TaskReviewProvider>");
});

export function useTaskReview() {
  return useContext(TaskReviewContext);
}

/** Status menus and board drops ask for a decision against the same evidence
 * as the record. Selecting Done never writes a status on its own. */
export function TaskReviewProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const dialogs = useOptionalDialogs();
  const [target, setTarget] = useState<TaskReviewTarget | null>(null);
  const [loadedGoal, setLoadedGoal] = useState<string | null>(null);

  const openReview = useCallback((taskId: string, context?: Omit<TaskReviewTarget, "taskId">) => {
    setLoadedGoal(null);
    setTarget({ taskId, title: context?.title, ref: context?.ref });
  }, []);

  const closeReview = useCallback(() => {
    setTarget(null);
    setLoadedGoal(null);
  }, []);

  const handleBriefChange = useCallback((brief: TaskReview | undefined) => {
    setLoadedGoal(brief?.goal ?? null);
  }, []);

  const handleAccepted = useCallback(() => {
    const label = target?.title || loadedGoal;
    closeReview();
    dialogs?.announce({
      message: label
        ? t("backlog.drop_moved", { title: label, status: t("backlog.statuses.done") })
        : t("notifications.task_done"),
      tone: "success",
    });
  }, [closeReview, dialogs, loadedGoal, t, target?.title]);

  const handleOpenThread = useCallback((sessionId: string) => {
    closeReview();
    navigateToAppPath(pathForAppState({ route: "main", mobileView: "chat", sessionId }));
  }, [closeReview]);

  const subtitle = target?.title || loadedGoal;

  return (
    <TaskReviewContext.Provider value={openReview}>
      {children}
      <Dialog open={target !== null} onOpenChange={(open) => { if (!open) closeReview(); }}>
        {target ? (
          <Suspense fallback={null}>
            <TaskReviewDialog
              target={target}
              subtitle={subtitle}
              onCancel={closeReview}
              onAccepted={handleAccepted}
              onOpenThread={handleOpenThread}
              onBriefChange={handleBriefChange}
            />
          </Suspense>
        ) : null}
      </Dialog>
    </TaskReviewContext.Provider>
  );
}

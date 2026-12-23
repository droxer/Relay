"use client";

import "../../styles/features/task-review-dialog.css";
import { lazy, Suspense, createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOptionalDialogs } from "@/components/ui/DialogProvider";
import { navigateToAppPath, pathForAppState } from "../../lib/appRoute";
import type { TaskReview } from "../../types";
import { Button } from "../ui/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogPortal, DialogTitle, DialogViewport } from "../ui/dialog";
import { DetailSkeleton } from "../DetailSkeleton";
const TaskReviewPanel = lazy(() => import("./TaskReviewPanel").then(module => ({ default: module.TaskReviewPanel })));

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
        {target ? <DialogPortal>
          <DialogBackdrop className="dialog-backdrop" />
          <DialogViewport className="dialog-viewport task-review-viewport">
            <DialogContent className="dialog-modal task-review-dialog" aria-describedby={undefined}>
              <header className="task-review-dialog-head">
                <div className="task-review-dialog-heading min-w-0 grid gap-(--sp-1)">
                  <DialogTitle className="dialog-title">{t("task_review.title")}</DialogTitle>
                  {target.ref || subtitle ? (
                    <p className="task-review-dialog-sub">
                      {target.ref ? <span className="code">{target.ref}</span> : null}
                      {subtitle ? <span className="task-review-dialog-task">{subtitle}</span> : null}
                    </p>
                  ) : null}
                </div>
                <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                  {t("sheet.close")}
                </DialogClose>
              </header>
              <Suspense fallback={<DetailSkeleton variant="page" label={t("admin.loading")} />}><TaskReviewPanel
                key={target.taskId}
                taskId={target.taskId}
                inDialog
                onCancel={closeReview}
                onAccepted={handleAccepted}
                onOpenThread={handleOpenThread}
                onBriefChange={handleBriefChange}
              /></Suspense>
            </DialogContent>
          </DialogViewport>
        </DialogPortal> : null}
      </Dialog>
    </TaskReviewContext.Provider>
  );
}

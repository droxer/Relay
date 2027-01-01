"use client";

import "../../styles/features/task-review-dialog.css";
import { Suspense } from "react";
import { useTranslation } from "react-i18next";
import type { TaskReview } from "../../types";
import { Button } from "../ui/button";
import { DialogBackdrop, DialogClose, DialogContent, DialogPortal, DialogTitle, DialogViewport } from "../ui/dialog";
import { DetailSkeleton } from "../DetailSkeleton";
import { TaskReviewPanel } from "./TaskReviewPanel";
import type { TaskReviewTarget } from "./TaskReviewProvider";

export function TaskReviewDialog({
  target,
  subtitle,
  onCancel,
  onAccepted,
  onOpenThread,
  onBriefChange,
}: {
  target: TaskReviewTarget;
  subtitle: string | null;
  onCancel: () => void;
  onAccepted: () => void;
  onOpenThread: (sessionId: string) => void;
  onBriefChange: (brief: TaskReview | undefined) => void;
}) {
  const { t } = useTranslation();
  return (
    <DialogPortal>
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
          <Suspense fallback={<DetailSkeleton variant="page" label={t("admin.loading")} />}>
            <TaskReviewPanel
              key={target.taskId}
              taskId={target.taskId}
              inDialog
              onCancel={onCancel}
              onAccepted={onAccepted}
              onOpenThread={onOpenThread}
              onBriefChange={onBriefChange}
            />
          </Suspense>
        </DialogContent>
      </DialogViewport>
    </DialogPortal>
  );
}

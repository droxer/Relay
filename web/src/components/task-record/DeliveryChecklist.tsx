import { useTranslation } from "react-i18next";
import type { TaskReview } from "../../types";
import { artifactRawHref } from "../../lib/artifactPreview";
import { Button } from "../ui/button";

export function DeliveryChecklist({ brief, refresh, busy }: {
  brief: TaskReview;
  refresh?: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const paths = brief.requiredArtifactPaths ?? [];
  const missing = new Set(brief.missingArtifactPaths ?? paths);
  const recorded = new Map(brief.artifacts.filter(file => file.kind === "workspace_file" && file.isLatestAttempt !== false)
    .map(file => [file.workspaceRelativePath, file]));
  return <div className="mt-4 grid min-w-0 gap-2">
    {refresh && <div role="status" className={`task-review-notice ${missing.size ? "tone-warn" : "tone-good"}`}>
      {t(missing.size ? "task_delivery.missing" : brief.status === "done" ? "task_delivery.accepted" : "task_delivery.ready",
        { count: missing.size })}
    </div>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>{t("task_delivery.files")} · {paths.length - missing.size}/{paths.length}</strong>
      {refresh && <Button type="button" variant="ghost" size="dense" disabled={busy} onClick={refresh}>
        {t("task_review.refresh")}
      </Button>}
    </div>
    {paths.map(path => {
      const absent = missing.has(path);
      const file = recorded.get(path);
      return <div key={path} className="flex min-w-0 items-start justify-between gap-3 border-b py-2">
        <code className="code min-w-0 wrap-anywhere">
          {!absent && file && !file.snapshotSkipped
            ? <a href={`${artifactRawHref(file.sessionId, file.id)}?snapshot=1`} target="_blank" rel="noopener noreferrer">{path}</a>
            : path}
        </code>
        <span className={`task-review-badge shrink-0 ${absent ? "tone-warn" : "tone-good"}`}>
          {t(absent ? "task_delivery.absent" : "task_delivery.recorded")}
        </span>
      </div>;
    })}
    <span className="meta-text">{t("task_delivery.notice")}</span>
  </div>;
}

"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useTaskQueryRevision } from "../../hooks/useTaskQueryRevision";
import { listTaskRuns } from "../../api";
import { RELAY_POLL_INTERVALS_MS } from "../../lib/relayPolling";
import { pathForAppState } from "../../lib/appRoute";
import { formatRunDuration, runDurationMs, runOutcome } from "../../lib/taskRuns";
import { RecordUsage } from "./RecordUsage";
import type { TaskRun } from "../../types";

/**
 * The facts of one plain task's run: when it ended, how long it took, what it
 * left behind, and why it stopped if it stopped badly.
 *
 * It deliberately does NOT name the outcome. On the drawer it had to, because
 * nothing else did; on the record surface the band above already states the
 * status, and `RecordBand`'s contract is that no panel restates a band fact.
 *
 * A plain task ran as itself, so `/tasks/{id}/runs` answers with exactly one
 * row; a routine's many rows are `RecordRuns`' job.
 */
export function RecordResultLine({
  taskId,
  revision,
  hideReason = false,
  onOpenThread,
}: {
  taskId: string;
  revision?: string;
  /** The recovery panel above already quotes this failure — say it once. */
  hideReason?: boolean;
  onOpenThread?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  /* Cached like the rest of the record. A missing summary is still not worth
     an error banner — the artifact list and the timeline below it answer the
     same question, just less directly — so this one stays silent on failure
     rather than joining `RecordFailure`. */
  const query = useQuery({
    queryKey: ["task-runs", taskId, 1],
    queryFn: ({ signal }) => listTaskRuns(taskId, { limit: 1 }, signal),
    staleTime: RELAY_POLL_INTERVALS_MS.tasks,
    // Agent attempts can finish without changing the Task revision.
    refetchInterval: (query) => query.state.data?.runs[0]?.status === "running"
      ? RELAY_POLL_INTERVALS_MS.tasks : false,
  });
  useTaskQueryRevision("task-runs", taskId, revision, query.isFetching);
  const run: TaskRun | undefined = query.data?.runs[0];

  if (!run) return null;

  const outcome = runOutcome(run);
  const duration = runDurationMs(run);
  const when = run.endedAt ?? run.startedAt;
  const reason = hideReason ? null : run.failureMessage;

  /* A queued run can carry nothing but a thread id. A strip whose only
     content is a right-floating "Open thread" link reads as a stray, and the
     timeline below already links that thread — so with no facts, no strip. */
  if (!when && duration === null && run.artifactCount === 0 && !reason && !run.usage) return null;

  return (
    <section className="task-result-summary" data-outcome={outcome} aria-label={t("backlog.result_title")}>
      {when ? (
        <span className="task-result-when tnum">
          {new Intl.DateTimeFormat(i18n.language || undefined, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }).format(new Date(when))}
        </span>
      ) : null}
      {duration === null ? null : (
        <span className="task-result-duration tnum">{formatRunDuration(duration)}</span>
      )}
      {run.artifactCount > 0 ? (
        <span className="task-result-files tnum">
          {t("backlog.result_files", { count: run.artifactCount })}
        </span>
      ) : null}
      {reason ? <span className="task-result-reason">{reason}</span> : null}
      {run.latestSessionId ? (
        <a
          className="record-inline-action task-result-thread"
          href={pathForAppState({ route: "main", mobileView: "chat", sessionId: run.latestSessionId })}
          onClick={(event) => {
            if (!onOpenThread) return;
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            onOpenThread(run.latestSessionId as string);
          }}
        >
          {t("backlog.open_thread")}
        </a>
      ) : null}
      {run.usage ? <RecordUsage key={taskId} usage={run.usage} /> : null}
    </section>
  );
}

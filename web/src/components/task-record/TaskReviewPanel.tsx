"use client";

import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { getTaskReview, RelayApiError } from "../../api";
import { useRelayMutations } from "../../hooks/useRelayMutations";
import { artifactRawHref, formatArtifactDate } from "../../lib/artifactPreview";
import { pathForAppState } from "../../lib/appRoute";
import type { TaskReview } from "../../types";
import { Button } from "../ui/button";

function verificationTone(verification: TaskReview["verification"]): string {
  if (verification === "passed") return "tone-good";
  if (verification === "failed" || verification === "error") return "tone-bad";
  if (verification === "pending") return "tone-warn";
  return "tone-neutral";
}

function runStatusTone(status: string): string {
  if (status === "completed") return "tone-good";
  if (status === "failed") return "tone-bad";
  if (status === "cancelled") return "tone-warn";
  return "tone-neutral";
}

/** A deliberate review snapshot: never silently refresh evidence underneath
 * someone making an acceptance decision. A changed revision requires a read. */
export function TaskReviewPanel({
  taskId,
  onRequestChanges,
  onRunAgain,
  onAccepted,
  onOpenThread,
  onCancel,
  onBriefChange,
  readOnly = false,
  compact = false,
  deferPrimary = false,
  inDialog = false,
}: {
  taskId: string;
  onRequestChanges?: () => void;
  onRunAgain?: () => void;
  onAccepted?: () => void;
  onOpenThread?: (sessionId: string) => void;
  onCancel?: () => void;
  onBriefChange?: (brief: TaskReview | undefined) => void;
  readOnly?: boolean;
  compact?: boolean;
  deferPrimary?: boolean;
  inDialog?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { updateTaskMutation } = useRelayMutations();
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const viewId = useId();
  const acceptHintId = useId();
  const query = useQuery({
    // Each mounted surface owns its read. Opening another view of this task
    // must not replace evidence while someone is making a decision here.
    queryKey: ["task-review", taskId, viewId],
    queryFn: ({ signal }) => getTaskReview(taskId, signal),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A remount must read again; an already open review stays fixed.
    staleTime: 0,
    retry: false,
  });
  const brief = query.data;
  useEffect(() => {
    onBriefChange?.(brief);
  }, [brief, onBriefChange]);

  const refresh = async () => {
    const result = await query.refetch();
    if (!result.isError) setDecisionError(null);
  };
  const accept = async () => {
    if (!brief?.canAccept || busy || decisionError || query.isFetching) return;
    setBusy(true);
    try {
      await updateTaskMutation.mutateAsync({ taskId, input: { status: "done", reviewRevision: brief.revision } });
      onAccepted?.();
    } catch (error) {
      setDecisionError(error instanceof RelayApiError && error.code === "task_review_changed"
        ? "task_review.changed" : "task_review.accept_failed");
    } finally {
      setBusy(false);
    }
  };

  const threadHref = brief?.sessionId ? pathForAppState({ route: "main", mobileView: "chat", sessionId: brief.sessionId }) : null;
  const reviewThreadId = brief?.sessionId;
  const requestChanges = onRequestChanges ?? (onOpenThread && reviewThreadId ? () => onOpenThread(reviewThreadId) : undefined);
  const errorTone = decisionError === "task_review.changed" ? "tone-warn" : "tone-bad";
  const actionSize = compact ? "dense" : inDialog ? "default" : "sm";
  const acceptDisabled = !brief?.canAccept || busy || query.isFetching || query.isError || Boolean(decisionError);
  const showAcceptHint = Boolean(brief && !readOnly && !brief.canAccept && !decisionError && !query.isError);
  const acceptHint = reviewThreadId ? "task_review.cannot_accept" : "task_review.thread_missing";
  const hasAttention = Boolean(brief?.reports.some(
    (report) => report.status === "failed" || (report.workStatus && report.workStatus !== "done") || report.outputTruncated || report.findings.length > 0,
  ));

  const loadingSkeleton = (
    <div className="task-review-skeleton" role="status" aria-live="polite">
      <span className="sr-only">{t("task_review.loading")}</span>
      <div className="task-review-skeleton-bar task-review-skeleton-bar--pill" aria-hidden="true" />
      <div className="task-review-skeleton-block" aria-hidden="true">
        <div className="task-review-skeleton-bar task-review-skeleton-bar--head" />
        <div className="task-review-skeleton-bar" />
        <div className="task-review-skeleton-bar task-review-skeleton-bar--short" />
      </div>
      <div className="task-review-skeleton-block" aria-hidden="true">
        <div className="task-review-skeleton-bar task-review-skeleton-bar--head" />
        <div className="task-review-skeleton-bar" />
        <div className="task-review-skeleton-bar task-review-skeleton-bar--mid" />
      </div>
    </div>
  );

  const evidenceBody = brief ? (
    <div className="task-review-body">
      <div className="task-review-verdict">
        <span className={`task-review-badge ${verificationTone(brief.verification)}`}>
          {t(`task_review.verdict_${brief.verification}`, { defaultValue: brief.verification })}
        </span>
        {hasAttention ? (
          <span className="task-review-badge tone-warn">{t("task_review.attention_needed")}</span>
        ) : null}
        <span className="task-review-stat tnum">{t("task_review.report_count", { count: brief.reports.length })}</span>
        <span className="task-review-stat tnum">{t("task_review.artifact_count", { count: brief.artifacts.length })}</span>
      </div>

      <h3>{t("task_review.outcome")}</h3>
      <p className="task-review-goal">{brief.goal}</p>
      {brief.description ? <p className="task-review-text">{brief.description}</p> : null}

      <h3>{t("task_review.criteria")}</h3>
      {brief.criteria.length
        ? <ul>{brief.criteria.map((text, index) => <li key={index}>{text}</li>)}</ul>
        : <p className="task-review-empty">{t("task_review.criteria_missing")}</p>}

      <h3>{t("task_review.delivered")}</h3>
      {!brief.reports.length ? <p className="task-review-empty">{t("task_review.reports_missing")}</p> : null}
      {brief.reports.map((report) => (
        <div className="task-review-report" key={report.runId}>
          <div className="task-review-report-head">
            <p className="task-review-attribution">
              <span className="task-review-agent">{report.agentName || report.agent || t("task_review.unknown_agent")}</span>
              {report.role ? <span className="task-review-sep">·</span> : null}
              {report.role ? <span>{t(`project.roles.${report.role}`, { defaultValue: report.role })}</span> : null}
              <span className={`task-review-badge task-review-badge--sm ${runStatusTone(report.status)}`}>
                {t(`task_review.run_${report.status}`, { defaultValue: report.status })}
              </span>
              {report.exitCode !== null ? (
                <span className="task-review-exit tnum">{t("task_review.exit_code", { code: report.exitCode })}</span>
              ) : null}
            </p>
            {report.completedAt ? (
              <p className="task-review-caption tnum">
                <time dateTime={report.completedAt}>{formatArtifactDate(report.completedAt, i18n.language)}</time>
              </p>
            ) : null}
          </div>
          <p className="task-review-text">{report.note || t("task_review.summary_missing")}</p>
          <h4>{t("task_review.claims")}</h4>
          {report.evidence.length
            ? <ul>{report.evidence.map((text, index) => <li key={index}>{text}</li>)}</ul>
            : <p className="task-review-empty">{t("task_review.evidence_missing")}</p>}
          {report.findings.length ? (
            <div className="task-review-findings tone-bad">
              <h4>{t("task_review.issues")}</h4>
              <ul>{report.findings.map((text, index) => <li key={index}>{text}</li>)}</ul>
            </div>
          ) : null}
          {report.workStatus && report.workStatus !== "done" ? (
            <p className="task-review-notice tone-warn">{t("task_review.unfinished", { status: report.workStatus })}</p>
          ) : null}
          {report.outputTruncated ? (
            <p className="task-review-notice tone-warn">{t("task_review.truncated")}</p>
          ) : null}
        </div>
      ))}

      <h3>{t("task_review.validation")}</h3>
      <p className={`task-review-verification ${verificationTone(brief.verification)}`}>
        {t(brief.verification === "not_recorded"
          ? "task_review.verification_missing" : `task_review.verification_${brief.verification}`)}
      </p>
      {brief.verificationCheck ? (
        <p className="task-review-caption">
          <code className="code">{brief.verificationCheck.path}</code>
          {" · "}
          <code className="code">{brief.verificationCheck.commit}</code>
        </p>
      ) : null}
      {brief.verificationResult?.candidateCommit ? (
        <p className="task-review-caption">
          {t("task_review.verification_candidate")}{" "}
          <code className="code">{brief.verificationResult.candidateCommit}</code>
        </p>
      ) : null}
      {brief.verificationResult?.output ? (
        <pre className="task-review-output">{brief.verificationResult.output}</pre>
      ) : null}

      <h3>{t("task_review.outputs")}</h3>
      {brief.artifacts.length ? (
        <ul className="task-review-artifacts">
          {brief.artifacts.map((artifact) => (
            <li key={`${artifact.sessionId}:${artifact.id}`}>
              {artifact.snapshotSkipped ? (
                <span className="task-review-empty">{artifact.title} · {t("task_review.snapshot_missing")}</span>
              ) : (
                <a href={`${artifactRawHref(artifact.sessionId, artifact.id)}?snapshot=1`} target="_blank" rel="noopener noreferrer">
                  {artifact.title}
                  <span className="task-review-ext" aria-hidden="true"> ↗</span>
                </a>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="task-review-empty">{t("task_review.artifacts_missing")}</p>}

      <div className="task-review-meta">
        {threadHref && brief.sessionId ? (
          <a
            className="task-review-thread-link"
            href={threadHref}
            onClick={(event) => {
              if (!onOpenThread || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
              event.preventDefault();
              onOpenThread(brief.sessionId!);
            }}
          >
            {t("backlog.open_thread")}
          </a>
        ) : null}
        <p className="task-review-caption">{t("task_review.snapshot_notice")}</p>
        {brief.roundId ? <p className="task-review-caption code">{t("task_review.round", { id: brief.roundId })}</p> : null}
      </div>
    </div>
  ) : null;

  const errorBanner = query.isError || decisionError ? (
    <div className={`task-review-error ${errorTone}`} role="alert">
      <span className="task-review-error-text">{t(decisionError || "task_review.load_failed")}</span>
      <Button type="button" size="dense" variant="outline" disabled={query.isFetching || busy} onClick={() => void refresh()}>
        {t("task_review.refresh")}
      </Button>
    </div>
  ) : null;

  if (inDialog) {
    return (
      <div className="task-review task-review--dialog" aria-busy={busy || query.isFetching}>
        <div className="task-review-dialog-body" tabIndex={0} role="region" aria-label={t("task_review.details")}>
          {!brief && !query.isError ? loadingSkeleton : null}
          {evidenceBody}
          {errorBanner}
        </div>
        <footer className="dialog-actions task-review-dialog-foot">
          {showAcceptHint ? (
            <span id={acceptHintId} className="task-review-hint">{t(acceptHint)}</span>
          ) : null}
          <div className="task-review-foot-buttons">
            {onCancel ? (
              <Button type="button" size={actionSize} variant="ghost" onClick={onCancel}>
                {t("dialog.cancel")}
              </Button>
            ) : null}
            {brief && !readOnly && requestChanges ? (
              <Button type="button" size={actionSize} variant="outline" disabled={busy || !brief.sessionId} onClick={requestChanges}>
                {t("thread.lifecycle.request_changes")}
              </Button>
            ) : null}
            {brief && !readOnly ? (
              <Button
                type="button"
                size={actionSize}
                variant={deferPrimary ? "outline" : "default"}
                disabled={acceptDisabled}
                loading={busy}
                aria-describedby={showAcceptHint ? acceptHintId : undefined}
                onClick={() => void accept()}
              >
                {t("thread.lifecycle.accept")}
              </Button>
            ) : null}
          </div>
        </footer>
      </div>
    );
  }

  return (
    <section className={`task-review${compact ? " composer-slip task-review--compact" : ""}`} aria-label={t("task_review.title")} aria-busy={busy || query.isFetching}>
      <details open={!compact}>
        <summary>{t(compact ? "task_review.details" : "task_review.title")}</summary>
        {!brief && !query.isError ? loadingSkeleton : null}
        {evidenceBody}
      </details>
      {errorBanner}
      {brief && !readOnly ? <div className="task-review-actions">
        {showAcceptHint ? (
          <span id={acceptHintId} className="task-review-hint">{t(acceptHint)}</span>
        ) : null}
        {onRunAgain && !reviewThreadId ? (
          <Button type="button" size={actionSize} variant="outline" disabled={busy || query.isFetching} onClick={onRunAgain}>{t("record.run_now")}</Button>
        ) : null}
        {requestChanges ? <Button type="button" size={actionSize} variant="ghost" disabled={busy || !brief.sessionId} onClick={requestChanges}>{t("thread.lifecycle.request_changes")}</Button> : null}
        <Button
          type="button"
          size={actionSize}
          variant={deferPrimary ? "outline" : "default"}
          disabled={acceptDisabled}
          loading={busy}
          aria-describedby={showAcceptHint ? acceptHintId : undefined}
          onClick={() => void accept()}
        >
          {t("thread.lifecycle.accept")}
        </Button>
      </div> : null}
    </section>
  );
}

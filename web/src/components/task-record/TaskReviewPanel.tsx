"use client";

import "../../styles/features/task-review.css";


import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { DetailSkeleton } from "../DetailSkeleton";
import { getTaskReview, RelayApiError } from "../../api";
import { relayApiEndpoint } from "../../lib/apiOrigin";
import { useUpdateTaskMutation } from "../../hooks/mutations/useTaskMutations";
import { artifactRawHref, formatArtifactDate } from "../../lib/artifactPreview";
import { pathForAppState } from "../../lib/appRoute";
import type { TaskReview } from "../../types";
import { RequestChanges } from "../composer/AnswerChoices";
import { requestTaskChanges } from "../../lib/taskReviewReply";
import { DeliveryChecklist } from "./DeliveryChecklist";
import { Button } from "../ui/button";

function verificationTone(verification: TaskReview["verification"]): string {
  if (verification === "passed") return "tone-good";
  if (verification === "failed" || verification === "error") return "tone-bad";
  if (verification === "pending") return "tone-warn";
  return "tone-neutral";
}

function reportStatusTone(status: string): string {
  if (status === "done") return "tone-good";
  if (status === "blocked" || status === "failed") return "tone-bad";
  if (status === "continue" || status === "unreported") return "tone-warn";
  return "tone-neutral";
}

function acceptanceTone(state: string): string {
  if (state === "accepted" || state === "ai_passed") return "tone-good";
  if (state === "pending_review") return "tone-warn";
  return "tone-neutral";
}

function runStatusTone(status: string): string {
  if (status === "completed") return "tone-good";
  if (status === "failed") return "tone-bad";
  return "tone-neutral";
}

function deriveAgentReportStatus(brief: TaskReview): NonNullable<TaskReview["agentReportStatus"]> {
  if (brief.agentReportStatus) return brief.agentReportStatus;
  const reports = brief.reports;
  if (!reports.length) return "missing";
  if (reports.some((report) => report.workStatus === "blocked")) return "blocked";
  if (reports.some((report) => report.workStatus === "continue")) return "continue";
  if (reports.every((report) => report.workStatus === "done")) return "done";
  if (reports.some((report) => report.status === "failed")) return "failed";
  if (reports.some((report) => report.status === "cancelled")) return "cancelled";
  if (reports.some((report) => report.status === "running")) return "running";
  return "unreported";
}

function deriveAcceptanceState(brief: TaskReview): NonNullable<TaskReview["acceptance"]>["state"] {
  if (brief.acceptance?.state) return brief.acceptance.state;
  if (brief.status === "review") return "pending_review";
  if (brief.status === "done") return "auto_completed";
  return "not_submitted";
}

/** A deliberate review snapshot: never silently refresh evidence underneath
 * someone making an acceptance decision. A changed revision requires a read. */
export function TaskReviewPanel({
  taskId,
  onRequestChanges,
  onPrefill,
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
  onPrefill?: (text: string) => void;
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
  const updateTaskMutation = useUpdateTaskMutation();
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [confirmingRevision, setConfirmingRevision] = useState<string | null>(null);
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
  const confirmingMissing = Boolean(brief && confirmingRevision === brief.revision);
  useEffect(() => {
    onBriefChange?.(brief);
  }, [brief, onBriefChange]);

  const gaps = brief
    ? (brief.missingEvidence ?? [
        ...(brief.reports.filter((report) => !report.evidence.length).map((report) => ({
          kind: "report_evidence" as const,
          runId: report.runId,
          agentId: report.agentId,
          agentName: report.agentName,
        }))),
        ...(brief.sessionId && !brief.reports.length ? [{ kind: "no_reports" as const }] : []),
      ])
    : [];
  const missingFiles = Boolean(brief?.missingArtifactPaths?.length);
  const missingEvidence = missingFiles ? gaps.filter(gap => gap.kind !== "expected_artifacts") : gaps;
  const needsEvidenceConfirm = Boolean(
    brief?.canAccept
    && missingEvidence.some((gap) => gap.kind === "report_evidence" || gap.kind === "no_reports"),
  );

  const refresh = async () => {
    const result = await query.refetch();
    if (!result.isError) {
      setDecisionError(null);
      setConfirmingRevision(null);
    }
  };
  const accept = async (confirmed = false) => {
    if (!brief?.canAccept || missingFiles || busy || decisionError || query.isError || query.isFetching) return;
    if (needsEvidenceConfirm && !confirmed) {
      setConfirmingRevision(brief.revision);
      return;
    }
    setConfirmingRevision(null);
    setBusy(true);
    try {
      await updateTaskMutation.mutateAsync({ taskId, input: { status: "done", reviewRevision: brief.revision } });
      onAccepted?.();
    } catch (error) {
      setDecisionError(error instanceof RelayApiError && ["task_review_changed", "task_required_artifacts_missing"].includes(error.code ?? "")
        ? "task_review.changed" : "task_review.accept_failed");
    } finally {
      setBusy(false);
    }
  };

  const threadHref = brief?.sessionId ? pathForAppState({ route: "main", mobileView: "chat", sessionId: brief.sessionId }) : null;
  const reviewThreadId = brief?.sessionId;
  const openReply = onRequestChanges ?? (onOpenThread && reviewThreadId ? () => onOpenThread(reviewThreadId) : undefined);
  const requestChanges = openReply && brief ? () => {
    requestTaskChanges(brief);
    openReply();
  } : undefined;
  const errorTone = decisionError === "task_review.changed" ? "tone-warn" : "tone-bad";
  const actionSize = compact ? "dense" : inDialog ? "default" : "sm";
  const acceptDisabled = !brief?.canAccept || missingFiles || busy || query.isFetching || query.isError || Boolean(decisionError);
  const showAcceptHint = Boolean(brief && !readOnly && !brief.canAccept && !decisionError && !query.isError);
  const acceptHint = missingFiles ? "task_delivery.require_all" : reviewThreadId ? "task_review.cannot_accept" : "task_review.thread_missing";
  const unresolvedItems = brief?.unresolvedItems ?? [];
  const decisions = brief?.decisions ?? [];
  const expectedOutputs = brief?.expectedOutputs ?? [];
  const supersededReports = brief?.supersededReports ?? [];
  const previousRounds = brief?.previousRounds ?? [];
  const historyCount = supersededReports.length + previousRounds.length;
  const hasAttention = Boolean(
    brief?.reports.some(
      (report) => report.status === "failed" || (report.workStatus && report.workStatus !== "done") || report.outputTruncated || report.findings.length > 0,
    ) || unresolvedItems.length > 0,
  );
  const agentReportStatus = brief ? deriveAgentReportStatus(brief) : "missing";
  const acceptanceState = brief ? deriveAcceptanceState(brief) : "not_submitted";

  const loadingSkeleton = <DetailSkeleton variant="preview" label={t("task_review.loading")} />;

  const evidenceBody = brief ? (
    <div className="task-review-body">
      <div className="task-review-verdict">
        <span className="task-review-status-pair inline-flex items-center gap-(--sp-1)">
          <span className="meta-text">{t("task_review.agent_status_label")}</span>
          <span className={`task-review-badge ${reportStatusTone(agentReportStatus)}`}>
            {t(`task_review.agent_status_${agentReportStatus}`, { defaultValue: agentReportStatus })}
          </span>
        </span>
        <span className="task-review-status-pair inline-flex items-center gap-(--sp-1)">
          <span className="meta-text">{t(brief.acceptance?.policy === "ai" ? "backlog.acceptance_policy" : "task_review.owner_acceptance_label")}</span>
          <span className={`task-review-badge ${acceptanceTone(acceptanceState)}`}>
            {t(`task_review.acceptance_${acceptanceState}`, { defaultValue: acceptanceState })}
          </span>
        </span>
        <span className={`task-review-badge ${verificationTone(brief.verification)}`}>
          {t(`task_review.verdict_${brief.verification}`, { defaultValue: brief.verification })}
        </span>
        {hasAttention ? (
          <span className="task-review-badge tone-warn">{t("task_review.attention_needed")}</span>
        ) : null}
        <span className="meta-text tnum">{t("task_review.report_count", { count: brief.reports.length })}</span>
        <span className="meta-text tnum">{t("task_review.artifact_count", { count: brief.artifacts.length })}</span>
        {historyCount > 0 ? (
          <span className="meta-text tnum">{t("task_review.history_count", { count: historyCount })}</span>
        ) : null}
      </div>

      {brief.sourceDiscussion && <p className="task-review-caption">
        <a href={pathForAppState({ route: "main", mobileView: "chat", sessionId: brief.sourceDiscussion.threadId })}>
          {t("project_manager.view_source")}
        </a>{" · "}
        <a href={relayApiEndpoint(`/threads/${encodeURIComponent(brief.sourceDiscussion.threadId)}/deliberations/${encodeURIComponent(brief.sourceDiscussion.roundId)}/export`)} download>
          {t("project_manager.source_export")}
        </a><br />
        {new Date(brief.sourceDiscussion.timestamp).toLocaleString()} · {brief.sourceDiscussion.topic}
      </p>}
      {brief.acceptance?.feedback && <p className="whitespace-pre-wrap break-words">{brief.acceptance.feedback}</p>}
      {acceptanceState === "accepted" && brief.acceptance?.acceptedAt ? (
        <p className="task-review-caption muted-meta tnum">
          {t("task_review.accepted_at", {
            time: formatArtifactDate(brief.acceptance.acceptedAt, i18n.language),
          })}
        </p>
      ) : null}

      {brief.requiredArtifactPaths?.length ? <DeliveryChecklist brief={brief}
        busy={busy || query.isFetching} refresh={query.isError || decisionError ? undefined : refresh} /> : null}
      {missingEvidence.length > 0 ? (
        <div className="task-review-notice tone-warn task-review-evidence-alert" role="status">
          <strong>{t("task_review.missing_evidence_title")}</strong>
          <ul>
            {missingEvidence.map((gap, index) => (
              <li key={`${gap.kind}:${gap.runId ?? index}`}>
                {gap.kind === "report_evidence"
                  ? t("task_review.missing_evidence_report", {
                      agent: gap.agentName || t("task_review.unknown_agent"),
                    })
                  : gap.kind === "expected_artifacts"
                    ? t("task_review.missing_evidence_artifacts")
                    : t("task_review.missing_evidence_no_reports")}
              </li>
            ))}
          </ul>
          {!readOnly && requestChanges ? (
            <Button type="button" size="dense" variant="outline" onClick={() => onPrefill ? onPrefill(t("awaiting.evidence")) : requestChanges()}>
              {t("task_review.request_evidence")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <h3>{t("task_review.outcome")}</h3>
      <p className="task-review-goal">{brief.goal}</p>
      {brief.description ? <p className="task-review-text">{brief.description}</p> : null}

      <h3>{t("task_review.criteria")}</h3>
      {brief.criteria.length
        ? <ul>{brief.criteria.map((text, index) => <li key={index}>{text}</li>)}</ul>
        : <p className="task-review-empty">{t("task_review.criteria_missing")}</p>}

      <h3>{t("task_review.outputs")}</h3>
      {expectedOutputs.length ? (
        <div className="task-review-expected">
          <h4>{t("task_review.expected_outputs")}</h4>
          <ul>{expectedOutputs.map((text, index) => <li key={index}>{text}</li>)}</ul>
        </div>
      ) : null}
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
              {artifact.isLatestAttempt === false ? (
                <span className="task-review-badge task-review-badge--sm tone-warn">
                  {t("task_review.attempt_superseded", {
                    attempt: artifact.attempt ?? 1,
                    total: artifact.totalAttempts ?? 1,
                  })}
                </span>
              ) : artifact.totalAttempts && artifact.totalAttempts > 1 ? (
                <span className="task-review-badge task-review-badge--sm tone-good">
                  {t("task_review.attempt_latest", {
                    attempt: artifact.attempt ?? artifact.totalAttempts,
                    total: artifact.totalAttempts,
                  })}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : <p className="task-review-empty">{t("task_review.artifacts_missing")}</p>}

      {unresolvedItems.length > 0 ? (
        <>
          <h3>{t("task_review.unresolved")}</h3>
          <ul className="task-review-unresolved">
            {unresolvedItems.map((item, index) => (
              <li key={`${item.kind}:${item.runId}:${index}`}>
                <span className={`task-review-badge task-review-badge--sm ${item.kind === "blocker" || item.kind === "finding" ? "tone-bad" : "tone-warn"}`}>
                  {t(`task_review.unresolved_${item.kind}`, { defaultValue: item.kind })}
                </span>
                {item.agentName ? <span className="task-review-sep">·</span> : null}
                {item.agentName ? <span className="task-review-caption muted-meta">{item.agentName}</span> : null}
                <span className="task-review-text">{item.text || t("task_review.summary_missing")}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {decisions.length > 0 ? (
        <>
          <h3>{t("task_review.decisions")}</h3>
          <ul className="task-review-decisions">
            {decisions.map((decision, index) => (
              <li key={decision.id ?? `${decision.source}:${index}`}>
                <span className={`task-review-badge task-review-badge--sm ${decision.source === "human_decision" ? "tone-good" : "tone-neutral"}`}>
                  {t(`task_review.decision_source_${decision.source}`, { defaultValue: decision.source })}
                </span>
                <span className="task-review-caption muted-meta">
                  {t(`task_review.decision_kind_${decision.kind}`, { defaultValue: decision.kind })}
                </span>
                {decision.agentName ? <span className="task-review-caption muted-meta">{decision.agentName}</span> : null}
                {decision.createdAt ? (
                  <span className="task-review-caption muted-meta tnum">
                    <time dateTime={decision.createdAt}>{formatArtifactDate(decision.createdAt, i18n.language)}</time>
                  </span>
                ) : null}
                {decision.text ? <p className="task-review-text">{decision.text}</p> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}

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
              {report.totalAttempts && report.totalAttempts > 1 ? (
                <span className="task-review-badge task-review-badge--sm tone-good">
                  {t("task_review.attempt_latest", {
                    attempt: report.attempt ?? report.totalAttempts,
                    total: report.totalAttempts,
                  })}
                </span>
              ) : null}
              {report.exitCode !== null ? (
                <span className="task-review-exit tnum">{t("task_review.exit_code", { code: report.exitCode })}</span>
              ) : null}
            </p>
            {report.completedAt ? (
              <p className="task-review-caption muted-meta tnum">
                <time dateTime={report.completedAt}>{formatArtifactDate(report.completedAt, i18n.language)}</time>
              </p>
            ) : null}
          </div>
          <p className="task-review-text">{report.note || t("task_review.summary_missing")}</p>
          <h4>{t("task_review.claims")}</h4>
          {report.evidence.length
            ? <ul>{report.evidence.map((text, index) => <li key={index}>{text}</li>)}</ul>
            : <p className="task-review-empty">{t("task_review.evidence_missing")}</p>}
          {report.outputs && Object.keys(report.outputs).length > 0 ? (
            <div className="task-review-named-outputs">
              <h4>{t("task_review.named_outputs")}</h4>
              <ul>
                {Object.entries(report.outputs).map(([key, value]) => (
                  <li key={key}><code className="code">{key}</code>: {value}</li>
                ))}
              </ul>
            </div>
          ) : null}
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
        <p className="task-review-caption muted-meta">
          <code className="code">{brief.verificationCheck.path}</code>
          {" · "}
          <code className="code">{brief.verificationCheck.commit}</code>
        </p>
      ) : null}
      {brief.verificationResult?.candidateCommit ? (
        <p className="task-review-caption muted-meta">
          {t("task_review.verification_candidate")}{" "}
          <code className="code">{brief.verificationResult.candidateCommit}</code>
        </p>
      ) : null}
      {brief.verificationResult?.output ? (
        <pre className="task-review-output">{brief.verificationResult.output}</pre>
      ) : null}

      {historyCount > 0 ? (
        <details className="task-review-history">
          <summary>{t("task_review.history_title", { count: historyCount })}</summary>
          {supersededReports.map((report) => (
            <div className="task-review-report task-review-report--superseded" key={report.runId}>
              <div className="task-review-report-head">
                <p className="task-review-attribution">
                  <span className="task-review-agent">{report.agentName || report.agent || t("task_review.unknown_agent")}</span>
                  <span className="task-review-badge task-review-badge--sm tone-warn">
                    {t("task_review.attempt_superseded", {
                      attempt: report.attempt ?? 1,
                      total: report.totalAttempts ?? 1,
                    })}
                  </span>
                  <span className={`task-review-badge task-review-badge--sm ${runStatusTone(report.status)}`}>
                    {t(`task_review.run_${report.status}`, { defaultValue: report.status })}
                  </span>
                </p>
                {report.completedAt ? (
                  <p className="task-review-caption muted-meta tnum">
                    <time dateTime={report.completedAt}>{formatArtifactDate(report.completedAt, i18n.language)}</time>
                  </p>
                ) : null}
              </div>
              <p className="task-review-text">{report.note || t("task_review.summary_missing")}</p>
              {report.evidence.length ? (
                <ul>{report.evidence.map((text, index) => <li key={index}>{text}</li>)}</ul>
              ) : null}
              {report.findings.length ? (
                <ul>{report.findings.map((text, index) => <li key={index}>{text}</li>)}</ul>
              ) : null}
            </div>
          ))}
          {previousRounds.map((round) => (
            <div className="task-review-report task-review-report--superseded" key={round.roundId}>
              <div className="task-review-report-head">
                <p className="task-review-attribution">
                  <span className="task-review-badge task-review-badge--sm tone-neutral">
                    {t("task_review.previous_round_badge")}
                  </span>
                  <code className="code">{round.roundId}</code>
                  <span className="meta-text tnum">{t("task_review.report_count", { count: round.reportCount })}</span>
                  <span className="meta-text tnum">{t("task_review.artifact_count", { count: round.artifactCount })}</span>
                </p>
                {round.completedAt ? (
                  <p className="task-review-caption muted-meta tnum">
                    <time dateTime={round.completedAt}>{formatArtifactDate(round.completedAt, i18n.language)}</time>
                  </p>
                ) : null}
              </div>
              {round.reports.map((report) => (
                <p className="task-review-text" key={report.runId}>
                  <strong>{report.agentName || report.agent || t("task_review.unknown_agent")}</strong>:{" "}
                  {report.note || t("task_review.summary_missing")}
                </p>
              ))}
            </div>
          ))}
        </details>
      ) : null}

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
        <p className="task-review-caption muted-meta">{t("task_review.snapshot_notice")}</p>
        {brief.roundId ? <p className="task-review-caption muted-meta code">{t("task_review.round", { id: brief.roundId })}</p> : null}
      </div>
    </div>
  ) : null;

  const acceptButtonRef = useRef<HTMLButtonElement>(null);
  const dismissConfirm = () => {
    setConfirmingRevision(null);
    requestAnimationFrame(() => acceptButtonRef.current?.focus());
  };

  const confirmBanner = confirmingMissing && brief && !readOnly ? (
    <div
      className="task-review-error task-review-confirm tone-warn"
      role="region"
      aria-live="polite"
      aria-label={t("task_review.missing_evidence_title")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.stopPropagation();
          dismissConfirm();
        }
      }}
    >
      <span className="task-review-error-text">{t("task_review.missing_evidence_confirm")}</span>
      <div className="task-review-foot-buttons">
        <Button type="button" size="dense" variant="ghost" disabled={busy} autoFocus onClick={dismissConfirm}>
          {t("dialog.cancel")}
        </Button>
        {requestChanges ? (
          <Button type="button" size="dense" variant="outline" disabled={busy || !brief.sessionId} onClick={() => {
            setConfirmingRevision(null);
            if (onPrefill) onPrefill(t("awaiting.evidence"));
            else requestChanges();
          }}>
            {t("task_review.request_evidence")}
          </Button>
        ) : null}
        <Button type="button" size="dense" variant="default" loading={busy} onClick={() => void accept(true)}>
          {t("task_review.accept_anyway")}
        </Button>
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
          {confirmBanner}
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
            {brief && !readOnly && !confirmingMissing ? (
              <Button
                ref={acceptButtonRef}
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
      {confirmBanner}
      {errorBanner}
      {brief && !readOnly ? <div className="task-review-actions">
        {showAcceptHint ? (
          <span id={acceptHintId} className="task-review-hint">{t(acceptHint)}</span>
        ) : null}
        {onRunAgain && !reviewThreadId ? (
          <Button type="button" size={actionSize} variant="outline" disabled={busy || query.isFetching} onClick={onRunAgain}>{t("record.run_now")}</Button>
        ) : null}
        {requestChanges ? <RequestChanges label={t("thread.lifecycle.request_changes")} busy={busy || !brief.sessionId} onReply={requestChanges} onPrefill={onPrefill} /> : null}
        {!confirmingMissing ? (
          <Button
            ref={acceptButtonRef}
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
      </div> : null}
    </section>
  );
}

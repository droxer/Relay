"use client";

import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useHandoffRecord } from "../hooks/useHandoffRecord";
import {
  recordChanges,
  recordClaims,
  recordCounts,
  recordFreshness,
  recordIsSameRevision,
  recordOwnerAgentId,
  recordUpdateRequest,
  type HandoffRecord,
  type HandoffRecordFile,
} from "../lib/handoffRecord";
import type { RelaySession } from "../types";

type HandoffRecordCardProps = {
  session: RelaySession | undefined;
  /** Logical agent display names, to name the record's owner. */
  agentNames?: Record<string, string>;
  /** The person may read this thread but not change it. */
  readOnly?: boolean;
  running?: boolean;
  /** Queue the update request for the thread's current owner. */
  onSubmitUpdate: (text: string, addressAgentIds: string[]) => Promise<boolean>;
  /** Why the last queue change failed, in the reader's language. */
  submitError?: string | null;
};

const SECTIONS = ["completed", "pending", "blockers", "failedApproaches", "verification"] as const;

/**
 * The thread's handoff record, as one expandable card under the transcript.
 *
 * It never claims more than it read: a snapshot is labelled a snapshot, a
 * live read is only shown when the Computer answered, and submitting an
 * update request is reported as a request — the agent writes the record, so
 * nothing here can say it was saved.
 */
export function HandoffRecordCard({
  session,
  agentNames,
  readOnly = false,
  running = false,
  onSubmitUpdate,
  submitError,
}: HandoffRecordCardProps) {
  const { t } = useTranslation();
  const sessionId = session?.id;
  // A thread that has never run has no record to read, and reading one would
  // be a request for a file that cannot exist.
  const hasRuns = Boolean(session?.agentRuns?.length);
  const latestRun = session?.agentRuns?.at(-1);
  const { record, loading, failed, refresh, live, livePending, liveFailed, liveError, readLive } =
    useHandoffRecord(hasRuns ? sessionId : undefined, `${latestRun?.id}:${latestRun?.status}:${session?.artifacts?.length}`);
  const [raw, setRaw] = useState<"notes" | "checkpoint" | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [base, setBase] = useState<HandoffRecord | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState(false);
  const [submitted, setSubmitted] = useState<{ text: string; agent: string; base: HandoffRecord | null } | null>(null);
  // A draft, a submitted request, and an open file belong to one thread's
  // record. Switching threads drops them here, whoever mounts the card.
  const [scopedTo, setScopedTo] = useState(sessionId);
  if (scopedTo !== sessionId) {
    setScopedTo(sessionId);
    setRaw(null);
    setDraft(null);
    setBase(null);
    setFailure(false);
    setSubmitted(null);
  }

  const ownerAgentId = recordOwnerAgentId(session);
  const ownerName = ownerAgentId ? agentNames?.[ownerAgentId] ?? ownerAgentId : undefined;
  const counts = recordCounts(record);
  const claims = recordClaims(record);
  const freshness = recordFreshness(record);
  // Only a live read the Computer actually answered counts as live; a refusal
  // is reported as a refusal, never as an empty record.
  const liveAnswered = live?.live?.status === "ok" ? live.live : null;
  const liveRefused = live?.live && live.live.status !== "ok" ? live.live.status : null;
  const conflict = base !== null && record !== undefined && !recordIsSameRevision(base, record);
  const notesChanged = Boolean(record?.notes.sha256 && record.notes.sha256 !== submitted?.base?.notes.sha256);
  const changes = useMemo(
    () => recordChanges(submitted?.base ?? undefined, record),
    [submitted, record],
  );

  const openEditor = useCallback(() => {
    setDraft((current) => current ?? recordUpdateRequest(record, t));
    setBase(record ?? null);
    setFailure(false);
  }, [record, t]);

  const submit = useCallback(async () => {
    const text = (draft ?? "").trim();
    if (!text || !record || !ownerAgentId || readOnly || submitting || conflict) return;
    setSubmitting(true);
    setFailure(false);
    try {
      const fresh = await refresh();
      if (fresh.isError || !fresh.data) {
        setFailure(true);
        return;
      }
      if (base && !recordIsSameRevision(base, fresh.data)) return;
      const accepted = await onSubmitUpdate(text, [ownerAgentId]);
      if (accepted) {
        setSubmitted({ text, agent: ownerName ?? ownerAgentId, base: record ?? null });
        setDraft(null);
        setBase(null);
      } else {
        // Nothing was queued. The draft stays exactly as the person left it.
        setFailure(true);
      }
    } catch {
      // An unconfirmed request is not a sent one: never report it as queued.
      setFailure(true);
    } finally {
      setSubmitting(false);
    }
  }, [draft, ownerAgentId, readOnly, submitting, conflict, onSubmitUpdate, record, refresh, base, ownerName]);

  if (!session || !hasRuns) return null;



  return (
    <details className="handoff-record">
      <summary>
        <span className="handoff-record-title">{t("handoff_record.title", { agent: ownerName ?? "" })}</span>
        {claims ? <span className="handoff-record-status">
          {t("handoff_record.summary", {
            completed: counts.completed,
            pending: counts.pending,
            blockers: counts.blockers,
          })}
        </span> : null}
        {claims?.nextAction ? (
          <span className="handoff-record-next">{t("handoff_record.next_action", { next: claims.nextAction })}</span>
        ) : null}
      </summary>

      <div className="handoff-record-body">
        <p className="handoff-record-source">
          {t("handoff_record.source_snapshot")}
          {record?.scope === "automation" ? ` · ${t("handoff_record.scope_automation")}` : ""}
        </p>

        {loading ? <p role="status">{t("handoff_record.loading")}</p> : null}
        {failed ? <p role="alert">{t("handoff_record.load_failed")}</p> : null}
        {!loading && !failed && freshness === "missing" ? <p>{t("handoff_record.missing")}</p> : null}
        {!loading && !failed && freshness === "stale" ? <p>{t("handoff_record.stale")}</p> : null}
        {!loading && !failed && freshness === "partial" ? <p>{t("handoff_record.partial")}</p> : null}
        {!loading && !failed && freshness === "unreadable" ? <p>{t("handoff_record.unreadable")}</p> : null}

        {claims ? (
          <>
            <p className="handoff-record-source">{t("handoff_record.claims_source")}</p>
            {SECTIONS.map((section) => {
              const items = claims[section];
              if (!Array.isArray(items) || items.length === 0) return null;
              return (
                <section key={section}>
                  <h3>{t(`handoff_record.section_${section}`)}</h3>
                  <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
                </section>
              );
            })}
          </>
        ) : null}

        <div className="handoff-record-actions flex flex-wrap gap-(--sp-2)">
          <Button type="button" variant="outline" size="xs"
            onClick={() => setRaw(raw === "notes" ? null : "notes")}>
            {t(raw === "notes" ? "handoff_record.raw_hide" : "handoff_record.raw_notes")}
          </Button>
          {record?.checkpoint.content ? (
            <Button type="button" variant="outline" size="xs"
              onClick={() => setRaw(raw === "checkpoint" ? null : "checkpoint")}>
              {t(raw === "checkpoint" ? "handoff_record.raw_hide" : "handoff_record.raw_checkpoint")}
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="xs" loading={livePending} onClick={() => void readLive()}>
            {t("handoff_record.live_read")}
          </Button>
        </div>

        {raw && (raw === "notes" || record?.checkpoint.content) ? <RecordRaw file={record?.[raw]} label={t(`handoff_record.raw_${raw}`)} /> : null}

        {liveFailed ? <p role="alert">{t("handoff_record.live_failed", { reason: liveError ?? "" })}</p> : null}
        {liveRefused ? <p role="alert">{t("handoff_record.live_failed", { reason: liveRefused })}</p> : null}
        {liveAnswered ? (
          <div className="handoff-record-live">
            <h3>{t("handoff_record.source_live")}</h3>
            {liveAnswered.notes && liveAnswered.notes.status !== "missing" ? <RecordRaw file={liveAnswered.notes} label={t("handoff_record.raw_notes")} /> : null}
            {liveAnswered.checkpoint?.content ? <RecordRaw file={liveAnswered.checkpoint} label={t("handoff_record.raw_checkpoint")} /> : null}
            {(!liveAnswered.notes || liveAnswered.notes.status === "missing") && !liveAnswered.checkpoint?.content ? <p>{t("handoff_record.live_missing")}</p> : null}
          </div>
        ) : null}

        <div className="handoff-record-update">
          {draft === null ? (
            <Button type="button" variant="outline" size="xs" onClick={openEditor} disabled={readOnly || !record || failed}>
              {t("handoff_record.update")}
            </Button>
          ) : (
            <>
              <label className="handoff-record-draft-label" htmlFor="handoff-record-draft">
                {t("handoff_record.request_label", { agent: ownerName ?? "" })}
              </label>
              <textarea
                id="handoff-record-draft"
                className="handoff-record-draft"
                disabled={submitting}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={6}
              />
              {readOnly ? <p>{t("handoff_record.request_readonly")}</p> : null}
              {!readOnly && !ownerAgentId ? <p>{t("handoff_record.request_no_owner")}</p> : null}
              {!readOnly && running ? <p>{t("handoff_record.request_running")}</p> : null}
              {conflict ? (
                <p role="alert">
                  {t("handoff_record.conflict")}{" "}
                  <Button type="button" variant="outline" size="xs" onClick={() => setBase(record ?? null)}>
                    {t("handoff_record.conflict_rebase")}
                  </Button>
                </p>
              ) : null}
              {failure ? (
                <p role="alert">
                  {t("handoff_record.request_failed")}
                  {submitError ? ` ${submitError}` : ""}
                </p>
              ) : null}
              <div className="handoff-record-actions flex flex-wrap gap-(--sp-2)">
                <Button type="button" size="xs" onClick={() => void submit()}
                  disabled={readOnly || !record || !ownerAgentId || !draft.trim() || conflict} loading={submitting}>
                  {t("handoff_record.update_submit")}
                </Button>
                <Button type="button" variant="outline" size="xs" disabled={submitting} onClick={() => { setDraft(null); setBase(null); setFailure(false); }}>
                  {t("handoff_record.update_cancel")}
                </Button>
              </div>
            </>
          )}
        </div>

        {submitted ? (
          <div className="handoff-record-receipt">
            <p>{t("handoff_record.request_submitted", { agent: submitted.agent })}</p>
            <pre className="handoff-record-raw">{submitted.text}</pre>
            <h3>{t("handoff_record.change_summary")}</h3>
            {changes.length === 0 ? <p>{t(notesChanged ? "handoff_record.change_notes" : "handoff_record.change_none")}</p> : (
              <ul>
                {changes.map((change) => (
                  <li key={change.key}>
                    {t("handoff_record.change_item", {
                      section: t(change.key === "nextAction"
                        ? "handoff_record.next_action_label"
                        : `handoff_record.section_${change.key}`),
                      before: String(change.before),
                      after: String(change.after),
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        <p className="handoff-record-note">{t("handoff_record.evidence_note")}</p>
      </div>
    </details>
  );
}

function RecordRaw({ file, label }: { file: HandoffRecordFile | null | undefined; label: string }) {
  const { t } = useTranslation();
  if (!file || file.status === "missing") return <p>{t("handoff_record.raw_missing", { label })}</p>;
  if (file.content == null) return <p>{t("handoff_record.raw_unavailable", { label })}</p>;
  return (
    <div className="handoff-record-raw-block">
      <h3>{label}</h3>
      <pre className="handoff-record-raw">{file.content}</pre>
      {file.truncated ? <p>{t("handoff_record.truncated")}</p> : null}
    </div>
  );
}

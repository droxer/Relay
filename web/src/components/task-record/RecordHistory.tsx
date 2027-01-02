"use client";

import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ListSkeleton } from "../ListSkeleton";
import { ActionPrompt, ICON } from "../icons";
import { useTaskQueryRevision } from "../../hooks/useTaskQueryRevision";
import { listTaskEvents } from "../../api";
import { RELAY_POLL_INTERVALS_MS } from "../../lib/relayPolling";
import { RecordFailure } from "./RecordFailure";
import { Button } from "@/components/ui/button";
import { pathForAppState } from "../../lib/appRoute";
import { historyDays, taskHistoryEntries, threadLinkEntryIds, type TaskHistoryEntry } from "../../lib/taskHistory";
import { TaskStatusIcon } from "../TaskStatusIcon";
import {
  historyActor,
  historyClock,
  historyDayLabel,
  historyEntryDetail,
  historyEntryLabel,
  type HistoryNameResolver,
} from "./taskHistoryLabel";

/**
 * Run history for one plain task.
 *
 * The task event log is the authoritative record of what a dispatch actually
 * did; without this the drawer showed a single "last activity" line and the
 * rest was reachable only through the API.
 *
 * It reads as days, newest first: the day is said once in a heading and each
 * line carries only its clock time. A status move wears the task's own status
 * glyph and the thread popover's wording ("Work resumed", "Accepted · by
 * you"); everything else is a quiet dot, so the moves are what the eye
 * follows. A move's reason — the agent's question, a blocker — sits under it
 * instead of being dropped.
 *
 * A routine does not come here — its runs happen in occurrences, and one flat
 * timeline across all of them says nothing about any single run. `RecordRuns`
 * is that surface.
 */
export function RecordHistory({
  taskId,
  live = false,
  hideOptionalReport = false,
  revision,
  names,
  currentUserId,
  onOpenThread,
  linkedSessionIds,
}: {
  taskId: string;
  revision?: string;
  /** The task is running — the timeline grows while the reader watches it. */
  live?: boolean;
  hideOptionalReport?: boolean;
  /** Team/agent names for assignment lines; without them an id still renders. */
  names?: HistoryNameResolver;
  /** Lets a move the reader made say "by you" rather than "by a teammate". */
  currentUserId?: string;
  onOpenThread?: (sessionId: string) => void;
  linkedSessionIds?: readonly string[];
}) {
  const { t, i18n } = useTranslation();
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);

  /* Cached, and polled while the task is actually running. The timeline used
     to load once per mount and then sit frozen — on the surface whose job is
     watching a task, with a run ledger polling beside it on the routine's. */
  const eventsQuery = useQuery({
    queryKey: before === undefined ? ["task-activity", taskId] : ["task-activity", taskId, before],
    queryFn: ({ signal }) => listTaskEvents(taskId, { view: "activity", before }, signal),
    // See RecordRuns: a tab switch must not refire this on every keystroke.
    placeholderData: keepPreviousData,
    staleTime: before === undefined ? RELAY_POLL_INTERVALS_MS.tasks : Infinity,
    refetchInterval: live && before === undefined ? RELAY_POLL_INTERVALS_MS.tasks : false,
  });
  useTaskQueryRevision("task-activity", before === undefined ? taskId : null, revision, eventsQuery.isFetching);
  const page = eventsQuery.data;
  const history = page ? taskHistoryEntries(page.events, taskId, page.previousStatus ? Infinity : undefined, page.previousStatus) : [];
  // Older activity events contain only the controller's diagnostic text.
  const entries = hideOptionalReport ? history.filter(entry => entry.kind !== "activity"
    || !entry.message?.startsWith("Closed out without a round verdict: the agent's .relay/round-result.json was rejected because ")) : history;
  const older = page?.nextBefore;
  const threadLinkIds = threadLinkEntryIds(entries, linkedSessionIds);
  const renderedDays = new Set<string>();
  const latestStatus = entries.find(entry => entry.kind === "status");
  const updating = live && before === undefined && !eventsQuery.isError;
  const paged = before !== undefined || older != null;

  return (
    <section className="record-timeline" aria-labelledby={`timeline-${taskId}`}>
      <div className="record-timeline-header">
        <h3 id={`timeline-${taskId}`}>{t("backlog.history_title")}</h3>
        {page ? <span className="tnum">{paged ? t("backlog.history_page_count", { count: entries.length }) : entries.length}</span> : null}
        {updating ? <span className="record-timeline-live">{t("backlog.history_live")}</span> : null}
      </div>
      {eventsQuery.isError ? (
        <RecordFailure message={t("backlog.history_error")} onRetry={() => void eventsQuery.refetch()} />
      ) : !page ? (
        <ListSkeleton compact rows={4} label={t("backlog.history_loading")} />
      ) : entries.length === 0 ? (
        <p className="record-panel-note body-hint">{t(live ? "backlog.history_empty_live" : "backlog.history_empty")}</p>
      ) : (
        <div className="record-timeline-days">
          {historyDays(entries).map((day) => {
            // Clock skew can put a second group for the same day on one page.
            const key = renderedDays.has(day.key) ? `${day.key}-${day.entries[0].id}` : day.key;
            renderedDays.add(day.key);
            const headingId = `record-history-${taskId}-${key}`;
            return (
              <section key={headingId} className="record-timeline-day" aria-labelledby={headingId}>
                <h4 id={headingId} className="record-timeline-day-label">
                  {historyDayLabel(day.timestamp, i18n.language, t)}
                </h4>
                <ol className="record-timeline-list grid m-0 p-0 list-none">
                  {day.entries.map((entry) => (
                    <HistoryLine
                      key={entry.id}
                      entry={entry}
                      active={updating && !eventsQuery.isPlaceholderData && entry === latestStatus && entry.status === "running"}
                      sessionId={threadLinkIds.has(entry.id) ? entry.sessionId : undefined}
                      names={names}
                      currentUserId={currentUserId}
                      onOpenThread={onOpenThread}
                    />
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
      )}
      {paged ? (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={eventsQuery.isPlaceholderData || before === undefined}
            onClick={() => setCursors(cursors.slice(0, -1))}>
            {t("list.pagination_previous")}
          </Button>
          <Button variant="outline" size="sm" disabled={eventsQuery.isPlaceholderData || older == null}
            onClick={() => { if (older != null) setCursors([...cursors, older]); }}>
            {t("list.pagination_next")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function HistoryLine({ entry, active, sessionId, names, currentUserId, onOpenThread }: {
  entry: TaskHistoryEntry;
  active: boolean;
  /** Set on the one line that carries its thread's link. */
  sessionId?: string;
  names?: HistoryNameResolver;
  currentUserId?: string;
  onOpenThread?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const status = entry.kind === "status" ? entry.status : undefined;
  const actor = status ? historyActor(entry, currentUserId) : "relay";
  const detail = historyEntryDetail(entry);

  return (
    <li className="record-timeline-entry" data-kind={entry.kind} data-status={status} data-active={active || undefined}>
      <span className="record-timeline-marker" aria-hidden="true">
        {status ? <TaskStatusIcon status={status} className="record-timeline-icon" /> : <span className="record-timeline-dot" />}
      </span>
      <div className="record-timeline-body grid gap-(--sp-0-5) min-w-0">
        <p className="record-timeline-head">
          <span className="record-timeline-label">{historyEntryLabel(entry, t, names, currentUserId)}</span>
          {actor === "relay" ? null : (
            <span className="meta-text">{t(`thread.lifecycle.by_${actor}`)}</span>
          )}
          <time className="meta-text record-timeline-time tnum" dateTime={entry.timestamp}>
            {historyClock(entry.timestamp, i18n.language)}
          </time>
        </p>
        {detail ? <p className="record-timeline-detail detail-hint">{detail}</p> : null}
        {sessionId ? (
          <a
            className="record-inline-action record-timeline-thread"
            href={pathForAppState({ route: "main", mobileView: "chat", sessionId })}
            onClick={(event) => {
              if (!onOpenThread) return;
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
              event.preventDefault();
              onOpenThread(sessionId);
            }}
          >
            {t("backlog.open_thread")}
            <ActionPrompt size={ICON.xs} aria-hidden="true" />
          </a>
        ) : null}
      </div>
    </li>
  );
}

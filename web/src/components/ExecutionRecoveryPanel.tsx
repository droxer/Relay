import "../styles/features/composer-slip.css";
import "../styles/features/awaiting-input.css";
import "../styles/features/recovery.css";

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RelaySession, RelayTaskListItem } from "../types";
import { hrefForRoute, navigateToAppPath } from "../lib/appRoute";
import { executionRecoveryGuide, taskRecoveryGuide, taskRecoveryReason, type RecoveryGuide } from "../lib/executionRecovery";
import { taskWaitingPrompt, taskWaitingThreadId } from "../lib/awaitingInput";
import { AwaitingInputNotes } from "./AwaitingInputPrompt";
import { TaskStatusIcon } from "./TaskStatusIcon";
import { taskBlocker } from "../lib/taskExceptions";
import { formatRelativeTime } from "../lib/adminHelpers";
import { Button, buttonVariants } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type ReplacementComputer = { id: string; label: string };

/** Navigation out of the panel is a link, drawn with the shared link-button
 *  grammar: `data-slot="link-button"` is what a11y.css grows to the touch
 *  target on coarse pointers, and the variant keeps it the same control as
 *  every other wayfinding anchor (see RoutineDrawerMeta). */
function RecoveryLink({ href, onNavigate, children, primary = false }: { href: string; onNavigate?: () => void; children: ReactNode; primary?: boolean }) {
  return (
    <a
      data-slot="link-button"
      className={buttonVariants({ variant: primary ? "default" : "ghost", size: "dense" })}
      href={href}
      onClick={event => {
        // No in-app handler means the href is the navigation: leave it alone,
        // as with a modified click the browser owns.
        if (!onNavigate || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onNavigate();
      }}
    >
      {children}
    </a>
  );
}

function RecoveryDestination({ guide }: { guide: RecoveryGuide }) {
  const { t } = useTranslation();
  if (!guide.destination) return null;
  // The guide names the place in the singular ("computer"); the route is the
  // Computers page.
  const href = hrefForRoute(guide.destination === "computer" ? "computers" : guide.destination);
  return <RecoveryLink href={href} onNavigate={() => { void navigateToAppPath(href); }}>{t(`recovery.${guide.destination}`)}</RecoveryLink>;
}

export function ExecutionRecoveryPanel({ session, onRetry, onReportGone, replacementComputers, onDraftReplacement }: {
  session: RelaySession;
  onRetry?: () => Promise<void>;
  /** Assert the agent is gone, releasing an execution whose exit evidence is
   *  never going to arrive. Irreversible, so it confirms first. */
  onReportGone?: () => Promise<void>;
  replacementComputers?: readonly ReplacementComputer[];
  onDraftReplacement?: (computerId: string) => void;
}) {
  const guide = executionRecoveryGuide(session.execution);
  // Remount feedback when switching threads or when reconciliation changes the reason.
  return guide ? <>
    <ExecutionRecoveryContent key={`${session.id}:${guide.key}`} session={session} guide={guide} onRetry={onRetry} onReportGone={onReportGone} />
    {guide.reportGone && !session.execution?.computerOnline && !session.execution?.deletionRequested && onDraftReplacement &&
      <ReplacementDraft key={session.id} session={session} computers={replacementComputers ?? []} onDraft={onDraftReplacement} />}
  </> : null;
}

function ReplacementDraft({ session, computers, onDraft }: {
  session: RelaySession; computers: readonly ReplacementComputer[]; onDraft: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string | null>(null);
  const computer = computers.find(item => item.id === selected);
  return <details className="recovery-panel">
    <summary className="cursor-pointer font-medium">{t("recovery.replacement_title")}</summary>
    <div className="grid gap-2">
      <p>{t("recovery.replacement_body")}</p>
      {session.taskGoal && <blockquote className="awaiting-input-quote">{session.taskGoal}</blockquote>}
      {!computers.length ? <p>{t("recovery.replacement_none")}</p> : <>
        <Select value={computer?.id ?? null} onValueChange={setSelected}>
          <SelectTrigger aria-label={t("recovery.replacement_computer")}>
            <SelectValue placeholder={t("recovery.replacement_computer")}>{computer?.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>{computers.map(item => <SelectItem key={item.id} value={item.id} label={item.label}>{item.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button type="button" variant="outline" disabled={!computer} onClick={() => computer && onDraft(computer.id)}>
          {t("recovery.replacement_draft")}
        </Button>
      </>}
    </div>
  </details>;
}

function ExecutionRecoveryContent({ session, guide, onRetry, onReportGone }: {
  session: RelaySession; guide: RecoveryGuide;
  onRetry?: () => Promise<void>; onReportGone?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const [feedback, setFeedback] = useState<"idle" | "pending" | "failed" | "requested" | "gone">("idle");
  const execution = session.execution!;
  const computer = session.computerId || session.managedNodeId || session.daemonNodeId;
  return <section className="recovery-panel" data-tone={guide.tone ?? "attention"} aria-label={t("recovery.title")}>
    <strong>{t(`recovery.${guide.key}.title`)}</strong>
    <p>{t(`recovery.${guide.key}.body`)}</p>
    {computer ? <p className="recovery-context">{t("recovery.host", { computer })}</p> : null}
    {execution.lastConfirmedAt && Number.isFinite(Date.parse(execution.lastConfirmedAt)) ? <p className="recovery-context">{t("recovery.last_confirmed", { time: new Date(execution.lastConfirmedAt).toLocaleString() })}</p> : null}
    {execution.deletionRequested ? <p>{t("recovery.deletion_pending")}</p> : null}
    <div className="recovery-actions flex flex-wrap items-center gap-(--sp-3)">
      {guide.retrySave && onRetry ? <Button type="button" variant="outline" size="dense" disabled={feedback === "pending"} onClick={async () => {
        setFeedback("pending");
        try { await onRetry(); setFeedback("requested"); }
        catch { setFeedback("failed"); }
      }}>{t(feedback === "pending" ? "recovery.retrying" : "recovery.retry")}</Button> : null}
      <RecoveryDestination guide={guide} />
      {guide.reportGone && onReportGone ? <Button type="button" variant="ghost" size="dense" disabled={feedback === "pending"} onClick={async () => {
        // An assertion, not an observation: it releases the execution without
        // the evidence Relay normally requires, and it cannot be taken back.
        const confirmed = await confirm({
          title: t("recovery.report_gone_title"),
          message: t("recovery.report_gone_body"),
          confirmLabel: t("recovery.report_gone"),
          cancelLabel: t("dialog.cancel"),
          tone: "danger",
        });
        if (!confirmed) return;
        setFeedback("pending");
        try { await onReportGone(); setFeedback("gone"); }
        catch { setFeedback("failed"); }
      }}>{t("recovery.report_gone")}</Button> : null}
    </div>
    {feedback === "failed" ? <p role="alert">{t("recovery.action_failed")}</p> : null}
    {/* Mounted before it has anything to say: a polite live region inserted at
        the same moment as its text is not reliably announced. */}
    <p role="status" className="recovery-feedback">{feedback === "requested" ? t("recovery.retry_requested") : feedback === "gone" ? t("recovery.gone_reported") : ""}</p>
  </section>;
}

export function TaskRecoveryPanel({ task, excludeSessionId, onOpenThread }: {
  task: RelayTaskListItem;
  /** A thread the surrounding surface already links (the routine drawer's own
   *  meta row). Suppressed here so one drawer never offers the same thread
   *  twice; a different blocking thread still gets its link. */
  excludeSessionId?: string;
  onOpenThread?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const guide = taskRecoveryGuide(task);
  if (!guide) return null;
  // A waiting task is answered in the thread it waits in, which a later status
  // question can leave behind its newest link.
  const linked = task.workspaceWaiting?.blockingSessionId
    || (task.status === "blocked" && task.attention ? task.attention.sessionId : taskWaitingThreadId(task) ?? task.linkedSessionIds.at(-1));
  const sessionId = linked && linked !== excludeSessionId ? linked : undefined;
  if (task.status === "blocked") return <TaskBlockerPanel task={task} guide={guide} sessionId={sessionId} onOpenThread={onOpenThread} />;
  const waitingForCapacity = task.status === "queued" && guide.key === "capacity";
  const reason = waitingForCapacity ? undefined : taskRecoveryReason(task);
  // Waiting on a person: quote what the agent asked, and make answering it
  // the one primary action — the reply is what resumes the task.
  const waiting = task.status === "waiting_for_human" ? taskWaitingPrompt(task) : null;
  return <section className="recovery-panel" data-tone={guide.tone ?? "attention"} data-waiting={waiting ? waiting.kind : undefined} aria-label={t("recovery.title")}>
    <strong>{t(`recovery.${guide.key}.title`)}</strong>
    {reason ? <p className="recovery-context">{reason}</p> : null}
    {waiting?.text ? <blockquote className="awaiting-input-quote">{waiting.text}</blockquote> : null}
    {waiting?.notes.length ? <AwaitingInputNotes notes={waiting.notes} /> : null}
    <p>{t(waitingForCapacity ? "backlog.computer_capacity_wait" : `recovery.${guide.key}.body`)}</p>
    <div className="recovery-actions flex flex-wrap items-center gap-(--sp-3)">
      <RecoveryDestination guide={guide} />
      {sessionId ? (
        <RecoveryLink
          href={hrefForRoute("main", sessionId)}
          onNavigate={onOpenThread ? () => onOpenThread(sessionId) : undefined}
          primary={Boolean(waiting)}
        >{t(waiting ? "recovery.reply_in_thread" : "recovery.thread")}</RecoveryLink>
      ) : null}
    </div>
  </section>;
}

/**
 * A blocked task, stated in the order a reader asks: that it is blocked and
 * since when, what the blocker is, then how to clear it. The recorded reason
 * is the headline — it used to sit in small print between two paragraphs of
 * guidance, under a title that named only the category.
 */
function TaskBlockerPanel({ task, guide, sessionId, onOpenThread }: {
  task: RelayTaskListItem;
  guide: RecoveryGuide;
  sessionId?: string;
  onOpenThread?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const blocker = taskBlocker(task);
  const since = task.blockedAt ?? task.attention?.observedAt;
  const source = task.attention?.source;
  const meta = [
    source && source !== "legacy" ? t(`blocker.source.${source}`) : null,
    since && Number.isFinite(Date.parse(since)) ? formatRelativeTime(since, t) : null,
  ].filter(Boolean).join(" · ");
  // With no recorded cause the headline is the unknown-cause title itself,
  // so the resolve block does not repeat it.
  const showGuideTitle = !blocker.unknown;
  return <section className="recovery-panel blocker-panel" data-tone="blocked" aria-label={t("recovery.title")}>
    <header className="blocker-head">
      <TaskStatusIcon status="blocked" />
      <strong className="blocker-label">{t("backlog.statuses.blocked")}</strong>
      {meta ? <span className="blocker-meta">{meta}</span> : null}
    </header>
    <p className={blocker.reason ? "blocker-reason" : "blocker-reason blocker-reason--none"}>
      {blocker.reason ?? t("recovery.unknown.title")}
    </p>
    <div className="blocker-resolve">
      <span className="meta-text">{t("blocker.resolve")}</span>
      {showGuideTitle ? <strong>{t(`recovery.${guide.key}.title`)}</strong> : null}
      <p>{t(`recovery.${guide.key}.body`)}</p>
      <p className="recovery-context">{t("recovery.unblock_help")}</p>
    </div>
    <div className="recovery-actions flex flex-wrap items-center gap-(--sp-3)">
      <RecoveryDestination guide={guide} />
      {sessionId ? (
        <RecoveryLink href={hrefForRoute("main", sessionId)} onNavigate={onOpenThread ? () => onOpenThread(sessionId) : undefined}>
          {t("recovery.thread")}
        </RecoveryLink>
      ) : null}
    </div>
  </section>;
}

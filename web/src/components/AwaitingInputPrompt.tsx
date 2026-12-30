"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AwaitingInput } from "../lib/awaitingInput";
import { navigateToAppPath, pathForAppState } from "../lib/appRoute";
import { taskRef } from "../lib/taskRef";
import { Button } from "@/components/ui/button";
import { RequestChanges, choiceLayout } from "./composer/AnswerChoices";
import { ActionEdit, ActionRemove, ActionSend, ICON } from "./icons";

type Choice = {
  label: string;
  /** Sent as the reply. A choice with `act` sends nothing to the agent. */
  reply: string;
  discuss?: true;
  /** Approves the step an approval wait holds back (ADR-023). */
  approve?: true;
  /** Acts on the task instead of replying; resolves false when it did not. */
  act?: () => Promise<boolean>;
  /** What picking it does to the work, said on the row itself, so the
   *  person never has to read a paragraph to tell the choices apart. */
  effect?: string;
  /** What the prompt says once the pick went through. */
  sent: string;
};

const TITLE_KEYS = {
  question: "awaiting.question_title",
  check: "awaiting.check_title",
  budget: "awaiting.budget_title",
  approval: "awaiting.approval_title",
} as const satisfies Record<AwaitingInput["kind"], string>;

/** Typing here is someone writing, not picking an answer. */
const TYPING_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]';
/** Long enough after mount that the live region is in the accessibility tree
 *  before its words arrive; filled at insertion it is not reliably read. */
const ANNOUNCE_DELAY_MS = 150;

/**
 * The prompt for a thread that is parked on its human.
 *
 * It docks onto the top edge of the composer card — the reply box is the
 * answer, so the question sits attached to it rather than floating in the
 * transcript where a scrolled-up reader would lose it. The agent's own words
 * are the loud thing; everything around them stays quiet.
 *
 * A click sends an answer immediately unless the person chose to edit it.
 * Shortcuts belong only to answers, never to approving or closing a task.
 */
export function AwaitingInputPrompt({ waiting, agentName, nextAgentName, supersededNotice = false, onDismissSuperseded, onChoose, onPrefill, onReply, onMarkDone }: {
  waiting: AwaitingInput;
  agentName: string;
  /** An approval's: who takes the held step once it is approved. */
  nextAgentName?: string;
  /** Shown inline after an earlier Answer hit `question_superseded`. */
  supersededNotice?: boolean;
  /** Dismisses the inline superseded notice. */
  onDismissSuperseded?: () => void;
  /** Send this answer as the reply. */
  onChoose: (reply: string, options?: { intent?: "discuss"; approve?: true }) => Promise<boolean>;
  /** Copy a choice into the reply box so the person can append conditions before sending. */
  onPrefill?: (reply: string) => void;
  /** Put the caret in the composer. */
  onReply: () => void;
  /** Accept the task as it stands — the person's own mark done. */
  onMarkDone?: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const quoteRef = useRef<HTMLQuoteElement | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [more, setMore] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [quoteOverflows, setQuoteOverflows] = useState(false);
  // Set once a pick went through: the prompt then says what happens next
  // instead of leaving a lit row and silence until the thread moves on.
  const [sent, setSent] = useState<string | null>(null);
  // A prompt appearing when a round finishes is news to a screen reader user
  // whose focus is elsewhere. Said once: the words never change afterwards,
  // so later renders say nothing.
  const [announced, setAnnounced] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounced(true), ANNOUNCE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const { task } = waiting;
  const ref = task ? taskRef(task) : null;
  const taskHref = task ? pathForAppState({ route: "backlog", mobileView: "chat", sessionId: null, taskId: task.id }) : null;
  // Only the original question can supply literal answers.
  const asked = waiting.kind === "question";
  useEffect(() => {
    if (!asked || !waiting.text) return;
    const element = quoteRef.current;
    if (!element) return;
    const measure = () => {
      if (!expanded) setQuoteOverflows(element.scrollHeight > element.clientHeight + 2);
    };
    const frame = window.requestAnimationFrame(measure);
    if (typeof ResizeObserver === "undefined") {
      return () => window.cancelAnimationFrame(frame);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [asked, waiting.text, expanded]);
  // An approval holds the team's next step for the person: approving is one
  // pick, and anything written asks for changes instead (ADR-023).
  const approval = waiting.kind === "approval";
  // The person may judge the work finished whatever the agent left unsaid;
  // beside an agent's own answers it would read as one of them, so a
  // question keeps only those.
  const resumed = t("awaiting.sent_resume", { agent: agentName });
  const markDone: Choice | null = !asked && ref && onMarkDone
    ? {
      label: t("awaiting.choice_mark_done", { ref }),
      reply: "mark_done",
      act: onMarkDone,
      effect: t("awaiting.effect_close", { ref }),
      sent: t("awaiting.sent_done", { ref }),
    }
    : null;
  // Agent-written next steps take precedence in ThreadsView. Only offer
  // these fallbacks when the run supplied no actionable suggestions.
  const choices: Choice[] = more && markDone ? [markDone] : approval
    ? [{
      label: t("awaiting.choice_approve"),
      reply: t("awaiting.choice_approve_reply"),
      approve: true,
      sent: nextAgentName ? t("awaiting.sent_resume", { agent: nextAgentName }) : t("awaiting.sent_approval"),
    }]
    : !asked
    ? [
      waiting.kind === "budget"
        ? { label: t("awaiting.continue_work"), reply: t("awaiting.continue_reply"), sent: resumed }
        : waiting.unreported
        ? { label: t("awaiting.report"), reply: t("awaiting.report_reply"), sent: resumed }
        : { label: t("awaiting.retry"), reply: t("awaiting.retry_reply"), sent: resumed },
      { label: t("awaiting.status"), reply: t("awaiting.status_reply"), discuss: true, sent: t("awaiting.status_sent") },
    ]
    : !waiting.options.length
    ? [{ label: t("awaiting.suggest"), reply: t("awaiting.suggest_reply"), sent: resumed }]
    : waiting.options.map((option, index) => ({
      label: option,
      reply: option,
      effect: waiting.optionEffects?.[index] || undefined,
      sent: resumed,
    }));
  const choose = async (index: number) => {
    const choice = choices[index];
    if (!choice || chosen !== null || sent) return;
    if (editing && onPrefill) {
      onPrefill(choice.reply);
      setEditing(false);
      return;
    }
    setChosen(index);
    try {
      const done = choice.act
        ? await choice.act()
        : await onChoose(
          choice.reply,
          choice.approve ? { approve: true } : choice.discuss ? { intent: "discuss" } : undefined,
        );
      if (done) setSent(choice.sent);
      else setChosen(null);
    } catch {
      setChosen(null);
    }
  };
  // The number on each answer is its key. Read through a ref so the listener
  // is installed once yet always picks from this render's answers.
  const chooseRef = useRef(choose);
  useEffect(() => { chooseRef.current = choose; });
  const choiceCount = more || sent || approval ? 0 : choices.length;
  useEffect(() => {
    if (!choiceCount) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest(TYPING_TARGET)) return;
      // An irreversible reply must not fire from a key meant for something
      // else: with focus on any other control (a row, a link, a button) the
      // number belongs to that control's surface, not to this prompt.
      const focused = document.activeElement;
      if (focused && focused !== document.body && !sectionRef.current?.contains(focused)) return;
      const index = Number(event.key) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= choiceCount) return;
      event.preventDefault();
      void chooseRef.current(index);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [choiceCount]);
  const offered = asked && waiting.options.length > 0;
  const hint = asked && !offered ? (ref ? t("awaiting.hint_task", { ref }) : t("awaiting.hint_thread")) : null;
  // An agent that never filed its report usually said why in its last
  // message — a question, a blocker. Quoting the gate instead would put
  // bookkeeping in front of what the agent actually asked.
  const unreported = waiting.unreported === true;
  const title = unreported
    ? t("awaiting.unreported_title", { agent: agentName })
    : t(TITLE_KEYS[waiting.kind], { agent: agentName });
  return (
    <section ref={sectionRef} className="composer-slip awaiting-input" data-kind={waiting.kind} aria-labelledby={headingId}>
      <p role="status" className="sr-only">{announced ? title : ""}</p>
      {supersededNotice ? (
        <div className="awaiting-input-superseded" role="status">
          <span>{t("awaiting.superseded_inline")}</span>
          {onDismissSuperseded ? (
            <button
              type="button"
              className="awaiting-input-superseded-dismiss"
              aria-label={t("awaiting.dismiss_notice")}
              onClick={onDismissSuperseded}
            >
              <ActionRemove size={ICON.sm} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="composer-slip-head inline-cluster min-w-0">
        <h2 id={headingId} className="composer-slip-title">{title}</h2>
        {task && taskHref ? (
          <a
            className="composer-slip-meta"
            href={taskHref}
            translate="no"
            aria-label={t("awaiting.open_task", { ref })}
            onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              void navigateToAppPath(taskHref);
            }}
          >{ref}</a>
        ) : null}
      </div>
      {approval ? (
        <p className="awaiting-input-quote" data-empty="true">
          {nextAgentName
            ? t("awaiting.approval_text", { agent: agentName, next: nextAgentName })
            : t("awaiting.approval_text_unnamed", { agent: agentName })}
        </p>
      ) : unreported ? (
        <p className="awaiting-input-quote" data-empty="true">{t("awaiting.unreported_text", { agent: agentName })}</p>
      ) : waiting.text ? (
        <div className="awaiting-input-quote-wrap">
          <blockquote
            ref={quoteRef}
            className="awaiting-input-quote"
            data-expanded={expanded || undefined}
          >{waiting.text}</blockquote>
          {asked && (quoteOverflows || expanded) ? (
            <button
              type="button"
              className="awaiting-input-quote-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
            >
              {t(expanded ? "awaiting.collapse_question" : "awaiting.expand_question")}
            </button>
          ) : null}
        </div>
      ) : (
        <p className="awaiting-input-quote" data-empty="true">{t("awaiting.no_question", { agent: agentName })}</p>
      )}
      {waiting.notes.length ? <AwaitingInputNotes notes={waiting.notes} collapsed /> : null}
      {sent ? (
        <p className="awaiting-input-sent" role="status">
          <ActionSend size={ICON.sm} aria-hidden="true" />
          <span>{sent}</span>
        </p>
      ) : (
        <div className="answer-actions">
          <ul className="awaiting-input-choices" data-layout={choiceLayout(choices)} aria-label={t("awaiting.choices")}>
            {choices.map((choice, index) => (
              <li key={choice.reply}>
                <button
                  type="button"
                  className="awaiting-input-choice"
                  data-chosen={chosen === index || undefined}
                  disabled={chosen !== null}
                  aria-busy={chosen === index || undefined}
                  aria-label={editing ? t("awaiting.prefill_option", { option: choice.label }) : undefined}
                  aria-keyshortcuts={choiceCount ? String(index + 1) : undefined}
                  aria-describedby={choice.effect ? `${headingId}-effect-${index}` : undefined}
                  onClick={() => void choose(index)}
                >
                  {choiceCount ? <kbd className="awaiting-input-choice-key" aria-hidden="true">{index + 1}</kbd> : null}
                  <span className="awaiting-input-choice-label">{choice.label}</span>
                  {choice.effect ? <span id={`${headingId}-effect-${index}`} className="awaiting-input-choice-effect meta-text" aria-hidden="true">{choice.effect}</span> : null}
                  {editing ? <ActionEdit size={ICON.sm} aria-hidden="true" /> :
                    <ActionSend className="awaiting-input-choice-send" size={ICON.sm} aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
          {offered && onPrefill ? (
            <Button type="button" variant="ghost" size="dense" disabled={chosen !== null}
              aria-pressed={editing} onClick={() => setEditing(!editing)}>
              {t(editing ? "dialog.cancel" : "awaiting.edit")}
            </Button>
          ) : approval && !more ? (
            <RequestChanges label={t("awaiting.request_changes")} busy={chosen !== null} onReply={onReply} onPrefill={onPrefill} />
          ) : !more ? (
            <Button type="button" variant="ghost" size="dense" disabled={chosen !== null} onClick={onReply}>
              {t(offered ? "awaiting.write_own" : "awaiting.reply")}
            </Button>
          ) : null}
          {markDone ? (
            <Button type="button" variant="ghost" size="dense" disabled={chosen !== null}
              aria-expanded={more} onClick={() => setMore(!more)}>
              {t(more ? "dialog.cancel" : "awaiting.more")}
            </Button>
          ) : null}
          {hint ? <span className="sr-only">{hint}</span> : null}
        </div>
      )}
    </section>
  );
}

/**
 * What else stopped the round. The question is what to answer; these are the
 * acceptance gates it stood in front of, so the person answering is not
 * surprised when the next round stops on them.
 */
export function AwaitingInputNotes({ notes, collapsed = false }: {
  notes: readonly string[];
  /** Folded behind a one-line summary, where the question must stay the loud thing. */
  collapsed?: boolean;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const list = <ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul>;
  if (collapsed) {
    return (
      <details className="awaiting-input-notes">
        <summary className="awaiting-input-notes-title">{t("awaiting.notes_summary", { count: notes.length })}</summary>
        {list}
      </details>
    );
  }
  return (
    <div className="awaiting-input-notes" role="group" aria-labelledby={headingId}>
      <p id={headingId} className="awaiting-input-notes-title">{t("awaiting.notes_title")}</p>
      {list}
    </div>
  );
}

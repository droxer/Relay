import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { PermissionAnswers, PermissionQuestionItem, PermissionRequest } from "relay-core";
import { choiceLayout } from "./AnswerChoices";
import { ActionApprove, ActionSend, ICON } from "../icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  answersComplete, isQuestionPrompt, mayAllowAlways, permissionInputSummary, permissionInputText, permissionNoteReachesAgent,
  type PermissionAnswerInput,
} from "@/lib/permissionRequests";

type Answer = (requestId: string, answer: PermissionAnswerInput) => Promise<void>;
/** Which button is waiting on the backend. */
type Pending = "allow" | "always" | "deny";

/** Mirrors `PERMISSION_NOTE_MAX_CHARS` in backend/relay/core/permission_requests.py. */
const NOTE_MAX_CHARS = 1000;
/** Mirrors `PERMISSION_TEXT_MAX_CHARS` there. */
const ANSWER_MAX_CHARS = 500;
/** Something being written: a prompt must not pull focus out of it. */
const TYPING_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]';
/** Long enough after mount that the live region is in the accessibility tree
 *  before its words arrive; filled at insertion it is not reliably read. */
const ANNOUNCE_DELAY_MS = 150;

/**
 * What a live run is paused on, docked on the composer like every other wait
 * on a person. Prompts are answered oldest first, one at a time: the slip
 * shows the oldest and counts the rest, and the next takes its place once the
 * thread's stream closes it. A prompt is either an approval (Allow once /
 * Always allow / Deny) or the agent's question, whose offered answers are one
 * click each. Always allow answers this prompt and every later one from the
 * same agent for the same tool in this thread.
 */
export function PermissionPrompts({ requests, agentLabel, onAnswer }: {
  requests: PermissionRequest[];
  /** The asking run's agent, named the way the transcript names it. */
  agentLabel: (request: PermissionRequest) => string;
  onAnswer: Answer;
}) {
  const [request] = requests;
  if (!request) return null;
  return (
    <PermissionPrompt
      key={request.id}
      request={request}
      agent={agentLabel(request)}
      waiting={requests.length}
      onAnswer={onAnswer}
    />
  );
}

/** The slip sits inside the composer's form: Enter in one of its fields must
 *  not submit the reply box underneath. */
function keepEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
}

function PermissionPrompt({ request, agent, waiting, onAnswer }: {
  request: PermissionRequest;
  agent: string;
  /** Open prompts in the thread, this one included. */
  waiting: number;
  onAnswer: Answer;
}) {
  const { t } = useTranslation();
  const slipRef = useRef<HTMLElement>(null);
  const firstControlRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [toolMode, setToolMode] = useState<"main" | "more" | "always" | "note">("main");
  const [index, setIndex] = useState(0);
  const [writing, setWriting] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [answers, setAnswers] = useState<PermissionAnswers>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Pending | null>(null);
  const questions = request.questions ?? [];
  const current = questions[index];
  const question = isQuestionPrompt(request);
  const last = index === questions.length - 1;
  const custom = question && (!current.options.length || writing.includes(current.id));
  const instant = questions.length === 1 && !current.multiSelect && !custom;
  // A paused run is easy to miss, so the prompt announces itself and takes
  // focus — but only when nothing is being written: a prompt landing
  // mid-sentence must not take the caret.
  const [announced, setAnnounced] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounced(true), ANNOUNCE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    // Optional chaining on the method: jsdom has no scrollIntoView.
    slipRef.current?.scrollIntoView?.({ block: "nearest" });
    const focused = document.activeElement;
    const typing = focused instanceof Element && focused !== document.body && focused.closest(TYPING_TARGET);
    if (!typing) {
      const target = firstControlRef.current ?? slipRef.current?.querySelector<HTMLInputElement>("input");
      target?.focus();
    }
  }, [index]);

  const answer = async (choice: Pending, picked?: PermissionAnswers) => {
    if (pending) return;
    setPending(choice);
    const decision = choice === "deny" ? "deny" : "allow";
    try {
      await onAnswer(request.id, {
        decision,
        note: choice === "deny" && toolMode === "note" ? note.trim() || undefined : undefined,
        answers: decision === "allow" && question ? picked ?? answers : undefined,
        always: choice === "always" || undefined,
      });
    } finally {
      setPending(null);
    }
  };

  const busy = pending !== null;
  const pendingLabel = t("decision.pending");
  const title = question
    ? t("permission.question_title", { agent })
    : t("permission.title", { agent, tool: request.toolName });
  const complete = withOther(answers, other);
  const canAdvance = question && answersComplete({ questions: [current] }, complete);
  const grantHint = t("permission.allow_always_hint", { agent, tool: request.toolName });
  return (
    <section ref={slipRef} className="composer-slip permission-prompt" aria-labelledby={`${id}-title`} data-question={question || undefined}>
      <p role="status" className="sr-only">{announced ? title : ""}</p>
      <div className="composer-slip-head inline-cluster min-w-0">
        <h2 id={`${id}-title`} className="composer-slip-title">{title}</h2>
        <span className="composer-slip-meta">
          {questions.length > 1 ? t("permission.progress", { index: index + 1, total: questions.length })
            : waiting > 1 ? t("permission.position", { count: waiting }) : t("permission.paused")}
        </span>
      </div>
      {question ? (
        <PermissionQuestion
          key={current.id}
          question={current}
          picked={answers[current.id] ?? []}
          other={other[current.id] ?? ""}
          custom={custom}
          instant={instant}
          busy={busy}
          firstControlRef={firstControlRef}
          onPick={picks => {
            const next = { ...answers, [current.id]: picks };
            if (!current.multiSelect) {
              setOther({ ...other, [current.id]: "" });
            }
            setAnswers(next);
            if (instant) void answer("allow", next);
          }}
          onWrite={() => {
            setWriting([...writing, current.id]);
            if (!current.multiSelect) setAnswers({ ...answers, [current.id]: [] });
          }}
          onOther={text => {
            if (text.trim() && !current.multiSelect) setAnswers({ ...answers, [current.id]: [] });
            setOther({ ...other, [current.id]: text });
          }}
        />
      ) : <PermissionInput input={request.input} />}
      <div className="composer-slip-foot">
        {toolMode === "note" ? (
          <Input
            className="permission-prompt-note"
            name="permission-note"
            autoComplete="off"
            autoFocus
            maxLength={NOTE_MAX_CHARS}
            aria-label={t("permission.note_label")}
            placeholder={t("permission.note_placeholder", { agent })}
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={keepEnter}
          />
        ) : null}
        {toolMode === "always" ? <p className="composer-slip-hint">{grantHint}</p> : null}
        <div className="composer-slip-actions">
          {question ? (
            <>
              <Button variant="ghost" size="dense" type="button" disabled={busy} loading={pending === "deny"} loadingLabel={pendingLabel} onClick={() => void answer("deny")}>
                {t(questions.length > 1 ? "permission.skip_all" : "permission.skip")}
              </Button>
              {index > 0 ? (
                <Button variant="ghost" size="dense" type="button" disabled={busy} onClick={() => setIndex(index - 1)}>
                  {t("permission.back")}
                </Button>
              ) : null}
              {!instant ? (
                <Button type="button" size="dense" disabled={busy || !(last ? answersComplete(request, complete) : canAdvance)}
                  loading={pending === "allow"} loadingLabel={pendingLabel}
                  onClick={() => last ? void answer("allow", complete) : setIndex(index + 1)}>
                  {t(last ? "permission.answer" : "permission.next")}
                </Button>
              ) : null}
            </>
          ) : toolMode === "main" ? (
            <>
              <Button size="dense" type="button" ref={firstControlRef} disabled={busy} loading={pending === "allow"} loadingLabel={pendingLabel} onClick={() => void answer("allow")}>
                <ActionApprove size={ICON.sm} /> {t("permission.allow")}
              </Button>
              <Button variant="secondary" size="dense" type="button" disabled={busy} loading={pending === "deny"} loadingLabel={pendingLabel} onClick={() => void answer("deny")}>
                {t("permission.deny")}
              </Button>
              {mayAllowAlways(request) || permissionNoteReachesAgent(request) ? (
                <Button variant="ghost" size="dense" type="button" disabled={busy} onClick={() => setToolMode("more")}>
                  {t("awaiting.more")}
                </Button>
              ) : null}
            </>
          ) : (
            <>
              {toolMode === "more" && mayAllowAlways(request) ? (
                <Button variant="secondary" size="dense" type="button" onClick={() => setToolMode("always")}>
                  {t("permission.allow_always")}
                </Button>
              ) : null}
              {toolMode === "more" && permissionNoteReachesAgent(request) ? (
                <Button variant="secondary" size="dense" type="button" onClick={() => setToolMode("note")}>
                  {t("permission.deny_note")}
                </Button>
              ) : null}
              <Button variant="ghost" size="dense" type="button" disabled={busy} onClick={() => setToolMode("main")}>{t("dialog.cancel")}</Button>
              {toolMode === "always" || toolMode === "note" ? (
                <Button type="button" size="dense" disabled={busy} loading={busy} loadingLabel={pendingLabel}
                  onClick={() => void answer(toolMode === "always" ? "always" : "deny")}>
                  {t(toolMode === "always" ? "permission.confirm_always" : "permission.deny")}
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * What the tool would act on — the command, the file, the URL — set as the
 * thing at stake. The raw input stays one click away for anything the
 * summary leaves out.
 */
function PermissionInput({ input }: { input: string }) {
  const { t } = useTranslation();
  const summary = permissionInputSummary(input);
  if (!summary) return null;
  const full = permissionInputText(input);
  return (
    <div className="permission-prompt-target grid gap-(--sp-1) min-w-0">
      <pre className="permission-prompt-input" aria-label={t("permission.input_label")}>{summary}</pre>
      {full.trim() !== summary.trim() ? (
        <details className="permission-prompt-full">
          <summary>{t("permission.full_input")}</summary>
          <pre className="permission-prompt-input">{full}</pre>
        </details>
      ) : null}
    </div>
  );
}

/** The picks plus whatever the person wrote in an "other" box. */
function withOther(answers: PermissionAnswers, other: Record<string, string>): PermissionAnswers {
  const merged: PermissionAnswers = { ...answers };
  for (const [questionId, text] of Object.entries(other)) {
    const written = text.trim();
    if (written) merged[questionId] = [...(merged[questionId] ?? []), written];
  }
  return merged;
}

/** Only the visible question owns shortcuts. Answers stay with the request
 * until the last question is submitted, including when going back to edit. */
function PermissionQuestion({ question, picked, other, custom, instant, busy, firstControlRef, onPick, onWrite, onOther }: {
  question: PermissionQuestionItem;
  picked: string[];
  other: string;
  custom: boolean;
  instant: boolean;
  busy: boolean;
  firstControlRef: React.RefObject<HTMLButtonElement | null>;
  onPick: (answers: string[]) => void;
  onWrite: () => void;
  onOther: (text: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const pick = useCallback((label: string) => {
    if (question.multiSelect) onPick(picked.includes(label) ? picked.filter(item => item !== label) : [...picked, label]);
    else onPick([label]);
  }, [onPick, picked, question.multiSelect]);

  useEffect(() => {
    if (!question.options.length || busy) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest(TYPING_TARGET)) return;
      const focused = document.activeElement;
      if (focused && focused !== document.body && !group.current?.contains(focused)) return;
      const index = Number(event.key) - 1;
      if (Number.isInteger(index) && index >= 0 && index < 9 && index < question.options.length) {
        event.preventDefault();
        pick(question.options[index].label);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, pick, question.options]);

  return (
    <div ref={group} className="permission-question" role="group" aria-labelledby={id}>
      <p id={id} className="awaiting-input-quote" aria-live="polite">{question.text}</p>
      <div className="answer-actions">
        {question.options.length ? (
          <ul
            className="awaiting-input-choices"
            data-layout={choiceLayout(question.options)}
            role={question.multiSelect ? undefined : "radiogroup"}
            aria-label={t("permission.options_label")}
          >
            {question.options.map((option, index) => (
              <li key={option.label} role={question.multiSelect ? undefined : "none"}>
                <button
                  type="button"
                  className="awaiting-input-choice"
                  ref={index === 0 ? firstControlRef : undefined}
                  role={question.multiSelect ? "checkbox" : "radio"}
                  aria-checked={picked.includes(option.label)}
                  data-chosen={picked.includes(option.label) || undefined}
                  data-shortcut={index < 9 || undefined}
                  disabled={busy}
                  onClick={() => pick(option.label)}
                  onKeyDown={!question.multiSelect ? (event) => {
                    if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(event.key)) return;
                    event.preventDefault();
                    const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
                    const nextIndex = (index + delta + question.options.length) % question.options.length;
                    const buttons = group.current?.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
                    buttons?.[nextIndex]?.focus();
                    if (!instant) pick(question.options[nextIndex].label);
                  } : undefined}
                >
                  {index < 9 ? <kbd className="awaiting-input-choice-key" aria-hidden="true">{index + 1}</kbd> : null}
                  <span className="awaiting-input-choice-label">
                    {question.multiSelect || picked.includes(option.label) ? (
                      <span aria-hidden="true">{picked.includes(option.label) ? "✓ " : "□ "}</span>
                    ) : null}
                    {option.label}
                  </span>
                  {option.description ? <span className="awaiting-input-choice-effect meta-text">{option.description}</span> : null}
                  {instant ? <ActionSend className="awaiting-input-choice-send" size={ICON.sm} aria-hidden="true" /> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {custom ? (
          <Input
            className="permission-question-other"
            name="permission-answer"
            autoComplete="off"
            autoFocus={Boolean(question.options.length)}
            maxLength={ANSWER_MAX_CHARS}
            aria-label={t(question.options.length ? "permission.other_label" : "permission.answer_label")}
            placeholder={t("permission.other_placeholder")}
            value={other}
            disabled={busy}
            onChange={event => onOther(event.target.value)}
            onKeyDown={keepEnter}
          />
        ) : (
          <Button type="button" size="dense" variant="ghost" disabled={busy} onClick={onWrite}>{t("awaiting.write_own")}</Button>
        )}
      </div>
    </div>
  );
}

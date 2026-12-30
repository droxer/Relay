"use client";

import "../styles/next-steps.css";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { taskRef } from "../lib/taskRef";
import type { StepFollowUpTone } from "../lib/stepFollowUp";
import type { RelayTaskListItem } from "../types";
import { ActionAdoptStep, ActionSend, ActionFollowUp, StatusOk, ICON } from "./icons";

/** Turning a suggestion into a task, when the thread's scope allows it. */
export type NextStepAdoption = {
  /** Where an adopted task lands: the project's name, or null for no project. */
  projectName: string | null;
  /** The live task this suggestion already became in that scope. */
  adoptedTask: (step: string) => RelayTaskListItem | undefined;
  /** Create the task; rejects when it was not created. */
  onAdopt: (step: string) => Promise<RelayTaskListItem>;
  onOpenTask: (task: RelayTaskListItem) => void;
};

/**
 * Follow-up suggestions and status recorded under a finished step.
 *
 * Clicking a current suggestion sends it through the composer immediately.
 * Historical or gated suggestions render read-only with no execute or
 * adopt controls. Beside each current suggestion, Adopt keeps it as a task
 * after confirming where it will land.
 */
export function NextSteps({
  steps,
  onSelect,
  adoption,
  readOnly = false,
  title,
  statusNote,
  statusTone = "neutral",
  embedded = false,
}: {
  steps: readonly string[];
  /** Send this suggestion through the composer, preserving any existing draft. */
  onSelect?: (text: string) => void | Promise<boolean>;
  adoption?: NextStepAdoption;
  /** Historical or fenced suggestions remain visible for review without actions. */
  readOnly?: boolean;
  title?: string;
  /** Real follow-up status or guidance for the step. */
  statusNote?: string | null;
  statusTone?: StepFollowUpTone;
  /** True when nested inside a step turn or workflow attempt instead of the transcript tail. */
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const [selectedStep, setSelectedStep] = useState<string | null>(null);
  const [confirmingStep, setConfirmingStep] = useState<string | null>(null);
  const interactive = !readOnly && Boolean(onSelect);
  const activeAdoption = interactive ? adoption : undefined;
  const hasSteps = steps.length > 0;
  const activeSelected = interactive && selectedStep && steps.includes(selectedStep) ? selectedStep : null;
  const activeConfirming = activeAdoption && confirmingStep && steps.includes(confirmingStep) ? confirmingStep : null;

  if (!hasSteps && !statusNote) return null;

  if (!hasSteps && statusNote) {
    return (
      <div
        className="step-followup-status-only"
        data-embedded={embedded || undefined}
        data-tone={statusTone}
        data-testid="step-followup-status"
      >
        <p className="step-followup-status" data-tone={statusTone}>{statusNote}</p>
      </div>
    );
  }

  const destination = activeAdoption?.projectName ?? t("next_steps.no_project");
  const headingText = title ?? (interactive ? t("next_steps.title") : t("next_steps.history_title"));

  const handleSelect = async (step: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSelectedStep(step);
    try {
      await onSelect?.(step);
    } catch {
      // The composer owns delivery errors and retry handling.
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button.next-steps-item");
    if (!buttons || buttons.length < 2) return;
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = buttons[(index + delta + buttons.length) % buttons.length];
    next?.focus();
  };

  return (
    <section
      className="next-steps"
      data-embedded={embedded || undefined}
      data-readonly={!interactive || undefined}
      aria-labelledby={headingId}
      aria-busy={sending || undefined}
    >
      <header className="next-steps-header">
        <div className="next-steps-head">
          <h2 id={headingId} aria-label={headingText} className={interactive ? "next-steps-title sub-label m-0" : "next-steps-title micro-label m-0"}>
            {interactive && !title ? (
              <>
                <span className="next-steps-wide">{headingText}</span>
                <span className="next-steps-compact">{t("next_steps.short_title")}</span>
              </>
            ) : headingText}
          </h2>
          {!interactive ? <span className="next-steps-readonly-badge">{t("next_steps.readonly_badge")}</span> : null}
        </div>
        {statusNote ? (
          <p className="step-followup-status" data-tone={statusTone} data-testid="step-followup-status">{statusNote}</p>
        ) : null}
      </header>
      <ul ref={listRef} className="next-steps-list">
        {steps.map((step, index) => (
          <NextStepRow
            key={step}
            step={step}
            index={index}
            interactive={interactive}
            sending={sending}
            selected={activeSelected === step}
            confirming={activeConfirming === step}
            destination={destination}
            adoption={activeAdoption}
            onSelect={handleSelect}
            onKeyDown={handleItemKeyDown}
            onConfirmOpen={() => setConfirmingStep(step)}
            onConfirmClose={() => setConfirmingStep((current) => (current === step ? null : current))}
            onAdopted={(task) => {
              setConfirmingStep((current) => (current === step ? null : current));
              setAnnouncement(t("next_steps.adopted_announce", { ref: taskRef(task), destination }));
            }}
          />
        ))}
      </ul>
      {interactive ? <p className="sr-only" role="status" aria-live="polite">{announcement}</p> : null}
    </section>
  );
}

type AdoptState = "idle" | "confirming" | "creating" | "failed";

function NextStepRow({
  step,
  index,
  interactive,
  sending,
  selected,
  confirming,
  destination,
  adoption,
  onSelect,
  onKeyDown,
  onConfirmOpen,
  onConfirmClose,
  onAdopted,
}: {
  step: string;
  index: number;
  interactive: boolean;
  sending: boolean;
  selected: boolean;
  confirming: boolean;
  destination: string;
  adoption?: NextStepAdoption;
  onSelect: (step: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void;
  onConfirmOpen: () => void;
  onConfirmClose: () => void;
  onAdopted: (task: RelayTaskListItem) => void;
}) {
  const { t } = useTranslation();
  const confirmId = useId();
  const [adoptState, setAdoptState] = useState<AdoptState>("idle");
  const [created, setCreated] = useState<RelayTaskListItem | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const adoptRef = useRef<HTMLButtonElement>(null);

  const task = adoption ? (created ?? adoption.adoptedTask(step)) : undefined;
  const effectiveState: AdoptState = !confirming && adoptState !== "creating" ? "idle" : adoptState;
  const open = effectiveState !== "idle";

  useEffect(() => {
    if (effectiveState === "confirming") confirmRef.current?.focus();
  }, [effectiveState]);

  const startConfirm = () => {
    setAdoptState("confirming");
    onConfirmOpen();
  };

  const cancel = () => {
    setAdoptState("idle");
    onConfirmClose();
    adoptRef.current?.focus();
  };

  const create = async () => {
    if (!adoption) return;
    setAdoptState("creating");
    try {
      const next = await adoption.onAdopt(step);
      setCreated(next);
      setAdoptState("idle");
      onAdopted(next);
    } catch {
      setAdoptState("failed");
    }
  };

  return (
    <li
      className="next-steps-row"
      data-selected={selected || undefined}
      data-confirming={open || undefined}
      data-adopted={Boolean(task && !open) || undefined}
    >
      <div className="next-steps-line">
        {interactive ? (
          <button
            type="button"
            className="next-steps-item"
            data-selected={selected || undefined}
            disabled={sending}
            onClick={() => onSelect(step)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <ActionFollowUp className="next-steps-mark" size={ICON.sm} aria-hidden="true" />
            <span className="next-steps-label">{step}</span>
            <ActionSend className="next-steps-cue" size={ICON.sm} aria-hidden="true" />
          </button>
        ) : (
          <div className="next-steps-item next-steps-item-readonly">
            <ActionFollowUp className="next-steps-mark" size={ICON.sm} aria-hidden="true" />
            <span className="next-steps-label">{step}</span>
          </div>
        )}
        {adoption ? (
          <div className="next-steps-aside">
            {task && !open ? (
              <button
                type="button"
                className="next-steps-adopted"
                onClick={() => adoption.onOpenTask(task)}
                aria-label={t("next_steps.open_task", { ref: taskRef(task) })}
              >
                <StatusOk size={ICON.sm} aria-hidden="true" />
                <span className="next-steps-wide">{t("next_steps.adopted", { ref: taskRef(task) })}</span>
                <span className="next-steps-compact">{taskRef(task)}</span>
              </button>
            ) : (
              <button
                ref={adoptRef}
                type="button"
                className="next-steps-adopt"
                title={t("next_steps.adopt")}
                aria-expanded={open}
                aria-controls={open ? confirmId : undefined}
                aria-label={t("next_steps.adopt_label", { step })}
                disabled={open || sending}
                onClick={startConfirm}
              >
                <ActionAdoptStep size={ICON.sm} aria-hidden="true" />
                <span className="next-steps-wide">{t("next_steps.adopt")}</span>
              </button>
            )}
          </div>
        ) : null}
      </div>
      {open ? (
        <div
          id={confirmId}
          className="next-steps-confirm"
          role="group"
          aria-label={t("next_steps.confirm_label")}
          onKeyDown={(event) => {
            if (event.key === "Escape" && effectiveState !== "creating") {
              event.stopPropagation();
              cancel();
            }
          }}
        >
          <p className="next-steps-confirm-text" data-error={effectiveState === "failed" || undefined}>
            {effectiveState === "failed"
              ? t("next_steps.adopt_failed")
              : t("next_steps.confirm", { destination })}
          </p>
          <div className="next-steps-confirm-actions">
            <Button
              ref={confirmRef}
              type="button"
              size="dense"
              loading={effectiveState === "creating"}
              loadingLabel={t("next_steps.creating")}
              onClick={() => void create()}
            >
              {effectiveState === "failed" ? t("next_steps.retry") : t("next_steps.create")}
            </Button>
            <Button type="button" size="dense" variant="ghost" disabled={effectiveState === "creating"} onClick={cancel}>
              {t("next_steps.cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

"use client";

import "../styles/next-steps.css";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { taskRef } from "../lib/taskRef";
import type { StepFollowUpTone } from "../lib/stepFollowUp";
import type { RelayTaskListItem } from "../types";
import { ActionAdoptStep, ActionFollowUp, StatusOk, ICON } from "./icons";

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
 * Current suggestions prefill the composer so the person can review, edit, and
 * explicitly send them — clicking a suggestion never dispatches a network
 * request. Historical or gated suggestions render read-only with no execute or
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
  /** Fill the composer with this suggestion for confirmation; never sends. */
  onSelect?: (text: string) => void;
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
  const [announcement, setAnnouncement] = useState("");
  const interactive = !readOnly && Boolean(onSelect);
  const activeAdoption = interactive ? adoption : undefined;
  const hasSteps = steps.length > 0;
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

  return (
    <section
      className="next-steps"
      data-embedded={embedded || undefined}
      data-readonly={!interactive || undefined}
      aria-labelledby={headingId}
    >
      <div className="next-steps-head">
        <h2 id={headingId} className="next-steps-title">{headingText}</h2>
        {!interactive ? <span className="next-steps-readonly-badge">{t("next_steps.readonly_badge")}</span> : null}
      </div>
      {statusNote ? (
        <p className="step-followup-status" data-tone={statusTone} data-testid="step-followup-status">{statusNote}</p>
      ) : null}
      {interactive ? (
        <p className="next-steps-hint">
          {activeAdoption ? t("next_steps.hint", { destination }) : t("next_steps.hint_prefill")}
        </p>
      ) : null}
      <ul className="next-steps-list">
        {steps.map((step) => (
          <li key={step} className="next-steps-row">
            <div className="next-steps-line">
              {interactive ? (
                <button
                  type="button"
                  className="next-steps-item"
                  onClick={() => onSelect?.(step)}
                >
                  <ActionFollowUp className="next-steps-mark" size={ICON.sm} aria-hidden="true" />
                  <span className="next-steps-label">{step}</span>
                </button>
              ) : (
                <div className="next-steps-item next-steps-item-readonly">
                  <ActionFollowUp className="next-steps-mark" size={ICON.sm} aria-hidden="true" />
                  <span className="next-steps-label">{step}</span>
                </div>
              )}
              {activeAdoption ? (
                <AdoptStep
                  step={step}
                  destination={destination}
                  adoption={activeAdoption}
                  disabled={false}
                  onAdopted={(task) => setAnnouncement(t("next_steps.adopted_announce", { ref: taskRef(task), destination }))}
                />
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {interactive ? <p className="sr-only" role="status" aria-live="polite">{announcement}</p> : null}
    </section>
  );
}

type AdoptState = "idle" | "confirming" | "creating" | "failed";

/** One suggestion's Adopt control: button → confirm → created task link. */
function AdoptStep({ step, destination, adoption, disabled, onAdopted }: {
  step: string;
  destination: string;
  adoption: NextStepAdoption;
  disabled: boolean;
  onAdopted: (task: RelayTaskListItem) => void;
}) {
  const { t } = useTranslation();
  const confirmId = useId();
  const [state, setState] = useState<AdoptState>("idle");
  const [created, setCreated] = useState<RelayTaskListItem | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const adoptRef = useRef<HTMLButtonElement>(null);
  const task = created ?? adoption.adoptedTask(step);
  const open = state !== "idle";

  useEffect(() => {
    if (state === "confirming") confirmRef.current?.focus();
  }, [state]);

  if (task && !open) {
    return (
      <button
        type="button"
        className="next-steps-adopted"
        onClick={() => adoption.onOpenTask(task)}
        aria-label={t("next_steps.open_task", { ref: taskRef(task) })}
      >
        <StatusOk size={ICON.sm} aria-hidden="true" />
        <span>{t("next_steps.adopted", { ref: taskRef(task) })}</span>
      </button>
    );
  }

  const cancel = () => {
    setState("idle");
    adoptRef.current?.focus();
  };
  const create = async () => {
    setState("creating");
    try {
      const next = await adoption.onAdopt(step);
      setCreated(next);
      setState("idle");
      onAdopted(next);
    } catch {
      setState("failed");
    }
  };

  return (
    <>
      <button
        ref={adoptRef}
        type="button"
        className="next-steps-adopt"
        aria-expanded={open}
        aria-controls={open ? confirmId : undefined}
        aria-label={t("next_steps.adopt_label", { step })}
        disabled={disabled || open}
        onClick={() => setState("confirming")}
      >
        <ActionAdoptStep size={ICON.sm} aria-hidden="true" />
        <span>{t("next_steps.adopt")}</span>
      </button>
      {open ? (
        <div
          id={confirmId}
          className="next-steps-confirm"
          role="group"
          aria-label={t("next_steps.confirm_label")}
          onKeyDown={(event) => {
            if (event.key === "Escape" && state !== "creating") {
              event.stopPropagation();
              cancel();
            }
          }}
        >
          <p className="next-steps-confirm-text" data-error={state === "failed" || undefined}>
            {state === "failed"
              ? t("next_steps.adopt_failed")
              : t("next_steps.confirm", { destination })}
          </p>
          <div className="next-steps-confirm-actions">
            <Button
              ref={confirmRef}
              type="button"
              size="dense"
              loading={state === "creating"}
              loadingLabel={t("next_steps.creating")}
              onClick={() => void create()}
            >
              {state === "failed" ? t("next_steps.retry") : t("next_steps.create")}
            </Button>
            <Button type="button" size="dense" variant="ghost" disabled={state === "creating"} onClick={cancel}>
              {t("next_steps.cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

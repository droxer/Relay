"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";

const AUDIENCES = ["office", "developer"] as const;
const STAGES = ["project", "connections", "workflow", "automation", "mcp", "channel"] as const;
const QUESTIONS = ["who", "why", "chat", "setup", "away", "control", "connections"] as const;

type GateDecision = "waiting" | "approved" | "rework";
type PermMode = "ask" | "auto";

/**
 * Interactive workflow walkthrough with a calm Baton Gate Console:
 * starts on everyday work ("office"), lets readers switch to software
 * delivery, toggle Ask first / Auto-allow, and test Approve / Request changes.
 */
export function LandingStories() {
  const { t } = useTranslation();
  const [audience, setAudience] = useState<typeof AUDIENCES[number]>("office");
  const [permMode, setPermMode] = useState<PermMode>("ask");
  const [decision, setDecision] = useState<GateDecision>("waiting");

  const finalState = decision === "approved"
    ? t("landing.demo_approved")
    : decision === "rework"
      ? t("landing.demo_changes_requested")
      : t("landing.workflow_step_qa_status");

  const switchAudience = (next: typeof AUDIENCES[number]) => {
    setAudience(next);
    setDecision("waiting");
  };

  return (
    <section className="landing-section landing-story-section" id="landing-story" tabIndex={-1} aria-labelledby="landing-story-title">
      <div className="landing-container">
        <div className="landing-section-head">
          <h2 className="landing-section-title" id="landing-story-title">{t("landing.story_title")}</h2>
          <p className="landing-section-lede">{t("landing.story_lede")}</p>
        </div>

        <div className="landing-story-picker" role="group" aria-label={t("landing.story_choose")}>
          {AUDIENCES.map((item) => (
            <button
              type="button"
              key={item}
              aria-pressed={item === audience}
              aria-controls="landing-story-content"
              className="landing-story-choice"
              onClick={() => switchAudience(item)}
            >
              {t(`landing.story_${item}_label`)}
            </button>
          ))}
        </div>

        <div className="landing-story-content" id="landing-story-content">
          <div className="landing-story-lead">
            <h3 className="landing-story-title">{t(`landing.story_${audience}_title`)}</h3>
            <p className="landing-story-outcome">{t(`landing.story_${audience}_outcome`)}</p>

            <div className="landing-gate-console" data-ui aria-live="polite">
              <div className="flex flex-wrap items-center justify-between gap-(--sp-3)">
                <span className="landing-gate-label">{t("landing.demo_tool_permissions")}</span>
                <div className="landing-gate-perms" role="group" aria-label={t("landing.demo_tool_permissions")}>
                  <button
                    type="button"
                    className="landing-gate-perm"
                    aria-pressed={permMode === "ask"}
                    onClick={() => setPermMode("ask")}
                  >
                    {t("landing.demo_ask_first")}
                  </button>
                  <button
                    type="button"
                    className="landing-gate-perm"
                    aria-pressed={permMode === "auto"}
                    onClick={() => setPermMode("auto")}
                  >
                    {t("landing.demo_allow_automatically")}
                  </button>
                </div>
              </div>

              <div className="landing-gate-steps">
                <div className="landing-gate-step" data-state="done">
                  <span className="landing-gate-role">{t("landing.workflow_step_architect_role")}</span>
                  <span className="landing-gate-state">{t("landing.workflow_step_architect_status")}</span>
                </div>
                <div className="landing-gate-step" data-state="done">
                  <span className="landing-gate-role">{t("landing.workflow_step_engineer_role")}</span>
                  <span className="landing-gate-state">{t("landing.workflow_step_engineer_status")}</span>
                </div>
                <div className="landing-gate-step" data-state={decision}>
                  <span className="landing-gate-role">{t("landing.workflow_step_qa_role")}</span>
                  <span className="landing-gate-state">{finalState}</span>
                </div>
              </div>

              <p className="landing-gate-note">
                {t(permMode === "ask" ? "landing.demo_permission_ask" : "landing.demo_permission_allow")}
              </p>

              <div className="flex flex-wrap gap-(--sp-2) pt-(--sp-1)">
                <button
                  type="button"
                  className="landing-gate-action landing-gate-action-primary"
                  onClick={() => setDecision("approved")}
                >
                  {decision === "approved" ? t("landing.demo_approved") : t("landing.demo_approve")}
                </button>
                <button
                  type="button"
                  className="landing-gate-action"
                  onClick={() => setDecision("rework")}
                >
                  {decision === "rework" ? t("landing.demo_changes_requested") : t("landing.demo_request_changes")}
                </button>
              </div>
            </div>
          </div>

          <ol className="landing-story-steps">
            {STAGES.map((step, index) => (
              <li key={`${audience}-${step}`}>
                <details name={`landing-story-${audience}`} open={index === 0}>
                  <summary className="landing-disclosure">{t(`landing.story_${audience}_${step}_title`)}</summary>
                  <p>{t(`landing.story_${audience}_${step}_body`)}</p>
                </details>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

/** Calm structured FAQ with generous spacing and crisp disclosure rows. */
export function LandingFaq() {
  const { t } = useTranslation();
  return (
    <section className="landing-section" aria-labelledby="landing-faq-title">
      <div className="landing-container landing-faq-layout">
        <div className="landing-section-head">
          <h2 className="landing-section-title" id="landing-faq-title">{t("landing.faq_title")}</h2>
          <p className="landing-section-lede">{t("landing.faq_lede")}</p>
        </div>
        <div className="landing-faq-list">
          {QUESTIONS.map((question, idx) => (
            <details className="landing-faq-item" key={question} open={idx === 0}>
              <summary className="landing-disclosure">{t(`landing.faq_${question}_question`)}</summary>
              <p>{t(`landing.faq_${question}_answer`)}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

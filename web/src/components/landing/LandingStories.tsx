import { useState } from "react";
import { useTranslation } from "react-i18next";

const AUDIENCES = ["office", "developer"] as const;
const STAGES = ["project", "connections", "workflow", "automation", "mcp", "channel"] as const;
const QUESTIONS = ["who", "why", "chat", "setup", "away", "control", "connections"] as const;

export function LandingStories() {
  const { t } = useTranslation();
  const [audience, setAudience] = useState<typeof AUDIENCES[number]>("office");
  return (
    <section className="landing-section" id="landing-story" tabIndex={-1} aria-labelledby="landing-story-title">
      <div className="landing-container">
        <div className="landing-section-head">
          <h2 className="landing-section-title" id="landing-story-title">{t("landing.story_title")}</h2>
          <p className="landing-section-lede">{t("landing.story_lede")}</p>
        </div>
        <div className="landing-story-picker" role="group" aria-label={t("landing.story_choose")}>
          {AUDIENCES.map((item) => (
            <button type="button" key={item} aria-pressed={item === audience} aria-controls="landing-story-content"
              className="landing-story-choice" onClick={() => setAudience(item)}>{t(`landing.story_${item}_label`)}</button>
          ))}
        </div>
        <div className="landing-story-content" id="landing-story-content">
          <h3 className="landing-story-title">{t(`landing.story_${audience}_title`)}</h3>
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
          <p className="landing-story-outcome">{t(`landing.story_${audience}_outcome`)}</p>
        </div>
      </div>
    </section>
  );
}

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
          {QUESTIONS.map((question) => (
            <details className="landing-faq-item" key={question}>
              <summary className="landing-disclosure">{t(`landing.faq_${question}_question`)}</summary>
              <p>{t(`landing.faq_${question}_answer`)}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

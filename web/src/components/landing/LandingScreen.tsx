"use client";

import { useEffect, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { useWaitlistEnabled } from "../../hooks/useAuthStatus";
import { useResolvedTheme } from "../../hooks/useResolvedTheme";
import type { Theme } from "../../lib/appStorage";
import {
  LANDING_PRINCIPLES,
  LANDING_SHOT_SIZE,
  LANDING_SHOWCASE_SHOT,
  LANDING_SHOWCASE_SIZES,
  LANDING_STEPS,
  LANDING_TOUR,
  LANDING_TOUR_SIZES,
  RELAY_CLONE_COMMAND,
  RELAY_START_COMMAND,
  landingCtas,
  landingShotSrc,
  landingShotSrcSet,
  type LandingCta,
  type LandingShot,
} from "../../lib/landing";
import { RelayMark } from "../RelayMark";
import { ActionCopy, CheckIcon, ICON, ThemeDark, ThemeLight } from "../icons";
import { PublicLink } from "../waitlist/PublicLink";
import { GithubLink, GithubMark } from "./GithubMark";

const HOW_ID = "landing-how";
const WORKFLOWS_ID = "landing-workflows";
const PRODUCT_ID = "landing-product";
const COMPUTERS_ID = "landing-computers";

const CAPABILITY_CARDS = [
  {
    id: "workflow",
    labelKey: "landing.cap_workflow_label",
    titleKey: "landing.cap_workflow_title",
    bodyKey: "landing.cap_workflow_body",
    flowKey: "landing.cap_workflow_flow",
    scenarios: [
      { titleKey: "landing.cap_workflow_s1_title", bodyKey: "landing.cap_workflow_s1_body" },
      { titleKey: "landing.cap_workflow_s2_title", bodyKey: "landing.cap_workflow_s2_body" },
      { titleKey: "landing.cap_workflow_s3_title", bodyKey: "landing.cap_workflow_s3_body" },
    ],
  },
  {
    id: "mcp",
    labelKey: "landing.cap_mcp_label",
    titleKey: "landing.cap_mcp_title",
    bodyKey: "landing.cap_mcp_body",
    flowKey: "landing.cap_mcp_flow",
    scenarios: [
      { titleKey: "landing.cap_mcp_s1_title", bodyKey: "landing.cap_mcp_s1_body" },
      { titleKey: "landing.cap_mcp_s2_title", bodyKey: "landing.cap_mcp_s2_body" },
      { titleKey: "landing.cap_mcp_s3_title", bodyKey: "landing.cap_mcp_s3_body" },
    ],
  },
] as const;

/* In-page jumps scroll by hand rather than through the URL hash: the app
   router reads the hash for its own state, and a landing anchor is not app
   state. Focus follows the scroll so keyboard users land where they jumped. */
function jumpTo(event: MouseEvent<HTMLAnchorElement>, id: string) {
  const target = document.getElementById(id);
  if (!target) return;
  event.preventDefault();
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  target.focus({ preventScroll: true });
}

function SectionLink({ id, className, label }: { id: string; className: string; label: string }) {
  return (
    <a className={className} href={`#${id}`} onClick={(event) => jumpTo(event, id)}>
      {label}
    </a>
  );
}

function CtaLink({ cta, tone }: { cta: LandingCta; tone: "primary" | "secondary" }) {
  const { t } = useTranslation();
  return (
    <PublicLink href={cta.href} className={`landing-button landing-button-${tone}`}>
      {t(cta.labelKey)}
    </PublicLink>
  );
}

/** A real product screenshot in the visitor's language and active theme. */
function Shot({ shot, alt, eager = false }: { shot: LandingShot; alt: string; eager?: boolean }) {
  const { i18n } = useTranslation();
  const theme = useResolvedTheme();
  return (
    <figure className="landing-shot">
      {/* eslint-disable-next-line @next/next/no-img-element -- static export (no next/image optimizer); pre-sized webp screenshots */}
      <img
        src={landingShotSrc(shot, i18n.language, theme)}
        srcSet={landingShotSrcSet(shot, i18n.language, theme)}
        sizes={shot === LANDING_SHOWCASE_SHOT ? LANDING_SHOWCASE_SIZES : LANDING_TOUR_SIZES}
        alt={alt}
        width={LANDING_SHOT_SIZE.width}
        height={LANDING_SHOT_SIZE.height}
        loading={eager ? "eager" : "lazy"}
        fetchPriority={eager ? "high" : undefined}
        decoding="async"
      />
    </figure>
  );
}

/** Flips between the light and dark registers. */
function ThemeToggle({ onThemeChange }: { onThemeChange: (theme: Theme) => void }) {
  const { t } = useTranslation();
  const next = useResolvedTheme() === "dark" ? "light" : "dark";
  const label = t(next === "light" ? "landing.theme_to_light" : "landing.theme_to_dark");
  const Glyph = next === "light" ? ThemeLight : ThemeDark;
  return (
    <button type="button" className="landing-theme-toggle" aria-label={label} title={label} onClick={() => onThemeChange(next)}>
      <Glyph size={ICON.md} />
    </button>
  );
}

function Brand() {
  return (
    <PublicLink href="/" className="landing-brand">
      <RelayMark size={ICON.xl} tone="brand" />
      <span className="landing-wordmark">Relay</span>
    </PublicLink>
  );
}

/**
 * The signed-out front door at `/`: minimal split hero paired with a calm,
 * scannable overview of how Relay works, its core surfaces, principles, and
 * self-hosting instructions.
 */
export function LandingScreen({ onThemeChange }: { onThemeChange?: (theme: Theme) => void }) {
  const { t } = useTranslation();
  const ctas = landingCtas(useWaitlistEnabled());
  const [copiedClone, setCopiedClone] = useState(false);
  const year = new Date().getFullYear();

  useEffect(() => {
    document.title = t("landing.page_title");
    return () => {
      document.title = t("app.title");
    };
  }, [t]);

  async function copyCloneCommands() {
    try {
      await navigator.clipboard?.writeText(`${RELAY_CLONE_COMMAND}\n${RELAY_START_COMMAND}`);
      setCopiedClone(true);
      window.setTimeout(() => setCopiedClone(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts; command stays selectable.
    }
  }

  return (
    <div className="landing">
      <header className="landing-nav">
        <div className="landing-nav-inner">
          <Brand />
          <nav className="landing-nav-links" aria-label={t("landing.nav_label")}>
            <SectionLink id={HOW_ID} className="landing-nav-link" label={t("landing.nav_how")} />
            <SectionLink id={WORKFLOWS_ID} className="landing-nav-link" label={t("landing.nav_workflows")} />
            <SectionLink id={PRODUCT_ID} className="landing-nav-link" label={t("landing.nav_product")} />
            <SectionLink id={COMPUTERS_ID} className="landing-nav-link" label={t("landing.nav_computers")} />
          </nav>
          <div className="landing-nav-actions">
            {onThemeChange ? <ThemeToggle onThemeChange={onThemeChange} /> : null}
            <GithubLink className="landing-nav-link landing-nav-github">
              <GithubMark size={ICON.md} />
              <span>{t("landing.github")}</span>
            </GithubLink>
            {ctas.secondary ? (
              <PublicLink href={ctas.secondary.href} className="landing-nav-link">
                {t(ctas.secondary.labelKey)}
              </PublicLink>
            ) : null}
            <CtaLink cta={ctas.primary} tone="secondary" />
          </div>
        </div>
      </header>

      <main className="landing-main">
        {/* 1. Hero: Minimal split layout — statement + CTAs on left, live product screenshot on right */}
        <section className="landing-hero" aria-labelledby="landing-headline">
          <div className="landing-container landing-hero-grid">
            <div className="landing-hero-copy">
              <h1 className="landing-headline" id="landing-headline">
                {t("landing.headline")}
              </h1>
              <p className="landing-lede">{t("landing.lede")}</p>
              <div className="landing-ctas">
                <CtaLink cta={ctas.primary} tone="primary" />
                {ctas.secondary ? (
                  <PublicLink href={ctas.secondary.href} className="landing-inline-link">
                    {t(ctas.secondary.labelKey)}
                  </PublicLink>
                ) : (
                  <SectionLink id={HOW_ID} className="landing-inline-link" label={t("landing.cta_secondary")} />
                )}
              </div>
              <p className="landing-hero-runtimes">{t("landing.runtimes")}</p>
            </div>

            <div className="landing-hero-media">
              <Shot shot={LANDING_SHOWCASE_SHOT} alt={t("landing.hero_alt")} eager />
            </div>
          </div>
        </section>

        {/* 2. How it works: 3 concise steps */}
        <section className="landing-section" id={HOW_ID} tabIndex={-1} aria-labelledby="landing-how-title">
          <div className="landing-container">
            <h2 className="landing-section-title" id="landing-how-title">
              {t("landing.how_title")}
            </h2>
            <ol className="landing-steps">
              {LANDING_STEPS.map((step, index) => (
                <li className="landing-step" key={step.titleKey}>
                  <span className="landing-step-index" aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <h3 className="landing-step-title">{t(step.titleKey)}</h3>
                  <p className="landing-step-body">{t(step.bodyKey)}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* 3. Workflows & MCP: core capabilities and real engineering scenarios */}
        <section className="landing-section" id={WORKFLOWS_ID} tabIndex={-1} aria-labelledby="landing-capabilities-title">
          <div className="landing-container">
            <div className="landing-section-head">
              <h2 className="landing-section-title" id="landing-capabilities-title">
                {t("landing.capabilities_title")}
              </h2>
              <p className="landing-section-lede">{t("landing.capabilities_lede")}</p>
            </div>

            <div className="landing-cap-grid">
              {CAPABILITY_CARDS.map((card) => (
                <article className="landing-cap-card" key={card.id}>
                  <div className="landing-cap-head">
                    <span className="landing-cap-label">{t(card.labelKey)}</span>
                    <h3 className="landing-cap-title">{t(card.titleKey)}</h3>
                    <p className="landing-cap-body">{t(card.bodyKey)}</p>
                  </div>

                  <p className="landing-cap-flow">{t(card.flowKey)}</p>

                  <div className="landing-cap-scenarios">
                    <p className="landing-cap-scenarios-label">{t("landing.cap_scenarios_label")}</p>
                    <ul className="landing-cap-list">
                      {card.scenarios.map((scenario) => (
                        <li className="landing-cap-scenario" key={scenario.titleKey}>
                          <strong className="landing-cap-scenario-title">{t(scenario.titleKey)}</strong>
                          <span className="landing-cap-scenario-body">{t(scenario.bodyKey)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 3. Product tour: 2x2 grid of real product surfaces */}
        <section className="landing-section" id={PRODUCT_ID} tabIndex={-1} aria-labelledby="landing-product-title">
          <div className="landing-container">
            <div className="landing-section-head">
              <h2 className="landing-section-title" id="landing-product-title">
                {t("landing.product_title")}
              </h2>
              <p className="landing-section-lede">{t("landing.showcase_body")}</p>
            </div>

            <div className="landing-tour-grid">
              {LANDING_TOUR.map((item) => (
                <article className="landing-tour-card" key={item.shot}>
                  <Shot shot={item.shot} alt={t(item.altKey)} />
                  <div className="landing-tour-copy">
                    <h3 className="landing-tour-title">{t(item.titleKey)}</h3>
                    <p className="landing-tour-body">{t(item.bodyKey)}</p>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 4. Principles & Open Source */}
        <section className="landing-section" id={COMPUTERS_ID} tabIndex={-1} aria-labelledby="landing-principles-title">
          <div className="landing-container landing-about-grid">
            <div className="landing-principles">
              <h2 className="landing-section-title" id="landing-principles-title">
                {t("landing.principles_title")}
              </h2>
              <dl className="landing-principles-list">
                {LANDING_PRINCIPLES.map((item) => (
                  <div className="landing-principle" key={item.titleKey}>
                    <dt className="landing-principle-title">{t(item.titleKey)}</dt>
                    <dd className="landing-principle-body">{t(item.bodyKey)}</dd>
                  </div>
                ))}
              </dl>
            </div>

            <div className="landing-oss-note">
              <h2 className="landing-oss-title" id="landing-oss-title">
                {t("landing.oss_title")}
              </h2>
              <p className="landing-oss-body">{t("landing.oss_body")}</p>
              <figure className="landing-terminal">
                <div className="landing-terminal-head">
                  <figcaption className="landing-terminal-label">{t("landing.oss_clone_label")}</figcaption>
                  <button
                    type="button"
                    className="landing-copy-btn"
                    aria-label={t(copiedClone ? "landing.oss_copied" : "landing.oss_copy")}
                    onClick={() => void copyCloneCommands()}
                  >
                    {copiedClone ? <CheckIcon size={ICON.sm} aria-hidden="true" /> : <ActionCopy size={ICON.sm} aria-hidden="true" />}
                  </button>
                </div>
                <pre className="landing-terminal-pre">
                  <code className="landing-terminal-command">{RELAY_CLONE_COMMAND}</code>
                  <code className="landing-terminal-command">{RELAY_START_COMMAND}</code>
                </pre>
              </figure>
              <div className="landing-ctas">
                <GithubLink className="landing-button landing-button-secondary landing-button-icon">
                  <GithubMark size={ICON.md} />
                  <span>{t("landing.oss_cta")}</span>
                </GithubLink>
              </div>
            </div>
          </div>
        </section>

        {/* 5. Closing CTA */}
        <section className="landing-section landing-cta-band" aria-labelledby="landing-closer-title">
          <div className="landing-container landing-cta-inner">
            <div className="landing-cta-copy">
              <h2 className="landing-section-title" id="landing-closer-title">
                {t("landing.cta_title")}
              </h2>
              <p className="landing-cta-body">
                {t(ctas.secondary ? "landing.cta_body" : "landing.cta_body_signin")}
              </p>
            </div>
            <div className="landing-ctas">
              <CtaLink cta={ctas.primary} tone="primary" />
              {ctas.secondary ? (
                <PublicLink href={ctas.secondary.href} className="landing-inline-link">
                  {t(ctas.secondary.labelKey)}
                </PublicLink>
              ) : null}
            </div>
          </div>
        </section>
      </main>

      <footer className="landing-footer">
        <div className="landing-container landing-footer-inner">
          <div className="landing-footer-brand">
            <Brand />
            <span className="landing-footer-tagline">{t("landing.foot_tagline")}</span>
            <span className="landing-footer-legal">© {year} Relay · Apache-2.0</span>
          </div>

          <div className="landing-footer-links">
            <SectionLink id={HOW_ID} className="landing-footer-link" label={t("landing.nav_how")} />
            <SectionLink id={WORKFLOWS_ID} className="landing-footer-link" label={t("landing.nav_workflows")} />
            <SectionLink id={PRODUCT_ID} className="landing-footer-link" label={t("landing.nav_product")} />
            <SectionLink id={COMPUTERS_ID} className="landing-footer-link" label={t("landing.nav_computers")} />
            <GithubLink className="landing-footer-link landing-nav-github" label={t("landing.github")}>
              <GithubMark size={ICON.sm} />
              <span>droxer/Relay</span>
            </GithubLink>
          </div>
        </div>
      </footer>
    </div>
  );
}

"use client";

import { useEffect, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { useWaitlistEnabled } from "../../hooks/useAuthStatus";
import { useResolvedTheme } from "../../hooks/useResolvedTheme";
import { normalizeLanguage, type Language, type Theme } from "../../lib/appStorage";
import {
  LANDING_HIGHLIGHTS,
  LANDING_LANGUAGES,
  LANDING_PRINCIPLES,
  LANDING_SHOT_SIZE,
  LANDING_SHOWCASE_SHOT,
  LANDING_SHOWCASE_SIZES,
  LANDING_STEPS,
  LANDING_TOUR,
  LANDING_TOUR_SIZES,
  RELAY_GITHUB_URL,
  landingCtas,
  landingShotSrc,
  landingShotSrcSet,
  type LandingCta,
  type LandingHighlight,
  type LandingShot,
} from "../../lib/landing";
import { RelayMark } from "../RelayMark";
import { AutomationRunning, ChevronDownIcon, ICON, NavComputer, NavSkills, NavWorkflows, PrefLanguage, ThemeDark, ThemeLight } from "../icons";
import { PublicLink } from "../waitlist/PublicLink";
import { GithubLink, GithubMark } from "./GithubMark";
import { LandingHero, PolicyLinks } from "./LandingHero";
import { LandingInstallCommand } from "./LandingInstallCommand";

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
    id: "delegation",
    labelKey: "landing.cap_delegation_label",
    titleKey: "landing.cap_delegation_title",
    bodyKey: "landing.cap_delegation_body",
    flowKey: "landing.cap_delegation_flow",
    scenarios: [
      { titleKey: "landing.cap_delegation_s1_title", bodyKey: "landing.cap_delegation_s1_body" },
      { titleKey: "landing.cap_delegation_s2_title", bodyKey: "landing.cap_delegation_s2_body" },
      { titleKey: "landing.cap_delegation_s3_title", bodyKey: "landing.cap_delegation_s3_body" },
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
  {
    id: "channels",
    labelKey: "landing.cap_channels_label",
    titleKey: "landing.cap_channels_title",
    bodyKey: "landing.cap_channels_body",
    flowKey: "landing.cap_channels_flow",
    scenarios: [
      { titleKey: "landing.cap_channels_s1_title", bodyKey: "landing.cap_channels_s1_body" },
      { titleKey: "landing.cap_channels_s2_title", bodyKey: "landing.cap_channels_s2_body" },
      { titleKey: "landing.cap_channels_s3_title", bodyKey: "landing.cap_channels_s3_body" },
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

/** Switches the public landing page between English, Simplified Chinese, and Traditional Chinese. */
function LanguagePicker({ onLanguageChange }: { onLanguageChange: (language: Language) => void }) {
  const { t, i18n } = useTranslation();
  const current = normalizeLanguage(i18n.language);
  const label = t("landing.language_label");
  return (
    <label className="landing-language-picker" title={label}>
      <span className="landing-language-icon" aria-hidden="true">
        <PrefLanguage size={ICON.sm} />
      </span>
      <select
        className="landing-language-select"
        aria-label={label}
        value={current}
        onChange={(event) => onLanguageChange(normalizeLanguage(event.target.value))}
      >
        {LANDING_LANGUAGES.map((option) => (
          <option key={option.code} value={option.code}>
            {option.nativeLabel}
          </option>
        ))}
      </select>
      <span className="landing-language-chevron" aria-hidden="true">
        <ChevronDownIcon size={ICON.xs} />
      </span>
    </label>
  );
}

function HighlightIcon({ id }: { id: LandingHighlight["id"] }) {
  switch (id) {
    case "computers":
      return <NavComputer size={ICON.md} />;
    case "workflows":
      return <NavWorkflows size={ICON.md} />;
    case "live":
      return <AutomationRunning size={ICON.md} />;
    case "mcp":
      return <NavSkills size={ICON.md} />;
  }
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
 * scannable overview of how Relay works and its core surfaces.
 */
export function LandingScreen({
  onThemeChange,
  onLanguageChange,
}: {
  onThemeChange?: (theme: Theme) => void;
  onLanguageChange?: (language: Language) => void;
}) {
  const { t, i18n } = useTranslation();
  const policies = {
    language: normalizeLanguage(i18n.language),
    labels: { terms: t("landing.terms"), privacy: t("landing.privacy") },
  };
  const ctas = landingCtas(useWaitlistEnabled());
  const year = new Date().getFullYear();

  useEffect(() => {
    document.title = t("landing.page_title");
    return () => {
      document.title = t("app.title");
    };
  }, [t]);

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
            {onLanguageChange ? <LanguagePicker onLanguageChange={onLanguageChange} /> : null}
            {onThemeChange ? <ThemeToggle onThemeChange={onThemeChange} /> : null}
            <GithubLink className="landing-nav-link landing-nav-github">
              <GithubMark size={ICON.md} />
              <span>{t("landing.github")}</span>
            </GithubLink>
            {ctas.secondary ? (
              <PublicLink href={ctas.secondary.href} className="landing-nav-link landing-nav-sign-in">
                {t(ctas.secondary.labelKey)}
              </PublicLink>
            ) : null}
            <CtaLink cta={ctas.primary} tone="secondary" />
          </div>
        </div>
      </header>

      <main className="landing-main">
        {/* 1. Hero: Split statement + live product screenshot, supported agent runtimes, and core highlights */}
        <LandingHero
          headline={t("landing.headline")}
          lede={t("landing.lede")}
          runtimesLabel={t("landing.runtimes_label")}
          runtimesNote={t("landing.runtimes_note")}
          policies={<PolicyLinks {...policies} />}
          actions={<>
            <CtaLink cta={ctas.primary} tone="primary" />
            {ctas.secondary ? (
              <PublicLink href={ctas.secondary.href} className="landing-inline-link">
                {t(ctas.secondary.labelKey)}
              </PublicLink>
            ) : (
              <SectionLink id={HOW_ID} className="landing-inline-link" label={t("landing.cta_secondary")} />
            )}
          </>}
          install={<LandingInstallCommand />}
          media={<Shot shot={LANDING_SHOWCASE_SHOT} alt={t("landing.hero_alt")} eager />}
          highlights={
            <ul className="landing-highlights" aria-label={t("landing.highlights_label")}>
              {LANDING_HIGHLIGHTS.map((item) => (
                <li className="landing-highlight" key={item.id}>
                  <div className="landing-highlight-head">
                    <span className="landing-highlight-icon" aria-hidden="true">
                      <HighlightIcon id={item.id} />
                    </span>
                    <h2 className="landing-highlight-title">{t(item.titleKey)}</h2>
                  </div>
                  <p className="landing-highlight-body">{t(item.bodyKey)}</p>
                </li>
              ))}
            </ul>
          }
        />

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
              <a className="landing-inline-link" href={`${RELAY_GITHUB_URL}#features`} target="_blank" rel="noopener noreferrer">
                {t("landing.features_link")}
              </a>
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
            <PolicyLinks {...policies} className="landing-footer-link" />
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

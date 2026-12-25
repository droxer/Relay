"use client";

import "../../styles/features/landing-sections.css";
import "../../styles/landing-interactions.css";

import { useEffect, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { useWaitlistEnabled } from "../../hooks/useAuthStatus";
import { useResolvedTheme } from "../../hooks/useResolvedTheme";
import { normalizeLanguage, type Language, type Theme } from "../../lib/appStorage";
import {
  LANDING_HIGHLIGHTS,
  LANDING_LANGUAGES,
  LANDING_PHOTOS,
  LANDING_PRINCIPLES,
  LANDING_SHOWCASE_SHOT,
  LANDING_STEPS,
  LANDING_TOUR,
  RELAY_GITHUB_URL,
  landingCtas,
  type LandingCta,
  type LandingShot,
} from "../../lib/landing";
import { RelayMark } from "../RelayMark";
import { ChevronDownIcon, ICON, PrefLanguage, ThemeDark, ThemeLight } from "../icons";
import { PublicLink } from "../waitlist/PublicLink";
import { GithubLink, GithubMark } from "./GithubMark";
import { LandingHero, PolicyLinks } from "./LandingHero";
import { LandingShot as Shot } from "./LandingShot";
import { LandingStories, LandingFaq } from "./LandingStories";
import { LandingInstallCommand } from "./LandingInstallCommand";

const HOW_ID = "landing-how";
const WORKFLOWS_ID = "landing-workflows";
const PRODUCT_ID = "landing-product";
const COMPUTERS_ID = "landing-computers";

const HERO_STAGE_VIEWS: readonly { id: LandingShot; labelKey: string; altKey: string }[] = [
  { id: LANDING_SHOWCASE_SHOT, labelKey: "landing.nav_label", altKey: "landing.hero_alt" },
  { id: "threads", labelKey: "landing.nav_workflows", altKey: "landing.tour_threads_alt" },
  { id: "projects", labelKey: "landing.nav_product", altKey: "landing.tour_projects_alt" },
  { id: "issues", labelKey: "landing.nav_computers", altKey: "landing.tour_tasks_alt" },
];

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

function Brand() {
  return (
    <PublicLink href="/" className="landing-brand">
      <RelayMark size={ICON.xl} tone="brand" />
      <span className="landing-wordmark">Relay</span>
    </PublicLink>
  );
}

/**
 * Signed-out front door at `/`: calm editorial hero + quiet tabbed workspace
 * stage unified with Relay's Bricolage Grotesque typography and 2px Relay
 * crimson selection signature.
 */
export function LandingScreen({
  onThemeChange,
  onLanguageChange,
}: {
  onThemeChange?: (theme: Theme) => void;
  onLanguageChange?: (language: Language) => void;
}) {
  const { t, i18n } = useTranslation();
  const [heroShot, setHeroShot] = useState<LandingShot>(LANDING_SHOWCASE_SHOT);
  const policies = {
    language: normalizeLanguage(i18n.language),
    labels: { terms: t("landing.terms"), privacy: t("landing.privacy") },
  };
  const ctas = landingCtas(useWaitlistEnabled());
  const year = new Date().getFullYear();
  const activeHeroView = HERO_STAGE_VIEWS.find((v) => v.id === heroShot) ?? HERO_STAGE_VIEWS[0];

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
          <div className="landing-nav-left">
            <Brand />
            <nav className="landing-nav-links" aria-label={t("landing.nav_label")}>
              <SectionLink id={HOW_ID} className="landing-nav-link" label={t("landing.nav_how")} />
              <SectionLink id={WORKFLOWS_ID} className="landing-nav-link" label={t("landing.nav_workflows")} />
              <SectionLink id={PRODUCT_ID} className="landing-nav-link" label={t("landing.nav_product")} />
              <SectionLink id={COMPUTERS_ID} className="landing-nav-link" label={t("landing.nav_computers")} />
            </nav>
          </div>

          <div className="landing-nav-actions">
            {onLanguageChange ? <LanguagePicker onLanguageChange={onLanguageChange} /> : null}
            {onThemeChange ? <ThemeToggle onThemeChange={onThemeChange} /> : null}
            <GithubLink className="landing-nav-link landing-nav-github inline-flex items-center gap-(--sp-1-5)">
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
        {/* 1. Calm Architectural Hero + Quiet Tabbed Workspace Stage */}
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
              <SectionLink id="landing-story" className="landing-inline-link" label={t("landing.cta_secondary")} />
            )}
          </>}
          stageTabs={HERO_STAGE_VIEWS.map((view) => ({
            id: view.id,
            label: t(view.labelKey),
            active: view.id === heroShot,
            onSelect: () => setHeroShot(view.id),
          }))}
          stageStatus={
            <>
              <span className="landing-live-dot" aria-hidden="true" />
              <span>{t("landing.hero_status")}</span>
            </>
          }
          install={<LandingInstallCommand />}
          media={<Shot shot={activeHeroView.id} alt={t(activeHeroView.altKey)} eager />}
          highlights={
            <ul className="landing-highlights" aria-label={t("landing.highlights_label")}>
              {LANDING_HIGHLIGHTS.map((item) => (
                <li className="landing-highlight flex flex-col gap-(--sp-1) min-w-0" key={item.id}>
                  <h2 className="landing-highlight-title">{t(item.titleKey)}</h2>
                  <p className="landing-highlight-body">{t(item.bodyKey)}</p>
                </li>
              ))}
            </ul>
          }
        />

        {/* 2. Interactive Workflow Walkthrough & Baton Gate Console */}
        <LandingStories />

        {/* 3. How it works: Quiet proportional stage bar */}
        <section className="landing-section" id={HOW_ID} tabIndex={-1} aria-labelledby="landing-how-title">
          <div className="landing-container">
            <h2 className="landing-section-title" id="landing-how-title">
              {t("landing.how_title")}
            </h2>
            <ol className="landing-steps">
              {LANDING_STEPS.map((step, index) => (
                <li className={`landing-step landing-step-${index + 1} flex flex-col justify-between min-w-0`} key={step.titleKey}>
                  <div className="landing-step-bar">
                    <h3 className="landing-step-title">{t(step.titleKey)}</h3>
                  </div>
                  <p className="landing-step-body">{t(step.bodyKey)}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* 4. Capabilities: Hardware craft photo + structured capability columns */}
        <section className="landing-section" id={WORKFLOWS_ID} tabIndex={-1} aria-labelledby="landing-capabilities-title">
          <div className="landing-container landing-features-split">
            <div className="landing-shaped-media">
              {/* eslint-disable-next-line @next/next/no-img-element -- static export studio hardware photo */}
              <img
                src={LANDING_PHOTOS.hardwareMacro.src}
                srcSet={LANDING_PHOTOS.hardwareMacro.srcSet}
                sizes="(min-width: 1041px) 40vw, 100vw"
                width={LANDING_PHOTOS.hardwareMacro.width}
                height={LANDING_PHOTOS.hardwareMacro.height}
                alt={t("landing.bento_photo_alt")}
                loading="lazy"
                decoding="async"
              />
            </div>

            <div className="grid gap-(--sp-4) min-w-0">
              <div className="landing-section-head">
                <h2 className="landing-section-title" id="landing-capabilities-title">
                  {t("landing.capabilities_title")}
                </h2>
                <p className="landing-section-lede">{t("landing.capabilities_lede")}</p>
              </div>

              <div className="landing-cap-grid">
                {CAPABILITY_CARDS.map((card) => (
                  <article className="landing-cap-card" key={card.id}>
                    <div className="landing-cap-head flex flex-col gap-(--sp-2)">
                      <span className="landing-cap-label">{t(card.labelKey)}</span>
                      <h3 className="landing-cap-title">{t(card.titleKey)}</h3>
                      <p className="landing-cap-body">{t(card.bodyKey)}</p>
                    </div>

                    <p className="landing-cap-flow">{t(card.flowKey)}</p>

                    <details className="landing-cap-scenarios">
                      <summary className="landing-disclosure">{t("landing.cap_scenarios_label")}</summary>
                      <ul className="landing-cap-list">
                        {card.scenarios.map((scenario) => (
                          <li className="landing-cap-scenario flex flex-col gap-(--sp-0-5)" key={scenario.titleKey}>
                            <strong className="landing-cap-scenario-title">{t(scenario.titleKey)}</strong>
                            <span className="landing-cap-scenario-body">{t(scenario.bodyKey)}</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  </article>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* 5. Product tour: Real product surfaces in a balanced 2x2 showcase */}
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

        {/* 6. Control & Open Source: Calm inset architectural panel */}
        <section className="landing-section landing-about-section" id={COMPUTERS_ID} tabIndex={-1} aria-labelledby="landing-principles-title">
          <div className="landing-container">
            <div className="landing-about-panel landing-about-grid">
              <div className="landing-principles">
                <h2 className="landing-section-title" id="landing-principles-title">
                  {t("landing.principles_title")}
                </h2>
                <div className="landing-about-photo">
                  {/* eslint-disable-next-line @next/next/no-img-element -- static export studio desk photo */}
                  <img
                    src={LANDING_PHOTOS.heroDesk.src}
                    srcSet={LANDING_PHOTOS.heroDesk.srcSet}
                    sizes={LANDING_PHOTOS.heroDesk.sizes}
                    width={LANDING_PHOTOS.heroDesk.width}
                    height={LANDING_PHOTOS.heroDesk.height}
                    alt={t("landing.bento_photo_alt")}
                    loading="lazy"
                    decoding="async"
                  />
                </div>
              </div>

              <div className="landing-about-right">
                <dl className="landing-principles-list">
                  {LANDING_PRINCIPLES.map((item) => (
                    <div className="landing-principle flex flex-col gap-(--sp-1-5) min-w-0" key={item.titleKey}>
                      <dt className="landing-principle-title">{t(item.titleKey)}</dt>
                      <dd className="landing-principle-body">{t(item.bodyKey)}</dd>
                    </div>
                  ))}
                </dl>

                <div className="landing-oss-note">
                  <h2 className="landing-oss-title" id="landing-oss-title">
                    {t("landing.oss_title")}
                  </h2>
                  <p className="landing-oss-body">{t("landing.oss_body")}</p>
                  <div className="landing-ctas flex flex-wrap items-center gap-(--sp-4)">
                    <GithubLink className="landing-button landing-button-secondary landing-button-icon">
                      <GithubMark size={ICON.md} />
                      <span>{t("landing.oss_cta")}</span>
                    </GithubLink>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 7. FAQ */}
        <LandingFaq />

        {/* 8. Calm Closing CTA */}
        <section className="landing-section landing-cta-band" aria-labelledby="landing-closer-title">
          <div className="landing-container">
            <div className="landing-cta-inner">
              <div className="landing-cta-copy">
                <h2 className="landing-section-title" id="landing-closer-title">
                  {t("landing.cta_title")}
                </h2>
                <p className="landing-cta-body">
                  {t(ctas.secondary ? "landing.cta_body" : "landing.cta_body_signin")}
                </p>
              </div>
              <div className="landing-ctas flex flex-wrap items-center gap-(--sp-4)">
                <CtaLink cta={ctas.primary} tone="primary" />
                {ctas.secondary ? (
                  <PublicLink href={ctas.secondary.href} className="landing-inline-link">
                    {t(ctas.secondary.labelKey)}
                  </PublicLink>
                ) : null}
              </div>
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

          <div className="landing-footer-links flex flex-wrap items-center gap-(--sp-4)">
            <SectionLink id={HOW_ID} className="landing-footer-link" label={t("landing.nav_how")} />
            <SectionLink id={WORKFLOWS_ID} className="landing-footer-link" label={t("landing.nav_workflows")} />
            <SectionLink id={PRODUCT_ID} className="landing-footer-link" label={t("landing.nav_product")} />
            <SectionLink id={COMPUTERS_ID} className="landing-footer-link" label={t("landing.nav_computers")} />
            <PolicyLinks {...policies} className="landing-footer-link" />
            <GithubLink className="landing-footer-link landing-nav-github inline-flex items-center gap-(--sp-1-5)" label={t("landing.github")}>
              <GithubMark size={ICON.sm} />
              <span>droxer/Relay</span>
            </GithubLink>
          </div>
        </div>
      </footer>
    </div>
  );
}

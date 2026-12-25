import type { ReactNode } from "react";
import type { Language } from "../../lib/appStorage";
import { LANDING_RUNTIME_ITEMS } from "../../lib/landing";
import { AgentMark } from "../AgentMark";
import { ICON } from "../icons";

export function PolicyLinks({ language, labels, preview, className }: {
  language: Language;
  labels: { terms: string; privacy: string };
  preview?: boolean;
  className?: string;
}) {
  const prefix = language === "en" ? "" : `/${language}`;
  return <>
    {(["terms", "privacy"] as const).map((page) => (
      <a key={page} className={className} href={`${prefix}/${page}.html`}
        data-preview-language={preview ? language : undefined}>{labels[page]}</a>
    ))}
  </>;
}

export interface LandingStageTab {
  id: string;
  label: ReactNode;
  active?: boolean;
  onSelect?: () => void;
}

/**
 * Calm architectural hero: left-aligned Bricolage Grotesque headline paired
 * beside supporting copy and primary action, over a single quiet tabbed
 * Workspace Stage sharing the signed-in app's 2px crimson active tab indicator.
 */
export function LandingHero({
  headline,
  lede,
  actions,
  policies,
  install,
  media,
  runtimesLabel,
  runtimesNote,
  highlights,
  stageTabs,
  stageStatus,
}: {
  headline: ReactNode;
  lede: ReactNode;
  actions: ReactNode;
  policies: ReactNode;
  install?: ReactNode;
  media: ReactNode;
  runtimesLabel: ReactNode;
  runtimesNote: ReactNode;
  highlights?: ReactNode;
  stageTabs?: readonly LandingStageTab[];
  stageStatus?: ReactNode;
}) {
  return (
    <section className="landing-hero" aria-labelledby="landing-headline">
      <div className="landing-container">
        <div className="landing-hero-top">
          <h1 className="landing-headline" id="landing-headline">{headline}</h1>
          <div className="landing-hero-copy">
            <p className="landing-lede">{lede}</p>
            <div className="landing-ctas flex flex-wrap items-center gap-(--sp-4)">{actions}</div>
            <div className="landing-policy-links">{policies}</div>
          </div>
        </div>

        <div className="landing-stage">
          {stageTabs && stageTabs.length > 0 ? (
            <div className="landing-stage-bar">
              <div className="landing-stage-tabs" role="tablist">
                {stageTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={Boolean(tab.active)}
                    className="landing-stage-tab"
                    onClick={tab.onSelect}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {stageStatus ? <div className="landing-stage-status">{stageStatus}</div> : null}
            </div>
          ) : null}

          <div className="landing-stage-body">
            <div className="landing-hero-media">{media}</div>
            {highlights ? <div className="landing-stage-rail">{highlights}</div> : null}
          </div>
        </div>

        {install}

        <div className="landing-runtimes" aria-labelledby="landing-runtimes-label">
          <div className="landing-runtimes-head">
            <p className="landing-runtimes-label" id="landing-runtimes-label">{runtimesLabel}</p>
            <p className="landing-runtimes-note">{runtimesNote}</p>
          </div>
          <ul className="landing-runtimes-list">
            {LANDING_RUNTIME_ITEMS.map((runtime) => (
              <li className="landing-runtime-item" key={runtime.id} data-runtime={runtime.id}>
                <span className="landing-runtime-mark" aria-hidden="true">
                  <AgentMark agent={runtime.id} size={ICON.md} className="landing-runtime-glyph" />
                </span>
                <span className="landing-runtime-name">{runtime.name}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

import type { ReactNode } from "react";
import { LANDING_RUNTIME_ITEMS } from "../../lib/landing";
import { AgentMark } from "../AgentMark";
import { ICON } from "../icons";

export function LandingHero({
  headline,
  lede,
  actions,
  install,
  media,
  runtimesLabel,
  runtimesNote,
  highlights,
}: {
  headline: ReactNode;
  lede: ReactNode;
  actions: ReactNode;
  install?: ReactNode;
  media: ReactNode;
  runtimesLabel: ReactNode;
  runtimesNote: ReactNode;
  highlights?: ReactNode;
}) {
  return (
    <section className="landing-hero" aria-labelledby="landing-headline">
      <div className="landing-container">
        <div className="landing-hero-grid">
          <div className="landing-hero-copy">
            <h1 className="landing-headline" id="landing-headline">{headline}</h1>
            <p className="landing-lede">{lede}</p>
            <div className="landing-ctas">{actions}</div>
            {install}
          </div>
          <div className="landing-hero-media">{media}</div>
        </div>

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

        {highlights}
      </div>
    </section>
  );
}

import type { ReactNode } from "react";

export function LandingHero({ headline, lede, runtimes, actions, media }: {
  headline: ReactNode;
  lede: ReactNode;
  runtimes: ReactNode;
  actions: ReactNode;
  media: ReactNode;
}) {
  return (
    <section className="landing-hero" aria-labelledby="landing-headline">
      <div className="landing-container landing-hero-grid">
        <div className="landing-hero-copy">
          <h1 className="landing-headline" id="landing-headline">{headline}</h1>
          <p className="landing-lede">{lede}</p>
          <div className="landing-ctas">{actions}</div>
          <p className="landing-hero-runtimes">{runtimes}</p>
        </div>
        <div className="landing-hero-media">{media}</div>
      </div>
    </section>
  );
}

"use client";

import "../styles/auth-screens.css";

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RelayMark } from "./RelayMark";
import { ICON } from "./icons";
import { GithubLink, GithubMark } from "./landing/GithubMark";
import { PublicLink } from "./waitlist/PublicLink";

/* Three things you do with Relay, in the order the landing page tells them:
   assign the work, watch it run, decide what ships. The cover repeats the
   landing headline, so a visitor who came through either door meets one
   product. Verbs, not product tiers. */
const COVER_POINTS = ["login.do_assign", "login.do_watch", "login.do_control"] as const;

/**
 * The shared canvas for account forms and device approval. On narrow
 * screens the form follows the brand bar, with the product story below it.
 */
type AuthCanvasMode = "login" | "waitlist" | "join" | "forgot-password" | "reset-password" | "connect-computer";

/** A screen's own story for the cover: a headline, its lede, and a figure in
    place of the three points. Only the waitlist tells one today — a visitor
    asking for access needs to see what they are waiting for. */
export interface AuthCover {
  headline: string;
  lede: string;
  figure: ReactNode;
}

export function AuthCanvas({ mode, cover, children }: { mode: AuthCanvasMode; cover?: AuthCover; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <main className="login-screen" data-mode={mode}>
      <header className="login-cover-head">
        <PublicLink href="/" className="login-brand">
          <RelayMark size={ICON.xl} tone="brand" />
          <span className="login-wordmark">Relay</span>
        </PublicLink>
        <GithubLink className="login-github">
          <GithubMark size={ICON.md} />
          <span>{t("landing.github")}</span>
        </GithubLink>
      </header>

      <section className="login-panel">
        <div className="login-panel-inner">{children}</div>
      </section>

      <section className="login-cover">
        <div className="login-intro flex flex-col gap-(--sp-3)">
          <h2 className="login-headline">
            {cover?.headline ?? t("login.cover_headline")}
          </h2>
          <p className="login-lede">{cover?.lede ?? t("login.lede")}</p>
        </div>

        {cover ? cover.figure : (
          <ul className="login-points">
            {COVER_POINTS.map((key) => (
              <li className="login-point" key={key}>
                {t(key)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="login-foot">
        <span className="login-foot-meta">© {new Date().getFullYear()} Relay</span>
      </footer>
    </main>
  );
}

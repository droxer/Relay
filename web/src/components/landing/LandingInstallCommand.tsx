"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LANDING_INSTALL_COMMANDS, type LandingInstallPlatform } from "../../lib/landing";
import { ActionApprove, ActionCopy, ICON } from "../icons";

const PLATFORMS: readonly { id: LandingInstallPlatform; labelKey: string }[] = [
  { id: "unix", labelKey: "landing.install_unix" },
  { id: "windows", labelKey: "landing.install_windows" },
];

/** One-line computer enrollment command bar in the hero, with OS switch and clipboard copy. */
export function LandingInstallCommand() {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState<LandingInstallPlatform>("unix");
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const active = LANDING_INSTALL_COMMANDS[platform];

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  function selectPlatform(next: LandingInstallPlatform) {
    setPlatform(next);
    setCopied(false);
  }

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(active.command);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be unavailable in restricted contexts.
    }
  }

  return (
    <div className="landing-quickstart" id="landing-quickstart" aria-labelledby="landing-quickstart-title">
      <div className="landing-quickstart-copy flex flex-col gap-(--sp-1-5) min-w-0">
        <h2 className="landing-quickstart-title" id="landing-quickstart-title">
          {t("landing.quickstart_title")}
        </h2>
        <p className="landing-quickstart-body">{t("landing.quickstart_body")}</p>
      </div>

      <div className="landing-install" aria-labelledby="landing-install-label">
        <div className="landing-install-bar">
          <span className="landing-install-label" id="landing-install-label">
            {t("landing.install_label")}
          </span>
          <div className="landing-install-tabs inline-flex items-center gap-(--sp-1)" role="tablist" aria-label={t("landing.install_label")}>
            {PLATFORMS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={platform === item.id}
                className="landing-install-tab"
                onClick={() => selectPlatform(item.id)}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="landing-install-row">
          <span className="landing-install-prompt" aria-hidden="true">{active.prompt}</span>
          <code className="landing-install-code">{active.command}</code>
          <button
            type="button"
            className="landing-install-copy"
            aria-label={copied ? t("landing.install_copied") : t("landing.install_copy")}
            title={copied ? t("landing.install_copied") : t("landing.install_copy")}
            onClick={() => void handleCopy()}
          >
            {copied ? <ActionApprove size={ICON.sm} /> : <ActionCopy size={ICON.sm} />}
            <span className="landing-install-copy-text" aria-live="polite">
              {copied ? t("landing.install_copied") : null}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

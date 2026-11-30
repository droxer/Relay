"use client";

import { useTranslation } from "react-i18next";
import { useClientMounted } from "../hooks/useClientMounted";

export function AuthChecking({ startup = false }: { startup?: boolean }) {
  const { t } = useTranslation();
  const mounted = useClientMounted();
  const label = mounted ? t("login.checking") : "Checking authentication…";

  return (
    <main className="login-checking" aria-busy={startup ? undefined : true}>
      {startup ? (
        <div className="entry-skeleton" role="status">
          <span className="sr-only">{label}</span>
          <div className="entry-skeleton-bars" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
        </div>
      ) : <p className="login-checking-text">{label}</p>}
    </main>
  );
}

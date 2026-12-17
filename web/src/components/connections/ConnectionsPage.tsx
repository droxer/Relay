"use client";

import "../../styles/features/connections.css";


import { useTranslation } from "react-i18next";
import { PageHeader } from "../PageHeader";
import { ConnectionsSection } from "./ConnectionsSection";

export function ConnectionsPage() {
  const { t } = useTranslation();
  return (
    <section id="connections-panel" className="connections-page" aria-label={t("connections.title")} tabIndex={-1}>
      <PageHeader title={t("connections.title")} titleVariant="display" />
      <div className="connections-page-body">
        <div className="connections-page-content">
          <p className="connections-page-intro">{t("connections.intro")}</p>
          <ConnectionsSection />
        </div>
      </div>
    </section>
  );
}

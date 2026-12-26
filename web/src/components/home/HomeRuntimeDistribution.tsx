import { useTranslation } from "react-i18next";
import type { RuntimeUsageRow } from "../../api-client/admin";
import { runtimeDistribution } from "../../lib/homeStats";
import { formatCompact } from "../../lib/compactNumber";
import { runtimeLabel } from "../../lib/runtimeLabel";
import { CardHeader } from "./HomePanels";

export function HomeRuntimeDistribution({ rows, runtime, onSelect }: {
  rows?: RuntimeUsageRow[];
  runtime?: string;
  onSelect: (agent?: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "en";
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  return (
    <section className="home-card" aria-labelledby="home-distribution-title">
      <CardHeader id="home-distribution-title" title={t("home.stats.distribution")} />
      {!rows ? <div className="home-chart-skeleton" aria-hidden="true" /> : null}
      {rows?.length === 0 ? <p className="home-card-empty">{t("home.stats.no_runs")}</p> : null}
      {rows && runtimeDistribution(rows).map(({ agent, runs, reportedRuns, fresh, share }) => {
        const selected = agent === runtime;
        const content = (
          <>
            <span className="home-runtime-name inline-cluster">
              <strong>{agent ? runtimeLabel(agent) : t("home.stats.unknown_runtime")}</strong>
              <span>{t("home.stats.run_count", { count: runs })} · {percent.format(share)}</span>
              <span className="home-runtime-tokens">
                <span className="sr-only">{t("home.stats.tokens")} </span>
                {reportedRuns ? formatCompact(fresh, locale) : "—"}
              </span>
            </span>
            <span className="home-runtime-track" aria-hidden="true"><span style={{ width: share * 100 + "%" }} /></span>
            {reportedRuns < runs && (
              <span className="home-runtime-coverage">{t("home.stats.coverage", { reported: reportedRuns, runs })}</span>
            )}
          </>
        );
        return agent ? (
          <button key={agent} type="button" className="home-runtime-row tnum" aria-pressed={selected}
            onClick={() => onSelect(selected ? undefined : agent)}>
            {content}
          </button>
        ) : <div key={null} className="home-runtime-row tnum">{content}</div>;
      })}
    </section>
  );
}

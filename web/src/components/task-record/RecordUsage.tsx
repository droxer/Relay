import { useTranslation } from "react-i18next";
import { formatCompactTokens, freshTokens, splitCache } from "../../lib/tokenUsage";
import type { TaskUsage } from "../../types";

function formatCost(value: number, locale: string): string {
  const currency = new Intl.NumberFormat(locale, {
    style: "currency", currency: "USD", maximumFractionDigits: 6,
  });
  return value > 0 && value < 0.000001 ? `<${currency.format(0.000001)}` : currency.format(value);
}

export function RecordUsage({ usage }: { usage: TaskUsage }) {
  const { t, i18n } = useTranslation();
  const { tokens, runCount, reportedRuns, costUsd, costFromProvider } = usage;
  const locale = i18n.language || "en";
  const complete = reportedRuns === runCount;
  const cost = complete && costUsd != null
    ? t(costFromProvider ? "backlog.usage.reported_cost" : "backlog.usage.estimated_cost", {
        amount: formatCost(costUsd, locale),
      })
    : t("backlog.usage.no_cost");

  if (!tokens) {
    return <div className="task-usage">{t("backlog.usage.unreported")} · {cost}</div>;
  }

  const { cacheWrite, cacheRead } = splitCache(tokens);
  const number = new Intl.NumberFormat(locale);
  return (
    <div className="task-usage tnum">
      <details>
        <summary>
          {t("backlog.usage.fresh", { tokens: formatCompactTokens(freshTokens(tokens), locale) })}
          <span className="task-usage-cost">{cost}</span>
        </summary>
        <dl>
          <div><dt>{t("backlog.usage.input")}</dt><dd>{number.format(tokens.input)}</dd></div>
          <div><dt>{t("backlog.usage.output")}</dt><dd>{number.format(tokens.output)}</dd></div>
          <div><dt>{t("backlog.usage.cache_write")}</dt><dd>{number.format(cacheWrite)}</dd></div>
          <div><dt>{t("backlog.usage.cache_read")}</dt><dd>{number.format(cacheRead)}</dd></div>
        </dl>
        {t("backlog.usage.total", {
          tokens: number.format(tokens.total), runs: t("home.stats.run_count", { count: runCount }),
        })}
      </details>
      {!complete && <div>{t("backlog.usage.partial", {
        reported: number.format(reportedRuns), runs: number.format(runCount),
      })}</div>}
    </div>
  );
}

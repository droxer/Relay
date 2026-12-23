import type { TFunction } from "i18next";
import type { RuntimeSubscriptionUsage as Usage } from "relay-core";
import { useTranslation } from "react-i18next";
import { compactDate, timestampTitle } from "../../lib/workspaceFormat";

function limitLabel(minutes: number, t: TFunction) {
  if (minutes === 10_080) return t("computer.usage_weekly");
  if (minutes === 43_200) return t("computer.usage_monthly");
  if (minutes % 1_440 === 0) return t("computer.usage_days", { count: minutes / 1_440 });
  if (minutes % 60 === 0) return t("computer.usage_hours", { count: minutes / 60 });
  return t("computer.usage_minutes", { count: minutes });
}

export function RuntimeSubscriptionUsage({ usage, t }: { usage?: Usage; t: TFunction }) {
  const { i18n } = useTranslation();
  if (!usage?.windows.length) {
    return <p className="computer-usage-unavailable">{t("computer.usage_unavailable")}</p>;
  }

  const locale = i18n.language || "en";
  const percentFormat = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  return (
    <div className="computer-usage">
      <div className="computer-usage-heading">
        <span className="computer-usage-title micro-label">{t("computer.usage_title")}</span>
        <time className="computer-usage-checked muted-meta" dateTime={usage.checkedAt} title={timestampTitle(usage.checkedAt, locale)}>
          {t("computer.usage_checked", { time: compactDate(usage.checkedAt, locale) })}
        </time>
      </div>
      <ul className="computer-usage-windows">
        {usage.windows.map(({ group, minutes, resetsAt, usedPercent }, index) => {
          const limit = limitLabel(minutes, t);
          const label = group ? t("computer.usage_group_limit", { group, limit }) : limit;
          const used = t("computer.usage_percent", { percent: percentFormat.format(usedPercent / 100) });
          const meterTone = usedPercent >= 100 ? "full" : usedPercent >= 85 ? "near" : undefined;
          const valueTone = meterTone ?? (usedPercent === 0 ? "idle" : undefined);
          return (
            <li key={`${group ?? ""}-${minutes}-${index}`} className="computer-usage-window">
              <div className="computer-usage-value">
                <span className="computer-usage-label">{label}</span>
                <span className="computer-usage-percent tnum" data-tone={valueTone}>{used}</span>
              </div>
              <meter
                className="computer-usage-meter"
                min={0}
                max={100}
                value={usedPercent}
                aria-label={label}
                aria-valuetext={used}
                data-tone={meterTone}
              />
              {resetsAt ? (
                <time className="computer-usage-reset muted-meta" dateTime={resetsAt} title={timestampTitle(resetsAt, locale)}>
                  {t("computer.usage_reset", { time: compactDate(resetsAt, locale) })}
                </time>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

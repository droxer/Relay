"use client";

import { type CSSProperties, type PointerEvent, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { HomeTokenStats } from "../../api-client/home";
import { formatChartDate } from "../../lib/chartDate";
import { formatCompact } from "../../lib/compactNumber";
import { chartLabelIndices, niceTokenScale } from "../../lib/homeStats";

export interface HomeTokenChartProps {
  tokens: HomeTokenStats | undefined;
  isLoading: boolean;
  unreported: number;
}

const EMPTY_BUCKETS = [] as const;

export function HomeTokenChart({ tokens, isLoading, unreported }: HomeTokenChartProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "en";
  const [activeBucket, setActiveBucket] = useState<{ date: string; size: HomeTokenStats["bucketSize"] } | null>(null);

  const daily = tokens?.daily ?? EMPTY_BUCKETS;
  const bucketSize = tokens?.bucketSize ?? "day";
  const scale = useMemo(
    () => niceTokenScale(daily.map((day) => day.fresh), 4),
    [daily],
  );
  const wideLabels = useMemo(
    () => new Set(chartLabelIndices(daily.length, 6)),
    [daily.length],
  );
  const narrowLabels = useMemo(
    () => new Set(daily.length > 3
      ? [0, Math.floor(daily.length / 2), daily.length - 1]
      : chartLabelIndices(daily.length, 3)),
    [daily.length],
  );

  const buckets = useMemo(() => daily.map(day => {
    const dateLabel = formatChartDate(day.date, locale, bucketSize);
    const readout = t("home.stats.chart_day_readout", {
      date: dateLabel,
      fresh: formatCompact(day.fresh, locale),
      input: formatCompact(day.input, locale),
      output: formatCompact(day.output, locale),
    });
    return { ...day, dateLabel, readout };
  }), [daily, locale, bucketSize, t]);

  const activeDay = activeBucket?.size === bucketSize
    ? buckets.find(day => day.date === activeBucket.date)
    : undefined;

  function inspectPointer(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (!width || !daily.length) return;
    const index = Math.floor((event.clientX - left) * daily.length / width);
    const day = buckets[Math.max(0, Math.min(index, daily.length - 1))];
    if (day !== activeDay) setActiveBucket({ date: day.date, size: bucketSize });
  }

  const formatTick = (value: number) => (value === 0 ? "0" : formatCompact(value, locale));

  const headerNote = activeDay
    ? activeDay.readout
    : tokens && tokens.cacheRead > 0
      ? t("home.stats.chart_cache_note", { cacheRead: formatCompact(tokens.cacheRead, locale) })
      : tokens
        ? t("home.stats.chart_fresh_note")
        : null;

  const ticksDesc = [...scale.ticks].reverse();

  return (
    <section className="home-card home-chart-card" aria-labelledby="home-token-chart-title">
      <header className="home-card-header">
        <div className="home-card-heading">
          <h3 id="home-token-chart-title" className="home-card-title section-title">{t("home.stats.chart_title")}</h3>
        </div>
        <span className="home-card-note tnum" title={headerNote ?? undefined}>{headerNote}</span>
      </header>

      {isLoading && !tokens ? (
        <div className="home-chart-skeleton" role="status" aria-live="polite" aria-busy="true">
          <span className="sr-only">{t("home.plan.loading")}</span>
        </div>
      ) : (
        <>
          <div className="home-chart-body">
            <div
              className="home-chart-frame"
              role="group"
              aria-label={t("home.stats.chart_aria")}
            >
              <div className="home-chart-yaxis" aria-hidden="true">
                {ticksDesc.map((tick) => (
                  <span key={tick} className="home-chart-tick tnum">{formatTick(tick)}</span>
                ))}
              </div>

              <div style={{ "--home-buckets": daily.length } as CSSProperties} className="home-chart-main flex min-w-0 flex-col gap-(--sp-2)">
                <div className="home-chart-plot">
                  <div className="home-chart-grid" aria-hidden="true">
                    {ticksDesc.map((tick) => (
                      <span
                        key={tick}
                        className={tick === 0 ? "home-chart-baseline" : "home-chart-gridline"}
                      />
                    ))}
                  </div>
                  <div
                    className="home-chart-bars"
                    onPointerDown={event => {
                      event.currentTarget.setPointerCapture(event.pointerId);
                      inspectPointer(event);
                    }}
                    onPointerMove={inspectPointer}
                    onPointerLeave={event => {
                      if (event.pointerType === "mouse") setActiveBucket(null);
                    }}
                  >
                    {buckets.map((day) => {
                      const ratio = scale.max > 0 ? Math.min(1, day.fresh / scale.max) : 0;
                      const isActive = activeDay?.date === day.date;
                      const isDimmed = !!activeDay && !isActive;
                      const inspect = () => setActiveBucket({ date: day.date, size: bucketSize });
                      return (
                        <button
                          key={day.date}
                          type="button"
                          className="home-chart-col"
                          aria-label={day.readout}
                          aria-pressed={isActive}
                          onFocus={inspect}
                          onBlur={() => setActiveBucket(null)}
                          onClick={inspect}
                        >
                          {day.fresh > 0 ? (
                            <span
                              className="home-chart-bar"
                              style={{ height: `${Math.max(2, ratio * 100)}%` }}
                              data-active={isActive ? "true" : undefined}
                              data-dim={isDimmed ? "true" : undefined}
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {daily.length > 0 ? (
                  <div className="home-chart-xaxis" aria-hidden="true">
                    {buckets.map((day, index) => {
                      const showWide = wideLabels.has(index);
                      const showNarrow = narrowLabels.has(index);
                      const edge = daily.length === 1 ? undefined : index === 0 ? "start" : index === daily.length - 1 ? "end" : undefined;
                      return (
                        <span
                          key={day.date}
                          className="home-chart-axis"
                          data-wide={showWide ? "true" : undefined}
                          data-narrow={showNarrow ? "true" : undefined}
                          data-edge={edge}
                        >
                          {showWide || showNarrow ? day.dateLabel : ""}
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </div>
            {tokens && !tokens.available ? (
              <p className="home-chart-empty-note">{t("home.stats.chart_empty")}</p>
            ) : null}
          </div>
          {tokens && (tokens.available || unreported > 0) ? (
            <footer className="home-chart-footer tnum">
              {tokens.available && (
                <>
                  <span>{t("home.stats.chart_breakdown_input", { count: formatCompact(tokens.input, locale) })}</span>
                  <span>{t("home.stats.chart_breakdown_output", { count: formatCompact(tokens.output, locale) })}</span>
                  <span>{t("home.stats.chart_breakdown_cache_write", { count: formatCompact(tokens.cacheWrite, locale) })}</span>
                </>
              )}
              {unreported > 0 && <span>{t("home.stats.tokens_unreported", { count: unreported })}</span>}
            </footer>
          ) : null}
        </>
      )}
    </section>
  );
}

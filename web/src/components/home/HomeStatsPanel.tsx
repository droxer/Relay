"use client";

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { HomeStatsPeriod, HomeStatsResponse } from "../../api-client/home";
import { formatCompact } from "../../lib/compactNumber";
import { formatStatsWindow, HOME_STATS_PERIODS, summarizeTopRuntimes } from "../../lib/homeStats";
import { ChevronDownIcon, ICON } from "../icons";
import { HomeLink } from "./HomePanels";
import { HomeTokenChart } from "./HomeTokenChart";

export interface HomeStatsPanelProps {
  period: HomeStatsPeriod;
  onPeriodChange: (period: HomeStatsPeriod) => void;
  stats: HomeStatsResponse | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  onRetry: () => void;
  tasksHref: string;
  threadsHref: string;
  onOpenTasks: () => void;
  onOpenThreads: () => void;
}

export function HomeStatsPanel({
  period,
  onPeriodChange,
  stats,
  isLoading,
  isFetching,
  isError,
  onRetry,
  tasksHref,
  threadsHref,
  onOpenTasks,
  onOpenThreads,
}: HomeStatsPanelProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "en";

  const topRuntimes = useMemo(
    () => (stats ? summarizeTopRuntimes(stats.runs.runtimes, locale) : null),
    [stats, locale],
  );
  const windowLabel = useMemo(
    () => (stats ? formatStatsWindow(stats.startDate, stats.endDate, locale) : null),
    [stats, locale],
  );

  const tasksMeta = stats
    ? period === "all"
      ? t("home.stats.tasks_meta_all", {
          open: formatCompact(stats.tasks.open, locale),
          inProgress: formatCompact(stats.tasks.inProgress, locale),
        })
      : t("home.stats.tasks_meta", {
          created: formatCompact(stats.tasks.created, locale),
          open: formatCompact(stats.tasks.open, locale),
        })
    : null;

  const conversationsMeta = stats
    ? t("home.stats.conversations_meta", {
        project: formatCompact(stats.conversations.projectChats, locale),
        standalone: formatCompact(stats.conversations.standaloneChats, locale),
      })
    : null;

  const runsMeta = stats
    ? topRuntimes && topRuntimes.items.length > 0
      ? [
          ...topRuntimes.items.map((item) => `${item.label} ${item.formatted}`),
          ...(topRuntimes.remainingRuns > 0
            ? [t("home.stats.runs_more", { count: topRuntimes.remainingRuns })]
            : []),
        ].join(" · ")
      : stats.runs.total === 0
        ? t("home.stats.no_runs")
        : t("home.stats.runs_activity_meta", {
            task: formatCompact(stats.conversations.taskRuns, locale),
            automation: formatCompact(stats.conversations.automationRuns, locale),
          })
    : null;

  const hasTokenCounts = Boolean(stats && (stats.tokens.fresh > 0 || stats.tokens.cacheRead > 0));
  const tokensMeta = stats
    ? hasTokenCounts
      ? t("home.stats.tokens_meta", {
          input: formatCompact(stats.tokens.input, locale),
          output: formatCompact(stats.tokens.output, locale),
        })
      : stats.runs.unreported > 0
        ? t("home.stats.tokens_unreported", { count: stats.runs.unreported })
        : t("home.stats.tokens_empty")
    : null;

  const tokenTitle = stats && hasTokenCounts
    ? t("home.stats.tokens_tooltip", {
        input: formatCompact(stats.tokens.input, locale),
        output: formatCompact(stats.tokens.output, locale),
        cacheWrite: formatCompact(stats.tokens.cacheWrite, locale),
        cacheRead: formatCompact(stats.tokens.cacheRead, locale),
      })
    : undefined;

  const renderValue = (value: number | undefined) => {
    if (value !== undefined) {
      return <span className="home-stat-value tnum">{formatCompact(value, locale)}</span>;
    }
    if (isLoading) {
      return <span className="home-stat-skeleton" aria-hidden="true" />;
    }
    return <span className="home-stat-missing" aria-label={t("home.stats.unavailable")}>—</span>;
  };

  const threadsLink = { href: threadsHref, onOpen: onOpenThreads };
  const metrics = [
    {
      label: t("home.stats.tasks_completed"),
      value: stats?.tasks.completed,
      meta: tasksMeta,
      link: { href: tasksHref, onOpen: onOpenTasks },
    },
    { label: t("home.stats.conversations"), value: stats?.conversations.chats, meta: conversationsMeta, link: threadsLink },
    { label: t("home.stats.agent_runs"), value: stats?.runs.total, meta: runsMeta, link: threadsLink },
    { label: t("home.stats.tokens"), value: stats?.tokens.fresh, meta: tokensMeta, title: tokenTitle },
  ];

  return (
    <details className="home-stats-band">
      <summary className="home-stats-summary">
        <span className="home-stats-heading">
          <span className="home-section-title">{t("home.stats.title")}</span>
          <span className="home-section-count meta-text tnum">{windowLabel ?? t(`home.stats.period_${stats?.period ?? period}`)}</span>
        </span>
        <ChevronDownIcon className="home-stats-chevron" size={ICON.sm} aria-hidden="true" />
        {stats ? (
          <span className="home-stats-preview">
            {metrics.map(({ label, value }) => (
              <span key={label}>
                {label} <strong className="tnum">{value === undefined ? "—" : formatCompact(value, locale)}</strong>
              </span>
            ))}
          </span>
        ) : isError ? (
          <span className="home-stats-preview">{t("home.stats.unavailable")}</span>
        ) : null}
      </summary>
      <div className="home-stats-content">
        <div
          className="home-stats-periods"
          role="group"
          aria-label={t("home.stats.period_label")}
        >
          {HOME_STATS_PERIODS.map((option) => (
            <button
              key={option}
              type="button"
              className="home-stats-period"
              aria-pressed={period === option}
              onClick={() => onPeriodChange(option)}
            >
              {t(`home.stats.period_${option}`)}
            </button>
          ))}
        </div>
        {isError && !stats ? (
          <div className="home-stats-error" role="status">
            <span>{t("home.stats.error")}</span>
            <Button type="button" variant="ghost" size="dense" onClick={onRetry}>
              {t("home.plan.retry")}
            </Button>
          </div>
        ) : (
          <>
            <div
              className="home-stats-row"
              data-updating={isFetching && stats ? "true" : undefined}
              aria-busy={isLoading && !stats ? "true" : undefined}
            >
              {isLoading && !stats ? (
                <span className="sr-only" role="status" aria-live="polite">{t("home.plan.loading")}</span>
              ) : null}
              {metrics.map(({ label, value, meta, link, title }) => {
                const content = (
                  <>
                    <span className="home-stat-label secondary-label">{label}</span>
                    {renderValue(value)}
                    <span className="home-stat-meta meta-text wrap-anywhere">
                      {meta ?? (isLoading ? <span className="home-stat-meta-skeleton" aria-hidden="true" /> : null)}
                    </span>
                  </>
                );
                return link
                  ? <HomeLink key={label} className="home-stat" {...link}>{content}</HomeLink>
                  : <div key={label} className="home-stat" title={title}>{content}</div>;
              })}
            </div>
            <HomeTokenChart tokens={stats?.tokens} isLoading={isLoading} />
          </>
        )}
      </div>
    </details>
  );
}

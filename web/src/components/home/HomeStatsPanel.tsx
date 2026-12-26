"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { HomeStatsPeriod } from "../../api-client/home";
import { formatCompact } from "../../lib/compactNumber";
import { formatStatsWindow, HOME_STATS_PERIODS } from "../../lib/homeStats";
import { useHomeStats } from "../../hooks/useHomeStats";
import { runtimeLabel } from "../../lib/runtimeLabel";
import { HomeRuntimeDistribution } from "./HomeRuntimeDistribution";
import { HomeLink } from "./HomePanels";
import { HomeTokenChart } from "./HomeTokenChart";

export interface HomeStatsPanelProps {
  readyRuntimes: string[];
  tasksHref: string;
  threadsHref: string;
  onOpenTasks: () => void;
  onOpenThreads: () => void;
}

export function HomeStatsPanel({
  readyRuntimes,
  tasksHref,
  threadsHref,
  onOpenTasks,
  onOpenThreads,
}: HomeStatsPanelProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "en";

  const [period, setPeriod] = useState<HomeStatsPeriod>("week");
  const [runtime, setRuntime] = useState<string>();
  const { data: stats, isLoading, isFetching, isError, refetch } = useHomeStats(period, runtime);
  const choices = new Set(stats?.runs.runtimes.flatMap(row => row.agent ? [row.agent] : []));
  for (const agent of readyRuntimes) choices.add(agent);
  if (runtime) choices.add(runtime);
  const windowLabel = formatStatsWindow(stats?.startDate, stats?.endDate, locale);

  const tasksMeta = stats
    ? stats.period === "all"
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

  const runsMeta = stats && (stats.runtime
    ? runtimeLabel(stats.runtime)
    : t("home.stats.runs_activity_meta", {
        task: formatCompact(stats.conversations.taskRuns, locale),
        automation: formatCompact(stats.conversations.automationRuns, locale),
      }));

  const tokensMeta = stats && (
    <>
      {stats.tokens.available ? t("home.stats.tokens_meta", {
        input: formatCompact(stats.tokens.input, locale),
        output: formatCompact(stats.tokens.output, locale),
      }) : !stats.runs.unreported && t("home.stats.tokens_empty")}
      {stats.runs.unreported > 0 && <span className="block">{t("home.stats.tokens_unreported", { count: stats.runs.unreported })}</span>}
    </>
  );

  const tokenTitle = stats?.tokens.available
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
    return <span className="body-hint" aria-label={t("home.stats.unavailable")}>—</span>;
  };

  const threadsLink = { href: threadsHref, onOpen: onOpenThreads };
  const metrics = [
    {
      label: t("home.stats.tasks_completed"),
      value: stats?.tasks.completed,
      meta: tasksMeta, global: true,
      link: { href: tasksHref, onOpen: onOpenTasks },
    },
    { label: t("home.stats.conversations"), value: stats?.conversations.chats, meta: conversationsMeta, global: true, link: threadsLink },
    { label: t("home.stats.agent_runs"), value: stats?.runs.total, meta: runsMeta, link: threadsLink },
    { label: t("home.stats.tokens"), value: stats && stats.runs.total > 0 && !stats.runs.reported ? undefined : stats?.tokens.fresh, meta: tokensMeta, title: tokenTitle },
  ];

  return (
    <section id="home-usage-section" aria-labelledby="home-usage-section-title" tabIndex={-1}>
      <header className="home-stats-heading inline-cluster">
        <h2 className="section-title" id="home-usage-section-title">{t("home.stats.title")}</h2>
        <span className="meta-text tnum">{windowLabel ?? t(`home.stats.period_${stats?.period ?? period}`)}</span>
      </header>
      <div className="home-filters inline-cluster">
        <div
          className="home-stats-periods tnum"
          role="group"
          aria-label={t("home.stats.period_label")}
        >
          {HOME_STATS_PERIODS.map((option) => (
            <button
              key={option}
              type="button"
              className="home-stats-period"
              aria-pressed={period === option}
              onClick={() => setPeriod(option)}
            >
              {t(`home.stats.period_${option}`)}
            </button>
          ))}
        </div>
        <div className="home-runtime-options inline-cluster" role="group" aria-label="Agent Runtime">
          {[undefined, ...choices].map(agent => (
            <button key={agent ?? ""} type="button" className="home-stats-period"
              aria-pressed={runtime === agent} onClick={() => setRuntime(agent)}>
              {agent ? runtimeLabel(agent) : t("home.stats.all_runtimes")}
            </button>
          ))}
        </div>
      </div>
      <div data-updating={isFetching && stats ? "true" : undefined} aria-busy={isFetching}>
        {isError ? (
          <div className="home-stats-error" role="status">
            <span>{t("home.stats.error")}</span>
            <Button type="button" variant="ghost" size="dense" onClick={() => void refetch()}>
              {t("home.plan.retry")}
            </Button>
          </div>
        ) : (
          <>
            <div className="home-stats-row">
              {isLoading && !stats ? (
                <span className="sr-only" role="status" aria-live="polite">{t("home.plan.loading")}</span>
              ) : null}
              {metrics.map(({ label, value, meta, link, title, global }) => {
                const content = (
                  <>
                    <span className="home-stat-label secondary-label">{label}{global && stats?.runtime ? <small> · {t("home.stats.global")}</small> : null}</span>
                    {renderValue(value)}
                    <span className="home-stat-meta tnum meta-text wrap-anywhere">
                      {meta ?? (isLoading ? <span className="home-stat-meta-skeleton" aria-hidden="true" /> : null)}
                    </span>
                  </>
                );
                return link
                  ? <HomeLink key={label} className="home-stat" {...link}>{content}</HomeLink>
                  : <div key={label} className="home-stat" title={title}>{content}</div>;
              })}
            </div>
            <div className="home-usage-charts">
              <HomeTokenChart tokens={stats?.tokens} isLoading={isLoading} />
              <HomeRuntimeDistribution rows={stats?.runs.runtimes} runtime={runtime} onSelect={setRuntime} />
            </div>
          </>
        )}
      </div>
    </section>
  );
}

"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { HomeItem, HomeTier } from "../../lib/homeQueue";
import { HomeQueueItem, type HomeQueueItemProps } from "./HomeQueueItem";
import { homeFocusItem } from "../../lib/homePlan";
import { CardHeader, HomeLink } from "./HomePanels";
import { ShowAllToggle } from "./HomePlanningPanels";
import type { HomeActions } from "./useHomeActions";

export interface HomeQueueProps {
  items: readonly HomeItem[];
  runningPanel?: ReactNode;
  readyFocus?: ReactNode;
  actions: HomeActions;
  agentName: HomeQueueItemProps["agentName"];
  projectName: HomeQueueItemProps["projectName"];
  sinceLabel: (iso: string) => string;
  hrefFor: (item: HomeItem) => string;
  onOpen: (item: HomeItem) => void;
  /** Tasks' `needs_me` queue: the list this one is drawn from. */
  needsMeHref: string;
  onOpenNeedsMe: () => void;
}

const PREVIEW = 5;

export function HomeQueue({ items, runningPanel, readyFocus, actions, agentName, projectName, sinceLabel, hrefFor, onOpen, needsMeHref, onOpenNeedsMe }: HomeQueueProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const live = useMemo(() => items.filter((item) => !resolved.has(`${item.key}@${item.stamp}`)), [items, resolved]);
  const focus = homeFocusItem(live);
  const lead = Boolean(runningPanel) && focus?.tier === "paused";
  const shown = live.filter(item => item.key !== focus?.key);
  const bands = bandsOf(expanded ? shown : shown.slice(0, PREVIEW));
  const count = lead ? shown.length : live.length;
  const renderItem = (item: HomeItem) => (
    <HomeQueueItem
      key={item.key}
      item={item}
      primary={item === focus}
      actions={actions}
      agentName={agentName}
      projectName={projectName}
      since={sinceLabel(item.since)}
      href={hrefFor(item)}
      onOpen={() => onOpen(item)}
      onResolved={() => setResolved(current => new Set([...current, `${item.key}@${item.stamp}`]))}
      onRestored={() => setResolved(current => {
        const next = new Set(current);
        next.delete(`${item.key}@${item.stamp}`);
        return next;
      })}
    />
  );
  const action = focus ? (
    <div className="home-focus">
      <h3 className="sr-only">{t("home.plan.start_here")}</h3>
      <ul className="home-items m-0 p-0 list-none">
        {renderItem(focus)}
      </ul>
    </div>
  ) : readyFocus;

  return (
    <>
      {lead && (
        <section className="home-card" id="home-attention" tabIndex={-1} aria-labelledby="home-decision-title">
          <CardHeader id="home-decision-title" title={t("home.decision")} />
          {action}
        </section>
      )}
      {runningPanel}
      <section className="home-card home-queue" id={lead ? undefined : "home-attention"} tabIndex={-1} aria-labelledby="home-queue-title">
        <CardHeader
          id="home-queue-title"
          title={t("home.up_next")}
          count={count || undefined}
          more={<HomeLink className="home-link" href={needsMeHref} onOpen={onOpenNeedsMe}>{t("home.all_needs_me")}</HomeLink>}
        />
        {!lead && action}
        <div className="home-card-body">
          {bands.length === 0 ? (
            focus || readyFocus ? (
              <p className={lead ? "home-card-empty" : "sr-only"} role="status">{t("home.plan.no_other_items")}</p>
            ) : (
              <div className="home-clear" role="status">
                <p className="home-clear-body">{t("home.clear_body")}</p>
              </div>
            )
          ) : (
            bands.map(({ tier, members }) => (
              <div key={tier} className="home-band" data-tier={tier} role="group" aria-labelledby={`home-band-${tier}`}>
                <h3 id={`home-band-${tier}`} className="home-band-title">{t(`home.tier.${tier}`)}</h3>
                <ul className="home-items m-0 p-0 list-none">
                  {members.map(renderItem)}
                </ul>
              </div>
            ))
          )}
          {shown.length > PREVIEW ? <ShowAllToggle count={shown.length} expanded={expanded} onToggle={() => setExpanded(!expanded)} /> : null}
        </div>
      </section>
    </>
  );
}

function bandsOf(items: readonly HomeItem[]): { tier: HomeTier; members: HomeItem[] }[] {
  const bands: { tier: HomeTier; members: HomeItem[] }[] = [];
  for (const item of items) {
    const last = bands.at(-1);
    if (last?.tier === item.tier) {
      bands[bands.length - 1] = { tier: last.tier, members: [...last.members, item] };
    } else {
      bands.push({ tier: item.tier, members: [item] });
    }
  }
  return bands;
}

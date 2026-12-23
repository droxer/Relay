"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { HomeItem, HomeTier } from "../../lib/homeQueue";
import { HomeQueueItem, type HomeQueueItemProps } from "./HomeQueueItem";
import { homeFocusItem } from "../../lib/homePlan";
import { HomeLink } from "./HomePanels";
import { ShowAllToggle } from "./HomePlanningPanels";
import type { HomeActions } from "./useHomeActions";

export interface HomeQueueProps {
  items: readonly HomeItem[];
  readyFocus?: ReactNode;
  contextLinks?: ReactNode;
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

/** "Up next": the ranked queue inside one flat tonal card. The leading focus
 *  item sits at the top above a hairline divider with the screen's one primary
 *  action button; remaining items follow in priority bands. */
export function HomeQueue({ items, readyFocus, contextLinks, actions, agentName, projectName, sinceLabel, hrefFor, onOpen, needsMeHref, onOpenNeedsMe }: HomeQueueProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const live = useMemo(() => items.filter((item) => !resolved.has(`${item.key}@${item.stamp}`)), [items, resolved]);
  const focus = homeFocusItem(live);
  const remaining = live.filter(item => item.key !== focus?.key);
  const shown = remaining;
  const bands = bandsOf(expanded ? shown : shown.slice(0, PREVIEW));

  return (
    <section className="home-card home-queue" aria-labelledby="home-queue-title">
      <header className="home-card-header">
        <div className="home-card-heading">
          <h2 id="home-queue-title" className="home-card-title section-title">{t("home.up_next")}</h2>
          {live.length > 0 ? <span className="home-section-count meta-text tnum">{live.length}</span> : null}
        </div>
        <HomeLink className="home-link" href={needsMeHref} onOpen={onOpenNeedsMe}>{t("home.all_needs_me")}</HomeLink>
      </header>
      {focus ? (
        <div className="home-focus">
          <h3 className="sr-only">{t("home.plan.start_here")}</h3>
          <ul className="home-items m-0 p-0 list-none">
            <HomeQueueItem
              item={focus} primary actions={actions} agentName={agentName} projectName={projectName}
              since={sinceLabel(focus.since)} href={hrefFor(focus)} onOpen={() => onOpen(focus)}
              onResolved={() => setResolved(current => new Set([...current, `${focus.key}@${focus.stamp}`]))}
            />
          </ul>
        </div>
      ) : readyFocus}
      {contextLinks}
      <div className="home-card-body">
        {bands.length === 0 ? (
          focus || readyFocus ? (
            <p className="sr-only" role="status">{t("home.plan.no_other_items")}</p>
          ) : (
            <div className="home-clear" role="status">
              <p className="home-clear-title">{t("home.clear_title")}</p>
              <p className="home-clear-body">{t("home.clear_body")}</p>
            </div>
          )
        ) : (
          bands.map(({ tier, members }) => (
            <div key={tier} className="home-band" data-tier={tier} role="group" aria-labelledby={`home-band-${tier}`}>
              <h3 id={`home-band-${tier}`} className="home-band-title">{t(`home.tier.${tier}`)}</h3>
              <ul className="home-items m-0 p-0 list-none">
                {members.map((item) => (
                  <HomeQueueItem
                    key={item.key}
                    item={item}
                    actions={actions}
                    agentName={agentName}
                    projectName={projectName}
                    since={sinceLabel(item.since)}
                    href={hrefFor(item)}
                    onOpen={() => onOpen(item)}
                    onResolved={() => setResolved((current) => new Set([...current, `${item.key}@${item.stamp}`]))}
                  />
                ))}
              </ul>
            </div>
          ))
        )}
        {shown.length > PREVIEW ? <ShowAllToggle count={shown.length} expanded={expanded} onToggle={() => setExpanded(!expanded)} /> : null}
      </div>
    </section>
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

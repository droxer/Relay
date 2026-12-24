"use client";

import { useTranslation } from "react-i18next";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { SectionNav, type SectionNavItem } from "../SectionNav";
import {
  ActionStart,
  AdminInbox,
  IdentityUser,
  NavBacklog,
  StatusCancelled,
  StatusError,
  StatusOk,
  StatusOverdue,
} from "../icons";
import { ISSUE_QUEUES, type IssueQueue } from "../../lib/issueQueues";

/* Queues are destinations a triager works through, not states of one record,
   so they lead with a glyph rather than a status mark. */
const QUEUE_ICONS = {
  needs_me: IdentityUser,
  untriaged: AdminInbox,
  blocked: StatusError,
  running: ActionStart,
  overdue: StatusOverdue,
  open: NavBacklog,
  done: StatusOk,
  cancelled: StatusCancelled,
} satisfies Record<IssueQueue, SectionNavItem<IssueQueue>["Icon"]>;

/** The Issues rail: one row per queue, each with its count under the filters.
 *  The queue's one-line hint is the row's tooltip. */
export function IssueQueueNav({ value, counts, onChange, phone }: {
  phone: boolean;
  value: IssueQueue;
  counts?: Record<IssueQueue, number>;
  onChange: (queue: IssueQueue) => void;
}) {
  const { t } = useTranslation();
  const items: SectionNavItem<IssueQueue>[] = ISSUE_QUEUES.map((queue) => ({
    id: queue,
    label: t(`issues.queues.${queue}`),
    Icon: QUEUE_ICONS[queue],
    count: counts?.[queue],
    hint: t(`issues.queue_hints.${queue}`),
  }));
  const label = t("issues.queues_label");
  if (!phone) return <SectionNav items={items} value={value} onChange={onChange} label={label} />;

  return (
    <>
      <span id="issue-current-queue" className="issue-current-queue">
        {t(`issues.queues.${value}`)} <span className="tnum">{counts?.[value] ?? "—"}</span>
      </span>
      <Select value={value} onValueChange={(next) => { if (next) onChange(next); }}>
        <SelectTrigger className="issue-queue-picker" aria-label={label} aria-describedby="issue-current-queue">
          {t("issues.all_queues")}
        </SelectTrigger>
        <SelectContent align="end">
          {items.map(item => (
            <SelectItem key={item.id} value={item.id}>
              {item.label} {item.count ?? "—"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  );
}

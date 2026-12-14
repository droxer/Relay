"use client";

import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AutomationListening,
  AutomationOnDemand,
  AutomationRunning,
  AutomationScheduled,
  ICON,
  IdentityUser,
  NavAgents,
  NavBacklog,
  NavRoutine,
} from "../icons";
import { RoutineStateIcon } from "../RoutineStateIcon";
import { SectionNav, type SectionNavItem } from "../SectionNav";
import { FiltersBar, type FilterBarField } from "../FiltersBar";
import { RosterAgentMark } from "../roster/RosterOption";
import { tagFilterField } from "./tagFilterField";
import { selectionsFromState, stateFromSelections } from "../../lib/filterSelections";
import {
  ROUTINE_STATE_ORDER,
  type RoutineListState,
  type RoutineFilters,
} from "../../lib/routine";
import { TRIGGER_KINDS } from "../../lib/automationTrigger";
import type { FilterSpec } from "../../lib/urlFilters";
import type { UserAgent } from "../../types";

/* Routine board chrome — the section rail and the filter bar. Split out of
   RoutinesPage the same way BacklogChrome was split out of BacklogPage: the
   page owns state and dispatch, these own presentation.

   There is no stat bar here on purpose. It counted Enabled / Due / Running
   over a board whose rail already names every schedule state with its count
   beside it — Running was the same number twice, Enabled was all-minus-paused
   and Due was overdue-plus-due, three arithmetics of the rail's own figures
   spending a band of the surface to restate them. */

export const initialRoutineFilters: RoutineFilters = {
  trigger: "all",
  query: "",
  tag: "all",
  agent: "all",
  assignee: "",
  state: "all",
};

/* The query params the routine filter bar owns — must stay in sync with
   LIST_FILTER_PARAMS.routines in lib/appRoute.ts, which decides which of
   these survive canonicalization. */
/** The trigger filter's choices: each kind, and `none` for Run now only. */
const TRIGGER_FILTER_VALUES = [...TRIGGER_KINDS, "none"] as const;

const TRIGGER_FILTER_ICONS = {
  schedule: AutomationScheduled,
  task_event: NavBacklog,
  run_event: AutomationRunning,
  webhook: AutomationListening,
  connection: AutomationListening,
  none: AutomationOnDemand,
} as const;

export const ROUTINE_FILTER_SPEC: FilterSpec<RoutineFilters> = {
  trigger: { param: "trigger", allowed: TRIGGER_FILTER_VALUES },
  query: { param: "q" },
  tag: { param: "tag" },
  agent: { param: "agent" },
  assignee: { param: "assignee" },
  state: { param: "state", allowed: ROUTINE_STATE_ORDER },
};

export function activeRoutineFilterCount(filters: RoutineFilters): number {
  let count = 0;
  if (filters.trigger !== "all") count += 1;
  if (filters.tag !== "all") count += 1;
  if (filters.agent !== "all") count += 1;
  if (filters.assignee.trim()) count += 1;
  return count;
}

/** A next-run instant (ISO UTC) in the viewer's zone, or "—" when none. */
export function formatNextRunAt(value: string | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

/* Date-only values ("2026-07-19") parse as UTC midnight; construct a local
   date so the rendered day does not shift with the viewer's timezone. */
export function formatNextRunDate(value: string): string {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

const ROUTINE_BAR_KEYS = ["trigger", "tag", "agent", "assignee"] as const;

export function RoutineFiltersBar({ filters, agents, tags = [], onChange, sortMenu, includeState = false }: { includeState?: boolean; filters: RoutineFilters; agents: UserAgent[]; tags?: readonly string[]; onChange: (next: RoutineFilters) => void; sortMenu?: ReactNode }) {
  const { t } = useTranslation();
  const keys: readonly (keyof RoutineFilters)[] = includeState ? ["state", ...ROUTINE_BAR_KEYS] : ROUTINE_BAR_KEYS;
  const fields = useMemo<FilterBarField[]>(() => [
    ...(includeState ? [{ id: "state", label: t("routine.state"), kind: "select" as const, icon: <AutomationRunning size={ICON.sm} />,
      options: ROUTINE_STATE_ORDER.map((state) => ({ value: state, label: t(`routine.states.${state}`), icon: <RoutineStateIcon state={state} /> })) }] : []),
    { id: "trigger", label: t("automation.trigger"), kind: "select", icon: <NavRoutine size={ICON.sm} />,
      options: TRIGGER_FILTER_VALUES.map((kind) => {
        const TriggerIcon = TRIGGER_FILTER_ICONS[kind];
        return { value: kind, label: t(`automation.kinds.${kind}`), icon: <TriggerIcon size={ICON.sm} /> };
      }) },
    ...[tagFilterField(tags, filters.tag, t("tags.label"))].filter((field) => field !== null),
    { id: "agent", label: t("backlog.agent"), kind: "select", icon: <NavAgents size={ICON.sm} />,
      options: agents.map((agent) => ({ value: agent.id, label: agent.displayName, icon: <RosterAgentMark agent={agent} /> })) },
    { id: "assignee", label: t("backlog.assignee_filter"), kind: "text", icon: <IdentityUser size={ICON.sm} /> },
  ], [agents, tags, filters.tag, t, includeState]);

  return (
    <FiltersBar
      ariaLabel={t("routine.filters")}
      searchName="routine-query"
      searchLabel={t("routine.search")}
      query={filters.query}
      onQueryChange={(query) => onChange({ ...filters, query })}
      fields={fields}
      selections={selectionsFromState(filters, keys)}
      onSelectionsChange={(next) => onChange({ ...filters, ...stateFromSelections(next, keys, ["assignee"]) } as RoutineFilters)}
      /* Project lists own state here; standalone boards keep the section
         selected in their rail when the other filters are cleared. */
      onClear={() => onChange({ ...initialRoutineFilters, state: includeState ? "all" : filters.state })}
      trailing={sortMenu}
    />
  );
}

/** The rail's own vocabulary: every schedule state, under an "all" section. */
type RoutineSection = "all" | RoutineListState;

/**
 * The routine board's section rail — schedule health as a list of
 * destinations beside the board, in the shared `SectionNav` grammar.
 *
 * It is the ONE control for this dimension now. Schedule health used to be a
 * select in the filter bar AND the bands the list grouped on AND a sort
 * column, three grammars for one question; the rail replaced the first two.
 * It writes `filters.state`, so the section is `?state=` in the URL and a
 * link still lands where it says.
 */
export function RoutineStateNav({
  value,
  counts,
  total,
  onChange,
}: {
  value: RoutineSection;
  counts?: Record<RoutineListState, number>;
  total?: number;
  onChange: (next: RoutineSection) => void;
}) {
  const { t } = useTranslation();
  const items: SectionNavItem<RoutineSection>[] = [
    { id: "all", label: t("routine.all_states"), mark: <RoutineStateIcon state="all" />, count: total },
    ...ROUTINE_STATE_ORDER.map((state) => ({
      id: state,
      label: t(`routine.states.${state}`),
      mark: <RoutineStateIcon state={state} empty={counts !== undefined && (counts[state] ?? 0) === 0} />,
      count: counts ? counts[state] ?? 0 : undefined,
    })),
  ];

  return (
    <SectionNav
      items={items}
      value={value}
      onChange={onChange}
      label={t("routine.state")}
    />
  );
}

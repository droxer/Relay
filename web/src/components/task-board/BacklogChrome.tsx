"use client";

import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type AgentTeam, type UserAgent, type TaskStatus } from "../../types";
import {
  ActionCalendar,
  FilterAssignment,
  FilterPriority,
  FilterSource,
  ICON,
  IdentityUser,
  NavAgents,
  NavBacklog,
  NavRoutine,
  NavTeams,
  StatusOverdue,
  ViewBoard,
  ViewList,
} from "../icons";
import { TASK_PRIORITIES, TASK_STATUSES, type BacklogFilters } from "../../lib/backlog";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { PHONE_QUERY } from "../MobileTopbarSlot";
import { FiltersBar, type FilterBarField } from "../FiltersBar";
import { RosterAgentMark, RosterTeamMark } from "../roster/RosterOption";
import { tagFilterField } from "./tagFilterField";
import { selectionsFromState, stateFromSelections } from "../../lib/filterSelections";
import { SectionNav, type SectionNavItem } from "../SectionNav";
import { TaskStatusIcon } from "../TaskStatusIcon";
import { TASK_FLOW_STAGES, type TaskWorkflowStage } from "../../lib/taskFlow";

import { initialFilters, type BacklogView } from "./backlogVocabulary";

/**
 * The board's chrome, as against its records: the status sections, the filter
 * bar, and the board/list view toggle. The metrics live on the project's
 * Dashboard tab. Split out of a 971-line BacklogPage.tsx.
 */

export function formatDueDate(
  value: string,
  { omitCurrentYear = false }: { omitCurrentYear?: boolean } = {},
): string {
  // Date-only values ("2026-07-19") parse as UTC midnight; construct a local
  // date so the rendered day does not shift with the viewer's timezone.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  // A compact surface (the board tile) states the year only when it is not
  // this one, so a date from another year is never mistaken for this year's.
  const showYear = !omitCurrentYear || date.getFullYear() !== new Date().getFullYear();
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    year: showYear ? "numeric" : undefined,
    month: "short",
    day: "numeric",
  }).format(date);
}
/** The project filter on the cross-project Tasks page. */
interface ExtraBacklogFilter {
  field: FilterBarField;
  value: string;
  onChange: (value: string) => void;
}

/* The bar's fields, as the page state names them. "all" is how the state
   says "not filtering"; the chips say it by having no chip. */
const BACKLOG_BAR_KEYS = ["priority", "tag", "due", "agent", "team", "assignment", "assignee", "source"] as const;

export function BacklogFiltersBar({
  sortMenu,
  extraField,
  filters,
  agents,
  teams,
  tags = [],
  showSource = true,
  includeStatus = false,
  onChange,
  actions,
}: {
  filters: BacklogFilters;
  agents: UserAgent[];
  teams: AgentTeam[];
  /** Every tag on the page's tasks; the tag filter offers these. */
  tags?: readonly string[];
  /** Whether to offer the direct/automation source filter; a project board, which never lists automation runs, turns it off. */
  showSource?: boolean;
  includeStatus?: boolean;
  onChange: (next: BacklogFilters) => void;
  /** The narrow-width sort control; see SortMenu. */
  sortMenu?: ReactNode;
  /** The page's own controls riding the toolbar (the board's view toggle and
   *  create). Unlike `sortMenu`, never folded behind the phone's Display menu:
   *  they portal on into the top bar from here. */
  actions?: ReactNode;
  extraField?: ExtraBacklogFilter;
}) {
  const { t } = useTranslation();
  const extraFilterField = extraField?.field;
  const keys: readonly (keyof BacklogFilters)[] = includeStatus ? ["status", ...BACKLOG_BAR_KEYS] : BACKLOG_BAR_KEYS;
  const fields = useMemo<FilterBarField[]>(() => [
    ...(includeStatus ? [{
      id: "status", label: t("backlog.status"), kind: "select" as const,
      icon: <NavBacklog size={ICON.sm} />,
      options: TASK_STATUSES.map((status) => ({
        value: status, label: t(`backlog.statuses.${status}`), icon: <TaskStatusIcon status={status} />,
      })),
    }] : []),
    ...(extraFilterField ? [extraFilterField] : []),
    { id: "priority", label: t("backlog.priority"), kind: "select", icon: <FilterPriority size={ICON.sm} />,
      options: TASK_PRIORITIES.map((priority) => ({ value: priority, label: t(`backlog.priorities.${priority}`) })) },
    ...[tagFilterField(tags, filters.tag, t("tags.label"))].filter((field) => field !== null),
    { id: "due", label: t("backlog.due"), kind: "select", icon: <ActionCalendar size={ICON.sm} />, options: [
      { value: "overdue", label: t("backlog.overdue"), icon: <StatusOverdue size={ICON.sm} /> },
      { value: "today", label: t("backlog.today") },
      { value: "next_week", label: t("backlog.next_week") },
      { value: "unscheduled", label: t("backlog.unscheduled") },
    ] },
    ...(agents.length > 0 || filters.agent ? [{ id: "agent", label: t("backlog.agent"), kind: "select" as const, icon: <NavAgents size={ICON.sm} />,
      options: agents.map((agent) => ({ value: agent.id, label: agent.displayName, icon: <RosterAgentMark agent={agent} /> })) }] : []),
    ...(teams.length > 0 || filters.team ? [{ id: "team", label: t("backlog.team_filter"), kind: "select" as const, icon: <NavTeams size={ICON.sm} />,
      options: teams.map((team) => ({ value: team.id, label: team.name, icon: <RosterTeamMark team={team} /> })) }] : []),
    { id: "assignment", label: t("backlog.assignment_filter"), kind: "select", icon: <FilterAssignment size={ICON.sm} />, options: [
      { value: "assigned", label: t("backlog.with_assignment") },
      { value: "unassigned", label: t("backlog.without_assignment") },
    ] },
    { id: "assignee", label: t("backlog.assignee_filter"), kind: "text", icon: <IdentityUser size={ICON.sm} /> },
    ...(showSource ? [{ id: "source", label: t("backlog.source"), kind: "select" as const, icon: <FilterSource size={ICON.sm} />, options: [
      { value: "direct", label: t("backlog.source_direct"), icon: <NavBacklog size={ICON.sm} /> },
      { value: "routine", label: t("backlog.source_routine"), icon: <NavRoutine size={ICON.sm} /> },
    ] }] : []),
  ], [agents, teams, tags, filters.tag, filters.agent, filters.team, t, extraFilterField, showSource, includeStatus]);
  const selections = {
    ...(extraField ? { [extraField.field.id]: extraField.value } : {}),
    ...selectionsFromState(filters, keys),
  };

  return (
    <FiltersBar
      ariaLabel={t("backlog.filters")}
      searchName="backlog-query"
      searchLabel={t("backlog.search")}
      query={filters.query}
      onQueryChange={(query) => onChange({ ...filters, query })}
      fields={fields}
      selections={selections}
      onSelectionsChange={(next) => {
        if (extraField && next[extraField.field.id] !== extraField.value) extraField.onChange(next[extraField.field.id]);
        const bar = stateFromSelections(next, keys, ["assignee"]);
        if (keys.some((key) => bar[key] !== filters[key])) onChange({ ...filters, ...bar } as BacklogFilters);
      }}
      onClear={() => {
        if (extraField && extraField.value !== "") extraField.onChange("");
        onChange({ ...initialFilters, status: includeStatus ? "all" : filters.status });
      }}
      clearableCount={
        keys.filter((key) => filters[key] !== "all" && filters[key] !== "").length
        + (extraField && extraField.value !== "" ? 1 : 0)
      }
      trailing={sortMenu}
      actions={actions}
    />
  );
}
export function BacklogViewToggle({ view, onChange }: { view: BacklogView; onChange: (view: BacklogView) => void }) {
  const { t } = useTranslation();
  const phone = useMediaQuery(PHONE_QUERY);
  /* A phone top bar has room for one glyph here, not a two-segment switch:
     the button shows the view it switches TO, as a toolbar toggle does. */
  if (phone) {
    const next: BacklogView = view === "board" ? "list" : "board";
    const NextIcon = next === "board" ? ViewBoard : ViewList;
    return (
      <Button variant="ghost"
        type="button"
        className="view-toggle-btn page-header-icon-action"
        aria-label={t(next === "board" ? "backlog.view_board" : "backlog.view_list")}
        onClick={() => onChange(next)}
      >
        <NextIcon size={ICON.md} />
      </Button>
    );
  }
  return (
    <div className="view-toggle" role="group" aria-label={t("backlog.view")}>
      <Button variant="ghost"
        type="button"
        className="view-toggle-btn"
        data-active={view === "board" ? "true" : "false"}
        aria-pressed={view === "board"}
        tooltip={t("backlog.view_board")}
        onClick={() => onChange("board")}
      >
        <ViewBoard size={ICON.sm} />
      </Button>
      <Button variant="ghost"
        type="button"
        className="view-toggle-btn"
        data-active={view === "list" ? "true" : "false"}
        aria-pressed={view === "list"}
        tooltip={t("backlog.view_list")}
        onClick={() => onChange("list")}
      >
        <ViewList size={ICON.sm} />
      </Button>
    </div>
  );
}

/**
 * The list's status sections are the board's lanes, so switching views never
 * changes what "Running" means. A blocked or waiting task sits in the stage
 * it is held in, as it does on the board; its row says what holds it.
 */
export function TaskStatusNav({ value, counts, onChange }: {
  value: "all" | TaskStatus;
  counts?: Record<TaskWorkflowStage, number>;
  onChange: (status: "all" | TaskStatus) => void;
}) {
  const { t } = useTranslation();
  const items: SectionNavItem<"all" | TaskStatus>[] = [
    { id: "all", label: t("backlog.title"), count: counts && Object.values(counts).reduce((sum, count) => sum + count, 0) },
    ...TASK_FLOW_STAGES.map((status) => ({
      id: status,
      label: t(`backlog.statuses.${status}`),
      mark: <span className="task-status-nav-icon"><TaskStatusIcon status={status} empty={counts?.[status] === 0} /></span>,
      count: counts?.[status],
    })),
  ];
  return <SectionNav items={items} value={value} onChange={onChange} label={t("backlog.status")} variant="tabs" />;
}

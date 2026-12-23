"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { enUS, zhCN, zhTW } from "react-day-picker/locale";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { dateFromKey } from "@/lib/dateKey";
import { isoToday } from "@/lib/routine";
import { useTagCatalog } from "../../hooks/useTagCatalog";
import { mergeTagNames } from "../../lib/tagCatalog";
import { normalizeTag, tagKey, tagTone } from "../../lib/taskTags";
import {
  ActionAdd,
  ActionCalendar,
  ActionRemove,
  ActionStart,
  AutomationPaused,
  ChevronDownIcon,
  ICON,
  NavAgents,
  NavTeams,
  PrefTags,
} from "../icons";
import { PriorityGlyph } from "../PriorityBadge";
import { TaskStatusIcon } from "../TaskStatusIcon";
import { TagBadge, TagMark } from "../TaskTags";
import { RosterAgentMark, RosterTeamMark } from "../roster/RosterOption";
import { TASK_PRIORITIES } from "../../lib/backlog";
import {
  BATCH_TASK_STATUSES,
  batchAssignmentChoices,
  batchTagSummary,
  buildPriorityBatchUpdates,
  buildStatusBatchUpdates,
} from "../../lib/batchTaskActions";
import type { BatchUpdateAction } from "./BatchFailures";
import type { TaskAssignmentChange } from "../../lib/taskAssignment";
import type {
  AgentTeam,
  ProjectListItem,
  RelayTaskListItem,
  RoutineState,
  TaskPriority,
  TaskStatus,
  UserAgent,
} from "../../types";

export function BatchStatusMenu({
  tasks,
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  disabled: boolean;
  onSelect: (status: TaskStatus) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo(
    () => BATCH_TASK_STATUSES.map((status) => ({
      status,
      eligible: buildStatusBatchUpdates(tasks, status).updates.length,
    })),
    [tasks],
  );
  const anyEligible = options.some((option) => option.eligible > 0);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={disabled || !anyEligible}
            title={!anyEligible ? t("backlog.batch_no_eligible") : undefined}
          >
            {t("backlog.batch_status")}
            <ChevronDownIcon size={ICON.xs} aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuContent align="center" side="top">
        {options.map(({ status, eligible }) => (
          <DropdownMenuItem
            key={status}
            disabled={eligible === 0}
            onClick={() => onSelect(status)}
          >
            <TaskStatusIcon status={status} />
            <span className="flex-1">{t(`backlog.statuses.${status}`)}</span>
            {eligible > 0 && eligible < tasks.length ? (
              <span className="task-batch-option-count tnum">{eligible}</span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BatchPriorityMenu({
  tasks,
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  disabled: boolean;
  onSelect: (priority: TaskPriority) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo(
    () => TASK_PRIORITIES.map((priority) => ({
      priority,
      eligible: buildPriorityBatchUpdates(tasks, priority).updates.length,
    })),
    [tasks],
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="sm" type="button" disabled={disabled}>
            {t("backlog.batch_priority")}
            <ChevronDownIcon size={ICON.xs} aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuContent align="center" side="top">
        {options.map(({ priority, eligible }) => (
          <DropdownMenuItem
            key={priority}
            disabled={eligible === 0}
            onClick={() => onSelect(priority)}
          >
            <PriorityGlyph priority={priority} />
            <span className="flex-1">{t(`backlog.priorities.${priority}`)}</span>
            {eligible > 0 && eligible < tasks.length ? (
              <span className="task-batch-option-count tnum">{eligible}</span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BatchAssigneeMenu({
  tasks,
  projects,
  agents,
  teams,
  assigneeUserId,
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  projects: readonly ProjectListItem[];
  agents: readonly UserAgent[];
  teams: readonly AgentTeam[];
  assigneeUserId: string;
  disabled: boolean;
  onSelect: (change: TaskAssignmentChange, label?: string) => void;
}) {
  const { t } = useTranslation();
  const choices = useMemo(
    () => batchAssignmentChoices({ tasks, projects, agents, teams, assigneeUserId }),
    [tasks, projects, agents, teams, assigneeUserId],
  );

  if (choices.assignableCount === 0) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="sm" type="button" disabled={disabled}>
            <NavAgents size={ICON.xs} aria-hidden="true" />
            {t("backlog.batch_assign")}
            <ChevronDownIcon size={ICON.xs} aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuContent align="center" side="top" className="min-w-56">
        {choices.assignableCount < tasks.length ? (
          <>
            <div className="task-batch-menu-hint">
              {t("backlog.batch_assign_partial", { count: choices.assignableCount })}
            </div>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem onClick={() => onSelect({ kind: "none" })}>
          <span className="flex-1">{t("backlog.batch_unassign")}</span>
        </DropdownMenuItem>
        {choices.agents.length > 0 ? <DropdownMenuSeparator /> : null}
        {choices.agents.map((agent) => (
          <DropdownMenuItem
            key={agent.id}
            onClick={() => onSelect({ kind: "agent", id: agent.id }, agent.displayName)}
          >
            <RosterAgentMark agent={agent} />
            <span className="flex-1 truncate">{agent.displayName}</span>
          </DropdownMenuItem>
        ))}
        {choices.allowTeams && choices.teams.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            {choices.teams.map((team) => (
              <DropdownMenuItem
                key={team.id}
                onClick={() => onSelect({ kind: "team", id: team.id }, team.name)}
              >
                <RosterTeamMark team={team} />
                <NavTeams size={ICON.xs} aria-hidden="true" />
                <span className="flex-1 truncate">{team.name}</span>
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
        {choices.agents.length === 0 && (!choices.allowTeams || choices.teams.length === 0) ? (
          <>
            <DropdownMenuSeparator />
            <div className="task-batch-menu-hint">{t("backlog.no_agents_available")}</div>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BatchRoutineStateButtons({
  tasks,
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  disabled: boolean;
  onSelect: (target: Extract<RoutineState, "active" | "paused">) => void;
}) {
  const { t } = useTranslation();
  const canEnable = tasks.some((task) => task.isRoutine && task.routineState !== "active");
  const canPause = tasks.some((task) => task.isRoutine && task.routineState === "active");

  return (
    <>
      {canEnable ? (
        <Button
          variant="outline"
          size="sm"
          type="button"
          disabled={disabled}
          onClick={() => onSelect("active")}
        >
          <ActionStart size={ICON.xs} aria-hidden="true" />
          {t("routine.batch_enable")}
        </Button>
      ) : null}
      {canPause ? (
        <Button
          variant="outline"
          size="sm"
          type="button"
          disabled={disabled}
          onClick={() => onSelect("paused")}
        >
          <AutomationPaused size={ICON.xs} aria-hidden="true" />
          {t("routine.batch_pause")}
        </Button>
      ) : null}
    </>
  );
}

const DAY_PICKER_LOCALES = { en: enUS, "zh-CN": zhCN, "zh-TW": zhTW } as const;
const MAX_BATCH_TAG_OFFERS = 12;

export function BatchTagsPopover({
  tasks,
  suggestions = [],
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  suggestions?: readonly string[];
  disabled: boolean;
  onSelect: (mode: "add" | "remove", tag: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const catalog = useTagCatalog();
  const summary = useMemo(() => batchTagSummary(tasks), [tasks]);
  const fullTags = useMemo(
    () => new Set(summary.entries.filter((entry) => entry.all).map((entry) => tagKey(entry.tag))),
    [summary.entries],
  );
  const query = draft.trim().toLowerCase();
  const offered = useMemo(() => {
    const names = mergeTagNames(suggestions, (catalog.data?.tags ?? []).map((entry) => entry.name));
    return names
      .filter((tag) => !fullTags.has(tagKey(tag)))
      .filter((tag) => !query || tag.toLowerCase().includes(query))
      .slice(0, MAX_BATCH_TAG_OFFERS);
  }, [suggestions, catalog.data?.tags, fullTags, query]);
  const normalizedDraft = normalizeTag(draft);
  const canAddDraft = Boolean(normalizedDraft && !fullTags.has(tagKey(normalizedDraft)));

  function submitDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!normalizedDraft || fullTags.has(tagKey(normalizedDraft))) return;
    onSelect("add", normalizedDraft);
    setDraft("");
    setOpen(false);
  }

  function apply(mode: "add" | "remove", tag: string) {
    onSelect(mode, tag);
    setDraft("");
    setOpen(false);
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDraft("");
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={disabled || summary.editableCount === 0}
            title={summary.editableCount === 0 ? t("backlog.batch_tags_readonly") : undefined}
          >
            <PrefTags size={ICON.xs} aria-hidden="true" />
            {t("backlog.batch_tags")}
            <ChevronDownIcon size={ICON.xs} aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent align="center" side="top" className="task-batch-tags-popover">
        {summary.editableCount < tasks.length ? (
          <p className="task-batch-menu-hint">
            {t("backlog.batch_tags_partial", { count: summary.editableCount })}
          </p>
        ) : null}
        <form className="task-batch-tags-form inline-cluster" onSubmit={submitDraft}>
          <Input
            value={draft}
            aria-label={t("backlog.batch_tags_input_label")}
            placeholder={t("backlog.batch_tags_placeholder")}
            autoComplete="off"
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={disabled || !canAddDraft}>
            {t("backlog.batch_tags_add")}
          </Button>
        </form>
        {summary.entries.length > 0 ? (
          <div className="task-batch-tags-section">
            <span className="task-batch-tags-label">{t("backlog.batch_tags_current")}</span>
            <div className="task-batch-tags-list flex flex-wrap gap-(--sp-1-5)">
              {summary.entries.map(({ tag, count, all }) => (
                <TagBadge key={tag} tag={tag} className="tag-badge--removable">
                  {!all ? (
                    <span className="task-batch-tag-count tnum">{count}/{summary.editableCount}</span>
                  ) : null}
                  {!all ? (
                    <button
                      type="button"
                      className="task-batch-tag-action"
                      disabled={disabled}
                      aria-label={t("backlog.batch_tags_apply_all", { tag })}
                      title={t("backlog.batch_tags_apply_all", { tag })}
                      onClick={() => apply("add", tag)}
                    >
                      <ActionAdd size={ICON.xs} aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="tag-badge-remove"
                    disabled={disabled}
                    aria-label={t("tags.remove", { tag })}
                    title={t("tags.remove", { tag })}
                    onClick={() => apply("remove", tag)}
                  >
                    <ActionRemove size={ICON.xs} aria-hidden="true" />
                  </button>
                </TagBadge>
              ))}
            </div>
          </div>
        ) : null}
        {offered.length > 0 ? (
          <div className="task-batch-tags-section">
            <span className="task-batch-tags-label">{t("backlog.batch_tags_suggestions")}</span>
            <div className="task-batch-tags-list flex flex-wrap gap-(--sp-1-5)">
              {offered.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="tag-badge tag-offer"
                  data-tone={tagTone(tag)}
                  disabled={disabled}
                  aria-label={t("tags.add_existing", { tag })}
                  onClick={() => apply("add", tag)}
                >
                  <TagMark tag={tag} />
                  <span className="tag-badge-text min-w-0 overflow-hidden text-ellipsis">{tag}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

export function BatchDueMenu({
  tasks,
  disabled,
  onSelect,
}: {
  tasks: readonly RelayTaskListItem[];
  disabled: boolean;
  onSelect: (dueDate: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const firstDue = tasks[0]?.dueDate ?? "";
  const sharedDue = tasks.length > 0 && firstDue && tasks.every((task) => (task.dueDate ?? "") === firstDue)
    ? firstDue
    : "";
  const hasDue = tasks.some((task) => Boolean(task.dueDate));
  const selected = sharedDue ? dateFromKey(sharedDue) : undefined;
  const locale = DAY_PICKER_LOCALES[i18n.language as keyof typeof DAY_PICKER_LOCALES] ?? enUS;

  function commit(dueDate: string) {
    setOpen(false);
    onSelect(dueDate);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" type="button" disabled={disabled || tasks.length === 0}>
            <ActionCalendar size={ICON.xs} aria-hidden="true" />
            {t("backlog.batch_due")}
            <ChevronDownIcon size={ICON.xs} aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent align="center" side="top" className="w-auto p-0">
        <Calendar
          mode="single"
          locale={locale}
          selected={selected}
          defaultMonth={selected}
          autoFocus
          onSelect={(date) => commit(date ? isoToday(date) : "")}
        />
        {hasDue ? (
          <div className="inline-field-popover-foot">
            <Button variant="ghost" type="button" size="xs" disabled={disabled} onClick={() => commit("")}>
              {t("backlog.inline.clear_due")}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

export function BatchEditMenus({
  tasks, projects, agents, teams, assigneeUserId, suggestions, disabled, onUpdate, routine = false,
}: {
  tasks: readonly RelayTaskListItem[];
  projects: readonly ProjectListItem[];
  agents: readonly UserAgent[];
  teams: readonly AgentTeam[];
  assigneeUserId: string;
  suggestions: readonly string[];
  disabled: boolean;
  onUpdate: (action: BatchUpdateAction) => void;
  routine?: boolean;
}) {
  const shared = { tasks, disabled };
  return (
    <>
      {routine ? (
        <BatchRoutineStateButtons {...shared} onSelect={routineState => onUpdate({ kind: "routineState", routineState })} />
      ) : (
        <BatchStatusMenu {...shared} onSelect={status => onUpdate({ kind: "status", status })} />
      )}
      <BatchPriorityMenu {...shared} onSelect={priority => onUpdate({ kind: "priority", priority })} />
      <BatchAssigneeMenu {...shared} projects={projects} agents={agents} teams={teams} assigneeUserId={assigneeUserId}
        onSelect={(change, label) => onUpdate({ kind: "assignment", change, label })} />
      <BatchTagsPopover {...shared} suggestions={suggestions} onSelect={(mode, tag) => onUpdate({ kind: "tags", mode, tag })} />
      {!routine && <BatchDueMenu {...shared} onSelect={dueDate => onUpdate({ kind: "dueDate", dueDate })} />}
    </>
  );
}

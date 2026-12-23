import { INDEPENDENT_LIMIT, MAX_ROUNDS, OPEN_LIMIT, OPEN_ROUNDS, RUNTIMES, teamParticipants, validDiscussion, type DiscussionSelection } from "../../lib/discussion";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { agentRoleLabel } from "../../lib/agentRoleLabel";
import type { AgentTeam, UserAgent } from "../../types";
import { DisclosureChevron, ICON } from "../icons";
import { RosterAgentItem, RosterAgentMark } from "../roster/RosterOption";
import { StateMark } from "../StateMark";

const ROUND_LIMITS = Array.from({ length: MAX_ROUNDS }, (_, i) => i + 1);

export type DeliberationSelection = DiscussionSelection;

export function DeliberationPicker({ team, agents, value, onChange, pending, disabled, hasImages = false, hasMentionAction = false }: {
  team?: AgentTeam;
  agents: UserAgent[];
  value: DeliberationSelection | null;
  onChange: (value: DeliberationSelection | null) => void;
  pending?: boolean;
  disabled: boolean;
  hasImages?: boolean;
  hasMentionAction?: boolean;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const [collapsed, setCollapsed] = useState(false);

  const eligible = useMemo(
    () => agents.filter((agent) => RUNTIMES.includes(agent.executorKind)),
    [agents],
  );
  const selectedAgents = useMemo(
    () => (value ? eligible.filter((agent) => value.agentIds.includes(agent.id)) : []),
    [eligible, value],
  );
  const selectedArbiter = useMemo(
    () => (value ? selectedAgents.find((agent) => agent.id === value.arbiterAgentId) ?? null : null),
    [selectedAgents, value],
  );
  const arbiterItems = useMemo(
    () => selectedAgents.map((agent) => {
      const role = agentRoleLabel(agent, t);
      return { value: agent.id, label: role ? `${agent.displayName} · ${role}` : agent.displayName };
    }),
    [selectedAgents, t],
  );
  const roundItems = useMemo(
    () => ROUND_LIMITS.map((count) => ({
      value: String(count),
      label: t("deliberation.round_limit_option", { count }),
    })),
    [t],
  );

  const open = value?.mode === "open";
  const limit = open ? OPEN_LIMIT : INDEPENDENT_LIMIT;
  const members = team ? teamParticipants(team) : [];
  const teamSelection = team && {
    teamId: team.id, agentIds: members, arbiterAgentId: team.leadAgentId || members[0] || "",
    mode: value ? value.mode : "open" as const, maxRounds: value?.maxRounds ?? OPEN_ROUNDS,
  };
  const preset = teamSelection && validDiscussion(teamSelection, agents, team) ? teamSelection : undefined;
  const isDisabled = Boolean(pending || disabled);
  const isReady = Boolean(value && validDiscussion(value, agents, team));
  const showBody = Boolean(value) && (!collapsed || !isReady);
  const canCollapse = Boolean(value) && isReady;
  const toggleLabelId = `${idPrefix}-enable`;
  const arbiterLabelId = `${idPrefix}-arbiter`;
  const roundsLabelId = `${idPrefix}-rounds`;

  const toggleParticipant = (agentId: string, checked: boolean) => {
    if (!value) return;
    const ids = checked
      ? (value.agentIds.includes(agentId) ? value.agentIds : [...value.agentIds, agentId])
      : value.agentIds.filter((id) => id !== agentId);
    onChange({
      ...value,
      teamId: undefined,
      agentIds: ids,
      arbiterAgentId: ids.includes(value.arbiterAgentId) ? value.arbiterAgentId : (ids[0] ?? ""),
    });
  };

  const summaryMeta = value && isReady && selectedArbiter
    ? t(open ? "deliberation.open_meta" : "deliberation.summary_meta", {
        participants: t("deliberation.selected_count", { count: value.agentIds.length }),
        arbiter: selectedArbiter.displayName,
        rounds: t("deliberation.round_limit_option", { count: value.maxRounds }),
      })
    : null;

  return (
    <fieldset
      disabled={isDisabled}
      className={`deliberation-bar${value ? " is-open" : ""}${isDisabled && !pending ? " is-disabled" : ""}${pending ? " invisible" : ""}`}
    >
      <div className="deliberation-head">
        <label className="deliberation-toggle">
          <Checkbox
            aria-labelledby={toggleLabelId}
            checked={Boolean(value)}
            disabled={isDisabled}
            onCheckedChange={(checked) => {
              setCollapsed(false);
              onChange(checked ? preset ?? { mode: "open", agentIds: [], arbiterAgentId: "", maxRounds: OPEN_ROUNDS } : null);
            }}
          />
          <span id={toggleLabelId}>{t("deliberation.enable")}</span>
        </label>

        {value ? (
          <div className="deliberation-head-meta">
            {!showBody && summaryMeta ? (
              <span className="deliberation-summary">{summaryMeta}</span>
            ) : (
              <Badge variant="neutral" size="compact" className="tnum">
                {`${value.agentIds.length}/${limit}`}
              </Badge>
            )}
            {canCollapse ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="deliberation-collapse-btn"
                aria-expanded={showBody}
                onClick={() => setCollapsed((current) => !current)}
              >
                <DisclosureChevron
                  size={ICON.xs}
                  className="deliberation-collapse-chevron"
                  data-open={showBody ? "" : undefined}
                  aria-hidden="true"
                />
                <span>{t(showBody ? "deliberation.collapse" : "deliberation.expand")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {value && showBody ? (
        <div className="deliberation-body">
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="xs" variant={open ? "default" : "outline"}
              disabled={isDisabled || value.agentIds.length > OPEN_LIMIT} aria-pressed={open}
              onClick={() => onChange({ ...value, mode: "open", maxRounds: OPEN_ROUNDS })}>
              {t("deliberation.open")}
            </Button>
            <Button type="button" size="xs" variant={!open ? "default" : "outline"}
              disabled={isDisabled} aria-pressed={!open}
              onClick={() => onChange({ ...value, mode: undefined })}>
              {t("deliberation.independent")}
            </Button>
          </div>
          <p className="deliberation-hint">{t(open ? "deliberation.open_hint" : "deliberation.hint")}</p>

          <div className="deliberation-section" role="group" aria-label={t("deliberation.participants")}>
            {team && preset && (
              <Button type="button" size="xs" variant={value.teamId === team.id ? "default" : "outline"}
                aria-pressed={value.teamId === team.id} disabled={isDisabled}
                onClick={() => onChange(value.teamId === team.id ? { ...value, teamId: undefined } : preset)}>
                {t("deliberation.team", { name: team.name })}
              </Button>
            )}
            <div className="deliberation-section-head inline-cluster justify-between">
              <span className="deliberation-section-label sub-label">{t("deliberation.participants")}</span>
              <span className="deliberation-summary">{t("deliberation.selected_count", { count: value.agentIds.length })}</span>
            </div>

            {eligible.length < 2 ? (
              <p className="deliberation-notice deliberation-notice--quiet" role="status">
                {t("deliberation.no_eligible")}
              </p>
            ) : (
              <div className="deliberation-members">
                {eligible.map((agent, index) => {
                  const selected = value.agentIds.includes(agent.id);
                  const limitReached = !selected && value.agentIds.length >= limit;
                  const memberDisabled = isDisabled || limitReached;
                  const isArbiter = selected && value.arbiterAgentId === agent.id;
                  const nameId = `${idPrefix}-member-${index}`;
                  const role = agentRoleLabel(agent, t);
                  const meta = [agent.executorKind, role].filter(Boolean).join(" · ");
                  return (
                    <label
                      key={agent.id}
                      className="deliberation-member"
                      data-selected={selected ? "" : undefined}
                      data-disabled={memberDisabled ? "" : undefined}
                    >
                      <Checkbox
                        aria-labelledby={nameId}
                        checked={selected}
                        disabled={memberDisabled}
                        onCheckedChange={(checked) => toggleParticipant(agent.id, Boolean(checked))}
                      />
                      <RosterAgentMark agent={agent} />
                      <span className="deliberation-member-copy">
                        <span className="deliberation-member-name-row flex items-center gap-(--sp-1-5) min-w-0">
                          <span id={nameId} className="deliberation-member-name" translate="no">
                            {agent.displayName}
                          </span>
                          {isArbiter ? (
                            <Badge variant="neutral" size="compact">{t(open ? "deliberation.moderator" : "deliberation.arbiter_tag")}</Badge>
                          ) : null}
                        </span>
                        <span className="deliberation-member-meta">{meta}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            {eligible.length >= 2 && value.agentIds.length < 2 ? (
              <p className="deliberation-notice" role="status">
                <StateMark tone="warn" />
                <span>{t("deliberation.minimum")}</span>
              </p>
            ) : null}
          </div>

          <div className={open ? "" : "deliberation-controls"}>
            <Field wrapper="div" label={t(open ? "deliberation.moderator" : "deliberation.arbiter")} labelId={arbiterLabelId} disabled={isDisabled || selectedAgents.length === 0}>
              <Select
                value={selectedArbiter?.id ?? null}
                items={arbiterItems}
                disabled={isDisabled || selectedAgents.length === 0}
                onValueChange={(next) => onChange({ ...value, arbiterAgentId: next ?? "" })}
              >
                <SelectTrigger
                  className="deliberation-select-trigger"
                  aria-labelledby={arbiterLabelId}
                >
                  {selectedArbiter ? (
                    <span className="deliberation-arbiter-value inline-flex items-center gap-(--sp-2) min-w-0">
                      <RosterAgentMark agent={selectedArbiter} />
                      <span className="deliberation-member-name" translate="no">{selectedArbiter.displayName}</span>
                    </span>
                  ) : (
                    <SelectValue placeholder={t("deliberation.choose")} />
                  )}
                </SelectTrigger>
                <SelectContent side="top" align="start" alignItemWithTrigger={false}>
                  {selectedAgents.map((agent) => (
                    <RosterAgentItem key={agent.id} value={agent.id} agent={agent} />
                  ))}
                </SelectContent>
              </Select>
            </Field>

            {!open && <Field wrapper="div" label={t("deliberation.rounds")} labelId={roundsLabelId} disabled={isDisabled}>
              <Select
                value={String(value.maxRounds)}
                items={roundItems}
                disabled={isDisabled}
                onValueChange={(next) => {
                  if (next) onChange({ ...value, maxRounds: Number(next) });
                }}
              >
                <SelectTrigger
                  className="deliberation-select-trigger tnum"
                  aria-labelledby={roundsLabelId}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent side="top" align="start" alignItemWithTrigger={false}>
                  {roundItems.map((item) => (
                    <SelectItem key={item.value} value={item.value} label={item.label} className="tnum">
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>}
          </div>

          {hasImages ? (
            <p className="deliberation-notice" role="status">
              <StateMark tone="warn" />
              <span>{t("deliberation.text_only_notice")}</span>
            </p>
          ) : null}
          {hasMentionAction ? (
            <p className="deliberation-notice" role="status">
              <StateMark tone="warn" />
              <span>{t("deliberation.action_conflict_notice")}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}

import "../../styles/features/chat.css";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { isWorkflowTeam } from "../../lib/workflowTeamDraft";
import type { TFunction } from "i18next";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { DisclosureChevron, ICON } from "../icons";
import { StateMark } from "../StateMark";
import { availabilityPipTone } from "./availabilityTone";
import type { AgentTeam, UserAgent } from "../../types";
import { IdentityMark } from "../IdentityMark";
import { ProfileImage } from "../ProfileImage";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from "@/components/ui/select";
import { isUserAgentRoutable, visualAvailabilityOf } from "../../lib/agentDisplayNames";
import { isTeamRoutable, teamAvailability } from "../../lib/taskAssignment";
import { RosterAgentItem, RosterOption, RosterTeamItem, RosterTriggerValue } from "../roster/RosterOption";
import { rosterLabel, useRosterTabs, type RosterTab } from "../roster/RosterTabs";

const TEAM_VALUE_PREFIX = "team:";
const ROOM_VALUE = "room:all";

/** A project thread's room: who a bare message reaches, and the crew listed
 *  under it. Agents outside the crew on the same computer list separately. */
export type ProjectRoomOption = {
  agentIds: readonly string[];
  crewAgentIds: readonly string[];
  botAgentId?: string | null;
  projectLead?: boolean;
  botName?: string;
};

export function teamSelectValue(teamId: string): string {
  return `${TEAM_VALUE_PREFIX}${teamId}`;
}

function parseTeamSelectValue(value: string | null): string | null {
  return value?.startsWith(TEAM_VALUE_PREFIX) ? value.slice(TEAM_VALUE_PREFIX.length) : null;
}


/** The project roster as one identity. It draws the same `.agent-state` box a
 *  team does — one mark size across every row and trigger in the picker —
 *  with its tone carrying whether the room can take a round at all. */
function RoomMark({ routable, label, bot }: { routable: boolean; label: string; bot?: UserAgent }) {
  return (
    <span
      className={`agent-state ${routable ? "tone-good" : "tone-neutral"}`}
      data-availability={routable ? "ready" : "offline"}
      role="img"
      aria-label={label}
      title={label}
    >
      <ProfileImage src={bot?.profileImageUrl} alt="" fallback={<IdentityMark kind={bot ? "agent" : "team"} />} />
    </span>
  );
}

// Target picker above the composer: selects who the thread talks to —
// one logical (user) agent, a whole agent team, or — in a project room —
// the project's whole roster. Non-routable entries stay listed (disabled) with
// their availability spelled out so users can see why a target cannot take the
// thread. A started thread may hand its next round to any agent or team on
// its computer, so the picker stays live for the thread's whole life.
export function AgentSelect({ groupNames, showGroupCount = true, logicalAgents, activeLogicalAgentId, onLogicalAgentPicked, teams: allTeams = [], activeTeamId = null, onTeamPicked, teamOptionsEnabled = false, room = null, roomSelected = false, onRoomPicked, running = false }: {
  groupNames?: string[];
  showGroupCount?: boolean;
  logicalAgents: UserAgent[];
  activeLogicalAgentId: string | null;
  onLogicalAgentPicked: (agent: UserAgent) => void;
  /** Full live-team list: resolves the active team chip even when picking is
   *  disabled, so a started team thread still names its team. */
  teams?: AgentTeam[];
  activeTeamId?: string | null;
  onTeamPicked?: (team: AgentTeam) => void;
  /** Teams are pickable everywhere but a project room, whose targets are the
   *  room and its own members. The caller passes only teams whose whole
   *  roster lives on the thread's computer. */
  teamOptionsEnabled?: boolean;
  /** Project roster grouping, with a Project Bot target in its discussion. */
  room?: ProjectRoomOption | null;
  roomSelected?: boolean;
  onRoomPicked?: () => void;
  /** True while THIS thread's run is the cause of the selected agent being
   *  busy — suppresses the trigger busy pip, which would otherwise duplicate
   *  the rail's live pulse 20px away. */
  running?: boolean;
}) {
  const { t } = useTranslation();
  // Identity, not routability. A thread's agent is whoever it is even after
  // they go busy, offline, or disabled mid-thread — and those are exactly the
  // moments the trigger has to keep naming them, the same way the computer
  // readout keeps naming a machine that went offline. Filtering this lookup by
  // `isUserAgentRoutable` dropped the selection instead: the Select's
  // `value` fell to null while the option stayed listed below, so the trigger
  // announced "no available agent" about an agent the thread was still pinned
  // to, and picking that agent again was a no-op because it was already the
  // value. Routability drives the affordance — the disabled option and the
  // availability chip — never who is named. `activeTeam` already resolves this
  // way; agents now match.
  const activeLogicalAgent = logicalAgents.find((agent) => agent.id === activeLogicalAgentId);
  // A workflow Team runs from its Project, never as a conversation target:
  // the backend refuses that entry (`team_workflow_execution_unavailable`).
  const teams = useMemo(() => allTeams.filter((team) => !isWorkflowTeam(team)), [allTeams]);
  const activeTeam = teams.find((team) => team.id === activeTeamId && !team.deletedAt) ?? null;
  // Only a Project Bot discussion offers an implicit project target.
  // Older saved room picks in other Threads display the selected Agent.
  const activeRoom = room?.projectLead && roomSelected && !activeTeam && (room.projectLead || room.agentIds.length > 0) ? room : null;
  const roomLabel = room?.projectLead ? room.botName || t("project.roles.project_manager") : t("composer.project_room");
  const leadName = room?.projectLead
    ? logicalAgents.find((agent) => agent.id === room.agentIds[0])?.displayName
    : undefined;
  // A round the whole roster cannot take is still worth offering: the project
  // reports why at dispatch. One member able to work is enough to keep it live;
  // a room with no one in it (a project without a crew, before anyone ran) is not.
  const roomRoutable = logicalAgents.some(
    (agent) => room?.agentIds.includes(agent.id) && isUserAgentRoutable(agent),
  );
  const botAgent = logicalAgents.find((agent) => agent.id === room?.botAgentId);
  const roomMark = (
    <RoomMark routable={roomRoutable} label={roomLabel} bot={room?.projectLead ? botAgent : undefined} />
  );
  const agents = logicalAgents.filter((agent) => agent.id !== room?.botAgentId);
  const crewAgents = agents.filter((agent) => room?.crewAgentIds.includes(agent.id));
  const computerAgents = agents.filter((agent) => !room?.crewAgentIds.includes(agent.id));
  const handleSelected = (value: string | null) => {
    if (value === ROOM_VALUE) {
      onRoomPicked?.();
      return;
    }
    const teamId = parseTeamSelectValue(value);
    if (teamId) {
      const team = teams.find((candidate) => candidate.id === teamId);
      if (team && isTeamRoutable(team)) onTeamPicked?.(team);
      return;
    }
    const next = logicalAgents.find((agent) => agent.id === value);
    if (next && isUserAgentRoutable(next)) onLogicalAgentPicked(next);
  };
  // Agents and agent teams are two rosters, so the popup tabs between them
  // rather than stacking both into one scroll — the same picker the task
  // drawer uses. A project thread offers teams nowhere (its targets are the
  // room, its crew, and the other agents on its computer), so there it is one
  // roster and the strip does not render.
  const teamsOffered = teamOptionsEnabled && teams.length > 0;
  const tabs: RosterTab<"agents" | "teams">[] = teamsOffered
    ? [
        { id: "agents", label: t("composer.agents_group"), count: logicalAgents.length },
        { id: "teams", label: t("composer.teams_group"), count: teams.length },
      ]
    : [{ id: "agents", label: t("composer.agents_group"), count: logicalAgents.length }];
  const roster = useRosterTabs({
    tabs,
    activeTab: activeTeam ? "teams" : "agents",
    label: t("thread.talk_to_agent_or_team"),
  });

  const names = groupNames?.join(t("queue.recipient_separator"));
  const audience = groupNames && showGroupCount ? t("deliberation.audience", { count: groupNames.length }) : names;
  const groupValue = groupNames && (!showGroupCount ? (
    <span className="composer-audience" translate="no">{names}</span>
  ) : (
    <span className="composer-audience">
      <span translate="no">{names}</span>
      <span>{audience}</span>
    </span>
  ));
  // During a live chat a queued message always includes the current roster.
  // Once idle, leave the usual picker available to switch to one recipient.
  if (groupNames && running) {
    return (
      <Popover>
        <PopoverTrigger type="button" className="composer-audience-button" aria-label={audience}>
          {groupValue}<DisclosureChevron size={ICON.xs} aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent side="top" align="start">
          <PopoverTitle>{t("deliberation.participants")}</PopoverTitle>
          <ul className="composer-audience-list" translate="no">
            {groupNames.map((name, index) => <li key={index}>{name}</li>)}
          </ul>
          <p className="text-muted-foreground">{t("deliberation.interject")}</p>
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Select
      value={groupNames ? null : activeRoom ? ROOM_VALUE : activeTeam ? teamSelectValue(activeTeam.id) : (activeLogicalAgent?.id ?? null)}
      onValueChange={handleSelected}
      onOpenChange={(open) => {
        if (open) roster.resetTab();
      }}
    >
      <SelectTrigger
        size="sm"
        className="chat-agent-select"
        disabled={logicalAgents.length === 0 && (!teamOptionsEnabled || teams.length === 0)}
        data-availability={activeRoom
          ? (roomRoutable ? "ready" : "offline")
          : activeTeam
          ? teamAvailability(activeTeam)
          : activeLogicalAgent
          ? visualAvailabilityOf(activeLogicalAgent)
          : "unavailable"}
        aria-label={audience || (room
          ? t("thread.talk_to_project")
          : teamOptionsEnabled && teams.length > 0
          ? t("thread.talk_to_agent_or_team")
          : t("thread.talk_to_agent"))}
      >
        {groupValue ?? (activeRoom ? (
          // The room is an identity like any other target, so it wears the
          // roster trigger — same mark box, same name type — and only its
          // words differ. Its name carries `--room` because the generic team
          // glyph identifies nothing on its own: agents and teams may drop to
          // a mark on a phone, the room may not.
          <span className="roster-trigger">
            {roomMark}
            <span className="roster-trigger-name roster-trigger-name--room">
              {roomLabel}
            </span>
          </span>
        ) : activeTeam ? (
          <RosterTriggerValue team={activeTeam} />
        ) : activeLogicalAgent ? (
          <RosterTriggerValue agent={activeLogicalAgent} hideBusyPulse={running} />
        ) : (
          <span className="chat-agent-select-unavailable">
            <StateMark tone="bad" />
            <span className="chat-agent-select-unavailable-text">{t("thread.no_available_agent")}</span>
          </span>
        ))}
      </SelectTrigger>
      <SelectContent
        className="chat-agent-select-content"
        align="start"
        alignItemWithTrigger={false}
        side="top"
        onKeyDownCapture={roster.onKeyDownCapture}
        header={roster.header}
      >
        {groupNames && (
          <div className="composer-audience-header" role="presentation">
            <strong>{t("deliberation.participants")}</strong>
            <div translate="no">{names}</div>
          </div>
        )}
        {roster.header ? (
          // Tabbed: the strip names the roster, so the group labels it replaced
          // are gone and only the active roster is listed.
          <SelectGroup aria-label={rosterLabel(tabs, roster.tab)}>
            {roster.tab === "teams"
              ? teams.map((team) => teamOption({ team, t }))
              : agentOptions({ logicalAgents, t })}
          </SelectGroup>
        ) : room ? (
          // Keep the Project Bot separate from the crew and computer agents.
          // In a bot discussion the room target already addresses the bot.
          <>
            {room.projectLead ? <SelectGroup>
              <SelectLabel>{t(room.projectLead ? "project.roles.project_manager" : "composer.project_group")}</SelectLabel>
              <SelectItem
                value={ROOM_VALUE}
                label={roomLabel}
                className="chat-agent-option"
                disabled={!roomRoutable}
                data-availability={roomRoutable ? "ready" : "offline"}
              >
                {/* A team row's shape exactly: mark, name, roster size under
                    it. The count used to be pushed to the right edge in the
                    availability slot, which is where every other row states
                    why it cannot take work. */}
                <span className="roster-option">
                  {roomMark}
                  <span className="roster-option-copy">
                    <span>{roomLabel}</span>
                    {room.projectLead
                      ? leadName && <span>{leadName}</span>
                      : <span>{t("teams.member_count", { count: room.agentIds.length })}</span>}
                  </span>
                </span>
              </SelectItem>
            </SelectGroup> : null}
            {botAgent && !room.projectLead ? (
              <SelectGroup>
                <SelectLabel>{t("project.roles.project_manager")}</SelectLabel>
                {agentOptions({ logicalAgents: [botAgent], t })}
              </SelectGroup>
            ) : null}
            {crewAgents.length > 0 ? (
              <SelectGroup>
                <SelectLabel>{t("composer.project_members_group")}</SelectLabel>
                {agentOptions({ logicalAgents: crewAgents, t })}
              </SelectGroup>
            ) : null}
            {computerAgents.length > 0 ? (
              <SelectGroup>
                <SelectLabel>{t("composer.project_computer_group")}</SelectLabel>
                {agentOptions({ logicalAgents: computerAgents, t })}
              </SelectGroup>
            ) : null}
          </>
        ) : (
          agentOptions({ logicalAgents, t })
        )}
      </SelectContent>
    </Select>
  );
}

// The task drawers and chat use the same identity rows. Only chat disables
// unavailable targets — and spells out why, so users can see why a target
// cannot take the thread: tasks can be assigned now and run when they are
// ready.
function teamOption({ team, t }: {
  team: AgentTeam;
  t: TFunction;
}) {
  const isRoutable = isTeamRoutable(team);
  const availability = teamAvailability(team);
  return (
    <RosterTeamItem
      key={team.id}
      value={teamSelectValue(team.id)}
      team={team}
      className="chat-agent-option"
      disabled={!isRoutable}
      data-availability={availability}
    >
      <RosterOption team={team} />
      {!isRoutable ? (
        <span className="chat-agent-option-availability" data-availability={availability}>
          <StateMark tone={availabilityPipTone(availability)} />
          {t(`status.${availability}`, { defaultValue: availability })}
        </span>
      ) : null}
    </RosterTeamItem>
  );
}

function agentOptions({ logicalAgents, t }: {
  logicalAgents: UserAgent[];
  t: TFunction;
}) {
  return logicalAgents.map((logicalAgent) => {
    const isRoutable = isUserAgentRoutable(logicalAgent);
    const visualAvailability = visualAvailabilityOf(logicalAgent);
    return (
      <RosterAgentItem
        key={logicalAgent.id}
        value={logicalAgent.id}
        agent={logicalAgent}
        className="chat-agent-option"
        disabled={!isRoutable}
        data-availability={visualAvailability}
      >
        <RosterOption agent={logicalAgent} />
        {!isRoutable ? (
          <span className="chat-agent-option-availability" data-availability={visualAvailability}>
            <StateMark tone={availabilityPipTone(visualAvailability)} />
            {t(`status.${visualAvailability}`, { defaultValue: visualAvailability })}
          </span>
        ) : null}
      </RosterAgentItem>
    );
  });
}

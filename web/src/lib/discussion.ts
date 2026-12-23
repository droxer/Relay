import type { AgentTeam, UserAgent } from "../types";

export const OPEN_LIMIT = 6;
export const INDEPENDENT_LIMIT = 12;
export const OPEN_ROUNDS = 2;
export const MAX_ROUNDS = 5;
export const RUNTIMES = ["codex", "claude", "pi"];

export type DiscussionSelection = {
  mode?: "open" | "independent";
  teamId?: string;
  agentIds: string[];
  arbiterAgentId: string;
  maxRounds: number;
};

export function discussionStage(item: { synthesizer?: boolean; discussionReply?: boolean }) {
  return item.synthesizer ? "summary" : item.discussionReply ? "reply" : "opening";
}

export function teamParticipants(team: AgentTeam) {
  return team.memberAgentIds.filter(id => id === team.leadAgentId || team.memberConfigs?.[id]?.participation !== "on_request");
}

export function validDiscussion(selection: DiscussionSelection, agents: UserAgent[], team?: AgentTeam) {
  const { mode, agentIds, teamId, arbiterAgentId, maxRounds } = selection;
  const open = mode === "open";
  if (teamId) {
    if (!team?.enabled || team.deletedAt || team.id !== teamId) return false;
    const members = teamParticipants(team);
    if (members.length !== agentIds.length || !members.every(id => agentIds.includes(id))) return false;
  }
  return agentIds.length >= 2 && agentIds.length <= (open ? OPEN_LIMIT : INDEPENDENT_LIMIT)
    && new Set(agentIds).size === agentIds.length && agentIds.includes(arbiterAgentId)
    && Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= MAX_ROUNDS
    && (!open || maxRounds === OPEN_ROUNDS)
    && agentIds.every(id => agents.some(agent => agent.id === id && RUNTIMES.includes(agent.executorKind)));
}

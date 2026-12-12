import type { AgentTeam, SkillAssignment, SkillDetail, UserAgent } from "../types";

export function isManualOnlyAssignment(
  assignment: Pick<SkillAssignment, "mode" | "invocation">,
): boolean {
  return assignment.mode === "suggested" || assignment.invocation === "explicit";
}

export function isAutomaticAssignment(
  assignment: Pick<SkillAssignment, "mode" | "invocation">,
): boolean {
  return !isManualOnlyAssignment(assignment);
}

export interface AgentSkillAccessState {
  agent: UserAgent;
  /** Authoritative automatic delivery status from `skill.grantedAgentIds`. */
  isAutoGranted: boolean;
  /** Direct automatic `agent:<id>` assignment, if present. */
  directAutoAssignment: SkillAssignment | null;
  /** Direct manual-only (`suggested` or `explicit`) `agent:<id>` override, if present. */
  manualOverride: SkillAssignment | null;
  /** Legacy per-agent grant from `skill.legacyGrantedAgentIds`. */
  hasLegacyGrant: boolean;
  /** True when an automatic user, org, or owned team assignment covers this agent. */
  hasBroaderAutoScope: boolean;
  /** Automatic access comes solely from a broader scope (user, team, or org). */
  isInheritedOnly: boolean;
  /** More than one automatic source covers this agent, so removing one may not revoke access. */
  hasOverlappingSources: boolean;
}

export interface SkillAccessModel {
  grantedAgentIdSet: ReadonlySet<string>;
  legacyGrantedAgentIdSet: ReadonlySet<string>;
  ownAgentById: ReadonlyMap<string, UserAgent>;
  ownTeamById: ReadonlyMap<string, AgentTeam>;
  agentStateById: ReadonlyMap<string, AgentSkillAccessState>;
  enabledOwnAgents: UserAgent[];
  /** Enabled own agents eligible for batch automatic authorization (not auto-granted, no manual rule). */
  candidateAgents: UserAgent[];
  /** Own teams without an existing team-level assignment (automatic or manual-only). */
  candidateTeams: AgentTeam[];
  /** `user:<userId>` when the user has no user-level assignment yet. */
  scopeTarget: string | null;
  /** Existing manual-only `user:<userId>` assignment, if any. */
  userManualOverride: SkillAssignment | null;
  hasAllAgentsAutoScope: boolean;
  allEnabledAgentsAutoGranted: boolean;
  ownAutomaticAssignments: SkillAssignment[];
  ownManualOverrides: SkillAssignment[];
  /** Own agents that hold a legacy direct grant (revocable via `/grants/{agentId}`). */
  legacyGrantedAgents: UserAgent[];
  otherAutomaticAssignments: SkillAssignment[];
  otherManualOverrides: SkillAssignment[];
}

export function buildSkillAccessModel(
  skill: SkillDetail,
  agents: readonly UserAgent[],
  teams: readonly AgentTeam[],
  userId?: string,
): SkillAccessModel {
  const assignments = skill.assignments ?? [];
  const grantedAgentIdSet = new Set(skill.grantedAgentIds ?? []);
  const legacyGrantedAgentIdSet = new Set(skill.legacyGrantedAgentIds ?? []);
  const ownAgentById = new Map(agents.map((agent) => [agent.id, agent]));
  const ownTeamById = new Map(teams.map((team) => [team.id, team]));

  const ownAutomaticAssignments: SkillAssignment[] = [];
  const ownManualOverrides: SkillAssignment[] = [];
  const otherAutomaticAssignments: SkillAssignment[] = [];
  const otherManualOverrides: SkillAssignment[] = [];

  const assignedKeys = new Set<string>();
  const agentAssignmentById = new Map<string, SkillAssignment>();
  const autoTeamMemberIds = new Set<string>();
  let hasUserAutoAssignment = Boolean(skill.userAssignmentId);
  let hasOrgAutoAssignment = false;
  let userManualOverride: SkillAssignment | null = null;

  for (const item of assignments) {
    assignedKeys.add(`${item.targetType}:${item.targetId}`);
    const manual = isManualOnlyAssignment(item);
    const isOwn =
      (userId !== undefined && item.createdByUserId === userId)
      || (userId !== undefined && item.targetType === "user" && item.targetId === userId)
      || (item.targetType === "agent" && ownAgentById.has(item.targetId))
      || (item.targetType === "team" && ownTeamById.has(item.targetId))
      || item.targetType === "org";

    if (isOwn) {
      if (manual) ownManualOverrides.push(item);
      else ownAutomaticAssignments.push(item);
    } else if (manual) {
      otherManualOverrides.push(item);
    } else {
      otherAutomaticAssignments.push(item);
    }

    if (item.targetType === "agent") {
      agentAssignmentById.set(item.targetId, item);
    } else if (item.targetType === "user" && userId !== undefined && item.targetId === userId) {
      if (manual) userManualOverride = item;
      else hasUserAutoAssignment = true;
    } else if (item.targetType === "org" && !manual) {
      hasOrgAutoAssignment = true;
    } else if (item.targetType === "team" && !manual) {
      const team = ownTeamById.get(item.targetId);
      if (team) {
        for (const memberId of team.memberAgentIds) autoTeamMemberIds.add(memberId);
      }
    }
  }

  // Trust backend's `grantedToAllAgents` directly; never infer full coverage
  // from a user/org assignment that may be overridden by a manual-only rule.
  const hasAllAgentsAutoScope = Boolean(skill.grantedToAllAgents);
  const hasBroadAutoRule = hasAllAgentsAutoScope || hasUserAutoAssignment || hasOrgAutoAssignment;

  const agentStateById = new Map<string, AgentSkillAccessState>();
  for (const agent of agents) {
    const direct = agentAssignmentById.get(agent.id) ?? null;
    const directAutoAssignment = direct && isAutomaticAssignment(direct) ? direct : null;
    const manualOverride = direct && isManualOnlyAssignment(direct) ? direct : null;
    const isAutoGranted = grantedAgentIdSet.has(agent.id);
    const hasLegacyGrant = legacyGrantedAgentIdSet.has(agent.id);
    const hasBroaderAutoScope = hasBroadAutoRule || autoTeamMemberIds.has(agent.id);
    const isInheritedOnly = isAutoGranted && !directAutoAssignment && !hasLegacyGrant;
    const activeSourceCount =
      Number(Boolean(directAutoAssignment))
      + Number(hasLegacyGrant)
      + Number(hasBroaderAutoScope);
    agentStateById.set(agent.id, {
      agent,
      isAutoGranted,
      directAutoAssignment,
      manualOverride,
      hasLegacyGrant,
      hasBroaderAutoScope,
      isInheritedOnly,
      hasOverlappingSources: activeSourceCount > 1,
    });
  }

  const enabledOwnAgents = agents.filter((agent) => agent.enabled);
  const candidateAgents = enabledOwnAgents.filter((agent) => {
    const state = agentStateById.get(agent.id);
    return Boolean(state && !state.isAutoGranted && !state.manualOverride);
  });
  const candidateTeams = teams.filter((team) => !assignedKeys.has(`team:${team.id}`));
  const scopeTarget = userId && !assignedKeys.has(`user:${userId}`)
    ? `user:${userId}`
    : null;
  const legacyGrantedAgents = agents.filter((agent) => legacyGrantedAgentIdSet.has(agent.id));
  const allEnabledAgentsAutoGranted = enabledOwnAgents.length > 0
    && enabledOwnAgents.every((agent) => grantedAgentIdSet.has(agent.id));

  return {
    grantedAgentIdSet,
    legacyGrantedAgentIdSet,
    ownAgentById,
    ownTeamById,
    agentStateById,
    enabledOwnAgents,
    candidateAgents,
    candidateTeams,
    scopeTarget,
    userManualOverride,
    hasAllAgentsAutoScope,
    allEnabledAgentsAutoGranted,
    ownAutomaticAssignments,
    ownManualOverrides,
    legacyGrantedAgents,
    otherAutomaticAssignments,
    otherManualOverrides,
  };
}

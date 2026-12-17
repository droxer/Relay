"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  createTeam,
  deleteTeam,
  updateTeam,
  updateTeamMemberConfig
} from "../../api";
import type { AgentTeam, AgentTeamsResponse, TeamMemberConfigPatch, TeamMutationInput } from "../../types";
import { useMutationError } from "../useMutationError";
import { teamRecordKey, TEAMS_QUERY_KEY } from "../useTeams";
import { invalidateTasks, invalidateTeams } from "./invalidation";

export function useCreateTeamMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: (input: TeamMutationInput) => createTeam(input),
    onSuccess: () => {
      void invalidateTeams(queryClient);
    },
    onError: onRelayError("Failed to create team", "errors.save_team"),
  });
}

export function useUpdateTeamMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ teamId, input }: { teamId: string; input: Partial<TeamMutationInput> }) =>
      updateTeam(teamId, input),
    onSuccess: (data) => {
      if (data?.team) queryClient.setQueryData(teamRecordKey(data.team.ownerUserId, data.team.id), data);
      void invalidateTeams(queryClient);
      void invalidateTasks(queryClient);
    },
    onError: onRelayError("Failed to update team", "errors.save_team"),
  });
}

export function useUpdateTeamMemberConfigMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: ({ team, agentId, fields }: { team: AgentTeam; agentId: string; fields: TeamMemberConfigPatch }) =>
      updateTeamMemberConfig(team, agentId, fields),
    onSuccess: async ({ team, baseVersion }, { agentId }) => {
      const recordKey = teamRecordKey(team.ownerUserId, team.id);
      const rosterKey = [TEAMS_QUERY_KEY, team.ownerUserId];
      await Promise.all([
        queryClient.cancelQueries({ queryKey: recordKey, exact: true }),
        queryClient.cancelQueries({ queryKey: rosterKey, exact: true }),
      ]);
      queryClient.setQueryData<{ team: AgentTeam }>(recordKey, current =>
        (current?.team.version ?? -1) > (team.version ?? -1) ? current : { team });
      const roster = queryClient.getQueryData<AgentTeamsResponse>(rosterKey);
      const previous = roster?.teams.find(row => row.id === team.id);
      if (baseVersion === undefined || team.version === undefined || !roster || !previous || previous.version === undefined) {
        void invalidateTeams(queryClient);
        return;
      }
      if (previous.version >= team.version) return;
      if (previous.version !== baseVersion) {
        void invalidateTeams(queryClient);
        return;
      }
      const { role, participation } = team.memberConfigs?.[agentId] ?? {};
      const row = roster.view === "summary" ? {
        ...previous, version: team.version, updatedAt: team.updatedAt,
        memberConfigs: {
          ...previous.memberConfigs,
          [agentId]: { ...(role ? { role } : {}), ...(participation ? { participation } : {}) },
        },
      } : team;
      queryClient.setQueryData<AgentTeamsResponse>(rosterKey, {
        ...roster, teams: roster.teams.map(item => item.id === row.id ? row : item),
      });
    },
    onError: onRelayError("Failed to update team member", "errors.save_team"),
  });
}

export function useDeleteTeamMutation() {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { reportMutationError } = useMutationError();
  const onRelayError = (context: string, messageKey: string) => (error: unknown) => {
    reportMutationError(context, error, t(messageKey));
  };
  return useMutation({
    mutationFn: (teamId: string) => deleteTeam(teamId),
    onSuccess: () => {
      void invalidateTeams(queryClient);
      void invalidateTasks(queryClient);
    },
    onError: onRelayError("Failed to delete team", "errors.delete_team"),
  });
}

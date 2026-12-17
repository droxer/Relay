import type { QueryClient } from "@tanstack/react-query";
import { taskWorkflowSessionQueryKey } from "../../lib/workflowRuns";
import { HOME_STATS_QUERY_KEY } from "../useHomeStats";
import { TEAM_WORKFLOW_CHOICES_KEY } from "../useProjectWorkflows";
import { ISSUES_PAGE_KEY, NODES_QUERY_KEY, PROJECTS_QUERY_KEY, SESSIONS_QUERY_KEY, TASKS_QUERY_KEY } from "../useRelayData";
import { TEAMS_QUERY_KEY } from "../useTeams";
import { WORKSPACE_ACTIVITY_QUERY_KEY } from "../useWorkspaceActivity";

export const invalidateSessions = (queryClient: QueryClient) => {
  void queryClient.invalidateQueries({ queryKey: HOME_STATS_QUERY_KEY });
  return queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY, exact: true });
};

export const invalidateWorkspaceActivity = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: WORKSPACE_ACTIVITY_QUERY_KEY });

export const invalidateTasks = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEY });

export const invalidateIssues = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: ISSUES_PAGE_KEY });

export const invalidateNodes = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY, exact: true });

export const invalidateProjects = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY });

export const invalidateTeamWorkflowChoices = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: TEAM_WORKFLOW_CHOICES_KEY });

export const invalidateTaskWorkflowSession = (queryClient: QueryClient, sessionId: string) =>
  queryClient.invalidateQueries({ queryKey: taskWorkflowSessionQueryKey(sessionId), exact: true });

export const invalidateTeams = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: [TEAMS_QUERY_KEY] });

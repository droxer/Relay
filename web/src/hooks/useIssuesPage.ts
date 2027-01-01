"use client";

import { useEffect } from "react";
import { queryOptions, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { listIssues, type IssuesResponse } from "../api-client/tasks";
import type { PrivateResponseCache } from "../api-client/client";
import { backlogSortColumns, isoToday, type BacklogFilters } from "../lib/backlog";
import type { IssueGroupBy, IssueQueue, IssueSortKey } from "../lib/issueQueues";
import { parseSortParam, serializeSortParam, type SortState } from "../lib/listSort";
import { parseLanePages, parsePageParam, serializeLanePages, type LanePages } from "../lib/pagination";
import { RELAY_POLL_INTERVALS_MS } from "../lib/relayPolling";
import { TASK_FLOW_STAGES } from "../lib/taskFlow";
import { parseUrlFilters } from "../lib/urlFilters";
import { BACKLOG_FILTER_SPEC, initialFilters, parseBacklogView } from "../components/task-board/backlogVocabulary";
import { useDebouncedValue } from "./useDebouncedValue";
import { ISSUES_PAGE_KEY } from "./useRelayData";

// Each Query belongs to its Account; keep its validator across page remounts.
const validators = new WeakMap<Query, PrivateResponseCache<IssuesResponse>>();

type IssuesPageSelection = {
  filters: BacklogFilters;
  view: "list" | "board";
  queue?: IssueQueue;
  group?: IssueGroupBy;
  projectId?: string | null;
  workspace?: { computerId?: string; unplacedPage: number };
  sort: SortState<IssueSortKey> | null;
  page: number;
  lanes: LanePages;
  folders?: Record<string, number>;
  labels: { missingAgent: string; missingTeam: string; workflow: string; unassigned: string };
};

export function issueAssignmentLabels(t: TFunction): IssuesPageSelection["labels"] {
  return {
    missingAgent: t("backlog.assignment_unavailable_agent"),
    missingTeam: t("backlog.assignment_unavailable_team"),
    workflow: t("workflow.assigned_workflow"),
    unassigned: t("backlog.unassigned"),
  };
}

function issuesPageOptions({
  filters, view, queue = "open", group = "project", projectId, workspace, sort, page, lanes, labels, folders,
}: IssuesPageSelection, query: string) {
  const params = new URLSearchParams({ scope: workspace ? "board" : "issues", layout: view, today: isoToday() });
  if (queue !== "open") params.set("queue", queue);
  if (view === "list") {
    if (group !== "project") params.set("group", group);
    if (folders) params.set("folders", JSON.stringify(folders));
    if (page > 1) params.set("page", String(page));
    if (workspace && filters.status !== "all") params.set("status", filters.status);
  } else {
    const pages = serializeLanePages(lanes, TASK_FLOW_STAGES);
    if (pages) params.set("lanes", pages);
  }
  if (projectId) params.set("projectId", projectId);
  if (workspace?.computerId) {
    params.set("computerId", workspace.computerId);
    if (workspace.unplacedPage > 1) params.set("unplacedPage", String(workspace.unplacedPage));
  }
  if (sort) params.set("sort", serializeSortParam(sort)!);
  if (query) params.set("q", query);
  if (filters.assignee.trim()) params.set("assignee", filters.assignee.trim());
  for (const key of ["priority", "tag", "agent", "team", "assignment", "due", "source"] as const) {
    if (filters[key] !== "all" && filters[key]) params.set(key, filters[key]);
  }
  if ((view === "list" && group === "assignee") || sort?.key === "assignee") {
    for (const [key, label] of Object.entries(labels)) params.set(key, label);
  }
  const pathParams = params.toString();
  return queryOptions<IssuesResponse>({
    queryKey: [...ISSUES_PAGE_KEY, pathParams] as const,
    staleTime: RELAY_POLL_INTERVALS_MS.tasks,
    placeholderData: workspace?.computerId || folders ? (previous, previousQuery) => {
      const previousParams = new URLSearchParams(String(previousQuery?.queryKey.at(-1) ?? ""));
      const currentParams = new URLSearchParams(pathParams);
      previousParams.delete("folders");
      currentParams.delete("folders");
      previousParams.delete("unplacedPage");
      currentParams.delete("unplacedPage");
      return previousParams.toString() === currentParams.toString() ? previous : undefined;
    } : undefined,
    refetchInterval: ({ state }) => state.data?.tasks?.some(task => ["assigned", "queued", "running"].includes(task.status))
      ? RELAY_POLL_INTERVALS_MS.tasks : RELAY_POLL_INTERVALS_MS.idleCollections,
    queryFn: ({ signal, client, queryKey }): Promise<IssuesResponse> => {
      const entry = client.getQueryCache().find({ queryKey, exact: true });
      const cache = (entry && validators.get(entry)) || {};
      if (entry) validators.set(entry, cache);
      return listIssues(pathParams, signal, cache);
    },
  });
}

export function useIssuesPage({ enabled, ...selection }: IssuesPageSelection & { enabled: boolean }) {
  const search = selection.filters.query.trim();
  const query = useDebouncedValue(search, 250);
  const waitingForSearch = query !== search;
  const result = useQuery({ ...issuesPageOptions(selection, query), enabled: enabled && !waitingForSearch });
  return { result, waitingForSearch };
}

const projectTaskSortKeys = backlogSortColumns(() => "").map(column => column.key);

/** The address already identifies the board and its filters before the workspace mounts. */
export function usePrefetchProjectTasks(projectId: string | null | undefined) {
  const client = useQueryClient();
  const { t } = useTranslation();
  useEffect(() => {
    if (!projectId) return;
    const address = window.location.search;
    const search = new URLSearchParams(address);
    const filters = { ...parseUrlFilters(address, initialFilters, BACKLOG_FILTER_SPEC), source: "all" } as const;
    const options = issuesPageOptions({
      filters,
      view: parseBacklogView(null),
      projectId,
      workspace: { unplacedPage: 1 },
      sort: parseSortParam(search.get("sort"), projectTaskSortKeys),
      page: parsePageParam(search.get("page")),
      lanes: parseLanePages(search.get("lanes"), TASK_FLOW_STAGES),
      labels: issueAssignmentLabels(t),
    }, filters.query.trim());
    void client.prefetchQuery(options);
  }, [client, projectId, t]);
}

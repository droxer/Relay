import type { QueryClient } from "@tanstack/react-query";
import { mergeProjectIntoProjects, projectDirectoryEntry, projectIndexRow } from "../../lib/projectDirectory";
import type { ProjectIndexRow, ProjectListItem, ProjectRecord } from "../../types";
import { PROJECT_INDEX_QUERY_KEY, projectDirectoryEntryKey, projectRecordKey } from "../projectQueries";
import { PROJECTS_QUERY_KEY } from "../useRelayData";

export const cacheProject = (queryClient: QueryClient, project: ProjectRecord) => {
  const entry = projectDirectoryEntry(project);
  queryClient.setQueryData(projectRecordKey(project.id, project.version), { project });
  // Seed both readers before the index advertises the new version.
  queryClient.setQueryData<{ project: ProjectListItem }>(projectDirectoryEntryKey(project.id), current =>
    current && current.project.version > project.version ? current : { project: entry });
  queryClient.setQueryData<ProjectListItem[]>(PROJECTS_QUERY_KEY, (current) =>
    current?.some(row => row.id === project.id && row.version > project.version)
      ? current : current && mergeProjectIntoProjects(current, entry));
  queryClient.setQueryData<ProjectIndexRow[]>(PROJECT_INDEX_QUERY_KEY, (current) =>
    current?.some(row => row.id === project.id && row.version > project.version)
      ? current : current && mergeProjectIntoProjects(current, projectIndexRow(project)));
};

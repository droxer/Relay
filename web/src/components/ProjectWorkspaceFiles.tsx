"use client";

import "../styles/features/project-files.css";

import "../styles/features/workspace-files.css";


import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  listProjectWorkspaceFiles,
  readProjectWorkspaceFile,
} from "../api";
import type {
  DaemonNodeMonitorRecord,
  ProjectWorkspaceFileResponse,
  ProjectWorkspaceFilesResponse,
} from "../types";
import { retryProjectWorkspaceRead, workspaceHomeStatus } from "../lib/workspaceHome";
import {
  PROJECT_WORKSPACE_FILE_ROOTS,
  parseWorkspaceBrowsePath,
  serializeWorkspaceBrowsePath,
} from "../lib/workspaceFileTabs";

/* A project's directory is its deliverable location, so the browser opens
   on the project root rather than an `artifacts/` folder. */
const PROJECT_BROWSE_ROOT = PROJECT_WORKSPACE_FILE_ROOTS.artifacts;
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { useWorkspaceFileView } from "./workspace/WorkspaceFilePreview";
import { WorkspaceFilePanes } from "./workspace/WorkspaceFilePanes";

const parseString = (value: string | null): string => value ?? "";

/** Persistent shared project root; available before the first conversation exists. */
export function ProjectWorkspaceFiles({
  projectId,
  computers,
  refreshVersion = 0,
}: {
  projectId: string;
  computers: readonly Pick<DaemonNodeMonitorRecord, "id" | "displayName">[];
  refreshVersion?: number;
}) {
  const { t } = useTranslation();
  const [filePath, setFilePath] = useUrlSearchState(
    "path",
    PROJECT_BROWSE_ROOT,
    (value) => parseWorkspaceBrowsePath(value, PROJECT_BROWSE_ROOT),
    (path) => serializeWorkspaceBrowsePath(path, PROJECT_BROWSE_ROOT),
  );
  const [selectedKey, setSelectedKey] = useUrlSearchState("item", "", parseString, (value) => value || null);
  const selectedPath = selectedKey.startsWith("file:") ? selectedKey.slice(5) : "";
  const fileQuery = useQuery({
    queryKey: ["workspace-files", `project:${projectId}`, filePath, refreshVersion],
    retry: retryProjectWorkspaceRead,
    queryFn: ({ signal }): Promise<ProjectWorkspaceFilesResponse> =>
      listProjectWorkspaceFiles({ projectId, path: filePath }, signal),
  });
  const contentQuery = useQuery({
    queryKey: ["workspace-file", `project:${projectId}`, selectedPath, refreshVersion],
    enabled: Boolean(selectedPath),
    retry: retryProjectWorkspaceRead,
    queryFn: ({ signal }): Promise<ProjectWorkspaceFileResponse> =>
      readProjectWorkspaceFile({ projectId, path: selectedPath }, signal),
  });
  const homeStatus = workspaceHomeStatus(fileQuery.data);
  const sourceComputer = homeStatus.kind === "live"
    ? computers.find((computer) => computer.id === homeStatus.nodeId)?.displayName?.trim()
    : undefined;
  const { view, setView } = useWorkspaceFileView(selectedPath);

  function openDirectory(path: string): void {
    setFilePath(path);
    setSelectedKey("");
  }

  return (
    <WorkspaceFilePanes
      path={filePath}
      roots={PROJECT_WORKSPACE_FILE_ROOTS}
      rootLabel={t("workspace.project_root")}
      selectedPath={selectedPath}
      files={{ data: fileQuery.data, error: fileQuery.error, isLoading: fileQuery.isLoading }}
      content={{ data: contentQuery.data, error: contentQuery.error, isLoading: contentQuery.isLoading }}
      view={view}
      setView={setView}
      homeStatus={homeStatus}
      sourceComputer={sourceComputer}
      openDirectory={openDirectory}
      onSelectFile={(entry) => setSelectedKey(`file:${entry.path}`)}
      onRetry={() => void fileQuery.refetch()}
      onRetryPreview={() => void contentQuery.refetch()}
      onClosePreview={() => setSelectedKey("")}
    />
  );
}

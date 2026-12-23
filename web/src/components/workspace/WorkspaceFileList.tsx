"use client";

import "../../styles/features/workspace-files.css";
import "../../styles/features/workspace-file-panes.css";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectWorkspaceFilesResponse, WorkspaceFileEntry } from "../../types";
import { isWorkspaceRetryableError } from "../../lib/workspaceHome";
import { compactDate, formatBytes, parentPath } from "../../lib/workspaceFormat";
import {
  DEFAULT_WORKSPACE_FILE_ROOTS,
  isWorkspaceInternalEntry,
  type WorkspaceFileRoots,
  workspaceTabRootFor,
} from "../../lib/workspaceFileTabs";
import { ICON, NavMore, WorkspaceFile, WorkspaceFolder } from "../icons";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import { WorkspaceEmpty } from "./WorkspacePrimitives";
import { ListSkeleton } from "../ListSkeleton";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

/** Every workspace-listing response (project, node, task, …) shares this
 *  shape apart from which id field names the owner — the list never reads
 *  that field, so it accepts any response minus its owner id. */
type WorkspaceFilesResponseLike = Omit<ProjectWorkspaceFilesResponse, "projectId">;

/* The workspace directory listing, shared by every surface that browses a
   project root: the full-page workspace tab and the thread output panel.
   Extracted so the two never drift into two different file rows. */

export function WorkspacePathBreadcrumb({
  path,
  rootLabel,
  rootPath = "",
  onNavigate,
}: {
  path: string;
  /** What the root reads as when it is not the generic workspace home — a
   *  routine run's folder is named by its date. */
  rootLabel?: string;
  /** Where the bar starts, when the browser is held inside one folder: the
   *  folders above it are not shown, and the root reads as `rootLabel`. */
  rootPath?: string;
  onNavigate: (path: string) => void;
}) {
  const { t } = useTranslation();
  const base = rootPath && (path === rootPath || path.startsWith(`${rootPath}/`)) ? rootPath : "";
  const parts = path.slice(base.length).split("/").filter(Boolean);
  const prefix = base ? `${base}/` : "";
  const segments = [{ label: rootLabel ?? t("workspace.path_root"), path: base }, ...parts.map((part, index) => ({
    label: part,
    path: prefix + parts.slice(0, index + 1).join("/"),
  }))];
  const ancestors = segments.length > 3 ? segments.slice(1, -1) : [];
  const visible = ancestors.length ? [segments[0], segments[segments.length - 1]] : segments;

  return (
    <nav className="workspace-path-nav" aria-label={t("workspace.path_label")}>
      <ol className="workspace-path-crumb">
        {visible.map((segment, index) => {
          const isCurrent = index === visible.length - 1;
          return (
            <Fragment key={segment.path || "root"}>
              <li>
                {index > 0 ? <span className="workspace-path-sep" aria-hidden="true">/</span> : null}
                {isCurrent ? (
                  <span className="workspace-path-segment is-current code" title={segment.path} aria-current="location">
                    {segment.label}
                  </span>
                ) : (
                  <Button
                    variant="ghost"
                    size="dense"
                    type="button"
                    className="workspace-path-segment code"
                    tooltip={segment.path}
                    aria-label={segment.label}
                    onClick={() => onNavigate(segment.path)}
                  >
                    <span>{segment.label}</span>
                  </Button>
                )}
              </li>
              {index === 0 && ancestors.length > 0 ? (
                <li>
                  <span className="workspace-path-sep" aria-hidden="true">/</span>
                  <DropdownMenu>
                    <DropdownMenuTrigger render={
                      <Button variant="ghost" size="icon-dense" aria-label={t("workspace.path_ancestor_menu")} />
                    }>
                      <NavMore size={ICON.sm} aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="workspace-path-menu">
                      {ancestors.map(folder => (
                        <DropdownMenuItem key={folder.path} onClick={() => onNavigate(folder.path)}>
                          <span>{folder.label}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              ) : null}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

export function WorkspaceFileList({
  data,
  error,
  isLoading,
  path,
  roots = DEFAULT_WORKSPACE_FILE_ROOTS,
  rootPath = "",
  selectedPath,
  onOpenDirectory,
  onSelectFile,
  onRetry,
}: {
  data?: WorkspaceFilesResponseLike;
  error: unknown;
  isLoading: boolean;
  path: string;
  /** Where this workspace keeps deliverables and thread records. */
  roots?: WorkspaceFileRoots;
  selectedPath: string;
  onOpenDirectory: (path: string) => void;
  onSelectFile: (entry: WorkspaceFileEntry) => void;
  onRetry: () => void;
  /** The highest folder this browser may climb to — the parent row hides
   *  there. The thread panel scopes itself to `artifacts/`. */
  rootPath?: string;
}) {
  const { t } = useTranslation();
  const entries = (data?.entries ?? []).filter((entry) => !isWorkspaceInternalEntry(entry.name, path, roots));
  const sharedUnavailable = isWorkspaceRetryableError(error);
  /* A tab root that is missing or empty is an area nothing has written to
     yet, not an unselected workspace: `artifacts/` and `.relay/threads/` appear only
     once a run creates them. */
  const tabRoot = workspaceTabRootFor(path, roots);
  const emptyMessage = tabRoot === "artifacts" && roots.artifacts !== ""
    ? t("workspace.artifacts_empty")
    : tabRoot === "activities" ? t("workspace.activity_empty") : t("workspace.no_files");
  const message = sharedUnavailable
    ? t("workspace.shared_unavailable")
    : error instanceof Error ? error.message : error ? String(error) : "";

  return (
    <div className="workspace-pane-body flex-1 min-h-0 overflow-y-auto">
      {path && path !== rootPath ? (
        <Button variant="ghost" type="button" className="workspace-file-up h-auto justify-start rounded-none" onClick={() => onOpenDirectory(parentPath(path))}>
          {t("workspace.parent_directory")}
        </Button>
      ) : null}

      {isLoading ? (
        <ListSkeleton compact label={t("workspace.loading_files")} />
      ) : message ? (
        <div className="workspace-file-error">
          <WorkspaceEmpty title={message} mark={<WorkspaceFile size={ICON.lg} />} announce />
          {sharedUnavailable ? <Button type="button" variant="outline" size="dense" onClick={onRetry}>{t("workspace.retry")}</Button> : null}
        </div>
      ) : data && !data.exists && !tabRoot ? (
        <WorkspaceEmpty title={t("workspace.files_unavailable")} mark={<WorkspaceFile size={ICON.lg} />} announce />
      ) : entries.length ? (
        <ul className="workspace-pick-list">
          {entries.map((entry) => (
            <li key={entry.path}>
              <WorkspaceFileRow
                entry={entry}
                selected={selectedPath === entry.path}
                onOpenDirectory={onOpenDirectory}
                onSelectFile={onSelectFile}
              />
            </li>
          ))}
        </ul>
      ) : (
        <WorkspaceEmpty
          title={emptyMessage}
          mark={<WorkspaceFile size={ICON.lg} />}
          announce
        />
      )}
    </div>
  );
}

function WorkspaceFileRow({
  entry,
  selected,
  onOpenDirectory,
  onSelectFile,
}: {
  entry: WorkspaceFileEntry;
  selected: boolean;
  onOpenDirectory: (path: string) => void;
  onSelectFile: (entry: WorkspaceFileEntry) => void;
}) {
  const { t, i18n } = useTranslation();
  const isDirectory = entry.kind === "directory";
  return (
    <Button
      variant="ghost"
      type="button"
      className={`workspace-pick workspace-file-pick${selected ? " is-active" : ""}`}
      // A folder row navigates; only a file row toggles the open preview.
      aria-pressed={isDirectory ? undefined : selected}
      data-kind={entry.kind}
      onClick={() => (isDirectory ? onOpenDirectory(entry.path) : onSelectFile(entry))}
    >
      <span className="workspace-file-icon" aria-hidden="true">
        {isDirectory ? <WorkspaceFolder size={ICON.sm} /> : <WorkspaceFileIcon name={entry.name} size={ICON.sm} />}
      </span>
      <span className="workspace-pick-title">{entry.name}</span>
      <span className="workspace-pick-meta tnum">
        {/* Two spans, not one string: the row is as narrow as 288px in the
            thread space panel, where the date drops out (workspace-files.css)
            and takes its separator with it. */}
        <span className="workspace-pick-size">
          {isDirectory
            ? t("workspace.kind_directory")
            : formatBytes(entry.bytes, i18n.language) || t("workspace.kind_file")}
        </span>
        <span className="workspace-pick-date">{compactDate(entry.updatedAt, i18n.language)}</span>
      </span>
    </Button>
  );
}

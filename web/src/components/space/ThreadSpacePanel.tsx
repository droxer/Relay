"use client";

import "../../styles/features/thread-space.css";


import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { latestThreadArtifacts } from "../../lib/threadArtifacts";
import { artifactRenderMode } from "../../lib/artifactPreview";
import {
  clampSpaceWidth,
  isThreadSpaceEmpty,
  maxSpaceWidth,
  resolveSelectedSpaceItem,
  resolveSpaceTab,
  SPACE_WIDTH_DEFAULT,
  SPACE_WIDTH_MAX,
  SPACE_WIDTH_MIN,
  type SpaceItem,
  type SpaceTab,
} from "../../lib/threadSpace";
import { FileReaderPane } from "../artifact/FileReaderPane";
import { formatBytes } from "../../lib/workspaceFormat";
import { ArtifactBody } from "../artifact/ArtifactBody";
import { ArtifactPreviewHeader } from "../artifact/ArtifactPreviewHeader";
import type { ArtifactView } from "../artifact/ArtifactViewToggle";
import { RefreshFilesButton, ThreadSpaceFiles, useRefreshProjectFiles } from "./ThreadSpaceFiles";
import type { SubagentRun } from "../../lib/collaborationTree";
import { ThreadSubagents } from "./ThreadSubagents";
import { ThreadSpaceList } from "./ThreadSpaceList";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogPortal } from "@/components/ui/dialog";
import {
  ICON,
  ThreadSpaceToggle,
  WorkspaceFolder,
} from "../icons";
import { Button } from "@/components/ui/button";
import { OverlayCloseButton } from "@/components/ui/OverlayCloseButton";
import { useUrlSearchState } from "@/hooks/useUrlSearchState";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useChatColumnResize } from "@/hooks/useChatColumnResize";
import { SPACE_OVERLAY_QUERY } from "@/lib/breakpoints";
import { chatColumnWidth, viewportWidth } from "@/lib/shellMetrics";
import { ResizeHandle } from "@/components/ui/ResizeHandle";
import type { RelaySession } from "../../types";
import { useKeyChange } from "../../hooks/useKeyChange";

const SPACE_TABS: readonly SpaceTab[] = ["thread", "project"];

/* Module-level so the URL hook's parse/serialize keep one identity. */
function parseSpaceTabParam(value: string | null): SpaceTab | null {
  return value === "project" || value === "thread" ? value : null;
}

function serializeSpaceTabParam(value: SpaceTab | null): string | null {
  return value;
}

export function ThreadSpacePanel({
  sessionId,
  subagentRuns,
  taskId,
  taskFilesLoading,
  onRetryTaskFiles,
  artifactIndexStatus,
  projectId,
  items,
  selectableItems = items,
  showProducer,
  selectedArtifactId,
  fileRunId = null,
  onClearFileRun,
  onSelectArtifact,
  onClose,
  width,
  onResize,
  onResizeActive,
}: {
  sessionId: string;
  subagentRuns?: SubagentRun[];
  taskId?: string;
  taskFilesLoading?: boolean;
  onRetryTaskFiles?: () => void;
  artifactIndexStatus?: RelaySession["artifactIndexStatus"];
  /** Shared files remain accessible on the Project tab. */
  projectId?: string | null;
  items: SpaceItem[];
  /** Every version the selection may land on — older versions of a listed
   *  file are not rows, but a transcript chip can still open one. */
  selectableItems?: SpaceItem[];
  showProducer: boolean;
  selectedArtifactId: string | null;
  fileRunId?: string | null;
  onClearFileRun?: () => void;
  onSelectArtifact: (artifactId: string | null) => void;
  onClose: () => void;
  width: number;
  onResize: (width: number, commit: boolean) => void;
  onResizeActive: (active: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [positions] = useState(() => new Map<string, number>());
  const listTop = useRef(0);
  const selected = resolveSelectedSpaceItem(selectableItems, selectedArtifactId);
  const selectedSession = selected?.artifact && "sessionId" in selected.artifact
    && typeof selected.artifact.sessionId === "string" ? selected.artifact.sessionId : sessionId;
  const runItems = fileRunId ? selectableItems.filter(({ artifact }) => artifact.agentRunId === fileRunId && artifact.kind !== "plan") : [];
  const runFiles = new Set(latestThreadArtifacts(runItems.map(item => item.artifact)));
  const listItems = fileRunId ? runItems.filter(item => runFiles.has(item.artifact)) : items;
  const isOverlay = useMediaQuery(SPACE_OVERLAY_QUERY);
  /* Modal only where the panel actually covers the viewport — the same query
     responsive.css uses to make it `fixed`, so the two cannot drift. Above
     that width the panel is a real sibling in the chat grid — no scrim, no
     portal — so the primitive is asked for `trap-focus` rather than a full
     modal, and the popup renders in place instead of through a Portal.
     Wrapping a column in a dialog would announce one that is not there. */

  // Each artifact opens on its rendered reading; the choice is per-artifact,
  // so selecting another one starts from preview again rather than carrying a
  // source view onto a file the user has not looked at yet.
  const [view, setView] = useState<ArtifactView>("preview");

  /* The tab lives in the URL beside `?space=1&artifact=`, so the whole panel
     is one addressable state: a project workspace view can be linked, not
     only an open artifact. It stays per-thread all the same, and that needs
     no effect: the URL value is derived, moving to another thread lands on a
     new path that starts with a clean query, and an absent param reads as
     that thread's own default. Nothing rewrites the URL on arrival, so a
     pasted link keeps the tab it asked for. */
  const [urlTab, setUrlTab] = useUrlSearchState<SpaceTab | null>(
    "spaceTab",
    null,
    parseSpaceTabParam,
    serializeSpaceTabParam,
  );
  const tab = urlTab ?? "thread";
  const setTab = useCallback((next: SpaceTab) => {
    setUrlTab(next === "project" ? "project" : null);
  }, [setUrlTab]);
  const selectedId = selected?.artifact.id ?? null;
  const panelRef = useRef<HTMLElement>(null);
  const setPanel = useCallback((node: HTMLElement | null) => { panelRef.current = node; }, []);
  const previewHeaderRef = useRef<HTMLElement>(null);
  const listTitleRef = useRef<HTMLHeadingElement>(null);
  const previousSelection = useRef<string | null>(null);
  const previousFileRun = useRef<string | null>(null);
  useEffect(() => {
    const lastSelection = previousSelection.current;
    const lastFileRun = previousFileRun.current;
    previousSelection.current = selectedId;
    previousFileRun.current = fileRunId;
    if (selectedId) {
      previewHeaderRef.current?.focus();
    } else if (lastSelection || lastFileRun !== fileRunId) {
      const rows = panelRef.current?.querySelectorAll<HTMLButtonElement>("[data-artifact-id]");
      const previousRow = Array.from(rows ?? []).find((row) => row.dataset.artifactId === lastSelection);
      (previousRow ?? listTitleRef.current)?.focus();
    }
  }, [selectedId, fileRunId, isOverlay]);
  useKeyChange(selectedId, () => setView("preview"));
  const renderMode = selected ? artifactRenderMode(selected.artifact) : "none";
  /* The project tab's open FILE, held here rather than inside the browser:
     when a file is open the panel header steps aside and the file's own header
     becomes the panel's only chrome row, which the header cannot decide from
     state its grandchild owns. The directory path stays inside the browser —
     the header does not care which folder you are in. */
  const [projectFile, setProjectFile] = useState("");
  useKeyChange(`${projectId ?? ""}\u0000${sessionId}`, () => setProjectFile(""));
  const activeTab = resolveSpaceTab(tab, projectId, Boolean(selected || fileRunId));
  /* One chrome row, not two. A file's header carries the back control, the
     name, its actions and the close button, so a second row above it stating
     the panel's name would be 64px spent restating where you already are —
     and it is what pushed the panel's content a whole header out of line with
     the transcript beside it. The tab strip goes with it: drilled into a file,
     the Project / This thread switcher has nothing to switch. */
  const fileOpen = Boolean(selected) || (activeTab === "project" && Boolean(projectFile));
  const showTabs = Boolean(projectId) && !fileOpen && !fileRunId;
  const panelName = taskId && !projectId ? t("space.tab_task") : projectId ? t("space.title_project") : t("space.title");
  const refreshProjectFiles = useRefreshProjectFiles(projectId ?? "");
  const indexStatus = activeTab === "thread" && !fileOpen ? artifactIndexStatus : undefined;
  const preparingFiles = fileRunId ? indexStatus?.pendingRunIds?.includes(fileRunId) : !!indexStatus?.pending;
  const failedBatches = fileRunId ? 0 : indexStatus?.failed ?? 0;
  const overflowFiles = fileRunId ? 0 : indexStatus?.overflow ?? 0;
  const earlierVersion = selected?.artifact.kind === "workspace_file"
    && !items.some(({ artifact }) => artifact.id === selectedId);

  /* Ceiling measured against the live transcript — read once per gesture and
     once per key press, never per pointer move. */
  const spaceCeiling = useCallback(() => maxSpaceWidth(width, chatColumnWidth(), viewportWidth()), [width]);

  // Anything that narrows the transcript while the panel is open can push it
  // under its floor — a narrowed window, but equally an expanding side rail;
  // give the room back rather than leaving the conversation squeezed. Only
  // ever shrinks — maxSpaceWidth is a ceiling, not a target.
  useChatColumnResize(useCallback(() => {
    const max = maxSpaceWidth(width, chatColumnWidth(), viewportWidth());
    // Not committed: a temporary squeeze shouldn't overwrite the width the
    // user actually chose.
    if (width > max) onResize(max, false);
  }, [onResize, width]), !isOverlay);

  const panel = (
    <>
      <ResizeHandle
        className="thread-space-resize"
        label={t("space.resize_label")}
        width={width}
        min={SPACE_WIDTH_MIN}
        max={SPACE_WIDTH_MAX}
        defaultWidth={SPACE_WIDTH_DEFAULT}
        /* The panel sits RIGHT of the transcript, so the gesture and the arrow
           keys both invert: dragging left is what grows it. */
        grows="inline-start"
        clamp={clampSpaceWidth}
        ceiling={spaceCeiling}
        onResize={onResize}
        onResizeActive={onResizeActive}
      />
      {/* The Tabs root IS `.thread-space-inner`: that element owns the grid
          rows the header, tab strip, and body sit in, so a wrapper of its own
          would break the layout. The tab strip only exists on a project thread
          with nothing selected, which is why the body below falls back to a
          plain div — a lone `role="tabpanel"` with no tablist owning it is
          worse than no tab semantics at all. */}
      <Tabs
        className="thread-space-inner"
        value={activeTab}
        onValueChange={(value) => setTab(value as SpaceTab)}
      >
        {/* The panel's name and the way out, while you are looking at the
            LIST. It used to swap its title for a `← Files` button whenever a
            file was open, seating a back control and the close control side by
            side in one row where both read as "get me out of here". A file's
            header takes over the row instead, and puts the whole filename and
            its actions between those two controls. */}
        {fileOpen ? null : (
          <header className="thread-space-header">
            <h2 className="thread-space-title" ref={listTitleRef} tabIndex={-1}>
              {fileRunId ? t("space.reply_files") : panelName}
            </h2>
            {/* Refresh rides the header on the Project tab rather than a bar of
                its own above the list: one chrome row, not two. */}
            <div className="thread-space-header-actions inline-flex items-center gap-(--sp-2)">
              {fileRunId ? <Button type="button" variant="ghost" size="dense" onClick={() => {
                setTab("thread");
                onClearFileRun?.();
              }}>{t("space.all_thread_files")}</Button> : null}
              {activeTab === "project" && projectId ? <RefreshFilesButton onClick={refreshProjectFiles} /> : null}
              <OverlayCloseButton label={t("sheet.close")} onClick={onClose} />
            </div>
          </header>
        )}
        {showTabs ? (
          <TabsList className="thread-space-tabs" stripKey={activeTab} aria-label={t("space.tabs_label")}>
            {SPACE_TABS.map((name) => (
              <TabsTrigger
                key={name}
                value={name}
                className={`thread-space-tab${activeTab === name ? " is-active" : ""}`}
              >
                {name === "project" ? t("space.tab_project") : taskId ? t("space.tab_task") : t("space.tab_thread")}
                {name === "thread" && items.length ? (
                  <span className="thread-space-tab-count tnum meta-text">{items.length}</span>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
        ) : null}
        <SpaceBody className="thread-space-body" showTabs={showTabs} value={activeTab}>
          {activeTab === "thread" && !fileOpen && !fileRunId && subagentRuns?.length ? (
            <ThreadSubagents key={sessionId} runs={subagentRuns} />
          ) : null}
          {preparingFiles || failedBatches > 0 || overflowFiles > 0 ? (
            <div className="thread-space-index-status" role="status">
              {preparingFiles ? <p>{t("space.index_pending")}</p> : null}
              {failedBatches > 0 ? <p>{t("space.index_failed", { count: failedBatches })}</p> : null}
              {overflowFiles > 0 ? <p>{t("space.index_overflow", { count: overflowFiles })}</p> : null}
            </div>
          ) : null}
          {activeTab === "project" && projectId ? (
            /* Keyed by project: the browser holds its directory path and open
               file in local state, so without this, switching to a thread in
               another project re-requested the previous project's path against
               a workspace that has no such directory — the tab opened on an
               error. */
            <ThreadSpaceFiles
              key={projectId}
              projectId={projectId}
              selectedPath={projectFile}
              onSelectPath={setProjectFile}
              onClose={onClose}
            />
          ) : selected ? (
            <FileReaderPane className="thread-space-preview" title={selected.artifact.title}
              positions={positions} positionKey={JSON.stringify([selectedSession, selectedId, view])}
              ids={listItems.map(item => item.artifact.id)} current={selected.artifact.id}
              select={onSelectArtifact}
              details={[t(taskId ? "space.tab_task" : "space.tab_thread"), formatBytes(selected.artifact.bytes, i18n.language)].filter(Boolean).join(" · ")}
              header={(
                <ArtifactPreviewHeader
                  key={selected.artifact.id}
                  artifact={selected.artifact}
                  sessionId={selectedSession}
                  focusRef={previewHeaderRef}
                  earlierVersion={earlierVersion}
                  onBack={() => {
                    setTab("thread");
                    onSelectArtifact(null);
                  }}
                  onClose={onClose}
                  /* The switch renders in the file's own header, beside its name
                     — the same row the workspace pane puts it in. A body with
                     one reading gets no switch. */
                  view={renderMode === "none" ? undefined : view}
                  onViewChange={renderMode === "none" ? undefined : setView}
                />
              )}>
              <div className="artifact-preview-body">
                <ArtifactBody artifact={selected.artifact} sessionId={selectedSession} view={view}
                  htmlFiles={renderMode === "html" ? selectableItems
                    .map(item => item.artifact)
                    .filter(file => ("sessionId" in file ? file.sessionId : sessionId) === selectedSession)
                    : undefined} />
              </div>
            </FileReaderPane>
          ) : !fileRunId && onRetryTaskFiles ? (
            <div className="thread-space-empty">
              <p role="alert">{t("backlog.artifacts_error")}</p>
              <Button variant="outline" onClick={onRetryTaskFiles}>{t("workspace.retry")}</Button>
            </div>
          ) : !fileRunId && taskFilesLoading ? (
            <p className="thread-space-empty" role="status">{t("backlog.artifacts_loading")}</p>
          ) : isThreadSpaceEmpty(listItems) && (preparingFiles || (!fileRunId && subagentRuns?.length)) ? null : isThreadSpaceEmpty(listItems) ? (
            <div className="thread-space-empty">
              <span className="thread-space-empty-mark" aria-hidden="true">
                <ThreadSpaceToggle size={ICON.lg} />
              </span>
              <p className="thread-space-empty-title section-title">{t("space.empty_title")}</p>
              <p className="thread-space-empty-body">
                {taskId ? t("backlog.artifacts_empty") : projectId ? t("space.empty_body_project") : t("space.empty_body")}
              </p>
              {projectId ? (
                <Button type="button" variant="outline" size="dense" onClick={() => setTab("project")}>
                  <WorkspaceFolder size={ICON.sm} />
                  {t("space.empty_cta_files")}
                </Button>
              ) : (
                <Button type="button" variant="outline" size="dense" onClick={onClose}>
                  {t("space.empty_cta_back")}
                </Button>
              )}
            </div>
          ) : (
            <ThreadSpaceList
              scrollTopRef={listTop}
              items={listItems}
              showProducer={showProducer}
              selectedId={selectedArtifactId}
              onSelect={(artifactId) => onSelectArtifact(artifactId)}
            />
          )}
        </SpaceBody>
      </Tabs>
    </>
  );

  if (!isOverlay) {
    return (
      <aside className="thread-space-panel" ref={setPanel} aria-label={t("space.panel_label")}>
        {panel}
      </aside>
    );
  }

  /* The popup must sit inside a DialogPortal: a Base UI `Dialog.Popup` with
     no portal ancestor throws, and React unwinds to ScreenErrorBoundary — so
     the panel did not merely fail to open, it replaced the whole threads
     screen with "This screen could not load". An earlier draft left the
     portal out on purpose, reasoning that a panel already covering the
     viewport has nothing to escape; the primitive does not offer that choice.
     No backdrop for that same reason: the panel IS the full viewport at this
     width, so a scrim behind it would never be seen, and there is no outside
     left to click. Escape and the close button are the ways out. */
  return (
    <Dialog
      open
      modal="trap-focus"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPortal>
        <DialogContent
          render={<aside />}
          className="thread-space-panel"
          ref={setPanel}
          initialFocus={() => previewHeaderRef.current ?? null}
          /* When the viewport grows, the docked panel takes over focus.
             A genuine dismissal still restores focus to the opener. */
          finalFocus={() => window.matchMedia(SPACE_OVERLAY_QUERY).matches ? null : false}
          aria-label={t("space.panel_label")}
        >
          {panel}
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}

/** The body is a real tab panel only while the tab strip is on screen. */
function SpaceBody({
  showTabs,
  value,
  className,
  children,
}: {
  showTabs: boolean;
  value: SpaceTab;
  className: string;
  children: ReactNode;
}) {
  if (!showTabs) return <div className={className}>{children}</div>;
  return (
    <TabsContent value={value} className={className} keepMounted>
      {children}
    </TabsContent>
  );
}

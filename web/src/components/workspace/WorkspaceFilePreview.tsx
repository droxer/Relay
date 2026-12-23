"use client";

import "../../styles/features/workspace-files.css";
import "../../styles/features/artifact.css";
import "../../styles/features/file-preview.css";

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectWorkspaceFileResponse } from "../../types";
import { formatBytes } from "../../lib/workspaceFormat";
import { DetailSkeleton } from "../DetailSkeleton";
import {
  CodeView,
  imageMimeForFile,
  isHtmlFile,
  isMarkdownFile,
  isPdfFile,
  isRenderableFile,
} from "../CodeView";
import {
  audioMimeForFile,
  fontFormatForFile,
  isDiffFile,
  isJsonFile,
  isMermaidFile,
  isNotebookFile,
  isPlainTextFile,
  isTabularFile,
  isZipArchiveFile,
  languageForFileContent,
  officeDocumentKind,
  videoMimeForFile,
} from "../../lib/fileKinds";
import { base64ToBytes } from "../../lib/filePreviewParsers";
import { Markdown } from "../LazyMarkdown";
import type { ArtifactView } from "../artifact/ArtifactViewToggle";
import { PdfFrame } from "../artifact/PdfFrame";
import { ArchivePreview } from "../preview/ArchivePreview";
import { BinaryFileCard } from "../preview/BinaryFileCard";
import { DiffView } from "../preview/DiffView";
import { JsonPreview } from "../preview/JsonPreview";
import { AudioPreview, FontPreview, VideoPreview } from "../preview/MediaPreview";
import { MermaidPreview } from "../preview/MermaidPreview";
import { NotebookPreview } from "../preview/NotebookPreview";
import { OfficePreview } from "../preview/OfficePreview";
import { DelimitedTablePreview } from "../preview/TablePreview";
import { useKeyChange } from "../../hooks/useKeyChange";
import { Button } from "@/components/ui/button";
import { isWorkspaceRetryableError } from "../../lib/workspaceHome";

/** Every workspace-file response (project, node, task, …) shares this shape
 *  apart from which id field names the owner — the preview never reads that
 *  field, so it accepts any response minus its owner id. */
type WorkspaceFileResponseLike = Omit<ProjectWorkspaceFileResponse, "projectId">;

/* One workspace file on screen — rendered when the type has a presentation,
   source otherwise. Shared by the full-page workspace tab, task/automation
   workspaces, and the thread output panel so a file reads the same wherever
   it is opened. */

/** Which reading a file opens on, and the reset when another file is picked.
 *
 *  Lives here, next to the preview it drives, but is owned by the PARENT: the
 *  switch sits in the file's header beside its name on both surfaces, and a
 *  header cannot read state held by its sibling body. */
export function useWorkspaceFileView(path: string): {
  view: ArtifactView;
  setView: (view: ArtifactView) => void;
} {
  const renderable = isRenderableFile(path.split("/").at(-1) ?? "");
  const [view, setView] = useState<ArtifactView>(renderable ? "preview" : "source");
  // Each file opens on its own default rather than carrying the last file's
  // source view onto one the reader has not looked at yet. Keyed on the path,
  // not the name: `a/README.md` then `b/README.md` is a different file.
  useKeyChange(path, () => setView(renderable ? "preview" : "source"));
  return { view, setView };
}

export function WorkspaceFilePreview({
  name,
  data,
  isLoading,
  error,
  view,
  onRetry,
}: {
  name: string;
  data?: WorkspaceFileResponseLike;
  isLoading: boolean;
  error: unknown;
  view: ArtifactView;
  onRetry?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const renderable = isRenderableFile(name);
  const rendered = renderable && view === "preview";

  const binaryBase64 = data?.isBinary ? (data.contentBase64 ?? null) : null;
  const decodedBinaryBytes = useMemo(() => {
    if (!binaryBase64) return null;
    try {
      return base64ToBytes(binaryBase64);
    } catch {
      return null;
    }
  }, [binaryBase64]);

  if (isLoading) {
    return <DetailSkeleton variant="file" label={t("workspace.loading_preview")} />;
  }
  if (error) {
    const missing = error instanceof Error && "status" in error && error.status === 404;
    const message = t(missing ? "workspace.preview_missing"
      : isWorkspaceRetryableError(error) ? "workspace.shared_unavailable" : "workspace.preview_error");
    return (
      <div className="artifact-viewer-status artifact-viewer-error">
        <p role="alert">{message}</p>
        {onRetry ? <Button type="button" variant="outline" size="dense" onClick={onRetry}>{t("workspace.retry")}</Button> : null}
      </div>
    );
  }
  if (!data) return null;

  const imageMime = imageMimeForFile(name);
  // SVG is text on the wire, but has an image presentation. Keep it in an
  // img context so embedded scripts and markup cannot enter the app document.
  const svgSrc = rendered && imageMime === "image/svg+xml" && data.content?.trim()
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.content)}`
    : null;

  if (data.isBinary || svgSrc) {
    const truncationNotice = data.truncated ? (
      <p className="workspace-preview-truncated">
        {t("workspace.file_truncated", { limit: formatBytes(data.limitBytes, i18n.language) })}
      </p>
    ) : null;

    if (svgSrc) {
      return (
        <div className="workspace-preview-viewport is-bleed">
          <div className="artifact-viewer-body is-bleed">
            {/* eslint-disable-next-line @next/next/no-img-element -- static export; SVG stays in img context */}
            <img className="artifact-image-preview" src={svgSrc} alt={name} />
            {truncationNotice}
          </div>
        </div>
      );
    }

    if (data.contentBase64) {
      if (imageMime) {
        return (
          <div className="workspace-preview-viewport is-bleed">
            <div className="artifact-viewer-body is-bleed">
              {/* eslint-disable-next-line @next/next/no-img-element -- static export (no next/image optimizer); a workspace file of unknown size */}
              <img className="artifact-image-preview" src={`data:${imageMime};base64,${data.contentBase64}`} alt={name} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      if (isPdfFile(name)) {
        return (
          <div className="workspace-preview-viewport is-bleed">
            <div className="artifact-viewer-body is-bleed">
              <PdfFrame title={name} src={`data:application/pdf;base64,${data.contentBase64}`} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      const audioMime = audioMimeForFile(name);
      if (audioMime) {
        return (
          <div className="workspace-preview-viewport">
            <div className="artifact-viewer-body">
              <AudioPreview src={`data:${audioMime};base64,${data.contentBase64}`} name={name} contentType={audioMime} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      const videoMime = videoMimeForFile(name);
      if (videoMime) {
        return (
          <div className="workspace-preview-viewport">
            <div className="artifact-viewer-body">
              <VideoPreview src={`data:${videoMime};base64,${data.contentBase64}`} name={name} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      const officeKind = officeDocumentKind(name);
      if (officeKind && decodedBinaryBytes) {
        return (
          <div className="workspace-preview-viewport">
            <div className="artifact-viewer-body">
              <OfficePreview bytes={decodedBinaryBytes} kind={officeKind} truncated={data.truncated} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      if (isZipArchiveFile(name) && decodedBinaryBytes) {
        return (
          <div className="workspace-preview-viewport">
            <div className="artifact-viewer-body">
              <ArchivePreview bytes={decodedBinaryBytes} truncated={data.truncated} />
              {truncationNotice}
            </div>
          </div>
        );
      }
      if (fontFormatForFile(name) && decodedBinaryBytes) {
        return (
          <div className="workspace-preview-viewport">
            <div className="artifact-viewer-body">
              <FontPreview bytes={decodedBinaryBytes} name={name} />
              {truncationNotice}
            </div>
          </div>
        );
      }
    }

    return (
      <div className="workspace-preview-viewport">
        <div className="artifact-viewer-body">
          <BinaryFileCard name={name} bytesCount={data.bytes} bytes={decodedBinaryBytes} />
          {truncationNotice}
        </div>
      </div>
    );
  }

  if (!data.content || !data.content.trim()) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }

  const showRendered = rendered;
  const bleed = showRendered && (isMarkdownFile(name) || isHtmlFile(name));
  const codeLanguage = languageForFileContent(name, data.content) ?? (isPlainTextFile(name) ? "text" : null);
  return (
    <div className={`workspace-preview-viewport${bleed ? " is-bleed" : ""}`}>
      <div className={`artifact-viewer-body${bleed ? " is-bleed" : ""}`}>
        {showRendered && isMarkdownFile(name) ? (
          <Markdown text={data.content} variant="document" />
        ) : showRendered && isHtmlFile(name) ? (
          <HtmlPreview html={data.content} title={name} />
        ) : showRendered && isTabularFile(name) ? (
          <DelimitedTablePreview text={data.content} name={name} />
        ) : showRendered && isJsonFile(name) ? (
          <JsonPreview text={data.content} name={name} />
        ) : showRendered && isMermaidFile(name) ? (
          <MermaidPreview text={data.content} />
        ) : showRendered && isDiffFile(name) ? (
          <DiffView text={data.content} />
        ) : showRendered && isNotebookFile(name) ? (
          <NotebookPreview text={data.content} />
        ) : (
          <CodeView code={data.content} language={codeLanguage} />
        )}
        {data.truncated ? (
          <p className="workspace-preview-truncated">{t("workspace.file_truncated", { limit: formatBytes(data.limitBytes, i18n.language) })}</p>
        ) : null}
      </div>
    </div>
  );
}

function HtmlPreview({ html, title }: { html: string; title: string }) {
  return (
    <iframe
      className="html-preview"
      title={title}
      sandbox=""
      srcDoc={html}
    />
  );
}

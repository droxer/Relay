import "../../styles/features/artifact.css";
import "../../styles/features/file-preview.css";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { DetailSkeleton } from "../DetailSkeleton";
import type { RelayArtifact } from "relay-core";

import { readArtifactBlob } from "../../api";
import {
  artifactFileName,
  artifactPreviewMode,
  artifactRawHref,
  artifactRenderMode,
  artifactSvgSrc,
} from "../../lib/artifactPreview";
import { isPlainTextFile, languageForFileContent, officeDocumentKind } from "../../lib/fileKinds";
import { useArtifactBody } from "../../lib/useArtifactBody";
import { CodeView } from "../CodeView";
import { Markdown } from "../LazyMarkdown";
import { ArchivePreview } from "../preview/ArchivePreview";
import { BinaryFileCard } from "../preview/BinaryFileCard";
import { DiffView } from "../preview/DiffView";
import { JsonPreview } from "../preview/JsonPreview";
import { AudioPreview, FontPreview, VideoPreview } from "../preview/MediaPreview";
import { MermaidPreview } from "../preview/MermaidPreview";
import { NotebookPreview } from "../preview/NotebookPreview";
import { OfficePreview } from "../preview/OfficePreview";
import { DelimitedTablePreview } from "../preview/TablePreview";
import type { ArtifactView } from "./ArtifactViewToggle";
import { PdfFrame } from "./PdfFrame";
import { Button } from "@/components/ui/button";

/** Terminal-styled block for command logs and test output. */
function TerminalBlock({ text }: { text: string }) {
  return (
    <pre className="artifact-terminal">
      <code>{text}</code>
    </pre>
  );
}

/** Plain monospace fallback for summaries, reviews, and raw agent output. */
function PlainBody({ text }: { text: string }) {
  return <pre className="artifact-plain">{text}</pre>;
}

function renderBody(artifact: RelayArtifact, text: string, view: ArtifactView) {
  switch (artifact.kind) {
    case "diff":
      return <DiffView text={text} />;
    case "command_log":
    case "test_output":
      return <TerminalBlock text={text} />;
    default:
      // Agent-authored plans, reviews, and summaries are Markdown; source view
      // keeps the plain monospace reading they have always had.
      return view === "preview" && artifactRenderMode(artifact) === "markdown" ? (
        <Markdown text={text} variant="document" />
      ) : (
        <PlainBody text={text} />
      );
  }
}

// Renders untrusted generated HTML inside a fully sandboxed iframe: no
// scripts, no same-origin access — the document can only lay itself out.
function SandboxedHtml({ html, title }: { html: string; title: string }) {
  return <iframe className="artifact-frame-preview" title={title} sandbox="" srcDoc={html} />;
}

/** Reads bytes as a `data:` URL of the given type. Not an object URL: those
 *  must be revoked, and a revoke tied to an effect cleanup fires under Strict
 *  Mode's double-invoke while the frame is still showing it. */
function blobToDataUrl(blob: Blob, type: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
    reader.readAsDataURL(new Blob([blob], { type }));
  });
}

function ArtifactPreviewError({ error, onRetry }: { error?: unknown; onRetry: () => void }) {
  const { t } = useTranslation();
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  const message = status === 404 ? "workspace.preview_missing"
    : status === 413 ? "artifact.preview_too_large"
    : "artifact.preview_unavailable";
  return (
    <div className="artifact-viewer-status artifact-viewer-error">
      <p role="alert">{t(message)}</p>
      {status !== 404 && status !== 413 ? (
        <Button type="button" variant="outline" size="dense" onClick={onRetry}>{t("workspace.retry")}</Button>
      ) : null}
    </div>
  );
}

function ArtifactPreviewImage({ src, title, isSvg = false }: { src: string; title: string; isSvg?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <ArtifactPreviewError onRetry={() => setFailed(false)} />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static export; generated files have no known size
    <img className={`artifact-image-preview${isSvg ? " is-svg" : ""}`} src={src} alt={title} decoding="async" onError={() => setFailed(true)} />
  );
}

/** A PDF artifact, framed from its fetched bytes — the same `data:` framing the
 *  workspace file preview uses (see `PdfFrame` for why it is not sandboxed).
 *
 *  Not `<iframe src={rawHref}>`: the raw route is a download — `attachment`,
 *  CSP `sandbox` and `frame-ancestors 'none'` — so the browser refused to frame
 *  it and the preview was blank (or became a download). */
function PdfPreview({ sessionId, artifact }: { sessionId: string; artifact: RelayArtifact }) {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ["artifact-pdf", sessionId, artifact.id],
    queryFn: async ({ signal }) =>
      blobToDataUrl(await readArtifactBlob(sessionId, artifact.id, signal), "application/pdf"),
    staleTime: Infinity,
    gcTime: 60 * 1000,
    retry: false,
  });

  if (query.isFetching && !query.data) {
    return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  }
  if (query.isError) return <ArtifactPreviewError error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <p className="artifact-viewer-status" role="status">{t("artifact.preview_empty")}</p>;
  return <PdfFrame src={query.data} title={artifact.title} />;
}

/** Fetches binary artifact bytes for client-side parsers (Office, ZIP, Fonts). */
function ArtifactBinaryPreview({
  sessionId,
  artifact,
  mode,
}: {
  sessionId: string;
  artifact: RelayArtifact;
  mode: "office" | "archive" | "font";
}) {
  const { t } = useTranslation();
  const name = artifactFileName(artifact);
  const query = useQuery({
    queryKey: ["artifact-bytes", sessionId, artifact.id],
    queryFn: async ({ signal }) => {
      const blob = await readArtifactBlob(sessionId, artifact.id, signal);
      return new Uint8Array(await blob.arrayBuffer());
    },
    staleTime: Infinity,
    gcTime: 60 * 1000,
    retry: false,
  });

  if (query.isFetching && !query.data) {
    return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  }
  if (query.isError) return <ArtifactPreviewError error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data || query.data.byteLength === 0) {
    return <p className="artifact-viewer-status" role="status">{t("artifact.preview_empty")}</p>;
  }

  if (mode === "office") {
    const kind = officeDocumentKind(name, artifact.contentType);
    if (kind) return <OfficePreview bytes={query.data} kind={kind} />;
  }
  if (mode === "archive") {
    return <ArchivePreview bytes={query.data} />;
  }
  if (mode === "font") {
    return <FontPreview bytes={query.data} name={artifact.title || name} />;
  }
  return <BinaryFileCard name={artifact.title || name} contentType={artifact.contentType} bytesCount={artifact.bytes} bytes={query.data} />;
}

/** Text body of a generated workspace file. Renderable types (Markdown, HTML,
 *  SVG, CSV/TSV, JSON, Mermaid, Diff, Notebook) answer to the view switch;
 *  code files get syntax-highlighted CodeView; everything else falls back to
 *  plain text. */
function WorkspaceFileContent({
  artifact,
  text,
  view,
}: {
  artifact: RelayArtifact;
  text: string;
  view: ArtifactView;
}) {
  const name = artifactFileName(artifact);
  const renderMode = artifactRenderMode(artifact);
  const language = languageForFileContent(name, text, artifact.contentType);

  if (renderMode === "none") {
    return isPlainTextFile(name) && !language
      ? <pre className="artifact-plain">{text}</pre>
      : <CodeView code={text} language={language} />;
  }
  if (view === "source") return <CodeView code={text} language={language} />;
  if (renderMode === "svg") {
    // Match workspace previews: SVG stays in an image context, where embedded
    // scripts cannot execute, regardless of the download route's MIME type.
    const src = artifactSvgSrc(text);
    return src ? <ArtifactPreviewImage key={artifact.id} src={src} title={artifact.title} isSvg /> : null;
  }
  if (renderMode === "html") return <SandboxedHtml html={text} title={artifact.title} />;
  if (renderMode === "markdown") return <Markdown text={text} variant="document" />;
  if (renderMode === "table") return <DelimitedTablePreview text={text} name={name} />;
  if (renderMode === "json") return <JsonPreview text={text} name={name} />;
  if (renderMode === "mermaid") return <MermaidPreview text={text} />;
  if (renderMode === "diff") return <DiffView text={text} />;
  if (renderMode === "notebook") return <NotebookPreview text={text} />;
  return isPlainTextFile(name) && !language
    ? <pre className="artifact-plain">{text}</pre>
    : <CodeView code={text} language={language} />;
}

function WorkspaceFileBody({
  artifact,
  sessionId,
  view,
}: {
  artifact: RelayArtifact;
  sessionId: string;
  view: ArtifactView;
}) {
  const { t } = useTranslation();
  const mode = artifactPreviewMode(artifact);
  const rawHref = artifactRawHref(sessionId, artifact.id);
  const isSvg = artifactRenderMode(artifact) === "svg";
  const wantsText = mode === "html" || mode === "text" || isSvg;
  const query = useArtifactBody(sessionId, artifact.id, { enabled: wantsText });
  const name = artifactFileName(artifact);

  if (mode === "image" && !isSvg) {
    return (
      <div className="artifact-viewer-body">
        <ArtifactPreviewImage key={artifact.id} src={rawHref} title={artifact.title} />
      </div>
    );
  }
  if (mode === "pdf") {
    return (
      <div className="artifact-viewer-body">
        <PdfPreview sessionId={sessionId} artifact={artifact} />
      </div>
    );
  }
  if (mode === "audio") {
    return (
      <div className="artifact-viewer-body">
        <AudioPreview src={rawHref} name={artifact.title || name} contentType={artifact.contentType} />
      </div>
    );
  }
  if (mode === "video") {
    return (
      <div className="artifact-viewer-body">
        <VideoPreview src={rawHref} name={artifact.title || name} />
      </div>
    );
  }
  if (mode === "office" || mode === "archive" || mode === "font") {
    return (
      <div className="artifact-viewer-body">
        <ArtifactBinaryPreview sessionId={sessionId} artifact={artifact} mode={mode} />
      </div>
    );
  }
  if (wantsText) {
    if (query.isFetching && !query.data) {
      return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
    }
    if (query.isError) return <ArtifactPreviewError error={query.error} onRetry={() => void query.refetch()} />;
    if (!query.data?.trim()) {
      return <p className="artifact-viewer-status" role="status">{t("workspace.empty_file")}</p>;
    }
    return (
      <div className="artifact-viewer-body">
        <WorkspaceFileContent artifact={artifact} text={query.data} view={view} />
      </div>
    );
  }
  return (
    <div className="artifact-viewer-body">
      <BinaryFileCard
        name={artifact.title || name}
        contentType={artifact.contentType}
        bytesCount={artifact.bytes}
        subtitle={t("artifact.workspace_file_preview")}
      />
    </div>
  );
}

export function ArtifactBody({
  artifact,
  sessionId,
  view = "preview",
}: {
  artifact: RelayArtifact;
  sessionId: string;
  /** Defaults to the rendered reading; callers that offer a view switch pass
   *  the user's choice through. */
  view?: ArtifactView;
}) {
  const { t } = useTranslation();
  const isWorkspaceFile = artifact.kind === "workspace_file";
  const query = useArtifactBody(sessionId, artifact.id, { enabled: !isWorkspaceFile });

  if (isWorkspaceFile) {
    return <WorkspaceFileBody artifact={artifact} sessionId={sessionId} view={view} />;
  }

  if (query.isFetching && !query.data) {
    return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  }
  if (query.isError) return <ArtifactPreviewError error={query.error} onRetry={() => void query.refetch()} />;
  const text = query.data ?? "";
  if (!text.trim()) {
    return <p className="artifact-viewer-status" role="status">{t("artifact.preview_empty")}</p>;
  }
  return <div className="artifact-viewer-body">{renderBody(artifact, text, view)}</div>;
}

import type { RelayArtifact } from "relay-core";

import { relayApiEndpoint } from "./apiOrigin.ts";
import { imageMimeForFile, isHtmlFile, isMarkdownFile, languageForFile } from "./fileKinds.ts";

/** Raw download/streaming URL for an artifact body. */
export function artifactRawHref(sessionId: string, artifactId: string): string {
  return relayApiEndpoint(`/threads/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`);
}

/** SVG stays inside an image context even when its raw MIME type is generic. */
export function artifactSvgSrc(text: string | undefined): string | undefined {
  return text?.trim() ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}` : undefined;
}

type WorkspaceFilePreviewMode = "image" | "pdf" | "html" | "text" | "none";

/** How a generated workspace file can be previewed, from its content type. */
export function workspaceFilePreviewMode(contentType: string | undefined): WorkspaceFilePreviewMode {
  const type = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf") return "pdf";
  if (type === "text/html") return "html";
  if (type.startsWith("text/") || type === "application/json") return "text";
  return "none";
}

/** How a generated workspace file can be previewed. SVG also recognizes its
 *  filename because it is often reported as XML or plain text. Other files
 *  follow the content type, with a source filename fallback for files the
 *  daemon could only call `application/octet-stream`. */
export function artifactPreviewMode(artifact: RelayArtifact): WorkspaceFilePreviewMode {
  if (isSvgArtifact(artifact)) return "image";
  const mode = workspaceFilePreviewMode(artifact.contentType);
  if (mode !== "none") return mode;
  return languageForFile(artifactFileName(artifact)) ? "text" : "none";
}

/** Which rendered presentation an artifact has *in addition to* its source
 *  text. "none" means the source is the only reading of it, so the panel
 *  offers no view switch. */
type ArtifactRenderMode = "markdown" | "html" | "svg" | "none";

function isSvgArtifact(artifact: RelayArtifact): boolean {
  return artifact.contentType?.toLowerCase().split(";")[0].trim() === "image/svg+xml"
    || imageMimeForFile(artifactFileName(artifact)) === "image/svg+xml";
}

/** Artifact kinds whose bodies agents author as Markdown. The remaining text
 *  kinds (diff, command_log, test_output, agent_output) are raw streams with
 *  their own dedicated rendering — Markdown would corrupt them. */
const MARKDOWN_KINDS: ReadonlySet<RelayArtifact["kind"]> = new Set(["plan", "review", "summary"]);

/** Best filename for an artifact — the workspace path wins over the display
 *  title, which is free text and need not carry an extension. */
export function artifactFileName(artifact: RelayArtifact): string {
  return artifact.workspaceRelativePath ?? artifact.path ?? artifact.title ?? "";
}

/** Whether the artifact renders to something other than its source, and how.
 *  SVG and Markdown also recognize their filenames because they can arrive
 *  with a generic content type indistinguishable from source or a log. */
export function artifactRenderMode(artifact: RelayArtifact): ArtifactRenderMode {
  if (artifact.kind !== "workspace_file") {
    return MARKDOWN_KINDS.has(artifact.kind) ? "markdown" : "none";
  }
  if (isSvgArtifact(artifact)) return "svg";
  const mode = artifactPreviewMode(artifact);
  if (mode === "html") return "html";
  // Raster images and PDFs have no source reading, and binaries have no preview at
  // all — neither earns a switch.
  if (mode !== "text") return "none";
  const name = artifactFileName(artifact);
  if (isMarkdownFile(name)) return "markdown";
  if (isHtmlFile(name)) return "html";
  return "none";
}

/** A filesystem-safe download name from an artifact title. Every download
 *  control funnels through this so the same artifact saves under one name
 *  whichever surface it was downloaded from. */
export function artifactDownloadName(title: string): string {
  const cleaned = title.replace(/[/\\:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || "artifact";
}

/** Whether an artifact's kind tag earns its place beside its title. A plan, a
 *  diff, or a review is not named by its title; a workspace file is — "File"
 *  next to `notes.md` is noise. One rule for every list and header. */
export function artifactShowsKind(kind: RelayArtifact["kind"]): boolean {
  return kind !== "workspace_file";
}

/** Short creation stamp ("Oct 1, 14:05") that tells versions of one file
 *  apart in artifact lists. Unparseable input is returned as-is. */
export function formatArtifactDate(value: string | undefined, locale: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale || undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The folder a file row names under its title: the part of the path beyond
 *  the deliverables folder ("" when the file sits directly in it). An
 *  automation run writes under its own id (`artifacts/<runId>/`), and that id
 *  told a reader nothing while crowding out the size and date, so id
 *  segments are dropped. */
export function artifactRowFolder(filePath: string, root: string | null | undefined): string {
  const slash = filePath.lastIndexOf("/");
  const folder = slash > 0 ? filePath.slice(0, slash) : "";
  const base = root?.replace(/\/+$/, "");
  const beyond = !base ? folder
    : folder === base ? ""
    : folder.startsWith(`${base}/`) ? folder.slice(base.length + 1)
    : folder;
  return beyond.split("/").filter((segment) => segment && !OPAQUE_ID.test(segment)).join("/");
}

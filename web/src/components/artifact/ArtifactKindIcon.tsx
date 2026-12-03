import type { RelayArtifact } from "relay-core";
import {
  ArtifactCommand,
  ArtifactDiff,
  ArtifactFile,
  ArtifactFileCode,
  ArtifactFileImage,
  ArtifactFileMarkdown,
  ArtifactFilePdf,
  ArtifactFileTable,
  ArtifactOutput,
  ArtifactPlan,
  ArtifactReview,
  ArtifactSummary,
  ArtifactTest,
} from "../icons";
import { extensionOf, imageMimeForFile, isMarkdownFile, isPdfFile, languageForFile } from "../../lib/fileKinds";

const TABLE_EXTENSIONS: ReadonlySet<string> = new Set(["csv", "tsv", "xls", "xlsx"]);

export function WorkspaceFileIcon({ name, contentType, size }: { name: string; contentType?: string; size: number }) {
  const type = contentType?.split(";")[0].trim().toLowerCase();
  if (type?.startsWith("image/") || imageMimeForFile(name)) return <ArtifactFileImage size={size} />;
  if (type === "application/pdf" || isPdfFile(name)) return <ArtifactFilePdf size={size} />;
  if (type === "text/markdown" || isMarkdownFile(name)) return <ArtifactFileMarkdown size={size} />;
  if (TABLE_EXTENSIONS.has(extensionOf(name))) return <ArtifactFileTable size={size} />;
  if (languageForFile(name)) return <ArtifactFileCode size={size} />;
  return <ArtifactFile size={size} />;
}

export function ArtifactKindIcon({ kind, size, name, contentType }: {
  kind: RelayArtifact["kind"];
  size: number;
  /** A workspace file's name, which picks its family's glyph. */
  name?: string;
  contentType?: string;
}) {
  switch (kind) {
    case "plan":
      return <ArtifactPlan size={size} />;
    case "diff":
      return <ArtifactDiff size={size} />;
    case "review":
      return <ArtifactReview size={size} />;
    case "test_output":
      return <ArtifactTest size={size} />;
    case "command_log":
      return <ArtifactCommand size={size} />;
    case "summary":
      return <ArtifactSummary size={size} />;
    case "agent_output":
      return <ArtifactOutput size={size} />;
    case "workspace_file":
      return <WorkspaceFileIcon name={name ?? ""} contentType={contentType} size={size} />;
  }
}
